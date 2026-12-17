/* AB LIVE DHCP sync — works out what to change on the Dream Machine. Pure: no network, so it's fully testable.
   Input: the site's VLANs and reservations, and the Dream Machine's networks and known clients.
   Output: the UniFi writes to make, and the status to report back for each reservation. */
'use strict';
// dhcp-core.js sits next to this file in the Docker image, and in ../public in the repo
const D = (() => { try { return require('./dhcp-core.js'); } catch { return require('../public/dhcp-core.js'); } })();

/** Marker added to the note of every client this sync manages, so it never touches anything else. */
const MARK = 'Managed by dhcp.ablive.tech';

const hasMark = (note) => String(note || '').includes(MARK);
const addMark = (note) => (hasMark(note) ? String(note) : (String(note || '').trim() ? `${String(note).trim()} · ${MARK}` : MARK));
const dropMark = (note) => String(note || '').replace(` · ${MARK}`, '').replace(MARK, '').trim();

/** VLAN ID of a UniFi network (the untagged Default network counts as VLAN 1). */
function vlanIdOf(n) {
  if (n.vlan_enabled && n.vlan != null && n.vlan !== '') return Number(n.vlan);
  return 1;
}
/** "10.70.30.1/24" (UniFi stores the gateway/prefix) -> network as a CIDR string, e.g. "10.70.30.0/24". */
function networkOf(ipSubnet) {
  const m = /^([\d.]+)\/(\d{1,2})$/.exec(String(ipSubnet || ''));
  if (!m) return null;
  const ip = D.ipToInt(m[1]), bits = Number(m[2]);
  if (ip == null || bits < 1 || bits > 32) return null;
  const mask = (0xFFFFFFFF << (32 - bits)) >>> 0;
  return `${D.intToIp((ip & mask) >>> 0)}/${bits}`;
}
const LAN_PURPOSES = new Set(['corporate', 'guest', 'vlan-only']);

/** Finds the UniFi network for a site VLAN: same VLAN ID and same subnet. */
function matchNetwork(vlan, networks) {
  const lans = networks.filter((n) => LAN_PURPOSES.has(n.purpose || 'corporate') && n.ip_subnet);
  const byId = lans.filter((n) => vlanIdOf(n) === Number(vlan.vlanId));
  const exact = byId.find((n) => networkOf(n.ip_subnet) === vlan.subnet);
  if (exact) return { net: exact };
  if (byId.length) return { problem: `VLAN ${vlan.vlanId} on the Dream Machine is ${networkOf(byId[0].ip_subnet)}, not ${vlan.subnet}. Fix one to match.` };
  return { problem: `VLAN ${vlan.vlanId} (${vlan.subnet}) isn't on the Dream Machine yet` };
}

/** The fields a reservation sets on a UniFi client record. */
function desiredFields(r, vlan, net, existingNote) {
  return {
    name: r.name,
    use_fixedip: true,
    fixed_ip: r.ip,
    network_id: net._id,
    local_dns_record_enabled: true,
    local_dns_record: D.fqdn(r.host, vlan),
    note: addMark(existingNote),
    noted: true,
  };
}
const FIELDS = ['name', 'use_fixedip', 'fixed_ip', 'network_id', 'local_dns_record_enabled', 'local_dns_record', 'note'];
const differs = (user, want) => FIELDS.some((k) => String(user[k] == null ? '' : user[k]) !== String(want[k] == null ? '' : want[k]));

/**
 * @returns {{ writes: Array<{op:'create'|'update', id?:string, mac:string, body:object, resId?:string, why:string}>,
 *             reports: Object<string, {state:'ok'|'waiting'|'error', message:string}> }}
 */
function plan({ vlans, reservations, networks, users }) {
  const writes = [], reports = {};
  const byMac = new Map();
  for (const u of users || []) if (u && u.mac) byMac.set(String(u.mac).toLowerCase(), u);
  const list = D.list(reservations);
  // every MAC the site wants, and the IP it wants it on
  const wantIp = new Map();
  for (const r of list) { const m = D.normalizeMac(r.mac); if (m) wantIp.set(m, r.ip); }
  const wanted = new Set(wantIp.keys());

  for (const r of list) {
    const mac = D.normalizeMac(r.mac);
    if (!mac) { reports[r.id] = { state: 'error', message: 'MAC address isn\'t valid' }; continue; }
    const vlan = vlans && vlans[r.vlan];
    if (!vlan) { reports[r.id] = { state: 'error', message: 'Its VLAN has been removed from the site' }; continue; }
    // the site checks these too, but two people saving at once could still clash
    const clash = list.find((o) => o.id !== r.id && (D.normalizeMac(o.mac) === mac || o.ip === r.ip));
    if (clash) { reports[r.id] = { state: 'error', message: `Clashes with ${clash.name} (same ${D.normalizeMac(clash.mac) === mac ? 'MAC' : 'IP'})` }; continue; }
    const m = matchNetwork(vlan, networks || []);
    if (!m.net) { reports[r.id] = { state: 'waiting', message: m.problem }; continue; }
    // UniFi refuses two clients with the same fixed IP on one network. Ignore holders this sync is about to
    // release or move; anything else (set up by hand in UniFi) is reported instead of being overwritten.
    const ipOwner = (users || []).find((u) => {
      const um = String(u.mac || '').toLowerCase();
      if (!u.use_fixedip || u.fixed_ip !== r.ip || u.network_id !== m.net._id || um === mac) return false;
      if (hasMark(u.note) && (!wanted.has(um) || wantIp.get(um) !== r.ip)) return false;
      return true;
    });
    if (ipOwner) { reports[r.id] = { state: 'error', message: `UniFi already has ${r.ip} fixed for ${ipOwner.name || ipOwner.hostname || ipOwner.mac}. Remove it there, or pick another IP.` }; continue; }
    const user = byMac.get(mac);
    const want = desiredFields(r, vlan, m.net, user && user.note);
    if (!user) writes.push({ op: 'create', mac, body: { mac, ...want }, resId: r.id, why: `add ${r.name} ${mac} → ${r.ip}` });
    else if (differs(user, want)) writes.push({ op: 'update', id: user._id, mac, body: want, resId: r.id, why: `update ${r.name} ${mac} → ${r.ip}` });
    reports[r.id] = { state: 'ok', message: `Fixed IP ${r.ip} · ${want.local_dns_record}` };
  }

  // reservations removed from the site: release the fixed IP and DNS record, but only on clients this sync set up
  for (const u of users || []) {
    const mac = String(u.mac || '').toLowerCase();
    if (!hasMark(u.note) || wanted.has(mac)) continue;
    const note = dropMark(u.note);
    writes.push({ op: 'update', id: u._id, mac, body: { use_fixedip: false, local_dns_record_enabled: false, note, noted: !!note }, why: `release ${u.name || mac} (${u.fixed_ip || 'no IP'})` });
  }
  // releases first, so an IP freed by one device can be given to another in the same run
  const rank = (w) => (w.body.use_fixedip === false ? 0 : w.op === 'update' ? 1 : 2);
  writes.sort((a, b) => rank(a) - rank(b));
  return { writes, reports };
}

/**
 * Fixed IPs set up by hand on the Dream Machine (not by this sync) that the site doesn't know about yet.
 * Each becomes a site reservation for the same device, VLAN and IP, so it shows up as if typed in on the site;
 * from then on the normal sync manages it (and deleting it on the site releases it in UniFi).
 * @returns {{ imports: Array<{id:string, rec:object}>, skipped: Array<{mac:string, name:string, why:string}> }}
 */
function findImports({ vlans, reservations, networks, users, now = Date.now() }) {
  const imports = [], skipped = [];
  const list = D.list(reservations);
  const taken = list.slice(); // site reservations plus the ones brought in so far
  const siteMacs = new Set(list.map((r) => D.normalizeMac(r.mac)).filter(Boolean));
  // which site VLAN each UniFi network is
  const vlanForNet = new Map();
  for (const [key, v] of Object.entries(vlans || {})) {
    const m = matchNetwork(v, networks || []);
    if (m.net) vlanForNet.set(m.net._id, key);
  }
  for (const u of users || []) {
    if (!u || !u.use_fixedip || !u.fixed_ip || hasMark(u.note)) continue; // not a hand-made reservation
    const mac = D.normalizeMac(u.mac);
    if (!mac || siteMacs.has(mac)) continue; // the site already has this device: the site's version wins
    const label = String(u.name || u.hostname || mac);
    let vk = u.network_id ? vlanForNet.get(u.network_id) : null;
    if (!vk) { // older records may not say which network: go by the address
      const ipn = D.ipToInt(u.fixed_ip);
      const onUdm = new Set(vlanForNet.values());
      vk = Object.keys(vlans || {}).find((k) => { const rg = D.vlanRange(vlans[k]); return onUdm.has(k) && rg && ipn != null && D.inSubnet(ipn, rg.net); }) || null;
    }
    if (!vk) { skipped.push({ mac, name: label, why: `${u.fixed_ip} isn't on one of the site's VLANs` }); continue; }
    const vlan = vlans[vk];
    // the name becomes the hostname, so it has to be unique on the VLAN (and usable)
    let base = label.trim().slice(0, 56);
    if (!D.slugHost(base)) base = `Device ${mac.slice(-8).replace(/:/g, '')}`;
    let name = base;
    for (let n = 2; taken.some((o) => o.vlan === vk && (o.host || D.slugHost(o.name)) === D.slugHost(name)); n++) name = `${base} ${n}`;
    const note = dropMark(u.note).slice(0, 300);
    const draft = { name, mac, vlan: vk, ip: String(u.fixed_ip), port: '', notes: note, status: 'planned', fromUnifi: String(u.fixed_ip) };
    const p = D.reservationProblems(draft, vlans, taken);
    if (Object.keys(p).length) { skipped.push({ mac, name: label, why: Object.values(p).join(' · ') }); continue; }
    const id = 'unifi-' + mac.replace(/:/g, '');
    const rec = { ...D.clean(draft), createdAt: now, updatedAt: now, updatedBy: 'UniFi sync' };
    imports.push({ id, rec, why: `bring in ${name} ${mac} → ${rec.ip} (${vlan.name})` });
    taken.push({ id, ...rec }); siteMacs.add(mac);
  }
  return { imports, skipped };
}

module.exports = { plan, findImports, MARK, hasMark, addMark, dropMark, vlanIdOf, networkOf, matchNetwork };

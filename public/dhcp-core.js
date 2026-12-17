/* AB LIVE DHCP — core logic shared by the page (window.DHCP) and the tests (require).
   IPv4 maths, MAC/hostname checks, "next free address" and CSV in/out. No DOM, no Firebase. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DHCP = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** The studio network plan (AB LIVE network rebuild plan, Dec 2026). Head Admin can edit these on the VLANs tab.
      headOnly: guests can't see or pick this VLAN (enforced by the database rules too). */
  const DEFAULT_VLANS = {
    mgmt:       { order: 1, name: 'Management', vlanId: 1,  subnet: '10.70.1.0/24',  gateway: '10.70.1.1',  reservedFrom: '10.70.1.2',  reservedTo: '10.70.1.99',  domain: 'mgmt.dhcp.ablive.tech',       colour: '#2BD96B', headOnly: true },
    studio:     { order: 2, name: 'Studio',     vlanId: 10, subnet: '10.70.10.0/24', gateway: '10.70.10.1', reservedFrom: '10.70.10.2', reservedTo: '10.70.10.99', domain: 'studio.dhcp.ablive.tech',     colour: '#2F7BFF' },
    production: { order: 3, name: 'Production', vlanId: 20, subnet: '10.70.20.0/24', gateway: '10.70.20.1', reservedFrom: '10.70.20.2', reservedTo: '10.70.20.99', domain: 'production.dhcp.ablive.tech', colour: '#FF8A00' },
    broadcast:  { order: 4, name: 'Broadcast',  vlanId: 30, subnet: '10.70.30.0/24', gateway: '10.70.30.1', reservedFrom: '10.70.30.2', reservedTo: '10.70.30.99', domain: 'broadcast.dhcp.ablive.tech',  colour: '#FF2D2D' },
    dante:      { order: 5, name: 'Dante',      vlanId: 40, subnet: '10.70.40.0/24', gateway: '10.70.40.1', reservedFrom: '10.70.40.2', reservedTo: '10.70.40.99', domain: 'dante.dhcp.ablive.tech',      colour: '#9B4DFF' },
    comms:      { order: 6, name: 'Comms',      vlanId: 50, subnet: '10.70.50.0/24', gateway: '10.70.50.1', reservedFrom: '10.70.50.2', reservedTo: '10.70.50.99', domain: 'comms.dhcp.ablive.tech',      colour: '#FFD400' },
    guest:      { order: 7, name: 'Guest',      vlanId: 99, subnet: '10.70.99.0/24', gateway: '10.70.99.1', reservedFrom: '10.70.99.2', reservedTo: '10.70.99.99', domain: '',                            colour: '#FFFFFF' },
  };

  // ---------- IPv4
  function ipToInt(ip) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || '').trim());
    if (!m) return null;
    const p = m.slice(1).map(Number);
    if (p.some((n, i) => n > 255 || (m[i + 1].length > 1 && m[i + 1][0] === '0'))) return null;
    return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
  }
  const intToIp = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  function parseCidr(cidr) {
    const m = /^([\d.]+)\/(\d{1,2})$/.exec(String(cidr || '').trim());
    if (!m) return null;
    const base = ipToInt(m[1]), bits = Number(m[2]);
    if (base == null || bits < 8 || bits > 30) return null;
    const mask = bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0;
    const network = (base & mask) >>> 0;
    if (network !== base) return null; // "10.70.1.5/24" is a host, not a network
    return { network, bits, mask, broadcast: (network | (~mask >>> 0)) >>> 0 };
  }
  const inSubnet = (ipInt, net) => ((ipInt & net.mask) >>> 0) === net.network;

  // ---------- MAC
  /** Accepts aa:bb:cc:dd:ee:ff, AA-BB-…, aabb.ccdd.eeff or aabbccddeeff. Returns lower-case colon form, or null. */
  function normalizeMac(mac) {
    const hex = String(mac || '').trim().toLowerCase().replace(/[\s:.-]/g, '');
    if (!/^[0-9a-f]{12}$/.test(hex)) return null;
    return hex.match(/../g).join(':');
  }
  function macProblem(mac) {
    const n = normalizeMac(mac);
    if (!n) return 'MAC address should be 12 hex digits, like aa:bb:cc:dd:ee:ff';
    if (n === '00:00:00:00:00:00' || n === 'ff:ff:ff:ff:ff:ff') return 'That MAC address isn\'t a real device';
    if (parseInt(n.slice(0, 2), 16) & 1) return 'That\'s a multicast MAC address, not a device';
    return null;
  }

  // ---------- hostnames
  /** "vMix PC 01" -> "vmix-pc-01" */
  function slugHost(name) {
    return String(name || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63).replace(/-+$/g, '');
  }
  function hostProblem(host) {
    const h = String(host || '');
    if (!h) return 'Hostname is needed';
    if (h.length > 63) return 'Hostname can be 63 characters at most';
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(h)) return 'Hostname can only use a–z, 0–9 and hyphens, and can\'t start or end with a hyphen';
    return null;
  }
  const fqdn = (host, vlan) => (vlan && vlan.domain ? `${host}.${vlan.domain}` : host);

  // ---------- VLANs
  function vlanProblems(v) {
    const p = {};
    if (!String(v.name || '').trim()) p.name = 'Name is needed';
    const id = Number(v.vlanId);
    if (!Number.isInteger(id) || id < 1 || id > 4094) p.vlanId = 'VLAN ID must be 1–4094';
    const net = parseCidr(v.subnet);
    if (!net) { p.subnet = 'Subnet should look like 10.70.10.0/24'; return p; }
    const gw = ipToInt(v.gateway), a = ipToInt(v.reservedFrom), b = ipToInt(v.reservedTo);
    const usable = (n) => n != null && inSubnet(n, net) && n !== net.network && n !== net.broadcast;
    if (!usable(gw)) p.gateway = 'Gateway must be an address inside the subnet';
    if (!usable(a)) p.reservedFrom = 'Must be an address inside the subnet';
    if (!usable(b)) p.reservedTo = 'Must be an address inside the subnet';
    if (usable(a) && usable(b) && a > b) p.reservedTo = 'Must come after the first reserved address';
    if (v.domain && !/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(v.domain)) p.domain = 'Domain should look like studio.dhcp.ablive.tech';
    if (v.colour && !/^#[0-9a-fA-F]{6}$/.test(v.colour)) p.colour = 'Colour should be a hex value like #2F7BFF';
    return p;
  }
  function vlanRange(v) {
    const net = parseCidr(v.subnet), a = ipToInt(v.reservedFrom), b = ipToInt(v.reservedTo), gw = ipToInt(v.gateway);
    if (!net || a == null || b == null || a > b) return null;
    return { net, from: a, to: b, gw, size: b - a + 1 - (gw != null && gw >= a && gw <= b ? 1 : 0) };
  }
  /** The VLANs a role may use: guests don't get headOnly ones. */
  const vlansFor = (vlans, role) => { if (role === 'head') return vlans || {}; const o = {}; for (const [k, v] of Object.entries(vlans || {})) if (!v.headOnly) o[k] = v; return o; };
  const sortedVlans = (vlans) => Object.entries(vlans || {}).sort((x, y) => (x[1].order || 99) - (y[1].order || 99) || x[1].vlanId - y[1].vlanId);

  // ---------- reservations
  const list = (res) => Object.entries(res || {}).map(([id, r]) => ({ id, ...r }));

  /** First free address in the VLAN's reserved range, skipping the gateway and every other reservation. */
  function nextFreeIp(vlan, reservations, exceptId) {
    const rg = vlanRange(vlan);
    if (!rg) return null;
    const taken = new Set(list(reservations).filter((r) => r.id !== exceptId).map((r) => ipToInt(r.ip)));
    for (let n = rg.from; n <= rg.to; n++) if (n !== rg.gw && !taken.has(n)) return intToIp(n);
    return null;
  }
  function usage(vlanKey, vlan, reservations) {
    const rg = vlanRange(vlan);
    const used = list(reservations).filter((r) => r.vlan === vlanKey).length;
    return { used, size: rg ? rg.size : 0 };
  }

  /** Checks a reservation against its VLAN and every other reservation. Returns { field: message }; empty when fine. */
  function reservationProblems(r, vlans, reservations, exceptId) {
    const p = {};
    if (!String(r.name || '').trim()) p.name = 'Device name is needed';
    else if (String(r.name).length > 60) p.name = 'Keep the name to 60 characters';
    const mp = macProblem(r.mac); if (mp) p.mac = mp;
    const vlan = vlans && vlans[r.vlan];
    if (!vlan) p.vlan = 'Pick a VLAN';
    // the hostname always comes from the device name ("vMix PC 01" -> "vmix-pc-01")
    const host = slugHost(r.name);
    if (!p.name && !host) p.name = 'Use at least one letter or number in the name (it becomes the hostname)';
    const ipn = ipToInt(r.ip);
    if (ipn == null) p.ip = 'IP address should look like 10.70.10.20';
    else if (vlan) {
      const rg = vlanRange(vlan);
      if (!rg) p.ip = 'This VLAN\'s settings need fixing first (VLANs tab)';
      else if (!inSubnet(ipn, rg.net)) p.ip = `Must be inside ${vlan.subnet}`;
      else if (ipn === rg.gw) p.ip = 'That\'s the gateway address';
      // an address brought in from UniFi keeps working where it is, even outside the reserved range
      else if ((ipn < rg.from || ipn > rg.to) && !(r.fromUnifi && r.fromUnifi === r.ip)) p.ip = `Must be in the reserved range ${vlan.reservedFrom} – ${vlan.reservedTo} (the rest is handed out automatically)`;
    }
    const others = list(reservations).filter((o) => o.id !== exceptId);
    const mac = normalizeMac(r.mac);
    if (!p.mac && mac) { const d = others.find((o) => normalizeMac(o.mac) === mac); if (d) p.mac = `Already reserved for ${d.name}`; }
    if (!p.ip && ipn != null) { const d = others.find((o) => ipToInt(o.ip) === ipn); if (d) p.ip = `Already used by ${d.name}`; }
    if (!p.name && host && vlan) { const d = others.find((o) => o.vlan === r.vlan && (o.host || slugHost(o.name)) === host); if (d) p.name = `${d.name} already has the hostname ${host} on ${vlan.name}. Give this device a different name`; }
    if (r.port != null && String(r.port).length > 40) p.port = 'Keep the port note to 40 characters';
    if (r.notes != null && String(r.notes).length > 300) p.notes = 'Keep notes to 300 characters';
    return p;
  }
  /** Tidy a reservation before saving. */
  function clean(r) {
    return {
      name: String(r.name || '').trim(),
      mac: normalizeMac(r.mac) || String(r.mac || '').trim(),
      vlan: r.vlan,
      ip: String(r.ip || '').trim(),
      host: slugHost(r.name), // always made from the name
      port: String(r.port || '').trim(),
      notes: String(r.notes || '').trim(),
      status: r.status === 'applied' ? 'applied' : 'planned',
      // set when the sync box brought this in from a reservation already on the Dream Machine
      ...(r.fromUnifi ? { fromUnifi: String(r.fromUnifi) } : {}),
    };
  }

  // ---------- CSV
  const CSV_COLS = ['Name', 'MAC', 'VLAN', 'VLAN ID', 'IP', 'Hostname', 'FQDN', 'Switch port', 'Status', 'Notes'];
  const csvCell = (v) => { const s = String(v == null ? '' : v); return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? "'" : '') + s.replace(/"/g, '""')}"` : s; };
  function toCsv(vlans, reservations) {
    const rows = list(reservations).sort(byVlanThenIp(vlans)).map((r) => {
      const v = vlans[r.vlan] || {};
      return [r.name, r.mac, v.name || r.vlan, v.vlanId ?? '', r.ip, r.host, fqdn(r.host, v), r.port || '', r.status === 'applied' ? 'Applied' : 'Planned', r.notes || ''];
    });
    return [CSV_COLS, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
  }
  function parseCsv(text) {
    const rows = []; let row = [], cell = '', q = false;
    const s = String(text || '').replace(/^\uFEFF/, '');
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (q) { if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
      else if (c === '"') q = true;
      else if (c === ',') { row.push(cell); cell = ''; }
      else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
      else cell += c;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows.filter((r) => r.some((c) => c.trim() !== ''));
  }
  /** CSV rows -> reservations. Needs Name, MAC and VLAN (name or ID); a blank IP is filled in; the hostname is always made from the name.
      Returns { ok: [reservation], errors: ['Row 3: …'] }. Rows are checked against each other too. */
  function importCsv(text, vlans, reservations) {
    const rows = parseCsv(text);
    if (!rows.length) return { ok: [], errors: ['The file is empty'] };
    const head = rows[0].map((h) => h.trim().toLowerCase());
    const col = (...names) => head.findIndex((h) => names.includes(h));
    const ci = { name: col('name', 'device', 'device name'), mac: col('mac', 'mac address'), vlan: col('vlan', 'network'), vlanId: col('vlan id'), ip: col('ip', 'ip address', 'fixed ip'), host: col('hostname', 'host'), port: col('switch port', 'port'), notes: col('notes', 'note'), status: col('status') };
    if (ci.name < 0 || ci.mac < 0 || (ci.vlan < 0 && ci.vlanId < 0)) return { ok: [], errors: ['The first row needs column names, including Name, MAC and VLAN'] };
    const byName = {}; for (const [k, v] of Object.entries(vlans)) { byName[String(v.name).toLowerCase()] = k; byName[k] = k; byName['#' + v.vlanId] = k; }
    const working = { ...(reservations || {}) }, ok = [], errors = [];
    rows.slice(1).forEach((r, i) => {
      const get = (k) => (ci[k] >= 0 ? String(r[ci[k]] || '').trim() : '');
      const vk = byName[get('vlan').toLowerCase()] || byName['#' + (get('vlanId') || get('vlan'))];
      const draft = { name: get('name'), mac: get('mac'), vlan: vk, ip: get('ip'), host: slugHost(get('name')), port: get('port'), notes: get('notes'), status: /^applied$/i.test(get('status')) ? 'applied' : 'planned' };
      if (vk && !draft.ip) draft.ip = nextFreeIp(vlans[vk], working) || '';
      const p = reservationProblems(draft, vlans, working);
      if (Object.keys(p).length) { errors.push(`Row ${i + 2} (${draft.name || 'no name'}): ${Object.values(p).join('; ')}`); return; }
      const c = clean(draft); working['_import' + i] = c; ok.push(c);
    });
    return { ok, errors };
  }
  function byVlanThenIp(vlans) {
    return (a, b) => ((vlans[a.vlan] || {}).order || 99) - ((vlans[b.vlan] || {}).order || 99) || (ipToInt(a.ip) || 0) - (ipToInt(b.ip) || 0);
  }

  // ---------- passwords: only a SHA-256 hash is ever stored or compared (database rules compare hashes)
  async function hashPassword(pw) {
    const data = new TextEncoder().encode('ablive-dhcp:v1:' + String(pw));
    const buf = await (globalThis.crypto && globalThis.crypto.subtle ? globalThis.crypto.subtle : require('crypto').webcrypto.subtle).digest('SHA-256', data);
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  function passwordProblem(pw) {
    if (String(pw || '').length < 8) return 'Use at least 8 characters';
    return null;
  }

  return { DEFAULT_VLANS, vlansFor, ipToInt, intToIp, parseCidr, inSubnet, normalizeMac, macProblem, slugHost, hostProblem, fqdn, vlanProblems, vlanRange, sortedVlans, list, nextFreeIp, usage, reservationProblems, clean, toCsv, parseCsv, importCsv, byVlanThenIp, hashPassword, passwordProblem, CSV_COLS };
});

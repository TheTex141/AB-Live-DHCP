/* AB LIVE DHCP — Google Sheet ⇄ site two-way merge. Pure (no Google or Firebase calls), so it's fully testable,
   and the same code runs inside the sheet's Apps Script.

   The sheet shows one row per reservation. People can add rows, edit them or delete them; the site can do the same.
   Every run compares both sides with a snapshot of how each reservation looked after the last run:
     - changed only in the sheet  -> push the row to the site (after the same checks the site uses)
     - changed only on the site   -> the row takes the site's values
     - changed in both            -> the newer change wins (the row's "Edited" time vs the site's updatedAt)
     - row deleted in the sheet   -> delete on the site, unless the site changed it since (then the row comes back)
     - deleted on the site        -> the row goes, unless it was edited in the sheet since (then it's re-added)
     - new row (no ID)            -> new reservation; a blank IP gets the next free address; the hostname is always made from the name
   A row that fails a check stays as typed, with the problem in its Problem column, and is tried again next run. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('../public/dhcp-core.js'));
  else root.DHCPMerge = factory(root.DHCP);
})(typeof self !== 'undefined' ? self : this, function (D) {
  'use strict';

  /** Sheet columns, in order. "auto" ones are written by the sync and ignored when read. */
  const COLS = [
    { key: 'id', title: 'ID', auto: true },
    { key: 'name', title: 'Device name' },
    { key: 'mac', title: 'MAC address' },
    { key: 'vlan', title: 'VLAN' },
    { key: 'ip', title: 'IP address' },
    { key: 'host', title: 'Hostname', auto: true }, // always made from the device name
    { key: 'port', title: 'Switch port' },
    { key: 'notes', title: 'Notes' },
    { key: 'fqdn', title: 'Full hostname', auto: true },
    { key: 'status', title: 'Status', auto: true },
    { key: 'unifi', title: 'UniFi', auto: true },
    { key: 'updated', title: 'Last change', auto: true },
    { key: 'problem', title: 'Problem', auto: true },
    { key: 'edited', title: 'Edited', auto: true }, // set by the sheet's onEdit, hidden
  ];
  const EDITABLE = ['name', 'mac', 'vlan', 'ip', 'port', 'notes'];
  const KEY_FIELDS = ['name', 'mac', 'vlan', 'ip']; // what UniFi holds: a change sends it back to "planned"

  const str = (v) => (v == null ? '' : String(v)).trim();

  /** VLAN as typed in the sheet (name, VLAN ID or key) -> site VLAN key. */
  function vlanKeyOf(text, vlans) {
    const t = str(text).toLowerCase();
    if (!t) return '';
    for (const [k, v] of Object.entries(vlans || {})) {
      if (k === t || String(v.name).toLowerCase() === t || String(v.vlanId) === t || `${String(v.name).toLowerCase()} (${v.vlanId})` === t) return k;
    }
    return null; // typed something that isn't a VLAN
  }
  const vlanLabel = (key, vlans) => (vlans && vlans[key] ? vlans[key].name : key || '');

  /** Editable fields of a site reservation, tidied, as the snapshot compares them. */
  const fromSite = (r) => ({ name: str(r.name), mac: D.normalizeMac(r.mac) || str(r.mac).toLowerCase(), vlan: str(r.vlan), ip: str(r.ip), port: str(r.port), notes: str(r.notes) });
  /** Editable fields of a sheet row, tidied the same way. vlan is null when it isn't a known VLAN. */
  const fromRow = (row, vlans) => ({ name: str(row.name), mac: D.normalizeMac(row.mac) || str(row.mac).toLowerCase(), vlan: vlanKeyOf(row.vlan, vlans), ip: str(row.ip), port: str(row.port), notes: str(row.notes) });
  const sig = (f) => EDITABLE.map((k) => (f[k] == null ? '' : f[k])).join('\u241f');
  const blankRow = (row) => EDITABLE.every((k) => !str(row[k]));

  /**
   * @param {object} p
   * @param {object} p.vlans       site VLANs
   * @param {object} p.site        site reservations { id: record }
   * @param {Array}  p.rows        sheet rows as objects keyed by COLS keys (edited = ms number or 0)
   * @param {object} p.snapshot    { id: sig } from the last run ({} on the first run)
   * @param {number} p.now         Date.now()
   * @param {function} p.newId     makes a new reservation ID
   * @param {boolean} p.syncOn     UniFi sync switched on (a key change then resets status to planned)
   * @returns {{ writes: object, rows: Array, snapshot: object, log: string[] }}
   *   writes: multi-path update for the site: { 'dhcp_res/<id>': record | null }
   */
  function merge({ vlans, site, rows, snapshot, now, newId, syncOn }) {
    site = site || {}; snapshot = snapshot || {}; rows = rows || [];
    const working = {}; for (const [id, r] of Object.entries(site)) working[id] = r; // site as it will be after this run
    const writes = {}, log = [], problems = new Map(); // problems: row object -> message
    const seen = new Set();
    const pending = []; // rows to push: { row, id, fields, existing }

    for (const row of rows) {
      if (blankRow(row) && !str(row.id)) continue;
      const id = str(row.id);
      const rf = fromRow(row, vlans);
      if (id && seen.has(id)) { pending.push({ row, id: null, fields: rf }); continue; } // a copied row: treat as new
      if (id) seen.add(id);
      const rec = id ? site[id] : null;
      if (rec) {
        const sheetChanged = sig(rf) !== snapshot[id];
        const siteChanged = sig(fromSite(rec)) !== snapshot[id];
        if (blankRow(row)) { // every editable cell cleared: same as deleting the row
          if (!siteChanged) { writes[`dhcp_res/${id}`] = null; delete working[id]; log.push(`deleted ${rec.name} (cleared in the sheet)`); }
          continue;
        }
        if (sheetChanged && (!siteChanged || Number(row.edited || 0) > Number(rec.updatedAt || 0))) pending.push({ row, id, fields: rf, existing: rec });
        continue;
      }
      // no ID, or an ID the site doesn't have
      if (id && snapshot[id] != null && sig(rf) === snapshot[id]) { log.push(`removed row for ${rf.name}: deleted on the site`); continue; }
      if (blankRow(row)) continue;
      pending.push({ row, id: null, fields: rf });
    }

    // reservations whose row was deleted from the sheet
    for (const id of Object.keys(snapshot)) {
      if (seen.has(id) || !site[id]) continue;
      if (sig(fromSite(site[id])) === snapshot[id]) { writes[`dhcp_res/${id}`] = null; delete working[id]; log.push(`deleted ${site[id].name} (row removed from the sheet)`); }
    }

    // push sheet changes, checked one at a time against everything else
    for (const p of pending) {
      const f = { ...p.fields };
      if (f.vlan === null) { problems.set(p.row, `"${str(p.row.vlan)}" isn't a VLAN. Use one of: ${D.sortedVlans(vlans).map(([, v]) => v.name).join(', ')}`); continue; }
      if (!f.vlan) { problems.set(p.row, 'Pick a VLAN'); continue; }
      const others = {}; for (const [k, v] of Object.entries(working)) if (k !== p.id) others[k] = v;
      f.host = D.slugHost(f.name); // the hostname always comes from the name
      if (p.existing && p.existing.fromUnifi) f.fromUnifi = p.existing.fromUnifi; // keep "brought in from UniFi"
      if (!f.ip && vlans[f.vlan]) f.ip = D.nextFreeIp(vlans[f.vlan], others) || '';
      const prob = D.reservationProblems(f, vlans, others);
      if (Object.keys(prob).length) { problems.set(p.row, Object.values(prob).join(' · ')); continue; }
      const id = p.id || newId();
      const prev = p.existing || null;
      const rec = { ...D.clean({ ...f, status: prev ? prev.status : 'planned' }), updatedAt: now, updatedBy: 'Google Sheet', createdAt: prev && prev.createdAt ? prev.createdAt : now };
      const keyChanged = !prev || KEY_FIELDS.some((k) => str(fromSite(prev)[k]) !== str(rec[k]));
      if (prev && !keyChanged && prev.sync) rec.sync = prev.sync;
      if (keyChanged && (syncOn || !prev)) rec.status = 'planned';
      writes[`dhcp_res/${id}`] = rec; working[id] = rec;
      log.push(`${prev ? 'updated' : 'added'} ${rec.name} ${rec.ip}`);
    }

    // the sheet after this run: every reservation in site order, then rows that couldn't be saved
    const out = [];
    const sorted = D.list(working).sort(D.byVlanThenIp(vlans));
    const problemById = new Map(); for (const [row, msg] of problems) if (str(row.id) && working[str(row.id)]) problemById.set(str(row.id), { row, msg });
    for (const r of sorted) {
      const pr = problemById.get(r.id);
      if (pr) { out.push({ ...pr.row, problem: pr.msg }); continue; } // keep what they typed, with the problem
      const v = vlans[r.vlan] || {};
      out.push({
        id: r.id, name: r.name, mac: r.mac, vlan: vlanLabel(r.vlan, vlans), ip: r.ip, host: r.host, port: r.port || '', notes: r.notes || '',
        fqdn: D.fqdn(r.host, v), status: r.status === 'applied' ? 'Applied' : 'Planned',
        unifi: r.sync ? `${r.sync.state === 'ok' ? 'On UniFi' : r.sync.state === 'waiting' ? 'Waiting' : 'Error'}${r.sync.message && r.sync.state !== 'ok' ? ': ' + r.sync.message : ''}` : '',
        updated: r.updatedAt ? new Date(r.updatedAt).toISOString() : '', problem: '', edited: '',
      });
    }
    for (const [row, msg] of problems) if (!(str(row.id) && working[str(row.id)])) out.push({ ...row, id: '', problem: msg });

    const snap = {}; for (const r of sorted) snap[r.id] = sig(fromSite(r));
    // a reservation whose sheet edit failed keeps its old snapshot, so the edit is tried again next run
    for (const [id] of problemById) if (snapshot[id] != null) snap[id] = snapshot[id];
    return { writes, rows: out, snapshot: snap, log };
  }

  /** Sheet values (2-D array incl. header) <-> row objects */
  function rowsFromValues(values) {
    return (values || []).slice(1).map((v) => { const o = {}; COLS.forEach((c, i) => { o[c.key] = v[i] == null ? '' : v[i]; }); return o; });
  }
  function valuesFromRows(rows) {
    return [COLS.map((c) => c.title), ...rows.map((r) => COLS.map((c) => (r[c.key] == null ? '' : r[c.key])))];
  }

  return { COLS, EDITABLE, merge, rowsFromValues, valuesFromRows, vlanKeyOf, sig, fromSite };
});

/* Tests for the Google Sheet ⇄ site merge (gsheet/merge.js). Run: node test/gsheet-merge.js */
'use strict';
const assert = require('assert');
const D = require('../public/dhcp-core.js');
const M = require('../gsheet/merge.js');
let passed = 0;
const t = (name, fn) => { try { fn(); passed++; } catch (e) { console.error('FAIL', name, '\n ', e.stack); process.exitCode = 1; } };

const V = D.DEFAULT_VLANS;
let n = 0; const newId = () => 'g' + (++n);
const base = { name: 'vMix PC 01', mac: 'aa:bb:cc:dd:ee:01', vlan: 'broadcast', ip: '10.70.30.2', host: 'vmix-pc-01', port: '', notes: '', status: 'planned', updatedAt: 1000 };
const run = (site, rows, snapshot, extra = {}) => M.merge({ vlans: V, site, rows, snapshot, now: 5000, newId, syncOn: false, ...extra });
/** what the sheet looks like after a clean run */
const settled = (site) => { const r = run(site, [], {}); return { rows: r.rows, snap: r.snapshot }; };

t('first run: site reservations fill an empty sheet, nothing written to the site', () => {
  const r = run({ a: base }, [], {});
  assert.deepStrictEqual(r.writes, {});
  assert.strictEqual(r.rows.length, 1);
  assert.strictEqual(r.rows[0].vlan, 'Broadcast');
  assert.strictEqual(r.rows[0].fqdn, 'vmix-pc-01.broadcast.dhcp.ablive.tech');
  assert.ok(r.snapshot.a);
});

t('no changes on either side: nothing to do', () => {
  const { rows, snap } = settled({ a: base });
  const r = run({ a: base }, rows, snap);
  assert.deepStrictEqual(r.writes, {});
  assert.deepStrictEqual(r.snapshot, snap);
});

t('new row in the sheet becomes a reservation, IP and hostname filled in', () => {
  const { rows, snap } = settled({ a: base });
  rows.push({ id: '', name: 'Riedel antenna 1', mac: '00-11-22-33-44-01', vlan: 'Comms', ip: '', host: '', port: 'port 21', notes: '' });
  const r = run({ a: base }, rows, snap);
  const w = r.writes['dhcp_res/g1'];
  assert.ok(w, JSON.stringify(r));
  assert.deepStrictEqual([w.mac, w.vlan, w.ip, w.host, w.port, w.status, w.updatedBy], ['00:11:22:33:44:01', 'comms', '10.70.50.2', 'riedel-antenna-1', 'port 21', 'planned', 'Google Sheet']);
  assert.ok(r.rows.find((x) => x.id === 'g1'));
});

t('VLAN can be typed as a name, an ID or a key', () => {
  assert.strictEqual(M.vlanKeyOf('broadcast', V), 'broadcast');
  assert.strictEqual(M.vlanKeyOf('30', V), 'broadcast');
  assert.strictEqual(M.vlanKeyOf('Broadcast', V), 'broadcast');
  assert.strictEqual(M.vlanKeyOf('nope', V), null);
});

t('edit in the sheet is pushed to the site', () => {
  const { rows, snap } = settled({ a: base });
  rows[0].ip = '10.70.30.9'; rows[0].edited = 6000;
  const r = run({ a: base }, rows, snap);
  assert.strictEqual(r.writes['dhcp_res/a'].ip, '10.70.30.9');
  assert.strictEqual(r.writes['dhcp_res/a'].createdAt, 5000); // base had none
});

t('with UniFi sync on, a key change sends the reservation back to planned; a notes change keeps Applied', () => {
  const applied = { ...base, status: 'applied', sync: { state: 'ok', at: 1 } };
  let { rows, snap } = settled({ a: applied });
  rows[0].ip = '10.70.30.9';
  let w = run({ a: applied }, rows, snap, { syncOn: true }).writes['dhcp_res/a'];
  assert.strictEqual(w.status, 'planned'); assert.strictEqual(w.sync, undefined);
  ({ rows, snap } = settled({ a: applied }));
  rows[0].notes = 'rack 2';
  w = run({ a: applied }, rows, snap, { syncOn: true }).writes['dhcp_res/a'];
  assert.strictEqual(w.status, 'applied'); assert.deepStrictEqual(w.sync, { state: 'ok', at: 1 });
});

t('edit on the site updates the row', () => {
  const { rows, snap } = settled({ a: base });
  const changed = { ...base, name: 'vMix PC One', updatedAt: 7000 };
  const r = run({ a: changed }, rows, snap);
  assert.deepStrictEqual(r.writes, {});
  assert.strictEqual(r.rows[0].name, 'vMix PC One');
});

t('changed in both places: the newer change wins', () => {
  let { rows, snap } = settled({ a: base });
  rows[0].notes = 'sheet'; rows[0].edited = 9000;
  let r = run({ a: { ...base, notes: 'site', updatedAt: 8000 } }, rows, snap);
  assert.strictEqual(r.writes['dhcp_res/a'].notes, 'sheet');
  ({ rows, snap } = settled({ a: base }));
  rows[0].notes = 'sheet'; rows[0].edited = 7000;
  r = run({ a: { ...base, notes: 'site', updatedAt: 8000 } }, rows, snap);
  assert.deepStrictEqual(r.writes, {});
  assert.strictEqual(r.rows[0].notes, 'site');
});

t('row deleted in the sheet deletes the reservation', () => {
  const { snap } = settled({ a: base });
  const r = run({ a: base }, [], snap);
  assert.strictEqual(r.writes['dhcp_res/a'], null);
  assert.strictEqual(r.rows.length, 0);
});

t('row deleted in the sheet but changed on the site since: the row comes back', () => {
  const { snap } = settled({ a: base });
  const r = run({ a: { ...base, notes: 'new', updatedAt: 9000 } }, [], snap);
  assert.deepStrictEqual(r.writes, {});
  assert.strictEqual(r.rows.length, 1);
});

t('deleted on the site: the row goes', () => {
  const { rows, snap } = settled({ a: base });
  const r = run({}, rows, snap);
  assert.deepStrictEqual(r.writes, {});
  assert.strictEqual(r.rows.length, 0);
});

t('deleted on the site but edited in the sheet since: re-added as new', () => {
  const { rows, snap } = settled({ a: base });
  rows[0].notes = 'still here'; rows[0].edited = 9000;
  const r = run({}, rows, snap);
  const ids = Object.keys(r.writes);
  assert.strictEqual(ids.length, 1); assert.notStrictEqual(ids[0], 'dhcp_res/a');
  assert.strictEqual(r.writes[ids[0]].notes, 'still here');
});

t('clearing every editable cell of a row deletes it', () => {
  const { rows, snap } = settled({ a: base });
  for (const k of M.EDITABLE) rows[0][k] = '';
  assert.strictEqual(run({ a: base }, rows, snap).writes['dhcp_res/a'], null);
});

t('bad rows are not saved and show the problem; retried next run', () => {
  const { rows, snap } = settled({ a: base });
  rows.push({ id: '', name: 'Dup', mac: 'aa:bb:cc:dd:ee:01', vlan: 'Broadcast' });           // duplicate MAC
  rows.push({ id: '', name: 'Wrong VLAN', mac: '00:00:00:00:00:77', vlan: 'Lighting' });    // unknown VLAN
  rows.push({ id: '', name: 'Out of range', mac: '00:00:00:00:00:78', vlan: 'Studio', ip: '10.70.10.150' }); // DHCP pool
  rows[0].ip = '10.70.99.5'; rows[0].edited = 9000;                                          // wrong subnet on an existing one
  const r = run({ a: base }, rows, snap);
  assert.deepStrictEqual(r.writes, {});
  const byName = Object.fromEntries(r.rows.map((x) => [x.name, x.problem]));
  assert.match(byName['Dup'], /Already reserved for vMix PC 01/);
  assert.match(byName['Wrong VLAN'], /isn't a VLAN/);
  assert.match(byName['Out of range'], /reserved range/);
  assert.match(byName['vMix PC 01'], /Must be inside 10\.70\.30\.0\/24/);
  assert.strictEqual(r.rows.find((x) => x.name === 'vMix PC 01').ip, '10.70.99.5'); // keeps what they typed
  assert.strictEqual(r.snapshot.a, snap.a); // so it's tried again
});

t('two new rows in one run get different free IPs', () => {
  const rows = [{ id: '', name: 'Cam 1', mac: '00:00:00:00:01:01', vlan: 'Broadcast' }, { id: '', name: 'Cam 2', mac: '00:00:00:00:01:02', vlan: 'Broadcast' }];
  const r = run({}, rows, {});
  assert.deepStrictEqual(Object.values(r.writes).map((w) => w.ip).sort(), ['10.70.30.2', '10.70.30.3']);
});

t('a copied row (same ID twice) is treated as a new reservation', () => {
  const { rows, snap } = settled({ a: base });
  rows.push({ ...rows[0], name: 'Copy', mac: '00:00:00:00:02:01', ip: '', host: '' });
  const r = run({ a: base }, rows, snap);
  const created = Object.entries(r.writes).filter(([k]) => k !== 'dhcp_res/a');
  assert.strictEqual(created.length, 1); assert.strictEqual(created[0][1].name, 'Copy');
});

t('a hostname typed in the sheet is replaced by one made from the name', () => {
  const r = run({}, [{ id: '', name: 'Stage Left Cam', mac: '00:00:00:00:03:01', vlan: 'Broadcast', host: 'My Custom Host' }], {});
  assert.strictEqual(Object.values(r.writes)[0].host, 'stage-left-cam');
  assert.strictEqual(r.rows[0].host, 'stage-left-cam');
});

t('renaming in the sheet renames the hostname too', () => {
  const { rows, snap } = settled({ a: base });
  rows[0].name = 'Replay PC'; rows[0].edited = 6000;
  const w = run({ a: base }, rows, snap).writes['dhcp_res/a'];
  assert.strictEqual(w.host, 'replay-pc');
});

t('sheet values round trip', () => {
  const rows = settled({ a: base }).rows;
  const back = M.rowsFromValues(M.valuesFromRows(rows));
  assert.strictEqual(back[0].mac, 'aa:bb:cc:dd:ee:01');
  assert.strictEqual(M.valuesFromRows(rows)[0][0], 'ID');
});

t('public/gsheet/Code.gs is up to date (run node tools/build-gs.js)', () => {
  const fs = require('fs'); const path = require('path');
  assert.strictEqual(fs.readFileSync(path.join(__dirname, '../public/gsheet/Code.gs'), 'utf8'), require('../tools/build-gs.js').build());
});

console.log(`${passed} Google Sheet merge tests passed${process.exitCode ? ', some FAILED' : ''}`);

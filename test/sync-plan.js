/* Tests for the UniFi sync planner (sync/plan.js). Run: node test/sync-plan.js */
'use strict';
const assert = require('assert');
const D = require('../public/dhcp-core.js');
const { plan, findImports, MARK, networkOf, vlanIdOf } = require('../sync/plan.js');
let passed = 0;
const t = (name, fn) => { try { fn(); passed++; } catch (e) { console.error('FAIL', name, '\n ', e.stack); process.exitCode = 1; } };

const V = D.DEFAULT_VLANS;
const NETS = [
  { _id: 'n-def', name: 'Default', purpose: 'corporate', ip_subnet: '10.70.1.1/24' },
  { _id: 'n-bc', name: 'Broadcast', purpose: 'corporate', vlan_enabled: true, vlan: 30, ip_subnet: '10.70.30.1/24' },
  { _id: 'n-wan', name: 'WAN', purpose: 'wan' },
];
const R = { a: { name: 'vMix 01', mac: 'aa:bb:cc:dd:ee:01', vlan: 'broadcast', ip: '10.70.30.2', host: 'vmix-01' } };

t('UniFi network helpers', () => {
  assert.strictEqual(networkOf('10.70.30.1/24'), '10.70.30.0/24');
  assert.strictEqual(vlanIdOf(NETS[0]), 1);
  assert.strictEqual(vlanIdOf(NETS[1]), 30);
  assert.strictEqual(vlanIdOf({ vlan_enabled: true, vlan: '40' }), 40);
});

t('new device is created with fixed IP, DNS record and marker', () => {
  const { writes, reports } = plan({ vlans: V, reservations: R, networks: NETS, users: [] });
  assert.strictEqual(writes.length, 1);
  assert.deepStrictEqual(writes[0].body, { mac: 'aa:bb:cc:dd:ee:01', name: 'vMix 01', use_fixedip: true, fixed_ip: '10.70.30.2', network_id: 'n-bc', local_dns_record_enabled: true, local_dns_record: 'vmix-01.broadcast.dhcp.ablive.tech', note: MARK, noted: true });
  assert.strictEqual(writes[0].op, 'create');
  assert.strictEqual(reports.a.state, 'ok');
});

t('known client is updated, keeping its existing note', () => {
  const users = [{ _id: 'u1', mac: 'AA:BB:CC:DD:EE:01', name: 'old', note: 'rack 2' }];
  const { writes } = plan({ vlans: V, reservations: R, networks: NETS, users });
  assert.strictEqual(writes[0].op, 'update'); assert.strictEqual(writes[0].id, 'u1');
  assert.strictEqual(writes[0].body.note, `rack 2 · ${MARK}`);
});

t('nothing to do when UniFi already matches', () => {
  const first = plan({ vlans: V, reservations: R, networks: NETS, users: [] }).writes[0].body;
  const { writes, reports } = plan({ vlans: V, reservations: R, networks: NETS, users: [{ _id: 'u1', ...first }] });
  assert.strictEqual(writes.length, 0); assert.strictEqual(reports.a.state, 'ok');
});

t('VLAN missing on the Dream Machine -> waiting, no writes', () => {
  const r = { b: { name: 'Antenna', mac: '00:11:22:33:44:55', vlan: 'comms', ip: '10.70.50.2', host: 'antenna' } };
  const { writes, reports } = plan({ vlans: V, reservations: r, networks: NETS, users: [] });
  assert.strictEqual(writes.length, 0);
  assert.strictEqual(reports.b.state, 'waiting'); assert.match(reports.b.message, /VLAN 50/);
});

t('VLAN ID exists but different subnet -> waiting with explanation', () => {
  const nets = [...NETS, { _id: 'n-x', purpose: 'corporate', vlan_enabled: true, vlan: 50, ip_subnet: '192.168.25.1/24' }];
  const r = { b: { name: 'Antenna', mac: '00:11:22:33:44:55', vlan: 'comms', ip: '10.70.50.2', host: 'antenna' } };
  assert.match(plan({ vlans: V, reservations: r, networks: nets, users: [] }).reports.b.message, /192\.168\.25\.0\/24/);
});

t('removed reservation releases only clients this sync manages', () => {
  const users = [
    { _id: 'm1', mac: 'aa:aa:aa:aa:aa:01', name: 'gone', use_fixedip: true, fixed_ip: '10.70.30.9', note: `spare · ${MARK}` },
    { _id: 'h1', mac: 'aa:aa:aa:aa:aa:02', name: 'hand-made', use_fixedip: true, fixed_ip: '10.70.30.10', note: '' },
  ];
  const { writes } = plan({ vlans: V, reservations: {}, networks: NETS, users });
  assert.strictEqual(writes.length, 1);
  assert.deepStrictEqual(writes[0], { op: 'update', id: 'm1', mac: 'aa:aa:aa:aa:aa:01', body: { use_fixedip: false, local_dns_record_enabled: false, note: 'spare', noted: true }, why: 'release gone (10.70.30.9)' });
});

t('IP already fixed by hand in UniFi for another device -> error, not overwritten', () => {
  const users = [{ _id: 'h1', mac: 'aa:aa:aa:aa:aa:02', name: 'Hand PC', use_fixedip: true, fixed_ip: '10.70.30.2', network_id: 'n-bc' }];
  const { writes, reports } = plan({ vlans: V, reservations: R, networks: NETS, users });
  assert.strictEqual(writes.length, 0);
  assert.strictEqual(reports.a.state, 'error'); assert.match(reports.a.message, /Hand PC/);
});

t('IP freed by a managed device being released can be reused in the same pass', () => {
  const users = [{ _id: 'm1', mac: 'aa:aa:aa:aa:aa:01', name: 'old box', use_fixedip: true, fixed_ip: '10.70.30.2', network_id: 'n-bc', note: MARK }];
  const { writes, reports } = plan({ vlans: V, reservations: R, networks: NETS, users });
  assert.strictEqual(reports.a.state, 'ok');
  assert.deepStrictEqual(writes.map((w) => w.op + ':' + (w.id || w.mac)), ['update:m1', 'create:aa:bb:cc:dd:ee:01']); // release first
});

t('two reservations clashing on the site are both reported', () => {
  const r = { ...R, b: { ...R.a, name: 'dup', ip: '10.70.30.3', host: 'dup' } };
  const { writes, reports } = plan({ vlans: V, reservations: r, networks: NETS, users: [] });
  assert.strictEqual(writes.length, 0);
  assert.strictEqual(reports.a.state, 'error'); assert.strictEqual(reports.b.state, 'error');
});

t('Guest VLAN has no domain: DNS record is the bare hostname', () => {
  const nets = [...NETS, { _id: 'n-g', purpose: 'guest', vlan_enabled: true, vlan: 99, ip_subnet: '10.70.99.1/24' }];
  const r = { g: { name: 'Printer', mac: '00:11:22:33:44:66', vlan: 'guest', ip: '10.70.99.5', host: 'printer' } };
  assert.strictEqual(plan({ vlans: V, reservations: r, networks: nets, users: [] }).writes[0].body.local_dns_record, 'printer');
});

// ---------------------------------------------------------------- reservations already on the Dream Machine
const hand = (o) => ({ _id: 'u-' + o.mac, use_fixedip: true, network_id: 'n-bc', ...o });

t('a fixed IP set up by hand in UniFi is brought in as a reservation for that device', () => {
  const users = [hand({ mac: 'AA:BB:CC:00:00:01', name: 'Replay PC', fixed_ip: '10.70.30.150', note: 'rack 3' })];
  const { imports, skipped } = findImports({ vlans: V, reservations: {}, networks: NETS, users, now: 5 });
  assert.strictEqual(skipped.length, 0);
  assert.strictEqual(imports.length, 1);
  assert.strictEqual(imports[0].id, 'unifi-aabbcc000001');
  assert.deepStrictEqual(imports[0].rec, { name: 'Replay PC', mac: 'aa:bb:cc:00:00:01', vlan: 'broadcast', ip: '10.70.30.150', host: 'replay-pc', port: '', notes: 'rack 3', status: 'planned', fromUnifi: '10.70.30.150', createdAt: 5, updatedAt: 5, updatedBy: 'UniFi sync' });
  // it's outside .2-.99 but valid, because that's where UniFi already had it
  assert.deepStrictEqual(D.reservationProblems(imports[0].rec, V, {}), {});
  // ...until someone moves it: then the normal range applies
  assert.ok(D.reservationProblems({ ...imports[0].rec, ip: '10.70.30.151' }, V, {}).ip);
});

t('once brought in, the normal sync takes it over (marks it) without changing the device', () => {
  const users = [hand({ mac: 'aa:bb:cc:00:00:01', name: 'Replay PC', fixed_ip: '10.70.30.150' })];
  const { imports } = findImports({ vlans: V, reservations: {}, networks: NETS, users });
  const res = { [imports[0].id]: imports[0].rec };
  const { writes, reports } = plan({ vlans: V, reservations: res, networks: NETS, users });
  assert.strictEqual(reports[imports[0].id].state, 'ok');
  assert.strictEqual(writes.length, 1);
  assert.strictEqual(writes[0].op, 'update');
  assert.strictEqual(writes[0].body.fixed_ip, '10.70.30.150');
  assert.strictEqual(writes[0].body.note, MARK);
  // and the next pass brings in nothing more (it's marked and on the site)
  const after = [{ ...users[0], ...writes[0].body }];
  assert.strictEqual(findImports({ vlans: V, reservations: res, networks: NETS, users: after }).imports.length, 0);
});

t('deleting a brought-in reservation on the site releases it, and it is not brought back', () => {
  const marked = [hand({ mac: 'aa:bb:cc:00:00:01', name: 'Replay PC', fixed_ip: '10.70.30.150', note: MARK })];
  assert.strictEqual(findImports({ vlans: V, reservations: {}, networks: NETS, users: marked }).imports.length, 0);
  const { writes } = plan({ vlans: V, reservations: {}, networks: NETS, users: marked });
  assert.strictEqual(writes[0].body.use_fixedip, false);
});

t('devices the site already has, and DHCP-only clients, are not brought in', () => {
  const users = [
    hand({ mac: 'aa:bb:cc:dd:ee:01', name: 'vMix 01 old', fixed_ip: '10.70.30.50' }), // same MAC as R.a: the site wins
    { _id: 'x', mac: 'aa:bb:cc:00:00:09', name: 'Phone', use_fixedip: false },
    { _id: 'y', mac: 'aa:bb:cc:00:00:0a', name: 'Laptop' },
  ];
  const { imports, skipped } = findImports({ vlans: V, reservations: R, networks: NETS, users });
  assert.strictEqual(imports.length, 0); assert.strictEqual(skipped.length, 0);
});

t('fixed IPs on networks the site does not have are left alone and listed', () => {
  const users = [hand({ mac: 'aa:bb:cc:00:00:02', name: 'Old box', fixed_ip: '192.168.0.207', network_id: 'n-old' })];
  const { imports, skipped } = findImports({ vlans: V, reservations: {}, networks: [...NETS, { _id: 'n-old', purpose: 'corporate', ip_subnet: '192.168.0.1/24' }], users });
  assert.strictEqual(imports.length, 0);
  assert.strictEqual(skipped.length, 1); assert.match(skipped[0].why, /isn't on one of the site's VLANs/);
});

t('an IP the site has already given to another device is not brought in', () => {
  const users = [hand({ mac: 'aa:bb:cc:00:00:03', name: 'Squatter', fixed_ip: '10.70.30.2' })]; // R.a has .2
  const { imports, skipped } = findImports({ vlans: V, reservations: R, networks: NETS, users });
  assert.strictEqual(imports.length, 0);
  assert.match(skipped[0].why, /Already used by vMix 01/);
});

t('names are made unique (they become hostnames), and blank names get one', () => {
  const users = [
    hand({ mac: 'aa:bb:cc:00:00:04', name: 'vMix 01', fixed_ip: '10.70.30.10' }), // clashes with R.a's hostname
    hand({ mac: 'aa:bb:cc:00:00:05', name: 'vMix 01', fixed_ip: '10.70.30.11' }),
    hand({ mac: 'aa:bb:cc:00:00:06', name: '', hostname: '', fixed_ip: '10.70.30.12' }),
    hand({ mac: 'aa:bb:cc:00:00:07', hostname: 'ATEM-Mini', fixed_ip: '10.70.30.13' }),
  ];
  const names = findImports({ vlans: V, reservations: R, networks: NETS, users }).imports.map((i) => `${i.rec.name}|${i.rec.host}`);
  assert.deepStrictEqual(names, ['vMix 01 2|vmix-01-2', 'vMix 01 3|vmix-01-3', 'aa:bb:cc:00:00:06|aa-bb-cc-00-00-06', 'ATEM-Mini|atem-mini']);
});

t('a fixed IP with no network recorded is matched by its address', () => {
  const users = [hand({ mac: 'aa:bb:cc:00:00:08', name: 'Cam', fixed_ip: '10.70.30.20', network_id: undefined })];
  const { imports } = findImports({ vlans: V, reservations: {}, networks: NETS, users });
  assert.strictEqual(imports[0].rec.vlan, 'broadcast');
});

console.log(`${passed} sync planner tests passed${process.exitCode ? ', some FAILED' : ''}`);

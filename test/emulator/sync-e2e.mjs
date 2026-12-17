import { initializeApp } from 'firebase/app';
import { getAuth, connectAuthEmulator, signInAnonymously } from 'firebase/auth';
import { getDatabase, connectDatabaseEmulator, ref, get, set, update, remove } from 'firebase/database';
import { createHash } from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { createRequire } from 'module';
import { startMockUdm } from './mock-udm.mjs';
const require = createRequire(import.meta.url);
const D = require('../../public/dhcp-core.js');
const run = promisify(execFile);
const H = (pw) => createHash('sha256').update('ablive-dhcp:v1:' + pw).digest('hex');
const cfg = { apiKey: 'demo-key', projectId: 'demo-dhcp', databaseURL: 'http://127.0.0.1:9000/?ns=demo-dhcp' };
const app = initializeApp(cfg); const auth = getAuth(app); connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
const db = getDatabase(app); connectDatabaseEmulator(db, '127.0.0.1', 9000); await signInAnonymously(auth);
const R = (p) => ref(db, p); const uid = auth.currentUser.uid;
const udm = startMockUdm(8443, 'udm-key-123');
let fails = 0; const check = (label, cond) => { console.log(cond ? '  ok   ' : '  FAIL ', label); if (!cond) fails++; };
const KEY = 'abdhcp_testkey';
const env = { ...process.env, DHCP_ENV_FILE: '/nonexistent', DHCP_SYNC_KEY: KEY, FIREBASE_API_KEY: 'demo-key', FIREBASE_DATABASE_URL: 'http://127.0.0.1:9000/?ns=demo-dhcp', FIREBASE_AUTH_EMULATOR: 'http://127.0.0.1:9099', UNIFI_URL: 'http://127.0.0.1:8443', UNIFI_API_KEY: 'udm-key-123', STATE_DIR: './.state' };
const sync = async (extraEnv = {}, args = ['--once']) => { const r = await run('node', ['../../sync/sync.js', ...args], { env: { ...env, ...extraEnv } }).catch((e) => e); return (r.stdout || '') + (r.stderr || ''); };

// site set up as Head Admin
await update(R('/'), { 'dhcp_secret/head': H('HeadPass123'), 'dhcp_meta/ready': true, [`dhcp_sessions/${uid}/head`]: H('HeadPass123') });
await set(R('dhcp_vlans'), D.DEFAULT_VLANS);
await update(R('/'), { 'dhcp_secret/sync': H(KEY), 'dhcp_sync/keySetAt': Date.now() });
await update(R('/'), {
  'dhcp_res/r1': { name: 'vMix PC 01', mac: 'aa:bb:cc:dd:ee:01', vlan: 'broadcast', ip: '10.70.30.2', host: 'vmix-pc-01', status: 'planned' },
  'dhcp_res/r2': { name: 'Riedel antenna 1', mac: 'aa:bb:cc:dd:ee:02', vlan: 'comms', ip: '10.70.50.2', host: 'riedel-antenna-1', status: 'planned' },
  'dhcp_res/r3': { name: 'Clash NAS', mac: 'aa:bb:cc:dd:ee:03', vlan: 'studio', ip: '10.70.10.50', host: 'clash-nas', status: 'planned' },
});

// a reservation already set up by hand on the Dream Machine, on a VLAN the site has
udm.st.users.push({ _id: 'u-replay', mac: 'AA:BB:CC:00:00:77', name: 'Replay PC', use_fixedip: true, fixed_ip: '10.70.30.150', network_id: 'n-bc', note: 'rack 3' });

console.log('1. sync switched off');
let out = await sync();
const st1 = (await get(R('dhcp_sync/status'))).val();
check('checks in with the site', st1 && st1.lastSeen > 0 && st1.udmOk === true && st1.udmVersion === '10.1.68');
check('changes nothing on the Dream Machine', udm.st.log.length === 0);
check('reservations untouched', (await get(R('dhcp_res/r1/status'))).val() === 'planned');
check('nothing brought in from UniFi while off', !(await get(R('dhcp_res/unifi-aabbcc000077'))).exists());

console.log('2. dry run with sync off still only reports');
out = await sync({}, ['--dry-run']);
check('dry run lists the change', /would add vMix PC 01/.test(out));
check('dry run changed nothing', udm.st.log.length === 0);

console.log('3. sync switched on');
await set(R('dhcp_sync/config'), { enabled: true });
out = await sync();
const u1 = udm.st.users.find((u) => u.mac === 'aa:bb:cc:dd:ee:01');
check('vMix PC created with fixed IP on Broadcast', u1 && u1.use_fixedip && u1.fixed_ip === '10.70.30.2' && u1.network_id === 'n-bc');
check('local DNS record set', u1 && u1.local_dns_record_enabled && u1.local_dns_record === 'vmix-pc-01.broadcast.dhcp.ablive.tech');
const res = (await get(R('dhcp_res'))).val();
check('vMix PC marked Applied', res.r1.status === 'applied' && res.r1.sync.state === 'ok');
check('Riedel waits for VLAN 50', res.r2.status === 'planned' && res.r2.sync.state === 'waiting' && /VLAN 50/.test(res.r2.sync.message));
check('hand-made NAS IP clash reported, not overwritten', res.r3.sync.state === 'error' && /Hand-made NAS/.test(res.r3.sync.message) && udm.st.users.find((u) => u._id === 'u-hand').mac === '11:22:33:44:55:66');
check('reservation data itself untouched', res.r1.name === 'vMix PC 01' && res.r1.ip === '10.70.30.2');

console.log('3b. reservation already on the Dream Machine');
const imp = res['unifi-aabbcc000077'];
check('brought in as a reservation for that device', imp && imp.name === 'Replay PC' && imp.mac === 'aa:bb:cc:00:00:77' && imp.vlan === 'broadcast' && imp.ip === '10.70.30.150' && imp.host === 'replay-pc' && imp.fromUnifi === '10.70.30.150' && imp.notes === 'rack 3');
check('shown as Applied', imp && imp.status === 'applied' && imp.sync && imp.sync.state === 'ok');
const ur = udm.st.users.find((u) => u._id === 'u-replay');
check('same IP kept in UniFi, now managed, DNS record added', ur.fixed_ip === '10.70.30.150' && ur.note === 'rack 3 · Managed by dhcp.ablive.tech' && ur.local_dns_record === 'replay-pc.broadcast.dhcp.ablive.tech');
check('hand-made NAS clashing with a site reservation is not brought in', !Object.values(res).some((r) => r.mac === '11:22:33:44:55:66'));
const st3 = (await get(R('dhcp_sync/status'))).val();
check('status says what was brought in and what was left', /1 brought in from UniFi/.test(st3.message) && Array.isArray(st3.unifiOnly) && /Hand-made NAS: .*Already used by Clash NAS/.test(st3.unifiOnly[0]));
check('it passes the same checks as one typed in', Object.keys(D.reservationProblems(imp, D.DEFAULT_VLANS, res, 'unifi-aabbcc000077')).length === 0);

console.log('4. second pass makes no changes');
const before = udm.st.log.length; out = await sync();
check('idempotent', udm.st.log.length === before);

console.log('5. edit + delete on the site');
await update(R('dhcp_res/r1'), { ip: '10.70.30.7', status: 'planned', sync: null });
out = await sync();
check('IP change pushed to UniFi', udm.st.users.find((u) => u.mac === 'aa:bb:cc:dd:ee:01').fixed_ip === '10.70.30.7');
await remove(R('dhcp_res/r1'));
out = await sync();
const u1b = udm.st.users.find((u) => u.mac === 'aa:bb:cc:dd:ee:01');
check('deleted reservation released on UniFi', u1b && u1b.use_fixedip === false && u1b.local_dns_record_enabled === false && !u1b.note.includes('Managed'));
check('hand-made client never touched', udm.st.users.find((u) => u._id === 'u-hand').use_fixedip === true);
await remove(R('dhcp_res/unifi-aabbcc000077'));
out = await sync();
const urb = udm.st.users.find((u) => u._id === 'u-replay');
check('deleting a brought-in reservation releases it in UniFi', urb.use_fixedip === false && urb.note === 'rack 3');
out = await sync();
check('and it is not brought back', !(await get(R('dhcp_res/unifi-aabbcc000077'))).exists());

console.log('6. VLAN appears on the Dream Machine later');
udm.st.networks.push({ _id: 'n-cm', name: 'Comms', purpose: 'corporate', vlan_enabled: true, vlan: 50, ip_subnet: '10.70.50.1/24' });
out = await sync();
check('waiting reservation now applied', (await get(R('dhcp_res/r2/status'))).val() === 'applied');

console.log('7. what the sync key can NOT do');
const app2 = initializeApp(cfg, 'sync'); const a2 = getAuth(app2); connectAuthEmulator(a2, 'http://127.0.0.1:9099', { disableWarnings: true });
const db2 = getDatabase(app2); connectDatabaseEmulator(db2, '127.0.0.1', 9000); await signInAnonymously(a2);
const S = (p) => ref(db2, p);
await set(S(`dhcp_sessions/${a2.currentUser.uid}/sync`), H(KEY));
const denied = async (label, p) => { try { await p; check(label + ' (should be denied)', false); } catch { check(label + ' denied', true); } };
await denied('sync renames a reservation', set(S('dhcp_res/r2/name'), 'x'));
await denied('sync changes an IP', set(S('dhcp_res/r2/ip'), '10.70.50.9'));
await denied('sync adds a reservation', set(S('dhcp_res/new'), { name: 'x', mac: 'aa:bb:cc:dd:ee:09', vlan: 'comms', ip: '10.70.50.9', host: 'x' }));
await denied('sync deletes a reservation', remove(S('dhcp_res/r2')));
await denied('sync adds one claiming UniFi with a different IP', set(S('dhcp_res/unifi-x1'), { name: 'x', mac: 'aa:bb:cc:dd:ee:19', vlan: 'comms', ip: '10.70.50.19', host: 'x', fromUnifi: '10.70.50.20' }));
await denied('sync overwrites an existing reservation by claiming UniFi', set(S('dhcp_res/r2'), { name: 'x', mac: 'aa:bb:cc:dd:ee:02', vlan: 'comms', ip: '10.70.50.2', host: 'x', fromUnifi: '10.70.50.2' }));
try { await set(S('dhcp_res/unifi-ok1'), { name: 'From UDM', mac: 'aa:bb:cc:dd:ee:21', vlan: 'comms', ip: '10.70.50.150', host: 'from-udm', fromUnifi: '10.70.50.150' }); check('sync may add a reservation found on the Dream Machine', true); }
catch { check('sync may add a reservation found on the Dream Machine', false); }
await denied('sync switches itself on/off', set(S('dhcp_sync/config'), { enabled: false }));
await denied('sync edits VLANs', set(S('dhcp_vlans/comms/name'), 'x'));
await denied('sync reads secrets', get(S('dhcp_secret')));
await denied('sync creates a ghost reservation via its sync note', set(S('dhcp_res/ghost/sync'), { state: 'ok', at: 1 }));
await denied('sync sets a bad status', set(S('dhcp_res/r2/status'), 'hacked'));

console.log('8. wrong sync key');
out = await sync({ DHCP_SYNC_KEY: 'wrong', STATE_DIR: './.state2' });
check('wrong key refused with a clear message', /rejected the sync key/.test(out));

console.log(fails ? `${fails} FAILED` : 'all sync end-to-end checks passed');
udm.close(); process.exit(fails ? 1 : 0);

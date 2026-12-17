// Runs the real Code.gs (as built for the emulator) against the Firebase emulator, with mocked Apps Script services.
import { initializeApp } from 'firebase/app';
import { getAuth, connectAuthEmulator, signInAnonymously } from 'firebase/auth';
import { getDatabase, connectDatabaseEmulator, ref, get, set, update, remove } from 'firebase/database';
import { createHash } from 'crypto';
import vm from 'vm';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const D = require('../../public/dhcp-core.js');
const { build } = require('../../tools/build-gs.js');
const { makeGlobals } = require('./apps-script-mock.js');
const H = (pw) => createHash('sha256').update('ablive-dhcp:v1:' + pw).digest('hex');
const cfg = { apiKey: 'demo-key', projectId: 'demo-dhcp', databaseURL: 'http://127.0.0.1:9000/?ns=demo-dhcp' };
const client = async (name) => { const app = initializeApp(cfg, name); const a = getAuth(app); connectAuthEmulator(a, 'http://127.0.0.1:9099', { disableWarnings: true }); const db = getDatabase(app); connectDatabaseEmulator(db, '127.0.0.1', 9000); await signInAnonymously(a); return { uid: a.currentUser.uid, R: (p) => ref(db, p) }; };
let fails = 0; const check = (label, cond) => { console.log(cond ? '  ok   ' : '  FAIL ', label); if (!cond) fails++; };

const head = await client('head'), guest = await client('guest');
const SHEET_ID = 'TestSpreadsheetId_1234567890abcdef';
const KEY = 'absheet_' + 'ab'.repeat(24);
await update(head.R('/'), { 'dhcp_secret/head': H('HeadPass123'), 'dhcp_meta/ready': true, [`dhcp_sessions/${head.uid}/head`]: H('HeadPass123') });
await set(head.R('dhcp_vlans'), D.DEFAULT_VLANS);
await update(head.R('/'), { 'dhcp_secret/guest': H('TexGuest'), 'dhcp_secret/sheet': H(KEY), 'dhcp_gsheet/keySetAt': Date.now() });
await set(head.R('dhcp_gsheet/config'), { url: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`, spreadsheetId: SHEET_ID });
await set(head.R('dhcp_res/r1'), { name: 'vMix PC 01', mac: 'aa:bb:cc:dd:ee:01', vlan: 'broadcast', ip: '10.70.30.2', host: 'vmix-pc-01', status: 'planned', updatedAt: 1000 });
await set(guest.R(`dhcp_sessions/${guest.uid}/guest`), H('TexGuest'));

// load the real Apps Script into a sandbox with mocked Google services
const code = build({ firebase: { apiKey: 'demo-key', databaseURL: 'http://127.0.0.1:9000/?ns=demo-dhcp', authEmulator: 'http://127.0.0.1:9099' } });
const G = makeGlobals({ spreadsheetId: SHEET_ID });
const sandbox = { ...G, console, Date, JSON, Math, Object, Array, String, Number, Error, RegExp, Map, Set, encodeURIComponent };
vm.createContext(sandbox); vm.runInContext(code, sandbox);
sandbox.PropertiesService.getScriptProperties().setProperties({ keyHash: createHash('sha256').update('ablive-dhcp:v1:' + KEY).digest('hex'), snapshot: '{}' });
const runSync = () => vm.runInContext('runSync_()', sandbox);
const sheet = () => G.sheets.get('Reservations');
const rowsOf = () => sandbox.DHCPMerge.rowsFromValues(sheet().getRange(1, 1, Math.max(1, sheet().getLastRow()), 14).getValues());
const setRow = (i, obj) => { const C = sandbox.DHCPMerge.COLS; const r = sheet().getRange(i + 2, 1, 1, C.length); const v = r.getValues()[0]; C.forEach((c, j) => { if (c.key in obj) v[j] = obj[c.key]; }); r.setValues([v]); };

console.log('1. first sync fills the sheet');
let out = runSync();
check('sync ran: ' + out.message, out.ok);
let rows = rowsOf();
check('row for vMix PC 01 with VLAN name and full hostname', rows.length === 1 && rows[0].vlan === 'Broadcast' && rows[0].fqdn === 'vmix-pc-01.broadcast.dhcp.ablive.tech' && rows[0].id === 'r1');
check('VLANs reference tab made', G.sheets.get('VLANs').getLastRow() === 8);
const st = (await get(head.R('dhcp_gsheet/status'))).val();
check('reports status to the Head Admin', st && st.ok === true && st.spreadsheetId === SHEET_ID && st.rows === 1);

console.log('2. edits and a new row in the sheet');
setRow(0, { ip: '10.70.30.9', edited: Date.now() });
setRow(1, { name: 'Riedel antenna 1', mac: '00-11-22-33-44-01', vlan: 'Comms', port: 'port 21' });
out = runSync();
let res = (await get(head.R('dhcp_res'))).val();
check('IP change saved on the site', res.r1.ip === '10.70.30.9' && res.r1.updatedBy === 'Google Sheet');
const newId = Object.keys(res).find((k) => k !== 'r1');
check('new row became a reservation with IP + hostname filled', newId && res[newId].ip === '10.70.50.2' && res[newId].host === 'riedel-antenna-1' && res[newId].mac === '00:11:22:33:44:01');
rows = rowsOf();
check('new row now carries its ID in the sheet', rows.some((r) => r.id === newId));

console.log('3. change on the site shows in the sheet');
await update(head.R('dhcp_res/r1'), { name: 'vMix PC One', updatedAt: Date.now() + 5000 });
runSync();
check('sheet row renamed', rowsOf().find((r) => r.id === 'r1').name === 'vMix PC One');

console.log('4. a bad row is not saved and shows why');
const n = rowsOf().length;
setRow(n, { name: 'Clash', mac: 'aa:bb:cc:dd:ee:01', vlan: 'Broadcast' });
runSync();
const clash = rowsOf().find((r) => r.name === 'Clash');
check('problem shown in the sheet', clash && /Already reserved/.test(clash.problem));
check('nothing extra on the site', Object.keys((await get(head.R('dhcp_res'))).val()).length === 2);

console.log('5. deleting a row deletes the reservation');
const C = sandbox.DHCPMerge.COLS;
const vals = sheet().getRange(1, 1, sheet().getLastRow(), C.length).getValues().filter((v, i) => i === 0 || v[0] !== newId);
sheet().clearContents(); sheet().getRange(1, 1, vals.length, C.length).setValues(vals);
runSync();
check('Riedel deleted on the site', !(await get(head.R(`dhcp_res/${newId}`))).exists());

console.log('6. only the sheet set on the site syncs');
await set(head.R('dhcp_gsheet/config'), { url: 'https://docs.google.com/spreadsheets/d/AnotherSheetId_0000000000000/edit', spreadsheetId: 'AnotherSheetId_0000000000000' });
setRow(0, { notes: 'should not sync', edited: Date.now() + 99999 });
out = runSync();
check('refuses: ' + out.message, !out.ok && /isn't the sheet/.test(out.message));
check('site untouched', !(await get(head.R('dhcp_res/r1/notes'))).val());
await set(head.R('dhcp_gsheet/config'), { url: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`, spreadsheetId: SHEET_ID });

console.log('7. guests can\'t see anything about the sheet');
const denied = async (label, p) => { try { await p; check(label + ' (should be denied)', false); } catch { check(label + ' denied', true); } };
await denied('guest reads the sheet link', get(guest.R('dhcp_gsheet/config')));
await denied('guest reads the sheet status', get(guest.R('dhcp_gsheet/status')));
await denied('guest changes the sheet link', set(guest.R('dhcp_gsheet/config'), { url: 'x', spreadsheetId: 'GuestsOwnSheet_000000000000' }));
await denied('guest reads the sheet key', get(guest.R('dhcp_secret/sheet')));

console.log('8. what the sheet key can NOT do');
const sk = await client('sheetkey');
await set(sk.R(`dhcp_sessions/${sk.uid}/sheet`), H(KEY));
await denied('sheet changes which sheet syncs', set(sk.R('dhcp_gsheet/config'), { url: 'x', spreadsheetId: 'AnotherSheetId_0000000000000' }));
await denied('sheet edits VLANs', set(sk.R('dhcp_vlans/comms/name'), 'x'));
await denied('sheet switches UniFi sync on', set(sk.R('dhcp_sync/config'), { enabled: true }));
await denied('sheet reads secrets', get(sk.R('dhcp_secret')));
await denied('sheet changes the guest password', set(sk.R('dhcp_secret/guest'), H('x')));
let ok = true; try { await set(sk.R('dhcp_res/zz'), { name: 'Bad', mac: 'zz', vlan: 'comms', ip: '10.70.50.9', host: 'bad' }); ok = false; } catch { /* denied */ }
check('sheet can\'t save an invalid reservation', ok);

console.log('9. wrong sheet key');
sandbox.PropertiesService.getScriptProperties().setProperties({ keyHash: H('absheet_wrong'), unlocked: '', idToken: '' });
out = runSync();
check('refused with a clear message', !out.ok && /didn't accept the sheet key/.test(out.message));

console.log(fails ? `${fails} FAILED` : 'all Google Sheet end-to-end checks passed');
process.exit(fails ? 1 : 0);

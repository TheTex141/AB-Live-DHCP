/* ===================================================================================== AB LIVE DHCP — Google Sheet sync
   Keeps this spreadsheet and dhcp.ablive.tech in step, both ways, every minute. Runs inside Google: nothing to host.

   Set up (Head Admin): on dhcp.ablive.tech → Google Sheet tab, paste this sheet's link and make a sheet key. Then here:
   Extensions → Apps Script → replace everything with this file → Save → reload the sheet →
   menu "AB LIVE DHCP" → "Connect…" → paste the sheet key → allow the permissions Google asks for.

   The sheet key is stored only as a hash, in this script's private properties. The script only syncs while this is
   the sheet set on the site; change or clear it there and it stops. */

var SHEET_NAME = 'Reservations';
var VLAN_SHEET = 'VLANs';
var PROPS = PropertiesService.getScriptProperties();

function onOpen() {
  SpreadsheetApp.getUi().createMenu('AB LIVE DHCP')
    .addItem('Connect to dhcp.ablive.tech…', 'connect')
    .addItem('Sync now', 'syncNow')
    .addSeparator()
    .addItem('Disconnect', 'disconnect')
    .addToUi();
}

/** Simple trigger: notes when a row was edited, so "newest change wins" works. Needs no permissions. */
function onEdit(e) {
  var r = e && e.range;
  if (!r || r.getSheet().getName() !== SHEET_NAME || r.getLastRow() < 2) return;
  var editedCol = DHCPMerge.COLS.length; // last column
  var lastEditable = 0; DHCPMerge.COLS.forEach(function (c, i) { if (!c.auto) lastEditable = i + 1; });
  if (r.getColumn() > lastEditable) return; // only the editable columns count
  var first = Math.max(2, r.getRow()), n = r.getLastRow() - first + 1;
  var stamp = []; for (var i = 0; i < n; i++) stamp.push([Date.now()]);
  r.getSheet().getRange(first, editedCol, n, 1).setValues(stamp);
}

function connect() {
  var ui = SpreadsheetApp.getUi();
  var res = ui.prompt('Connect to dhcp.ablive.tech', 'Paste the sheet key from dhcp.ablive.tech → Google Sheet → Make a sheet key:', ui.ButtonSet.OK_CANCEL);
  if (res.getSelectedButton() !== ui.Button.OK) return;
  var key = String(res.getResponseText() || '').trim();
  if (!/^absheet_[0-9a-f]{48}$/.test(key)) { ui.alert('That doesn\'t look like a sheet key. It starts with "absheet_".'); return; }
  PROPS.setProperties({ keyHash: sha256_('ablive-dhcp:v1:' + key), snapshot: '{}' });
  PROPS.deleteProperty('idToken'); PROPS.deleteProperty('refreshToken'); PROPS.deleteProperty('uid');
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'syncTimer') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('syncTimer').timeBased().everyMinutes(1).create();
  var out = runSync_();
  ui.alert(out.ok ? 'Connected. The sheet now syncs with dhcp.ablive.tech every minute.\n\n' + out.message : 'Not connected yet: ' + out.message);
}

function disconnect() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'syncTimer') ScriptApp.deleteTrigger(t); });
  PROPS.deleteAllProperties();
  SpreadsheetApp.getUi().alert('Disconnected. The rows stay in the sheet but no longer sync.');
}

function syncNow() {
  var out = runSync_();
  SpreadsheetApp.getUi().alert(out.message);
}
function syncTimer() { runSync_(); }

/* ------------------------------------------------------------------ Firebase (REST) */
function sha256_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map(function (b) { return ((b + 256) % 256).toString(16); }).map(function (h) { return h.length < 2 ? '0' + h : h; }).join('');
}
function http_(method, url, body) {
  var opt = { method: method, muteHttpExceptions: true, contentType: 'application/json' };
  if (body !== undefined) opt.payload = JSON.stringify(body);
  var r = UrlFetchApp.fetch(url, opt);
  var text = r.getContentText(), json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { /* not JSON */ }
  return { code: r.getResponseCode(), json: json, text: text };
}
function authUrl_(u) { return DHCP_FIREBASE.authEmulator ? DHCP_FIREBASE.authEmulator + '/' + u.replace('https://', '') : u; }
function signIn_() {
  var p = PROPS.getProperties(), now = Date.now();
  if (p.idToken && Number(p.expires) > now) return p;
  var r;
  if (p.refreshToken) {
    r = http_('post', authUrl_('https://securetoken.googleapis.com/v1/token?key=' + DHCP_FIREBASE.apiKey), { grant_type: 'refresh_token', refresh_token: p.refreshToken });
    if (r.code === 200) {
      PROPS.setProperties({ idToken: r.json.id_token, refreshToken: r.json.refresh_token, uid: r.json.user_id, expires: String(now + (Number(r.json.expires_in) - 300) * 1000), unlocked: '' });
      return PROPS.getProperties();
    }
  }
  r = http_('post', authUrl_('https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=' + DHCP_FIREBASE.apiKey), { returnSecureToken: true });
  if (r.code !== 200) throw new Error('Could not sign in to the site (' + r.code + ')');
  PROPS.setProperties({ idToken: r.json.idToken, refreshToken: r.json.refreshToken, uid: r.json.localId, expires: String(now + (Number(r.json.expiresIn) - 300) * 1000), unlocked: '' });
  return PROPS.getProperties();
}
function dbUrl_(path, token) {
  var base = DHCP_FIREBASE.databaseURL.replace(/\/?(\?.*)?$/, '');
  var q = DHCP_FIREBASE.databaseURL.indexOf('?') >= 0 ? DHCP_FIREBASE.databaseURL.slice(DHCP_FIREBASE.databaseURL.indexOf('?') + 1) + '&' : '';
  return base + '/' + path + '.json?' + q + 'auth=' + encodeURIComponent(token);
}
function db_(method, path, body) {
  var p = signIn_();
  if (p.unlocked !== '1') {
    var u = http_('put', dbUrl_('dhcp_sessions/' + p.uid + '/sheet', p.idToken), p.keyHash);
    if (u.code !== 200) { var e = new Error('The site didn\'t accept the sheet key. Make a new one on dhcp.ablive.tech → Google Sheet, then AB LIVE DHCP → Connect… here.'); e.badKey = true; throw e; }
    PROPS.setProperty('unlocked', '1');
  }
  var r = http_(method, dbUrl_(path, p.idToken), body);
  if (r.code === 401 || r.code === 403) { PROPS.setProperty('unlocked', ''); throw new Error('The site refused ' + method.toUpperCase() + ' ' + path + '. If the sheet key was changed, reconnect.'); }
  if (r.code >= 300) throw new Error('Site ' + method.toUpperCase() + ' ' + path + ' failed (' + r.code + '): ' + r.text.slice(0, 200));
  return r.json;
}

/* ------------------------------------------------------------------ the sheet */
function ensureSheets_(ss, vlans) {
  var C = DHCPMerge.COLS, sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAME, 0);
    sh.getRange(1, 1, 1, C.length).setValues([C.map(function (c) { return c.title; })]).setFontWeight('bold').setBackground('#141821').setFontColor('#ffffff');
    sh.setFrozenRows(1);
    sh.hideColumns(C.length); // "Edited"
    sh.hideColumns(1);        // "ID"
    for (var i = 0; i < C.length; i++) if (C[i].auto) sh.getRange(1, i + 1, sh.getMaxRows(), 1).setFontColor('#8A8D93');
    var prot = sh.getRange(1, 1, 1, C.length).protect(); prot.setDescription('AB LIVE DHCP headings'); prot.setWarningOnly(true);
  }
  // VLAN column: drop-down of the site's VLANs
  var names = DHCP.sortedVlans(vlans).map(function (e) { return e[1].name; });
  if (names.length) sh.getRange(2, 4, sh.getMaxRows() - 1, 1).setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(names, true).setAllowInvalid(true).build());
  // VLANs reference tab
  var vs = ss.getSheetByName(VLAN_SHEET) || ss.insertSheet(VLAN_SHEET);
  var vrows = [['VLAN', 'VLAN ID', 'Subnet', 'Gateway', 'Reserved range', 'Domain']].concat(DHCP.sortedVlans(vlans).map(function (e) { var v = e[1]; return [v.name, v.vlanId, v.subnet, v.gateway, v.reservedFrom + ' – ' + v.reservedTo, v.domain || '']; }));
  vs.clearContents(); vs.getRange(1, 1, vrows.length, 6).setValues(vrows); vs.getRange(1, 1, 1, 6).setFontWeight('bold');
  return sh;
}
function readValues_(sh) {
  var C = DHCPMerge.COLS, last = Math.max(1, sh.getLastRow());
  return sh.getRange(1, 1, last, C.length).getValues();
}

/* ------------------------------------------------------------------ one run */
function runSync_() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return { ok: false, message: 'A sync is already running.' };
  var ss = SpreadsheetApp.getActive(), status = { lastSeen: Date.now(), spreadsheetId: ss.getId(), spreadsheetName: ss.getName() };
  try {
    if (!PROPS.getProperty('keyHash')) return { ok: false, message: 'Not connected. Use AB LIVE DHCP → Connect…' };
    var cfg = db_('get', 'dhcp_gsheet/config');
    if (!cfg || cfg.spreadsheetId !== ss.getId()) {
      var m = cfg ? 'This isn\'t the sheet set on dhcp.ablive.tech, so it won\'t sync. Paste this sheet\'s link on the site\'s Google Sheet tab.' : 'No sheet is set on dhcp.ablive.tech, so syncing is off.';
      status.message = m; status.ok = false; try { db_('patch', 'dhcp_gsheet/status', status); } catch (e) { /* not allowed to report either */ }
      return { ok: false, message: m };
    }
    var vlans = db_('get', 'dhcp_vlans') || {}, site = db_('get', 'dhcp_res') || {}, syncCfg = db_('get', 'dhcp_sync/config') || {};
    var sh = ensureSheets_(ss, vlans);
    var before = readValues_(sh);
    var snapshot = JSON.parse(PROPS.getProperty('snapshot') || '{}');
    var out = DHCPMerge.merge({
      vlans: vlans, site: site, rows: DHCPMerge.rowsFromValues(before), snapshot: snapshot, now: Date.now(), syncOn: !!syncCfg.enabled,
      newId: function () { return 's' + Utilities.getUuid().replace(/-/g, '').slice(0, 19); },
    });
    // someone typed while we were working: leave everything and try again next minute
    if (JSON.stringify(readValues_(sh)) !== JSON.stringify(before)) return { ok: true, message: 'The sheet changed during the sync, so it will run again in a minute.' };
    if (Object.keys(out.writes).length) db_('patch', '', out.writes);
    var values = DHCPMerge.valuesFromRows(out.rows), C = DHCPMerge.COLS;
    if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, C.length).clearContent();
    if (values.length > 1) sh.getRange(2, 1, values.length - 1, C.length).setValues(values.slice(1));
    PROPS.setProperty('snapshot', JSON.stringify(out.snapshot));
    var bad = out.rows.filter(function (r) { return r.problem; }).length;
    status.ok = true; status.rows = out.rows.length; status.problems = bad;
    status.message = (out.log.length ? out.log.slice(0, 5).join('; ') + (out.log.length > 5 ? '; …' : '') : 'In step') + (bad ? ' · ' + bad + ' row(s) with problems' : '');
    if (out.log.length) status.lastChange = Date.now();
    db_('patch', 'dhcp_gsheet/status', status);
    return { ok: true, message: status.message };
  } catch (e) {
    status.ok = false; status.message = String(e.message || e).slice(0, 280);
    if (!e.badKey) { try { db_('patch', 'dhcp_gsheet/status', status); } catch (e2) { /* ignore */ } }
    return { ok: false, message: status.message };
  } finally {
    lock.releaseLock();
  }
}

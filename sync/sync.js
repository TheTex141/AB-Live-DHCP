#!/usr/bin/env node
/* AB LIVE DHCP sync — keeps the Dream Machine's fixed IPs and local DNS records in step with dhcp.ablive.tech.
   Runs on a Raspberry Pi or in Docker at the studio. No npm packages needed (Node 18+).

   Every 30 seconds it:
     1. checks in with the site (so the Head Admin can see it's alive) and reads the on/off switch
     2. if sync is on: reads the site's VLANs and reservations, and the Dream Machine's networks and clients
     3. brings in fixed IPs already set up by hand on the Dream Machine, as site reservations for the same devices
     4. adds/updates each reservation as a fixed IP + local DNS record, and releases ones removed from the site
        (only clients it set up itself, marked "Managed by dhcp.ablive.tech" in their UniFi note)
     5. reports back on each reservation: Applied, Waiting (its VLAN isn't on the Dream Machine yet) or Error

   Usage:  node sync.js            run forever
           node sync.js --once     one pass, then exit
           node sync.js --dry-run  show what it would change, change nothing (on the Dream Machine or the site)
           node sync.js --check    test the connections and exit
   Settings come from environment variables or a .env file next to this script (see .env.example). */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { plan, findImports } = require('./plan.js');
const VERSION = '1.1.0';

// ---------------------------------------------------------------- settings
function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] == null) process.env[m[1]] = v;
  }
}
loadEnvFile(process.env.DHCP_ENV_FILE || path.join(__dirname, '.env'));
const ARGS = new Set(process.argv.slice(2));
const E = process.env;
const CFG = {
  syncKey: E.DHCP_SYNC_KEY || '',
  fbApiKey: E.FIREBASE_API_KEY || '',
  fbDbUrl: E.FIREBASE_DATABASE_URL || '',
  fbAuthEmulator: E.FIREBASE_AUTH_EMULATOR || '', // tests only, e.g. http://127.0.0.1:9099
  unifiUrl: (E.UNIFI_URL || '').replace(/\/+$/, ''),
  unifiApiKey: E.UNIFI_API_KEY || '',
  unifiUser: E.UNIFI_USERNAME || '',
  unifiPass: E.UNIFI_PASSWORD || '',
  unifiSite: E.UNIFI_SITE || 'default',
  verifyTls: /^(1|true|yes)$/i.test(E.UNIFI_VERIFY_TLS || ''),
  interval: Math.max(10, Number(E.SYNC_INTERVAL_SECONDS) || 30) * 1000,
  stateDir: E.STATE_DIR || path.join(__dirname, 'state'),
  dryRun: ARGS.has('--dry-run'),
};
const missing = [];
if (!CFG.syncKey) missing.push('DHCP_SYNC_KEY');
if (!CFG.fbApiKey) missing.push('FIREBASE_API_KEY');
if (!CFG.fbDbUrl) missing.push('FIREBASE_DATABASE_URL');
if (!CFG.unifiUrl) missing.push('UNIFI_URL');
if (!CFG.unifiApiKey && !(CFG.unifiUser && CFG.unifiPass)) missing.push('UNIFI_API_KEY (or UNIFI_USERNAME + UNIFI_PASSWORD)');

const log = (...a) => console.log(new Date().toISOString().replace('T', ' ').slice(0, 19), ...a);

// ---------------------------------------------------------------- tiny HTTP client (self-signed UniFi certificates allowed)
function request(method, url, { headers = {}, body, insecure = false } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const data = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = lib.request(u, {
      method,
      headers: { Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}), ...headers },
      rejectUnauthorized: !insecure,
      timeout: 20000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`timed out talking to ${u.host}`)));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// ---------------------------------------------------------------- the site (Firebase Realtime Database over REST)
const hashKey = (k) => crypto.createHash('sha256').update('ablive-dhcp:v1:' + k).digest('hex');
const site = {
  uid: null, idToken: null, refreshToken: null, expires: 0, unlocked: false,
  stateFile: () => path.join(CFG.stateDir, 'firebase.json'),
  authUrl(p) {
    return CFG.fbAuthEmulator ? `${CFG.fbAuthEmulator}/${p.replace('https://', '')}` : p;
  },
  async signIn() {
    try { Object.assign(this, JSON.parse(fs.readFileSync(this.stateFile(), 'utf8'))); } catch { /* first run */ }
    if (this.refreshToken) {
      const r = await request('POST', this.authUrl(`https://securetoken.googleapis.com/v1/token?key=${CFG.fbApiKey}`), { body: { grant_type: 'refresh_token', refresh_token: this.refreshToken } });
      if (r.status === 200 && r.json) {
        this.idToken = r.json.id_token; this.refreshToken = r.json.refresh_token; this.uid = r.json.user_id;
        this.expires = Date.now() + (Number(r.json.expires_in) - 300) * 1000; this.save(); return;
      }
      log('Saved Firebase sign-in no longer works; signing in again');
    }
    const r = await request('POST', this.authUrl(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${CFG.fbApiKey}`), { body: { returnSecureToken: true } });
    if (r.status !== 200 || !r.json) throw new Error(`Firebase sign-in failed (${r.status}): ${(r.json && r.json.error && r.json.error.message) || r.text.slice(0, 200)}. Is Anonymous sign-in turned on?`);
    this.idToken = r.json.idToken; this.refreshToken = r.json.refreshToken; this.uid = r.json.localId;
    this.expires = Date.now() + (Number(r.json.expiresIn) - 300) * 1000; this.unlocked = false; this.save();
  },
  save() {
    if (CFG.dryRun) return;
    fs.mkdirSync(CFG.stateDir, { recursive: true });
    fs.writeFileSync(this.stateFile(), JSON.stringify({ uid: this.uid, refreshToken: this.refreshToken }), { mode: 0o600 });
  },
  url(p) {
    const u = new URL(CFG.fbDbUrl);
    u.pathname = (u.pathname.replace(/\/$/, '') + '/' + p + '.json').replace(/\/+/g, '/');
    u.searchParams.set('auth', this.idToken);
    return u.toString();
  },
  async call(method, p, body) {
    if (!this.idToken || Date.now() > this.expires) { await this.signIn(); this.unlocked = false; }
    if (!this.unlocked && !p.startsWith('dhcp_sessions/')) await this.unlock();
    const r = await request(method, this.url(p), { body });
    if (r.status === 401 || r.status === 403) {
      const e = new Error(`the site refused ${method} ${p}: ${(r.json && r.json.error) || r.status}`); e.denied = true; throw e;
    }
    if (r.status >= 300) throw new Error(`site ${method} ${p} failed (${r.status}): ${r.text.slice(0, 200)}`);
    return r.json;
  },
  async unlock() {
    const r = await request('PUT', this.url(`dhcp_sessions/${this.uid}/sync`), { body: JSON.stringify(hashKey(CFG.syncKey)) });
    if (r.status !== 200) { const e = new Error('The site rejected the sync key. Make a new one on the UniFi sync tab and update DHCP_SYNC_KEY.'); e.denied = true; e.badKey = true; throw e; }
    this.unlocked = true;
  },
  get: (p) => site.call('GET', p),
  patch: (p, body) => site.call('PATCH', p, body),
};

// ---------------------------------------------------------------- the Dream Machine (UniFi Network API)
const udm = {
  cookie: null, csrf: null, version: null,
  base: () => `${CFG.unifiUrl}/proxy/network/api/s/${encodeURIComponent(CFG.unifiSite)}`,
  async login() {
    const r = await request('POST', `${CFG.unifiUrl}/api/auth/login`, { body: { username: CFG.unifiUser, password: CFG.unifiPass, remember: true }, insecure: !CFG.verifyTls });
    if (r.status !== 200) throw new Error(`UniFi login failed (${r.status}). Check UNIFI_USERNAME / UNIFI_PASSWORD (a local admin account, not a UI.com login).`);
    this.cookie = [].concat(r.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
    this.csrf = r.headers['x-csrf-token'] || r.headers['x-updated-csrf-token'] || null;
  },
  headers() {
    if (CFG.unifiApiKey) return { 'X-API-KEY': CFG.unifiApiKey };
    return { Cookie: this.cookie || '', ...(this.csrf ? { 'X-CSRF-Token': this.csrf } : {}) };
  },
  async call(method, p, body, retried) {
    if (!CFG.unifiApiKey && !this.cookie) await this.login();
    const r = await request(method, `${this.base()}${p}`, { headers: this.headers(), body, insecure: !CFG.verifyTls });
    if (r.headers['x-updated-csrf-token']) this.csrf = r.headers['x-updated-csrf-token'];
    if (r.status === 401 && !CFG.unifiApiKey && !retried) { this.cookie = null; return this.call(method, p, body, true); }
    if (r.status === 401 || r.status === 403) throw new Error(`UniFi refused access (${r.status}). ${CFG.unifiApiKey ? 'Check UNIFI_API_KEY.' : 'Check the account has Network admin rights.'}`);
    const meta = r.json && r.json.meta;
    if (r.status >= 300 || (meta && meta.rc && meta.rc !== 'ok')) {
      const e = new Error(`UniFi ${method} ${p} failed: ${(meta && meta.msg) || r.status}`); e.unifiMsg = meta && meta.msg; throw e;
    }
    return (r.json && r.json.data) || [];
  },
  networks: () => udm.call('GET', '/rest/networkconf'),
  users: () => udm.call('GET', '/rest/user'),
  async sysinfo() { try { const d = await udm.call('GET', '/stat/sysinfo'); this.version = d[0] && d[0].version; } catch { /* optional */ } },
  async write(w) {
    if (w.op === 'update') return this.call('PUT', `/rest/user/${w.id}`, w.body);
    try { return await this.call('POST', '/rest/user', w.body); }
    catch (e) {
      if (e.unifiMsg !== 'api.err.MacUsed') throw e;
      // UniFi already knows this MAC (the client list missed it): update that record instead
      const found = await this.call('GET', `/stat/user/${w.mac}`);
      if (!found[0] || !found[0]._id) throw e;
      const { mac, ...rest } = w.body; // eslint-disable-line no-unused-vars
      return this.call('PUT', `/rest/user/${found[0]._id}`, rest);
    }
  },
};

// ---------------------------------------------------------------- one pass
let lastStatusMsg = '', lastSkipNote = '';
async function heartbeat(extra) {
  if (CFG.dryRun) return;
  try { await site.patch('dhcp_sync/status', { lastSeen: Date.now(), version: VERSION, ...extra }); }
  catch (e) { if (!e.denied) log('Could not report status:', e.message); }
}

async function pass() {
  let config;
  try { config = (await site.get('dhcp_sync/config')) || {}; }
  catch (e) { log(e.message); return; }

  // always check the Dream Machine is reachable, so the site can show it
  let networks, users;
  try { [networks, users] = await Promise.all([udm.networks(), udm.users()]); if (!udm.version) await udm.sysinfo(); }
  catch (e) {
    log('Dream Machine:', e.message);
    await heartbeat({ udmOk: false, udmError: e.message.slice(0, 200), message: 'Can\'t reach the Dream Machine' });
    return;
  }
  if (!config.enabled && !CFG.dryRun) {
    const msg = 'Sync is switched off on the site: nothing changed';
    if (msg !== lastStatusMsg) log(msg);
    lastStatusMsg = msg;
    await heartbeat({ udmOk: true, udmError: null, udmVersion: udm.version || null, message: msg });
    return;
  }

  const [vlans, rawRes] = await Promise.all([site.get('dhcp_vlans'), site.get('dhcp_res')]);
  const reservations = rawRes || {};

  // reservations already on the Dream Machine (made by hand in UniFi) appear on the site as normal reservations
  const { imports, skipped } = findImports({ vlans: vlans || {}, reservations, networks, users });
  let brought = 0;
  for (const im of imports) {
    if (CFG.dryRun) { log('[dry run] would', im.why); continue; }
    try { await site.call('PUT', `dhcp_res/${im.id}`, im.rec); reservations[im.id] = im.rec; brought++; log('Site:', im.why); }
    catch (e) { log('Could not', im.why, '-', e.message); }
  }
  const skipNote = skipped.map((x) => `${x.name} (${x.why})`).join('; ');
  if (skipped.length && skipNote !== lastSkipNote) log(`Left in UniFi only: ${skipNote}`);
  lastSkipNote = skipNote;

  const { writes, reports } = plan({ vlans: vlans || {}, reservations, networks, users });

  const failed = new Map();
  for (const w of writes) {
    if (CFG.dryRun) { log('[dry run] would', w.why); continue; }
    try { await udm.write(w); log('UniFi:', w.why); }
    catch (e) { log('UniFi FAILED:', w.why, '-', e.message); if (w.resId) failed.set(w.resId, e.message); }
  }

  // report back on each reservation, only where something changed
  let changed = 0;
  for (const [id, r] of Object.entries(reservations || {})) {
    let rep = reports[id];
    if (!rep) continue;
    if (failed.has(id)) rep = { state: 'error', message: `UniFi said: ${failed.get(id)}`.slice(0, 300) };
    const status = rep.state === 'ok' ? 'applied' : 'planned';
    const prev = r.sync || {};
    if (r.status === status && prev.state === rep.state && prev.message === rep.message) continue;
    if (CFG.dryRun) { log(`[dry run] ${r.name}: ${rep.state} ${rep.message}`); continue; }
    try {
      await site.patch(`dhcp_res/${id}`, { status, sync: { state: rep.state, message: rep.message, at: Date.now() } });
      changed++;
    } catch (e) {
      // the reservation may have just been deleted on the site; that's fine
      if (!e.denied) log(`Could not report on ${r.name}:`, e.message);
    }
  }
  const n = Object.keys(reservations || {}).length, ok = Object.values(reports).filter((x) => x.state === 'ok').length;
  const msg = `${ok} of ${n} reservations on the Dream Machine${brought ? `; ${brought} brought in from UniFi` : ''}${skipped.length ? `; ${skipped.length} fixed IP${skipped.length === 1 ? '' : 's'} in UniFi not on a site VLAN or clashing` : ''}${writes.length ? `; ${writes.length - failed.size} change${writes.length - failed.size === 1 ? '' : 's'} made` : ''}${failed.size ? `; ${failed.size} failed` : ''}`;
  if (writes.length || changed || brought || msg !== lastStatusMsg) log(msg);
  lastStatusMsg = msg;
  await heartbeat({ udmOk: true, udmError: null, udmVersion: udm.version || null, lastSync: Date.now(), message: msg, unifiOnly: skipped.length ? skipped.slice(0, 20).map((x) => `${x.name}: ${x.why}`.slice(0, 200)) : null });
}

// ---------------------------------------------------------------- main
async function check() {
  log(`AB LIVE DHCP sync ${VERSION}: checking connections`);
  try { await site.signIn(); await site.unlock(); log('Site: connected, sync key accepted'); }
  catch (e) { log('Site: FAILED -', e.message); }
  try { const [n, u] = await Promise.all([udm.networks(), udm.users()]); await udm.sysinfo(); log(`Dream Machine: connected${udm.version ? ` (Network ${udm.version})` : ''}, ${n.length} networks, ${u.length} known clients`); }
  catch (e) { log('Dream Machine: FAILED -', e.message); }
}

async function main() {
  if (missing.length) { console.error(`Missing settings: ${missing.join(', ')}\nSee .env.example and README.md.`); process.exit(2); }
  if (ARGS.has('--check')) return check();
  log(`AB LIVE DHCP sync ${VERSION} starting${CFG.dryRun ? ' (dry run: nothing will be changed)' : ''}. Dream Machine: ${CFG.unifiUrl}`);
  let backoff = 0;
  for (;;) {
    try { await pass(); backoff = 0; }
    catch (e) {
      log('Error:', e.message);
      if (e.badKey) backoff = Math.min(backoff + 1, 10); // a wrong key won't fix itself quickly: slow down
    }
    if (ARGS.has('--once') || CFG.dryRun) return;
    await new Promise((r) => setTimeout(r, CFG.interval * (1 + backoff)));
  }
}
process.on('SIGTERM', () => { log('Stopping'); process.exit(0); });
process.on('SIGINT', () => { log('Stopping'); process.exit(0); });
main();

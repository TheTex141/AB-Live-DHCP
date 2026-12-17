/* AB LIVE DHCP — reservation manager for dhcp.ablive.tech.
   No user accounts: a guest password (view/add/edit reservations) and a Head Admin password (also VLANs and passwords).
   Each browser signs in to Firebase anonymously, then "unlocks" by writing the SHA-256 hash of the password to its own
   session; the database rules only accept that write when the hash matches the stored one, and every read/write of the
   data checks the session against the stored hash. Changing a password therefore locks out every old session at once.
   With no Firebase config (config.js → firebase: null) the page runs in demo mode, saving to this browser only. */
(() => {
  'use strict';
  const CFG = window.DHCP_CONFIG || {};
  const D = window.DHCP;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let toastT;
  function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2600); }
  const ROLE_NAMES = { head: 'Head Admin', guest: 'Guest' };

  /* ======================================================================== backends */
  const FB = 'https://www.gstatic.com/firebasejs/10.12.2';
  const denied = (e) => /permission|denied/i.test(String((e && (e.code || e.message)) || e));

  function liveBackend() {
    let F = null;
    const R = (p) => F.Db.ref(F.db, p);
    const uid = () => F.auth.currentUser.uid;
    const tryWrite = async (kind, hash) => { try { await F.Db.set(R(`dhcp_sessions/${uid()}/${kind}`), hash); return true; } catch (e) { if (denied(e)) return false; throw e; } };
    return {
      mode: 'live',
      async init() {
        const [appMod, A, Db] = await Promise.all([import(`${FB}/firebase-app.js`), import(`${FB}/firebase-auth.js`), import(`${FB}/firebase-database.js`)]);
        const app = appMod.initializeApp(CFG.firebase);
        F = { A, Db, auth: A.getAuth(app), db: Db.getDatabase(app) };
        if (CFG.emulator) { A.connectAuthEmulator(F.auth, 'http://127.0.0.1:9099', { disableWarnings: true }); Db.connectDatabaseEmulator(F.db, '127.0.0.1', 9000); } // local testing only
        await F.auth.authStateReady();
        if (!F.auth.currentUser) await A.signInAnonymously(F.auth);
      },
      async ready() { return (await F.Db.get(R('dhcp_meta/ready'))).val() === true; },
      async role() {
        const s = (await F.Db.get(R(`dhcp_sessions/${uid()}`))).val() || {};
        if (s.head && await tryWrite('head', s.head)) return 'head';
        if (s.guest && await tryWrite('guest', s.guest)) return 'guest';
        return null;
      },
      async unlock(hash) {
        if (await tryWrite('head', hash)) return 'head';
        if (await tryWrite('guest', hash)) return 'guest';
        return null;
      },
      async setup(hash) {
        await F.Db.update(R('/'), { 'dhcp_secret/head': hash, 'dhcp_meta/ready': true, [`dhcp_sessions/${uid()}/head`]: hash });
        // fill in the network plan's VLANs, unless they're already there (e.g. after resetting a lost Head Admin password)
        if (!(await F.Db.get(R('dhcp_vlans'))).exists()) await F.Db.set(R('dhcp_vlans'), D.DEFAULT_VLANS);
      },
      async signOut() { try { await F.Db.remove(R(`dhcp_sessions/${uid()}`)); } catch { /* already gone */ } },
      watch(path, cb, onCancel) { return F.Db.onValue(R(path), (s) => cb(s.val()), (e) => onCancel && onCancel(e)); },
      key: () => F.Db.push(R('dhcp_res')).key,
      set: (path, val) => F.Db.set(R(path), val),
      update: (obj) => F.Db.update(R('/'), obj),
      remove: (path) => F.Db.remove(R(path)),
      async setGuest(hash) { await F.Db.update(R('/'), { 'dhcp_secret/guest': hash, 'dhcp_meta/guestSetAt': Date.now() }); },
      async setHead(hash) { await F.Db.update(R('/'), { 'dhcp_secret/head': hash, [`dhcp_sessions/${uid()}/head`]: hash }); },
      async setSyncKey(hash) { await F.Db.update(R('/'), { 'dhcp_secret/sync': hash, 'dhcp_sync/keySetAt': Date.now() }); },
      async setSheetKey(hash) { await F.Db.update(R('/'), { 'dhcp_secret/sheet': hash, 'dhcp_gsheet/keySetAt': Date.now() }); },
    };
  }

  /** Demo mode: the same behaviour, kept in this browser's localStorage. Nothing is shared with anyone. */
  function demoBackend() {
    const KEY = 'ablive-dhcp-demo';
    let S, watchers = [];
    const load = () => { try { S = JSON.parse(localStorage.getItem(KEY)) || {}; } catch { S = {}; } };
    const save = () => { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch { /* storage blocked */ } watchers.forEach((w) => w.fire()); };
    const get = (path) => path.split('/').filter(Boolean).reduce((o, k) => (o == null ? undefined : o[k]), S);
    const put = (path, val) => {
      const ks = path.split('/').filter(Boolean); let o = S;
      ks.slice(0, -1).forEach((k) => { if (typeof o[k] !== 'object' || o[k] == null) o[k] = {}; o = o[k]; });
      if (val == null) delete o[ks[ks.length - 1]]; else o[ks[ks.length - 1]] = JSON.parse(JSON.stringify(val));
    };
    const sess = () => S.session || {};
    const role = () => (S.secret && sess().head && sess().head === S.secret.head ? 'head' : S.secret && S.secret.guest && sess().guest === S.secret.guest ? 'guest' : null);
    const headOnly = (p) => p.startsWith('dhcp_vlans') || p.startsWith('dhcp_sync') || p.startsWith('dhcp_gsheet');
    const need = (r) => { const me = role(); if (!me || (r === 'head' && me !== 'head')) throw Object.assign(new Error('permission_denied'), { code: 'PERMISSION_DENIED' }); };
    addEventListener('storage', (e) => { if (e.key === KEY) { load(); watchers.forEach((w) => w.fire()); } });
    return {
      mode: 'demo',
      async init() { load(); },
      async ready() { return !!(S.meta && S.meta.ready); },
      async role() { return role(); },
      async unlock(hash) {
        if (S.secret && hash === S.secret.head) { S.session = { ...sess(), head: hash }; save(); return 'head'; }
        if (S.secret && S.secret.guest && hash === S.secret.guest) { S.session = { ...sess(), guest: hash }; save(); return 'guest'; }
        return null;
      },
      async setup(hash) { S = { meta: { ready: true }, secret: { head: hash }, session: { head: hash }, dhcp_vlans: D.DEFAULT_VLANS, dhcp_res: {} }; save(); },
      async signOut() { S.session = {}; save(); },
      watch(path, cb, onCancel) {
        let lastJson;
        const w = { fire() { if (!role()) { watchers = watchers.filter((x) => x !== w); onCancel && onCancel(new Error('permission_denied')); return; } const v = get(path); const j = JSON.stringify(v); if (j !== lastJson) { lastJson = j; cb(v == null ? null : JSON.parse(j)); } } };
        watchers.push(w); setTimeout(() => w.fire(), 0);
        return () => { watchers = watchers.filter((x) => x !== w); };
      },
      key: () => 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      async set(path, val) { need(headOnly(path) ? 'head' : 'guest'); put(path, val); save(); },
      async update(obj) { for (const p of Object.keys(obj)) need(headOnly(p) ? 'head' : 'guest'); for (const [p, v] of Object.entries(obj)) put(p, v); save(); },
      async remove(path) { need(headOnly(path) ? 'head' : 'guest'); put(path, null); save(); },
      async setGuest(hash) { need('head'); S.secret.guest = hash; put('dhcp_meta/guestSetAt', Date.now()); save(); },
      async setHead(hash) { need('head'); S.secret.head = hash; S.session.head = hash; save(); },
      async setSyncKey(hash) { need('head'); S.secret.sync = hash; put('dhcp_sync/keySetAt', Date.now()); save(); },
      async setSheetKey(hash) { need('head'); S.secret.sheet = hash; put('dhcp_gsheet/keySetAt', Date.now()); save(); },
    };
  }

  const B = CFG.firebase ? liveBackend() : demoBackend();

  /* ======================================================================== state */
  let role = null, vlans = {}, res = {}, meta = {}, unsubs = [];
  let syncCfg = {}, syncStatus = null;
  let gsCfg = null, gsStatus = null; // Head Admin only
  const filt = { q: '', vlan: '', status: '' };

  /* ======================================================================== gate */
  function gate(view, msg) {
    document.body.classList.toggle('locked', !!view);
    $('#gate').hidden = !view;
    for (const v of ['loading', 'signin', 'setup']) $('#gate-' + v).hidden = v !== view;
    $('#gate-msg').textContent = msg || '';
    $('#gate-msg').hidden = !msg;
    if (view === 'signin') setTimeout(() => $('#si-pass').focus(), 50);
    if (view === 'setup') setTimeout(() => $('#su-pass').focus(), 50);
  }

  async function start() {
    const st = $('#st-db');
    if (B.mode === 'demo') {
      st.textContent = 'Demo · this browser only'; st.className = 'pill warn';
      const b = document.createElement('div'); b.className = 'demo-banner';
      b.textContent = 'Demo mode: no database is connected yet, so everything is saved in this browser only. Add the Firebase config to config.js to go live.';
      document.body.insertBefore(b, document.body.firstChild);
    }
    gate('loading');
    try { await B.init(); } catch (e) { console.error(e); st.textContent = 'Database: offline'; st.className = 'pill bad'; return gate('loading', 'Could not reach the database. Check the internet connection and reload.'); }
    if (B.mode === 'live') { st.textContent = 'Database: live'; st.className = 'pill ok'; }
    let ready = false, r = null;
    try { ready = await B.ready(); if (ready) r = await B.role(); } catch (e) { console.error(e); return gate('loading', 'Could not read the database. Has database.rules.json been published? (see README)'); }
    if (!ready) return gate('setup');
    if (r) return enter(r);
    gate('signin');
  }

  async function unlock(e) {
    e.preventDefault();
    const pw = $('#si-pass').value;
    if (!pw) return gate('signin', 'Enter the password');
    $('#si-go').disabled = true;
    try {
      const r = await B.unlock(await D.hashPassword(pw));
      if (!r) { $('#si-pass').select(); return gate('signin', 'That password isn\'t right'); }
      $('#si-pass').value = '';
      enter(r);
    } catch (err) { console.error(err); gate('signin', 'Something went wrong. Check the connection and try again.'); }
    finally { $('#si-go').disabled = false; }
  }

  async function setup(e) {
    e.preventDefault();
    const a = $('#su-pass').value, b = $('#su-again').value;
    const p = D.passwordProblem(a); if (p) return gate('setup', p);
    if (a !== b) return gate('setup', 'The two passwords don\'t match');
    $('#su-go').disabled = true;
    try { await B.setup(await D.hashPassword(a)); $('#su-pass').value = $('#su-again').value = ''; enter('head'); showTab('settings'); toast('Set up. Now choose a guest password.'); }
    catch (err) { console.error(err); gate('setup', denied(err) ? 'DHCP has already been set up. Reload and enter the password.' : 'Could not save. Check the connection and try again.'); }
    finally { $('#su-go').disabled = false; }
  }

  function enter(r) {
    role = r;
    gate(null);
    $('#acct').hidden = false;
    $('#acct-role').textContent = ROLE_NAMES[r];
    $$('[data-head]').forEach((el) => { el.hidden = r !== 'head'; });
    document.body.classList.toggle('guest', r !== 'head');
    if (r !== 'head' && currentTab !== 'res') showTab('res');
    disconnect();
    const lost = () => { if (!role) return; disconnect(); role = null; $('#acct').hidden = true; closeDialogs(); gate('signin', 'The password has changed, or you were signed out. Enter the password again.'); };
    unsubs.push(B.watch('dhcp_vlans', (v) => {
      vlans = v || {}; renderAll();
      // VLANs saved before "Head Admin only" existed: mark Management (VLAN 1) as Head Admin only, once
      if (r === 'head' && vlans.mgmt && vlans.mgmt.headOnly === undefined) B.set('dhcp_vlans/mgmt/headOnly', true).catch(() => {});
    }, lost));
    unsubs.push(B.watch('dhcp_res', (v) => { res = v || {}; renderAll(); }, lost));
    unsubs.push(B.watch('dhcp_sync/config', (v) => { syncCfg = v || {}; renderAll(); }, () => {}));
    unsubs.push(B.watch('dhcp_sync/status', (v) => { syncStatus = v; renderAll(); }, () => {}));
    if (r === 'head') {
      unsubs.push(B.watch('dhcp_meta/guestSetAt', (v) => { meta.guestSetAt = v; renderSettings(); }, () => {}));
      unsubs.push(B.watch('dhcp_sync/keySetAt', (v) => { meta.syncKeySetAt = v; renderSync(); }, () => {}));
      unsubs.push(B.watch('dhcp_gsheet/config', (v) => { gsCfg = v; renderSheet(true); }, () => {}));
      unsubs.push(B.watch('dhcp_gsheet/status', (v) => { gsStatus = v; renderSheet(); }, () => {}));
      unsubs.push(B.watch('dhcp_gsheet/keySetAt', (v) => { meta.sheetKeySetAt = v; renderSheet(); }, () => {}));
    }
  }
  function disconnect() { unsubs.forEach((u) => { try { u(); } catch { /* ignore */ } }); unsubs = []; }
  async function signOut() { disconnect(); role = null; await B.signOut(); $('#acct').hidden = true; closeDialogs(); gate('signin'); }

  /* ======================================================================== tabs */
  let currentTab = 'res';
  function showTab(t) {
    currentTab = t;
    $$('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
    $$('.tab').forEach((s) => s.classList.toggle('on', s.id === 'tab-' + t));
  }

  /* ======================================================================== render */
  /** VLANs this person can see and use (guests don't get Head-Admin-only ones such as Management). */
  const myVlans = () => D.vlansFor(vlans, role);
  const vlanList = () => D.sortedVlans(myVlans());
  const vstyle = (v) => `--c:${esc((v && v.colour) || '#8A8D93')}`;
  const vtag = (key) => { const v = vlans[key]; return v ? `<span class="vtag" style="${vstyle(v)}">${esc(v.name)} <small>${esc(v.vlanId)}</small></span>` : `<span class="vtag" style="--c:#555">${esc(key)} <small>missing</small></span>`; };
  const resList = () => D.list(res).filter((r) => role === 'head' || myVlans()[r.vlan]).sort(D.byVlanThenIp(vlans));
  const problemsOf = (r) => D.reservationProblems(r, vlans, res, r.id);

  function renderAll() { fillVlanSelects(); renderCards(); renderTable(); renderUnifi(); renderVlanTable(); renderSettings(); renderSync(); }

  /* ---------- sync state */
  const SYNC_STALE = 2 * 60 * 1000; // the sync box checks in every 30 s; 2 minutes of silence = offline
  function syncState() {
    const on = !!syncCfg.enabled, seen = syncStatus && syncStatus.lastSeen;
    const online = !!seen && Date.now() - seen < SYNC_STALE;
    if (!seen) return { on, online, cls: on ? 'bad' : '', text: 'Sync box not connected' };
    if (!online) return { on, online, cls: 'bad', text: 'Sync box offline' };
    if (syncStatus.udmOk === false) return { on, online, cls: 'bad', text: "Can't reach the Dream Machine" };
    if (!on) return { on, online, cls: 'warn', text: 'Sync paused' };
    return { on, online, cls: 'ok', text: 'Syncing to UniFi' };
  }
  const ago = (t) => { if (!t) return 'never'; const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : new Date(t).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }); };
  setInterval(() => { if (role) { renderSync(); renderSheet(); } }, 15000);

  /* ---------- Google Sheet (Head Admin) */
  const sheetIdOf = (url) => { const m = /\/spreadsheets\/d\/([A-Za-z0-9_-]{20,100})/.exec(String(url || '')); return m ? m[1] : null; };
  function renderSheet(fillUrl) {
    if (role !== 'head') return;
    const s = gsStatus || {}, has = !!(gsCfg && gsCfg.spreadsheetId);
    const seen = s.lastSeen && Date.now() - s.lastSeen < 3 * 60 * 1000;
    const matches = has && s.spreadsheetId === gsCfg.spreadsheetId;
    let cls = '', text = 'No sheet set';
    if (has && !s.lastSeen) text = 'Waiting for the sheet to connect';
    else if (has && !matches) { cls = 'warn'; text = 'Waiting for the sheet to connect'; }
    else if (has && !seen) { cls = 'bad'; text = 'Sheet not syncing'; }
    else if (has && s.ok === false) { cls = 'bad'; text = 'Sheet sync problem'; }
    else if (has) { cls = 'ok'; text = 'Syncing with the sheet'; }
    $('#gs-pill').className = 'pill ' + cls; $('#gs-pill').textContent = text;
    $('#gs-status').innerHTML = [
      ['Sheet', has && matches && s.spreadsheetName ? esc(s.spreadsheetName) : has ? 'Set: not connected yet' : '—'],
      ['Last sync', has && matches && s.lastSeen ? ago(s.lastSeen) : '—'],
      ['Rows', has && matches && s.rows != null ? `${s.rows}${s.problems ? ` · ${s.problems} with problems` : ''}` : '—'],
      ['Last change from the sheet', has && matches && s.lastChange ? ago(s.lastChange) : '—'],
      ['Last message', has && matches ? esc(s.message || '—') : '—'],
    ].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join('');
    if (fillUrl || !$('#gs-url').value) $('#gs-url').value = has ? gsCfg.url : '';
    $('#gs-open').hidden = !has; if (has) $('#gs-open').href = gsCfg.url;
    $('#gs-clear').hidden = !has;
    $('#gs-key-state').textContent = meta.sheetKeySetAt ? `Current key made ${new Date(meta.sheetKeySetAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}.` : 'No sheet key yet.';
  }
  function renderHeaderSync() {
    const st = syncState(), pill = $('#st-sync');
    pill.hidden = !role || (!syncStatus && !syncCfg.enabled);
    pill.className = 'pill ' + st.cls; pill.textContent = st.text;
  }
  /** Status chip for one reservation, from what the sync box last reported. */
  function statusChip(r) {
    const s = r.sync || {};
    if (r.status === 'applied') return `<span class="st applied" data-toggle title="${syncCfg.enabled ? 'On the Dream Machine' : 'Click to change'}">Applied</span>`;
    if (syncCfg.enabled && s.state === 'waiting') return `<span class="st waiting" title="${esc(s.message || '')}">Waiting</span><span class="syncnote">${esc(s.message || '')}</span>`;
    if (syncCfg.enabled && s.state === 'error') return `<span class="st error" title="${esc(s.message || '')}">Error</span><span class="syncnote error">${esc(s.message || '')}</span>`;
    return `<span class="st" data-toggle title="${syncCfg.enabled ? 'Waiting for the sync box' : 'Click to change'}">${syncCfg.enabled ? 'Syncing…' : 'Planned'}</span>`;
  }
  function renderSync() {
    renderHeaderSync();
    const auto = !!syncCfg.enabled;
    $('#unifi-manual').hidden = auto;
    $('#unifi-lead').innerHTML = auto
      ? 'Sync is <b>on</b>: the sync box adds every reservation to the Dream Machine automatically and marks it <b>Applied</b>. Nothing to do by hand. This list shows where each one is up to.'
      : 'Reservations marked <b>Planned</b> still need adding on the Dream Machine. Add each one, then tick it off here so it shows as <b>Applied</b>. (Once the Head Admin switches on <b>UniFi sync</b>, this happens automatically.)';
    if (role !== 'head') return;
    const st = syncState(), s = syncStatus || {};
    $('#sy-pill').className = 'pill ' + st.cls; $('#sy-pill').textContent = st.text;
    const all = D.list(res), applied = all.filter((r) => r.status === 'applied').length;
    const waiting = all.filter((r) => r.status !== 'applied' && r.sync && r.sync.state === 'waiting').length;
    const errs = all.filter((r) => r.status !== 'applied' && r.sync && r.sync.state === 'error').length;
    $('#sy-status').innerHTML = [
      ['Sync box', s.lastSeen ? `Last seen ${ago(s.lastSeen)}` : 'Not connected yet'],
      ['Dream Machine', s.udmOk == null ? '—' : s.udmOk ? `Connected${s.udmVersion ? ' · Network ' + esc(s.udmVersion) : ''}` : esc(s.udmError || 'Not reachable')],
      ['Last sync', s.lastSync ? ago(s.lastSync) : '—'],
      ['Reservations', `${applied} applied${waiting ? ` · ${waiting} waiting` : ''}${errs ? ` · ${errs} with errors` : ''} · ${all.length} total${all.some((r) => r.fromUnifi) ? ` (${all.filter((r) => r.fromUnifi).length} brought in from UniFi)` : ''}`],
      ['Sync box version', esc(s.version || '—')],
      ['Last message', esc(s.message || '—')],
      ...(Array.isArray(s.unifiOnly) && s.unifiOnly.length ? [['Left in UniFi only', s.unifiOnly.map(esc).join('<br>')]] : []),
    ].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join('');
    $('#sy-enabled').checked = !!syncCfg.enabled;
    $('#sy-enabled-label').textContent = syncCfg.enabled ? 'On: reservations are copied to the Dream Machine automatically' : "Off: the sync box doesn't change anything on the Dream Machine";
    $('#sy-key-state').textContent = meta.syncKeySetAt ? `Current key made ${new Date(meta.syncKeySetAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}.` : 'No sync key yet. Make one to connect the sync box.';
  }

  function fillVlanSelects() {
    const opts = vlanList().map(([k, v]) => `<option value="${esc(k)}">${esc(v.name)} (VLAN ${esc(v.vlanId)})</option>`).join('');
    for (const sel of [$('#f-vlan'), $('#x-vlan')]) { const cur = sel.value; sel.innerHTML = '<option value="">All VLANs</option>' + opts; sel.value = vlans[cur] ? cur : ''; }
    if (filt.vlan && !vlans[filt.vlan]) filt.vlan = '';
  }

  function renderCards() {
    $('#vlan-cards').innerHTML = vlanList().map(([k, v]) => {
      const u = D.usage(k, v, res), pct = u.size ? Math.min(100, Math.round(100 * u.used / u.size)) : 0;
      return `<button class="vc${filt.vlan === k ? ' on' : ''}" data-vlan="${esc(k)}" style="${vstyle(v)}" title="Show only ${esc(v.name)}">
        <span class="vc-name">${esc(v.name)}</span><span class="vc-net">VLAN ${esc(v.vlanId)}</span><span class="vc-net">${esc(v.subnet)}</span>
        <span class="vc-bar"><i style="width:${pct}%"></i></span><span class="vc-use">${u.used} of ${u.size} reserved</span></button>`;
    }).join('');
  }

  function matches(r) {
    if (filt.vlan && r.vlan !== filt.vlan) return false;
    if (filt.status && (r.status === 'applied' ? 'applied' : 'planned') !== filt.status) return false;
    if (!filt.q) return true;
    const q = filt.q.toLowerCase(), qm = q.replace(/[\s:.-]/g, '');
    const v = vlans[r.vlan] || {};
    return [r.name, r.ip, r.host, D.fqdn(r.host, v), r.port, r.notes, v.name].some((s) => String(s || '').toLowerCase().includes(q)) || (qm.length >= 2 && String(r.mac || '').replace(/:/g, '').includes(qm));
  }

  function renderTable() {
    const all = resList(), rows = all.filter(matches);
    $('#count').textContent = rows.length === all.length ? `${all.length} reservation${all.length === 1 ? '' : 's'}` : `${rows.length} of ${all.length}`;
    if (!all.length) { $('#res-table').innerHTML = `<div class="empty">No reservations yet. Press <b>+ Add reservation</b>, or import a CSV.</div>`; return; }
    if (!rows.length) { $('#res-table').innerHTML = `<div class="empty">Nothing matches that search.</div>`; return; }
    $('#res-table').innerHTML = `<table><thead><tr><th>VLAN</th><th>Device</th><th>MAC</th><th>IP</th><th>Hostname</th><th class="hide-sm">Switch port</th><th>Status</th><th></th></tr></thead><tbody>${rows.map((r) => {
      const v = vlans[r.vlan] || {}, p = Object.values(problemsOf(r));
      return `<tr data-id="${esc(r.id)}">
        <td>${vtag(r.vlan)}</td>
        <td class="name"><b>${esc(r.name)}</b>${r.fromUnifi ? `<span class="fromu" title="This reservation was already on the Dream Machine, so the sync box brought it in. It works like any other reservation now.">🔒 From UniFi</span>` : ''}${r.notes ? `<small title="${esc(r.notes)}">${esc(r.notes)}</small>` : ''}${p.length ? `<span class="warnrow">⚠ ${esc(p.join(' · '))}</span>` : ''}</td>
        <td class="mono"><span class="copy" data-copy="${esc(r.mac)}">${esc(r.mac)}</span></td>
        <td class="mono"><span class="copy" data-copy="${esc(r.ip)}">${esc(r.ip)}</span></td>
        <td class="mono fq-cell"><span class="copy" data-copy="${esc(D.fqdn(r.host, v))}">${esc(D.fqdn(r.host, v))}</span></td>
        <td class="hide-sm">${esc(r.port || '')}</td>
        <td>${statusChip(r)}</td>
        <td class="act"><button class="small" data-edit>Edit</button></td></tr>`;
    }).join('')}</tbody></table>`;
  }

  function renderUnifi() {
    const all = resList().sort((a, b) => (a.status === 'applied') - (b.status === 'applied'));
    const todo = all.filter((r) => r.status !== 'applied').length;
    if (!all.length) { $('#unifi-list').innerHTML = '<div class="empty">No reservations yet.</div>'; return; }
    $('#unifi-list').innerHTML = `<div class="row between"><h3>${todo ? `${todo} to add in UniFi` : 'Everything is applied'}</h3><span class="dim">${all.length - todo} applied</span></div>
      <div class="ap ap-h"><span>${syncCfg.enabled ? 'Status' : ''}</span><span>Device</span><span>MAC</span><span>Fixed IP</span><span>Local DNS record</span></div>
      ${all.map((r) => { const v = vlans[r.vlan] || {}; return `<div class="ap${r.status === 'applied' ? ' done' : ''}" data-id="${esc(r.id)}">
        <span>${syncCfg.enabled ? statusChip(r) : `<input type="checkbox" data-apply ${r.status === 'applied' ? 'checked' : ''} title="Applied in UniFi">`}</span>
        <span>${vtag(r.vlan)}<br><b>${esc(r.name)}</b></span>
        <span class="mono copy" data-copy="${esc(r.mac)}">${esc(r.mac)}</span>
        <span class="mono copy" data-copy="${esc(r.ip)}">${esc(r.ip)}</span>
        <span class="mono copy" data-copy="${esc(D.fqdn(r.host, v))}">${esc(D.fqdn(r.host, v))}</span></div>`; }).join('')}
      <p class="hint">Click any MAC, IP or hostname to copy it.</p>`;
  }

  function renderVlanTable() {
    if (role !== 'head') return;
    const list = vlanList();
    if (!list.length) { $('#vlan-table').innerHTML = '<div class="empty">No VLANs. Press <b>+ Add VLAN</b>.</div>'; return; }
    $('#vlan-table').innerHTML = `<table><thead><tr><th>Network</th><th>Subnet</th><th>Gateway</th><th>Reserved range</th><th>Domain</th><th>Reserved</th><th></th></tr></thead><tbody>${list.map(([k, v]) => {
      const u = D.usage(k, v, res), bad = Object.keys(D.vlanProblems(v)).length;
      return `<tr data-vlan="${esc(k)}"><td>${vtag(k)}${v.headOnly ? '<span class="syncnote">Head Admin only</span>' : ''}${bad ? '<span class="warnrow">⚠ Settings need fixing</span>' : ''}</td><td class="mono">${esc(v.subnet)}</td><td class="mono">${esc(v.gateway)}</td>
        <td class="mono">${esc(v.reservedFrom)} – ${esc(String(v.reservedTo).split('.').pop())}</td><td class="mono">${esc(v.domain || '—')}</td><td class="mono">${u.used} / ${u.size}</td>
        <td class="act"><button class="small" data-vedit>Edit</button></td></tr>`;
    }).join('')}</tbody></table>`;
  }

  function renderSettings() {
    if (role !== 'head') return;
    $('#guest-state').textContent = meta.guestSetAt ? `Last changed ${new Date(meta.guestSetAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}.` : 'No guest password yet, so guests can\'t sign in. Set one below.';
  }

  /* ======================================================================== reservation editor */
  let edId = null, edTried = false;
  const ef = () => $('#ed-form');
  function edValues() {
    const f = ef().elements;
    return { name: f.name.value, mac: f.mac.value, vlan: f.vlan.value, ip: f.ip.value.trim(), host: D.slugHost(f.name.value), port: f.port.value, notes: f.notes.value, status: f.applied.checked ? 'applied' : 'planned', fromUnifi: edId && res[edId] ? res[edId].fromUnifi : undefined };
  }
  function edShowProblems(p) {
    const f = ef();
    $$('[data-err]', f).forEach((em) => { em.textContent = p[em.dataset.err] || ''; });
    for (const n of ['name', 'mac', 'vlan', 'ip', 'host', 'port', 'notes']) f.elements[n].classList.toggle('bad', !!p[n]);
  }
  function edRefresh() {
    const v = edValues(), vl = vlans[v.vlan];
    $('#ed-fqdn').textContent = v.host ? 'Full name: ' + D.fqdn(v.host, vl) : '';
    if (edTried) edShowProblems(D.reservationProblems(v, vlans, res, edId));
  }
  function openEditor(id) {
    if (!vlanList().length) return toast(role === 'head' ? 'Add a VLAN first (VLANs tab)' : 'No VLANs set up yet. Ask the Head Admin.');
    edId = id || null; edTried = false;
    const f = ef().elements, r = id ? res[id] : null;
    f.vlan.innerHTML = vlanList().map(([k, v]) => `<option value="${esc(k)}">${esc(v.name)}: VLAN ${esc(v.vlanId)}, ${esc(v.subnet)}</option>`).join('');
    const vk = r ? r.vlan : (filt.vlan || vlanList()[0][0]);
    f.vlan.value = vk;
    f.name.value = r ? r.name : ''; f.mac.value = r ? r.mac : '';
    f.ip.value = r ? r.ip : (D.nextFreeIp(vlans[vk], res) || '');
    f.host.value = r ? D.slugHost(r.name) : ''; f.port.value = r ? (r.port || '') : ''; f.notes.value = r ? (r.notes || '') : '';
    f.applied.checked = !!(r && r.status === 'applied');
    $('#ed-title').textContent = r ? `Edit ${r.name}` : 'Add reservation';
    $('#ed-del').hidden = !r;
    $('#ed-applied-row').hidden = !!syncCfg.enabled;
    edShowProblems({}); edRefresh();
    $('#ed').hidden = false;
    setTimeout(() => (r ? f.mac : f.name).focus(), 30);
  }
  async function saveEditor(e) {
    e.preventDefault();
    edTried = true;
    const v = edValues(), p = D.reservationProblems(v, vlans, res, edId);
    edShowProblems(p);
    if (Object.keys(p).length) { const first = ['name', 'mac', 'vlan', 'ip', 'host', 'port', 'notes'].find((k) => p[k]); if (first) ef().elements[first].focus(); return; }
    const id = edId || B.key();
    const rec = { ...D.clean(v), updatedAt: Date.now(), updatedBy: ROLE_NAMES[role] };
    const prev = edId ? res[edId] : null;
    if (syncCfg.enabled) {
      // with sync on, the sync box decides "Applied": a change to anything UniFi holds sends it back to be re-synced
      const same = prev && ['name', 'mac', 'vlan', 'ip', 'host'].every((k) => String(prev[k]) === String(rec[k]));
      rec.status = same ? (prev.status || 'planned') : 'planned';
      if (same && prev.sync) rec.sync = prev.sync;
    }
    if (!edId) rec.createdAt = rec.updatedAt; else if (res[edId] && res[edId].createdAt) rec.createdAt = res[edId].createdAt;
    $('#ed-save').disabled = true;
    try { await B.set(`dhcp_res/${id}`, rec); $('#ed').hidden = true; toast(edId ? 'Saved' : `Reserved ${rec.ip} for ${rec.name}`); }
    catch (err) { console.error(err); toast(denied(err) ? 'Not allowed: sign in again' : 'Could not save. Check the connection.'); }
    finally { $('#ed-save').disabled = false; }
  }
  async function deleteRes(id) {
    const r = res[id]; if (!r) return;
    if (!confirm(`Delete the reservation for ${r.name} (${r.ip})?\n\nIf it was applied in UniFi, remove the Fixed IP there too.`)) return;
    try { await B.remove(`dhcp_res/${id}`); $('#ed').hidden = true; toast('Deleted'); } catch (err) { console.error(err); toast('Could not delete'); }
  }
  async function toggleApplied(id, on) {
    const r = res[id]; if (!r) return;
    try { await B.update({ [`dhcp_res/${id}/status`]: on ? 'applied' : 'planned', [`dhcp_res/${id}/updatedAt`]: Date.now(), [`dhcp_res/${id}/updatedBy`]: ROLE_NAMES[role] }); }
    catch (err) { console.error(err); toast('Could not save'); }
  }

  /* ======================================================================== VLAN editor (Head Admin) */
  let vedKey = null;
  const vf = () => $('#ved-form');
  function openVlan(key) {
    vedKey = key || null;
    const f = vf().elements, v = key ? vlans[key] : { name: '', vlanId: '', subnet: '', gateway: '', reservedFrom: '', reservedTo: '', domain: '', colour: '#4C8DFF' };
    for (const n of ['name', 'vlanId', 'subnet', 'gateway', 'reservedFrom', 'reservedTo', 'domain']) f[n].value = v[n] == null ? '' : v[n];
    f.colour.value = v.colour || '#4C8DFF'; f.colourHex.value = (v.colour || '#4C8DFF').toUpperCase();
    f.headOnly.checked = !!v.headOnly;
    $('#ved-title').textContent = key ? `Edit ${v.name}` : 'Add VLAN';
    const used = key ? D.list(res).filter((r) => r.vlan === key).length : 0;
    $('#ved-del').hidden = !key; $('#ved-del').disabled = used > 0; $('#ved-del').title = used ? `${used} reservation(s) use this VLAN. Move or delete them first.` : '';
    $$('[data-err]', vf()).forEach((em) => { em.textContent = ''; });
    $('#ved').hidden = false;
    setTimeout(() => f.name.focus(), 30);
  }
  async function saveVlan(e) {
    e.preventDefault();
    const f = vf().elements;
    const v = { name: f.name.value.trim(), vlanId: Number(f.vlanId.value), subnet: f.subnet.value.trim(), gateway: f.gateway.value.trim(), reservedFrom: f.reservedFrom.value.trim(), reservedTo: f.reservedTo.value.trim(), domain: f.domain.value.trim().toLowerCase(), colour: f.colourHex.value.trim().toUpperCase(), headOnly: f.headOnly.checked };
    const p = D.vlanProblems(v);
    const key = vedKey || D.slugHost(v.name).slice(0, 24) || 'vlan';
    if (!vedKey && vlans[key]) p.name = 'There\'s already a VLAN with that name';
    const clash = vlanList().find(([k, o]) => k !== vedKey && Number(o.vlanId) === v.vlanId);
    if (clash) p.vlanId = `${clash[1].name} already uses VLAN ${v.vlanId}`;
    $$('[data-err]', vf()).forEach((em) => { em.textContent = p[em.dataset.err] || ''; });
    if (Object.keys(p).length) return;
    v.order = vedKey ? (vlans[vedKey].order || 99) : Math.max(0, ...Object.values(vlans).map((o) => o.order || 0)) + 1;
    try { await B.set(`dhcp_vlans/${key}`, v); $('#ved').hidden = true; toast('VLAN saved'); }
    catch (err) { console.error(err); toast('Could not save the VLAN'); }
  }
  async function deleteVlan() {
    if (!vedKey || !confirm(`Delete the ${vlans[vedKey].name} VLAN from this site?`)) return;
    try { await B.remove(`dhcp_vlans/${vedKey}`); $('#ved').hidden = true; toast('VLAN deleted'); } catch (err) { console.error(err); toast('Could not delete'); }
  }

  /* ======================================================================== passwords (Head Admin) */
  async function setPassword(kind) {
    const a = $(`#${kind}-new`).value, b = $(`#${kind}-again`).value;
    const p = D.passwordProblem(a); if (p) return toast(p);
    if (a !== b) return toast('The two passwords don\'t match');
    try {
      const h = await D.hashPassword(a);
      if (kind === 'gp') { await B.setGuest(h); toast('Guest password set. Guests have been signed out.'); }
      else { await B.setHead(h); toast('Head Admin password changed'); }
      $(`#${kind}-new`).value = $(`#${kind}-again`).value = '';
    } catch (err) { console.error(err); toast(denied(err) ? 'Not allowed: sign in again' : 'Could not save. Check the connection.'); }
  }

  /* ======================================================================== import / export */
  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  function exportSet() {
    const vk = $('#x-vlan').value;
    const out = {}; for (const [id, r] of Object.entries(res)) if (!vk || r.vlan === vk) out[id] = r;
    const tag = vk ? '-' + vk : '';
    return { out, tag, stamp: new Date().toISOString().slice(0, 10) };
  }
  let pendingImport = null;
  async function importFile(file) {
    const box = $('#i-result');
    pendingImport = null;
    if (!file) return;
    if (file.size > 2e6) { box.innerHTML = '<div class="imp"><ul><li>That file is too big (over 2 MB)</li></ul></div>'; return; }
    const r = D.importCsv(await file.text(), myVlans(), res);
    pendingImport = r.ok;
    box.innerHTML = `<div class="imp">${r.ok.length ? `<div class="notice">${r.ok.length} reservation${r.ok.length === 1 ? '' : 's'} ready to add. <button class="primary small" id="i-go">Add ${r.ok.length}</button> <button class="small" id="i-cancel">Cancel</button></div>` : ''}
      ${r.errors.length ? `<p class="hint"><b>${r.errors.length} row${r.errors.length === 1 ? '' : 's'} skipped:</b></p><ul>${r.errors.slice(0, 50).map((e) => `<li>${esc(e)}</li>`).join('')}${r.errors.length > 50 ? `<li>…and ${r.errors.length - 50} more</li>` : ''}</ul>` : ''}</div>`;
    $('#i-file').value = '';
  }
  async function commitImport() {
    if (!pendingImport || !pendingImport.length) return;
    // re-check against the latest list in case someone else added something meanwhile
    const fresh = {}, upd = {}, now = Date.now(); let skipped = 0;
    for (const r of pendingImport) {
      if (Object.keys(D.reservationProblems(r, vlans, { ...res, ...fresh })).length) { skipped++; continue; }
      const id = B.key(); fresh[id] = r; upd[`dhcp_res/${id}`] = { ...r, createdAt: now, updatedAt: now, updatedBy: ROLE_NAMES[role] };
    }
    try { if (Object.keys(upd).length) await B.update(upd); $('#i-result').innerHTML = `<div class="notice">Added ${Object.keys(upd).length} reservation${Object.keys(upd).length === 1 ? '' : 's'}${skipped ? `; ${skipped} skipped because they now clash with existing ones` : ''}.</div>`; pendingImport = null; }
    catch (err) { console.error(err); toast('Could not import. Check the connection.'); }
  }

  /* ======================================================================== events */
  function closeDialogs() { for (const id of ['#ed', '#ved', '#exp', '#imp']) $(id).hidden = true; }
  async function copy(text) { try { await navigator.clipboard.writeText(text); toast(`Copied ${text}`); } catch { toast(text); } }

  $('#si-form').addEventListener('submit', unlock);
  $('#su-form').addEventListener('submit', setup);
  $('#acct-out').addEventListener('click', signOut);
  $('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button[data-tab]'); if (b) showTab(b.dataset.tab); });

  $('#add-btn').addEventListener('click', () => openEditor());
  $('#exp-btn').addEventListener('click', () => { $('#x-vlan').value = filt.vlan || ''; $('#exp').hidden = false; });
  $('#imp-btn').addEventListener('click', () => { if (!vlanList().length) return toast('No VLANs set up yet'); $('#i-result').innerHTML = ''; pendingImport = null; $('#imp').hidden = false; });
  $('#exp-close').addEventListener('click', () => { $('#exp').hidden = true; });
  $('#imp-close').addEventListener('click', () => { $('#imp').hidden = true; });
  for (const id of ['#exp', '#imp']) $(id).addEventListener('click', (e) => { if (e.target.id === id.slice(1)) $(id).hidden = true; }); // click outside closes
  $('#q').addEventListener('input', (e) => { filt.q = e.target.value.trim(); renderTable(); });
  $('#f-vlan').addEventListener('change', (e) => { filt.vlan = e.target.value; renderCards(); renderTable(); });
  $('#f-status').addEventListener('change', (e) => { filt.status = e.target.value; renderTable(); });
  $('#vlan-cards').addEventListener('click', (e) => { const c = e.target.closest('[data-vlan]'); if (!c) return; filt.vlan = filt.vlan === c.dataset.vlan ? '' : c.dataset.vlan; $('#f-vlan').value = filt.vlan; renderCards(); renderTable(); });
  document.addEventListener('click', (e) => {
    const cp = e.target.closest('[data-copy]'); if (cp) return copy(cp.dataset.copy);
    const row = e.target.closest('tr[data-id]');
    if (row && e.target.closest('[data-edit]')) return openEditor(row.dataset.id);
    const inf = e.target.closest('.info');
    if (inf) { e.preventDefault(); e.stopPropagation(); const was = inf.classList.contains('open'); $$('.info.open').forEach((x) => x.classList.remove('open')); inf.classList.toggle('open', !was); return; }
    if (!e.target.closest('.tip')) $$('.info.open').forEach((x) => x.classList.remove('open'));
    if (row && e.target.closest('[data-toggle]')) { if (syncCfg.enabled) return toast('UniFi sync is on, so the sync box sets this'); return toggleApplied(row.dataset.id, res[row.dataset.id].status !== 'applied'); }
    const vr = e.target.closest('tr[data-vlan]');
    if (vr && e.target.closest('[data-vedit]')) return openVlan(vr.dataset.vlan);
    if (e.target.id === 'i-go') return commitImport();
    if (e.target.id === 'i-cancel') { pendingImport = null; $('#i-result').innerHTML = ''; }
  });
  $('#unifi-list').addEventListener('change', (e) => { const cb = e.target.closest('[data-apply]'); if (cb) toggleApplied(cb.closest('[data-id]').dataset.id, cb.checked); });

  // reservation editor
  const edF = ef();
  edF.addEventListener('submit', saveEditor);
  edF.elements.name.addEventListener('input', () => { edF.elements.host.value = D.slugHost(edF.elements.name.value); edRefresh(); });
  edF.elements.mac.addEventListener('blur', () => { const n = D.normalizeMac(edF.elements.mac.value); if (n) edF.elements.mac.value = n; edRefresh(); });
  edF.elements.vlan.addEventListener('change', () => {
    const vl = vlans[edF.elements.vlan.value], rg = vl && D.vlanRange(vl), ipn = D.ipToInt(edF.elements.ip.value);
    if (rg && (ipn == null || !D.inSubnet(ipn, rg.net))) edF.elements.ip.value = D.nextFreeIp(vl, res, edId) || '';
    edRefresh();
  });
  for (const n of ['mac', 'ip', 'port', 'notes']) edF.elements[n].addEventListener('input', edRefresh);
  $('#ed-next').addEventListener('click', () => { const ip = D.nextFreeIp(vlans[edF.elements.vlan.value], res, edId); if (ip) { edF.elements.ip.value = ip; edRefresh(); } else toast('No free addresses left in this VLAN\'s reserved range'); });
  $('#ed-close').addEventListener('click', () => { $('#ed').hidden = true; });
  $('#ed-cancel').addEventListener('click', () => { $('#ed').hidden = true; });
  $('#ed-del').addEventListener('click', () => deleteRes(edId));

  // VLAN editor
  const vF = vf();
  vF.addEventListener('submit', saveVlan);
  vF.elements.colour.addEventListener('input', () => { vF.elements.colourHex.value = vF.elements.colour.value.toUpperCase(); });
  vF.elements.colourHex.addEventListener('input', () => { if (/^#[0-9a-f]{6}$/i.test(vF.elements.colourHex.value)) vF.elements.colour.value = vF.elements.colourHex.value; });
  $('#vlan-add').addEventListener('click', () => openVlan());
  $('#ved-close').addEventListener('click', () => { $('#ved').hidden = true; });
  $('#ved-cancel').addEventListener('click', () => { $('#ved').hidden = true; });
  $('#ved-del').addEventListener('click', deleteVlan);

  // UniFi sync
  $('#sy-enabled').addEventListener('change', async (e) => {
    const on = e.target.checked;
    if (on && !confirm('Switch on UniFi sync?\n\nThe sync box will start adding every reservation to the Dream Machine as a fixed IP with a local DNS record, and keep them in step with this site.')) { e.target.checked = false; return; }
    try { await B.set('dhcp_sync/config', { enabled: on, changedAt: Date.now() }); toast(on ? 'UniFi sync is on' : 'UniFi sync is paused'); }
    catch (err) { console.error(err); e.target.checked = !on; toast('Could not change it'); }
  });
  $('#sy-key-new').addEventListener('click', async () => {
    if (meta.syncKeySetAt && !confirm('Make a new sync key? The sync box stops syncing until you give it the new key.')) return;
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    const key = 'abdhcp_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    try { await B.setSyncKey(await D.hashPassword(key)); $('#sy-key').value = key; $('#sy-key-out').hidden = false; $('#sy-key').select(); }
    catch (err) { console.error(err); toast('Could not make a key'); }
  });
  $('#sy-key-copy').addEventListener('click', () => copy($('#sy-key').value));

  // Google Sheet (Head Admin)
  $('#gs-save').addEventListener('click', async () => {
    const url = $('#gs-url').value.trim(), id = sheetIdOf(url);
    $('#gs-url-err').textContent = id ? '' : 'That isn\'t a Google Sheets link. Copy it from the sheet\'s address bar.';
    if (!id) return;
    if (gsCfg && gsCfg.spreadsheetId && gsCfg.spreadsheetId !== id && !confirm('Switch to this sheet? The old sheet stops syncing (its rows stay as they are).')) return;
    try { await B.set('dhcp_gsheet/config', { url: `https://docs.google.com/spreadsheets/d/${id}/edit`, spreadsheetId: id, setAt: Date.now() }); toast('Sheet saved'); }
    catch (err) { console.error(err); toast('Could not save'); }
  });
  $('#gs-clear').addEventListener('click', async () => {
    if (!confirm('Stop syncing with the Google Sheet? Its rows stay as they are; reservations here are not changed.')) return;
    try { await B.remove('dhcp_gsheet/config'); $('#gs-url').value = ''; toast('Sheet sync stopped'); } catch (err) { console.error(err); toast('Could not change it'); }
  });
  $('#gs-key-new').addEventListener('click', async () => {
    if (meta.sheetKeySetAt && !confirm('Make a new sheet key? The sheet stops syncing until it\'s connected again with the new key.')) return;
    const key = 'absheet_' + Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, '0')).join('');
    try { await B.setSheetKey(await D.hashPassword(key)); $('#gs-key').value = key; $('#gs-key-out').hidden = false; $('#gs-key').select(); }
    catch (err) { console.error(err); toast('Could not make a key'); }
  });
  $('#gs-key-copy').addEventListener('click', () => copy($('#gs-key').value));
  $('#gs-copy-script').addEventListener('click', async () => {
    try { const code = await (await fetch('gsheet/Code.gs', { cache: 'no-store' })).text(); await navigator.clipboard.writeText(code); toast('Script copied. Paste it into Extensions → Apps Script'); }
    catch (err) { console.error(err); window.open('gsheet/Code.gs', '_blank'); toast('Opened the script: select all and copy it'); }
  });

  // passwords
  $('#gp-save').addEventListener('click', () => setPassword('gp'));
  $('#hp-save').addEventListener('click', () => setPassword('hp'));

  // import / export
  $('#x-csv').addEventListener('click', () => { const { out, tag, stamp } = exportSet(); download(`ablive-dhcp${tag}-${stamp}.csv`, '\uFEFF' + D.toCsv(vlans, out), 'text/csv'); });
  $('#x-json').addEventListener('click', () => {
    const { out, tag, stamp } = exportSet();
    const rows = D.list(out).sort(D.byVlanThenIp(vlans)).map((r) => { const v = vlans[r.vlan] || {}; return { name: r.name, mac: r.mac, vlan: v.name, vlanId: v.vlanId, ip: r.ip, hostname: r.host, fqdn: D.fqdn(r.host, v), switchPort: r.port || '', status: r.status || 'planned', notes: r.notes || '' }; });
    download(`ablive-dhcp${tag}-${stamp}.json`, JSON.stringify({ exported: new Date().toISOString(), vlans, reservations: rows }, null, 2), 'application/json');
  });
  $('#x-dns').addEventListener('click', () => { const { out, tag, stamp } = exportSet(); download(`ablive-dhcp-hosts${tag}-${stamp}.txt`, D.list(out).sort(D.byVlanThenIp(vlans)).map((r) => `${r.ip}\t${D.fqdn(r.host, vlans[r.vlan])}`).join('\n') + '\n', 'text/plain'); });
  $('#i-template').addEventListener('click', () => download('ablive-dhcp-template.csv', '\uFEFFName,MAC,VLAN,IP,Hostname,Switch port,Notes\r\nvMix PC 01,aa:bb:cc:dd:ee:01,Broadcast,,,,\r\n', 'text/csv'));
  $('#i-file').addEventListener('change', (e) => importFile(e.target.files[0]));

  document.addEventListener('keydown', (e) => {
    const inf = e.target.closest && e.target.closest('.info');
    if (inf && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); inf.classList.toggle('open'); return; }
    if (e.key === 'Escape') { if ($$('.info.open').length) { $$('.info.open').forEach((x) => x.classList.remove('open')); return; } closeDialogs(); }
  });

  start();
})();

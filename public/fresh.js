// Offers a refresh when a newer version of this site has been published while the page was open.
// It never reloads by itself, and stays out of the way in full screen, in browser sources (#clean) and inside other pages.
(function () {
  'use strict';
  if (window.top !== window || !/^https?:$/.test(location.protocol)) return;
  const own = [...document.querySelectorAll('script[src], link[rel="stylesheet"]')].map((e) => e.src || e.href).filter((u) => u.startsWith(location.origin));
  const page = location.origin + location.pathname, off = () => document.fullscreenElement || document.body.classList.contains('clean');
  let first = null, bar = null, later = '';
  async function fingerprint() {
    const all = await Promise.all([page, ...own.map((u) => u.split('?')[0])].map(async (u) => {
      const r = await fetch(u, { cache: 'no-cache' }); if (!r.ok) throw new Error(r.status);
      return (await r.text()).replace(/\?v=\w+/g, '');
    }));
    let h = 5381; for (const c of all.join('\n')) h = (h * 33 ^ c.charCodeAt(0)) >>> 0;
    return String(h);
  }
  function show(v) {
    if (bar) return;
    bar = document.createElement('div'); bar.id = 'fresh'; bar.setAttribute('role', 'status');
    bar.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:999;display:flex;gap:8px;align-items:center;padding:10px 12px;background:#141821;color:#F2F2F2;border:1px solid #2A2E37;border-left:3px solid #E3141F;border-radius:6px;font:500 14px Barlow,system-ui,sans-serif;box-shadow:0 14px 34px rgba(0,0,0,.55)';
    bar.append('A new version is ready.');
    const add = (t, bg, fn) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = t; b.style.cssText = `all:unset;box-sizing:border-box;cursor:pointer;padding:6px 12px;border-radius:4px;font-weight:600;color:#fff;background:${bg}`; b.onclick = fn; bar.append(b); };
    add('Refresh', '#E3141F', async () => { try { await Promise.all(own.map((u) => fetch(u, { cache: 'reload' }))); } catch { /* reload anyway */ } location.reload(); });
    add('Later', '#2A2E37', () => { later = v; bar.remove(); bar = null; });
    document.body.append(bar);
  }
  async function check() {
    try { const v = await fingerprint(); if (first === null) first = v; else if (v !== first && v !== later && !off()) show(v); } catch { /* offline, or mid-publish */ }
  }
  document.addEventListener('fullscreenchange', () => { if (bar) bar.style.display = off() ? 'none' : 'flex'; });
  check(); setInterval(check, window.FRESH_MS || 5 * 60000);
})();

// Minimal UniFi OS / Network API stand-in for tests.
import http from 'http';
export function startMockUdm(port, apiKey) {
  const st = { networks: [
      { _id: 'n-def', name: 'Default', purpose: 'corporate', ip_subnet: '10.70.1.1/24' },
      { _id: 'n-bc', name: 'Broadcast', purpose: 'corporate', vlan_enabled: true, vlan: 30, ip_subnet: '10.70.30.1/24' },
      { _id: 'n-st', name: 'Studio', purpose: 'corporate', vlan_enabled: true, vlan: 10, ip_subnet: '10.70.10.1/24' },
    ],
    users: [{ _id: 'u-hand', mac: '11:22:33:44:55:66', name: 'Hand-made NAS', use_fixedip: true, fixed_ip: '10.70.10.50', network_id: 'n-st', note: '' }],
    log: [] };
  let n = 0;
  const srv = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.headers['x-api-key'] !== apiKey) return send(401, { error: 'unauthorized' });
      const p = req.url.replace('/proxy/network/api/s/default', '');
      const j = body ? JSON.parse(body) : null;
      if (req.method === 'GET' && p === '/rest/networkconf') return send(200, { meta: { rc: 'ok' }, data: st.networks });
      if (req.method === 'GET' && p === '/rest/user') return send(200, { meta: { rc: 'ok' }, data: st.users });
      if (req.method === 'GET' && p === '/stat/sysinfo') return send(200, { meta: { rc: 'ok' }, data: [{ version: '10.1.68' }] });
      if (req.method === 'POST' && p === '/rest/user') {
        if (st.users.some((u) => u.mac.toLowerCase() === j.mac)) return send(400, { meta: { rc: 'error', msg: 'api.err.MacUsed' }, data: [] });
        if (j.use_fixedip && st.users.some((u) => u.use_fixedip && u.fixed_ip === j.fixed_ip && u.network_id === j.network_id)) return send(400, { meta: { rc: 'error', msg: 'api.err.FixedIpAlreadyUsedByClient' }, data: [] });
        const u = { _id: 'u' + (++n), ...j }; st.users.push(u); st.log.push('POST ' + j.mac); return send(200, { meta: { rc: 'ok' }, data: [u] });
      }
      const m = /^\/rest\/user\/(.+)$/.exec(p);
      if (req.method === 'PUT' && m) { const u = st.users.find((x) => x._id === m[1]); if (!u) return send(404, { meta: { rc: 'error', msg: 'api.err.NotFound' } }); Object.assign(u, j); st.log.push('PUT ' + u.mac); return send(200, { meta: { rc: 'ok' }, data: [u] }); }
      send(404, { meta: { rc: 'error', msg: 'api.err.NotFound' } });
    });
  });
  srv.listen(port, '127.0.0.1');
  return { st, close: () => srv.close() };
}

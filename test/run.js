/* AB LIVE DHCP — tests for the core logic. Run: node test/run.js */
'use strict';
const assert = require('assert');
const D = require('../public/dhcp-core.js');

let passed = 0;
const t = async (name, fn) => { try { await fn(); passed++; } catch (e) { console.error('FAIL', name, '\n ', e.message); process.exitCode = 1; } };

(async () => {
  const V = D.DEFAULT_VLANS;

  await t('default VLANs are all valid and use 10.70.x with .2–.99 reserved', () => {
    for (const [k, v] of Object.entries(V)) {
      assert.deepStrictEqual(D.vlanProblems(v), {}, k);
      assert.ok(v.subnet.startsWith('10.70.'), k);
      assert.strictEqual(D.usage(k, v, {}).size, 98, k); // .2–.99
    }
    assert.deepStrictEqual(Object.values(V).map((v) => v.vlanId), [1, 10, 20, 30, 40, 50, 99]);
  });

  await t('IPv4 parsing', () => {
    assert.strictEqual(D.intToIp(D.ipToInt('10.70.10.5')), '10.70.10.5');
    for (const bad of ['10.70.10', '10.70.10.256', '10.70.010.5', 'abc', '', '1.2.3.4.5']) assert.strictEqual(D.ipToInt(bad), null, bad);
    assert.strictEqual(D.parseCidr('10.70.10.5/24'), null);
    assert.ok(D.parseCidr('10.70.10.0/24'));
  });

  await t('MAC normalising and checks', () => {
    for (const m of ['AA:BB:CC:DD:EE:F0', 'aa-bb-cc-dd-ee-f0', 'aabb.ccdd.eef0', 'aabbccddeef0']) assert.strictEqual(D.normalizeMac(m), 'aa:bb:cc:dd:ee:f0', m);
    assert.ok(D.macProblem('aa:bb:cc'));
    assert.ok(D.macProblem('ff:ff:ff:ff:ff:ff'));
    assert.ok(D.macProblem('01:00:5e:00:00:01')); // multicast
    assert.strictEqual(D.macProblem('00:11:22:33:44:55'), null);
  });

  await t('hostnames', () => {
    assert.strictEqual(D.slugHost('vMix PC 01'), 'vmix-pc-01');
    assert.strictEqual(D.slugHost('  Café — Rack #2 '), 'cafe-rack-2');
    assert.ok(D.hostProblem('-bad'));
    assert.ok(D.hostProblem('Bad'));
    assert.strictEqual(D.hostProblem('ok-1'), null);
    assert.strictEqual(D.fqdn('vmix-01', V.broadcast), 'vmix-01.broadcast.dhcp.ablive.tech');
    assert.strictEqual(D.fqdn('phone', V.guest), 'phone');
  });

  const res = {
    a: { name: 'vMix 01', mac: '00:11:22:33:44:01', vlan: 'broadcast', ip: '10.70.30.2', host: 'vmix-01' },
    b: { name: 'vMix 02', mac: '00:11:22:33:44:02', vlan: 'broadcast', ip: '10.70.30.3', host: 'vmix-02' },
  };

  await t('next free IP skips taken addresses and the gateway', () => {
    assert.strictEqual(D.nextFreeIp(V.broadcast, res), '10.70.30.4');
    assert.strictEqual(D.nextFreeIp(V.broadcast, res, 'a'), '10.70.30.2');
    assert.strictEqual(D.nextFreeIp(V.studio, res), '10.70.10.2');
    const full = {}; for (let i = 2; i <= 99; i++) full['r' + i] = { vlan: 'dante', ip: '10.70.40.' + i };
    assert.strictEqual(D.nextFreeIp(V.dante, full), null);
    assert.deepStrictEqual(D.usage('dante', V.dante, full), { used: 98, size: 98 });
  });

  await t('reservation checks', () => {
    const ok = { name: 'Riedel antenna 1', mac: '00-11-22-33-44-10', vlan: 'comms', ip: '10.70.50.10', host: 'riedel-antenna-1' };
    assert.deepStrictEqual(D.reservationProblems(ok, V, res), {});
    const p = (over) => Object.keys(D.reservationProblems({ ...ok, ...over }, V, res));
    assert.deepStrictEqual(p({ ip: '10.70.30.10' }), ['ip']);             // wrong subnet
    assert.deepStrictEqual(p({ ip: '10.70.50.1' }), ['ip']);              // gateway
    assert.deepStrictEqual(p({ ip: '10.70.50.150' }), ['ip']);            // in the DHCP pool
    assert.deepStrictEqual(p({ mac: '00:11:22:33:44:01' }), ['mac']);     // duplicate MAC
    assert.deepStrictEqual(p({ vlan: 'broadcast', ip: '10.70.30.2', host: 'x' }), ['ip']); // duplicate IP
    assert.deepStrictEqual(p({ vlan: 'broadcast', ip: '10.70.30.9', name: 'VMIX 01' }), ['name']); // same hostname (vmix-01) on the same VLAN
    assert.deepStrictEqual(p({ vlan: 'studio', ip: '10.70.10.9', name: 'VMIX 01' }), []);              // fine on another VLAN
    assert.deepStrictEqual(p({ name: '***' }), ['name']);                                                // no letters or numbers
    assert.strictEqual(D.clean({ ...ok, host: 'Typed-Something' }).host, 'riedel-antenna-1');           // typed hostnames are ignored
    assert.deepStrictEqual(p({ vlan: 'nope' }), ['vlan']);
    assert.deepStrictEqual(p({ name: '' }), ['name']);
    // editing a reservation doesn't clash with itself
    assert.deepStrictEqual(D.reservationProblems(res.a, V, res, 'a'), {});
  });

  await t('CSV export and import round trip', () => {
    const csv = D.toCsv(V, res);
    assert.ok(csv.startsWith('Name,MAC,VLAN,VLAN ID,IP,Hostname,FQDN'));
    assert.ok(csv.includes('vmix-01.broadcast.dhcp.ablive.tech'));
    const imp = D.importCsv(csv, V, {});
    assert.deepStrictEqual(imp.errors, []);
    assert.strictEqual(imp.ok.length, 2);
    // duplicates against existing reservations are reported
    assert.strictEqual(D.importCsv(csv, V, res).errors.length, 2);
    // blank IP and hostname get filled in; VLAN by ID works; rows checked against each other
    const r2 = D.importCsv('Name,MAC,VLAN\nCam 1,00:aa:bb:cc:dd:01,30\nCam 2,00:aa:bb:cc:dd:02,Broadcast\nCam 3,00:aa:bb:cc:dd:02,Broadcast\n', V, res);
    assert.deepStrictEqual(r2.ok.map((r) => [r.ip, r.host]), [['10.70.30.4', 'cam-1'], ['10.70.30.5', 'cam-2']]);
    assert.strictEqual(r2.errors.length, 1);
    // formula-looking cells are neutralised in exports
    assert.ok(D.toCsv(V, { x: { ...res.a, notes: '=HYPERLINK("x")' } }).includes(`"'=HYPERLINK(""x"")"`));
  });

  await t('password hashing', async () => {
    const h = await D.hashPassword('TexGuest');
    assert.match(h, /^[0-9a-f]{64}$/);
    assert.strictEqual(h, await D.hashPassword('TexGuest'));
    assert.notStrictEqual(h, await D.hashPassword('texguest'));
    assert.ok(D.passwordProblem('short'));
    assert.strictEqual(D.passwordProblem('TexGuest'), null);
  });

  console.log(`${passed} test groups passed${process.exitCode ? ', some FAILED' : ''}`);
})();

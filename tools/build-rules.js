/* Builds database.rules.json. Run: node tools/build-rules.js
   Three roles, each unlocked by writing a password/key hash into the browser's (or sync box's) own session:
   head (Head Admin password), guest (guest password), sync (the UniFi sync box's key),
   sheet (the Google Sheet's Apps Script key: two-way sync of reservations; Head Admin sets which sheet). */
'use strict';
const fs = require('fs');
const path = require('path');
const sess = (k) => `root.child('dhcp_sessions').child(auth.uid).child('${k}').val() == root.child('dhcp_secret').child('${k}').val()`;
const is = (k) => `(auth != null && root.child('dhcp_secret').child('${k}').exists() && ${sess(k)})`;
const HEAD = is('head'), GUEST = is('guest'), SYNC = is('sync'), SHEET = is('sheet');
const or = (...a) => a.join(' || ');
const hash = { '.validate': "newData.isString() && newData.val().matches(/^[0-9a-f]{64}$/)" };
const sessCheck = (k) => ({ '.validate': `newData.parent().parent().parent().child('dhcp_secret').child('${k}').exists() && newData.val() == newData.parent().parent().parent().child('dhcp_secret').child('${k}').val()` });

const rules = {
  rules: {
    '.read': false,
    '.write': false,
    dhcp_meta: {
      ready: {
        '.read': true,
        '.write': 'auth != null && !data.exists()',
        '.validate': "newData.val() == true && newData.parent().parent().child('dhcp_secret').child('head').exists()",
      },
      guestSetAt: { '.read': HEAD, '.write': HEAD, '.validate': 'newData.isNumber()' },
    },
    dhcp_secret: {
      head: { '.write': `auth != null && (!data.exists() || root.child('dhcp_sessions').child(auth.uid).child('head').val() == data.val())`, ...hash },
      guest: { '.write': HEAD, ...hash },
      sync: { '.write': HEAD, ...hash },
      sheet: { '.write': HEAD, ...hash },
    },
    dhcp_sessions: {
      $uid: {
        '.read': 'auth != null && auth.uid == $uid',
        '.write': 'auth != null && auth.uid == $uid',
        head: sessCheck('head'),
        guest: sessCheck('guest'),
        sync: sessCheck('sync'),
        sheet: sessCheck('sheet'),
        $other: { '.validate': false },
      },
    },
    dhcp_vlans: {
      '.read': or(HEAD, GUEST, SYNC, SHEET),
      '.write': HEAD,
      $vlan: {
        '.validate': "$vlan.matches(/^[a-z0-9-]{1,24}$/) && newData.hasChildren(['name', 'vlanId', 'subnet', 'gateway', 'reservedFrom', 'reservedTo']) && newData.child('vlanId').isNumber() && newData.child('vlanId').val() >= 1 && newData.child('vlanId').val() <= 4094",
      },
    },
    dhcp_res: {
      '.read': or(HEAD, GUEST, SYNC, SHEET),
      $id: {
        // guests can't add, change or delete anything on a Head-Admin-only VLAN (e.g. Management)
        // the sync box may add (never change or delete) a reservation it found already set up on the Dream Machine
        '.write': or(HEAD, SHEET, `(${SYNC} && !data.exists() && newData.child('fromUnifi').exists() && newData.child('fromUnifi').val() == newData.child('ip').val())`, `(${GUEST} && (!data.exists() || root.child('dhcp_vlans').child(data.child('vlan').val()).child('headOnly').val() != true) && (!newData.exists() || root.child('dhcp_vlans').child(newData.child('vlan').val()).child('headOnly').val() != true))`),
        '.validate': "$id.matches(/^[A-Za-z0-9_-]{1,40}$/) && newData.hasChildren(['name', 'mac', 'vlan', 'ip', 'host']) && newData.child('name').isString() && newData.child('name').val().length <= 60 && newData.child('mac').isString() && newData.child('mac').val().matches(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/) && newData.child('ip').isString() && newData.child('ip').val().matches(/^\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}$/) && newData.child('host').isString() && newData.child('host').val().matches(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/) && root.child('dhcp_vlans').child(newData.child('vlan').val()).exists()",
        fromUnifi: { '.validate': "newData.isString() && newData.val().matches(/^\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}$/)" },
        // the sync box may otherwise only report back: status and its sync note, on reservations that exist
        status: {
          '.write': SYNC,
          '.validate': "newData.val() == 'planned' || newData.val() == 'applied'",
        },
        sync: {
          '.write': SYNC,
          '.validate': "newData.parent().child('mac').exists() && newData.hasChildren(['state', 'at']) && (newData.child('state').val() == 'ok' || newData.child('state').val() == 'waiting' || newData.child('state').val() == 'error') && newData.child('at').isNumber() && (!newData.child('message').exists() || (newData.child('message').isString() && newData.child('message').val().length <= 300))",
        },
      },
    },
    // Google Sheet: only the Head Admin (and the sheet's own script) can see which sheet it is or how it's doing
    dhcp_gsheet: {
      config: {
        '.read': or(HEAD, SHEET),
        '.write': HEAD,
        '.validate': "newData.hasChildren(['spreadsheetId', 'url']) && newData.child('spreadsheetId').isString() && newData.child('spreadsheetId').val().matches(/^[A-Za-z0-9_-]{20,100}$/) && newData.child('url').isString() && newData.child('url').val().length <= 300",
      },
      keySetAt: { '.read': HEAD, '.write': HEAD, '.validate': 'newData.isNumber()' },
      status: {
        '.read': HEAD,
        '.write': or(SHEET, HEAD),
        '.validate': "newData.hasChildren(['lastSeen']) && newData.child('lastSeen').isNumber()",
      },
    },
    dhcp_sync: {
      config: {
        '.read': or(HEAD, GUEST, SYNC, SHEET),
        '.write': HEAD,
        '.validate': "newData.hasChildren(['enabled']) && newData.child('enabled').isBoolean()",
      },
      keySetAt: { '.read': HEAD, '.write': HEAD, '.validate': 'newData.isNumber()' },
      status: {
        '.read': or(HEAD, GUEST),
        '.write': SYNC,
        '.validate': "newData.hasChildren(['lastSeen']) && newData.child('lastSeen').isNumber()",
      },
    },
  },
};
fs.writeFileSync(path.join(__dirname, '..', 'database.rules.json'), JSON.stringify(rules, null, 2) + '\n');
console.log('database.rules.json written');

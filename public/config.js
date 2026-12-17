/* AB LIVE DHCP — hosted settings. None of these values are secret: access is enforced by the database rules
   (database.rules.json, published in the Firebase console of the "AB LIVE DHCP" project).
   firebase: the web app config of the "AB LIVE DHCP" Firebase project (README → One-time setup, step 1).
             Leave it as null to run in demo mode, which saves to the current browser only. */
window.DHCP_CONFIG = {
  firebase: null,
  // firebase: {
  //   apiKey: '…',
  //   authDomain: 'ab-live-dhcp.firebaseapp.com',
  //   databaseURL: 'https://ab-live-dhcp-default-rtdb.europe-west1.firebasedatabase.app',
  //   projectId: 'ab-live-dhcp',
  //   storageBucket: 'ab-live-dhcp.firebasestorage.app',
  //   messagingSenderId: '…',
  //   appId: '…',
  // },
};

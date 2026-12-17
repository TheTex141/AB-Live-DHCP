# Emulator tests

Checks the database rules and the sync box end to end against the Firebase emulators and a mock Dream Machine.
Needs Java 11+. From this folder:

```
npm i firebase-tools@13 firebase@10.12.2
cp ../../database.rules.json .
echo '{ "database": [ { "instance": "demo-dhcp", "rules": "database.rules.json" } ], "emulators": { "database": { "port": 9000, "host": "127.0.0.1" }, "auth": { "port": 9099, "host": "127.0.0.1" }, "singleProjectMode": true } }' > firebase.json
npx firebase emulators:exec --project demo-dhcp --only database,auth "node rules-test.mjs"
npx firebase emulators:exec --project demo-dhcp --only database,auth "node sync-e2e.mjs"
npx firebase emulators:exec --project demo-dhcp --only database,auth "node gsheet-e2e.mjs"   # the real Code.gs, with Google services mocked
```

# AB LIVE DHCP

MAC-to-IP reservations for the studio network, in the AB LIVE design, at **dhcp.ablive.tech**.

- Every VLAN from the network plan: Management, Studio, Production, Broadcast, Dante, Comms and Guest (all 10.70.x.0/24)
- Pick a VLAN and it fills in the next free address from that VLAN's reserved range (.2–.99). The rest of each /24 is left for UniFi to hand out automatically
- Checks everything before saving: MAC format, duplicate MACs or IPs, addresses outside the VLAN or its reserved range, the gateway, and duplicate hostnames
- Hostnames are made from the device name, with each VLAN's domain (e.g. `vmix-pc-01.broadcast.dhcp.ablive.tech`)
- **Apply in UniFi** lists what still needs adding on the Dream Machine, with click-to-copy MAC, IP and DNS name. Tick each one off when it's done
- Import from CSV, export as CSV, JSON or a hosts-style DNS list
- Everyone with it open stays in sync

## Passwords, not accounts

There are no user accounts or usernames, just two passwords:

| Password | Can |
|---|---|
| **Guest** | View, add, edit and delete reservations, import and export |
| **Head Admin** | All of that, plus edit the VLANs and change both passwords (**Passwords** tab) |

The sign-in screen has one password box and works out which password was typed. Changing the guest password signs every guest out at once. Only a SHA-256 hash of each password is stored, and nobody can read it back, not even the Head Admin. There is no reset link, so keep the Head Admin password somewhere safe. (If it's ever lost, delete `dhcp_secret/head` and `dhcp_meta/ready` in the Firebase console and the site asks for a new one.)

**How it's enforced:** each browser signs in to Firebase anonymously, then writes the password's hash to its own session. The database rules (`database.rules.json`) only accept that write when the hash matches, and check the session on every read and write of the data. So the protection holds even against someone editing the page in their browser.

## One-time setup

1. **Firebase project.** At [console.firebase.google.com](https://console.firebase.google.com) create a new project, **AB LIVE DHCP** (ID e.g. `ab-live-dhcp`), on the free Spark plan.
   - **Build → Authentication → Get started → Sign-in method:** turn on **Anonymous**. Under **Settings → Authorized domains**, add `dhcp.ablive.tech`.
   - **Build → Realtime Database → Create database:** location **Belgium (europe-west1)**, start in **locked mode**.
   - **Rules** tab: paste in the whole of `database.rules.json` and **Publish**.
   - **Project settings → General → Your apps → Web (`</>`):** register an app called *AB LIVE DHCP* (no Hosting). Copy the `firebaseConfig` values into `public/config.js` in place of `firebase: null`.
2. **GitHub Pages.** Settings → Pages → Source: **GitHub Actions**. Every push to `main` runs the tests and redeploys (Actions → *Deploy site*).
3. **DNS (GoDaddy, ablive.tech).** Add a `CNAME` record: host `dhcp`, pointing to `thetex141.github.io`. Once Settings → Pages shows the certificate is ready, tick **Enforce HTTPS**.
4. **First run.** Open dhcp.ablive.tech **straight away** and set the Head Admin password. Until that's done, the first person to open the site can set it. Then set a guest password on the **Passwords** tab.

Until step 1 is done, the site runs in **demo mode**: it works fully but saves to the current browser only, with an amber banner at the top.

## Data

Everything lives in the AB LIVE DHCP project's Realtime Database:

| Path | Holds |
|---|---|
| `dhcp_vlans/<key>` | name, VLAN ID, subnet, gateway, reserved range, domain, EtherLight colour |
| `dhcp_res/<id>` | name, MAC, VLAN key, IP, hostname, switch port, notes, status (`planned`/`applied`), timestamps |
| `dhcp_secret/head`, `dhcp_secret/guest` | password hashes (unreadable) |
| `dhcp_sessions/<uid>` | each browser's unlocked hash |
| `dhcp_meta` | `ready` (set up), `guestSetAt` |

## Develop

```
npm test        # core logic tests (IP maths, checks, CSV)
npm start       # serves public/ on http://localhost:8080 (demo mode unless config.js has a project)
```

`dhcp-core.js` has all the checks and IP maths with no browser or Firebase code, so `test/run.js` covers it directly.

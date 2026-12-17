# AB LIVE DHCP sync

Puts every reservation from **dhcp.ablive.tech** onto the UniFi Dream Machine automatically: a **fixed IP** on the right network, plus a **local DNS record** (e.g. `vmix-pc-01.broadcast.dhcp.ablive.tech`). Nobody has to type anything into UniFi.

It runs on a Raspberry Pi or in Docker at the studio, because only something on the studio network can reach the Dream Machine. It checks in every 30 seconds.

- **Off until you switch it on.** On the site: **UniFi sync → Sync to the Dream Machine**. While it's off, the sync box only checks in and changes nothing.
- **Adds and updates** a client's fixed IP, network and DNS record so they match the site. Devices that have never connected are added too, so the address is ready before the kit is plugged in.
- **Removes** the fixed IP and DNS record when a reservation is deleted on the site (or its MAC changes).
- **Brings in reservations already on the Dream Machine.** A fixed IP set up by hand in UniFi, on one of the site's VLANs, appears on the site as a normal reservation for that device (same IP, its UniFi name, marked **🔒 From UniFi**), so nobody else can be given that address. From then on the sync manages it like any other: change it or delete it on the site and the Dream Machine follows. This only happens while sync is switched on.
- **Leaves everything else alone.** Every client it manages gets *Managed by dhcp.ablive.tech* added to its UniFi note. Fixed IPs on networks the site doesn't have, or whose address the site has already given to another device, are left as they are and listed under **Left in UniFi only** on the UniFi sync tab.
- **Waits for missing VLANs.** A reservation on a VLAN that isn't on the Dream Machine yet shows **Waiting** and goes through as soon as the network exists. VLANs are matched on ID *and* subnet.
- **Can't change the site.** The sync key only lets it report back (Applied / Waiting / Error). It can't add, edit or delete reservations, change VLANs or switch itself on.

## What you need

1. **A UniFi API key.** In UniFi Network: **Settings → Control Plane → Integrations → Create API Key**, named *AB LIVE DHCP sync*. (If your UniFi version doesn't offer API keys, a *local* admin account works instead: `UNIFI_USERNAME` / `UNIFI_PASSWORD`.)
2. **A sync key.** On the site, signed in as Head Admin: **UniFi sync → Make a new sync key**. It's shown once.
3. **The Dream Machine's address** from the box: `https://192.168.0.1` today, `https://10.70.1.1` after the network rebuild.

Put the box on the **Management** network (VLAN 1). The firewall plan lets Management reach the Dream Machine, and Dante and Comms stay isolated.

## Raspberry Pi

```
curl -fsSL https://raw.githubusercontent.com/TheTex141/AB-Live-DHCP/main/sync/install-pi.sh | sudo bash
```

It installs Node.js if needed, asks for the three settings above, tests the connections, and starts a service that runs on boot. Run the same command again to update.

| | |
|---|---|
| Watch it | `journalctl -u ablive-dhcp-sync -f` |
| Test connections | `sudo ablive-dhcp-sync --check` |
| See what it would change | `sudo ablive-dhcp-sync --dry-run` |
| Change settings | `sudo nano /etc/ablive-dhcp-sync.env` then `sudo systemctl restart ablive-dhcp-sync` |

## Docker

Make a folder with `docker-compose.yml` from this directory, and a `.env` copied from `.env.example` with your settings filled in. Then:

```
docker compose up -d                                         # build from GitHub and start
docker compose logs -f                                       # watch it
docker compose run --rm ablive-dhcp-sync node sync.js --check    # test connections
docker compose up -d --build                                 # update
```

## Going live (deploy day)

1. Build the new networks on the Dream Machine (see the network plan).
2. `--check`: should say *Site: connected* and *Dream Machine: connected*.
3. `--dry-run`: lists every fixed IP it would add. Check it looks right.
4. On the site, switch **Sync to the Dream Machine** on. Within 30 seconds the reservations show **Applied**.

To stop at any time, switch it off on the site. Nothing already on the Dream Machine is undone, and it simply stops making changes.

## Settings

| Variable | |
|---|---|
| `DHCP_SYNC_KEY` | From the site's UniFi sync tab |
| `UNIFI_URL` | e.g. `https://10.70.1.1` |
| `UNIFI_API_KEY` | UniFi API key, or `UNIFI_USERNAME` + `UNIFI_PASSWORD` (local admin) |
| `UNIFI_SITE` | `default` unless you've renamed the UniFi site |
| `UNIFI_VERIFY_TLS` | `0` (default) accepts the Dream Machine's self-signed certificate |
| `SYNC_INTERVAL_SECONDS` | How often it checks, default 30 (minimum 10) |
| `FIREBASE_API_KEY`, `FIREBASE_DATABASE_URL` | The site's database. Already filled in |
| `STATE_DIR` | Where it keeps its site sign-in (default `./state`, `/data` in Docker) |

The UniFi key and sync key only ever live in this box's settings file, never on the site.

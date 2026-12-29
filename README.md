<img src="docs/icon.svg" width="72" height="72" alt="OSapi icon">

# OSapi

An open source gateway for the programs you host at home. Your page runs on Cloudflare, your programs and databases stay on your own network, and OSapi decides who gets through and which program answers.

It has two parts. One runs at Cloudflare, as a single Worker with a D1 database. The other, OSapi Home, runs in a container at home and sends each call to the right program. Your page stays up when your server goes down.

```text
api.example.com
  → OSapi at Cloudflare      checks who is calling
  → your tunnel              private, with no address of its own
  → your container           sends each call to the right backend
       /casino/*  → 192.168.1.50:3000 → its database
       /shop/*    → 192.168.1.60:8080 → its database
```

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Chupp-Development-Works/OSapi-api-gateway)

![Demo: a game server at home is added as a backend, gets a route that needs a key, and an app gets its own key. A call without the key is refused with 403, and the same call with the key returns the scores.](docs/demo.gif)

## Contents

- [What it does](#what-it-does)
- [Install](#install): [the container](#1-set-up-your-container), [the tunnel](#2-add-it-to-your-tunnel), [OSapi](#3-deploy-osapi), [connect them](#4-connect-them), [first steps](#5-first-steps)
- [Start and stop OSapi Home](#start-and-stop-osapi-home)
- [Manage who gets in](#manage-who-gets-in): [services](#services), [IPs](#ips), [domains](#domains)
- [Backends](#backends)
- [The manager's address](#the-managers-address)
- [Routes](#routes): [who can call it](#who-can-call-it), [paths](#paths), [look at a route](#look-at-a-route), [the config file](#start-from-a-file)
- [Update OSapi](#update-osapi)
- [Troubleshooting](#troubleshooting)
- [Work on it locally](#work-on-it-locally)
- [What your backend receives](#what-your-backend-receives)
- [Limits](#limits)
- [License](#license)

## What it does

- Keeps your page online when your server is off, and tells it that the server is offline
- Your container refuses every call that OSapi hasn't checked, however it gets there
- Keeps your server private. You don't open any ports, and your home IP stays hidden.
- Only lets through the routes you list. Everything else stops at Cloudflare.
- Sends each route to the backend you pick, anywhere on your home network
- Lets you choose who can call each route: anyone, or only the services and IPs you pick
- Gives every service its own key, which you can limit to certain routes and revoke
- Lets you allow IP addresses, for a day or for good
- Lets pages on the websites you choose call your API
- Opens a private route from the manager, with a link that stops after 10 minutes
- Shows blocked calls, and whether your server and each backend are online
- Has a private manager, behind your own Cloudflare login, with the full docs built in

## Install

You need:

- A free [Cloudflare account](https://dash.cloudflare.com/sign-up) with a domain on it. These steps use `example.com`, so put your own in its place.
- A [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/) in your home network, with `cloudflared` 2025.7.0 or newer. To check, run `cloudflared --version` where it runs.
- A container, VM or machine at home for OSapi Home, with Debian 12 or 13, or with Docker.

You end up with one address:

| Address | What it's for | Who gets in |
| --- | --- | --- |
| `api.example.com` | Your page and API | You decide, for each route |
| `api.example.com/manage` | The manager | Only you |

### 1. Set up your container

This installs OSapi Home. A small guestbook comes with it, to try things out. You [add your own programs](#backends) later.

**Debian 12 or 13.** Run this as root in the container. In place of `TUNNEL-IP`, put the IP of the machine or container that runs your tunnel. If the tunnel runs in this same container, use this container's own IP.

```sh
apt update && apt install -y curl
curl -fsSL https://raw.githubusercontent.com/Chupp-Development-Works/OSapi-api-gateway/main/install/home-debian.sh | bash -s -- TUNNEL-IP
```

To see the IP of a machine or container, run `hostname -I` in it.

**Docker.** In a copy of this repository, with this machine's own IP. In its firewall, only let in your tunnel.

```sh
cd home/docker
OSAPI_IP=192.168.1.20 docker compose up -d --build
docker compose exec home cat /secret/secret
```

**Keep the address and the secret** that the installer ends with. With Docker, the address is that IP and port 8080, and the last command shows the secret. You need them in step 4.

### 2. Add it to your tunnel

This lets OSapi reach the container through your tunnel. The container gets no address on the internet.

1. In the Cloudflare dashboard, go to **Networking**, then **Routes**.
2. Select **Create route**, then **Tunnel CIDR**.
3. Pick your tunnel. Enter the container's IP with `/32` at the end, such as `192.168.1.20/32`. That means only this one machine.
4. Select **Create route**.

You only do this once, also when you add more backends.

### 3. Deploy OSapi

**Make the manager's login**

1. In **Zero Trust**, go to **Access controls**, then **Applications**. Select **Create new application**, then **Self-hosted and private**.
2. Add the public hostname `api.example.com`, with the path `manage`.
3. Add an **Allow** policy that includes only your own email address.
4. In the cookie settings, turn on **HTTP Only**. Then a page on `api.example.com` can't read your login. Save.
5. Open the application again and copy its **Application Audience (AUD) Tag**.

**Deploy it**

6. Select the **Deploy to Cloudflare** button at the top of this page and connect your GitHub or GitLab account. Cloudflare puts your own copy of OSapi there.
7. Fill in these settings, then start the deploy:

   | Setting | What to enter |
   | --- | --- |
   | `MANAGE_HOST` | `api.example.com/manage` |
   | `MANAGE_TEAM` | Your Zero Trust team name: the part before `.cloudflareaccess.com` |
   | `MANAGE_AUD` | The AUD tag you just copied |

**Let it use your network**

Cloudflare's build token can't use your private network until you allow it. The first deploy works without, so do this after it.

8. Open [your API tokens](https://dash.cloudflare.com/profile/api-tokens) and edit the build token of your Worker. Add the permission **Account**, **Connectivity Directory**, **Admin**, and save.
9. Open your Worker's last build and run it again.

**Add your address**

10. Open **Workers & Pages** and select your Worker. Go to **Settings**, **Domains & Routes**, **Add**, then **Custom Domain**. Enter `api.example.com`.

   **Does `api.example.com` already go to your home,** such as through Nginx Proxy Manager? Turn it off there and delete its DNS record in Cloudflare first. Otherwise calls keep going around OSapi.

> [!WARNING]
> Don't use **Protect this Worker behind Access**. It covers the whole Worker, so everyone who calls your API would have to sign in.

To change a setting later, open your Worker and go to **Settings**, then **Variables and Secrets**.

### 4. Connect them

1. Open `https://api.example.com/manage` and sign in.
2. On the **Backends** tab, select **Connect**. Enter the address and secret from step 1.
3. Open **Overview**. It should say **Home server is online**. If it doesn't, see [Troubleshooting](#troubleshooting).

### 5. First steps

1. **Try your page.** Open `https://api.example.com` and post a message in the guestbook.
2. **Stop the container and reload.** The page still opens, and says the server is offline.
3. **Add your own program.** Make it a [backend](#backends), then [send a route to it](#routes).
4. **Add a service.** On the **Services** tab, select **Add service** to [make a key](#services).

Don't leave the guestbook open to everyone, because it has no spam protection. Remove its route on the **Routes** tab to turn it off.

## Start and stop OSapi Home

On Debian, it runs as a service named `osapi`.

| To do this | Run this |
| --- | --- |
| See if it's running | `systemctl status osapi` |
| Stop it until the next reboot | `systemctl stop osapi` |
| Stop it for good | `systemctl disable --now osapi` |
| Turn it back on | `systemctl enable --now osapi` |
| See what went wrong | `journalctl -u osapi` |

With Docker, use `docker compose stop` and `docker compose start` in `home/docker`. It stays stopped after a reboot.

The part at Cloudflare needs no service. It's always on.

## Manage who gets in

Open `api.example.com/manage` and sign in.

| Tab | What you can do |
| --- | --- |
| Overview | See if your server is online, how many services, IPs, domains and routes you have, and the latest problems. |
| Services | Make a key for each program that calls your API, and revoke it. |
| IPs | Let an address in without a key. |
| Domains | Choose which websites' pages can call your API. |
| Routes | Add, change and remove what can reach your server, and who can call it. Select a path to open it. |
| Backends | Add the programs at home that answer calls, and see if they're online. |
| Problems | See blocked calls and server problems. |

Changes work within about 10 seconds. You don't need to deploy again.

**Docs**, in the bottom right corner, opens these docs inside the manager, with your own addresses filled in. They start at the tab you're on, float over the page, and have a search and a bigger size for reading.

![The Overview tab with the docs open, which explain what happens to a call](docs/docs.png)

Select your account at the bottom of the sidebar for the rest:

- **Activity** shows the last 50 changes made in the manager, and who made them.
- **Sign-in settings** shows how the manager is locked.
- **Check for updates** says if there's a newer version. When there is one, a yellow button appears above your account too.
- **Sign out**

### Services

1. On the **Services** tab, select **Add service** and enter a name, such as "Discord bot".
2. Choose the routes it can use, or leave it on every route. A route that [only lets in services you picked](#who-can-call-it) isn't part of "every route", so choose that one by name.
3. Copy the key. It's only shown once.

The service sends its key with every call:

```sh
curl -H "X-OSapi-Key: osapi_..." https://api.example.com/api/stats
```

Never put a key in a web page or an app you give to people, because anyone can read it there. Make those routes public, and use your own login in your backend.

### IPs

An allowed address can use private routes without a key, unless you [pick others for a route](#who-can-call-it). Everyone behind the same address gets in, and home and phone addresses change, so use keys for services.

### Domains

A browser doesn't let a page on one website use an API on another, unless the API allows it. If a page on `www.example.com` should call `api.example.com`:

1. On the **Domains** tab, select **Allow a domain**.
2. Enter `www.example.com`, or `*.example.com` for everything under it.

Once you add one, pages on every other website are refused. With an empty list, OSapi leaves this to your API. Your own page, on the same address as the API, always works.

Pages on an allowed website can use routes that anyone can call, and their visitors' cookies for your API are sent along. So only add websites you trust.

This isn't a lock. Browsers follow it, but a program can pretend to be any website. That's why a domain never opens a private route. Use keys for that.

## Backends

A backend is a program on your home network that answers calls. OSapi Home sends each route to the one you pick.

![The Backends tab, with two backends that are online](docs/backends.png)

1. On the **Backends** tab, select **Add backend**.
2. Enter a name, and the IP and port it runs on, such as `192.168.1.50:3000`. For a program in the same container as OSapi Home, use `127.0.0.1` and its port.
3. Wait for it to say **Online**.
4. On the **Routes** tab, add a route such as `/casino/*`, and set **Send it to** to your backend.

About 10 seconds later, `https://api.example.com/casino/spin` goes to `http://192.168.1.50:3000/casino/spin`. The backend gets the whole path, so it has to expect `/casino` at the start.

- **You pick a backend, not a database.** The backend is the program in between: it checks who the user is, does the work, and uses its own database. Never open a database to the internet.
- **It has to be reachable from OSapi Home.** On another machine, it has to listen on `0.0.0.0`, not `127.0.0.1`. Give that machine a fixed IP.
- **Keep it private.** In its firewall, only let in OSapi Home's IP. Then nobody can go around OSapi.
- **Only home addresses work:** private IPs, Tailscale IPs and `127.0.0.1`.
- **It can use `https://`.** The certificate isn't checked.

OSapi doesn't log your users in. Your backend still has to check who may do what.

Routes without a backend go to the guestbook in the container.

Files in `public/` are your page. Replace the guestbook with your own.

## The manager's address

The manager can be on a path of your API's address, or have an address of its own. `MANAGE_HOST` says which: `api.example.com/manage` or `manage.example.com`. The Access application has to cover the same one.

To move it to a path:

1. Edit the manager's Access application. Add the public hostname `api.example.com` with the path `manage`, and turn on **HTTP Only** in its cookie settings.
2. In your Worker's settings, change `MANAGE_HOST` to `api.example.com/manage`. Check that `MANAGE_AUD` is still this application's AUD tag.
3. Open `https://api.example.com/manage`. When it works, remove the old address from the Worker and from the application.

On a path, your API and the manager are one website to a browser. OSapi keeps them apart: only a tab that opens the manager can use it, never a script on another page. That also means a service worker at the top of `api.example.com` is refused, because it would control the manager too. If you host pages there that you don't fully trust, give the manager an address of its own.

## Routes

Routes are what can reach your server. Nothing else gets through.

![The manager's Routes tab, which shows who can call each route](docs/manage.png)

1. On the **Routes** tab, select **Add route**, or **Edit** on one you have.
2. Enter the [path](#paths), and choose the methods it accepts.
3. If you have [backends](#backends), choose which one to send it to.
4. Choose [who can call it](#who-can-call-it), and save.

<img src="docs/route.png" width="560" alt="The form for a route, with a backend, the Discord bot service and the Office IP picked">

If a service's key was limited to a path you rename, the key moves along.

### Who can call it

| Setting | Who gets in | What you can pick |
| --- | --- | --- |
| **Allowed IP or key** | A service with its key, or an allowed IP. Either one is enough. New routes start with this. | Services and IPs |
| **Key only** | A service with its key | Services |
| **Anyone** | Everyone on the internet | Nothing |

**Any service** and **Any allowed IP** are on until you turn them off, and include ones you add later. Turn one off to pick from a list.

- **The ones you pick get in right away,** even if a service's key was limited to other routes.
- **Everyone else stays out.** That includes keys that work on every route.
- **If you remove the last one you picked, nobody gets in** until you choose again.

### Paths

| Path | What it covers |
| --- | --- |
| `/api/posts` | Only that path |
| `/api/posts/:id` | One more part, such as `/api/posts/7` |
| `/api/files/*` | Everything under `/api/files/` |

If two routes cover the same call, the more specific one counts. The manager puts them in the right order for you.

### Look at a route

On the **Routes** tab, select a path to open it in a new tab. The first time, OSapi may ask for your API's address, such as `api.example.com`. If a route covers many paths, you choose which one.

A browser can't send a key, so for private and key-only routes the link carries a token instead. It only works for that one path, can only read, and stops after 10 minutes. Anyone you send the link to can open it until then. Your server never sees the token.

Routes that don't answer `GET` can't be opened this way.

### Start from a file

`gateway.config.ts` holds the starting routes. OSapi uses it until the first time you change a route in the manager. After that, the manager is in charge and edits to the file have no effect.

```ts
routes: [
  { path: "/api/posts", methods: ["GET", "POST"], access: "public" },
  { path: "/api/backup", methods: ["POST"], access: "key" },
  { path: "/api/stats/*", methods: ["GET"] },
],
```

| `access` | In the manager |
| --- | --- |
| `"private"`, or left out | Allowed IP or key |
| `"key"` | Key only |
| `"public"` | Anyone |

You pick services, IPs and backends in the manager, not in the file.

In the file, put specific routes above broad ones, because the first match counts. If a broad route hides one below it, the deploy stops and tells you which.

## Update OSapi

Copies don't update themselves. Your settings are in Cloudflare, and your services, IPs, domains, routes and backends are in the database. An update doesn't touch them.

**The part at Cloudflare.** The manager shows the version you have, and tells you when there's a newer one. In a copy of your repository on your computer, run these:

```sh
curl -fsSL https://raw.githubusercontent.com/Chupp-Development-Works/OSapi-api-gateway/main/install/update.sh | sh
git push
```

It keeps your routes, page, Worker name and database. If you and OSapi changed the same part of a file, it names the file and tells you what to do. On Windows, run it in Git Bash.

If your copy is a fork, you can select **Sync fork** on GitHub instead.

**OSapi Home.** Run the Debian installer again. It keeps the secret, your tunnel's IP and the guestbook. In Docker, get the newest files and run `docker compose up -d --build`.

**Coming from version 0.8 or older?** OSapi doesn't use `HOME_ORIGIN`, `HOME_SECRET`, `ACCESS_CLIENT_ID` and `ACCESS_CLIENT_SECRET` anymore. To switch:

1. Do steps [1](#1-set-up-your-container) and [2](#2-add-it-to-your-tunnel), then "Let it use your network" in [3](#3-deploy-osapi), then [4](#4-connect-them). Then remove those four settings from your Worker.
2. Remove `home-api.example.com` from your tunnel and from Access, if you had it.
3. To move the manager to a path, see [The manager's address](#the-managers-address).

## Troubleshooting

| Problem | What to do |
| --- | --- |
| "Home server is offline", or `home_offline` | The **Overview** tab says why, with a code from Cloudflare. `destination_ip_prohibited`, `destination_ip_unroutable`, `destination_not_found` or `timeout`: check the route in [step 2](#2-add-it-to-your-tunnel). `connection_refused`: run the installer again with your tunnel's IP at the end. `dns_error`: update `cloudflared` to 2025.7.0 or newer, and let it use UDP port 7844. |
| "Your container isn't connected yet", or `gateway_misconfigured` | Do [step 4](#4-connect-them). |
| "OSapi Home refused the secret", or `home_secret_wrong` | See the right one with `cat /etc/osapi/secret` in the container. Change it on the **Backends** tab. |
| "OSapi Home isn't answering", or `home_part_missing` | Something else answered. Check the address on the **Backends** tab, and run the installer in the container again. |
| "Your container doesn't let your tunnel in", or `home_not_allowed` | Run the installer in the container again, with the IP of the machine that runs your tunnel at the end. |
| Routes, keys and domains have no effect | `api.example.com` still goes straight to your home. Do [step 10](#3-deploy-osapi) again. To check, open `https://api.example.com/icon.svg`. If you see the OSapi logo, it goes through OSapi. |
| The manager says `sign_in_required` | `MANAGE_TEAM` or `MANAGE_AUD` is wrong, or the Access application doesn't cover this address and path. |
| The manager's address shows `not_found` or the guestbook | `MANAGE_HOST` doesn't match the address you opened. |
| The manager says `open_this_in_a_browser_tab` | Open it in a normal tab of an up-to-date browser. |
| **Connect** says that Cloudflare doesn't let OSapi use your network yet, or a deploy fails with `10196` | Do [steps 8 and 9](#3-deploy-osapi). If your build runs `npx wrangler deploy`, change that to `npm run deploy` in your Worker's build settings. |
| The Debian installer says it doesn't answer | Run `journalctl -u osapi`. Something else may be using port 8080. |
| `backend_offline`, or a backend says **Offline** | Your server is up, but that program didn't answer. Check that it's running, the port is right, it listens on `0.0.0.0`, and its firewall lets in OSapi Home. |
| `access_denied` | The route needs a key or an allowed IP. The manager's **Problems** tab shows the call. |
| `access_denied` with a key that works on other routes | [Edit the route](#who-can-call-it) and pick that service. |
| `not_found` on a route you have | It isn't on the manager's [**Routes**](#routes) tab. If it is, the backend sent this itself: check that it expects the whole path. |
| `method_not_allowed` | Add the method, such as `POST`, to that route. |
| Edits to `gateway.config.ts` do nothing | A route was changed in the manager, which is now in charge. Make the change there. |
| A page on another website can't reach the API, or gets `domain_not_allowed` | Add its domain on the [**Domains**](#domains) tab. |
| Services are asked to sign in | The Access application covers all of `api.example.com`. It should only cover the path `manage`. Also turn off **Protect this Worker behind Access**. |
| `curl: command not found`, or `404 Not Found` from `apt` | Run `apt update && apt install -y curl`, then the installer again. |

## Work on it locally

You need [Node.js](https://nodejs.org) 22.19 or newer. On Debian and Ubuntu, the Linux command offers to install it for you.

**Linux and macOS.** A new Debian or Ubuntu machine needs `apt update && apt install -y curl` first.

```sh
curl -fsSL https://raw.githubusercontent.com/Chupp-Development-Works/OSapi-api-gateway/main/install/install.sh | sh
```

**Windows,** in PowerShell

```powershell
irm https://raw.githubusercontent.com/Chupp-Development-Works/OSapi-api-gateway/main/install/install.ps1 | iex
```

**With Git**

```sh
git clone https://github.com/Chupp-Development-Works/OSapi-api-gateway OSapi
cd OSapi
npm install
```

Then, in the `OSapi` folder:

```sh
npm run dev          # the gateway, at http://localhost:8787
npm run dev:manage   # the manager, at http://localhost:8788
npm run check        # the tests
```

These are for testing, so don't leave them running. The local manager has no login. To connect them to OSapi Home on the same computer, open the local manager, select **Connect** on the **Backends** tab, and enter `127.0.0.1:8080` and its secret.

To deploy without the button, put your settings in a file. Git ignores it.

```sh
npx wrangler login
cp .dev.vars.example .secrets.env   # then fill it in
npm run deploy -- --secrets-file .secrets.env
```

After the first time, `npm run deploy` is enough.

## What your backend receives

- **Who called:** `X-OSapi-Client` is `public`, `ip`, `view` for a link from the manager, or `key:` and the key's ID. The key itself is removed. The manager's own check calls `/` as `manager`, every minute while it's open.
- **Where from:** `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto`. OSapi sets these, and removes any that a visitor sends.
- **Cookies:** passed both ways, except ones that start with `cf_` or `__cf`. Those belong to Cloudflare, and one of them can be your login.
- **WebSockets:** passed on as they are. Any website can open one with your visitor's cookies, so check the `Origin` header if you use cookies.

## Limits

- **100,000 requests a day** on Cloudflare's free plan. Opening your page counts too.
- **100 MB per upload** on Cloudflare's Free and Pro plans.
- **Workers VPC is in beta.** That's the part of Cloudflare that reaches your container. It's free for now, and Cloudflare may still change it.
- **Not for video or large files.** Cloudflare restricts sending those through a tunnel.
- **Offline means offline.** Your page stays up, but your backend's data isn't saved for later yet. That's planned.
- **10 seconds to start answering.** After that, the caller gets `home_offline`.
- **20 backends and 200 routes.**
- **5 minutes of silence on a WebSocket.** After that it's closed, so send something now and then. The route has to accept `GET`.
- **No rate limits yet.** A public route can be called as often as someone likes.
- **The Problems tab keeps the last 1,000,** with each caller's IP. During a flood only some are recorded.

## License

OSapi is open source under the [GNU Affero General Public License, version 3](LICENSE).

- **You can** use it, change it and share it for free.
- **If you change it and other people use your version,** even only over the internet, you have to offer them the source code of that version under the same license.

This is a summary. The license itself is what counts.

The font is Hanken Grotesk, under the [SIL Open Font License](src/fonts/OFL.txt). The Cloudflare logo in the manager belongs to Cloudflare, Inc. OSapi isn't affiliated with or endorsed by Cloudflare.

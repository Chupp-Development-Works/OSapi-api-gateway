<img src="docs/icon.svg" width="72" height="72" alt="OSapi icon">

# OSapi

An open source gateway for your home API. Your page runs on Cloudflare, your API and database stay on your own server, and OSapi decides who gets through.

It runs as a single Cloudflare Worker with a D1 database. Because it doesn't run on your own server, your page stays up when your server goes down.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Chupp-Development-Works/OSapi-api-gateway)

![The manager's Routes tab, which shows who can call each route](docs/manage.png)

## Contents

- [What it does](#what-it-does)
- [Install](#install): [your server](#1-set-up-your-server), [the tunnel](#2-add-a-tunnel), [OSapi](#3-deploy-osapi), [first steps](#4-first-steps)
- [Start and stop your server's API](#start-and-stop-your-servers-api)
- [Manage who gets in](#manage-who-gets-in): [services](#services), [IPs](#ips), [domains](#domains)
- [Routes](#routes): [who can call it](#who-can-call-it), [paths](#paths), [look at a route](#look-at-a-route), [the config file](#start-from-a-file)
- [Use your own API](#use-your-own-api)
- [Update OSapi](#update-osapi)
- [Troubleshooting](#troubleshooting)
- [Work on it locally](#work-on-it-locally)
- [What your API receives](#what-your-api-receives)
- [Limits](#limits)
- [License](#license)

## What it does

- Keeps your page online when your server is off, and tells it that the server is offline
- Keeps your server private. You don't open any ports, and your home IP stays hidden.
- Only lets through the routes you list. Everything else stops at Cloudflare.
- Lets you choose who can call each route: anyone, or only the services and IPs you pick
- Gives every service its own key, which you can limit to certain routes and revoke
- Lets you allow IP addresses, for a day or for good
- Lets pages on the websites you choose call your API
- Opens a private route from the manager, with a link that stops after 10 minutes
- Shows blocked calls, and whether your server is online
- Has a private manager, behind your own Cloudflare login, with help on every tab

## Install

You need a free [Cloudflare account](https://dash.cloudflare.com/sign-up) with a domain on it. These steps use `example.com`, so put your own domain in its place.

You'll set up three addresses:

| Address | What it's for | Who gets in |
| --- | --- | --- |
| `api.example.com` | Your page and API | You decide, for each route |
| `manage.example.com` | The manager | Only you |
| `home-api.example.com` | The tunnel to your server | Only OSapi |

### 1. Set up your server

This installs a small guestbook API to try OSapi with. Already have an API? [Use your own](#use-your-own-api) and go to step 2.

**Debian 12 or 13.** Use a container or VM of its own. Copy all of this and run it as root:

```sh
apt update && apt install -y curl
curl -fsSL https://raw.githubusercontent.com/Chupp-Development-Works/OSapi-api-gateway/main/install/home-debian.sh | bash
```

**Docker.** In a copy of this repository:

```sh
cd demo/docker
docker compose up -d --build
```

Either way, it keeps running until you stop it, also after a crash or a reboot. To check it:

```sh
curl http://127.0.0.1:8080/api/posts
```

You should see `{"posts":[]}`.

### 2. Add a tunnel

A Cloudflare Tunnel connects your server to Cloudflare. OSapi doesn't include one, so use one you have or make one here.

Make the lock first. Then your server is never open to anyone, not even for a minute.

**Make the lock**

1. In the Cloudflare dashboard, open **Zero Trust**. Go to **Access controls**, **Service credentials**, then **Service Tokens**, and select **Create Service Token**. Name it "OSapi".
2. Copy the **Client ID** and **Client Secret** somewhere safe. The secret is only shown once.
3. Go to **Access controls**, then **Applications**. Select **Create new application**, then **Self-hosted and private**.
4. Select **Add public hostname** and enter `home-api.example.com`.
5. Add a policy. Set its action to **Service Auth**, and include the service token "OSapi". Save.

**Connect the tunnel**

6. In the Cloudflare dashboard, go to **Networking**, then **Tunnels**. Open your tunnel, or select **Create a tunnel** and run the command it gives you.
7. On the **Routes** tab, select **Add route**, then **Published application**. Enter `home-api.example.com` and a service URL:

   | Where your tunnel runs | Service URL |
   | --- | --- |
   | On the same machine as your API | `http://127.0.0.1:8080` |
   | On another machine | `http://YOUR-API-MACHINE-IP:8080` |

8. **Only if the tunnel is on another machine,** let that machine in. On your API's machine, run the installer again with the tunnel machine's IP at the end:

   ```sh
   curl -fsSL https://raw.githubusercontent.com/Chupp-Development-Works/OSapi-api-gateway/main/install/home-debian.sh | bash -s -- 192.168.1.20
   ```

**Check the lock**

Open `https://home-api.example.com/api/posts` in your browser. You should be refused. If you see `{"posts":[]}`, the lock isn't working, so remove the route from step 7 and check steps 3 to 5.

### 3. Deploy OSapi

**Lock the manager**

1. In **Zero Trust**, go to **Access controls**, then **Applications**, and create another **Self-hosted and private** application.
2. Add the public hostname `manage.example.com`.
3. Add an **Allow** policy that includes only your own email address. Save.
4. Open the application again and copy its **Application Audience (AUD) Tag**.

**Deploy it**

5. Select the **Deploy to Cloudflare** button at the top of this page and connect your GitHub or GitLab account. Cloudflare puts your own copy of OSapi there.
6. Fill in these settings, then start the deploy:

   | Setting | What to enter |
   | --- | --- |
   | `HOME_ORIGIN` | `https://home-api.example.com` |
   | `ACCESS_CLIENT_ID` | The Client ID from step 2 |
   | `ACCESS_CLIENT_SECRET` | The Client Secret from step 2 |
   | `MANAGE_HOST` | `manage.example.com` |
   | `MANAGE_TEAM` | Your Zero Trust team name: the part before `.cloudflareaccess.com` |
   | `MANAGE_AUD` | The AUD tag you just copied |

**Add your addresses**

7. In the Cloudflare dashboard, open **Workers & Pages** and select your Worker. Go to **Settings**, **Domains & Routes**, **Add**, then **Custom Domain**. Add `api.example.com`, then do it again for `manage.example.com`.

   **Does `api.example.com` already go to your server,** such as through Nginx Proxy Manager? Turn it off there and delete its DNS record in Cloudflare first. Otherwise calls keep going around OSapi.
8. Open `https://manage.example.com` and sign in. It should say **Home server is online**.

> [!WARNING]
> Don't use **Protect this Worker behind Access**. It covers the whole Worker, so everyone who calls your API would have to sign in.

To change a setting later, edit it in the Worker's settings in the dashboard.

### 4. First steps

1. **Try your page.** Open `https://api.example.com` and post a message in the guestbook.
2. **Turn your server off and reload.** The page still opens, and says the server is offline.
3. **Add a service.** In the manager, on the **Services** tab, select **Add service** to [make a key](#services).
4. **Connect your own API.** [Point OSapi at it](#use-your-own-api) and [list its routes](#routes).

Don't leave the guestbook open to everyone. It has no spam protection.

## Start and stop your server's API

On Debian, it runs as a service named `osapi`.

| To do this | Run this |
| --- | --- |
| See if it's running | `systemctl status osapi` |
| Stop it until the next reboot | `systemctl stop osapi` |
| Stop it for good | `systemctl disable --now osapi` |
| Turn it back on | `systemctl enable --now osapi` |
| See what went wrong | `journalctl -u osapi` |

With Docker, use `docker compose stop` and `docker compose start` in `demo/docker`. It stays stopped after a reboot.

OSapi itself needs no service. It runs on Cloudflare and is always on.

## Manage who gets in

Open `manage.example.com` and sign in.

| Tab | What you can do |
| --- | --- |
| Overview | See if your server is online, how many services, IPs, domains and routes you have, and the latest problems. |
| Services | Make a key for each program that calls your API, and revoke it. |
| IPs | Let an address in without a key. |
| Domains | Choose which websites' pages can call your API. |
| Routes | Add, change and remove what can reach your server, and who can call it. Select a path to open it. |
| Problems | See blocked calls and server problems. |

Changes work within about 10 seconds. You don't need to deploy again.

**Help**, in the bottom right corner, explains the tab you're on in plain words. It stays open while you work, and shows what happens to a call step by step.

![The Overview tab with help open, which explains what happens to a call](docs/help.png)

At the bottom of the sidebar:

- **Version** checks for updates. When there's a newer one, a yellow button appears above it.
- The bell shows the last 50 changes made in the manager, and who made them.
- The circle shows how you signed in. Select it to sign out.

### Services

1. On the **Services** tab, select **Add service** and enter a name, such as "Discord bot".
2. Choose the routes it can use, or leave it on every route. A route that [only lets in services you picked](#who-can-call-it) isn't part of "every route", so choose that one by name.
3. Copy the key. It's only shown once.

The service sends its key with every call:

```sh
curl -H "X-OSapi-Key: osapi_..." https://api.example.com/api/stats
```

Never put a key in a web page or an app you give to people, because anyone can read it there. Make those routes public, and use your own login in your API.

### IPs

An allowed address can use private routes without a key, unless you [pick others for a route](#who-can-call-it). Everyone behind the same address gets in, and home and phone addresses change, so use keys for services.

### Domains

A browser doesn't let a page on one website use an API on another, unless the API allows it. If a page on `www.example.com` should call `api.example.com`:

1. On the **Domains** tab, select **Allow a domain**.
2. Enter `www.example.com`, or `*.example.com` for everything under it.

Once you add one, pages on every other website are refused. With an empty list, OSapi leaves this to your API. Your own page, on the same address as the API, always works.

Pages on an allowed website can use routes that anyone can call, and their visitors' cookies for your API are sent along. So only add websites you trust.

This isn't a lock. Browsers follow it, but a program can pretend to be any website. That's why a domain never opens a private route. Use keys for that.

## Routes

Routes are what can reach your server. Nothing else gets through.

1. On the **Routes** tab, select **Add route**, or **Edit** on one you have.
2. Enter the [path](#paths), and choose the methods it accepts.
3. Choose [who can call it](#who-can-call-it), and save.

<img src="docs/route.png" width="560" alt="The form for a route, with the Discord bot service and the Office IP picked">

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

You pick services and IPs in the manager, not in the file.

In the file, put specific routes above broad ones, because the first match counts. If a broad route hides one below it, the deploy stops and tells you which.

## Use your own API

1. In your tunnel, set the service URL to your API's address, such as `http://127.0.0.1:3000`.
2. Make sure only the tunnel can reach that port. Let your API listen on `127.0.0.1`, or on another machine, allow only the tunnel's IP in the firewall.
3. Add its paths on the manager's [**Routes**](#routes) tab.
4. Turn off the guestbook with `systemctl disable --now osapi`.
5. Files in `public/` are your page. Replace the guestbook with your own.

OSapi doesn't log your users in. Your API still has to check who may do what.

## Update OSapi

Copies don't update themselves. Your settings are in Cloudflare, and your services, IPs, domains and routes are in the database. An update doesn't touch them.

**OSapi.** The manager shows the version you have, and tells you when there's a newer one. In a copy of your repository on your computer, run these:

```sh
curl -fsSL https://raw.githubusercontent.com/Chupp-Development-Works/OSapi-api-gateway/main/install/update.sh | sh
git push
```

It keeps your routes, page, Worker name and database. If you and OSapi changed the same part of a file, it names the file and tells you what to do. On Windows, run it in Git Bash.

If your copy is a fork, you can select **Sync fork** on GitHub instead.

**Your server.** Run the Debian installer again. It keeps your data and your tunnel's IP.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| "Home server is offline", or the error `home_offline` | On your server, run `systemctl status osapi`. Then check that the tunnel is connected, and that its service URL is right. |
| It's still offline, and the tunnel is on another machine | Run the installer again with that machine's IP, as in [step 8](#2-add-a-tunnel). |
| "Home rejected the gateway's token", or `home_auth_failed` | The policy for `home-api` must use **Service Auth** and include your token. Check the Client ID and Secret too. |
| "Home server only sends redirects" | `home-api.example.com` goes to a reverse proxy, such as Nginx Proxy Manager, and not to your tunnel. Remove it there and delete its DNS record, then [add it to your tunnel](#2-add-a-tunnel). |
| `gateway_misconfigured` | A setting is missing. `HOME_ORIGIN` has to start with `https://`. |
| `access_denied` | The route needs a key or an allowed IP. The manager's **Problems** tab shows the call. |
| `access_denied` with a key that works on other routes | [Edit the route](#who-can-call-it) and pick that service. |
| Routes, keys and domains have no effect | `api.example.com` still goes straight to your server. Do [step 7](#3-deploy-osapi) again. To check, open `https://api.example.com/icon.svg`. If you see the OSapi logo, it goes through OSapi. |
| `not_found` on a route you have | It isn't on the manager's [**Routes**](#routes) tab. |
| `method_not_allowed` | Add the method, such as `POST`, to that route. |
| Edits to `gateway.config.ts` do nothing | A route was changed in the manager, which is now in charge. Make the change there. |
| A page on another website can't reach the API, or gets `domain_not_allowed` | Add its domain on the [**Domains**](#domains) tab. |
| The manager says `sign_in_required` | `MANAGE_TEAM` or `MANAGE_AUD` is wrong, or the Access application doesn't cover this address. |
| `manage.example.com` shows `not_found` or the guestbook | `MANAGE_HOST` doesn't match the address you opened. |
| Services are asked to sign in | Access covers `api.example.com`. Remove it there, and turn off **Protect this Worker behind Access**. |
| `curl: command not found`, or `404 Not Found` from `apt` | Run `apt update && apt install -y curl`, then the installer again. |
| The Debian installer says the API doesn't answer | Run `journalctl -u osapi`. Something else may be using port 8080. |

A 502 or 504 from your own API also shows as `home_offline`, because it looks the same as one from Cloudflare.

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

These are for testing, so don't leave them running. The local manager has no login.

To deploy without the button, put your settings in a file. Git ignores it.

```sh
npx wrangler login
cp .dev.vars.example .secrets.env   # then fill it in
npm run deploy -- --secrets-file .secrets.env
```

After the first time, `npm run deploy` is enough.

## What your API receives

- **Who called:** `X-OSapi-Client` is `public`, `ip`, `view` for a link from the manager, or `key:` and the key's ID. The key itself is removed. The manager's own check calls `/` as `manager`.
- **Where from:** `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto`. OSapi sets these, and removes any that a visitor sends.
- **Cookies:** passed both ways, except ones that start with `cf_` or `__cf`. Those belong to Cloudflare, and could let a visitor past the lock on your tunnel.

If your tunnel uses a config file, `demo/cloudflared/config.example.yml` shows how to make it check the lock too.

## Limits

- **100,000 requests a day** on Cloudflare's free plan. Opening your page counts too.
- **100 MB per upload** on Cloudflare's Free and Pro plans.
- **Not for video or large files.** Cloudflare restricts sending those through a tunnel.
- **Offline means offline.** Your page stays up, but your API's data isn't saved for later yet. That's planned.
- **No rate limits yet.** A public route can be called as often as someone likes.
- **The Problems tab keeps the last 1,000,** with each caller's IP. During a flood only some are recorded.

## License

OSapi is open source under the [GNU Affero General Public License, version 3](LICENSE).

- **You can** use it, change it and share it for free.
- **If you change it and other people use your version,** even only over the internet, you have to offer them the source code of that version under the same license.

This is a summary. The license itself is what counts.

The font is Hanken Grotesk, under the [SIL Open Font License](src/fonts/OFL.txt). The Cloudflare logo in the manager belongs to Cloudflare, Inc. OSapi isn't affiliated with or endorsed by Cloudflare.

# OSapi

Host your page on Cloudflare and keep your API and database on your own server.

    Browser -> Cloudflare (page and gateway) -> Cloudflare Tunnel -> your API -> your database

The page stays up when your server goes down, and the API answers with a clear
`home_offline` error instead of a Cloudflare error page. No ports are opened at home.

Each route is private, key-only or public. A manager page, behind your own Cloudflare
Access login, creates and revokes service keys and allowed IPs.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Chupp-Development-Works/OSapi-api-gateway)

The button puts the gateway and manager on your own Cloudflare account. Do the two locks
under [Deploy](#deploy) first: they give you the values it asks for.

Status: early. Cached reads, queued writes and rate limits are planned.

## Install

OSapi has two sides. The gateway runs on Cloudflare, and your API runs at home.

You only need the gateway on your computer to try it locally, change it, or deploy it
without the button.

### The gateway, on your computer

Needs [Node.js](https://nodejs.org) 22.19 or newer. Debian and Ubuntu include an older one,
so there the Linux installer offers to install Node.js 24 for you. Apart from that, every
option only creates an `OSapi` folder.

**Linux and macOS**

    curl -fsSL https://raw.githubusercontent.com/Chupp-Development-Works/OSapi-api-gateway/main/install/install.sh | sh

**Windows**, in PowerShell

    irm https://raw.githubusercontent.com/Chupp-Development-Works/OSapi-api-gateway/main/install/install.ps1 | iex

**Git**, on any system

    git clone https://github.com/Chupp-Development-Works/OSapi-api-gateway.git OSapi
    cd OSapi
    npm ci
    npm run db:local

**Download**: get the [ZIP](https://github.com/Chupp-Development-Works/OSapi-api-gateway/archive/refs/heads/main.zip), unpack it, and run the
last two commands above inside the folder.

Then start it. In PowerShell, use `npm.cmd` instead of `npm` if Windows blocks scripts.

    npm run dev          # the gateway, at http://localhost:8787
    npm run dev:manage   # the manager, at http://localhost:8788

The API shows as offline until something answers on port 8080. With PHP 8.1 or newer and
its SQLite extension, start the demo API:

    php -S 127.0.0.1:8080 demo/home-api/index.php

### The home side, on your server

Use one of these to try the demo API, or connect an API you already have.

**Debian 12 or 13**, in its own container or VM. Run it as root with the IP address of the
machine that runs cloudflared, which is then the only other machine that can reach the API:

    curl -fsSLO https://raw.githubusercontent.com/Chupp-Development-Works/OSapi-api-gateway/main/install/home-debian.sh
    bash home-debian.sh 192.168.1.20

**Docker**, which runs the demo API and the tunnel together. First do steps 1 and 2 under
[Deploy](#deploy), so the tunnel is locked before it starts. From the OSapi folder:

    cd demo/docker
    cp .env.example .env    # then paste your tunnel token into .env
    docker compose up -d --build

Point the tunnel's route at `http://api:80` and turn on Protect with Access.

## Configure routes

Edit `gateway.config.ts`. Paths that are not listed return 404 and never reach home.

| Pattern | Matches |
|---|---|
| `/api/posts` | That exact path |
| `/api/posts/:id` | One path segment |
| `/api/files/*` | Everything below `/api/files/` |

Paths containing an encoded slash, backslash, percent sign or null byte are always rejected.
The first route that matches decides, so put specific routes above broad ones. The gateway
refuses to start if a broad route hides one below it. Files in `public/` are served for
paths that no route matches.

## Who can call a route

| `access` | Who gets in |
|---|---|
| `private` (default) | An allowed IP or a service key |
| `key` | Always a service key |
| `public` | Anyone on the internet |

Services send their key in a header:

    curl -H "X-OSapi-Key: osapi_..." https://api.example.com/api/stats

Never put a key in a web page or an app you hand out, because anyone can read it there.
Make those routes `public` and use your own login in the API.

Prefer keys over IPs. IPs change, and everyone behind the same one gets in.

## Deploy

You need a domain on Cloudflare and a tunnel running on your server. The setup uses three
hostnames:

| Hostname | Purpose | Protected by |
|---|---|---|
| `api.example.com` | The gateway | The access setting of each route |
| `manage.example.com` | The manager | Your Access login |
| `home-api.example.com` | The tunnel | A service token only the gateway has |

Do the steps in this order, so nothing is public before its lock is in place.

**Lock the tunnel**

1. In Zero Trust, create a service token under Access controls > Service credentials.
   Copy the secret, because it is shown only once.
2. Create a self-hosted Access application for `home-api.example.com`. Give it one policy
   with the action **Service Auth** that includes only that token. Turn on strict service
   token authentication if it is offered.
3. Make your API listen on `127.0.0.1` only. If the API and cloudflared are in separate
   containers, let it listen on its LAN address instead, and use a firewall so that only
   the cloudflared container can reach its port. The Debian installer does this for you.
4. Point the tunnel at it with `demo/cloudflared/config.example.yml`. Keep the `access`
   block: it makes cloudflared reject requests that did not pass Access. For a tunnel
   managed in the dashboard, the same setting is called Protect with Access.
5. Check the lock. This must not return your data:

       curl -i https://home-api.example.com/api/posts

**Lock the manager**

6. Create a second self-hosted Access application for `manage.example.com`, with an
   **Allow** policy for your own email address only. Copy its AUD tag.

Do not put an Access login on `api.example.com`, and do not turn on "Protect this Worker
behind Access". Both put a login in front of your API that services cannot get past.

**Deploy the gateway**

You now have everything it needs:

| Setting | Value |
|---|---|
| `HOME_ORIGIN` | `https://home-api.example.com` |
| `ACCESS_CLIENT_ID` | From the service token in step 1 |
| `ACCESS_CLIENT_SECRET` | From the service token in step 1 |
| `MANAGE_HOST` | `manage.example.com` |
| `MANAGE_TEAM` | Your Zero Trust team name |
| `MANAGE_AUD` | The AUD tag from step 6 |

7. Use one of these.

   **With the button.** Cloudflare copies this repository to your GitHub or GitLab account,
   creates the database, asks for the settings above and deploys. After that, every change
   you push to your copy deploys by itself, including edits to `gateway.config.ts`.

   [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Chupp-Development-Works/OSapi-api-gateway)

   **On the command line**, from the OSapi folder:

       npx wrangler d1 create osapi        # paste the ID into wrangler.jsonc
       cp .dev.vars.example .secrets.env   # fill in the settings above
       npm run deploy -- --secrets-file .secrets.env

   Git ignores `.secrets.env`. Cloudflare keeps the settings, so later you only need
   `npm run deploy`.

8. In the Cloudflare dashboard, open the Worker and go to Settings > Domains & Routes. Add
   `api.example.com` and `manage.example.com` as custom domains.
9. Open `https://manage.example.com`. It should ask you to log in, then show your home
   server as online.

To change a setting later, edit it in the Worker's settings in the dashboard.

A missing or wrong setting never opens anything. The API answers `gateway_misconfigured`,
`home_auth_failed` or `home_offline`, and the manager stays locked. The manager also checks
the login itself, so removing its Access application locks it instead of opening it.

The demo guestbook has no spam protection or moderation. Do not leave it public.

## Gateway errors

| Status | `error` | Meaning |
|---|---|---|
| 403 | `access_denied` | The route needs a service key or an allowed IP |
| 404 | `not_found` | Path is not in the config |
| 405 | `method_not_allowed` | Path is listed, method is not |
| 500 | `gateway_misconfigured` | Bad `HOME_ORIGIN` or missing service token |
| 500 | `access_check_failed` | The database is missing or its tables were not created |
| 502 | `home_auth_failed` | Access asked for a login: check the token and policy |
| 503 | `home_offline` | Server or tunnel is down, or took too long to answer |

A 502 or 504 sent by your own API is also reported as `home_offline`, because it looks
the same as one from Cloudflare. A wrong service token can also appear as a plain 401 or 403.

## What your API receives

- `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto`, set by the gateway.
  Values sent by visitors are removed.
- `X-OSapi-Client`: `public`, `ip`, or `key:` and the ID of the key. The key itself is
  removed. The manager's status check calls `/` as `manager`.
- App cookies in both directions. Cookies starting with `cf_` or `__cf` are removed, so
  the Access session never reaches a visitor. Do not use those prefixes for your own cookies.

The gateway does not log your users in. Your API still has to check who may do what.

## Limits

Cloudflare plan limits apply, including 100,000 Worker requests a day on the free plan
and 100 MB per request body on Free and Pro. Page loads count as Worker requests too. Do not use this to serve video or large files.

The manager keeps the last 1,000 problems, including the caller's IP address and the path
without its query string.

## Tests

    npm run check

## License

OSapi is open source under the [GNU Affero General Public License, version 3](LICENSE).
If you change it and other people use your version, even only over the internet, you have to
offer them the source code of that version under the same license.

This is a summary. The license itself is what counts.

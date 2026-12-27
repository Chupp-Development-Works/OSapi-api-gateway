# OSapi

Host your page on Cloudflare and keep your API and database on your own server.

    Browser -> Cloudflare (page and gateway) -> Cloudflare Tunnel -> your API -> your database

The page stays up when your server goes down, and the API answers with a clear
`home_offline` error instead of a Cloudflare error page. No ports are opened at home.

Each route is private, key-only or public. A manager page, behind your own Cloudflare
Access login, creates and revokes service keys and allowed IPs.

Status: early. Cached reads, queued writes and rate limits are planned.

## Install

OSapi has two sides. The gateway runs on Cloudflare, and you deploy it from your computer.
Your API runs at home. Pick one option for each.

### The gateway, on your computer

Needs [Node.js](https://nodejs.org) 22.19 or newer. Every option creates an `OSapi` folder
and changes nothing outside it.

**Linux and macOS**

    curl -fsSL https://raw.githubusercontent.com/Chupp-Development-Works/OSapi-api-gateway/main/install/install.sh | sh

**Windows**, in PowerShell

    irm https://raw.githubusercontent.com/Chupp-Development-Works/OSapi-api-gateway/main/install/install.ps1 | iex

**Git**, on any system

    git clone https://github.com/Chupp-Development-Works/OSapi-api-gateway.git OSapi
    cd OSapi
    npm ci
    cp .dev.vars.example .dev.vars
    npm run db:local

**Download**: get the ZIP from the [latest release](https://github.com/Chupp-Development-Works/OSapi-api-gateway/releases/latest), unpack it, and
run the last three commands above inside the folder.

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

Do not put an Access application on `api.example.com`: services could not get past the login.

**Deploy the gateway**

7. Create the database:

       npx wrangler d1 create osapi

8. In `wrangler.jsonc`, fill in the `database_id`, both hostnames under `routes`,
   `HOME_ORIGIN`, `MANAGE_HOST`, `MANAGE_TEAM` and `MANAGE_AUD`.
9. Create the tables, deploy, and add the token from step 1:

       npm run db:remote
       npm run deploy
       npx wrangler secret put ACCESS_CLIENT_ID
       npx wrangler secret put ACCESS_CLIENT_SECRET

The API returns `gateway_misconfigured` until both secrets are set. The manager stays
locked until `MANAGE_TEAM` and `MANAGE_AUD` are correct, and checks the login itself, so
removing the Access application locks it instead of opening it.

The demo guestbook has no spam protection or moderation. Do not leave it public.

## Gateway errors

| Status | `error` | Meaning |
|---|---|---|
| 403 | `access_denied` | The route needs a service key or an allowed IP |
| 404 | `not_found` | Path is not in the config |
| 405 | `method_not_allowed` | Path is listed, method is not |
| 500 | `gateway_misconfigured` | Bad `HOME_ORIGIN` or missing secrets |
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

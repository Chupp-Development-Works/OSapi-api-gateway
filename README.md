# API Gateway

Host your page on Cloudflare and keep your API and database on your own server.

    Browser -> Cloudflare (page and gateway) -> Cloudflare Tunnel -> your API -> your database

The page stays up when your server goes down, and the API answers with a clear
`home_offline` error instead of a Cloudflare error page. No ports are opened at home.

Status: early. Proxying and the locked origin work. Cached reads, queued writes,
rate limits and an admin page are planned.

## Try it locally

Needs Node 22.19 or newer, and PHP 8.1 or newer with SQLite for the demo API.

    git clone https://github.com/Chupp-Development-Works/api-gateway.git
    cd api-gateway
    npm install
    cp .dev.vars.example .dev.vars
    php -S 127.0.0.1:8080 demo/home-api/index.php   # terminal 1
    npm run dev                                      # terminal 2

Open http://localhost:8787, post a message, then stop PHP and reload.

## Configure routes

Edit `gateway.config.ts`. Paths that are not listed return 404 and never reach home.

| Pattern | Matches |
|---|---|
| `/api/posts` | That exact path |
| `/api/posts/:id` | One path segment |
| `/api/files/*` | Everything below `/api/files/` |

Paths containing an encoded slash, backslash, percent sign or null byte are always rejected.
If you use paths outside `/api/`, add them to `run_worker_first` in `wrangler.jsonc`.

## Deploy

You need a domain on Cloudflare and a tunnel running on your server. Do the steps in
this order, so the API is never public without a lock on it.

1. In Zero Trust, create a service token under Access controls > Service credentials.
   Copy the secret, because it is shown only once.
2. Create a self-hosted Access application for your tunnel hostname, such as
   `home-api.example.com`. Give it one policy with the action **Service Auth** that
   includes only that token. Turn on strict service token authentication if it is offered.
3. Make your API listen on `127.0.0.1` only, or on a private container network.
4. Point the tunnel at it with `demo/cloudflared/config.example.yml`. Keep the `access`
   block: it makes cloudflared reject requests that did not pass Access. For a tunnel
   managed in the dashboard, the same setting is called Protect with Access.
5. Check the lock. This must not return your data:

       curl -i https://home-api.example.com/api/posts

6. Set `HOME_ORIGIN` in `wrangler.jsonc`, then deploy and add the secrets:

       npm run deploy
       npx wrangler secret put ACCESS_CLIENT_ID
       npx wrangler secret put ACCESS_CLIENT_SECRET

   The API returns `gateway_misconfigured` until both secrets are set.

The demo guestbook has no spam protection or moderation. Do not leave it public.

## Gateway errors

| Status | `error` | Meaning |
|---|---|---|
| 404 | `not_found` | Path is not in the config |
| 405 | `method_not_allowed` | Path is listed, method is not |
| 500 | `gateway_misconfigured` | Bad `HOME_ORIGIN` or missing secrets |
| 502 | `home_auth_failed` | Access asked for a login: check the token and policy |
| 503 | `home_offline` | Server or tunnel is down, or took too long to answer |

A 502 or 504 sent by your own API is also reported as `home_offline`, because it looks
the same as one from Cloudflare. A wrong service token can also appear as a plain 401 or 403.

## What your API receives

- `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto`, set by the gateway.
  Values sent by visitors are removed.
- App cookies in both directions. Cookies starting with `cf_` or `__cf` are removed, so
  the Access session never reaches a visitor. Do not use those prefixes for your own cookies.

The gateway does not log users in. Your API still has to check who may do what.

## Limits

Cloudflare plan limits apply, including 100,000 Worker requests a day on the free plan
and 100 MB per request body on Free and Pro. Do not use this to serve video or large files.

## Tests

    npm run check

## License

API Gateway is open source under the [GNU Affero General Public License, version 3](LICENSE).
If you change it and other people use your version, even only over the internet, you have to
offer them the source code of that version under the same license.

This is a summary. The license itself is what counts.

import config from "../gateway.config.ts";
import { rememberAddress } from "./address.ts";
import { handleGateway } from "./gateway.ts";
import { handleManage, isManageHost } from "./manage.ts";
import docs from "./docs.html";
import font from "./fonts/sans.woff2";
import page from "./manage.html";
import type { Env } from "./proxy.ts";
import cloudflare from "./third-party/cloudflare-cloud.png";

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // The manager has its own hostname, so nothing served by your API or your
    // page can run with a manager session.
    const url = new URL(request.url);
    if (isManageHost(url.hostname, env)) {
      return handleManage(request, env, config, { page, docs, font, cloudflare });
    }
    ctx.waitUntil(rememberAddress(env.DB, url));
    return handleGateway(request, env, config, (work) => ctx.waitUntil(work));
  },
};

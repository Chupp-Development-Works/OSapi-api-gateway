import config from "../gateway.config.ts";
import { rememberAddress } from "./address.ts";
import { handleGateway } from "./gateway.ts";
import { handleManage, managerAt } from "./manage.ts";
import docs from "./docs.html";
import font from "./fonts/sans.woff2";
import page from "./manage.html";
import { keepApart, wouldControl } from "./page.ts";
import { gatewayError, type Env } from "./proxy.ts";
import cloudflare from "./third-party/cloudflare-cloud.png";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const manager = managerAt(url, env);
    if (manager?.isHere) {
      return handleManage(request, env, config, { page, docs, font, cloudflare });
    }
    ctx.waitUntil(rememberAddress(env.DB, url));
    if (!manager) return handleGateway(request, env, config, (work) => ctx.waitUntil(work));

    // The manager is on a path of this same address.
    if (wouldControl(request, manager.base)) return gatewayError(403, "service_worker_not_allowed");
    return keepApart(await handleGateway(request, env, config, (work) => ctx.waitUntil(work)));
  },
};

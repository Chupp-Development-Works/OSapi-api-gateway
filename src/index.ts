import config from "../gateway.config.ts";
import { handleGateway } from "./gateway.ts";
import { handleManage } from "./manage.ts";
import page from "./manage.html";
import type { Env } from "./proxy.ts";

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // The manager has its own hostname, so nothing served by your API or your
    // page can run with a manager session.
    if (env.MANAGE_HOST && new URL(request.url).hostname === env.MANAGE_HOST) {
      return handleManage(request, env, config, page);
    }
    return handleGateway(request, env, config, (work) => ctx.waitUntil(work));
  },
};

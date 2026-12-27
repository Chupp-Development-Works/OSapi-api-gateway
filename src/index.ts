import config from "../gateway.config.ts";
import { handleGateway } from "./gateway.ts";
import { handleManage, isManageHost } from "./manage.ts";
import page from "./manage.html";
import type { Env } from "./proxy.ts";

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // The manager has its own hostname, so nothing served by your API or your
    // page can run with a manager session.
    if (isManageHost(new URL(request.url).hostname, env)) {
      return handleManage(request, env, config, page);
    }
    return handleGateway(request, env, config, (work) => ctx.waitUntil(work));
  },
};

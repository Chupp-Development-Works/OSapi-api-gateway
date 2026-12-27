// Runs "wrangler deploy". Used by "npm run deploy", and by Cloudflare's own builds.
//
// The link to your home network needs a permission that Cloudflare's build token doesn't
// have at first. Without it, the whole deploy would fail. This deploys the rest, and says
// how to add it. Any other error stops the deploy, as usual.
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const NOT_ALLOWED = /\b10196\b/;
const root = fileURLToPath(new URL("..", import.meta.url));
const wrangler = `${root}node_modules/wrangler/bin/wrangler.js`;

function deploy(...extra) {
  const run = spawnSync(process.execPath, [wrangler, "deploy", ...process.argv.slice(2), ...extra], {
    cwd: root, encoding: "utf8", stdio: ["inherit", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error) throw run.error;
  process.stdout.write(run.stdout);
  process.stderr.write(run.stderr);
  return { code: run.status ?? 1, text: run.stdout + run.stderr };
}

const first = deploy();
if (first.code === 0 || !NOT_ALLOWED.test(first.text)) process.exit(first.code);

const config = readFileSync(`${root}wrangler.jsonc`, "utf8");
const without = config.replace(/^\s*"vpc_networks":\s*\[[^\]]*\],?[ \t]*\n/m, "");
if (without === config) process.exit(first.code);

console.log("\nCloudflare doesn't let this deploy use your private network yet. Deploying the rest...\n");
// Next to the original, because the paths in it are relative.
const temporary = `${root}wrangler.without-network.jsonc`;
writeFileSync(temporary, without);
let second;
try {
  second = deploy("--config", temporary);
} finally {
  rmSync(temporary);
}
if (second.code === 0) {
  console.log(`
OSapi is live, but it can't reach your container yet. To allow that:

  1. Open https://dash.cloudflare.com/profile/api-tokens and edit the build token of this Worker.
  2. Add the permission: Account, Connectivity Directory, Admin.
  3. Deploy again.
`);
}
process.exit(second.code);

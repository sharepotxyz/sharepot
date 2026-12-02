// The keeper runs on the Tokyo host with the keeper and desk keys (audit 2026-12-02 清單外 D: those keys must not be on
// the public web server); the site runs on the VPS. After writing its public files (vault-plan.json, vault-history.json,
// vault-status.json) the keeper copies them into the site's data dir: one scp of all of them under temporary names,
// then one ssh that renames them into place (a rename is atomic: the site never reads half a file). BatchMode, a short
// connect timeout and an overall timeout; the caller logs and alerts a failure and goes on (the site shows the plan as
// stale after 15 min, /api/health says the keeper is stale). Nothing here reads a key: ssh does, from VAULT_PUSH_KEY.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";

/** { host, key, dir, timeoutMs } from the keeper's checked config (config.mjs), or null when pushing is off. */
export function pushTarget(cfg) {
  if (!cfg.pushHost) return null;
  return { host: cfg.pushHost, key: cfg.pushKey, dir: cfg.pushDir ?? "data", timeoutMs: (cfg.pushTimeoutSecs ?? 15) * 1000 };
}

const SAFE = /^[A-Za-z0-9._/-]+$/;
const run = (cmd, args, ms) => new Promise((ok, fail) => {
  execFile(cmd, args, { timeout: ms, killSignal: "SIGKILL", maxBuffer: 64 * 1024 }, (e, stdout, stderr) => {
    if (!e) return ok();
    const why = String(stderr || e.message).trim().split("\n").filter(Boolean).pop() ?? "";
    fail(new Error(`${cmd} ${e.killed ? `timed out after ${ms / 1000} s` : `failed (${e.code ?? e.signal})`}: ${why.slice(0, 200)}`));
  });
});

/**
 * Copies `names` (files in `localDir`) to `<t.dir>/<remoteSub>/` on `t.host` (paths relative to the site user's home),
 * each replacing the old one in one rename. Throws on any failure (nothing is half-replaced: a failed scp leaves only
 * the `.part` files, a failed ssh leaves the old files in place).
 */
export async function pushFiles(t, localDir, remoteSub, names) {
  const remote = `${t.dir}/${remoteSub}`;
  if (!SAFE.test(remote) || remote.split("/").includes("..") || !names.every((n) => /^[a-z-]+\.json$/.test(n))) throw new Error(`refusing to push to ${remote}`);
  const stage = path.join(localDir, ".push");
  fs.mkdirSync(stage, { recursive: true });
  const parts = names.map((n) => { const p = path.join(stage, `${n}.part`); fs.copyFileSync(path.join(localDir, n), p); return p; });
  const opts = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o", "ServerAliveInterval=5", "-i", t.key];
  await run("scp", ["-q", ...opts, ...parts, `${t.host}:${remote}/`], t.timeoutMs);
  await run("ssh", [...opts, t.host, names.map((n) => `mv -f '${remote}/${n}.part' '${remote}/${n}'`).join(" && ")], t.timeoutMs);
}

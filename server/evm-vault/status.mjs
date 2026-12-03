// The Base keeper's own record of how it is doing, written whatever happens (audit 2026-12-03 R7/R11): the failing
// streak (failing-vault.json: since when, for alerts after VAULT_FAIL_ALERT_SECS), the status the site's /api/health
// shows (vault-status.json, published), and a marker of a run in progress (run-started.json: a run killed at its
// timeout or crashed leaves it behind, and the next run counts and alerts that). Plain files in the keeper's data dir
// for the chain's stable vault; no chain module is imported here, so keeper.mjs can record a failure even when the run
// itself cannot load. The status shows error KINDS only (a few fixed words): the full text goes to the keeper's log and
// its alerts, never to the public site (whitebox-app S6: no internal paths).
import fs from "node:fs";
import path from "node:path";

const writeAtomic = (file, text) => { const tmp = `${file}.tmp${process.pid}`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); };
const wallNow = () => Math.floor(Date.now() / 1000);

/** The keeper's data dir for the chain (DATA_DIR/perp/<chain>/<stable vault>), from chains.json directly (EVM_CHAINS or
 *  server/evm/chains.json, entry EVM_CHAIN); null when the chain has no stable vault (then there is nothing to report). */
export function statusDirFrom(env = process.env) {
  try {
    const chain = env.EVM_CHAIN ?? "base-sepolia";
    const file = env.EVM_CHAINS ?? new URL("../evm/chains.json", import.meta.url).pathname;
    const sv = JSON.parse(fs.readFileSync(file, "utf8"))[chain]?.stableVault;
    if (!/^0x[0-9a-fA-F]{40}$/.test(sv ?? "")) return null;
    const dir = path.join(env.DATA_DIR ?? path.join(process.cwd(), "data"), "perp", chain, sv.toLowerCase());
    fs.mkdirSync(dir, { recursive: true });
    return { dir, chain, stable: sv };
  } catch { return null; }
}

/** A failure's kind, for the public status: one of a few fixed words, never the message itself. */
export function errorKind(msg) {
  const s = String(msg ?? "");
  if (!s) return null;
  if (/bad settings|is not a setting|VAULT_|DESK_|CLUSTER=/.test(s)) return "settings";
  if (/key file|private key|keeper key|desk key|is neither the keeper|is not the desk|is the vault'?s admin/i.test(s)) return "keys";
  if (/cannot load|SyntaxError|Cannot find module|ERR_MODULE/i.test(s)) return "code";
  if (/killed|deadline|budget|did not finish/i.test(s)) return "timeout";
  if (/chains\.json|config/i.test(s)) return "config";
  if (/insolvent/i.test(s)) return "insolvent";
  if (/refused:|reverted|rejected|still pending|may still land|in-flight/i.test(s)) return "transaction";
  if (/fetch failed|timed? ?out|429|ECONN|EAI_AGAIN|RPC|socket|HTTP request failed|unknown RPC/i.test(s)) return "rpc";
  if (/gap/i.test(s)) return "gap-action";
  return "error";
}

/** Records the run's outcome in failing-vault.json: none → the streak ends; else since when it has failed. Returns the
 *  streak ({ since, last }) or null. `onAlert(minutes)` is called when the streak has lasted `alertSecs`. */
export function failStreak(dir, err, { alertSecs = 1800, onAlert = null } = {}) {
  const f = path.join(dir, "failing-vault.json");
  if (!err) { try { fs.unlinkSync(f); } catch {} return null; }
  let st = null; try { st = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
  const now = wallNow();
  if (!st?.since) st = { since: now };
  st.last = String(err).slice(0, 300);
  writeAtomic(f, JSON.stringify(st));
  if (now - st.since >= alertSecs) onAlert?.(Math.round((now - st.since) / 60), st.last);
  return st;
}

/** A gap as /api/health shows it: day, cutoff, result and per vault { action, amount, done, left } — never a note (it
 *  carries the keeper's own error text: paths, reasons; fix review S2). Every field checked; anything else is dropped. */
export function publicGap(g) {
  if (!g || typeof g !== "object") return null;
  const int = (x) => (Number.isSafeInteger(x) && x >= 0 ? x : null);
  const raw = (x) => (typeof x === "string" && /^\d{1,40}$/.test(x) ? x : null);
  const word = (x, n) => (typeof x === "string" && new RegExp(`^[a-z-]{1,${n}}$`).test(x) ? x : null);
  const one = (x) => (x && typeof x === "object" ? { action: word(x.action, 16), amount: raw(x.amount), done: raw(x.done), left: x.left === true } : null);
  const v = g.vaults && typeof g.vaults === "object" ? { stable: one(g.vaults.stable), stock: one(g.vaults.stock) } : null;
  return { day: int(g.day), cutoff: int(g.cutoff), result: word(g.result, 12), vaults: v };
}
/** Writes vault-status.json. `s` = { error (message: only its kind is written), failing, ...the rest as given }. */
export function writeStatus(dir, { error = null, failing = null, chain, stable, ...rest }) {
  const s = { at: wallNow(), stable, chain, ok: !error, error: errorKind(error), failingSince: failing?.since ?? null, ...rest };
  writeAtomic(path.join(dir, "vault-status.json"), JSON.stringify(s));
  return s;
}
/** The last status written (or null). */
export function readStatus(dir) { try { return JSON.parse(fs.readFileSync(path.join(dir, "vault-status.json"), "utf8")); } catch { return null; } }

// ---------------------------------------------------------------- the run in progress
const markerFile = (dir) => path.join(dir, "run-started.json");
/** At the start of a run: whether the previous one left its marker (it was killed or crashed: { at, pid }), and a new
 *  marker for this one. */
export function startRun(dir) {
  let prev = null; try { prev = JSON.parse(fs.readFileSync(markerFile(dir), "utf8")); } catch {}
  writeAtomic(markerFile(dir), JSON.stringify({ at: wallNow(), pid: process.pid }));
  return prev;
}
/** At the end of a run (any end the process itself sees): the marker goes. */
export function endRun(dir) { try { fs.unlinkSync(markerFile(dir)); } catch {} }

// SharePot vaults keeper on Base — the entry point, from cron every 2 minutes on the Tokyo host
// (scripts/base-vault-keeper-cron.sh: the keeper and desk keys live only there, never on the web server). As the Solana
// keeper's (server/solana-vault/keeper.mjs): it checks its settings before anything else (config.mjs: a typo fails
// loudly, with an alert), arms the run's deadline, then imports the run (run.mjs). The rules and steps: run.mjs and
// server/evm/VAULT-INTERFACE.md.
// Every way a run can end badly is recorded and heard (audit 2026-12-03 R7): a failure the run itself reports writes its
// failing streak and status (run.mjs); one before or outside it — bad settings, a key file it cannot read, code that
// does not load, an uncaught exception — is recorded here (failing-vault.json, vault-status.json: status.mjs) and
// alerts at once; a run killed at its timeout (or crashed past any handler) leaves its run-started marker, which the next
// run counts as a failure and alerts.
//   node server/evm-vault/keeper.mjs          one run
//   node server/evm-vault/keeper.mjs plan     computes and prints the plan; sends nothing, writes nothing
//   env: EVM_CHAIN (base-sepolia), CLUSTER (= EVM_CHAIN: the alerts' network), EVM_RPC or EVM_RPC_FILE (a file whose
//        first https URL is the RPC: a private URL never sits on a command line), DATA_DIR, ALPACA_ENV_FILE (the desk's
//        second live price), NOTIFY_SPOOL / NOTIFY_STATE (alerts) and every VAULT_* / DESK_* setting of config.mjs —
//        over the network's own values in network-settings.json (EVM_VAULT_SETTINGS: another file, for the tests)
import fs from "node:fs";
import path from "node:path";
import { firstLine } from "../retry.mjs";
import { notify, notifyFlush } from "../notify.mjs";
import { parseConfig, readNetworkSettings } from "./config.mjs";
import { statusDirFrom, failStreak, writeStatus, readStatus, startRun, endRun, errorKind } from "./status.mjs";

const CHAIN = process.env.EVM_CHAIN ?? "base-sepolia";
const log = (...a) => console.log(new Date().toISOString(), `[vault ${CHAIN}]`, ...a);
const noUrl = (e) => firstLine(e).replace(/https?:\/\/\S+/g, "<url>");
const LOG_HINT = `(log: logs/vault-keeper-${CHAIN}.log in the operator folder on the keeper host)`;
class StartupError extends Error {}
const mode = process.argv[2] ?? "run";
const T = mode === "run" ? statusDirFrom(process.env) : null;   // where this keeper records itself (null: no vaults)
const FAIL_ALERT_SECS = Number(/^\d+$/.test(process.env.VAULT_FAIL_ALERT_SECS ?? "") ? process.env.VAULT_FAIL_ALERT_SECS : 1800);
let run = null, ended = false;

/** Records a failure the run did not record itself (status.mjs) and, for `atOnce`, alerts now. Never throws. */
function recordFailure(msg, { atOnce = false, titleText = "the keeper cannot run" } = {}) {
  try {
    if (T && !run?.runState?.statusWritten) {
      const f = failStreak(T.dir, msg, { alertSecs: FAIL_ALERT_SECS, onAlert: atOnce ? null : (min, last) => notify(`Vaults ${CHAIN}: keeper failing for ${min} min`, `${last}\n${LOG_HINT}`, `vault-failing-${CHAIN}`, 360) });
      const prev = readStatus(T.dir);
      writeStatus(T.dir, { error: msg, failing: f, chain: T.chain, stable: T.stable, keeper: prev?.keeper ?? null, desk: prev?.desk ?? null, pools: prev?.pools ?? {} });
    }
  } catch {}
  if (atOnce) notify(`Vaults ${CHAIN}: ${titleText}`, `${String(msg).slice(0, 1500)}\nNothing runs until this is fixed (${errorKind(msg)}). ${LOG_HINT}`, `vault-startup-${CHAIN}-${errorKind(msg)}`, 60);
}
async function finish(code) {
  if (ended) return; ended = true;
  if (T) endRun(T.dir);
  await notifyFlush();
  process.exit(code);
}
// an uncaught exception or a stray rejection ends the run as a recorded, alerted failure (not a bare exit 1)
const die = (e) => { log(`FAILED (uncaught): ${noUrl(e)}`); recordFailure(`the keeper crashed: ${noUrl(e)}`, { atOnce: true, titleText: "the keeper crashed" }); finish(1); };
process.on("uncaughtException", die);
process.on("unhandledRejection", (e) => (/429|Too Many|fetch failed|timed? ?out|ECONNRESET|ETIMEDOUT|UND_ERR|unknown RPC/i.test(String(e?.message ?? e)) ? log(`unhandled rejection (ignored): ${noUrl(e).slice(0, 160)}`) : die(e)));

async function main() {
  if (mode !== "run" && mode !== "plan") throw new StartupError("usage: keeper.mjs [run|plan]");
  if (T) {
    const prev = startRun(T.dir);
    // recorded only (its failing streak alerts if it goes on): the wrapper already alerted the kill when it happened
    // (fix review K5: one cause, one alert)
    if (prev) recordFailure(`the previous keeper run (started ${new Date(prev.at * 1000).toISOString()}) did not finish: killed at its timeout or crashed past every handler`);
  }
  const { cfg, errors } = parseConfig(process.env, readNetworkSettings(CHAIN));
  if (errors.length) throw new StartupError(`bad settings: ${errors.join("; ")}`);
  log(`settings: a vault enters once its side is ${Number(cfg.enterBps) / 100}% ahead for ${cfg.streakCloses} close${cfg.streakCloses === 1 ? "" : "s"} in a row and leaves below ${Number(cfg.exitBps) / 100}%${cfg.networkSource ? ` (${cfg.fromNetwork.join(", ")} from ${cfg.networkSource})` : ""}`);
  if (mode === "run" && (!cfg.keeperKeyFile || !cfg.deskKeyFile)) throw new StartupError("VAULT_KEEPER_KEY_FILE and VAULT_DESK_KEY_FILE must be set");
  // the RPC from a file (chain.mjs reads EVM_RPC when the module loads)
  if (!process.env.EVM_RPC && process.env.EVM_RPC_FILE) {
    let m = null; try { m = fs.readFileSync(process.env.EVM_RPC_FILE, "utf8").match(/https?:\/\/\S+/); } catch {}
    if (!m) throw new StartupError(`EVM_RPC_FILE ${process.env.EVM_RPC_FILE} holds no URL`);
    process.env.EVM_RPC = m[0];
  }
  try { run = await import("./run.mjs"); } catch (e) { throw new StartupError(`cannot load: ${noUrl(e)}`); }
  run.armDeadline(cfg.runDeadlineSecs);
  await run.main(mode, cfg, { dataRoot: process.env.DATA_DIR ?? path.join(process.cwd(), "data") });
}

main().then(() => finish(0), (e) => {
  const msg = e instanceof StartupError || e?.startup ? e.message.slice(0, 1500) : noUrl(e);
  log(`FAILED: ${msg}`);
  // a failure the run recorded itself (its failing streak alerts after VAULT_FAIL_ALERT_SECS) is not recorded twice; one
  // before or outside it is, and one that stops every run until a human acts (settings, keys, code) alerts now
  const atOnce = e instanceof StartupError || !!e?.startup || ["settings", "keys", "code", "config"].includes(errorKind(msg));
  recordFailure(msg, { atOnce });
  return finish(1);
});

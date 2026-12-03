// SharePot vaults keeper on Solana — the entry point, from cron every 2 minutes on the Tokyo host
// (scripts/solana-vault-keeper-cron.sh: the keeper and desk keys live only there, never on the web server). It checks
// its settings before anything else (config.mjs: a typo fails loudly, with an alert), arms the run's deadline, then
// imports the run (run.mjs) — so a bad network name or config file, which fail while loading, alert too instead of
// ending the process before anyone hears of it (audit 2026-12-02, reliability 清單外-6). The rules and steps:
// run.mjs and server/solana-vault/INTERFACE.md.
//   node server/solana-vault/keeper.mjs          one run
//   node server/solana-vault/keeper.mjs plan     computes and prints the plan; sends nothing, writes nothing
//   env: SOLANA_PERP_NET (devnet), CLUSTER (if set: = SOLANA_PERP_NET; the alerts' network), CLUSTER_RPC or
//        CLUSTER_RPC_FILE, DATA_DIR, PERP_SYMBOL, FAUCET_KEYPAIR (desk top-ups by the keeper itself: tests only; on
//        Tokyo the root wrapper restocks the desk), NOTIFY_SPOOL / NOTIFY_STATE (alerts) and every VAULT_* / DESK_*
//        setting of config.mjs (keys, thresholds, budgets, the live price's age, the priority fee, the push to the site)
import path from "node:path";
import { guardProcess, firstLine } from "../retry.mjs";
import { notify, notifyFlush } from "../notify.mjs";
import { parseConfig } from "./config.mjs";

const NET = process.env.SOLANA_PERP_NET ?? "devnet", CHAIN = `solana-${NET}`;
const log = (...a) => console.log(new Date().toISOString(), `[vault ${CHAIN}]`, ...a);
const noUrl = (e) => firstLine(e).replace(/https?:\/\/\S+/g, "<url>");
class StartupError extends Error {}

async function main() {
  guardProcess((...a) => log(...a));
  const mode = process.argv[2] ?? "run";
  if (mode !== "run" && mode !== "plan") throw new StartupError("usage: keeper.mjs [run|plan]");
  const { cfg, errors } = parseConfig(process.env);
  if (errors.length) throw new StartupError(`bad settings: ${errors.join("; ")}`);
  if (mode === "run" && !cfg.keeperKeyFile) throw new StartupError("VAULT_KEEPER_KEY_FILE is not set");
  let run;
  try { run = await import("./run.mjs"); } catch (e) { throw new StartupError(`cannot load: ${noUrl(e)}`); }
  run.armDeadline(cfg.runDeadlineSecs);
  await run.main(mode, cfg, { dataRoot: process.env.DATA_DIR ?? path.join(process.cwd(), "data") });
}

main().then(async () => { await notifyFlush(); process.exit(0); }, async (e) => {
  const msg = e instanceof StartupError ? e.message.slice(0, 1500) : noUrl(e);
  log(`FAILED: ${msg}`);
  // a run that fails on the chain alerts through its failing streak (run.mjs); one that cannot even start, at once
  if (e instanceof StartupError) notify(`Vaults ${CHAIN}: the keeper cannot start`, `${msg}\nNothing runs until this is fixed (the keeper host's cron line or its settings).`, `vault-startup-${CHAIN}`, 60);
  await notifyFlush();
  process.exit(1);
});

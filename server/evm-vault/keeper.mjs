// SharePot vaults keeper on Base — the entry point, from cron every 2 minutes on the Tokyo host
// (scripts/base-vault-keeper-cron.sh: the keeper and desk keys live only there, never on the web server). As the Solana
// keeper's (server/solana-vault/keeper.mjs): it checks its settings before anything else (config.mjs: a typo fails
// loudly, with an alert), arms the run's deadline, then imports the run (run.mjs) — so a bad chain name or config file,
// which fail while loading, alert too. The rules and steps: run.mjs and server/evm/VAULT-INTERFACE.md.
//   node server/evm-vault/keeper.mjs          one run
//   node server/evm-vault/keeper.mjs plan     computes and prints the plan; sends nothing, writes nothing
//   env: EVM_CHAIN (base-sepolia), CLUSTER (= EVM_CHAIN: the alerts' network), EVM_RPC or EVM_RPC_FILE (a file whose
//        first https URL is the RPC: a private URL never sits on a command line), DATA_DIR, ALPACA_ENV_FILE (the desk's
//        second live price), NOTIFY_SPOOL / NOTIFY_STATE (alerts) and every VAULT_* / DESK_* setting of config.mjs
import fs from "node:fs";
import path from "node:path";
import { guardProcess, firstLine } from "../retry.mjs";
import { notify, notifyFlush } from "../notify.mjs";
import { parseConfig } from "./config.mjs";

const CHAIN = process.env.EVM_CHAIN ?? "base-sepolia";
const log = (...a) => console.log(new Date().toISOString(), `[vault ${CHAIN}]`, ...a);
const noUrl = (e) => firstLine(e).replace(/https?:\/\/\S+/g, "<url>");
class StartupError extends Error {}

async function main() {
  guardProcess((...a) => log(...a));
  const mode = process.argv[2] ?? "run";
  if (mode !== "run" && mode !== "plan") throw new StartupError("usage: keeper.mjs [run|plan]");
  const { cfg, errors } = parseConfig(process.env);
  if (errors.length) throw new StartupError(`bad settings: ${errors.join("; ")}`);
  if (mode === "run" && (!cfg.keeperKeyFile || !cfg.deskKeyFile)) throw new StartupError("VAULT_KEEPER_KEY_FILE and VAULT_DESK_KEY_FILE must be set");
  // the RPC from a file (chain.mjs reads EVM_RPC when the module loads)
  if (!process.env.EVM_RPC && process.env.EVM_RPC_FILE) {
    let m = null; try { m = fs.readFileSync(process.env.EVM_RPC_FILE, "utf8").match(/https?:\/\/\S+/); } catch {}
    if (!m) throw new StartupError(`EVM_RPC_FILE ${process.env.EVM_RPC_FILE} holds no URL`);
    process.env.EVM_RPC = m[0];
  }
  let run;
  try { run = await import("./run.mjs"); } catch (e) { throw new StartupError(`cannot load: ${noUrl(e)}`); }
  run.armDeadline(cfg.runDeadlineSecs);
  await run.main(mode, cfg, { dataRoot: process.env.DATA_DIR ?? path.join(process.cwd(), "data") });
}

main().then(async () => { await notifyFlush(); process.exit(0); }, async (e) => {
  const msg = e instanceof StartupError ? e.message.slice(0, 1500) : noUrl(e);
  log(`FAILED: ${msg}`);
  if (e instanceof StartupError) notify(`Vaults ${CHAIN}: the keeper cannot start`, `${msg}\nNothing runs until this is fixed (the keeper host's cron line or its settings).`, `vault-startup-${CHAIN}`, 60);
  await notifyFlush();
  process.exit(1);
});

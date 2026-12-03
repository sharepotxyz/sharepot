// The vault keeper's settings, read from its environment and checked before anything runs (audit 2026-12-02,
// reliability 清單外-6: `VAULT_ENTER_BPS=20.5` used to throw at import time, before the keeper could alert, so cron
// failed silently every 2 minutes; a non-number gap margin made the vaults never act, also silently). Every value must
// be a plain number inside its range, every `VAULT_*` / `DESK_*` name must be one somebody reads (a misspelt name would
// otherwise leave the default in force without a word), and the alerts' network must be the keeper's network. Pure:
// no chain, no keys; keeper.mjs turns the errors into a log line, a Telegram and exit 1.
export const KEEPER_SETTINGS = Object.freeze({
  // name: [default, kind, min, max] — kind "int" (digits only), "num" (a plain decimal), "str", "file" (a path)
  VAULT_KEEPER_KEY_FILE: [null, "file"], VAULT_DESK_KEY_FILE: [null, "file"],
  VAULT_ENTER_BPS: [2000, "int", 1, 10_000], VAULT_EXIT_BPS: [500, "int", 0, 10_000], VAULT_STREAK: [3, "int", 1, 100],
  VAULT_TOPUP_BPS: [12_500, "int", 10_000, 100_000], VAULT_MIN_TOKENS: [10_000, "int", 1, 1e15], VAULT_RESERVE_BPS: [100, "int", 0, 5000],
  VAULT_IN_BPS: [100, "int", 0, 10_000],
  // the stock vault keeps its own USDC and its own stock within this much of its NAV of each other (half/half)
  VAULT_BAND_BPS: [500, "int", 10, 5000],
  VAULT_GAP_MARGIN_SECS: [120, "int", 0, 1800], VAULT_RUN_DEADLINE_SECS: [100, "int", 10, 3600], VAULT_FAIL_ALERT_SECS: [1800, "int", 0, 86_400],
  // each vault's part of each step gets this long; the gap's own sends come first
  VAULT_STEP_BUDGET_SECS: [30, "int", 5, 600],
  // stray token accounts of a vault's Authority swept per run (the rest next run)
  VAULT_SWEEP_MAX: [8, "int", 1, 100],
  // the desk quotes last close x (live price / last official close) with a live price at most this old
  VAULT_LIVE_MAX_AGE_SECS: [120, "int", 5, 3600],
  // compute-unit price of every keeper transaction (priority fee), micro-lamports per compute unit; 0 = none
  VAULT_CU_PRICE: [20_000, "int", 0, 10_000_000],
  // alert when the keeper's SOL (it pays every fee) is below this
  VAULT_KEEPER_MIN_SOL: [0.1, "num", 0, 1000],
  // the site's host: the keeper copies its public files there after writing them (unset = the site reads DATA_DIR)
  VAULT_PUSH_HOST: [null, "str"], VAULT_PUSH_KEY: [null, "file"], VAULT_PUSH_DIR: ["data", "str"], VAULT_PUSH_TIMEOUT_SECS: [10, "int", 2, 120],
  // the test desk keeps at least this much (whole USDC / whole stock tokens) after a trade
  DESK_MIN_USDC: [100_000, "num", 0, 1e12], DESK_MIN_STOCK: [200, "num", 0, 1e9],
});
// read by other processes from the same names (the site, the demo bots): not a typo when the keeper sees them
const OTHERS = new Set(["VAULT_P", "VAULT_KEEPER_STALE_SECS", "VAULT_EVENTS_MAX", "VAULT_ROWS_PER_ADDRESS", "VAULT_MEMBER_ROWS_MAX", "VAULT_SYNC_MAX_TX"]);

const camel = (k) => k.replace(/^(VAULT|DESK)_/, (m, p) => (p === "DESK" ? "desk_" : "")).toLowerCase().replace(/_([a-z])/g, (m, c) => c.toUpperCase());

/** { cfg, errors }: cfg has every setting under its camel-case name (vaultKeeperKeyFile → keeperKeyFile …) plus the
 *  strategy's own field names (enterBps … as BigInt); errors lists each problem in plain words. */
export function parseConfig(env = process.env) {
  const errors = [], raw = {};
  for (const [name, [dflt, kind, min, max]] of Object.entries(KEEPER_SETTINGS)) {
    const s = env[name];
    if (s == null || s === "") { raw[name] = dflt; continue; }
    if (kind === "int" || kind === "num") {
      const ok = kind === "int" ? /^\d+$/.test(s) : /^\d+(\.\d+)?$/.test(s);
      const n = Number(s);
      if (!ok || !Number.isFinite(n)) { errors.push(`${name}=${JSON.stringify(s).slice(0, 40)} is not ${kind === "int" ? "a whole number" : "a number"}`); continue; }
      if (n < min || n > max) { errors.push(`${name}=${s} is outside ${min}..${max}`); continue; }
      raw[name] = n;
    } else if (kind === "str") {
      if (!/^[A-Za-z0-9@._/:-]+$/.test(s)) { errors.push(`${name} has characters it may not have`); continue; }
      raw[name] = s;
    } else raw[name] = s;
  }
  for (const name of Object.keys(env)) {
    if (!/^(VAULT|DESK)_/.test(name) || name in KEEPER_SETTINGS || OTHERS.has(name)) continue;
    errors.push(`${name} is not a setting anyone reads (a typo?); known: ${Object.keys(KEEPER_SETTINGS).filter((k) => k.slice(0, 6) === name.slice(0, 6)).join(", ")}`);
  }
  if (raw.VAULT_EXIT_BPS != null && raw.VAULT_ENTER_BPS != null && raw.VAULT_EXIT_BPS >= raw.VAULT_ENTER_BPS) errors.push(`VAULT_EXIT_BPS (${raw.VAULT_EXIT_BPS}) must be below VAULT_ENTER_BPS (${raw.VAULT_ENTER_BPS})`);
  if (raw.VAULT_PUSH_HOST != null) {
    if (!/^[a-z_][a-z0-9_-]*@[A-Za-z0-9.-]+$/.test(raw.VAULT_PUSH_HOST)) errors.push("VAULT_PUSH_HOST must be user@host");
    if (!raw.VAULT_PUSH_KEY) errors.push("VAULT_PUSH_HOST is set without VAULT_PUSH_KEY");
    if (raw.VAULT_PUSH_DIR != null && (raw.VAULT_PUSH_DIR.startsWith("/") || raw.VAULT_PUSH_DIR.split("/").includes(".."))) errors.push("VAULT_PUSH_DIR must be a path under the site user's home (no leading /, no ..)");
  }
  // alerts name their network and throttle per network (notify.mjs): it must be the keeper's own (清單外-7)
  const net = env.SOLANA_PERP_NET ?? "devnet";
  if (env.CLUSTER != null && env.CLUSTER !== "" && env.CLUSTER !== net) errors.push(`CLUSTER=${env.CLUSTER} but SOLANA_PERP_NET=${net}: the alerts would be labelled and throttled as the wrong network`);
  const cfg = Object.fromEntries(Object.entries(raw).map(([k, v]) => [camel(k), v]));
  // the strategy's names and units (strategy.mjs DEFAULTS)
  if (!errors.length) {
    Object.assign(cfg, { enterBps: BigInt(raw.VAULT_ENTER_BPS), exitBps: BigInt(raw.VAULT_EXIT_BPS), streakCloses: raw.VAULT_STREAK, topUpBps: BigInt(raw.VAULT_TOPUP_BPS),
      minTokens: BigInt(raw.VAULT_MIN_TOKENS), reserveBps: BigInt(raw.VAULT_RESERVE_BPS), inBps: BigInt(raw.VAULT_IN_BPS), bandBps: BigInt(raw.VAULT_BAND_BPS),
      deskMinUsdc: BigInt(Math.round(raw.DESK_MIN_USDC * 1e6)), deskMinStock: BigInt(Math.round(raw.DESK_MIN_STOCK * 1e8)) });
  }
  return { cfg: Object.freeze(cfg), errors };
}

# Base vaults — phase 2 interface (server ↔ web)

Phase 1 (contracts) is done: evm/VAULT-SPEC.md, evm/src/{SharePotPerp,StockVault,StableVault,VaultMath,VaultBase}.sol,
ABIs in evm/abi/. Phase 2 is built by two people at once: **S** (keeper, desk, job/verifier for the new pools, site
endpoints, deploy) and **W** (the web pages). This file is the contract between them; change it only together, in its
own commit prefixed `interface:`. The Solana version of all this is live and reviewed — server/solana-vault/INTERFACE.md,
server/solana-vault/*, server/solana-perp/site.mjs, web/src/sperp-vault*.ts — mirror it wherever the chain allows.

## File ownership

| Owner | Files |
|---|---|
| S | `server/evm/**`, `server/evm-vault/**` (new), `server/evm/chains.json`, `scripts/base-vault-*` (new), `deploy/**` for Base, Tokyo wrapper scripts for the Base keeper (under scripts/) |
| W | `web/**` (the Base pages: `web/src/perp-*.ts`, `wallet-evm.ts`, new `web/src/bvault-*.ts`; the shared `perp-*.ts` are also the Solana site's — keep Solana's behaviour unchanged) |
| nobody | `evm/src/**` (phase 1, done; report contract problems instead), `programs/**`, Solana server code |

## Product rules (the owner's)

- New **v2 pools** for NVDA, TSLA, META (user lead 20 min: users and vault members stop 20 min before each cutoff; only
  the vaults act in that gap). The **v1 pools** stay live for exits only ("retired": the site offers exit/claim, never
  entry; the daily job and the verifier keep settling them while anything is left in them; the demo bots leave them).
- **One stable vault for all three pools** (USDC in; fills the short side of whichever pools have longs crowded; 0x;
  treasury of every v2 pool). **One stock vault per pool** (USDC and/or that stock in; half/half; ≤ 1x).
- Keeper rules = Solana's (server/solana-vault/INTERFACE.md "Keeper rules", strategy.mjs), per pool: streak of 3
  closes, 20 % enter / 5 % exit, V* = T(√(1+r) − 1), top-up band 1.25, reduce when unmatched, never both vaults newly
  in on one pool, withdrawals freed first, turnover cap (stable 10000 bps, stock 2500), desk at the live price (Yahoo +
  Alpaca IEX within 0.2 %), owed USDC covered right after each close. For the stable vault the per-pool targets share
  one NAV and one turnover room: if they don't all fit, fill the pools with the largest r first.
- Desk trades: the keeper signs EIP-712 (`Trade`, `HedgeBuy`, `HedgeExit`; short deadlines, unordered nonces), the
  desk sends the transaction. Keeper and desk keys live on Tokyo under the unprivileged `vaultkeeper` user (same
  wrapper pattern as Solana: scripts/solana-vault-keeper-cron.sh / -setup.sh; root restocks the desk and pushes the
  public files to the VPS site's data dir). The website host never holds a vault key.
- Test USDC: a mock USDC token whose public mint is capped per call (like MockStock's `mintCap`), so the page mints
  it directly from the visitor's wallet; no server faucet needed. US visitors stay blocked as today.

## `GET /api/vault-plan` (S writes, W reads)

Same shape as Solana's (server/solana-vault/INTERFACE.md), one object for the site with:
```json
{ "at": 0, "final": false, "userCutoff": 0, "cutoff": 0,
  "pools": [ { "symbol": "NVDA", "pool": "0x…", "day": 12, "value": "…", "tiers": [...], "others": {...},
               "streak": {...}, "forecast": {...},
               "stock": { "vault": "0x…", "inPool": "…", "action": "…", "amount": "…", "reason": "…", "navUsd": "…", "exposure": 0.5 },
               "stable": { "inPool": "…", "action": "…", "amount": "…", "reason": "…" } } ],
  "stable": { "vault": "0x…", "navUsd": "…", "exposure": 0, "turnoverRoom": "…", "reason": "…" } }
```
Amounts are raw decimal strings (USDC 6 decimals, mock stocks 8). `forecast` per pool as on Solana; the page shows the
firm number first and the queue-inclusive one only as a secondary until the user window closes (as on Solana).

## Other endpoints (S)

`/api/vault-history?s=SYM` (stock vault) and `/api/vault-history?v=stable` (per close: NAV/share, funding, fees,
per-pool hedge), `/api/vault-events?v=stable|SYM`, `/api/vault-activity/<address>` (paged, capped like Solana),
`/api/health` adds `vaults: { stable: "0x…", stock: [{ symbol, vault }] }`, `usdc`, `userLeadSecs`,
`retiredPools: [...]` next to `pools: [...]` (v2), and `vaultKeeper` (freshness, last gap) as on Solana.

## On-chain reads (W, from the browser)

Through viem with the ABIs in evm/abi/: vaults' views (`member`, `day`, `navNow`, `ownUsdc`, `turnoverRoom`,
`openKeys`, `requestDay`/`requestSession`, `poolAt`…), the pools' `userLeadSecs`. Writes from the visitor's wallet:
USDC/stock `approve` + `deposit`, `withdraw`, `claim`, `syncMember`, mock USDC mint.

## As built (S, 2026-12-03) — additive details W may rely on

- **Page route**: `GET /vault` serves `bvault.html` (or `perp-vault.html`, whichever the build has); same CSP as every
  page (the Solana site's: scripts from this site only, `connect-src` = this site + chains.json `rpc` +
  `SITE_CONNECT_SRC`, no framing). API answers: `default-src 'none'`.
- **Plan** (`/api/vault-plan`, `max-age=30`, `null` when missing or older than 15 min): exactly the shape above, plus per
  pool `userCutoff`, `cutoff` and `final` (each pool has its own day number; the top-level `cutoff`/`userCutoff` are the
  earliest of the pools'; the top-level `final` is true when every pool's is). `stock` / `stable` of a pool are `null`
  while that vault cannot be read or does not list the pool; the top-level `stable` always has `vault` (its other
  fields are `null` while it cannot be read). `stable.exposure` = the stable vault's unmatched hedge + loose stock after
  this close over its NAV after it; `stable.reason` says the order the pools are filled in (largest r first).
- **History** (`max-age=60`, newest first, ≤ 120 rows):
  `?v=stable` → `{ vault, kind: "stable", closes: [{ key, date, pools: { SYM: { day, value, prevValue, inPool,
  priceTokens, fundingTokens, feeTokens, priceUsd, fundingUsd, feesUsd } }, priceUsd, fundingUsd, feesUsd, navUsd,
  totalShares }] }` — one row per session (`key` = the cutoff time), a part per pool that settled at it;
  `?s=SYM` → `{ vault, kind: "stock", symbol, pool, closes: [{ day, key, date, value, prevValue, inPool, priceTokens,
  fundingTokens, feeTokens: "0", priceUsd, fundingUsd, feesUsd, navUsd, totalShares }] }`. The per-pool fields mean what
  they mean on Solana (`inPool` = the vault's tokens in its tier before that close, signed tokens / USDC raw); a close
  the keeper did not see the pool before has `note` instead of numbers. `navUsd` / `totalShares` = the vault's `navNow()`
  and `totalShares()` the keeper read right after that close (NAV per share with the virtual holder:
  `(navUsd + 1) / (totalShares + 1e6)` USDC raw per share).
- **Events** (`/api/vault-events?v=stable|SYM`, `max-age=15`): `{ vault, kind, symbol, pool, indexedAt, rows: [{ ev, ts,
  tx, a }] }`, newest first (≤ 300); `ev` ∈ the vaults' events of evm/VAULT-SPEC.md §5, `a` = their fields (amounts as
  decimal strings, addresses lower-case). Bounded as on Solana: no empty `MemberSynced`; a vault's own events keep their
  newest `VAULT_EVENTS_MAX` (5,000) in a bucket of their own; members' rows the newest 200 per address, 50,000 per vault.
- **Activity** (`/api/vault-activity/<address>?limit=&offset=`): `{ address, indexedAt, total, next, rows: [{ kind
  ("stable" | "stock"), sym (null for the stable vault), vault, ev, ts, tx, key, usdc, stock, shares }] }`, `ev` ∈
  `Deposited | WithdrawRequested | MemberSynced | Claimed` (`usdc` of `Claimed` = paid, of `MemberSynced` = owed booked;
  `key` = the perp day for a stock vault, the session's cutoff time for the stable vault), `limit` 1–200 (100).
- **Health**: `pools` = the live (version 2) pools, each `{ symbol, tokenSymbol, pool, token, stockVault }`;
  `retiredPools` = the older ones `{ symbol, tokenSymbol, pool, token, retired: true }` (`/api/days?pool=<address>` still
  serves them); `vaults: { stable, stock: [{ symbol, vault, pool }] }` or `null` without vaults; `usdc`; `userLeadSecs`
  (the first live pool's, re-read every minute); `treasury` = the pools' treasury, the platform's fee account (2026-12-04: the fees are the platform's; the vaults are fee-free as listed vaults); `vaultKeeper` = one entry per live pool,
  the Solana fields with ETH for SOL: `{ symbol, pool, at, ageSecs, stale, ok, failingSince, failing, error, keeperEth,
  keeperEthLow, deskEth, deskEthLow, gap, lastGap }` (`gap`/`lastGap` = `{ day, cutoff, result, vaults: { stable, stock:
  { action, amount, done, left } } }` — never the keeper's notes: fix review S2); `ok` is false while the keeper is
  stale (600 s) or failing (30 min).
  Since the audit of 2026-12-03 (R11, S6) each entry also has `keeperEthUnknown`, `deskEthUnknown` (the balance could not
  be read: not counted as fine), `missed` (its last gap was missed in the last 24 h), `insolvent` (`["stable" | "stock
  SYM"]`), `sessionsBlocked` (the stable vault's sessions wait on a late or held pool, the oldest 12 h past its close;
  a request is never refused for that: one for an earlier session joins the latest open one), `stuckTx` (transactions of the keeper or the desk unmined past their expiry) and `bad` (any of those,
  stale or failing); the top-level `ok` is false while any entry is `bad`. `error` is a KIND, never a message: one of
  `settings keys code config timeout insolvent transaction rpc gap-action error`, or null.
  After the contracts' audit fixes (evm/VAULT-SPEC.md §3, §3b): `heldCloses` = `[{ vault: "stable" | "stock", symbol,
  day, reason: "too soon" | "moved" | "rejected" | "window", until }]` (closes the vaults' guard will not price yet;
  `until` = when one releases itself, null for a rejection: it waits for the pool's next close or the admin's ack, and
  null for "window": the pool's dispute window is below the vaults' floor, so time never releases it — the pool's
  admin raises the window, or the vaults' admin acks the close; any held close makes the entry `bad`), `waiting` =
  `{ open, pool, symbol, why, oldestKey, lateSecs }` (the stable vault's open sessions and the pool holding them up:
  why 1–4 its close is held — the contracts' CloseHeld reasons: too soon, moved, rejected, window — 5 its last day is
  not a settlement, 6 it is behind the others; pool null when none; contracts of the fix review round 2),
  `recoveryPending` (a pool removed from the stable vault still holds the vault's own assets — its position at the
  removal, an exit, loose stock; fee shares paid later do not count: the vault refuses deposits, `RecoveryPending`,
  until the keeper has recovered it; the deposits waiting at the removal are paid back, `day(key).refunded`). Plan: a vault whose close is held
  does not add at it (`action` "wait", the reason says so).
- **chains.json** (base-sepolia): a live pool not deployed yet is a placeholder (`"pool": ""`, left out everywhere);
  `usdc`, `stableVault`, `vaultsDeployBlock` and each live pool's `stockVault` (all empty = no vaults). The platform's
  seed wallet (its $1,000 in each vault) is in `perpDemoWallets` (labelled as ours).

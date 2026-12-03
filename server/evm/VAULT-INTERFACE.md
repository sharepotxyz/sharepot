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

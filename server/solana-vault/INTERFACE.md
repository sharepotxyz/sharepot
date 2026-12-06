# Solana vaults — phase 2 interface (server ↔ web)

Two people build phase 2 at the same time: **S** (keeper, strategy, desk, server endpoints, scripts) and **W** (the
web pages). This file is the contract between them. Change it only together, and say so in the commit.

## File ownership

| Owner | Files |
|---|---|
| S | `server/solana-vault/**` (new), `server/solana-perp/{chain.mjs,bot.mjs,site.mjs,*.test.mjs}`, `idl/**`, `scripts/**`, `deploy/**`, `server/solana-perps.json` |
| W | `web/**` only. `web/src/perp-*.ts` are shared with the Base site (base.sharepot.xyz): anything new there must be off for Base (Base has no vaults and no user lead) |
| nobody | `programs/**` (phase 1, done), anything outside this worktree |

## Product rules (from the owner, 2026-12-02/03)

- Stable vault: deposit USDC, fills the **short** side via the hedge tier when longs are crowded; 0x while matched.
- Stock vault: deposit USDC and/or SPYx, keeps half USDC + half stock; the stock half goes into Long 2x when shorts
  are crowded (= 1x), plain stock otherwise (= 0.5x). It never sells stock to change state (entering or leaving Long 2x
  only moves its stock between loose and the pool). It trades with the desk only to stay half/half, from its state
  alone (S, 2026-12-03, audit 清單外 B: anyone may send `close_day`, so nothing may hang on the keeper sending it):
  whenever outside the gap, if its own USDC (`usdc − owed − pending`) and its own stock (loose + Long 2x tokens, at the
  last close) differ by more than `VAULT_BAND_BPS` (5 %) of its NAV, it trades half the difference (buys with USDC, or
  sells loose stock — never what is in the pool). That turns priced deposits into half/half and pays leavers; what it
  owes beyond its USDC is always covered first. Inside the band it does not trade.
- Users of the pool **and** vault members stop `pool.user_lead_secs` (20 min) before each cutoff. Only the two vaults
  act in that gap, from the final queue. A user request in the gap is refused (`UserWindowClosed`), not moved.
- Keeper rules (thresholds are config, these are the defaults):
  - "others" = everyone except the two vaults; `L`, `S` = others' in-pool exposure (Σ c × tokens per side) after
    this close's queue (entries `dep_in` of both buckets, exits `red_queued` valued at the tier's share value);
    `T = L + S`, `r = (L − S) / T`.
  - streaks: per pool, the number of consecutive settled closes with `r ≥ 0.20` (long streak) / `r ≤ −0.20` (short
    streak), updated once per settled close.
  - stable vault enters when `r ≥ 0.20` and long streak ≥ 3 and the stock vault is out; target hedge tokens
    `V* = T × (√(1 + r) − 1)` (in tokens), capped by what it can afford after pending withdrawals. While in: top up
    only if target > 1.25 × current; reduce to target if current > `L − S` (would be unmatched); exit fully if
    `r < 0.05`. Mirror image for the stock vault with shorts crowded (its long exposure is capped by the on-chain 1x
    guard: Long 2x tokens ≤ its USDC).
  - never both vaults newly in at once; withdrawals due at this close are freed first (exit enough at this close).
    "Enough" (S, 2026-12-03): in the gap a vault exits at least the leavers' share of its position **in shares**
    (`ceil(shares × red_shares / total_shares)`), since a share is the same fraction of the tier whatever the close does
    to the price — the stock vault always (it pays leavers half/half), the stable vault unless its own USDC covers them
    plus its reserve; and it does not enter or top up at a close where members leave (action `wait`/`hold`). The
    stable vault keeps 1 % of its NAV in USDC (`VAULT_RESERVE_BPS`) for what a close adds to its NAV but not to its
    cash (fee shares, funding on what stays invested), so a claim right after the close is covered.
  - after every close: price it (`close_day`) as soon as the settled close allows; trades are state-based (S,
    2026-12-03): outside the gap the stable vault sells any loose stock it has and the stock vault keeps its band
    (above). When the keeper sends the close itself it puts the trade the state will call for into the same
    transaction, so a member can claim the moment the close lands; if someone else priced it, the next run (≤ 2 min)
    makes the same trade from the state.
  - the desk quotes the live price (S, 2026-12-03, reliability 清單外-5: the stable vault was not 0x on its entry day):
    `last close × (live price / last official close)` — the pool's last value (a total-return value since 2026-12-04)
    moved by the price alone, as on Base: on an ex-dividend day the quote is that dividend below where the close will
    settle (SPY ≈ 0.26 % a quarter, well inside the bound) — the live price being Yahoo's last regular trade at most
    `VAULT_LIVE_MAX_AGE_SECS` (120 s) old while the market is open, the last session's final price while it is closed;
    a quote outside the program's ±`trade_bound_bps` of the last close is not traded. In the gap, without such a price
    the stable vault does not buy (its action becomes `wait` — or a smaller `enter`/`top-up` with what it already has —
    and `reason` says why); outside the gap the trade waits for the next run.
  - one vault's failure never stops the other, in the gap too; a vault that should leave and could not keeps the
    other from entering (never both in).
  - with the vault program's audit fixes (commit a3e89ea, SPEC.md Deviations 9–17): money is counted on the vault's
    books (`min(ledger, balance)`; tokens sent straight to its accounts are ignored) and only its own part trades or
    enters (`usdc_held − owed − pending_usdc`, `stock_held − pending_stock`), so a deposit is traded or entered only
    after the close that prices it (the stable vault hedges a new deposit one close later). The stable vault buys
    only with `hedge_buy` (straight into its hedge, one instruction); its exits from the hedge are signed by the desk
    too, and its loose stock is sold with `desk_sell` (the desk alone; program round 2, ca09c4d). The keeper never
    cancels an entry (admin only); a gap order that would cancel is left as it is and logged. Every desk trade is
    sized under the program's turnover cap (round 2): `turnover_bps` of the vault's value now (books + its perp
    position at the last close − owed − pending) a perp day, less what that daily part gave, plus `flow_left` (an
    allowance carried from priced deposits less priced withdrawals, never below 0 and at most the NAV after the
    close: fix review R3-1); a sale is counted beyond what the vault is short of for its members plus one stock unit's
    rounding. Set per vault at setup: the stable vault 10,000 bps (a
    full hedge entry or exit fits one gap), the stock vault the program's 2,500. What does not fit waits for the next
    perp day, with one alert per vault and day, and in the gap the stable vault's decision says so (`reason`, counted
    as a missed close). Only open days a settled perp day has filled block the gap (`EarlierDayOpen`); skipped or late
    days do not.

## `GET /api/vault-plan` (S writes, W reads)

The keeper writes `<dataDir>/vault-plan.json` on every run while a day is open (and once more after acting in the
gap, with `final: true`); `site.mjs` serves it as-is with `Cache-Control: max-age=30`, or `null` if missing/older
than 15 min. Amounts are raw token units as decimal strings (SPYx: 8 decimals; USDC: 6). Since 2026-12-03 the keeper
runs on its own host (the Tokyo one: the keys that move vault money are not on the web server) and copies
`vault-plan.json`, `vault-history.json` and `vault-status.json` into the site's data dir after writing them (scp to a
temporary name, then a rename); for W nothing changes.

```json
{
  "at": 1796250000,
  "pool": "7EfW9acZvE9NQWLYop2dcgdDLxp8um7QdRPXuTd9Vc7A",
  "day": 3,
  "userCutoff": 1796244000,
  "cutoff": 1796245200,
  "final": false,
  "value": "74457375330",
  "tiers": [ { "i": 0, "c": 2, "isLong": true, "tokens": "95053842", "queueIn": "0", "queueOut": "0" } ],
  "others": { "long": "320000000", "short": "800000000" },
  "streak": { "long": 0, "short": 2 },
  "vaults": {
    "stable": { "vault": "<pda>", "kind": 0, "inPool": "0", "action": "stay-out", "amount": "0",
                "reason": "shorts ahead 43%: the stable vault only fills the short side when longs are ahead",
                "navUsd": "1000000000", "exposure": 0 },
    "stock":  { "vault": "<pda>", "kind": 1, "inPool": "0", "action": "wait", "amount": "0",
                "reason": "shorts ahead 43% for 2 closes; enters after 3",
                "navUsd": "1000000000", "exposure": 0.5 }
  },
  "forecast": { "long": "320000000", "short": "800000000", "matchedLong": 1, "matchedShort": 0.4,
                "fundingBpsPerDay": 4.3, "payer": "short" }
}
```

- `action` ∈ `stay-out | wait | enter | top-up | hold | reduce | exit`; `amount` = tokens it will move (or moved, when
  `final`) at this close. In a final plan the `forecast` counts what the vaults actually requested on-chain. `vaults.stable` / `vaults.stock` is `null` while that vault does not exist on-chain;
  `inPool` = its tokens in its tier after this close if it does nothing more (raw, string). `reason` is English; W maps actions to its own translated sentences and may show `reason`
  only as a detail.
- `forecast` = the state after this close if nothing else changes: both sides incl. queue and the vaults' actions;
  `matchedLong = min(1, short/long)`, `matchedShort = min(1, long/short)`; funding = `funding_bps × |L−S|/(L+S)`
  per day, paid by `payer`. W computes "and with your order of A in tier t" client-side with the same formulas.

## Faucet (S extends, W calls)

`POST /api/faucet` keeps its current body and rules for SPYx; adds `{"address": "...", "token": "usdc"}` → mints
test USDC (amount and limits like SPYx's, same CSRF/Origin/IP rules). `GET /api/health` gains
`"vaults": [{ "kind": 0, "vault": "...", "authority": "...", "usdcMint": "..." }, { "kind": 1, ... }]` and
`"usdcMint"`, `"userLeadSecs"`.
Since 2026-12-03 (audit R11/F022) `/api/health` also has `"vaultKeeper": [{ symbol, pool, at, ageSecs, stale, ok,
failingSince, failing, error, keeperSol, keeperSolLow, gap, lastGap }]` (one per pool; empty with vaults off), from the
`vault-status.json` the keeper publishes after every run: `stale` = no status for `VAULT_KEEPER_STALE_SECS` (600 s),
`failing` = failing for 30 min, `gap` = the gap in progress, `lastGap` = the last one that ended: `{ day, cutoff,
result: "done" | "missed" | "none", vaults: { stable, stock: { action, amount, done, left, note } } }`. The top-level
`"ok"` is `false` when a keeper is stale or failing (it was always `true`).
As built (S): `FAUCET_USDC` = 5,000 test USDC per claim (+ SOL for fees when low, as for SPYx); the limits are counted
per token (an address may take SPYx and USDC once a day each; 5 a day per network and the daily total, each). Unknown
`token` → 400; no USDC on the network → 403. Each `vaults` entry also has `"pool"` (its perp pool); the list is empty
until `server/solana-perps.json` has `usdcMint` (= vaults on). `userLeadSecs` is `null` until the site has read the
pool.

## History and activity (S adds, W may read) — 2026-12-03, asked for by W

- Page route: `GET /vault` serves `sperp-vault.html`.
- `/api/activity/<address>` now also lists the perp requests the vaults make inside their CPIs (`DepositRequested`,
  `RedeemRequested`, …: the perp's events emitted inside the vault program's invoke were dropped by anchor's parser), so
  `/api/activity/<vault authority>` shows a vault's entries and exits like anyone's.
- `GET /api/vault-history?s=SYM|pool=…` (Cache-Control `max-age=60`) — what each close earned each vault, written by the
  keeper (it notes the pool before each close and replays the program's settlement after it; the chain keeps no such
  per-vault record). Newest first, up to 120 closes:
  ```json
  { "pool": "7Ef…", "symbol": "SPY", "closes": [ { "day": 6, "value": "10200000000", "prevValue": "10300000000",
      "vaults": { "stable": { "inPool": "1650976602", "priceTokens": "16182240", "fundingTokens": "102331",
                              "feeTokens": "14099810", "priceUsd": "16505885", "fundingUsd": "104377", "feesUsd": "14381806" },
                  "stock": null } } ] }
  ```
  Per vault: `inPool` = its tokens in its tier before that close; `priceTokens` / `fundingTokens` = its part of its
  tier's move from the price change / the funding (signed); `feeTokens` = the close's fees when that vault is the pool's
  treasury (`"0"` otherwise: since 2026-12-04 the platform is the treasury and the listed vaults are fee-free); `*Usd` = those at that close's value (USDC raw, signed). Raw units as decimal
  strings. A vault not in the pool at that close has zeros; `null` = the vault did not exist; a close the keeper did not
  see the pool before has `"note"` and both vaults `null`.
- The site's index of the vaults' events is bounded (S, 2026-12-03, audit 清單外 C and fix review FR-6): a
  `MemberSynced` that booked nothing (`shares` and `owed` both 0 — anyone may send those for anyone's membership) is
  not kept; the vault's own events (closes, trades, its perp actions, sweeps …) keep their newest 5,000 per vault in a
  bucket members' requests never count against; members' rows keep their newest 200 per address, and past 50,000 for
  the pool the longest histories lose their oldest rows first (a flood from many addresses cannot push out a member
  with a few rows).
- `GET /api/vault-events?s=SYM&kind=0|1` (`max-age=15`) — one vault's own events, newest first (≤ 300): `{ pool, symbol,
  kind, vault, indexedAt, rows: [{ ev, ts, tx, a }] }` with `ev` ∈ the vault program's events (`Deposited`,
  `WithdrawRequested`, `Claimed`, `MemberSynced`, `DayPriced`, `DayClosed`, `PerpEntered`, `PerpExitRequested`,
  `PerpCancelled`, `PerpClaimed`, `ExitResolved`, `Swept`, `Traded`, `VaultConfigChanged`, `VaultCreated`), `a` = its
  fields (camelCase, amounts as decimal strings, keys base58), e.g. `Traded { vault, buyStock, paid, received }`,
  `DayClosed { vault, settledDay, value, nav, navHi, totalSharesBefore, minted, burned, owedAdded, days }`.
- Share prices (W): a close pays `red × (nav + 1) / (total_shares + 1e6)` and mints `dep_usd × (total_shares + 1e6) /
  (nav_hi + 1)` (the program's virtual holder; an empty vault still starts at 1e6 shares per raw USDC); a vault's NAV
  uses its books, not raw balances; a claim is paid when `min(usdc_ledger, balance) ≥ pending_usdc + owed`.
- `GET /api/vault-activity/<address>?limit=&offset=` — one wallet's vault rows in every pool, newest first, one page:
  `{ address, indexedAt, total, next, rows: [{ sym, pool, kind, vault, ev, ts, tx, day, usdc, stock, shares }] }`,
  `ev` ∈ `Deposited | WithdrawRequested | MemberSynced | Claimed` (`usdc` of a `Claimed` row = paid; of a
  `MemberSynced` row = owed booked). `limit` 1–200 (default 100), `next` = the `offset` of the next page or `null`
  (S, 2026-12-03: it used to return every row).

## On-chain reads (W, directly from the browser)

Vault program `6ijx8wEhvUx9DymkaWMe77DH9o4UjDpeQD2RWymL9MGd`, IDL `idl/sharepot_vault.json`; accounts and PDAs in
`programs/sharepot-vault/SPEC.md`. The perp IDL in `idl/sharepot_perp.json` is the new layout (`user_lead_secs`,
`vaults` at the end of Pool).

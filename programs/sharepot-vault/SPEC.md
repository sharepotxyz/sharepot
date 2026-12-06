# SharePot Vaults on Solana — program spec (sharepot-vault)

Status: implemented 2026-12-03 (`programs/sharepot-vault`); this text is updated to what was built — every change
from the first version is listed, with its reason, under "Deviations" at the end (9–17: the pre-launch audit of
2026-12-02, audit archive `sharepot-solana/20261202-2137`). Program id `6ijx8wEhvUx9DymkaWMe77DH9o4UjDpeQD2RWymL9MGd`
(keypair `sharepot-vault-program.json` in the operator's secrets folder, never print it).

## Why

The perp pool (`programs/sharepot-perp`, read its `lib.rs` header first) only gives people the multiple they chose on the
part of their side that is *matched*. When one side is crowded, the other side is thin and the crowded side is partly
unmatched. Two vaults fill the thin side for depositors who want a fixed exposure and a share of the funding:

| | **Stable vault** (kind 0) | **Stock vault** (kind 1) |
|---|---|---|
| Depositors want | dollars, 0x the stock | the stock, ≤ 1x |
| Deposits | USDC | USDC and/or the stock token |
| Fills | the short side, via the **hedge tier** (`pool.hedge_tier`) | the long side, via the **Long 2x tier** (`is_long`, `c == 1`) |
| Active when (keeper rule, off-chain) | longs crowded | shorts crowded |
| Exposure | 0x while its hedge is matched | ≤ 1x: half USDC + half stock; the stock half sits in Long 2x when active (= 1x), as plain stock when idle (= 0.5x) |

Both vaults are priced at the pool's official closes, never intraday. One vault per (perp pool, kind). On Solana there is
one perp pool today (SPY), so one stable vault and one stock vault.

A keeper (off-chain job, not part of this program) decides when to enter/exit the perp and how much, and trades the net
USDC ↔ stock with a **desk**. The program's job is to keep depositors safe from a buggy or hostile keeper: it can only
move the vault's assets between the vault's own USDC, the vault's own stock, the vault's own perp position in its one
tier, and the desk at a bounded price. It can never send anything anywhere else.

## Accounts and PDAs

- `Vault` — `[b"vault", perp_pool, &[kind]]`
  - `kind: u8`, `perp_pool`, `tier: u8`, `admin`, `keeper`, `desk`, `usdc_mint`, `stock_mint` (== pool.mint),
    `usdc_account`, `stock_account`, `auth_bump`, `bump`
  - `value_scale: u64` — the perp `Day.value` in fixed point; USD per whole stock token = value / value_scale (SPY
    pools: 1e8; devnet value 74457375330 = $744.57). The value was "close × issuer multiplier" until 2026-12-04; since
    then it is the last settled value × the stock's total-return move (close + dividend going ex, the Base pools' rule:
    server/total-return.mjs), chained from the close × multiplier value as it stood — so it no longer follows the
    issuer's multiplier: between a dividend's ex-date and the issuer's payment-date multiplier change it is the dividend
    above the token's market value, and the issuer's withholding (SPYx: +0.17 % for a ≈ 0.25 % dividend) accrues as a
    gap over time. The program uses it only as a price; nothing here changes.
  - `usdc_decimals`, `stock_decimals` — read from the mints at init (the `usd()` conversion needs them)
  - (no `lead_secs`: the member window ends at the perp pool's own `user_lead_secs`, see "Which day")
  - `trade_bound_bps: u16` (≤ 1000, default 300), `exposure_slack_bps: u16` (≤ 2000, default 500), `paused: bool`,
    `cap_usd: u64` (USDC raw units; 0 = no cap)
  - `total_shares: u128`, `queued_shares: u128` (shares waiting to be priced for exit, still inside total_shares)
  - `pending_usdc: u64`, `pending_stock: u64` — deposits not yet priced (all open days)
  - `owed_usdc: u64` — priced withdrawals not yet claimed (untouchable by trades)
  - `open_days: [u64; 4]`, `n_open: u8` — perp day numbers that have a `VaultDay` with unpriced requests
  - `last_nav: u64`, `last_priced_day: u64`, `last_value: u64` — for display and the cap
  - `stock_ledger: u64` — stock in `stock_account` the vault can explain (every movement through this program,
    measured); what the account holds above it arrived from outside (a perp claim made directly, a sweep, a gift)
  - `pexits: [PerpExit; 8]`, `n_pexits: u8` — a mirror of the exits in the vault's perp position
    (`{day, red, red_gen, exempt}`), copied after every perp request; see `perp_claim` / `resolve_exit`
  - `usdc_ledger: u64` — USDC in `usdc_account` the vault can explain (deposits, claims, trades, top-ups, measured).
    The vault's **books**: `usdc_held = min(usdc_ledger, usdc_balance)`, `stock_held = min(stock_ledger,
    stock_balance)`; NAV, claims, trades and entries read only these, so tokens sent straight to the vault's
    accounts are ignored dust. **Own** assets: `own_usdc = usdc_held − owed_usdc − pending_usdc`, `own_stock =
    stock_held − pending_stock` (floored at 0): members' unpriced deposits are theirs until the close prices them.
  - `turnover_bps: u16` (≤ 20 000, default 2 500), `turnover_day: u64`, `turnover_used: u64`, `flow_left: u64` — the
    desk-trade turnover cap (see `trade`): `turnover_used` = what the current perp day took from its daily part,
    `flow_left` = the flow allowance (priced deposits net of priced withdrawals, carried until used, capped at the
    NAV after each close)
- Authority — `[b"auth", vault]`, **no data**, system-owned. Owns both token accounts and is the `user`/owner of the
  vault's perp position (`[b"pos", pool, authority, &[tier]]` in the perp program). Signs perp CPIs with its seeds.
- `usdc_account` — `[b"usdc", vault]`, token account of `usdc_mint` (classic SPL Token on devnet), authority = Authority.
- `stock_account` — `[b"stock", vault]`, token account of the stock mint (**Token-2022**, SPYx), authority = Authority.
  Two token programs are passed where both mints are touched (`usdc_token_program`, `stock_token_program`).
- `VaultDay` — `[b"vday", vault, day.to_le_bytes()]`, created by the first request of that perp day (payer = user):
  `day`, `dep_usdc`, `dep_stock`, `red_shares`, then once priced: `priced: bool`, `value`, `dep_usd`, `shares_out`,
  `usdc_out`, `nav` (rounded down, used for exits), `nav_hi` (rounded up, used for entries), `total_shares` (the
  pre-flow ones), `priced_at_day` (the settled day used).
- `Member` — `[b"member", vault, owner]`: `shares: u128`, one pending deposit (`dep_day`, `dep_usdc`, `dep_stock`), one
  pending withdrawal (`red_day`, `red_shares`), `owed_usdc: u64`.

## Which day a request belongs to

The caller passes the perp `Day` account `d` (owned by the perp program, `d.pool == vault.perp_pool`). With
`L = pool.user_lead_secs` (the perp's user lead, below), accept iff `d.state == DAY_SCHEDULED` and
`d.prev_cutoff - L <= now < d.cutoff - L`. (So after a day's member window closes, requests go to the next scheduled
day; if it is not scheduled yet, refuse with `NoDayScheduled`.) Members of the vaults and ordinary users of the pool
stop at the same moment; the keeper acts on the vault's net flow in the gap `[cutoff - L, cutoff)`, where only the
pool's registered `vaults` may still request.

## Instructions

Users (anyone):

- `deposit(usdc_amount: u64, stock_amount: u64)` — not paused; stable vault: `stock_amount == 0`; at least $1 total
  (value the stock at `pool.last_value`); cap: `last_nav + pending_usd(at last_value) + this ≤ cap_usd` when cap set.
  Transfers in (measure what actually arrived, like perp's `request_deposit`). Adds to the day's `VaultDay`
  (create if needed, add to `open_days`; error if 4 open), to `pending_*`, and to the member's pending deposit. If the
  member's pending deposit is for another day: book it first if that `VaultDay` is priced (passed as an optional
  account), else refuse (`PendingOtherDay`).
- `withdraw(shares: u128)` — allowed while paused. Books priced pending items first; moves `shares` from
  `member.shares` into the day's `red_shares`, `vault.queued_shares`, and the member's pending withdrawal (same
  one-pending-day rule).
- `deposit` also refuses stock (`NoPrice`) while `pool.last_value == 0` (no close yet: stock has no value for the $1
  minimum and the cap). USDC that arrived is added to `usdc_ledger`, stock to `stock_ledger`.
- `claim()` — anyone may trigger it; books priced pending items; pays all of `member.owed_usdc`, only to a USDC
  account owned by the member, if the vault's books cover it **net of pending deposits**
  (`usdc_held >= pending_usdc + owed`, else `NotYetLiquid`, nothing paid); `vault.owed_usdc -= paid`,
  `usdc_ledger -= paid`.
- `sync_member()` — anyone; books priced pending items only (for clients). With nothing to book it changes nothing
  and emits no event.

Booking a priced day for a member: deposit → `shares += member_dep_usd × vday.shares_out / vday.dep_usd`, where
`member_dep_usd = dep_usdc + usd(dep_stock, vday.value)`; withdrawal → `owed_usdc += red × vday.usdc_out /
vday.red_shares`. Round down. Clear the pending fields.

Anyone:

- `close_day()` — prices every open day `≤ s.day` at once. Accounts: vault, perp pool, perp `Day s`, the vault's perp
  position (PDA; may be empty = never used), both token accounts, remaining = the `VaultDay` of **every** open day
  `≤ s.day` (refuse if one is missing). Preconditions:
  - `s.state == DAY_SETTLED`, `pool.last_settled == s.day`, `pool.last_value == s.value` (the latest close);
  - the position has `n_entries == 0 && n_exits == 0` (keeper must perp-`credit` filled entries and claim filled
    exits with the vault's `perp_claim` first), and the vault's exit mirror is empty (`ExitClaimedElsewhere`
    otherwise: an exit was claimed outside the vault and must go through `sweep` + `resolve_exit`);
  - at least one open day `≤ s.day`.

  Math (i128 / 256-bit mul_div, copy `sharepot-perp/src/math.rs`), with `V = s.value`,
  `usd(x) = x × V × 10^usdc_dec / (value_scale × 10^stock_dec)`:
  - `pos_tokens = pos.shares × tier.held / tier.shares` if the position exists and `pos.gen == tier.gen` and
    `tier.shares > 0`, else 0; plus, if the vault's tier is the hedge tier (stable vault), Authority is
    `pool.treasury` and `pool.fee_gen == tier.gen`, the waiting `pool.fee_shares` (counted as shares of the same
    tier; they are the vault's once swept)
  - `nav = usdc_held + usd(stock_held + pos_tokens − pending_stock) − owed_usdc − pending_usdc` (the books, never raw
    balances; members' pending stock netted against the vault's stock in tokens, then converted once) — value of
    the current `total_shares`; computed twice from the same balances: `nav` rounded down, `nav_hi` rounded up (if
    the vault holds less stock than is pending, the token shortfall is a liability, converted up for `nav` and down
    for `nav_hi`)
  - `Insolvent` (nothing changes) if `nav < 0`, **also when `total_shares == 0`**, or if `total_shares > 0` and
    (`nav == 0` or `total_shares / nav > MAX_SHARES_PER_UNIT = 1e18`, a share price 1e12 below the start). The
    admin's way out is a USDC top-up into `usdc_account`.
  - per closed day: `dep_usd_d = dep_usdc + usd(dep_stock)` (down);
    `shares_out_d = total_shares == 0 ? dep_usd_d × INITIAL_SHARES : dep_usd_d × (total_shares + VS) / (nav_hi + VA)`;
    `usdc_out_d = red_shares_d × (nav + VA) / (total_shares + VS)` (0 if none) — all from the same pre-flow
    NAV/`total_shares`, with the **virtual holder** VS = 1e6 shares, VA = 1 raw USDC (VS/VA = INITIAL_SHARES)
  - `ZeroShares` (nothing changes) if a day with `dep_usd_d > 0` would get fewer than `max(1, dep_usd_d / 1 USDC)`
    shares (never take money for (almost) nothing; with the virtual holder that needs ~$1M given to a vault of
    almost no shares, and gifts into the token accounts do not count at all)
  - then `total_shares += Σ shares_out − Σ red`, `queued_shares −= Σ red`, `owed_usdc += Σ usdc_out`,
    `pending_* −= Σ dep_*`, store the results in each `VaultDay`, drop them from `open_days`, set `last_*`
    (`flow_left = min(max(flow_left + Σ dep_usd − Σ usdc_out, 0), NAV after the close)`).
  - `INITIAL_SHARES = 1_000_000` shares per USDC raw unit.

Keeper (signer == `vault.keeper` or `vault.admin`):

Common precondition for the perp actions (`perp_enter`, `perp_exit`, `hedge_buy`, the admin's `perp_cancel`): the
vault's exit mirror equals the position's exits (`ExitClaimedElsewhere` otherwise), and with `cur` = the perp `Day`
the CPI goes into, there is no open vault day `d < cur.day` that close_day could price right now
(`pool.skip_run == 0 && d ≤ pool.last_settled`): every earlier day close_day can price has been priced before the
vault changes its position (otherwise an entry for `cur` would still be unbooked when that day is closed, and its
pricing would slip to `cur`'s close). Days close_day cannot price yet — rolled by a skip, settled but followed by a
skip, or whose perp day is not settled — do not block: they are priced together with the next settled day. The vault's
perp position is created beforehand with the perp's permissionless `credit` (payer = keeper), so Authority never pays.
After each CPI the exit mirror is copied from the position. The pool's admin registers both vault Authorities in
the perp's `vaults` so that these requests are taken in the gap before the cutoff.

- `perp_enter(amount: u64)` — CPI perp `request_deposit(vault.tier, amount)` from `stock_account`, Authority signs.
  `amount ≤ own_stock` (`NotOwnStock`: never members' pending stock, never unexplained tokens).
  **Stock vault 1x guard**: with `V = pool.last_value`, after the entry
  `usd(booked_pos_tokens + Σ unbooked entry deps in the position + amount) ≤ own_usdc × (1 + slack)`.
  (Long 2x adds 1x per token on top of holding it; holding X in Long 2x and X in USDC is exactly 1x.) Stable vault:
  no exposure guard (entering the hedge only lowers its exposure).
- `perp_exit(shares: u128)` — CPI perp `request_redeem(vault.tier, shares)`. **Stable vault**: also signed by the desk
  (optional account `desk`, == vault.desk; `NotDesk`) unless the admin is the signer: the keeper alone cannot take
  the hedge apart and leave the claimed stock unsold (a long 0x vault).
- `hedge_buy(usdc_in: u64, stock_out: u64)` — keeper **and** desk sign, **stable vault only** (`WrongKind`): the
  desk trade of `trade(buy)` (own USDC only, same price bound, same turnover cap) and, in the same instruction, a CPI
  perp `request_deposit` of exactly the stock that arrived into the hedge tier for the current perp day (same
  preconditions as `perp_enter`). Emits `Traded` and `PerpEntered`. The stable vault never holds bought stock
  outside its hedge.

Admin (emergencies only; the keeper never needs it):

- `perp_cancel(amount: u64)` — signer must be `vault.admin` (`NotAdmin`); CPI perp `cancel_deposit(vault.tier,
  amount)`; refund lands in `stock_account`. (Every cancel keeps the perp's entry fee for the treasury: a keeper
  looping enter + cancel could move the stock vault's stock to the treasury.)
- `top_up(amount: u64)` — `vault.admin` sends USDC from its own account into `usdc_account`; what arrived is booked
  into `usdc_ledger` (the way out of `Insolvent`). USDC sent to the vault any other way is never counted.

Anyone:

- `perp_claim(day_no)` — before the CPI the exit of `day_no` must be in the mirror AND still in the position, the
  same (`UnknownExit` / `ExitClaimedElsewhere`: an exit claimed outside goes through `sweep` + `resolve_exit`); CPI
  perp `claim(day_no)` for the vault's position with `owner_token = stock_account`; exactly the exit's tokens (the
  perp's own formula at `settled_day`) must arrive (`ClaimMismatch`); they go into `stock_ledger` and the exit
  leaves the mirror. (The keeper's way to claim.)
- `resolve_exit(day_no)` — for an exit in the mirror that is no longer in the position (someone called the perp's
  permissionless `claim` directly, into `stock_account` or into another token account of the Authority): with the
  settled day `s` that filled it, `tokens` = the perp's own formula; requires
  `stock_balance − min(stock_ledger, stock_balance) ≥ tokens` (the tokens are in `stock_account` beyond what the
  vault can explain, else `NotArrived`); then `stock_ledger += tokens` and the exit leaves the mirror.
- `sweep()` — moves the whole balance of another token account owned by the Authority (USDC or stock mint) into
  the vault's own account of that mint. Never anywhere else.
- `trade(buy_stock: bool, amount_in: u64, amount_out: u64)` — signers keeper **and** `vault.desk`. Buy (**stock
  vault only**, `WrongKind` on the stable vault: it buys only through `hedge_buy`): vault pays `amount_in` USDC to the
  desk's USDC account, desk pays `amount_out` stock into `stock_account`; require `amount_in ≤ own_usdc`
  (`SpendsOwed`: never owed USDC, never pending deposits) and price paid `≤ last_value × (1 + bound)`
  (`amount_in ≤ floor(usd_down(got) × (1 + bound))`). Sell: `amount_in ≤ own_stock` (`NotOwnStock`: never members'
  pending stock); vault pays `amount_in` stock, receives `amount_out` USDC; require
  `got ≥ ceil(usd_up(amount_in) × (1 − bound))`. Use what actually moved. `pool.last_value != 0`. Ledgers follow.
  Accounts include the vault's perp `position` (PDA, may not exist yet) for the cap's base.
  **Turnover cap** (trade, hedge_buy, desk_sell; `TurnoverCap`): the USDC side of the counted desk trades of one perp
  day — from one settled-or-skipped day to the next, keyed by `pool.last_settled` — is at most
  `nav_now × turnover_bps / 10 000` (the daily part, `turnover_used`) plus the flow allowance `flow_left` (used
  after the daily part). `nav_now` = the vault's value at trade time: `usdc_held + usd(stock_held + booked position
  tokens (+ the treasury's waiting fee shares) + entries not filled yet, at pool.last_value) − owed_usdc −
  pending_usdc − usd(pending_stock)` (exits in flight are left out). The part of a sale that only raises USDC the
  vault is short of (`owed_usdc + pending_usdc − usdc_held`) plus one stock unit's worth at the top of the bound
  (`unit_tolerance`: a sale rounded up to cover the debt to the last raw unit) does not count: members must always
  be payable, and that part cannot be traded back (a buy needs own USDC, which is 0 while short).
- `desk_sell(amount_in: u64, amount_out: u64)` — **the desk alone**, stable vault only (`WrongKind`): the desk buys
  `amount_in` of the vault's own loose stock (`≤ own_stock`) for `amount_out` USDC at
  `≥ ceil(usd_up(amount_in) × (1 − bound))`, within the turnover cap (same exemption). Loose stock is exposure the
  stable vault should not have; the desk can take it out even when the keeper does not.

Admin:

- `init_vault(kind, tier, value_scale, keeper, desk)` — signer must be the perp pool's admin; checks: stable →
  `tier == pool.hedge_tier`; stock → `tiers[tier].is_long && tiers[tier].c == 1`; stock mint == `pool.mint`; USDC
  mint ≠ stock mint, no active transfer hook; decimals ≤ 18; `value_scale × 10^stock_dec ≥ 10^usdc_dec`; keeper and
  desk set; creates Vault + both token accounts.
- `configure(change)` — keeper, desk, admin, paused, cap_usd, trade_bound_bps (≤ 1000), exposure_slack_bps (≤ 2000),
  turnover_bps (≤ 20 000; default 2 500 — a stable vault that should switch its whole hedge in one gap needs
  10 000). Emits an event.

Deposits also stop at a hard ceiling `MAX_USD = 1e18` USDC raw units on `last_nav + pending + this`, cap or not.

Since 2026-12-04 the perp exempts the vaults it lists (`Vaults`) from its fee, and its treasury is the platform's fee
account (the fees are the platform's, the owner): both vaults' entries and exits are fee-free, and no fee reaches a vault.
A stable vault that is the pool's treasury (the earlier layout, `configure(Treasury(authority))`) still works: it then
also collects every fee as hedge shares, counted in its NAV; only the treasury ever takes the fee shares waiting in the
pool, never another fee-free vault. The perp's bucket rule ("requests of one day must all be fee-paying or all
fee-free") refuses a vault's second request of a day if the treasury or the Vaults list changed in between
(`BucketMismatch`): change them outside the 20-minute gap. The program's cancel comments still say a cancel keeps the
perp's entry fee: true for an unlisted vault only (a listed one is fee-free); the cancel stays admin-only.

## Invariants the tests must hold

1. Nothing leaves the vault except: member claims (to the member, ≤ owed), perp deposits (into the perp vault, for
   the vault's own position), desk trades at a bounded price and within the turnover cap. Every other path refuses.
   Only the vault's own assets back a trade or an entry (never owed USDC, never members' pending deposits); tokens
   sent to its accounts from outside never count (books, not balances).
2. `owed_usdc` is never spent by a trade; `Σ member owed + Σ unbooked priced red ≤ vault.owed_usdc`.
3. Shares: `Σ member.shares + Σ unbooked minted + queued_shares ≤ total_shares` (rounding dust only stays in).
4. Pricing only at a settled close later than the request's vault window (never at a value known when requesting).
5. Stock vault never exceeds 1x + slack through `perp_enter` (own USDC only: pending deposits do not back it).
   Stable vault: holds no bought stock outside its hedge (`hedge_buy`).
6. Fuzz: random deposits/withdrawals/value moves/closes over many days; total paid out ≤ total in + P&L, no member can
   claim more than their pro-rata NAV, no panic/overflow up to MAX values.

## Tests

- Native: put the pricing/booking math in an `engine` module (pure functions on plain structs) like the perp program,
  with unit tests and a seeded fuzz. Then mutate the money logic on purpose (≥ 10 mutations) and confirm each is
  caught; list them in the commit message.
- Local validator (TS, `tests/sharepot-vault.ts`, `scripts/test-vault-local.sh` modelled on `test-perp-local.sh`,
  both programs loaded, own ports/ledger): a mock USDC (classic) and a mock Token-2022 stock mint; a perp pool with
  short days (see `tests/sharepot-perp.ts` for the Clock-sysvar time helpers and how days are scheduled/settled);
  - stable vault: deposit → close → trade buy → perp_enter hedge → a test user goes long 2x so the hedge is matched →
    settle up and down → credit → close: NAV moves only by funding/fees, not by the price → withdraw → perp_exit →
    settle → perp claim → close → trade sell → member claim USDC;
  - stock vault: USDC + stock deposits priced together; perp_enter beyond 1x refused; withdraw/claim;
  - refusals: non-keeper perp/trade, desk price outside the bound, a trade that would spend owed USDC, close with an
    unbooked entry / an unclaimed exit / a non-latest settled day / a missing open `VaultDay`, requests in the lead
    window going to the next day, deposit while paused (withdraw still works), stock deposit into the stable vault;
  - treasury: with Authority set as perp treasury, the stable vault's hedge entry pays no fee and fee shares count in
    NAV (the earlier layout; since 2026-12-04 the platform is the treasury and the listed vaults are fee-free).
- Built as above: `cargo test -p sharepot-vault --offline --lib` (engine + seeded fuzz), `scripts/test-vault-local.sh`
  (native vault + perp, then the validator run; `SKIP_NATIVE=1` for the validator only), and for the perp changes
  `scripts/test-perp-local.sh` (adds the in-place upgrade + `migrate_pool` run on a second validator).

## Out of scope here

Keeper strategy, desk bot, site, devnet deployment (next phase). No upgrade of the perp program. Base (Solidity) port
comes after the Solana build ships.

## Perp program changes (2026-12-03, same branch)

"While the vault is deciding its entry, no user money may go in or out of the perp pool":

- `Pool` gets two fields **appended at the end** (after `vault_bump`): `user_lead_secs: i64` and
  `vaults: [Pubkey; 2]` (privileged requesters, `Pubkey::default()` = empty). Account size grows by 72 bytes.
- `migrate_pool()` (admin of the stored pool): reads an old-size Pool (owner = the perp program, Pool
  discriminator), checks the signer is its admin, tops up rent (admin pays), grows the account in place and zeroes
  the new fields. A pool of the current size is refused with `AlreadyMigrated`. `init_pool` creates the new size.
  Until a pool is migrated, the upgraded program cannot read it (every instruction fails to deserialize it).
- `configure`: `UserLead(i64)` (0..=3600) and `Vaults([Pubkey; 2])` (not the same key twice), admin only.
- `request_deposit`, `cancel_deposit`, `request_redeem`: a signer that is not one of the non-default `vaults`
  must request before `day.cutoff − user_lead_secs` (`UserWindowClosed`; refused, never moved to the next day). The
  vaults keep the old rule (until the cutoff). `user_lead_secs = 0` is the old behaviour.
- New errors, appended: `UserWindowClosed`, `AlreadyMigrated`. New event `PoolMigrated`.

## Deviations from the first version of this spec (and why)

1. **Exits claimed outside the vault** (a way to steal): the perp's `claim` is permissionless and pays *any* token
   account owned by the position owner. Anyone could claim the vault's filled exit into a second token account of
   the Authority right before `close_day`: the exit leaves the position, the tokens are not in `stock_account`, and
   the close prices deposits (cheap shares for the attacker) and withdrawals against a NAV short by the exit; nothing
   could ever move the tokens back. Fix: the vault mirrors its exits (`pexits`) and keeps `stock_ledger`;
   `close_day` and the keeper's perp actions refuse while the mirror and the position disagree; `perp_claim` (the
   vault's own claim path), `sweep` and `resolve_exit` (all permissionless) restore the books. A gift into
   `stock_account` can stand in for a stranded exit in `resolve_exit`, but it costs the giver at least the
   understatement (and the stranded tokens can still be swept in later), so it is no way to dilute anyone.
2. **Claims never use pending deposits' USDC** (`usdc_balance >= pending_usdc + owed`). Otherwise, when the vault's
   own assets fall below what it owes (owed USDC is fixed at the close, its backing is market assets until the
   keeper sells), the first claimers are paid with the money of members whose deposits are not priced yet.
   Cost: a claim can wait until the next close when the keeper has netted it against pending deposits.
3. **Insolvent also with no shares outstanding** (a way to steal): with `total_shares == 0` the first version priced
   new deposits at `INITIAL_SHARES` whatever the NAV, so a negative NAV (owed > assets) was silently filled by the
   new depositors. Now `nav < 0` always freezes pricing (admin tops up). Plus a share-price floor
   (`MAX_SHARES_PER_UNIT`) and the `MAX_USD` deposit ceiling so share counts and sums never overflow (an overflow
   in `close_day` would lock every pending request for good).
4. **Rounding never pays the person being paid**: NAV is computed rounded down for exits and rounded up for entries
   (`nav`, `nav_hi`); trade bounds are rounded in the vault's favour.
5. **Only the perp pool's admin can create a vault** (otherwise anyone could squat the one PDA per pool and kind
   with their own keeper and desk).
6. **Fee shares count only for a hedge-tier vault** (they are hedge-tier shares; the stock vault's tier is Long 2x).
7. **`lead_secs` dropped** in favour of the pool's `user_lead_secs` (one source of truth, product request).
8. `claim` may be triggered by anyone (it only ever pays the member's own USDC account, like the perp's claim).
9. **NAV reads the vault's books, not raw balances; a virtual holder; no deposit for (almost) no shares** (audit F-A,
   high): with NAV = token balances, no virtual shares and no "0 shares" check, the only holder could withdraw down to
   one share, then send USDC straight to `usdc_account` in the same transaction as the permissionless close_day: the
   next depositor's $10,000 minted 0 shares (audit_01; $6,000 sent stole $2,000, audit_01b). Now a `usdc_ledger`
   joins `stock_ledger`; NAV, claims and trades read `min(ledger, balance)`; gifts are dust (the keeper cannot launder
   them in either: only explained stock may leave, `ledger_out` refuses more). Pricing has a virtual holder
   (ERC-4626 style, VS = 1e6 shares / VA = 1 raw USDC, used both ways: members never gain at each other's expense,
   the holder keeps ≤ (share price / initial − 1) raw units). A day whose deposits would get < 1 share per USDC is
   refused (`ZeroShares`); with the virtual holder that needs ≈ $1M of real value given to a vault of almost no
   shares (perp fees or funding are the only routes left), so nobody can use it to block close_day. Chosen over dead
   shares (which need a seed deposit at init). The admin's way out of `Insolvent` is now `top_up` (a raw transfer no
   longer counts). An empty vault (`total_shares == 0`) still prices at INITIAL_SHARES as before.
10. **perp_claim checks the exit is there and its tokens arrived** (audit F-E): the perp's `claim` returns Ok with 0
    tokens when the exit is gone but it booked a filled entry; the vault then dropped the record and close_day priced
    at a NAV missing the exit (claimed by an outsider into another Authority account). Now the exit must be in the
    position before the CPI and exactly its tokens must arrive.
11. **`sync_member` is silent when there is nothing to book** (audit I12/F020: free event spam on anyone's activity).
12. **Own assets only back trades and entries** (audit F-B, high): the 1x guard and the buy check counted members'
    unpriced deposits as the vault's (keeper alone: 6x on a 5 % fall, audit_06). Now `own_usdc` / `own_stock`.
    Consequence for the keeper: a deposit is traded/entered only after the close that prices it (the stable vault
    hedges new deposits one close later than before; the stock vault's close-time rebalancing is unchanged).
13. **`perp_cancel` is the admin's** (audit F-D): each cancel keeps the perp's entry fee for the treasury, so the
    keeper alone looping enter + cancel moved 86.5 % of the stock vault's stock to the treasury in 2 000 cycles.
14. **Turnover cap on desk trades** (audit ②, high): keeper + desk (one VPS) could round-trip at ±3 % without limit
    (60 trips drained 97 %). Now at most ≈ trade_bound × (last NAV × turnover_bps + priced flows) per perp day.
    Sales that only raise USDC owed to members are exempt (found by the fuzz: when every member has left,
    last NAV ≈ 0 and the stock that pays them must still be sellable).
15. **The stable vault buys only into its hedge** (`hedge_buy`; `trade(buy)` refused): it is 0x by construction.
16. **A skipped perp day does not freeze the keeper's next gap** (audit ④ and the reliability report's item 3): only open days a
    settled perp day has filled block the perp actions. A day whose settlement is late is not "priceable" either: if
    the keeper acts in the next gap, that day is priced together with the next close (as a skipped day is).
17. **No stock deposits before the pool's first close** (audit ⑥): stock had no value for the $1 minimum and cap.

Fix review (second audit round, 2026-12-03, `fix-review/security.md`, `fix-review/reliability.md`):

18. **The cap's base is the vault's value at trade time** (FR-2, R-8, R-11): with `last_nav` (moved only by
    close_day, i.e. by member flows) keeper + desk could take ~3 % of the *original* NAV every perp day — a linear
    drain to 0 in ~7 weeks. Now `nav_now` (books + perp position at the last close) and a default of 2 500 bps: one
    perp day loses at most bound / (1 − bound) ≈ 3.09 % of its allowance, i.e. ≤ 0.78 % of what is left once the
    deposit allowance is used (the first day after $10,000 of deposits: ≤ 3.9 %); 10 days of round trips leave 90 %
    (test r2_fr2_drain_bound_per_day_and_over_ten_days). `turnover_left(v, pool)` remains as a client estimate at
    `last_nav`; the program uses `turnover_room(v, pool, nav_now)`.
19. **The flow allowance counts priced deposits only, is carried until used, and is capped at the NAV after each
    close** (R-7, R-11): a skip right after a close used to strand that close's allowance (with a cap below 50 % the
    stock vault could not buy the half of a big deposit for days); withdrawals no longer add to it (they are paid by
    exempt sales; counting them let a leaked keeper with capital pump the allowance by depositing and withdrawing).
    The cap at the NAV alone did not stop a deposit that leaves again from leaving its allowance behind (up to the
    NAV): since round 3 the withdrawals of a close take it back (24).
20. **A sale paying what is owed may round up by one stock unit** (R-4): when every member had left and the stock had
    risen a little, the sale covering the debt to the last raw unit exceeded the exemption by a few raw units and
    the cap (0 for an empty vault) refused it: the last claimer was stuck for $0.000003. The keeper should round such
    sales up.
21. **Sells are own stock only** (R-10): `trade(sell)` could sell members' unpriced stock deposits.
22. **The stable vault's hedge needs the desk to come apart, and the desk alone can sell its loose stock** (FR-3):
    the keeper alone could exit the whole hedge and leave the claimed stock unsold (the 0x vault long the stock). Now
    the stable vault's `perp_exit` is co-signed by the desk (or done by the admin), and `desk_sell` lets the desk take
    loose stock without the keeper (within the turnover cap: at the default a whole hedge's worth of stock takes up
    to four perp days unless it pays withdrawals — the strategy should exit and sell in steps, or the admin raises
    the stable vault's turnover).
23. **Only days close_day can price right now block the keeper** (FR-1): a day settled but not closed before the next
    day was skipped kept the following gap blocked (close_day returned NotLatestClose and nothing cleared it).

Known and accepted for devnet (documented, not changed):

- **An empty stable vault hands what accumulated in it to the next depositor.** With `total_shares == 0` a deposit is
  priced at INITIAL_SHARES whatever the NAV, so fee shares the treasury vault keeps collecting while nobody is in it
  (and any rounding surplus) go to whoever deposits next. The platform keeps a seed deposit in both vaults on devnet,
  so `total_shares` never reaches 0; before mainnet either keep the seed or price an empty vault with the virtual
  holder too.
- **An exempt sale may still be done at the bottom of the price bound** (FR-4 / F034): a withdrawal priced at the
  close is paid by stock sold later, up to 3 % below the last close by a leaked keeper + desk; one-way and bounded by
  the withdrawals. Redesign (pay withdrawals from the assets as they are, not a fixed USDC amount) before mainnet.

Third audit round (2026-12-03, `fix-review/round3.md`):

24. **The flow allowance is net of the close's withdrawals** (R3-1): `flow_left = min(max(flow_left + Σ dep_usd −
    Σ usdc_out, 0), NAV after the close)`, carried across perp days and skips until used. Before, a deposit added
    its amount and its withdrawal took nothing back, so a deposit/withdraw cycle by the attacker refilled the
    allowance to the NAV every other day; draining only while the cycling money was pending (not at risk) left the
    other members 82.6 % after 10 perp days. Now 93.4 % (test r3_a_deposit_withdraw_cycle_does_not_refill_the_allowance).
    What remains by design: a priced deposit X adds X of allowance while it is in the vault (it needs trading), so a
    leaked keeper + desk can lose up to bound / (1 − bound) of it that day, borne pro rata by everyone in the vault,
    the depositor included; an attacker cycling his own money through that loses his share and takes the rest from
    the others (r3_draining_while_the_cycling_money_is_in_costs_the_attacker_too: alice 83.1 % after 10 days with an
    attacker as big as the vault depositing every other day). Capping the allowance at a fraction of the existing
    members' NAV would bound that too, at the cost of trading big deposits over several days.

Live fix (2026-12-03, found by the Base port's invariant run):

25. **Members' pending stock is netted against the vault's stock in tokens before the one conversion** (close_day and
    the turnover base `nav_now`): converting the vault's stock down and the pending stock up, separately, made a
    vault whose only stock is members' pending deposits worth −1 raw USDC unit whenever that stock is not a whole
    number of raw units (1 SPYx at the devnet value 74457375330 is 744,573,753.3) → `Insolvent` at its first close,
    or at the first close after everyone left, with every pending request stuck until a top-up. Now
    `nav = usdc_held + usd(stock_held + pos_tokens − pending_stock, down) − owed − pending_usdc` and `nav_hi` the same
    rounded up; a token shortfall (more pending than held, only after an issuer took stock out) is a liability
    converted up for `nav`, down for `nav_hi`. `nav` moves up and `nav_hi` down by at most one raw unit against the
    old formula, both still on the safe side of the exact NAV. The deposit cap's estimate of pending stock and the
    1x guard (own stock in tokens) have no such off-by-one (the cap only compares, the guard nets in tokens already).
    Tests: live_a_vault_holding_only_pending_stock_prices_at_its_first_close, live_everyone_left_then_a_stock_only_deposit,
    live_more_pending_stock_than_held_is_a_liability_in_tokens (the same fix as the Base port's M32).

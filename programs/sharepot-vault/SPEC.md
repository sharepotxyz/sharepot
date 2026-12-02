# SharePot Vaults on Solana — program spec (sharepot-vault)

Status: implemented 2026-12-03 (`programs/sharepot-vault`); this text is updated to what was built — every change
from the first version is listed, with its reason, under "Deviations" at the end. Program id `6ijx8wEhvUx9DymkaWMe77DH9o4UjDpeQD2RWymL9MGd`
(keypair `/root/stocklana/secrets/sharepot-vault-program.json`, never print it).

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
  - `value_scale: u64` — the perp `Day.value` is "close × issuer multiplier" in fixed point; USD per whole stock token
    = value / value_scale (SPY pools: 1e8; devnet value 74457375330 = $744.57)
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
- `claim()` — anyone may trigger it; books priced pending items; pays all of `member.owed_usdc`, only to a USDC
  account owned by the member, if the vault's USDC balance covers it **net of pending deposits**
  (`usdc_balance >= pending_usdc + owed`, else `NotYetLiquid`, nothing paid); `vault.owed_usdc -= paid`.
- `sync_member()` — anyone; books priced pending items only (for clients).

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
  - `assets = usdc_balance + usd(stock_balance + pos_tokens) − owed_usdc`
  - `nav = assets − (pending_usdc + usd(pending_stock))` — value of the current `total_shares`; computed twice from
    the same balances: `nav` with assets rounded down and pending rounded up, `nav_hi` the other way round
  - `Insolvent` (nothing changes) if `nav < 0`, **also when `total_shares == 0`**, or if `total_shares > 0` and
    (`nav == 0` or `total_shares / nav > MAX_SHARES_PER_UNIT = 1e18`, a share price 1e12 below the start). The
    admin's way out is a USDC top-up into `usdc_account`.
  - per closed day: `dep_usd_d = dep_usdc + usd(dep_stock)` (down);
    `shares_out_d = total_shares == 0 ? dep_usd_d × INITIAL_SHARES : dep_usd_d × total_shares / nav_hi`;
    `usdc_out_d = red_shares_d × nav / total_shares` (0 if none) — all from the same pre-flow NAV/`total_shares`
  - then `total_shares += Σ shares_out − Σ red`, `queued_shares −= Σ red`, `owed_usdc += Σ usdc_out`,
    `pending_* −= Σ dep_*`, store the results in each `VaultDay`, drop them from `open_days`, set `last_*`.
  - `INITIAL_SHARES = 1_000_000` shares per USDC raw unit.

Keeper (signer == `vault.keeper` or `vault.admin`):

Common precondition for the three perp actions: the vault's exit mirror equals the position's exits
(`ExitClaimedElsewhere` otherwise), and with `cur` = the perp `Day` the CPI goes into, there is no open vault
day `< cur.day` (every earlier day has been priced by `close_day` before the vault changes its position; otherwise an
entry for `cur` would still be unbooked when the earlier day is closed, and that close would be blocked). The vault's
perp position is created beforehand with the perp's permissionless `credit` (payer = keeper), so Authority never pays.
After each CPI the exit mirror is copied from the position. The pool's admin registers both vault Authorities in
the perp's `vaults` so that these requests are taken in the gap before the cutoff.

- `perp_enter(amount: u64)` — CPI perp `request_deposit(vault.tier, amount)` from `stock_account`, Authority signs.
  **Stock vault 1x guard**: with `V = pool.last_value`, after the entry
  `usd(booked_pos_tokens + Σ unbooked entry deps in the position + amount) ≤ (usdc_balance − owed_usdc) × (1 + slack)`.
  (Long 2x adds 1x per token on top of holding it; holding X in Long 2x and X in USDC is exactly 1x.) Stable vault:
  no exposure guard (entering the hedge only lowers its exposure).
- `perp_exit(shares: u128)` — CPI perp `request_redeem(vault.tier, shares)`.
- `perp_cancel(amount: u64)` — CPI perp `cancel_deposit(vault.tier, amount)`; refund lands in `stock_account`.

Anyone:

- `perp_claim(day_no)` — CPI perp `claim(day_no)` for the vault's position with `owner_token = stock_account`;
  the tokens that arrived go into `stock_ledger` and the exit leaves the mirror. (The keeper's way to claim.)
- `resolve_exit(day_no)` — for an exit in the mirror that is no longer in the position (someone called the perp's
  permissionless `claim` directly, into `stock_account` or into another token account of the Authority): with the
  settled day `s` that filled it, `tokens` = the perp's own formula; requires
  `stock_balance − min(stock_ledger, stock_balance) ≥ tokens` (the tokens are in `stock_account` beyond what the
  vault can explain, else `NotArrived`); then `stock_ledger += tokens` and the exit leaves the mirror.
- `sweep()` — moves the whole balance of another token account owned by the Authority (USDC or stock mint) into
  the vault's own account of that mint. Never anywhere else.
- `trade(buy_stock: bool, amount_in: u64, amount_out: u64)` — signers keeper **and** `vault.desk`. Buy: vault pays
  `amount_in` USDC to the desk's USDC account, desk pays `amount_out` stock into `stock_account`; require
  `usdc_balance − amount_in ≥ owed_usdc` and price paid `≤ last_value × (1 + bound)`
  (`amount_in ≤ floor(usd_down(got) × (1 + bound))`). Sell: vault pays `amount_in` stock, receives `amount_out` USDC;
  require `got ≥ ceil(usd_up(amount_in) × (1 − bound))`. Use what actually arrived. `pool.last_value != 0`.

Admin:

- `init_vault(kind, tier, value_scale, keeper, desk)` — signer must be the perp pool's admin; checks: stable →
  `tier == pool.hedge_tier`; stock → `tiers[tier].is_long && tiers[tier].c == 1`; stock mint == `pool.mint`; USDC
  mint ≠ stock mint, no active transfer hook; decimals ≤ 18; `value_scale × 10^stock_dec ≥ 10^usdc_dec`; keeper and
  desk set; creates Vault + both token accounts.
- `configure(change)` — keeper, desk, admin, paused, cap_usd, trade_bound_bps (≤ 1000), exposure_slack_bps (≤ 2000).
  Emits an event.

Deposits also stop at a hard ceiling `MAX_USD = 1e18` USDC raw units on `last_nav + pending + this`, cap or not.

Making the stable vault the pool's treasury (fee-free entries/exits, collects every fee as hedge shares) is a perp
`configure(Treasury(authority))` by the perp admin — no change to the perp program. Its fee-free bucket rule ("requests
of one day must all be fee-paying or all the treasury's") is automatic since the Authority always is or isn't treasury.

## Invariants the tests must hold

1. Nothing leaves the vault except: member claims (to the member, ≤ owed), perp deposits (into the perp vault, for
   the vault's own position), desk trades at a bounded price. Every other path refuses.
2. `owed_usdc` is never spent by a trade; `Σ member owed + Σ unbooked priced red ≤ vault.owed_usdc`.
3. Shares: `Σ member.shares + Σ unbooked minted + queued_shares ≤ total_shares` (rounding dust only stays in).
4. Pricing only at a settled close later than the request's vault window (never at a value known when requesting).
5. Stock vault never exceeds 1x + slack through `perp_enter`.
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
    NAV.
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

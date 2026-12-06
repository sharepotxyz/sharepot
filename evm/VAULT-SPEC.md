# SharePot Vaults on Base — contract spec (evm/)

Status: built 2026-12-03 on branch `base-vault`; hardened the same day after the pre-launch audit of the Base vaults
(`/root/ops/audit/sharepot-base/20261203-1241`, §9: every finding, its fix and its test) and after the second-round
review of those fixes (`…/fix-review`, §9b). This is the Base (EVM, Solidity/Foundry) port of the Solana vaults: read
`programs/sharepot-vault/SPEC.md` first — its design, its invariants and its "Deviations" 1–24 (three audits,
`/root/ops/audit/sharepot-solana/20261202-2137`) all carry over unless this file says otherwise. Every attack found
in those audits is ported as a test that fails on the naive version and passes here (`test/VaultAttacks.t.sol`,
mutation groups N01–N16 below).

| File | What |
|---|---|
| `src/SharePotPerp.sol` | the pool, **version 3** (§9d: the listed vaults fee-free; 2: user lead + vault list), two-step admin, reschedule never later, days ≥ 6 h apart (§1) |
| `src/VaultMath.sol` | 512-bit mulDiv, share pricing with the virtual holder, price bounds; every error of the vaults |
| `src/VaultBase.sol` | what both vaults share: members, closes, books, turnover cap, EIP-712 keeper authorizations, the close guard |
| `src/VaultPools.sol` | **external library** both vaults link: reading a pool (the calendar's binary search), the exit record, bringing exits home, the close guard (its check and its reference); the file-level structs `PerpExit`, `Guard` |
| `src/StockVault.sol` | one per pool: USDC and/or the stock, ≤ 1x, the pool's Long 2x tier |
| `src/StableVault.sol` | ONE for all pools: USDC, 0x, the pools' hedge tiers, every pool's treasury |
| `script/DeployVaults.s.sol` | Base Sepolia: 3 new v2 pools on the existing mock stocks, mock USDC, the vaults, roles (not run) |
| `abi/{SharePotPerp,StockVault,StableVault,VaultPools}.json` | `forge inspect … abi`; the vault ABIs also list the errors the linked library raises (`ClaimMismatch`, `ExitClaimedElsewhere`, `ExitUnclaimed`, `NotArrived`, `NotSettled`, `TooManyExits`, `UnknownExit`): they revert out of the vault's calls; and its event `GuardRef`, emitted from the vault's address |
| `foundry.toml` | default profile **via-IR** (what deploys and what the final runs use: StableVault 23,199 B, StockVault 20,031 B, VaultPools 7,687 B, SharePotPerp 16,031 B); `dev` and `mutation` profiles build the legacy way (faster; their vaults exceed 24 KB, so they lift the test EVM's size limit) |
| `mutation/` | the mutation pass (`run.sh`) and its list (`mutations.py`) |

## 1. The pool, version 2 (`SharePotPerp.VERSION()` is 3 since §9d: the listed vaults are fee-free)

The pools are not upgradeable, so this ships as **new pool deployments**; the three live Base Sepolia pools stay as
they are (the site shows them retired: exits only).

- `userLeadSecs` (admin `setUserLead(uint64)`, ≤ `MAX_USER_LEAD_SECS` = 3600) and the vault list (admin
  `setVaults(address[])`, ≤ `MAX_VAULTS` = 4 distinct non-zero addresses; `vaults()`, `isVault(a)`).
- `requestDeposit`, `cancelDeposit`, `requestRedeem`: a sender that is not a listed vault must request before
  `cutoff − userLeadSecs` of the day the request goes into, else `UserWindowClosed` (refused, never moved to the next
  day). Listed vaults keep the version 1 rule (until the cutoff). `claim` and `credit` are unchanged (not requests).
  `userLeadSecs = 0` is version 1.
- Setters emit the existing `ConfigChanged()`. New error `UserWindowClosed()`.
- After the audit (whitebox #3, F030): `transferAdmin(a)` only proposes (`pendingAdmin()`), the proposed address
  takes over with `acceptAdmin()`; `reschedule` never moves a cutoff later than the one the day was scheduled with
  (`scheduledCutoff(day)`; earlier, and back up to it, is fine); `schedule` refuses cutoffs closer than `MIN_DAY_GAP`
  = 6 h to the previous one (a stolen operator key cannot pack the calendar with fake days).
- Nothing else changed: the 36 version 1 tests pass unchanged (`test/SharePotPerp.t.sol`), plus
  `test/SharePotPerpV2.t.sol`.

## 2. What differs from Solana, and why

| Solana | Base | Why |
|---|---|---|
| Authority PDA owns two token accounts | the vault contract holds its tokens | EVM accounts |
| `sweep` (tokens in another account of the Authority) | none | the pool's `claim(user, …)` always pays the vault's own address; there is no other account |
| `perp_claim` + `resolve_exit` | one permissionless `perpClaim`: still in the pool → the vault claims it and exactly its tokens (the pool's formula) must arrive (`ClaimMismatch`); already claimed by someone → its tokens must be in the vault beyond the books (`NotArrived`), then booked. Either way the record is dropped only with its tokens booked | same defence (Deviations 1, 10); on EVM the outsider's claim always lands in the vault, so one entry point suffices |
| close needs the position's entries credited (`EntryUnbooked`) | close needs no entry for a day the pool has not filled (`pendingEntries` day > last settled) | the pool's `sharesOf` already counts filled entries, booked or not; nobody has to credit |
| exit mirror copied from the position after each CPI | the record of day d is copied from `requests(vault, d, tier)` after each exit request; only the vault can add exits for itself | no list of exits on the EVM pool |
| fee shares wait in the pool (`fee_shares`) until credited | fee shares are minted straight into the treasury's hedge position at each settlement (the treasury is the platform's fee account, not a vault: §9d) | EVM pool; nothing to special-case |
| keeper + desk both sign | the desk sends the transaction, the keeper's EIP-712 authorization is passed in (§4) | one sender per EVM transaction |
| `configure(change)` enum | `configure(uint8 setting, uint256 value)` + two-step admin (`acceptAdmin`) | contract size; F-J of the first audit asked for a two-step admin |
| one stable vault per pool | ONE stable vault for all pools, sessions keyed by cutoff time (§3) | owner's decision |
| `trade(buy)` checks own USDC only | a stock-vault buy is also held to 1x (+ slack) after it | a buy spends the USDC that backs a Long 2x position; without it keeper + desk could buy loose stock to above 1x |
| an empty vault (`total_shares == 0`) prices at INITIAL_SHARES whatever its NAV | the virtual holder prices every close, also an empty vault (identical while the NAV is 0) | closes Solana's "known and accepted" item: what accumulates in an empty vault (fee shares, a top-up) is not handed to the next depositor (`test_emptyVaultDoesNotHandItsValueToTheNextDepositor`) |
| `nav = usdc + usd↓(stock) − usd↑(pending stock) − …` | members' pending stock is netted out **in tokens** before the conversion | **a bug in the Solana formula**: a vault whose only assets are pending stock deposits (a fresh vault, or after everyone left) is worth −1 raw unit whenever the stock's value is not a whole number of USDC raw units (e.g. the devnet SPY value 74457375330), so its first close is `Insolvent` and every pending request is stuck until a top-up. Found by the invariant run here; `test_firstCloseOfPendingStockOnly_atAnInexactValue`, mutation M32 |
| `stock_ledger` per vault | per pool in the stable vault (`poolAt(i).stockLedger`), one pool per stock token | multi-pool |
| errors `DayPriced`, `WrongAccount`, `WrongPool`, `MissingVaultDay`, `UnsupportedMint`, `WrongKind`, `WrongDay`, `NotAdmin` for init | `DayAlreadyPriced`; the account errors do not exist (no accounts are passed); `WrongKind` does not exist (two contracts) | EVM |

Everything else is the Solana rule, in the same words: members' requests and their windows, pricing at a later
official close with the virtual holder (VS = 1e6 shares, VA = 1 raw USDC) and NAV rounded both ways, `ZeroShares`,
`Insolvent` (also with no shares; the admin's `topUp` is the way out), `MAX_USD` and `MAX_SHARES_PER_UNIT`, books
(ledgers) instead of balances, own assets only, claims never use pending deposits' USDC, the 1x guard, the turnover
cap with its flow allowance net of withdrawals and capped at the NAV, the exempt part of a sale that only raises what
is owed plus one stock unit's tolerance, `EarlierDayOpen` only for days a close could price now, the admin-only
cancel, the stable vault's desk-only loose-stock sale. On top of Solana (the Base audit and its fix
review, §9, §9b): the close guard with a reference that follows the pool, open keys in a queue that never refuses a
request nor moves another key's close, the turnover day runs on settled closes ≥ 20 h apart, the keeper alone enters
a pool once a day, pools are checked when listed, the calendar is binary-searched, a removed pool's pending deposits
are paid back.

## 3. The stable vault across pools

- **Pools.** `addPool(pool, valueScale)` (admin, ≤ 10 pools, one pool per stock token, tier = `pool.hedgeTier()`).
  The pool must be version 3 (§9d) and list the stable vault in its vaults (`BadConfig` otherwise; the deploy script does it
  first): a listed vault's entries and exits are fee-free (§9d); the pool's treasury is the platform's fee account.
- **Sessions.** The pools share the NYSE calendar but have their own day numbers, so a member request belongs to a
  **session keyed by its cutoff time**: the earliest scheduled cutoff C over the listed pools with
  `C − L > now`, L = the largest `userLeadSecs` of the listed pools (`memberLead()`, `requestSession()`). `day(key)`,
  `openKeys()`, `member(a).depKey/redKey` are cutoff times for this vault (perp day numbers for a stock vault).
- **Open keys are a queue** (both vaults; reliability #1, fix review C1): every member window with a request opens its
  own key at the end of the queue (keys strictly increase; `openKeys()` oldest first). No limit, no joining: a request
  never moves another key's close (the first fix joined a full list's latest key and pushed its close, so its members
  could re-roll a close already public: +13 %). A close prices the keys ≤ its own (all at the same pre-flow NAV), at
  most `MAX_PRICE` = 32 per call (4.2 M gas); a second call prices the rest at the same close. A request whose key is
  earlier than the latest open key (a lead lowered, a pool listed) joins that later key (`RequestJoined(key,
  requestedKey)`): priced later, never earlier. The keeper alerts on `waiting()` = (sessions waiting, the listed pool
  holding them up, why: 1-4 its close is held by the guard (`CloseHeld` reasons), 5 its last processed day is not a
  settlement, 6 it is behind the others).
- **Common close.** `closeSession()` (anyone) prices every open session ≤ S once every listed pool's **last
  processed day is settled at the same cutoff S** (`commonClose()`), with every vault entry filled and every exit
  brought home in every listed pool. NAV = USDC books + Σ pools (stock books + hedge tokens) at that pool's last
  value − owed − pending. So:
  - a **late** pool (not settled yet): the session waits; the keeper may still act (the session is not priceable,
    so it does not block — `EarlierDayOpen` counts only sessions a close could price now);
  - a **skipped** day in any pool: that pool's last processed day is not a settlement, nothing is priceable; the
    session rolls into the next common close (priced later, never earlier);
  - pools that leapfrog (one settles C+1 before another settled C) wait for the next cutoff they share.
- **A pool stuck for good**: the admin's documented way out is `removePool(pool)` (one-way). The pool stops gating
  sessions and the turnover day; its assets count **zero** from then on, for everyone (written off). If it holds any
  of the vault's assets then (shares, an unfilled entry, an exit, stock), the **deposits pending at the removal are
  paid back** when their session is priced (`refundThrough()` = the latest open key then; `day(key).refunded`; the
  members are owed their USDC, `claim` pays it): they neither pay for the write-off nor buy it cheap (whitebox other-1
  bought it cheap; the first fix priced them at the pool's last value, so the write-off took a quarter of a new
  deposit: fix review C3). No new deposit joins such a session (`RecoveryPending`). While the pool is being recovered
  the vault takes **no deposits** (`RecoveryPending`, view `recoveryPending()`); withdrawals and claims work. The
  recovery is the vault's position **at the removal** (`poolAt(i).recoverShares`; entries unfilled then are counted in
  at the first `hedgeExit` after they fill, `fillPending`), its exits until brought home (`perpClaim`) and its stock
  until sold: fee shares the pool keeps paying the vault afterwards, were it the pool's treasury, are not part of it (fix review C4:
  they reopened the recovery for ever); a tier wiped out gives nothing back and ends it. No new entries into it
  (`PoolIsRemoved`); its hedge can still come apart (desk + keeper, or the admin alone), its loose stock is still sold
  by the desk within the bound of its latest trusted close, and whatever comes back is booked when it arrives. If
  nothing will ever come back, the admin `abandonPool(pool)`s it: deposits are taken again. Removing every pool
  freezes pricing (no common close): list a new pool first.
- **Turnover.** The cap is on the vault's **total** value (`navNow()`, all listed pools at their last values);
  each hedge buy and desk sale is priced against **its own pool's** last settled value. The turnover day is the latest
  *settled* cutoff of the listed pools (skips do not count), and a new day starts only at one at least 20 h after the
  one the current day started at (both vaults; whitebox other-3: a skip, or settlements of fake days, used to refill
  the daily part): it changes once per session however the pools' settlements interleave
  (`test_stableTurnoverDayResetsOncePerSession`, `test_aSkipDoesNotRefillTheTurnover`).

## 3b. The close guard (whitebox #1, F006; fix review C2, C5-C7, FR-C1-C6)

The vaults turn a pool's settled close into USDC paid out, so a fake close (a stolen operator key within its ±50 %
cap and a guardian that does not reject within the dispute window; or the admin with any value and a window of 0)
used to become real money leaving (the audit's PoC: $1,000 paid $1,250). Each vault refuses to price — and to trade,
and to size an entry — at a pool's last settled close while it is held (`CloseHeld(pool, reason, value, until)`):

1. **too soon**: its proposal is younger than `minDisputeSecs` (1 h, configurable 1 h … 1 day, never below 1 h): an
   admin's instant settlement is not used at once;
2. **moved**: more than `maxMoveBps` (2 500 = 25 %, configurable 1 … 10 000) from the **reference**, not acknowledged
   by the admin (`ackClose`), and less than `closeDelaySecs` (24 h, configurable 1 h … 7 days) after its proposal: a
   guardian or a human has a day to look; after that it is used (a real big move does not freeze the vault);
3. **rejected**: the admin or the pool's guardian called `rejectClose`: never used; the open keys wait for the pool's
   next close (always fair: later). `ackClose` lifts a rejection (of that close only); the guardian cannot reject a
   close the admin acknowledged (fix review C7: only the admin may overturn his own ack, which withdraws it);
4. **window**: the pool's dispute window is now below `minDisputeSecs`: `until` = 0 (it does not end by itself);
   raising the window releases it, and so does the admin's `ackClose` of that close (fix review FR-K4: it used to be
   "too soon" for ever, with a past `until`, and the ack could not release it).

**The reference follows the pool** (fix review FR-C1, FR-C2, C5, FR-C4): it is the newest **trusted** close before the
one checked — trusted = settled and acknowledged by the admin, or at least `closeDelaySecs` old under a dispute window
≥ the floor and **after the latest rejected day** (a close is never the reference before it has been public and
vetoable for a day). `guard(pool).rejected` is the latest rejected day and a rejection covers every day up to it
(rejections are only ever of the last settled close, so they only grow): rejecting the next fake close never makes the
one rejected before it trusted (fix review round 3, R3-1: a single "rejected day" slot did, and the third fake close in
a row was traded at as it settled). It is
found in two ways: the pool's previous settled close (looking back over at most 8 skipped days) if it is trusted and
newer than the stored reference, else the stored one (`guard(pool).ref` / `.refDay`). The stored reference is updated
by every check that uses a close (closes, trades), by the admin's ack (the acknowledged close becomes it at once: an
ack given after a gap carries to the close that will actually be priced), when a pool is listed or a vault takes its
first deposit (the pool's last settled value, if it has none), and by **`syncGuard()` / `syncGuard(pool)`** — anyone,
the keeper each run — which makes it the newest trusted close whatever the latest close's hold (event `GuardRef(pool,
day, value)`). So a quiet vault (no requests priced for weeks) compares against yesterday's close, not the last price
it acted on (it used to hold every gap's trades after a 25 % drift), a real ≥ 25 % move that persists is priced at the
next close once released (it used to be held again against the old reference every weekday while other pools hedged),
and a removed pool's recovered stock sells against its fresh close (still within the trade bound).

What the guard does **not** stop: a stolen operator key walking the price ≤ `maxMoveBps` per day, each step becoming
the reference only after a day of public veto (a fake −24 % is used within the bound at once; the next fake −24 % is
measured from it once it is a day old). The defences stay the pool's guardian (6 h window), the vault-level
`rejectClose` (also of a close the operator skipped past: the admin and the guardian act on the **last settled** close
— the one trades use — not the last processed day, so a skip no longer shields a fake close: fix review C2, FR-C5),
the trade bound and the turnover cap. A rejection of the close that already is the stored reference (acknowledged, or
rejected more than a day late) gives the reference back to the one before it (`guard(pool).prevRef` / `.prevRefDay`,
event `GuardRef`; fix review round 3, R3-2); a first reference with none before it (the pool's value at its listing or
the vault's first deposit) stays.

A held close is not "priceable": it does not block the keeper's perp actions (`EarlierDayOpen`); trades and the 1x
guard in that pool refuse (they would use the held value). `CloseAcked(pool, day, value)` / `CloseRejected(pool, day,
value)` are the events; a held close shows as the revert reason of `closeDay` / `closeSession` (simulate it) and in
the stable vault's `waiting()`. A reverted call cannot emit an event, and a non-reverting "held" outcome would let
anyone spam events, so the keeper reads the state.

## 4. Keeper, desk, admin: the EIP-712 co-signing

The desk is a second key (and should be a second host). "Keeper and desk both sign" becomes: **the desk sends the
transaction** (`msg.sender == desk`, else `NotDesk`) and passes the **keeper's EIP-712 signature** of exactly these
parameters. The signature may also be the admin's (the admin may do anything the keeper does). Each `nonce` works
once (unordered nonces: any 256-bit value, `authUsed(nonce)`); `deadline` is a unix time (`AuthExpired` after it);
the keeper or the admin can burn an unused nonce (`cancelAuth(nonce)`, event `AuthCancelled`). Signatures are 65
bytes `r ‖ s ‖ v`, low-s only (malleable or malformed → `BadSignature`).

Domain: `EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)` with name
`"SharePot StockVault"` or `"SharePot StableVault"`, version `"1"`, the chain id and the vault's address
(`domainSeparator()`). Types (also public constants on the vaults):

```
Trade(bool buyStock,uint256 amountIn,uint256 amountOut,uint256 nonce,uint256 deadline)        StockVault.TRADE_TYPEHASH
HedgeBuy(address pool,uint256 usdcIn,uint256 stockOut,uint256 nonce,uint256 deadline)         StableVault.HEDGE_BUY_TYPEHASH
HedgeExit(address pool,uint256 shares,uint256 nonce,uint256 deadline)                         StableVault.HEDGE_EXIT_TYPEHASH
```

digest = `keccak256("\x19\x01" ‖ domainSeparator ‖ keccak256(abi.encode(TYPEHASH, fields…)))`.

| Action | Solana signers | Base |
|---|---|---|
| stock vault desk trade | keeper (or admin) + desk | `trade` from the desk + `Trade` authorization |
| stable hedge buy (buy + enter the hedge) | keeper (or admin) + desk | `hedgeBuy` from the desk + `HedgeBuy` authorization |
| stable hedge exit | keeper + desk, or the admin alone | `hedgeExit` from the desk + `HedgeExit` authorization, or from the admin (no authorization) |
| stable loose-stock sale | desk alone | `deskSell` from the desk |
| stock vault perp enter / exit | keeper (or admin) | `perpEnter` / `perpExit` from the keeper or admin; the keeper alone enters at most once per perp day (`OncePerDay`: every entry costs the pool's fee; whitebox other-5); exits are not limited (a first exit too small for the withdrawals must not wait a day: fix review FR-C8) |
| stable perp enter (loose stock back into the hedge) | keeper (or admin) | `perpEnter(pool, amount)` from the keeper or admin; the keeper once per perp day per pool |
| ack / reject a close | — | `ackClose` admin; `rejectClose` admin or the pool's guardian (not of a close the admin acknowledged) |
| sync the guard's reference | — | `syncGuard()` / `syncGuard(pool)`: anyone (the keeper each run) |
| perp cancel | admin | `perpCancel` from the admin |
| top-up, settings, pools | admin | `topUp`, `configure`, `addPool`, `removePool` from the admin |
| close, perp claim, member claim, sync | anyone | `closeDay` / `closeSession`, `perpClaim`, `claim(member)`, `syncMember(member)` |

The keeper cannot move the vault's money through the desk alone (it never sends `trade`/`hedgeBuy`), cannot take the
hedge apart alone, cannot cancel; the desk alone can only sell the stable vault's loose stock at no less than the
last close − bound within the cap. Both leaked: the turnover cap and the price bound limit the drain as on Solana
(`test_r2_fr2_*`, `test_r3_*`, invariant `drainBound`). keeper ≠ desk is enforced (constructor, `configure`).

## 5. External interface (the keeper and the site are written against this)

Amounts are raw token units (USDC 6 decimals; the mock stocks 8). Values are the pool's (`close × multiplier`, 8
decimals: `valueScale` = 1e8). Shares are raw (an empty vault mints 1e6 per raw USDC). Keys: perp day number
(StockVault) or session cutoff time (StableVault).

### Both vaults (`VaultBase`)

| Function | Who | Notes |
|---|---|---|
| `deposit(uint256 usdcAmount, uint256 stockAmount) returns (uint256 key)` | anyone (needs ERC-20 approvals) | not paused; ≥ $1 (stock at the last close); cap and MAX_USD on lastNav + pending + this; one pending deposit per member (a priced one is booked first, else `PendingOtherDay`); StableVault: `stockAmount` must be 0 (`StockIntoStable`); StockVault: stock needs a first close (`NoPrice`) |
| `withdraw(uint256 shares) returns (uint256 key)` | member | also while paused; one pending withdrawal per member |
| `claim(address member) returns (uint256 usdc)` | anyone | books, pays all owed to `member` only; `NotYetLiquid` while books < pending + owed |
| `syncMember(address member)` | anyone | books priced requests; silent when nothing to book |
| `topUp(uint256 amount)` | admin | pulls from the admin, booked as the vault's own |
| `configure(uint8 setting, uint256 value)` | admin | 0 keeper, 1 desk (address as uint256; non-zero, keeper ≠ desk), 2 propose admin, 4 paused (0/1), 5 capUsd, 6 tradeBoundBps ≤ 1000, 7 exposureSlackBps ≤ 2000, 8 turnoverBps ≤ 20000, **9 maxMoveBps 1…10000, 10 closeDelaySecs 3600…604800, 11 minDisputeSecs 3600…86400** |
| `acceptAdmin()` | the proposed admin | |
| `cancelAuth(uint256 nonce)` | keeper or admin | |
| views | | `admin() keeper() desk() pendingAdmin() paused() capUsd() tradeBoundBps() exposureSlackBps() turnoverBps() maxMoveBps() closeDelaySecs() minDisputeSecs() usdc() usdcDecimals() totalShares() queuedShares() pendingUsdc() pendingStock() owedUsdc() usdcLedger() lastNav() lastPricedKey() flowLeft() turnoverKey() turnoverUsed() refundThrough() authUsed(nonce) member(a) day(key) guard(pool) openKeys() usdcHeld() ownUsdc() navNow() turnoverRoom() domainSeparator()` |

`member(a)` = `Member{shares, depKey, depUsdc, depStock, redKey, redShares, owedUsdc}` (the pending fields are as
of the last booking: call `syncMember` or compute with `day(key)`); `day(key)` = `Day{depUsdc, depStock, redShares,
priced, value, depUsd, sharesOut, usdcOut, nav, navHi, totalShares, pricedAt, refunded}` (`refunded`: the key's
deposits paid back instead of priced, StableVault §3; its members are owed their `depUsdc`); `guard(pool)` =
`Guard{ref, refDay, acked, rejected, enterDay, prevRef, prevRefDay}` (§3b). Booking: a refunded key owes the deposit back; otherwise shares
+= (depUsdc + usd(depStock, value)) × sharesOut / depUsd; owed += redShares × usdcOut / redShares(day) (rounded down).
`openKeys()` lists the queue oldest first; `refundThrough()` is 0 on a stock vault.

### StockVault

`constructor(SharePotPerp pool, IERC20 usdc, uint8 tier, uint256 valueScale, address admin, address keeper, address desk)`
(the pool must be version 3 and **already list the vault's address** in its vaults — compute it before creating
it, as the deploy script does; tier must be long with c = 1).

| Function | Who | Notes |
|---|---|---|
| `closeDay()` | anyone | the pool's last processed day is settled and not held (`CloseHeld`); no vault entry for a later day; no exit outstanding; prices ≤ 32 open days (call again for the rest) |
| `ackClose()` | admin | use the pool's last settled close whatever its move or the pool's window; it becomes the reference |
| `rejectClose()` | admin or the pool's guardian | never use the pool's last settled close (skips after it or not) |
| `syncGuard()` | anyone | the reference becomes the pool's newest trusted close (§3b) |
| `perpClaim(uint256 day)` | anyone | brings the exit of `day` home (claims it, or books one claimed by someone) |
| `perpEnter(uint256 amount)` | keeper/admin | own stock only; ≤ 1x after it; exits in sync; no priceable earlier day open; keeper once per perp day |
| `perpExit(uint256 shares)` | keeper/admin | exits in sync; no priceable earlier day open (no daily limit); recorded in `exits()` |
| `perpCancel(uint256 amount)` | admin | 0 = all of the current day's entry |
| `trade(bool buyStock, uint256 amountIn, uint256 amountOut, uint256 nonce, uint256 deadline, bytes keeperSig)` | desk + `Trade` | buy: vault pays `amountIn` USDC, desk delivers `amountOut` stock (desk approves the vault); sell: the reverse. Own assets only, bound, cap, ≤ 1x after a buy |
| views | | `perp() stock() tier() valueScale() stockLedger() stockHeld() ownStock() position() exits() usdOf(x, value, up) requestDay() TRADE_TYPEHASH()` |

### StableVault

`constructor(IERC20 usdc, address admin, address keeper, address desk)`.

| Function | Who | Notes |
|---|---|---|
| `addPool(SharePotPerp pool, uint256 valueScale)` / `removePool(address pool)` / `abandonPool(address pool)` | admin | §3 (`addPool` records the pool's last settled value as its first reference) |
| `ackClose(address pool)` | admin | §3b |
| `rejectClose(address pool)` | admin or that pool's guardian | §3b |
| `syncGuard(address pool)` | anyone | §3b; any listed pool, a removed one too (`UnknownPool` otherwise) |
| `closeSession()` | anyone | §3; every listed pool's close not held |
| `perpClaim(address pool, uint256 day)` | anyone | as the stock vault's, per pool |
| `hedgeBuy(address pool, uint256 usdcIn, uint256 stockOut, uint256 nonce, uint256 deadline, bytes keeperSig)` | desk + `HedgeBuy` | own USDC, ≤ that pool's last close + bound, cap on the total; exactly what arrived enters the hedge for the current day |
| `hedgeExit(address pool, uint256 shares, uint256 nonce, uint256 deadline, bytes keeperSig)` | desk + `HedgeExit`, or admin (any nonce/deadline/sig) | recorded in `exits(pool)`; on a removed pool it counts toward `recoverShares` |
| `deskSell(address pool, uint256 amountIn, uint256 amountOut)` | desk | the vault's loose stock of `pool` (≤ `stockHeld(pool)`) for ≥ last close − bound; cap (exempt when it pays what is owed) |
| `perpEnter(address pool, uint256 amount)` | keeper/admin | loose stock back into the hedge; keeper once per perp day per pool |
| `perpCancel(address pool, uint256 amount)` | admin | |
| views | | `poolCount() poolAt(i)` → `PoolInfo{perp, stock, tier, removed, abandoned, valueScale, den, stockLedger, cursor, recoverShares, fillPending}`, `exits(pool) position(pool) stockHeld(pool) commonClose() requestSession() memberLead() waiting()` → `(uint256 sessions, address pool, uint8 why)` (why: 1-4 `CloseHeld` reasons, 5 not settled, 6 behind), `recoveryPending()`, `HEDGE_BUY_TYPEHASH() HEDGE_EXIT_TYPEHASH()` |

`position(pool)` / `position()` = `Pos{tokLo, tokHi, unfilled}`: the vault's tokens in its tier at the current tier
state (rounded down/up) and its entries no settlement has filled yet. `exits()` = `PerpExit{day, red, redGen, exempt}`.

### Events

Both: `ConfigChanged(uint8 indexed setting, uint256 value)` (3 = admin accepted), `Deposited(address indexed user,
uint256 indexed key, uint256 usdc, uint256 stock)`, `WithdrawRequested(address indexed user, uint256 indexed key,
uint256 shares)`, `Claimed(address indexed user, uint256 usdc)`, `MemberSynced(address indexed user, uint256 shares,
uint256 owed)`, `DayPriced(uint256 indexed key, uint256 value, uint256 depUsd, uint256 sharesOut, uint256 redShares,
uint256 usdcOut)` (one per key priced), `Closed(uint256 indexed closeKey, uint256 nav, uint256 navHi, uint256
totalSharesBefore, uint256 minted, uint256 burned, uint256 owedAdded, uint256 nDays)`, `ToppedUp(uint256 usdc)`,
`AuthCancelled(uint256 indexed nonce)`, `Traded(address indexed pool, bool buyStock, uint256 paid, uint256 received)`
(`paid`/`received` from the vault's side: USDC/stock for a buy, stock/USDC for a sale), `PerpEntered(address indexed
pool, uint256 indexed day, uint256 amount)`, `PerpExitRequested(address indexed pool, uint256 indexed day, uint256
shares)`, `PerpCancelled(address indexed pool, uint256 indexed day, uint256 refund)`, `PerpClaimed(address indexed
pool, uint256 indexed day, uint256 tokens)` (emitted from the vault by the linked library), `RequestJoined(uint256
indexed key, uint256 requestedKey)`, `CloseAcked(address indexed pool, uint256 indexed day, uint256 value)`,
`CloseRejected(address indexed pool, uint256 indexed day, uint256 value)`, `GuardRef(address indexed pool, uint256
indexed day, uint256 value)` (the guard's stored reference moved; emitted from the vault by the linked library).
StableVault: `PoolAdded(address indexed pool, address indexed token, uint8 tier, uint256 valueScale)`,
`PoolRemoved(address indexed pool, uint256 refundThrough)`, `PoolAbandoned(address indexed pool)`. A `hedgeBuy` emits
`Traded` then `PerpEntered`.

### Errors (`src/VaultMath.sol`, file level, shared)

`NotAdmin NotKeeper NotDesk BadConfig Paused Zero TooSmall CapReached StockIntoStable NoDayScheduled PendingOtherDay
DayAlreadyPriced InsufficientShares NothingToClaim NotYetLiquid NotLatestClose EntryUnbooked ExitUnclaimed
ExitClaimedElsewhere NothingToClose Insolvent EarlierDayOpen ExposureTooHigh PriceOutOfBound SpendsOwed NoPrice
UnknownExit NotSettled NotArrived MathOverflow ZeroShares NotOwnStock ClaimMismatch TurnoverCap TransferFailed
Reentrancy TooManyExits AuthExpired AuthUsed BadSignature UnknownPool PoolIsRemoved TooManyPools
CloseHeld(address pool, uint8 reason, uint256 value, uint256 until) OncePerDay RecoveryPending NotGuardian`
(`TooManyOpenDays` and `CalendarTooDense` are gone: open keys and long calendars no longer refuse; `CloseHeld` reasons
1 too soon, 2 moved, 3 rejected, 4 window below the floor; `RecoveryPending` also for a deposit into a session a
removal pays back). Pool errors (`UserWindowClosed`,
`IsPaused`, `NothingToClaim`, …) bubble up unchanged.

## 6. Invariants and tests

The Solana SPEC's invariants, as Foundry invariant campaigns (`test/VaultInvariants.t.sol`: a handler per vault with
one weighted random `step` — members, pool users, settlements with ±40 % moves, skips and late pools, a leaked keeper
and desk trading anywhere within ±1 % beyond the bound, outsiders claiming the vault's exits, gifts, an attacker
trying every privileged call, the admin acknowledging and the guardian rejecting closes, the keeper syncing the
guard's references, the stable vault's admin removing pools (one stays listed) and abandoning them; **with the deployed
parameters**: fee 10 bps, funding 10 bps, dispute window 6 h with the operator proposing and anyone settling after it,
stable turnover 10 000, stock turnover 2 500; 32 runs × 200 steps each in the default profile):

1. nothing leaves a vault except member claims (to the member, = owed), entries into its own position, and desk
   trades within what the keeper authorized; refused calls move nothing; no attacker call succeeds; no panic;
2. owed USDC is never spent (checked after every buy / hedge buy) and Σ members' owed ≤ `owedUsdc`;
3. Σ member shares + priced unbooked shares + queued ≤ `totalShares`; queued = Σ unpriced exits; pending = Σ
   unpriced deposits; the books never exceed the balances;
4. pricing only at a close after the request (and, stable, only once every pool settled that close); no deposit
   taken while a removed pool is recovered; deposits paid back only in sessions opened before a removal;
5. the stock vault ≤ 1x + slack after every entry and buy; the stable vault never keeps bought stock outside its hedge;
6. leaked keeper + desk: the desk gains at most bound / (1 − bound) of what it trades; the per-day and ten-day drain
   bounds are measured in `VaultAttacksTest` (`test_r2_fr2_*`, `test_fr02_*`, `test_r3_*`).

Unit tests: `StockVault.t.sol`, `StableVault.t.sol`, `SharePotPerpV2.t.sol`, `DeployVaults.t.sol`; the Solana audits'
attacks: `VaultAttacks.t.sol`; the Base audit's findings: `VaultAudit2.t.sol`; its fix review's PoCs and the new
mechanics: `VaultFixReview.t.sol`; the seeded wind-down (everyone leaves
and is paid in full, deployed parameters): `VaultFuzz.t.sol`.

### Mutation pass (`mutation/run.sh`, list in `mutation/mutations.py`)

Each mutation breaks one money or guard line; each must make a test fail. Each N-group puts back the naive version
of a defence an audit broke and requires the named attack test(s) to fail (they pass on the real code). Result at
commit time: see the commit message (54 single mutations, 36 naive groups; over an hour with `MUTATION_JOBS=3`).

| | Mutation | | Naive version (attack test that must fail) |
|---|---|---|---|
| M01 | NAV reads the raw USDC balance | N01 | balances + no virtual holder + no ZeroShares (audit01, audit01b) |
| M02 | no virtual holder | N02 | exit record dropped without its tokens (audit02) |
| M03 | no ZeroShares | N03 | the keeper may cancel (audit03) |
| M04 | own USDC counts pending deposits | N04 | no turnover cap + pending as own (audit04) |
| M05 | own stock counts pending stock | N05 | no user lead (audit05) |
| M06 | claims may use pending USDC | N06 | pending counted as own (audit06, audit06b, r2_r10) |
| M07 | no turnover cap (check line) | N07 | a day followed by a skip blocks the gap (r2_fr1) |
| M08 | flow allowance not net of withdrawals | N08 | the cap's daily part from the last close's NAV (fr02) |
| M09 | flow allowance not capped at the NAV | N09 | flow allowance only on the close's own day (r2_r7) |
| M10 | room from the last close's NAV | N10 | no NAV cap, no netting (r2 pump, r3 never exceeds) |
| M11 | 1x guard counts owed/pending as cash | N11 | withdrawals add allowance (r2 withdrawals) |
| M12 | 1x guard ignores unfilled entries | N12 | no one-unit tolerance (r2_r4) |
| M13 | a buy not held to 1x | N13 | keeper alone takes the hedge apart (r2_fr3) |
| M14 / M15 | buy / sell price bound doubled | N14 | withdrawals not netted (r3 cycle) |
| M16 | no one-unit tolerance | N15 | negative NAV priced as zero (rel1) |
| M17 | the keeper may cancel | N16 | pools at different closes price a session (late pool) |
| M18 | the keeper alone takes the hedge apart | | |
| M19 / M20 / M21 | no exit-record check before perp actions / close does not wait for exits / exit booked without its tokens | | |
| M22 / M23 | no earlier-day check / a day followed by a skip counts as priceable | | |
| M24 / M25 | session priced before all pools settled the same close / a removed pool still gates | | |
| M26 / M27 | no user lead / the vaults held to the user lead too | | |
| M28 | a hedge buy leaves half the stock loose | | |
| M29 / M30 / M31 | authorization replayable / any signer / any sender | | |
| M32 | pending stock converted separately (empty-vault rounding) | | |
| M33 / M34 | negative NAV priced as zero / a claim pays the caller | | |
| M35 / M36 | a member's withdrawal share rounded up / NAV rounding swapped | N17 | a key list of 4 refuses requests (late pool, stock + stable; the queue; 40 keys) |
| M37 | a close prices every due key at once (no gas bound) | N18 | the vault prices whatever the pool settled (fake close, ack/delay, floor, stable hold) |
| M38 / M39 / M40 | the guard ignores moves / the window floor / a rejection | N19 | the pool's admin changes in one step |
| M41 / M42 | the ack is not recorded / the stored reference never moves | N20 | a cutoff may move later |
| M43 / M44 | desk trades at a held close / anyone rejects | N21 | deposits during recovery, no refund at a removal |
| M45 | the latest session pending at a removal is priced | N22 | a skip starts a new turnover day |
| M46 | no wait after a proposal | N23 | the keeper enters at will |
| M47 | a close prices keys later than itself | N24 | any pool listed / any pool vaulted |
| M48 | the calendar search skips a day | N25 | the calendar walked, refused past 32 days (C8) |
| M49 | a close within the bound is the reference at once (a 25 %-a-day walk) | N26 | days any distance apart |
| M50 | a rejected close can become the reference | N27 | a request joins the latest open key (C1) |
| M51 | a deposit paid back is owed nothing | N28 | ack/reject only on the last processed day (C2, FR-C5) |
| M52 | a deposit joins a session a removal pays back | N29 | a deposit pending at a removal pays for the write-off (C3) |
| M53 | a removed pool's recovery never completes | N30 | any share of a removed pool keeps the recovery open, fees too (C4, FR-C3) |
| M54 | entries unfilled at the removal left out of the recovery | N31 | the reference is the last priced value (C5, FR-C1, FR-C2, FR-C4) |
| | | N32 | the ack covers its own day only (FR-C1b) |
| | | N33 | a window below the floor is "too soon", the ack does not release it (FR-K4) |
| | | N34 | a pool listed later has no reference (C6) |
| | | N35 | the guardian rejects an acknowledged close (C7) |
| M55 | a rejection covers its own day only (R3-1) | N36 | one exit a day (FR-C8) |
| M56 | an ack of a rejected close forgets the earlier rejections | N37 | a second rejection makes the first trusted (R3-1) |
| M57 | a late rejection leaves the reference on the rejected close (R3-2) | N38 | a late rejection leaves the reference (R3-2) |
| M58 | the admin's rejection keeps his own ack | | |
| M59 | the reference before the stored one is not kept | | |

## 7. Deployment (Base Sepolia, `script/DeployVaults.s.sol`, not run on Base Sepolia)

Mock stock tokens (from `server/evm/chains.json`, the ones the current pools use): NVDAc
`0xdFe9b139A9DA77Fe3de7Bc4656443c934b497915`, TSLAc `0x1cC48bc9193f92aF35B254f4e0DE3fECD68712D6`, METAc
`0x1E5C148E8953839C5fCa7C28223978ea874049DD` (8 decimals, values with 8 decimals). The script deploys a mock USDC (6
decimals, a `MockStock`; or takes `USDC`), the StableVault, then per token a v2 pool (long 2x, hedge, short 1x, short
2x; treasury = `TREASURY`, the platform's fee account; fee/funding 10/10 bps; dispute window 6 h), its StockVault (tier 0), the user lead
(20 min), the pool's vault list `[stable, stock vault]` (the stock vault's address is computed before it is created:
it checks the pool lists it), and lists the pool in the stable vault (value scale 1e8). The stable vault's turnover is
set to 10 000 bps (its whole hedge in one gap), the stock vaults keep 2 500. `GUARDIAN` and `ADMIN` are required;
every pool and every vault only **proposes** ADMIN: ADMIN calls `acceptAdmin()` on each pool and each vault. The
library `VaultPools` is linked by forge (deployed with the script through the CREATE2 deployer; it shows under
`libraries` in the broadcast file, not as a CREATE). Built with the default (via-IR) profile. Then: add the new pools
to `server/evm/chains.json` (old ones `retired`), the operator/guardian bots pick them up, the keeper gets the vault
addresses. `test/DeployVaults.t.sol` runs the script in the local test EVM; it was also broadcast to a local anvil
(default 24 KB limit) with three mock tokens: ran successfully.

## 8. Known and accepted (as on Solana unless marked)

- **An exempt sale may still be done at the bottom of the price bound** (Solana FR-4 / F034): a withdrawal is priced
  at the close and paid by stock sold later. Redesign before mainnet (pay withdrawals from the assets as they are).
- **Price bounds anchor at the last close**, not a live price (reliability 清單外-5): a desk trade can be up to the
  bound off the real price; for the stable vault the entry day is not exactly 0x. Same as Solana.
- **Tokens taken out of a vault by the issuer** (a permanent delegate, a burn) leave its books above its balance;
  `min(books, balance)` keeps NAV honest, but a later legitimate arrival is first used to cover the gap (R-15). No
  admin correction function (the mock tokens cannot do it).
- **Base only:** one pool per stock token per stable vault (a later pool on the same stock token needs a new stable
  vault, or the old pool's position closed first and the rule relaxed); the admin of a vault is trusted with the
  keeper/desk keys' powers and more (it can set them, `ackClose` any close), as on Solana — use a multisig before
  mainnet. **keeper and desk on one host** (whitebox other-2): the contracts cannot tell; with both keys leaked the
  stable vault at turnover 10 000 loses at most ~3.09 % of its value a day (`test_stableDrainBoundAtTheDeployedTurnover`:
  ≥ 70.7 % after ten days; the audit measured 80.9 %) — the desk belongs on a second host, or the stable turnover
  lower. Value that reaches an empty vault (fee shares after the last member left) stays with the virtual holder (the
  platform's seed deposit keeps the vault from being empty). The close guard's first stored reference is the pool's
  value when the pool is listed (stable) or at the vault's first deposit; the very first close of a brand-new pool
  (no earlier close at all) is checked only for the floor, the window and a rejection.
- **Base only, the close guard** (§3b): a stolen operator key can walk the price ≤ 25 % a day, each step a day old
  before it is the reference (unless rejected within that day); a real close that had not become the reference yet
  when a later close was rejected waits for the next trusted close (a rejection covers the days up to it); the guard
  reads the pool's dispute window as it is now (an admin could lower it, settle at once, raise it: the admin is trusted
  anyway). A close past 32 open keys prices its second batch at the NAV after the first (same close; rounding-level).
  A deposit into a session the removal paid back is refused (`RecoveryPending`) until that session is priced, even
  once the recovery itself is over (the page says so).
- **Base only, a removal** (§3): members who leave while a removed pool is being recovered get the written-off NAV;
  what comes back later goes to those still in (as on Solana's write-off). After `abandonPool` whatever still comes
  back is a windfall for those in then. Deposits made in a removal's own session are refused until the next session.
- **Base only, a long queue**: a close prices at most 32 keys; after a pool late for more than 32 member windows the
  keeper calls the close again (same close, the next keys; trades between the two calls change the NAV only within the
  bound).

## 9. The pre-launch audit of the Base vaults (2026-12-03) and what changed

| Finding | Fix | Test (fails on the audited code; mutation group) |
|---|---|---|
| reliability #1 (high): a late pool filled the 4 open keys; every deposit/withdrawal of the stable vault reverted `TooManyOpenDays`, only `removePool` got out | (8dfe567: a request joined the latest open key and pushed its close — redone in §9b C1) open keys in an unbounded queue, ≤ 32 priced per close; StableVault `waiting()` | `test_aLatePoolNeverFreezesTheStableVault`, `…StockVault`, `test_openKeysQueue_eachDayKeepsItsOwnClose`, `test_aCloseBatchesALongQueue` (N17, M37) |
| whitebox #1 (high, mainnet) + F006: the vaults priced whatever the pool settled; ±50 % (or the admin's any value, window 0) became USDC paid out | the close guard (§3b): held beyond 25 % for 24 h after the proposal unless acked; guardian/admin reject; no pricing under a 1 h dispute floor or sooner than 1 h after the proposal; trades and the 1x guard refuse a held close | `test_aFakeCloseWithinTheOperatorsCapIsHeldAndRejected` (the audit's PoC: mallory now paid ≤ $1,000), `test_aBigRealMoveIsPricedAfterTheAdminsAckOrTheDelay`, `test_noCloseIsPricedUnderADisputeWindowFloor`, `test_theStableVaultHoldsASessionOnOnePoolsBigMove` (N18, M38-M44) |
| whitebox #3: the pool's admin hand-over in one step; `reschedule` could move a cutoff after the close | two-step admin on the pool; reschedule ≤ the scheduled cutoff | `test_adminHandOverTakesTwoSteps`, `test_rescheduleNeverLaterThanScheduled` (N19, N20) |
| whitebox other-1 / reliability #1: after `removePool` new money bought the write-off cheap and took the recovery (alice $1,000 → $777.78) | deposits refused while a removed pool is recovered (`RecoveryPending`, `recoveryPending()`); `abandonPool`; (8dfe567 priced pending deposits at the pool's last value — redone in §9b C3) deposits pending at the removal paid back | `test_removePoolDoesNotSellTheWriteOffCheap` (alice keeps $1,000), `test_abandonPoolOpensDepositsAgain`, `test_removePool_isTheWayOutOfAStuckPool` (N21, M45) |
| whitebox other-3: a skip (operator) started a new turnover day | the day runs on settled cutoffs, ≥ 20 h apart | `test_aSkipDoesNotRefillTheTurnover` (N22) |
| whitebox other-4: `addPool` / the StockVault took any pool | v2, treasury (stable), listed in its vaults | `test_addPool_needsAV2PoolThatMadeTheVaultItsTreasuryAndListsIt`, `test_theStockVaultNeedsAV2PoolThatListsIt` (N24) |
| whitebox other-5: the keeper alone could churn entries/exits (each pays the fee) | entries once a day per pool (the admin exempt); (8dfe567 limited exits too — dropped in §9b FR-C8) | `test_theKeeperAloneEntersOnceADayButExitsAsNeeded`, `test_theStableKeeperAloneEntersOnceADay` (N23) |
| F030: fake dense calendars push vault loops past the gas limit | the pool takes no cutoffs < 6 h apart; (8dfe567: walks ≤ 32 days, `CalendarTooDense` — redone in §9b C8) the calendar is binary-searched | `test_scheduledDaysAreAtLeastSixHoursApart`, `test_aDenseOrLongStuckCalendarIsSearchedNotRefused` (N25, N26) |
| whitebox other-6: StableVault 759 B under EIP-170 | pool reading, the exit record and the guard's check in the linked library `VaultPools`; via-IR | sizes in the file table; local anvil deployment |
| M7-15: tests not at the deployed parameters; stable turnover 10 000 untested | invariants + wind-down fuzz at fee/funding 10, window 6 h, turnovers 10 000 / 2 500; the stable drain bound at 10 000 | `VaultInvariants.t.sol`, `VaultFuzz.t.sol`, `test_stableDrainBoundAtTheDeployedTurnover` |
| whitebox other-2 (keeper and desk on one host) | operational (deploy/base-vault.md): not a contract change | — |

## 9b. The second-round review of those fixes (2026-12-03, `…/20261203-1241/fix-review`) and what changed

Each reviewer's PoC is a test in `test/VaultFixReview.t.sol` (behaviour only, so it also builds against 8dfe567: all
fail there, all pass here), and a naive group puts the reviewed line back.

| Finding | Fix | Test (mutation group) |
|---|---|---|
| FR-C1 (high): after a real ≥ 25 % move the 24 h release came after the next gap (other pools' entries: `EntryUnbooked`) and the next close was held again against the old reference: no pricing all week; an ack after the gap was wasted | the reference follows the pool: the newest trusted close (acked, or a day old and not rejected), found from the pool's previous close or the stored one; `syncGuard`; the ack sets it | `test_FRC1_aRealMoveIsPricedTheNextDayWhileOtherPoolsHedge`, `test_FRC1b_anAckAfterTheGapCarriesToTheNextClose` (N31, N32, M42, M49, M50) |
| FR-C2, C5: a quiet vault's reference (last priced value) went stale: after a 25 % drift every weekday gap's trade, hedge and entry was held | same | `test_C5_aQuietStockVaultTradesAfterADrift`, `test_FRC2_aQuietDriftDoesNotHoldTheGapsTrades` (N31) |
| C6: a pool listed later had no reference until a deposit | `addPool` records its last settled value | `test_C6_aPoolListedLaterStartsFromItsSettledValue` (N34) |
| C2, FR-C5: a skip after a fake close made it unrejectable (and a rejection unliftable) while trades used it ($300 of stock sold for $174.60) | ack/reject act on the last settled close (`lastSettled − skipRun`), the one trades use | `test_C2_aSkipDoesNotShieldAFakeCloseFromRejection`, `test_FRC5_theAdminLiftsARejectionAfterASkip` (N28) |
| C1: joining a full list's latest key moved its close: its members re-rolled a public close (+13 %) | open keys in a queue, one per member window, never joined or moved; ≤ 32 priced per close, the rest at the same close by the next call | `test_C1_aRequestCannotMoveAKnownCloseOfOthers` (same payout with or without the other request), `test_openKeysQueue_eachDayKeepsItsOwnClose`, `test_aCloseBatchesALongQueue` (N27, N17, M37, M47) |
| C3: a deposit pending at `removePool` paid the pool's last value and left at the written-off NAV ($1,000 → $750, for good after `abandonPool`) | removed pools count zero for everyone; deposits pending at a removal of a pool holding the vault's assets are paid back (`refundThrough`, `Day.refunded`); none joins such a session | `test_C3_aDepositPendingAtTheRemovalIsPaidBack`, `test_removePool_noDepositJoinsASessionPaidBack` (N29, M45, M51, M52) |
| C4, FR-C3: fee shares a removed pool keeps paying its treasury (the stable vault) reopened the recovery: deposits refused for ever | the recovery is the position at the removal (`recoverShares`, entries unfilled then counted in once filled: `fillPending`), exits until home, stock until sold | `test_C4_feeSharesAfterTheRemovalDoNotRefuseDeposits`, `test_FRC3_afterTheRecoveryFeeSharesDoNotCloseDepositsAgain`, `test_removePool_anEntryUnfilledAtTheRemovalIsRecoveredToo` (N30, M53, M54) |
| FR-C4: a removed pool's frozen reference held its recovered stock's sales | the reference follows the pool for removed pools too (`syncGuard(pool)`); still within the trade bound of the fresh close | `test_FRC4_aRemovedPoolsRecoveredStockSellsAfterADrift` (N31) |
| FR-K4 / FR-C6: a pool window below 1 h held every close "too soon" for ever, with a past `until`; the ack could not release it | own reason 4 (`until` = 0); the admin's ack releases it; `waiting()` reasons now 1-4 guard, 5 not settled, 6 behind | `test_FRK4_aWindowBelowTheFloorHasItsOwnReasonAndTheAckReleasesIt`, `test_noCloseIsPricedUnderADisputeWindowFloor`, `test_waitingReasons` (N33, M39, M46) |
| FR-C8: once a day blocked a second stock-vault exit when the first was too small | once a day for entries only | `test_theKeeperAloneEntersOnceADayButExitsAsNeeded` (N36) |
| C8: a pool stuck ≥ 32 scheduled days refused every request (`CalendarTooDense`) | binary search over the strictly increasing cutoffs (O(log n)); the error is gone | `test_aDenseOrLongStuckCalendarIsSearchedNotRefused` (N25, M48) |
| C7: the guardian's reject overruled the admin's ack | only the admin may reject a close he acknowledged | `test_C7_theGuardianCannotRejectAnAcknowledgedClose` (N35) |
| FR-C9: no invariant run with an admin `removePool` / `abandonPool` | the stable handler removes (one pool stays listed) and abandons; refund-aware checks; no deposit taken during a recovery; refunds only for sessions opened before a removal | `VaultInvariants.t.sol` (`invariant_recoveryTarget` and the five others), `VaultFuzz.t.sol` |
| C13 (info): the guard reads the pool's window as it is now | documented (§8) | — |

## 9c. The third-round review (2026-12-03, `…/20261203-1241/fix-review/round3.md`) and what changed

| Finding | Fix | Test |
|---|---|---|
| R3-1 (high, mainnet): one "rejected day" slot — rejecting the next fake close made the first one (a day old by then) trusted; `syncGuard` (the keeper's too) made it the reference and the third fake close was traded at as it settled ($300 of stock for $174.60) | a rejection covers every day up to it (`e <= rejected` is never trusted unless acked); an ack of a rejected close keeps the days before it rejected; the keeper's mirror (strategy.mjs `trusted`) the same | `test/VaultFixReview3.t.sol` `test_R3_1_twoRejectionsInARowKeepTheFirstOut`, `…anAckOfARejectedCloseKeepsTheEarlierRejection`, `…aRealCloseAfterARejectionBecomesTheReference`; strategy.test.mjs "rejections cover every day up to the latest" |
| R3-2 (low, mainnet): a rejection of the close that already was the reference left it there | the reference before it is kept (`prevRef`, `prevRefDay`) and given back; the admin's rejection of his own ack withdraws the ack | `test_R3_2_aLateRejectionGivesTheReferenceBack`, `test_R3_2_anAdminRejectionOfItsOwnAckUndoesIt` |
| R3-7 (info): the "moved" alert printed the stored reference, not the one compared | closeHold (mirror) returns the reference day and value it compared with; the alert prints them | strategy.test.mjs closeHold |
| R3-8 (info): a replacement whose broadcast got no answer was dropped, so the next one bid the same fee and never rose; the "needs a human" unstick command named Sepolia's RPC file | only a node's refusal drops it; an unconfirmed one is kept as taken (the next bids over it); the RPC file follows the chain (and a missing file falls back to chains.json) | — |
| R3-4, R3-5, R3-6 (info) | documented (§8) | — |

All four R3 behaviour tests fail on c76dde5 and pass here (the fifth, a real close after a rejection, passes on both:
it guards against over-blocking). Mutations M55-M59 and N37, N38 (and the reworded M42, M50): all caught.

## 9d. The fees are the platform's (2026-12-04, the owner)

The pools' 0.1 % entry and exit fees are the platform's: every pool's treasury is the platform's fee account
(`DeployVaults` `TREASURY`; `base-vault-init.mjs setup --treasury`). The vaults are fee-free because the pool lists them
in `vaults` (`SharePotPerp._bucketFor`: `user == treasury || isVault(user)`), no longer because the stable vault is the
treasury — so the stock vault's Long 2x entries and exits are fee-free too, and the stable vault's history shows no
fees. `StableVault.addPool` needs the pool to list it (not to have it as treasury). The fee-free bucket of a day is
fixed by a user's first request of that day: the treasury or the vault list changing mid-day refuses a second request
of that user that day (`BucketMismatch`), as before. The pool's `VERSION()` is 3, and the vaults (StableVault.addPool,
the StockVault constructor) refuse a version 2 pool: there only the treasury is fee-free, so a vault would pay the fee
on every entry and exit (fees review F2). The Base pools of 2026-12-03 are version 2: the change needs new pools. The platform collects as any hedge holder does: `requestRedeem`
of its hedge shares before a bell, `claim` after the close (stock tokens; the treasury's exit is fee-free).
Tests: `test/VaultFees.t.sol` (3 of its 5 fail on the code before: the vaults' entries paid, addPool refused; the two
controls — a user's fee goes to the platform, an unlisted address pays — pass on both); `test/DeployVaults.t.sol`;
the e2e (the platform is every pool's treasury; the stable vault's history has no fees; fees in a removed pool go to
the platform).

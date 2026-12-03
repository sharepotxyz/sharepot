# SharePot Vaults on Base — contract spec (evm/)

Status: built 2026-12-03 on branch `base-vault`; hardened the same day after the pre-launch audit of the Base vaults
(`/root/ops/audit/sharepot-base/20261203-1241`, §9: every finding, its fix and its test). This is the Base (EVM, Solidity/Foundry) port of the Solana vaults: read
`programs/sharepot-vault/SPEC.md` first — its design, its invariants and its "Deviations" 1–24 (three audits,
`/root/ops/audit/sharepot-solana/20261202-2137`) all carry over unless this file says otherwise. Every attack found
in those audits is ported as a test that fails on the naive version and passes here (`test/VaultAttacks.t.sol`,
mutation groups N01–N16 below).

| File | What |
|---|---|
| `src/SharePotPerp.sol` | the pool, **version 2**: user lead + vault list, two-step admin, reschedule never later, days ≥ 6 h apart (§1) |
| `src/VaultMath.sol` | 512-bit mulDiv, share pricing with the virtual holder, price bounds; every error of the vaults |
| `src/VaultBase.sol` | what both vaults share: members, closes, books, turnover cap, EIP-712 keeper authorizations, the close guard |
| `src/VaultPools.sol` | **external library** both vaults link: reading a pool, the exit record, bringing exits home, the close guard's check; the file-level structs `PerpExit`, `Guard` |
| `src/StockVault.sol` | one per pool: USDC and/or the stock, ≤ 1x, the pool's Long 2x tier |
| `src/StableVault.sol` | ONE for all pools: USDC, 0x, the pools' hedge tiers, every pool's treasury |
| `script/DeployVaults.s.sol` | Base Sepolia: 3 new v2 pools on the existing mock stocks, mock USDC, the vaults, roles (not run) |
| `abi/{SharePotPerp,StockVault,StableVault,VaultPools}.json` | `forge inspect … abi`; the vault ABIs also list the errors the linked library raises (`CalendarTooDense`, `ClaimMismatch`, `ExitClaimedElsewhere`, `ExitUnclaimed`, `NotArrived`, `NotSettled`, `TooManyExits`, `UnknownExit`): they revert out of the vault's calls |
| `foundry.toml` | default profile **via-IR** (what deploys and what the final runs use: StableVault 22,411 B, StockVault 19,635 B, VaultPools 6,408 B, SharePotPerp 16,031 B); `dev` and `mutation` profiles build the legacy way (faster; their vaults exceed 24 KB, so they lift the test EVM's size limit) |
| `mutation/` | the mutation pass (`run.sh`) and its list (`mutations.py`) |

## 1. The pool, version 2 (`SharePotPerp.VERSION() == 2`)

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
| fee shares wait in the pool (`fee_shares`) until credited | fee shares are minted straight into the treasury's (= stable vault's) hedge position at each settlement | EVM pool; nothing to special-case |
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
cancel, the stable vault's desk-only loose-stock sale. On top of Solana (the Base audit, §9): the close guard, a
full list of open keys never refuses a request, the turnover day runs on settled closes ≥ 20 h apart, the keeper alone
enters / exits a pool once a day, pools are checked when listed, calendar walks are bounded.

## 3. The stable vault across pools

- **Pools.** `addPool(pool, valueScale)` (admin, ≤ 10 pools, one pool per stock token, tier = `pool.hedgeTier()`).
  The pool must be version 2, have made the stable vault its treasury (`setTreasury`) and list it in its vaults
  (`BadConfig` otherwise; the deploy script does both first).
- **Sessions.** The pools share the NYSE calendar but have their own day numbers, so a member request belongs to a
  **session keyed by its cutoff time**: the earliest scheduled cutoff C over the listed pools with
  `C − L > now`, L = the largest `userLeadSecs` of the listed pools (`memberLead()`, `requestSession()`). `day(key)`,
  `openKeys()`, `member(a).depKey/redKey` are cutoff times for this vault (perp day numbers for a stock vault).
- **Open keys never fill up** (both vaults; reliability #1): at most 4 keys wait for a price. When a pool is late for
  days and the four are taken, a new request joins the latest open key, which is then priced no earlier than the close
  of the key the request would have had (`day(key).notBefore`; event `RequestJoined(key, requestedKey)`): no request
  is refused, none is priced at a close known when it was made. The keeper alerts on `waiting()` = (sessions waiting,
  the listed pool holding them up, why: 1-3 its close is held by the guard, 4 its last processed day is not a
  settlement, 5 it is behind the others).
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
  sessions and the turnover day; its assets count **zero for members leaving** (the NAV used for exits: written off)
  and **their last value for deposits still to be priced** (the NAV used for entries), so money that was pending
  when it was removed pays for what may come back (whitebox other-1 / reliability #1: it used to buy the write-off
  cheap). While it still holds anything of the vault (stock, a position, an entry or an exit) the vault takes **no
  deposits** (`RecoveryPending`, view `recoveryPending()`); withdrawals and claims work. No new entries into it
  (`PoolIsRemoved`); its hedge can still come apart (desk + keeper, or the admin alone), its exits still come home
  (`perpClaim`), its loose stock is still sold by the desk at its last close's bound, and whatever comes back is
  booked when it arrives. If nothing will ever come back, the admin `abandonPool(pool)`s it: deposits are taken again
  and it counts zero for entries too. Removing every pool freezes pricing (no common close): list a new pool first.
- **Turnover.** The cap is on the vault's **total** value (`navNow()`, all listed pools at their last values);
  each hedge buy and desk sale is priced against **its own pool's** last settled value. The turnover day is the latest
  *settled* cutoff of the listed pools (skips do not count), and a new day starts only at one at least 20 h after the
  one the current day started at (both vaults; whitebox other-3: a skip, or settlements of fake days, used to refill
  the daily part): it changes once per session however the pools' settlements interleave
  (`test_stableTurnoverDayResetsOncePerSession`, `test_aSkipDoesNotRefillTheTurnover`).

## 3b. The close guard (whitebox #1, F006)

The vaults turn a pool's settled close into USDC paid out, so a fake close (a stolen operator key within its ±50 %
cap and a guardian that does not reject within the dispute window; or the admin with any value and a window of 0)
used to become real money leaving (the audit's PoC: $1,000 paid $1,250). Each vault now keeps, per pool, the value it
last priced the pool at (`guard(pool).ref`; the first one is the pool's value at the vault's first deposit) and refuses
to price — and to trade, and to size an entry — at a pool's close while it is held (`CloseHeld(pool, reason, value,
until)`):

1. **too soon**: the pool's dispute window is below `minDisputeSecs` (1 h, configurable 1 h … 1 day, never below
   1 h), or its proposal is younger than that (an admin's instant settlement is not priced at once);
2. **moved**: more than `maxMoveBps` (2 500 = 25 %, configurable 1 … 10 000) from the reference, not acknowledged by
   the admin (`ackClose`), and less than `closeDelaySecs` (24 h, configurable 1 h … 7 days) after its proposal: a
   guardian or a human has a day to look; after that it is priced (a real big move does not freeze the vault);
3. **rejected**: the admin or the pool's guardian called `rejectClose`: never priced at that close; the open keys wait
   for the pool's next close (always fair: later). `ackClose` lifts a rejection.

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
| stock vault perp enter / exit | keeper (or admin) | `perpEnter` / `perpExit` from the keeper or admin; the keeper alone at most once each per perp day (`OncePerDay`: every entry and exit costs the pool's fee; whitebox other-5) |
| stable perp enter (loose stock back into the hedge) | keeper (or admin) | `perpEnter(pool, amount)` from the keeper or admin; the keeper once per perp day per pool |
| ack / reject a close | — | `ackClose` admin; `rejectClose` admin or the pool's guardian |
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
| views | | `admin() keeper() desk() pendingAdmin() paused() capUsd() tradeBoundBps() exposureSlackBps() turnoverBps() maxMoveBps() closeDelaySecs() minDisputeSecs() usdc() usdcDecimals() totalShares() queuedShares() pendingUsdc() pendingStock() owedUsdc() usdcLedger() lastNav() lastPricedKey() flowLeft() turnoverKey() turnoverUsed() authUsed(nonce) member(a) day(key) guard(pool) openKeys() usdcHeld() ownUsdc() navNow() turnoverRoom() domainSeparator()` |

`member(a)` = `Member{shares, depKey, depUsdc, depStock, redKey, redShares, owedUsdc}` (the pending fields are as
of the last booking: call `syncMember` or compute with `day(key)`); `day(key)` = `Day{depUsdc, depStock, redShares,
priced, value, depUsd, sharesOut, usdcOut, nav, navHi, totalShares, pricedAt, notBefore}` (`notBefore`: 0, or the key
whose close it waits for at least, §3); `guard(pool)` = `Guard{ref, acked, rejected, enterDay, exitDay}`. Booking: shares += (depUsdc +
usd(depStock, value)) × sharesOut / depUsd; owed += redShares × usdcOut / redShares(day) (rounded down).

### StockVault

`constructor(SharePotPerp pool, IERC20 usdc, uint8 tier, uint256 valueScale, address admin, address keeper, address desk)`
(the pool must be version 2 and **already list the vault's address** in its vaults — compute it before creating
it, as the deploy script does; tier must be long with c = 1).

| Function | Who | Notes |
|---|---|---|
| `closeDay()` | anyone | the pool's last processed day is settled and not held (`CloseHeld`); no vault entry for a later day; no exit outstanding |
| `ackClose()` | admin | price at the pool's current close although it moved more than `maxMoveBps` |
| `rejectClose()` | admin or the pool's guardian | never price at the pool's current close |
| `perpClaim(uint256 day)` | anyone | brings the exit of `day` home (claims it, or books one claimed by someone) |
| `perpEnter(uint256 amount)` | keeper/admin | own stock only; ≤ 1x after it; exits in sync; no priceable earlier day open; keeper once per perp day |
| `perpExit(uint256 shares)` | keeper/admin | same preconditions (keeper once per perp day); recorded in `exits()` |
| `perpCancel(uint256 amount)` | admin | 0 = all of the current day's entry |
| `trade(bool buyStock, uint256 amountIn, uint256 amountOut, uint256 nonce, uint256 deadline, bytes keeperSig)` | desk + `Trade` | buy: vault pays `amountIn` USDC, desk delivers `amountOut` stock (desk approves the vault); sell: the reverse. Own assets only, bound, cap, ≤ 1x after a buy |
| views | | `perp() stock() tier() valueScale() stockLedger() stockHeld() ownStock() position() exits() usdOf(x, value, up) requestDay() TRADE_TYPEHASH()` |

### StableVault

`constructor(IERC20 usdc, address admin, address keeper, address desk)`.

| Function | Who | Notes |
|---|---|---|
| `addPool(SharePotPerp pool, uint256 valueScale)` / `removePool(address pool)` / `abandonPool(address pool)` | admin | §3 |
| `ackClose(address pool)` | admin | §3b |
| `rejectClose(address pool)` | admin or that pool's guardian | §3b |
| `closeSession()` | anyone | §3; every listed pool's close not held |
| `perpClaim(address pool, uint256 day)` | anyone | as the stock vault's, per pool |
| `hedgeBuy(address pool, uint256 usdcIn, uint256 stockOut, uint256 nonce, uint256 deadline, bytes keeperSig)` | desk + `HedgeBuy` | own USDC, ≤ that pool's last close + bound, cap on the total; exactly what arrived enters the hedge for the current day |
| `hedgeExit(address pool, uint256 shares, uint256 nonce, uint256 deadline, bytes keeperSig)` | desk + `HedgeExit`, or admin (any nonce/deadline/sig) | recorded in `exits(pool)` |
| `deskSell(address pool, uint256 amountIn, uint256 amountOut)` | desk | the vault's loose stock of `pool` (≤ `stockHeld(pool)`) for ≥ last close − bound; cap (exempt when it pays what is owed) |
| `perpEnter(address pool, uint256 amount)` | keeper/admin | loose stock back into the hedge; keeper once per perp day per pool |
| `perpCancel(address pool, uint256 amount)` | admin | |
| views | | `poolCount() poolAt(i)` → `PoolInfo{perp, stock, tier, removed, abandoned, valueScale, den, stockLedger, cursor}`, `exits(pool) position(pool) stockHeld(pool) commonClose() requestSession() memberLead() waiting()` → `(uint256 sessions, address pool, uint8 why)`, `recoveryPending()`, `HEDGE_BUY_TYPEHASH() HEDGE_EXIT_TYPEHASH()` |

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
`CloseRejected(address indexed pool, uint256 indexed day, uint256 value)`. StableVault: `PoolAdded(address indexed
pool, address indexed token, uint8 tier, uint256 valueScale)`, `PoolRemoved(address indexed pool)`,
`PoolAbandoned(address indexed pool)`. A `hedgeBuy` emits `Traded` then `PerpEntered`.

### Errors (`src/VaultMath.sol`, file level, shared)

`NotAdmin NotKeeper NotDesk BadConfig Paused Zero TooSmall CapReached StockIntoStable NoDayScheduled PendingOtherDay
DayAlreadyPriced InsufficientShares NothingToClaim NotYetLiquid NotLatestClose EntryUnbooked ExitUnclaimed
ExitClaimedElsewhere NothingToClose Insolvent EarlierDayOpen ExposureTooHigh PriceOutOfBound SpendsOwed NoPrice
UnknownExit NotSettled NotArrived MathOverflow ZeroShares NotOwnStock ClaimMismatch TurnoverCap TransferFailed
Reentrancy TooManyExits AuthExpired AuthUsed BadSignature UnknownPool PoolIsRemoved TooManyPools
CloseHeld(address pool, uint8 reason, uint256 value, uint256 until) OncePerDay CalendarTooDense RecoveryPending
NotGuardian` (`TooManyOpenDays` is gone: a full list of keys no longer refuses). Pool errors (`UserWindowClosed`,
`IsPaused`, `NothingToClaim`, …) bubble up unchanged.

## 6. Invariants and tests

The Solana SPEC's invariants, as Foundry invariant campaigns (`test/VaultInvariants.t.sol`: a handler per vault with
one weighted random `step` — members, pool users, settlements with ±40 % moves, skips and late pools, a leaked keeper
and desk trading anywhere within ±1 % beyond the bound, outsiders claiming the vault's exits, gifts, an attacker
trying every privileged call, the admin acknowledging and the guardian rejecting closes; **with the deployed
parameters**: fee 10 bps, funding 10 bps, dispute window 6 h with the operator proposing and anyone settling after it,
stable turnover 10 000, stock turnover 2 500; 32 runs × 200 steps each in the default profile):

1. nothing leaves a vault except member claims (to the member, = owed), entries into its own position, and desk
   trades within what the keeper authorized; refused calls move nothing; no attacker call succeeds; no panic;
2. owed USDC is never spent (checked after every buy / hedge buy) and Σ members' owed ≤ `owedUsdc`;
3. Σ member shares + priced unbooked shares + queued ≤ `totalShares`; queued = Σ unpriced exits; pending = Σ
   unpriced deposits; the books never exceed the balances;
4. pricing only at a close after the request (and, stable, only once every pool settled that close);
5. the stock vault ≤ 1x + slack after every entry and buy; the stable vault never keeps bought stock outside its hedge;
6. leaked keeper + desk: the desk gains at most bound / (1 − bound) of what it trades; the per-day and ten-day drain
   bounds are measured in `VaultAttacksTest` (`test_r2_fr2_*`, `test_fr02_*`, `test_r3_*`).

Unit tests: `StockVault.t.sol`, `StableVault.t.sol`, `SharePotPerpV2.t.sol`, `DeployVaults.t.sol`; the Solana audits'
attacks: `VaultAttacks.t.sol`; the Base audit's findings: `VaultAudit2.t.sol`; the seeded wind-down (everyone leaves
and is paid in full, deployed parameters): `VaultFuzz.t.sol`.

### Mutation pass (`mutation/run.sh`, list in `mutation/mutations.py`)

Each mutation breaks one money or guard line; each must make a test fail. Each N-group puts back the naive version
of a defence an audit broke and requires the named attack test(s) to fail (they pass on the real code). Result at
commit time: see the commit message (45 single mutations, 26 naive groups; about an hour with `MUTATION_JOBS=3`).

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
| M35 / M36 | a member's withdrawal share rounded up / NAV rounding swapped | N17 | a full key list refuses requests (late pool, stock + stable; full keys) |
| M37 | a joined key priced at its own close | N18 | the vault prices whatever the pool settled (fake close, ack/delay, floor, stable hold) |
| M38 / M39 / M40 | the guard ignores moves / the dispute floor / a rejection | N19 | the pool's admin changes in one step |
| M41 / M42 | the ack is not recorded / the reference never moves | N20 | a cutoff may move later |
| M43 / M44 | desk trades at a held close / anyone rejects | N21 | deposits during recovery, the write-off sold cheap |
| M45 | a removed pool written off for entries too | N22 | a skip starts a new turnover day |
| | | N23 | the keeper enters / exits at will |
| | | N24 | any pool listed / any pool vaulted |
| | | N25 | a dense calendar walked to the end |
| | | N26 | days any distance apart |

## 7. Deployment (Base Sepolia, `script/DeployVaults.s.sol`, not run on Base Sepolia)

Mock stock tokens (from `server/evm/chains.json`, the ones the current pools use): NVDAc
`0xdFe9b139A9DA77Fe3de7Bc4656443c934b497915`, TSLAc `0x1cC48bc9193f92aF35B254f4e0DE3fECD68712D6`, METAc
`0x1E5C148E8953839C5fCa7C28223978ea874049DD` (8 decimals, values with 8 decimals). The script deploys a mock USDC (6
decimals, a `MockStock`; or takes `USDC`), the StableVault, then per token a v2 pool (long 2x, hedge, short 1x, short
2x; treasury = the stable vault; fee/funding 10/10 bps; dispute window 6 h), its StockVault (tier 0), the user lead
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
  platform's seed deposit keeps the vault from being empty). The close guard's first reference is the pool's value at
  the vault's first deposit (before that the vault holds nothing whose value matters).

## 9. The pre-launch audit of the Base vaults (2026-12-03) and what changed

| Finding | Fix | Test (fails on the audited code; mutation group) |
|---|---|---|
| reliability #1 (high): a late pool filled the 4 open keys; every deposit/withdrawal of the stable vault reverted `TooManyOpenDays`, only `removePool` got out | a request joins the latest open key, priced no earlier than its own key (`notBefore`); `RequestJoined`; StableVault `waiting()` (also the StockVault) | `test_aLatePoolNeverFreezesTheStableVault`, `…StockVault`, `test_fullOpenKeys_joinTheLatest_pricedNoEarlierThanTheRequest` (N17, M37) |
| whitebox #1 (high, mainnet) + F006: the vaults priced whatever the pool settled; ±50 % (or the admin's any value, window 0) became USDC paid out | the close guard (§3b): held beyond 25 % for 24 h after the proposal unless acked; guardian/admin reject; no pricing under a 1 h dispute floor or sooner than 1 h after the proposal; trades and the 1x guard refuse a held close | `test_aFakeCloseWithinTheOperatorsCapIsHeldAndRejected` (the audit's PoC: mallory now paid ≤ $1,000), `test_aBigRealMoveIsPricedAfterTheAdminsAckOrTheDelay`, `test_noCloseIsPricedUnderADisputeWindowFloor`, `test_theStableVaultHoldsASessionOnOnePoolsBigMove` (N18, M38-M44) |
| whitebox #3: the pool's admin hand-over in one step; `reschedule` could move a cutoff after the close | two-step admin on the pool; reschedule ≤ the scheduled cutoff | `test_adminHandOverTakesTwoSteps`, `test_rescheduleNeverLaterThanScheduled` (N19, N20) |
| whitebox other-1 / reliability #1: after `removePool` new money bought the write-off cheap and took the recovery (alice $1,000 → $777.78) | deposits refused while a removed pool holds anything (`RecoveryPending`, `recoveryPending()`); pending deposits priced with the removed pool at its last value (navHi); `abandonPool` | `test_removePoolDoesNotSellTheWriteOffCheap` (alice keeps $1,000), `test_abandonPoolOpensDepositsAgain`, `test_removePool_isTheWayOutOfAStuckPool` (N21, M45) |
| whitebox other-3: a skip (operator) started a new turnover day | the day runs on settled cutoffs, ≥ 20 h apart | `test_aSkipDoesNotRefillTheTurnover` (N22) |
| whitebox other-4: `addPool` / the StockVault took any pool | v2, treasury (stable), listed in its vaults | `test_addPool_needsAV2PoolThatMadeTheVaultItsTreasuryAndListsIt`, `test_theStockVaultNeedsAV2PoolThatListsIt` (N24) |
| whitebox other-5: the keeper alone could churn entries/exits (each pays the fee) | once a day each per pool (the admin exempt) | `test_theKeeperAloneEntersAndExitsOnceADay`, `test_theStableKeeperAloneEntersOnceADay` (N23) |
| F030: fake dense calendars push vault loops past the gas limit | the pool takes no cutoffs < 6 h apart; vault walks ≤ 32 days (`CalendarTooDense`) | `test_scheduledDaysAreAtLeastSixHoursApart`, `test_aDenseCalendarIsRefusedNotWalked` (N25, N26) |
| whitebox other-6: StableVault 759 B under EIP-170 | pool reading, the exit record and the guard's check in the linked library `VaultPools`; via-IR | sizes in the file table; local anvil deployment |
| M7-15: tests not at the deployed parameters; stable turnover 10 000 untested | invariants + wind-down fuzz at fee/funding 10, window 6 h, turnovers 10 000 / 2 500; the stable drain bound at 10 000 | `VaultInvariants.t.sol`, `VaultFuzz.t.sol`, `test_stableDrainBoundAtTheDeployedTurnover` |
| whitebox other-2 (keeper and desk on one host) | operational (deploy/base-vault.md): not a contract change | — |

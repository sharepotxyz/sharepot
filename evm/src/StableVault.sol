// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./VaultBase.sol";

/// SharePot Stable Vault — ONE vault for all the pools it lists (evm/VAULT-SPEC.md, the Base port of
/// programs/sharepot-vault's stable vault).
///
/// Members deposit USDC and want dollars (0x the stock). The vault fills the short side of whichever pools have
/// longs crowded: it buys a pool's stock from the desk and enters it into that pool's hedge tier (short, c = 1: the
/// held stock and the short cancel out, 0x) in the same transaction (`hedgeBuy`). Each listed pool lists it among its
/// vaults, so its entries and exits there are fee-free; the pools' fees go to their treasury (the platform), not to
/// the vault (a pool whose treasury is this vault would pay its fees in as hedge shares, which it counts too).
///
/// Its NAV spans all pools: USDC + Σ over pools of (loose stock + hedge position) at that pool's last close. Member
/// requests belong to a session, keyed by its cutoff time (the pools share the NYSE calendar, not their day
/// numbers): a request made before `cutoff − L` (L = the largest userLeadSecs of the pools) belongs to the earliest
/// such cutoff. A session is priced (`closeSession`, anyone) once every listed pool's last processed day is settled
/// at one same cutoff S ≥ the session's: a pool that is late makes the session wait; a skipped day in any pool
/// rolls the session into the next common close. If one pool is stuck for good, the admin removes it
/// (`removePool`): it stops gating sessions and its assets count zero from then on (written off; whatever is later
/// recovered from it — claimed exits, desk sales — is booked when it arrives); deposits pending then are paid back.
///
/// The turnover cap is on the vault's total value; hedge buys and desk sales are per pool, each priced against that
/// pool's last settled value. Roles: `hedgeBuy` and `hedgeExit` are sent by the desk with the keeper's EIP-712
/// authorization (`HedgeBuy`, `HedgeExit`), or `hedgeExit` by the admin alone; `deskSell` (loose stock out) by the
/// desk alone; `perpEnter` (loose stock back into the hedge) by the keeper alone; `perpCancel`, `addPool`,
/// `removePool` and the settings by the admin.
contract StableVault is VaultBase {
    uint256 internal constant MAX_POOLS = 10;
    bytes32 public constant HEDGE_BUY_TYPEHASH =
        keccak256("HedgeBuy(address pool,uint256 usdcIn,uint256 stockOut,uint256 nonce,uint256 deadline)");
    bytes32 public constant HEDGE_EXIT_TYPEHASH =
        keccak256("HedgeExit(address pool,uint256 shares,uint256 nonce,uint256 deadline)");

    struct PoolInfo {
        SharePotPerp perp;
        IERC20V stock;
        /// The pool's hedge tier.
        uint8 tier;
        /// Removed by the admin: no longer gates sessions, its assets count zero, no new entries. While it still
        /// holds assets of the vault (being recovered) the vault takes no deposits, unless the admin abandoned it.
        bool removed;
        bool abandoned;
        uint256 valueScale;
        /// valueScale × 10^stock decimals.
        uint256 den;
        /// Stock of this pool the vault can explain (all of it is the vault's own: members deposit USDC only).
        uint256 stockLedger;
        /// First perp day of the pool whose member window may still be open (advanced lazily).
        uint256 cursor;
        /// Removed pool: hedge shares of the vault still to exit for its recovery (its position at the removal; fee
        /// shares that arrive later are not part of it), and whether entries unfilled at the removal still have to
        /// be counted in (at the first `hedgeExit` after they filled).
        uint256 recoverShares;
        bool fillPending;
    }

    PoolInfo[] internal _pools;
    /// pool address => index + 1
    mapping(address => uint256) internal _poolIdx;
    mapping(address => PerpExit[]) internal _pexits;

    event PoolAdded(address indexed pool, address indexed token, uint8 tier, uint256 valueScale);
    /// `refundThrough`: open sessions up to it pay their deposits back (0: none).
    event PoolRemoved(address indexed pool, uint256 refundThrough);
    event PoolAbandoned(address indexed pool);

    constructor(IERC20V usdc_, address admin_, address keeper_, address desk_) VaultBase(usdc_, admin_, keeper_, desk_) {}

    // ------------------------------------------------------------------------------------------------- admin

    /// Lists a pool (its hedge tier); at most 10, one per stock token. The pool must be version 2 and list this vault
    /// in its `vaults` (the deploy script does it first): that is what makes its hedging fee-free.
    function addPool(SharePotPerp perp, uint256 valueScale) external onlyAdmin {
        if (_poolIdx[address(perp)] != 0) revert BadConfig();
        if (!_isV2(perp) || !perp.isVault(address(this))) revert BadConfig();
        uint256 n = _pools.length;
        if (n >= MAX_POOLS) revert TooManyPools();
        IERC20V s = IERC20V(address(perp.token()));
        if (address(s) == address(usdc)) revert BadConfig();
        for (uint256 i = 0; i < n; i++) {
            if (_pools[i].stock == s) revert BadConfig();
        }
        uint8 sd = s.decimals();
        if (sd > MAX_DECIMALS) revert BadConfig();
        if (valueScale == 0 || valueScale * 10 ** sd < _oneUsdc) revert BadConfig();
        uint8 t = perp.hedgeTier();
        _pools.push(
            PoolInfo({
                perp: perp,
                stock: s,
                tier: t,
                removed: false,
                abandoned: false,
                valueScale: valueScale,
                den: valueScale * 10 ** sd,
                stockLedger: 0,
                cursor: 0,
                recoverShares: 0,
                fillPending: false
            })
        );
        _poolIdx[address(perp)] = n + 1;
        _captureRef(perp);
        emit PoolAdded(address(perp), address(s), t, valueScale);
    }

    /// The way out when a pool is stuck for good (never settles again): it stops gating sessions and the turnover
    /// day. One-way. Its assets count zero from then on (written off). If it holds any of the vault's assets, the
    /// deposits pending now are paid back when their session is priced (they never pay for, or get, the write-off)
    /// and no new deposits are taken until it is recovered (`RecoveryPending`): its position now (and entries not
    /// filled yet) is exited (keeper + desk / admin), brought home and sold by the desk; whatever comes back is booked
    /// when it arrives. Fee shares it pays the vault later are not part of it. If nothing will come back,
    /// `abandonPool`.
    function removePool(address pool) external onlyAdmin {
        PoolInfo storage P = _activePool(pool);
        P.removed = true;
        Pos memory p = _positionOf(P.perp, P.tier);
        P.recoverShares = P.perp.sharesOf(address(this), P.tier);
        P.fillPending = p.unfilled != 0;
        uint256 n = _keys.length;
        if (_poolRecovering(P) && n > _head) refundThrough = _keys[n - 1];
        emit PoolRemoved(pool, refundThrough);
    }

    /// Admin, for a removed pool that will never give anything back: deposits are taken again (they would otherwise
    /// wait for its recovery forever); whatever still comes back from it later is a windfall for those in then.
    function abandonPool(address pool) external onlyAdmin {
        PoolInfo storage P = _pool(pool);
        if (!P.removed || P.abandoned) revert BadConfig();
        P.abandoned = true;
        emit PoolAbandoned(pool);
    }

    /// Admin: price and trade at `pool`'s last settled close whatever its move or the pool's dispute window (see
    /// `CloseHeld`); it becomes the guard's reference.
    function ackClose(address pool) external {
        _ackClose(_pool(pool).perp);
    }

    /// The admin or `pool`'s guardian: never price or trade at `pool`'s last settled close; sessions wait for the
    /// next common close.
    function rejectClose(address pool) external {
        _rejectClose(_pool(pool).perp);
    }

    /// Anyone (the keeper each run): `pool`'s close guard reference follows the pool (its newest trusted close).
    function syncGuard(address pool) external {
        _syncGuard(_pool(pool).perp);
    }

    /// Admin only (emergencies): takes back `amount` (0 = all) of the vault's entry into `pool` waiting for the
    /// current perp day.
    function perpCancel(address pool, uint256 amount) external nonReentrant onlyAdmin {
        PoolInfo storage P = _pool(pool);
        _checkPerpAction(pool, P);
        (, uint256 got) = _perpCancel(P.perp, P.tier, P.stock, amount);
        P.stockLedger += got;
    }

    // ------------------------------------------------------------------------------------------------ anyone

    /// Prices every open session ≤ S at the common close S: every listed pool's last processed day is settled at
    /// cutoff S, every entry of the vault in them filled, every exit brought home (`perpClaim`).
    function closeSession() external nonReentrant {
        (bool ok, uint256 S) = _commonClose();
        if (!ok) revert NotLatestClose();
        _requireDue(S);
        uint256 aLo = _usdcHeld();
        uint256 aHi = aLo;
        uint256 n = _pools.length;
        for (uint256 i = 0; i < n; i++) {
            PoolInfo storage P = _pools[i];
            if (P.removed) continue; // written off (deposits pending at the removal are paid back)
            (uint256 lo, uint256 hi) = _closeValue(P);
            aLo += lo;
            aHi += hi;
        }
        uint256 l = owedUsdc + pendingUsdc;
        _close(CloseIn({key: S, value: 0, aLo: aLo, aHi: aHi, lLo: l, lHi: l}));
    }

    /// Brings the vault's filled exit of `day_` in `pool` home and books its tokens: claims it if it is still in the
    /// pool (exactly its tokens must arrive), or books the tokens of one someone claimed directly in the pool once
    /// they are in the vault beyond what its books explain.
    function perpClaim(address pool, uint256 day_) external nonReentrant {
        PoolInfo storage P = _pool(pool);
        (uint256 tokens, uint256 base) = _homeExit(P.perp, P.tier, P.stock, _pexits[pool], day_, P.stockLedger);
        P.stockLedger = base + tokens;
    }

    // ---------------------------------------------------------------------------------------- keeper / desk

    /// The desk (msg.sender), as the keeper authorized (`HedgeBuy`): sells `stockOut` of `pool`'s stock to the vault
    /// for `usdcIn` of the vault's own USDC (price ≤ that pool's last close + bound, turnover cap on the vault's total
    /// value) and the vault enters exactly what arrived into the pool's hedge tier for the current perp day. The
    /// vault never holds bought stock outside its hedge.
    function hedgeBuy(
        address pool,
        uint256 usdcIn,
        uint256 stockOut,
        uint256 nonce,
        uint256 deadline,
        bytes calldata keeperSig
    ) external nonReentrant {
        _useKeeperAuth(
            keccak256(abi.encode(HEDGE_BUY_TYPEHASH, pool, usdcIn, stockOut, nonce, deadline)), nonce, deadline, keeperSig
        );
        PoolInfo storage P = _activePool(pool);
        SharePotPerp perp = P.perp;
        uint256 lv = _tradeValue(perp);
        if (lv == 0) revert NoPrice();
        if (usdcIn == 0 || stockOut == 0) revert Zero();
        _checkPerpAction(pool, P);
        if (usdcIn > _ownUsdc()) revert SpendsOwed();
        uint256 nav = _navNow();
        uint256 got = _pull(P.stock, msg.sender, stockOut);
        uint256 paid = _push(usdc, msg.sender, usdcIn);
        if (got == 0) revert Zero();
        VaultMath.checkBuyPrice(paid, VaultMath.usd(got, lv, _oneUsdc, P.den, false), tradeBoundBps);
        _useTurnover(nav, paid);
        usdcLedger -= paid;
        P.stockLedger += got;
        emit Traded(pool, true, paid, got);
        _enter(P, got);
    }

    /// Queues `shares` of the vault's hedge in `pool` to exit at the current perp day's close. Sent by the desk with
    /// the keeper's `HedgeExit` authorization, or by the admin alone: the keeper alone cannot take the hedge apart
    /// (the claimed stock would sit unsold, leaving the 0x vault long).
    function hedgeExit(address pool, uint256 shares, uint256 nonce, uint256 deadline, bytes calldata keeperSig)
        external
        nonReentrant
    {
        if (msg.sender != admin) {
            _useKeeperAuth(keccak256(abi.encode(HEDGE_EXIT_TYPEHASH, pool, shares, nonce, deadline)), nonce, deadline, keeperSig);
        }
        PoolInfo storage P = _pool(pool);
        if (shares == 0) revert Zero();
        _checkPerpAction(pool, P);
        if (P.removed) _recovered(P, shares);
        uint256 d = P.perp.requestRedeem(P.tier, shares);
        _mirror(P.perp, P.tier, _pexits[pool], d);
        emit PerpExitRequested(pool, d, shares);
    }

    /// The desk alone buys `amountIn` of the vault's loose `pool` stock for `amountOut` USDC, at no less than that
    /// pool's last close − bound, within the turnover cap (the part that only raises what the vault owes is exempt).
    /// Loose stock is exposure the stable vault should not have: the desk can take it out without the keeper.
    function deskSell(address pool, uint256 amountIn, uint256 amountOut) external nonReentrant {
        if (msg.sender != desk) revert NotDesk();
        PoolInfo storage P = _pool(pool);
        uint256 lv = _tradeValue(P.perp);
        if (lv == 0) revert NoPrice();
        if (amountIn == 0 || amountOut == 0) revert Zero();
        if (amountIn > _stockHeld(P)) revert NotOwnStock();
        uint256 nav = _navNow();
        uint256 u0 = usdc.balanceOf(address(this));
        uint256 sent = _push(P.stock, msg.sender, amountIn);
        uint256 got = _pull(usdc, msg.sender, amountOut);
        if (sent == 0) revert Zero();
        VaultMath.checkSellPrice(got, VaultMath.usd(sent, lv, _oneUsdc, P.den, true), tradeBoundBps);
        uint256 tol = _unitTolerance(VaultMath.usd(1, lv, _oneUsdc, P.den, true));
        _useTurnover(nav, _countedSale(got, u0, tol));
        if (sent > P.stockLedger) revert NotOwnStock();
        P.stockLedger -= sent;
        usdcLedger += got;
        emit Traded(pool, false, sent, got);
    }

    /// Keeper: puts `amount` of the vault's loose `pool` stock (a claimed exit not sold) back into the hedge for the
    /// current perp day. No guard: the hedge only lowers the vault's exposure.
    function perpEnter(address pool, uint256 amount) external nonReentrant onlyKeeper {
        PoolInfo storage P = _activePool(pool);
        if (amount == 0) revert Zero();
        _onceADay(P.perp, _checkPerpAction(pool, P));
        if (amount > _stockHeld(P)) revert NotOwnStock();
        _enter(P, amount);
    }

    // ------------------------------------------------------------------------------------------------- views

    function poolCount() external view returns (uint256) {
        return _pools.length;
    }

    function poolAt(uint256 i) external view returns (PoolInfo memory) {
        return _pools[i];
    }

    function exits(address pool) external view returns (PerpExit[] memory) {
        return _pexits[pool];
    }

    function position(address pool) external view returns (Pos memory) {
        PoolInfo storage P = _pool(pool);
        return _positionOf(P.perp, P.tier);
    }

    function stockHeld(address pool) external view returns (uint256) {
        return _stockHeld(_pool(pool));
    }

    /// (true, S) when every listed pool's last processed day is settled at the same cutoff S (a session ≤ S can be
    /// priced now).
    function commonClose() external view returns (bool ok, uint256 S) {
        return _commonClose();
    }

    /// The session (cutoff time) a member request made now belongs to (NoDayScheduled if none).
    function requestSession() external view returns (uint256 key) {
        (key,) = _session();
    }

    /// The member lead: the largest userLeadSecs of the listed pools.
    function memberLead() external view returns (uint256) {
        return _lead();
    }

    /// For the keeper's alerts: how many sessions wait for a price, and the listed pool holding them up with the
    /// reason (address(0), 0: none). Reasons: 1-4 its close is held by the guard (`CloseHeld`: too soon / moved /
    /// rejected / dispute window below the floor), 5 its last processed day is not a settlement (skipped, or
    /// proposed and not settled), 6 it is behind the other pools' close.
    function waiting() external view returns (uint256 sessions, address pool, uint8 why) {
        (pool, why) = _blockerWhy();
        sessions = _keys.length - _head;
    }

    /// True while a removed pool still holds assets of the vault: deposits are refused (`RecoveryPending`).
    function recoveryPending() external view returns (bool) {
        return _recovering();
    }

    // ------------------------------------------------------------------------------------------------ hooks

    function _domainName() internal pure override returns (string memory) {
        return "SharePot StableVault";
    }

    function _requestKey() internal override returns (uint256 key) {
        uint256[] memory ds;
        (key, ds) = _session();
        for (uint256 i = 0; i < ds.length; i++) {
            if (ds[i] != 0) _pools[i].cursor = ds[i];
        }
    }

    function _pullStockDeposit(address, uint256) internal pure override returns (uint256) {
        revert StockIntoStable();
    }

    function _stockUsd(uint256, uint256, bool) internal pure override returns (uint256) {
        return 0;
    }

    function _depositValue() internal pure override returns (uint256) {
        return 0;
    }

    /// The latest cutoff any listed pool has processed (settled or skipped): changes once per session.
    function _turnoverKey() internal view override returns (uint256 key) {
        uint256 n = _pools.length;
        for (uint256 i = 0; i < n; i++) {
            PoolInfo storage P = _pools[i];
            if (P.removed) continue;
            uint256 c = _settledCutoff(P.perp);
            if (c > key) key = c;
        }
    }

    /// Deposits wait while a removed pool still holds assets of the vault (new money must not buy the written-off
    /// part cheaply); the first deposit records each pool's reference value for the close guard.
    function _beforeDeposit() internal override {
        if (_recovering()) revert RecoveryPending();
        uint256 n = _pools.length;
        for (uint256 i = 0; i < n; i++) _captureRef(_pools[i].perp);
    }

    /// A removed (not abandoned) pool still being recovered.
    function _recovering() internal view returns (bool) {
        uint256 n = _pools.length;
        for (uint256 i = 0; i < n; i++) {
            PoolInfo storage P = _pools[i];
            if (P.removed && !P.abandoned && _poolRecovering(P)) return true;
        }
        return false;
    }

    /// The vault's own assets of a removed pool are not all home: stock not sold, an exit not brought home, an entry
    /// unfilled at the removal still unfilled, or shares of its position at the removal (all its shares once such an
    /// entry filled) not exited yet — while it holds any (a wiped tier gives nothing back).
    function _poolRecovering(PoolInfo storage P) internal view returns (bool) {
        if (P.stockLedger != 0 || _pexits[address(P.perp)].length != 0) return true;
        if (P.recoverShares == 0 && !P.fillPending) return false;
        if (P.fillPending && _positionOf(P.perp, P.tier).unfilled != 0) return true;
        return P.perp.sharesOf(address(this), P.tier) != 0;
    }

    /// A hedge exit of `shares` from a removed pool counts toward its recovery (first counting in the shares of
    /// entries that were unfilled at the removal, once they filled).
    function _recovered(PoolInfo storage P, uint256 shares) internal {
        if (P.fillPending && _positionOf(P.perp, P.tier).unfilled == 0) {
            P.recoverShares = P.perp.sharesOf(address(this), P.tier);
            P.fillPending = false;
        }
        uint256 r = P.recoverShares;
        P.recoverShares = r > shares ? r - shares : 0;
    }

    /// USDC + Σ over listed pools (loose stock + hedge position + entries not filled yet, at the pool's last close)
    /// − owed − pending. Removed pools count zero; exits in flight are left out.
    function _navNow() internal view override returns (uint256) {
        uint256 assets = _usdcHeld();
        uint256 n = _pools.length;
        for (uint256 i = 0; i < n; i++) {
            PoolInfo storage P = _pools[i];
            if (P.removed) continue;
            Pos memory p = _positionOf(P.perp, P.tier);
            assets += VaultMath.usd(_stockHeld(P) + p.tokLo + p.unfilled, _lastValue(P.perp), _oneUsdc, P.den, false);
        }
        uint256 owe = owedUsdc + pendingUsdc;
        return assets > owe ? assets - owe : 0;
    }

    // ------------------------------------------------------------------------------------------- internals

    function _pool(address pool) internal view returns (PoolInfo storage) {
        uint256 i = _poolIdx[pool];
        if (i == 0) revert UnknownPool();
        return _pools[i - 1];
    }

    function _activePool(address pool) internal view returns (PoolInfo storage P) {
        P = _pool(pool);
        if (P.removed) revert PoolIsRemoved();
    }

    function _lead() internal view returns (uint256 lead) {
        uint256 n = _pools.length;
        for (uint256 i = 0; i < n; i++) {
            PoolInfo storage P = _pools[i];
            if (P.removed) continue;
            uint256 l = _get(P.perp, P.perp.userLeadSecs.selector);
            if (l > lead) lead = l;
        }
    }

    /// The earliest cutoff C over the listed pools' scheduled days with C − L > now (L = the largest user lead), and
    /// each listed pool's first such day (its new cursor; 0 for a removed pool).
    function _session() internal view returns (uint256 key, uint256[] memory ds) {
        uint256 lead = _lead();
        key = type(uint256).max;
        uint256 n = _pools.length;
        ds = new uint256[](n);
        for (uint256 i = 0; i < n; i++) {
            PoolInfo storage P = _pools[i];
            if (P.removed) continue;
            uint256 c;
            (ds[i], c) = _firstOpen(P.perp, P.cursor, lead);
            if (c != 0 && c < key) key = c;
        }
        if (key == type(uint256).max) revert NoDayScheduled();
    }

    /// (true, S): every listed pool's last processed day is settled, all at cutoff S.
    function _commonClose() internal view returns (bool ok, uint256 S) {
        uint256 n = _pools.length;
        for (uint256 i = 0; i < n; i++) {
            PoolInfo storage P = _pools[i];
            if (P.removed) continue;
            uint256 ls = _lastSettled(P.perp);
            if (ls == 0) return (false, 0);
            (SharePotPerp.EpochState st,) = _state(P.perp, ls);
            if (st != SharePotPerp.EpochState.Settled) return (false, 0);
            uint256 c = _cutoff(P.perp, ls);
            if (!ok) {
                ok = true;
                S = c;
            } else if (c != S) {
                return (false, 0);
            }
        }
    }

    /// A listed pool's value at the common close (down, up); refuses an entry not filled or an exit not claimed.
    function _closeValue(PoolInfo storage P) internal returns (uint256 lo, uint256 hi) {
        SharePotPerp perp = P.perp;
        Pos memory p = _positionOf(perp, P.tier);
        if (p.unfilled != 0) revert EntryUnbooked();
        _requireNoExits(perp, P.tier, _pexits[address(perp)]);
        uint256 lv = _guarded(perp, _lastSettled(perp));
        uint256 s = _stockHeld(P);
        lo = VaultMath.usd(s + p.tokLo, lv, _oneUsdc, P.den, false);
        hi = VaultMath.usd(s + p.tokHi, lv, _oneUsdc, P.den, true);
    }

    function _stockHeld(PoolInfo storage P) internal view returns (uint256) {
        uint256 b = P.stock.balanceOf(address(this));
        return P.stockLedger < b ? P.stockLedger : b;
    }

    /// Enters `amount` of the vault's `P` stock into its hedge tier for the current perp day.
    function _enter(PoolInfo storage P, uint256 amount) internal {
        (, uint256 sent) = _perpDeposit(P.perp, P.tier, P.stock, amount);
        if (sent > P.stockLedger) revert NotOwnStock();
        P.stockLedger -= sent;
    }

    /// Before a perp request in `pool`: the record of the vault's exits there matches the pool, and no open session
    /// before the cutoff of the perp day the request goes into is one closeSession could price right now (sessions
    /// it cannot price yet — a pool late or skipped — do not block).
    function _checkPerpAction(address pool, PoolInfo storage P) internal view returns (uint256 cur) {
        _exitsInSync(P.perp, P.tier, _pexits[pool]);
        (bool ok, uint256 S) = _commonClose();
        if (ok) (, ok) = _blocker();
        cur = _perpCurrentDay(P.perp);
        _noEarlierOpen(_cutoff(P.perp, cur), ok, S);
    }

    /// The first listed pool a close waits for, and why (0: none): 1-4 its close is held by the guard
    /// (`CloseHeld` reasons), 5 its last processed day is not a settlement, 6 it is behind the others' close.
    /// `clear` = no pool blocks.
    function _blocker() internal view returns (address pool, bool clear) {
        (pool,) = _blockerWhy();
        clear = pool == address(0);
    }

    function _blockerWhy() internal view returns (address, uint8) {
        uint256 n = _pools.length;
        uint256 top;
        for (uint256 i = 0; i < n; i++) {
            PoolInfo storage P = _pools[i];
            if (P.removed) continue;
            uint256 c = _cutoff(P.perp, _lastSettled(P.perp));
            if (c > top) top = c;
        }
        for (uint256 i = 0; i < n; i++) {
            PoolInfo storage P = _pools[i];
            if (P.removed) continue;
            SharePotPerp perp = P.perp;
            uint256 ls = _lastSettled(perp);
            (SharePotPerp.EpochState st,) = _state(perp, ls);
            if (ls == 0 || st != SharePotPerp.EpochState.Settled) return (address(perp), 5);
            if (_cutoff(perp, ls) < top) return (address(perp), 6);
            (uint8 why,,) = _closeHold(perp, ls);
            if (why != 0) return (address(perp), why);
        }
        return (address(0), 0);
    }
}

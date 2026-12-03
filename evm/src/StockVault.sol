// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./VaultBase.sol";

/// SharePot Stock Vault — one per perp pool (evm/VAULT-SPEC.md, the Base port of programs/sharepot-vault).
///
/// Members deposit USDC and/or the pool's stock token and want ≤ 1x the stock: half USDC, half stock; when shorts are
/// crowded the keeper puts the stock half into the pool's Long 2x tier (= 1x), otherwise it is held as plain stock
/// (= 0.5x). Requests are priced together at the pool's next official close (`closeDay`, anyone): a request made in
/// the member window [cutoff(d−1) − L, cutoff(d) − L) of perp day d (L = the pool's userLeadSecs) is priced at a
/// settled close ≥ d. The keeper acts in the gap [cutoff − L, cutoff), where only the pool's registered vaults may
/// request.
///
/// What a keeper / desk can do is bounded on-chain: the vault's assets move only between its own USDC, its own
/// stock, its own position in its one tier, and the desk at a price within `tradeBoundBps` of the last close, within
/// the daily turnover cap. Never members' owed USDC or unpriced deposits; never above 1x (+ slack) through an entry
/// or a buy. Members are paid only what their priced withdrawals owe them, only to themselves.
///
/// Roles: the keeper alone enters / exits the perp (`perpEnter`, `perpExit`); a desk trade needs both: the desk sends
/// it (`trade`, msg.sender == desk) with the keeper's EIP-712 `Trade` authorization; the admin configures, tops up
/// and may cancel an entry (`perpCancel`: each cancel keeps the perp's entry fee). Anyone may close a day, claim the
/// vault's filled perp exits home (`perpClaim`, also when someone claimed one directly in the pool), and
/// trigger a member's claim (paid to the member).
contract StockVault is VaultBase {
    /// EIP-712 type of the keeper's authorization of a desk trade.
    bytes32 public constant TRADE_TYPEHASH =
        keccak256("Trade(bool buyStock,uint256 amountIn,uint256 amountOut,uint256 nonce,uint256 deadline)");

    SharePotPerp public immutable perp;
    IERC20V public immutable stock;
    /// The pool's Long 2x tier (long, c = 1).
    uint8 public immutable tier;
    /// The perp value is "close × issuer multiplier" in fixed point: USD per whole stock token = value / valueScale.
    uint256 public immutable valueScale;
    /// valueScale × 10^stock decimals.
    uint256 internal immutable _den;

    /// Stock the vault can explain (every movement through it, measured). Its books: min(ledger, balance).
    uint256 public stockLedger;
    PerpExit[] internal _pexits;
    /// First perp day whose member window may still be open (advanced lazily).
    uint256 internal _cursor;

    constructor(SharePotPerp perp_, IERC20V usdc_, uint8 tier_, uint256 valueScale_, address admin_, address keeper_, address desk_)
        VaultBase(usdc_, admin_, keeper_, desk_)
    {
        // a version 2 pool that lists this vault (deploy: setVaults with the vault's address before creating it)
        if (!_isV2(perp_) || !perp_.isVault(address(this))) revert BadConfig();
        if (tier_ >= perp_.tierCount()) revert BadConfig();
        SharePotPerp.Tier memory t = perp_.tierInfo(tier_);
        if (!t.isLong || t.c != 1) revert BadConfig();
        IERC20V s = IERC20V(address(perp_.token()));
        if (address(s) == address(usdc_)) revert BadConfig();
        uint8 sd = s.decimals();
        if (sd > MAX_DECIMALS) revert BadConfig();
        // a raw stock unit at value 1 is worth at most one USDC raw unit
        if (valueScale_ == 0 || valueScale_ * 10 ** sd < _oneUsdc) revert BadConfig();
        perp = perp_;
        stock = s;
        tier = tier_;
        valueScale = valueScale_;
        _den = valueScale_ * 10 ** sd;
    }

    // ------------------------------------------------------------------------------------------------ anyone

    /// Prices every open day ≤ the pool's latest settled day at its close. Needs: that day is the pool's last
    /// processed one and settled; every entry of the vault filled (no entry for a later day); every exit brought
    /// home (`perpClaim`).
    function closeDay() external nonReentrant {
        uint256 ls = _lastSettledDay(perp);
        _requireDue(ls);
        Pos memory p = _positionOf(perp, tier);
        if (p.unfilled != 0) revert EntryUnbooked();
        _requireNoExits(perp, tier, _pexits);
        uint256 v = _guarded(perp, ls);
        uint256 u = _usdcHeld();
        uint256 l = pendingUsdc + owedUsdc;
        CloseIn memory c = CloseIn({key: ls, value: v, aLo: u, aHi: u, lLo: l, lHi: l});
        // members' pending stock is netted out in tokens before the conversion (a vault holding only pending stock
        // is worth exactly 0, not −1 raw unit of rounding); a shortfall (books below pending) is a liability
        uint256 s = _stockHeld();
        uint256 ps = pendingStock;
        if (s + p.tokLo >= ps) c.aLo += _usd(s + p.tokLo - ps, v, false);
        else c.lHi += _usd(ps - s - p.tokLo, v, true);
        if (s + p.tokHi >= ps) c.aHi += _usd(s + p.tokHi - ps, v, true);
        else c.lLo += _usd(ps - s - p.tokHi, v, false);
        _close(c);
    }

    /// Admin: price and trade at the pool's last settled close whatever its move or the pool's dispute window (see
    /// `CloseHeld`); it becomes the guard's reference.
    function ackClose() external {
        _ackClose(perp);
    }

    /// The admin or the pool's guardian: never price or trade at the pool's last settled close; the vault waits for
    /// the next.
    function rejectClose() external {
        _rejectClose(perp);
    }

    /// Anyone (the keeper each run): the close guard's reference follows the pool (its newest trusted close).
    function syncGuard() external {
        _syncGuard(perp);
    }

    /// Brings the vault's filled perp exit of `day_` home and books its tokens: claims it if it is still in the pool
    /// (exactly its tokens must arrive), or, if someone claimed it directly in the pool (permissionless; the tokens
    /// were paid to the vault), books them once they are in the vault beyond what its books explain.
    function perpClaim(uint256 day_) external nonReentrant {
        (uint256 tokens, uint256 base) = _homeExit(perp, tier, stock, _pexits, day_, stockLedger);
        stockLedger = base + tokens;
    }

    // ------------------------------------------------------------------------------------------------ keeper

    /// Keeper: enters `amount` of the vault's own stock into its tier for the current perp day. Never members'
    /// pending stock; the vault's exposure after it stays ≤ 1x (+ slack).
    function perpEnter(uint256 amount) external nonReentrant onlyKeeper {
        if (amount == 0) revert Zero();
        _onceADay(perp, _checkPerpAction());
        if (amount > _ownStock()) revert NotOwnStock();
        _exposureGuard(amount, _tradeValue(perp));
        (, uint256 sent) = _perpDeposit(perp, tier, stock, amount);
        _ledgerOut(sent);
    }

    /// Keeper: queues `shares` of the vault's position to exit at the current perp day's close (as often as needed:
    /// withdrawals may need a second exit the same day).
    function perpExit(uint256 shares) external nonReentrant onlyKeeper {
        if (shares == 0) revert Zero();
        _checkPerpAction();
        uint256 d = perp.requestRedeem(tier, shares);
        _mirror(perp, tier, _pexits, d);
        emit PerpExitRequested(address(perp), d, shares);
    }

    /// Admin only (emergencies: each cancel keeps the perp's entry fee, so a keeper looping enter + cancel could
    /// bleed the vault): takes back `amount` (0 = all) of the vault's entry waiting for the current perp day.
    function perpCancel(uint256 amount) external nonReentrant onlyAdmin {
        _checkPerpAction();
        (, uint256 got) = _perpCancel(perp, tier, stock, amount);
        stockLedger += got;
    }

    // -------------------------------------------------------------------------------------------------- desk

    /// The desk (msg.sender) trades with the vault as the keeper (or the admin) authorized (`Trade`, EIP-712):
    /// `buyStock`: the vault pays `amountIn` USDC and receives `amountOut` stock; else the vault pays `amountIn`
    /// stock and receives `amountOut` USDC. Measured on what actually moved: price within tradeBoundBps of the last
    /// close (in the vault's favour), own assets only (never owed USDC or pending deposits), turnover cap, and a buy
    /// leaves the vault ≤ 1x (+ slack).
    function trade(
        bool buyStock,
        uint256 amountIn,
        uint256 amountOut,
        uint256 nonce,
        uint256 deadline,
        bytes calldata keeperSig
    ) external nonReentrant {
        _useKeeperAuth(
            keccak256(abi.encode(TRADE_TYPEHASH, buyStock, amountIn, amountOut, nonce, deadline)), nonce, deadline, keeperSig
        );
        uint256 lv = _tradeValue(perp);
        if (lv == 0) revert NoPrice();
        if (amountIn == 0 || amountOut == 0) revert Zero();
        uint256 nav = _navNow();
        if (buyStock) {
            if (amountIn > _ownUsdc()) revert SpendsOwed();
            uint256 got = _pull(stock, msg.sender, amountOut);
            uint256 paid = _push(usdc, msg.sender, amountIn);
            if (got == 0) revert Zero();
            VaultMath.checkBuyPrice(paid, _usd(got, lv, false), tradeBoundBps);
            _useTurnover(nav, paid);
            usdcLedger -= paid;
            stockLedger += got;
            _exposureGuard(0, lv);
            emit Traded(address(perp), true, paid, got);
        } else {
            if (amountIn > _ownStock()) revert NotOwnStock();
            uint256 u0 = usdc.balanceOf(address(this));
            uint256 sent = _push(stock, msg.sender, amountIn);
            uint256 got = _pull(usdc, msg.sender, amountOut);
            if (sent == 0) revert Zero();
            VaultMath.checkSellPrice(got, _usd(sent, lv, true), tradeBoundBps);
            _useTurnover(nav, _countedSale(got, u0, _unitTolerance(_usd(1, lv, true))));
            _ledgerOut(sent);
            usdcLedger += got;
            emit Traded(address(perp), false, sent, got);
        }
    }

    // ------------------------------------------------------------------------------------------------- views

    function stockHeld() external view returns (uint256) {
        return _stockHeld();
    }

    /// Stock held net of members' pending stock deposits: the only stock a trade or an entry may use.
    function ownStock() external view returns (uint256) {
        return _ownStock();
    }

    function position() external view returns (Pos memory) {
        return _positionOf(perp, tier);
    }

    function exits() external view returns (PerpExit[] memory) {
        return _pexits;
    }

    /// USDC raw units of `x` raw stock units at perp value `value`.
    function usdOf(uint256 x, uint256 value, bool up) external view returns (uint256) {
        return _usd(x, value, up);
    }

    /// The perp day a member request made now belongs to (NoDayScheduled if none).
    function requestDay() external view returns (uint256 d) {
        uint256 c;
        (d, c) = _firstOpen(perp, _cursor, _get(perp, perp.userLeadSecs.selector));
        if (c == 0) revert NoDayScheduled();
    }

    // ------------------------------------------------------------------------------------------------ hooks

    function _domainName() internal pure override returns (string memory) {
        return "SharePot StockVault";
    }

    function _requestKey() internal override returns (uint256 d) {
        uint256 c;
        (d, c) = _firstOpen(perp, _cursor, _get(perp, perp.userLeadSecs.selector));
        if (c == 0) revert NoDayScheduled();
        _cursor = d;
    }

    function _pullStockDeposit(address from, uint256 amount) internal override returns (uint256 got) {
        // before the pool's first close stock has no value for the $1 minimum and the cap
        if (_lastValue(perp) == 0) revert NoPrice();
        got = _pull(stock, from, amount);
        stockLedger += got;
    }

    function _stockUsd(uint256 x, uint256 value, bool up) internal view override returns (uint256) {
        return x == 0 ? 0 : _usd(x, value, up);
    }

    function _depositValue() internal view override returns (uint256) {
        return _lastValue(perp);
    }

    function _turnoverKey() internal view override returns (uint256) {
        return _settledCutoff(perp);
    }

    function _beforeDeposit() internal override {
        _captureRef(perp);
    }

    /// Books (USDC, stock) + the position at the pool's last close (booked/filled shares, entries not filled yet)
    /// − owed − pending deposits. Exits in flight are left out (they come back as stock before they are sold).
    function _navNow() internal view override returns (uint256) {
        uint256 lv = _lastValue(perp);
        Pos memory p = _positionOf(perp, tier);
        uint256 tok = _stockHeld() + p.tokLo + p.unfilled;
        uint256 ps = pendingStock;
        uint256 assets = _usdcHeld() + (tok > ps ? _usd(tok - ps, lv, false) : 0);
        uint256 owe = owedUsdc + pendingUsdc + (tok < ps ? _usd(ps - tok, lv, true) : 0);
        return assets > owe ? assets - owe : 0;
    }

    // ------------------------------------------------------------------------------------------- internals

    function _usd(uint256 x, uint256 value, bool up) internal view returns (uint256) {
        return VaultMath.usd(x, value, _oneUsdc, _den, up);
    }

    function _stockHeld() internal view returns (uint256) {
        uint256 b = stock.balanceOf(address(this));
        return stockLedger < b ? stockLedger : b;
    }

    function _ownStock() internal view returns (uint256) {
        uint256 h = _stockHeld();
        return h > pendingStock ? h - pendingStock : 0;
    }

    /// Only stock the books explain may leave.
    function _ledgerOut(uint256 sent) internal {
        if (sent > stockLedger) revert NotOwnStock();
        stockLedger -= sent;
    }

    /// 1x: the vault's tokens in Long 2x after this entry (booked, rounded up, + entries not filled + `amount`) are
    /// worth at most its own USDC (held − owed − pending) × (1 + slack), at the last close. Holding X in Long 2x and
    /// X in USDC is exactly 1x.
    function _exposureGuard(uint256 amount, uint256 lv) internal view {
        if (lv == 0) revert NoPrice();
        Pos memory p = _positionOf(perp, tier);
        uint256 exposure = _usd(p.tokHi + p.unfilled + amount, lv, true);
        if (exposure > VaultMath.mulDiv(_ownUsdc(), BPS + exposureSlackBps, BPS)) revert ExposureTooHigh();
    }

    /// Before a perp request: the record of the vault's exits matches the pool, and no open day before the perp day
    /// the request goes into is one closeDay could price right now (the pool's last processed day is settled and
    /// covers it). Days it cannot price yet (not settled, rolled by a skip, or settled but followed by a skip) do
    /// not block: they are priced together with the next settled day.
    function _checkPerpAction() internal view returns (uint256 cur) {
        _exitsInSync(perp, tier, _pexits);
        cur = _perpCurrentDay(perp);
        uint256 ls = _lastSettled(perp);
        bool priceable = ls != 0 && _skipRun(perp) == 0;
        uint8 why;
        if (priceable) (why,,) = _closeHold(perp, ls);
        _noEarlierOpen(cur, priceable && why == 0, ls);
    }
}

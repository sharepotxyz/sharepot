// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {SharePotPerp} from "../src/SharePotPerp.sol";
import {MockStock} from "../src/MockStock.sol";
import {StockVault} from "../src/StockVault.sol";
import {StableVault} from "../src/StableVault.sol";
import {VaultBase, IERC20V} from "../src/VaultBase.sol";
import "../src/VaultMath.sol";
import "../src/VaultPools.sol";

/// Three v2 pools (NVDAc, TSLAc, METAc: 8 decimals, values with 8 decimals, $100 a token at the start) on one daily
/// calendar, a mock USDC (6 decimals), the stock vault of pool 0 (its Long 2x tier) and the stable vault of all three
/// (their hedge tier; it is every pool's treasury). Every pool lists both vaults it has; user lead 20 minutes.
/// Times: perp day d closes at T0 + d days; `atMember(d)` is inside day d's member window, `atGap(d)` inside the
/// keeper's gap before day d's cutoff.
abstract contract VaultFixture is Test {
    MockStock usdc;
    MockStock[3] stocks;
    SharePotPerp[3] pools;
    StockVault sv;
    StableVault st;

    address admin = address(this);
    address operator = makeAddr("operator");
    uint256 constant KEEPER_PK = 0xBEEF01;
    uint256 constant OTHER_PK = 0xBEEF02;
    address keeper;
    address desk = makeAddr("desk");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    address mallory = makeAddr("mallory");
    address p1 = makeAddr("p1");
    address p2 = makeAddr("p2");

    uint8 constant LONG2 = 0;
    uint8 constant HEDGE = 1;
    uint8 constant SHORT1 = 2;
    uint8 constant SHORT2 = 3;

    uint64 constant T0 = 1_700_000_000;
    uint64 constant LEAD = 1200;
    uint256 constant USD = 1e6;
    uint256 constant TOK = 1e8;
    uint256 constant SCALE = 1e8;
    /// Days scheduled at the start; `calendar()` keeps ~25 days ahead as time moves (the pool allows 30).
    uint256 constant DAYS = 29;
    /// The pools' dispute window (as deployed); the unit tests' admin proposes and settles at once and the vaults
    /// price a close no sooner than MIN_WAIT after its proposal (their guard's floor).
    uint64 constant DISPUTE = 6 hours;
    uint256 constant MIN_WAIT = 1 hours;

    uint256 nonce = 1;

    function setUp() public virtual {
        vm.warp(T0);
        keeper = vm.addr(KEEPER_PK);
        usdc = new MockStock("USD Coin (test)", "USDC", 6);
        string[3] memory sym = ["NVDAc", "TSLAc", "METAc"];
        for (uint256 i = 0; i < 3; i++) {
            stocks[i] = new MockStock(sym[i], sym[i], 8);
            pools[i] = newPool(stocks[i]);
        }
        st = new StableVault(IERC20V(address(usdc)), admin, keeper, desk);
        // the stock vault checks the pool lists it: list its address before creating it (as the deploy script does)
        address svAt = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        for (uint256 i = 0; i < 3; i++) {
            pools[i].setTreasury(address(st));
            pools[i].setUserLead(LEAD);
            address[] memory vs = new address[](i == 0 ? 2 : 1);
            vs[0] = address(st);
            if (i == 0) vs[1] = svAt;
            pools[i].setVaults(vs);
        }
        sv = new StockVault(pools[0], IERC20V(address(usdc)), LONG2, SCALE, admin, keeper, desk);
        require(address(sv) == svAt, "predicted address");
        for (uint256 i = 0; i < 3; i++) st.addPool(pools[i], SCALE);
        if (deployedParams()) {
            setRates(10, 10);
            st.configure(8, 10_000);
        }
        address[7] memory who = [alice, bob, carol, mallory, p1, p2, desk];
        for (uint256 k = 0; k < who.length; k++) {
            usdc.mint(who[k], 100_000_000 * USD);
            vm.startPrank(who[k]);
            usdc.approve(address(sv), type(uint256).max);
            usdc.approve(address(st), type(uint256).max);
            for (uint256 i = 0; i < 3; i++) {
                stocks[i].mint(who[k], 10_000_000 * TOK);
                stocks[i].approve(address(sv), type(uint256).max);
                stocks[i].approve(address(st), type(uint256).max);
                stocks[i].approve(address(pools[i]), type(uint256).max);
            }
            vm.stopPrank();
        }
        usdc.mint(admin, 1_000_000 * USD);
        usdc.approve(address(sv), type(uint256).max);
        usdc.approve(address(st), type(uint256).max);
    }

    function newPool(MockStock s) internal returns (SharePotPerp p) {
        uint8[] memory cs = new uint8[](4);
        bool[] memory longs = new bool[](4);
        cs[0] = 1;
        longs[0] = true; // long 2x
        cs[1] = 1; // hedge
        cs[2] = 2; // short 1x
        cs[3] = 3; // short 2x
        p = new SharePotPerp(address(s), admin, operator, address(0), admin, 0, 0, DISPUTE, cs, longs, HEDGE);
        uint64[] memory cutoffs = new uint64[](DAYS);
        for (uint256 i = 0; i < DAYS; i++) cutoffs[i] = uint64(T0 + (i + 1) * 1 days);
        vm.prank(operator);
        p.schedule(cutoffs);
    }

    // ------------------------------------------------------------------------------------------------ time

    function cutoff(uint256 d) internal pure returns (uint256) {
        return T0 + d * 1 days;
    }

    function at(uint256 t) internal {
        require(vm.getBlockTimestamp() <= t, "time goes forward only");
        vm.warp(t);
        calendar();
    }

    /// The operator keeps daily cutoffs scheduled about 25 days ahead in every pool.
    function calendar() internal {
        for (uint256 i = 0; i < 3; i++) calendarOf(i);
    }

    function calendarOf(uint256 i) internal {
        uint256 last = pools[i].lastScheduled();
        uint256 n = 0;
        while (cutoff(last + n + 1) < vm.getBlockTimestamp() + 25 days) n++;
        if (n == 0) return;
        uint64[] memory cs = new uint64[](n);
        for (uint256 k = 0; k < n; k++) cs[k] = uint64(cutoff(last + k + 1));
        vm.prank(operator);
        pools[i].schedule(cs);
    }

    /// Inside day d's member window (and the pools' user window); no-op once past it.
    function atMember(uint256 d) internal {
        uint256 t = cutoff(d) - LEAD - 1 hours;
        if (t > vm.getBlockTimestamp()) at(t);
    }

    /// In day d's keeper gap: members and pool users are closed for day d, the vaults are not.
    function atGap(uint256 d) internal {
        uint256 t = cutoff(d) - LEAD / 2;
        if (t > vm.getBlockTimestamp()) at(t);
    }

    /// Day 1 settles at $100 in every pool with no vault activity, so every later step has a last close.
    function opened() internal {
        atMember(1);
        settleAll(1, val(100));
    }

    function setRates(uint16 fee, uint16 funding) internal {
        for (uint256 i = 0; i < 3; i++) pools[i].setRates(fee, funding);
    }

    function val(uint256 dollars) internal pure returns (uint256) {
        return dollars * SCALE;
    }

    // ------------------------------------------------------------------------------------------------ pools

    /// The admin proposes day d's close and settles it an hour later (the vaults' floor; the admin may settle within
    /// the pool's dispute window).
    function settle(uint256 i, uint256 d, uint256 value) internal {
        if (vm.getBlockTimestamp() < cutoff(d)) at(cutoff(d));
        pools[i].propose(d, value, keccak256(abi.encode(i, d, value)));
        at(vm.getBlockTimestamp() + MIN_WAIT);
        pools[i].settle(d);
    }

    function settleAll(uint256 d, uint256 value) internal {
        if (vm.getBlockTimestamp() < cutoff(d)) at(cutoff(d));
        for (uint256 i = 0; i < 3; i++) pools[i].propose(d, value, keccak256(abi.encode(i, d, value)));
        at(vm.getBlockTimestamp() + MIN_WAIT);
        for (uint256 i = 0; i < 3; i++) pools[i].settle(d);
    }

    /// The parameters the pools and vaults are deployed with (fee 10 bps, funding 10 bps, stable turnover 10 000):
    /// the invariant suites; the unit tests keep fee and funding at 0 for exact numbers.
    function deployedParams() internal pure virtual returns (bool) {
        return false;
    }

    function skip(uint256 i, uint256 d) internal {
        if (vm.getBlockTimestamp() < cutoff(d)) at(cutoff(d));
        pools[i].skip(d);
    }

    function pdep(address who, uint256 i, uint8 tier, uint256 amt) internal returns (uint256) {
        vm.prank(who);
        return pools[i].requestDeposit(tier, amt);
    }

    function pred(address who, uint256 i, uint8 tier, uint256 sh) internal returns (uint256) {
        vm.prank(who);
        return pools[i].requestRedeem(tier, sh);
    }

    // ----------------------------------------------------------------------------------------------- members

    function dep(VaultBase v, address who, uint256 u, uint256 s) internal returns (uint256) {
        vm.prank(who);
        return v.deposit(u, s);
    }

    function wd(VaultBase v, address who, uint256 sh) internal returns (uint256) {
        vm.prank(who);
        return v.withdraw(sh);
    }

    function claimOf(VaultBase v, address who) internal returns (uint256) {
        return v.claim(who);
    }

    /// Shares of `who` including a priced, unbooked deposit (what syncMember would book).
    function sharesOf(VaultBase v, address who) internal returns (uint256) {
        v.syncMember(who);
        return v.member(who).shares;
    }

    function owedOf(VaultBase v, address who) internal returns (uint256) {
        v.syncMember(who);
        return v.member(who).owedUsdc;
    }

    // ------------------------------------------------------------------------------------------------ keeper

    function sigFor(VaultBase v, uint256 pk, bytes32 structHash) internal view returns (bytes memory) {
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", v.domainSeparator(), structHash));
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, vv);
    }

    function tradeSig(uint256 pk, bool buy, uint256 ain, uint256 aout, uint256 n, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        return sigFor(sv, pk, keccak256(abi.encode(sv.TRADE_TYPEHASH(), buy, ain, aout, n, deadline)));
    }

    /// Stock vault: the desk buys/sells as the keeper authorized.
    function buy(uint256 usdcIn, uint256 stockOut) internal {
        uint256 n = nonce++;
        uint256 dl = vm.getBlockTimestamp() + 600;
        bytes memory sig = tradeSig(KEEPER_PK, true, usdcIn, stockOut, n, dl);
        vm.prank(desk);
        sv.trade(true, usdcIn, stockOut, n, dl, sig);
    }

    function sell(uint256 stockIn, uint256 usdcOut) internal {
        uint256 n = nonce++;
        uint256 dl = vm.getBlockTimestamp() + 600;
        bytes memory sig = tradeSig(KEEPER_PK, false, stockIn, usdcOut, n, dl);
        vm.prank(desk);
        sv.trade(false, stockIn, usdcOut, n, dl, sig);
    }

    function enter(uint256 amount) internal {
        vm.prank(keeper);
        sv.perpEnter(amount);
    }

    function exitPerp(uint256 shares) internal returns (uint256) {
        vm.prank(keeper);
        sv.perpExit(shares);
        PerpExit[] memory xs = sv.exits();
        return xs.length == 0 ? 0 : xs[xs.length - 1].day;
    }

    function hedgeBuy(uint256 i, uint256 usdcIn, uint256 stockOut) internal {
        uint256 n = nonce++;
        uint256 dl = vm.getBlockTimestamp() + 600;
        bytes memory sig = sigFor(
            st, KEEPER_PK, keccak256(abi.encode(st.HEDGE_BUY_TYPEHASH(), address(pools[i]), usdcIn, stockOut, n, dl))
        );
        vm.prank(desk);
        st.hedgeBuy(address(pools[i]), usdcIn, stockOut, n, dl, sig);
    }

    function hedgeExit(uint256 i, uint256 shares) internal {
        uint256 n = nonce++;
        uint256 dl = vm.getBlockTimestamp() + 600;
        bytes memory sig =
            sigFor(st, KEEPER_PK, keccak256(abi.encode(st.HEDGE_EXIT_TYPEHASH(), address(pools[i]), shares, n, dl)));
        vm.prank(desk);
        st.hedgeExit(address(pools[i]), shares, n, dl, sig);
    }

    function deskSell(uint256 i, uint256 amountIn, uint256 amountOut) internal {
        vm.prank(desk);
        st.deskSell(address(pools[i]), amountIn, amountOut);
    }

    // ------------------------------------------------------------------------------------------------ values

    /// Stock vault: the USDC worth of `x` raw tokens at value `v` (down).
    function usdAt(uint256 x, uint256 v) internal pure returns (uint256) {
        return x * v * USD / (SCALE * TOK);
    }

    /// Raw tokens a buy of `u` USDC may get at the top of the bound (the fewest the bound accepts).
    function tokForBuy(uint256 u, uint256 v, uint16 bound) internal pure returns (uint256 g) {
        g = u * 10_000 * SCALE * TOK / ((10_000 + bound) * v * USD);
        while (VaultMath.mulDiv(usdAt(g, v), 10_000 + bound, 10_000) < u) g++;
    }

    /// USDC a sale of `x` raw tokens must at least get (the bottom of the bound).
    function usdForSell(uint256 x, uint256 v, uint16 bound) internal pure returns (uint256) {
        return VaultMath.mulDivUp(VaultMath.mulDivUp(x, v * USD, SCALE * TOK), 10_000 - bound, 10_000);
    }

    /// The stock vault's true value at `v`: its books + position − owed − pending (as close prices it, down).
    function svNav(uint256 v) internal view returns (uint256) {
        StockVault.Pos memory p = sv.position();
        uint256 a = sv.usdcHeld() + usdAt(sv.stockHeld() + p.tokLo + p.unfilled, v);
        uint256 l = sv.owedUsdc() + sv.pendingUsdc() + usdAt(sv.pendingStock(), v);
        return a > l ? a - l : 0;
    }

    /// The stable vault's value at each pool's last close (down).
    function stNav() internal view returns (uint256) {
        uint256 a = st.usdcHeld();
        for (uint256 i = 0; i < 3; i++) {
            StableVault.Pos memory p = st.position(address(pools[i]));
            a += usdAt(st.stockHeld(address(pools[i])) + p.tokLo + p.unfilled, pools[i].lastValue());
        }
        uint256 l = st.owedUsdc() + st.pendingUsdc();
        return a > l ? a - l : 0;
    }

    function expectErr(bytes4 sel) internal {
        vm.expectRevert(sel);
    }
}

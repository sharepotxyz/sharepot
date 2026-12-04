// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./VaultFixture.sol";

/// The stable vault (one for the three pools, their hedge tier, every pool's treasury): the Solana stable-vault
/// tests ported, and the multi-pool sessions (keyed by cutoff, priced once every pool settled the same close, a late
/// or skipped pool, a pool removed for good).
contract StableVaultTest is VaultFixture {
    function closeAll(uint256 d, uint256 value) internal {
        settleAll(d, value);
        st.closeSession();
    }

    // ---------------------------------------------------------------------------------------------- pools

    /// A pool the stable vault may list: version 2, the vault its treasury and in its vault list.
    function ready(SharePotPerp p) internal returns (SharePotPerp) {
        p.setTreasury(address(st));
        address[] memory vs = new address[](1);
        vs[0] = address(st);
        p.setVaults(vs);
        return p;
    }

    function test_addPool_checks_andOnePoolPerToken() public {
        assertEq(st.poolCount(), 3);
        StableVault.PoolInfo memory p = st.poolAt(1);
        assertEq(address(p.perp), address(pools[1]));
        assertEq(address(p.stock), address(stocks[1]));
        assertEq(p.tier, HEDGE);
        assertFalse(p.removed);
        vm.expectRevert(BadConfig.selector);
        st.addPool(pools[0], SCALE); // listed already
        SharePotPerp again = ready(newPool(stocks[0]));
        vm.expectRevert(BadConfig.selector);
        st.addPool(again, SCALE); // one pool per stock token
        SharePotPerp onUsdc = ready(newPool(usdc));
        vm.expectRevert(BadConfig.selector);
        st.addPool(onUsdc, SCALE);
        MockStock m = new MockStock("M", "M", 8);
        SharePotPerp pm = ready(newPool(m));
        vm.expectRevert(BadConfig.selector);
        st.addPool(pm, 0);
        vm.prank(keeper);
        vm.expectRevert(NotAdmin.selector);
        st.addPool(pm, SCALE);
        for (uint256 i = 3; i < 10; i++) st.addPool(ready(newPool(new MockStock("X", "X", 8))), SCALE);
        vm.expectRevert(TooManyPools.selector);
        st.addPool(pm, SCALE);
        vm.expectRevert(UnknownPool.selector);
        st.removePool(address(pm));
    }

    /// Audit (Base, whitebox #4 of the lows): only a version 2 pool whose treasury is this vault and that lists it.
    function test_addPool_needsAV2PoolThatMadeTheVaultItsTreasuryAndListsIt() public {
        MockStock m = new MockStock("M", "M", 8);
        SharePotPerp pm = newPool(m);
        vm.expectRevert(BadConfig.selector); // treasury: the admin, not the vault
        st.addPool(pm, SCALE);
        pm.setTreasury(address(st));
        vm.expectRevert(BadConfig.selector); // not in its vault list (refused in the user lead)
        st.addPool(pm, SCALE);
        address[] memory vs = new address[](1);
        vs[0] = address(st);
        pm.setVaults(vs);
        FakeV1 v1 = new FakeV1(address(m), address(st));
        vm.expectRevert(BadConfig.selector); // a version 1 pool (no VERSION, no user lead)
        st.addPool(SharePotPerp(address(v1)), SCALE);
        FakeV2 v2 = new FakeV2(address(m), address(st));
        vm.expectRevert(BadConfig.selector); // a version 2 pool: only its treasury is fee-free, the vault would pay (fees review F2)
        st.addPool(SharePotPerp(address(v2)), SCALE);
        st.addPool(pm, SCALE);
        assertEq(st.poolCount(), 4);
    }

    function test_stockDepositsRefused_usdcOnly() public {
        opened();
        atMember(2);
        vm.expectRevert(StockIntoStable.selector);
        dep(st, alice, 10 * USD, TOK);
        dep(st, alice, 10 * USD, 0);
    }

    // ------------------------------------------------------------------------------------------- sessions

    /// A request belongs to the session of the earliest cutoff whose member window is open; the member lead is the
    /// largest user lead of the pools.
    function test_sessionsAreKeyedByCutoff_leadIsTheLargest() public {
        opened();
        assertEq(st.memberLead(), LEAD);
        pools[1].setUserLead(1800);
        assertEq(st.memberLead(), 1800);
        at(cutoff(2) - 1801);
        assertEq(dep(st, alice, 10 * USD, 0), cutoff(2));
        at(cutoff(2) - 1800); // still open in pool 0 (lead 1200), closed in pool 1: the next session
        assertEq(st.requestSession(), cutoff(3));
        assertEq(dep(st, bob, 10 * USD, 0), cutoff(3));
    }

    /// Pools with their own day numbers (here a pool whose day 1 is the others' day 2) share sessions by cutoff.
    function test_poolsWithDifferentDayNumbers_shareSessionsByCutoff() public {
        MockStock m = new MockStock("AMZNc", "AMZNc", 8);
        uint8[] memory cs = new uint8[](2);
        bool[] memory longs = new bool[](2);
        cs[0] = 1;
        longs[0] = true;
        cs[1] = 1;
        SharePotPerp late = new SharePotPerp(address(m), admin, operator, address(0), address(st), 0, 0, DISPUTE, cs, longs, 1);
        address[] memory vs = new address[](1);
        vs[0] = address(st);
        late.setVaults(vs);
        uint64[] memory cut = new uint64[](20);
        for (uint256 i = 0; i < 20; i++) cut[i] = uint64(cutoff(i + 2)); // its day 1 closes with the others' day 2
        late.schedule(cut);
        late.setUserLead(LEAD);
        st.addPool(late, SCALE);
        opened(); // the three pools settle their day 1; the new pool has no day at cutoff(1)
        atMember(2);
        assertEq(dep(st, alice, 1_000 * USD, 0), cutoff(2));
        settleAll(2, val(100));
        (bool ok,) = st.commonClose();
        assertFalse(ok); // the new pool has not settled its day 1 (= cutoff(2))
        vm.expectRevert(NotLatestClose.selector);
        st.closeSession();
        late.propose(1, val(100), bytes32(0));
        at(vm.getBlockTimestamp() + MIN_WAIT);
        late.settle(1);
        (bool ok2, uint256 S) = st.commonClose();
        assertTrue(ok2);
        assertEq(S, cutoff(2));
        st.closeSession();
        assertEq(st.day(cutoff(2)).pricedAt, cutoff(2));
        assertEq(sharesOf(st, alice), 1_000 * USD * 1e6);
    }

    /// A late pool makes the session wait; meanwhile the keeper may act (the session cannot be priced, so it does not
    /// block); once every pool settled the same close, sessions before the current day block the keeper until
    /// closed; an entry made meanwhile delays the pricing to the next common close (later, never earlier).
    function test_aLatePoolMakesTheSessionWait_thenItIsPricedAtTheNextCommonClose() public {
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        atMember(3);
        dep(st, bob, 500 * USD, 0);
        settle(0, 3, val(100));
        settle(1, 3, val(100)); // pool 2 is late
        vm.expectRevert(NotLatestClose.selector);
        st.closeSession();
        atGap(4);
        hedgeBuy(0, 500 * USD, 5 * TOK); // allowed: session 3 cannot be priced now
        settle(2, 3, val(100));
        (bool ok, uint256 S) = st.commonClose();
        assertTrue(ok);
        assertEq(S, cutoff(3));
        // session 3 can be priced now: no keeper action into day 4 of any pool before it is
        uint256 n = nonce++;
        uint256 dl = vm.getBlockTimestamp() + 600;
        bytes memory sig =
            sigFor(st, KEEPER_PK, keccak256(abi.encode(st.HEDGE_BUY_TYPEHASH(), address(pools[1]), 100 * USD, TOK, n, dl)));
        vm.prank(desk);
        vm.expectRevert(EarlierDayOpen.selector);
        st.hedgeBuy(address(pools[1]), 100 * USD, TOK, n, dl, sig);
        // ...but the entry made before is not filled: the close waits for the next common close
        vm.expectRevert(EntryUnbooked.selector);
        st.closeSession();
        closeAll(4, val(100));
        assertEq(st.day(cutoff(3)).pricedAt, cutoff(4));
        assertEq(sharesOf(st, bob), 500 * USD * 1e6);
    }

    /// A day skipped in one pool rolls the session into the next common close.
    function test_aSkipInOnePoolRollsTheSession() public {
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        settle(0, 2, val(100));
        settle(1, 2, val(100));
        skip(2, 2);
        vm.expectRevert(NotLatestClose.selector);
        st.closeSession();
        atMember(3);
        dep(st, bob, 10 * USD, 0); // session 3 in the meantime
        closeAll(3, val(100));
        assertEq(st.day(cutoff(2)).pricedAt, cutoff(3));
        assertEq(st.day(cutoff(3)).pricedAt, cutoff(3));
    }

    /// The admin's way out when one pool is stuck for good: remove it. It stops gating sessions; its assets count
    /// zero (written off); deposits pending at the removal are paid back; what comes back from it later is booked
    /// when it arrives; one-way.
    function test_removePool_isTheWayOutOfAStuckPool() public {
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        atGap(3);
        hedgeBuy(2, 500 * USD, 5 * TOK); // half in pool 2
        settleAll(3, val(100));
        atMember(4);
        dep(st, bob, 1_000 * USD, 0);
        settle(0, 4, val(100));
        settle(1, 4, val(100)); // pool 2 never settles again
        vm.expectRevert(NotLatestClose.selector);
        st.closeSession();
        vm.prank(keeper);
        vm.expectRevert(NotAdmin.selector);
        st.removePool(address(pools[2]));
        st.removePool(address(pools[2]));
        vm.expectRevert(PoolIsRemoved.selector);
        st.removePool(address(pools[2]));
        vm.expectRevert(BadConfig.selector);
        st.addPool(pools[2], SCALE); // one-way
        assertEq(st.refundThrough(), cutoff(4)); // bob's pending deposit is paid back, not priced
        st.closeSession();
        assertEq(st.day(cutoff(4)).nav, 500 * USD); // pool 2's $500 written off
        assertEq(st.day(cutoff(4)).navHi, 500 * USD); // the same for everyone
        assertEq(st.day(cutoff(4)).refunded, 1_000 * USD);
        assertEq(sharesOf(st, bob), 0);
        assertEq(st.claim(bob), 1_000 * USD);
        // no new entries into it; its hedge can still come apart (admin alone) and come home
        atGap(5);
        vm.prank(keeper);
        vm.expectRevert(PoolIsRemoved.selector);
        st.perpEnter(address(pools[2]), 1);
        uint256 sh = pools[2].sharesOf(address(st), HEDGE);
        st.hedgeExit(address(pools[2]), sh, 0, 0, "");
        settle(2, 4, val(100));
        settle(2, 5, val(100)); // the pool comes back to life after all
        st.perpClaim(address(pools[2]), 5);
        assertEq(st.stockHeld(address(pools[2])), 5 * TOK);
        uint256 nav0 = st.navNow();
        deskSell(2, 5 * TOK, 500 * USD); // recovered: booked as it arrives
        assertEq(st.navNow(), nav0 + 500 * USD);
    }

    // ----------------------------------------------------------------------------------------- full cycle

    /// Deposit → close → hedgeBuy → a long 2x user matches it → up and down closes: the NAV moves only by funding
    /// (no price exposure) → withdraw → hedgeExit (desk + keeper) → close waits for the claim → deskSell → claim.
    function test_fullCycleIsPriceNeutral() public {
        setRates(0, 50); // funding 0.5 %/day at full imbalance
        opened();
        atMember(2);
        dep(st, alice, 10_000 * USD, 0);
        dep(st, bob, 5_000 * USD, 0);
        closeAll(2, val(100));
        assertEq(st.lastNav(), 15_000 * USD);
        atMember(3);
        pdep(p1, 0, LONG2, 200 * TOK);
        atGap(3);
        vm.prank(p2);
        vm.expectRevert(SharePotPerp.UserWindowClosed.selector);
        pools[0].requestDeposit(LONG2, TOK);
        hedgeBuy(0, 15_000 * USD, 150 * TOK);
        settleAll(3, val(100));
        assertApproxEqAbs(stNav(), 15_000 * USD, 2);
        uint256 after_ = st.lastNav();
        uint256[2] memory prices = [uint256(110), 93];
        uint256[2] memory funding = [uint256(10_710_000), 16_530_000]; // by hand from the pool's formula
        for (uint256 k = 0; k < 2; k++) {
            uint256 d = 4 + k;
            atMember(d);
            dep(st, carol, USD, 0); // a $1 request so that there is a session to price
            settle(0, d, val(prices[k]));
            settle(1, d, val(100));
            settle(2, d, val(100));
            st.closeSession();
            uint256 nav = st.day(cutoff(d)).nav;
            assertApproxEqAbs(int256(nav) - int256(after_), int256(funding[k]), 60_000);
            after_ = st.lastNav();
        }
        // alice leaves; the desk + keeper take a bit more than her part of the hedge apart
        atMember(6);
        wd(st, alice, sharesOf(st, alice));
        atGap(6);
        uint256 psh = pools[0].sharesOf(address(st), HEDGE);
        vm.prank(keeper);
        vm.expectRevert(NotDesk.selector); // the keeper alone cannot
        st.hedgeExit(address(pools[0]), psh * 7 / 10, 1, vm.getBlockTimestamp() + 60, "");
        hedgeExit(0, psh * 7 / 10);
        settleAll(6, val(93));
        vm.expectRevert(ExitUnclaimed.selector);
        st.closeSession();
        st.perpClaim(address(pools[0]), 6);
        uint256 tok = st.stockHeld(address(pools[0]));
        assertGt(tok, 0);
        st.closeSession();
        uint256 owed = owedOf(st, alice);
        assertGt(owed, 10_000 * USD + 10 * USD); // she earned funding
        vm.expectRevert(NotYetLiquid.selector);
        st.claim(alice);
        deskSell(0, tok, usdAt(tok, val(93)) + 1);
        assertEq(st.claim(alice), owed);
        vm.expectRevert(NothingToClaim.selector);
        st.claim(alice);
    }

    // ---------------------------------------------------------------------------------------- treasury

    /// As every pool's treasury its hedge entries pay no fee, and the pools' fees (hedge shares minted to it at each
    /// settlement) count in its NAV.
    function test_treasuryEntersFeeFree_andFeeSharesCount() public {
        setRates(10, 0);
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        atMember(3);
        pdep(p1, 0, LONG2, 100 * TOK); // pays 0.1 % = 0.1 token
        atGap(3);
        hedgeBuy(0, 1_000 * USD, 10 * TOK);
        settleAll(3, val(100));
        assertEq(pools[0].batch(3, HEDGE, 0).depIn, 0);
        assertEq(pools[0].batch(3, HEDGE, 1).depIn, 10 * TOK); // the treasury's fee-free bucket
        StableVault.Pos memory p = st.position(address(pools[0]));
        assertApproxEqAbs(p.tokLo, 10 * TOK + TOK / 10, 1);
        atMember(4);
        pdep(p2, 0, LONG2, 200 * TOK);
        dep(st, bob, USD, 0);
        closeAll(4, val(100));
        assertApproxEqAbs(st.day(cutoff(4)).nav, 1_030 * USD, 1); // 10 + 0.1 + 0.2 tokens at $100
    }

    // ------------------------------------------------------------------------------------ keeper and desk

    /// The keeper alone cannot take the hedge apart (the claimed stock would sit unsold: a long 0x vault); the desk
    /// with the keeper's authorization can, and the admin alone can.
    function test_hedgeExitNeedsTheDeskAndTheKeeper_orTheAdmin() public {
        opened();
        atMember(2);
        dep(st, alice, 10_000 * USD, 0);
        closeAll(2, val(100));
        atGap(3);
        hedgeBuy(0, 10_000 * USD, 100 * TOK);
        settleAll(3, val(100));
        atGap(4);
        uint256 sh = pools[0].sharesOf(address(st), HEDGE);
        vm.prank(keeper);
        vm.expectRevert(NotDesk.selector);
        st.hedgeExit(address(pools[0]), sh, 1, vm.getBlockTimestamp() + 60, "");
        uint256 dl = vm.getBlockTimestamp() + 60;
        bytes memory deskOwn =
            sigFor(st, OTHER_PK, keccak256(abi.encode(st.HEDGE_EXIT_TYPEHASH(), address(pools[0]), sh, uint256(999), dl)));
        vm.prank(desk);
        vm.expectRevert(BadSignature.selector);
        st.hedgeExit(address(pools[0]), sh, 999, dl, deskOwn);
        assertEq(st.exits(address(pools[0])).length, 0);
        hedgeExit(0, sh / 2);
        st.hedgeExit(address(pools[0]), sh / 4, 0, 0, ""); // the admin alone; same day: merged
        PerpExit[] memory xs = st.exits(address(pools[0]));
        assertEq(xs.length, 1);
        assertEq(xs[0].red, sh / 2 + sh / 4);
    }

    /// Loose stock (an exit for the strategy or for withdrawals not sold yet) can be sold by the desk alone, at no
    /// less than the pool's last close − 3 %, own stock only, within the turnover cap (exempt when it pays owed).
    function test_theDeskAloneSellsLooseStock_withinTheCap() public {
        opened();
        atMember(2);
        dep(st, alice, 10_000 * USD, 0);
        closeAll(2, val(100));
        atGap(3);
        hedgeBuy(0, 10_000 * USD, 100 * TOK);
        settleAll(3, val(100));
        atGap(4);
        hedgeExit(0, pools[0].sharesOf(address(st), HEDGE) / 2); // the strategy steps half out
        settleAll(4, val(100));
        st.perpClaim(address(pools[0]), 4);
        assertEq(st.stockHeld(address(pools[0])), 50 * TOK);
        vm.prank(keeper);
        vm.expectRevert(NotDesk.selector);
        st.deskSell(address(pools[0]), 50 * TOK, 5_000 * USD);
        vm.prank(desk);
        vm.expectRevert(PriceOutOfBound.selector);
        st.deskSell(address(pools[0]), 50 * TOK, 4_849 * USD);
        vm.prank(desk);
        vm.expectRevert(NotOwnStock.selector);
        st.deskSell(address(pools[0]), 51 * TOK, 5_100 * USD);
        vm.prank(desk);
        vm.expectRevert(NotOwnStock.selector); // another pool's stock is not this pool's
        st.deskSell(address(pools[1]), TOK, 100 * USD);
        // 25 % of $10,000 + the $2,500 left of alice's deposit allowance → $5,000 today
        assertEq(st.turnoverRoom(), 5_000 * USD);
        deskSell(0, 30 * TOK, 3_000 * USD);
        vm.prank(desk);
        vm.expectRevert(TurnoverCap.selector);
        st.deskSell(address(pools[0]), 20 * TOK, 2_000 * USD + 1);
        settleAll(5, val(100));
        deskSell(0, 20 * TOK, 2_000 * USD + 1); // the next perp day: the rest
        assertEq(st.stockHeld(address(pools[0])), 0);
        // the keeper alone puts loose stock back into the hedge (only ever lowers the exposure)
        atGap(6);
        vm.expectRevert(NotOwnStock.selector);
        this.extEnter(0, 1);
    }

    function extEnter(uint256 i, uint256 a) external {
        vm.prank(keeper);
        st.perpEnter(address(pools[i]), a);
    }

    /// Hedge buys and desk sales are each priced against their own pool's last close; the cap is on the vault's
    /// total value.
    function test_eachPoolPricedAtItsOwnClose_capOnTheTotal() public {
        opened();
        atMember(2);
        dep(st, alice, 9_000 * USD, 0);
        settle(0, 2, val(100));
        settle(1, 2, val(50));
        settle(2, 2, val(200));
        // −50 % and +100 % from the value at the first deposit: held by the close guard until acknowledged
        vm.expectRevert(abi.encodeWithSelector(CloseHeld.selector, address(pools[1]), uint8(2), val(50), cutoff(2) + 1 hours + 24 hours));
        st.closeSession();
        st.ackClose(address(pools[1]));
        st.ackClose(address(pools[2]));
        st.closeSession();
        atGap(3);
        // pool 1's stock is worth $50: paying $100 a token is far out of its bound
        uint256 n = nonce++;
        uint256 dl = vm.getBlockTimestamp() + 600;
        bytes memory sig =
            sigFor(st, KEEPER_PK, keccak256(abi.encode(st.HEDGE_BUY_TYPEHASH(), address(pools[1]), 1_000 * USD, 10 * TOK, n, dl)));
        vm.prank(desk);
        vm.expectRevert(PriceOutOfBound.selector);
        st.hedgeBuy(address(pools[1]), 1_000 * USD, 10 * TOK, n, dl, sig);
        hedgeBuy(1, 1_000 * USD, 20 * TOK);
        hedgeBuy(2, 1_000 * USD, 5 * TOK);
        hedgeBuy(0, 1_000 * USD, 10 * TOK);
        assertApproxEqAbs(st.navNow(), 9_000 * USD, 1);
        // room: 25 % of $9,000 + $9,000 of deposit allowance − $3,000 used
        assertEq(st.turnoverRoom(), 2_250 * USD + 9_000 * USD - 3_000 * USD);
        hedgeBuy(0, 6_000 * USD, 60 * TOK); // every own dollar
        assertEq(st.ownUsdc(), 0);
        assertEq(st.turnoverRoom(), 2_250 * USD);
        settleAll(3, val(100)); // (each pool's close)
        assertEq(st.position(address(pools[2])).tokLo, 5 * TOK);
    }

    function test_hedgeBuyRefusals() public {
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        atGap(2);
        uint256 dl = vm.getBlockTimestamp() + 600;
        bytes memory sig =
            sigFor(st, KEEPER_PK, keccak256(abi.encode(st.HEDGE_BUY_TYPEHASH(), address(pools[0]), 100 * USD, TOK, uint256(1), dl)));
        vm.prank(desk);
        vm.expectRevert(SpendsOwed.selector); // alice's deposit is pending: not the vault's own yet
        st.hedgeBuy(address(pools[0]), 100 * USD, TOK, 1, dl, sig);
        vm.prank(keeper);
        vm.expectRevert(NotDesk.selector);
        st.hedgeBuy(address(pools[0]), 100 * USD, TOK, 1, dl, sig);
        bytes memory sig2 =
            sigFor(st, KEEPER_PK, keccak256(abi.encode(st.HEDGE_BUY_TYPEHASH(), mallory, 100 * USD, TOK, uint256(2), dl)));
        vm.prank(desk);
        vm.expectRevert(UnknownPool.selector);
        st.hedgeBuy(mallory, 100 * USD, TOK, 2, dl, sig2);
    }

    /// An exit of the stable vault claimed directly in its pool (permissionless) blocks the session and that pool's
    /// keeper actions until perpClaim books its tokens; other pools are not blocked.
    function test_anExitClaimedDirectlyInOnePool() public {
        opened();
        atMember(2);
        dep(st, alice, 2_000 * USD, 0);
        closeAll(2, val(100));
        atGap(3);
        hedgeBuy(0, 1_000 * USD, 10 * TOK);
        settleAll(3, val(100));
        atMember(4);
        wd(st, alice, sharesOf(st, alice) / 2);
        dep(st, mallory, 1_000 * USD, 0);
        atGap(4);
        hedgeExit(0, pools[0].sharesOf(address(st), HEDGE));
        settleAll(4, val(100));
        pools[0].claim(address(st), 4, HEDGE);
        vm.expectRevert(ExitClaimedElsewhere.selector);
        st.closeSession();
        atGap(5);
        vm.expectRevert(ExitClaimedElsewhere.selector);
        this.extEnter(0, 1);
        vm.expectRevert(EarlierDayOpen.selector); // session 4 can be priced: no keeper action before it is
        this.extHedgeBuy(1, 100 * USD, TOK);
        st.perpClaim(address(pools[0]), 4); // books the 10 tokens that were paid to the vault
        st.closeSession();
        assertEq(st.day(cutoff(4)).nav, 2_000 * USD);
        assertEq(owedOf(st, alice), 1_000 * USD);
        assertEq(sharesOf(st, mallory), 1_000 * USD * 1e6); // no windfall
        this.extHedgeBuy(1, 100 * USD, TOK);
    }

    function extHedgeBuy(uint256 i, uint256 u, uint256 s) external {
        hedgeBuy(i, u, s);
    }
}

/// A pool without VERSION (version 1): the vaults refuse it.
contract FakeV1 {
    address public token;
    address public treasury;
    uint8 public hedgeTier = 1;

    constructor(address t, address tr) {
        token = t;
        treasury = tr;
    }

    function isVault(address) external pure returns (bool) {
        return true;
    }
}

/// A version 2 pool (2026-12-03): user lead and vault list, but only its treasury is fee-free. The vaults refuse it.
contract FakeV2 is FakeV1 {
    uint8 public constant VERSION = 2;

    constructor(address t, address tr) FakeV1(t, tr) {}
}

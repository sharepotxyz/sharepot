// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./VaultFixture.sol";

/// The pre-launch audit of the Base vaults (2026-12-03, /root/ops/audit/sharepot-base/20261203-1241): its findings
/// as tests that fail on the code it audited and pass now (the mutation runner's "naive-*" groups put each old line
/// back: evm/mutation/mutations.py N17-N26).
abstract contract AuditBase is VaultFixture {
    address guardian = makeAddr("guardian");

    function setUp() public virtual override {
        super.setUp();
        for (uint256 i = 0; i < 3; i++) pools[i].setGuardian(guardian);
    }

    function closeAll(uint256 d, uint256 value) internal {
        settleAll(d, value);
        st.closeSession();
    }

    /// The operator proposes day d's close, the dispute window passes, anyone settles (no admin involved).
    function operatorSettles(uint256 i, uint256 d, uint256 value) internal {
        if (vm.getBlockTimestamp() < cutoff(d)) at(cutoff(d));
        vm.prank(operator);
        pools[i].propose(d, value, bytes32("op"));
        at(vm.getBlockTimestamp() + DISPUTE);
        vm.prank(p2);
        pools[i].settle(d);
    }

    function extBuy(uint256 u, uint256 g) external {
        buy(u, g);
    }

    function extHedgeBuy(uint256 i, uint256 u, uint256 g) external {
        hedgeBuy(i, u, g);
    }
}

contract VaultAudit2Test is AuditBase {

    // =========================================================== reliability #1: one late pool froze everyone

    /// A pool settling late made every session open a key; at 4 the stable vault refused every deposit and
    /// withdrawal (TooManyOpenDays) with removePool as the only way out. Now open sessions form a queue (no limit, no
    /// joining: each is priced at its own close or the first common close after it) and `waiting()` names the pool
    /// holding them up.
    function test_aLatePoolNeverFreezesTheStableVault() public {
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        atGap(3);
        hedgeBuy(2, 500 * USD, 5 * TOK); // half of the vault hedges pool 2
        settleAll(3, val(100));
        address[5] memory late = [bob, carol, mallory, p1, p2];
        for (uint256 i = 0; i < 5; i++) {
            atMember(4 + i);
            assertEq(dep(st, late[i], 100 * USD, 0), cutoff(4 + i));
            settle(0, 4 + i, val(100));
            settle(1, 4 + i, val(100)); // pool 2 does not settle
        }
        assertEq(st.openKeys().length, 5);
        (uint256 sessions, address pool, uint8 why) = st.waiting();
        assertEq(sessions, 5);
        assertEq(pool, address(pools[2]));
        assertEq(why, 6); // behind the other pools' close
        atMember(9);
        assertEq(wd(st, alice, 1), cutoff(9)); // alice can still leave
        // pool 2 catches up: everything is priced, each request at a close after it was made
        for (uint256 d = 4; d <= 8; d++) settle(2, d, val(100));
        st.closeSession(); // sessions 4-8 at the common close of day 8; session 9 waits for day 9
        assertEq(st.day(cutoff(8)).pricedAt, cutoff(8));
        assertFalse(st.day(cutoff(9)).priced);
        closeAll(9, val(100));
        assertEq(st.day(cutoff(9)).pricedAt, cutoff(9));
        assertApproxEqAbs(sharesOf(st, p2), 100 * USD * 1e6, 1e6);
    }

    /// The stock vault: the same with its one pool late.
    function test_aLatePoolNeverFreezesTheStockVault() public {
        opened();
        address[5] memory who = [alice, bob, carol, mallory, p1];
        for (uint256 d = 2; d <= 6; d++) {
            atMember(d);
            dep(sv, who[d - 2], 10 * USD, 0); // the pool settles none of these days
        }
        atMember(7);
        assertEq(dep(sv, p2, 10 * USD, 0), 7);
        assertEq(sv.openKeys().length, 6);
        for (uint256 d = 2; d <= 7; d++) settle(0, d, val(100));
        sv.closeDay();
        assertEq(sv.openKeys().length, 0);
        assertEq(sv.day(5).pricedAt, 7);
    }

    // ================================================ whitebox #1 (+F006): a settled close became USDC paid out

    /// The audit's PoC: the operator proposes +50 % (its cap), nobody rejects, anyone settles after 6 h; the stock
    /// vault priced mallory's exit at it and paid $1,250 for $1,000. Now the close guard holds a close more than 25 %
    /// from the vault's last priced value for 24 h after its proposal (trades too); the guardian rejects it; the next
    /// close prices the exit.
    function test_aFakeCloseWithinTheOperatorsCapIsHeldAndRejected() public {
        opened();
        atMember(2);
        dep(sv, alice, 2_000 * USD, 0);
        dep(sv, mallory, 1_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        atMember(3);
        wd(sv, mallory, sharesOf(sv, mallory));
        atGap(3);
        buy(1_500 * USD, 15 * TOK);
        operatorSettles(0, 3, val(150)); // fake, within the operator's ±50 %
        vm.expectRevert(abi.encodeWithSelector(CloseHeld.selector, address(pools[0]), uint8(2), val(150), cutoff(3) + 24 hours));
        sv.closeDay();
        // no desk trade at the fake value either
        vm.expectRevert(abi.encodeWithSelector(CloseHeld.selector, address(pools[0]), uint8(2), val(150), cutoff(3) + 24 hours));
        this.extBuy(100 * USD, TOK);
        // the guardian (or the admin) rejects it; nobody else may
        vm.prank(mallory);
        vm.expectRevert(NotGuardian.selector);
        sv.rejectClose();
        vm.prank(guardian);
        vm.expectEmit(true, true, false, true, address(sv));
        emit VaultBase.CloseRejected(address(pools[0]), 3, val(150));
        sv.rejectClose();
        at(cutoff(3) + 25 hours);
        vm.expectRevert(abi.encodeWithSelector(CloseHeld.selector, address(pools[0]), uint8(3), val(150), 0));
        sv.closeDay(); // rejected: not even after the delay
        operatorSettles(0, 4, val(100)); // the real close
        sv.closeDay();
        assertEq(sv.day(3).pricedAt, 4);
        uint256 paid = sv.claim(mallory);
        assertLe(paid, 1_000 * USD);
        assertGe(paid, 1_000 * USD - 1);
        assertApproxEqAbs(svNav(val(100)), 2_000 * USD, 2);
    }

    /// A real move beyond 25 % (earnings): held until the admin acknowledges it, or 24 h after its proposal.
    function test_aBigRealMoveIsPricedAfterTheAdminsAckOrTheDelay() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 10 * TOK);
        settle(0, 2, val(100));
        sv.closeDay();
        atMember(3);
        dep(sv, bob, 1_000 * USD, 0);
        operatorSettles(0, 3, val(130));
        vm.expectRevert(abi.encodeWithSelector(CloseHeld.selector, address(pools[0]), uint8(2), val(130), cutoff(3) + 24 hours));
        sv.closeDay();
        uint256 snap = vm.snapshotState();
        vm.prank(keeper);
        vm.expectRevert(NotAdmin.selector);
        sv.ackClose();
        vm.expectEmit(true, true, false, true, address(sv));
        emit VaultBase.CloseAcked(address(pools[0]), 3, val(130));
        sv.ackClose();
        sv.closeDay();
        assertEq(sv.lastNav(), 3_300 * USD); // 2,000 USDC + 10 tokens at $130
        vm.revertToState(snap);
        at(cutoff(3) + 24 hours); // or nobody acts: priced once the delay passed
        sv.closeDay();
        assertEq(sv.lastNav(), 3_300 * USD);
        assertEq(sv.guard(address(pools[0])).ref, val(130)); // the new reference
    }

    /// The admin's own F006 route: a dispute window of 0 and an instant settlement. The vault prices no close while
    /// the pool's window is below an hour, nor sooner than an hour after the proposal.
    function test_noCloseIsPricedUnderADisputeWindowFloor() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 0);
        pools[0].setDisputeWindow(0);
        at(cutoff(2));
        pools[0].propose(2, val(110), bytes32(0));
        pools[0].settle(2); // the admin, at once
        vm.expectRevert(abi.encodeWithSelector(CloseHeld.selector, address(pools[0]), uint8(1), val(110), cutoff(2) + 1 hours));
        sv.closeDay();
        at(cutoff(2) + 2 hours);
        vm.expectRevert(abi.encodeWithSelector(CloseHeld.selector, address(pools[0]), uint8(4), val(110), 0));
        sv.closeDay(); // the window is still below the floor (its own reason, no time it ends by itself)
        pools[0].setDisputeWindow(6 hours);
        sv.closeDay();
        // settings: bounded, admin only
        vm.expectRevert(BadConfig.selector);
        sv.configure(11, 30 minutes); // the floor cannot go under an hour
        vm.expectRevert(BadConfig.selector);
        sv.configure(9, 0);
        vm.expectRevert(BadConfig.selector);
        sv.configure(10, 8 days);
        vm.prank(keeper);
        vm.expectRevert(NotAdmin.selector);
        sv.configure(9, 5_000);
        sv.configure(9, 5_000);
        sv.configure(10, 2 days);
        sv.configure(11, 6 hours);
        assertEq(sv.maxMoveBps(), 5_000);
        assertEq(sv.closeDelaySecs(), 2 days);
        assertEq(sv.minDisputeSecs(), 6 hours);
    }

    /// The stable vault: one pool's close beyond the guard holds the session; the hedge buy into that pool is held
    /// too; the admin acknowledges that pool's close.
    function test_theStableVaultHoldsASessionOnOnePoolsBigMove() public {
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        atMember(3);
        dep(st, bob, 1_000 * USD, 0);
        settle(0, 3, val(100));
        settle(1, 3, val(100));
        settle(2, 3, val(60)); // −40 %
        vm.expectRevert(abi.encodeWithSelector(CloseHeld.selector, address(pools[2]), uint8(2), val(60), cutoff(3) + 2 hours + 24 hours));
        st.closeSession();
        (, address pool, uint8 why) = st.waiting();
        assertEq(pool, address(pools[2]));
        assertEq(why, 2);
        atGap(4);
        hedgeBuy(0, 100 * USD, TOK); // the other pools trade (session 3 is not priceable while held: no EarlierDayOpen)
        vm.expectRevert(abi.encodeWithSelector(CloseHeld.selector, address(pools[2]), uint8(2), val(60), cutoff(3) + 2 hours + 24 hours));
        this.extHedgeBuy(2, 100 * USD, TOK * 100 / 60);
        vm.prank(guardian);
        vm.expectRevert(NotAdmin.selector);
        st.ackClose(address(pools[2]));
        st.ackClose(address(pools[2]));
        vm.expectRevert(EntryUnbooked.selector); // the day-4 hedge entry: priced with day 4
        st.closeSession();
        // the acknowledged close is the reference now: day 4 at the same value is not held again
        settle(0, 4, val(100));
        settle(1, 4, val(100));
        settle(2, 4, val(60));
        st.closeSession();
        assertEq(st.day(cutoff(3)).pricedAt, cutoff(4));
    }

    // ======================================== whitebox #3: the pool's admin hand-over and reschedule (in V2 test)

    // ======================================== whitebox other-1 / reliability: removePool sold the write-off cheap

    /// The reliability audit's PoC: pool 2 stuck, removed; members who joined meanwhile were priced at the written-off
    /// NAV and took 2/3 of what was recovered. The first fix priced them at the pool's last value, which the write-off
    /// then took from them (fix review C3). Now deposits pending at the removal are paid back, and no deposit is
    /// taken while the pool is being recovered.
    function test_removePoolDoesNotSellTheWriteOffCheap() public {
        st.configure(8, 20_000);
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        atGap(3);
        hedgeBuy(2, 500 * USD, 5 * TOK);
        settleAll(3, val(100));
        address[4] memory late = [bob, carol, mallory, p1];
        for (uint256 i = 0; i < 4; i++) {
            atMember(4 + i);
            dep(st, late[i], 100 * USD, 0);
            settle(0, 4 + i, val(100));
            settle(1, 4 + i, val(100));
        }
        atMember(8);
        st.removePool(address(pools[2]));
        assertTrue(st.recoveryPending());
        assertEq(st.refundThrough(), cutoff(7));
        vm.prank(p2);
        vm.expectRevert(RecoveryPending.selector);
        st.deposit(100 * USD, 0); // no new money while it is being recovered
        wd(st, alice, 1); // leaving still works
        settle(0, 8, val(100));
        settle(1, 8, val(100));
        st.closeSession();
        for (uint256 i = 0; i < 4; i++) {
            assertEq(sharesOf(st, late[i]), 0);
            assertEq(owedOf(st, late[i]), 100 * USD); // paid back in full
        }
        uint256 aliceSh = sharesOf(st, alice);
        // pool 2 comes back; the hedge comes home and is sold; deposits open again
        uint256 sh = pools[2].sharesOf(address(st), HEDGE);
        assertEq(st.poolAt(2).recoverShares, sh);
        for (uint256 d = 4; d <= 8; d++) settle(2, d, val(100));
        atGap(9);
        st.hedgeExit(address(pools[2]), sh, 0, 0, "");
        assertEq(st.poolAt(2).recoverShares, 0);
        settleAll(9, val(100));
        st.perpClaim(address(pools[2]), 9);
        deskSell(2, st.stockHeld(address(pools[2])), 500 * USD);
        assertFalse(st.recoveryPending());
        uint256 nav = st.navNow();
        uint256 ts = st.totalShares();
        assertApproxEqRel(nav * aliceSh / ts, 1_000 * USD, 1e15); // alice keeps her $1,000
        atMember(10);
        dep(st, p2, 100 * USD, 0);
    }

    /// A removed pool that will never give anything back: the admin abandons it and deposits are taken again.
    function test_abandonPoolOpensDepositsAgain() public {
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        atGap(3);
        hedgeBuy(2, 500 * USD, 5 * TOK);
        settleAll(3, val(100));
        vm.expectRevert(BadConfig.selector);
        st.abandonPool(address(pools[2])); // not removed
        st.removePool(address(pools[2]));
        atMember(4);
        vm.expectRevert(RecoveryPending.selector);
        dep(st, bob, 100 * USD, 0);
        vm.prank(keeper);
        vm.expectRevert(NotAdmin.selector);
        st.abandonPool(address(pools[2]));
        st.abandonPool(address(pools[2]));
        assertTrue(st.poolAt(2).abandoned);
        assertFalse(st.recoveryPending());
        dep(st, bob, 100 * USD, 0);
        vm.expectRevert(BadConfig.selector);
        st.abandonPool(address(pools[2]));
    }

    // ===================================================================== lows

    /// whitebox other-3: a skip (an operator action) no longer starts a new turnover day; only a settled close at
    /// least 20 h after the one the day started at does.
    function test_aSkipDoesNotRefillTheTurnover() public {
        sv.configure(8, 2_500);
        opened();
        atMember(2);
        dep(sv, alice, 10_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        atGap(3);
        uint256 room = sv.turnoverRoom(); // 25 % of $10,000 + the deposit's $10,000
        assertEq(room, 12_500 * USD);
        buy(2_500 * USD, 25 * TOK); // the day's part
        uint256 left = sv.turnoverRoom();
        assertEq(left, 10_000 * USD);
        skip(0, 3);
        assertEq(sv.turnoverRoom(), left); // a skip refills nothing
        settle(0, 4, val(100));
        assertGt(sv.turnoverRoom(), left); // the next settled day does
    }

    /// whitebox other-5: the keeper alone enters a pool at most once a day (each entry costs the pool's fee); exits
    /// are not limited (fix review FR-C8: a first exit too small to pay the withdrawals must not wait a day).
    function test_theKeeperAloneEntersOnceADayButExitsAsNeeded() public {
        setRates(10, 0);
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 10 * TOK);
        settle(0, 2, val(100));
        sv.closeDay();
        atGap(3);
        enter(5 * TOK);
        vm.prank(keeper);
        vm.expectRevert(OncePerDay.selector);
        sv.perpEnter(TOK);
        settle(0, 3, val(100));
        atGap(4);
        enter(TOK); // a new perp day
        uint256 sh = pools[0].sharesOf(address(sv), LONG2);
        exitPerp(sh / 4);
        exitPerp(sh / 4); // a second exit the same perp day
        PerpExit[] memory xs = sv.exits();
        assertEq(xs.length, 1);
        assertEq(xs[0].red, sh / 4 * 2);
        vm.prank(keeper);
        vm.expectRevert(OncePerDay.selector);
        sv.perpEnter(TOK); // entries stay once a day
    }

    /// The stable vault's keeper-alone entry (loose stock back into the hedge) too.
    function test_theStableKeeperAloneEntersOnceADay() public {
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        atGap(3);
        hedgeBuy(1, 500 * USD, 5 * TOK);
        settleAll(3, val(100));
        atGap(4);
        hedgeExit(1, pools[1].sharesOf(address(st), HEDGE));
        settleAll(4, val(100));
        st.perpClaim(address(pools[1]), 4);
        atGap(5);
        vm.prank(keeper);
        st.perpEnter(address(pools[1]), TOK);
        vm.prank(keeper);
        vm.expectRevert(OncePerDay.selector);
        st.perpEnter(address(pools[1]), TOK);
        st.perpEnter(address(pools[1]), TOK); // the admin
    }

    /// whitebox other-2 (measured at the deployed setting): keeper + desk leaked against the stable vault at turnover
    /// 10 000. Each perp day loses at most bound / (1 − bound) of its allowance (the vault's value + the flow
    /// allowance left): ≥ (1 − 3.09 % × 2) × (1 − 3.09 %)^9 = 70.7 % after ten days (the audit measured 80.9 %). Two
    /// hosts for the two keys stay the real fix (deploy/base-vault.md).
    function test_stableDrainBoundAtTheDeployedTurnover() public {
        st.configure(8, 10_000);
        opened();
        atMember(2);
        dep(st, alice, 10_000 * USD, 0);
        closeAll(2, val(100));
        uint256 nav0 = stNav();
        address P = address(pools[0]);
        uint256 lastExitDay;
        for (uint256 d = 3; d < 13; d++) {
            atGap(d);
            if (lastExitDay != 0) {
                st.perpClaim(P, lastExitDay);
                uint256 loose = st.stockHeld(P);
                uint256 px = usdForSell(loose, val(100), 300);
                uint256 roomS = st.turnoverRoom();
                if (px > roomS) {
                    loose = loose * roomS / px;
                    px = usdForSell(loose, val(100), 300);
                }
                if (loose != 0) deskSell(0, loose, px);
                lastExitDay = 0;
            }
            uint256 sh = pools[0].sharesOf(address(st), HEDGE);
            if (sh != 0) {
                hedgeExit(0, sh);
                lastExitDay = d;
            }
            uint256 u = st.ownUsdc();
            uint256 room = st.turnoverRoom();
            if (u > room) u = room;
            if (u > USD) hedgeBuy(0, u, tokForBuy(u, val(100), 300));
            settleAll(d, val(100));
        }
        if (lastExitDay != 0) st.perpClaim(P, lastExitDay);
        uint256 left = stNav() * 1e18 / nav0;
        uint256 k = 309e14;
        uint256 bound = (1e18 - 2 * k);
        for (uint256 i = 0; i < 9; i++) bound = bound * (1e18 - k) / 1e18;
        assertGe(left + 1e15, bound);
    }

    /// whitebox other-4: a stock vault only on a version 2 pool that lists it.
    function test_theStockVaultNeedsAV2PoolThatListsIt() public {
        MockStock m = new MockStock("M", "M", 8);
        SharePotPerp pm = newPool(m);
        vm.expectRevert(BadConfig.selector);
        new StockVault(pm, IERC20V(address(usdc)), LONG2, SCALE, admin, keeper, desk); // not listed
        address next = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        address[] memory vs = new address[](1);
        vs[0] = next;
        pm.setVaults(vs);
        StockVault ok = new StockVault(pm, IERC20V(address(usdc)), LONG2, SCALE, admin, keeper, desk);
        assertEq(address(ok), next);
    }

    /// F030 / fix review C8: the pool v2 does not take days closer than 6 h apart, and a pool many scheduled days
    /// behind is searched (binary search, bounded gas), never refused: a member can still ask (the 32-day walk used
    /// to refuse every request with CalendarTooDense).
    function test_aDenseOrLongStuckCalendarIsSearchedNotRefused() public {
        MockStock m = new MockStock("D", "D", 8);
        uint8[] memory cs = new uint8[](2);
        bool[] memory longs = new bool[](2);
        cs[0] = 1;
        longs[0] = true;
        cs[1] = 1;
        SharePotPerp pd = new SharePotPerp(address(m), admin, operator, address(0), admin, 0, 0, DISPUTE, cs, longs, 1);
        uint64[] memory tight = new uint64[](2);
        tight[0] = uint64(vm.getBlockTimestamp() + 1 hours);
        tight[1] = uint64(vm.getBlockTimestamp() + 1 hours + 6 hours - 1);
        vm.prank(operator);
        vm.expectRevert(SharePotPerp.BadCutoff.selector);
        pd.schedule(tight);
        uint64[] memory c6 = new uint64[](100);
        for (uint256 i = 0; i < 100; i++) c6[i] = uint64(vm.getBlockTimestamp() + 1 hours + i * 6 hours);
        vm.prank(operator);
        pd.schedule(c6);
        address next = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        address[] memory vs = new address[](1);
        vs[0] = next;
        pd.setVaults(vs);
        StockVault vd = new StockVault(pd, IERC20V(address(usdc)), 0, SCALE, admin, keeper, desk);
        assertEq(vd.requestDay(), 1);
        vm.prank(alice);
        usdc.approve(address(vd), type(uint256).max);
        vm.warp(vm.getBlockTimestamp() + 9 days); // 36 days closed, none processed
        assertEq(vd.requestDay(), 37);
        vm.prank(alice);
        uint256 g0 = gasleft();
        assertEq(vd.deposit(10 * USD, 0), 37);
        assertLt(g0 - gasleft(), 400_000);
        vm.warp(vm.getBlockTimestamp() + 15 days); // 96 closed
        assertEq(vd.requestDay(), 97);
        vm.warp(vm.getBlockTimestamp() + 2 days); // none left: nothing scheduled
        vm.expectRevert(NoDayScheduled.selector);
        vd.requestDay();
    }
}

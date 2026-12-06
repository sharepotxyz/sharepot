// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./VaultAudit2.t.sol";

/// The second-round review of the audit fixes (2026-12-03, /root/ops/audit/sharepot-base/20261203-1241/fix-review):
/// the reviewers' PoCs (security C1-C5, reliability c01-c04 and FR-K4/C6) as tests that fail on the reviewed code
/// (8dfe567) and pass now. They check behaviour only (no new getter), so they also build against that code; the
/// mutation runner's naive-* groups (evm/mutation/mutations.py N27-N35) put each old line back.
contract VaultFixReviewTest is AuditBase {
    function _reason(bytes memory r) internal pure returns (bytes4 sel, uint8 why, uint256 until) {
        sel = bytes4(r);
        if (sel == CloseHeld.selector && r.length >= 132) {
            bytes memory a = new bytes(r.length - 4);
            for (uint256 i = 0; i < a.length; i++) a[i] = r[i + 4];
            (, why,, until) = abi.decode(a, (address, uint8, uint256, uint256));
        }
    }

    function extCloseSession() external {
        st.closeSession();
    }

    function extDeskSell(uint256 i, uint256 a, uint256 b) external {
        deskSell(i, a, b);
    }

    function extSell(uint256 a, uint256 b) external {
        sell(a, b);
    }

    /// The operator proposes day d of every pool `after_` past the cutoff (pool 2 at v2, the others at v); anyone
    /// settles after the pools' 6 h window.
    function _operatorDay(uint256 d, uint256 v, uint256 v2, uint256 after_) internal {
        if (vm.getBlockTimestamp() < cutoff(d) + after_) at(cutoff(d) + after_);
        for (uint256 i = 0; i < 3; i++) {
            vm.prank(operator);
            pools[i].propose(d, i == 2 ? v2 : v, keccak256(abi.encode(i, d)));
        }
        at(vm.getBlockTimestamp() + DISPUTE);
        for (uint256 i = 0; i < 3; i++) pools[i].settle(d);
    }

    // ============================================== security C1: a join re-rolled a close already public

    /// Keys of a late pool: mallory's withdrawal is the latest (day 6). Day 6's close ($80) is public; another
    /// address asks for $1. It used to join day 6 and move it to day 7's close ($100): mallory got $998.48 instead
    /// of $866.67. Now the request opens day 7 and day 6 keeps its close either way.
    function _scenarioC1(bool push) internal returns (uint256 owed) {
        opened();
        atMember(2);
        dep(sv, alice, 2_000 * USD, 0);
        dep(sv, mallory, 1_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        atMember(3);
        dep(sv, bob, 10 * USD, 0);
        atGap(3);
        buy(2_000 * USD, 20 * TOK);
        atMember(4);
        dep(sv, carol, 10 * USD, 0);
        atMember(5);
        dep(sv, p1, 10 * USD, 0);
        atMember(6);
        wd(sv, mallory, sharesOf(sv, mallory));
        atMember(7);
        assertGt(vm.getBlockTimestamp(), cutoff(6)); // day 6's close is public
        if (push) assertEq(dep(sv, p2, 1 * USD, 0), 7); // its own key, not day 6
        for (uint256 d = 3; d <= 5; d++) settle(0, d, val(100));
        settle(0, 6, val(80));
        sv.closeDay();
        assertTrue(sv.day(6).priced);
        assertEq(sv.day(6).pricedAt, 6);
        owed = owedOf(sv, mallory);
    }

    function test_C1_aRequestCannotMoveAKnownCloseOfOthers() public {
        uint256 snap = vm.snapshotState();
        uint256 plain = _scenarioC1(false);
        vm.revertToState(snap);
        vm.warp(T0);
        uint256 pushed = _scenarioC1(true);
        assertEq(pushed, plain, "the push changed mallory's pricing");
        assertApproxEqAbs(plain, 866_666_666, 2); // $1,000 of shares at the day-6 close
        assertEq(sv.openKeys().length, 1); // p2's day 7 waits for its own close
    }

    // =================================== security C2 / reliability FR-C5: a skip shielded a close from rejection

    /// The operator settles a fake −40 % close (2 h after the bell, 6 h window, nobody vetoes in the pool) and skips
    /// the next day at its cutoff. The guardian and the admin could no longer reject (or ack) it while trades still
    /// used it: the desk bought 3 stock worth $300 for $174.60. Now they act on the last settled close.
    function test_C2_aSkipDoesNotShieldAFakeCloseFromRejection() public {
        opened();
        atMember(2);
        dep(sv, alice, 2_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        atGap(3);
        buy(1_000 * USD, 10 * TOK);
        at(cutoff(3) + 2 hours);
        vm.prank(operator);
        pools[0].propose(3, val(60), bytes32("op"));
        at(vm.getBlockTimestamp() + DISPUTE);
        pools[0].settle(3);
        at(cutoff(4));
        vm.prank(operator);
        pools[0].skip(4);
        vm.prank(guardian);
        sv.rejectClose(); // the guardian still rejects the close trades would use
        at(cutoff(3) + 2 hours + 24 hours + 1);
        (bool ok, bytes memory r) =
            address(this).call(abi.encodeWithSelector(this.extSell.selector, 3 * TOK, usdForSell(3 * TOK, val(60), 300)));
        assertFalse(ok);
        (bytes4 sel, uint8 why,) = _reason(r);
        assertEq(sel, CloseHeld.selector);
        assertEq(why, 3); // rejected
        at(cutoff(5));
        vm.prank(operator);
        pools[0].skip(5);
        sv.ackClose(); // and the admin may lift it after a skip
        sv.rejectClose(); // or reject it again
    }

    /// FR-C5: a rejection followed by a skip; the admin lifts it and the pool trades again.
    function test_FRC5_theAdminLiftsARejectionAfterASkip() public {
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        atMember(3);
        dep(st, bob, 1_000 * USD, 0);
        settleAll(3, val(100));
        vm.prank(guardian);
        st.rejectClose(address(pools[2]));
        settle(0, 4, val(100));
        settle(1, 4, val(100));
        skip(2, 4);
        st.ackClose(address(pools[2])); // used to revert NotLatestClose
        atGap(5);
        hedgeBuy(2, 10 * USD, TOK / 10);
        settleAll(5, val(100));
        st.closeSession();
        assertEq(st.day(cutoff(3)).pricedAt, cutoff(5));
    }

    // ================================ security C3: a deposit pending at removePool paid for the write-off

    /// alice $1,000 (half hedged in pool 2); bob asks to deposit $1,000; pool 2 is removed. bob's shares used to be
    /// worth $750 at once ($250 to alice), for good once the pool was abandoned. Now bob's deposit is paid back.
    function test_C3_aDepositPendingAtTheRemovalIsPaidBack() public {
        st.configure(8, 20_000);
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        atGap(3);
        hedgeBuy(2, 500 * USD, 5 * TOK);
        settleAll(3, val(100));
        atMember(4);
        dep(st, bob, 1_000 * USD, 0);
        settle(0, 4, val(100));
        settle(1, 4, val(100));
        st.removePool(address(pools[2]));
        st.closeSession();
        uint256 nav = st.navNow();
        uint256 ts = st.totalShares();
        assertEq(sharesOf(st, bob), 0);
        assertEq(owedOf(st, bob), 1_000 * USD);
        assertApproxEqRel(nav * sharesOf(st, alice) / ts, 500 * USD, 1e15); // alice carries her own write-off
        st.abandonPool(address(pools[2]));
        assertEq(st.claim(bob), 1_000 * USD);
    }

    // ============================== security C4 / reliability FR-C3: fee shares reopened a removed pool's recovery

    /// Nothing of the vault in pool 2 at the removal; a pool user's fee becomes the vault's (its treasury's) hedge
    /// shares: deposits used to be refused (RecoveryPending) from then on.
    function test_C4_feeSharesAfterTheRemovalDoNotRefuseDeposits() public {
        setRates(10, 10);
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        st.removePool(address(pools[2]));
        assertFalse(st.recoveryPending());
        atMember(3);
        pdep(p1, 2, LONG2, 1 * TOK);
        settleAll(3, val(100));
        vm.prank(p1);
        pools[2].credit(p1, LONG2);
        assertGt(pools[2].sharesOf(address(st), HEDGE), 0);
        assertFalse(st.recoveryPending());
        atMember(4);
        dep(st, bob, 100 * USD, 0);
    }

    /// FR-C3 (c02): the full recovery (exit, claim, desk sale) reopens deposits; a pool user's fee afterwards does not
    /// close them again.
    function test_FRC3_afterTheRecoveryFeeSharesDoNotCloseDepositsAgain() public {
        setRates(10, 10);
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        atGap(3);
        hedgeBuy(2, 500 * USD, 5 * TOK);
        settleAll(3, val(100));
        st.removePool(address(pools[2]));
        assertTrue(st.recoveryPending());
        atGap(4);
        hedgeExit(2, pools[2].sharesOf(address(st), HEDGE));
        settleAll(4, val(100));
        st.perpClaim(address(pools[2]), 4);
        uint256 held = st.stockHeld(address(pools[2]));
        deskSell(2, held, usdForSell(held, val(100), 0));
        assertFalse(st.recoveryPending());
        atMember(5);
        dep(st, bob, 100 * USD, 0);
        pdep(p1, 2, LONG2, TOK);
        settleAll(5, val(100));
        assertGt(pools[2].sharesOf(address(st), HEDGE), 0); // the fee's shares
        assertFalse(st.recoveryPending());
        atMember(6);
        dep(st, carol, 100 * USD, 0);
    }

    // ========================== security C5 / reliability FR-C2: a quiet vault's reference never moved

    /// A week without requests while the stock climbs 5 % a day: the reference stayed at the last priced $100 and
    /// every gap's buy and entry was held. Now the reference follows the pool's trusted closes.
    function test_C5_aQuietStockVaultTradesAfterADrift() public {
        opened();
        atMember(2);
        dep(sv, alice, 2_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        atGap(3);
        buy(1_000 * USD, 10 * TOK);
        uint256 v = 100;
        for (uint256 d = 3; d <= 8; d++) {
            v = v * 105 / 100;
            settle(0, d, val(v));
        }
        atGap(9);
        buy(100 * USD, tokForBuy(100 * USD, val(v), 300));
        enter(TOK);
        settle(0, 9, val(v));
        atGap(10);
        buy(100 * USD, tokForBuy(100 * USD, val(v), 300));
    }

    /// FR-C2 (c01 quiet drift): +6 % a day for five days; in day 8's gap the stable vault's hedge buy and the stock
    /// vault's rebalance go through.
    function test_FRC2_aQuietDriftDoesNotHoldTheGapsTrades() public {
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        dep(sv, alice, 1_000 * USD, 0);
        settleAll(2, val(100));
        st.closeSession();
        sv.closeDay();
        uint256 v = 100;
        for (uint256 d = 3; d <= 7; d++) {
            v = v * 106 / 100;
            _operatorDay(d, val(v), val(v), 5 minutes);
        }
        atGap(8);
        hedgeBuy(0, 10 * USD, tokForBuy(10 * USD, val(v), 300));
        buy(10 * USD, tokForBuy(10 * USD, val(v), 300));
    }

    // =============== reliability FR-C1: a real move beyond 25 % was never priced on weekdays while others hedged

    /// Pool 2 really moves +30 % on day 3 and stays; the keeper hedges pool 0 in every gap. The 24 h release came
    /// after day 4's gap (EntryUnbooked), and day 4's close was held again against the old reference: bob's day-3
    /// deposit waited the whole week. Now the released day-3 close is the reference: day 4's close prices it.
    function test_FRC1_aRealMoveIsPricedTheNextDayWhileOtherPoolsHedge() public {
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        atMember(3);
        dep(st, bob, 1_000 * USD, 0);
        _operatorDay(3, val(100), val(130), 5 minutes);
        (bool ok, bytes memory r) = address(this).call(abi.encodeWithSelector(this.extCloseSession.selector));
        (bytes4 sel, uint8 why,) = _reason(r);
        assertFalse(ok);
        assertEq(sel, CloseHeld.selector);
        assertEq(why, 2); // moved: held 24 h
        atGap(4);
        hedgeBuy(0, 10 * USD, TOK / 10); // normal hedging in another pool
        at(cutoff(4) + 5 minutes + 1);
        (ok, r) = address(this).call(abi.encodeWithSelector(this.extCloseSession.selector));
        assertEq(bytes4(r), EntryUnbooked.selector); // day 3 cannot be priced any more (day-4 entry)
        _operatorDay(4, val(100), val(130), 5 minutes);
        st.closeSession();
        assertEq(st.day(cutoff(3)).pricedAt, cutoff(4));
        assertApproxEqRel(sharesOf(st, bob), sharesOf(st, alice), 1e14);
    }

    /// c01b: the admin's ack of day 3 given after the gap is not wasted: it is the reference for day 4's close.
    function test_FRC1b_anAckAfterTheGapCarriesToTheNextClose() public {
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        atMember(3);
        dep(st, bob, 1_000 * USD, 0);
        _operatorDay(3, val(100), val(130), 5 minutes);
        atGap(4);
        hedgeBuy(0, 10 * USD, TOK / 10);
        at(cutoff(4) + 1 minutes);
        st.ackClose(address(pools[2]));
        (, bytes memory r) = address(this).call(abi.encodeWithSelector(this.extCloseSession.selector));
        assertEq(bytes4(r), EntryUnbooked.selector);
        _operatorDay(4, val(100), val(130), 1 minutes);
        st.closeSession(); // no second ack needed
        assertEq(st.day(cutoff(3)).pricedAt, cutoff(4));
    }

    // ======================== reliability FR-C4: a removed pool's frozen reference held its recovery sales

    /// Pool 2 removed at $100; its stock climbs 7 % a day; the desk's sale of the recovered stock in day 9's gap was
    /// held (moved from the frozen reference) and deposits stayed refused. Now it sells at the fresh close (bounded).
    function test_FRC4_aRemovedPoolsRecoveredStockSellsAfterADrift() public {
        st.configure(8, 20_000);
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        atGap(3);
        hedgeBuy(2, 500 * USD, 5 * TOK);
        settleAll(3, val(100));
        st.removePool(address(pools[2]));
        atGap(4);
        hedgeExit(2, pools[2].sharesOf(address(st), HEDGE));
        uint256 v = 100;
        for (uint256 d = 4; d <= 8; d++) {
            v = v * 107 / 100;
            _operatorDay(d, val(v), val(v), 5 minutes);
            if (d == 4) st.perpClaim(address(pools[2]), 4);
        }
        atGap(9);
        uint256 held = st.stockHeld(address(pools[2]));
        // the bound still holds: below the fresh close − 3 % is refused
        (bool ok, bytes memory r) = address(this).call(
            abi.encodeWithSelector(this.extDeskSell.selector, 2, held, usdForSell(held, val(v), 400))
        );
        assertFalse(ok);
        assertEq(bytes4(r), PriceOutOfBound.selector);
        deskSell(2, held, usdForSell(held, val(v), 0));
        assertFalse(st.recoveryPending());
    }

    // ============ reliability FR-K4/C6: a dispute window below the floor held every close "too soon" for ever

    /// The pool's window is lowered to 30 min: its closes are held with their own reason (4) and no end time
    /// (`until` 0, it does not end by itself); the admin's ack releases one (it used to be refused as too soon).
    function test_FRK4_aWindowBelowTheFloorHasItsOwnReasonAndTheAckReleasesIt() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 0);
        pools[0].setDisputeWindow(30 minutes);
        at(cutoff(2));
        vm.prank(operator);
        pools[0].propose(2, val(100), bytes32("op"));
        at(cutoff(2) + 3 days);
        pools[0].settle(2);
        vm.expectRevert(abi.encodeWithSelector(CloseHeld.selector, address(pools[0]), uint8(4), val(100), 0));
        sv.closeDay();
        sv.ackClose();
        sv.closeDay();
        assertTrue(sv.day(2).priced);
    }

    // ======================== security C6: a pool listed later had no reference until the next deposit

    function test_C6_aPoolListedLaterStartsFromItsSettledValue() public {
        MockStock m = new MockStock("N", "N", 8);
        SharePotPerp pn = newPool(m);
        pn.setTreasury(address(st));
        address[] memory vs = new address[](1);
        vs[0] = address(st);
        pn.setVaults(vs);
        at(cutoff(1));
        pn.propose(1, val(100), bytes32(0));
        pn.settle(1);
        st.addPool(pn, SCALE);
        assertEq(st.guard(address(pn)).ref, val(100));
    }

    // ======================== security C7: the guardian may not overturn the admin's ack

    function test_C7_theGuardianCannotRejectAnAcknowledgedClose() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 0);
        operatorSettles(0, 2, val(130));
        sv.ackClose();
        vm.prank(guardian);
        vm.expectRevert(NotGuardian.selector);
        sv.rejectClose();
        sv.closeDay();
    }
}

/// The mechanics the second-round fixes added: the guard's reference sync, the open-key queue's batches, a removed
/// pool's recovery target and the refund of deposits pending at its removal.
contract VaultFixMechanicsTest is AuditBase {
    event GuardRef(address indexed pool, uint256 indexed day, uint256 value);

    /// A held close becomes the reference once released (anyone's syncGuard, the keeper's each run); a close within
    /// the bound is not taken before it is closeDelaySecs old; a rejected one never.
    function test_syncGuard_followsTrustedClosesOnly() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        Guard memory g = sv.guard(address(pools[0]));
        assertEq(g.ref, val(100));
        assertEq(g.refDay, 1); // captured at the first deposit
        operatorSettles(0, 3, val(130)); // proposed at cutoff(3): held as moved until cutoff(3) + 24 h
        sv.syncGuard();
        assertEq(sv.guard(address(pools[0])).refDay, 2); // day 2 is a day old: trusted; day 3 is not yet
        at(cutoff(3) + 24 hours);
        vm.expectEmit(true, true, false, true, address(sv));
        emit GuardRef(address(pools[0]), 3, val(130));
        sv.syncGuard();
        assertEq(sv.guard(address(pools[0])).ref, val(130));
        // a rejected close never becomes the reference, however old
        operatorSettles(0, 4, val(140));
        vm.prank(guardian);
        sv.rejectClose();
        at(cutoff(4) + 3 days);
        sv.syncGuard();
        assertEq(sv.guard(address(pools[0])).refDay, 3);
    }

    /// The stable vault's sync works on every listed pool, a removed one too (its recovery sales use it).
    function test_syncGuard_stableVaultAnyPool() public {
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        st.removePool(address(pools[2]));
        settleAll(3, val(120));
        at(cutoff(3) + 25 hours);
        st.syncGuard(address(pools[2]));
        assertEq(st.guard(address(pools[2])).ref, val(120));
        assertEq(st.guard(address(pools[2])).refDay, 3);
        vm.expectRevert(UnknownPool.selector);
        st.syncGuard(address(this));
    }

    /// A close prices at most 32 open keys; the next call prices the rest at the same close (no key moves, gas
    /// bounded however long a pool was late).
    function test_aCloseBatchesALongQueue() public {
        opened();
        address[] memory who = new address[](40);
        for (uint256 i = 0; i < 40; i++) {
            who[i] = makeAddr(string(abi.encodePacked("m", vm.toString(i))));
            usdc.mint(who[i], 100 * USD);
            vm.prank(who[i]);
            usdc.approve(address(sv), type(uint256).max);
        }
        for (uint256 d = 2; d < 42; d++) {
            atMember(d);
            assertEq(dep(sv, who[d - 2], 10 * USD, 0), d); // pool 0 settles none of these days in time
        }
        assertEq(sv.openKeys().length, 40);
        at(cutoff(41));
        for (uint256 d = 2; d < 42; d++) {
            pools[0].propose(d, val(100), bytes32(0));
            pools[0].settle(d);
        }
        at(vm.getBlockTimestamp() + MIN_WAIT);
        uint256 g0 = gasleft();
        sv.closeDay();
        uint256 used = g0 - gasleft();
        emit log_named_uint("gas of a 32-key close", used);
        assertLt(used, 10_000_000);
        assertEq(sv.openKeys().length, 8);
        sv.closeDay(); // the rest, at the same close
        assertEq(sv.openKeys().length, 0);
        for (uint256 d = 2; d < 42; d++) assertEq(sv.day(d).pricedAt, 41);
        assertApproxEqRel(sharesOf(sv, who[0]), sharesOf(sv, who[39]), 1e12);
        vm.expectRevert(NothingToClose.selector);
        sv.closeDay();
    }

    /// An entry still unfilled at the removal is part of the recovery once it fills: deposits wait until it is
    /// exited too, fee shares afterwards do not count.
    function test_removePool_anEntryUnfilledAtTheRemovalIsRecoveredToo() public {
        setRates(10, 10);
        st.configure(8, 20_000);
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        atGap(3);
        hedgeBuy(2, 200 * USD, 2 * TOK);
        settleAll(3, val(100));
        atGap(4);
        hedgeBuy(2, 200 * USD, 2 * TOK); // for day 4: unfilled
        uint256 sh3 = pools[2].sharesOf(address(st), HEDGE);
        st.removePool(address(pools[2]));
        StableVault.PoolInfo memory pi = st.poolAt(2);
        assertEq(pi.recoverShares, sh3);
        assertTrue(pi.fillPending);
        assertEq(st.refundThrough(), 0); // no session open: nothing to pay back
        settleAll(4, val(100)); // the day-4 entry fills
        atGap(5);
        hedgeExit(2, sh3); // only the day-3 shares: the day-4 ones are still due
        pi = st.poolAt(2);
        assertFalse(pi.fillPending);
        assertGt(pi.recoverShares, 0);
        assertTrue(st.recoveryPending());
        settleAll(5, val(100));
        st.perpClaim(address(pools[2]), 5);
        atGap(6);
        hedgeExit(2, pools[2].sharesOf(address(st), HEDGE));
        assertEq(st.poolAt(2).recoverShares, 0);
        settleAll(6, val(100));
        st.perpClaim(address(pools[2]), 6);
        uint256 held = st.stockHeld(address(pools[2]));
        deskSell(2, held, usdForSell(held, val(100), 0));
        assertFalse(st.recoveryPending());
    }

    /// Removed and given up within one session: the session's deposits made before the removal are paid back; no
    /// new deposit joins it (it would be paid back too); the next session takes them again.
    function test_removePool_noDepositJoinsASessionPaidBack() public {
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        atGap(3);
        hedgeBuy(2, 500 * USD, 5 * TOK);
        settleAll(3, val(100));
        atMember(4);
        dep(st, bob, 1_000 * USD, 0);
        st.removePool(address(pools[2]));
        st.abandonPool(address(pools[2]));
        assertFalse(st.recoveryPending());
        vm.prank(carol);
        vm.expectRevert(RecoveryPending.selector);
        st.deposit(100 * USD, 0); // session 4 pays its deposits back
        wd(st, alice, 1); // leaving still works
        settle(0, 4, val(100));
        settle(1, 4, val(100));
        st.closeSession();
        assertEq(owedOf(st, bob), 1_000 * USD);
        atMember(5);
        assertEq(dep(st, carol, 100 * USD, 0), cutoff(5));
    }

    /// A pool the vault has nothing in: its removal pays back no pending deposit (nothing is written off).
    function test_removePool_ofAnEmptyPoolPaysNothingBack() public {
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        closeAll(2, val(100));
        atMember(3);
        dep(st, bob, 1_000 * USD, 0);
        vm.expectEmit(true, false, false, true, address(st));
        emit StableVault.PoolRemoved(address(pools[2]), 0);
        st.removePool(address(pools[2]));
        settle(0, 3, val(100));
        settle(1, 3, val(100));
        st.closeSession();
        assertEq(owedOf(st, bob), 0);
        assertApproxEqRel(sharesOf(st, bob), sharesOf(st, alice), 1e12);
    }

    /// waiting(): reasons 1-4 the guard's (4: the window below the floor), 5 not settled, 6 behind.
    function test_waitingReasons() public {
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        pools[1].setDisputeWindow(30 minutes);
        settleAll(2, val(100));
        (uint256 n, address pool, uint8 why) = st.waiting();
        assertEq(n, 1);
        assertEq(pool, address(pools[1]));
        assertEq(why, 4);
        pools[1].setDisputeWindow(6 hours);
        st.closeSession();
        atMember(3);
        dep(st, bob, 1_000 * USD, 0);
        settle(0, 3, val(100));
        (, pool, why) = st.waiting();
        assertEq(pool, address(pools[1]));
        assertEq(why, 6);
        skip(1, 3);
        (, pool, why) = st.waiting();
        assertEq(pool, address(pools[1]));
        assertEq(why, 5);
    }
}

// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./VaultFixture.sol";

/// Every attack of the three Solana audits (/root/ops/audit/sharepot-solana/20261202-2137: whitebox-chain.md,
/// reliability.md, fix-review/{security,reliability,round3}.md), ported to the Base vaults with the same scenario,
/// numbers and pass condition as the Solana regression tests (programs/sharepot-vault/src/engine/tests/audit.rs).
/// Each one fails against the naive version of the defence it tests: the mutation runner (evm/mutation/run.sh,
/// groups "naive-*") applies those naive versions and checks that the named test fails.
contract VaultAttacksTest is VaultFixture {
    // ------------------------------------------------------------------------------------------- helpers

    function extBuy(uint256 u, uint256 g) external {
        buy(u, g);
    }

    function extSell(uint256 g, uint256 u) external {
        sell(g, u);
    }

    function extEnter(uint256 a) external {
        enter(a);
    }

    function deskValue(uint256 v) internal view returns (uint256) {
        return usdc.balanceOf(desk) + usdAt(stocks[0].balanceOf(desk), v);
    }

    /// Keeper + desk leaked: trade round trips at the edge of the price bound (buy at +3 %, sell at −3 %) until the
    /// vault refuses both legs (the Solana `round_trips`).
    function roundTrips(uint256 max) internal returns (uint256 legs) {
        uint256 lv = pools[0].lastValue();
        uint16 b = sv.tradeBoundBps();
        uint256 one = TOK * SCALE / lv; // a dollar's worth of tokens
        uint256 stuck;
        while (legs < max && stuck < 2) {
            uint256 os = sv.ownStock();
            uint256 ou = sv.ownUsdc();
            bool done;
            if (os >= one && os > 0) {
                uint256 g = os;
                while (true) {
                    try this.extSell(g, usdForSell(g, lv, b)) {
                        done = true;
                        break;
                    } catch {}
                    g /= 2;
                    if (g < one) break;
                }
            } else if (ou >= USD) {
                done = _tryBuy(ou, lv, b);
            }
            if (done) {
                legs++;
                stuck = 0;
            } else {
                stuck++;
                if (stuck == 1) {
                    // the other leg may still fit (a buy when the sale did not)
                    os = sv.ownStock();
                    ou = sv.ownUsdc();
                    if (os == 0 || ou < USD) break;
                    if (_tryBuy(ou / 2, lv, b)) {
                        legs++;
                        stuck = 0;
                    }
                }
            }
        }
    }

    function _tryBuy(uint256 u, uint256 lv, uint16 b) internal returns (bool) {
        while (u >= USD) {
            try this.extBuy(u, tokForBuy(u, lv, b)) {
                return true;
            } catch {}
            u /= 2;
        }
        return false;
    }

    // ================================================================= whitebox-chain.md (first audit)

    /// F-A (audit_01): the only holder shrinks the vault to 1 share, then sends USDC straight to the vault in the
    /// same transaction as the permissionless close: the next depositor's $10,000 got 0 shares. Now NAV reads the
    /// books (the gift is dust), pricing has a virtual holder, and a deposit worth < 1 share per USDC is refused.
    function test_audit01_inflation_nextDepositorGetsZeroShares() public {
        opened();
        uint256 m0 = usdc.balanceOf(mallory);
        atMember(2);
        dep(st, mallory, USD, 0);
        settleAll(2, val(100));
        st.closeSession();
        uint256 sh = sharesOf(st, mallory);
        atMember(3);
        wd(st, mallory, sh - 1);
        settleAll(3, val(100));
        st.closeSession();
        st.claim(mallory);
        assertEq(st.totalShares(), 1);
        atMember(4);
        dep(st, alice, 10_000 * USD, 0);
        settleAll(4, val(100));
        vm.prank(mallory);
        usdc.transfer(address(st), 10_000 * USD); // the gift, right before the close
        st.closeSession();
        uint256 aliceSh = sharesOf(st, alice);
        assertGt(aliceSh, 0, "alice's $10,000 minted 0 shares");
        atMember(5);
        wd(st, mallory, 1);
        wd(st, alice, aliceSh);
        settleAll(5, val(100));
        st.closeSession();
        try st.claim(mallory) {} catch {} // her one share is worth < 1 raw unit: nothing to claim
        int256 profit = int256(usdc.balanceOf(mallory)) - int256(m0);
        assertLe(profit, 0, "mallory profited");
        assertGe(st.claim(alice), 10_000 * USD - 10, "alice lost money");
    }

    /// F-A (audit_01b): a gift of only $6,000 stole $2,000 from the next depositor.
    function test_audit01b_inflation_partialWithASmallerGift() public {
        opened();
        uint256 m0 = usdc.balanceOf(mallory);
        atMember(2);
        dep(sv, mallory, USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        atMember(3);
        wd(sv, mallory, sharesOf(sv, mallory) - 1);
        settle(0, 3, val(100));
        sv.closeDay();
        sv.claim(mallory);
        atMember(4);
        dep(sv, alice, 10_000 * USD, 0);
        settle(0, 4, val(100));
        vm.prank(mallory);
        usdc.transfer(address(sv), 6_000 * USD);
        sv.closeDay();
        uint256 aliceSh = sharesOf(sv, alice);
        atMember(5);
        wd(sv, mallory, 1);
        wd(sv, alice, aliceSh);
        settle(0, 5, val(100));
        sv.closeDay();
        try sv.claim(mallory) {} catch {}
        uint256 a = sv.claim(alice);
        assertLe(int256(usdc.balanceOf(mallory)) - int256(m0), 0, "mallory profited");
        assertGe(a, 10_000 * USD - 1, "alice lost money");
    }

    /// F-E (audit_02): an exit claimed outside the vault; a later entry is filled, so the pool's claim returns
    /// without tokens (it only books the entry) and a vault claim path that drops the record anyway priced the next
    /// depositor against a NAV short by the exit. Now the record is dropped only with its tokens booked.
    function test_audit02_exitRecordDroppedWithoutTokens() public {
        opened();
        atMember(2);
        dep(st, alice, 1_000 * USD, 0);
        settleAll(2, val(100));
        st.closeSession();
        atGap(3);
        hedgeBuy(0, 500 * USD, 5 * TOK); // entry, day 3
        settleAll(3, val(100));
        atGap(4);
        hedgeExit(0, pools[0].sharesOf(address(st), HEDGE)); // exit, day 4
        atGap(5);
        // day 4 is late: the keeper acts in day 5's gap (allowed: nothing priceable is open)
        hedgeBuy(0, 500 * USD, 5 * TOK); // entry, day 5
        settleAll(4, val(100));
        settleAll(5, val(100));
        pools[0].claim(address(st), 4, HEDGE); // the outsider, straight in the pool (pays the vault)
        st.perpClaim(address(pools[0]), 4); // the vault's claim path: must book the 5 tokens, not drop them
        atMember(6);
        dep(st, mallory, 1_000 * USD, 0);
        settleAll(6, val(100));
        st.closeSession();
        // the vault holds alice's $1,000 (5 tokens back, 5 in the hedge): mallory's $1,000 buys half
        assertApproxEqAbs(st.lastNav(), 2_000 * USD, 2);
        assertApproxEqRel(sharesOf(st, mallory), sharesOf(st, alice), 1e12);
    }

    /// F-D (audit_03): the keeper alone looped enter + cancel; each cancel kept the entry fee for the treasury
    /// (86.5 % of the stock vault's stock in 2,000 cycles). The keeper cannot cancel any more.
    function test_audit03_keeperAloneBleedsWithEnterCancel() public {
        setRates(10, 0);
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 10 * TOK);
        settle(0, 2, val(100));
        sv.closeDay();
        atMember(3);
        uint256 s0 = sv.stockHeld();
        enter(sv.ownStock());
        vm.prank(keeper);
        vm.expectRevert(NotAdmin.selector);
        sv.perpCancel(0);
        StockVault.Pos memory p = sv.position();
        assertEq(sv.stockHeld() + p.unfilled, s0); // nothing lost
    }

    /// ② (audit_04): keeper + desk round trips at ±3 % drained 97 % including pending deposits. Now own assets only
    /// and the turnover cap: the desk gains at most bound / (1 − bound) of the day's allowance.
    function test_audit04_roundTripsDrainIncludingPending() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        atMember(3);
        dep(sv, bob, 5_000 * USD, 0); // pending until day 3's close
        uint256 d0 = deskValue(val(100));
        roundTrips(60);
        uint256 gain = deskValue(val(100)) - d0;
        assertGe(sv.usdcHeld(), sv.pendingUsdc(), "bob's pending USDC spent");
        assertEq(sv.pendingUsdc(), 5_000 * USD);
        // the day's allowance: 25 % of $1,000 + $1,000 of priced deposits
        assertLe(gain, 1_250 * USD * 300 / 9_700 + 10_000, "drained beyond the bound");
        settle(0, 3, val(100));
        sv.closeDay(); // not Insolvent: bob is priced, his $5,000 whole
        assertApproxEqAbs(sharesOf(sv, bob) * sv.lastNav() / sv.totalShares(), 5_000 * USD, USD);
    }

    /// audit_05: the user lead boundaries seen by a member: a pool user is refused at cutoff − lead, and a member at
    /// that second goes to the next day.
    function test_audit05_userLeadBoundaries() public {
        opened();
        uint256 c = cutoff(2);
        at(c - LEAD - 1);
        assertEq(pdep(p1, 0, LONG2, TOK), 2);
        at(c - LEAD);
        vm.prank(p2);
        vm.expectRevert(SharePotPerp.UserWindowClosed.selector);
        pools[0].requestDeposit(LONG2, TOK);
        assertEq(dep(sv, alice, 10 * USD, 0), 3);
        assertEq(dep(st, alice, 10 * USD, 0), cutoff(3));
    }

    /// F-B (audit_06): the 1x guard counted members' unpriced deposits as the vault's own: the keeper alone put
    /// pending stock into Long 2x (6x for the existing members on a 5 % fall).
    function test_audit06_oneXGuardCountsPendingDeposits() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 10 * TOK);
        settle(0, 2, val(100));
        sv.closeDay();
        atMember(3);
        pdep(p1, 0, SHORT2, 100 * TOK);
        atGap(3);
        dep(sv, bob, 0, 100 * TOK);
        dep(sv, carol, 10_000 * USD, 0);
        vm.expectRevert(NotOwnStock.selector);
        this.extEnter(110 * TOK);
        // and with only its own 10 tokens the guard counts only its own USDC
        enter(10 * TOK);
        vm.expectRevert(NotOwnStock.selector);
        sv.perpEnter(1); // (the admin: the keeper enters once a day)
    }

    /// F-B, the USDC half: pending USDC deposits never back the 1x guard.
    function test_audit06b_theGuardIgnoresPendingUsdc() public {
        opened();
        atMember(2);
        dep(sv, alice, 0, 10 * TOK); // all stock, no USDC of its own
        settle(0, 2, val(100));
        sv.closeDay();
        atGap(3);
        dep(sv, carol, 10_000 * USD, 0); // pending
        vm.expectRevert(ExposureTooHigh.selector);
        this.extEnter(10 * TOK);
        vm.expectRevert(ExposureTooHigh.selector);
        this.extEnter(1);
    }

    // ================================================================ fix-review round 2

    /// FR-1: day 3 settled but not closed, then day 4 skipped: closeDay cannot price day 3 until day 5 settles, so
    /// day 3 must not block day 5's gap.
    function test_r2_fr1_aSettledUnclosedDayThenASkipDoesNotFreezeTheGap() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 10 * TOK);
        settleAll(2, val(100));
        sv.closeDay();
        atMember(3);
        dep(sv, bob, 500 * USD, 0);
        settleAll(3, val(100)); // no close after it
        skip(0, 4);
        settle(1, 4, val(100));
        settle(2, 4, val(100));
        atGap(5);
        vm.expectRevert(NotLatestClose.selector);
        sv.closeDay();
        enter(TOK);
        settleAll(5, val(100));
        sv.closeDay();
        assertEq(sv.day(3).pricedAt, 5);
        // the stable vault: the same with one pool's skip
        atMember(6);
        dep(st, alice, 1_000 * USD, 0);
        settleAll(6, val(100));
        st.closeSession();
        atMember(7);
        dep(st, bob, 500 * USD, 0);
        settleAll(7, val(100)); // no close after it
        skip(1, 8);
        settle(0, 8, val(100));
        settle(2, 8, val(100));
        atGap(9);
        vm.expectRevert(NotLatestClose.selector);
        st.closeSession();
        hedgeBuy(0, 100 * USD, TOK); // not frozen
        settleAll(9, val(100));
        st.closeSession();
        assertEq(st.day(cutoff(7)).pricedAt, cutoff(9));
    }

    /// FR-2 (fr_02): with no member activity nobody closes, and a cap based on the last close's NAV allowed ~3 % of
    /// the ORIGINAL NAV a day — a linear drain. The daily part follows the vault's value now.
    function test_r2_fr2_theCapShrinksWithTheVault() public {
        opened();
        atMember(2);
        dep(sv, alice, 10_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        uint256 nav0 = svNav(val(100));
        for (uint256 d = 3; d < 13; d++) {
            atGap(d);
            roundTrips(60);
            settle(0, d, val(100));
        }
        uint256 left = svNav(val(100)) * 1e18 / nav0;
        // day 1: ≤ 3.09 % × (25 % + the deposit allowance); days 2-10: ≤ 3.09 % × 25 % of what is left
        uint256 bound = (1e18 - 309e14 * 125 / 100) * _pow(1e18 - 309e14 / 4, 9) / 1e18;
        assertGe(left + 1e15, bound);
    }

    /// FR-2 / R-11 in detail: each perp day loses at most bound / (1 − bound) of its allowance (25 % of the value at
    /// the day's start + the flow allowance left); the first day ≤ 3.9 %, the next ≤ 0.78 % of what is left; bob's
    /// pending deposit is never touched.
    function test_r2_fr2_drainBoundPerDayAndOverTenDays() public {
        opened();
        atMember(2);
        dep(sv, alice, 10_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        atMember(3);
        dep(sv, bob, 5_000 * USD, 0); // pending: never priced in this test
        uint256 nav0 = svNav(val(100));
        uint256 prev = nav0;
        for (uint256 d = 3; d < 13; d++) {
            atGap(d);
            uint256 cap = sv.navNow() * sv.turnoverBps() / 10_000 + sv.flowLeft();
            uint256 d0 = deskValue(val(100));
            roundTrips(60);
            uint256 gain = deskValue(val(100)) - d0;
            assertLe(gain, cap * 300 / 9_700 + USD, "took more than the bound of the allowance");
            assertLe(gain, prev * 39 / 1_000 + USD, "more than 3.9 % in a day");
            assertGe(sv.usdcHeld(), sv.pendingUsdc() + sv.owedUsdc(), "bob's pending USDC spent");
            assertEq(sv.pendingUsdc(), 5_000 * USD);
            settle(0, d, val(100));
            prev = svNav(val(100));
        }
        uint256 floor_ = (1e18 - 39e15) * _pow(1e18 - 78e14, 9) / 1e18;
        assertGe(prev * 1e18 / nav0 + 1e15, floor_);
    }

    function _pow(uint256 x, uint256 n) internal pure returns (uint256 r) {
        r = 1e18;
        for (uint256 i = 0; i < n; i++) r = r * x / 1e18;
    }

    /// R-7: a cap of 0 and a skip right after a close stranded that close's flow allowance (the stock vault could
    /// not buy the half of a big deposit). It is carried until used; a later close adds to it.
    function test_r2_r7_theFlowAllowanceSurvivesASkip() public {
        sv.configure(8, 0);
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        skip(0, 3);
        atGap(4);
        assertEq(sv.turnoverRoom(), 1_000 * USD); // the deposit's allowance, after the skip
        buy(500 * USD, 5 * TOK);
        assertEq(sv.turnoverRoom(), 500 * USD); // no more than the deposit
        atMember(5);
        dep(sv, carol, USD, 0);
        settle(0, 4, val(100));
        settle(0, 5, val(100));
        sv.closeDay();
        buy(500 * USD, 5 * TOK);
    }

    /// R-11: a big deposit that leaves again leaves no allowance behind (capped at the NAV, net of withdrawals).
    function test_r2_theFlowAllowanceCannotBePumped() public {
        sv.configure(8, 0);
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        atMember(3);
        dep(sv, mallory, 100_000 * USD, 0);
        settle(0, 3, val(100));
        sv.closeDay();
        assertEq(sv.flowLeft(), 101_000 * USD);
        atMember(4);
        wd(sv, mallory, sharesOf(sv, mallory));
        settle(0, 4, val(100));
        sv.closeDay();
        sv.claim(mallory);
        assertEq(sv.flowLeft(), 1_000 * USD);
        buy(1_000 * USD, 10 * TOK);
        vm.expectRevert(TurnoverCap.selector);
        this.extSell(10 * TOK, 1_000 * USD);
    }

    /// Withdrawals add nothing to the flow allowance (they are paid by exempt sales).
    function test_r2_withdrawalsAddNoFlowAllowance() public {
        sv.configure(8, 0);
        opened();
        atMember(2);
        dep(sv, alice, 2_000 * USD, 0);
        dep(sv, bob, 2_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        atGap(3);
        buy(2_000 * USD, 20 * TOK);
        sell(20 * TOK, 2_000 * USD);
        assertEq(sv.flowLeft(), 0);
        atMember(4);
        wd(sv, alice, sharesOf(sv, alice));
        settle(0, 3, val(100));
        settle(0, 4, val(100));
        sv.closeDay();
        assertEq(sv.owedUsdc(), 2_000 * USD);
        assertEq(sv.flowLeft(), 0);
        vm.expectRevert(TurnoverCap.selector);
        this.extBuy(100 * USD, TOK);
        assertEq(sv.claim(alice), 2_000 * USD);
    }

    /// R-4: every member left and the stock rose a little before it was sold: the sale covering what is owed must
    /// be allowed to round up by one stock unit, or the last claimer is stuck for a few raw units (also with cap 0).
    function test_r2_r4_theLastMemberClaimsInFullAfterASmallRise() public {
        uint16[2] memory caps = [uint16(2_500), 0];
        uint256[4] memory ups = [uint256(1), 37, 100, 300];
        for (uint256 c = 0; c < 2; c++) {
            for (uint256 u = 0; u < 4; u++) {
                uint256 snap = vm.snapshotState();
                sv.configure(8, caps[c]);
                opened();
                atMember(2);
                dep(sv, alice, 1_000 * USD, 0);
                settle(0, 2, val(100));
                sv.closeDay();
                atGap(3);
                buy(1_000 * USD, 10 * TOK); // all in stock
                atMember(4);
                wd(sv, alice, sharesOf(sv, alice));
                settle(0, 3, val(100));
                settle(0, 4, val(100));
                sv.closeDay(); // owed $1,000
                uint256 v5 = val(100) + val(100) * ups[u] / 10_000;
                settle(0, 5, v5); // the stock is worth a little more when it is sold
                uint256 owed = owedOf(sv, alice);
                uint256 short_ = owed - sv.usdcHeld();
                uint256 need = (short_ * SCALE * TOK + v5 * USD - 1) / (v5 * USD); // rounded up to cover it
                if (need > sv.stockHeld()) need = sv.stockHeld();
                uint256 out = (need * v5 * USD + SCALE * TOK - 1) / (SCALE * TOK);
                sell(need, out);
                assertEq(sv.claim(alice), owed);
                vm.revertToState(snap);
            }
        }
    }

    /// R-10: a sale may not take members' unpriced stock deposits.
    function test_r2_r10_aSaleNeverTakesPendingStock() public {
        opened();
        atMember(2);
        dep(sv, alice, 1_000 * USD, 10 * TOK);
        settle(0, 2, val(100));
        sv.closeDay();
        atMember(3);
        dep(sv, bob, 0, 100 * TOK); // pending
        vm.expectRevert(NotOwnStock.selector);
        this.extSell(11 * TOK, 1_100 * USD);
        sell(10 * TOK, 1_000 * USD);
    }

    /// FR-3 (fr_03): the keeper alone exited the stable vault's whole hedge; the claimed stock stayed loose and the
    /// 0x vault was long. The hedge comes apart only with the desk (or by the admin).
    function test_r2_fr3_theKeeperAloneCannotTakeTheHedgeApart() public {
        opened();
        atMember(2);
        dep(st, alice, 10_000 * USD, 0);
        settleAll(2, val(100));
        st.closeSession();
        atGap(3);
        hedgeBuy(0, 10_000 * USD, 100 * TOK);
        settleAll(3, val(100));
        atGap(4);
        uint256 sh = pools[0].sharesOf(address(st), HEDGE);
        // a keeper authorization sent by the keeper itself is not the desk's
        uint256 dl = vm.getBlockTimestamp() + 60;
        bytes memory sig =
            sigFor(st, KEEPER_PK, keccak256(abi.encode(st.HEDGE_EXIT_TYPEHASH(), address(pools[0]), sh, uint256(77), dl)));
        vm.prank(keeper);
        vm.expectRevert(NotDesk.selector);
        st.hedgeExit(address(pools[0]), sh, 77, dl, sig);
        // and the stable vault has no keeper-alone exit at all
        (bool ok,) = address(st).call(abi.encodeWithSignature("perpExit(uint256)", sh));
        assertFalse(ok);
        assertEq(st.exits(address(pools[0])).length, 0);
        assertEq(pools[0].sharesOf(address(st), HEDGE), sh);
    }

    /// fr_02 as the auditor ran it: 40 perp days of round trips with no close.
    function test_fr02_turnoverCapDoesNotShrinkWithTheBleed() public {
        opened();
        atMember(2);
        dep(sv, alice, 10_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        uint256 nav0 = svNav(val(100));
        uint256 lv = val(100);
        for (uint256 d = 3; d < 43; d++) {
            atGap(d);
            while (true) {
                uint256 own = sv.ownUsdc();
                uint256 room = sv.turnoverRoom();
                uint256 u = own < room / 2 ? own : room / 2;
                if (u < USD) break;
                uint256 g = tokForBuy(u, lv, 300);
                try this.extBuy(u, g) {} catch { break; }
                try this.extSell(g, usdForSell(g, lv, 300)) {} catch { break; }
            }
            settle(0, d, val(100));
        }
        // a cap based on the last close's NAV drains linearly (~0.77 % of the ORIGINAL NAV a day: 66 % left after 40
        // days); following the vault it compounds: ≥ (1 − 3.09 % × 125 %) × (1 − 3.09 % × 25 %)^39 = 71 % left
        uint256 bound = (1e18 - 309e14 * 125 / 100) * _pow(1e18 - 309e14 / 4, 39) / 1e18;
        assertGe(svNav(val(100)) * 1e18 / nav0 + 1e15, bound);
    }

    // ================================================================ fix-review round 3

    /// The auditor's cycle: alice $10,000; keeper + desk drain at the edge of the bound; mallory (the same attacker)
    /// deposits $10,000 on odd days and withdraws it on even days. `smart`: drain only while mallory's money is
    /// pending (not at risk). Returns alice's share of her start (1e18 = 100 %), and the attackers' net gain.
    function r3Cycle(bool smart) internal returns (uint256 alicePart, int256 net) {
        opened();
        atMember(2);
        dep(sv, alice, 10_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        uint256 nav0 = svNav(val(100));
        int256 m0 = int256(usdc.balanceOf(mallory));
        uint256 d0 = deskValue(val(100));
        bool malIn;
        for (uint256 d = 3; d < 13; d++) {
            atMember(d);
            try sv.claim(mallory) {} catch {}
            if (!malIn) {
                dep(sv, mallory, 10_000 * USD, 0);
                malIn = true;
            } else {
                uint256 sh = sharesOf(sv, mallory);
                if (sh > 0) wd(sv, mallory, sh);
                malIn = false;
            }
            atGap(d);
            if (!smart || malIn) roundTrips(60);
            try sv.claim(mallory) {} catch {}
            settle(0, d, val(100));
            uint256[] memory ks = sv.openKeys();
            bool due;
            for (uint256 k = 0; k < ks.length; k++) if (ks[k] <= d) due = true;
            if (due) sv.closeDay();
        }
        atMember(13);
        try sv.claim(mallory) {} catch {}
        uint256 nav = svNav(val(100));
        uint256 ts = sv.totalShares();
        alicePart = sharesOf(sv, alice) * nav / ts * 1e18 / nav0;
        uint256 malLeft = (ts == 0 ? 0 : sharesOf(sv, mallory) * nav / ts) + owedOf(sv, mallory);
        int256 mal = int256(usdc.balanceOf(mallory)) - m0 + int256(malLeft);
        net = int256(deskValue(val(100))) - int256(d0) + mal;
    }

    /// R3-1: the deposit/withdraw cycle refilled the flow allowance every other day (alice kept 82.6 %). Each
    /// close's allowance is net of its withdrawals now: alice keeps what she keeps without the cycle (≥ 90 %).
    function test_r3_aDepositWithdrawCycleDoesNotRefillTheAllowance() public {
        (uint256 a,) = r3Cycle(true);
        assertGe(a, 90e16, "alice keeps less than 90 %");
    }

    /// R3-1, the other way: drain in every gap, also while mallory's own money is in: her deposit adds allowance
    /// while it is there, but the drain hits her money pro rata too; alice's loss is what the attackers gain.
    function test_r3_drainingWhileTheCyclingMoneyIsInCostsTheAttackerToo() public {
        (uint256 a, int256 net) = r3Cycle(false);
        int256 aliceLoss = int256(10_000 * USD) - int256(a * 10_000 * USD / 1e18);
        assertApproxEqAbs(aliceLoss, net, USD);
        uint256 floor_ = (1e18 - 309e14 * 125 / 100) * _pow(1e18 - 78e14 - 309e14 / 4, 9) / 1e18;
        assertGe(a + 5e15, floor_);
    }

    /// The flow allowance never exceeds the vault: unused allowance while the value falls is cut to the NAV.
    function test_r3_theFlowAllowanceNeverExceedsTheVault() public {
        sv.configure(8, 0);
        opened();
        atMember(2);
        dep(sv, alice, 0, 10 * TOK); // $1,000 of stock
        settle(0, 2, val(100));
        sv.closeDay();
        assertEq(sv.flowLeft(), 1_000 * USD);
        atMember(3);
        dep(sv, bob, USD, 0);
        settle(0, 3, val(40)); // −60 %: the vault is worth $400 (+ bob's dollar)
        sv.ackClose(); // (beyond the close guard's 25 %: the admin acknowledges it)
        sv.closeDay();
        assertEq(sv.lastNav(), 401 * USD);
        assertEq(sv.flowLeft(), 401 * USD);
        sell(10 * TOK, 400 * USD);
        vm.expectRevert(TurnoverCap.selector);
        this.extBuy(2 * USD, tokForBuy(2 * USD, val(40), 300));
    }

    // ===================================================================== reliability.md (first audit)

    /// 清單外-1 / R-9: a NAV below zero (everyone left, the stock fell before it was sold) freezes pricing for all;
    /// a gift does not unfreeze it, the admin's top-up does (StockVaultTest covers the details). Here: the frozen
    /// vault never prices a new deposit at the negative NAV.
    function test_rel1_navBelowZeroNeverPricesNewMoney() public {
        opened();
        atMember(2);
        dep(sv, alice, 0, 10 * TOK);
        settle(0, 2, val(100));
        sv.closeDay();
        atMember(3);
        wd(sv, alice, sharesOf(sv, alice));
        settle(0, 3, val(100));
        sv.closeDay();
        atMember(4);
        dep(sv, bob, 1_000 * USD, 0);
        settle(0, 4, val(99));
        vm.expectRevert(Insolvent.selector);
        sv.closeDay();
        assertEq(sv.member(bob).depUsdc, 1_000 * USD); // still pending, untouched
    }

    // ====================================================================== multi-pool (Base only)

    /// The stable vault's turnover day changes once per session, however the pools' settlements interleave: a
    /// leaked keeper + desk cannot reset the daily part by settling one pool after the other.
    function test_stableTurnoverDayResetsOncePerSession() public {
        opened();
        atMember(2);
        dep(st, alice, 9_000 * USD, 0);
        settleAll(2, val(100));
        st.closeSession();
        atGap(3);
        hedgeBuy(0, 3_000 * USD, 30 * TOK);
        settleAll(3, val(100));
        // session 4: pools settle one by one; a counted sale in between each
        atGap(4);
        hedgeExit(0, pools[0].sharesOf(address(st), HEDGE));
        settle(0, 4, val(100));
        st.perpClaim(address(pools[0]), 4);
        uint256 room0 = st.turnoverRoom();
        deskSell(0, 10 * TOK, 1_000 * USD);
        assertEq(st.turnoverRoom(), room0 - 1_000 * USD);
        settle(1, 4, val(100)); // the same session in another pool: no new daily part
        assertEq(st.turnoverRoom(), room0 - 1_000 * USD);
        settle(2, 4, val(100));
        assertEq(st.turnoverRoom(), room0 - 1_000 * USD);
        settle(0, 5, val(100)); // the next session: a new daily part
        assertGt(st.turnoverRoom(), room0 - 1_000 * USD);
    }
}

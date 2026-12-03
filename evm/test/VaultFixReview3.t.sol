// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./VaultAudit2.t.sol";

/// The fix review's round 3 (/root/ops/audit/sharepot-base/20261203-1241/fix-review/round3.md): the close guard's
/// rejections. R3-1: a rejection never lapses because the next close is rejected too (the reviewer's PoC: the guardian
/// rejected fake days 4 and 5 at once, day 4 became the reference and day 6's fake close was traded at as it settled).
/// R3-2: a rejection of the close that already is the reference gives the reference back to the one before it.
contract VaultFixReview3Test is AuditBase {
    function extSell(uint256 a, uint256 b) external {
        sell(a, b);
    }

    function _why(bytes memory r) internal pure returns (bytes4 sel, uint8 why) {
        sel = bytes4(r);
        if (sel == CloseHeld.selector && r.length >= 132) {
            bytes memory a = new bytes(r.length - 4);
            for (uint256 i = 0; i < a.length; i++) a[i] = r[i + 4];
            (, why,,) = abi.decode(a, (address, uint8, uint256, uint256));
        }
    }

    function _sellHeld(uint256 value) internal returns (uint8 why) {
        (bool ok, bytes memory r) =
            address(this).call(abi.encodeWithSelector(this.extSell.selector, 3 * TOK, usdForSell(3 * TOK, value, 300)));
        assertFalse(ok, "the sale went through");
        bytes4 sel;
        (sel, why) = _why(r);
        assertEq(sel, CloseHeld.selector);
    }

    /// Day 3 honest at $100, the reference; the vault holds 10 stock.
    function _setup() internal {
        opened();
        atMember(2);
        dep(sv, alice, 2_000 * USD, 0);
        settle(0, 2, val(100));
        sv.closeDay();
        atGap(3);
        buy(1_000 * USD, 10 * TOK);
        operatorSettles(0, 3, val(100));
        at(cutoff(3) + 25 hours);
        sv.syncGuard();
        assertEq(sv.guard(address(pools[0])).refDay, 3);
    }

    function _ref() internal view returns (uint256 day, uint256 value) {
        Guard memory g = sv.guard(address(pools[0]));
        return (g.refDay, g.ref);
    }

    /// R3-1: two rejections in a row: the first day never becomes the reference, and the third fake close at the same
    /// value is still held as moved (compared with day 3) when it settles.
    function test_R3_1_twoRejectionsInARowKeepTheFirstOut() public {
        _setup();
        operatorSettles(0, 4, val(60));
        vm.prank(guardian);
        sv.rejectClose();
        operatorSettles(0, 5, val(60));
        assertEq(_sellHeld(val(60)), 2);
        vm.prank(guardian);
        sv.rejectClose();
        vm.prank(mallory);
        sv.syncGuard();
        (uint256 d, uint256 v) = _ref();
        assertEq(d, 3, "a rejected day became the reference");
        assertEq(v, val(100));
        if (vm.getBlockTimestamp() < cutoff(6)) at(cutoff(6));
        vm.prank(operator);
        pools[0].propose(6, val(60), bytes32("op"));
        at(vm.getBlockTimestamp() + DISPUTE);
        pools[0].settle(6);
        assertEq(_sellHeld(val(60)), 2, "the third fake close was not held");
        sv.syncGuard();
        (d,) = _ref();
        assertEq(d, 3);
    }

    /// A real close after a rejected one is trusted as usual a day after its proposal (the rejection covers the days up
    /// to it, never after it).
    function test_R3_1_aRealCloseAfterARejectionBecomesTheReference() public {
        _setup();
        operatorSettles(0, 4, val(60));
        vm.prank(guardian);
        sv.rejectClose();
        operatorSettles(0, 5, val(85)); // the pool's own move limit: at most 50 % from the last value
        sv.syncGuard();
        (uint256 d,) = _ref();
        assertEq(d, 3);
        at(cutoff(5) + 26 hours);
        sv.syncGuard();
        (uint256 d2, uint256 v2) = _ref();
        assertEq(d2, 5);
        assertEq(v2, val(85));
    }

    /// The admin acknowledging a rejected close prices it; the days before it stay rejected.
    function test_R3_1_anAckOfARejectedCloseKeepsTheEarlierRejection() public {
        _setup();
        operatorSettles(0, 4, val(60));
        vm.prank(guardian);
        sv.rejectClose();
        operatorSettles(0, 5, val(85));
        vm.prank(guardian);
        sv.rejectClose();
        vm.prank(admin);
        sv.ackClose();
        Guard memory g = sv.guard(address(pools[0]));
        assertEq(g.refDay, 5);
        assertEq(g.rejected, 4);
        assertEq(g.acked, 5);
    }

    /// R3-2: a rejection more than a day late (the close already is the reference) gives the reference back, and the
    /// next fake close at that value is held as moved.
    function test_R3_2_aLateRejectionGivesTheReferenceBack() public {
        _setup();
        operatorSettles(0, 4, val(60));
        at(cutoff(4) + 26 hours);
        sv.syncGuard();
        (uint256 d,) = _ref();
        assertEq(d, 4);
        vm.prank(guardian);
        sv.rejectClose();
        (uint256 d2, uint256 v2) = _ref();
        assertEq(d2, 3, "the reference stayed on the rejected close");
        assertEq(v2, val(100));
        sv.syncGuard();
        (d2,) = _ref();
        assertEq(d2, 3);
        operatorSettles(0, 5, val(60));
        assertEq(_sellHeld(val(60)), 2);
    }

    /// The admin rejecting a close it acknowledged withdraws the acknowledgement and gives the reference back.
    function test_R3_2_anAdminRejectionOfItsOwnAckUndoesIt() public {
        _setup();
        operatorSettles(0, 4, val(60));
        vm.prank(admin);
        sv.ackClose();
        (uint256 d,) = _ref();
        assertEq(d, 4);
        vm.prank(admin);
        sv.rejectClose();
        Guard memory g = sv.guard(address(pools[0]));
        assertEq(g.acked, 0);
        assertEq(g.rejected, 4);
        assertEq(g.refDay, 3);
        assertEq(g.ref, val(100));
        assertEq(_sellHeld(val(60)), 3);
    }
}

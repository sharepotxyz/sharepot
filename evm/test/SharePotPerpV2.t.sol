// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {SharePotPerp} from "../src/SharePotPerp.sol";
import {MockStock} from "../src/MockStock.sol";

/// Version 2 of the pool: the user lead (ordinary users stop `userLeadSecs` before each cutoff) and the vault list
/// (the registered vaults may request until the cutoff). Everything else is version 1 (SharePotPerp.t.sol).
contract SharePotPerpV2Test is Test {
    SharePotPerp perp;
    MockStock nvda;
    address admin = address(this);
    address operator = makeAddr("operator");
    address treasury = makeAddr("treasury");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address vaultA = makeAddr("vaultA");
    address vaultB = makeAddr("vaultB");

    uint8 constant LONG2 = 0;
    uint8 constant HEDGE = 1;
    uint64 constant T0 = 1_700_000_000;
    uint64 constant LEAD = 1200;
    uint256 constant ONE = 1e8;

    function setUp() public {
        vm.warp(T0);
        nvda = new MockStock("NVIDIA xStock", "NVDAc", 8);
        uint8[] memory cs = new uint8[](4);
        bool[] memory longs = new bool[](4);
        cs[0] = 1;
        longs[0] = true;
        cs[1] = 1;
        cs[2] = 2;
        cs[3] = 3;
        perp = new SharePotPerp(address(nvda), admin, operator, address(0), treasury, 10, 0, 0, cs, longs, HEDGE);
        address[5] memory who = [alice, bob, vaultA, vaultB, treasury];
        for (uint256 i = 0; i < who.length; i++) {
            nvda.mint(who[i], 1_000_000 * ONE);
            vm.prank(who[i]);
            nvda.approve(address(perp), type(uint256).max);
        }
        uint64[] memory cutoffs = new uint64[](10);
        for (uint256 i = 0; i < 10; i++) cutoffs[i] = uint64(T0 + (i + 1) * 1 days);
        vm.prank(operator);
        perp.schedule(cutoffs);
        perp.setUserLead(LEAD);
        address[] memory vs = new address[](1);
        vs[0] = vaultA;
        perp.setVaults(vs);
    }

    function cutoff(uint256 d) internal pure returns (uint256) {
        return T0 + d * 1 days;
    }

    function test_version() public view {
        assertEq(perp.VERSION(), 2);
        assertEq(perp.userLeadSecs(), LEAD);
        assertTrue(perp.isVault(vaultA));
        assertFalse(perp.isVault(vaultB));
        assertEq(perp.vaults().length, 1);
    }

    /// One second before cutoff − lead a user may request; at cutoff − lead every user request is refused (deposit,
    /// cancel, redeem) and never moved to the next day; a registered vault keeps requesting into the same day until
    /// the cutoff; at the cutoff everything goes to the next day.
    function test_userLeadBoundaries() public {
        vm.prank(alice);
        perp.requestDeposit(LONG2, 100 * ONE); // day 1, to have shares later
        vm.warp(cutoff(1));
        perp.propose(1, 100e8, bytes32(0));
        perp.settle(1);
        vm.warp(cutoff(2) - LEAD - 1);
        vm.prank(bob);
        assertEq(perp.requestDeposit(LONG2, ONE), 2);
        vm.warp(cutoff(2) - LEAD);
        vm.prank(bob);
        vm.expectRevert(SharePotPerp.UserWindowClosed.selector);
        perp.requestDeposit(LONG2, ONE);
        vm.prank(bob);
        vm.expectRevert(SharePotPerp.UserWindowClosed.selector);
        perp.cancelDeposit(LONG2, 0);
        uint256 sh = perp.sharesOf(alice, LONG2);
        vm.prank(alice);
        vm.expectRevert(SharePotPerp.UserWindowClosed.selector);
        perp.requestRedeem(LONG2, sh);
        // the registered vault: same day, until the cutoff, all three requests
        vm.warp(cutoff(2) - 1);
        vm.startPrank(vaultA);
        assertEq(perp.requestDeposit(HEDGE, 10 * ONE), 2);
        perp.cancelDeposit(HEDGE, 5 * ONE);
        vm.stopPrank();
        // an unregistered address is an ordinary user
        vm.prank(vaultB);
        vm.expectRevert(SharePotPerp.UserWindowClosed.selector);
        perp.requestDeposit(HEDGE, ONE);
        // claims and credits are not requests: they work in the gap
        perp.credit(alice, LONG2);
        // at the cutoff: the next day for everyone (users in its window)
        vm.warp(cutoff(2));
        vm.prank(bob);
        assertEq(perp.requestDeposit(LONG2, ONE), 3);
        vm.prank(alice);
        assertEq(perp.requestRedeem(LONG2, sh / 2), 3);
    }

    /// A lead of 0 is version 1: users may request until the cutoff.
    function test_leadZeroIsTheOldRule() public {
        perp.setUserLead(0);
        vm.warp(cutoff(1) - 1);
        vm.prank(bob);
        assertEq(perp.requestDeposit(LONG2, ONE), 1);
        vm.prank(bob);
        assertEq(perp.cancelDeposit(LONG2, 0), ONE - ONE * 10 / 10_000);
    }

    function test_settersAdminOnlyAndBounded() public {
        vm.prank(operator);
        vm.expectRevert(SharePotPerp.NotAdmin.selector);
        perp.setUserLead(60);
        vm.expectRevert(SharePotPerp.BadConfig.selector);
        perp.setUserLead(3601);
        perp.setUserLead(3600);
        address[] memory vs = new address[](5);
        for (uint256 i = 0; i < 5; i++) vs[i] = address(uint160(1000 + i));
        vm.expectRevert(SharePotPerp.BadConfig.selector);
        perp.setVaults(vs); // more than MAX_VAULTS
        address[] memory dup = new address[](2);
        dup[0] = vaultA;
        dup[1] = vaultA;
        vm.expectRevert(SharePotPerp.BadConfig.selector);
        perp.setVaults(dup);
        address[] memory zero = new address[](1);
        vm.expectRevert(SharePotPerp.BadConfig.selector);
        perp.setVaults(zero);
        address[] memory two = new address[](2);
        two[0] = vaultA;
        two[1] = vaultB;
        vm.prank(alice);
        vm.expectRevert(SharePotPerp.NotAdmin.selector);
        perp.setVaults(two);
        perp.setVaults(two);
        assertTrue(perp.isVault(vaultB));
        perp.setVaults(new address[](0));
        assertFalse(perp.isVault(vaultA));
        assertEq(perp.vaults().length, 0);
    }

    /// A late user is refused, never moved to the next day: the request does not happen at all.
    function test_aLateUserIsNotMovedToTheNextDay() public {
        vm.warp(cutoff(1) - LEAD + 5);
        uint256 b0 = nvda.balanceOf(bob);
        vm.prank(bob);
        vm.expectRevert(SharePotPerp.UserWindowClosed.selector);
        perp.requestDeposit(LONG2, ONE);
        assertEq(nvda.balanceOf(bob), b0);
        (uint256[] memory ds,) = perp.pendingEntries(bob, LONG2);
        assertEq(ds.length, 0);
    }

    /// Audit (Base, whitebox #3): the admin hand-over takes two steps; a wrong address cannot take the pool.
    function test_adminHandOverTakesTwoSteps() public {
        perp.transferAdmin(alice);
        assertEq(perp.admin(), admin);
        assertEq(perp.pendingAdmin(), alice);
        vm.prank(bob);
        vm.expectRevert(SharePotPerp.NotAdmin.selector);
        perp.acceptAdmin();
        vm.prank(alice);
        perp.acceptAdmin();
        assertEq(perp.admin(), alice);
        assertEq(perp.pendingAdmin(), address(0));
        vm.expectRevert(SharePotPerp.NotAdmin.selector);
        perp.setUserLead(0);
    }

    /// Audit (Base, whitebox #3): `reschedule` never moves a cutoff later than it was scheduled (the admin could
    /// otherwise take requests after the close); earlier, and back up to the scheduled time, is fine.
    function test_rescheduleNeverLaterThanScheduled() public {
        assertEq(perp.scheduledCutoff(3), cutoff(3));
        vm.expectRevert(SharePotPerp.BadCutoff.selector);
        perp.reschedule(3, uint64(cutoff(3) + 1));
        perp.reschedule(3, uint64(cutoff(3) - 3 hours)); // an early close
        perp.reschedule(3, uint64(cutoff(3))); // back, a mistake undone
        vm.expectRevert(SharePotPerp.BadCutoff.selector);
        perp.reschedule(3, uint64(cutoff(3) + 2 hours));
    }

    /// F030: consecutive cutoffs at least MIN_DAY_GAP (6 h) apart: the operator cannot pack the calendar.
    function test_scheduledDaysAreAtLeastSixHoursApart() public {
        uint64[] memory c = new uint64[](1);
        c[0] = uint64(cutoff(10) + 6 hours - 1);
        vm.prank(operator);
        vm.expectRevert(SharePotPerp.BadCutoff.selector);
        perp.schedule(c);
        c[0] = uint64(cutoff(10) + 6 hours);
        vm.prank(operator);
        perp.schedule(c);
        assertEq(perp.lastScheduled(), 11);
    }
}

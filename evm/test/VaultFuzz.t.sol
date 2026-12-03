// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./VaultInvariants.t.sol";

/// The Solana SPEC's invariant 6 (its seeded fuzz): random histories from the invariant handlers (members, pool users,
/// ±40 % closes, skips, late pools, a leaked keeper + desk, outsiders, gifts, an attacker), then everyone leaves:
/// every member is paid in full (the admin tops up only a NAV the random history drove below zero), nothing is left
/// on the books but rounding dust, and no member was paid more than the pricing of their own exit.
contract StockVaultFuzz is StockInvBase {
    uint256 constant SEEDS = 8;
    uint256 constant STEPS = 250;

    function test_seededHistories_thenEveryoneLeavesAndIsPaid() public {
        usdc.mint(address(h), 100_000_000 * USD);
        vm.prank(address(h));
        usdc.approve(address(sv), type(uint256).max);
        for (uint256 seed = 0; seed < SEEDS; seed++) {
            uint256 snap = vm.snapshotState();
            uint256 t0 = block.timestamp;
            for (uint256 i = 0; i < STEPS; i++) {
                uint256 r = uint256(keccak256(abi.encode("stock", seed, i)));
                h.step(r, uint256(keccak256(abi.encode(r, 1))), uint256(keccak256(abi.encode(r, 2))), uint256(keccak256(abi.encode(r, 3))));
            }
            assertEq(h.violation(), "");
            check_ledgersWithinBalances();
            check_owedAddsUp();
            check_sharesAndPendingAddUp();
            check_drainBound();
            _windDown();
            vm.revertToState(snap);
            vm.warp(t0);
        }
    }

    function _windDown() internal {
        SharePotPerp pool = pools[0];
        for (uint256 round = 0; round < 10; round++) {
            if (sv.openKeys().length != 0) try sv.closeDay() {} catch {}
            uint256 d = _memberDay(pool);
            vm.warp(cutoff(d) - LEAD - 60);
            calendarOf(0); // (the stock handler keeps only pool 0 scheduled)
            for (uint256 i = 0; i < 4; i++) {
                sv.syncMember(actors[i]);
                uint256 sh = sv.member(actors[i]).shares;
                vm.prank(actors[i]);
                if (sh != 0) try sv.withdraw(sh) {} catch {}
            }
            vm.warp(cutoff(d) - LEAD / 2);
            uint256 ps = pool.sharesOf(address(sv), LONG2);
            vm.prank(keeper);
            if (ps != 0) try sv.perpExit(ps) {} catch {}
            _settleThrough(pool, d);
            VaultBase.PerpExit[] memory xs = sv.exits();
            for (uint256 i = 0; i < xs.length; i++) sv.perpClaim(xs[i].day);
            if (sv.openKeys().length != 0) _close();
            _sellWhatIsOwed();
            _claimAll(sv);
            if (_membersOut(sv) && sv.openKeys().length == 0) break;
        }
        assertTrue(_membersOut(sv), "a member was not paid out in full");
        assertLe(sv.owedUsdc(), 100, "owed beyond the members' rounding"); // Σ members' owed is rounded down
        // shares nobody holds: what booking rounded down (worth less than a raw USDC unit each close)
        assertLe(sv.totalShares(), 100 * 1e6, "more than rounding left in shares");
        assertEq(sv.pendingUsdc() + sv.pendingStock(), 0, "pending left");
        // what is left on the books is the virtual holder's rounding dust (a few raw units per close)
        uint256 left = sv.usdcHeld() + sv.usdOf(sv.stockHeld(), pool.lastValue(), false);
        StockVault.Pos memory p = sv.position();
        left += sv.usdOf(p.tokLo, pool.lastValue(), false);
        assertLe(left, 10 * USD / 100, "more than dust left behind");
    }

    /// Every member owed something is paid exactly that, to them, once the vault holds it.
    function _claimAll(VaultBase v) internal {
        for (uint256 i = 0; i < 4; i++) {
            v.syncMember(actors[i]);
            uint256 owed = v.member(actors[i]).owedUsdc;
            if (owed == 0) continue;
            uint256 b = usdc.balanceOf(actors[i]);
            try v.claim(actors[i]) returns (uint256 paid) {
                assertEq(paid, owed);
                assertEq(usdc.balanceOf(actors[i]) - b, owed);
            } catch (bytes memory e) {
                assertEq(bytes4(e), NotYetLiquid.selector);
            }
        }
    }

    function _membersOut(VaultBase v) internal returns (bool) {
        for (uint256 i = 0; i < 4; i++) {
            v.syncMember(actors[i]);
            VaultBase.Member memory m = v.member(actors[i]);
            if (m.shares != 0 || m.depKey != 0 || m.redKey != 0 || m.owedUsdc != 0) return false;
        }
        return true;
    }

    function _memberDay(SharePotPerp pool) internal view returns (uint256 d) {
        d = pool.lastSettled() + 1;
        while (cutoff(d) <= block.timestamp + LEAD + 60) d++;
    }

    /// The operator settles every day up to `d` at the last value (no move: the exits and the withdrawals they pay
    /// are priced at the same close).
    function _settleThrough(SharePotPerp pool, uint256 d) internal {
        while (pool.lastSettled() < d) {
            uint256 n = pool.lastSettled() + 1;
            if (block.timestamp < cutoff(n)) vm.warp(cutoff(n));
            uint256 v = pool.lastValue();
            vm.startPrank(address(h));
            pool.propose(n, v, bytes32(0));
            pool.settle(n);
            vm.stopPrank();
        }
    }

    /// Closes; a NAV the random history drove below zero is topped up by the admin first (the way out).
    function _close() internal {
        try sv.closeDay() {}
        catch (bytes memory e) {
            assertEq(bytes4(e), Insolvent.selector);
            uint256 v = pools[0].lastValue();
            StockVault.Pos memory p = sv.position();
            uint256 a = sv.usdcHeld() + sv.usdOf(sv.stockHeld() + p.tokLo, v, false);
            uint256 l = sv.owedUsdc() + sv.pendingUsdc() + sv.usdOf(sv.pendingStock(), v, true);
            vm.prank(address(h));
            sv.topUp(l - a + 1);
            sv.closeDay();
        }
    }

    /// The desk buys exactly the stock that covers what is owed, at the last close (exempt from the cap).
    function _sellWhatIsOwed() internal {
        uint256 v = pools[0].lastValue();
        uint256 owe = sv.owedUsdc() + sv.pendingUsdc();
        uint256 held = sv.usdcHeld();
        if (owe <= held) return;
        uint256 need = ((owe - held) * SCALE * TOK + v * USD - 1) / (v * USD);
        uint256 own = sv.ownStock();
        if (need > own) need = own;
        if (need == 0) return;
        sell(need, (need * v * USD + SCALE * TOK - 1) / (SCALE * TOK));
    }
}

contract StableVaultFuzz is StableInvBase {
    uint256 constant SEEDS = 6;
    uint256 constant STEPS = 250;

    function test_seededHistories_thenEveryoneLeavesAndIsPaid() public {
        usdc.mint(admin, 100_000_000 * USD);
        usdc.approve(address(st), type(uint256).max);
        for (uint256 seed = 0; seed < SEEDS; seed++) {
            uint256 snap = vm.snapshotState();
            uint256 t0 = block.timestamp;
            for (uint256 i = 0; i < STEPS; i++) {
                uint256 r = uint256(keccak256(abi.encode("stable", seed, i)));
                h.step(r, uint256(keccak256(abi.encode(r, 1))), uint256(keccak256(abi.encode(r, 2))), uint256(keccak256(abi.encode(r, 3))));
            }
            assertEq(h.violation(), "");
            check_ledgersWithinBalances();
            check_owedAddsUp();
            check_sharesAndPendingAddUp();
            check_drainBound();
            _windDown();
            vm.revertToState(snap);
            vm.warp(t0);
        }
    }

    function _windDown() internal {
        for (uint256 round = 0; round < 10; round++) {
            if (st.openKeys().length != 0) try st.closeSession() {} catch {}
            uint256 C = _memberCutoff();
            vm.warp(C - LEAD - 60);
            calendar();
            for (uint256 i = 0; i < 4; i++) {
                st.syncMember(actors[i]);
                uint256 sh = st.member(actors[i]).shares;
                vm.prank(actors[i]);
                if (sh != 0) try st.withdraw(sh) {} catch {}
            }
            vm.warp(C - LEAD / 2);
            for (uint256 p = 0; p < 3; p++) {
                uint256 ps = pools[p].sharesOf(address(st), HEDGE);
                if (ps != 0) try st.hedgeExit(address(pools[p]), ps, 0, 0, "") {} catch {} // the admin alone
            }
            for (uint256 p = 0; p < 3; p++) _settleThrough(pools[p], C);
            for (uint256 p = 0; p < 3; p++) {
                VaultBase.PerpExit[] memory xs = st.exits(address(pools[p]));
                for (uint256 i = 0; i < xs.length; i++) st.perpClaim(address(pools[p]), xs[i].day);
            }
            if (st.openKeys().length != 0) _close();
            for (uint256 p = 0; p < 3; p++) _sellWhatIsOwed(p);
            _claimAll(st);
            if (_membersOut(st) && st.openKeys().length == 0) break;
        }
        assertTrue(_membersOut(st), "a member was not paid out in full");
        assertLe(st.owedUsdc(), 100, "owed beyond the members' rounding");
        assertLe(st.totalShares(), 100 * 1e6, "more than rounding left in shares");
        assertEq(st.pendingUsdc(), 0, "pending left");
        assertLe(stNav(), 10 * USD / 100, "more than dust left behind");
    }

    /// Every member owed something is paid exactly that, to them, once the vault holds it.
    function _claimAll(VaultBase v) internal {
        for (uint256 i = 0; i < 4; i++) {
            v.syncMember(actors[i]);
            uint256 owed = v.member(actors[i]).owedUsdc;
            if (owed == 0) continue;
            uint256 b = usdc.balanceOf(actors[i]);
            try v.claim(actors[i]) returns (uint256 paid) {
                assertEq(paid, owed);
                assertEq(usdc.balanceOf(actors[i]) - b, owed);
            } catch (bytes memory e) {
                assertEq(bytes4(e), NotYetLiquid.selector);
            }
        }
    }

    function _membersOut(VaultBase v) internal returns (bool) {
        for (uint256 i = 0; i < 4; i++) {
            v.syncMember(actors[i]);
            VaultBase.Member memory m = v.member(actors[i]);
            if (m.shares != 0 || m.depKey != 0 || m.redKey != 0 || m.owedUsdc != 0) return false;
        }
        return true;
    }

    /// The first cutoff all three pools have scheduled whose member window is still open.
    function _memberCutoff() internal view returns (uint256 C) {
        uint256 d = 1;
        for (uint256 p = 0; p < 3; p++) if (pools[p].lastSettled() + 1 > d) d = pools[p].lastSettled() + 1;
        while (cutoff(d) <= block.timestamp + LEAD + 60) d++;
        C = cutoff(d);
    }

    function _settleThrough(SharePotPerp pool, uint256 C) internal {
        while (true) {
            uint256 n = pool.lastSettled() + 1;
            (uint64 c,,,,,) = pool.epochs(n);
            if (c > C) break;
            if (block.timestamp < c) vm.warp(c);
            uint256 v = pool.lastValue();
            vm.startPrank(address(h));
            pool.propose(n, v, bytes32(0));
            pool.settle(n);
            vm.stopPrank();
        }
    }

    function _close() internal {
        try st.closeSession() {}
        catch (bytes memory e) {
            assertEq(bytes4(e), Insolvent.selector);
            uint256 a = st.usdcHeld();
            for (uint256 p = 0; p < 3; p++) {
                StableVault.Pos memory q = st.position(address(pools[p]));
                a += usdAt(st.stockHeld(address(pools[p])) + q.tokLo, pools[p].lastValue());
            }
            st.topUp(st.owedUsdc() + st.pendingUsdc() - a + 1);
            st.closeSession();
        }
    }

    function _sellWhatIsOwed(uint256 p) internal {
        uint256 v = pools[p].lastValue();
        uint256 owe = st.owedUsdc() + st.pendingUsdc();
        uint256 held = st.usdcHeld();
        if (owe <= held || v == 0) return;
        uint256 need = ((owe - held) * SCALE * TOK + v * USD - 1) / (v * USD);
        uint256 own = st.stockHeld(address(pools[p]));
        if (need > own) need = own;
        if (need == 0) return;
        deskSell(p, need, (need * v * USD + SCALE * TOK - 1) / (SCALE * TOK));
    }
}

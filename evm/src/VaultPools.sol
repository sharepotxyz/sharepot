// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./VaultMath.sol";
import {SharePotPerp} from "./SharePotPerp.sol";

/// An exit a vault queued in a pool, mirrored so that one claimed by someone else (the pool's claim is
/// permissionless) is noticed and accounted for (`perpClaim`).
struct PerpExit {
    uint256 day;
    uint256 red;
    uint32 redGen;
    bool exempt;
}

/// A vault's own view of one pool: the close guard's stored reference (the newest trusted close it has seen — one
/// the admin acknowledged, or at least `closeDelaySecs` old and not rejected — and its pool day; 0 = none yet), the
/// pool day whose close the admin acknowledged, the latest pool day whose close the admin or the pool's guardian
/// rejected (no day up to it is trusted unless acknowledged: a rejection never lapses because a later one was made,
/// fix review round 3, R3-1), the perp day of the keeper's last entry there (once a day), and the reference before
/// the stored one (a rejection of the stored reference's own day puts it back: R3-2).
struct Guard {
    uint256 ref;
    uint256 refDay;
    uint256 acked;
    uint256 rejected;
    uint256 enterDay;
    uint256 prevRef;
    uint256 prevRefDay;
}

interface IBalance {
    function balanceOf(address) external view returns (uint256);
}

/// What the SharePot vaults do with a pool: read it, keep the record of their exits, bring exits home, and the close
/// guard. An external library both vaults link (it keeps the pool's return decoders and this logic out of their
/// bytecode — EIP-170); called by DELEGATECALL, so `address(this)` and the storage are the calling vault's.
library VaultPools {
    /// Skipped days the close guard looks back over for the pool's previous settled close.
    uint256 internal constant MAX_BACK = 8;
    /// How far a perp claim follows skipped days (the pool's MAX_ROLL).
    uint256 internal constant MAX_ROLL = 64;
    /// Exits a vault keeps track of in one pool.
    uint256 internal constant MAX_PEXITS = 8;
    uint256 internal constant BPS = 10_000;
    // `CloseHeld` reasons
    uint8 internal constant HELD_TOO_SOON = 1;
    uint8 internal constant HELD_MOVED = 2;
    uint8 internal constant HELD_REJECTED = 3;
    uint8 internal constant HELD_WINDOW = 4;

    event PerpClaimed(address indexed pool, uint256 indexed day, uint256 tokens);
    /// The close guard's stored reference of `pool` became its close of `day`.
    event GuardRef(address indexed pool, uint256 indexed day, uint256 value);

    /// Day `d`: cutoff, state (SharePotPerp.EpochState as uint8), proposal time, value, the day a skip rolled it to.
    function epoch(SharePotPerp p, uint256 d)
        external
        view
        returns (uint256 cutoff, uint8 st, uint256 proposedAt, uint256 value, uint256 rolledTo)
    {
        SharePotPerp.EpochState s;
        uint64 c;
        uint64 at;
        (c, s, at, value,, rolledTo) = p.epochs(d);
        return (c, uint8(s), at, value, rolledTo);
    }

    /// The calling vault's own request of day `d` in tier `t`: (exit shares, their generation, fee-free bucket).
    function request(SharePotPerp p, uint256 d, uint8 t) public view returns (uint256 red, uint32 rg, bool ex) {
        (, red, rg, ex,) = p.requests(address(this), d, t);
    }

    /// The first day ≥ max(from, last processed + 1) whose cutoff − lead is still ahead, and its cutoff (0: none
    /// scheduled). Such a day is Scheduled: proposing and skipping need its cutoff to be past. A binary search (the
    /// pool's cutoffs strictly increase with the day): O(log n) reads however many days a pool is behind.
    function firstOpen(SharePotPerp p, uint256 from, uint256 lead) public view returns (uint256 d, uint256 c) {
        uint256 hi = p.lastScheduled();
        uint256 lo = p.lastSettled() + 1;
        if (lo < from) lo = from;
        if (lo > hi) return (lo, 0);
        uint256 t = block.timestamp + lead;
        c = _cutoffOf(p, lo);
        if (c > t) return (lo, c);
        c = _cutoffOf(p, hi);
        if (c <= t) return (hi + 1, 0);
        // cutoff(lo) <= t < cutoff(hi) = c
        while (hi - lo > 1) {
            uint256 mid = (lo + hi) / 2;
            uint256 cm = _cutoffOf(p, mid);
            if (cm > t) (hi, c) = (mid, cm);
            else lo = mid;
        }
        d = hi;
    }

    function _cutoffOf(SharePotPerp p, uint256 d) private view returns (uint256) {
        (uint64 c,,,,,) = p.epochs(d);
        return c;
    }

    /// The perp day a request made now goes into.
    function currentDay(SharePotPerp p) external view returns (uint256 d) {
        (d,) = firstOpen(p, p.openEpoch(), 0);
    }

    /// The calling vault's tokens in tier `t` at the current tier state (sharesOf counts filled entries, booked or
    /// not; rounded down / up), and its entries for days no settlement has filled yet (day > lastSettled − skipRun).
    function position(SharePotPerp p, uint8 t) external view returns (uint256 tokLo, uint256 tokHi, uint256 unfilled) {
        uint256 sh = p.sharesOf(address(this), t);
        SharePotPerp.Tier memory ti = p.tierInfo(t);
        if (sh != 0 && ti.shares != 0) {
            tokLo = VaultMath.mulDiv(sh, ti.held, ti.shares);
            tokHi = VaultMath.mulDivUp(sh, ti.held, ti.shares);
        }
        uint256 ls = p.lastSettled();
        uint256 sr = p.skipRun();
        uint256 filled = ls > sr ? ls - sr : 0;
        (uint256[] memory ds, uint256[] memory amts) = p.pendingEntries(address(this), t);
        for (uint256 i = 0; i < ds.length; i++) {
            if (ds[i] > filled) unfilled += amts[i];
        }
    }

    /// Stock tokens the pool pays for an exit of `red` shares (generation `redGen`, bucket `exempt`) requested for
    /// day `day` in tier `t`: the pool's own formula at the settled day that filled it (NotSettled if none yet).
    function exitTokens(SharePotPerp p, uint8 t, uint256 day, uint256 red, uint32 redGen, bool exempt)
        public
        view
        returns (uint256)
    {
        uint256 d = day;
        for (uint256 i = 0; ; i++) {
            if (i == MAX_ROLL) revert NotSettled();
            (, SharePotPerp.EpochState st,,,, uint256 rolledTo) = p.epochs(d);
            if (st == SharePotPerp.EpochState.Settled) break;
            if (st != SharePotPerp.EpochState.Skipped) revert NotSettled();
            d = rolledTo;
        }
        SharePotPerp.Batch memory bt = p.batch(d, t, exempt ? 1 : 0);
        if (redGen == bt.gen && bt.redIn != 0) return red * bt.tokensOut / bt.redIn;
        return 0;
    }

    /// A SharePotPerp of version 3 or later: the user lead, the vault list, and the listed vaults fee-free. A version 2
    /// pool exempts only its treasury, so a vault there would pay the fee on every entry and exit: refused (fees review
    /// F2, 2026-12-04; the name stays for the callers).
    function isV2(SharePotPerp p) external view returns (bool) {
        (bool ok, bytes memory r) = address(p).staticcall(abi.encodeWithSelector(p.VERSION.selector));
        return ok && r.length >= 32 && abi.decode(r, (uint256)) >= 3;
    }

    // ------------------------------------------------------------------------------------- the exit record

    /// The record of the vault's exits equals the pool's (nobody claimed one behind its back).
    function exitsInSync(SharePotPerp p, uint8 t, PerpExit[] storage xs) external view {
        uint256 n = xs.length;
        for (uint256 i = 0; i < n; i++) {
            PerpExit storage x = xs[i];
            (uint256 red, uint32 rg, bool ex) = request(p, x.day, t);
            if (red != x.red || rg != x.redGen || ex != x.exempt) revert ExitClaimedElsewhere();
        }
    }

    /// A close needs every exit brought home (`perpClaim`).
    function requireNoExits(SharePotPerp p, uint8 t, PerpExit[] storage xs) external view {
        uint256 n = xs.length;
        if (n == 0) return;
        for (uint256 i = 0; i < n; i++) {
            (uint256 red,,) = request(p, xs[i].day, t);
            if (red == 0) revert ExitClaimedElsewhere();
        }
        revert ExitUnclaimed();
    }

    /// After a perp exit request for day `d`: the record of day d becomes a copy of the pool's.
    function mirror(SharePotPerp p, uint8 t, PerpExit[] storage xs, uint256 d) external {
        (uint256 red, uint32 rg, bool ex) = request(p, d, t);
        uint256 n = xs.length;
        for (uint256 i = 0; i < n; i++) {
            if (xs[i].day == d) {
                xs[i] = PerpExit(d, red, rg, ex);
                return;
            }
        }
        if (n >= MAX_PEXITS) revert TooManyExits();
        xs.push(PerpExit(d, red, rg, ex));
    }

    /// Brings the vault's exit of day `d` home (`perpClaim`), returning (tokens, the ledger to add them to).
    /// Still in the pool: the vault claims it, and exactly its tokens (the pool's own formula) must arrive. Already
    /// claimed by someone else (the pool's claim is permissionless and pays the vault): its tokens must be in the
    /// vault beyond what `ledger` explains. Either way the record is dropped; a claim that returns without the
    /// exit's tokens is refused (ClaimMismatch / NotArrived).
    function homeExit(SharePotPerp p, uint8 t, address stock, PerpExit[] storage xs, uint256 d, uint256 ledger)
        external
        returns (uint256 tokens, uint256 base)
    {
        uint256 i = _find(xs, d);
        PerpExit memory x = xs[i];
        tokens = exitTokens(p, t, x.day, x.red, x.redGen, x.exempt);
        if (_stillInPool(p, t, x)) {
            uint256 b = IBalance(stock).balanceOf(address(this));
            p.claim(address(this), d, t);
            if (IBalance(stock).balanceOf(address(this)) - b != tokens) revert ClaimMismatch();
            base = ledger;
        } else {
            uint256 bal = IBalance(stock).balanceOf(address(this));
            base = ledger > bal ? bal : ledger;
            if (bal - base < tokens) revert NotArrived();
        }
        xs[i] = xs[xs.length - 1];
        xs.pop();
        emit PerpClaimed(address(p), d, tokens);
    }

    function _find(PerpExit[] storage xs, uint256 d) private view returns (uint256 i) {
        uint256 n = xs.length;
        while (i < n && xs[i].day != d) i++;
        if (i == n) revert UnknownExit();
    }

    /// The exit is still in the pool, the same as recorded (false: someone claimed it; anything else is refused).
    function _stillInPool(SharePotPerp p, uint8 t, PerpExit memory x) private view returns (bool) {
        (uint256 red, uint32 rg, bool ex) = request(p, x.day, t);
        if (red == 0) return false;
        if (red != x.red || rg != x.redGen || ex != x.exempt) revert ExitClaimedElsewhere();
        return true;
    }

    // ------------------------------------------------------------------------------------------ close guard

    /// Why the close of `p`'s settled day `d` may not be priced or traded at now (0: it may), with its value and
    /// until when: HELD_REJECTED (the admin or the pool's guardian rejected it: wait for the next close),
    /// HELD_TOO_SOON (its proposal is younger than `minDispute`), HELD_WINDOW (the pool's dispute window is below
    /// `minDispute`: until the window is raised or the admin acknowledges it; until = 0), HELD_MOVED (more than
    /// `maxMove` bps from the reference, not acknowledged, less than `delay` after its proposal). The reference is
    /// the newest trusted close before `d`: the pool's previous settled close if it is trusted, else the stored one.
    function closeHold(SharePotPerp p, uint256 d, Guard storage g, uint256 maxMove, uint256 delay, uint256 minDispute)
        external
        view
        returns (uint8 why, uint256 v, uint256 until)
    {
        return _hold(p, d, g, maxMove, delay, minDispute);
    }

    /// `closeHold`, and the stored reference follows the pool: it becomes the newest trusted close up to `d` (`d`
    /// itself once it is trusted) if that is newer than the stored one.
    function guard(SharePotPerp p, uint256 d, Guard storage g, uint256 maxMove, uint256 delay, uint256 minDispute)
        external
        returns (uint8 why, uint256 v, uint256 until)
    {
        (why, v, until) = _hold(p, d, g, maxMove, delay, minDispute);
        bool w = p.disputeWindowSecs() >= minDispute;
        (, SharePotPerp.EpochState st, uint64 at, uint256 dv,,) = p.epochs(d);
        uint256 rd;
        if (d > g.refDay && _trusted(d, st, at, g, w, delay, minDispute)) rd = d;
        else (dv, rd) = _ref(p, d, g, w, delay, minDispute);
        if (rd > g.refDay) {
            (g.prevRef, g.prevRefDay) = (g.ref, g.refDay);
            g.ref = dv;
            g.refDay = rd;
            emit GuardRef(address(p), rd, dv);
        }
    }

    function _hold(SharePotPerp p, uint256 d, Guard storage g, uint256 maxMove, uint256 delay, uint256 minDispute)
        private
        view
        returns (uint8 why, uint256 v, uint256 until)
    {
        uint64 at;
        (,, at, v,,) = p.epochs(d);
        if (g.rejected == d) return (HELD_REJECTED, v, 0);
        until = uint256(at) + minDispute;
        if (block.timestamp < until) return (HELD_TOO_SOON, v, until);
        if (g.acked == d) return (0, v, 0);
        if (p.disputeWindowSecs() < minDispute) return (HELD_WINDOW, v, 0);
        (uint256 ref,) = _ref(p, d, g, true, delay, minDispute);
        if (ref != 0 && (v > ref ? v - ref : ref - v) * BPS > ref * maxMove) {
            until = uint256(at) + delay;
            if (block.timestamp < until) return (HELD_MOVED, v, until);
        }
        return (0, v, 0);
    }

    /// The reference for the close of day `d`: the pool's previous settled close (over at most MAX_BACK skipped
    /// days) if it is newer than the stored reference and trusted, else the stored reference.
    function _ref(SharePotPerp p, uint256 d, Guard storage g, bool w, uint256 delay, uint256 minDispute)
        private
        view
        returns (uint256 ref, uint256 day)
    {
        (ref, day) = (g.ref, g.refDay);
        uint256 e = d;
        for (uint256 i = 0; i < MAX_BACK && e > day + 1; i++) {
            e--;
            (, SharePotPerp.EpochState st, uint64 at, uint256 v,,) = p.epochs(e);
            if (st == SharePotPerp.EpochState.Skipped) continue;
            if (_trusted(e, st, at, g, w, delay, minDispute)) return (v, e);
            break;
        }
    }

    /// A settled close the vault may take as its reference: acknowledged by the admin, or at least `delay` (and
    /// `minDispute`) old under a dispute window of at least `minDispute` (`w`) and after the latest rejected day (a
    /// rejection covers every day up to it: one rejection never lapses because the next fake close is rejected too,
    /// fix review round 3, R3-1; rejections are only ever of the pool's last settled close, so they only grow).
    function _trusted(
        uint256 e,
        SharePotPerp.EpochState st,
        uint64 at,
        Guard storage g,
        bool w,
        uint256 delay,
        uint256 minDispute
    ) private view returns (bool) {
        if (st != SharePotPerp.EpochState.Settled) return false;
        if (g.acked == e) return true;
        if (e <= g.rejected) return false;
        uint256 wait = delay > minDispute ? delay : minDispute;
        return w && block.timestamp >= uint256(at) + wait;
    }
}

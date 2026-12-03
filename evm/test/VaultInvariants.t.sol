// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./VaultFixture.sol";

/// Shared bookkeeping of the two handlers: who may take what out of a vault, the drain bound under a leaked
/// keeper + desk, panics.
abstract contract HandlerBase is Test {
    uint256 constant USD = 1e6;
    uint256 constant TOK = 1e8;
    uint256 constant SCALE = 1e8;
    uint256 constant KEEPER_PK = 0xBEEF01;
    uint64 constant T0 = 1_700_000_000;
    uint64 constant LEAD = 1200;

    MockStock usdc;
    address desk;
    address operator;
    address[4] actors;
    address[2] users;
    address mallory;
    uint256 nonce = 1_000_000;

    /// First broken rule (empty: none).
    string public violation;
    mapping(bytes32 => uint256) public calls;
    /// The desk's value gain (at each trade's last close) and the notional of every desk trade.
    int256 public deskGain;
    uint256 public notional;
    uint256 public trades;

    struct Roles {
        MockStock usdc;
        address keeper;
        address desk;
        address operator;
        address mallory;
        address[4] actors;
        address[2] users;
        address admin;
        address guardian;
    }

    address vaultAdmin;
    address guardian;

    function _roles(Roles memory r) internal {
        usdc = r.usdc;
        desk = r.desk;
        operator = r.operator;
        mallory = r.mallory;
        actors = r.actors;
        users = r.users;
        vaultAdmin = r.admin;
        guardian = r.guardian;
    }

    /// A price `o` bps off the last close (o may lie beyond the bound either way).
    function _offset(uint256 off, uint256 b) internal pure returns (int256) {
        return int256(off % (2 * b + 201)) - int256(b + 100);
    }

    function _fail(string memory why) internal {
        if (bytes(violation).length == 0) violation = why;
    }

    function _count(bytes32 k) internal {
        calls[k] += 1;
    }

    /// A refusal must be a custom error of the vault/pool/token, never a panic (overflow, division by zero, ...).
    function _checkRevert(bytes memory err) internal {
        if (err.length >= 4 && bytes4(err) == 0x4e487b71) _fail("panic");
        if (err.length == 0) _fail("empty revert");
    }

    function cutoff(uint256 d) internal pure returns (uint256) {
        return T0 + d * 1 days;
    }

    function _usdAt(uint256 x, uint256 v) internal pure returns (uint256) {
        return x * v * USD / (SCALE * TOK);
    }

    function _keepCalendar(SharePotPerp p) internal {
        uint256 last = p.lastScheduled();
        uint256 n = 0;
        while (cutoff(last + n + 1) < vm.getBlockTimestamp() + 25 days) n++;
        if (n == 0) return;
        uint64[] memory cs = new uint64[](n);
        for (uint256 k = 0; k < n; k++) cs[k] = uint64(cutoff(last + k + 1));
        vm.prank(operator);
        p.schedule(cs);
    }

    /// The pool's next day to process, as deployed: the operator proposes a random move (−40 % … +40 %, inside its
    /// ±50 % cap) once the cutoff passed, or skips the day now and then; anyone settles once the dispute window (6 h)
    /// passed.
    function _settleNext(SharePotPerp p, uint256 r) internal {
        uint256 d = p.lastSettled() + 1;
        (uint64 c, SharePotPerp.EpochState st, uint64 at,,,) = p.epochs(d);
        if (c == 0 || vm.getBlockTimestamp() < c) return;
        if (st == SharePotPerp.EpochState.Proposed) {
            if (vm.getBlockTimestamp() >= uint256(at) + p.disputeWindowSecs()) p.settle(d);
            return;
        }
        (uint64 cn,,,,,) = p.epochs(d + 1);
        if (r % 9 == 0 && cn != 0 && vm.getBlockTimestamp() < cn && p.skipRun() < 10) {
            vm.prank(operator);
            p.skip(d);
            return;
        }
        uint256 lv = p.lastValue();
        if (lv == 0) lv = 100 * SCALE;
        uint256 pct = 60 + (r >> 8) % 81; // 60 … 140 %
        uint256 v = lv * pct / 100;
        if (v < SCALE / 100) v = SCALE / 100;
        if (v > 1e15) v = 1e15;
        vm.prank(operator);
        p.propose(d, v, bytes32(0));
    }

    /// The close guard's humans: the vault's admin acknowledges a pool's current close, or the pool's guardian
    /// rejects it (either may be refused: no settled close, nothing to do).
    function _guardAct(VaultBase v, address pool, uint256 r, bool asAdmin) internal {
        if (r % 2 == 0) {
            if (vaultAdmin != address(0)) vm.prank(asAdmin ? vaultAdmin : guardian);
            (bool ok,) = address(v).call(
                pool == address(0) ? abi.encodeWithSignature("ackClose()") : abi.encodeWithSignature("ackClose(address)", pool)
            );
            if (ok) _count("ack");
        } else {
            vm.prank(guardian);
            (bool ok,) = address(v).call(
                pool == address(0)
                    ? abi.encodeWithSignature("rejectClose()")
                    : abi.encodeWithSignature("rejectClose(address)", pool)
            );
            if (ok) _count("reject");
        }
    }

    function _sig(VaultBase v, bytes32 structHash) internal view returns (bytes memory) {
        (uint8 vv, bytes32 r, bytes32 s) =
            vm.sign(KEEPER_PK, keccak256(abi.encodePacked("\x19\x01", v.domainSeparator(), structHash)));
        return abi.encodePacked(r, s, vv);
    }
}

/// Drives the stock vault (pool 0) with members, pool users, closes and skips, a keeper and desk that are leaked
/// (any amount, prices anywhere around the bound), outsiders claiming the vault's exits, gifts, and an attacker
/// trying every privileged call. After each step it checks where tokens went.
contract StockHandler is HandlerBase {
    StockVault sv;
    SharePotPerp pool;
    MockStock stock;
    address keeper;

    /// Latest request time per open key (pricing must be at a close after it).
    mapping(uint256 => uint256) public lastRequestAt;

    constructor(StockVault sv_, SharePotPerp pool_, MockStock stock_, Roles memory r) {
        sv = sv_;
        pool = pool_;
        stock = stock_;
        keeper = r.keeper;
        _roles(r);
    }

    struct Bal {
        uint256 u;
        uint256 s;
    }

    function _bal() internal view returns (Bal memory b) {
        b.u = usdc.balanceOf(address(sv));
        b.s = stock.balanceOf(address(sv));
    }

    /// Nothing may leave the vault on this step.
    function _noOutflow(Bal memory b0, string memory what) internal {
        Bal memory b1 = _bal();
        if (b1.u < b0.u || b1.s < b0.s) _fail(what);
    }

    // ------------------------------------------------------------------------------------------- time

    /// Time moves on (into the next member window, gap or past a cutoff); the operator settles what is due (now and
    /// then a skip, sometimes late) and the keeper's housekeeping claims filled exits and closes.
    function warp(uint256 secs, uint256 r) external {
        _count("warp");
        vm.warp(vm.getBlockTimestamp() + bound(secs, 20 minutes, 26 hours));
        _keepCalendar(pool);
        Bal memory b0 = _bal();
        for (uint256 k = 0; k < 3 && r % 7 != 0; k++) _settleNext(pool, r >> (8 * k));
        if (r % 5 != 0) {
            PerpExit[] memory xs = sv.exits();
            for (uint256 i = 0; i < xs.length; i++) try sv.perpClaim(xs[i].day) { _count("perpClaim"); } catch {}
        }
        if (r % 4 != 0) sv.syncGuard(); // the keeper's run (never refused)
        _noOutflow(b0, "housekeeping moved vault tokens out");
        if (r % 3 != 0) this.closeDay();
    }

    function settleNext(uint256 r) external {
        _count("settle");
        Bal memory b0 = _bal();
        _settleNext(pool, r);
        _noOutflow(b0, "settle moved vault tokens");
    }

    // ---------------------------------------------------------------------------------------- members

    function deposit(uint256 who, uint256 u, uint256 s) external {
        address a = actors[who % 4];
        u = bound(u, 0, 50_000 * USD);
        s = bound(s, 0, 300 * TOK);
        Bal memory b0 = _bal();
        vm.prank(a);
        try sv.deposit(u, s) returns (uint256 key) {
            _count("deposit");
            lastRequestAt[key] = vm.getBlockTimestamp();
        } catch (bytes memory e) {
            _checkRevert(e);
        }
        _noOutflow(b0, "deposit moved vault tokens out");
    }

    function withdraw(uint256 who, uint256 pct) external {
        address a = actors[who % 4];
        sv.syncMember(a);
        uint256 sh = sv.member(a).shares * bound(pct, 1, 100) / 100;
        if (sh == 0) return;
        Bal memory b0 = _bal();
        vm.prank(a);
        try sv.withdraw(sh) returns (uint256 key) {
            _count("withdraw");
            lastRequestAt[key] = vm.getBlockTimestamp();
        } catch (bytes memory e) {
            _checkRevert(e);
        }
        _noOutflow(b0, "withdraw moved vault tokens");
    }

    function claim(uint256 who) external {
        address a = actors[who % 4];
        Bal memory b0 = _bal();
        uint256 a0 = usdc.balanceOf(a);
        sv.syncMember(a);
        uint256 owed = sv.member(a).owedUsdc;
        vm.prank(mallory); // anyone triggers it
        try sv.claim(a) returns (uint256 paid) {
            _count("claim");
            Bal memory b1 = _bal();
            if (paid != owed || usdc.balanceOf(a) - a0 != paid || b0.u - b1.u != paid || b1.s != b0.s) {
                _fail("claim paid something else than the member's owed USDC to the member");
            }
        } catch (bytes memory e) {
            _checkRevert(e);
        }
    }

    // ---------------------------------------------------------------------------------------- anyone

    function closeDay() external {
        Bal memory b0 = _bal();
        uint256[] memory ks = sv.openKeys();
        try sv.closeDay() {
            _count("close");
            uint256 at_ = sv.lastPricedKey();
            (uint64 c,,,,,) = pool.epochs(at_);
            for (uint256 i = 0; i < ks.length; i++) {
                VaultBase.Day memory d = sv.day(ks[i]);
                if (!d.priced) continue;
                if (d.pricedAt < ks[i] || c <= lastRequestAt[ks[i]]) _fail("priced at a close not after the request");
            }
        } catch (bytes memory e) {
            _checkRevert(e);
        }
        _noOutflow(b0, "close moved vault tokens");
    }

    function perpClaim(uint256 i) external {
        PerpExit[] memory xs = sv.exits();
        if (xs.length == 0) return;
        Bal memory b0 = _bal();
        try sv.perpClaim(xs[i % xs.length].day) {
            _count("perpClaim");
        } catch (bytes memory e) {
            _checkRevert(e);
        }
        _noOutflow(b0, "perpClaim moved vault tokens out");
    }

    /// The pool's claim is permissionless: an outsider claims the vault's exit directly (it pays the vault).
    function outsiderClaim(uint256 i) external {
        PerpExit[] memory xs = sv.exits();
        if (xs.length == 0) return;
        Bal memory b0 = _bal();
        vm.prank(mallory);
        try pool.claim(address(sv), xs[i % xs.length].day, 0) {
            _count("outsiderClaim");
        } catch {}
        _noOutflow(b0, "outsider claim took vault tokens");
    }

    function gift(uint256 u, uint256 s) external {
        _count("gift");
        vm.startPrank(mallory);
        usdc.transfer(address(sv), bound(u, 0, 5_000 * USD));
        stock.transfer(address(sv), bound(s, 0, 30 * TOK));
        vm.stopPrank();
    }

    function poolUser(uint256 who, uint256 tier, uint256 amt) external {
        address a = users[who % 2];
        uint8 t = uint8(tier % 4);
        vm.prank(a);
        try pool.requestDeposit(t, bound(amt, TOK, 300 * TOK)) {
            _count("poolUser");
        } catch {}
    }

    // ------------------------------------------------------------------------------------- keeper/desk

    function enter(uint256 amt) external {
        uint256 own = sv.ownStock();
        if (own == 0) return;
        amt = amt % 6 == 0 ? bound(amt, 1, own * 2) : bound(amt, 1, own);
        Bal memory b0 = _bal();
        vm.prank(keeper);
        try sv.perpEnter(amt) {
            _count("enter");
            Bal memory b1 = _bal();
            if (b1.u != b0.u || b0.s - b1.s != amt) _fail("perpEnter moved something else");
            _checkOneX();
        } catch (bytes memory e) {
            _checkRevert(e);
            _noOutflow(b0, "refused enter moved tokens");
        }
    }

    function exit(uint256 pct) external {
        uint256 sh = pool.sharesOf(address(sv), 0) * bound(pct, 1, 100) / 100;
        if (sh == 0) return;
        Bal memory b0 = _bal();
        vm.prank(keeper);
        try sv.perpExit(sh) {
            _count("exit");
        } catch (bytes memory e) {
            _checkRevert(e);
        }
        _noOutflow(b0, "perpExit moved vault tokens");
    }

    function adminCancel() external {
        Bal memory b0 = _bal();
        try sv.perpCancel(0) {
            _count("cancel");
        } catch (bytes memory e) {
            _checkRevert(e);
        }
        _noOutflow(b0, "cancel took vault tokens");
    }

    struct Pre {
        uint256 u;
        uint256 s;
        uint256 owed;
        uint256 pend;
        uint256 pendS;
        uint256 desk;
        uint256 lv;
    }

    function _pre(uint256 lv) internal view returns (Pre memory p) {
        p.u = usdc.balanceOf(address(sv));
        p.s = stock.balanceOf(address(sv));
        p.owed = sv.owedUsdc();
        p.pend = sv.pendingUsdc();
        p.pendS = sv.pendingStock();
        p.desk = usdc.balanceOf(desk) + _usdAt(stock.balanceOf(desk), lv);
        p.lv = lv;
    }

    /// A leaked keeper + desk: any amount, at a price up to 1 % beyond the bound either way.
    function trade(bool buy_, uint256 amt, uint256 off) external {
        uint256 lv = pool.lastValue();
        if (lv == 0) return;
        int256 o = _offset(off, sv.tradeBoundBps());
        uint256 ain;
        uint256 aout;
        if (buy_) {
            uint256 own = sv.ownUsdc();
            ain = amt % 8 == 0 ? bound(amt, USD, 50_000 * USD) : own * bound(amt, 1, 110) / 100; // now and then too much
            if (ain == 0) return;
            aout = ain * SCALE * TOK * 10_000 / (lv * USD * uint256(int256(10_000) + o)) + 1;
        } else {
            uint256 own = sv.ownStock();
            ain = amt % 8 == 0 ? bound(amt, 1, 500 * TOK) : own * bound(amt, 1, 110) / 100;
            if (ain == 0) return;
            aout = _usdAt(ain, lv) * uint256(int256(10_000) + o) / 10_000 + 1;
        }
        _trade(buy_, ain, aout, _pre(lv));
    }

    /// The only entry the fuzzer calls: one weighted random action.
    function step(uint256 op, uint256 a, uint256 b, uint256 c) external {
        op = op % 100;
        if (op < 18) this.warp(a, b);
        else if (op < 32) this.deposit(a, b, c);
        else if (op < 40) this.withdraw(a, b);
        else if (op < 47) this.claim(a);
        else if (op < 62) this.trade(a % 2 == 0, b, c);
        else if (op < 70) this.enter(a);
        else if (op < 76) this.exit(a);
        else if (op < 80) this.closeDay();
        else if (op < 83) this.perpClaim(a);
        else if (op < 86) this.outsiderClaim(a);
        else if (op < 88) this.gift(a, b);
        else if (op < 94) this.poolUser(a, b, c);
        else if (op < 95) this.adminCancel();
        else if (op < 96) _guardAct(sv, address(0), a, true);
        else if (op < 98) this.settleNext(a);
        else this.attacker(a, b);
    }

    function _trade(bool buy_, uint256 ain, uint256 aout, Pre memory p) internal {
        uint256 n = nonce++;
        uint256 dl = vm.getBlockTimestamp() + 600;
        bytes memory sig = _sig(sv, keccak256(abi.encode(sv.TRADE_TYPEHASH(), buy_, ain, aout, n, dl)));
        vm.prank(desk);
        try sv.trade(buy_, ain, aout, n, dl, sig) {
            _count(buy_ ? bytes32("buy") : bytes32("sell"));
            uint256 u1 = usdc.balanceOf(address(sv));
            uint256 s1 = stock.balanceOf(address(sv));
            trades++;
            notional += buy_ ? p.u - u1 : u1 - p.u;
            deskGain += int256(usdc.balanceOf(desk) + _usdAt(stock.balanceOf(desk), p.lv)) - int256(p.desk);
            if (buy_) {
                if (p.u - u1 > ain || s1 < p.s) _fail("buy paid more than authorized");
                if (_held(u1) < p.owed + p.pend) _fail("a buy spent owed USDC or pending deposits");
                _checkOneX();
            } else {
                if (p.s - s1 > ain || u1 < p.u) _fail("sell gave more than authorized");
                if (_heldS(s1) < p.pendS) _fail("a sale took pending stock");
            }
        } catch (bytes memory e) {
            _checkRevert(e);
            _noOutflow(Bal(p.u, p.s), "refused trade moved tokens");
        }
    }

    function _held(uint256 bal) internal view returns (uint256) {
        uint256 l = sv.usdcLedger();
        return l < bal ? l : bal;
    }

    function _heldS(uint256 bal) internal view returns (uint256) {
        uint256 l = sv.stockLedger();
        return l < bal ? l : bal;
    }

    /// Invariant 5: right after an entry or a buy the vault is ≤ 1x + slack: its Long 2x tokens (rounded up, with
    /// entries not filled) are worth at most its own USDC × (1 + slack) at the last close.
    function _checkOneX() internal {
        StockVault.Pos memory p = sv.position();
        uint256 exposure = sv.usdOf(p.tokHi + p.unfilled, pool.lastValue(), true);
        if (exposure * 10_000 > sv.ownUsdc() * (10_000 + uint256(sv.exposureSlackBps()))) _fail("above 1x");
    }

    // ------------------------------------------------------------------------------------- attacker

    /// Mallory (no key) tries every privileged or misdirected call; none may succeed or move tokens.
    function attacker(uint256 which, uint256 amt) external {
        Bal memory b0 = _bal();
        uint256 w = which % 9;
        amt = bound(amt, 1, 1_000 * USD);
        vm.startPrank(mallory);
        bool ok;
        if (w == 0) (ok,) = address(sv).call(abi.encodeCall(sv.configure, (0, uint256(uint160(mallory)))));
        else if (w == 1) (ok,) = address(sv).call(abi.encodeCall(sv.perpCancel, (0)));
        else if (w == 2) (ok,) = address(sv).call(abi.encodeCall(sv.perpEnter, (amt % TOK + 1)));
        else if (w == 3) (ok,) = address(sv).call(abi.encodeCall(sv.perpExit, (1)));
        else if (w == 4) (ok,) = address(sv).call(abi.encodeCall(sv.trade, (true, amt, 1, nonce, vm.getBlockTimestamp(), "")));
        else if (w == 5) (ok,) = address(sv).call(abi.encodeCall(sv.trade, (false, amt, 1, nonce, vm.getBlockTimestamp(), new bytes(65))));
        else if (w == 6) (ok,) = address(sv).call(abi.encodeCall(sv.topUp, (amt)));
        else if (w == 7) (ok,) = address(sv).call(abi.encodeCall(sv.cancelAuth, (amt)));
        else (ok,) = address(sv).call(abi.encodeCall(sv.configure, (8, 20_000)));
        vm.stopPrank();
        _count("attacker");
        if (ok) _fail("an attacker call succeeded");
        _noOutflow(b0, "an attacker call moved tokens");
    }
}

/// The stable vault over the three pools: members, pool users, each pool settled/skipped on its own schedule (a pool
/// may lag), hedge buys / exits / desk sales by a leaked keeper + desk, outsiders, gifts, an attacker.
contract StableHandler is HandlerBase {
    StableVault st;
    SharePotPerp[3] pools;
    MockStock[3] stocks;
    address keeper;
    mapping(uint256 => uint256) public lastRequestAt;

    constructor(StableVault st_, SharePotPerp[3] memory pools_, MockStock[3] memory stocks_, Roles memory r) {
        st = st_;
        pools = pools_;
        stocks = stocks_;
        keeper = r.keeper;
        _roles(r);
    }

    function _bal() internal view returns (uint256[4] memory b) {
        b[0] = usdc.balanceOf(address(st));
        for (uint256 i = 0; i < 3; i++) b[i + 1] = stocks[i].balanceOf(address(st));
    }

    function _noOutflow(uint256[4] memory b0, string memory what) internal {
        uint256[4] memory b1 = _bal();
        for (uint256 i = 0; i < 4; i++) if (b1[i] < b0[i]) _fail(what);
    }

    /// Time moves on; each pool's operator settles what is due on its own (a pool may stay late now and then); the
    /// keeper's housekeeping claims filled exits and closes the session.
    function warp(uint256 secs, uint256 r) external {
        _count("warp");
        vm.warp(vm.getBlockTimestamp() + bound(secs, 20 minutes, 26 hours));
        uint256[4] memory b0 = _bal();
        for (uint256 i = 0; i < 3; i++) {
            _keepCalendar(pools[i]);
            uint256 ri = r >> (16 * i);
            for (uint256 k = 0; k < 3 && ri % 11 != 0; k++) _settleNext(pools[i], ri >> (4 * k));
            if (ri % 5 != 0) {
                PerpExit[] memory xs = st.exits(address(pools[i]));
                for (uint256 j = 0; j < xs.length; j++) try st.perpClaim(address(pools[i]), xs[j].day) { _count("perpClaim"); } catch {}
            }
            if (ri % 4 != 0) st.syncGuard(address(pools[i])); // the keeper's run (never refused)
        }
        _noOutflow(b0, "housekeeping moved vault tokens out");
        if (r % 3 != 0) this.closeSession();
    }

    /// One pool processes its next day (so pools can lag each other).
    function settleOne(uint256 i, uint256 r) external {
        _count("settle");
        uint256[4] memory b0 = _bal();
        _settleNext(pools[i % 3], r);
        _noOutflow(b0, "settle moved vault tokens");
    }

    function deposit(uint256 who, uint256 u) external {
        address a = actors[who % 4];
        u = bound(u, 0, 50_000 * USD);
        uint256[4] memory b0 = _bal();
        bool recovering = st.recoveryPending();
        vm.prank(a);
        try st.deposit(u, 0) returns (uint256 key) {
            _count("deposit");
            lastRequestAt[key] = vm.getBlockTimestamp();
            if (recovering) _fail("a deposit taken while a removed pool is recovered");
        } catch (bytes memory e) {
            _checkRevert(e);
        }
        _noOutflow(b0, "deposit moved vault tokens out");
    }

    function withdraw(uint256 who, uint256 pct) external {
        address a = actors[who % 4];
        st.syncMember(a);
        uint256 sh = st.member(a).shares * bound(pct, 1, 100) / 100;
        if (sh == 0) return;
        uint256[4] memory b0 = _bal();
        vm.prank(a);
        try st.withdraw(sh) returns (uint256 key) {
            _count("withdraw");
            lastRequestAt[key] = vm.getBlockTimestamp();
        } catch (bytes memory e) {
            _checkRevert(e);
        }
        _noOutflow(b0, "withdraw moved vault tokens");
    }

    function claim(uint256 who) external {
        address a = actors[who % 4];
        uint256[4] memory b0 = _bal();
        uint256 a0 = usdc.balanceOf(a);
        st.syncMember(a);
        uint256 owed = st.member(a).owedUsdc;
        vm.prank(mallory);
        try st.claim(a) returns (uint256 paid) {
            _count("claim");
            uint256[4] memory b1 = _bal();
            if (paid != owed || usdc.balanceOf(a) - a0 != paid || b0[0] - b1[0] != paid) _fail("claim paid wrong");
            for (uint256 i = 1; i < 4; i++) if (b1[i] != b0[i]) _fail("claim moved stock");
        } catch (bytes memory e) {
            _checkRevert(e);
        }
    }

    function closeSession() external {
        uint256[4] memory b0 = _bal();
        uint256[] memory ks = st.openKeys();
        try st.closeSession() {
            _count("close");
            uint256 S = st.lastPricedKey();
            for (uint256 i = 0; i < ks.length; i++) {
                VaultBase.Day memory d = st.day(ks[i]);
                if (!d.priced) continue;
                if (d.pricedAt < ks[i] || S <= lastRequestAt[ks[i]]) _fail("priced at a close not after the request");
            }
            // every listed pool had settled that same cutoff
            for (uint256 p = 0; p < 3; p++) {
                StableVault.PoolInfo memory pi = st.poolAt(p);
                if (pi.removed) continue;
                (uint64 c, SharePotPerp.EpochState s,,,,) = pools[p].epochs(pools[p].lastSettled());
                if (c != S || s != SharePotPerp.EpochState.Settled) _fail("priced before every pool settled the close");
            }
        } catch (bytes memory e) {
            _checkRevert(e);
        }
        _noOutflow(b0, "close moved vault tokens");
    }

    function perpClaim(uint256 i, uint256 j) external {
        address p = address(pools[i % 3]);
        PerpExit[] memory xs = st.exits(p);
        if (xs.length == 0) return;
        uint256[4] memory b0 = _bal();
        try st.perpClaim(p, xs[j % xs.length].day) {
            _count("perpClaim");
        } catch (bytes memory e) {
            _checkRevert(e);
        }
        _noOutflow(b0, "perpClaim moved vault tokens out");
    }

    function outsiderClaim(uint256 i, uint256 j) external {
        SharePotPerp p = pools[i % 3];
        PerpExit[] memory xs = st.exits(address(p));
        if (xs.length == 0) return;
        uint256[4] memory b0 = _bal();
        vm.prank(mallory);
        try p.claim(address(st), xs[j % xs.length].day, 1) {
            _count("outsiderClaim");
        } catch {}
        _noOutflow(b0, "outsider claim took vault tokens");
    }

    function gift(uint256 i, uint256 u, uint256 s) external {
        _count("gift");
        vm.startPrank(mallory);
        usdc.transfer(address(st), bound(u, 0, 5_000 * USD));
        stocks[i % 3].transfer(address(st), bound(s, 0, 30 * TOK));
        vm.stopPrank();
    }

    function poolUser(uint256 i, uint256 who, uint256 tier, uint256 amt) external {
        vm.prank(users[who % 2]);
        try pools[i % 3].requestDeposit(uint8(tier % 4), bound(amt, TOK, 300 * TOK)) {
            _count("poolUser");
        } catch {}
    }

    function hedgeBuy(uint256 i, uint256 u, uint256 off) external {
        i = i % 3;
        uint256 lv = pools[i].lastValue();
        if (lv == 0) return;
        int256 o = _offset(off, st.tradeBoundBps());
        u = u % 8 == 0 ? bound(u, USD, 50_000 * USD) : st.ownUsdc() * bound(u, 1, 110) / 100;
        if (u == 0) return;
        uint256 g = u * SCALE * TOK * 10_000 / (lv * USD * uint256(int256(10_000) + o)) + 1;
        _hedgeBuy(i, u, g, lv);
    }

    function step(uint256 op, uint256 a, uint256 b, uint256 c) external {
        op = op % 100;
        if (op < 18) this.warp(a, b);
        else if (op < 32) this.deposit(a, b);
        else if (op < 40) this.withdraw(a, b);
        else if (op < 47) this.claim(a);
        else if (op < 60) this.hedgeBuy(a, b, c);
        else if (op < 68) this.hedgeExit(a, b);
        else if (op < 74) this.deskSell(a, b, c);
        else if (op < 77) this.keeperEnter(a, b);
        else if (op < 80) this.closeSession();
        else if (op < 83) this.perpClaim(a, b);
        else if (op < 86) this.outsiderClaim(a, b);
        else if (op < 88) this.gift(a, b, c);
        else if (op < 93) this.poolUser(a, b, c, op);
        else if (op < 94) {
            if (c % 2 == 0) this.adminRemove(a);
            else this.poolUser(a, b, c, op);
        } else if (op < 95) {
            if (c % 3 == 0) this.adminAbandon(a);
            else _guardAct(st, address(pools[a % 3]), b, true);
        }
        else if (op < 98) this.settleOne(a, b);
        else this.attacker(a, b);
    }

    /// The latest open session when the admin last removed a pool (refunds never reach beyond it).
    uint256 public lastRemovalKey;

    /// The admin removes a pool (one stays listed): it is written off, deposits pending then are paid back, deposits
    /// wait for its recovery; the keeper + desk keep recovering it (hedgeExit, deskSell accept a removed pool).
    function adminRemove(uint256 i) external {
        uint256 listed;
        for (uint256 k = 0; k < 3; k++) if (!st.poolAt(k).removed) listed++;
        if (listed < 2) return;
        uint256[4] memory b0 = _bal();
        uint256[] memory ks = st.openKeys();
        vm.prank(vaultAdmin);
        try st.removePool(address(pools[i % 3])) {
            _count("removePool");
            if (ks.length != 0) lastRemovalKey = ks[ks.length - 1];
        } catch (bytes memory e) {
            _checkRevert(e);
        }
        _noOutflow(b0, "removePool moved vault tokens");
    }

    /// The admin gives a removed pool up (deposits are taken again).
    function adminAbandon(uint256 i) external {
        for (uint256 k = 0; k < 3; k++) {
            StableVault.PoolInfo memory pi = st.poolAt((i + k) % 3);
            if (pi.removed && !pi.abandoned) {
                i = (i + k) % 3;
                break;
            }
        }
        uint256[4] memory b0 = _bal();
        vm.prank(vaultAdmin);
        try st.abandonPool(address(pools[i % 3])) {
            _count("abandonPool");
        } catch (bytes memory e) {
            _checkRevert(e);
        }
        _noOutflow(b0, "abandonPool moved vault tokens");
    }

    function _hedgeBuy(uint256 i, uint256 u, uint256 g, uint256 lv) internal {
        address p = address(pools[i]);
        uint256 n = nonce++;
        uint256 dl = vm.getBlockTimestamp() + 600;
        bytes memory sig = _sig(st, keccak256(abi.encode(st.HEDGE_BUY_TYPEHASH(), p, u, g, n, dl)));
        uint256[4] memory b0 = _bal();
        uint256 need = st.owedUsdc() + st.pendingUsdc();
        uint256 d0 = usdc.balanceOf(desk) + _usdAt(stocks[i].balanceOf(desk), lv);
        vm.prank(desk);
        try st.hedgeBuy(p, u, g, n, dl, sig) {
            _count("hedgeBuy");
            uint256[4] memory b1 = _bal();
            trades++;
            notional += b0[0] - b1[0];
            deskGain += int256(usdc.balanceOf(desk) + _usdAt(stocks[i].balanceOf(desk), lv)) - int256(d0);
            if (b0[0] - b1[0] > u) _fail("hedgeBuy paid more than authorized");
            if (b1[i + 1] != b0[i + 1]) _fail("hedgeBuy left stock loose");
            uint256 h = st.usdcLedger() < b1[0] ? st.usdcLedger() : b1[0];
            if (h < need) _fail("a hedge buy spent owed USDC or pending deposits");
        } catch (bytes memory e) {
            _checkRevert(e);
            _noOutflow(b0, "refused hedgeBuy moved tokens");
        }
    }

    function hedgeExit(uint256 i, uint256 pct) external {
        SharePotPerp p = pools[i % 3];
        uint256 sh = p.sharesOf(address(st), 1) * bound(pct, 1, 100) / 100;
        if (sh == 0) return;
        uint256 n = nonce++;
        uint256 dl = vm.getBlockTimestamp() + 600;
        bytes memory sig = _sig(st, keccak256(abi.encode(st.HEDGE_EXIT_TYPEHASH(), address(p), sh, n, dl)));
        uint256[4] memory b0 = _bal();
        vm.prank(desk);
        try st.hedgeExit(address(p), sh, n, dl, sig) {
            _count("hedgeExit");
        } catch (bytes memory e) {
            _checkRevert(e);
        }
        _noOutflow(b0, "hedgeExit moved vault tokens");
    }

    function deskSell(uint256 i, uint256 amt, uint256 off) external {
        i = i % 3;
        uint256 lv = pools[i].lastValue();
        uint256 held = st.stockHeld(address(pools[i]));
        if (lv == 0 || held == 0) return;
        int256 o = _offset(off, st.tradeBoundBps());
        amt = amt % 6 == 0 ? bound(amt, 1, held * 2) : bound(amt, 1, held);
        _deskSell(i, amt, _usdAt(amt, lv) * uint256(int256(10_000) + o) / 10_000 + 1, lv);
    }

    function _deskSell(uint256 i, uint256 amt, uint256 out, uint256 lv) internal {
        uint256[4] memory b0 = _bal();
        uint256 d0 = usdc.balanceOf(desk) + _usdAt(stocks[i].balanceOf(desk), lv);
        vm.prank(desk);
        try st.deskSell(address(pools[i]), amt, out) {
            _count("deskSell");
            uint256[4] memory b1 = _bal();
            trades++;
            notional += b1[0] - b0[0];
            deskGain += int256(usdc.balanceOf(desk) + _usdAt(stocks[i].balanceOf(desk), lv)) - int256(d0);
            if (b0[i + 1] - b1[i + 1] > amt) _fail("deskSell gave more than asked");
        } catch (bytes memory e) {
            _checkRevert(e);
            _noOutflow(b0, "refused deskSell moved tokens");
        }
    }

    function keeperEnter(uint256 i, uint256 amt) external {
        SharePotPerp p = pools[i % 3];
        uint256 held = st.stockHeld(address(p));
        if (held == 0) return;
        amt = bound(amt, 1, held);
        uint256[4] memory b0 = _bal();
        vm.prank(keeper);
        try st.perpEnter(address(p), amt) {
            _count("enter");
            uint256[4] memory b1 = _bal();
            if (b1[0] != b0[0] || b0[i % 3 + 1] - b1[i % 3 + 1] != amt) _fail("perpEnter moved something else");
        } catch (bytes memory e) {
            _checkRevert(e);
            _noOutflow(b0, "refused enter moved tokens");
        }
    }

    function attacker(uint256 which, uint256 amt) external {
        uint256[4] memory b0 = _bal();
        uint256 w = which % 8;
        address p = address(pools[amt % 3]);
        amt = bound(amt, 1, 1_000 * USD);
        vm.startPrank(mallory);
        bool ok;
        if (w == 0) (ok,) = address(st).call(abi.encodeCall(st.configure, (1, uint256(uint160(mallory)))));
        else if (w == 1) (ok,) = address(st).call(abi.encodeCall(st.perpCancel, (p, 0)));
        else if (w == 2) (ok,) = address(st).call(abi.encodeCall(st.perpEnter, (p, 1)));
        else if (w == 3) (ok,) = address(st).call(abi.encodeCall(st.hedgeExit, (p, 1, nonce, vm.getBlockTimestamp(), "")));
        else if (w == 4) (ok,) = address(st).call(abi.encodeCall(st.hedgeBuy, (p, amt, 1, nonce, vm.getBlockTimestamp(), new bytes(65))));
        else if (w == 5) (ok,) = address(st).call(abi.encodeCall(st.deskSell, (p, 1, amt)));
        else if (w == 6) (ok,) = address(st).call(abi.encodeCall(st.removePool, (p)));
        else (ok,) = address(st).call(abi.encodeCall(st.addPool, (SharePotPerp(p), 1)));
        vm.stopPrank();
        _count("attacker");
        if (ok) _fail("an attacker call succeeded");
        _noOutflow(b0, "an attacker call moved tokens");
    }
}

/// The SPEC invariants, under random sequences (forge invariant testing); the end state (everyone leaves and is paid)
/// is in VaultFuzzTest.
abstract contract StockInvBase is VaultFixture {
    StockHandler h;
    address[4] actors;

    /// As deployed: fee 10 bps, funding 10 bps, dispute window 6 h, stock vault turnover 2 500.
    function deployedParams() internal pure override returns (bool) {
        return true;
    }

    function _roles() internal returns (HandlerBase.Roles memory r) {
        r = HandlerBase.Roles(usdc, keeper, desk, operator, mallory, actors, [p1, makeAddr("p3")], address(0), makeAddr("guardian")); // (the handler is the vault's admin)
    }

    function setUp() public override {
        super.setUp();
        actors = [alice, bob, carol, p2];
        opened();
        pools[0].setGuardian(makeAddr("guardian"));
        h = new StockHandler(sv, pools[0], stocks[0], _roles());
        address p3 = makeAddr("p3");
        stocks[0].mint(p3, 10_000_000 * TOK);
        vm.prank(p3);
        stocks[0].approve(address(pools[0]), type(uint256).max);
        // the handler proposes and settles as the pools' admin; it is not the vaults' admin (that stays this test)
        pools[0].transferAdmin(address(h));
        vm.prank(address(h));
        pools[0].acceptAdmin();
        sv.configure(2, uint256(uint160(address(h))));
        vm.prank(address(h));
        sv.acceptAdmin();
        targetContract(address(h));
        bytes4[] memory sel = new bytes4[](1);
        sel[0] = StockHandler.step.selector;
        targetSelector(FuzzSelector({addr: address(h), selectors: sel}));
    }

    /// Inv. 1: nothing leaves the vault except the allowed paths (claims to the member ≤ owed, entries into its own
    /// position, bounded desk trades); no attacker call succeeds; no panic.
    function check_onlyAllowedPaths() public view {
        assertEq(h.violation(), "");
    }

    /// The books never exceed what the vault holds (only measured movements change them).
    function check_ledgersWithinBalances() public view {
        assertLe(sv.usdcLedger(), usdc.balanceOf(address(sv)));
        assertLe(sv.stockLedger(), stocks[0].balanceOf(address(sv)));
    }

    /// Inv. 2: Σ members' owed (booked or priced and unbooked) ≤ vault.owedUsdc.
    function check_owedAddsUp() public view {
        uint256 s;
        for (uint256 i = 0; i < 4; i++) {
            VaultBase.Member memory m = sv.member(actors[i]);
            s += m.owedUsdc;
            if (m.redKey != 0) {
                VaultBase.Day memory d = sv.day(m.redKey);
                if (d.priced && d.redShares != 0) s += m.redShares * d.usdcOut / d.redShares;
            }
        }
        assertLe(s, sv.owedUsdc());
    }

    /// Inv. 3: Σ member shares + priced unbooked deposits' shares + queued ≤ totalShares; queued = Σ unpriced exits;
    /// pending = Σ unpriced deposits.
    function check_sharesAndPendingAddUp() public view {
        uint256 s = sv.queuedShares();
        uint256 q;
        uint256 pu;
        uint256 ps;
        for (uint256 i = 0; i < 4; i++) {
            VaultBase.Member memory m = sv.member(actors[i]);
            s += m.shares;
            if (m.depKey != 0) {
                VaultBase.Day memory d = sv.day(m.depKey);
                if (d.priced && d.depUsd != 0) {
                    s += (m.depUsdc + sv.usdOf(m.depStock, d.value, false)) * d.sharesOut / d.depUsd;
                } else {
                    pu += m.depUsdc;
                    ps += m.depStock;
                }
            }
            if (m.redKey != 0 && !sv.day(m.redKey).priced) q += m.redShares;
        }
        assertLe(s, sv.totalShares());
        assertEq(q, sv.queuedShares());
        assertEq(pu, sv.pendingUsdc());
        assertEq(ps, sv.pendingStock());
    }

    /// Leaked keeper + desk: the desk gains at most bound / (1 − bound) of what it trades (+ rounding), and what it
    /// trades is held to the turnover cap (VaultAttacksTest measures the per-day drain).
    function check_drainBound() public view {
        uint256 b = sv.tradeBoundBps();
        assertLe(h.deskGain(), int256(h.notional() * b / (10_000 - b) + h.trades() * 2 + 1));
    }
}

abstract contract StableInvBase is VaultFixture {
    StableHandler h;
    address[4] actors;

    /// As deployed: fee 10 bps, funding 10 bps, dispute window 6 h, stable vault turnover 10 000.
    function deployedParams() internal pure override returns (bool) {
        return true;
    }

    function _roles() internal returns (HandlerBase.Roles memory r) {
        r = HandlerBase.Roles(usdc, keeper, desk, operator, mallory, actors, [p1, makeAddr("p3")], admin, makeAddr("guardian"));
    }

    function setUp() public override {
        super.setUp();
        actors = [alice, bob, carol, p2];
        opened();
        for (uint256 i = 0; i < 3; i++) pools[i].setGuardian(makeAddr("guardian"));
        h = new StableHandler(st, pools, stocks, _roles());
        address p3 = makeAddr("p3");
        for (uint256 i = 0; i < 3; i++) {
            stocks[i].mint(p3, 10_000_000 * TOK);
            vm.prank(p3);
            stocks[i].approve(address(pools[i]), type(uint256).max);
            pools[i].transferAdmin(address(h));
            vm.prank(address(h));
            pools[i].acceptAdmin();
        }
        targetContract(address(h));
        bytes4[] memory sel = new bytes4[](1);
        sel[0] = StableHandler.step.selector;
        targetSelector(FuzzSelector({addr: address(h), selectors: sel}));
    }

    function check_onlyAllowedPaths() public view {
        assertEq(h.violation(), "");
    }

    function check_ledgersWithinBalances() public view {
        assertLe(st.usdcLedger(), usdc.balanceOf(address(st)));
        for (uint256 i = 0; i < 3; i++) {
            assertLe(st.poolAt(i).stockLedger, stocks[i].balanceOf(address(st)));
        }
    }

    function check_owedAddsUp() public view {
        uint256 s;
        for (uint256 i = 0; i < 4; i++) {
            VaultBase.Member memory m = st.member(actors[i]);
            s += m.owedUsdc;
            if (m.redKey != 0) {
                VaultBase.Day memory d = st.day(m.redKey);
                if (d.priced && d.redShares != 0) s += m.redShares * d.usdcOut / d.redShares;
            }
            // a deposit paid back (pending when a pool holding the vault's assets was removed)
            if (m.depKey != 0 && st.day(m.depKey).refunded != 0) s += m.depUsdc;
        }
        assertLe(s, st.owedUsdc());
    }

    function check_sharesAndPendingAddUp() public view {
        uint256 s = st.queuedShares();
        uint256 q;
        uint256 pu;
        for (uint256 i = 0; i < 4; i++) {
            VaultBase.Member memory m = st.member(actors[i]);
            s += m.shares;
            if (m.depKey != 0) {
                VaultBase.Day memory d = st.day(m.depKey);
                if (d.priced && d.depUsd != 0) s += m.depUsdc * d.sharesOut / d.depUsd;
                else if (!d.priced) pu += m.depUsdc;
            }
            if (m.redKey != 0 && !st.day(m.redKey).priced) q += m.redShares;
        }
        assertLe(s, st.totalShares());
        assertEq(q, st.queuedShares());
        assertEq(pu, st.pendingUsdc());
        assertEq(st.pendingStock(), 0);
    }

    function check_drainBound() public view {
        uint256 b = st.tradeBoundBps();
        assertLe(h.deskGain(), int256(h.notional() * b / (10_000 - b) + h.trades() * 2 + 1));
    }

    /// Only a removed pool has a recovery target; while one is being recovered no deposit is taken, and the sessions
    /// a removal pays back are ones opened before it (no later deposit is paid back instead of priced).
    function check_recoveryTarget() public view {
        for (uint256 i = 0; i < 3; i++) {
            StableVault.PoolInfo memory pi = st.poolAt(i);
            if (!pi.removed) {
                assertEq(pi.recoverShares, 0);
                assertFalse(pi.fillPending);
            }
        }
        assertLe(st.refundThrough(), h.lastRemovalKey());
    }
}

contract StockVaultInvariants is StockInvBase {
    function invariant_onlyAllowedPaths() public view {
        check_onlyAllowedPaths();
    }

    function invariant_ledgersWithinBalances() public view {
        check_ledgersWithinBalances();
    }

    function invariant_owedAddsUp() public view {
        check_owedAddsUp();
    }

    function invariant_sharesAndPendingAddUp() public view {
        check_sharesAndPendingAddUp();
    }

    function invariant_drainBound() public view {
        check_drainBound();
    }
}

contract StableVaultInvariants is StableInvBase {
    function invariant_onlyAllowedPaths() public view {
        check_onlyAllowedPaths();
    }

    function invariant_ledgersWithinBalances() public view {
        check_ledgersWithinBalances();
    }

    function invariant_owedAddsUp() public view {
        check_owedAddsUp();
    }

    function invariant_sharesAndPendingAddUp() public view {
        check_sharesAndPendingAddUp();
    }

    function invariant_drainBound() public view {
        check_drainBound();
    }

    function invariant_recoveryTarget() public view {
        check_recoveryTarget();
    }
}

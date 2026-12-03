# The mutation pass of the SharePot vaults (run with evm/mutation/run.sh). Each entry breaks one money or guard line
# of the contracts (exact text → replacement; every text must occur exactly once). A plain mutation is caught when at
# least one test fails. A "naive-*" group puts back the naive version of a defence the Solana audits broke and names
# the ported attack test(s) that must fail against it (evm/test/VaultAttacks.t.sol): the attack works on the naive
# version and is stopped by the real one.
B = "src/VaultBase.sol"
M = "src/VaultMath.sol"
SV = "src/StockVault.sol"
ST = "src/StableVault.sol"
P = "src/SharePotPerp.sol"
VP = "src/VaultPools.sol"

# ---------------------------------------------------------------------------------------- single lines
LEDGER = (B, "        return usdcLedger < b ? usdcLedger : b;\n    }\n\n    function _ownUsdc()",
          "        return b;\n    }\n\n    function _ownUsdc()")
VIRTUAL = (M, "        s = mulDiv(depUsd, ts + VIRTUAL_SHARES, navHi + VIRTUAL_USD);",
           "        s = ts == 0 ? depUsd * INITIAL_SHARES : mulDiv(depUsd, ts, navHi);")
ZEROSH = (M, "        if (s < (floor_ == 0 ? 1 : floor_)) revert ZeroShares();", "")
OWNUSDC = (B, "        uint256 l = owedUsdc + pendingUsdc;\n        return h > l ? h - l : 0;",
           "        uint256 l = owedUsdc;\n        return h > l ? h - l : 0;")
OWNSTOCK = (SV, "        return h > pendingStock ? h - pendingStock : 0;", "        return h;")
CLAIMLIQ = (B, "        if (_usdcHeld() < pendingUsdc + amt) revert NotYetLiquid();",
            "        if (_usdcHeld() < amt) revert NotYetLiquid();")
CAP = (B, "        if (notional > _room(key, nav)) revert TurnoverCap();", "")
CAPOFF = (B, "    function _useTurnover(uint256 nav, uint256 notional) internal {\n        uint256 key = _turnoverKey();",
          "    function _useTurnover(uint256 nav, uint256 notional) internal {\n        if (nav == nav) return;\n        uint256 key = _turnoverKey();")
FLOWNET = (B, "        net = net > s.owedAdd ? net - s.owedAdd : 0;", "")
FLOWWD = (B, "        uint256 net = flowLeft + s.depUsd;", "        uint256 net = flowLeft + s.depUsd + 2 * s.owedAdd;")
FLOWCAP = (B, "        flowLeft = net < after_ ? net : after_;", "        flowLeft = net;")
CAPBASE = (B, "        uint256 dayPart = VaultMath.mulDiv(nav, turnoverBps, BPS);",
           "        uint256 dayPart = VaultMath.mulDiv(lastNav, turnoverBps, BPS);")
DAYLEFT = (B, "        uint256 dayLeft = VaultMath.mulDiv(nav, turnoverBps, BPS);",
           "        uint256 dayLeft = VaultMath.mulDiv(lastNav, turnoverBps, BPS);")
FLOWSKIP = (B, "        return dayPart + flowLeft;", "        return dayPart + (lastPricedKey == key ? flowLeft : 0);")
GUARDCASH = (SV, "        if (exposure > VaultMath.mulDiv(_ownUsdc(), BPS + exposureSlackBps, BPS)) revert ExposureTooHigh();",
             "        if (exposure > VaultMath.mulDiv(_usdcHeld(), BPS + exposureSlackBps, BPS)) revert ExposureTooHigh();")
GUARDUNF = (SV, "        uint256 exposure = _usd(p.tokHi + p.unfilled + amount, lv, true);",
            "        uint256 exposure = _usd(p.tokHi + amount, lv, true);")
BUYGUARD = (SV, "            stockLedger += got;\n            _exposureGuard(0);", "            stockLedger += got;")
BUYPRICE = (M, "        if (paid > mulDiv(worthLo, BPS + boundBps, BPS)) revert PriceOutOfBound();",
            "        if (paid > mulDiv(worthLo, BPS + 2 * boundBps, BPS)) revert PriceOutOfBound();")
SELLPRICE = (M, "        if (got < mulDivUp(worthHi, BPS - boundBps, BPS)) revert PriceOutOfBound();",
             "        if (got < mulDivUp(worthHi, BPS - 2 * boundBps, BPS)) revert PriceOutOfBound();")
UNITTOL = (B, "        uint256 exempt = short_ == 0 ? 0 : short_ + unitTol;", "        uint256 exempt = short_;")
CANCEL = (SV, "    function perpCancel(uint256 amount) external nonReentrant onlyAdmin {",
          "    function perpCancel(uint256 amount) external nonReentrant onlyKeeper {")
HEDGEEXIT = (ST, "        if (msg.sender != admin) {\n            _useKeeperAuth(keccak256(abi.encode(HEDGE_EXIT_TYPEHASH",
             "        if (msg.sender != admin && msg.sender != keeper) {\n            _useKeeperAuth(keccak256(abi.encode(HEDGE_EXIT_TYPEHASH")
INSYNC = (VP, "            if (red != x.red || rg != x.redGen || ex != x.exempt) revert ExitClaimedElsewhere();\n        }\n    }\n\n    /// A close needs",
          "        }\n    }\n\n    /// A close needs")
NOEXITS = (VP, "        uint256 n = xs.length;\n        if (n == 0) return;\n        for (uint256 i = 0; i < n; i++) {\n            (uint256 red,,) = request(p, xs[i].day, t);",
           "        uint256 n = xs.length;\n        if (n == n) return;\n        for (uint256 i = 0; i < n; i++) {\n            (uint256 red,,) = request(p, xs[i].day, t);")
ARRIVED = (VP, "            if (bal - base < tokens) revert NotArrived();", "")
DROPPED = (VP, "            base = ledger > bal ? bal : ledger;\n            if (bal - base < tokens) revert NotArrived();",
           "            base = ledger;\n            tokens = 0;")
EARLIER = (B, "        if (!priceableNow) return;", "        if (!priceableNow || priceableNow) return;")
SKIPRUN = (SV, "        bool priceable = ls != 0 && _skipRun(perp) == 0;", "        bool priceable = ls != 0;")
COMMON = (ST, "            } else if (c != S) {\n                return (false, 0);\n            }", "            }")
REMOVED = (ST, "            PoolInfo storage P = _pools[i];\n            if (P.removed) continue;\n            uint256 ls = _lastSettled(P.perp);\n            if (ls == 0) return (false, 0);",
           "            PoolInfo storage P = _pools[i];\n            uint256 ls = _lastSettled(P.perp);\n            if (ls == 0) return (false, 0);")
LEAD = (P, "        if (lead != 0 && block.timestamp + lead >= epochs[day].cutoff && !isVault(msg.sender)) revert UserWindowClosed();", "")
VAULTS = (P, "        if (lead != 0 && block.timestamp + lead >= epochs[day].cutoff && !isVault(msg.sender)) revert UserWindowClosed();",
          "        if (lead != 0 && block.timestamp + lead >= epochs[day].cutoff) revert UserWindowClosed();")
HEDGEALL = (ST, "        emit Traded(pool, true, paid, got);\n        _enter(P, got);", "        emit Traded(pool, true, paid, got);\n        _enter(P, got / 2);")
NONCE = (B, "        if (s == address(0) || (s != keeper && s != admin)) revert BadSignature();\n        authUsed[nonce] = true;",
         "        if (s == address(0) || (s != keeper && s != admin)) revert BadSignature();")
SIGNER = (B, "        if (s == address(0) || (s != keeper && s != admin)) revert BadSignature();", "        if (s == address(0)) revert BadSignature();")
DESKONLY = (B, "        if (msg.sender != desk) revert NotDesk();\n        if (block.timestamp > deadline) revert AuthExpired();",
            "        if (block.timestamp > deadline) revert AuthExpired();")
NETTING = (SV, "        if (s + p.tokLo >= ps) c.aLo += _usd(s + p.tokLo - ps, v, false);\n        else c.lHi += _usd(ps - s - p.tokLo, v, true);",
           "        c.aLo += _usd(s + p.tokLo, v, false);\n        c.lHi += _usd(ps, v, true);")
INSOLV = (M, "        if (aLo < lHi) revert Insolvent();\n        nav = aLo - lHi;", "        nav = aLo > lHi ? aLo - lHi : 0;")
OWEDCLAIM = (B, "        m.owedUsdc = 0;\n        owedUsdc -= amt;\n        usdcLedger -= amt;\n        _push(usdc, who, amt);",
             "        m.owedUsdc = 0;\n        owedUsdc -= amt;\n        usdcLedger -= amt;\n        _push(usdc, msg.sender, amt);")
BOOKRED = (B, "                owed = d.redShares == 0 ? 0 : VaultMath.mulDiv(m.redShares, d.usdcOut, d.redShares);",
           "                owed = d.redShares == 0 ? 0 : VaultMath.mulDivUp(m.redShares, d.usdcOut, d.redShares);")
# ---------------------------------------------------------------- the Base audit's fixes (2026-12-03)
JOINFULL = (B, "        Day storage d = _days[last];\n        if (d.notBefore < key) d.notBefore = key;\n        emit RequestJoined(last, key);\n        return last;",
            "        revert NothingToClose();")
NOTBEFORE = (B, "        uint256 nb = _days[k].notBefore;\n        return nb > k ? nb : k;", "        return k;")
GUARDOFF = (B, "        (uint8 why, uint256 v, uint256 until) = _closeHold(p, ls);\n        if (why != 0) revert CloseHeld(address(p), why, v, until);\n        return v;",
            "        (, uint256 v,) = _closeHold(p, ls);\n        return v;")
MOVECHK = (VP, "            if (block.timestamp < until) return (HELD_MOVED, v, until);", "")
FLOOR = (VP, "        if (p.disputeWindowSecs() < minDispute || block.timestamp < until) return (HELD_TOO_SOON, v, until);", "")
REJECT = (VP, "        if (g.rejected == ls) return (HELD_REJECTED, v, 0);", "")
ACK = (B, "        Guard storage g = _guards[address(p)];\n        g.acked = ls;", "        Guard storage g = _guards[address(p)];")
REFUPD = (SV, "        _close(c);\n        _guards[address(perp)].ref = v;", "        _close(c);")
TRADEGUARD = (B, "        return d == 0 ? 0 : _guarded(p, d);", "        return d == 0 ? 0 : _lastValue(p);")
REJECTWHO = (B, "        if (msg.sender != admin && (msg.sender != p.guardian() || msg.sender == address(0))) revert NotGuardian();", "")
TWOSTEP = (P, "        if (a == address(0)) revert BadConfig();\n        pendingAdmin = a;", "        if (a == address(0)) revert BadConfig();\n        admin = a;")
RESCHED = (P, "        if (cutoff > scheduledCutoff[day]) revert BadCutoff();\n", "")
MINGAP = (P, "            if (c < prev + MIN_DAY_GAP || c <= block.timestamp", "            if (c <= prev || c <= block.timestamp")
RECOVER = (ST, "        if (_recovering()) revert RecoveryPending();", "")
REMOVEDHI = (ST, "                if (!P.abandoned) aHi += _removedValue(P);", "")
SKIPTURN = (B, "        return key >= turnoverKey + MIN_TURNOVER_GAP;", "        return key != turnoverKey;")
SKIPKEY = (SV, "        return _settledCutoff(perp);", "        return _cutoff(perp, _lastSettled(perp));")
ONCE = (B, "        if (msg.sender == admin) return;\n        Guard storage g = _guards[address(p)];\n        if ((enter ? g.enterDay : g.exitDay) == day_) revert OncePerDay();",
        "        if (msg.sender == admin) return;\n        Guard storage g = _guards[address(p)];")
ADDCHK = (ST, "        if (!_isV2(perp) || perp.treasury() != address(this) || !perp.isVault(address(this))) revert BadConfig();\n", "")
SVCHK = (SV, "        if (!_isV2(perp_) || !perp_.isVault(address(this))) revert BadConfig();\n", "")
WALK = (VP, "            if (d == end) revert CalendarTooDense();\n", "")

ROUNDNAV = (M, "        navHi = aHi > lLo ? aHi - lLo : 0;\n        if (navHi < nav) navHi = nav;", "        navHi = nav;\n        nav = aHi > lLo ? aHi - lLo : 0;")

MUTATIONS = [
    ("M01", "NAV reads the raw USDC balance (a gift counts)", [LEDGER], None),
    ("M02", "no virtual holder in the share pricing", [VIRTUAL], None),
    ("M03", "a deposit may get (almost) no shares", [ZEROSH], None),
    ("M04", "own USDC counts members' pending deposits", [OWNUSDC], None),
    ("M05", "own stock counts members' pending stock", [OWNSTOCK], None),
    ("M06", "a claim may use pending deposits' USDC", [CLAIMLIQ], None),
    ("M07", "no turnover cap", [CAP], None),
    ("M08", "the flow allowance is not net of withdrawals", [FLOWNET], None),
    ("M09", "the flow allowance is not capped at the NAV", [FLOWCAP], None),
    ("M10", "the cap's daily part is based on the last close's NAV", [CAPBASE], None),
    ("M11", "the 1x guard counts owed and pending USDC as cash", [GUARDCASH], None),
    ("M12", "the 1x guard ignores entries not filled yet", [GUARDUNF], None),
    ("M13", "a buy is not held to 1x", [BUYGUARD], None),
    ("M14", "buy price bound doubled", [BUYPRICE], None),
    ("M15", "sell price bound doubled", [SELLPRICE], None),
    ("M16", "no one-unit tolerance on a sale paying what is owed", [UNITTOL], None),
    ("M17", "the keeper may cancel an entry", [CANCEL], None),
    ("M18", "the keeper alone may take the stable vault's hedge apart", [HEDGEEXIT], None),
    ("M19", "perp actions do not check the exit record", [INSYNC], None),
    ("M20", "a close does not wait for the exits to come home", [NOEXITS], None),
    ("M21", "an exit claimed elsewhere is booked without its tokens arriving", [ARRIVED], None),
    ("M22", "no earlier-day check before a perp action", [EARLIER], None),
    ("M23", "a day followed by a skip counts as priceable", [SKIPRUN], None),
    ("M24", "a session is priced before every pool settled the same close", [COMMON], None),
    ("M25", "a removed pool still gates the sessions", [REMOVED], None),
    ("M26", "no user lead in the pool", [LEAD], None),
    ("M27", "the pool's vaults are held to the user lead too", [VAULTS], None),
    ("M28", "a hedge buy leaves half the stock loose", [HEDGEALL], None),
    ("M29", "a keeper authorization can be replayed", [NONCE], None),
    ("M30", "any signer authorizes a desk trade", [SIGNER], None),
    ("M31", "anyone, not only the desk, may send an authorized trade", [DESKONLY], None),
    ("M32", "pending stock is converted separately (the rounding gap of an empty vault)", [NETTING], None),
    ("M33", "a NAV below zero is priced as zero", [INSOLV], None),
    ("M34", "a claim pays the caller", [OWEDCLAIM], None),
    ("M35", "a member's share of a day's withdrawals is rounded up", [BOOKRED], None),
    ("M36", "entries priced at the rounded-down NAV, exits at the rounded-up", [ROUNDNAV], None),
    ("M37", "a request joining a full key list is priced at the joined key's own close", [NOTBEFORE], None),
    ("M38", "a close's move from the last priced value is not checked", [MOVECHK], None),
    ("M39", "no dispute-window floor", [FLOOR], None),
    ("M40", "a rejected close is priced anyway", [REJECT], None),
    ("M41", "the admin's ack is not recorded", [ACK], None),
    ("M42", "the stock vault's guard reference never moves", [REFUPD], None),
    ("M43", "desk trades at a held close", [TRADEGUARD], None),
    ("M44", "anyone may reject a close", [REJECTWHO], None),
    ("M45", "a removed pool's assets are written off for entries too", [REMOVEDHI], None),
    # ------------------------------------------------------------------ the audits' attacks on naive versions
    ("N01", "naive-inflation (balances, no virtual holder, no ZeroShares)", [LEDGER, VIRTUAL, ZEROSH],
     ["test_audit01_inflation_nextDepositorGetsZeroShares", "test_audit01b_inflation_partialWithASmallerGift"]),
    ("N02", "naive-exit-claim (record dropped without its tokens)", [DROPPED], ["test_audit02_exitRecordDroppedWithoutTokens"]),
    ("N03", "naive-cancel (the keeper may cancel)", [CANCEL], ["test_audit03_keeperAloneBleedsWithEnterCancel"]),
    ("N04", "naive-trades (no turnover cap, pending counted as own)", [CAPOFF, OWNUSDC], ["test_audit04_roundTripsDrainIncludingPending"]),
    ("N05", "naive-lead (no user lead)", [LEAD], ["test_audit05_userLeadBoundaries"]),
    ("N06", "naive-guard (pending counted as own)", [OWNUSDC, OWNSTOCK],
     ["test_audit06_oneXGuardCountsPendingDeposits", "test_audit06b_theGuardIgnoresPendingUsdc", "test_r2_r10_aSaleNeverTakesPendingStock"]),
    ("N07", "naive-skip (a day followed by a skip blocks the gap)", [SKIPRUN], ["test_r2_fr1_aSettledUnclosedDayThenASkipDoesNotFreezeTheGap"]),
    ("N08", "naive-cap-base (the daily part from the last close's NAV)", [CAPBASE, DAYLEFT],
     ["test_fr02_turnoverCapDoesNotShrinkWithTheBleed"]),
    ("N09", "naive-flow-skip (allowance only on the close's own day)", [FLOWSKIP], ["test_r2_r7_theFlowAllowanceSurvivesASkip"]),
    ("N10", "naive-flow-pump (no cap at the NAV, withdrawals not netted)", [FLOWCAP, FLOWNET],
     ["test_r2_theFlowAllowanceCannotBePumped", "test_r3_theFlowAllowanceNeverExceedsTheVault"]),
    ("N11", "naive-flow-withdrawals (withdrawals add allowance)", [FLOWWD], ["test_r2_withdrawalsAddNoFlowAllowance"]),
    ("N12", "naive-unit-tolerance", [UNITTOL], ["test_r2_r4_theLastMemberClaimsInFullAfterASmallRise"]),
    ("N13", "naive-hedge-exit (keeper alone)", [HEDGEEXIT], ["test_r2_fr3_theKeeperAloneCannotTakeTheHedgeApart"]),
    ("N14", "naive-flow-cycle (withdrawals not netted)", [FLOWNET], ["test_r3_aDepositWithdrawCycleDoesNotRefillTheAllowance"]),
    ("N15", "naive-insolvency (negative NAV priced as zero)", [INSOLV], ["test_rel1_navBelowZeroNeverPricesNewMoney"]),
    ("N16", "naive-multi-pool (pools at different closes price a session)", [COMMON],
     ["test_aLatePoolMakesTheSessionWait_thenItIsPricedAtTheNextCommonClose"]),
    # the Base audit (2026-12-03): each fix's old version must fail its test
    ("N17", "naive-full-keys (a full key list refuses requests)", [JOINFULL],
     ["test_aLatePoolNeverFreezesTheStableVault", "test_aLatePoolNeverFreezesTheStockVault", "test_fullOpenKeys_joinTheLatest_pricedNoEarlierThanTheRequest"]),
    ("N18", "naive-close (the vault prices whatever the pool settled)", [GUARDOFF, TRADEGUARD],
     ["test_aFakeCloseWithinTheOperatorsCapIsHeldAndRejected", "test_aBigRealMoveIsPricedAfterTheAdminsAckOrTheDelay", "test_noCloseIsPricedUnderADisputeWindowFloor", "test_theStableVaultHoldsASessionOnOnePoolsBigMove"]),
    ("N19", "naive-admin-transfer (the pool's admin changes in one step)", [TWOSTEP], ["test_adminHandOverTakesTwoSteps"]),
    ("N20", "naive-reschedule (a cutoff may move later)", [RESCHED], ["test_rescheduleNeverLaterThanScheduled"]),
    ("N21", "naive-removePool (deposits during recovery, the write-off sold cheap)", [RECOVER, REMOVEDHI],
     ["test_removePoolDoesNotSellTheWriteOffCheap", "test_abandonPoolOpensDepositsAgain", "test_removePool_isTheWayOutOfAStuckPool"]),
    ("N22", "naive-turnover-day (a skip starts a new day)", [SKIPTURN, SKIPKEY], ["test_aSkipDoesNotRefillTheTurnover"]),
    ("N23", "naive-once-a-day (the keeper enters/exits at will)", [ONCE],
     ["test_theKeeperAloneEntersAndExitsOnceADay", "test_theStableKeeperAloneEntersOnceADay"]),
    ("N24", "naive-pool-checks (any pool listed / vaulted)", [ADDCHK, SVCHK],
     ["test_addPool_needsAV2PoolThatMadeTheVaultItsTreasuryAndListsIt", "test_theStockVaultNeedsAV2PoolThatListsIt"]),
    ("N25", "naive-calendar-walk (walked to the end)", [WALK], ["test_aDenseCalendarIsRefusedNotWalked"]),
    ("N26", "naive-schedule (days any distance apart)", [MINGAP], ["test_scheduledDaysAreAtLeastSixHoursApart"]),
]

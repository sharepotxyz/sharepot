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
INSYNC = (B, "            if (red != x.red || rg != x.redGen || ex != x.exempt) revert ExitClaimedElsewhere();\n        }\n    }\n\n    /// A close needs",
          "        }\n    }\n\n    /// A close needs")
NOEXITS = (B, "        uint256 n = xs.length;\n        if (n == 0) return;\n        for (uint256 i = 0; i < n; i++) {\n            (uint256 red,,) = _req(p, xs[i].day, t);",
           "        uint256 n = xs.length;\n        if (n == n) return;\n        for (uint256 i = 0; i < n; i++) {\n            (uint256 red,,) = _req(p, xs[i].day, t);")
ARRIVED = (B, "            if (bal - base < tokens) revert NotArrived();", "")
DROPPED = (B, "            base = ledger > bal ? bal : ledger;\n            if (bal - base < tokens) revert NotArrived();",
           "            base = ledger;\n            tokens = 0;")
EARLIER = (B, "        if (!priceableNow) return;", "        if (!priceableNow || priceableNow) return;")
SKIPRUN = (SV, "        _noEarlierOpen(_perpCurrentDay(perp), _skipRun(perp) == 0, _lastSettled(perp));",
           "        _noEarlierOpen(_perpCurrentDay(perp), true, _lastSettled(perp));")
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
]

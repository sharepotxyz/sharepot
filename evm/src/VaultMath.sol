// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Errors of the SharePot vaults (StockVault, StableVault), one list for both (evm/VAULT-SPEC.md).
error NotAdmin();
error NotKeeper();
error NotDesk();
error BadConfig();
error Paused();
error Zero();
error TooSmall();
error CapReached();
error StockIntoStable();
error NoDayScheduled();
error PendingOtherDay();
error DayAlreadyPriced();
error InsufficientShares();
error NothingToClaim();
error NotYetLiquid();
error NotLatestClose();
error EntryUnbooked();
error ExitUnclaimed();
error ExitClaimedElsewhere();
error NothingToClose();
error Insolvent();
error EarlierDayOpen();
error ExposureTooHigh();
error PriceOutOfBound();
error SpendsOwed();
error NoPrice();
error UnknownExit();
error NotSettled();
error NotArrived();
error MathOverflow();
error ZeroShares();
error NotOwnStock();
error ClaimMismatch();
error TurnoverCap();
error TransferFailed();
error Reentrancy();
error TooManyExits();
error AuthExpired();
error AuthUsed();
error BadSignature();
error UnknownPool();
error PoolIsRemoved();
error TooManyPools();
error CloseHeld(address pool, uint8 reason, uint256 value, uint256 until);
error OncePerDay();
error CalendarTooDense();
error RecoveryPending();
error NotGuardian();

/// The money math of the vaults: a 512-bit mulDiv (every product of the pricing goes through it), the share pricing
/// with the virtual holder, and the price bounds. Pure functions on plain numbers, shared by both vaults.
library VaultMath {
    uint256 internal constant BPS = 10_000;
    /// Shares per USDC raw unit for an empty vault: VIRTUAL_SHARES / VIRTUAL_USD.
    uint256 internal constant INITIAL_SHARES = 1_000_000;
    /// The virtual holder in every pricing (ERC-4626 style): entries get dep × (ts + VS) / (navHi + VA) shares, exits
    /// get red × (nav + VA) / (ts + VS) USDC. With nav = ts = 0 this is INITIAL_SHARES per raw unit.
    uint256 internal constant VIRTUAL_SHARES = INITIAL_SHARES;
    uint256 internal constant VIRTUAL_USD = 1;
    /// A close with fewer than 1 USDC raw unit of NAV per 1e18 shares is refused as Insolvent (share counts stay bounded).
    uint256 internal constant MAX_SHARES_PER_UNIT = 1e18;
    /// Hard ceiling on last NAV + pending deposits + a new deposit (USDC raw units), whatever the cap says.
    uint256 internal constant MAX_USD = 1e18;

    /// floor(x × y / d), exact with a 512-bit product (Remco Bloemen's method, as in OpenZeppelin's Math.mulDiv).
    /// Reverts on d == 0 or a quotient above 2^256 − 1.
    function mulDiv(uint256 x, uint256 y, uint256 d) internal pure returns (uint256 result) {
        unchecked {
            uint256 prod0 = x * y;
            uint256 prod1;
            assembly {
                let mm := mulmod(x, y, not(0))
                prod1 := sub(sub(mm, prod0), lt(mm, prod0))
            }
            if (prod1 == 0) {
                if (d == 0) revert MathOverflow();
                return prod0 / d;
            }
            if (d <= prod1) revert MathOverflow();
            uint256 remainder;
            assembly {
                remainder := mulmod(x, y, d)
                prod1 := sub(prod1, gt(remainder, prod0))
                prod0 := sub(prod0, remainder)
            }
            uint256 twos = d & (0 - d);
            assembly {
                d := div(d, twos)
                prod0 := div(prod0, twos)
                twos := add(div(sub(0, twos), twos), 1)
            }
            prod0 |= prod1 * twos;
            uint256 inverse = (3 * d) ^ 2;
            inverse *= 2 - d * inverse;
            inverse *= 2 - d * inverse;
            inverse *= 2 - d * inverse;
            inverse *= 2 - d * inverse;
            inverse *= 2 - d * inverse;
            inverse *= 2 - d * inverse;
            result = prod0 * inverse;
        }
    }

    /// ceil(x × y / d).
    function mulDivUp(uint256 x, uint256 y, uint256 d) internal pure returns (uint256 r) {
        r = mulDiv(x, y, d);
        if (mulmod(x, y, d) != 0) r += 1;
    }

    /// USDC raw units of `x` raw stock units at perp value `value`: x × value × 10^usdcDec / (valueScale ×
    /// 10^stockDec), rounded down or up. `den` = valueScale × 10^stockDec (≥ 10^usdcDec, checked at setup), `num1` =
    /// 10^usdcDec; the vaults precompute both.
    function usd(uint256 x, uint256 value, uint256 num1, uint256 den, bool up) internal pure returns (uint256) {
        uint256 num = value * num1; // value ≤ the perp's MAX_VALUE (1e36), num1 ≤ 1e18
        return up ? mulDivUp(x, num, den) : mulDiv(x, num, den);
    }

    /// The NAV of a close, from the same books rounded both ways: `nav` (assets down, liabilities up; for exits) and
    /// `navHi` (the other way; for entries). Insolvent when the liabilities exceed the assets, or (with shares
    /// outstanding) when the NAV is zero or below 1 raw unit per MAX_SHARES_PER_UNIT shares.
    function navOf(uint256 aLo, uint256 aHi, uint256 lLo, uint256 lHi, uint256 ts)
        internal
        pure
        returns (uint256 nav, uint256 navHi)
    {
        if (aLo < lHi) revert Insolvent();
        nav = aLo - lHi;
        navHi = aHi > lLo ? aHi - lLo : 0;
        if (navHi < nav) navHi = nav;
        if (ts != 0 && (nav == 0 || ts / nav > MAX_SHARES_PER_UNIT)) revert Insolvent();
    }

    /// Shares for `depUsd` deposited at a close with pre-flow NAV `navHi` and `ts` shares (the virtual holder on both
    /// sides; an empty vault prices at INITIAL_SHARES). Refused (`ZeroShares`) if a deposit worth something would get
    /// fewer than max(1, depUsd / 1 USDC) shares: never take money for (almost) nothing.
    function sharesFor(uint256 depUsd, uint256 ts, uint256 navHi, uint256 oneUsdc) internal pure returns (uint256 s) {
        if (depUsd == 0) return 0;
        s = mulDiv(depUsd, ts + VIRTUAL_SHARES, navHi + VIRTUAL_USD);
        uint256 floor_ = depUsd / oneUsdc;
        if (s < (floor_ == 0 ? 1 : floor_)) revert ZeroShares();
    }

    /// USDC owed for `red` shares exiting at a close with pre-flow NAV `nav` (rounded down) and `ts` shares.
    function usdcFor(uint256 red, uint256 ts, uint256 nav) internal pure returns (uint256) {
        return red == 0 ? 0 : mulDiv(red, nav + VIRTUAL_USD, ts + VIRTUAL_SHARES);
    }

    /// Buy: USDC paid ≤ (value of the stock that arrived, rounded down) × (1 + bound), rounded down.
    function checkBuyPrice(uint256 paid, uint256 worthLo, uint16 boundBps) internal pure {
        if (paid > mulDiv(worthLo, BPS + boundBps, BPS)) revert PriceOutOfBound();
    }

    /// Sell: USDC received ≥ (value of the stock that left, rounded up) × (1 − bound), rounded up.
    function checkSellPrice(uint256 got, uint256 worthHi, uint16 boundBps) internal pure {
        if (got < mulDivUp(worthHi, BPS - boundBps, BPS)) revert PriceOutOfBound();
    }
}

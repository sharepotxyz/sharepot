// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./VaultMath.sol";
import {SharePotPerp} from "./SharePotPerp.sol";

/// The ERC-20 calls the vaults make (USDC and the stock tokens).
interface IERC20V {
    function balanceOf(address) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function decimals() external view returns (uint8);
}

/// What the two SharePot vaults share (evm/VAULT-SPEC.md): roles and settings, members' requests priced at a later
/// official close (deposits, withdrawals, claims, booking), the pricing of a close with the virtual holder, the
/// USDC books (a ledger: tokens sent to the vault any other way are never counted), the desk-trade turnover cap
/// with the flow allowance, and the keeper's EIP-712 authorizations that the desk submits.
///
/// A request belongs to a "key": the perp day number for the StockVault, the session's cutoff time for the
/// StableVault (its pools share the NYSE calendar but not their day numbers). A close prices every open key up to
/// the close's own key at once, from the same pre-flow NAV.
abstract contract VaultBase {
    uint256 internal constant BPS = 10_000;
    uint256 internal constant MAX_OPEN = 4;
    uint256 internal constant MAX_PEXITS = 8;
    uint16 internal constant MAX_TRADE_BOUND_BPS = 1_000;
    uint16 internal constant MAX_EXPOSURE_SLACK_BPS = 2_000;
    uint16 internal constant MAX_TURNOVER_BPS = 20_000;
    uint8 internal constant MAX_DECIMALS = 18;
    /// How far a perp claim follows skipped days (as the perp's MAX_ROLL).
    uint256 internal constant MAX_ROLL = 64;

    // `configure` settings (and the ids in `ConfigChanged`); addresses are passed as uint256(uint160(a))
    uint8 internal constant SET_KEEPER = 0;
    uint8 internal constant SET_DESK = 1;
    uint8 internal constant SET_ADMIN_PROPOSED = 2;
    uint8 internal constant SET_ADMIN = 3; // event only: acceptAdmin
    uint8 internal constant SET_PAUSED = 4;
    uint8 internal constant SET_CAP_USD = 5;
    uint8 internal constant SET_TRADE_BOUND = 6;
    uint8 internal constant SET_EXPOSURE_SLACK = 7;
    uint8 internal constant SET_TURNOVER = 8;

    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    /// Requests of one key (perp day / session), then their pricing.
    struct Day {
        uint256 depUsdc;
        uint256 depStock;
        uint256 redShares;
        bool priced;
        /// The perp value of the close (StockVault; 0 for the StableVault, priced at one value per pool).
        uint256 value;
        uint256 depUsd;
        uint256 sharesOut;
        uint256 usdcOut;
        /// The pre-flow NAV for exits (down) and entries (up), the pre-flow share count, and the close's key.
        uint256 nav;
        uint256 navHi;
        uint256 totalShares;
        uint256 pricedAt;
    }

    /// One pending deposit and one pending withdrawal at a time (key 0 = none), booked lazily.
    struct Member {
        uint256 shares;
        uint256 depKey;
        uint256 depUsdc;
        uint256 depStock;
        uint256 redKey;
        uint256 redShares;
        uint256 owedUsdc;
    }

    /// An exit the vault queued in a perp pool, mirrored so that one claimed by someone else (the perp's claim is
    /// permissionless) is noticed and accounted for (`perpClaim`).
    struct PerpExit {
        uint256 day;
        uint256 red;
        uint32 redGen;
        bool exempt;
    }

    /// What the vault holds in a pool tier: booked + filled shares as tokens (rounded down / up), and the tokens of
    /// its entries no settlement has filled yet.
    struct Pos {
        uint256 tokLo;
        uint256 tokHi;
        uint256 unfilled;
    }

    struct CloseIn {
        uint256 key;
        uint256 value;
        uint256 aLo;
        uint256 aHi;
        uint256 lLo;
        uint256 lHi;
    }

    struct Sums {
        uint256 minted;
        uint256 burned;
        uint256 owedAdd;
        uint256 depUsd;
        uint256 depUsdc;
        uint256 depStock;
        uint256 n;
    }

    IERC20V public immutable usdc;
    uint8 public immutable usdcDecimals;
    /// 10^usdcDecimals: one USDC.
    uint256 internal immutable _oneUsdc;

    address public admin;
    address public pendingAdmin;
    address public keeper;
    address public desk;
    /// Refuses deposits only (withdrawals and claims always work).
    bool public paused;
    /// USDC raw units; 0 = no cap (MAX_USD applies anyway).
    uint256 public capUsd;
    uint16 public tradeBoundBps = 300;
    uint16 public exposureSlackBps = 500;
    uint16 public turnoverBps = 2_500;

    uint256 public totalShares;
    /// Shares waiting to be priced for exit (still inside totalShares).
    uint256 public queuedShares;
    /// Deposits not yet priced (every open key).
    uint256 public pendingUsdc;
    uint256 public pendingStock;
    /// Priced withdrawals not yet claimed: never spent by a trade.
    uint256 public owedUsdc;
    /// USDC the vault can explain (every movement through it, measured). Its books: min(ledger, balance).
    uint256 public usdcLedger;
    /// NAV after the last close, the key of that close, and the flow allowance left: at each close
    /// min(max(flowLeft + priced deposits − priced withdrawals, 0), NAV after the close), used by desk trades
    /// beyond the daily part.
    uint256 public lastNav;
    uint256 public lastPricedKey;
    uint256 public flowLeft;
    /// The turnover day (`_turnoverKey()` when counting started) and the USDC its counted desk trades took from
    /// the daily part.
    uint256 public turnoverKey;
    uint256 public turnoverUsed;

    uint256[] internal _open;
    mapping(uint256 => Day) internal _days;
    mapping(address => Member) internal _members;
    /// Keeper authorizations used or cancelled, by nonce (unordered nonces).
    mapping(uint256 => bool) public authUsed;
    uint256 private _entered = 1;

    event ConfigChanged(uint8 indexed setting, uint256 value);
    event Deposited(address indexed user, uint256 indexed key, uint256 usdc, uint256 stock);
    event WithdrawRequested(address indexed user, uint256 indexed key, uint256 shares);
    event Claimed(address indexed user, uint256 usdc);
    event MemberSynced(address indexed user, uint256 shares, uint256 owed);
    event DayPriced(
        uint256 indexed key, uint256 value, uint256 depUsd, uint256 sharesOut, uint256 redShares, uint256 usdcOut
    );
    event Closed(
        uint256 indexed closeKey,
        uint256 nav,
        uint256 navHi,
        uint256 totalSharesBefore,
        uint256 minted,
        uint256 burned,
        uint256 owedAdded,
        uint256 nDays
    );
    event ToppedUp(uint256 usdc);
    event AuthCancelled(uint256 indexed nonce);
    event Traded(address indexed pool, bool buyStock, uint256 paid, uint256 received);
    event PerpEntered(address indexed pool, uint256 indexed day, uint256 amount);
    event PerpExitRequested(address indexed pool, uint256 indexed day, uint256 shares);
    event PerpCancelled(address indexed pool, uint256 indexed day, uint256 refund);
    event PerpClaimed(address indexed pool, uint256 indexed day, uint256 tokens);

    modifier nonReentrant() {
        _lock();
        _;
        _entered = 1;
    }

    modifier onlyAdmin() {
        _onlyAdmin();
        _;
    }

    /// The keeper or the admin (the admin may do anything the keeper does).
    modifier onlyKeeper() {
        _onlyKeeper();
        _;
    }

    function _lock() internal {
        if (_entered != 1) revert Reentrancy();
        _entered = 2;
    }

    function _onlyAdmin() internal view {
        if (msg.sender != admin) revert NotAdmin();
    }

    function _onlyKeeper() internal view {
        if (msg.sender != keeper && msg.sender != admin) revert NotKeeper();
    }

    constructor(IERC20V usdc_, address admin_, address keeper_, address desk_) {
        if (address(usdc_).code.length == 0) revert BadConfig();
        if (admin_ == address(0) || keeper_ == address(0) || desk_ == address(0) || keeper_ == desk_) revert BadConfig();
        uint8 d = usdc_.decimals();
        if (d > MAX_DECIMALS) revert BadConfig();
        usdc = usdc_;
        usdcDecimals = d;
        _oneUsdc = 10 ** d;
        admin = admin_;
        keeper = keeper_;
        desk = desk_;
    }

    // ------------------------------------------------------------------------------------------------ hooks

    /// The key a member request made now belongs to (reverts NoDayScheduled).
    function _requestKey() internal virtual returns (uint256);

    /// Pulls a member's stock deposit and books it in the stock ledger (the StableVault refuses: StockIntoStable).
    function _pullStockDeposit(address from, uint256 amount) internal virtual returns (uint256 got);

    /// USDC value of `x` raw units of the vault's deposit stock at perp value `value` (0 for the StableVault).
    function _stockUsd(uint256 x, uint256 value, bool up) internal view virtual returns (uint256);

    /// The perp value deposits of stock are valued at for the $1 minimum and the cap (the pool's last close).
    function _depositValue() internal view virtual returns (uint256);

    /// The turnover day: changes once per perp day (settled or skipped).
    function _turnoverKey() internal view virtual returns (uint256);

    /// The vault's value now, for the turnover cap (books + perp positions at the last closes − owed − pending).
    function _navNow() internal view virtual returns (uint256);

    function _domainName() internal pure virtual returns (string memory);

    // --------------------------------------------------------------------------------------------- members

    /// Deposits USDC (and, StockVault only, stock) for pricing at the close of the current member window's key.
    function deposit(uint256 usdcAmount, uint256 stockAmount) external nonReentrant returns (uint256 key) {
        if (paused) revert Paused();
        if (usdcAmount == 0 && stockAmount == 0) revert Zero();
        uint256 gotStock = stockAmount == 0 ? 0 : _pullStockDeposit(msg.sender, stockAmount);
        uint256 gotUsdc = usdcAmount == 0 ? 0 : _pull(usdc, msg.sender, usdcAmount);
        key = _requestKey();
        Member storage m = _members[msg.sender];
        _book(m);
        if (m.depKey != 0 && m.depKey != key) revert PendingOtherDay();
        uint256 lv = _depositValue();
        uint256 val = gotUsdc + _stockUsd(gotStock, lv, false);
        if (val < _oneUsdc) revert TooSmall();
        uint256 total = lastNav + pendingUsdc + _stockUsd(pendingStock, lv, false) + val;
        if (total > VaultMath.MAX_USD || (capUsd != 0 && total > capUsd)) revert CapReached();
        _openKey(key);
        Day storage d = _days[key];
        d.depUsdc += gotUsdc;
        d.depStock += gotStock;
        pendingUsdc += gotUsdc;
        pendingStock += gotStock;
        usdcLedger += gotUsdc;
        m.depKey = key;
        m.depUsdc += gotUsdc;
        m.depStock += gotStock;
        emit Deposited(msg.sender, key, gotUsdc, gotStock);
    }

    /// Queues `shares` of the caller for pricing at the close of the current member window's key. Allowed while
    /// paused.
    function withdraw(uint256 shares) external nonReentrant returns (uint256 key) {
        if (shares == 0) revert Zero();
        key = _requestKey();
        Member storage m = _members[msg.sender];
        _book(m);
        if (m.shares < shares) revert InsufficientShares();
        if (m.redKey != 0 && m.redKey != key) revert PendingOtherDay();
        _openKey(key);
        m.shares -= shares;
        m.redKey = key;
        m.redShares += shares;
        _days[key].redShares += shares;
        queuedShares += shares;
        emit WithdrawRequested(msg.sender, key, shares);
    }

    /// Anyone: books `who`'s priced requests and pays everything `who` is owed, always to `who`. Refused (nothing
    /// paid) while the vault's USDC, net of pending deposits, does not cover it.
    function claim(address who) external nonReentrant returns (uint256 amt) {
        Member storage m = _members[who];
        _book(m);
        amt = m.owedUsdc;
        if (amt == 0) revert NothingToClaim();
        if (_usdcHeld() < pendingUsdc + amt) revert NotYetLiquid();
        m.owedUsdc = 0;
        owedUsdc -= amt;
        usdcLedger -= amt;
        _push(usdc, who, amt);
        emit Claimed(who, amt);
    }

    /// Anyone: books `who`'s priced requests (for clients). With nothing to book it changes nothing and emits
    /// nothing.
    function syncMember(address who) external nonReentrant {
        Member storage m = _members[who];
        (uint256 d0, uint256 r0) = (m.depKey, m.redKey);
        (uint256 sh, uint256 owed) = _book(m);
        if (m.depKey != d0 || m.redKey != r0) emit MemberSynced(who, sh, owed);
    }

    // ---------------------------------------------------------------------------------------------- admin

    /// Admin: tops the vault's USDC up from the admin's own balance, booked as the vault's own (the way out of
    /// `Insolvent`). USDC sent to the vault any other way is never counted.
    function topUp(uint256 amount) external nonReentrant onlyAdmin {
        uint256 got = _pull(usdc, msg.sender, amount);
        if (got == 0) revert Zero();
        usdcLedger += got;
        emit ToppedUp(got);
    }

    /// Admin: one setting at a time (ids as in `ConfigChanged`): 0 keeper, 1 desk (addresses as uint256, non-zero,
    /// keeper ≠ desk), 2 propose a new admin (it must `acceptAdmin`), 4 paused (0/1: refuses deposits only),
    /// 5 capUsd (USDC raw, 0 = none), 6 tradeBoundBps (≤ 1 000), 7 exposureSlackBps (≤ 2 000), 8 turnoverBps
    /// (≤ 20 000).
    function configure(uint8 setting, uint256 value) external onlyAdmin {
        if (setting <= SET_ADMIN_PROPOSED) {
            address a = address(uint160(value));
            if (a == address(0) || uint256(uint160(a)) != value) revert BadConfig();
            if (setting == SET_KEEPER) {
                if (a == desk) revert BadConfig();
                keeper = a;
            } else if (setting == SET_DESK) {
                if (a == keeper) revert BadConfig();
                desk = a;
            } else {
                pendingAdmin = a;
            }
        } else if (setting == SET_PAUSED) {
            if (value > 1) revert BadConfig();
            paused = value == 1;
        } else if (setting == SET_CAP_USD) {
            capUsd = value;
        } else if (setting == SET_TRADE_BOUND) {
            if (value > MAX_TRADE_BOUND_BPS) revert BadConfig();
            tradeBoundBps = uint16(value);
        } else if (setting == SET_EXPOSURE_SLACK) {
            if (value > MAX_EXPOSURE_SLACK_BPS) revert BadConfig();
            exposureSlackBps = uint16(value);
        } else if (setting == SET_TURNOVER) {
            if (value > MAX_TURNOVER_BPS) revert BadConfig();
            turnoverBps = uint16(value);
        } else {
            revert BadConfig();
        }
        emit ConfigChanged(setting, value);
    }

    /// The proposed admin takes over (two steps: a typo cannot lock the vault).
    function acceptAdmin() external {
        if (msg.sender != pendingAdmin) revert NotAdmin();
        admin = msg.sender;
        pendingAdmin = address(0);
        emit ConfigChanged(SET_ADMIN, uint256(uint160(msg.sender)));
    }

    /// The keeper (or the admin) burns an authorization it signed and no longer wants executed.
    function cancelAuth(uint256 nonce) external onlyKeeper {
        authUsed[nonce] = true;
        emit AuthCancelled(nonce);
    }

    // ---------------------------------------------------------------------------------------------- views

    function member(address who) external view returns (Member memory) {
        return _members[who];
    }

    function day(uint256 key) external view returns (Day memory) {
        return _days[key];
    }

    function openKeys() external view returns (uint256[] memory) {
        return _open;
    }

    /// USDC the vault's books explain: min(ledger, balance).
    function usdcHeld() external view returns (uint256) {
        return _usdcHeld();
    }

    /// USDC held net of what is owed and of pending deposits: the only USDC a trade may spend.
    function ownUsdc() external view returns (uint256) {
        return _ownUsdc();
    }

    /// The vault's value now: the turnover cap's base.
    function navNow() external view returns (uint256) {
        return _navNow();
    }

    /// What counted desk trades may still move now (USDC raw).
    function turnoverRoom() external view returns (uint256) {
        return _room(_turnoverKey(), _navNow());
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256(bytes(_domainName())), keccak256("1"), block.chainid, address(this))
        );
    }

    // ------------------------------------------------------------------------------------------- internals

    function _usdcHeld() internal view returns (uint256) {
        uint256 b = usdc.balanceOf(address(this));
        return usdcLedger < b ? usdcLedger : b;
    }

    function _ownUsdc() internal view returns (uint256) {
        uint256 h = _usdcHeld();
        uint256 l = owedUsdc + pendingUsdc;
        return h > l ? h - l : 0;
    }

    /// Books the member's pending deposit / withdrawal whose key is priced. Rounds down.
    function _book(Member storage m) internal returns (uint256 sh, uint256 owed) {
        uint256 dk = m.depKey;
        if (dk != 0) {
            Day storage d = _days[dk];
            if (d.priced) {
                uint256 mu = m.depUsdc + _stockUsd(m.depStock, d.value, false);
                sh = d.depUsd == 0 ? 0 : VaultMath.mulDiv(mu, d.sharesOut, d.depUsd);
                m.shares += sh;
                m.depKey = 0;
                m.depUsdc = 0;
                m.depStock = 0;
            }
        }
        uint256 rk = m.redKey;
        if (rk != 0) {
            Day storage d = _days[rk];
            if (d.priced) {
                owed = d.redShares == 0 ? 0 : VaultMath.mulDiv(m.redShares, d.usdcOut, d.redShares);
                m.owedUsdc += owed;
                m.redKey = 0;
                m.redShares = 0;
            }
        }
    }

    function _openKey(uint256 key) internal {
        if (_days[key].priced) revert DayAlreadyPriced();
        uint256 n = _open.length;
        for (uint256 i = 0; i < n; i++) {
            if (_open[i] == key) return;
        }
        if (n >= MAX_OPEN) revert TooManyOpenDays();
        _open.push(key);
    }

    /// At least one open key ≤ `key` (else NothingToClose): checked before a close reads anything else.
    function _requireDue(uint256 key) internal view {
        uint256 n = _open.length;
        for (uint256 i = 0; i < n; i++) {
            if (_open[i] <= key) return;
        }
        revert NothingToClose();
    }

    /// Prices every open key ≤ c.key at once from the same pre-flow NAV (assets/liabilities rounded both ways).
    function _close(CloseIn memory c) internal {
        uint256 ts = totalShares;
        (uint256 nav, uint256 navHi) = VaultMath.navOf(c.aLo, c.aHi, c.lLo, c.lHi, ts);
        Sums memory s;
        uint256 n = _open.length;
        uint256 i = 0;
        while (i < n) {
            uint256 k = _open[i];
            if (k > c.key) {
                i++;
                continue;
            }
            _priceDay(k, c, nav, navHi, ts, s);
            _open[i] = _open[n - 1];
            _open.pop();
            n--;
        }
        if (s.n == 0) revert NothingToClose();
        totalShares = ts + s.minted - s.burned;
        queuedShares -= s.burned;
        owedUsdc += s.owedAdd;
        pendingUsdc -= s.depUsdc;
        pendingStock -= s.depStock;
        uint256 after_ = nav + s.depUsd - s.owedAdd;
        lastNav = after_;
        lastPricedKey = c.key;
        // the flow allowance: net of this close's priced deposits and withdrawals (floored at 0), carried until
        // used, never above the NAV after this close (a deposit that leaves again leaves no allowance behind)
        uint256 net = flowLeft + s.depUsd;
        net = net > s.owedAdd ? net - s.owedAdd : 0;
        flowLeft = net < after_ ? net : after_;
        emit Closed(c.key, nav, navHi, ts, s.minted, s.burned, s.owedAdd, s.n);
    }

    function _priceDay(uint256 k, CloseIn memory c, uint256 nav, uint256 navHi, uint256 ts, Sums memory s) internal {
        Day storage d = _days[k];
        uint256 depUsd = d.depUsdc + _stockUsd(d.depStock, c.value, false);
        uint256 so = VaultMath.sharesFor(depUsd, ts, navHi, _oneUsdc);
        uint256 uo = VaultMath.usdcFor(d.redShares, ts, nav);
        d.priced = true;
        d.value = c.value;
        d.depUsd = depUsd;
        d.sharesOut = so;
        d.usdcOut = uo;
        d.nav = nav;
        d.navHi = navHi;
        d.totalShares = ts;
        d.pricedAt = c.key;
        s.minted += so;
        s.burned += d.redShares;
        s.owedAdd += uo;
        s.depUsd += depUsd;
        s.depUsdc += d.depUsdc;
        s.depStock += d.depStock;
        s.n += 1;
        emit DayPriced(k, c.value, depUsd, so, d.redShares, uo);
    }

    /// No open key that a close could price right now may be older than the perp day a keeper request goes into
    /// (its pricing would otherwise slip to that day's close because of the request).
    function _noEarlierOpen(uint256 curKey, bool priceableNow, uint256 closeKey) internal view {
        if (!priceableNow) return;
        uint256 n = _open.length;
        for (uint256 i = 0; i < n; i++) {
            uint256 k = _open[i];
            if (k < curKey && k <= closeKey) revert EarlierDayOpen();
        }
    }

    function _room(uint256 key, uint256 nav) internal view returns (uint256) {
        uint256 used = turnoverKey == key ? turnoverUsed : 0;
        uint256 dayPart = VaultMath.mulDiv(nav, turnoverBps, BPS);
        dayPart = dayPart > used ? dayPart - used : 0;
        return dayPart + flowLeft;
    }

    /// Counts `notional` USDC of a desk trade against the cap: the daily part first, then the flow allowance.
    function _useTurnover(uint256 nav, uint256 notional) internal {
        uint256 key = _turnoverKey();
        if (notional > _room(key, nav)) revert TurnoverCap();
        if (turnoverKey != key) {
            turnoverKey = key;
            turnoverUsed = 0;
        }
        uint256 dayLeft = VaultMath.mulDiv(nav, turnoverBps, BPS);
        dayLeft = dayLeft > turnoverUsed ? dayLeft - turnoverUsed : 0;
        uint256 fromDay = notional < dayLeft ? notional : dayLeft;
        turnoverUsed += fromDay;
        flowLeft -= notional - fromDay;
    }

    /// The part of a sale's USDC that counts against the cap: what only raises the USDC the vault is short of
    /// (owed + pending − held, before the sale) plus one stock unit's worth at the top of the bound is exempt.
    function _countedSale(uint256 got, uint256 usdcBefore, uint256 unitTol) internal view returns (uint256) {
        uint256 held = usdcLedger < usdcBefore ? usdcLedger : usdcBefore;
        uint256 need = owedUsdc + pendingUsdc;
        uint256 short_ = need > held ? need - held : 0;
        uint256 exempt = short_ == 0 ? 0 : short_ + unitTol;
        return got > exempt ? got - exempt : 0;
    }

    /// One raw stock unit's worth at the top of the price bound (rounded up), with `unitUsdUp` = usd(1, value, up).
    function _unitTolerance(uint256 unitUsdUp) internal view returns (uint256) {
        return VaultMath.mulDivUp(unitUsdUp, BPS + tradeBoundBps, BPS);
    }

    /// The desk (msg.sender) submits an action the keeper (or the admin) authorized with an EIP-712 signature over
    /// `structHash` (which includes `nonce` and `deadline`). Each nonce works once.
    function _useKeeperAuth(bytes32 structHash, uint256 nonce, uint256 deadline, bytes calldata sig) internal {
        if (msg.sender != desk) revert NotDesk();
        if (block.timestamp > deadline) revert AuthExpired();
        if (authUsed[nonce]) revert AuthUsed();
        address s = _recover(keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash)), sig);
        if (s == address(0) || (s != keeper && s != admin)) revert BadSignature();
        authUsed[nonce] = true;
    }

    /// ecrecover of a 65-byte (r, s, v) signature; address(0) for anything malformed or malleable.
    function _recover(bytes32 digest, bytes calldata sig) internal pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(sig.offset)
            s := calldataload(add(sig.offset, 32))
            v := byte(0, calldataload(add(sig.offset, 64)))
        }
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) return address(0);
        if (v != 27 && v != 28) return address(0);
        return ecrecover(digest, v, r, s);
    }

    // ------------------------------------------------------------------------------- reading a perp pool

    /// A no-argument uint getter of the pool (lastSettled, lastValue, skipRun, lastScheduled, openEpoch,
    /// userLeadSecs), read with one shared staticcall instead of a decoder per call site (contract size).
    function _get(SharePotPerp p, bytes4 sel) internal view returns (uint256 r) {
        assembly {
            mstore(0, sel)
            if iszero(staticcall(gas(), p, 0, 4, 0, 32)) {
                returndatacopy(0, 0, returndatasize())
                revert(0, returndatasize())
            }
            if lt(returndatasize(), 32) { revert(0, 0) }
            r := mload(0)
        }
    }

    function _lastSettled(SharePotPerp p) internal view returns (uint256) {
        return _get(p, p.lastSettled.selector);
    }

    function _lastValue(SharePotPerp p) internal view returns (uint256) {
        return _get(p, p.lastValue.selector);
    }

    function _skipRun(SharePotPerp p) internal view returns (uint256) {
        return _get(p, p.skipRun.selector);
    }

    function _cutoff(SharePotPerp p, uint256 d) internal view returns (uint256 c) {
        (uint64 c_,,,,,) = p.epochs(d);
        c = c_;
    }

    function _state(SharePotPerp p, uint256 d) internal view returns (SharePotPerp.EpochState st, uint256 rolledTo) {
        (, st,,,, rolledTo) = p.epochs(d);
    }

    /// The vault's own request of day `d` in tier `t`: (exit shares, their generation, fee-free bucket).
    function _req(SharePotPerp p, uint256 d, uint8 t) internal view returns (uint256 red, uint32 rg, bool ex) {
        (, red, rg, ex,) = p.requests(address(this), d, t);
    }

    /// The first day ≥ max(from, last processed + 1) whose cutoff − lead is still ahead, and its cutoff (0: none
    /// scheduled). Such a day is Scheduled: proposing and skipping need its cutoff to be past.
    function _firstOpen(SharePotPerp p, uint256 from, uint256 lead) internal view returns (uint256 d, uint256 c) {
        uint256 last = _get(p, p.lastScheduled.selector);
        d = from;
        uint256 ls1 = _lastSettled(p) + 1;
        if (d < ls1) d = ls1;
        while (d <= last) {
            uint256 cc = _cutoff(p, d);
            if (cc > block.timestamp + lead) return (d, cc);
            d++;
        }
    }

    /// The perp day a request made now goes into.
    function _perpCurrentDay(SharePotPerp p) internal view returns (uint256 d) {
        (d,) = _firstOpen(p, _get(p, p.openEpoch.selector), 0);
    }

    /// The vault's tokens in tier `t` at the current tier state (sharesOf counts filled entries, booked or not), and
    /// its entries for days no settlement has filled yet (day > lastSettled − skipRun).
    function _positionOf(SharePotPerp p, uint8 t) internal view returns (Pos memory r) {
        uint256 sh = p.sharesOf(address(this), t);
        SharePotPerp.Tier memory ti = p.tierInfo(t);
        if (sh != 0 && ti.shares != 0) {
            r.tokLo = VaultMath.mulDiv(sh, ti.held, ti.shares);
            r.tokHi = VaultMath.mulDivUp(sh, ti.held, ti.shares);
        }
        uint256 ls = _lastSettled(p);
        uint256 sr = _skipRun(p);
        uint256 filled = ls > sr ? ls - sr : 0;
        (uint256[] memory ds, uint256[] memory amts) = p.pendingEntries(address(this), t);
        for (uint256 i = 0; i < ds.length; i++) {
            if (ds[i] > filled) r.unfilled += amts[i];
        }
    }

    /// The settled day a request of `d` was filled on (following skipped days); NotSettled if not yet.
    function _filledOn(SharePotPerp p, uint256 d) internal view returns (uint256) {
        for (uint256 i = 0; i < MAX_ROLL; i++) {
            (SharePotPerp.EpochState st, uint256 rolledTo) = _state(p, d);
            if (st == SharePotPerp.EpochState.Settled) return d;
            if (st != SharePotPerp.EpochState.Skipped) revert NotSettled();
            d = rolledTo;
        }
        revert NotSettled();
    }

    /// Stock tokens the pool pays for exit `x` (its own formula, at the settled day that filled it).
    function _exitTokens(SharePotPerp p, uint8 t, PerpExit memory x) internal view returns (uint256) {
        SharePotPerp.Batch memory bt = p.batch(_filledOn(p, x.day), t, x.exempt ? 1 : 0);
        if (x.redGen == bt.gen && bt.redIn != 0) return x.red * bt.tokensOut / bt.redIn;
        return 0;
    }

    /// The record of the vault's exits equals the pool's (nobody claimed one behind its back).
    function _exitsInSync(SharePotPerp p, uint8 t, PerpExit[] storage xs) internal view {
        uint256 n = xs.length;
        for (uint256 i = 0; i < n; i++) {
            PerpExit storage x = xs[i];
            (uint256 red, uint32 rg, bool ex) = _req(p, x.day, t);
            if (red != x.red || rg != x.redGen || ex != x.exempt) revert ExitClaimedElsewhere();
        }
    }

    /// A close needs every exit claimed through the vault or resolved.
    function _requireNoExits(SharePotPerp p, uint8 t, PerpExit[] storage xs) internal view {
        uint256 n = xs.length;
        if (n == 0) return;
        for (uint256 i = 0; i < n; i++) {
            (uint256 red,,) = _req(p, xs[i].day, t);
            if (red == 0) revert ExitClaimedElsewhere();
        }
        revert ExitUnclaimed();
    }

    /// After a perp exit request for day `d`: the record of day d becomes a copy of the pool's.
    function _mirror(SharePotPerp p, uint8 t, PerpExit[] storage xs, uint256 d) internal {
        (uint256 red, uint32 rg, bool ex) = _req(p, d, t);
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

    function _findExit(PerpExit[] storage xs, uint256 d) internal view returns (uint256) {
        uint256 n = xs.length;
        for (uint256 i = 0; i < n; i++) {
            if (xs[i].day == d) return i;
        }
        revert UnknownExit();
    }

    function _removeExit(PerpExit[] storage xs, uint256 i) internal {
        xs[i] = xs[xs.length - 1];
        xs.pop();
    }

    /// Brings the vault's exit of day `d` home (`perpClaim`), returning (tokens, the ledger to add them to).
    /// Still in the pool: the vault claims it, and exactly its tokens (the pool's own formula) must arrive. Already
    /// claimed by someone else (the pool's claim is permissionless and pays the vault): its tokens must be in the
    /// vault beyond what `ledger` explains. Either way the record is dropped; a claim that returns without the
    /// exit's tokens is refused (ClaimMismatch / NotArrived).
    function _homeExit(SharePotPerp p, uint8 t, IERC20V s, PerpExit[] storage xs, uint256 d, uint256 ledger)
        internal
        returns (uint256 tokens, uint256 base)
    {
        uint256 i = _findExit(xs, d);
        PerpExit memory x = xs[i];
        tokens = _exitTokens(p, t, x);
        if (_stillInPool(p, t, x)) {
            _claimInto(p, t, s, d, tokens);
            base = ledger;
        } else {
            uint256 bal = s.balanceOf(address(this));
            base = ledger > bal ? bal : ledger;
            if (bal - base < tokens) revert NotArrived();
        }
        _removeExit(xs, i);
        emit PerpClaimed(address(p), d, tokens);
    }

    /// The exit is still in the pool, the same as recorded (false: someone claimed it; anything else is refused).
    function _stillInPool(SharePotPerp p, uint8 t, PerpExit memory x) internal view returns (bool) {
        (uint256 red, uint32 rg, bool ex) = _req(p, x.day, t);
        if (red == 0) return false;
        if (red != x.red || rg != x.redGen || ex != x.exempt) revert ExitClaimedElsewhere();
        return true;
    }

    /// The vault claims its exit of day `d`: exactly `tokens` must arrive (the pool's claim also returns without
    /// paying anything when it only books an entry).
    function _claimInto(SharePotPerp p, uint8 t, IERC20V s, uint256 d, uint256 tokens) internal {
        uint256 b = s.balanceOf(address(this));
        p.claim(address(this), d, t);
        if (s.balanceOf(address(this)) - b != tokens) revert ClaimMismatch();
    }

    /// Enters `amount` of the vault's stock `s` into tier `t` for the current perp day (exact approval, reset
    /// after). Returns the day and what left the vault (the caller books it).
    function _perpDeposit(SharePotPerp p, uint8 t, IERC20V s, uint256 amount) internal returns (uint256 d, uint256 sent) {
        _approve(s, address(p), amount);
        uint256 b = s.balanceOf(address(this));
        d = p.requestDeposit(t, amount);
        sent = b - s.balanceOf(address(this));
        _approve(s, address(p), 0);
        emit PerpEntered(address(p), d, sent);
    }

    /// Admin's emergency cancel of the vault's entry into tier `t` for the current perp day. Returns the day and
    /// the refund that arrived (the caller books it).
    function _perpCancel(SharePotPerp p, uint8 t, IERC20V s, uint256 amount) internal returns (uint256 d, uint256 got) {
        d = _perpCurrentDay(p);
        uint256 b = s.balanceOf(address(this));
        p.cancelDeposit(t, amount);
        got = s.balanceOf(address(this)) - b;
        emit PerpCancelled(address(p), d, got);
    }

    /// transferFrom `from` into the vault; returns what actually arrived.
    function _pull(IERC20V t, address from, uint256 amount) internal returns (uint256 got) {
        uint256 b = t.balanceOf(address(this));
        _call(address(t), abi.encodeCall(IERC20V.transferFrom, (from, address(this), amount)));
        got = t.balanceOf(address(this)) - b;
    }

    /// transfer out of the vault; returns what actually left it.
    function _push(IERC20V t, address to, uint256 amount) internal returns (uint256 sent) {
        uint256 b = t.balanceOf(address(this));
        _call(address(t), abi.encodeCall(IERC20V.transfer, (to, amount)));
        sent = b - t.balanceOf(address(this));
    }

    function _approve(IERC20V t, address spender, uint256 amount) internal {
        _call(address(t), abi.encodeCall(IERC20V.approve, (spender, amount)));
    }

    /// Tolerates tokens that return nothing; a returned false is a failure.
    function _call(address t, bytes memory data) internal {
        (bool ok, bytes memory ret) = t.call(data);
        if (!ok || (ret.length != 0 && (ret.length < 32 || !abi.decode(ret, (bool))))) revert TransferFailed();
    }
}

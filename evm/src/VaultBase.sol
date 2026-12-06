// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./VaultMath.sol";
import {SharePotPerp} from "./SharePotPerp.sol";
import "./VaultPools.sol";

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
/// StableVault (its pools share the NYSE calendar but not their day numbers). Open keys form a queue in increasing
/// order (a request never moves another key's close); a close prices the open keys up to the close's own key at
/// once (at most MAX_PRICE per call), from the same pre-flow NAV.
abstract contract VaultBase {
    uint256 internal constant BPS = 10_000;
    /// Open keys one close prices at most (gas); the rest are priced by the next call at the same close.
    uint256 internal constant MAX_PRICE = 32;
    uint16 internal constant MAX_TRADE_BOUND_BPS = 1_000;
    uint16 internal constant MAX_EXPOSURE_SLACK_BPS = 2_000;
    uint16 internal constant MAX_TURNOVER_BPS = 20_000;
    uint8 internal constant MAX_DECIMALS = 18;
    /// The turnover day starts again only at a settled close at least this long after the one it started at (a
    /// skip, or a burst of settlements, never refills the daily part).
    uint256 internal constant MIN_TURNOVER_GAP = 20 hours;
    /// The close guard's floor on the pool's dispute window and on the wait after a proposal (`minDisputeSecs`).
    uint32 internal constant MIN_DISPUTE_FLOOR = 1 hours;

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
    uint8 internal constant SET_MAX_MOVE = 9;
    uint8 internal constant SET_CLOSE_DELAY = 10;
    uint8 internal constant SET_MIN_DISPUTE = 11;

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
        /// USDC of this key's deposits paid back instead of priced (StableVault: deposits pending when a pool
        /// holding the vault's assets was removed; see `refundThrough`). Its members are owed their deposit.
        uint256 refunded;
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
        uint256 refund;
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
    /// Close guard: a close more than `maxMoveBps` from the value the vault last priced that pool at waits
    /// `closeDelaySecs` after its proposal (or the admin's `ackClose`); no close is priced while the pool's dispute
    /// window is below `minDisputeSecs`, nor sooner than that after its proposal.
    uint16 public maxMoveBps = 2_500;
    uint32 public closeDelaySecs = 24 hours;
    uint32 public minDisputeSecs = MIN_DISPUTE_FLOOR;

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
    /// Open keys ≤ this one pay their deposits back instead of pricing them (0: none; set by StableVault.removePool).
    uint256 public refundThrough;

    /// The queue of open keys: `_keys[_head..]`, strictly increasing.
    uint256[] internal _keys;
    uint256 internal _head;
    mapping(uint256 => Day) internal _days;
    mapping(address => Member) internal _members;
    mapping(address => Guard) internal _guards;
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
    /// A request for `requestedKey`, earlier than the latest open key (a lead or a pool list changed), joined `key`.
    event RequestJoined(uint256 indexed key, uint256 requestedKey);
    event CloseAcked(address indexed pool, uint256 indexed day, uint256 value);
    event CloseRejected(address indexed pool, uint256 indexed day, uint256 value);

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

    /// Before a deposit is taken: the StableVault refuses while a removed pool is being recovered; both record the
    /// guard's first reference values.
    function _beforeDeposit() internal virtual;

    function _domainName() internal pure virtual returns (string memory);

    // --------------------------------------------------------------------------------------------- members

    /// Deposits USDC (and, StockVault only, stock) for pricing at the close of the current member window's key.
    function deposit(uint256 usdcAmount, uint256 stockAmount) external nonReentrant returns (uint256 key) {
        if (paused) revert Paused();
        if (usdcAmount == 0 && stockAmount == 0) revert Zero();
        _beforeDeposit();
        uint256 gotStock = stockAmount == 0 ? 0 : _pullStockDeposit(msg.sender, stockAmount);
        uint256 gotUsdc = usdcAmount == 0 ? 0 : _pull(usdc, msg.sender, usdcAmount);
        key = _openKey(_requestKey());
        // a session whose deposits a pool's removal pays back takes no new one (only those made before are)
        if (key <= refundThrough) revert RecoveryPending();
        Member storage m = _members[msg.sender];
        _book(m);
        if (m.depKey != 0 && m.depKey != key) revert PendingOtherDay();
        uint256 lv = _depositValue();
        uint256 val = gotUsdc + _stockUsd(gotStock, lv, false);
        if (val < _oneUsdc) revert TooSmall();
        uint256 total = lastNav + pendingUsdc + _stockUsd(pendingStock, lv, false) + val;
        if (total > VaultMath.MAX_USD || (capUsd != 0 && total > capUsd)) revert CapReached();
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
        key = _openKey(_requestKey());
        Member storage m = _members[msg.sender];
        _book(m);
        if (m.shares < shares) revert InsufficientShares();
        if (m.redKey != 0 && m.redKey != key) revert PendingOtherDay();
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
    /// (≤ 20 000), 9 maxMoveBps (1 … 10 000), 10 closeDelaySecs (1 h … 7 days), 11 minDisputeSecs (1 h … 1 day).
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
        } else if (setting == SET_MAX_MOVE) {
            if (value == 0 || value > BPS) revert BadConfig();
            maxMoveBps = uint16(value);
        } else if (setting == SET_CLOSE_DELAY) {
            if (value < 1 hours || value > 7 days) revert BadConfig();
            closeDelaySecs = uint32(value);
        } else if (setting == SET_MIN_DISPUTE) {
            if (value < MIN_DISPUTE_FLOOR || value > 1 days) revert BadConfig();
            minDisputeSecs = uint32(value);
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

    /// The open keys, oldest first.
    function openKeys() external view returns (uint256[] memory ks) {
        uint256 h = _head;
        ks = new uint256[](_keys.length - h);
        for (uint256 i = 0; i < ks.length; i++) ks[i] = _keys[h + i];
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
                if (d.refunded != 0) {
                    owed = m.depUsdc;
                } else {
                    uint256 mu = m.depUsdc + _stockUsd(m.depStock, d.value, false);
                    sh = d.depUsd == 0 ? 0 : VaultMath.mulDiv(mu, d.sharesOut, d.depUsd);
                    m.shares += sh;
                }
                m.depKey = 0;
                m.depUsdc = 0;
                m.depStock = 0;
            }
        }
        uint256 rk = m.redKey;
        if (rk != 0) {
            Day storage d = _days[rk];
            if (d.priced) {
                owed += d.redShares == 0 ? 0 : VaultMath.mulDiv(m.redShares, d.usdcOut, d.redShares);
                m.redKey = 0;
                m.redShares = 0;
            }
        }
        m.owedUsdc += owed;
    }

    /// The key a request for `key` is recorded under: `key` itself (a new key at the end of the queue), or — if the
    /// latest open key is later (a lead or the pool list changed) — that one, priced at a later close. Never another
    /// key's close changes because of a request, and a request is never refused for the number of open keys.
    function _openKey(uint256 key) internal returns (uint256) {
        if (_days[key].priced) revert DayAlreadyPriced();
        uint256 n = _keys.length;
        if (n > _head) {
            uint256 last = _keys[n - 1];
            if (key == last) return key;
            if (key < last) {
                emit RequestJoined(last, key);
                return last;
            }
        }
        _keys.push(key);
        return key;
    }

    /// The oldest open key is priceable at the close of `key` (else NothingToClose): checked before a close reads
    /// anything else.
    function _requireDue(uint256 key) internal view {
        uint256 h = _head;
        if (h == _keys.length || _keys[h] > key) revert NothingToClose();
    }

    /// Prices the open keys ≤ c.key (at most MAX_PRICE) at once from the same pre-flow NAV (assets/liabilities
    /// rounded both ways).
    function _close(CloseIn memory c) internal {
        uint256 ts = totalShares;
        (uint256 nav, uint256 navHi) = VaultMath.navOf(c.aLo, c.aHi, c.lLo, c.lHi, ts);
        Sums memory s;
        uint256 n = _keys.length;
        uint256 h = _head;
        while (h < n && s.n < MAX_PRICE) {
            uint256 k = _keys[h];
            if (k > c.key) break;
            _priceDay(k, c, nav, navHi, ts, s);
            delete _keys[h];
            h++;
        }
        if (s.n == 0) revert NothingToClose();
        _head = h;
        totalShares = ts + s.minted - s.burned;
        queuedShares -= s.burned;
        owedUsdc += s.owedAdd + s.refund;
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
        uint256 depUsd;
        if (k <= refundThrough) {
            // pending when a pool holding the vault's assets was removed: paid back (StableVault: USDC only)
            d.refunded = d.depUsdc;
            s.refund += d.depUsdc;
        } else {
            depUsd = d.depUsdc + _stockUsd(d.depStock, c.value, false);
        }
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
        uint256 h = _head;
        if (h == _keys.length) return;
        uint256 k = _keys[h];
        if (k < curKey && k <= closeKey) revert EarlierDayOpen();
    }

    /// A new turnover day starts at a settled close at least MIN_TURNOVER_GAP after the one the current day started
    /// at (`key` = the cutoff of the pool's / pools' last settled day).
    function _freshDay(uint256 key) internal view returns (bool) {
        return key >= turnoverKey + MIN_TURNOVER_GAP;
    }

    function _room(uint256 key, uint256 nav) internal view returns (uint256) {
        uint256 used = _freshDay(key) ? 0 : turnoverUsed;
        uint256 dayPart = VaultMath.mulDiv(nav, turnoverBps, BPS);
        dayPart = dayPart > used ? dayPart - used : 0;
        return dayPart + flowLeft;
    }

    /// Counts `notional` USDC of a desk trade against the cap: the daily part first, then the flow allowance.
    function _useTurnover(uint256 nav, uint256 notional) internal {
        uint256 key = _turnoverKey();
        if (notional > _room(key, nav)) revert TurnoverCap();
        if (_freshDay(key)) {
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
        (c,,,,) = VaultPools.epoch(p, d);
    }

    function _state(SharePotPerp p, uint256 d) internal view returns (SharePotPerp.EpochState st, uint256 rolledTo) {
        uint8 s;
        (, s,,, rolledTo) = VaultPools.epoch(p, d);
        st = SharePotPerp.EpochState(s);
    }

    /// The vault's own request of day `d` in tier `t`: (exit shares, their generation, fee-free bucket).
    function _req(SharePotPerp p, uint256 d, uint8 t) internal view returns (uint256 red, uint32 rg, bool ex) {
        return VaultPools.request(p, d, t);
    }

    function _firstOpen(SharePotPerp p, uint256 from, uint256 lead) internal view returns (uint256 d, uint256 c) {
        return VaultPools.firstOpen(p, from, lead);
    }

    /// The perp day a request made now goes into.
    function _perpCurrentDay(SharePotPerp p) internal view returns (uint256) {
        return VaultPools.currentDay(p);
    }

    function _positionOf(SharePotPerp p, uint8 t) internal view returns (Pos memory r) {
        (r.tokLo, r.tokHi, r.unfilled) = VaultPools.position(p, t);
    }

    function _exitsInSync(SharePotPerp p, uint8 t, PerpExit[] storage xs) internal view {
        VaultPools.exitsInSync(p, t, xs);
    }

    function _requireNoExits(SharePotPerp p, uint8 t, PerpExit[] storage xs) internal view {
        VaultPools.requireNoExits(p, t, xs);
    }

    function _mirror(SharePotPerp p, uint8 t, PerpExit[] storage xs, uint256 d) internal {
        VaultPools.mirror(p, t, xs, d);
    }

    function _homeExit(SharePotPerp p, uint8 t, IERC20V s, PerpExit[] storage xs, uint256 d, uint256 ledger)
        internal
        returns (uint256 tokens, uint256 base)
    {
        return VaultPools.homeExit(p, t, address(s), xs, d, ledger);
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

    // ----------------------------------------------------------------------------------------- close guard

    /// Why the close of `p`'s settled day `d` may not be priced or traded at now (0: it may), with its value and until
    /// when (VaultPools.closeHold): 1 too soon after its proposal, 2 moved more than `maxMoveBps` from the reference
    /// (the newest trusted close before it), 3 rejected, 4 the pool's dispute window is below `minDisputeSecs`.
    function _closeHold(SharePotPerp p, uint256 d) internal view returns (uint8 why, uint256 v, uint256 until) {
        return VaultPools.closeHold(p, d, _guards[address(p)], maxMoveBps, closeDelaySecs, minDisputeSecs);
    }

    /// The value of `p`'s settled day `d`, if the guard lets it be used (else CloseHeld); the guard's stored
    /// reference follows the pool on the way.
    function _guarded(SharePotPerp p, uint256 d) internal returns (uint256 v) {
        uint8 why;
        uint256 until;
        (why, v, until) = VaultPools.guard(p, d, _guards[address(p)], maxMoveBps, closeDelaySecs, minDisputeSecs);
        if (why != 0) revert CloseHeld(address(p), why, v, until);
    }

    /// Anyone (the keeper each run): the guard's stored reference of `p` becomes its newest trusted close (an
    /// acknowledged one, or one at least `closeDelaySecs` old and not rejected), whatever the latest close's hold.
    function _syncGuard(SharePotPerp p) internal {
        uint256 d = _settledDay(p);
        if (d != 0) VaultPools.guard(p, d, _guards[address(p)], maxMoveBps, closeDelaySecs, minDisputeSecs);
    }

    /// The pool's last settled value for a desk trade: 0 before any close; refused while that close is held.
    function _tradeValue(SharePotPerp p) internal returns (uint256) {
        uint256 d = _settledDay(p);
        return d == 0 ? 0 : _guarded(p, d);
    }

    /// The admin accepts the pool's last settled close whatever its move or its dispute window (and lifts a
    /// rejection of it): it is priced and traded at, and it becomes the guard's reference.
    function _ackClose(SharePotPerp p) internal {
        _onlyAdmin();
        uint256 d = _lastSettledClose(p);
        Guard storage g = _guards[address(p)];
        uint256 v = _lastValue(p);
        g.acked = d;
        if (g.rejected == d) g.rejected = d - 1; // the days before it stay rejected (R3-1)
        if (g.refDay != d) (g.prevRef, g.prevRefDay) = (g.ref, g.refDay);
        g.ref = v;
        g.refDay = d;
        emit CloseAcked(address(p), d, v);
    }

    /// The admin or the pool's guardian (not of a close the admin acknowledged) refuses the pool's last settled
    /// close: nothing is priced or traded at it, and no day up to it becomes the guard's reference unless the admin
    /// acknowledges it; the vault waits for the next. The admin's rejection of a close it acknowledged withdraws the
    /// acknowledgement. A close that had already become the reference (a rejection more than a day late) gives the
    /// reference back to the one before it (fix review round 3, R3-2).
    function _rejectClose(SharePotPerp p) internal {
        uint256 d = _lastSettledClose(p);
        Guard storage g = _guards[address(p)];
        if (msg.sender != admin && (msg.sender != p.guardian() || msg.sender == address(0) || g.acked == d)) {
            revert NotGuardian();
        }
        g.rejected = d;
        if (g.acked == d) g.acked = 0;
        if (g.refDay == d && g.prevRef != 0) {
            (g.ref, g.refDay) = (g.prevRef, g.prevRefDay);
            emit VaultPools.GuardRef(address(p), g.refDay, g.ref);
        }
        emit CloseRejected(address(p), d, _lastValue(p));
    }

    /// The pool's last processed day, which must be a settlement (what a close prices at).
    function _lastSettledDay(SharePotPerp p) internal view returns (uint256 ls) {
        ls = _lastSettled(p);
        (SharePotPerp.EpochState st,) = _state(p, ls);
        if (ls == 0 || st != SharePotPerp.EpochState.Settled) revert NotLatestClose();
    }

    /// The pool's last settled day, skips after it or not (what trades use, and what the admin and the guardian act
    /// on); 0 before the first.
    function _settledDay(SharePotPerp p) internal view returns (uint256) {
        return _lastSettled(p) - _skipRun(p);
    }

    function _lastSettledClose(SharePotPerp p) internal view returns (uint256 d) {
        d = _settledDay(p);
        if (d == 0) revert NotLatestClose();
    }

    /// A first reference of the close guard where it has none: the pool's last settled value (a pool's first
    /// deposit or listing).
    function _captureRef(SharePotPerp p) internal {
        Guard storage g = _guards[address(p)];
        if (g.ref == 0) {
            g.ref = _lastValue(p);
            g.refDay = _settledDay(p);
        }
    }

    /// The keeper alone enters a pool at most once per perp day (each entry costs the pool's fee); the admin is not
    /// limited. Exits are not limited (withdrawals may need a second one).
    function _onceADay(SharePotPerp p, uint256 day_) internal {
        if (msg.sender == admin) return;
        Guard storage g = _guards[address(p)];
        if (g.enterDay == day_) revert OncePerDay();
        g.enterDay = day_;
    }

    /// The cutoff of the pool's last settled day (skips do not count): the turnover day's clock.
    function _settledCutoff(SharePotPerp p) internal view returns (uint256) {
        return _cutoff(p, _settledDay(p));
    }

    /// A SharePotPerp of version 2 or later (user lead, vault list).
    function _isV2(SharePotPerp p) internal view returns (bool) {
        return VaultPools.isV2(p);
    }

    function guard(address pool) external view returns (Guard memory) {
        return _guards[pool];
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

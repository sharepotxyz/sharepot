use anchor_lang::prelude::*;

pub const KIND_STABLE: u8 = 0;
pub const KIND_STOCK: u8 = 1;

pub const BPS: u128 = 10_000;
/// Vault days with unpriced requests at any time.
pub const MAX_OPEN: usize = 4;
/// Exits of the vault's perp position the vault keeps track of (the perp allows 8 unclaimed ones).
pub const MAX_PEXITS: usize = 8;
/// Shares minted per USDC raw unit while the vault has no shares.
pub const INITIAL_SHARES: u128 = 1_000_000;
pub const DEFAULT_TRADE_BOUND_BPS: u16 = 300;
pub const MAX_TRADE_BOUND_BPS: u16 = 1_000;
pub const DEFAULT_EXPOSURE_SLACK_BPS: u16 = 500;
pub const MAX_EXPOSURE_SLACK_BPS: u16 = 2_000;
pub const MAX_DECIMALS: u8 = 18;
/// Hard ceiling (USDC raw units, about $1e12 at 6 decimals) on last NAV + pending deposits + a new deposit,
/// whatever `cap_usd` says. With MAX_SHARES_PER_UNIT it keeps every share count and dollar sum inside u128.
pub const MAX_USD: u128 = 1_000_000_000_000_000_000; // 1e18
/// A close where the share price has fallen below 1/MAX_SHARES_PER_UNIT USDC raw units per share (a 1e12-fold fall
/// from INITIAL_SHARES) is refused as `Insolvent`, so share counts cannot inflate without bound.
pub const MAX_SHARES_PER_UNIT: u128 = 1_000_000_000_000_000_000; // 1e18
/// Virtual holder in every pricing (as ERC-4626's virtual shares/assets): entries get dep × (ts + VS) / (nav + VA)
/// shares, exits get red × (nav + VA) / (ts + VS) USDC. VS / VA = INITIAL_SHARES, so an empty vault prices as before.
/// It makes "the next depositor gets ~0 shares" cost about VS / VA = 1e6 times the deposit in value given to the
/// vault (donations into the token accounts do not count at all: NAV reads the ledgers), and it keeps at most
/// (share price / initial price − 1) raw USDC units of the members' NAV (dust that stays in the vault).
pub const VIRTUAL_SHARES: u128 = INITIAL_SHARES;
pub const VIRTUAL_USD: u128 = 1;
/// Desk trades (USDC side) of one perp day — between two settled/skipped perp days — may move at most the vault's
/// current value (its books + its perp position at the pool's last close) × turnover_bps / 10_000, plus what is left
/// of the flow allowance (the USD value of priced deposits, carried until used). Sales that only raise USDC the vault
/// owes are exempt.
pub const DEFAULT_TURNOVER_BPS: u16 = 2_500;
pub const MAX_TURNOVER_BPS: u16 = 20_000;

/// An exit the vault queued in its perp position, mirrored here so that an exit claimed by someone else (into a
/// token account of the Authority other than `stock_account`) is noticed and accounted for (see `resolve_exit`).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, Debug, PartialEq, Eq, InitSpace)]
pub struct PerpExit {
    pub day: u64,
    pub red: u128,
    pub red_gen: u32,
    pub exempt: bool,
}

#[account]
#[derive(InitSpace, Debug, Default)]
pub struct Vault {
    /// 0 = stable (USDC, fills the short side through the hedge tier), 1 = stock (USDC + stock, Long 2x tier).
    pub kind: u8,
    pub perp_pool: Pubkey,
    pub tier: u8,
    pub admin: Pubkey,
    pub keeper: Pubkey,
    pub desk: Pubkey,
    pub usdc_mint: Pubkey,
    /// == the perp pool's mint.
    pub stock_mint: Pubkey,
    pub usdc_account: Pubkey,
    pub stock_account: Pubkey,
    pub usdc_decimals: u8,
    pub stock_decimals: u8,
    pub auth_bump: u8,
    pub bump: u8,
    /// USD per whole stock token = perp Day.value / value_scale (SPY pools: 1e8).
    pub value_scale: u64,
    pub trade_bound_bps: u16,
    pub exposure_slack_bps: u16,
    /// Refuses deposits only.
    pub paused: bool,
    /// USDC raw units; 0 = no cap.
    pub cap_usd: u64,
    pub total_shares: u128,
    /// Shares waiting to be priced for exit (still inside total_shares).
    pub queued_shares: u128,
    /// Deposits not yet priced (all open days).
    pub pending_usdc: u64,
    pub pending_stock: u64,
    /// Priced withdrawals not yet claimed.
    pub owed_usdc: u64,
    /// Perp day numbers that have a VaultDay with unpriced requests (unordered, first n_open used).
    pub open_days: [u64; MAX_OPEN],
    pub n_open: u8,
    pub last_nav: u64,
    pub last_priced_day: u64,
    pub last_value: u64,
    /// Stock the vault can explain in `stock_account` (every movement through this program, measured). What the
    /// account holds above it arrived from outside (a perp claim made directly, a sweep, a donation).
    pub stock_ledger: u64,
    pub n_pexits: u8,
    pub pexits: [PerpExit; MAX_PEXITS],
    // ---- added 2026-12-03 (pre-launch audit) ----
    /// USDC in `usdc_account` the vault can explain (every movement through this program, measured). NAV, claims
    /// and trades read min(usdc_ledger, balance): USDC sent straight to the account is ignored (dust).
    pub usdc_ledger: u64,
    /// Turnover cap on desk trades: the daily part, bps of the vault's current value (≤ MAX_TURNOVER_BPS, default
    /// DEFAULT_TURNOVER_BPS).
    pub turnover_bps: u16,
    /// The perp day (`pool.last_settled` when counting started) that `turnover_used` belongs to.
    pub turnover_day: u64,
    /// USDC notional of the counted desk trades (trade, hedge_buy, desk_sell) taken from the daily part since
    /// `turnover_day` became the pool's last settled day.
    pub turnover_used: u64,
    /// Flow allowance left (USDC raw): at each close `min(max(flow_left + Σ dep_usd − Σ usdc_out, 0), NAV after the
    /// close)` (priced deposits add to it, priced withdrawals take it back); used by counted trades beyond the daily
    /// part. Carried across perp days (and skips) until used.
    pub flow_left: u64,
}

/// One per vault and perp day that received a request.
#[account]
#[derive(InitSpace, Debug, Default)]
pub struct VaultDay {
    pub vault: Pubkey,
    pub day: u64,
    pub dep_usdc: u64,
    pub dep_stock: u64,
    pub red_shares: u128,
    pub priced: bool,
    /// Perp Day.value of the close it was priced at.
    pub value: u64,
    /// dep_usdc + usd(dep_stock) at that value (rounded down).
    pub dep_usd: u128,
    pub shares_out: u128,
    pub usdc_out: u64,
    /// The pre-flow NAV used for exits (rounded down) and for entries (rounded up), and the pre-flow share count.
    pub nav: u128,
    pub nav_hi: u128,
    pub total_shares: u128,
    pub priced_at_day: u64,
    pub bump: u8,
}

/// One per vault and owner.
#[account]
#[derive(InitSpace, Debug, Default)]
pub struct Member {
    pub vault: Pubkey,
    pub owner: Pubkey,
    pub shares: u128,
    /// Pending deposit (dep_day == 0: none).
    pub dep_day: u64,
    pub dep_usdc: u64,
    pub dep_stock: u64,
    /// Pending withdrawal (red_day == 0: none).
    pub red_day: u64,
    pub red_shares: u128,
    pub owed_usdc: u64,
    pub bump: u8,
}

impl Vault {
    pub fn is_open(&self, d: u64) -> bool {
        self.open_days[..self.n_open as usize].contains(&d)
    }
}

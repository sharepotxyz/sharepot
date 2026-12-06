use anchor_lang::prelude::*;

pub const BPS: u128 = 10_000;
pub const MAX_FEE_BPS: u16 = 100; // 1 % ceiling on the entry/exit fee
pub const MAX_FUNDING_BPS: u16 = 100; // 1 % a day ceiling on the funding rate
pub const MAX_TIERS: usize = 5;
pub const MAX_C: u8 = 3;
/// Shares minted per raw token unit for the first deposit of a tier (or of a new generation).
pub const SHARE_SCALE: u128 = 10_000_000_000; // 1e10
/// A tier whose share value has fallen below a billionth of its starting value is treated as wiped out (its last
/// crumbs go to `dust`), so share counts cannot inflate without bound.
pub const WIPE_RATIO: u128 = SHARE_SCALE * 1_000_000_000; // 1e19
/// Days skipped in a row are kept below this (as on Base, where claims walked at most this many skipped days).
pub const MAX_ROLL: u64 = 64;
/// Entries (and, separately, exits) of one user in one tier still waiting to be booked / withdrawn.
pub const MAX_ENTRIES: usize = 8;
pub const MAX_EXITS: usize = 8;
/// Ceiling on the tokens the pool accounts for, in raw units (1e10 tokens at 8 decimals), and on a proposed value
/// (the close in any fixed point; SPY at 1e8 is about 7.5e10). Together with WIPE_RATIO they keep every quotient in
/// the settlement inside u128 (shares <= held x WIPE_RATIO <= 1e37; price/funding transfers <= 3e18 x 1e18), and
/// every product goes through a 256-bit mul_div.
pub const MAX_POOL: u128 = 1_000_000_000_000_000_000; // 1e18
pub const MAX_VALUE: u64 = 1_000_000_000_000_000_000; // 1e18
/// How far ahead a cutoff may be scheduled.
pub const MAX_AHEAD_SECS: i64 = 30 * 86_400;
/// Ceiling on `Pool.user_lead_secs`.
pub const MAX_USER_LEAD_SECS: i64 = 3_600;
/// Slots for privileged requesters (the SharePot vaults' Authorities).
pub const MAX_VAULTS: usize = 2;
/// Bytes appended to `Pool` on 2026-12-03 (user_lead_secs, vaults); `migrate_pool` grows older accounts by this.
pub const POOL_ADDED_SPACE: usize = 8 + 32 * MAX_VAULTS;

pub const DAY_NONE: u8 = 0;
pub const DAY_SCHEDULED: u8 = 1;
pub const DAY_PROPOSED: u8 = 2;
pub const DAY_SETTLED: u8 = 3;
pub const DAY_SKIPPED: u8 = 4;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, Debug, PartialEq, Eq, InitSpace)]
pub struct Tier {
    /// In-pool exposure multiple: holding the stock token is already +1x, a tier adds c x its holdings, long or short.
    pub c: u8,
    pub is_long: bool,
    /// Bumped when the tier is wiped out; shares of an older generation are worthless.
    pub gen: u32,
    /// Raw token units owned by the tier.
    pub held: u128,
    /// All current-generation shares, booked or not, including those queued for exit.
    pub shares: u128,
}

#[account]
#[derive(InitSpace, Debug, Default)]
pub struct Pool {
    pub id: u64,
    pub mint: Pubkey,
    pub vault: Pubkey,
    pub admin: Pubkey,
    pub operator: Pubkey,
    /// May only reject a proposal. Pubkey::default() = none (the admin can always reject).
    pub guardian: Pubkey,
    /// Pays no fee; collects every fee as hedge-tier shares (`fee_shares` until swept into its position).
    pub treasury: Pubkey,
    pub fee_bps: u16,
    pub funding_bps: u16,
    /// The operator may not propose a close more than this far from the last one; only the admin can.
    pub max_move_bps: u16,
    pub dispute_window_secs: i64,
    pub paused: bool,
    pub hedge_tier: u8,
    pub n_tiers: u8,
    pub tiers: [Tier; MAX_TIERS],
    pub last_scheduled: u64,
    /// Cutoff of the last scheduled day (0 before any).
    pub last_cutoff: i64,
    /// The last day settled or skipped; days are processed strictly in order.
    pub last_settled: u64,
    /// Token value at the last settled day; 0 until the first settlement.
    pub last_value: u64,
    /// First scheduled day whose cutoff may still be ahead (a hint for clients, advanced lazily).
    pub open_epoch: u64,
    /// Rounding remainders and crumbs of wiped tiers; they stay in the vault and back nobody.
    pub dust: u128,
    /// Tokens accepted by request_deposit and not yet withdrawn (bounded by MAX_POOL).
    pub pooled: u128,
    /// Days skipped in a row since the last settlement.
    pub skip_run: u64,
    /// Fee shares of the hedge tier not yet swept into the treasury's position, and their generation.
    pub fee_shares: u128,
    pub fee_gen: u32,
    pub bump: u8,
    pub vault_bump: u8,
    // ---- appended 2026-12-03 (older pools get them through `migrate_pool`; keep new fields at the end) ----
    /// Ordinary users' requests for a day (entries, cancels, exits) stop this long before its cutoff; the
    /// `vaults` may still request until the cutoff. 0 = until the cutoff for everyone.
    pub user_lead_secs: i64,
    /// Privileged requesters (the vaults' Authorities); Pubkey::default() = empty slot.
    pub vaults: [Pubkey; MAX_VAULTS],
}

/// Account size of a Pool, discriminator included, before and after the 2026-12-03 fields.
pub const POOL_LEN: usize = 8 + Pool::INIT_SPACE;
pub const POOL_V1_LEN: usize = POOL_LEN - POOL_ADDED_SPACE;

/// One per day, tier and bucket (0 = pays fees, 1 = fee-free: the treasury and the registered vaults).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, Debug, PartialEq, Eq, InitSpace)]
pub struct Batch {
    /// Gross tokens queued to enter.
    pub dep_in: u128,
    /// Shares minted for them at the close.
    pub shares_out: u128,
    /// Shares that exited at the close.
    pub red_in: u128,
    /// Tokens owed for them, after the fee.
    pub tokens_out: u128,
    /// The tier's generation when this batch was filled.
    pub gen: u32,
}

#[account]
#[derive(InitSpace, Debug, Default)]
pub struct Day {
    pub pool: Pubkey,
    pub day: u64,
    /// Requests strictly before this time belong to this day.
    pub cutoff: i64,
    /// Cutoff of the previous day (0 for day 1): a request at `now` belongs to the day with prev_cutoff <= now < cutoff.
    pub prev_cutoff: i64,
    pub state: u8,
    pub proposed_at: i64,
    /// Token value at the close (close x issuer multiplier, any fixed point; only ratios are used).
    pub value: u64,
    /// Hash of the price evidence the value came from.
    pub evidence: [u8; 32],
    /// A skipped day's requests were moved here.
    pub rolled_to: u64,
    /// For a settled day: the first day whose requests it filled (itself, or the first of the skipped days before it).
    /// A request of day d was filled by settled day s iff s.covers_from <= d <= s.day.
    pub covers_from: u64,
    /// Entry fees kept from entries taken back before this close.
    pub cancel_fee: u128,
    pub batches: [[Batch; 2]; MAX_TIERS],
    /// Shares queued to exit at this close, per tier and bucket, all of generation `red_gen[tier]`
    /// (a queue of an older generation is worthless and is replaced).
    pub red_queued: [[u128; 2]; MAX_TIERS],
    pub red_gen: [u32; MAX_TIERS],
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, Debug, PartialEq, Eq, InitSpace)]
pub struct Entry {
    pub day: u64,
    pub dep: u64,
    pub exempt: bool,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, Debug, PartialEq, Eq, InitSpace)]
pub struct Exit {
    pub day: u64,
    pub red: u128,
    pub red_gen: u32,
    pub exempt: bool,
}

/// One per user and tier.
#[account]
#[derive(InitSpace, Debug, Default)]
pub struct Position {
    pub pool: Pubkey,
    pub owner: Pubkey,
    pub tier: u8,
    /// Booked shares of generation `gen` (entries filled but not yet booked are in `entries`).
    pub shares: u128,
    pub gen: u32,
    pub n_entries: u8,
    pub entries: [Entry; MAX_ENTRIES],
    pub n_exits: u8,
    pub exits: [Exit; MAX_EXITS],
    pub bump: u8,
}

impl Day {
    /// Whether this settled day filled the requests queued for `d`.
    pub fn fills(&self, d: u64) -> bool {
        self.state == DAY_SETTLED && self.covers_from <= d && d <= self.day
    }
}

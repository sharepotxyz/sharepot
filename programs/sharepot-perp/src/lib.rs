//! SharePot Perp on Solana — a long/short pool on ONE tokenized stock (SPYx at launch) that is settled once a day
//! at the official close, paid in the stock token itself, and never liquidates anyone.
//!
//! * Everyone deposits the stock token. Holding it is already +1x, so a tier only adds an in-pool exposure of `c`
//!   times its holdings, long or short. Launch tiers: long 3x (c=2 long), long 2x (c=1 long), hedge (c=1 short,
//!   value locked), short 1x (c=2 short), short 2x (c=3 short).
//! * Each trading day the token value (close x issuer multiplier) is proposed, waits out a dispute window, and is
//!   settled against the previous settled value: the losing side moves tokens to the winning side, but only on the
//!   matched part (M = min(long exposure, short exposure)); each side's fill ratio is M / its exposure.
//! * A loser's loss is capped at what its tier holds: a tier can go to zero, never below, and nobody owes anything.
//! * Funding: the crowded side pays the thin side funding_bps x imbalance a day, on the matched part only.
//! * Entries and exits are requests filled at that day's close. An entry can be taken back until its cutoff (the
//!   entry fee is kept). A filled entry is the user's at once (booked on their next request, claim or `credit`); a
//!   filled exit waits until it is withdrawn with `claim`, always to the owner. A 0.1 % fee on entries and exits
//!   becomes hedge-tier shares of the treasury; the treasury and the registered vaults (`vaults`) pay no fee.
//! * Each tier is accounted as a pool with shares, so a settlement touches the tiers, never positions.
//! * All rounding is down; remainders stay in the vault (`dust`), so the pool never pays out more than it holds.
//! * User lead (2026-12-03): ordinary users' entries, cancels and exits for a day stop `user_lead_secs` before its
//!   cutoff (refused with UserWindowClosed, not moved to the next day); the pool's `vaults` (the SharePot vaults'
//!   Authorities) may request until the cutoff, so no user money moves while the vaults decide their entries.
//!   Pools created before that are grown in place by the admin's `migrate_pool`.
//!
//! The money logic lives in `engine` (tested natively, any clock) and follows evm/src/SharePotPerp.sol (Base).
//! Differences from the Solidity version, all forced by Solana's account model:
//! * Requests live in the user's Position account (at most 8 entries and 8 exits waiting) instead of a
//!   user x day x tier mapping; exits beyond 8 unclaimed ones are refused until one is claimed.
//! * A settled day records `covers_from` (the first of the skipped days it filled), so a request of day d is
//!   resolved by passing ONE settled day s with covers_from <= d <= s, instead of walking the skip chain.
//! * Filled entries are booked from the settled Day accounts the caller passes (remaining accounts); an entry
//!   whose day is not passed stays pending (still counted as the user's by clients).
//! * Fee shares wait in the pool (`fee_shares`) until the treasury's hedge position is next touched; if the
//!   treasury changes before that, the new treasury sweeps them.
//! * Each day is its own account, created by `schedule` (one per instruction) and carrying `prev_cutoff`, so the
//!   current day is checked without reading its neighbour.
//! * No reentrancy latch: a token CPI cannot call back here (a mint with an active transfer hook is refused).
//! * Bounds: MAX_POOL = 1e18 raw units and MAX_VALUE = 1e18 (u64 amounts); products go through a 256-bit mul_div.

use anchor_lang::prelude::*;
use anchor_spl::token_2022::spl_token_2022::{
    extension::{transfer_hook::TransferHook, BaseStateWithExtensions, StateWithExtensions},
    state::Mint as MintState,
};
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

pub mod engine;
pub mod math;
pub mod state;

use engine::Setting;
use state::*;

declare_id!("HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X");

#[program]
pub mod sharepot_perp {
    use super::*;

    pub fn init_pool(ctx: Context<InitPool>, args: InitArgs) -> Result<()> {
        let n = args.n_tiers as usize;
        require!(n <= MAX_TIERS, PerpError::BadConfig);
        let specs: Vec<engine::TierSpec> =
            (0..n).map(|i| engine::TierSpec { c: args.cs[i], is_long: args.longs[i] }).collect();
        engine::validate_config(args.fee_bps, args.funding_bps, &specs, args.hedge_tier)?;
        require!(args.operator != Pubkey::default() && args.treasury != Pubkey::default(), PerpError::BadConfig);
        require!(args.dispute_window_secs >= 0, PerpError::BadConfig);
        // A transfer hook would need extra accounts on every transfer (and could call back in): refused.
        {
            let info = ctx.accounts.mint.to_account_info();
            if *info.owner == anchor_spl::token_2022::ID {
                let data = info.try_borrow_data()?;
                let mint = StateWithExtensions::<MintState>::unpack(&data)?;
                if let Ok(hook) = mint.get_extension::<TransferHook>() {
                    require!(hook.program_id == Default::default(), PerpError::UnsupportedMint);
                }
            }
        }
        let p = &mut ctx.accounts.pool;
        p.id = args.id;
        p.mint = ctx.accounts.mint.key();
        p.vault = ctx.accounts.vault.key();
        p.admin = ctx.accounts.admin.key();
        p.operator = args.operator;
        p.guardian = args.guardian;
        p.treasury = args.treasury;
        p.fee_bps = args.fee_bps;
        p.funding_bps = args.funding_bps;
        p.max_move_bps = 5_000;
        p.dispute_window_secs = args.dispute_window_secs;
        p.paused = false;
        p.hedge_tier = args.hedge_tier;
        p.n_tiers = args.n_tiers;
        for (i, s) in specs.iter().enumerate() {
            p.tiers[i] = Tier { c: s.c, is_long: s.is_long, gen: 0, held: 0, shares: 0 };
        }
        p.open_epoch = 1;
        p.bump = ctx.bumps.pool;
        p.vault_bump = ctx.bumps.vault;
        emit!(PoolCreated { pool: p.key(), mint: p.mint, id: p.id });
        Ok(())
    }

    pub fn configure(ctx: Context<PoolSigner>, change: ConfigChange) -> Result<()> {
        let s = match change {
            ConfigChange::Operator(a) => Setting::Operator(a),
            ConfigChange::Guardian(a) => Setting::Guardian(a),
            ConfigChange::Treasury(a) => Setting::Treasury(a),
            ConfigChange::Rates { fee_bps, funding_bps } => Setting::Rates { fee_bps, funding_bps },
            ConfigChange::MaxMove(b) => Setting::MaxMove(b),
            ConfigChange::DisputeWindow(s) => Setting::DisputeWindow(s),
            ConfigChange::Paused(p) => Setting::Paused(p),
            ConfigChange::Admin(a) => Setting::Admin(a),
            ConfigChange::UserLead(s) => Setting::UserLead(s),
            ConfigChange::Vaults(v) => Setting::Vaults(v),
        };
        engine::configure(&mut ctx.accounts.pool, &ctx.accounts.signer.key(), s)?;
        emit!(ConfigChanged { pool: ctx.accounts.pool.key() });
        Ok(())
    }

    /// Admin: grows a Pool account created before `user_lead_secs` / `vaults` were appended to the current size
    /// (the admin pays the extra rent) with those fields zero (no user lead, no vaults). Refused (AlreadyMigrated)
    /// on a pool that already has the current size.
    pub fn migrate_pool(ctx: Context<MigratePool>) -> Result<()> {
        let ai = ctx.accounts.pool.to_account_info();
        require_keys_eq!(*ai.owner, crate::ID, PerpError::WrongPool);
        let old = {
            let data = ai.try_borrow_data()?;
            engine::read_v1_pool(&data)?
        };
        require_keys_eq!(old.admin, ctx.accounts.admin.key(), PerpError::NotAdmin);
        let need = Rent::get()?.minimum_balance(POOL_LEN);
        let have = ai.lamports();
        if need > have {
            anchor_lang::system_program::transfer(
                CpiContext::new(
                    ctx.accounts.system_program.key(),
                    anchor_lang::system_program::Transfer { from: ctx.accounts.admin.to_account_info(), to: ai.clone() },
                ),
                need - have,
            )?;
        }
        ai.resize(POOL_LEN)?;
        {
            let mut data = ai.try_borrow_mut_data()?;
            data[POOL_V1_LEN..].fill(0);
        }
        // the grown account reads back as the same pool with the new fields at their defaults
        let p = Pool::try_deserialize(&mut &ai.try_borrow_data()?[..])?;
        require!(p.admin == old.admin && p.user_lead_secs == 0 && p.vaults == [Pubkey::default(); MAX_VAULTS], PerpError::BadState);
        emit!(PoolMigrated { pool: ai.key(), from_len: POOL_V1_LEN as u32, to_len: POOL_LEN as u32 });
        Ok(())
    }

    /// Appends the next trading day with `cutoff` (operator or admin; the signer pays the day account's rent).
    pub fn schedule(ctx: Context<Schedule>, cutoff: i64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let key = ctx.accounts.pool.key();
        let bump = ctx.bumps.day;
        let d = engine::schedule(&mut ctx.accounts.pool, &ctx.accounts.signer.key(), key, &mut ctx.accounts.day, bump, cutoff, now)?;
        emit!(Scheduled { pool: key, day: d, cutoff });
        Ok(())
    }

    /// Admin: moves a scheduled day's cutoff. remaining_accounts[0] = the next day (writable) unless `day` is the last.
    pub fn reschedule(ctx: Context<DayAction>, cutoff: i64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let pool_key = ctx.accounts.pool.key();
        let mut next = match ctx.remaining_accounts.first() {
            Some(ai) => Some((ai, load_day(ai, &pool_key)?)),
            None => None,
        };
        engine::reschedule(
            &mut ctx.accounts.pool,
            &ctx.accounts.signer.key(),
            &mut ctx.accounts.day,
            next.as_mut().map(|(_, d)| d),
            cutoff,
            now,
        )?;
        if let Some((ai, d)) = next {
            store_day(ai, &d)?;
        }
        emit!(Rescheduled { pool: pool_key, day: ctx.accounts.day.day, cutoff });
        Ok(())
    }

    /// Queues `amount` tokens to enter `tier` at the close of `day` (which must be the current day).
    /// remaining_accounts: settled days that filled the user's earlier entries in this tier (they get booked).
    pub fn request_deposit(ctx: Context<RequestDeposit>, tier: u8, amount: u64) -> Result<()> {
        require!(amount != 0, PerpError::Zero);
        require!((tier as usize) < ctx.accounts.pool.n_tiers as usize, PerpError::BadTier);
        let now = Clock::get()?.unix_timestamp;
        let pool_key = ctx.accounts.pool.key();
        {
            let pos = &mut ctx.accounts.position;
            if pos.owner == Pubkey::default() {
                pos.pool = pool_key;
                pos.owner = ctx.accounts.user.key();
                pos.tier = tier;
                pos.gen = ctx.accounts.pool.tiers[tier as usize].gen;
                pos.bump = ctx.bumps.position;
            }
        }
        // the stake is what the vault actually received
        let before = ctx.accounts.vault.amount;
        token_interface::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.user_token.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.user.to_account_info(),
                },
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;
        ctx.accounts.vault.reload()?;
        let got = ctx.accounts.vault.amount.checked_sub(before).ok_or(PerpError::MathOverflow)?;
        let days = load_days(ctx.remaining_accounts, &pool_key)?;
        let refs: Vec<&Day> = days.iter().collect();
        let d = engine::request_deposit(&mut ctx.accounts.pool, &mut ctx.accounts.day, &mut ctx.accounts.position, &refs, got, now)?;
        emit!(DepositRequested { pool: pool_key, user: ctx.accounts.user.key(), day: d, tier, amount: got });
        Ok(())
    }

    /// Takes back `amount` (0 = all) of the caller's entry into `tier` waiting for the current day's close; the
    /// entry fee is kept. Allowed while paused.
    pub fn cancel_deposit(ctx: Context<CancelDeposit>, tier: u8, amount: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let pool_key = ctx.accounts.pool.key();
        let refund = engine::cancel_deposit(&mut ctx.accounts.pool, &mut ctx.accounts.day, &mut ctx.accounts.position, amount, now)?;
        if refund != 0 {
            pay(&ctx.accounts.pool, &ctx.accounts.vault, &ctx.accounts.mint, &ctx.accounts.user_token, &ctx.accounts.token_program, refund)?;
        }
        emit!(DepositCancelled { pool: pool_key, user: ctx.accounts.user.key(), day: ctx.accounts.day.day, tier, refund });
        Ok(())
    }

    /// Queues `shares` of `tier` to exit at the current day's close; withdrawn with `claim` once it settles.
    pub fn request_redeem(ctx: Context<RequestRedeem>, tier: u8, shares: u128) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let pool_key = ctx.accounts.pool.key();
        let days = load_days(ctx.remaining_accounts, &pool_key)?;
        let refs: Vec<&Day> = days.iter().collect();
        let d = engine::request_redeem(&mut ctx.accounts.pool, &mut ctx.accounts.day, &mut ctx.accounts.position, &refs, shares, now)?;
        emit!(RedeemRequested { pool: pool_key, user: ctx.accounts.user.key(), day: d, tier, shares });
        Ok(())
    }

    pub fn propose(ctx: Context<DayAction>, value: u64, evidence: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        engine::propose(&ctx.accounts.pool, &ctx.accounts.signer.key(), &mut ctx.accounts.day, value, evidence, now)?;
        emit!(Proposed { pool: ctx.accounts.pool.key(), day: ctx.accounts.day.day, value, evidence });
        Ok(())
    }

    pub fn reject(ctx: Context<DayAction>) -> Result<()> {
        engine::reject(&ctx.accounts.pool, &ctx.accounts.signer.key(), &mut ctx.accounts.day)?;
        emit!(Rejected { pool: ctx.accounts.pool.key(), day: ctx.accounts.day.day });
        Ok(())
    }

    pub fn skip(ctx: Context<Skip>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        engine::skip(&mut ctx.accounts.pool, &ctx.accounts.signer.key(), &mut ctx.accounts.day, &mut ctx.accounts.next, now)?;
        emit!(Skipped { pool: ctx.accounts.pool.key(), day: ctx.accounts.day.day, rolled_to: ctx.accounts.next.day });
        Ok(())
    }

    /// Anyone once the dispute window is over; the admin at once.
    pub fn settle(ctx: Context<DayAction>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let r = engine::settle(&mut ctx.accounts.pool, &ctx.accounts.signer.key(), &mut ctx.accounts.day, now)?;
        emit!(Settled {
            pool: ctx.accounts.pool.key(),
            day: ctx.accounts.day.day,
            value: r.value,
            prev_value: r.prev,
            long_exp: r.long_exp,
            short_exp: r.short_exp,
            moved: r.moved,
            funding: r.funding,
            fee: r.fee,
        });
        Ok(())
    }

    /// Withdraws the exit the position queued for `day_no` (filled at `settled_day`) to the owner's token account.
    /// Anyone may call it; also books filled entries (settled_day + remaining_accounts).
    pub fn claim(ctx: Context<Claim>, day_no: u64) -> Result<()> {
        let pool_key = ctx.accounts.pool.key();
        let days = load_days(ctx.remaining_accounts, &pool_key)?;
        let refs: Vec<&Day> = days.iter().collect();
        let (shares, tokens) =
            engine::claim(&mut ctx.accounts.pool, &mut ctx.accounts.position, &ctx.accounts.settled_day, &refs, day_no)?;
        if tokens != 0 {
            pay(&ctx.accounts.pool, &ctx.accounts.vault, &ctx.accounts.mint, &ctx.accounts.owner_token, &ctx.accounts.token_program, tokens)?;
        }
        emit!(Claimed { pool: pool_key, user: ctx.accounts.position.owner, day: day_no, tier: ctx.accounts.position.tier, shares, tokens });
        Ok(())
    }

    /// Books every filled entry of `owner`'s position in `tier` whose settled day is passed in remaining_accounts.
    /// Anyone (the payer funds the position account if it does not exist yet: this is how the treasury opens its
    /// hedge position to take in the fee shares waiting in the pool).
    pub fn credit(ctx: Context<Credit>, tier: u8) -> Result<()> {
        require!((tier as usize) < ctx.accounts.pool.n_tiers as usize, PerpError::BadTier);
        let pool_key = ctx.accounts.pool.key();
        {
            let pos = &mut ctx.accounts.position;
            if pos.owner == Pubkey::default() {
                pos.pool = pool_key;
                pos.owner = ctx.accounts.owner.key();
                pos.tier = tier;
                pos.gen = ctx.accounts.pool.tiers[tier as usize].gen;
                pos.bump = ctx.bumps.position;
            }
        }
        let days = load_days(ctx.remaining_accounts, &pool_key)?;
        let refs: Vec<&Day> = days.iter().collect();
        engine::book_entries(&mut ctx.accounts.pool, &mut ctx.accounts.position, &refs)?;
        Ok(())
    }
}

/// Reads a Day account passed in remaining_accounts: owned by this program, the Day discriminator, this pool.
fn load_day(ai: &AccountInfo, pool: &Pubkey) -> Result<Day> {
    require_keys_eq!(*ai.owner, crate::ID, PerpError::WrongPool);
    let data = ai.try_borrow_data()?;
    let d = Day::try_deserialize(&mut &data[..])?;
    require_keys_eq!(d.pool, *pool, PerpError::WrongPool);
    Ok(d)
}

fn store_day(ai: &AccountInfo, d: &Day) -> Result<()> {
    require!(ai.is_writable, PerpError::BadState);
    let mut data = ai.try_borrow_mut_data()?;
    let mut dst: &mut [u8] = &mut data;
    d.try_serialize(&mut dst)?;
    Ok(())
}

fn load_days(ais: &[AccountInfo], pool: &Pubkey) -> Result<Vec<Day>> {
    ais.iter().map(|ai| load_day(ai, pool)).collect()
}

/// Pays `amount` from the vault (signed by the pool PDA) to `to`.
fn pay<'info>(
    pool: &Account<'info, Pool>,
    vault: &InterfaceAccount<'info, TokenAccount>,
    mint: &InterfaceAccount<'info, Mint>,
    to: &InterfaceAccount<'info, TokenAccount>,
    token_program: &Interface<'info, TokenInterface>,
    amount: u64,
) -> Result<()> {
    let id = pool.id.to_le_bytes();
    let seeds: &[&[u8]] = &[b"pool", pool.mint.as_ref(), id.as_ref(), &[pool.bump]];
    token_interface::transfer_checked(
        CpiContext::new(
            token_program.key(),
            TransferChecked {
                from: vault.to_account_info(),
                mint: mint.to_account_info(),
                to: to.to_account_info(),
                authority: pool.to_account_info(),
            },
        )
        .with_signer(&[seeds]),
        amount,
        mint.decimals,
    )
}

// ---------------------------------------------------------------------------------------------------------- args

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct InitArgs {
    pub id: u64,
    pub operator: Pubkey,
    /// Pubkey::default() = no guardian.
    pub guardian: Pubkey,
    pub treasury: Pubkey,
    pub fee_bps: u16,
    pub funding_bps: u16,
    pub dispute_window_secs: i64,
    pub n_tiers: u8,
    pub cs: [u8; MAX_TIERS],
    pub longs: [bool; MAX_TIERS],
    pub hedge_tier: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub enum ConfigChange {
    Operator(Pubkey),
    Guardian(Pubkey),
    Treasury(Pubkey),
    Rates { fee_bps: u16, funding_bps: u16 },
    MaxMove(u16),
    DisputeWindow(i64),
    Paused(bool),
    Admin(Pubkey),
    /// Seconds before each cutoff at which ordinary users' requests stop (0..=3600).
    UserLead(i64),
    /// The privileged requesters (vault Authorities); Pubkey::default() = empty slot.
    Vaults([Pubkey; MAX_VAULTS]),
}

// ------------------------------------------------------------------------------------------------------ accounts

#[derive(Accounts)]
#[instruction(args: InitArgs)]
pub struct InitPool<'info> {
    #[account(init, payer = admin, space = 8 + Pool::INIT_SPACE,
        seeds = [b"pool", mint.key().as_ref(), args.id.to_le_bytes().as_ref()], bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(init, payer = admin, token::mint = mint, token::authority = pool, token::token_program = token_program,
        seeds = [b"vault", pool.key().as_ref()], bump)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mint::token_program = token_program)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub admin: Signer<'info>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct PoolSigner<'info> {
    #[account(mut, seeds = [b"pool", pool.mint.as_ref(), pool.id.to_le_bytes().as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    pub signer: Signer<'info>,
}

#[derive(Accounts)]
pub struct MigratePool<'info> {
    /// CHECK: an older, shorter Pool account: owner, discriminator, size and admin are checked in the handler.
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    #[account(mut)]
    pub admin: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Schedule<'info> {
    #[account(mut, seeds = [b"pool", pool.mint.as_ref(), pool.id.to_le_bytes().as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(init, payer = signer, space = 8 + Day::INIT_SPACE,
        seeds = [b"day", pool.key().as_ref(), (pool.last_scheduled + 1).to_le_bytes().as_ref()], bump)]
    pub day: Box<Account<'info, Day>>,
    #[account(mut)]
    pub signer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct DayAction<'info> {
    #[account(mut, seeds = [b"pool", pool.mint.as_ref(), pool.id.to_le_bytes().as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool @ PerpError::WrongPool)]
    pub day: Box<Account<'info, Day>>,
    pub signer: Signer<'info>,
}

#[derive(Accounts)]
pub struct Skip<'info> {
    #[account(mut, seeds = [b"pool", pool.mint.as_ref(), pool.id.to_le_bytes().as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool @ PerpError::WrongPool)]
    pub day: Box<Account<'info, Day>>,
    #[account(mut, has_one = pool @ PerpError::WrongPool)]
    pub next: Box<Account<'info, Day>>,
    pub signer: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(tier: u8)]
pub struct RequestDeposit<'info> {
    #[account(mut, seeds = [b"pool", pool.mint.as_ref(), pool.id.to_le_bytes().as_ref()], bump = pool.bump,
        has_one = vault, has_one = mint)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool @ PerpError::WrongPool)]
    pub day: Box<Account<'info, Day>>,
    #[account(init_if_needed, payer = user, space = 8 + Position::INIT_SPACE,
        seeds = [b"pos", pool.key().as_ref(), user.key().as_ref(), &[tier]], bump)]
    pub position: Box<Account<'info, Position>>,
    #[account(mut)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, token::mint = mint, token::authority = user, token::token_program = token_program)]
    pub user_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub user: Signer<'info>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(tier: u8)]
pub struct CancelDeposit<'info> {
    #[account(mut, seeds = [b"pool", pool.mint.as_ref(), pool.id.to_le_bytes().as_ref()], bump = pool.bump,
        has_one = vault, has_one = mint)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool @ PerpError::WrongPool)]
    pub day: Box<Account<'info, Day>>,
    #[account(mut, seeds = [b"pos", pool.key().as_ref(), user.key().as_ref(), &[tier]], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    #[account(mut)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, token::mint = mint, token::authority = user, token::token_program = token_program)]
    pub user_token: Box<InterfaceAccount<'info, TokenAccount>>,
    pub user: Signer<'info>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
#[instruction(tier: u8)]
pub struct RequestRedeem<'info> {
    #[account(mut, seeds = [b"pool", pool.mint.as_ref(), pool.id.to_le_bytes().as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, has_one = pool @ PerpError::WrongPool)]
    pub day: Box<Account<'info, Day>>,
    #[account(mut, seeds = [b"pos", pool.key().as_ref(), user.key().as_ref(), &[tier]], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    pub user: Signer<'info>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut, seeds = [b"pool", pool.mint.as_ref(), pool.id.to_le_bytes().as_ref()], bump = pool.bump,
        has_one = vault, has_one = mint)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(mut, seeds = [b"pos", pool.key().as_ref(), position.owner.as_ref(), &[position.tier]], bump = position.bump)]
    pub position: Box<Account<'info, Position>>,
    #[account(has_one = pool @ PerpError::WrongPool)]
    pub settled_day: Box<Account<'info, Day>>,
    #[account(mut)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    /// Always the position owner's account: anyone may trigger a claim, the tokens only go to the owner.
    #[account(mut, token::mint = mint, token::authority = position.owner, token::token_program = token_program)]
    pub owner_token: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
#[instruction(tier: u8)]
pub struct Credit<'info> {
    #[account(mut, seeds = [b"pool", pool.mint.as_ref(), pool.id.to_le_bytes().as_ref()], bump = pool.bump)]
    pub pool: Box<Account<'info, Pool>>,
    #[account(init_if_needed, payer = payer, space = 8 + Position::INIT_SPACE,
        seeds = [b"pos", pool.key().as_ref(), owner.key().as_ref(), &[tier]], bump)]
    pub position: Box<Account<'info, Position>>,
    /// CHECK: only the position owner's key (a seed); nothing is read from or paid to it here.
    pub owner: UncheckedAccount<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

// -------------------------------------------------------------------------------------------------------- events

#[event]
pub struct PoolCreated { pub pool: Pubkey, pub mint: Pubkey, pub id: u64 }
#[event]
pub struct ConfigChanged { pub pool: Pubkey }
#[event]
pub struct PoolMigrated { pub pool: Pubkey, pub from_len: u32, pub to_len: u32 }
#[event]
pub struct Scheduled { pub pool: Pubkey, pub day: u64, pub cutoff: i64 }
#[event]
pub struct Rescheduled { pub pool: Pubkey, pub day: u64, pub cutoff: i64 }
#[event]
pub struct DepositRequested { pub pool: Pubkey, pub user: Pubkey, pub day: u64, pub tier: u8, pub amount: u64 }
#[event]
pub struct DepositCancelled { pub pool: Pubkey, pub user: Pubkey, pub day: u64, pub tier: u8, pub refund: u64 }
#[event]
pub struct RedeemRequested { pub pool: Pubkey, pub user: Pubkey, pub day: u64, pub tier: u8, pub shares: u128 }
#[event]
pub struct Proposed { pub pool: Pubkey, pub day: u64, pub value: u64, pub evidence: [u8; 32] }
#[event]
pub struct Rejected { pub pool: Pubkey, pub day: u64 }
#[event]
pub struct Skipped { pub pool: Pubkey, pub day: u64, pub rolled_to: u64 }
#[event]
pub struct Settled {
    pub pool: Pubkey,
    pub day: u64,
    pub value: u64,
    pub prev_value: u64,
    pub long_exp: u128,
    pub short_exp: u128,
    pub moved: u128,
    pub funding: u128,
    pub fee: u128,
}
#[event]
pub struct TierWiped { pub pool: Pubkey, pub tier: u8, pub new_gen: u32 }
#[event]
pub struct Claimed { pub pool: Pubkey, pub user: Pubkey, pub day: u64, pub tier: u8, pub shares: u128, pub tokens: u64 }
#[event]
pub struct EntryBooked { pub pool: Pubkey, pub user: Pubkey, pub day: u64, pub tier: u8, pub shares: u128 }

#[error_code]
pub enum PerpError {
    #[msg("only the admin")] NotAdmin,
    #[msg("only the operator or the admin")] NotOperator,
    #[msg("only the guardian or the admin")] NotGuardian,
    #[msg("pool paused: no new requests")] IsPaused,
    #[msg("bad configuration")] BadConfig,
    #[msg("no such tier")] BadTier,
    #[msg("amount must be > 0")] Zero,
    #[msg("no trading day is scheduled ahead")] NoOpenDay,
    #[msg("wrong day account for this action")] WrongDay,
    #[msg("the next day account is required")] MissingDay,
    #[msg("bad cutoff")] BadCutoff,
    #[msg("days are processed in order")] OutOfOrder,
    #[msg("bad day state")] BadState,
    #[msg("before the cutoff")] TooEarly,
    #[msg("move beyond the operator's cap: only the admin may propose it")] MoveTooLarge,
    #[msg("dispute window still open")] InDisputeWindow,
    #[msg("not settled (or this settled day did not fill it)")] NotSettled,
    #[msg("nothing to claim")] NothingToClaim,
    #[msg("not enough shares")] InsufficientShares,
    #[msg("requests of one day must all be fee-paying or all fee-free (the treasury's or a vault's)")] BucketMismatch,
    #[msg("too many requests waiting: claim or wait for a close first")] TooManyPending,
    #[msg("pool full")] PoolFull,
    #[msg("value out of range")] ValueOutOfRange,
    #[msg("too late: the next day has closed")] TooLate,
    #[msg("too many days skipped in a row: propose this one")] TooManySkips,
    #[msg("nothing to cancel")] NothingToCancel,
    #[msg("arithmetic overflow")] MathOverflow,
    #[msg("token not supported: it has an active transfer hook")] UnsupportedMint,
    #[msg("account belongs to another pool or program")] WrongPool,
    #[msg("requests for this day are closed: the vaults are deciding their entries (try after the close)")] UserWindowClosed,
    #[msg("this pool already has the current layout")] AlreadyMigrated,
}

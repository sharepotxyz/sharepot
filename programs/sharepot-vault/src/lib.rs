//! SharePot Vaults on Solana — two vaults per perp pool that fill its thin side for depositors who want a fixed
//! exposure (see SPEC.md next to this file):
//!
//! * Stable vault (kind 0): USDC in, USDC out, 0x the stock while its hedge-tier position is matched; it buys the
//!   stock from a desk and enters the pool's hedge tier when longs are crowded.
//! * Stock vault (kind 1): USDC and/or the stock in, USDC out, ≤ 1x: half USDC, half stock, the stock half in the
//!   Long 2x tier when shorts are crowded.
//!
//! Members' deposits and withdrawals are requests priced together at the pool's next official close (`close_day`,
//! anyone), never intraday: a request belongs to the perp day whose member window [prev_cutoff − L, cutoff − L)
//! holds it, L = the pool's `user_lead_secs`, and is priced at a settled close at or after that day. A keeper
//! (off-chain) moves the vault's assets, but only between the vault's own USDC, its own stock, its own perp position
//! in its one tier (as a registered vault of the pool it may request until the perp cutoff) and the desk at a price
//! bounded around the last close. Nothing else can move them: members are paid only what their priced requests owe
//! them, only to their own USDC account.
//!
//! The pricing/booking math is in `engine` (tested natively). Every product goes through a 256-bit mul_div;
//! rounding never favours the person being paid (NAV rounded down for exits, up for entries).
//!
//! Additions to the spec'd design, each closing a hole found while building it (SPEC.md "Deviations"):
//! * The perp's `claim` is permissionless and pays any token account of the position owner, so the vault mirrors its
//!   perp exits (`pexits`) and keeps a `stock_ledger`; an exit claimed outside the vault blocks close_day and the
//!   keeper's perp actions until `sweep` (moves an Authority-owned stray account into the vault's) and
//!   `resolve_exit` (permissionless) account for it. `perp_claim` is the vault's own claim path.
//! * Claims never use pending deposits' USDC; a NAV below zero is Insolvent even with no shares outstanding.
//! * Only the perp pool's admin can create a pool's vaults.
//!
//! Pre-launch audit fixes (2026-12-03, SPEC.md "Deviations" 9-17):
//! * NAV, claims and trades read the vault's own books (`usdc_ledger`, `stock_ledger`), never raw balances: a gift
//!   into its token accounts is ignored dust. Pricing has a virtual holder (VIRTUAL_SHARES / VIRTUAL_USD) and a day
//!   whose deposits would get less than one share per USDC is refused (`ZeroShares`).
//! * Trades and perp entries use only the vault's own assets (never owed USDC or members' pending deposits); desk
//!   trades are capped per perp day (`turnover_bps`); the stable vault buys stock only straight into its hedge
//!   (`hedge_buy`); `perp_cancel` is the admin's (emergencies), not the keeper's; `perp_claim` drops an exit record
//!   only when the exit's tokens arrived; a skipped perp day does not block the keeper's next perp actions.
//!
//! Fix review (2026-12-03, Deviations 18-23): the turnover cap's base is the vault's value at trade time and the flow
//! allowance is carried until used; the stable vault's perp_exit needs the desk (or admin) too, and its loose stock
//! can be sold by the desk alone (`desk_sell`); sells are own stock only; a sale paying what is owed may round up
//! by one stock unit; only days close_day can price right now block the keeper's perp actions.

use anchor_lang::prelude::*;
use anchor_spl::token_2022::spl_token_2022::{
    extension::{transfer_hook::TransferHook, BaseStateWithExtensions, StateWithExtensions},
    state::Mint as MintState,
};
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};
use sharepot_perp::program::SharepotPerp;
use sharepot_perp::state::{Day, Pool, Position};

pub mod engine;
pub mod math;
pub mod state;

use engine::Setting;
use state::*;

declare_id!("6ijx8wEhvUx9DymkaWMe77DH9o4UjDpeQD2RWymL9MGd");

#[program]
pub mod sharepot_vault {
    use super::*;

    /// Perp pool admin: creates the pool's vault of `kind` with its two token accounts (owned by the Authority PDA).
    pub fn init_vault(ctx: Context<InitVault>, args: InitVaultArgs) -> Result<()> {
        refuse_hooked_mint(&ctx.accounts.usdc_mint.to_account_info())?;
        require_keys_neq!(ctx.accounts.usdc_mint.key(), ctx.accounts.stock_mint.key(), VaultError::BadConfig);
        let pool_key = ctx.accounts.perp_pool.key();
        let v = &mut ctx.accounts.vault;
        engine::init_vault(
            v,
            &ctx.accounts.perp_pool,
            pool_key,
            &ctx.accounts.admin.key(),
            engine::InitParams {
                kind: args.kind,
                tier: args.tier,
                value_scale: args.value_scale,
                keeper: args.keeper,
                desk: args.desk,
                usdc_decimals: ctx.accounts.usdc_mint.decimals,
                stock_decimals: ctx.accounts.stock_mint.decimals,
            },
        )?;
        v.usdc_mint = ctx.accounts.usdc_mint.key();
        v.usdc_account = ctx.accounts.usdc_account.key();
        v.stock_account = ctx.accounts.stock_account.key();
        v.auth_bump = ctx.bumps.authority;
        v.bump = ctx.bumps.vault;
        emit!(VaultCreated { vault: v.key(), perp_pool: pool_key, kind: v.kind, tier: v.tier, authority: ctx.accounts.authority.key() });
        Ok(())
    }

    pub fn configure(ctx: Context<VaultSigner>, change: VaultConfig) -> Result<()> {
        let s = match change {
            VaultConfig::Keeper(a) => Setting::Keeper(a),
            VaultConfig::Desk(a) => Setting::Desk(a),
            VaultConfig::Admin(a) => Setting::Admin(a),
            VaultConfig::Paused(p) => Setting::Paused(p),
            VaultConfig::CapUsd(c) => Setting::CapUsd(c),
            VaultConfig::TradeBound(b) => Setting::TradeBound(b),
            VaultConfig::ExposureSlack(b) => Setting::ExposureSlack(b),
            VaultConfig::Turnover(b) => Setting::Turnover(b),
        };
        engine::configure(&mut ctx.accounts.vault, &ctx.accounts.signer.key(), s)?;
        emit!(VaultConfigChanged { vault: ctx.accounts.vault.key(), change });
        Ok(())
    }

    /// Deposits USDC (and, stock vault only, stock) for pricing at the close of the current member window's day.
    /// remaining_accounts: priced VaultDays of the member's pending requests (they get booked first).
    pub fn deposit(mut ctx: Context<Deposit>, usdc_amount: u64, stock_amount: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(ctx.accounts.vault.kind == KIND_STOCK || stock_amount == 0, VaultError::StockIntoStable);
        require!(usdc_amount != 0 || stock_amount != 0, VaultError::Zero);
        let a = &mut ctx.accounts;
        let mut got_usdc = 0u64;
        if usdc_amount != 0 {
            let from = a.user_usdc.as_ref().ok_or_else(|| error!(VaultError::WrongAccount))?;
            let before = a.usdc_account.amount;
            xfer(from, &a.usdc_mint, &a.usdc_account, &a.user.to_account_info(), &a.usdc_token_program, usdc_amount, None)?;
            a.usdc_account.reload()?;
            got_usdc = a.usdc_account.amount.checked_sub(before).ok_or_else(|| error!(VaultError::MathOverflow))?;
        }
        let mut got_stock = 0u64;
        if stock_amount != 0 {
            let from = a.user_stock.as_ref().ok_or_else(|| error!(VaultError::WrongAccount))?;
            let before = a.stock_account.amount;
            xfer(from, &a.stock_mint, &a.stock_account, &a.user.to_account_info(), &a.stock_token_program, stock_amount, None)?;
            a.stock_account.reload()?;
            got_stock = a.stock_account.amount.checked_sub(before).ok_or_else(|| error!(VaultError::MathOverflow))?;
        }
        let vault_key = a.vault.key();
        init_member(&mut a.member, vault_key, a.user.key(), ctx.bumps.member);
        if a.vday.vault == Pubkey::default() {
            a.vday.bump = ctx.bumps.vday;
        }
        let days = load_vdays(ctx.remaining_accounts, &vault_key)?;
        let refs: Vec<&VaultDay> = days.iter().collect();
        let d = engine::deposit(&mut a.vault, vault_key, &mut a.member, &mut a.vday, &refs, &a.perp_pool, &a.day, got_usdc, got_stock, now)?;
        emit!(Deposited { vault: vault_key, user: a.user.key(), day: d, usdc: got_usdc, stock: got_stock });
        Ok(())
    }

    /// Queues `shares` for pricing at the close of the current member window's day. Allowed while paused.
    pub fn withdraw(mut ctx: Context<Withdraw>, shares: u128) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let a = &mut ctx.accounts;
        let vault_key = a.vault.key();
        if a.vday.vault == Pubkey::default() {
            a.vday.bump = ctx.bumps.vday;
        }
        let days = load_vdays(ctx.remaining_accounts, &vault_key)?;
        let refs: Vec<&VaultDay> = days.iter().collect();
        let d = engine::withdraw(&mut a.vault, vault_key, &mut a.member, &mut a.vday, &refs, &a.perp_pool, &a.day, shares, now)?;
        emit!(WithdrawRequested { vault: vault_key, user: a.user.key(), day: d, shares });
        Ok(())
    }

    /// Books priced requests and pays everything the member is owed, only to a USDC account of the member. Anyone
    /// may trigger it. Refused (nothing paid) while the vault's USDC, net of pending deposits, does not cover it.
    pub fn claim(mut ctx: Context<ClaimUsdc>) -> Result<()> {
        let a = &mut ctx.accounts;
        let vault_key = a.vault.key();
        let days = load_vdays(ctx.remaining_accounts, &vault_key)?;
        let refs: Vec<&VaultDay> = days.iter().collect();
        let amt = engine::claim(&mut a.vault, &mut a.member, &refs, a.usdc_account.amount)?;
        let seeds: &[&[u8]] = &[b"auth", vault_key.as_ref(), &[a.vault.auth_bump]];
        xfer(&a.usdc_account, &a.usdc_mint, &a.owner_usdc, &a.authority.to_account_info(), &a.usdc_token_program, amt, Some(seeds))?;
        emit!(Claimed { vault: vault_key, user: a.member.owner, usdc: amt });
        Ok(())
    }

    /// Books the member's priced requests (anyone; for clients). With nothing to book it changes nothing and emits
    /// nothing.
    pub fn sync_member(ctx: Context<SyncMember>) -> Result<()> {
        let vault_key = ctx.accounts.vault.key();
        let days = load_vdays(ctx.remaining_accounts, &vault_key)?;
        let refs: Vec<&VaultDay> = days.iter().collect();
        if let Some((shares, owed)) = engine::sync_member(&ctx.accounts.vault, &mut ctx.accounts.member, &refs)? {
            emit!(MemberSynced { vault: vault_key, user: ctx.accounts.member.owner, shares, owed });
        }
        Ok(())
    }

    /// Admin: tops the vault's USDC up from the admin's account (booked as the vault's own; the way out of
    /// `Insolvent`). USDC sent to the vault's account any other way is never counted.
    pub fn top_up(mut ctx: Context<TopUp>, amount: u64) -> Result<()> {
        let a = &mut ctx.accounts;
        engine::require_admin(&a.vault, &a.admin.key())?;
        let before = a.usdc_account.amount;
        xfer(&a.admin_usdc, &a.usdc_mint, &a.usdc_account, &a.admin.to_account_info(), &a.usdc_token_program, amount, None)?;
        a.usdc_account.reload()?;
        let got = a.usdc_account.amount.checked_sub(before).ok_or_else(|| error!(VaultError::MathOverflow))?;
        engine::top_up(&mut a.vault, &a.admin.key(), got)?;
        emit!(ToppedUp { vault: a.vault.key(), usdc: got });
        Ok(())
    }

    /// Anyone: prices every open vault day ≤ the latest settled perp day at its close.
    /// remaining_accounts: the VaultDay of every open day ≤ settled_day.day (writable), none missing.
    pub fn close_day<'info>(mut ctx: Context<'info, CloseDay<'info>>) -> Result<()> {
        let a = &mut ctx.accounts;
        let vault_key = a.vault.key();
        let pos = load_position(&a.position.to_account_info())?;
        let mut days = Vec::with_capacity(ctx.remaining_accounts.len());
        for ai in ctx.remaining_accounts.iter() {
            require!(ai.is_writable, VaultError::MissingVaultDay);
            days.push(load_vday(ai, &vault_key)?);
        }
        let mut refs: Vec<&mut VaultDay> = days.iter_mut().collect();
        let r = engine::close_day(
            &mut a.vault,
            vault_key,
            &a.perp_pool,
            &a.settled_day,
            pos.as_ref(),
            &a.authority.key(),
            a.usdc_account.amount,
            a.stock_account.amount,
            &mut refs,
        )?;
        for (ai, d) in ctx.remaining_accounts.iter().zip(days.iter()) {
            let mut data = ai.try_borrow_mut_data()?;
            let mut dst: &mut [u8] = &mut data;
            d.try_serialize(&mut dst)?;
            emit!(DayPriced {
                vault: vault_key,
                day: d.day,
                value: d.value,
                dep_usd: d.dep_usd,
                shares_out: d.shares_out,
                red_shares: d.red_shares,
                usdc_out: d.usdc_out,
            });
        }
        emit!(DayClosed {
            vault: vault_key,
            settled_day: r.day,
            value: r.value,
            nav: r.nav,
            nav_hi: r.nav_hi,
            total_shares_before: r.total_shares,
            minted: r.minted,
            burned: r.burned,
            owed_added: r.owed_added,
            days: r.days,
        });
        Ok(())
    }

    /// Keeper: enters `amount` of the vault's stock into its perp tier for the current perp day.
    /// remaining_accounts: passed to the perp (settled days that book the position's filled entries).
    pub fn perp_enter<'info>(mut ctx: Context<'info, PerpEnter<'info>>, amount: u64) -> Result<()> {
        let a = &mut ctx.accounts;
        engine::require_keeper(&a.vault, &a.keeper.key())?;
        engine::check_perp_action(&a.vault, &a.perp_pool, &a.day, &a.position, &a.authority.key())?;
        engine::enter_guard(&a.vault, &a.perp_pool, &a.position, a.usdc_account.amount, a.stock_account.amount, amount)?;
        let vault_key = a.vault.key();
        let tier = a.vault.tier;
        let seeds: &[&[u8]] = &[b"auth", vault_key.as_ref(), &[a.vault.auth_bump]];
        let before = a.stock_account.amount;
        sharepot_perp::cpi::request_deposit(
            CpiContext::new(
                a.perp_program.key(),
                sharepot_perp::cpi::accounts::RequestDeposit {
                    pool: a.perp_pool.to_account_info(),
                    day: a.day.to_account_info(),
                    position: a.position.to_account_info(),
                    vault: a.perp_vault.to_account_info(),
                    mint: a.stock_mint.to_account_info(),
                    user_token: a.stock_account.to_account_info(),
                    user: a.authority.to_account_info(),
                    token_program: a.stock_token_program.to_account_info(),
                    system_program: a.system_program.to_account_info(),
                },
            )
            .with_signer(&[seeds])
            .with_remaining_accounts(ctx.remaining_accounts.to_vec()),
            tier,
            amount,
        )?;
        a.stock_account.reload()?;
        let sent = before.saturating_sub(a.stock_account.amount);
        engine::ledger_out(&mut a.vault, sent)?;
        a.position.reload()?;
        engine::mirror_exits(&mut a.vault, &a.position);
        emit!(PerpEntered { vault: vault_key, day: a.day.day, amount: sent });
        Ok(())
    }

    /// Keeper: queues `shares` of the vault's perp position to exit at the current perp day's close. The stable
    /// vault's exit also needs the desk's signature (`desk`), unless the admin signs as the keeper.
    pub fn perp_exit<'info>(mut ctx: Context<'info, PerpExitCtx<'info>>, shares: u128) -> Result<()> {
        let a = &mut ctx.accounts;
        engine::require_keeper(&a.vault, &a.keeper.key())?;
        let desk = a.desk.as_ref().map(|d| d.key());
        engine::require_exit_cosigner(&a.vault, &a.keeper.key(), desk.as_ref())?;
        engine::check_perp_action(&a.vault, &a.perp_pool, &a.day, &a.position, &a.authority.key())?;
        let vault_key = a.vault.key();
        let tier = a.vault.tier;
        let seeds: &[&[u8]] = &[b"auth", vault_key.as_ref(), &[a.vault.auth_bump]];
        sharepot_perp::cpi::request_redeem(
            CpiContext::new(
                a.perp_program.key(),
                sharepot_perp::cpi::accounts::RequestRedeem {
                    pool: a.perp_pool.to_account_info(),
                    day: a.day.to_account_info(),
                    position: a.position.to_account_info(),
                    user: a.authority.to_account_info(),
                },
            )
            .with_signer(&[seeds])
            .with_remaining_accounts(ctx.remaining_accounts.to_vec()),
            tier,
            shares,
        )?;
        a.position.reload()?;
        engine::mirror_exits(&mut a.vault, &a.position);
        emit!(PerpExitRequested { vault: vault_key, day: a.day.day, shares });
        Ok(())
    }

    /// Admin only (emergencies; the keeper never needs it — each cancel keeps the perp's entry fee, so a keeper
    /// looping enter + cancel could bleed the vault): takes back `amount` (0 = all) of the vault's entry waiting for
    /// the current perp day's close; the refund (minus the perp's kept fee, if any) lands in the vault's stock account.
    pub fn perp_cancel(mut ctx: Context<PerpCancel>, amount: u64) -> Result<()> {
        let a = &mut ctx.accounts;
        engine::require_admin(&a.vault, &a.admin.key())?;
        engine::check_perp_action(&a.vault, &a.perp_pool, &a.day, &a.position, &a.authority.key())?;
        let vault_key = a.vault.key();
        let tier = a.vault.tier;
        let seeds: &[&[u8]] = &[b"auth", vault_key.as_ref(), &[a.vault.auth_bump]];
        let before = a.stock_account.amount;
        sharepot_perp::cpi::cancel_deposit(
            CpiContext::new(
                a.perp_program.key(),
                sharepot_perp::cpi::accounts::CancelDeposit {
                    pool: a.perp_pool.to_account_info(),
                    day: a.day.to_account_info(),
                    position: a.position.to_account_info(),
                    vault: a.perp_vault.to_account_info(),
                    mint: a.stock_mint.to_account_info(),
                    user_token: a.stock_account.to_account_info(),
                    user: a.authority.to_account_info(),
                    token_program: a.stock_token_program.to_account_info(),
                },
            )
            .with_signer(&[seeds]),
            tier,
            amount,
        )?;
        a.stock_account.reload()?;
        let got = a.stock_account.amount.saturating_sub(before);
        engine::ledger_in(&mut a.vault, got)?;
        a.position.reload()?;
        engine::mirror_exits(&mut a.vault, &a.position);
        emit!(PerpCancelled { vault: vault_key, day: a.day.day, refund: got });
        Ok(())
    }

    /// Anyone: withdraws the vault's perp exit queued for `day_no` (filled at `settled_day`) into the vault's stock
    /// account. The exit must still be in the position (else sweep + resolve_exit) and exactly its tokens must
    /// arrive. remaining_accounts: passed to the perp (settled days that book filled entries).
    pub fn perp_claim<'info>(mut ctx: Context<'info, PerpClaim<'info>>, day_no: u64) -> Result<()> {
        let a = &mut ctx.accounts;
        let vault_key = a.vault.key();
        engine::check_claim(&a.vault, &a.position, day_no)?;
        let before = a.stock_account.amount;
        sharepot_perp::cpi::claim(
            CpiContext::new(
                a.perp_program.key(),
                sharepot_perp::cpi::accounts::Claim {
                    pool: a.perp_pool.to_account_info(),
                    position: a.position.to_account_info(),
                    settled_day: a.settled_day.to_account_info(),
                    vault: a.perp_vault.to_account_info(),
                    mint: a.stock_mint.to_account_info(),
                    owner_token: a.stock_account.to_account_info(),
                    token_program: a.stock_token_program.to_account_info(),
                },
            )
            .with_remaining_accounts(ctx.remaining_accounts.to_vec()),
            day_no,
        )?;
        a.stock_account.reload()?;
        let got = a.stock_account.amount.saturating_sub(before);
        a.position.reload()?;
        engine::exit_claimed(&mut a.vault, &a.position, &a.settled_day, day_no, got)?;
        emit!(PerpClaimed { vault: vault_key, day: day_no, tokens: got });
        Ok(())
    }

    /// Anyone: accounts for the vault's exit of `day_no` that was claimed outside the vault, once its tokens are in
    /// the vault's stock account (claimed straight there, or moved there by `sweep`).
    pub fn resolve_exit(mut ctx: Context<ResolveExit>, day_no: u64) -> Result<()> {
        let a = &mut ctx.accounts;
        let tokens = engine::resolve_exit(&mut a.vault, &a.position, &a.settled_day, day_no, a.stock_account.amount)?;
        emit!(ExitResolved { vault: a.vault.key(), day: day_no, tokens });
        Ok(())
    }

    /// Anyone: moves the whole balance of another token account owned by the vault's Authority (USDC or stock) into
    /// the vault's own account of that mint.
    pub fn sweep(ctx: Context<Sweep>) -> Result<()> {
        let a = &ctx.accounts;
        let v = &a.vault;
        let mint = a.mint.key();
        let to_key = if mint == v.usdc_mint {
            v.usdc_account
        } else if mint == v.stock_mint {
            v.stock_account
        } else {
            return err!(VaultError::WrongAccount);
        };
        require_keys_eq!(a.to.key(), to_key, VaultError::WrongAccount);
        require_keys_neq!(a.from.key(), to_key, VaultError::WrongAccount);
        let amount = a.from.amount;
        require!(amount != 0, VaultError::Zero);
        let vault_key = v.key();
        let seeds: &[&[u8]] = &[b"auth", vault_key.as_ref(), &[v.auth_bump]];
        xfer(&a.from, &a.mint, &a.to, &a.authority.to_account_info(), &a.token_program, amount, Some(seeds))?;
        emit!(Swept { vault: vault_key, mint, from: a.from.key(), amount });
        Ok(())
    }

    /// Keeper and desk: swaps the vault's USDC for the desk's stock (`buy_stock`, stock vault only) or back, at a
    /// price within trade_bound_bps of the pool's last close, measured on what actually arrived. A buy spends only
    /// the vault's own USDC (not owed, not pending deposits); a sell only stock its books explain; every trade
    /// counts against the perp day's turnover cap.
    pub fn trade(mut ctx: Context<Trade>, buy_stock: bool, amount_in: u64, amount_out: u64) -> Result<()> {
        let a = &mut ctx.accounts;
        engine::require_keeper(&a.vault, &a.keeper.key())?;
        require!(a.perp_pool.last_value != 0, VaultError::NoPrice);
        require!(amount_in != 0 && amount_out != 0, VaultError::Zero);
        let vault_key = a.vault.key();
        let seeds: &[&[u8]] = &[b"auth", vault_key.as_ref(), &[a.vault.auth_bump]];
        let auth = a.authority.to_account_info();
        let desk = a.desk.to_account_info();
        let (u0, s0) = (a.usdc_account.amount, a.stock_account.amount);
        let pos = load_position(&a.position.to_account_info())?;
        let nav = engine::nav_now(&a.vault, &a.perp_pool, pos.as_ref(), &a.authority.key(), u0, s0)?;
        let of = || error!(VaultError::MathOverflow);
        if buy_stock {
            engine::check_trade_buy(&a.vault, u0, amount_in)?;
            xfer(&a.usdc_account, &a.usdc_mint, &a.desk_usdc, &auth, &a.usdc_token_program, amount_in, Some(seeds))?;
            xfer(&a.desk_stock, &a.stock_mint, &a.stock_account, &desk, &a.stock_token_program, amount_out, None)?;
            a.usdc_account.reload()?;
            a.stock_account.reload()?;
            let paid = u0.checked_sub(a.usdc_account.amount).ok_or_else(of)?;
            let got = a.stock_account.amount.checked_sub(s0).ok_or_else(of)?;
            engine::bought(&mut a.vault, &a.perp_pool, nav, paid, got)?;
            emit!(Traded { vault: vault_key, buy_stock, paid, received: got });
        } else {
            engine::check_sell(&a.vault, s0, amount_in)?;
            xfer(&a.stock_account, &a.stock_mint, &a.desk_stock, &auth, &a.stock_token_program, amount_in, Some(seeds))?;
            xfer(&a.desk_usdc, &a.usdc_mint, &a.usdc_account, &desk, &a.usdc_token_program, amount_out, None)?;
            a.usdc_account.reload()?;
            a.stock_account.reload()?;
            let sent = s0.checked_sub(a.stock_account.amount).ok_or_else(of)?;
            let got = a.usdc_account.amount.checked_sub(u0).ok_or_else(of)?;
            engine::sold(&mut a.vault, &a.perp_pool, nav, u0, sent, got)?;
            emit!(Traded { vault: vault_key, buy_stock, paid: sent, received: got });
        }
        Ok(())
    }

    /// Desk alone, stable vault only: buys `amount_in` of the vault's own (loose) stock for `amount_out` USDC, at no
    /// less than the pool's last close − trade_bound_bps, within the turnover cap (a sale that only raises what the
    /// vault owes is exempt, as in `trade`). The stable vault's loose stock is exposure it should not have: the desk
    /// can take it out even when the keeper does not.
    pub fn desk_sell(mut ctx: Context<DeskSell>, amount_in: u64, amount_out: u64) -> Result<()> {
        let a = &mut ctx.accounts;
        require!(a.perp_pool.last_value != 0, VaultError::NoPrice);
        require!(amount_in != 0 && amount_out != 0, VaultError::Zero);
        let vault_key = a.vault.key();
        let seeds: &[&[u8]] = &[b"auth", vault_key.as_ref(), &[a.vault.auth_bump]];
        let (u0, s0) = (a.usdc_account.amount, a.stock_account.amount);
        engine::check_desk_sell(&a.vault, s0, amount_in)?;
        let pos = load_position(&a.position.to_account_info())?;
        let nav = engine::nav_now(&a.vault, &a.perp_pool, pos.as_ref(), &a.authority.key(), u0, s0)?;
        let of = || error!(VaultError::MathOverflow);
        xfer(&a.stock_account, &a.stock_mint, &a.desk_stock, &a.authority.to_account_info(), &a.stock_token_program, amount_in, Some(seeds))?;
        xfer(&a.desk_usdc, &a.usdc_mint, &a.usdc_account, &a.desk.to_account_info(), &a.usdc_token_program, amount_out, None)?;
        a.usdc_account.reload()?;
        a.stock_account.reload()?;
        let sent = s0.checked_sub(a.stock_account.amount).ok_or_else(of)?;
        let got = a.usdc_account.amount.checked_sub(u0).ok_or_else(of)?;
        engine::sold(&mut a.vault, &a.perp_pool, nav, u0, sent, got)?;
        emit!(Traded { vault: vault_key, buy_stock: false, paid: sent, received: got });
        Ok(())
    }

    /// Keeper and desk, stable vault only: buys `stock_out` stock from the desk for `usdc_in` of the vault's own
    /// USDC (same price bound and turnover cap as `trade`) and, in the same instruction, enters exactly the stock
    /// that arrived into the hedge tier for the current perp day (same preconditions as `perp_enter`). The stable
    /// vault never holds bought stock outside its hedge. Emits `Traded` and `PerpEntered`.
    /// remaining_accounts: passed to the perp (settled days that book the position's filled entries).
    pub fn hedge_buy<'info>(mut ctx: Context<'info, HedgeBuy<'info>>, usdc_in: u64, stock_out: u64) -> Result<()> {
        let a = &mut ctx.accounts;
        engine::require_keeper(&a.vault, &a.keeper.key())?;
        require!(a.perp_pool.last_value != 0, VaultError::NoPrice);
        require!(usdc_in != 0 && stock_out != 0, VaultError::Zero);
        engine::check_perp_action(&a.vault, &a.perp_pool, &a.day, &a.position, &a.authority.key())?;
        let (u0, s0) = (a.usdc_account.amount, a.stock_account.amount);
        engine::check_hedge_buy(&a.vault, u0, usdc_in)?;
        let nav = engine::nav_now(&a.vault, &a.perp_pool, Some(&a.position), &a.authority.key(), u0, s0)?;
        let vault_key = a.vault.key();
        let tier = a.vault.tier;
        let seeds: &[&[u8]] = &[b"auth", vault_key.as_ref(), &[a.vault.auth_bump]];
        let of = || error!(VaultError::MathOverflow);
        xfer(&a.usdc_account, &a.usdc_mint, &a.desk_usdc, &a.authority.to_account_info(), &a.usdc_token_program, usdc_in, Some(seeds))?;
        xfer(&a.desk_stock, &a.stock_mint, &a.stock_account, &a.desk.to_account_info(), &a.stock_token_program, stock_out, None)?;
        a.usdc_account.reload()?;
        a.stock_account.reload()?;
        let paid = u0.checked_sub(a.usdc_account.amount).ok_or_else(of)?;
        let got = a.stock_account.amount.checked_sub(s0).ok_or_else(of)?;
        engine::bought(&mut a.vault, &a.perp_pool, nav, paid, got)?;
        let before = a.stock_account.amount;
        sharepot_perp::cpi::request_deposit(
            CpiContext::new(
                a.perp_program.key(),
                sharepot_perp::cpi::accounts::RequestDeposit {
                    pool: a.perp_pool.to_account_info(),
                    day: a.day.to_account_info(),
                    position: a.position.to_account_info(),
                    vault: a.perp_vault.to_account_info(),
                    mint: a.stock_mint.to_account_info(),
                    user_token: a.stock_account.to_account_info(),
                    user: a.authority.to_account_info(),
                    token_program: a.stock_token_program.to_account_info(),
                    system_program: a.system_program.to_account_info(),
                },
            )
            .with_signer(&[seeds])
            .with_remaining_accounts(ctx.remaining_accounts.to_vec()),
            tier,
            got,
        )?;
        a.stock_account.reload()?;
        let sent = before.checked_sub(a.stock_account.amount).ok_or_else(of)?;
        engine::ledger_out(&mut a.vault, sent)?;
        a.position.reload()?;
        engine::mirror_exits(&mut a.vault, &a.position);
        emit!(Traded { vault: vault_key, buy_stock: true, paid, received: got });
        emit!(PerpEntered { vault: vault_key, day: a.day.day, amount: sent });
        Ok(())
    }
}

// ------------------------------------------------------------------------------------------------------ helpers

/// A token account holding a mint with an active transfer hook would need extra accounts (and could call back in).
fn refuse_hooked_mint(info: &AccountInfo) -> Result<()> {
    if *info.owner == anchor_spl::token_2022::ID {
        let data = info.try_borrow_data()?;
        let mint = StateWithExtensions::<MintState>::unpack(&data)?;
        if let Ok(hook) = mint.get_extension::<TransferHook>() {
            require!(hook.program_id == Default::default(), VaultError::UnsupportedMint);
        }
    }
    Ok(())
}

fn init_member(m: &mut Member, vault: Pubkey, owner: Pubkey, bump: u8) {
    if m.owner == Pubkey::default() {
        m.vault = vault;
        m.owner = owner;
        m.bump = bump;
    }
}

/// A VaultDay of this vault passed in remaining_accounts: owned by this program, the VaultDay discriminator.
fn load_vday(ai: &AccountInfo, vault: &Pubkey) -> Result<VaultDay> {
    require_keys_eq!(*ai.owner, crate::ID, VaultError::WrongAccount);
    let data = ai.try_borrow_data()?;
    let d = VaultDay::try_deserialize(&mut &data[..])?;
    require_keys_eq!(d.vault, *vault, VaultError::WrongAccount);
    Ok(d)
}

fn load_vdays(ais: &[AccountInfo], vault: &Pubkey) -> Result<Vec<VaultDay>> {
    ais.iter().map(|ai| load_vday(ai, vault)).collect()
}

/// The vault's perp position (its address is checked by the accounts struct): None if never created.
fn load_position(ai: &AccountInfo) -> Result<Option<Position>> {
    if ai.data_is_empty() {
        return Ok(None);
    }
    require_keys_eq!(*ai.owner, sharepot_perp::ID, VaultError::WrongAccount);
    let data = ai.try_borrow_data()?;
    Ok(Some(Position::try_deserialize(&mut &data[..])?))
}

/// transfer_checked of `amount` from `from` to `to`, signed by `authority` (with the Authority's seeds if given).
fn xfer<'info>(
    from: &InterfaceAccount<'info, TokenAccount>,
    mint: &InterfaceAccount<'info, Mint>,
    to: &InterfaceAccount<'info, TokenAccount>,
    authority: &AccountInfo<'info>,
    token_program: &Interface<'info, TokenInterface>,
    amount: u64,
    seeds: Option<&[&[u8]]>,
) -> Result<()> {
    let accounts = TransferChecked {
        from: from.to_account_info(),
        mint: mint.to_account_info(),
        to: to.to_account_info(),
        authority: authority.clone(),
    };
    let cpi = CpiContext::new(token_program.key(), accounts);
    match seeds {
        Some(s) => token_interface::transfer_checked(cpi.with_signer(&[s]), amount, mint.decimals),
        None => token_interface::transfer_checked(cpi, amount, mint.decimals),
    }
}

// --------------------------------------------------------------------------------------------------------- args

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct InitVaultArgs {
    /// 0 = stable, 1 = stock.
    pub kind: u8,
    pub tier: u8,
    pub value_scale: u64,
    pub keeper: Pubkey,
    pub desk: Pubkey,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub enum VaultConfig {
    Keeper(Pubkey),
    Desk(Pubkey),
    Admin(Pubkey),
    Paused(bool),
    CapUsd(u64),
    TradeBound(u16),
    ExposureSlack(u16),
    /// Desk-trade turnover cap per perp day, bps of the vault's value at trade time (0..=MAX_TURNOVER_BPS = 20_000).
    Turnover(u16),
}

// ----------------------------------------------------------------------------------------------------- accounts

#[derive(Accounts)]
#[instruction(args: InitVaultArgs)]
pub struct InitVault<'info> {
    #[account(init, payer = admin, space = 8 + Vault::INIT_SPACE,
        seeds = [b"vault", perp_pool.key().as_ref(), &[args.kind]], bump)]
    pub vault: Box<Account<'info, Vault>>,
    /// CHECK: the vault's Authority PDA (no data); owns both token accounts and the perp position.
    #[account(seeds = [b"auth", vault.key().as_ref()], bump)]
    pub authority: UncheckedAccount<'info>,
    pub perp_pool: Box<Account<'info, Pool>>,
    #[account(mint::token_program = usdc_token_program)]
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(address = perp_pool.mint @ VaultError::BadConfig, mint::token_program = stock_token_program)]
    pub stock_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(init, payer = admin, token::mint = usdc_mint, token::authority = authority,
        token::token_program = usdc_token_program, seeds = [b"usdc", vault.key().as_ref()], bump)]
    pub usdc_account: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(init, payer = admin, token::mint = stock_mint, token::authority = authority,
        token::token_program = stock_token_program, seeds = [b"stock", vault.key().as_ref()], bump)]
    pub stock_account: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub admin: Signer<'info>,
    pub usdc_token_program: Interface<'info, TokenInterface>,
    pub stock_token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct VaultSigner<'info> {
    #[account(mut, seeds = [b"vault", vault.perp_pool.as_ref(), &[vault.kind]], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    pub signer: Signer<'info>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut, seeds = [b"vault", vault.perp_pool.as_ref(), &[vault.kind]], bump = vault.bump,
        has_one = perp_pool @ VaultError::WrongPool, has_one = usdc_mint @ VaultError::WrongAccount,
        has_one = stock_mint @ VaultError::WrongAccount, has_one = usdc_account @ VaultError::WrongAccount,
        has_one = stock_account @ VaultError::WrongAccount)]
    pub vault: Box<Account<'info, Vault>>,
    pub perp_pool: Box<Account<'info, Pool>>,
    /// The perp day of the current member window (checked by the engine).
    pub day: Box<Account<'info, Day>>,
    #[account(init_if_needed, payer = user, space = 8 + VaultDay::INIT_SPACE,
        seeds = [b"vday", vault.key().as_ref(), day.day.to_le_bytes().as_ref()], bump)]
    pub vday: Box<Account<'info, VaultDay>>,
    #[account(init_if_needed, payer = user, space = 8 + Member::INIT_SPACE,
        seeds = [b"member", vault.key().as_ref(), user.key().as_ref()], bump)]
    pub member: Box<Account<'info, Member>>,
    #[account(mint::token_program = usdc_token_program)]
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mint::token_program = stock_token_program)]
    pub stock_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub usdc_account: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub stock_account: Box<InterfaceAccount<'info, TokenAccount>>,
    /// Required when depositing USDC.
    #[account(mut, token::mint = usdc_mint, token::authority = user, token::token_program = usdc_token_program)]
    pub user_usdc: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    /// Required when depositing stock.
    #[account(mut, token::mint = stock_mint, token::authority = user, token::token_program = stock_token_program)]
    pub user_stock: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    #[account(mut)]
    pub user: Signer<'info>,
    pub usdc_token_program: Interface<'info, TokenInterface>,
    pub stock_token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    #[account(mut, seeds = [b"vault", vault.perp_pool.as_ref(), &[vault.kind]], bump = vault.bump,
        has_one = perp_pool @ VaultError::WrongPool)]
    pub vault: Box<Account<'info, Vault>>,
    pub perp_pool: Box<Account<'info, Pool>>,
    pub day: Box<Account<'info, Day>>,
    #[account(init_if_needed, payer = user, space = 8 + VaultDay::INIT_SPACE,
        seeds = [b"vday", vault.key().as_ref(), day.day.to_le_bytes().as_ref()], bump)]
    pub vday: Box<Account<'info, VaultDay>>,
    #[account(mut, seeds = [b"member", vault.key().as_ref(), user.key().as_ref()], bump = member.bump)]
    pub member: Box<Account<'info, Member>>,
    #[account(mut)]
    pub user: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimUsdc<'info> {
    #[account(mut, seeds = [b"vault", vault.perp_pool.as_ref(), &[vault.kind]], bump = vault.bump,
        has_one = usdc_mint @ VaultError::WrongAccount, has_one = usdc_account @ VaultError::WrongAccount)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [b"member", vault.key().as_ref(), member.owner.as_ref()], bump = member.bump)]
    pub member: Box<Account<'info, Member>>,
    /// CHECK: the vault's Authority PDA (signs the payment).
    #[account(seeds = [b"auth", vault.key().as_ref()], bump = vault.auth_bump)]
    pub authority: UncheckedAccount<'info>,
    #[account(mint::token_program = usdc_token_program)]
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub usdc_account: Box<InterfaceAccount<'info, TokenAccount>>,
    /// Always a USDC account of the member: anyone may trigger a claim, the money only goes to its owner.
    #[account(mut, token::mint = usdc_mint, token::authority = member.owner, token::token_program = usdc_token_program)]
    pub owner_usdc: Box<InterfaceAccount<'info, TokenAccount>>,
    pub usdc_token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct SyncMember<'info> {
    #[account(seeds = [b"vault", vault.perp_pool.as_ref(), &[vault.kind]], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [b"member", vault.key().as_ref(), member.owner.as_ref()], bump = member.bump)]
    pub member: Box<Account<'info, Member>>,
}

#[derive(Accounts)]
pub struct TopUp<'info> {
    #[account(mut, seeds = [b"vault", vault.perp_pool.as_ref(), &[vault.kind]], bump = vault.bump,
        has_one = usdc_mint @ VaultError::WrongAccount, has_one = usdc_account @ VaultError::WrongAccount)]
    pub vault: Box<Account<'info, Vault>>,
    pub admin: Signer<'info>,
    #[account(mint::token_program = usdc_token_program)]
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub usdc_account: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = usdc_mint, token::authority = admin, token::token_program = usdc_token_program)]
    pub admin_usdc: Box<InterfaceAccount<'info, TokenAccount>>,
    pub usdc_token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct CloseDay<'info> {
    #[account(mut, seeds = [b"vault", vault.perp_pool.as_ref(), &[vault.kind]], bump = vault.bump,
        has_one = perp_pool @ VaultError::WrongPool, has_one = usdc_account @ VaultError::WrongAccount,
        has_one = stock_account @ VaultError::WrongAccount)]
    pub vault: Box<Account<'info, Vault>>,
    pub perp_pool: Box<Account<'info, Pool>>,
    /// The latest settled perp day.
    pub settled_day: Box<Account<'info, Day>>,
    /// CHECK: the vault's Authority PDA.
    #[account(seeds = [b"auth", vault.key().as_ref()], bump = vault.auth_bump)]
    pub authority: UncheckedAccount<'info>,
    /// CHECK: the vault's perp position PDA (address checked here); may not exist yet.
    #[account(seeds = [b"pos", perp_pool.key().as_ref(), authority.key().as_ref(), &[vault.tier]], bump,
        seeds::program = sharepot_perp::ID)]
    pub position: UncheckedAccount<'info>,
    pub usdc_account: Box<InterfaceAccount<'info, TokenAccount>>,
    pub stock_account: Box<InterfaceAccount<'info, TokenAccount>>,
}

#[derive(Accounts)]
pub struct PerpEnter<'info> {
    #[account(mut, seeds = [b"vault", vault.perp_pool.as_ref(), &[vault.kind]], bump = vault.bump,
        has_one = perp_pool @ VaultError::WrongPool, has_one = stock_mint @ VaultError::WrongAccount,
        has_one = usdc_account @ VaultError::WrongAccount, has_one = stock_account @ VaultError::WrongAccount)]
    pub vault: Box<Account<'info, Vault>>,
    pub keeper: Signer<'info>,
    /// CHECK: the vault's Authority PDA; signs the perp request (writable because the perp marks its user so).
    #[account(mut, seeds = [b"auth", vault.key().as_ref()], bump = vault.auth_bump)]
    pub authority: UncheckedAccount<'info>,
    #[account(mut)]
    pub perp_pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub day: Box<Account<'info, Day>>,
    /// The vault's position (created beforehand by the perp's permissionless `credit`, so the Authority never pays).
    #[account(mut, seeds = [b"pos", perp_pool.key().as_ref(), authority.key().as_ref(), &[vault.tier]], bump = position.bump,
        seeds::program = sharepot_perp::ID)]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, address = perp_pool.vault @ VaultError::WrongAccount)]
    pub perp_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    pub stock_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub stock_account: Box<InterfaceAccount<'info, TokenAccount>>,
    pub usdc_account: Box<InterfaceAccount<'info, TokenAccount>>,
    pub stock_token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
    pub perp_program: Program<'info, SharepotPerp>,
}

#[derive(Accounts)]
pub struct PerpExitCtx<'info> {
    #[account(mut, seeds = [b"vault", vault.perp_pool.as_ref(), &[vault.kind]], bump = vault.bump,
        has_one = perp_pool @ VaultError::WrongPool)]
    pub vault: Box<Account<'info, Vault>>,
    pub keeper: Signer<'info>,
    /// The vault's desk, co-signing: required for the stable vault (unless `keeper` is the admin), else optional.
    pub desk: Option<Signer<'info>>,
    /// CHECK: the vault's Authority PDA; signs the perp request.
    #[account(seeds = [b"auth", vault.key().as_ref()], bump = vault.auth_bump)]
    pub authority: UncheckedAccount<'info>,
    #[account(mut)]
    pub perp_pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub day: Box<Account<'info, Day>>,
    #[account(mut, seeds = [b"pos", perp_pool.key().as_ref(), authority.key().as_ref(), &[vault.tier]], bump = position.bump,
        seeds::program = sharepot_perp::ID)]
    pub position: Box<Account<'info, Position>>,
    pub perp_program: Program<'info, SharepotPerp>,
}

#[derive(Accounts)]
pub struct PerpCancel<'info> {
    #[account(mut, seeds = [b"vault", vault.perp_pool.as_ref(), &[vault.kind]], bump = vault.bump,
        has_one = perp_pool @ VaultError::WrongPool, has_one = stock_mint @ VaultError::WrongAccount,
        has_one = stock_account @ VaultError::WrongAccount)]
    pub vault: Box<Account<'info, Vault>>,
    /// The vault's admin (not the keeper).
    pub admin: Signer<'info>,
    /// CHECK: the vault's Authority PDA; signs the perp request.
    #[account(seeds = [b"auth", vault.key().as_ref()], bump = vault.auth_bump)]
    pub authority: UncheckedAccount<'info>,
    #[account(mut)]
    pub perp_pool: Box<Account<'info, Pool>>,
    #[account(mut)]
    pub day: Box<Account<'info, Day>>,
    #[account(mut, seeds = [b"pos", perp_pool.key().as_ref(), authority.key().as_ref(), &[vault.tier]], bump = position.bump,
        seeds::program = sharepot_perp::ID)]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, address = perp_pool.vault @ VaultError::WrongAccount)]
    pub perp_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    pub stock_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub stock_account: Box<InterfaceAccount<'info, TokenAccount>>,
    pub stock_token_program: Interface<'info, TokenInterface>,
    pub perp_program: Program<'info, SharepotPerp>,
}

#[derive(Accounts)]
pub struct PerpClaim<'info> {
    #[account(mut, seeds = [b"vault", vault.perp_pool.as_ref(), &[vault.kind]], bump = vault.bump,
        has_one = perp_pool @ VaultError::WrongPool, has_one = stock_mint @ VaultError::WrongAccount,
        has_one = stock_account @ VaultError::WrongAccount)]
    pub vault: Box<Account<'info, Vault>>,
    /// CHECK: the vault's Authority PDA (seed of the position).
    #[account(seeds = [b"auth", vault.key().as_ref()], bump = vault.auth_bump)]
    pub authority: UncheckedAccount<'info>,
    #[account(mut)]
    pub perp_pool: Box<Account<'info, Pool>>,
    #[account(mut, seeds = [b"pos", perp_pool.key().as_ref(), authority.key().as_ref(), &[vault.tier]], bump = position.bump,
        seeds::program = sharepot_perp::ID)]
    pub position: Box<Account<'info, Position>>,
    pub settled_day: Box<Account<'info, Day>>,
    #[account(mut, address = perp_pool.vault @ VaultError::WrongAccount)]
    pub perp_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    pub stock_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub stock_account: Box<InterfaceAccount<'info, TokenAccount>>,
    pub stock_token_program: Interface<'info, TokenInterface>,
    pub perp_program: Program<'info, SharepotPerp>,
}

#[derive(Accounts)]
pub struct ResolveExit<'info> {
    #[account(mut, seeds = [b"vault", vault.perp_pool.as_ref(), &[vault.kind]], bump = vault.bump,
        has_one = stock_account @ VaultError::WrongAccount)]
    pub vault: Box<Account<'info, Vault>>,
    /// CHECK: the vault's Authority PDA (seed of the position).
    #[account(seeds = [b"auth", vault.key().as_ref()], bump = vault.auth_bump)]
    pub authority: UncheckedAccount<'info>,
    #[account(seeds = [b"pos", vault.perp_pool.as_ref(), authority.key().as_ref(), &[vault.tier]], bump = position.bump,
        seeds::program = sharepot_perp::ID)]
    pub position: Box<Account<'info, Position>>,
    /// The settled perp day that filled the exit.
    pub settled_day: Box<Account<'info, Day>>,
    pub stock_account: Box<InterfaceAccount<'info, TokenAccount>>,
}

#[derive(Accounts)]
pub struct Sweep<'info> {
    #[account(seeds = [b"vault", vault.perp_pool.as_ref(), &[vault.kind]], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    /// CHECK: the vault's Authority PDA (owner of `from`, signs the move).
    #[account(seeds = [b"auth", vault.key().as_ref()], bump = vault.auth_bump)]
    pub authority: UncheckedAccount<'info>,
    #[account(mint::token_program = token_program)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    /// Any other token account of `mint` owned by the Authority.
    #[account(mut, token::mint = mint, token::authority = authority, token::token_program = token_program)]
    pub from: Box<InterfaceAccount<'info, TokenAccount>>,
    /// The vault's own account of `mint`.
    #[account(mut)]
    pub to: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct Trade<'info> {
    #[account(mut, seeds = [b"vault", vault.perp_pool.as_ref(), &[vault.kind]], bump = vault.bump,
        has_one = perp_pool @ VaultError::WrongPool, has_one = desk @ VaultError::NotDesk,
        has_one = usdc_mint @ VaultError::WrongAccount, has_one = stock_mint @ VaultError::WrongAccount,
        has_one = usdc_account @ VaultError::WrongAccount, has_one = stock_account @ VaultError::WrongAccount)]
    pub vault: Box<Account<'info, Vault>>,
    pub keeper: Signer<'info>,
    pub desk: Signer<'info>,
    pub perp_pool: Box<Account<'info, Pool>>,
    /// CHECK: the vault's Authority PDA (signs the vault's side).
    #[account(seeds = [b"auth", vault.key().as_ref()], bump = vault.auth_bump)]
    pub authority: UncheckedAccount<'info>,
    /// CHECK: the vault's perp position PDA (address checked here; may not exist yet): part of the vault's value
    /// for the turnover cap.
    #[account(seeds = [b"pos", perp_pool.key().as_ref(), authority.key().as_ref(), &[vault.tier]], bump,
        seeds::program = sharepot_perp::ID)]
    pub position: UncheckedAccount<'info>,
    #[account(mint::token_program = usdc_token_program)]
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mint::token_program = stock_token_program)]
    pub stock_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub usdc_account: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub stock_account: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = usdc_mint, token::authority = desk, token::token_program = usdc_token_program)]
    pub desk_usdc: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = stock_mint, token::authority = desk, token::token_program = stock_token_program)]
    pub desk_stock: Box<InterfaceAccount<'info, TokenAccount>>,
    pub usdc_token_program: Interface<'info, TokenInterface>,
    pub stock_token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct DeskSell<'info> {
    #[account(mut, seeds = [b"vault", vault.perp_pool.as_ref(), &[vault.kind]], bump = vault.bump,
        has_one = perp_pool @ VaultError::WrongPool, has_one = desk @ VaultError::NotDesk,
        has_one = usdc_mint @ VaultError::WrongAccount, has_one = stock_mint @ VaultError::WrongAccount,
        has_one = usdc_account @ VaultError::WrongAccount, has_one = stock_account @ VaultError::WrongAccount)]
    pub vault: Box<Account<'info, Vault>>,
    pub desk: Signer<'info>,
    pub perp_pool: Box<Account<'info, Pool>>,
    /// CHECK: the vault's Authority PDA (signs the vault's side).
    #[account(seeds = [b"auth", vault.key().as_ref()], bump = vault.auth_bump)]
    pub authority: UncheckedAccount<'info>,
    /// CHECK: the vault's perp position PDA (address checked here; may not exist yet): part of the vault's value
    /// for the turnover cap.
    #[account(seeds = [b"pos", perp_pool.key().as_ref(), authority.key().as_ref(), &[vault.tier]], bump,
        seeds::program = sharepot_perp::ID)]
    pub position: UncheckedAccount<'info>,
    #[account(mint::token_program = usdc_token_program)]
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mint::token_program = stock_token_program)]
    pub stock_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub usdc_account: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub stock_account: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = usdc_mint, token::authority = desk, token::token_program = usdc_token_program)]
    pub desk_usdc: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = stock_mint, token::authority = desk, token::token_program = stock_token_program)]
    pub desk_stock: Box<InterfaceAccount<'info, TokenAccount>>,
    pub usdc_token_program: Interface<'info, TokenInterface>,
    pub stock_token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct HedgeBuy<'info> {
    #[account(mut, seeds = [b"vault", vault.perp_pool.as_ref(), &[vault.kind]], bump = vault.bump,
        has_one = perp_pool @ VaultError::WrongPool, has_one = desk @ VaultError::NotDesk,
        has_one = usdc_mint @ VaultError::WrongAccount, has_one = stock_mint @ VaultError::WrongAccount,
        has_one = usdc_account @ VaultError::WrongAccount, has_one = stock_account @ VaultError::WrongAccount)]
    pub vault: Box<Account<'info, Vault>>,
    pub keeper: Signer<'info>,
    pub desk: Signer<'info>,
    /// CHECK: the vault's Authority PDA; signs the vault's side of the trade and the perp request (writable because
    /// the perp marks its user so).
    #[account(mut, seeds = [b"auth", vault.key().as_ref()], bump = vault.auth_bump)]
    pub authority: UncheckedAccount<'info>,
    #[account(mut)]
    pub perp_pool: Box<Account<'info, Pool>>,
    /// The current perp day (the entry goes into its close).
    #[account(mut)]
    pub day: Box<Account<'info, Day>>,
    #[account(mut, seeds = [b"pos", perp_pool.key().as_ref(), authority.key().as_ref(), &[vault.tier]], bump = position.bump,
        seeds::program = sharepot_perp::ID)]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, address = perp_pool.vault @ VaultError::WrongAccount)]
    pub perp_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mint::token_program = usdc_token_program)]
    pub usdc_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mint::token_program = stock_token_program)]
    pub stock_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub usdc_account: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub stock_account: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = usdc_mint, token::authority = desk, token::token_program = usdc_token_program)]
    pub desk_usdc: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = stock_mint, token::authority = desk, token::token_program = stock_token_program)]
    pub desk_stock: Box<InterfaceAccount<'info, TokenAccount>>,
    pub usdc_token_program: Interface<'info, TokenInterface>,
    pub stock_token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
    pub perp_program: Program<'info, SharepotPerp>,
}

// ------------------------------------------------------------------------------------------------------- events

#[event]
pub struct VaultCreated { pub vault: Pubkey, pub perp_pool: Pubkey, pub kind: u8, pub tier: u8, pub authority: Pubkey }
#[event]
pub struct VaultConfigChanged { pub vault: Pubkey, pub change: VaultConfig }
#[event]
pub struct Deposited { pub vault: Pubkey, pub user: Pubkey, pub day: u64, pub usdc: u64, pub stock: u64 }
#[event]
pub struct WithdrawRequested { pub vault: Pubkey, pub user: Pubkey, pub day: u64, pub shares: u128 }
#[event]
pub struct Claimed { pub vault: Pubkey, pub user: Pubkey, pub usdc: u64 }
#[event]
pub struct MemberSynced { pub vault: Pubkey, pub user: Pubkey, pub shares: u128, pub owed: u64 }
#[event]
pub struct DayPriced {
    pub vault: Pubkey,
    pub day: u64,
    pub value: u64,
    pub dep_usd: u128,
    pub shares_out: u128,
    pub red_shares: u128,
    pub usdc_out: u64,
}
#[event]
pub struct DayClosed {
    pub vault: Pubkey,
    pub settled_day: u64,
    pub value: u64,
    pub nav: u128,
    pub nav_hi: u128,
    pub total_shares_before: u128,
    pub minted: u128,
    pub burned: u128,
    pub owed_added: u64,
    pub days: u8,
}
#[event]
pub struct PerpEntered { pub vault: Pubkey, pub day: u64, pub amount: u64 }
#[event]
pub struct PerpExitRequested { pub vault: Pubkey, pub day: u64, pub shares: u128 }
#[event]
pub struct PerpCancelled { pub vault: Pubkey, pub day: u64, pub refund: u64 }
#[event]
pub struct PerpClaimed { pub vault: Pubkey, pub day: u64, pub tokens: u64 }
#[event]
pub struct ExitResolved { pub vault: Pubkey, pub day: u64, pub tokens: u64 }
#[event]
pub struct Swept { pub vault: Pubkey, pub mint: Pubkey, pub from: Pubkey, pub amount: u64 }
#[event]
pub struct Traded { pub vault: Pubkey, pub buy_stock: bool, pub paid: u64, pub received: u64 }
#[event]
pub struct ToppedUp { pub vault: Pubkey, pub usdc: u64 }

#[error_code]
pub enum VaultError {
    #[msg("only the admin")] NotAdmin,
    #[msg("only the keeper or the admin")] NotKeeper,
    #[msg("the desk must be the vault's desk and sign")] NotDesk,
    #[msg("bad configuration")] BadConfig,
    #[msg("vault paused: no new deposits (withdrawals still work)")] Paused,
    #[msg("amount must be > 0")] Zero,
    #[msg("deposit below $1")] TooSmall,
    #[msg("vault full")] CapReached,
    #[msg("the stable vault takes USDC only")] StockIntoStable,
    #[msg("the next perp day is not scheduled yet")] NoDayScheduled,
    #[msg("wrong perp day for the current member window")] WrongDay,
    #[msg("a request for another day is still waiting for its price")] PendingOtherDay,
    #[msg("too many days waiting for a price: close_day first")] TooManyOpenDays,
    #[msg("this day is already priced")] DayPriced,
    #[msg("not enough shares")] InsufficientShares,
    #[msg("nothing to claim")] NothingToClaim,
    #[msg("not enough USDC in the vault yet: try after the keeper's next trade")] NotYetLiquid,
    #[msg("needs the latest settled perp day")] NotLatestClose,
    #[msg("the vault's filled perp entry must be credited first")] EntryUnbooked,
    #[msg("the vault's perp exit must be claimed first (perp_claim)")] ExitUnclaimed,
    #[msg("a perp exit of the vault was claimed outside the vault: sweep + resolve_exit first")] ExitClaimedElsewhere,
    #[msg("pass the VaultDay of every open day up to the settled day, once, writable")] MissingVaultDay,
    #[msg("no open day up to this close")] NothingToClose,
    #[msg("vault NAV is not positive")] Insolvent,
    #[msg("an earlier vault day must be closed first")] EarlierDayOpen,
    #[msg("stock vault would exceed 1x")] ExposureTooHigh,
    #[msg("trade price outside the bound around the last close")] PriceOutOfBound,
    #[msg("the trade would spend USDC owed to members or their pending deposits")] SpendsOwed,
    #[msg("no settled close yet")] NoPrice,
    #[msg("the vault has no such perp exit")] UnknownExit,
    #[msg("that exit is still in the position: use perp_claim")] ExitNotClaimed,
    #[msg("this settled day did not fill that exit")] NotSettled,
    #[msg("the exit's tokens are not in the vault's stock account yet: sweep them first")] NotArrived,
    #[msg("wrong account")] WrongAccount,
    #[msg("account belongs to another pool")] WrongPool,
    #[msg("token not supported: it has an active transfer hook")] UnsupportedMint,
    #[msg("arithmetic overflow")] MathOverflow,
    // ---- appended 2026-12-03 (pre-launch audit)
    #[msg("a day's deposits would get (almost) no shares: refused")] ZeroShares,
    #[msg("only the vault's own stock (not pending deposits, not unexplained tokens)")] NotOwnStock,
    #[msg("the perp claim did not pay the exit's tokens into the vault")] ClaimMismatch,
    #[msg("not for this kind of vault (the stable vault buys stock only through hedge_buy)")] WrongKind,
    #[msg("desk trades of this perp day would exceed the turnover cap")] TurnoverCap,
}

//! The money logic of SharePot Vaults, free of accounts and token CPIs so that it can be tested natively (see
//! `tests` at the bottom). The instruction handlers in lib.rs check accounts, move tokens (measuring what actually
//! arrived) and call these functions; a failure here reverts the whole instruction, transfers included.

use anchor_lang::prelude::*;
use sharepot_perp::state::{Day, Pool, Position, DAY_SCHEDULED, DAY_SETTLED};

use crate::math::{mul_div, mul_div_ceil};
use crate::state::*;
use crate::VaultError;

fn md(a: u128, b: u128, d: u128) -> Result<u128> {
    mul_div(a, b, d).ok_or_else(|| error!(VaultError::MathOverflow))
}

fn mdc(a: u128, b: u128, d: u128) -> Result<u128> {
    mul_div_ceil(a, b, d).ok_or_else(|| error!(VaultError::MathOverflow))
}

fn add(a: u128, b: u128) -> Result<u128> {
    a.checked_add(b).ok_or_else(|| error!(VaultError::MathOverflow))
}

fn sub(a: u128, b: u128) -> Result<u128> {
    a.checked_sub(b).ok_or_else(|| error!(VaultError::MathOverflow))
}

fn add64(a: u64, b: u64) -> Result<u64> {
    a.checked_add(b).ok_or_else(|| error!(VaultError::MathOverflow))
}

fn sub64(a: u64, b: u64) -> Result<u64> {
    a.checked_sub(b).ok_or_else(|| error!(VaultError::MathOverflow))
}

fn to64(a: u128) -> Result<u64> {
    u64::try_from(a).map_err(|_| error!(VaultError::MathOverflow))
}

pub fn pow10(n: u8) -> u128 {
    10u128.pow(n as u32)
}

/// USDC raw units of `x` raw stock units at perp value `value` (rounded down, or up with `up`):
/// x × value × 10^usdc_dec / (value_scale × 10^stock_dec). init_vault makes the divisor ≥ 10^usdc_dec, so the
/// result never exceeds x × value.
pub fn usd(v: &Vault, x: u128, value: u64, up: bool) -> Result<u128> {
    let num = (value as u128) * pow10(v.usdc_decimals);
    let den = (v.value_scale as u128) * pow10(v.stock_decimals);
    if up {
        mdc(x, num, den)
    } else {
        md(x, num, den)
    }
}

// ------------------------------------------------------------------------------------------------- admin

pub struct InitParams {
    pub kind: u8,
    pub tier: u8,
    pub value_scale: u64,
    pub keeper: Pubkey,
    pub desk: Pubkey,
    pub usdc_decimals: u8,
    pub stock_decimals: u8,
}

/// Checks and fills a new vault. Only the perp pool's admin may create the (one) vault of a kind for a pool, so
/// nobody can squat the PDA with their own keeper.
pub fn init_vault(v: &mut Vault, pool: &Pool, pool_key: Pubkey, signer: &Pubkey, p: InitParams) -> Result<()> {
    require!(*signer == pool.admin, VaultError::NotAdmin);
    let n = pool.n_tiers as usize;
    require!((p.tier as usize) < n, VaultError::BadConfig);
    let t = pool.tiers[p.tier as usize];
    match p.kind {
        KIND_STABLE => require!(p.tier == pool.hedge_tier, VaultError::BadConfig),
        KIND_STOCK => require!(t.is_long && t.c == 1, VaultError::BadConfig),
        _ => return err!(VaultError::BadConfig),
    }
    require!(p.usdc_decimals <= MAX_DECIMALS && p.stock_decimals <= MAX_DECIMALS, VaultError::BadConfig);
    // a raw stock unit at value 1 is worth at most one USDC raw unit: keeps usd() inside x × value
    require!(
        p.value_scale != 0 && (p.value_scale as u128) * pow10(p.stock_decimals) >= pow10(p.usdc_decimals),
        VaultError::BadConfig
    );
    require!(p.keeper != Pubkey::default() && p.desk != Pubkey::default(), VaultError::BadConfig);
    v.kind = p.kind;
    v.perp_pool = pool_key;
    v.tier = p.tier;
    v.admin = *signer;
    v.keeper = p.keeper;
    v.desk = p.desk;
    v.stock_mint = pool.mint;
    v.usdc_decimals = p.usdc_decimals;
    v.stock_decimals = p.stock_decimals;
    v.value_scale = p.value_scale;
    v.trade_bound_bps = DEFAULT_TRADE_BOUND_BPS;
    v.exposure_slack_bps = DEFAULT_EXPOSURE_SLACK_BPS;
    v.turnover_bps = DEFAULT_TURNOVER_BPS;
    Ok(())
}

pub enum Setting {
    Keeper(Pubkey),
    Desk(Pubkey),
    Admin(Pubkey),
    Paused(bool),
    CapUsd(u64),
    TradeBound(u16),
    ExposureSlack(u16),
    Turnover(u16),
}

pub fn configure(v: &mut Vault, signer: &Pubkey, s: Setting) -> Result<()> {
    require!(*signer == v.admin, VaultError::NotAdmin);
    match s {
        Setting::Keeper(a) => {
            require!(a != Pubkey::default(), VaultError::BadConfig);
            v.keeper = a;
        }
        Setting::Desk(a) => {
            require!(a != Pubkey::default(), VaultError::BadConfig);
            v.desk = a;
        }
        Setting::Admin(a) => {
            require!(a != Pubkey::default(), VaultError::BadConfig);
            v.admin = a;
        }
        Setting::Paused(p) => v.paused = p,
        Setting::CapUsd(c) => v.cap_usd = c,
        Setting::TradeBound(b) => {
            require!(b <= MAX_TRADE_BOUND_BPS, VaultError::BadConfig);
            v.trade_bound_bps = b;
        }
        Setting::ExposureSlack(b) => {
            require!(b <= MAX_EXPOSURE_SLACK_BPS, VaultError::BadConfig);
            v.exposure_slack_bps = b;
        }
        Setting::Turnover(b) => {
            require!(b <= MAX_TURNOVER_BPS, VaultError::BadConfig);
            v.turnover_bps = b;
        }
    }
    Ok(())
}

/// Admin: books `got` USDC (what arrived from the admin's account) as the vault's own — the way out of `Insolvent`.
/// USDC sent to the vault's account any other way is not counted anywhere (NAV reads the ledger).
pub fn top_up(v: &mut Vault, signer: &Pubkey, got: u64) -> Result<()> {
    require_admin(v, signer)?;
    require!(got != 0, VaultError::Zero);
    v.usdc_ledger = add64(v.usdc_ledger, got)?;
    Ok(())
}

pub fn require_admin(v: &Vault, signer: &Pubkey) -> Result<()> {
    require!(*signer == v.admin, VaultError::NotAdmin);
    Ok(())
}

// --------------------------------------------------------------------------------------------- own assets

/// USDC in the vault's account that its books explain: min(ledger, balance). Gifts are not in it.
pub fn usdc_held(v: &Vault, usdc_balance: u64) -> u64 {
    v.usdc_ledger.min(usdc_balance)
}

/// Stock in the vault's account that its books explain: min(ledger, balance).
pub fn stock_held(v: &Vault, stock_balance: u64) -> u64 {
    v.stock_ledger.min(stock_balance)
}

/// The vault's own USDC: held, net of what it owes members and of members' unpriced deposits (theirs until the
/// close prices them, so they never back a trade or a perp entry of the vault).
pub fn own_usdc(v: &Vault, usdc_balance: u64) -> u128 {
    (usdc_held(v, usdc_balance) as u128).saturating_sub(v.owed_usdc as u128 + v.pending_usdc as u128)
}

/// The vault's own stock: held, net of members' unpriced stock deposits.
pub fn own_stock(v: &Vault, stock_balance: u64) -> u64 {
    stock_held(v, stock_balance).saturating_sub(v.pending_stock)
}

// ------------------------------------------------------------------------------------------- member requests

/// The perp day a member request made at `now` belongs to. The member window of day d is
/// [d.prev_cutoff − L, d.cutoff − L) with L = the pool's `user_lead_secs` (the moment the perp stops taking
/// ordinary users' requests for day d): members of the vault and users of the pool stop at the same time, and the
/// keeper acts on the vault's net flow in the gap before the perp cutoff.
pub fn request_day(v: &Vault, pool: &Pool, day: &Day, now: i64) -> Result<u64> {
    require_keys_eq!(day.pool, v.perp_pool, VaultError::WrongPool);
    let lead = pool.user_lead_secs;
    require!(now < pool.last_cutoff.saturating_sub(lead), VaultError::NoDayScheduled);
    require!(day.day >= 1 && day.state == DAY_SCHEDULED, VaultError::WrongDay);
    require!(
        day.prev_cutoff.saturating_sub(lead) <= now && now < day.cutoff.saturating_sub(lead),
        VaultError::WrongDay
    );
    Ok(day.day)
}

/// Registers `vday` (new or existing, unpriced) as an open day of the vault.
fn open_day(v: &mut Vault, vault_key: Pubkey, vday: &mut VaultDay, d: u64) -> Result<()> {
    if vday.vault == Pubkey::default() {
        vday.vault = vault_key;
        vday.day = d;
    }
    require!(vday.vault == vault_key && vday.day == d, VaultError::WrongAccount);
    require!(!vday.priced, VaultError::DayPriced);
    if !v.is_open(d) {
        let n = v.n_open as usize;
        require!(n < MAX_OPEN, VaultError::TooManyOpenDays);
        v.open_days[n] = d;
        v.n_open += 1;
    }
    Ok(())
}

/// Books the member's pending deposit / withdrawal whose VaultDay is priced and among `days`; keeps the others.
/// Returns (shares added, USDC owed added). Rounds down.
pub fn book_member(v: &Vault, m: &mut Member, days: &[&VaultDay]) -> Result<(u128, u64)> {
    let mut sh = 0u128;
    let mut owed = 0u64;
    if m.dep_day != 0 {
        if let Some(vd) = days.iter().find(|d| d.priced && d.day == m.dep_day && d.vault == m.vault) {
            let mu = add(m.dep_usdc as u128, usd(v, m.dep_stock as u128, vd.value, false)?)?;
            sh = if vd.dep_usd == 0 { 0 } else { md(mu, vd.shares_out, vd.dep_usd)? };
            m.shares = add(m.shares, sh)?;
            m.dep_day = 0;
            m.dep_usdc = 0;
            m.dep_stock = 0;
        }
    }
    if m.red_day != 0 {
        if let Some(vd) = days.iter().find(|d| d.priced && d.day == m.red_day && d.vault == m.vault) {
            owed = if vd.red_shares == 0 { 0 } else { to64(md(m.red_shares, vd.usdc_out as u128, vd.red_shares)?)? };
            m.owed_usdc = add64(m.owed_usdc, owed)?;
            m.red_day = 0;
            m.red_shares = 0;
        }
    }
    Ok((sh, owed))
}

/// Books `got_usdc` / `got_stock` (what the vault's accounts actually received) as the member's deposit for the
/// current day. Stock is valued at the pool's last close for the $1 minimum and the cap only.
#[allow(clippy::too_many_arguments)]
pub fn deposit(
    v: &mut Vault,
    vault_key: Pubkey,
    m: &mut Member,
    vday: &mut VaultDay,
    book: &[&VaultDay],
    pool: &Pool,
    day: &Day,
    got_usdc: u64,
    got_stock: u64,
    now: i64,
) -> Result<u64> {
    require!(!v.paused, VaultError::Paused);
    require!(v.kind == KIND_STOCK || got_stock == 0, VaultError::StockIntoStable);
    // before the pool's first close stock has no value for the $1 minimum and the cap
    require!(got_stock == 0 || pool.last_value != 0, VaultError::NoPrice);
    let d = request_day(v, pool, day, now)?;
    book_member(v, m, book)?;
    require!(m.dep_day == 0 || m.dep_day == d, VaultError::PendingOtherDay);
    let lv = pool.last_value;
    let val = add(got_usdc as u128, usd(v, got_stock as u128, lv, false)?)?;
    require!(val >= pow10(v.usdc_decimals), VaultError::TooSmall);
    let pend = add(v.pending_usdc as u128, usd(v, v.pending_stock as u128, lv, false)?)?;
    let total = add(add(v.last_nav as u128, pend)?, val)?;
    require!(total <= MAX_USD && (v.cap_usd == 0 || total <= v.cap_usd as u128), VaultError::CapReached);
    open_day(v, vault_key, vday, d)?;
    vday.dep_usdc = add64(vday.dep_usdc, got_usdc)?;
    vday.dep_stock = add64(vday.dep_stock, got_stock)?;
    v.pending_usdc = add64(v.pending_usdc, got_usdc)?;
    v.pending_stock = add64(v.pending_stock, got_stock)?;
    v.usdc_ledger = add64(v.usdc_ledger, got_usdc)?;
    v.stock_ledger = add64(v.stock_ledger, got_stock)?;
    m.dep_day = d;
    m.dep_usdc = add64(m.dep_usdc, got_usdc)?;
    m.dep_stock = add64(m.dep_stock, got_stock)?;
    Ok(d)
}

/// Queues `shares` of the member to be priced for exit at the current day's close. Allowed while paused.
#[allow(clippy::too_many_arguments)]
pub fn withdraw(
    v: &mut Vault,
    vault_key: Pubkey,
    m: &mut Member,
    vday: &mut VaultDay,
    book: &[&VaultDay],
    pool: &Pool,
    day: &Day,
    shares: u128,
    now: i64,
) -> Result<u64> {
    require!(shares != 0, VaultError::Zero);
    let d = request_day(v, pool, day, now)?;
    book_member(v, m, book)?;
    require!(m.shares >= shares, VaultError::InsufficientShares);
    require!(m.red_day == 0 || m.red_day == d, VaultError::PendingOtherDay);
    open_day(v, vault_key, vday, d)?;
    m.shares -= shares;
    m.red_day = d;
    m.red_shares = add(m.red_shares, shares)?;
    vday.red_shares = add(vday.red_shares, shares)?;
    v.queued_shares = add(v.queued_shares, shares)?;
    Ok(d)
}

/// sync_member: books the member's priced requests; None (no event, nothing changed) when there was nothing to book.
pub fn sync_member(v: &Vault, m: &mut Member, days: &[&VaultDay]) -> Result<Option<(u128, u64)>> {
    let before = (m.dep_day, m.red_day);
    let r = book_member(v, m, days)?;
    Ok(if (m.dep_day, m.red_day) == before { None } else { Some(r) })
}

/// Books, then returns the USDC to pay the member (all of it). Pending deposits' USDC is never used to pay a
/// claim: the vault must hold `pending_usdc + owed` on its books (else NotYetLiquid, nothing paid).
pub fn claim(v: &mut Vault, m: &mut Member, book: &[&VaultDay], usdc_balance: u64) -> Result<u64> {
    book_member(v, m, book)?;
    let amt = m.owed_usdc;
    require!(amt != 0, VaultError::NothingToClaim);
    require!(usdc_held(v, usdc_balance) as u128 >= v.pending_usdc as u128 + amt as u128, VaultError::NotYetLiquid);
    m.owed_usdc = 0;
    v.owed_usdc = sub64(v.owed_usdc, amt)?;
    v.usdc_ledger = sub64(v.usdc_ledger, amt)?;
    Ok(amt)
}

// ------------------------------------------------------------------------------------------------- pricing

/// Raw stock tokens the vault owns in its perp tier, rounded down and up: its booked shares (current generation)
/// plus, for a stable vault whose Authority is the pool's treasury, the fee shares waiting in the pool.
pub fn pos_tokens(v: &Vault, pool: &Pool, pos: Option<&Position>, authority: &Pubkey) -> Result<(u128, u128)> {
    let t = pool.tiers[v.tier as usize];
    if t.shares == 0 {
        return Ok((0, 0));
    }
    let mut sh = 0u128;
    if let Some(p) = pos {
        if p.gen == t.gen {
            sh = p.shares;
        }
    }
    if v.tier == pool.hedge_tier && pool.treasury == *authority && pool.fee_gen == t.gen {
        sh = add(sh, pool.fee_shares)?;
    }
    Ok((md(sh, t.held, t.shares)?, mdc(sh, t.held, t.shares)?))
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Closed {
    pub day: u64,
    pub value: u64,
    pub nav: u128,
    pub nav_hi: u128,
    pub total_shares: u128,
    pub minted: u128,
    pub burned: u128,
    pub owed_added: u64,
    pub days: u8,
}

/// The vault's books as (assets, liabilities) in USDC raw at `value`, with its stock `tokens` (held + perp) netted
/// against members' pending stock in tokens before the single conversion: assets − liabilities = usdc +
/// usd(tokens − pending_stock) − owed − pending_usdc, rounded down (`up` = false: the NAV exits are paid at) or up
/// (`up` = true: the NAV entries are priced at) — rounding never pays the person being paid.
pub fn net_books(v: &Vault, usdc: u128, tokens: u128, value: u64, up: bool) -> Result<(u128, u128)> {
    let owe = add(v.owed_usdc as u128, v.pending_usdc as u128)?;
    let ps = v.pending_stock as u128;
    if tokens >= ps {
        Ok((add(usdc, usd(v, tokens - ps, value, up)?)?, owe))
    } else {
        // more pending stock than the vault holds (only after an issuer took stock out): a liability in tokens
        Ok((usdc, add(owe, usd(v, ps - tokens, value, !up)?)?))
    }
}

/// Prices every open day ≤ s.day at the latest settled close `s`. `vdays` must be exactly those days' accounts.
/// NAV is taken twice from the same books: rounded down (`nav`, for exits) and up (`nav_hi`, for entries), so
/// rounding never pays anyone more than their share. The token balances count only up to the ledgers (a gift into
/// the vault's accounts is not NAV), and both directions price with the virtual holder (VIRTUAL_SHARES /
/// VIRTUAL_USD). A day whose deposits would get less than one share per whole USDC is refused (`ZeroShares`):
/// never take money for (almost) nothing; with the virtual holder that needs ~1e6 × the deposit given to the vault.
#[allow(clippy::too_many_arguments)]
pub fn close_day(
    v: &mut Vault,
    vault_key: Pubkey,
    pool: &Pool,
    s: &Day,
    pos: Option<&Position>,
    authority: &Pubkey,
    usdc_balance: u64,
    stock_balance: u64,
    vdays: &mut [&mut VaultDay],
) -> Result<Closed> {
    require_keys_eq!(s.pool, v.perp_pool, VaultError::WrongPool);
    require!(
        s.state == DAY_SETTLED && pool.last_settled == s.day && pool.last_value == s.value,
        VaultError::NotLatestClose
    );
    if let Some(p) = pos {
        require!(p.pool == v.perp_pool && p.owner == *authority && p.tier == v.tier, VaultError::WrongAccount);
        require!(p.n_entries == 0, VaultError::EntryUnbooked);
        require!(p.n_exits == 0, VaultError::ExitUnclaimed);
    }
    require!(v.n_pexits == 0, VaultError::ExitClaimedElsewhere);
    let due: Vec<u64> = v.open_days[..v.n_open as usize].iter().copied().filter(|&d| d <= s.day).collect();
    require!(!due.is_empty(), VaultError::NothingToClose);
    require!(vdays.len() == due.len(), VaultError::MissingVaultDay);
    for (i, vd) in vdays.iter().enumerate() {
        require!(vd.vault == vault_key && !vd.priced && due.contains(&vd.day), VaultError::MissingVaultDay);
        require!(!vdays[..i].iter().any(|o| o.day == vd.day), VaultError::MissingVaultDay);
    }

    let val = s.value;
    let (tok_lo, tok_hi) = pos_tokens(v, pool, pos, authority)?;
    let usdc = usdc_held(v, usdc_balance) as u128;
    let stock = stock_held(v, stock_balance) as u128;
    // members' pending stock is netted against the vault's stock in TOKENS, then converted once: converting the
    // two sides separately (held down, pending up) made a vault whose only stock is pending worth −1 raw unit at
    // any value where that stock is not a whole number of USDC raw units → Insolvent at its first close
    let (a_lo, l_hi) = net_books(v, usdc, add(stock, tok_lo)?, val, false)?;
    let (a_hi, l_lo) = net_books(v, usdc, add(stock, tok_hi)?, val, true)?;
    require!(a_lo >= l_hi, VaultError::Insolvent);
    let nav = a_lo - l_hi;
    let nav_hi = a_hi.saturating_sub(l_lo).max(nav);
    let ts = v.total_shares;
    if ts != 0 {
        require!(nav != 0 && ts / nav <= MAX_SHARES_PER_UNIT, VaultError::Insolvent);
    }

    let (mut minted, mut burned, mut owed_add, mut dep_usd_sum) = (0u128, 0u128, 0u128, 0u128);
    let (mut dep_usdc_sum, mut dep_stock_sum) = (0u64, 0u64);
    let one = pow10(v.usdc_decimals);
    for vd in vdays.iter_mut() {
        let dep_usd = add(vd.dep_usdc as u128, usd(v, vd.dep_stock as u128, val, false)?)?;
        let shares_out = if ts == 0 {
            dep_usd.checked_mul(INITIAL_SHARES).ok_or_else(|| error!(VaultError::MathOverflow))?
        } else {
            md(dep_usd, add(ts, VIRTUAL_SHARES)?, add(nav_hi, VIRTUAL_USD)?)?
        };
        // at least one share per whole USDC (and one for any deposit worth something at this close)
        require!(dep_usd == 0 || shares_out >= (dep_usd / one).max(1), VaultError::ZeroShares);
        let usdc_out = if vd.red_shares == 0 { 0 } else { md(vd.red_shares, add(nav, VIRTUAL_USD)?, add(ts, VIRTUAL_SHARES)?)? };
        vd.priced = true;
        vd.value = val;
        vd.dep_usd = dep_usd;
        vd.shares_out = shares_out;
        vd.usdc_out = to64(usdc_out)?;
        vd.nav = nav;
        vd.nav_hi = nav_hi;
        vd.total_shares = ts;
        vd.priced_at_day = s.day;
        minted = add(minted, shares_out)?;
        burned = add(burned, vd.red_shares)?;
        owed_add = add(owed_add, usdc_out)?;
        dep_usd_sum = add(dep_usd_sum, dep_usd)?;
        dep_usdc_sum = add64(dep_usdc_sum, vd.dep_usdc)?;
        dep_stock_sum = add64(dep_stock_sum, vd.dep_stock)?;
    }
    v.total_shares = sub(add(ts, minted)?, burned)?;
    v.queued_shares = sub(v.queued_shares, burned)?;
    v.owed_usdc = to64(add(v.owed_usdc as u128, owed_add)?)?;
    v.pending_usdc = sub64(v.pending_usdc, dep_usdc_sum)?;
    v.pending_stock = sub64(v.pending_stock, dep_stock_sum)?;
    let mut kept = [0u64; MAX_OPEN];
    let mut k = 0usize;
    for &d in &v.open_days[..v.n_open as usize] {
        if d > s.day {
            kept[k] = d;
            k += 1;
        }
    }
    v.open_days = kept;
    v.n_open = k as u8;
    let after = sub(add(nav, dep_usd_sum)?, owed_add)?;
    v.last_nav = u64::try_from(after).unwrap_or(u64::MAX);
    v.last_priced_day = s.day;
    v.last_value = val;
    // the flow allowance: the net of this close's priced deposits and withdrawals (floored at 0), carried until
    // used, never above the vault's NAV after this close. Withdrawals take it back (they are paid by exempt sales
    // and need none): a deposit that leaves again leaves no allowance behind, so a deposit/withdraw cycle cannot
    // refill it.
    let net = add(v.flow_left as u128, dep_usd_sum)?.saturating_sub(owed_add);
    v.flow_left = u64::try_from(net.min(after)).unwrap_or(u64::MAX);
    Ok(Closed {
        day: s.day,
        value: val,
        nav,
        nav_hi,
        total_shares: ts,
        minted,
        burned,
        owed_added: owed_add as u64,
        days: due.len() as u8,
    })
}

// -------------------------------------------------------------------------------------------------- keeper

pub fn require_keeper(v: &Vault, signer: &Pubkey) -> Result<()> {
    require!(*signer == v.keeper || *signer == v.admin, VaultError::NotKeeper);
    Ok(())
}

/// Common precondition of perp_enter / perp_exit / perp_cancel / hedge_buy, with `cur` the perp day the request
/// goes into: no earlier vault day is left that close_day could price right now (the pool's latest processed day
/// is a settled one, `skip_run == 0`, and covers it), the vault's record of its exits matches the position, and
/// `pos` is the vault's own position. Days close_day cannot price yet (their perp day not settled, rolled by a skip,
/// or settled but followed by a skip) do not block: they are priced together with the next settled day, which also
/// fills this request.
pub fn check_perp_action(v: &Vault, pool: &Pool, cur: &Day, pos: &Position, authority: &Pubkey) -> Result<()> {
    require_keys_eq!(cur.pool, v.perp_pool, VaultError::WrongPool);
    require!(pos.pool == v.perp_pool && pos.owner == *authority && pos.tier == v.tier, VaultError::WrongAccount);
    exits_in_sync(v, pos)?;
    let priceable = |d: u64| pool.skip_run == 0 && d <= pool.last_settled;
    require!(
        !v.open_days[..v.n_open as usize].iter().any(|&d| d < cur.day && priceable(d)),
        VaultError::EarlierDayOpen
    );
    Ok(())
}

/// perp_exit of the STABLE vault also needs the desk's signature (or the admin as the signer): the keeper alone could
/// otherwise take the hedge apart and leave the claimed stock unsold, i.e. make the 0x vault long the stock.
pub fn require_exit_cosigner(v: &Vault, signer: &Pubkey, desk: Option<&Pubkey>) -> Result<()> {
    if v.kind == KIND_STABLE && *signer != v.admin {
        require!(desk == Some(&v.desk), VaultError::NotDesk);
    }
    Ok(())
}

pub fn require_desk(v: &Vault, signer: &Pubkey) -> Result<()> {
    require!(*signer == v.desk, VaultError::NotDesk);
    Ok(())
}

/// The vault's record of its perp exits equals the position's exits (nobody claimed one behind its back).
pub fn exits_in_sync(v: &Vault, pos: &Position) -> Result<()> {
    let px = &pos.exits[..pos.n_exits as usize];
    let rx = &v.pexits[..v.n_pexits as usize];
    require!(px.len() == rx.len(), VaultError::ExitClaimedElsewhere);
    for x in px {
        let same = rx.iter().any(|r| r.day == x.day && r.red == x.red && r.red_gen == x.red_gen && r.exempt == x.exempt);
        require!(same, VaultError::ExitClaimedElsewhere);
    }
    Ok(())
}

/// After a perp request: the record becomes a copy of the position's exits (they were equal before it).
pub fn mirror_exits(v: &mut Vault, pos: &Position) {
    v.pexits = [PerpExit::default(); MAX_PEXITS];
    let n = (pos.n_exits as usize).min(MAX_PEXITS);
    for (i, x) in pos.exits[..n].iter().enumerate() {
        v.pexits[i] = PerpExit { day: x.day, red: x.red, red_gen: x.red_gen, exempt: x.exempt };
    }
    v.n_pexits = n as u8;
}

fn find_pexit(v: &Vault, day_no: u64) -> Result<usize> {
    v.pexits[..v.n_pexits as usize].iter().position(|r| r.day == day_no).ok_or_else(|| error!(VaultError::UnknownExit))
}

fn remove_pexit(v: &mut Vault, i: usize) {
    let n = v.n_pexits as usize;
    v.pexits[i] = v.pexits[n - 1];
    v.pexits[n - 1] = PerpExit::default();
    v.n_pexits -= 1;
}

/// Stock tokens the perp pays for exit `r`, filled at settled day `s` (the perp's own formula).
pub fn exit_tokens(r: &PerpExit, s: &Day, tier: u8) -> Result<u128> {
    let bt = &s.batches[tier as usize][r.exempt as usize];
    if r.red_gen == bt.gen && bt.red_in != 0 {
        md(r.red, bt.tokens_out, bt.red_in)
    } else {
        Ok(0)
    }
}

/// perp_claim, before the CPI: the exit of `day_no` is in the vault's record AND still in the position, the same.
/// An exit already claimed outside the vault goes through sweep + resolve_exit (the perp's claim would return Ok
/// with nothing paid when it books an entry instead, and the record must not be dropped for that).
pub fn check_claim(v: &Vault, pos: &Position, day_no: u64) -> Result<()> {
    let r = v.pexits[find_pexit(v, day_no)?];
    let there = pos.exits[..pos.n_exits as usize]
        .iter()
        .any(|x| x.day == day_no && x.red == r.red && x.red_gen == r.red_gen && x.exempt == r.exempt);
    require!(there, VaultError::ExitClaimedElsewhere);
    Ok(())
}

/// The vault claimed its exit of `day_no` (filled at settled day `s`) into `stock_account` and `got` arrived: it
/// must be exactly the exit's tokens (the perp's own formula); then the record is dropped.
pub fn exit_claimed(v: &mut Vault, pos_after: &Position, s: &Day, day_no: u64, got: u64) -> Result<()> {
    let i = find_pexit(v, day_no)?;
    require!(!pos_after.exits[..pos_after.n_exits as usize].iter().any(|x| x.day == day_no), VaultError::UnknownExit);
    require_keys_eq!(s.pool, v.perp_pool, VaultError::WrongPool);
    require!(s.fills(day_no), VaultError::NotSettled);
    require!(got as u128 == exit_tokens(&v.pexits[i], s, v.tier)?, VaultError::ClaimMismatch);
    remove_pexit(v, i);
    ledger_in(v, got)
}

/// An exit of the vault was claimed by someone else (the perp's claim is permissionless and pays any token account
/// of the owner). Once its tokens are in `stock_account` beyond what the vault can explain (claimed straight there,
/// or moved there by `sweep`), they are counted as arrived and the record is dropped; until then close_day and the
/// keeper's perp actions are refused, so nobody is priced against a NAV missing them.
pub fn resolve_exit(v: &mut Vault, pos: &Position, s: &Day, day_no: u64, stock_balance: u64) -> Result<u64> {
    require!(pos.pool == v.perp_pool && pos.tier == v.tier, VaultError::WrongAccount);
    let i = find_pexit(v, day_no)?;
    require!(!pos.exits[..pos.n_exits as usize].iter().any(|x| x.day == day_no), VaultError::ExitNotClaimed);
    require_keys_eq!(s.pool, v.perp_pool, VaultError::WrongPool);
    require!(s.fills(day_no), VaultError::NotSettled);
    let tokens = to64(exit_tokens(&v.pexits[i], s, v.tier)?)?;
    v.stock_ledger = v.stock_ledger.min(stock_balance);
    require!(stock_balance - v.stock_ledger >= tokens, VaultError::NotArrived);
    remove_pexit(v, i);
    v.stock_ledger += tokens;
    Ok(tokens)
}

pub fn ledger_in(v: &mut Vault, got: u64) -> Result<()> {
    v.stock_ledger = add64(v.stock_ledger, got)?;
    Ok(())
}

/// Stock that left `stock_account` through the vault: only stock its books explain may leave (callers check it
/// before the transfer), so tokens that arrived from outside stay out of NAV and available to `resolve_exit`.
pub fn ledger_out(v: &mut Vault, sent: u64) -> Result<()> {
    require!(sent <= v.stock_ledger, VaultError::NotOwnStock);
    v.stock_ledger -= sent;
    Ok(())
}

/// perp_enter: only the vault's own stock may go in (not members' pending deposits, not unexplained tokens).
/// Stock vault 1x guard: with V = the pool's last close, the vault's tokens in Long 2x after the entry (booked,
/// rounded up, + every unbooked entry + this one) may be worth at most its own USDC (held, net of what it owes and
/// of pending deposits), plus the slack. (Holding X in Long 2x and X in USDC is exactly 1x.) Stable vault: no
/// guard (the hedge only lowers its exposure).
pub fn enter_guard(v: &Vault, pool: &Pool, pos: &Position, usdc_balance: u64, stock_balance: u64, amount: u64) -> Result<()> {
    require!(amount <= own_stock(v, stock_balance), VaultError::NotOwnStock);
    if v.kind != KIND_STOCK {
        return Ok(());
    }
    let lv = pool.last_value;
    require!(lv != 0, VaultError::NoPrice);
    let t = pool.tiers[v.tier as usize];
    let booked = if pos.gen == t.gen && t.shares != 0 { mdc(pos.shares, t.held, t.shares)? } else { 0 };
    let mut tokens = add(booked, amount as u128)?;
    for e in &pos.entries[..pos.n_entries as usize] {
        tokens = add(tokens, e.dep as u128)?;
    }
    let exposure = usd(v, tokens, lv, true)?;
    let cash = own_usdc(v, usdc_balance);
    let limit = md(cash, BPS + v.exposure_slack_bps as u128, BPS)?;
    require!(exposure <= limit, VaultError::ExposureTooHigh);
    Ok(())
}

/// Buy, before any transfer: only the vault's own USDC — never what it owes members, never their pending deposits.
pub fn check_buy(v: &Vault, usdc_balance: u64, amount_in: u64) -> Result<()> {
    require!(amount_in != 0, VaultError::Zero);
    require!(amount_in as u128 <= own_usdc(v, usdc_balance), VaultError::SpendsOwed);
    Ok(())
}

/// trade(buy): the stock vault only. The stable vault stays at 0x: it buys stock only straight into its hedge
/// (hedge_buy).
pub fn check_trade_buy(v: &Vault, usdc_balance: u64, amount_in: u64) -> Result<()> {
    require!(v.kind == KIND_STOCK, VaultError::WrongKind);
    check_buy(v, usdc_balance, amount_in)
}

/// hedge_buy: the stable vault only.
pub fn check_hedge_buy(v: &Vault, usdc_balance: u64, amount_in: u64) -> Result<()> {
    require!(v.kind == KIND_STABLE, VaultError::WrongKind);
    check_buy(v, usdc_balance, amount_in)
}

/// After the transfers of a buy (trade or hedge_buy): `paid` USDC left the vault, `got` stock arrived (`nav_now` =
/// the vault's value before the trade). Price bound, turnover cap, books.
pub fn bought(v: &mut Vault, pool: &Pool, nav_now: u128, paid: u64, got: u64) -> Result<()> {
    check_buy_price(v, pool, paid, got)?;
    use_turnover(v, pool, nav_now, paid)?;
    v.usdc_ledger = sub64(v.usdc_ledger, paid)?;
    ledger_in(v, got)
}

/// trade(sell), before any transfer: only the vault's own stock (its books, not members' pending stock deposits).
/// Stock that pays withdrawals is the vault's own.
pub fn check_sell(v: &Vault, stock_balance: u64, amount_in: u64) -> Result<()> {
    require!(amount_in != 0, VaultError::Zero);
    require!(amount_in <= own_stock(v, stock_balance), VaultError::NotOwnStock);
    Ok(())
}

/// desk_sell: the stable vault's loose stock, sold by the desk alone (so a keeper cannot keep it unhedged by not
/// selling). Same price bound and turnover cap as trade(sell).
pub fn check_desk_sell(v: &Vault, stock_balance: u64, amount_in: u64) -> Result<()> {
    require!(v.kind == KIND_STABLE, VaultError::WrongKind);
    check_sell(v, stock_balance, amount_in)
}

/// After the transfers of a sell: `sent` stock left, `got` USDC arrived (`usdc_before` = the vault's USDC balance
/// before the trade, `nav_now` = its value before the trade). Price bound, turnover cap, books. The part of `got`
/// that only raises the USDC the vault is short of (owed + pending deposits − held), plus one stock unit's worth at
/// the top of the price bound (so a sale rounded up to cover what is owed to the last raw unit is not refused), does
/// not count against the cap: members must always be payable, and that part cannot be traded back (a buy spends only
/// own USDC, which is zero while the vault is short).
pub fn sold(v: &mut Vault, pool: &Pool, nav_now: u128, usdc_before: u64, sent: u64, got: u64) -> Result<()> {
    check_sell_price(v, pool, sent, got)?;
    let short = (v.owed_usdc as u128 + v.pending_usdc as u128).saturating_sub(usdc_held(v, usdc_before) as u128);
    let exempt = if short == 0 { 0 } else { add(short, unit_tolerance(v, pool)?)? };
    use_turnover(v, pool, nav_now, to64((got as u128).saturating_sub(exempt))?)?;
    ledger_out(v, sent)?;
    v.usdc_ledger = add64(v.usdc_ledger, got)?;
    Ok(())
}

/// One raw stock unit's worth at the top of the price bound (rounded up): the rounding a sale covering an exact
/// USDC amount needs.
pub fn unit_tolerance(v: &Vault, pool: &Pool) -> Result<u128> {
    mdc(usd(v, 1, pool.last_value, true)?, BPS + v.trade_bound_bps as u128, BPS)
}

/// The vault's value now, for the turnover cap: its books (USDC, stock) + its perp position (booked tokens, the
/// treasury's waiting fee shares, entries not filled yet) at the pool's last close − owed − pending deposits.
/// Exits in flight are left out (they come back as stock before they are sold). Never above what the books hold;
/// a gift into the token accounts does not count.
pub fn nav_now(
    v: &Vault,
    pool: &Pool,
    pos: Option<&Position>,
    authority: &Pubkey,
    usdc_balance: u64,
    stock_balance: u64,
) -> Result<u128> {
    let lv = pool.last_value;
    let (tok, _) = pos_tokens(v, pool, pos, authority)?;
    let mut stock = add(stock_held(v, stock_balance) as u128, tok)?;
    if let Some(p) = pos {
        let filled = pool.last_settled.saturating_sub(pool.skip_run); // the last perp day a settlement filled
        for e in &p.entries[..p.n_entries as usize] {
            if e.day > filled {
                stock = add(stock, e.dep as u128)?;
            }
        }
    }
    let (assets, owe) = net_books(v, usdc_held(v, usdc_balance) as u128, stock, lv, false)?;
    Ok(assets.saturating_sub(owe))
}

/// What counted desk trades may still move (USDC raw): the daily part — the vault's value now × turnover_bps /
/// 10_000, minus what was used since the pool's last settled (or skipped) day — plus the flow allowance left.
pub fn turnover_room(v: &Vault, pool: &Pool, nav_now: u128) -> Result<u128> {
    let used = if v.turnover_day == pool.last_settled { v.turnover_used as u128 } else { 0 };
    let day = md(nav_now, v.turnover_bps as u128, BPS)?.saturating_sub(used);
    add(day, v.flow_left as u128)
}

/// A client's estimate of `turnover_room` with the last close's NAV as the vault's value (the program itself uses the
/// value at trade time, `nav_now`, which needs the perp position).
pub fn turnover_left(v: &Vault, pool: &Pool) -> Result<u128> {
    turnover_room(v, pool, v.last_nav as u128)
}

/// Counts `notional` USDC of a desk trade against the turnover cap: the daily part first, then the flow allowance
/// (`TurnoverCap` beyond both).
pub fn use_turnover(v: &mut Vault, pool: &Pool, nav_now: u128, notional: u64) -> Result<()> {
    require!(notional as u128 <= turnover_room(v, pool, nav_now)?, VaultError::TurnoverCap);
    if v.turnover_day != pool.last_settled {
        v.turnover_day = pool.last_settled;
        v.turnover_used = 0;
    }
    let day_left = md(nav_now, v.turnover_bps as u128, BPS)?.saturating_sub(v.turnover_used as u128);
    let from_day = (notional as u128).min(day_left) as u64;
    v.turnover_used = add64(v.turnover_used, from_day)?;
    v.flow_left = sub64(v.flow_left, notional - from_day)?;
    Ok(())
}

/// Buy, after the transfers: price paid ≤ last close × (1 + bound), on what actually arrived.
pub fn check_buy_price(v: &Vault, pool: &Pool, amount_in: u64, got_stock: u64) -> Result<()> {
    let lv = pool.last_value;
    require!(lv != 0, VaultError::NoPrice);
    require!(got_stock != 0, VaultError::Zero);
    let worth = usd(v, got_stock as u128, lv, false)?;
    let max_in = md(worth, BPS + v.trade_bound_bps as u128, BPS)?;
    require!(amount_in as u128 <= max_in, VaultError::PriceOutOfBound);
    Ok(())
}

/// Sell, after the transfers: USDC received ≥ value at last close × (1 − bound).
pub fn check_sell_price(v: &Vault, pool: &Pool, amount_in: u64, got_usdc: u64) -> Result<()> {
    let lv = pool.last_value;
    require!(lv != 0, VaultError::NoPrice);
    require!(amount_in != 0, VaultError::Zero);
    let worth = usd(v, amount_in as u128, lv, true)?;
    let min_out = mdc(worth, BPS - v.trade_bound_bps as u128, BPS)?;
    require!(got_usdc as u128 >= min_out, VaultError::PriceOutOfBound);
    Ok(())
}

#[cfg(test)]
mod tests;

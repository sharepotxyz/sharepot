//! The money logic of SharePot Perp, free of accounts and token CPIs so that it can be tested natively with any
//! clock (see `tests` at the bottom). The instruction handlers in lib.rs only check accounts, move tokens and call
//! these functions. Semantics follow evm/src/SharePotPerp.sol (Base) line by line; the differences are listed in
//! lib.rs's header.

use anchor_lang::prelude::*;

use crate::math::mul_div;
use crate::state::*;
use crate::PerpError;

fn md(a: u128, b: u128, d: u128) -> Result<u128> {
    mul_div(a, b, d).ok_or_else(|| error!(PerpError::MathOverflow))
}

fn add(a: u128, b: u128) -> Result<u128> {
    a.checked_add(b).ok_or_else(|| error!(PerpError::MathOverflow))
}

fn sub(a: u128, b: u128) -> Result<u128> {
    a.checked_sub(b).ok_or_else(|| error!(PerpError::MathOverflow))
}

// ------------------------------------------------------------------------------------------------------- config

pub struct TierSpec {
    pub c: u8,
    pub is_long: bool,
}

pub fn validate_config(fee_bps: u16, funding_bps: u16, specs: &[TierSpec], hedge_tier: u8) -> Result<()> {
    require!(fee_bps <= MAX_FEE_BPS && funding_bps <= MAX_FUNDING_BPS, PerpError::BadConfig);
    let n = specs.len();
    require!((2..=MAX_TIERS).contains(&n) && (hedge_tier as usize) < n, PerpError::BadConfig);
    let mut any_long = false;
    let mut any_short = false;
    for s in specs {
        require!(s.c != 0 && s.c <= MAX_C, PerpError::BadConfig);
        if s.is_long {
            any_long = true
        } else {
            any_short = true
        }
    }
    // The hedge tier is the one whose value stays put when fully filled: short, c = 1.
    let h = &specs[hedge_tier as usize];
    require!(any_long && any_short && !h.is_long && h.c == 1, PerpError::BadConfig);
    Ok(())
}

// --------------------------------------------------------------------------------------------------------- roles

pub fn require_admin(pool: &Pool, signer: &Pubkey) -> Result<()> {
    require!(*signer == pool.admin, PerpError::NotAdmin);
    Ok(())
}

/// The operator schedules, proposes and skips; the admin may do all of that too.
pub fn require_operator(pool: &Pool, signer: &Pubkey) -> Result<()> {
    require!(*signer == pool.operator || *signer == pool.admin, PerpError::NotOperator);
    Ok(())
}

/// The guardian (if set) or the admin may reject a proposal; nobody else.
pub fn require_guardian(pool: &Pool, signer: &Pubkey) -> Result<()> {
    let g = pool.guardian != Pubkey::default() && *signer == pool.guardian;
    require!(*signer == pool.admin || g, PerpError::NotGuardian);
    Ok(())
}

pub enum Setting {
    Operator(Pubkey),
    /// Pubkey::default() removes the guardian.
    Guardian(Pubkey),
    Treasury(Pubkey),
    Rates { fee_bps: u16, funding_bps: u16 },
    MaxMove(u16),
    DisputeWindow(i64),
    Paused(bool),
    Admin(Pubkey),
    /// 0..=MAX_USER_LEAD_SECS.
    UserLead(i64),
    /// Pubkey::default() = empty slot.
    Vaults([Pubkey; MAX_VAULTS]),
}

pub fn configure(pool: &mut Pool, signer: &Pubkey, s: Setting) -> Result<()> {
    require_admin(pool, signer)?;
    match s {
        Setting::Operator(a) => {
            require!(a != Pubkey::default(), PerpError::BadConfig);
            pool.operator = a;
        }
        Setting::Guardian(a) => pool.guardian = a,
        Setting::Treasury(a) => {
            require!(a != Pubkey::default(), PerpError::BadConfig);
            pool.treasury = a;
        }
        Setting::Rates { fee_bps, funding_bps } => {
            require!(fee_bps <= MAX_FEE_BPS && funding_bps <= MAX_FUNDING_BPS, PerpError::BadConfig);
            pool.fee_bps = fee_bps;
            pool.funding_bps = funding_bps;
        }
        Setting::MaxMove(bps) => {
            require!(bps != 0 && bps as u128 <= BPS, PerpError::BadConfig);
            pool.max_move_bps = bps;
        }
        Setting::DisputeWindow(secs) => {
            require!(secs >= 0, PerpError::BadConfig);
            pool.dispute_window_secs = secs;
        }
        Setting::Paused(p) => pool.paused = p,
        Setting::Admin(a) => {
            require!(a != Pubkey::default(), PerpError::BadConfig);
            pool.admin = a;
        }
        Setting::UserLead(secs) => {
            require!((0..=MAX_USER_LEAD_SECS).contains(&secs), PerpError::BadConfig);
            pool.user_lead_secs = secs;
        }
        Setting::Vaults(v) => {
            // one key in both slots would be a typo, not a second vault
            require!(v[0] == Pubkey::default() || v[0] != v[1], PerpError::BadConfig);
            pool.vaults = v;
        }
    }
    Ok(())
}

/// Reads a Pool account written before `user_lead_secs` / `vaults` were appended (POOL_V1_LEN bytes, the Pool
/// discriminator first), as a Pool whose new fields are zero (= no user lead, no vaults). A pool that already has
/// the new size is refused with AlreadyMigrated. Used by `migrate_pool` before it grows the account.
pub fn read_v1_pool(data: &[u8]) -> Result<Pool> {
    use anchor_lang::Discriminator;
    require!(data.len() >= 8 && &data[..8] == Pool::DISCRIMINATOR, PerpError::WrongPool);
    require!(data.len() != POOL_LEN, PerpError::AlreadyMigrated);
    require!(data.len() == POOL_V1_LEN, PerpError::BadState);
    let mut buf = data.to_vec();
    buf.resize(POOL_LEN, 0);
    let p = Pool::try_deserialize(&mut &buf[..])?;
    Ok(p)
}

// ----------------------------------------------------------------------------------------------------- calendar

/// Appends trading day `pool.last_scheduled + 1` with `cutoff`. Cutoffs must be in the future, at most
/// MAX_AHEAD_SECS ahead, and strictly increasing.
pub fn schedule(pool: &mut Pool, signer: &Pubkey, pool_key: Pubkey, day: &mut Day, bump: u8, cutoff: i64, now: i64) -> Result<u64> {
    require_operator(pool, signer)?;
    let prev = pool.last_cutoff;
    require!(cutoff > prev && cutoff > now && cutoff <= now.saturating_add(MAX_AHEAD_SECS), PerpError::BadCutoff);
    let d = pool.last_scheduled + 1;
    day.pool = pool_key;
    day.day = d;
    day.cutoff = cutoff;
    day.prev_cutoff = prev;
    day.state = DAY_SCHEDULED;
    day.bump = bump;
    pool.last_scheduled = d;
    pool.last_cutoff = cutoff;
    Ok(d)
}

/// Moves the cutoff of a scheduled day that has not reached it yet; the order of days is kept (after the previous
/// cutoff, before the next). `next` (the following day) is required unless `day` is the last scheduled one.
pub fn reschedule(pool: &mut Pool, signer: &Pubkey, day: &mut Day, next: Option<&mut Day>, cutoff: i64, now: i64) -> Result<()> {
    require_admin(pool, signer)?;
    require!(
        day.day != 0 && day.day <= pool.last_scheduled && day.state == DAY_SCHEDULED && day.cutoff > now,
        PerpError::BadState
    );
    require!(
        cutoff > now && cutoff <= now.saturating_add(MAX_AHEAD_SECS) && cutoff > day.prev_cutoff,
        PerpError::BadCutoff
    );
    if day.day < pool.last_scheduled {
        let nx = next.ok_or_else(|| error!(PerpError::MissingDay))?;
        require!(nx.day == day.day + 1, PerpError::WrongDay);
        require!(cutoff < nx.cutoff, PerpError::BadCutoff);
        nx.prev_cutoff = cutoff;
    } else {
        pool.last_cutoff = cutoff;
    }
    day.cutoff = cutoff;
    Ok(())
}

/// Checks that `day` is the day a request made at `now` belongs to (the first day whose cutoff is still ahead).
pub fn check_current_day(pool: &mut Pool, day: &Day, now: i64) -> Result<u64> {
    require!(now < pool.last_cutoff, PerpError::NoOpenDay);
    require!(day.day >= 1 && day.day <= pool.last_scheduled, PerpError::WrongDay);
    require!(day.prev_cutoff <= now && now < day.cutoff, PerpError::WrongDay);
    if day.day > pool.open_epoch {
        pool.open_epoch = day.day;
    }
    Ok(day.day)
}

/// One of the pool's privileged requesters (a SharePot vault's Authority).
pub fn is_vault(pool: &Pool, who: &Pubkey) -> bool {
    *who != Pubkey::default() && pool.vaults.contains(who)
}

/// Ordinary users' requests for `day` stop `user_lead_secs` before its cutoff (refused, not moved to the next
/// day), so no user money goes in or out while the vaults decide their entries; the vaults may go on until the
/// cutoff.
pub fn check_user_window(pool: &Pool, day: &Day, who: &Pubkey, now: i64) -> Result<()> {
    if !is_vault(pool, who) {
        require!(now < day.cutoff.saturating_sub(pool.user_lead_secs), PerpError::UserWindowClosed);
    }
    Ok(())
}

// ----------------------------------------------------------------------------------------------------- positions

/// The treasury and the registered vaults (`pool.vaults`, set by the admin) pay no fee: the fees are the
/// treasury's, the vaults' hedging is free.
fn is_exempt(pool: &Pool, pos: &Position) -> bool {
    pos.owner == pool.treasury || is_vault(pool, &pos.owner)
}

/// The bucket of `pos`'s requests for day `d` (0 = pays fees, 1 = fee-free: the treasury and the vaults): fixed by
/// the first request of that day; the treasury or the vault list changing mid-day makes a second one fail.
fn bucket_for(pool: &Pool, pos: &Position, d: u64) -> Result<bool> {
    let exempt = is_exempt(pool, pos);
    for e in &pos.entries[..pos.n_entries as usize] {
        if e.day == d {
            require!(e.exempt == exempt, PerpError::BucketMismatch);
        }
    }
    for x in &pos.exits[..pos.n_exits as usize] {
        if x.day == d {
            require!(x.exempt == exempt, PerpError::BucketMismatch);
        }
    }
    Ok(exempt)
}

fn remove_entry(pos: &mut Position, i: usize) {
    let n = pos.n_entries as usize;
    pos.entries[i] = pos.entries[n - 1];
    pos.entries[n - 1] = Entry::default();
    pos.n_entries -= 1;
}

fn remove_exit(pos: &mut Position, i: usize) {
    let n = pos.n_exits as usize;
    pos.exits[i] = pos.exits[n - 1];
    pos.exits[n - 1] = Exit::default();
    pos.n_exits -= 1;
}

/// Shares a filled entry is worth in generation `gen` (0 if wiped out since).
fn filled_entry(e: &Entry, s: &Day, tier: usize, gen: u32) -> Result<u128> {
    let bt = &s.batches[tier][e.exempt as usize];
    if bt.dep_in != 0 && bt.gen == gen {
        md(e.dep as u128, bt.shares_out, bt.dep_in)
    } else {
        Ok(0)
    }
}

/// Books the position's filled entries whose settled day is among `days`; keeps the others (not filled yet, or
/// their day not passed). Returns the shares added and how many entries were booked (a wiped-out one books for 0).
/// The treasury's hedge position also takes in the fee shares waiting in the pool.
pub fn book_entries(pool: &mut Pool, pos: &mut Position, days: &[&Day]) -> Result<(u128, u32)> {
    let tier = pos.tier as usize;
    let t = pool.tiers[tier];
    let mut added = 0u128;
    let mut booked = 0u32;
    if pos.n_entries != 0 {
        if pos.gen != t.gen {
            pos.shares = 0;
            pos.gen = t.gen;
        }
        let mut i = 0usize;
        while i < pos.n_entries as usize {
            let e = pos.entries[i];
            match days.iter().find(|s| s.fills(e.day)) {
                None => i += 1, // still waiting for its close (or its day was not passed)
                Some(s) => {
                    let sh = filled_entry(&e, s, tier, t.gen)?;
                    pos.shares = add(pos.shares, sh)?;
                    added = add(added, sh)?;
                    booked += 1;
                    emit!(crate::EntryBooked { pool: pos.pool, user: pos.owner, day: e.day, tier: pos.tier, shares: sh });
                    remove_entry(pos, i);
                }
            }
        }
    }
    // the fee shares are the treasury's alone: a vault is fee-free too, but never takes them (2026-12-04)
    if pos.owner == pool.treasury && pos.tier == pool.hedge_tier {
        let h = pool.tiers[tier];
        if pos.gen != h.gen {
            pos.shares = 0;
            pos.gen = h.gen;
        }
        if pool.fee_gen == h.gen && pool.fee_shares != 0 {
            pos.shares = add(pos.shares, pool.fee_shares)?;
            added = add(added, pool.fee_shares)?;
            pool.fee_shares = 0;
        }
    }
    Ok((added, booked))
}

/// Books `got` tokens (what the vault actually received) as an entry into the position's tier at the close of
/// `day`. The handler has already moved the tokens; any failure here reverts that too.
pub fn request_deposit(pool: &mut Pool, day: &mut Day, pos: &mut Position, days: &[&Day], got: u64, now: i64) -> Result<u64> {
    require!(!pool.paused, PerpError::IsPaused);
    let tier = pos.tier as usize;
    require!(tier < pool.n_tiers as usize, PerpError::BadTier);
    let d = check_current_day(pool, day, now)?;
    check_user_window(pool, day, &pos.owner, now)?;
    book_entries(pool, pos, days)?;
    require!(got != 0, PerpError::Zero);
    pool.pooled = add(pool.pooled, got as u128)?;
    require!(pool.pooled <= MAX_POOL, PerpError::PoolFull);
    let exempt = bucket_for(pool, pos, d)?;
    let n = pos.n_entries as usize;
    if let Some(e) = pos.entries[..n].iter_mut().find(|e| e.day == d) {
        e.dep = e.dep.checked_add(got).ok_or_else(|| error!(PerpError::MathOverflow))?;
    } else {
        require!(n < MAX_ENTRIES, PerpError::TooManyPending);
        pos.entries[n] = Entry { day: d, dep: got, exempt };
        pos.n_entries += 1;
    }
    let b = &mut day.batches[tier][exempt as usize];
    b.dep_in = add(b.dep_in, got as u128)?;
    Ok(d)
}

/// Takes back `amount` (0 = all) of the position's entry waiting for the next close, before that close's cutoff.
/// The entry fee is kept (it joins that close's fees); returns the tokens to pay back now. Allowed while paused.
pub fn cancel_deposit(pool: &mut Pool, day: &mut Day, pos: &mut Position, amount: u64, now: i64) -> Result<u64> {
    let tier = pos.tier as usize;
    require!(tier < pool.n_tiers as usize, PerpError::BadTier);
    let d = check_current_day(pool, day, now)?;
    check_user_window(pool, day, &pos.owner, now)?;
    let n = pos.n_entries as usize;
    let i = pos.entries[..n].iter().position(|e| e.day == d && e.dep != 0).ok_or_else(|| error!(PerpError::NothingToCancel))?;
    let e = pos.entries[i];
    let amount = if amount == 0 { e.dep } else { amount };
    require!(amount <= e.dep, PerpError::NothingToCancel);
    let fee = if e.exempt { 0 } else { (amount as u128 * pool.fee_bps as u128 / BPS) as u64 };
    let refund = amount - fee;
    pos.entries[i].dep -= amount;
    let b = &mut day.batches[tier][e.exempt as usize];
    b.dep_in = sub(b.dep_in, amount as u128)?;
    day.cancel_fee = add(day.cancel_fee, fee as u128)?;
    pool.pooled = sub(pool.pooled, refund as u128)?;
    if pos.entries[i].dep == 0 {
        remove_entry(pos, i);
    }
    Ok(refund)
}

/// Queues `shares` of the position to exit at the next close; the tokens are withdrawn with `claim` once it settles.
pub fn request_redeem(pool: &mut Pool, day: &mut Day, pos: &mut Position, days: &[&Day], shares: u128, now: i64) -> Result<u64> {
    require!(!pool.paused, PerpError::IsPaused);
    let tier = pos.tier as usize;
    require!(tier < pool.n_tiers as usize, PerpError::BadTier);
    require!(shares != 0, PerpError::Zero);
    book_entries(pool, pos, days)?;
    let g = pool.tiers[tier].gen;
    require!(pos.gen == g && pos.shares >= shares, PerpError::InsufficientShares);
    let d = check_current_day(pool, day, now)?;
    check_user_window(pool, day, &pos.owner, now)?;
    let exempt = bucket_for(pool, pos, d)?;
    pos.shares -= shares;
    let n = pos.n_exits as usize;
    if let Some(x) = pos.exits[..n].iter_mut().find(|x| x.day == d) {
        if x.red != 0 && x.red_gen != g {
            x.red = 0; // queued before a wipe: already worthless
        }
        x.red = add(x.red, shares)?;
        x.red_gen = g;
    } else {
        require!(n < MAX_EXITS, PerpError::TooManyPending);
        pos.exits[n] = Exit { day: d, red: shares, red_gen: g, exempt };
        pos.n_exits += 1;
    }
    if day.red_gen[tier] != g {
        day.red_queued[tier] = [0, 0];
        day.red_gen[tier] = g;
    }
    let q = &mut day.red_queued[tier][exempt as usize];
    *q = add(*q, shares)?;
    Ok(d)
}

/// Withdraws the exit the position queued for `day_no`, filled at settled day `s`. Also books filled entries.
/// Returns (shares booked, tokens to pay the owner).
pub fn claim(pool: &mut Pool, pos: &mut Position, s: &Day, days: &[&Day], day_no: u64) -> Result<(u128, u64)> {
    let mut all: Vec<&Day> = Vec::with_capacity(days.len() + 1);
    all.push(s);
    all.extend_from_slice(days);
    let (added, booked) = book_entries(pool, pos, &all)?;
    let n = pos.n_exits as usize;
    let i = match pos.exits[..n].iter().position(|x| x.day == day_no) {
        Some(i) => i,
        None => {
            require!(booked != 0, PerpError::NothingToClaim);
            return Ok((added, 0));
        }
    };
    require!(s.fills(day_no), PerpError::NotSettled);
    let x = pos.exits[i];
    remove_exit(pos, i);
    let bt = &s.batches[pos.tier as usize][x.exempt as usize];
    let mut tokens = 0u128;
    if x.red_gen == bt.gen && bt.red_in != 0 {
        tokens = md(x.red, bt.tokens_out, bt.red_in)?;
        pool.pooled = pool.pooled.saturating_sub(tokens);
    }
    Ok((added, u64::try_from(tokens).map_err(|_| error!(PerpError::MathOverflow))?))
}

// --------------------------------------------------------------------------------------------------- settlement

pub fn propose(pool: &Pool, signer: &Pubkey, day: &mut Day, value: u64, evidence: [u8; 32], now: i64) -> Result<()> {
    require_operator(pool, signer)?;
    let is_admin = *signer == pool.admin;
    require!(day.day == pool.last_settled + 1, PerpError::OutOfOrder);
    require!(day.state == DAY_SCHEDULED, PerpError::BadState);
    require!(now >= day.cutoff, PerpError::TooEarly);
    require!(value != 0, PerpError::Zero);
    require!(value <= MAX_VALUE, PerpError::ValueOutOfRange);
    let lv = pool.last_value as u128;
    if !is_admin && lv != 0 {
        let v = value as u128;
        let d = if v > lv { v - lv } else { lv - v };
        require!(d * BPS <= lv * pool.max_move_bps as u128, PerpError::MoveTooLarge);
    }
    day.state = DAY_PROPOSED;
    day.value = value;
    day.evidence = evidence;
    day.proposed_at = now;
    Ok(())
}

/// Dispute: the guardian (or the admin) throws a proposal out; the operator may propose again or skip the day.
pub fn reject(pool: &Pool, signer: &Pubkey, day: &mut Day) -> Result<()> {
    require_guardian(pool, signer)?;
    require!(day.state == DAY_PROPOSED, PerpError::BadState);
    day.state = DAY_SCHEDULED;
    day.value = 0;
    day.evidence = [0; 32];
    day.proposed_at = 0;
    Ok(())
}

/// A day with no usable close: nothing moves, its requests roll into the next day. Only an unproposed day, and
/// only before the next day's cutoff.
pub fn skip(pool: &mut Pool, signer: &Pubkey, day: &mut Day, next: &mut Day, now: i64) -> Result<()> {
    require_operator(pool, signer)?;
    require!(day.day == pool.last_settled + 1, PerpError::OutOfOrder);
    require!(day.state == DAY_SCHEDULED, PerpError::BadState);
    require!(now >= day.cutoff, PerpError::TooEarly);
    require!(day.day + 1 <= pool.last_scheduled, PerpError::NoOpenDay);
    require!(next.day == day.day + 1, PerpError::WrongDay);
    require!(now < next.cutoff, PerpError::TooLate);
    require!(pool.skip_run + 1 < MAX_ROLL, PerpError::TooManySkips);
    pool.skip_run += 1;
    next.cancel_fee = add(next.cancel_fee, day.cancel_fee)?;
    day.cancel_fee = 0;
    for i in 0..pool.n_tiers as usize {
        let g = pool.tiers[i].gen;
        for b in 0..2 {
            let dep = day.batches[i][b].dep_in;
            next.batches[i][b].dep_in = add(next.batches[i][b].dep_in, dep)?;
            day.batches[i][b].dep_in = 0;
        }
        if day.red_gen[i] == g {
            for b in 0..2 {
                let q = day.red_queued[i][b];
                if q != 0 {
                    if next.red_gen[i] != g {
                        next.red_queued[i] = [0, 0];
                        next.red_gen[i] = g;
                    }
                    next.red_queued[i][b] = add(next.red_queued[i][b], q)?;
                    day.red_queued[i][b] = 0;
                }
            }
        }
    }
    day.state = DAY_SKIPPED;
    day.value = 0;
    day.rolled_to = next.day;
    pool.last_settled = day.day;
    Ok(())
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Settled {
    pub value: u64,
    pub prev: u64,
    pub long_exp: u128,
    pub short_exp: u128,
    pub moved: u128,
    pub funding: u128,
    pub fee: u128,
}

/// Anyone once the dispute window is over; the admin at once.
pub fn settle(pool: &mut Pool, signer: &Pubkey, day: &mut Day, now: i64) -> Result<Settled> {
    let is_admin = *signer == pool.admin;
    require!(day.day == pool.last_settled + 1, PerpError::OutOfOrder);
    require!(day.state == DAY_PROPOSED, PerpError::BadState);
    require!(is_admin || now >= day.proposed_at.saturating_add(pool.dispute_window_secs), PerpError::InDisputeWindow);
    let v = day.value;
    let prev = pool.last_value;
    let mut r = process(pool, day, v as u128, prev as u128)?;
    r.value = v;
    r.prev = prev;
    day.state = DAY_SETTLED;
    day.covers_from = day.day - pool.skip_run;
    pool.last_settled = day.day;
    pool.last_value = v;
    pool.skip_run = 0;
    Ok(r)
}

fn process(pool: &mut Pool, day: &mut Day, v: u128, prev: u128) -> Result<Settled> {
    let n = pool.n_tiers as usize;
    let mut x = [0u128; MAX_TIERS];
    let (mut el, mut es) = (0u128, 0u128);
    for i in 0..n {
        x[i] = pool.tiers[i].c as u128 * pool.tiers[i].held;
        if pool.tiers[i].is_long {
            el += x[i]
        } else {
            es += x[i]
        }
    }
    let m = el.min(es);
    let mut r = Settled { long_exp: el, short_exp: es, ..Default::default() };
    if m != 0 && prev != 0 {
        // Price: the losing side pays c x fill x |dV| / V of its tokens = x_i x (M / E_lose) x (|dV| / V), taken
        // in that order (each step floored).
        if v > prev {
            r.moved = shift(pool, &x[..n], false, m, es, v - prev, v, el)?;
        } else if v < prev {
            r.moved = shift(pool, &x[..n], true, m, el, prev - v, v, es)?;
        }
        if pool.funding_bps != 0 && el != es {
            r.funding = fund(pool, &x[..n], el, es, m, v, prev)?;
        }
    }
    for i in 0..n {
        let t = &mut pool.tiers[i];
        if t.shares != 0 && (t.held == 0 || t.shares / t.held > WIPE_RATIO) {
            pool.dust = add(pool.dust, t.held)?;
            t.held = 0;
            t.shares = 0;
            t.gen += 1;
            emit!(crate::TierWiped { pool: day.pool, tier: i as u8, new_gen: t.gen });
        }
    }
    let mut fee = day.cancel_fee; // kept from entries taken back before this close
    for i in 0..n {
        fee = add(fee, fill(pool, day, i)?)?;
    }
    if fee != 0 {
        credit_treasury(pool, fee)?;
    }
    r.fee = fee;
    Ok(r)
}

/// The crowded side pays funding_bps x imbalance on the matched part, in tokens at today's value.
fn fund(pool: &mut Pool, x: &[u128], el: u128, es: u128, m: u128, v: u128, prev: u128) -> Result<u128> {
    let longs_pay = el > es;
    let imb = if longs_pay { el - es } else { es - el };
    let t1 = md(pool.funding_bps as u128 * imb, m, BPS * (el + es))?;
    let mut total = md(t1, prev, v)?;
    if total > m {
        total = m;
    }
    if total == 0 {
        return Ok(0);
    }
    if longs_pay {
        shift(pool, x, true, total, el, 1, 1, es)
    } else {
        shift(pool, x, false, total, es, 1, 1, el)
    }
}

/// Every tier on the paying side gives floor(floor(x_i x a / b) x c / d) tokens (a <= b), capped at what it holds;
/// the other side splits what was actually paid by exposure. Rounding remainders go to `dust`.
#[allow(clippy::too_many_arguments)]
fn shift(pool: &mut Pool, x: &[u128], payers_long: bool, a: u128, b: u128, c: u128, d: u128, e_recv: u128) -> Result<u128> {
    let mut paid = 0u128;
    for (i, &xi) in x.iter().enumerate() {
        let t = &mut pool.tiers[i];
        if t.is_long != payers_long || xi == 0 {
            continue;
        }
        let mut p = md(md(xi, a, b)?, c, d)?;
        if p > t.held {
            p = t.held;
        }
        t.held -= p;
        paid += p;
    }
    if paid == 0 {
        return Ok(0);
    }
    let mut given = 0u128;
    for (i, &xi) in x.iter().enumerate() {
        let t = &mut pool.tiers[i];
        if t.is_long == payers_long || xi == 0 {
            continue;
        }
        let g = md(paid, xi, e_recv)?;
        t.held = add(t.held, g)?;
        given += g;
    }
    pool.dust = add(pool.dust, paid - given)?;
    Ok(paid)
}

/// Exits first, then entries, both at the post-close share value. Returns the fees taken.
fn fill(pool: &mut Pool, day: &mut Day, i: usize) -> Result<u128> {
    let fee_bps = pool.fee_bps as u128;
    let mut fee = 0u128;
    let t = &mut pool.tiers[i];
    for b in 0..2 {
        let r = if day.red_gen[i] == t.gen { day.red_queued[i][b] } else { 0 };
        if r == 0 {
            continue;
        }
        let out = md(r, t.held, t.shares)?; // t.shares >= r: these shares are still outstanding
        t.held -= out;
        t.shares = sub(t.shares, r)?;
        let f = if b == 0 { out * fee_bps / BPS } else { 0 };
        let bt = &mut day.batches[i][b];
        bt.red_in = r;
        bt.tokens_out = out - f;
        fee += f;
    }
    for b in 0..2 {
        let d = day.batches[i][b].dep_in;
        if d != 0 {
            let f = if b == 0 { d * fee_bps / BPS } else { 0 };
            day.batches[i][b].shares_out = mint(t, d - f)?;
            fee += f;
        }
        day.batches[i][b].gen = t.gen;
    }
    Ok(fee)
}

fn mint(t: &mut Tier, net: u128) -> Result<u128> {
    let sh = if t.shares == 0 { net * SHARE_SCALE } else { md(net, t.shares, t.held)? };
    t.held = add(t.held, net)?;
    t.shares = add(t.shares, sh)?;
    Ok(sh)
}

/// Fees enter the hedge tier as the treasury's shares (held in the pool until its hedge position sweeps them).
fn credit_treasury(pool: &mut Pool, fee: u128) -> Result<()> {
    let h = pool.hedge_tier as usize;
    let sh = mint(&mut pool.tiers[h], fee)?;
    let g = pool.tiers[h].gen;
    if pool.fee_gen != g {
        pool.fee_shares = 0;
        pool.fee_gen = g;
    }
    pool.fee_shares = add(pool.fee_shares, sh)?;
    Ok(())
}

// --------------------------------------------------------------------------------------------------------- views

/// In-pool exposures in token units (c x held) and the matched part.
pub fn exposures(pool: &Pool) -> (u128, u128, u128) {
    let (mut el, mut es) = (0u128, 0u128);
    for t in &pool.tiers[..pool.n_tiers as usize] {
        let x = t.c as u128 * t.held;
        if t.is_long {
            el += x
        } else {
            es += x
        }
    }
    (el, es, el.min(es))
}

/// Fill ratio of a tier's side, in bps.
pub fn fill_bps(pool: &Pool, tier: usize) -> u128 {
    let (el, es, m) = exposures(pool);
    let side = if pool.tiers[tier].is_long { el } else { es };
    if side == 0 {
        0
    } else {
        m * BPS / side
    }
}

/// Net exposure to the stock at the current fill, in bps of 1x (negative = net short).
pub fn effective_leverage_bps(pool: &Pool, tier: usize) -> i128 {
    let cf = pool.tiers[tier].c as i128 * fill_bps(pool, tier) as i128;
    if pool.tiers[tier].is_long {
        BPS as i128 + cf
    } else {
        BPS as i128 - cf
    }
}

/// Funding rate for the next close, in bps a day: positive = longs pay shorts (truncated toward zero).
pub fn funding_rate_bps(pool: &Pool) -> i128 {
    let (el, es, _) = exposures(pool);
    if el + es == 0 {
        return 0;
    }
    pool.funding_bps as i128 * (el as i128 - es as i128) / (el + es) as i128
}

pub fn shares_to_tokens(pool: &Pool, tier: usize, shares: u128) -> u128 {
    let t = &pool.tiers[tier];
    if t.shares == 0 {
        0
    } else {
        mul_div(shares, t.held, t.shares).unwrap_or(0)
    }
}

#[cfg(test)]
mod tests;

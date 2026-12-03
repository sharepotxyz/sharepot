//! Native tests of the vault engine with a simulated chain: the real perp engine (sharepot_perp::engine) runs the
//! pool underneath, so the vault's perp position moves with real settlements, funding and fees.
//!
//! `World` does what the instruction handlers in lib.rs do (move tokens and measure them, pick the accounts a
//! client passes, revert everything on an error) and nothing else; the money logic is all engine code. An
//! independent NAV (`nav_true`, f64, no shared code with the engine) checks every pricing.

use super::*;
use crate::engine;
use sharepot_perp::engine as perp;
use sharepot_perp::state::{Tier, DAY_SKIPPED};
use sharepot_perp::PerpError;
use std::collections::BTreeMap;

type U = u8;
const ADMIN: U = 0;
const OPERATOR: U = 1;
const KEEPER: U = 2;
const DESK: U = 3;
const TREASURY: U = 4;
const ALICE: U = 5;
const BOB: U = 6;
const CAROL: U = 7;
const MALLORY: U = 8;
// perp users on the other side
const P1: U = 30;
const P2: U = 31;
const P3: U = 32;

const LONG3: u8 = 0;
const LONG2: u8 = 1;
const HEDGE: u8 = 2;
const SHORT1: u8 = 3;
const SHORT2: u8 = 4;

const T0: i64 = 1_700_000_000;
const DAYS: i64 = 86_400;
const LEAD: i64 = 1_800;
const USD: u64 = 1_000_000; // 6-decimal USDC
const TOK: u64 = 100_000_000; // 8-decimal stock
const VS: u64 = 100_000_000; // value_scale: value = USD × 1e8

fn val(dollars: u64) -> u64 {
    dollars * VS
}
fn key(u: U) -> Pubkey {
    Pubkey::new_from_array([u + 1; 32])
}
fn pool_key() -> Pubkey {
    Pubkey::new_from_array([200; 32])
}
fn vault_key(kind: u8) -> Pubkey {
    Pubkey::new_from_array([210 + kind; 32])
}
fn auth_key(kind: u8) -> Pubkey {
    Pubkey::new_from_array([220 + kind; 32])
}
fn cutoff(d: u64) -> i64 {
    T0 + d as i64 * DAYS
}

fn code<T: std::fmt::Debug>(r: Result<T>) -> u32 {
    match r {
        Err(anchor_lang::error::Error::AnchorError(e)) => e.error_code_number,
        Err(e) => panic!("not an AnchorError: {e:?}"),
        Ok(v) => panic!("expected an error, got Ok({v:?})"),
    }
}
fn verr(e: VaultError) -> u32 {
    e as u32 + anchor_lang::error::ERROR_CODE_OFFSET
}
fn perr(e: PerpError) -> u32 {
    e as u32 + anchor_lang::error::ERROR_CODE_OFFSET
}
macro_rules! assert_err {
    ($e:expr, $code:ident) => {
        assert_eq!(code($e), verr(VaultError::$code), "expected {}", stringify!($code))
    };
}
macro_rules! assert_perr {
    ($e:expr, $code:ident) => {
        assert_eq!(code($e), perr(PerpError::$code), "expected perp {}", stringify!($code))
    };
}
fn is_verr<T>(r: &Result<T>, e: VaultError) -> bool {
    matches!(r, Err(anchor_lang::error::Error::AnchorError(x)) if x.error_code_number == verr(e))
}

/// USDC raw units per raw stock unit at perp value `v` (independent of engine::usd).
fn px(v: u64) -> f64 {
    v as f64 / VS as f64 * USD as f64 / TOK as f64
}

#[derive(Clone)]
struct World {
    pool: Pool,
    days: BTreeMap<u64, Day>,
    ppos: BTreeMap<(Pubkey, u8), Position>,
    perp_vault: u128,
    kind: u8,
    v: Vault,
    vdays: BTreeMap<u64, VaultDay>,
    members: BTreeMap<U, Member>,
    /// The vault's own token accounts.
    usdc: u64,
    stock: u64,
    /// Stock in another token account of the Authority (an exit claimed by an outsider).
    side: u64,
    uu: BTreeMap<U, u64>,
    us: BTreeMap<U, u64>,
    now: i64,
    /// Latest request time per vault day (invariant 4).
    req_at: BTreeMap<u64, i64>,
    /// Running totals for the fuzz.
    paid_out: u128,
    claims_bound: f64,
}

impl World {
    fn new(kind: u8, fee_bps: u16, funding_bps: u16) -> World {
        let specs = [(2u8, true), (1, true), (1, false), (2, false), (3, false)];
        let mut pool = Pool {
            id: 1,
            admin: key(ADMIN),
            operator: key(OPERATOR),
            treasury: key(TREASURY),
            fee_bps,
            funding_bps,
            max_move_bps: 5_000,
            dispute_window_secs: 0,
            hedge_tier: HEDGE,
            n_tiers: 5,
            open_epoch: 1,
            user_lead_secs: LEAD,
            vaults: [auth_key(0), auth_key(1)],
            ..Default::default()
        };
        for (i, &(c, l)) in specs.iter().enumerate() {
            pool.tiers[i] = Tier { c, is_long: l, ..Default::default() };
        }
        let mut w = World {
            pool,
            days: BTreeMap::new(),
            ppos: BTreeMap::new(),
            perp_vault: 0,
            kind,
            v: Vault::default(),
            vdays: BTreeMap::new(),
            members: BTreeMap::new(),
            usdc: 0,
            stock: 0,
            side: 0,
            uu: BTreeMap::new(),
            us: BTreeMap::new(),
            now: T0,
            req_at: BTreeMap::new(),
            paid_out: 0,
            claims_bound: 0.0,
        };
        w.top_up_calendar();
        let mut v = Vault::default();
        let tier = if kind == KIND_STABLE { HEDGE } else { LONG2 };
        engine::init_vault(&mut v, &w.pool, pool_key(), &key(ADMIN), w.params(kind, tier)).unwrap();
        w.v = v;
        for u in [ALICE, BOB, CAROL, MALLORY, P1, P2, P3, DESK, TREASURY] {
            w.uu.insert(u, 10_000_000 * USD);
            w.us.insert(u, 100_000 * TOK);
        }
        w.uu.insert(DESK, 1_000_000_000 * USD);
        w.us.insert(DESK, 100_000_000 * TOK);
        w
    }

    fn params(&self, kind: u8, tier: u8) -> engine::InitParams {
        engine::InitParams { kind, tier, value_scale: VS, keeper: key(KEEPER), desk: key(DESK), usdc_decimals: 6, stock_decimals: 8 }
    }

    fn vkey(&self) -> Pubkey {
        vault_key(self.kind)
    }
    fn auth(&self) -> Pubkey {
        auth_key(self.kind)
    }
    fn tier(&self) -> u8 {
        self.v.tier
    }

    fn atomic<T>(&mut self, f: impl FnOnce(&mut World) -> Result<T>) -> Result<T> {
        let snap = self.clone();
        let r = f(self);
        if r.is_err() {
            *self = snap;
        }
        r
    }

    fn warp(&mut self, t: i64) {
        assert!(t >= self.now, "time goes forward");
        self.now = t;
        self.top_up_calendar();
    }
    /// The operator keeps daily cutoffs scheduled about four weeks ahead (the perp allows 30 days).
    fn top_up_calendar(&mut self) {
        while self.pool.last_cutoff < self.now + 28 * DAYS {
            let n = self.pool.last_scheduled + 1;
            let mut d = Day::default();
            perp::schedule(&mut self.pool, &key(OPERATOR), pool_key(), &mut d, 0, cutoff(n), self.now).unwrap();
            self.days.insert(n, d);
        }
    }
    /// Inside day d's member window (and the perp's user window).
    fn at_member(&mut self, d: u64) {
        let t = cutoff(d) - LEAD - 3_600;
        if t > self.now {
            self.warp(t)
        }
    }
    /// In day d's keeper gap: members and perp users are closed for day d, the vaults are not.
    fn at_gap(&mut self, d: u64) {
        let t = cutoff(d) - LEAD / 2;
        if t > self.now {
            self.warp(t)
        }
    }

    /// The day a client passes for a member request (the last scheduled one if none fits: it fails).
    fn member_day(&self) -> u64 {
        let l = self.pool.user_lead_secs;
        self.days
            .values()
            .find(|d| d.prev_cutoff - l <= self.now && self.now < d.cutoff - l)
            .map(|d| d.day)
            .unwrap_or(self.pool.last_scheduled)
    }
    fn perp_day(&self) -> u64 {
        self.days.values().find(|d| d.prev_cutoff <= self.now && self.now < d.cutoff).map(|d| d.day).unwrap_or(self.pool.last_scheduled)
    }

    fn member(&self, u: U) -> Member {
        self.members.get(&u).cloned().unwrap_or(Member { vault: self.vkey(), owner: key(u), ..Default::default() })
    }
    /// The priced VaultDays of the member's pending requests (what a client passes).
    fn book_for(&self, u: U) -> Vec<VaultDay> {
        let m = self.member(u);
        let mut out = Vec::new();
        for d in [m.dep_day, m.red_day] {
            if let Some(vd) = self.vdays.get(&d) {
                if vd.priced && !out.iter().any(|x: &VaultDay| x.day == d) {
                    out.push(vd.clone());
                }
            }
        }
        out
    }

    // ------------------------------------------------------------------------------------------ members

    fn dep(&mut self, u: U, usdc: u64, stock: u64) -> Result<u64> {
        self.atomic(|w| {
            let book = w.book_for(u);
            let refs: Vec<&VaultDay> = book.iter().collect();
            let mut m = w.member(u);
            // the transfers (they revert with the instruction)
            let of = || error!(VaultError::MathOverflow); // the token program refuses
            let bu = w.uu.get_mut(&u).unwrap();
            *bu = bu.checked_sub(usdc).ok_or_else(of)?;
            let bs = w.us.get_mut(&u).unwrap();
            *bs = bs.checked_sub(stock).ok_or_else(of)?;
            w.usdc = w.usdc.checked_add(usdc).ok_or_else(of)?;
            w.stock = w.stock.checked_add(stock).ok_or_else(of)?;
            let dn = w.member_day();
            let day = w.days[&dn].clone();
            let mut vd = w.vdays.get(&dn).cloned().unwrap_or_default();
            let vk = w.vkey();
            let d = engine::deposit(&mut w.v, vk, &mut m, &mut vd, &refs, &w.pool, &day, usdc, stock, w.now)?;
            w.vdays.insert(d, vd);
            w.members.insert(u, m);
            w.req_at.insert(d, w.now);
            Ok(d)
        })
    }

    fn wd(&mut self, u: U, shares: u128) -> Result<u64> {
        self.atomic(|w| {
            let book = w.book_for(u);
            let refs: Vec<&VaultDay> = book.iter().collect();
            let mut m = w.members.get(&u).cloned().ok_or_else(|| error!(VaultError::WrongAccount))?;
            let dn = w.member_day();
            let day = w.days[&dn].clone();
            let mut vd = w.vdays.get(&dn).cloned().unwrap_or_default();
            let vk = w.vkey();
            let d = engine::withdraw(&mut w.v, vk, &mut m, &mut vd, &refs, &w.pool, &day, shares, w.now)?;
            w.vdays.insert(d, vd);
            w.members.insert(u, m);
            w.req_at.insert(d, w.now);
            Ok(d)
        })
    }

    fn claim(&mut self, u: U) -> Result<u64> {
        self.atomic(|w| {
            let book = w.book_for(u);
            let refs: Vec<&VaultDay> = book.iter().collect();
            let mut m = w.members.get(&u).cloned().ok_or_else(|| error!(VaultError::WrongAccount))?;
            let owed_before = m.owed_usdc;
            let amt = engine::claim(&mut w.v, &mut m, &refs, w.usdc)?;
            assert!(amt >= owed_before, "a claim pays everything owed");
            w.usdc = w.usdc.checked_sub(amt).expect("claim paid more than the vault holds");
            *w.uu.get_mut(&u).unwrap() += amt;
            w.members.insert(u, m);
            w.paid_out += amt as u128;
            Ok(amt)
        })
    }

    /// sync_member: None = nothing booked (no event, member unchanged).
    fn sync(&mut self, u: U) -> Result<Option<(u128, u64)>> {
        self.atomic(|w| {
            let book = w.book_for(u);
            let refs: Vec<&VaultDay> = book.iter().collect();
            let mut m = w.members.get(&u).cloned().ok_or_else(|| error!(VaultError::WrongAccount))?;
            let r = engine::sync_member(&w.v, &mut m, &refs)?;
            w.members.insert(u, m);
            Ok(r)
        })
    }

    /// The admin's top_up (from its own USDC account): the only way USDC gets into the books besides members.
    fn top_up(&mut self, signer: U, amount: u64) -> Result<()> {
        self.atomic(|w| {
            w.usdc += amount; // (lib.rs refuses a non-admin before the transfer too)
            engine::top_up(&mut w.v, &key(signer), amount)
        })
    }
    /// A plain SPL transfer into the vault's USDC account (not through the program).
    fn gift_usdc(&mut self, amount: u64) {
        self.usdc += amount;
    }

    /// Booked + priced-but-unbooked shares of `u`.
    fn shares_of(&self, u: U) -> u128 {
        let mut m = self.member(u);
        let book = self.book_for(u);
        let refs: Vec<&VaultDay> = book.iter().collect();
        engine::book_member(&self.v, &mut m, &refs).unwrap();
        m.shares
    }
    fn owed_of(&self, u: U) -> u64 {
        let mut m = self.member(u);
        let book = self.book_for(u);
        let refs: Vec<&VaultDay> = book.iter().collect();
        engine::book_member(&self.v, &mut m, &refs).unwrap();
        m.owed_usdc
    }

    // ------------------------------------------------------------------------------------------- pricing

    fn close(&mut self) -> Result<engine::Closed> {
        let s = self.pool.last_settled;
        let due: Vec<u64> = self.v.open_days[..self.v.n_open as usize].iter().copied().filter(|&d| d <= s).collect();
        self.close_with(s, &due)
    }

    fn close_with(&mut self, s_day: u64, vds: &[u64]) -> Result<engine::Closed> {
        self.atomic(|w| {
            let s = w.days[&s_day].clone();
            let nav_true = w.nav_true(s.value);
            let ts = w.v.total_shares;
            let mut taken: Vec<VaultDay> = vds.iter().map(|d| w.vdays.get(d).cloned().unwrap_or_default()).collect();
            let pos = w.ppos.get(&(w.auth(), w.tier())).cloned();
            let (vk, auth) = (w.vkey(), w.auth());
            let mut refs: Vec<&mut VaultDay> = taken.iter_mut().collect();
            let r = engine::close_day(&mut w.v, vk, &w.pool, &s, pos.as_ref(), &auth, w.usdc, w.stock, &mut refs)?;
            for vd in taken {
                // invariant 4: priced at a settled close whose cutoff is after every request of the day
                assert!(vd.priced && vd.priced_at_day >= vd.day && vd.value == s.value);
                assert!(w.req_at[&vd.day] < s.cutoff, "day {} priced at a close known when requesting", vd.day);
                // pro-rata against the independent NAV
                let p = px(s.value);
                if ts != 0 {
                    // pro-rata with the virtual holder (VIRTUAL_SHARES shares, VIRTUAL_USD raw USDC) in the vault
                    let (vts, vnav) = ((ts + VIRTUAL_SHARES) as f64, nav_true + VIRTUAL_USD as f64);
                    let fair_out = vd.red_shares as f64 * vnav / vts;
                    assert!(vd.usdc_out as f64 <= fair_out * (1.0 + 1e-12) + 1.0, "usdc_out {} > fair {fair_out}", vd.usdc_out);
                    assert!(vd.usdc_out as f64 >= fair_out * (1.0 - 1e-9) - 3.0, "usdc_out {} << fair {fair_out}", vd.usdc_out);
                    let dep_true = vd.dep_usdc as f64 + vd.dep_stock as f64 * p;
                    let fair_sh = dep_true * vts / vnav;
                    assert!(vd.shares_out as f64 <= fair_sh * (1.0 + 1e-9) + 1.0, "shares_out {} > fair {fair_sh}", vd.shares_out);
                    w.claims_bound += fair_out;
                }
                w.vdays.insert(vd.day, vd);
            }
            Ok(r)
        })
    }

    /// The vault's NAV computed from scratch in f64: balances (what its books explain of them) + its perp tokens
    /// (+ waiting fee shares if it is the treasury) at the value, minus owed and pending deposits.
    fn nav_true(&self, value: u64) -> f64 {
        let p = px(value);
        let t = self.pool.tiers[self.tier() as usize];
        let mut sh = 0f64;
        if let Some(pos) = self.ppos.get(&(self.auth(), self.tier())) {
            if pos.gen == t.gen {
                sh += pos.shares as f64;
            }
        }
        if self.tier() == self.pool.hedge_tier && self.pool.treasury == self.auth() && self.pool.fee_gen == t.gen {
            sh += self.pool.fee_shares as f64;
        }
        let tok = if t.shares == 0 { 0.0 } else { sh * t.held as f64 / t.shares as f64 };
        let usdc = self.usdc.min(self.v.usdc_ledger) as f64;
        let stock = self.stock.min(self.v.stock_ledger) as f64;
        usdc + (stock + tok) * p - self.v.owed_usdc as f64 - self.v.pending_usdc as f64 - self.v.pending_stock as f64 * p
    }

    // ---------------------------------------------------------------------------------------------- perp

    fn settled_for(&self, d: u64) -> Option<Day> {
        self.days.values().find(|s| s.fills(d)).cloned()
    }
    fn perp_book_days(&self, owner: Pubkey, tier: u8) -> Vec<Day> {
        let mut v: Vec<Day> = Vec::new();
        if let Some(p) = self.ppos.get(&(owner, tier)) {
            for e in &p.entries[..p.n_entries as usize] {
                if let Some(s) = self.settled_for(e.day) {
                    if !v.iter().any(|x| x.day == s.day) {
                        v.push(s);
                    }
                }
            }
        }
        v
    }
    fn new_pos(&self, owner: Pubkey, tier: u8) -> Position {
        Position { pool: pool_key(), owner, tier, gen: self.pool.tiers[tier as usize].gen, ..Default::default() }
    }

    /// A perp user's entry (tokens from the user).
    fn pdep(&mut self, u: U, tier: u8, amt: u64) -> Result<u64> {
        self.atomic(|w| {
            let owner = key(u);
            let book = w.perp_book_days(owner, tier);
            let refs: Vec<&Day> = book.iter().collect();
            let mut pos = w.ppos.get(&(owner, tier)).cloned().unwrap_or_else(|| w.new_pos(owner, tier));
            *w.us.get_mut(&u).unwrap() -= amt;
            w.perp_vault += amt as u128;
            let dn = w.perp_day();
            let mut day = w.days.remove(&dn).unwrap();
            let r = perp::request_deposit(&mut w.pool, &mut day, &mut pos, &refs, amt, w.now);
            w.days.insert(dn, day);
            w.ppos.insert((owner, tier), pos);
            r
        })
    }
    fn pred(&mut self, u: U, tier: u8, shares: u128) -> Result<u64> {
        self.atomic(|w| {
            let owner = key(u);
            let book = w.perp_book_days(owner, tier);
            let refs: Vec<&Day> = book.iter().collect();
            let mut pos = w.ppos.get(&(owner, tier)).cloned().ok_or_else(|| error!(PerpError::InsufficientShares))?;
            let dn = w.perp_day();
            let mut day = w.days.remove(&dn).unwrap();
            let r = perp::request_redeem(&mut w.pool, &mut day, &mut pos, &refs, shares, w.now);
            w.days.insert(dn, day);
            w.ppos.insert((owner, tier), pos);
            r
        })
    }
    /// The perp's permissionless credit (creates the position if needed: how the vault's position is made).
    fn pcredit(&mut self, owner: Pubkey, tier: u8) -> Result<()> {
        self.atomic(|w| {
            let book = w.perp_book_days(owner, tier);
            let refs: Vec<&Day> = book.iter().collect();
            let mut pos = w.ppos.get(&(owner, tier)).cloned().unwrap_or_else(|| w.new_pos(owner, tier));
            perp::book_entries(&mut w.pool, &mut pos, &refs)?;
            w.ppos.insert((owner, tier), pos);
            Ok(())
        })
    }
    fn vcredit(&mut self) {
        let (a, t) = (self.auth(), self.tier());
        self.pcredit(a, t).unwrap();
    }
    /// A perp user's own claim of an exit.
    fn pclaim_user(&mut self, u: U, tier: u8, d: u64) -> Result<u64> {
        self.atomic(|w| {
            let owner = key(u);
            let book = w.perp_book_days(owner, tier);
            let refs: Vec<&Day> = book.iter().collect();
            let mut pos = w.ppos.get(&(owner, tier)).cloned().ok_or_else(|| error!(PerpError::NothingToClaim))?;
            let s = w.settled_for(d).unwrap_or_default();
            let (_, tok) = perp::claim(&mut w.pool, &mut pos, &s, &refs, d)?;
            w.ppos.insert((owner, tier), pos);
            w.perp_vault -= tok as u128;
            *w.us.get_mut(&u).unwrap() += tok;
            Ok(tok)
        })
    }
    fn pshares(&self, u: U, tier: u8) -> u128 {
        let mut w = self.clone();
        if w.ppos.contains_key(&(key(u), tier)) {
            w.pcredit(key(u), tier).unwrap();
            w.ppos[&(key(u), tier)].shares
        } else {
            0
        }
    }

    /// Settles perp day `d` at `value` (admin: no move cap, no dispute wait).
    fn settle(&mut self, d: u64, value: u64) {
        assert_eq!(d, self.pool.last_settled + 1);
        let c = cutoff(d);
        if self.now < c {
            self.warp(c);
        }
        let mut day = self.days.remove(&d).unwrap();
        perp::propose(&self.pool, &key(ADMIN), &mut day, value, [d as u8; 32], self.now).unwrap();
        perp::settle(&mut self.pool, &key(ADMIN), &mut day, self.now).unwrap();
        self.days.insert(d, day);
    }
    fn skip(&mut self, d: u64) {
        let c = cutoff(d);
        if self.now < c {
            self.warp(c);
        }
        let mut day = self.days.remove(&d).unwrap();
        let mut next = self.days.remove(&(d + 1)).unwrap();
        perp::skip(&mut self.pool, &key(OPERATOR), &mut day, &mut next, self.now).unwrap();
        self.days.insert(d, day);
        self.days.insert(d + 1, next);
    }

    // -------------------------------------------------------------------------------------------- keeper

    fn vpos(&self) -> Option<Position> {
        self.ppos.get(&(self.auth(), self.tier())).cloned()
    }

    fn enter(&mut self, signer: U, amount: u64) -> Result<u64> {
        self.atomic(|w| {
            engine::require_keeper(&w.v, &key(signer))?;
            let (a, t) = (w.auth(), w.tier());
            let mut pos = w.ppos.get(&(a, t)).cloned().ok_or_else(|| error!(VaultError::WrongAccount))?;
            let dn = w.perp_day();
            let mut day = w.days.remove(&dn).unwrap();
            engine::check_perp_action(&w.v, &w.pool, &day, &pos, &a)?;
            engine::enter_guard(&w.v, &w.pool, &pos, w.usdc, w.stock, amount)?;
            let book = w.perp_book_days(a, t);
            let refs: Vec<&Day> = book.iter().collect();
            w.stock = w.stock.checked_sub(amount).ok_or_else(|| error!(VaultError::MathOverflow))?; // token program refuses
            w.perp_vault += amount as u128;
            let r = perp::request_deposit(&mut w.pool, &mut day, &mut pos, &refs, amount, w.now);
            w.days.insert(dn, day);
            let d = r?;
            engine::ledger_out(&mut w.v, amount)?;
            engine::mirror_exits(&mut w.v, &pos);
            w.ppos.insert((a, t), pos);
            Ok(d)
        })
    }

    /// perp_exit signed by `signer` alone (no desk co-signature: refused for the stable vault unless the admin).
    fn exit(&mut self, signer: U, shares: u128) -> Result<u64> {
        self.exit_with(signer, None, shares)
    }

    /// perp_exit signed by `signer` and, if given, the desk account `desk` (required for the stable vault).
    fn exit_with(&mut self, signer: U, desk: Option<U>, shares: u128) -> Result<u64> {
        self.atomic(|w| {
            engine::require_keeper(&w.v, &key(signer))?;
            engine::require_exit_cosigner(&w.v, &key(signer), desk.map(key).as_ref())?;
            let (a, t) = (w.auth(), w.tier());
            let mut pos = w.ppos.get(&(a, t)).cloned().ok_or_else(|| error!(VaultError::WrongAccount))?;
            let dn = w.perp_day();
            let mut day = w.days.remove(&dn).unwrap();
            engine::check_perp_action(&w.v, &w.pool, &day, &pos, &a)?;
            let book = w.perp_book_days(a, t);
            let refs: Vec<&Day> = book.iter().collect();
            let r = perp::request_redeem(&mut w.pool, &mut day, &mut pos, &refs, shares, w.now);
            w.days.insert(dn, day);
            let d = r?;
            engine::mirror_exits(&mut w.v, &pos);
            w.ppos.insert((a, t), pos);
            Ok(d)
        })
    }

    /// perp_cancel: the admin's (emergencies), not the keeper's.
    fn cancel(&mut self, signer: U, amount: u64) -> Result<u64> {
        self.atomic(|w| {
            engine::require_admin(&w.v, &key(signer))?;
            let (a, t) = (w.auth(), w.tier());
            let mut pos = w.ppos.get(&(a, t)).cloned().ok_or_else(|| error!(VaultError::WrongAccount))?;
            let dn = w.perp_day();
            let mut day = w.days.remove(&dn).unwrap();
            engine::check_perp_action(&w.v, &w.pool, &day, &pos, &a)?;
            let r = perp::cancel_deposit(&mut w.pool, &mut day, &mut pos, amount, w.now);
            w.days.insert(dn, day);
            let refund = r?;
            w.perp_vault -= refund as u128;
            w.stock += refund;
            engine::ledger_in(&mut w.v, refund)?;
            engine::mirror_exits(&mut w.v, &pos);
            w.ppos.insert((a, t), pos);
            Ok(refund)
        })
    }

    /// The vault's own perp_claim (anyone): the exit's tokens land in the vault's stock account.
    fn vclaim(&mut self, d: u64) -> Result<u64> {
        self.atomic(|w| {
            let (a, t) = (w.auth(), w.tier());
            let mut pos = w.ppos.get(&(a, t)).cloned().ok_or_else(|| error!(VaultError::WrongAccount))?;
            engine::check_claim(&w.v, &pos, d)?;
            let book = w.perp_book_days(a, t);
            let refs: Vec<&Day> = book.iter().collect();
            let s = w.settled_for(d).unwrap_or_default();
            let (_, tok) = perp::claim(&mut w.pool, &mut pos, &s, &refs, d)?;
            w.perp_vault -= tok as u128;
            w.stock += tok;
            engine::exit_claimed(&mut w.v, &pos, &s, d, tok)?;
            w.ppos.insert((a, t), pos);
            Ok(tok)
        })
    }

    /// Someone calls the perp's claim for the vault's exit directly (permissionless), into the vault's stock
    /// account (`into_vault`) or another token account of the Authority.
    fn outsider_claim(&mut self, d: u64, into_vault: bool) -> u64 {
        let (a, t) = (self.auth(), self.tier());
        let mut pos = self.ppos[&(a, t)].clone();
        let s = self.settled_for(d).unwrap();
        let (_, tok) = perp::claim(&mut self.pool, &mut pos, &s, &[], d).unwrap();
        self.ppos.insert((a, t), pos);
        self.perp_vault -= tok as u128;
        if into_vault {
            self.stock += tok
        } else {
            self.side += tok
        }
        tok
    }

    fn sweep(&mut self) -> Result<u64> {
        require!(self.side != 0, VaultError::Zero);
        let s = self.side;
        self.side = 0;
        self.stock += s;
        Ok(s)
    }

    fn resolve(&mut self, d: u64) -> Result<u64> {
        self.atomic(|w| {
            let pos = w.vpos().ok_or_else(|| error!(VaultError::WrongAccount))?;
            let s = w.settled_for(d).unwrap_or_default();
            engine::resolve_exit(&mut w.v, &pos, &s, d, w.stock)
        })
    }

    /// trade(buy): the stock vault only.
    fn buy(&mut self, signer: U, amount_in: u64, amount_out: u64) -> Result<()> {
        self.atomic(|w| {
            engine::require_keeper(&w.v, &key(signer))?;
            require!(w.pool.last_value != 0, VaultError::NoPrice);
            require!(amount_in != 0 && amount_out != 0, VaultError::Zero);
            let nav = w.nav_now();
            engine::check_trade_buy(&w.v, w.usdc, amount_in)?;
            w.usdc -= amount_in;
            *w.uu.get_mut(&DESK).unwrap() += amount_in;
            *w.us.get_mut(&DESK).unwrap() -= amount_out;
            w.stock += amount_out;
            engine::bought(&mut w.v, &w.pool, nav, amount_in, amount_out)
        })
    }

    fn sell(&mut self, signer: U, amount_in: u64, amount_out: u64) -> Result<()> {
        self.atomic(|w| {
            engine::require_keeper(&w.v, &key(signer))?;
            require!(w.pool.last_value != 0, VaultError::NoPrice);
            require!(amount_in != 0 && amount_out != 0, VaultError::Zero);
            engine::check_sell(&w.v, w.stock, amount_in)?;
            w.sell_transfers(amount_in, amount_out)
        })
    }

    /// The desk's and the vault's transfers of a sale, then the engine's checks and books.
    fn sell_transfers(&mut self, amount_in: u64, amount_out: u64) -> Result<()> {
        let nav = self.nav_now();
        let u0 = self.usdc;
        self.stock = self.stock.checked_sub(amount_in).ok_or_else(|| error!(VaultError::MathOverflow))?;
        *self.us.get_mut(&DESK).unwrap() += amount_in;
        *self.uu.get_mut(&DESK).unwrap() -= amount_out;
        self.usdc += amount_out;
        engine::sold(&mut self.v, &self.pool, nav, u0, amount_in, amount_out)
    }

    /// desk_sell (stable vault): the desk alone buys the vault's loose stock.
    fn desk_sell(&mut self, signer: U, amount_in: u64, amount_out: u64) -> Result<()> {
        self.atomic(|w| {
            engine::require_desk(&w.v, &key(signer))?;
            require!(w.pool.last_value != 0, VaultError::NoPrice);
            require!(amount_in != 0 && amount_out != 0, VaultError::Zero);
            engine::check_desk_sell(&w.v, w.stock, amount_in)?;
            w.sell_transfers(amount_in, amount_out)
        })
    }

    /// engine::nav_now on the World's accounts (the turnover cap's base).
    fn nav_now(&self) -> u128 {
        engine::nav_now(&self.v, &self.pool, self.vpos().as_ref(), &self.auth(), self.usdc, self.stock).unwrap()
    }

    /// hedge_buy (stable vault): the desk trade and the entry of exactly the stock received into the hedge tier
    /// for the current perp day, as one instruction.
    fn hedge_buy(&mut self, signer: U, usdc_in: u64, stock_out: u64) -> Result<u64> {
        self.atomic(|w| {
            engine::require_keeper(&w.v, &key(signer))?;
            require!(w.pool.last_value != 0, VaultError::NoPrice);
            require!(usdc_in != 0 && stock_out != 0, VaultError::Zero);
            let (a, t) = (w.auth(), w.tier());
            let mut pos = w.ppos.get(&(a, t)).cloned().ok_or_else(|| error!(VaultError::WrongAccount))?;
            let dn = w.perp_day();
            let mut day = w.days.remove(&dn).unwrap();
            let r = (|| -> Result<u64> {
                engine::check_perp_action(&w.v, &w.pool, &day, &pos, &a)?;
                engine::check_hedge_buy(&w.v, w.usdc, usdc_in)?;
                let nav = engine::nav_now(&w.v, &w.pool, Some(&pos), &a, w.usdc, w.stock)?;
                w.usdc -= usdc_in;
                *w.uu.get_mut(&DESK).unwrap() += usdc_in;
                *w.us.get_mut(&DESK).unwrap() -= stock_out;
                w.stock += stock_out;
                engine::bought(&mut w.v, &w.pool, nav, usdc_in, stock_out)?;
                let book = w.perp_book_days(a, t);
                let refs: Vec<&Day> = book.iter().collect();
                w.stock -= stock_out;
                w.perp_vault += stock_out as u128;
                let d = perp::request_deposit(&mut w.pool, &mut day, &mut pos, &refs, stock_out, w.now)?;
                engine::ledger_out(&mut w.v, stock_out)?;
                engine::mirror_exits(&mut w.v, &pos);
                Ok(d)
            })();
            w.days.insert(dn, day);
            let d = r?;
            w.ppos.insert((a, t), pos);
            Ok(d)
        })
    }

    /// Stock worth `usd` raw USDC at the last close (rounded down).
    fn tok_for(&self, usd: u64) -> u64 {
        (usd as u128 * VS as u128 * TOK as u128 / USD as u128 / self.pool.last_value as u128) as u64
    }
    /// USDC raw for `tok` stock at the last close (rounded down).
    fn usd_for(&self, tok: u64) -> u64 {
        (tok as u128 * self.pool.last_value as u128 * USD as u128 / VS as u128 / TOK as u128) as u64
    }

    // -------------------------------------------------------------------------------------- invariants

    /// Invariants 2 and 3 and the bookkeeping identities, after any step.
    fn check(&self) {
        let v = &self.v;
        let (mut sh, mut owed, mut pend_u, mut pend_s, mut queued) = (0u128, 0u128, 0u128, 0u128, 0u128);
        for (&u, m) in &self.members {
            let mut mm = m.clone();
            let book = self.book_for(u);
            let refs: Vec<&VaultDay> = book.iter().collect();
            engine::book_member(v, &mut mm, &refs).unwrap();
            sh += mm.shares;
            owed += mm.owed_usdc as u128;
            if mm.dep_day != 0 {
                pend_u += mm.dep_usdc as u128;
                pend_s += mm.dep_stock as u128;
            }
            if mm.red_day != 0 {
                queued += mm.red_shares;
            }
        }
        // 3: booked + priced-unbooked shares + queued ≤ total
        assert!(sh + v.queued_shares <= v.total_shares, "shares {} + queued {} > total {}", sh, v.queued_shares, v.total_shares);
        // 2: owed to members (booked + priced-unbooked) ≤ vault.owed_usdc
        assert!(owed <= v.owed_usdc as u128, "members owed {} > vault owed {}", owed, v.owed_usdc);
        assert_eq!(queued, v.queued_shares, "queued shares");
        assert_eq!((pend_u, pend_s), (v.pending_usdc as u128, v.pending_stock as u128), "pending = members' unpriced deposits");
        let mut open: Vec<u64> = self.vdays.values().filter(|d| !d.priced).map(|d| d.day).collect();
        let mut listed = v.open_days[..v.n_open as usize].to_vec();
        open.sort();
        listed.sort();
        assert_eq!(open, listed, "open_days = unpriced VaultDays");
        let (du, ds): (u128, u128) =
            self.vdays.values().filter(|d| !d.priced).fold((0, 0), |a, d| (a.0 + d.dep_usdc as u128, a.1 + d.dep_stock as u128));
        assert_eq!((du, ds), (v.pending_usdc as u128, v.pending_stock as u128));
        assert!(v.stock_ledger <= self.stock, "ledger {} > balance {}", v.stock_ledger, self.stock);
        assert!(v.usdc_ledger <= self.usdc, "usdc ledger {} > balance {}", v.usdc_ledger, self.usdc);
        // the perp pool stays backed
        let held: u128 = self.pool.tiers.iter().map(|t| t.held).sum();
        assert!(self.perp_vault >= held + self.pool.dust);
    }
}

fn stable() -> World {
    World::new(KIND_STABLE, 0, 0)
}

/// Day 1 settles at $100 with no vault activity, so every later test has a last close.
fn opened(kind: u8, fee: u16, funding: u16) -> World {
    let mut w = World::new(kind, fee, funding);
    w.at_member(1);
    w.settle(1, val(100));
    w
}

// ------------------------------------------------------------------------------------------------ admin

#[test]
fn usd_conversion_rounds_both_ways() {
    let w = stable();
    let v = &w.v;
    // 1 token at $744.57375330 (the devnet value 74457375330)
    assert_eq!(engine::usd(v, TOK as u128, 74_457_375_330, false).unwrap(), 744_573_753);
    assert_eq!(engine::usd(v, TOK as u128, 74_457_375_330, true).unwrap(), 744_573_754);
    assert_eq!(engine::usd(v, 3, val(1), false).unwrap(), 0); // 3e-8 token at $1 = 0.03 µUSDC
    assert_eq!(engine::usd(v, 3, val(1), true).unwrap(), 1);
    assert_eq!(engine::usd(v, 0, val(1), true).unwrap(), 0);
    // u64 balances at the perp's value ceiling stay inside u128
    let big = engine::usd(v, 2 * u64::MAX as u128, 1_000_000_000_000_000_000, false).unwrap();
    assert!(big <= 2 * u64::MAX as u128 * 1_000_000_000_000_000_000);
}

#[test]
fn init_only_by_the_pool_admin_with_the_right_tier() {
    let w = stable();
    let ok = |kind, tier| engine::init_vault(&mut Vault::default(), &w.pool, pool_key(), &key(ADMIN), w.params(kind, tier));
    ok(KIND_STABLE, HEDGE).unwrap();
    ok(KIND_STOCK, LONG2).unwrap();
    assert_err!(ok(KIND_STABLE, SHORT1), BadConfig); // the hedge tier only
    assert_err!(ok(KIND_STOCK, LONG3), BadConfig); // long, c == 1 only
    assert_err!(ok(KIND_STOCK, HEDGE), BadConfig);
    assert_err!(ok(2, HEDGE), BadConfig);
    assert_err!(ok(KIND_STOCK, 5), BadConfig);
    // nobody but the pool admin can take the PDA
    let r = engine::init_vault(&mut Vault::default(), &w.pool, pool_key(), &key(MALLORY), w.params(KIND_STABLE, HEDGE));
    assert_err!(r, NotAdmin);
    let bad = |f: &dyn Fn(&mut engine::InitParams)| {
        let mut p = w.params(KIND_STABLE, HEDGE);
        f(&mut p);
        engine::init_vault(&mut Vault::default(), &w.pool, pool_key(), &key(ADMIN), p)
    };
    assert_err!(bad(&|p| p.value_scale = 0), BadConfig);
    assert_err!(bad(&|p| p.usdc_decimals = 19), BadConfig);
    assert_err!(bad(&|p| { p.value_scale = 1; p.stock_decimals = 0 }), BadConfig); // a raw unit worth > 1 µUSDC at value 1
    assert_err!(bad(&|p| p.keeper = Pubkey::default()), BadConfig);
    assert_err!(bad(&|p| p.desk = Pubkey::default()), BadConfig);
    let v = &w.v;
    assert_eq!((v.trade_bound_bps, v.exposure_slack_bps, v.admin, v.stock_mint), (300, 500, key(ADMIN), w.pool.mint));
}

#[test]
fn configure_admin_only_and_bounded() {
    let mut w = stable();
    for who in [KEEPER, DESK, ALICE] {
        assert_err!(engine::configure(&mut w.v, &key(who), Setting::Paused(true)), NotAdmin);
        assert_err!(engine::configure(&mut w.v, &key(who), Setting::Keeper(key(who))), NotAdmin);
    }
    let a = key(ADMIN);
    assert_err!(engine::configure(&mut w.v, &a, Setting::TradeBound(1_001)), BadConfig);
    assert_err!(engine::configure(&mut w.v, &a, Setting::ExposureSlack(2_001)), BadConfig);
    assert_err!(engine::configure(&mut w.v, &a, Setting::Turnover(MAX_TURNOVER_BPS + 1)), BadConfig);
    assert_err!(engine::configure(&mut w.v, &key(KEEPER), Setting::Turnover(0)), NotAdmin);
    assert_eq!(w.v.turnover_bps, DEFAULT_TURNOVER_BPS);
    engine::configure(&mut w.v, &a, Setting::Turnover(MAX_TURNOVER_BPS)).unwrap();
    engine::configure(&mut w.v, &a, Setting::Turnover(0)).unwrap();
    assert_eq!(w.v.turnover_bps, 0);
    assert_err!(engine::configure(&mut w.v, &a, Setting::Keeper(Pubkey::default())), BadConfig);
    assert_err!(engine::configure(&mut w.v, &a, Setting::Desk(Pubkey::default())), BadConfig);
    assert_err!(engine::configure(&mut w.v, &a, Setting::Admin(Pubkey::default())), BadConfig);
    engine::configure(&mut w.v, &a, Setting::TradeBound(1_000)).unwrap();
    engine::configure(&mut w.v, &a, Setting::ExposureSlack(2_000)).unwrap();
    engine::configure(&mut w.v, &a, Setting::CapUsd(5 * USD)).unwrap();
    engine::configure(&mut w.v, &a, Setting::Admin(key(BOB))).unwrap();
    assert_err!(engine::configure(&mut w.v, &a, Setting::Paused(true)), NotAdmin);
    assert_eq!((w.v.trade_bound_bps, w.v.exposure_slack_bps, w.v.cap_usd, w.v.admin), (1_000, 2_000, 5 * USD, key(BOB)));
}

// ------------------------------------------------------------------------------------------ member window

#[test]
fn member_window_ends_at_the_pools_user_lead_then_goes_to_the_next_day() {
    let mut w = stable();
    w.warp(cutoff(1) - LEAD - 1);
    assert_eq!(w.dep(ALICE, 10 * USD, 0).unwrap(), 1);
    w.warp(cutoff(1) - LEAD); // the pool stops taking users for day 1; members go to day 2
    assert_err!(w.dep(ALICE, 10 * USD, 0), PendingOtherDay); // her day-1 deposit is not priced yet
    assert_eq!(w.dep(BOB, 10 * USD, 0).unwrap(), 2);
    assert_eq!(w.member_day(), 2);
    // a client passing day 1 now is refused
    let day1 = w.days[&1].clone();
    assert_err!(engine::request_day(&w.v, &w.pool, &day1, w.now), WrongDay);
    // a lead of 0 (pool setting): the window is the perp's own
    perp::configure(&mut w.pool, &key(ADMIN), perp::Setting::UserLead(0)).unwrap();
    assert_eq!(engine::request_day(&w.v, &w.pool, &day1, w.now).unwrap(), 1);
    perp::configure(&mut w.pool, &key(ADMIN), perp::Setting::UserLead(LEAD)).unwrap();
    // the next day not scheduled yet: clear error
    let last = w.days[&w.pool.last_scheduled].clone();
    assert_err!(engine::request_day(&w.v, &w.pool, &last, last.cutoff - LEAD), NoDayScheduled);
    assert_eq!(engine::request_day(&w.v, &w.pool, &last, last.cutoff - LEAD - 1).unwrap(), last.day);
    // another pool's day
    let mut other = w.days[&3].clone();
    other.pool = Pubkey::new_from_array([7; 32]);
    assert_err!(engine::request_day(&w.v, &w.pool, &other, cutoff(2)), WrongPool);
    // a proposed (not scheduled) day is never a request day
    let mut prop = w.days[&3].clone();
    prop.state = 2;
    assert_err!(engine::request_day(&w.v, &w.pool, &prop, cutoff(2)), WrongDay);
}

#[test]
fn pending_request_for_another_day_is_booked_if_priced_else_refused() {
    let mut w = opened(KIND_STABLE, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 100 * USD, 0).unwrap();
    w.at_gap(2);
    assert_err!(w.dep(ALICE, 100 * USD, 0), PendingOtherDay); // day 3 now, day 2 unpriced
    w.settle(2, val(100));
    w.close().unwrap();
    // now it is priced: booked first, then the new request goes in
    assert_eq!(w.dep(ALICE, 100 * USD, 0).unwrap(), 3);
    assert_eq!(w.members[&ALICE].shares, 100 * USD as u128 * INITIAL_SHARES);
    let sh = w.members[&ALICE].shares;
    w.wd(ALICE, sh / 2).unwrap();
    w.at_member(4);
    assert_err!(w.wd(ALICE, 1), PendingOtherDay); // day-3 withdrawal unpriced
    w.check();
}

#[test]
fn deposit_rules_min_cap_pause_stable_takes_usdc_only() {
    let mut w = opened(KIND_STABLE, 0, 0);
    w.at_member(2);
    assert_err!(w.dep(ALICE, USD - 1, 0), TooSmall);
    assert_err!(w.dep(ALICE, 0, 0), TooSmall);
    assert_err!(w.dep(ALICE, 10 * USD, TOK), StockIntoStable);
    engine::configure(&mut w.v, &key(ADMIN), Setting::CapUsd(50 * USD)).unwrap();
    w.dep(ALICE, 30 * USD, 0).unwrap();
    assert_err!(w.dep(BOB, 21 * USD, 0), CapReached); // pending counts
    w.dep(BOB, 20 * USD, 0).unwrap();
    engine::configure(&mut w.v, &key(ADMIN), Setting::CapUsd(0)).unwrap();
    engine::configure(&mut w.v, &key(ADMIN), Setting::Paused(true)).unwrap();
    assert_err!(w.dep(CAROL, 10 * USD, 0), Paused);
    w.settle(2, val(100));
    w.close().unwrap();
    // withdrawals and claims still work while paused
    w.at_member(3);
    let sh = w.shares_of(ALICE);
    w.wd(ALICE, sh).unwrap();
    w.settle(3, val(100));
    w.close().unwrap();
    assert_eq!(w.claim(ALICE).unwrap(), 30 * USD);
    // the hard ceiling applies even without a cap
    engine::configure(&mut w.v, &key(ADMIN), Setting::Paused(false)).unwrap();
    w.at_member(4);
    w.uu.insert(MALLORY, u64::MAX);
    assert_err!(w.dep(MALLORY, MAX_USD as u64, 0), CapReached);
    w.check();
}

#[test]
fn stock_vault_prices_usdc_and_stock_deposits_together() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.dep(BOB, 0, 10 * TOK).unwrap(); // $1,000 at $100
    w.dep(CAROL, 500 * USD, 5 * TOK).unwrap();
    w.settle(2, val(110)); // the stock is worth $1,100 at the close that prices it
    let r = w.close().unwrap();
    assert_eq!(r.days, 1);
    let (a, b, c) = (w.shares_of(ALICE), w.shares_of(BOB), w.shares_of(CAROL));
    assert_eq!(a, 1_000 * USD as u128 * INITIAL_SHARES);
    assert_eq!(b, 1_100 * USD as u128 * INITIAL_SHARES);
    assert_eq!(c, 1_050 * USD as u128 * INITIAL_SHARES);
    assert_eq!(w.v.total_shares, a + b + c);
    assert_eq!(w.v.last_nav, 3_150 * USD);
    // the next close: stock half moved +10 %, USDC half flat
    w.at_member(3);
    w.dep(MALLORY, 10 * USD, 0).unwrap();
    w.settle(3, val(121));
    w.close().unwrap();
    // NAV = 1500 USDC + 15 tokens × $121 = 3315
    assert_eq!(w.v.last_nav, 3_315 * USD + 10 * USD);
    w.check();
}

// ---------------------------------------------------------------------------------------------- close_day

#[test]
fn close_refusals() {
    let mut w = opened(KIND_STABLE, 0, 0);
    // nothing open
    assert_err!(w.close(), NothingToClose);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.at_gap(2);
    w.dep(BOB, 1_000 * USD, 0).unwrap(); // day 3
    // day 2 not settled yet: the latest close is day 1 (< every open day)
    assert_err!(w.close(), NothingToClose);
    w.settle(2, val(100));
    // not the latest settled day
    assert_err!(w.close_with(1, &[2]), NotLatestClose);
    // a missing, a wrong, a duplicated or an extra VaultDay
    assert_err!(w.close_with(2, &[]), MissingVaultDay);
    assert_err!(w.close_with(2, &[3]), MissingVaultDay);
    assert_err!(w.close_with(2, &[2, 2]), MissingVaultDay);
    assert_err!(w.close_with(2, &[2, 3]), MissingVaultDay);
    w.close_with(2, &[2]).unwrap();
    // a priced day cannot be priced again
    assert_err!(w.close_with(2, &[2]), NothingToClose);
    // a non-latest close once day 3 settles
    w.settle(3, val(100));
    assert_err!(w.close_with(2, &[3]), NotLatestClose);
    // another pool's settled day
    let mut s = w.days[&3].clone();
    s.pool = Pubkey::new_from_array([9; 32]);
    let mut vd = w.vdays[&3].clone();
    let (vk, auth) = (w.vkey(), w.auth());
    let r = engine::close_day(&mut w.v.clone(), vk, &w.pool, &s, None, &auth, w.usdc, w.stock, &mut [&mut vd]);
    assert_err!(r, WrongPool);
    w.close().unwrap();
    w.check();
}

/// Requests for several days (close_day not run in between) are all priced at the latest close, at one NAV.
#[test]
fn close_prices_every_open_day_up_to_the_latest_close_at_once() {
    let mut w = opened(KIND_STABLE, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_member(3);
    let sh = w.shares_of(ALICE);
    w.wd(ALICE, sh / 4).unwrap();
    w.dep(BOB, 200 * USD, 0).unwrap();
    w.settle(3, val(100));
    w.at_member(4);
    w.dep(CAROL, 300 * USD, 0).unwrap();
    w.settle(4, val(100));
    let r = w.close().unwrap();
    assert_eq!(r.days, 2);
    let (d3, d4) = (w.vdays[&3].clone(), w.vdays[&4].clone());
    assert_eq!((d3.priced_at_day, d4.priced_at_day), (4, 4));
    assert_eq!((d3.nav, d3.total_shares), (d4.nav, d4.total_shares));
    assert_eq!(w.owed_of(ALICE), 250 * USD);
    assert_eq!(w.shares_of(BOB) * 3, w.shares_of(CAROL) * 2);
    // sync_member books for clients (anyone); a second sync books nothing (and emits nothing)
    let (sh, owed) = w.sync(ALICE).unwrap().unwrap();
    assert_eq!((sh, owed), (0, 250 * USD));
    assert_eq!(w.members[&ALICE].owed_usdc, 250 * USD);
    assert_eq!(w.sync(ALICE).unwrap(), None);
    assert_eq!(w.sync(BOB).unwrap().unwrap().0, w.members[&BOB].shares);
    w.check();
}

/// A skipped perp day: its vault day is priced at the next settled close; in between close_day waits.
#[test]
fn skipped_day_is_priced_at_the_next_settled_close() {
    let mut w = opened(KIND_STABLE, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.skip(2);
    assert_eq!(w.days[&2].state, DAY_SKIPPED);
    assert_err!(w.close(), NotLatestClose); // last settled (2) is not a settled day
    assert_err!(w.close_with(1, &[2]), NotLatestClose);
    w.settle(3, val(100));
    w.close().unwrap();
    assert_eq!(w.vdays[&2].priced_at_day, 3);
    w.check();
}

// ---------------------------------------------------------------------------------------- stable scenario

/// Stable vault: deposit → close → buy → hedge → a long 2x user matches it → up and down closes: the NAV moves
/// only by funding (no price exposure) → withdraw → exit → claim → close → sell → member claims USDC.
#[test]
fn stable_vault_full_cycle_is_price_neutral() {
    let mut w = opened(KIND_STABLE, 0, 50); // funding 0.5 %/day at full imbalance
    w.at_member(2);
    w.dep(ALICE, 10_000 * USD, 0).unwrap();
    w.dep(BOB, 5_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    assert_eq!(w.v.last_nav, 15_000 * USD);
    // day 3: a user goes long 2x with 200 tokens, before the users' lead window
    w.at_member(3);
    w.pdep(P1, LONG2, 200 * TOK).unwrap();
    // the gap: users are out; the keeper buys 150 tokens at the last close and hedges them all
    w.at_gap(3);
    assert_perr!(w.pdep(P2, LONG2, TOK), UserWindowClosed);
    w.vcredit(); // the perp's permissionless credit opens the vault's position (the keeper pays the rent)
    assert_err!(w.hedge_buy(MALLORY, 15_000 * USD, 150 * TOK), NotKeeper);
    assert_err!(w.buy(KEEPER, 15_000 * USD, 150 * TOK), WrongKind); // never loose stock: only into the hedge
    w.hedge_buy(KEEPER, 15_000 * USD, 150 * TOK).unwrap();
    w.settle(3, val(100));
    w.vcredit();
    assert!((w.nav_true(val(100)) - 15_000e6).abs() < 2.0);
    // +10 %, then −15 %: the matched hedge keeps the NAV ($15,000 of stock would move by $1,500 and $2,300);
    // only funding comes in: 0.5 % × imbalance/total × matched tokens, ≈ 0.1 token on day 4 (longs 200 vs hedge
    // 150) and ≈ 0.18 token on day 5 (the rise moved tokens to the longs: 213.6 vs 136.5)
    let mut after = w.v.last_nav as u128;
    for (d, dollars) in [(4u64, 110u64), (5, 93)] {
        w.at_member(d);
        w.dep(CAROL, USD, 0).unwrap(); // a $1 request so that close_day has a day to price
        w.settle(d, val(dollars));
        w.vcredit();
        let r = w.close().unwrap();
        let gain = r.nav as i128 - after as i128;
        let funding = [10_710_000i128, 16_530_000][(d - 4) as usize]; // computed by hand from the perp's formula
        assert!((gain - funding).abs() < 50_000, "day {d}: NAV moved by {gain}, funding is {funding} (price exposure?)");
        after = w.v.last_nav as u128;
    }
    // alice withdraws everything; the keeper exits a bit more than her part of the hedge
    w.at_member(6);
    let sh = w.shares_of(ALICE);
    w.wd(ALICE, sh).unwrap();
    w.at_gap(6);
    let pos_sh = w.vpos().unwrap().shares;
    assert_err!(w.exit(KEEPER, pos_sh * 7 / 10), NotDesk); // the stable vault's exit needs the desk too
    w.exit_with(KEEPER, Some(DESK), pos_sh * 7 / 10).unwrap();
    w.settle(6, val(93));
    assert_err!(w.close(), ExitUnclaimed); // the vault's filled exit must be claimed first
    let tok = w.vclaim(6).unwrap();
    assert!(tok > 0);
    w.close().unwrap();
    let owed = w.owed_of(ALICE);
    assert!(owed > 10_000 * USD + 10 * USD, "alice earned funding: {owed}");
    assert_err!(w.claim(ALICE), NotYetLiquid); // the vault holds stock, not USDC
    // the keeper sells the claimed stock at the last close; alice is paid in full
    let usd = w.usd_for(tok);
    w.sell(KEEPER, tok, usd).unwrap();
    assert_eq!(w.claim(ALICE).unwrap(), owed);
    assert_err!(w.claim(ALICE), NothingToClaim);
    w.check();
}

// ----------------------------------------------------------------------------------------- stock vault guard

#[test]
fn stock_vault_perp_enter_is_capped_at_1x() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 20 * TOK).unwrap(); // $1,000 + 20 tokens at $100
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_gap(3);
    w.vcredit();
    // holding X in Long 2x and X in USDC is 1x: 10 tokens ($1,000) against $1,000 USDC + 5 % slack
    assert_err!(w.enter(KEEPER, 10 * TOK + TOK / 2 + 1), ExposureTooHigh);
    w.enter(KEEPER, 6 * TOK).unwrap();
    // unbooked entries count: 6 + 4.5 = 10.5 tokens = $1,050 = the limit
    assert_err!(w.enter(KEEPER, 4 * TOK + TOK / 2 + 1), ExposureTooHigh);
    w.enter(KEEPER, 4 * TOK + TOK / 2).unwrap();
    // booked tokens count the same way
    w.settle(3, val(100));
    w.vcredit();
    w.at_member(4);
    w.dep(BOB, 0, TOK).unwrap();
    w.at_gap(4);
    assert_err!(w.enter(KEEPER, TOK), ExposureTooHigh);
    // the stable vault has no such guard
    let mut s = opened(KIND_STABLE, 0, 0);
    s.at_member(2);
    s.dep(ALICE, 1_000 * USD, 0).unwrap();
    s.settle(2, val(100));
    s.close().unwrap();
    s.at_gap(3);
    s.vcredit();
    s.hedge_buy(KEEPER, 1_000 * USD, 10 * TOK).unwrap();
    w.check();
    s.check();
}

#[test]
fn enter_guard_values_the_position_and_owed() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 2_000 * USD, 0).unwrap();
    w.dep(BOB, 1_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_gap(3);
    w.buy(KEEPER, 1_500 * USD, 15 * TOK).unwrap();
    w.vcredit();
    w.enter(KEEPER, 15 * TOK).unwrap(); // $1,500 in Long 2x vs $1,500 USDC
    w.settle(3, val(100));
    w.vcredit();
    // bob withdraws ($1,000 owed) → cash for the guard is $500
    w.at_member(4);
    let sh = w.shares_of(BOB);
    w.wd(BOB, sh).unwrap();
    w.settle(4, val(100));
    w.close().unwrap();
    assert_eq!(w.v.owed_usdc, 1_000 * USD);
    w.at_gap(5);
    w.buy(KEEPER, 100 * USD, TOK).unwrap(); // some loose stock of its own to enter
    assert_err!(w.enter(KEEPER, 1), ExposureTooHigh); // already at 3x the remaining cash
    w.check();
}

// ------------------------------------------------------------------------------------------------- trades

#[test]
fn trade_price_bound_owed_and_desk() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 10_000 * USD, 0).unwrap();
    w.dep(BOB, 10_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_gap(3);
    // buy: at most last close + 3 %
    assert_err!(w.buy(KEEPER, 1_031 * USD, 10 * TOK), PriceOutOfBound);
    w.buy(KEEPER, 1_030 * USD, 10 * TOK).unwrap();
    assert_err!(w.buy(KEEPER, 100 * USD, 0), Zero);
    // sell: at least last close − 3 %
    assert_err!(w.sell(KEEPER, 10 * TOK, 970 * USD - 1), PriceOutOfBound);
    w.sell(KEEPER, 5 * TOK, 485 * USD).unwrap();
    assert_err!(w.sell(KEEPER, 6 * TOK, 600 * USD), NotOwnStock); // more than it holds
    assert_err!(w.sell(DESK, TOK, 100 * USD), NotKeeper);
    w.settle(3, val(100));
    // a buy may not dig into owed USDC
    w.at_member(4);
    let sh = w.shares_of(BOB);
    w.wd(BOB, sh).unwrap();
    w.settle(4, val(100));
    w.close().unwrap();
    let owed = w.v.owed_usdc;
    let free = w.usdc - owed;
    assert_err!(w.buy(KEEPER, free + 1, w.tok_for(free + 1)), SpendsOwed);
    w.buy(KEEPER, free, w.tok_for(free) + 1).unwrap();
    // the admin may trade too (as a keeper); a bound of 0 means exactly the last close
    engine::configure(&mut w.v, &key(ADMIN), Setting::TradeBound(0)).unwrap();
    assert_err!(w.sell(ADMIN, TOK, 100 * USD - 1), PriceOutOfBound);
    w.sell(ADMIN, TOK, 100 * USD).unwrap();
    w.check();
}

#[test]
fn trade_needs_a_close() {
    let mut w = stable();
    w.at_member(1);
    w.dep(ALICE, 100 * USD, 0).unwrap();
    assert_err!(w.buy(KEEPER, 10 * USD, TOK), NoPrice);
    let lv = w.pool.clone();
    assert_err!(engine::check_buy_price(&w.v, &lv, 1, 1), NoPrice);
    assert_err!(engine::check_sell_price(&w.v, &lv, 1, 1), NoPrice);
}

// ----------------------------------------------------------------------------------------------- claims

#[test]
fn claims_never_use_pending_deposits_usdc() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_gap(3);
    w.buy(KEEPER, 1_000 * USD, 10 * TOK).unwrap(); // all USDC to stock
    w.at_member(4);
    let sh = w.shares_of(ALICE);
    w.wd(ALICE, sh).unwrap();
    w.settle(3, val(100));
    w.settle(4, val(100));
    w.close().unwrap();
    // bob's pending $5,000 is in the vault, alice is owed $1,000: not paid from bob's money
    w.at_member(5);
    w.dep(BOB, 5_000 * USD, 0).unwrap();
    assert_eq!(w.usdc, 5_000 * USD);
    assert_err!(w.claim(ALICE), NotYetLiquid);
    // once bob's deposit is priced it is the vault's own: alice can be paid
    w.settle(5, val(100));
    w.close().unwrap();
    assert_eq!(w.claim(ALICE).unwrap(), 1_000 * USD);
    w.check();
}

#[test]
fn claim_books_and_pays_only_what_is_owed() {
    let mut w = opened(KIND_STABLE, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.dep(BOB, 3_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    assert_err!(w.claim(ALICE), NothingToClaim);
    w.at_member(3);
    let sh = w.shares_of(ALICE);
    assert_err!(w.wd(ALICE, sh + 1), InsufficientShares);
    assert_err!(w.wd(ALICE, 0), Zero);
    w.wd(ALICE, sh).unwrap();
    assert_err!(w.claim(ALICE), NothingToClaim); // not priced yet
    w.settle(3, val(100));
    w.close().unwrap();
    assert_err!(w.claim(MALLORY), WrongAccount); // no member account
    let before = w.uu[&ALICE];
    assert_eq!(w.claim(ALICE).unwrap(), 1_000 * USD);
    assert_eq!(w.uu[&ALICE] - before, 1_000 * USD);
    assert_err!(w.claim(ALICE), NothingToClaim);
    assert_eq!(w.v.owed_usdc, 0);
    w.check();
}

// ---------------------------------------------------------------------------------- exits claimed outside

fn with_filled_exit(into_vault: bool) -> (World, u64, u64) {
    let mut w = opened(KIND_STABLE, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_gap(3);
    w.vcredit();
    w.hedge_buy(KEEPER, 1_000 * USD, 10 * TOK).unwrap();
    w.settle(3, val(100));
    w.vcredit();
    w.at_member(4);
    let sh = w.shares_of(ALICE);
    w.wd(ALICE, sh).unwrap();
    w.dep(MALLORY, 1_000 * USD, 0).unwrap(); // the would-be beneficiary of a NAV missing the exit
    w.at_gap(4);
    let ps = w.vpos().unwrap().shares;
    w.exit_with(KEEPER, Some(DESK), ps).unwrap();
    w.settle(4, val(100));
    let tok = w.outsider_claim(4, into_vault);
    (w, 4, tok)
}

/// The perp's claim is permissionless: an outsider claims the vault's exit into another token account of the
/// Authority. Without the record, close_day would price mallory's deposit and alice's exit against a NAV $1,000
/// short. It refuses until the tokens are swept in and the exit resolved.
#[test]
fn exit_claimed_elsewhere_blocks_close_until_swept_and_resolved() {
    let (mut w, d, tok) = with_filled_exit(false);
    assert_eq!(tok, 10 * TOK);
    assert_eq!(w.vpos().unwrap().n_exits, 0);
    assert_err!(w.close(), ExitClaimedElsewhere);
    assert_err!(w.vclaim(d), ExitClaimedElsewhere); // the vault's own claim path cannot drop the record either
    // the keeper's perp actions are blocked too
    w.at_gap(5);
    assert_err!(w.enter(KEEPER, 1), ExitClaimedElsewhere);
    assert_err!(w.exit_with(KEEPER, Some(DESK), 1), ExitClaimedElsewhere);
    // resolving before the tokens are in the vault's account is refused
    assert_err!(w.resolve(d), NotArrived);
    assert_err!(w.resolve(d + 1), UnknownExit);
    w.sweep().unwrap();
    assert_eq!(w.resolve(d).unwrap(), 10 * TOK);
    assert_err!(w.resolve(d), UnknownExit);
    let r = w.close().unwrap();
    assert_eq!(r.nav, 1_000 * USD as u128);
    assert_eq!(w.owed_of(ALICE), 1_000 * USD);
    assert_eq!(w.shares_of(MALLORY) / INITIAL_SHARES, 1_000 * USD as u128); // no windfall
    w.check();
}

/// Claimed by an outsider straight into the vault's stock account: resolvable at once (no sweep).
#[test]
fn exit_claimed_into_the_vault_account_resolves_without_sweep() {
    let (mut w, d, _) = with_filled_exit(true);
    assert_err!(w.close(), ExitClaimedElsewhere);
    assert_err!(w.sweep(), Zero);
    w.resolve(d).unwrap();
    w.close().unwrap();
    w.check();
}

/// A donation into the vault's account can satisfy resolve_exit for an exit stranded elsewhere — but it costs the
/// donor at least what the NAV is understated by, so it is no way to dilute anyone (and the stranded tokens can
/// still be swept in later, to everyone's benefit).
#[test]
fn a_donation_masking_a_stranded_exit_costs_more_than_it_takes() {
    let (mut w, d, tok) = with_filled_exit(false);
    w.stock += tok; // mallory donates exactly the stranded amount
    w.resolve(d).unwrap();
    let r = w.close().unwrap();
    assert!((r.nav as i128 - 1_000 * USD as i128).abs() <= 1); // the donation stands in for the stranded tokens
    w.sweep().unwrap(); // ...which still arrive later
    w.check();
}

/// Stock that arrives through the vault (a member's deposit, a desk trade, a cancel refund) is explained by the
/// ledger, so it can never stand in for an exit stranded outside: a depositor cannot pass off their own pending
/// stock as the exit's tokens and then be priced against a NAV short by the exit.
#[test]
fn a_pending_stock_deposit_cannot_stand_in_for_a_stranded_exit() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 2_000 * USD, 10 * TOK).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_gap(3);
    w.vcredit();
    w.enter(KEEPER, 10 * TOK).unwrap();
    w.settle(3, val(100));
    w.vcredit();
    w.at_member(4);
    let sh = w.shares_of(ALICE);
    w.wd(ALICE, sh / 2).unwrap();
    w.at_gap(4);
    let ps = w.vpos().unwrap().shares;
    w.exit(KEEPER, ps).unwrap();
    w.settle(4, val(100));
    let tok = w.outsider_claim(4, false);
    // mallory deposits more stock than the stranded exit, then tries to resolve it with her own tokens
    w.at_member(5);
    w.dep(MALLORY, 0, tok + TOK).unwrap();
    w.buy(KEEPER, 100 * USD, TOK).unwrap(); // a desk trade is explained too
    assert_err!(w.resolve(4), NotArrived);
    assert_eq!(w.v.stock_ledger, w.stock);
    w.sweep().unwrap();
    w.resolve(4).unwrap();
    w.close().unwrap();
    w.check();
}

#[test]
fn vault_claim_path_and_record() {
    let mut w = opened(KIND_STABLE, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_gap(3);
    w.vcredit();
    w.hedge_buy(KEEPER, 1_000 * USD, 10 * TOK).unwrap();
    w.settle(3, val(100));
    w.vcredit();
    w.at_gap(4);
    let one = w.vpos().unwrap().shares / 10; // a token's worth of hedge shares
    w.exit_with(KEEPER, Some(DESK), one).unwrap();
    w.exit_with(ADMIN, None, 2 * one).unwrap(); // same day: merged, as in the perp (the admin needs no desk)
    assert_eq!((w.v.n_pexits, w.v.pexits[0].day, w.v.pexits[0].red), (1, 4, 3 * one));
    assert_perr!(w.vclaim(4), NotSettled);
    w.settle(4, val(100));
    assert_err!(w.vclaim(5), UnknownExit); // no such exit: refused before the perp is called
    let pos = w.vpos().unwrap();
    let s4 = w.days[&4].clone();
    assert_err!(engine::resolve_exit(&mut w.v.clone(), &pos, &s4, 4, w.stock), ExitNotClaimed); // still claimable
    assert_eq!(w.vclaim(4).unwrap(), 3 * TOK);
    assert_eq!(w.v.n_pexits, 0);
    assert_eq!(w.v.stock_ledger, w.stock);
    // a record that does not match the position (any field) is out of sync
    let mut v2 = w.v.clone();
    let mut p2 = w.vpos().unwrap();
    p2.n_exits = 1;
    p2.exits[0] = sharepot_perp::state::Exit { day: 9, red: 5, red_gen: 0, exempt: false };
    assert_err!(engine::exits_in_sync(&v2, &p2), ExitClaimedElsewhere);
    engine::mirror_exits(&mut v2, &p2);
    engine::exits_in_sync(&v2, &p2).unwrap();
    p2.exits[0].red = 6;
    assert_err!(engine::exits_in_sync(&v2, &p2), ExitClaimedElsewhere);
    w.check();
}

#[test]
fn resolve_needs_the_settled_day_that_filled_the_exit() {
    let (mut w, d, _) = with_filled_exit(true);
    let pos = w.vpos().unwrap();
    let s3 = w.days[&3].clone();
    assert_err!(engine::resolve_exit(&mut w.v, &pos, &s3, d, w.stock), NotSettled);
    let mut other = w.days[&4].clone();
    other.pool = Pubkey::new_from_array([9; 32]);
    assert_err!(engine::resolve_exit(&mut w.v, &pos, &other, d, w.stock), WrongPool);
    w.resolve(d).unwrap();
}

#[test]
fn too_many_open_days() {
    let mut w = opened(KIND_STABLE, 0, 0);
    for (d, u) in [(2u64, ALICE), (3, BOB), (4, CAROL), (5, MALLORY)] {
        w.at_member(d);
        w.dep(u, 10 * USD, 0).unwrap();
        w.skip(d); // no close: every day stays open
    }
    w.at_member(6);
    assert_err!(w.dep(P1, 10 * USD, 0), TooManyOpenDays);
    w.settle(6, val(100));
    assert_eq!(w.close().unwrap().days, 4);
    w.at_member(7);
    w.dep(P1, 10 * USD, 0).unwrap();
    w.check();
}

// ------------------------------------------------------------------------------------------------ keeper

#[test]
fn keeper_perp_actions_need_every_earlier_day_closed() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 10 * TOK).unwrap();
    w.at_gap(2);
    w.dep(BOB, 1_000 * USD, 0).unwrap(); // day 3
    w.vcredit();
    w.settle(2, val(100));
    // day 3's perp window: vault day 2 is settled (priceable) but still open → no perp action into day 3
    w.at_gap(3);
    assert_err!(w.enter(KEEPER, TOK), EarlierDayOpen);
    assert_err!(w.exit(KEEPER, 1), EarlierDayOpen);
    assert_err!(w.cancel(ADMIN, 0), EarlierDayOpen);
    w.close().unwrap(); // prices day 2 (day 3 stays open: ≤ cur is fine)
    w.enter(KEEPER, TOK).unwrap();
    assert_err!(w.enter(MALLORY, TOK), NotKeeper);
    assert_err!(w.exit(MALLORY, 1), NotKeeper);
    assert_err!(w.cancel(MALLORY, 0), NotAdmin);
    assert_err!(w.cancel(KEEPER, 0), NotAdmin); // the keeper never takes an entry back (each cancel keeps a fee)
    // the admin's emergency cancel takes the entry back into the vault's stock account
    let s0 = w.stock;
    assert_eq!(w.cancel(ADMIN, 0).unwrap(), TOK);
    assert_eq!(w.stock, s0 + TOK);
    // an entry that is filled but not credited blocks the close; credit is permissionless
    w.enter(KEEPER, 2 * TOK).unwrap();
    w.settle(3, val(100));
    assert_err!(w.close(), EntryUnbooked);
    w.vcredit();
    w.close().unwrap();
    w.check();
}

// ---------------------------------------------------------------------------------------------- treasury

/// With the stable vault's Authority as the pool's treasury its hedge entry pays no fee, and every fee (hedge
/// shares, first waiting in the pool, then swept into its position by the next credit) counts in its NAV.
#[test]
fn treasury_stable_vault_enters_fee_free_and_counts_fee_shares() {
    let mut w = opened(KIND_STABLE, 10, 0);
    perp::configure(&mut w.pool, &key(ADMIN), perp::Setting::Treasury(auth_key(KIND_STABLE))).unwrap();
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_member(3);
    w.pdep(P1, LONG2, 100 * TOK).unwrap(); // pays 0.1 % = 0.1 token
    w.at_gap(3);
    w.vcredit();
    w.hedge_buy(KEEPER, 1_000 * USD, 10 * TOK).unwrap();
    w.settle(3, val(100));
    // the vault's 10 tokens went in fee-free (the treasury's bucket), P1's 100 paid the fee
    let b = w.days[&3].batches[HEDGE as usize];
    assert_eq!((b[0].dep_in, b[1].dep_in), (0, 10 * TOK as u128));
    let t = w.pool.tiers[HEDGE as usize];
    assert_eq!(b[1].shares_out * t.held / t.shares, 10 * TOK as u128);
    assert_eq!(w.pool.fee_shares * t.held / t.shares, (TOK / 10) as u128);
    w.vcredit(); // books the entry and sweeps the waiting fee shares into the vault's position
    assert_eq!(w.pool.fee_shares, 0);
    // day 4: another fee (0.2 token) waits in the pool; it counts in the NAV without a credit
    w.at_member(4);
    w.pdep(P2, LONG2, 200 * TOK).unwrap();
    w.dep(BOB, USD, 0).unwrap();
    w.settle(4, val(100));
    assert!(w.pool.fee_shares != 0);
    let r = w.close().unwrap();
    // 10 + 0.1 + 0.2 tokens at $100
    assert!((r.nav as i128 - 1_030 * USD as i128).abs() <= 1, "nav {}", r.nav);
    w.vcredit();
    assert!((w.nav_true(val(100)) - 1_031e6).abs() < 2.0); // + bob's dollar, now priced
    w.check();
}

/// The stock vault never counts fee shares (they are hedge shares, not its tier).
#[test]
fn fee_shares_count_only_for_a_hedge_vault_that_is_treasury() {
    let w = opened(KIND_STOCK, 10, 0);
    let mut pool = w.pool.clone();
    pool.treasury = auth_key(KIND_STOCK);
    pool.fee_shares = 1_000;
    pool.tiers[LONG2 as usize].shares = 10;
    pool.tiers[LONG2 as usize].held = 10;
    assert_eq!(engine::pos_tokens(&w.v, &pool, None, &auth_key(KIND_STOCK)).unwrap(), (0, 0));
    let s = stable();
    let mut pool = s.pool.clone();
    pool.fee_shares = 1_000;
    pool.tiers[HEDGE as usize].shares = 10;
    pool.tiers[HEDGE as usize].held = 30;
    assert_eq!(engine::pos_tokens(&s.v, &pool, None, &auth_key(KIND_STABLE)).unwrap(), (0, 0)); // not treasury
    pool.treasury = auth_key(KIND_STABLE);
    assert_eq!(engine::pos_tokens(&s.v, &pool, None, &auth_key(KIND_STABLE)).unwrap(), (3_000, 3_000));
    pool.fee_gen = 1; // an older generation: worthless
    assert_eq!(engine::pos_tokens(&s.v, &pool, None, &auth_key(KIND_STABLE)).unwrap(), (0, 0));
}

// --------------------------------------------------------------------------------------------- insolvency

/// A NAV below zero freezes pricing — also with no shares outstanding (nobody's new deposit fills the hole).
#[test]
fn insolvent_vault_refuses_to_price_even_with_no_shares() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 0, 10 * TOK).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_member(3);
    let sh = w.shares_of(ALICE);
    w.wd(ALICE, sh).unwrap(); // everyone leaves: $1,000 owed, the vault holds 10 tokens
    w.settle(3, val(100));
    w.close().unwrap();
    assert_eq!(w.v.total_shares, 0);
    w.at_member(4);
    w.dep(BOB, 1_000 * USD, 0).unwrap();
    w.settle(4, val(98)); // the stock fell before the keeper sold: $980 for $1,000 owed
    assert_err!(w.close(), Insolvent);
    assert_err!(w.claim(ALICE), NotYetLiquid); // bob's USDC is not used for alice
    // USDC sent straight to the vault's account is not on its books: still insolvent
    w.gift_usdc(20 * USD);
    assert_err!(w.close(), Insolvent);
    // the admin's top_up (only the admin): pricing goes on, bob gets $1,000 of shares
    assert_err!(w.top_up(KEEPER, 20 * USD), NotAdmin);
    w.top_up(ADMIN, 20 * USD).unwrap();
    w.close().unwrap();
    assert_eq!(w.shares_of(BOB), 1_000 * USD as u128 * INITIAL_SHARES);
    w.check();
}

#[test]
fn share_price_collapse_is_insolvent_not_an_overflow() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 0, 10 * TOK).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_member(3);
    w.dep(BOB, 1_000 * USD, 0).unwrap();
    w.settle(3, 1); // the stock is worth (almost) nothing
    assert_err!(w.close(), Insolvent);
}

// ----------------------------------------------------------------------------------------------- extremes

/// Near-maximal amounts and values: every path returns Ok or a clean error, never a panic.
#[test]
fn extremes_never_panic() {
    for kind in [KIND_STABLE, KIND_STOCK] {
        let mut w = World::new(kind, 100, 100);
        w.at_member(1);
        w.settle(1, sharepot_perp::state::MAX_VALUE);
        for u in [ALICE, BOB] {
            w.uu.insert(u, u64::MAX);
            w.us.insert(u, u64::MAX);
        }
        w.at_member(2);
        let _ = w.dep(ALICE, u64::MAX / 2, 0);
        let _ = w.dep(BOB, 1_000_000_000_000 * USD, if kind == KIND_STOCK { 1 } else { 0 });
        let _ = w.dep(BOB, u64::MAX, u64::MAX);
        w.settle(2, sharepot_perp::state::MAX_VALUE);
        let _ = w.close();
        w.at_member(3);
        let sh = w.shares_of(BOB);
        let _ = w.wd(BOB, sh);
        let _ = w.wd(BOB, u128::MAX);
        w.settle(3, 1);
        let _ = w.close();
        let _ = w.claim(BOB);
        let _ = engine::enter_guard(&w.v, &w.pool, &w.new_pos(auth_key(kind), w.tier()), u64::MAX, u64::MAX, u64::MAX);
        let _ = engine::check_buy_price(&w.v, &w.pool, u64::MAX, u64::MAX);
        let _ = engine::check_sell_price(&w.v, &w.pool, u64::MAX, u64::MAX);
        w.check();
    }
}

// --------------------------------------------------------------------------------------------------- fuzz

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e3779b97f4a7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: u64) -> u64 {
        if n == 0 {
            0
        } else {
            self.next() % n
        }
    }
}

/// Only these refusals are expected from a random but well-formed sequence.
fn allowed(r: &Result<impl std::fmt::Debug>, ok: &[VaultError], perp_ok: &[PerpError]) -> bool {
    match r {
        Ok(_) => true,
        Err(anchor_lang::error::Error::AnchorError(e)) => {
            ok.iter().any(|&x| verr(x) == e.error_code_number) || perp_ok.iter().any(|&x| perr(x) == e.error_code_number)
        }
        Err(_) => false,
    }
}

/// Random members (deposits, withdrawals, claims), random perp users on both sides, a random but legal keeper
/// (trades anywhere in the bound, entries/exits/cancels), random closes (moves up to ±40 %, skips), outsiders
/// claiming the vault's exits; then everyone leaves. After every step invariants 2/3 and the bookkeeping hold;
/// every pricing is checked against the independent NAV (pro-rata, invariant 4); every stock-vault entry is
/// re-checked against 1x (invariant 5); at the end every member is paid in full, the vault never paid more than
/// the members' pro-rata shares of NAV, and what is left is rounding dust.
#[test]
fn fuzz_members_keeper_and_closes() {
    let members = [ALICE, BOB, CAROL, MALLORY];
    // how much actually happened, over all seeds (a fuzz that is refused everywhere tests nothing)
    let mut n: BTreeMap<&str, u64> = BTreeMap::new();
    let mut tick = |k: &'static str, ok: bool| {
        if ok {
            *n.entry(k).or_default() += 1
        }
    };
    for seed in 0..120u64 {
        let kind = (seed % 2) as u8;
        let mut w = World::new(kind, (seed % 3 * 10) as u16, (seed % 4 * 10) as u16);
        if kind == KIND_STABLE && seed % 4 == 0 {
            perp::configure(&mut w.pool, &key(ADMIN), perp::Setting::Treasury(auth_key(KIND_STABLE))).unwrap();
        }
        // the turnover cap: the default, 100 % and the maximum
        let bps = [DEFAULT_TURNOVER_BPS, 10_000, MAX_TURNOVER_BPS][(seed / 2 % 3) as usize];
        engine::configure(&mut w.v, &key(ADMIN), Setting::Turnover(bps)).unwrap();
        let mut rng = Rng(seed * 7919 + 1);
        let mut value = val(100);
        w.at_member(1);
        w.pdep(P1, LONG2, 500 * TOK).unwrap();
        w.pdep(P2, SHORT1, 300 * TOK).unwrap();
        w.settle(1, value);
        let mut donated = 0u128;
        let last_day = 22u64;
        for day in 2..=last_day {
            // ---- members and perp users, inside the member window
            w.at_member(day);
            for &u in &members {
                let r = rng.next();
                let res = match r % 6 {
                    0 | 1 => {
                        let usdc = rng.below(20_000 * USD) + if r % 3 == 0 { 0 } else { USD };
                        let stock = if kind == KIND_STOCK && r % 2 == 0 { rng.below(150 * TOK) } else { 0 };
                        w.dep(u, usdc, stock).map(|_| ())
                    }
                    2 => {
                        let have = w.shares_of(u);
                        if have == 0 {
                            Ok(())
                        } else {
                            w.wd(u, 1 + rng.next() as u128 % have).map(|_| ())
                        }
                    }
                    3 => w.claim(u).map(|_| ()),
                    _ => Ok(()),
                };
                tick(["deposit", "deposit", "withdraw", "claim", "-", "-"][(r % 6) as usize], res.is_ok() && r % 6 < 4);
                assert!(
                    allowed(&res, &[VaultError::TooSmall, VaultError::PendingOtherDay, VaultError::TooManyOpenDays, VaultError::NothingToClaim, VaultError::NotYetLiquid, VaultError::Zero, VaultError::WrongAccount], &[]),
                    "seed {seed} day {day} member {u}: {res:?}"
                );
                w.check();
            }
            for &(u, tier) in &[(P1, LONG2), (P2, SHORT1), (P3, LONG3), (P3, SHORT2)] {
                let r = rng.next();
                let res = if r % 3 == 0 {
                    w.pdep(u, tier, 1 + rng.below(80 * TOK)).map(|_| ())
                } else if r % 3 == 1 {
                    let have = w.pshares(u, tier);
                    if have == 0 { Ok(()) } else { w.pred(u, tier, 1 + rng.next() as u128 % have).map(|_| ()) }
                } else {
                    Ok(())
                };
                assert!(allowed(&res, &[], &[PerpError::TooManyPending, PerpError::InsufficientShares]), "seed {seed} day {day} perp user: {res:?}");
            }
            // ---- keeper, in the gap
            w.at_gap(day);
            if rng.next() % 2 == 0 {
                let _ = w.close(); // may have something to price, may not
            }
            if w.vpos().is_none() {
                w.vcredit();
            }
            let k = rng.next();
            let bound = w.v.trade_bound_bps as u64;
            let res: Result<()> = match k % 5 {
                0 | 1 => {
                    // buy with some of its own USDC at a random price inside the bound (the stable vault: into its
                    // hedge, in the same instruction)
                    let free = (w.usdc.min(w.v.usdc_ledger) as u128).saturating_sub(w.v.owed_usdc as u128 + w.v.pending_usdc as u128) as u64;
                    let spend = rng.below(free / 2 + 1);
                    let out = w.tok_for(spend) * (10_000 - rng.below(bound + 1)) / 10_000 + 1;
                    if spend == 0 {
                        Ok(())
                    } else if kind == KIND_STABLE {
                        let r = w.hedge_buy(KEEPER, spend, out).map(|_| ());
                        tick("hedge buy", r.is_ok());
                        r
                    } else {
                        w.buy(KEEPER, spend, out)
                    }
                }
                2 => {
                    let amt = rng.below(w.stock / 2 + 1);
                    let out = w.usd_for(amt) * (10_000 + rng.below(bound + 1)) / 10_000 + 1;
                    if amt == 0 {
                        Ok(())
                    } else if kind == KIND_STABLE && k % 3 == 0 {
                        let r = w.desk_sell(DESK, amt, out); // the desk alone takes the stable vault's loose stock
                        tick("desk sell", r.is_ok());
                        r
                    } else {
                        w.sell(KEEPER, amt, out)
                    }
                }
                _ => Ok(()),
            };
            tick("trade", res.is_ok() && k % 5 < 3);
            tick("trade refused (price)", is_verr(&res, VaultError::PriceOutOfBound));
            tick("trade refused (turnover)", is_verr(&res, VaultError::TurnoverCap));
            assert!(
                allowed(&res, &[VaultError::SpendsOwed, VaultError::PriceOutOfBound, VaultError::NoPrice, VaultError::TurnoverCap, VaultError::EarlierDayOpen, VaultError::NotOwnStock], &[PerpError::TooManyPending]),
                "seed {seed} day {day} trade: {res:?}"
            );
            let p = rng.next();
            let res: Result<()> = match p % 5 {
                0 | 1 => {
                    let own = w.stock.min(w.v.stock_ledger).saturating_sub(w.v.pending_stock);
                    let amt = 1 + rng.below(own + 1);
                    let r = w.enter(KEEPER, amt.min(own.max(1))).map(|_| ());
                    if r.is_ok() && kind == KIND_STOCK {
                        // invariant 5, recomputed: Long 2x tokens (booked + unbooked) ≤ own USDC × (1 + slack), own
                        // USDC = what the books hold − owed − members' pending deposits
                        let pos = w.vpos().unwrap();
                        let t = w.pool.tiers[w.tier() as usize];
                        let booked = if pos.gen == t.gen && t.shares != 0 { pos.shares as f64 * t.held as f64 / t.shares as f64 } else { 0.0 };
                        let unb: f64 = pos.entries[..pos.n_entries as usize].iter().map(|e| e.dep as f64).sum();
                        let exposure = (booked + unb) * px(w.pool.last_value);
                        let cash = (w.usdc.min(w.v.usdc_ledger) as f64 - w.v.owed_usdc as f64 - w.v.pending_usdc as f64).max(0.0);
                        assert!(exposure <= cash * 1.05 + 1.0, "seed {seed} day {day}: 1x broken {exposure} vs {cash}");
                    }
                    r
                }
                2 => {
                    let have = w.vpos().map(|p| p.shares).unwrap_or(0);
                    if have == 0 { Ok(()) } else { w.exit_with(KEEPER, Some(DESK), 1 + rng.next() as u128 % have).map(|_| ()) }
                }
                3 => {
                    // the keeper may not take an entry back (F-D); the admin may, in an emergency
                    assert!(is_verr(&w.cancel(KEEPER, 0), VaultError::NotAdmin));
                    w.cancel(ADMIN, rng.below(TOK)).map(|_| ())
                }
                _ => Ok(()),
            };
            tick(["perp enter", "perp enter", "perp exit", "perp cancel", "-"][(p % 5) as usize], res.is_ok() && p % 5 < 4);
            tick("perp enter refused (1x)", is_verr(&res, VaultError::ExposureTooHigh));
            tick("perp enter refused (not own stock)", is_verr(&res, VaultError::NotOwnStock));
            assert!(
                allowed(&res, &[VaultError::EarlierDayOpen, VaultError::ExposureTooHigh, VaultError::NotOwnStock], &[PerpError::NothingToCancel, PerpError::TooManyPending, PerpError::InsufficientShares, PerpError::Zero]),
                "seed {seed} day {day} perp action: {res:?}"
            );
            w.check();
            // ---- the close
            let mv = rng.next();
            value = if mv % 13 == 0 {
                value * 60 / 100
            } else if mv % 17 == 0 {
                value * 140 / 100
            } else if mv % 2 == 0 {
                value * (10_000 + mv % 600) / 10_000
            } else {
                value * (10_000 - mv % 600) / 10_000
            };
            value = value.clamp(val(1), val(10_000));
            if mv % 23 == 0 && day < last_day {
                w.skip(day);
                continue;
            }
            w.settle(day, value);
            // users claim/credit, the vault's exits are claimed (sometimes by an outsider, sometimes elsewhere)
            w.vcredit();
            let exits: Vec<u64> = w.vpos().map(|p| p.exits[..p.n_exits as usize].iter().map(|x| x.day).collect()).unwrap_or_default();
            for d in exits {
                if w.settled_for(d).is_none() {
                    continue;
                }
                let how = rng.next() % 4;
                tick(["exit claimed elsewhere", "exit claimed into the vault", "perp claim", "perp claim"][how as usize], true);
                match how {
                    0 => {
                        w.outsider_claim(d, false);
                        let c = w.close();
                        assert!(is_verr(&c, VaultError::ExitClaimedElsewhere) || is_verr(&c, VaultError::ExitUnclaimed), "{c:?}");
                        w.sweep().unwrap();
                        w.resolve(d).unwrap();
                    }
                    1 => {
                        w.outsider_claim(d, true);
                        w.resolve(d).unwrap();
                    }
                    _ => {
                        w.vclaim(d).unwrap();
                    }
                }
            }
            for &(u, tier) in &[(P1, LONG2), (P2, SHORT1), (P3, LONG3), (P3, SHORT2)] {
                let ex: Vec<u64> = w.ppos.get(&(key(u), tier)).map(|p| p.exits[..p.n_exits as usize].iter().map(|x| x.day).collect()).unwrap_or_default();
                for d in ex {
                    if w.settled_for(d).is_some() {
                        w.pclaim_user(u, tier, d).unwrap();
                    }
                }
            }
            let r = w.close();
            tick("close", r.is_ok());
            if is_verr(&r, VaultError::Insolvent) {
                tick("insolvent → top-up", true);
                // an admin top-up (only possible when every share was redeemed into owed USDC before a fall)
                let top = (-w.nav_true(value)).max(0.0) as u64 + 10 * USD;
                w.top_up(ADMIN, top).unwrap();
                donated += top as u128;
                w.close().unwrap();
            } else {
                assert!(allowed(&r, &[VaultError::NothingToClose], &[]), "seed {seed} day {day} close: {r:?}");
            }
            w.check();
        }
        // ---- everyone leaves: withdraw all, the keeper unwinds, the stock is sold at the last close
        let mut d = w.pool.last_settled + 1;
        for _ in 0..4 {
            w.at_member(d);
            for &u in &members {
                let have = w.shares_of(u);
                if have != 0 {
                    let r = w.wd(u, have);
                    assert!(allowed(&r, &[VaultError::PendingOtherDay], &[]), "seed {seed} unwind wd: {r:?}");
                }
            }
            w.at_gap(d);
            let _ = w.close();
            if let Some(p) = w.vpos() {
                let _ = w.cancel(ADMIN, 0);
                if p.shares != 0 {
                    let _ = w.exit_with(KEEPER, Some(DESK), p.shares);
                }
            }
            w.settle(d, value);
            w.vcredit();
            let exits: Vec<u64> = w.vpos().map(|p| p.exits[..p.n_exits as usize].iter().map(|x| x.day).collect()).unwrap_or_default();
            for e in exits {
                w.vclaim(e).unwrap();
            }
            let r = w.close();
            if is_verr(&r, VaultError::Insolvent) {
                let top = (-w.nav_true(value)).max(0.0) as u64 + 10 * USD;
                w.top_up(ADMIN, top).unwrap();
                donated += top as u128;
                w.close().unwrap();
            }
            if w.stock != 0 {
                // sell it all if the cap allows, else just what members are owed (exempt from the cap; rounded up)
                let s = w.stock;
                let r = w.sell(KEEPER, s, ((s as f64 * px(w.pool.last_value)).ceil() as u64).max(1)); // the desk rounds up
                if is_verr(&r, VaultError::TurnoverCap) {
                    let short = (w.v.owed_usdc + w.v.pending_usdc).saturating_sub(w.usdc.min(w.v.usdc_ledger));
                    if short != 0 {
                        let need = ((short as f64 / px(w.pool.last_value)).ceil() as u64).min(s);
                        let out = (need as f64 * px(w.pool.last_value)).ceil() as u64;
                        w.sell(KEEPER, need, out.max(short).max(1)).unwrap();
                    }
                } else {
                    r.unwrap();
                }
            }
            for &u in &members {
                let r = w.claim(u);
                assert!(allowed(&r, &[VaultError::NothingToClaim, VaultError::WrongAccount], &[]), "seed {seed} unwind claim: {r:?}");
            }
            w.check();
            d += 1;
        }
        // everyone is out and paid
        for &u in &members {
            let m = w.member(u);
            assert_eq!((w.shares_of(u), w.owed_of(u), m.dep_day, m.red_day), (0, 0, 0, 0), "seed {seed} member {u} still in");
        }
        // what members were owed is paid; the vault keeps < 1 raw unit per member booking (floor) as owed dust
        let priced = w.vdays.values().filter(|d| d.priced && d.red_shares != 0).count() as u64;
        assert!(w.v.owed_usdc <= priced * members.len() as u64, "seed {seed}: owed dust {}", w.v.owed_usdc);
        assert_eq!((w.v.pending_usdc, w.v.pending_stock, w.v.queued_shares), (0, 0, 0));
        // members were never paid more than their pro-rata NAV at the closes that priced them
        assert!(w.paid_out as f64 <= w.claims_bound + 1.0 * w.vdays.len() as f64, "seed {seed}: paid {} > pro-rata {}", w.paid_out, w.claims_bound);
        // what is left is dust (shares whose holders rounded down, a donation/top-up, the perp's own rounding)
        let left = w.nav_true(value) + w.side as f64 * px(value);
        assert!(left >= -1.0, "seed {seed}: vault short by {left}");
        assert!(left <= donated as f64 + 1_000.0, "seed {seed}: {left} left behind (donated {donated})");
        tick("seed fully unwound", true);
    }
    println!("fuzz activity: {n:?}");
    for (k, min) in [("deposit", 2_000), ("withdraw", 500), ("claim", 100), ("close", 1_000), ("trade", 500), ("perp enter", 300),
        ("perp exit", 100), ("exit claimed elsewhere", 10), ("perp enter refused (1x)", 10), ("seed fully unwound", 120),
        ("hedge buy", 100), ("perp cancel", 50), ("desk sell", 20)]
    {
        assert!(n.get(k).copied().unwrap_or(0) >= min, "fuzz did too little {k}: {:?}", n.get(k));
    }
}

mod audit;

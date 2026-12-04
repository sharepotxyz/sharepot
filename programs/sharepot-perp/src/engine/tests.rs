//! Native tests of the perp engine with a simulated chain (clock, token balances, accounts). They port
//! evm/test/SharePotPerp.t.sol case by case (the tier numbers differ: the Solana pool adds long 3x as tier 0), add
//! the long-3x cases, check the worked examples of perps/DESIGN.md, and run a random sequence that checks the
//! vault always covers what the tiers hold.
//!
//! `World` does what the instruction handlers in lib.rs do (move tokens, pick the current day and the settled days
//! to pass, revert everything on an error) and nothing else; the money logic is all engine code.

use super::*;
use crate::engine;
use std::collections::BTreeMap;

type U = u8;
const ADMIN: U = 0;
const OPERATOR: U = 1;
const GUARDIAN: U = 2;
const TREASURY: U = 3;
const ALICE: U = 4;
const BOB: U = 5;
const CAROL: U = 6;
const DAVE: U = 7;
const MALLORY: U = 8;
const W1: U = 10;
const W2: U = 11;
const W3: U = 12;

const LONG3: u8 = 0;
const LONG2: u8 = 1;
const HEDGE: u8 = 2;
const SHORT1: u8 = 3;
const SHORT2: u8 = 4;

const T0: i64 = 1_700_000_000;
const DAYS: i64 = 86_400;
const DISPUTE: i64 = 6 * 3600;
const ONE: u64 = 100_000_000; // SPYx has 8 decimals
const P100: u64 = 100 * ONE; // token value $100 (8-decimal fixed point)

fn key(u: U) -> Pubkey {
    Pubkey::new_from_array([u + 1; 32])
}
fn pool_key() -> Pubkey {
    Pubkey::new_from_array([200; 32])
}

fn code<T: std::fmt::Debug>(r: Result<T>) -> u32 {
    match r {
        Err(anchor_lang::error::Error::AnchorError(e)) => e.error_code_number,
        Err(e) => panic!("not an AnchorError: {e:?}"),
        Ok(v) => panic!("expected an error, got Ok({v:?})"),
    }
}
fn perr(e: PerpError) -> u32 {
    e as u32 + anchor_lang::error::ERROR_CODE_OFFSET
}
macro_rules! assert_err {
    ($e:expr, $code:ident) => {
        assert_eq!(code($e), perr(PerpError::$code), "expected {}", stringify!($code))
    };
}
fn approx(a: u128, b: u128, tol: u128, what: &str) {
    let d = if a > b { a - b } else { b - a };
    assert!(d <= tol, "{what}: {a} vs {b} (tolerance {tol})");
}

#[derive(Clone)]
struct World {
    pool: Pool,
    days: BTreeMap<u64, Day>,
    pos: BTreeMap<(U, u8), Position>,
    bal: BTreeMap<U, u128>,
    vault: u128,
    now: i64,
}

impl World {
    /// The Solana launch layout: long 3x, long 2x, hedge, short 1x, short 2x; 30 daily cutoffs from T0.
    fn new(fee_bps: u16, funding_bps: u16) -> World {
        let specs = [(2u8, true), (1, true), (1, false), (2, false), (3, false)];
        let mut pool = Pool {
            admin: key(ADMIN),
            operator: key(OPERATOR),
            guardian: key(GUARDIAN),
            treasury: key(TREASURY),
            fee_bps,
            funding_bps,
            max_move_bps: 5_000,
            dispute_window_secs: DISPUTE,
            hedge_tier: HEDGE,
            n_tiers: 5,
            open_epoch: 1,
            ..Default::default()
        };
        let ts: Vec<engine::TierSpec> = specs.iter().map(|&(c, l)| engine::TierSpec { c, is_long: l }).collect();
        engine::validate_config(fee_bps, funding_bps, &ts, HEDGE).unwrap();
        for (i, &(c, l)) in specs.iter().enumerate() {
            pool.tiers[i] = Tier { c, is_long: l, ..Default::default() };
        }
        let mut w = World { pool, days: BTreeMap::new(), pos: BTreeMap::new(), bal: BTreeMap::new(), vault: 0, now: T0 };
        for u in [ALICE, BOB, CAROL, DAVE, TREASURY] {
            w.bal.insert(u, 1_000_000 * ONE as u128);
        }
        for i in 0..30 {
            w.schedule(OPERATOR, T0 + (i + 1) * DAYS).unwrap();
        }
        w
    }

    fn mint(&mut self, u: U, amt: u128) {
        *self.bal.entry(u).or_default() += amt;
    }

    /// Runs `f`; on an error every change is undone (a failed transaction).
    fn atomic<T>(&mut self, f: impl FnOnce(&mut World) -> Result<T>) -> Result<T> {
        let snap = self.clone();
        let r = f(self);
        if r.is_err() {
            *self = snap;
        }
        r
    }

    fn warp(&mut self, t: i64) {
        self.now = t;
    }

    fn schedule(&mut self, signer: U, cutoff: i64) -> Result<u64> {
        self.atomic(|w| {
            let mut d = Day::default();
            let n = engine::schedule(&mut w.pool, &key(signer), pool_key(), &mut d, 0, cutoff, w.now)?;
            w.days.insert(n, d);
            Ok(n)
        })
    }

    fn cutoff(&self, d: u64) -> i64 {
        self.days[&d].cutoff
    }

    /// The day a client would pass: the one with prev_cutoff <= now < cutoff (else the last one, which fails).
    fn current_day_no(&self) -> u64 {
        self.days
            .values()
            .find(|d| d.prev_cutoff <= self.now && self.now < d.cutoff)
            .map(|d| d.day)
            .unwrap_or(self.pool.last_scheduled.max(1))
    }

    fn settled_for(&self, d: u64) -> Option<Day> {
        self.days.values().find(|s| s.fills(d)).cloned()
    }

    /// The settled days a client passes so that the position's filled entries get booked.
    fn book_days(&self, u: U, tier: u8) -> Vec<Day> {
        let mut v: Vec<Day> = Vec::new();
        if let Some(p) = self.pos.get(&(u, tier)) {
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

    fn take_pos(&mut self, u: U, tier: u8, create: bool) -> Option<Position> {
        match self.pos.remove(&(u, tier)) {
            Some(p) => Some(p),
            None if create => Some(Position {
                pool: pool_key(),
                owner: key(u),
                tier,
                gen: self.pool.tiers[tier as usize].gen,
                ..Default::default()
            }),
            None => None,
        }
    }

    fn dep(&mut self, u: U, tier: u8, amt: u64) -> Result<u64> {
        self.atomic(|w| {
            require!(amt != 0, PerpError::Zero);
            require!((tier as usize) < w.pool.n_tiers as usize, PerpError::BadTier);
            let book = w.book_days(u, tier);
            let mut pos = w.take_pos(u, tier, true).unwrap();
            let b = w.bal.entry(u).or_default();
            assert!(*b >= amt as u128, "test user lacks tokens");
            *b -= amt as u128;
            w.vault += amt as u128;
            let dn = w.current_day_no();
            let mut day = w.days.remove(&dn).unwrap();
            let refs: Vec<&Day> = book.iter().collect();
            let r = engine::request_deposit(&mut w.pool, &mut day, &mut pos, &refs, amt, w.now);
            w.days.insert(dn, day);
            w.pos.insert((u, tier), pos);
            r
        })
    }

    fn cancel(&mut self, u: U, tier: u8, amt: u64) -> Result<u64> {
        self.atomic(|w| {
            let mut pos = w.take_pos(u, tier, false).ok_or_else(|| error!(PerpError::NothingToCancel))?;
            let dn = w.current_day_no();
            let mut day = w.days.remove(&dn).unwrap();
            let r = engine::cancel_deposit(&mut w.pool, &mut day, &mut pos, amt, w.now);
            w.days.insert(dn, day);
            w.pos.insert((u, tier), pos);
            let refund = r?;
            w.vault -= refund as u128;
            *w.bal.entry(u).or_default() += refund as u128;
            Ok(refund)
        })
    }

    fn red(&mut self, u: U, tier: u8, shares: u128) -> Result<u64> {
        self.atomic(|w| {
            let book = w.book_days(u, tier);
            let mut pos = w.take_pos(u, tier, false).ok_or_else(|| error!(PerpError::InsufficientShares))?;
            let dn = w.current_day_no();
            let mut day = w.days.remove(&dn).unwrap();
            let refs: Vec<&Day> = book.iter().collect();
            let r = engine::request_redeem(&mut w.pool, &mut day, &mut pos, &refs, shares, w.now);
            w.days.insert(dn, day);
            w.pos.insert((u, tier), pos);
            r
        })
    }

    /// The `credit` instruction: creates the position if needed (the caller pays rent) and books filled entries;
    /// the treasury's hedge position also takes in the waiting fee shares.
    fn credit(&mut self, u: U, tier: u8) -> Result<u128> {
        self.atomic(|w| {
            let book = w.book_days(u, tier);
            let mut pos = w.take_pos(u, tier, true).unwrap();
            let refs: Vec<&Day> = book.iter().collect();
            let r = engine::book_entries(&mut w.pool, &mut pos, &refs);
            w.pos.insert((u, tier), pos);
            Ok(r?.0)
        })
    }

    fn propose(&mut self, signer: U, d: u64, value: u64) -> Result<()> {
        self.atomic(|w| {
            let mut day = w.days.remove(&d).unwrap_or_default();
            let ev = [d as u8; 32];
            let r = engine::propose(&w.pool, &key(signer), &mut day, value, ev, w.now);
            w.days.insert(d, day);
            r
        })
    }

    fn reject(&mut self, signer: U, d: u64) -> Result<()> {
        self.atomic(|w| {
            let mut day = w.days.remove(&d).unwrap();
            let r = engine::reject(&w.pool, &key(signer), &mut day);
            w.days.insert(d, day);
            r
        })
    }

    fn skip(&mut self, signer: U, d: u64) -> Result<()> {
        self.atomic(|w| {
            let mut day = w.days.remove(&d).unwrap();
            let mut next = w.days.remove(&(d + 1)).unwrap_or_default();
            let r = engine::skip(&mut w.pool, &key(signer), &mut day, &mut next, w.now);
            w.days.insert(d, day);
            if next.day != 0 {
                w.days.insert(d + 1, next);
            }
            r
        })
    }

    fn settle(&mut self, signer: U, d: u64) -> Result<engine::Settled> {
        self.atomic(|w| {
            let mut day = w.days.remove(&d).unwrap();
            let r = engine::settle(&mut w.pool, &key(signer), &mut day, w.now);
            w.days.insert(d, day);
            r
        })
    }

    /// Proposes (operator within the move cap, else admin), waits out the dispute window and settles (anyone).
    fn close(&mut self, d: u64, value: u64) {
        let c = self.cutoff(d);
        if self.now < c {
            self.warp(c);
        }
        let lv = self.pool.last_value as u128;
        let v = value as u128;
        let dlt = if v > lv { v - lv } else { lv - v };
        let who = if lv == 0 || dlt * 10_000 <= lv * self.pool.max_move_bps as u128 { OPERATOR } else { ADMIN };
        self.propose(who, d, value).unwrap();
        self.now += DISPUTE;
        self.settle(BOB, d).unwrap();
    }

    fn claim(&mut self, u: U, d: u64, tier: u8) -> Result<(u128, u64)> {
        self.atomic(|w| {
            let book = w.book_days(u, tier);
            let mut pos = w.take_pos(u, tier, false).ok_or_else(|| error!(PerpError::NothingToClaim))?;
            let s = w.settled_for(d).or_else(|| w.days.get(&d).cloned()).unwrap_or_default();
            let refs: Vec<&Day> = book.iter().collect();
            let r = engine::claim(&mut w.pool, &mut pos, &s, &refs, d);
            w.pos.insert((u, tier), pos);
            let (sh, tok) = r?;
            w.vault -= tok as u128;
            *w.bal.entry(u).or_default() += tok as u128;
            Ok((sh, tok))
        })
    }

    /// Current-generation shares `u` owns in `tier`: booked + filled-but-unbooked entries (+ the treasury's fee shares).
    fn shares_of(&self, u: U, tier: u8) -> u128 {
        let t = self.pool.tiers[tier as usize];
        let mut s = 0u128;
        if let Some(p) = self.pos.get(&(u, tier)) {
            if p.gen == t.gen {
                s += p.shares;
            }
            for e in &p.entries[..p.n_entries as usize] {
                if let Some(sd) = self.settled_for(e.day) {
                    let bt = sd.batches[tier as usize][e.exempt as usize];
                    if bt.dep_in != 0 && bt.gen == t.gen {
                        s += mul_div(e.dep as u128, bt.shares_out, bt.dep_in).unwrap();
                    }
                }
            }
        }
        if u == TREASURY && tier == HEDGE && self.pool.fee_gen == t.gen {
            s += self.pool.fee_shares;
        }
        s
    }

    fn tokens_of(&self, u: U, tier: u8) -> u128 {
        engine::shares_to_tokens(&self.pool, tier as usize, self.shares_of(u, tier))
    }

    /// Dollars of everything `u` owns in `tier` at token value `value` (8-decimal tokens and value).
    fn worth(&self, u: U, tier: u8, value: u64) -> u128 {
        self.tokens_of(u, tier) * value as u128 / ONE as u128 / ONE as u128
    }

    fn pending(&self, u: U, tier: u8) -> Vec<(u64, u64)> {
        self.pos.get(&(u, tier)).map(|p| p.entries[..p.n_entries as usize].iter().map(|e| (e.day, e.dep)).collect()).unwrap_or_default()
    }

    fn bal(&self, u: U) -> u128 {
        *self.bal.get(&u).unwrap_or(&0)
    }

    fn fill_bps(&self, tier: u8) -> u128 {
        engine::fill_bps(&self.pool, tier as usize)
    }

    fn eff(&self, tier: u8) -> i128 {
        engine::effective_leverage_bps(&self.pool, tier as usize)
    }

    /// Tokens in the vault cover every tier's holdings plus the dust.
    fn assert_backed(&self) {
        let held: u128 = self.pool.tiers.iter().map(|t| t.held).sum();
        assert!(self.vault >= held + self.pool.dust, "vault {} < held {} + dust {}", self.vault, held, self.pool.dust);
    }
}

const ONEU: u128 = ONE as u128;

// ------------------------------------------------------------------------------------- design doc examples

/// Example 1 (forge): long 2x vs an equal hedge. +5 % → +10 %; then the long is only 100/110 filled.
#[test]
fn example1_balanced_doubles_the_move() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 1_000 * ONE).unwrap();
    w.dep(BOB, HEDGE, 1_000 * ONE).unwrap();
    w.close(d1, P100);
    w.claim(ALICE, d1, LONG2).unwrap();
    w.claim(BOB, d1, HEDGE).unwrap();
    assert_eq!(w.worth(ALICE, LONG2, P100), 100_000);

    w.close(2, 105 * ONE);
    approx(w.worth(ALICE, LONG2, 105 * ONE), 110_000, 1, "alice +10 %");
    approx(w.worth(BOB, HEDGE, 105 * ONE), 100_000, 1, "hedge locked");

    assert_eq!(w.fill_bps(LONG2), 9_090);
    w.close(3, 99_75 * ONE / 100);
    approx(w.worth(ALICE, LONG2, 99_75 * ONE / 100), 99_499, 1, "alice after −5 %");
    approx(w.worth(BOB, HEDGE, 99_75 * ONE / 100), 100_000, 1, "hedge still locked");

    let sh = w.shares_of(ALICE, LONG2);
    let d4 = w.red(ALICE, LONG2, sh).unwrap();
    w.close(d4, 99_75 * ONE / 100);
    let before = w.bal(ALICE);
    let (_, tok) = w.claim(ALICE, d4, LONG2).unwrap();
    assert_eq!(w.bal(ALICE) - before, tok as u128);
    approx(tok as u128 * (99_75 * ONEU / 100) / ONEU / ONEU, 99_499, 1, "paid out");
}

/// DESIGN.md example 1 exactly: with a hedge big enough to keep the long fully filled, $1,000 → $1,100 → $990.
#[test]
fn design_example1_full_fill_1000_1100_990() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 10 * ONE).unwrap(); // $1,000 at $100
    w.dep(BOB, HEDGE, 100 * ONE).unwrap();
    w.close(d1, P100);
    assert_eq!(w.tokens_of(ALICE, LONG2) * P100 as u128 / ONEU / ONEU, 1_000);
    w.close(2, 105 * ONE);
    approx(w.tokens_of(ALICE, LONG2) * 105 / ONEU, 1_100, 1, "+5 % → $1,100");
    w.close(3, 99_75 * ONE / 100);
    approx(w.tokens_of(ALICE, LONG2) * 9_975 / 100 / ONEU, 990, 1, "−5 % → $990");
}

/// DESIGN.md example 2: long 2x $1,000, SPY +5 %, hedge exposure $1,000 / $500 / none → $1,100 / $1,075 / $1,050.
#[test]
fn design_example2_partial_fill_1100_1075_1050() {
    for (hedge_tokens, expect) in [(10u64, 1_100u128), (5, 1_075), (0, 1_050)] {
        let mut w = World::new(0, 0);
        let d1 = w.dep(ALICE, LONG2, 10 * ONE).unwrap();
        if hedge_tokens != 0 {
            w.dep(BOB, HEDGE, hedge_tokens * ONE).unwrap();
        }
        w.close(d1, P100);
        w.close(2, 105 * ONE);
        approx(w.tokens_of(ALICE, LONG2) * 105 / ONEU, expect, 1, "example 2");
    }
}

/// Forge example 2: the hedge covers half → long 2x gets 1.5x.
#[test]
fn example2_partial_fill() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 1_000 * ONE).unwrap();
    w.dep(BOB, HEDGE, 500 * ONE).unwrap();
    w.close(d1, P100);
    w.claim(ALICE, d1, LONG2).unwrap();
    w.claim(BOB, d1, HEDGE).unwrap();
    assert_eq!(w.fill_bps(LONG2), 5_000);
    assert_eq!(w.fill_bps(HEDGE), 10_000);
    assert_eq!(w.eff(LONG2), 15_000);
    assert_eq!(w.eff(HEDGE), 0);
    w.close(2, 105 * ONE);
    approx(w.worth(ALICE, LONG2, 105 * ONE), 107_500, 1, "alice");
    approx(w.worth(BOB, HEDGE, 105 * ONE), 50_000, 1, "bob");
}

#[test]
fn example2_nobody_against_is_just_the_stock() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 1_000 * ONE).unwrap();
    w.close(d1, P100);
    w.claim(ALICE, d1, LONG2).unwrap();
    assert_eq!(w.eff(LONG2), 10_000);
    w.close(2, 105 * ONE);
    assert_eq!(w.worth(ALICE, LONG2, 105 * ONE), 105_000);
}

/// Example 3b: $100 long 2x vs $10,000 hedge, +10 %: the long gets +20 % and collects funding (0.098 %/day).
#[test]
fn example3b_extreme_imbalance_and_funding() {
    let mut w = World::new(0, 10);
    let d1 = w.dep(ALICE, LONG2, ONE).unwrap();
    w.dep(BOB, HEDGE, 100 * ONE).unwrap();
    w.close(d1, P100);
    w.claim(ALICE, d1, LONG2).unwrap();
    w.claim(BOB, d1, HEDGE).unwrap();
    assert_eq!(engine::funding_rate_bps(&w.pool), -9);
    let a0 = w.tokens_of(ALICE, LONG2);
    w.close(2, 110 * ONE);
    let a1 = w.tokens_of(ALICE, LONG2);
    let price_gain = ONEU * 10 / 110;
    let funding_gain = 10u128 * (99 * ONEU) * ONEU * P100 as u128 / (10_000 * (101 * ONEU) * 110 * ONEU);
    approx(a1 - a0, price_gain + funding_gain, 2, "alice gain");
    assert_eq!(w.worth(ALICE, LONG2, 110 * ONE), 120);
    assert_eq!(w.worth(BOB, HEDGE, 110 * ONE), 10_989);
}

/// DESIGN.md example 3: long exposure 10,000 vs short 5,000 → 0.0333 %/day, longs pay $1.67 a day on the matched 5,000.
#[test]
fn design_example3_funding_rate_and_amount() {
    let mut w = World::new(0, 10); // 0.1 %/day at full imbalance
    let d1 = w.dep(ALICE, LONG2, 10_000 * ONE).unwrap(); // long exposure 10,000 (c=1)
    w.dep(BOB, HEDGE, 5_000 * ONE).unwrap(); // short exposure 5,000
    w.close(d1, P100);
    assert_eq!(engine::funding_rate_bps(&w.pool), 3); // 10 × 5,000 / 15,000 = 3.33 bps, truncated
    let h0 = w.tokens_of(BOB, HEDGE);
    let a0 = w.tokens_of(ALICE, LONG2);
    w.close(2, P100); // unchanged price: only funding moves
    let paid = 10u128 * (5_000 * ONEU) * (5_000 * ONEU) / (10_000 * 15_000 * ONEU);
    assert_eq!(paid, 166_666_666); // 1.67 tokens a day
    approx(w.tokens_of(BOB, HEDGE) - h0, paid, 1, "hedge receives");
    approx(a0 - w.tokens_of(ALICE, LONG2), paid, 1, "longs pay");
    w.assert_backed();
}

/// Short 1x below 50 % fill and short 2x below 33 % fill are net LONG.
#[test]
fn effective_leverage_short_tiers_flip_to_long() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 100 * ONE).unwrap();
    w.dep(BOB, SHORT1, 1_000 * ONE).unwrap();
    w.close(d1, P100);
    assert_eq!(w.fill_bps(SHORT1), 500);
    assert_eq!(w.eff(SHORT1), 9_000);
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 100 * ONE).unwrap();
    w.dep(BOB, SHORT2, 1_000 * ONE).unwrap(); // 3,000 short vs 100 long
    w.close(d1, P100);
    assert_eq!(w.fill_bps(SHORT2), 333);
    assert_eq!(w.eff(SHORT2), 10_000 - 999); // +0.9x net long
}

// ------------------------------------------------------------------------------------------------ long 3x

/// Long 3x (new on Solana) against an ample hedge: +5 % → +15 %, −5 % → −15 % of the new value.
#[test]
fn long3_triples_the_move_when_filled() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG3, 10 * ONE).unwrap(); // $1,000, in-pool exposure 2 × 10
    w.dep(BOB, HEDGE, 100 * ONE).unwrap();
    w.close(d1, P100);
    assert_eq!(w.eff(LONG3), 30_000);
    w.close(2, 105 * ONE);
    approx(w.tokens_of(ALICE, LONG3) * 105 / ONEU, 1_150, 1, "+15 %");
    w.close(3, 99_75 * ONE / 100);
    approx(w.tokens_of(ALICE, LONG3) * 9_975 / 100 / ONEU, 977, 1, "1,150 × 0.85 = 977.5");
    // the hedge (100 tokens against an exposure of 20) is only 20 % filled: mostly just SPY, so not locked here
    assert!(w.fill_bps(HEDGE) < 2_500);
    w.assert_backed();
}

/// Long 3x and long 2x share one long side: the fill is pro rata to exposure (2:1 per token).
#[test]
fn long3_and_long2_split_a_thin_hedge_pro_rata() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG3, 10 * ONE).unwrap(); // exposure 20
    w.dep(CAROL, LONG2, 20 * ONE).unwrap(); // exposure 20
    w.dep(BOB, HEDGE, 20 * ONE).unwrap(); // short 20 → long fill 50 %
    w.close(d1, P100);
    assert_eq!(w.fill_bps(LONG3), 5_000);
    assert_eq!(w.eff(LONG3), 20_000); // 1 + 2 × 50 %
    assert_eq!(w.eff(LONG2), 15_000);
    w.close(2, 110 * ONE);
    // alice: 10 tokens +10 % own + 10 % of 2 × 10 × 50 % → $1,100 + $100 = $1,200
    approx(w.tokens_of(ALICE, LONG3) * 110 / ONEU, 1_200, 1, "alice");
    // carol: 20 tokens +10 % own + 10 % of 1 × 20 × 50 % → $2,200 + $100 = $2,300
    approx(w.tokens_of(CAROL, LONG2) * 110 / ONEU, 2_300, 1, "carol");
    approx(w.tokens_of(BOB, HEDGE) * 110 / ONEU, 2_000, 1, "hedge");
}

/// Zero lines at full fill: long 3x at −33.4 %, long 2x at −50 %, short 2x at +50 %, short 1x at +100 %; the hedge
/// never. One step short of the line is not zero.
#[test]
fn zero_lines() {
    // (tier, value at the next close, wiped?)
    let cases: [(u8, u64, bool); 8] = [
        (LONG3, 66_66 * ONE / 100, true),
        (LONG3, 67 * ONE, false),
        (LONG2, 50 * ONE, true),
        (LONG2, 51 * ONE, false),
        (SHORT2, 150 * ONE, true),
        (SHORT2, 149 * ONE, false),
        (SHORT1, 200 * ONE, true),
        (SHORT1, 199 * ONE, false),
    ];
    for (tier, v, wiped) in cases {
        let mut w = World::new(0, 0);
        let d1 = w.dep(ALICE, tier, 10 * ONE).unwrap();
        // a counter-side big enough for a full fill
        let other = if w.pool.tiers[tier as usize].is_long { HEDGE } else { LONG2 };
        w.dep(BOB, other, 1_000 * ONE).unwrap();
        w.close(d1, P100);
        w.close(2, v);
        let t = w.pool.tiers[tier as usize];
        assert_eq!(t.gen == 1, wiped, "tier {tier} at {v}: held {}", t.held);
        assert_eq!(w.tokens_of(ALICE, tier) == 0, wiped);
        w.assert_backed();
    }
    // the hedge keeps its value at any move
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, HEDGE, 10 * ONE).unwrap();
    w.dep(BOB, LONG2, 1_000 * ONE).unwrap();
    w.close(d1, P100);
    w.close(2, 300 * ONE);
    approx(w.tokens_of(ALICE, HEDGE) * 300 / ONEU, 1_000, 1, "hedge at +200 %");
    assert_eq!(w.pool.tiers[HEDGE as usize].gen, 0);
}

// ---------------------------------------------------------------------------------------------------- fees

#[test]
fn fees_become_treasury_hedge_shares_treasury_pays_none() {
    let mut w = World::new(10, 0);
    let d1 = w.dep(ALICE, LONG2, 1_000 * ONE).unwrap();
    w.dep(TREASURY, HEDGE, ONE).unwrap();
    w.close(d1, P100);
    let (sh, _) = w.claim(ALICE, d1, LONG2).unwrap();
    assert_eq!(engine::shares_to_tokens(&w.pool, LONG2 as usize, sh), 999 * ONEU);
    w.claim(TREASURY, d1, HEDGE).unwrap();
    assert_eq!(w.tokens_of(TREASURY, HEDGE), 2 * ONEU);
    // the fee shares were swept into the treasury's own position by that claim
    assert_eq!(w.pool.fee_shares, 0);

    let d2 = w.red(ALICE, LONG2, sh).unwrap();
    w.close(d2, P100);
    let (_, tok) = w.claim(ALICE, d2, LONG2).unwrap();
    assert_eq!(tok as u128, 999 * ONEU - 999 * ONEU / 1_000);
    approx(w.tokens_of(TREASURY, HEDGE), 2 * ONEU + 999 * ONEU / 1_000, 1, "treasury");
}

/// Fee shares wait in the pool; if the treasury changes before they are swept, the new treasury takes them.
#[test]
fn fee_shares_wait_in_the_pool_until_the_treasury_sweeps_them() {
    let mut w = World::new(10, 0);
    let d1 = w.dep(ALICE, LONG2, 1_000 * ONE).unwrap();
    w.close(d1, P100);
    assert_eq!(engine::shares_to_tokens(&w.pool, HEDGE as usize, w.pool.fee_shares), ONEU);
    engine::configure(&mut w.pool, &key(ADMIN), engine::Setting::Treasury(key(DAVE))).unwrap();
    // dave is the treasury now: his hedge entry is fee-free and his booking sweeps the fee shares
    let d2 = w.dep(DAVE, HEDGE, 10 * ONE).unwrap();
    w.close(d2, P100);
    w.claim(DAVE, d2, HEDGE).unwrap();
    assert_eq!(w.pool.fee_shares, 0);
    assert_eq!(engine::shares_to_tokens(&w.pool, HEDGE as usize, w.pos[&(DAVE, HEDGE)].shares), 11 * ONEU);
}

/// The treasury changing mid-day: a second request of the same day by the same user is refused.
#[test]
fn bucket_mismatch_when_the_treasury_changes_mid_day() {
    let mut w = World::new(10, 0);
    w.dep(DAVE, HEDGE, ONE).unwrap();
    engine::configure(&mut w.pool, &key(ADMIN), engine::Setting::Treasury(key(DAVE))).unwrap();
    assert_err!(w.dep(DAVE, HEDGE, ONE), BucketMismatch);
}

// ------------------------------------------------------------------------------------------------ calendar

#[test]
fn request_before_cutoff_is_today_after_is_next_day() {
    let mut w = World::new(0, 0);
    assert_eq!(w.dep(ALICE, LONG2, ONE).unwrap(), 1);
    w.warp(T0 + DAYS - 1);
    assert_eq!(w.dep(ALICE, LONG2, ONE).unwrap(), 1);
    w.warp(T0 + DAYS);
    assert_eq!(w.dep(ALICE, LONG2, ONE).unwrap(), 2);
    w.warp(T0 + 31 * DAYS);
    assert_err!(w.dep(ALICE, LONG2, ONE), NoOpenDay);
}

/// Solana: the client passes the day account; a wrong one (yesterday's, tomorrow's) is refused.
#[test]
fn a_request_must_name_the_current_day() {
    let mut w = World::new(0, 0);
    w.warp(T0 + DAYS + 5);
    let mut pos = Position { pool: pool_key(), owner: key(ALICE), tier: LONG2, ..Default::default() };
    for d in [1u64, 3] {
        let mut day = w.days[&d].clone();
        assert_err!(engine::request_deposit(&mut w.pool, &mut day, &mut pos, &[], ONE, w.now), WrongDay);
    }
    let mut day = w.days[&2].clone();
    assert_eq!(engine::request_deposit(&mut w.pool, &mut day, &mut pos, &[], ONE, w.now).unwrap(), 2);
}

#[test]
fn schedule_must_increase() {
    let mut w = World::new(0, 0);
    assert_err!(w.schedule(OPERATOR, T0 + 30 * DAYS), BadCutoff);
    assert_err!(w.schedule(ALICE, T0 + 30 * DAYS + 1), NotOperator);
}

#[test]
fn propose_rules() {
    let mut w = World::new(0, 0);
    assert_err!(w.propose(OPERATOR, 1, P100), TooEarly);
    w.warp(T0 + DAYS);
    assert_err!(w.propose(OPERATOR, 2, P100), OutOfOrder);
    assert_err!(w.propose(ALICE, 1, P100), NotOperator);
    assert_err!(w.propose(OPERATOR, 1, 0), Zero);
}

#[test]
fn dispute_window_reject_and_admin_settle() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 10 * ONE).unwrap();
    w.warp(T0 + DAYS);
    w.propose(OPERATOR, d1, ONE).unwrap();
    assert_err!(w.settle(BOB, d1), InDisputeWindow);
    w.reject(ADMIN, d1).unwrap();
    w.propose(OPERATOR, d1, P100).unwrap();
    w.settle(ADMIN, d1).unwrap(); // the admin, inside the window
    assert_eq!(w.pool.last_value, P100);
    let (sh, _) = w.claim(ALICE, d1, LONG2).unwrap();
    assert!(sh > 0);
}

/// A day without a usable close moves nothing; its requests are filled the next day, compared with the last good close.
#[test]
fn skip_rolls_requests_and_compares_with_last_good_close() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 1_000 * ONE).unwrap();
    w.dep(BOB, HEDGE, 1_000 * ONE).unwrap();
    w.close(d1, P100);
    w.claim(ALICE, d1, LONG2).unwrap();
    w.claim(BOB, d1, HEDGE).unwrap();

    let d2 = w.dep(CAROL, HEDGE, 500 * ONE).unwrap();
    assert_eq!(d2, 2);
    w.warp(T0 + 2 * DAYS);
    w.skip(OPERATOR, 2).unwrap();
    assert_eq!(w.shares_of(CAROL, HEDGE), 0);
    assert_eq!(w.pending(CAROL, HEDGE), vec![(2, 500 * ONE)]);

    w.close(3, 110 * ONE);
    approx(w.worth(ALICE, LONG2, 110 * ONE), 120_000, 1, "alice");
    approx(w.tokens_of(CAROL, HEDGE), 500 * ONEU, 1, "carol filled at day 3");
    // day 3 filled day 2's requests (covers_from = 2); day 2 itself is no settled day
    assert_eq!(w.days[&3].covers_from, 2);
    assert!(w.days[&3].fills(2) && !w.days[&2].fills(2));
}

// -------------------------------------------------------------------------------------------------------- wipe

#[test]
fn wipe_caps_loss_voids_old_shares_fresh_generation() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 100 * ONE).unwrap();
    w.dep(BOB, HEDGE, 100 * ONE).unwrap();
    w.close(d1, P100);
    w.claim(ALICE, d1, LONG2).unwrap();
    w.claim(BOB, d1, HEDGE).unwrap();

    let alice_sh = w.shares_of(ALICE, LONG2);
    let d2 = w.red(ALICE, LONG2, alice_sh / 2).unwrap();
    assert_eq!(d2, 2);
    w.close(2, 49 * ONE); // −51 %: long 2x loses 102 % → capped at 100 %
    let t = w.pool.tiers[LONG2 as usize];
    assert_eq!((t.held, t.gen), (0, 1));
    assert_eq!(w.shares_of(ALICE, LONG2), 0);
    let (_, tok) = w.claim(ALICE, d2, LONG2).unwrap();
    assert_eq!(tok, 0);
    assert_eq!(w.tokens_of(BOB, HEDGE), 200 * ONEU);

    let d3 = w.dep(CAROL, LONG2, 10 * ONE).unwrap();
    w.close(d3, 49 * ONE);
    let (sh, _) = w.claim(CAROL, d3, LONG2).unwrap();
    assert_eq!(engine::shares_to_tokens(&w.pool, LONG2 as usize, sh), 10 * ONEU);
    assert_err!(w.red(ALICE, LONG2, 1), InsufficientShares);
}

#[test]
fn operator_move_cap_admin_overrides() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, ONE).unwrap();
    w.close(d1, P100);
    w.warp(T0 + 2 * DAYS);
    assert_err!(w.propose(OPERATOR, 2, 49 * ONE), MoveTooLarge);
    assert_err!(w.propose(OPERATOR, 2, 151 * ONE), MoveTooLarge);
    w.propose(OPERATOR, 2, 50 * ONE).unwrap();
    w.reject(ADMIN, 2).unwrap();
    w.propose(ADMIN, 2, 10 * ONE).unwrap();
    assert_err!(engine::configure(&mut w.pool, &key(OPERATOR), engine::Setting::MaxMove(10_000)), NotAdmin);
}

#[test]
fn dust_wipe_bounds_share_inflation() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 100 * ONE).unwrap();
    w.dep(BOB, HEDGE, 100 * ONE).unwrap();
    w.close(d1, P100);
    w.claim(ALICE, d1, LONG2).unwrap();
    w.claim(BOB, d1, HEDGE).unwrap();
    w.close(2, 50 * ONE + 1);
    let t = w.pool.tiers[LONG2 as usize];
    assert_eq!((t.held, t.gen), (0, 1));
    assert!(w.pool.dust > 0);
    assert_eq!(w.shares_of(ALICE, LONG2), 0);
    w.assert_backed();
}

/// An entry is the user's as soon as its close settles; an exit waits for the claim.
#[test]
fn entries_book_themselves_exits_are_withdrawn() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 100 * ONE).unwrap();
    w.dep(BOB, HEDGE, 100 * ONE).unwrap();
    assert_eq!(w.shares_of(ALICE, LONG2), 0);
    w.close(d1, P100);
    let sh = w.shares_of(ALICE, LONG2);
    assert_eq!(engine::shares_to_tokens(&w.pool, LONG2 as usize, sh), 100 * ONEU);

    let d2 = w.red(ALICE, LONG2, sh).unwrap(); // the request books the entry first
    assert_eq!(w.shares_of(ALICE, LONG2), 0);
    assert!(w.pending(ALICE, LONG2).is_empty());
    let before = w.bal(ALICE);
    w.close(d2, 105 * ONE);
    assert_eq!(w.bal(ALICE), before);
    let (_, tok) = w.claim(ALICE, d2, LONG2).unwrap();
    assert_eq!(w.bal(ALICE) - before, tok as u128);
    approx(tok as u128 * 105 / ONEU, 11_000, 1, "$10,000 → $11,000");
    assert_err!(w.claim(ALICE, d2, LONG2), NothingToClaim);
    approx(w.worth(BOB, HEDGE, 105 * ONE), 10_000, 1, "bob untouched");
}

/// Solana: an exit claimed with a settled day that did not fill it is refused; the right one pays.
#[test]
fn claim_needs_the_settled_day_that_filled_the_exit() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 100 * ONE).unwrap();
    w.close(d1, P100);
    let sh = w.shares_of(ALICE, LONG2);
    let d2 = w.red(ALICE, LONG2, sh).unwrap();
    w.close(d2, P100);
    let mut pos = w.pos[&(ALICE, LONG2)].clone();
    let wrong = w.days[&1].clone();
    assert_err!(engine::claim(&mut w.pool, &mut pos, &wrong, &[], d2), NotSettled);
    let right = w.days[&2].clone();
    let (_, tok) = engine::claim(&mut w.pool, &mut pos, &right, &[], d2).unwrap();
    assert_eq!(tok as u128, 100 * ONEU);
}

/// Solana: a filled entry whose settled day is not passed stays pending (and is still counted as the user's);
/// a redeem of more than the booked shares is then refused until the day is passed.
#[test]
fn booking_needs_the_settled_day() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 100 * ONE).unwrap();
    w.close(d1, P100);
    let mut pos = w.pos[&(ALICE, LONG2)].clone();
    let (added, booked) = engine::book_entries(&mut w.pool, &mut pos, &[]).unwrap();
    assert_eq!((added, booked, pos.n_entries), (0, 0, 1));
    let s = w.days[&1].clone();
    let (added, booked) = engine::book_entries(&mut w.pool, &mut pos, &[&s]).unwrap();
    assert_eq!((booked, pos.n_entries), (1, 0));
    assert_eq!(engine::shares_to_tokens(&w.pool, LONG2 as usize, added), 100 * ONEU);
}

#[test]
fn too_many_pending_entries() {
    let mut w = World::new(0, 0);
    for i in 0..8 {
        w.warp(T0 + i * DAYS);
        w.dep(ALICE, LONG2, ONE).unwrap();
    }
    w.warp(T0 + 8 * DAYS);
    assert_err!(w.dep(ALICE, LONG2, ONE), TooManyPending);
    w.dep(ALICE, HEDGE, ONE).unwrap();
}

/// Solana: at most 8 unclaimed exits per position.
#[test]
fn too_many_pending_exits() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 100 * ONE).unwrap();
    w.close(d1, P100);
    for d in 2..=9u64 {
        assert_eq!(w.red(ALICE, LONG2, 1).unwrap(), d);
        w.close(d, P100);
    }
    assert_err!(w.red(ALICE, LONG2, 1), TooManyPending);
    w.claim(ALICE, 2, LONG2).unwrap();
    w.red(ALICE, LONG2, 1).unwrap();
}

#[test]
fn cannot_claim_twice_or_unknown() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, ONE).unwrap();
    w.close(d1, P100);
    w.claim(ALICE, d1, LONG2).unwrap();
    assert_err!(w.claim(ALICE, d1, LONG2), NothingToClaim);
    assert_err!(w.claim(BOB, d1, LONG2), NothingToClaim);
}

#[test]
fn pause_blocks_requests_only() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, ONE).unwrap();
    engine::configure(&mut w.pool, &key(ADMIN), engine::Setting::Paused(true)).unwrap();
    assert_err!(w.dep(ALICE, LONG2, ONE), IsPaused);
    w.close(d1, P100);
    w.claim(ALICE, d1, LONG2).unwrap();
    let sh = w.shares_of(ALICE, LONG2);
    assert_err!(w.red(ALICE, LONG2, sh), IsPaused);
}

// -------------------------------------------------------------------------------------------------- solvency

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        // splitmix64
        self.0 = self.0.wrapping_add(0x9e3779b97f4a7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
        z ^ (z >> 31)
    }
}

/// Random entries, cancels, exits and closes (with a wipe-sized move now and then) for 3 users over 25 days on
/// all five tiers, then everyone leaves. Every claim succeeds, the vault always covers the tiers, and the users
/// as a group never get back more than they put in.
#[test]
fn fuzz_never_pays_out_more_than_it_holds() {
    for seed in 0..200u64 {
        let mut w = World::new(10, 10);
        let users = [ALICE, BOB, CAROL];
        let start: u128 = users.iter().map(|&u| w.bal(u)).sum();
        let mut rng = Rng(seed);
        let mut value = P100;
        for day in 1..=24u64 {
            for &u in &users {
                let r = rng.next();
                let tier = (r % 5) as u8;
                match (r >> 8) % 4 {
                    0 | 1 => {
                        w.dep(u, tier, 1 + (r >> 16) % (5_000 * ONE)).unwrap();
                    }
                    2 => {
                        let have = w.shares_of(u, tier);
                        if have != 0 {
                            let snap = w.clone();
                            if let Err(e) = w.red(u, tier, 1 + (r as u128 >> 24) % have) {
                                let p = &snap.pos[&(u, tier)];
                                panic!("seed {seed} day {day} u {u} tier {tier} have {have} err {e:?}\npos {p:?}\ntier {:?}\nbook {:?}", snap.pool.tiers[tier as usize], snap.book_days(u, tier).iter().map(|d| (d.day, d.covers_from, d.state)).collect::<Vec<_>>());
                            }
                        }
                    }
                    _ => {
                        if w.pending(u, tier).iter().any(|&(d, _)| d == day) {
                            w.cancel(u, tier, (r >> 20) % 3_000 * ONE).ok();
                        }
                    }
                }
            }
            let mv = rng.next();
            value = if mv % 17 == 0 {
                value * 40 / 100
            } else if mv % 19 == 0 {
                value * 160 / 100
            } else if mv % 2 == 0 {
                value * (10_000 + mv % 800) / 10_000
            } else {
                value * (10_000 - mv % 800) / 10_000
            };
            value = value.max(1);
            w.close(day, value);
            for &u in &users {
                for t in 0..5u8 {
                    let has_exit = w.pos.get(&(u, t)).map(|p| p.exits[..p.n_exits as usize].iter().any(|x| x.day == day)).unwrap_or(false);
                    if has_exit {
                        w.claim(u, day, t).unwrap();
                    }
                }
            }
            w.assert_backed();
        }
        w.credit(TREASURY, HEDGE).unwrap(); // the treasury opens its hedge position to take in its fee shares
        for &u in &[ALICE, BOB, CAROL, TREASURY] {
            for t in 0..5u8 {
                let have = w.shares_of(u, t);
                if have != 0 {
                    w.red(u, t, have).unwrap();
                }
            }
        }
        w.close(25, value);
        for &u in &[ALICE, BOB, CAROL, TREASURY] {
            for t in 0..5u8 {
                let has_exit = w.pos.get(&(u, t)).map(|p| p.exits[..p.n_exits as usize].iter().any(|x| x.day == 25)).unwrap_or(false);
                if has_exit {
                    w.claim(u, 25, t).unwrap();
                }
            }
        }
        w.assert_backed();
        let end: u128 = users.iter().map(|&u| w.bal(u)).sum();
        assert!(end <= start, "seed {seed}: users got back {end} > {start}");
        // what is left is the tiers' holdings (fees re-minted as treasury shares), the dust, and the floor remainders
        // of splitting each exit batch among its claimants (under one raw unit per claim)
        let held: u128 = w.pool.tiers.iter().map(|t| t.held).sum();
        assert!(w.vault - (held + w.pool.dust) <= 200, "seed {seed}: {} unaccounted units", w.vault - (held + w.pool.dust));
    }
}

// ---------------------------------------------------------------------------------- attack regressions (11-17)

/// A deposit past MAX_POOL is refused (on Base a freely minted test token overflowed the settlement).
#[test]
fn pool_cap_refuses_a_huge_deposit_and_withdrawals_free_room() {
    let mut w = World::new(0, 0);
    w.mint(MALLORY, u64::MAX as u128);
    assert_err!(w.dep(MALLORY, LONG2, (MAX_POOL + 1) as u64), PoolFull);
    let d1 = w.dep(BOB, HEDGE, 100 * ONE).unwrap();
    let room = (MAX_POOL - w.pool.pooled) as u64;
    w.dep(MALLORY, LONG2, room).unwrap();
    assert_err!(w.dep(ALICE, HEDGE, 1), PoolFull);
    w.close(d1, P100);
    let (sh, _) = w.claim(BOB, d1, HEDGE).unwrap();
    let d2 = w.red(BOB, HEDGE, sh).unwrap();
    w.close(d2, P100);
    let (_, tok) = w.claim(BOB, d2, HEDGE).unwrap();
    assert_eq!(tok as u128, 100 * ONEU);
    assert_eq!(w.pool.pooled, MAX_POOL - 100 * ONEU);
    w.dep(ALICE, HEDGE, 100 * ONE).unwrap();
}

/// Holdings near MAX_POOL, values near MAX_VALUE, ±50 % days and the top funding rate: every day still settles.
#[test]
fn near_cap_holdings_at_huge_values_with_funding_still_settle() {
    let mut w = World::new(0, 100);
    w.mint(W1, 4 * 10u128.pow(17));
    w.mint(W2, 39 * 10u128.pow(16));
    w.mint(W3, 2 * 10u128.pow(17));
    let d1 = w.dep(W1, LONG2, 4 * 10u64.pow(17)).unwrap();
    w.dep(W3, LONG3, 2 * 10u64.pow(17)).unwrap();
    w.dep(W2, SHORT2, 39 * 10u64.pow(16)).unwrap();
    assert!(w.pool.pooled <= MAX_POOL);
    w.close(d1, 6 * 10u64.pow(17));
    w.close(2, 9 * 10u64.pow(17)); // +50 %
    w.assert_backed();
    w.close(3, 45 * 10u64.pow(16)); // −50 %
    w.assert_backed();
    w.close(4, MAX_VALUE); // admin-sized move to the cap
    w.assert_backed();
    let (sh, _) = w.claim(W1, d1, LONG2).unwrap();
    let before = w.pool.pooled;
    let d5 = w.red(W1, LONG2, sh).unwrap();
    w.close(d5, MAX_VALUE);
    let (_, tok) = w.claim(W1, d5, LONG2).unwrap();
    assert!(tok > 0);
    assert_eq!(w.pool.pooled, before - tok as u128);
    w.assert_backed();
}

#[test]
fn value_cap_even_for_the_admin() {
    let mut w = World::new(0, 0);
    w.dep(ALICE, LONG2, ONE).unwrap();
    w.warp(T0 + DAYS);
    assert_err!(w.propose(ADMIN, 1, MAX_VALUE + 1), ValueOutOfRange);
    w.propose(ADMIN, 1, MAX_VALUE).unwrap();
}

#[test]
fn schedule_horizon_and_admin_reschedule() {
    let mut w = World::new(0, 0);
    let ms = w.now * 1000;
    assert_err!(w.schedule(OPERATOR, ms), BadCutoff); // milliseconds passed as seconds
    assert_err!(w.schedule(OPERATOR, T0 + 30 * DAYS + 1), BadCutoff); // one second past the horizon
    w.warp(T0 + DAYS + 1);
    assert_eq!(w.schedule(OPERATOR, T0 + 31 * DAYS).unwrap(), 31);

    let resched = |w: &mut World, signer: U, d: u64, c: i64| -> Result<()> {
        w.atomic(|w| {
            let mut day = w.days.remove(&d).unwrap_or_default();
            let mut next = w.days.remove(&(d + 1));
            let r = engine::reschedule(&mut w.pool, &key(signer), &mut day, next.as_mut(), c, w.now);
            if day.day != 0 {
                w.days.insert(d, day);
            }
            if let Some(n) = next {
                w.days.insert(d + 1, n);
            }
            r
        })
    };
    resched(&mut w, ADMIN, 31, T0 + 30 * DAYS + 3600).unwrap();
    assert_eq!(w.cutoff(31), T0 + 30 * DAYS + 3600);
    assert_eq!(w.pool.last_cutoff, T0 + 30 * DAYS + 3600);
    assert_err!(resched(&mut w, ADMIN, 31, T0 + 30 * DAYS), BadCutoff);
    assert_err!(resched(&mut w, ADMIN, 5, T0 + 6 * DAYS), BadCutoff);
    let now = w.now;
    assert_err!(resched(&mut w, ADMIN, 5, now), BadCutoff);
    assert_err!(resched(&mut w, ADMIN, 1, T0 + DAYS + 7200), BadState);
    assert_err!(resched(&mut w, ADMIN, 32, T0 + 30 * DAYS + 7200), BadState);
    assert_err!(resched(&mut w, OPERATOR, 31, T0 + 30 * DAYS + 7200), NotAdmin);

    assert_eq!(w.dep(ALICE, LONG2, ONE).unwrap(), 2);
    resched(&mut w, ADMIN, 2, T0 + DAYS + 7200).unwrap();
    assert_eq!(w.days[&3].prev_cutoff, T0 + DAYS + 7200); // the next day learns its new start
    w.warp(T0 + DAYS + 7200);
    assert_eq!(w.dep(ALICE, LONG2, ONE).unwrap(), 3);
    assert_eq!(w.pending(ALICE, LONG2).len(), 2);

    // Solana: moving a day that is not the last needs the next day's account
    let mut day = w.days[&10].clone();
    assert_err!(engine::reschedule(&mut w.pool, &key(ADMIN), &mut day, None, T0 + 9 * DAYS + 60, w.now), MissingDay);
}

#[test]
fn skip_only_unproposed_and_before_the_next_cutoff() {
    let mut w = World::new(0, 0);
    w.dep(ALICE, LONG2, 100 * ONE).unwrap();
    w.dep(BOB, HEDGE, 100 * ONE).unwrap();
    w.warp(T0 + DAYS);
    w.propose(OPERATOR, 1, P100).unwrap();
    assert_err!(w.skip(OPERATOR, 1), BadState);
    w.reject(ADMIN, 1).unwrap();
    w.skip(OPERATOR, 1).unwrap();
    w.warp(T0 + 3 * DAYS);
    assert_err!(w.skip(OPERATOR, 2), TooLate);
    w.close(2, P100);
    assert_eq!(w.pool.last_settled, 2);
}

/// Skips in a row stay below 64; day 1's entries still resolve at the day finally settled.
#[test]
fn skip_run_stays_below_max_roll_so_entries_still_resolve() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 100 * ONE).unwrap();
    w.dep(BOB, HEDGE, 100 * ONE).unwrap();
    let mut d = 1u64;
    loop {
        if w.pool.last_scheduled <= d {
            let last = w.cutoff(w.pool.last_scheduled);
            w.schedule(OPERATOR, last + DAYS).unwrap();
        }
        w.warp(w.cutoff(d));
        if w.pool.skip_run == 63 {
            break;
        }
        w.skip(OPERATOR, d).unwrap();
        d += 1;
    }
    assert_eq!(d, 64);
    assert_err!(w.skip(OPERATOR, d), TooManySkips);
    w.close(d, P100);
    assert_eq!(w.pool.skip_run, 0);
    assert_eq!(w.days[&64].covers_from, 1);
    let (sh, _) = w.claim(ALICE, d1, LONG2).unwrap();
    assert_eq!(engine::shares_to_tokens(&w.pool, LONG2 as usize, sh), 100 * ONEU);
}

#[test]
fn guardian_can_only_reject() {
    let mut w = World::new(0, 0);
    w.dep(ALICE, LONG2, ONE).unwrap();
    w.warp(T0 + DAYS);
    w.propose(OPERATOR, 1, P100).unwrap();
    assert_err!(w.reject(ALICE, 1), NotGuardian);
    assert_err!(w.reject(OPERATOR, 1), NotGuardian);
    w.reject(GUARDIAN, 1).unwrap();

    assert_err!(w.propose(GUARDIAN, 1, P100), NotOperator);
    assert_err!(w.skip(GUARDIAN, 1), NotOperator);
    assert_err!(w.schedule(GUARDIAN, T0 + 40 * DAYS), NotOperator);
    assert_err!(engine::configure(&mut w.pool, &key(GUARDIAN), engine::Setting::Rates { fee_bps: 0, funding_bps: 0 }), NotAdmin);
    assert_err!(engine::configure(&mut w.pool, &key(GUARDIAN), engine::Setting::Guardian(key(ALICE))), NotAdmin);

    w.propose(OPERATOR, 1, P100).unwrap();
    assert_err!(w.settle(GUARDIAN, 1), InDisputeWindow);
    engine::configure(&mut w.pool, &key(ADMIN), engine::Setting::Guardian(Pubkey::default())).unwrap();
    assert_err!(w.reject(GUARDIAN, 1), NotGuardian);
    // with no guardian set, nobody but the admin can reject (the default key is no guardian)
    assert_err!(engine::reject(&w.pool, &Pubkey::default(), &mut w.days.get(&1).unwrap().clone()), NotGuardian);
}

#[test]
fn config_validation() {
    let spec = |v: &[(u8, bool)]| v.iter().map(|&(c, l)| engine::TierSpec { c, is_long: l }).collect::<Vec<_>>();
    let ok = spec(&[(2, true), (1, true), (1, false), (2, false), (3, false)]);
    engine::validate_config(10, 10, &ok, 2).unwrap();
    assert_err!(engine::validate_config(101, 10, &ok, 2), BadConfig);
    assert_err!(engine::validate_config(10, 101, &ok, 2), BadConfig);
    assert_err!(engine::validate_config(10, 10, &ok, 0), BadConfig); // hedge must be short c=1
    assert_err!(engine::validate_config(10, 10, &ok, 3), BadConfig); // short but c=2
    assert_err!(engine::validate_config(10, 10, &spec(&[(1, false), (2, false)]), 0), BadConfig); // no long side
    assert_err!(engine::validate_config(10, 10, &spec(&[(1, true), (1, false), (4, false)]), 1), BadConfig); // c > 3
    assert_err!(engine::validate_config(10, 10, &spec(&[(1, false)]), 0), BadConfig);
}

// ----------------------------------------------------------------------------------------------------- cancel

#[test]
fn cancel_before_the_bell_refunds_all_but_the_fee() {
    let mut w = World::new(10, 0);
    let d1 = w.dep(ALICE, LONG2, 1_000 * ONE).unwrap();
    w.dep(BOB, HEDGE, 500 * ONE).unwrap();
    let before = w.bal(ALICE);
    assert_eq!(w.cancel(ALICE, LONG2, 0).unwrap(), 999 * ONE);
    assert_eq!(w.bal(ALICE) - before, 999 * ONEU);
    assert!(w.pending(ALICE, LONG2).is_empty());
    assert_eq!(w.days[&d1].cancel_fee, ONEU);
    assert_eq!(w.pool.pooled, 501 * ONEU);
    w.close(d1, P100);
    assert_eq!(w.shares_of(ALICE, LONG2), 0);
    assert_eq!(w.tokens_of(TREASURY, HEDGE), 15 * ONEU / 10);
    assert_eq!(w.pool.tiers[HEDGE as usize].held, 501 * ONEU);
    assert_eq!(w.vault, 501 * ONEU);
}

#[test]
fn cancel_partial_keeps_the_rest_queued() {
    let mut w = World::new(10, 0);
    let d1 = w.dep(ALICE, LONG2, 1_000 * ONE).unwrap();
    w.dep(BOB, HEDGE, 1_000 * ONE).unwrap();
    assert_eq!(w.cancel(ALICE, LONG2, 400 * ONE).unwrap(), 3996 * ONE / 10);
    assert_eq!(w.pending(ALICE, LONG2), vec![(1, 600 * ONE)]);
    w.close(d1, P100);
    assert_eq!(w.tokens_of(ALICE, LONG2), 5994 * ONEU / 10);
}

#[test]
fn cancel_then_enter_again_the_same_day_counts_once() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 1_000 * ONE).unwrap();
    w.dep(BOB, HEDGE, 1_000 * ONE).unwrap();
    w.cancel(ALICE, LONG2, 0).unwrap();
    assert_eq!(w.dep(ALICE, LONG2, 300 * ONE).unwrap(), d1);
    assert_eq!(w.pending(ALICE, LONG2).len(), 1);
    w.close(d1, P100);
    assert_eq!(w.tokens_of(ALICE, LONG2), 300 * ONEU);
    w.claim(ALICE, d1, LONG2).unwrap();
    assert_eq!(w.tokens_of(ALICE, LONG2), 300 * ONEU);
    assert_eq!(w.pool.tiers[LONG2 as usize].held, 300 * ONEU);
}

#[test]
fn cancel_after_the_bell_is_refused() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 1_000 * ONE).unwrap();
    w.warp(w.cutoff(d1));
    assert_err!(w.cancel(ALICE, LONG2, 0), NothingToCancel);
    w.propose(OPERATOR, d1, P100).unwrap();
    assert_err!(w.cancel(ALICE, LONG2, 0), NothingToCancel);
}

#[test]
fn cancel_refuses_nothing_and_too_much() {
    let mut w = World::new(0, 0);
    assert_err!(w.cancel(ALICE, LONG2, 0), NothingToCancel);
    w.dep(ALICE, LONG2, 100 * ONE).unwrap();
    assert_err!(w.cancel(ALICE, LONG2, 100 * ONE + 1), NothingToCancel);
    assert_err!(w.cancel(BOB, LONG2, 0), NothingToCancel);
}

#[test]
fn cancel_by_the_treasury_pays_no_fee() {
    let mut w = World::new(10, 0);
    w.dep(TREASURY, HEDGE, 100 * ONE).unwrap();
    assert_eq!(w.cancel(TREASURY, HEDGE, 0).unwrap(), 100 * ONE);
    assert_eq!(w.pool.pooled, 0);
}

#[test]
fn cancel_fee_rolls_over_a_skipped_day() {
    let mut w = World::new(10, 0);
    let d1 = w.dep(ALICE, LONG2, 1_000 * ONE).unwrap();
    w.cancel(ALICE, LONG2, 0).unwrap();
    w.warp(w.cutoff(d1));
    w.skip(OPERATOR, d1).unwrap();
    assert_eq!(w.days[&d1].cancel_fee, 0);
    assert_eq!(w.days[&(d1 + 1)].cancel_fee, ONEU);
    w.close(d1 + 1, P100);
    assert_eq!(w.tokens_of(TREASURY, HEDGE), ONEU);
    assert_eq!(w.vault, ONEU);
}

#[test]
fn cancel_works_while_paused() {
    let mut w = World::new(0, 0);
    w.dep(ALICE, LONG2, 100 * ONE).unwrap();
    engine::configure(&mut w.pool, &key(ADMIN), engine::Setting::Paused(true)).unwrap();
    assert_eq!(w.cancel(ALICE, LONG2, 0).unwrap(), 100 * ONE);
}

/// An exit queued for a day, then a wipe before that day closes, then a new-generation exit the same day: only
/// the new one is paid, and the old one cannot dilute it.
#[test]
fn exit_queue_of_an_older_generation_is_worthless() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 100 * ONE).unwrap();
    w.dep(BOB, HEDGE, 100 * ONE).unwrap();
    w.close(d1, P100);
    // day 2 is open; alice queues an exit for day 2 before day... (day 1 is settled already, so queue for day 3:)
    w.close(2, P100);
    let sh = w.shares_of(ALICE, LONG2);
    let d3 = w.red(ALICE, LONG2, sh / 2).unwrap(); // queued for day 3, generation 0
    assert_eq!(d3, 3);
    // carol enters long 2x for day 3 too (generation 0 at queue time)
    w.dep(CAROL, LONG2, 10 * ONE).unwrap();
    w.close(3, 40 * ONE); // −60 %: long 2x wiped at day 3's close → alice's exit is worthless
    let (_, tok) = w.claim(ALICE, d3, LONG2).unwrap();
    assert_eq!(tok, 0);
    // carol's entry was filled after the wipe check, in the new generation, at a fair price
    assert_eq!(w.pool.tiers[LONG2 as usize].gen, 1);
    assert_eq!(w.tokens_of(CAROL, LONG2), 10 * ONEU);
    w.assert_backed();
}

/// The treasury's own exits are fee-free too (fees on; the fuzz only checks the users' side).
#[test]
fn treasury_exit_pays_no_fee() {
    let mut w = World::new(10, 0);
    let d1 = w.dep(TREASURY, HEDGE, 100 * ONE).unwrap();
    w.close(d1, P100);
    w.credit(TREASURY, HEDGE).unwrap();
    let sh = w.shares_of(TREASURY, HEDGE);
    let d2 = w.red(TREASURY, HEDGE, sh).unwrap();
    w.close(d2, P100);
    let (_, tok) = w.claim(TREASURY, d2, HEDGE).unwrap();
    assert_eq!(tok as u128, 100 * ONEU);
    // a user's exit of the same kind pays 0.1 % on the way in and on the way out
    let d3 = w.dep(ALICE, HEDGE, 100 * ONE).unwrap();
    w.close(d3, P100);
    let sh = w.shares_of(ALICE, HEDGE);
    let d4 = w.red(ALICE, HEDGE, sh).unwrap();
    w.close(d4, P100);
    let (_, tok) = w.claim(ALICE, d4, HEDGE).unwrap();
    approx(tok as u128, 999 * ONEU / 10 - 999 * ONEU / 10 / 1_000, 1, "alice pays both fees");
}

/// Funding is never more than the matched part, even when a crash makes prev / v huge (here −99.5 %).
#[test]
fn funding_is_capped_at_the_matched_part() {
    let mut w = World::new(0, 100); // 1 %/day at full imbalance
    let d1 = w.dep(ALICE, LONG2, ONE).unwrap(); // long exposure 1 token
    w.dep(BOB, HEDGE, 100 * ONE).unwrap(); // short exposure 100 → shorts pay
    w.close(d1, P100);
    let c = w.cutoff(2);
    w.warp(c);
    w.propose(ADMIN, 2, P100 / 200).unwrap(); // −99.5 %
    let r = w.settle(ADMIN, 2).unwrap();
    // uncapped: 1 % × 99/101 × 1 token × 200 ≈ 1.96 tokens; the matched part is 1 token
    assert_eq!(r.funding, ONEU);
    w.assert_backed();
}

/// An exit queued for a day that is skipped is filled at the next close and paid in full.
#[test]
fn skip_rolls_exits_too() {
    let mut w = World::new(0, 0);
    let d1 = w.dep(ALICE, LONG2, 100 * ONE).unwrap();
    w.dep(BOB, HEDGE, 100 * ONE).unwrap();
    w.close(d1, P100);
    let sh = w.shares_of(ALICE, LONG2);
    let d2 = w.red(ALICE, LONG2, sh).unwrap();
    assert_eq!(d2, 2);
    let c = w.cutoff(2);
    w.warp(c);
    w.skip(OPERATOR, 2).unwrap();
    assert_err!(w.claim(ALICE, d2, LONG2), NotSettled);
    w.close(3, 110 * ONE); // +10 % against day 1: alice was still in at day 3's close
    let (_, tok) = w.claim(ALICE, d2, LONG2).unwrap();
    approx(tok as u128 * 110 / ONEU, 12_000, 1, "$10,000 → $12,000 at 2x on +10 %");
    assert_eq!(w.pool.tiers[LONG2 as usize].held, 0);
    w.assert_backed();
}

// ---------------------------------------------------------------------------------------- user lead (12-03)

const VAULT_A: U = 13;
const VAULT_B: U = 14;
const LEAD: i64 = 1_800;

fn with_lead(fee_bps: u16) -> World {
    let mut w = World::new(fee_bps, 0);
    w.mint(VAULT_A, 1_000_000 * ONEU);
    w.mint(VAULT_B, 1_000_000 * ONEU);
    engine::configure(&mut w.pool, &key(ADMIN), Setting::UserLead(LEAD)).unwrap();
    engine::configure(&mut w.pool, &key(ADMIN), Setting::Vaults([key(VAULT_A), key(VAULT_B)])).unwrap();
    w
}

/// Inside the lead window an ordinary user's entry, cancel and exit are all refused (not moved to the next day);
/// one second earlier they are taken for the day; a registered vault is taken until the real cutoff.
#[test]
fn user_lead_refuses_users_inside_the_window_for_all_three_requests() {
    let mut w = with_lead(10);
    let d1 = w.dep(ALICE, LONG2, 100 * ONE).unwrap();
    w.dep(VAULT_A, HEDGE, 100 * ONE).unwrap();
    w.close(d1, P100);
    w.credit(ALICE, LONG2).unwrap();
    w.credit(VAULT_A, HEDGE).unwrap();
    let c2 = w.cutoff(2);
    // one second before the window: all three are taken for day 2
    w.warp(c2 - LEAD - 1);
    assert_eq!(w.dep(ALICE, LONG2, 10 * ONE).unwrap(), 2);
    assert_eq!(w.cancel(ALICE, LONG2, 5 * ONE).unwrap(), 5 * ONE - 5 * ONE / 1_000);
    assert_eq!(w.red(ALICE, LONG2, 1).unwrap(), 2);
    // inside the window (from cutoff − lead to the cutoff): refused, nothing changes
    for t in [c2 - LEAD, c2 - 1] {
        w.warp(t);
        let before = (w.bal(ALICE), w.vault, w.pending(ALICE, LONG2), w.shares_of(ALICE, LONG2));
        assert_err!(w.dep(ALICE, LONG2, 10 * ONE), UserWindowClosed);
        assert_err!(w.cancel(ALICE, LONG2, 0), UserWindowClosed);
        assert_err!(w.red(ALICE, LONG2, 1), UserWindowClosed);
        assert_err!(w.dep(BOB, SHORT1, 10 * ONE), UserWindowClosed); // a first request too
        assert_eq!(before, (w.bal(ALICE), w.vault, w.pending(ALICE, LONG2), w.shares_of(ALICE, LONG2)));
        // the vaults are not affected
        assert_eq!(w.dep(VAULT_A, HEDGE, 10 * ONE).unwrap(), 2);
        assert!(w.cancel(VAULT_A, HEDGE, ONE).is_ok());
        assert_eq!(w.red(VAULT_A, HEDGE, 1).unwrap(), 2);
        assert_eq!(w.dep(VAULT_B, LONG2, ONE).unwrap(), 2);
    }
    // at the cutoff the day is next day's: users are taken again (for day 3)
    w.warp(c2);
    assert_eq!(w.dep(ALICE, LONG2, 10 * ONE).unwrap(), 3);
    w.assert_backed();
}

/// A vault removed from the list is an ordinary user again; an empty slot never matches.
#[test]
fn user_lead_follows_the_vault_list() {
    let mut w = with_lead(0);
    let c1 = w.cutoff(1);
    w.warp(c1 - 10);
    w.dep(VAULT_A, HEDGE, ONE).unwrap();
    engine::configure(&mut w.pool, &key(ADMIN), Setting::Vaults([Pubkey::default(), key(VAULT_B)])).unwrap();
    assert_err!(w.dep(VAULT_A, HEDGE, ONE), UserWindowClosed);
    assert!(!engine::is_vault(&w.pool, &Pubkey::default()));
    w.dep(VAULT_B, HEDGE, ONE).unwrap();
    // lead 0: everyone until the cutoff (the pre-12-03 behaviour); VAULT_A's hedge request of this day was made while
    // it was listed (fee-free), so a second one now (fee-paying) is refused: its other tiers are not
    engine::configure(&mut w.pool, &key(ADMIN), Setting::UserLead(0)).unwrap();
    assert_err!(w.dep(VAULT_A, HEDGE, ONE), BucketMismatch);
    w.dep(VAULT_A, LONG2, ONE).unwrap();
    w.dep(ALICE, HEDGE, ONE).unwrap();
}

#[test]
fn configure_user_lead_and_vaults_admin_only_and_bounded() {
    let mut w = World::new(0, 0);
    for who in [OPERATOR, GUARDIAN, TREASURY, ALICE] {
        assert_err!(engine::configure(&mut w.pool, &key(who), Setting::UserLead(60)), NotAdmin);
        assert_err!(engine::configure(&mut w.pool, &key(who), Setting::Vaults([key(who), Pubkey::default()])), NotAdmin);
    }
    assert_err!(engine::configure(&mut w.pool, &key(ADMIN), Setting::UserLead(-1)), BadConfig);
    assert_err!(engine::configure(&mut w.pool, &key(ADMIN), Setting::UserLead(MAX_USER_LEAD_SECS + 1)), BadConfig);
    assert_err!(engine::configure(&mut w.pool, &key(ADMIN), Setting::Vaults([key(VAULT_A), key(VAULT_A)])), BadConfig);
    assert_eq!(w.pool.user_lead_secs, 0);
    assert_eq!(w.pool.vaults, [Pubkey::default(); MAX_VAULTS]);
    engine::configure(&mut w.pool, &key(ADMIN), Setting::UserLead(MAX_USER_LEAD_SECS)).unwrap();
    engine::configure(&mut w.pool, &key(ADMIN), Setting::Vaults([Pubkey::default(), Pubkey::default()])).unwrap();
    engine::configure(&mut w.pool, &key(ADMIN), Setting::Vaults([key(VAULT_A), Pubkey::default()])).unwrap();
    assert_eq!(w.pool.user_lead_secs, 3_600);
    assert_eq!(w.pool.vaults, [key(VAULT_A), Pubkey::default()]);
}

/// The Pool layout before 2026-12-03, field by field (copied from state.rs at 79e8200).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Default, Debug)]
struct PoolV1 {
    id: u64,
    mint: Pubkey,
    vault: Pubkey,
    admin: Pubkey,
    operator: Pubkey,
    guardian: Pubkey,
    treasury: Pubkey,
    fee_bps: u16,
    funding_bps: u16,
    max_move_bps: u16,
    dispute_window_secs: i64,
    paused: bool,
    hedge_tier: u8,
    n_tiers: u8,
    tiers: [Tier; MAX_TIERS],
    last_scheduled: u64,
    last_cutoff: i64,
    last_settled: u64,
    last_value: u64,
    open_epoch: u64,
    dust: u128,
    pooled: u128,
    skip_run: u64,
    fee_shares: u128,
    fee_gen: u32,
    bump: u8,
    vault_bump: u8,
}

fn v1_bytes(p: &PoolV1) -> Vec<u8> {
    use anchor_lang::Discriminator;
    let mut out = Pool::DISCRIMINATOR.to_vec();
    p.serialize(&mut out).unwrap();
    out
}

#[test]
fn migrate_reads_the_old_layout_and_keeps_every_field() {
    let k = |b: u8| Pubkey::new_from_array([b; 32]);
    let mut tiers = [Tier::default(); MAX_TIERS];
    for (i, t) in tiers.iter_mut().enumerate() {
        *t = Tier { c: i as u8 + 1, is_long: i % 2 == 0, gen: 7 + i as u32, held: 1_000 + i as u128, shares: (1u128 << 100) + i as u128 };
    }
    let old = PoolV1 {
        id: 0x0102_0304_0506_0708,
        mint: k(11),
        vault: k(12),
        admin: k(13),
        operator: k(14),
        guardian: k(15),
        treasury: k(16),
        fee_bps: 17,
        funding_bps: 18,
        max_move_bps: 1_900,
        dispute_window_secs: -20,
        paused: true,
        hedge_tier: 2,
        n_tiers: 5,
        tiers,
        last_scheduled: 21,
        last_cutoff: 22_000_000_000,
        last_settled: 23,
        last_value: u64::MAX - 24,
        open_epoch: 25,
        dust: u128::MAX - 26,
        pooled: 27,
        skip_run: 28,
        fee_shares: 29 << 90,
        fee_gen: 30,
        bump: 31,
        vault_bump: 32,
    };
    let bytes = v1_bytes(&old);
    assert_eq!(bytes.len(), POOL_V1_LEN, "the old layout is the new one minus the appended fields");
    let p = engine::read_v1_pool(&bytes).unwrap();
    assert_eq!(
        (p.id, p.mint, p.vault, p.admin, p.operator, p.guardian, p.treasury),
        (old.id, old.mint, old.vault, old.admin, old.operator, old.guardian, old.treasury)
    );
    assert_eq!(
        (p.fee_bps, p.funding_bps, p.max_move_bps, p.dispute_window_secs, p.paused, p.hedge_tier, p.n_tiers),
        (old.fee_bps, old.funding_bps, old.max_move_bps, old.dispute_window_secs, old.paused, old.hedge_tier, old.n_tiers)
    );
    assert_eq!(p.tiers, old.tiers);
    assert_eq!(
        (p.last_scheduled, p.last_cutoff, p.last_settled, p.last_value, p.open_epoch, p.dust, p.pooled, p.skip_run),
        (old.last_scheduled, old.last_cutoff, old.last_settled, old.last_value, old.open_epoch, old.dust, old.pooled, old.skip_run)
    );
    assert_eq!((p.fee_shares, p.fee_gen, p.bump, p.vault_bump), (old.fee_shares, old.fee_gen, old.bump, old.vault_bump));
    assert_eq!((p.user_lead_secs, p.vaults), (0, [Pubkey::default(); MAX_VAULTS]));
    // what migrate_pool leaves in the account: the old bytes, then zeros; it reads back as the same pool
    let mut grown = bytes.clone();
    grown.resize(POOL_LEN, 0);
    let q = Pool::try_deserialize(&mut &grown[..]).unwrap();
    assert_eq!(format!("{q:?}"), format!("{p:?}"));
    let mut again = Vec::new();
    q.try_serialize(&mut again).unwrap();
    assert_eq!(again, grown);
    // refusals: a pool of the current size, another account type, a truncated or odd size
    assert_err!(engine::read_v1_pool(&grown), AlreadyMigrated);
    let mut wrong = bytes.clone();
    wrong[0] ^= 1;
    assert_err!(engine::read_v1_pool(&wrong), WrongPool);
    assert_err!(engine::read_v1_pool(&bytes[..bytes.len() - 1]), BadState);
    assert_err!(engine::read_v1_pool(&bytes[..4]), WrongPool);
}

// ------------------------------------------------------------------- fees: the platform's, the vaults fee-free

/// The registered vaults pay no fee on their entries, cancels and exits (2026-12-04: the fees are the platform's, the
/// treasury, and the vaults are fee-free by being listed, not by being the treasury); the users' fees still all go to
/// the treasury.
#[test]
fn listed_vaults_pay_no_fee_and_the_treasury_collects_the_users() {
    let mut w = World::new(10, 0);
    engine::configure(&mut w.pool, &key(ADMIN), Setting::Vaults([key(VAULT_A), key(VAULT_B)])).unwrap();
    w.mint(VAULT_A, 100 * ONEU);
    w.mint(VAULT_B, 100 * ONEU);
    let d1 = w.dep(VAULT_A, HEDGE, 10 * ONE).unwrap();
    w.dep(VAULT_B, LONG2, 6 * ONE).unwrap();
    assert_eq!(w.cancel(VAULT_B, LONG2, ONE).unwrap(), ONE, "a vault's cancel keeps no fee");
    w.dep(ALICE, LONG2, 1_000 * ONE).unwrap();
    w.close(d1, P100);
    let (sh, _) = w.claim(VAULT_A, d1, HEDGE).unwrap();
    approx(engine::shares_to_tokens(&w.pool, HEDGE as usize, sh), 10 * ONEU, 1, "the vault's hedge entry, in full");
    approx(w.tokens_of(VAULT_B, LONG2), 5 * ONEU, 1, "the stock vault's long 2x entry, in full");
    // the fee shares are alice's 0.1 % alone
    approx(engine::shares_to_tokens(&w.pool, HEDGE as usize, w.pool.fee_shares), ONEU, 1, "only the user's fee");
    let d2 = w.red(VAULT_A, HEDGE, sh).unwrap();
    w.close(d2, P100);
    let (_, tok) = w.claim(VAULT_A, d2, HEDGE).unwrap();
    approx(tok as u128, 10 * ONEU, 1, "the vault's exit, in full");
    approx(engine::shares_to_tokens(&w.pool, HEDGE as usize, w.pool.fee_shares), ONEU, 1, "no fee from the vault's exit");
}

/// A vault taken off the list pays the fee like anyone; the list changing mid-day refuses that vault's second request
/// of the day (its bucket was fixed by the first).
#[test]
fn an_unlisted_vault_pays_the_fee_and_a_mid_day_list_change_is_a_bucket_mismatch() {
    let mut w = World::new(10, 0);
    engine::configure(&mut w.pool, &key(ADMIN), Setting::Vaults([key(VAULT_A), Pubkey::default()])).unwrap();
    w.mint(VAULT_A, 100 * ONEU);
    w.dep(VAULT_A, HEDGE, ONE).unwrap();
    engine::configure(&mut w.pool, &key(ADMIN), Setting::Vaults([Pubkey::default(), Pubkey::default()])).unwrap();
    assert_err!(w.dep(VAULT_A, HEDGE, ONE), BucketMismatch);
    let mut w = World::new(10, 0);
    w.mint(VAULT_A, 100 * ONEU);
    let d = w.dep(VAULT_A, HEDGE, 10 * ONE).unwrap();
    w.close(d, P100);
    let (sh, _) = w.claim(VAULT_A, d, HEDGE).unwrap();
    approx(engine::shares_to_tokens(&w.pool, HEDGE as usize, sh), 10 * ONEU - ONEU / 100, 1, "not listed: it pays 0.1 %");
}

/// The fee shares waiting in the pool are the treasury's: a fee-free vault's hedge booking never takes them, the
/// treasury's does (the bug the first version of the vault exemption had: the sweep followed the exemption).
#[test]
fn a_vaults_hedge_booking_never_sweeps_the_treasurys_fee_shares() {
    let mut w = World::new(10, 0);
    engine::configure(&mut w.pool, &key(ADMIN), Setting::Vaults([key(VAULT_A), Pubkey::default()])).unwrap();
    w.mint(VAULT_A, 100 * ONEU);
    let d = w.dep(VAULT_A, HEDGE, 10 * ONE).unwrap();
    w.dep(ALICE, LONG2, 1_000 * ONE).unwrap();
    w.close(d, P100);
    let waiting = w.pool.fee_shares;
    assert!(waiting > 0);
    w.claim(VAULT_A, d, HEDGE).unwrap();
    assert_eq!(w.pool.fee_shares, waiting, "the vault took the treasury's fee shares");
    approx(w.tokens_of(VAULT_A, HEDGE), 10 * ONEU, 1, "the vault's own");
    w.credit(TREASURY, HEDGE).unwrap();
    assert_eq!(w.pool.fee_shares, 0);
    approx(w.tokens_of(TREASURY, HEDGE), ONEU, 1, "the treasury's fees");
}

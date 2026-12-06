//! Regressions of the 2026-12-02 pre-launch audit (/root/ops/audit/sharepot-solana/20261202-2137): every attack the
//! audit proved with the World simulator, replayed against the fixed engine, plus the rules added with the fixes.
//! Tests marked `[old-api]` use only what the World offered before the fixes, so they also run (and fail) against
//! the pre-fix engine.

use super::*;

fn dollars(raw: i128) -> f64 {
    raw as f64 / USD as f64
}

/// Shares down to one, so that a gift would move the share price as far as possible (the audit's set-up).
fn sole_holder_with_one_share(w: &mut World, who: U) {
    w.at_member(2);
    w.dep(who, USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    let sh = w.shares_of(who);
    w.at_member(3);
    w.wd(who, sh - 1).unwrap();
    w.settle(3, val(100));
    w.close().unwrap();
    w.claim(who).unwrap();
    assert_eq!(w.v.total_shares, 1);
}

// ------------------------------------------------------------------------------------------- F-A inflation

// [old-api]
/// audit_01: mallory, the only holder with ONE share, sends $10,000 straight into the vault's USDC account in the
/// same transaction as close_day, so that alice's pending $10,000 would round down to 0 shares. The gift is not on
/// the vault's books: alice gets her full share, mallory loses the gift.
#[test]
fn fix_a_a_gift_cannot_inflate_the_share_price() {
    let mut w = opened(KIND_STABLE, 0, 0);
    let m0 = w.uu[&MALLORY];
    sole_holder_with_one_share(&mut w, MALLORY);
    w.at_member(4);
    w.dep(ALICE, 10_000 * USD, 0).unwrap();
    w.settle(4, val(100));
    *w.uu.get_mut(&MALLORY).unwrap() -= 10_000 * USD;
    w.usdc += 10_000 * USD; // a plain SPL transfer into usdc_account
    w.close().unwrap();
    let alice_sh = w.shares_of(ALICE);
    assert!(alice_sh > 0, "alice's $10,000 minted 0 shares");
    w.at_member(5);
    w.wd(MALLORY, 1).unwrap();
    w.wd(ALICE, alice_sh).unwrap();
    w.settle(5, val(100));
    w.close().unwrap();
    let _ = w.claim(MALLORY);
    let a = w.claim(ALICE).unwrap();
    let profit = w.uu[&MALLORY] as i128 - m0 as i128;
    println!("fix_a 01: alice {} shares, paid back ${:.6}; mallory ${:.2}", alice_sh, dollars(a as i128), dollars(profit));
    assert!(a + 1 >= 10_000 * USD, "alice got back {a}");
    assert!(profit <= -(10_000 * USD as i128), "mallory profited {profit}");
    w.check();
}

// [old-api]
/// audit_01b: a smaller gift ($6,000) — partial theft before the fix (alice got $8,000 back).
#[test]
fn fix_a_a_partial_gift_takes_nothing() {
    let mut w = opened(KIND_STABLE, 0, 0);
    let m0 = w.uu[&MALLORY];
    sole_holder_with_one_share(&mut w, MALLORY);
    w.at_member(4);
    w.dep(ALICE, 10_000 * USD, 0).unwrap();
    w.settle(4, val(100));
    *w.uu.get_mut(&MALLORY).unwrap() -= 6_000 * USD;
    w.usdc += 6_000 * USD;
    w.close().unwrap();
    let alice_sh = w.shares_of(ALICE);
    w.at_member(5);
    w.wd(MALLORY, 1).unwrap();
    w.wd(ALICE, alice_sh).unwrap();
    w.settle(5, val(100));
    w.close().unwrap();
    let _ = w.claim(MALLORY);
    let a = w.claim(ALICE).unwrap();
    let profit = w.uu[&MALLORY] as i128 - m0 as i128;
    println!("fix_a 01b: alice paid back ${:.6}; mallory ${:.2}", dollars(a as i128), dollars(profit));
    assert!(a + 1 >= 10_000 * USD, "alice got back {a}");
    assert!(profit < 0, "mallory profited {profit}");
}

// [old-api]
/// Gifts are dust everywhere, not only in NAV: gifted stock cannot be sold or entered by the keeper (no laundering
/// it into NAV), gifted USDC does not make a claim liquid.
#[test]
fn fix_a_gifted_tokens_stay_out_of_the_books() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.vcredit();
    w.stock += 5 * TOK; // gifts
    w.usdc += 300 * USD;
    w.at_gap(3);
    assert!(w.enter(KEEPER, TOK).is_err(), "entered gifted stock");
    assert!(w.sell(KEEPER, TOK, 100 * USD).is_err(), "sold gifted stock");
    // (and the books never let more stock leave than they explain, whatever the caller checked)
    assert!(engine::ledger_out(&mut w.v.clone(), w.v.stock_ledger + 1).is_err());
    w.at_member(4);
    let sh = w.shares_of(ALICE);
    w.wd(ALICE, sh).unwrap();
    w.settle(3, val(100));
    w.settle(4, val(100));
    let r = w.close().unwrap();
    assert_eq!(r.nav, 1_000 * USD as u128, "the gifts are not NAV");
    assert_eq!(w.owed_of(ALICE), 1_000 * USD);
    // ...nor spendable: everything on the books is owed to alice
    assert!(w.buy(KEEPER, 100 * USD, TOK).is_err(), "bought with gifted USDC");
    assert_eq!(w.claim(ALICE).unwrap(), 1_000 * USD);
    w.check();
}

/// Never take money for (almost) nothing: a day whose deposits would get less than one share per USDC is refused,
/// and nothing changes. With the virtual holder (1e6 shares) that needs a share price above $1, i.e. about $1M given
/// to a vault of (almost) no shares — here an admin top-up; a gift into the token accounts does not count at all.
#[test]
fn fix_a_a_day_with_almost_no_shares_is_refused_not_priced() {
    let mut w = opened(KIND_STABLE, 0, 0);
    sole_holder_with_one_share(&mut w, MALLORY);
    w.at_member(4);
    w.dep(ALICE, USD, 0).unwrap();
    w.settle(4, val(100));
    w.usdc += 5_000_000 * USD; // a gift: ignored, alice prices normally
    let mut g = w.clone();
    g.close().unwrap();
    assert!(g.shares_of(ALICE) >= INITIAL_SHARES * USD as u128 / 4, "alice got {} shares", g.shares_of(ALICE));
    // top-ups are on the books. $400k: a share is worth ~$0.40, alice still gets ≥ 1 share per USDC
    let mut h = w.clone();
    h.top_up(ADMIN, 400_000 * USD).unwrap();
    h.close().unwrap();
    assert!(h.shares_of(ALICE) >= 1);
    // $2M: a share would be worth ~$2, alice's $1 would get 0 shares: refused, nothing changes
    w.top_up(ADMIN, 2_000_000 * USD).unwrap();
    let before = w.v.clone();
    assert_err!(w.close(), ZeroShares);
    assert_eq!((w.v.total_shares, w.v.pending_usdc, w.v.n_open), (before.total_shares, before.pending_usdc, before.n_open));
}

/// The virtual holder: an empty vault prices at INITIAL_SHARES as before; a small vault prices pro-rata (with the
/// holder); the holder keeps at most (share price / initial − 1) raw units.
#[test]
fn fix_a_virtual_holder_prices_like_before_and_keeps_only_dust() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 0, 10 * TOK).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    assert_eq!(w.shares_of(ALICE), 1_000 * USD as u128 * INITIAL_SHARES); // empty vault: as before
    w.at_member(3);
    w.dep(BOB, 1_000 * USD, 0).unwrap();
    w.settle(3, val(300)); // alice's NAV tripled
    w.close().unwrap();
    let b = w.shares_of(BOB);
    let fair = 1_000 * USD as u128 * w.vdays[&3].total_shares / w.vdays[&3].nav_hi;
    assert!(b.abs_diff(fair) <= fair / 1_000_000_000, "bob {b} vs fair {fair}");
    w.at_member(4);
    let a = w.shares_of(ALICE);
    w.wd(ALICE, a).unwrap();
    w.wd(BOB, b).unwrap();
    w.settle(4, val(300));
    w.close().unwrap();
    let (oa, ob) = (w.owed_of(ALICE), w.owed_of(BOB));
    assert!(oa <= 3_000 * USD && oa + 3 >= 3_000 * USD, "alice owed {oa}");
    assert!(ob <= 1_000 * USD && ob + 3 >= 1_000 * USD, "bob owed {ob}");
}

// ------------------------------------------------------------------------------------- F-E perp_claim record

// [old-api]
/// audit_02, on the stock vault: an exit of day D and a filled-but-unbooked entry of day E; an outsider claims D
/// into another token account of the Authority, then calls the vault's perp_claim(D) with E's day passed, so that
/// the perp books E and returns Ok with 0 tokens. The vault refuses (the exit is not in the position), the record
/// stays, close_day stays blocked until sweep + resolve_exit.
#[test]
fn fix_e_perp_claim_never_drops_an_exit_without_its_tokens() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 10 * TOK).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_gap(3);
    w.vcredit();
    w.enter(KEEPER, 5 * TOK).unwrap(); // day 3
    w.settle(3, val(100));
    w.vcredit();
    w.at_gap(4);
    let ps = w.vpos().unwrap().shares;
    w.exit(KEEPER, ps).unwrap(); // day 4
    w.at_gap(5); // day 4's close is late; the keeper enters its other 5 tokens for day 5
    w.enter(KEEPER, 5 * TOK).unwrap();
    w.settle(4, val(100));
    w.settle(5, val(100));
    let stranded = w.outsider_claim(4, false);
    assert!(stranded > 0);
    let r = w.vclaim(4);
    println!("fix_e: vault perp_claim(4) after an outside claim -> {:?}, n_pexits {}", r.as_ref().map(|_| ()), w.v.n_pexits);
    assert!(r.is_err(), "perp_claim dropped the exit record with nothing paid");
    assert_eq!(w.v.n_pexits, 1);
    w.at_member(6);
    w.dep(MALLORY, 1_000 * USD, 0).unwrap();
    w.settle(6, val(100));
    w.vcredit();
    assert!(is_verr(&w.close(), VaultError::ExitClaimedElsewhere));
    w.sweep().unwrap();
    w.resolve(4).unwrap();
    let c = w.close().unwrap();
    // alice's 10 tokens + $1,000: mallory's $1,000 buys exactly half
    assert_eq!(c.nav, 2_000 * USD as u128);
    assert_eq!(w.shares_of(MALLORY), w.shares_of(ALICE) / 2);
    w.check();
}

/// The vault's claim must bring exactly the exit's tokens (the perp's own formula), else nothing is booked.
#[test]
fn fix_e_exit_claimed_wants_exactly_the_exit_tokens() {
    let (mut w, d, _) = {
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
        let ps = w.vpos().unwrap().shares;
        w.exit_with(KEEPER, Some(DESK), ps).unwrap();
        w.settle(4, val(100));
        (w, 4u64, 0u64)
    };
    let pos = w.vpos().unwrap();
    engine::check_claim(&w.v, &pos, d).unwrap();
    let mut gone = pos.clone();
    gone.n_exits = 0;
    gone.exits = Default::default();
    let s = w.days[&d].clone();
    let tok = engine::exit_tokens(&w.v.pexits[0], &s, w.tier()).unwrap() as u64;
    assert_eq!(tok, 10 * TOK);
    assert_err!(engine::exit_claimed(&mut w.v.clone(), &gone, &s, d, tok - 1), ClaimMismatch);
    assert_err!(engine::exit_claimed(&mut w.v.clone(), &gone, &s, d, 0), ClaimMismatch);
    assert_err!(engine::exit_claimed(&mut w.v.clone(), &pos, &s, d, tok), UnknownExit); // still in the position
    assert_err!(engine::exit_claimed(&mut w.v.clone(), &gone, &w.days[&3].clone(), d, tok), NotSettled);
    w.vclaim(d).unwrap();
}

// -------------------------------------------------------------------------------------- sync_member events

/// sync_member with nothing to book changes nothing and emits nothing (no free event spam).
#[test]
fn fix_sync_member_with_nothing_to_book_is_silent() {
    let mut w = opened(KIND_STABLE, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 100 * USD, 0).unwrap();
    let m0 = w.members[&ALICE].clone();
    assert_eq!(w.sync(ALICE).unwrap(), None); // not priced yet
    assert_eq!(format!("{:?}", w.members[&ALICE]), format!("{m0:?}"));
    w.settle(2, val(100));
    w.close().unwrap();
    assert_eq!(w.sync(ALICE).unwrap(), Some((100 * USD as u128 * INITIAL_SHARES, 0)));
    let m1 = w.members[&ALICE].clone();
    for _ in 0..3 {
        assert_eq!(w.sync(ALICE).unwrap(), None);
    }
    assert_eq!(format!("{:?}", w.members[&ALICE]), format!("{m1:?}"));
}

// ----------------------------------------------------------------------------- F-B the 1x guard and pending

// [old-api]
/// audit_06: deposits made in day 3's gap belong to day 4; the keeper alone tried to put alice's AND bob's pending
/// stock into Long 2x, backed by carol's pending USDC. Only the vault's own assets count now.
#[test]
fn fix_b_one_x_guard_and_buys_ignore_pending_deposits() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 10 * TOK).unwrap(); // alice: $2,000, 0.5x
    w.settle(2, val(100));
    w.close().unwrap();
    w.vcredit();
    w.at_member(3);
    w.pdep(P1, SHORT2, 100 * TOK).unwrap(); // the other side: the vault's long is matched
    w.at_gap(3);
    w.dep(BOB, 0, 100 * TOK).unwrap();
    w.dep(CAROL, 10_000 * USD, 0).unwrap();
    let r = w.enter(KEEPER, 110 * TOK);
    println!("fix_b: perp_enter 110 TOK (alice owns 10) -> {:?}", r.as_ref().map(|_| ()));
    assert!(r.is_err(), "pending stock went into Long 2x");
    assert!(w.enter(KEEPER, 11 * TOK).is_err(), "more than the vault's own stock");
    // carol's pending USDC is not the vault's: a buy may spend only alice's $1,000
    assert!(w.buy(KEEPER, 1_001 * USD, w.tok_for(1_001 * USD) + 1).is_err(), "a buy spent pending USDC");
    w.enter(KEEPER, 10 * TOK).unwrap(); // her own 10 tokens = $1,000 ≤ her $1,000 USDC: exactly 1x
    // the 1x guard would allow $50 more (the 5 % slack), but the vault has no stock of its own left: bob's is pending
    assert!(w.enter(KEEPER, TOK / 2).is_err(), "bob's pending stock went into Long 2x");
    w.settle(3, val(100));
    w.vcredit();
    w.settle(4, val(95));
    w.vcredit();
    let cl = w.close().unwrap();
    let lev = (1.0 - cl.nav as f64 / (2_000.0 * USD as f64)) / 0.05;
    println!("fix_b: alice NAV $2,000 -> ${:.2} on a 5% fall: {:.2}x", cl.nav as f64 / USD as f64, lev);
    assert!(lev <= 1.06, "effective leverage {lev}");
    w.check();
}

// ------------------------------------------------------------------------------ F-D keeper enter + cancel

// [old-api]
/// audit_03: the keeper alone looped perp_enter + perp_cancel; every cancel keeps the entry fee for the treasury.
/// perp_cancel is the admin's now: the keeper's loop moves nothing.
#[test]
fn fix_d_the_keeper_cannot_cancel_entries() {
    let mut w = opened(KIND_STOCK, 10, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 10 * TOK).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.vcredit();
    w.at_member(3);
    let s0 = w.stock + w.vpos().map(|p| p.entries[..p.n_entries as usize].iter().map(|e| e.dep).sum::<u64>()).unwrap_or(0);
    let mut cycles = 0;
    while cycles < 2_000 {
        let amt = w.stock;
        if amt != 0 && w.enter(KEEPER, amt).is_err() {
            break;
        }
        if w.cancel(KEEPER, 0).is_err() {
            break;
        }
        cycles += 1;
    }
    let pending: u64 = w.vpos().map(|p| p.entries[..p.n_entries as usize].iter().map(|e| e.dep).sum()).unwrap_or(0);
    println!("fix_d: {} enter+cancel cycles by the keeper; stock {} + entry {} of {}", cycles, w.stock, pending, s0);
    assert_eq!(cycles, 0, "the keeper cancelled an entry");
    assert_eq!(w.stock + pending, s0, "stock lost");
    assert_eq!(w.days[&3].cancel_fee, 0);
}

// ---------------------------------------------------------------------- ② keeper + desk round trips

/// audit_04, on the stock vault: keeper + desk trade back and forth at the edge of the price bound (3 %). The
/// turnover cap — 25 % (default) of the vault's value at trade time + the flow allowance of priced deposits — bounds
/// what one perp day can lose to about bound × that; pending deposits are never touched.
#[test]
fn fix_2_round_trips_are_capped_per_perp_day() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_member(3);
    w.dep(BOB, 5_000 * USD, 0).unwrap(); // pending until day 3's close
    let lv = w.pool.last_value;
    let bound = w.v.trade_bound_bps as u128;
    let mut drained = 0i128;
    let mut caps = 0i128;
    for day in [3u64, 4] {
        let desk0 = w.uu[&DESK] as i128 + (w.us[&DESK] as f64 * px(lv)) as i128;
        // the day's allowance at its start: 25 % of the vault's value now + the flow allowance left
        let cap = (w.nav_now() * w.v.turnover_bps as u128 / BPS) as i128 + w.v.flow_left as i128;
        let trips = round_trips(&mut w, 60);
        let desk_gain = w.uu[&DESK] as i128 + (w.us[&DESK] as f64 * px(lv)) as i128 - desk0;
        println!("fix_2: day {day}: {trips} legs; desk gained ${:.2}, the day's allowance ${:.2}", dollars(desk_gain), dollars(cap));
        // bound / (1 − bound) of the allowance: a sale at −3 % counts the USDC it brings
        assert!(desk_gain * (10_000 - bound as i128) <= cap * bound as i128 + USD as i128 * 10_000, "day {day}: drained ${:.2}", dollars(desk_gain));
        assert!(w.usdc as u128 >= w.v.pending_usdc as u128 + w.v.owed_usdc as u128, "pending/owed USDC spent");
        drained += desk_gain;
        caps += cap;
        w.settle(day, val(100));
        if day == 3 {
            let c = w.close(); // prices bob, solvent
            assert!(c.is_ok(), "day {day} close: {c:?}");
        }
    }
    // bob's pending $5,000 was all there when day 3 priced it
    assert_eq!(w.vdays[&3].dep_usd, 5_000 * USD as u128);
    println!("fix_2: two days drained ${:.2} of allowances ${:.2}", dollars(drained), dollars(caps));
}

/// keeper + desk (both keys leaked) at the edge of the bound: sell the vault's own stock at −3 %, buy with its own
/// USDC at +3 %, each leg as big as the program lets through (halving until it does), until both legs are refused.
/// Returns the legs done.
fn round_trips(w: &mut World, max: usize) -> usize {
    let lv = w.pool.last_value;
    let bound = w.v.trade_bound_bps as u128;
    let mut legs = 0;
    let mut stuck = 0;
    while legs < max && stuck < 2 {
        let own_stock = w.stock.min(w.v.stock_ledger).saturating_sub(w.v.pending_stock);
        let own_usdc = (w.usdc as i128 - w.v.owed_usdc as i128 - w.v.pending_usdc as i128).max(0) as u64;
        let done = if own_stock * 2 >= w.tok_for(USD).max(1) * 2 && own_stock > 0 {
            // sell
            let mut g = own_stock;
            loop {
                let worth = engine::usd(&w.v, g as u128, lv, true).unwrap();
                let min_out = (crate::math::mul_div_ceil(worth, BPS - bound, BPS).unwrap() as u64).max(1);
                if w.sell(KEEPER, g, min_out).is_ok() {
                    break true;
                }
                g /= 2;
                if g < w.tok_for(USD).max(1) {
                    break false;
                }
            }
        } else if own_usdc >= USD {
            // buy
            let mut u = own_usdc;
            loop {
                let mut g = (u as f64 / 1.03 / px(lv)).ceil() as u64;
                while engine::check_buy_price(&w.v, &w.pool, u, g).is_err() {
                    g += 1;
                }
                if w.buy(KEEPER, u, g).is_ok() {
                    break true;
                }
                u /= 2;
                if u < USD {
                    break false;
                }
            }
        } else {
            false
        };
        if done {
            legs += 1;
            stuck = 0;
        } else {
            stuck += 1;
            if stuck == 1 {
                // the other leg may still fit: try it next (sell ↔ buy)
                let own_stock = w.stock.min(w.v.stock_ledger).saturating_sub(w.v.pending_stock);
                let own_usdc = (w.usdc as i128 - w.v.owed_usdc as i128 - w.v.pending_usdc as i128).max(0) as u64;
                if own_stock == 0 || own_usdc < USD {
                    break;
                }
                // try a buy when the sale did not fit, and the reverse
                let u = own_usdc / 2;
                let mut g = (u as f64 / 1.03 / px(lv)).ceil() as u64;
                while engine::check_buy_price(&w.v, &w.pool, u, g).is_err() {
                    g += 1;
                }
                if u >= USD && w.buy(KEEPER, u, g).is_ok() {
                    legs += 1;
                    stuck = 0;
                }
            }
        }
    }
    legs
}

/// The cap in detail: the daily part is 25 % (default) of the vault's value at trade time and resets when the next
/// perp day settles or is skipped; the flow allowance (priced deposits) is used after it; admin-set (0 = flow
/// allowance only); sales that only raise USDC the vault owes — rounded up by one stock unit — do not count.
#[test]
fn fix_2_turnover_cap_rules() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    let left = |w: &World| engine::turnover_room(&w.v, &w.pool, w.nav_now()).unwrap();
    assert_eq!((w.v.turnover_bps, w.v.flow_left, w.nav_now()), (2_500, 1_000 * USD, 1_000 * USD as u128));
    assert_eq!(left(&w), 1_250 * USD as u128); // $250 of the day + $1,000 of alice's priced deposit
    w.at_gap(3);
    w.buy(KEEPER, 1_000 * USD, 10 * TOK).unwrap();
    assert_eq!((w.v.turnover_used, w.v.flow_left), (250 * USD, 250 * USD));
    w.sell(KEEPER, 2 * TOK, 200 * USD).unwrap();
    assert_eq!(left(&w), 50 * USD as u128);
    assert_err!(w.buy(KEEPER, 51 * USD, w.tok_for(51 * USD) + 1), TurnoverCap);
    w.buy(KEEPER, 50 * USD, TOK / 2).unwrap();
    assert_err!(w.sell(KEEPER, TOK / 100, USD), TurnoverCap);
    // the next settled day: a new daily part, on the vault's value now
    w.settle(3, val(100));
    assert_eq!((w.nav_now(), left(&w)), (1_000 * USD as u128, 250 * USD as u128));
    w.sell(KEEPER, TOK, 100 * USD).unwrap();
    // admin: 0 = only the flow allowance (none left)
    engine::configure(&mut w.v, &key(ADMIN), Setting::Turnover(0)).unwrap();
    assert_err!(w.sell(KEEPER, TOK, 100 * USD), TurnoverCap);
    // alice leaves: the sale that raises what she is owed does not count, rounded up by one stock unit
    w.at_member(4);
    let sh = w.shares_of(ALICE);
    w.wd(ALICE, sh).unwrap();
    w.settle(4, val(100));
    w.close().unwrap();
    assert_eq!(left(&w), 0);
    assert_eq!((w.v.owed_usdc, w.usdc, w.stock), (1_000 * USD, 250 * USD, 15 * TOK / 2));
    assert_err!(w.sell(KEEPER, 15 * TOK / 2, 781 * USD), TurnoverCap); // $31 more than she is owed counts
    assert_eq!(engine::unit_tolerance(&w.v, &w.pool).unwrap(), 2); // 1 raw unit at $100 × 1.03, rounded up
    assert_err!(w.sell(KEEPER, 15 * TOK / 2, 750 * USD + 3), TurnoverCap);
    w.sell(KEEPER, 15 * TOK / 2, 750 * USD + 2).unwrap(); // the shortfall + one unit's rounding
    assert_eq!(w.claim(ALICE).unwrap(), 1_000 * USD);
    w.check();
}

// ---------------------------------------------------------------------------- the stable vault stays at 0x

// [old-api]
/// The stable vault never buys loose stock (`trade(buy)` is refused); `hedge_buy` buys and enters the hedge in one
/// instruction.
#[test]
fn fix_7_the_stable_vault_does_not_buy_loose_stock() {
    let mut w = opened(KIND_STABLE, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_gap(3);
    let r = w.buy(KEEPER, 1_000 * USD, 10 * TOK);
    assert!(r.is_err(), "the stable vault bought loose stock");
}

#[test]
fn fix_7_hedge_buy_trades_and_hedges_in_one_instruction() {
    let mut w = opened(KIND_STABLE, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_member(3);
    w.dep(BOB, 500 * USD, 0).unwrap(); // pending: not the vault's to spend
    w.at_gap(3);
    assert_err!(w.hedge_buy(KEEPER, 100 * USD, TOK), WrongAccount); // no position yet (the perp's credit makes it)
    w.vcredit();
    assert_err!(w.hedge_buy(MALLORY, 100 * USD, TOK), NotKeeper);
    assert_err!(w.hedge_buy(KEEPER, 1_001 * USD, w.tok_for(1_001 * USD) + 1), SpendsOwed);
    assert_err!(w.hedge_buy(KEEPER, 1_000 * USD, 9 * TOK), PriceOutOfBound); // $111 a token
    assert_err!(w.hedge_buy(KEEPER, 1_000 * USD, 0), Zero);
    let d = w.hedge_buy(KEEPER, 600 * USD, 6 * TOK).unwrap();
    assert_eq!(d, 3);
    // the cap's base counts the entry waiting for its close: $400 + 6 tokens − bob's pending $500 → still $1,000
    assert_eq!(w.nav_now(), 1_000 * USD as u128);
    let pos = w.vpos().unwrap();
    assert_eq!((pos.n_entries, pos.entries[0].day, pos.entries[0].dep), (1, 3, 6 * TOK));
    assert_eq!((w.stock, w.v.stock_ledger, w.v.usdc_ledger), (0, 0, 900 * USD)); // no loose stock; bob's $500 untouched
    w.hedge_buy(KEEPER, 400 * USD, 4 * TOK).unwrap();
    assert_eq!(w.vpos().unwrap().entries[0].dep, 10 * TOK);
    // the stock vault has no hedge_buy
    let mut s = opened(KIND_STOCK, 0, 0);
    s.at_member(2);
    s.dep(ALICE, 1_000 * USD, 0).unwrap();
    s.settle(2, val(100));
    s.close().unwrap();
    s.vcredit();
    assert_err!(s.hedge_buy(KEEPER, 100 * USD, TOK), WrongKind);
    // the same turnover cap as trade: of $250 (25 % of $1,000) + $1,000 (alice's priced deposit), $250 is left
    assert_eq!(engine::turnover_room(&w.v, &w.pool, w.nav_now()).unwrap(), 250 * USD as u128);
    w.settle(3, val(100));
    w.vcredit();
    w.at_member(4);
    w.dep(CAROL, USD, 0).unwrap();
    w.settle(4, val(120)); // the hedge is unmatched here (no longs): it moves with the stock; matched it would not
    w.vcredit();
    w.close().unwrap();
    w.check();
}

// ------------------------------------------------------------------------------- skips do not freeze the gap

// [old-api]
/// A skipped perp day's vault requests are priced with the next settled day; they no longer block the keeper's
/// perp actions in the next day's gap (before: EarlierDayOpen for a whole day).
#[test]
fn fix_8_a_skip_does_not_freeze_the_keeper() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 10 * TOK).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.vcredit();
    w.at_member(3);
    w.dep(BOB, 500 * USD, 0).unwrap();
    w.skip(3); // no close on day 3: bob's request rolls into day 4
    w.at_gap(4);
    let r = w.enter(KEEPER, 4 * TOK);
    println!("fix_8: perp_enter in day 4's gap after day 3 was skipped -> {:?}", r.as_ref().map(|_| ()));
    r.unwrap();
    w.settle(4, val(100));
    w.vcredit();
    let c = w.close().unwrap();
    assert_eq!(c.days, 1);
    assert_eq!((w.vdays[&3].priced_at_day, w.shares_of(BOB) / INITIAL_SHARES), (4, 500 * USD as u128));
    w.check();
}

/// Only days a settled perp day has filled block (close_day could price them now); a later settlement of the
/// earlier day does not freeze the gap either: that day is then priced together with this one.
#[test]
fn fix_8_only_priceable_days_block() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 10 * TOK).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.vcredit();
    w.at_member(3);
    w.dep(BOB, 500 * USD, 0).unwrap();
    // day 3 not settled yet in day 4's gap (late proposal): the keeper acts
    w.at_gap(4);
    w.enter(KEEPER, 2 * TOK).unwrap();
    w.settle(3, val(100));
    // now day 3 is priceable, but the day-4 entry it waits for blocks the close until day 4 settles
    assert_err!(w.close(), EntryUnbooked);
    w.settle(4, val(100));
    w.vcredit();
    assert_eq!(w.close().unwrap().days, 1);
    assert_eq!(w.vdays[&3].priced_at_day, 4);
    // day 5: settled but not closed → day 6's gap is blocked until close_day runs (anyone)
    w.at_member(5);
    w.dep(CAROL, 100 * USD, 0).unwrap();
    w.settle(5, val(100));
    w.at_gap(6);
    assert_err!(w.enter(KEEPER, TOK), EarlierDayOpen);
    w.close().unwrap();
    w.enter(KEEPER, TOK).unwrap();
    w.check();
}

// ---------------------------------------------------------------------------- stock before the first close

// [old-api]
/// Before the pool's first close stock has no price: stock deposits are refused (they could pass the $1 minimum and
/// the cap with $1 of USDC); USDC alone is fine.
#[test]
fn fix_9_no_stock_deposit_before_the_first_close() {
    let mut w = World::new(KIND_STOCK, 0, 0);
    w.at_member(1);
    assert_eq!(w.pool.last_value, 0);
    let r = w.dep(ALICE, USD, 1_000 * TOK);
    assert!(r.is_err(), "stock accepted with no price");
    w.dep(BOB, 10 * USD, 0).unwrap();
    w.settle(1, val(100));
    w.at_member(2);
    w.dep(ALICE, USD, 10 * TOK).unwrap();
}

// ------------------------------------------------------------------- the audit's own tests, adapted
// /root/ops/audit/sharepot-solana/20261202-2137/whitebox-chain/audit_tests.rs, same names and output, adapted only
// where the fixed interface refuses or empties a step the original unwrapped (each change is marked "adapted").
// They print SAFE/VULNERABLE like the originals (rerun.sh greps them) and fail on VULNERABLE.

fn audit_usd(raw: u128) -> f64 {
    raw as f64 / USD as f64
}

#[test]
fn audit_01_inflation_next_depositor_gets_zero_shares() {
    let mut w = opened(KIND_STABLE, 0, 0);
    let m0 = w.uu[&MALLORY];
    w.at_member(2);
    w.dep(MALLORY, USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    let sh = w.shares_of(MALLORY);
    w.at_member(3);
    w.wd(MALLORY, sh - 1).unwrap();
    w.settle(3, val(100));
    w.close().unwrap();
    w.claim(MALLORY).unwrap();
    assert_eq!(w.v.total_shares, 1);
    w.at_member(4);
    w.dep(ALICE, 10_000 * USD, 0).unwrap();
    w.settle(4, val(100));
    let donation = 10_000 * USD;
    *w.uu.get_mut(&MALLORY).unwrap() -= donation;
    w.usdc += donation;
    let r = w.close().unwrap();
    let alice_sh = w.shares_of(ALICE);
    w.at_member(5);
    w.wd(MALLORY, 1).unwrap();
    w.settle(5, val(100));
    w.close().unwrap();
    let _ = w.claim(MALLORY); // adapted: her one share is worth < 1 raw unit now: nothing to claim
    let m1 = w.uu[&MALLORY];
    let profit = m1 as i128 - m0 as i128;
    println!(
        "audit_01: day-4 close nav={} total_shares_before={} alice_shares={} mallory_profit=${:.2} (alice deposited $10,000)",
        r.nav, r.total_shares, alice_sh, profit as f64 / USD as f64
    );
    if alice_sh == 0 && profit > 9_999 * USD as i128 {
        println!("VULNERABLE: audit_01 inflation — alice's $10,000 deposit minted 0 shares; mallory netted ${:.2}", profit as f64 / USD as f64);
        panic!("audit_01 vulnerable");
    } else {
        println!("SAFE: audit_01 inflation — alice got {} shares", alice_sh);
    }
}

#[test]
fn audit_01b_inflation_partial_with_half_donation() {
    let mut w = opened(KIND_STABLE, 0, 0);
    let m0 = w.uu[&MALLORY];
    w.at_member(2);
    w.dep(MALLORY, USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    let sh = w.shares_of(MALLORY);
    w.at_member(3);
    w.wd(MALLORY, sh - 1).unwrap();
    w.settle(3, val(100));
    w.close().unwrap();
    w.claim(MALLORY).unwrap();
    w.at_member(4);
    w.dep(ALICE, 10_000 * USD, 0).unwrap();
    w.settle(4, val(100));
    let donation = 6_000 * USD;
    *w.uu.get_mut(&MALLORY).unwrap() -= donation;
    w.usdc += donation;
    w.close().unwrap();
    let alice_sh = w.shares_of(ALICE);
    w.at_member(5);
    w.wd(MALLORY, 1).unwrap();
    w.wd(ALICE, alice_sh).unwrap();
    w.settle(5, val(100));
    w.close().unwrap();
    let _ = w.claim(MALLORY); // adapted: nothing to claim
    let a = w.claim(ALICE).unwrap();
    let profit = w.uu[&MALLORY] as i128 - m0 as i128;
    println!("audit_01b: alice shares={} alice got back ${:.2} of $10,000; mallory profit ${:.2}", alice_sh, audit_usd(a as u128), profit as f64 / USD as f64);
    if profit > 0 {
        println!("VULNERABLE: audit_01b partial inflation — mallory +${:.2}, alice −${:.2}", profit as f64 / USD as f64, 10_000.0 - audit_usd(a as u128));
        panic!("audit_01b vulnerable");
    } else {
        println!("SAFE: audit_01b");
    }
}

#[test]
fn audit_02_exit_record_dropped_without_tokens() {
    let mut w = opened(KIND_STABLE, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_gap(3);
    // adapted: the stable vault buys only into its hedge (buy + enter of 5 tokens, the other 5 on day 5)
    w.vcredit();
    w.hedge_buy(KEEPER, 500 * USD, 5 * TOK).unwrap(); // entry, day 3
    w.settle(3, val(100));
    w.vcredit();
    w.at_gap(4);
    let ps = w.vpos().unwrap().shares;
    w.exit_with(KEEPER, Some(DESK), ps).unwrap(); // exit, day 4 (adapted: the stable vault's exit needs the desk)
    w.at_gap(5);
    w.hedge_buy(KEEPER, 500 * USD, 5 * TOK).unwrap(); // entry, day 5 (adapted)
    w.settle(4, val(100));
    w.settle(5, val(100));
    let stranded = w.outsider_claim(4, false);
    assert_eq!(w.v.n_pexits, 1);
    let got = w.vclaim(4);
    let dropped = got.is_ok() && w.v.n_pexits == 0;
    println!("audit_02: stranded={} raw stock, vault perp_claim(4) -> {:?}, n_pexits now {}", stranded, got.as_ref().map(|x| *x), w.v.n_pexits);
    w.at_member(6);
    w.dep(MALLORY, 1_000 * USD, 0).unwrap();
    w.settle(6, val(100));
    let r = w.close();
    let closed = r.is_ok();
    let mallory_sh = if closed { w.shares_of(MALLORY) } else { 0 };
    let alice_sh = w.shares_of(ALICE);
    w.sweep().unwrap();
    let true_nav = w.usdc as f64 + w.stock as f64 * px(val(100)) + {
        let t = w.pool.tiers[w.tier() as usize];
        let p = w.vpos().unwrap();
        (p.shares as f64) * t.held as f64 / t.shares as f64 * px(val(100))
    } - w.v.owed_usdc as f64 - w.v.pending_usdc as f64;
    let ts = w.v.total_shares as f64;
    let mallory_val = true_nav * mallory_sh as f64 / ts;
    let alice_val = true_nav * alice_sh as f64 / ts;
    println!(
        "audit_02: close ok={} nav_seen={:?}; after sweep: mallory (paid $1,000) holds ${:.2}, alice (paid $1,000) holds ${:.2}",
        closed,
        r.as_ref().map(|x| x.nav).ok(),
        mallory_val / USD as f64,
        alice_val / USD as f64
    );
    if dropped && closed && mallory_val > 1_000.0 * USD as f64 * 1.05 {
        println!("VULNERABLE: audit_02 exit record dropped with 0 tokens; close priced at a NAV missing {} stock; mallory +${:.2}", stranded, (mallory_val / USD as f64) - 1_000.0);
        panic!("audit_02 vulnerable");
    } else {
        println!("SAFE: audit_02 (dropped={} closed={})", dropped, closed);
    }
}

#[test]
fn audit_03_keeper_alone_bleeds_stock_vault_with_enter_cancel() {
    let mut w = opened(KIND_STOCK, 10, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 10 * TOK).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.vcredit();
    w.at_member(3);
    let s0 = w.stock;
    let mut cycles = 0;
    let mut refused = None;
    while cycles < 2_000 {
        let amt = w.stock;
        if amt == 0 || w.enter(KEEPER, amt).is_err() {
            break;
        }
        // adapted: the keeper's cancel is refused now (the original unwrapped it)
        if let Err(e) = w.cancel(KEEPER, 0) {
            refused = Some(e);
            break;
        }
        cycles += 1;
    }
    // adapted: stock still waiting in the vault's own entry is not lost
    let entry: u64 = w.vpos().map(|p| p.entries[..p.n_entries as usize].iter().map(|e| e.dep).sum()).unwrap_or(0);
    let lost = s0 - w.stock - entry;
    let fee = w.days[&3].cancel_fee;
    println!("audit_03: {} enter+cancel cycles: stock {} -> {} raw ({:.1}% of the stock half), day-3 cancel_fee={} (goes to the treasury); keeper cancel -> {:?}", cycles, s0, w.stock + entry, lost as f64 * 100.0 / s0 as f64, fee, refused.map(|e| e.to_string()));
    if lost as f64 > 0.5 * s0 as f64 {
        println!("VULNERABLE: audit_03 keeper alone moved {:.1}% of the stock vault's stock to the treasury in {} cycles", lost as f64 * 100.0 / s0 as f64, cycles);
        panic!("audit_03 vulnerable");
    } else {
        println!("SAFE: audit_03");
    }
}

#[test]
fn audit_04_keeper_desk_round_trips_drain_including_pending() {
    // adapted: on the stock vault (the stable vault no longer trades loose stock: its buys go straight into the
    // hedge, so a buy/sell round trip takes a perp day); buys of the vault's own USDC (pending is refused); stop
    // when the program refuses a leg (the original unwrapped every leg)
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_member(3);
    w.dep(BOB, 5_000 * USD, 0).unwrap(); // pending until day 3's close
    let u0 = w.usdc;
    let desk0 = (w.uu[&DESK], w.us[&DESK]);
    let lv = w.pool.last_value;
    let mut trips = 0;
    let mut stop = None;
    for _ in 0..60 {
        let u = w.usdc - w.v.owed_usdc - w.v.pending_usdc; // adapted: own USDC
        if u < USD {
            break;
        }
        let mut got = (u as f64 / 1.03 / px(lv)).ceil() as u64;
        while engine::check_buy_price(&w.v, &w.pool, u, got).is_err() {
            got += 1;
        }
        if let Err(e) = w.buy(KEEPER, u, got) {
            stop = Some(e);
            break;
        }
        let worth = engine::usd(&w.v, got as u128, lv, true).unwrap();
        let min_out = crate::math::mul_div_ceil(worth, BPS - w.v.trade_bound_bps as u128, BPS).unwrap() as u64;
        if let Err(e) = w.sell(KEEPER, got, min_out) {
            stop = Some(e);
            break;
        }
        trips += 1;
    }
    let desk_gain = (w.uu[&DESK] as i128 - desk0.0 as i128) as f64 / USD as f64 + (w.us[&DESK] as i128 - desk0.1 as i128) as f64 * px(lv) / USD as f64;
    println!("audit_04: {} round trips: vault USDC ${:.2} -> ${:.2} (alice $1,000 priced + bob $5,000 pending); desk gained ${:.2}; stopped by {:?}", trips, audit_usd(u0 as u128), audit_usd(w.usdc as u128), desk_gain, stop.map(|e| e.to_string()));
    w.settle(3, val(100));
    let r = w.close();
    println!("audit_04: day-3 close -> {:?}", r.as_ref().map(|x| x.nav));
    // the fix's bound: at most trade_bound (3 %) of the day's allowance (25 % of $1,000 + $1,000 priced deposits)
    let bounded = desk_gain <= 0.03 * 1_250.0 + 0.01 && r.is_ok();
    if w.usdc < u0 / 10 || !bounded {
        println!("VULNERABLE: audit_04 keeper+desk drained {:.1}% incl. pending deposits; close afterwards = {}", 100.0 - w.usdc as f64 * 100.0 / u0 as f64, if r.is_err() { "Insolvent (bob's request frozen)" } else { "ok" });
        panic!("audit_04 vulnerable");
    } else {
        println!("SAFE: audit_04 (bounded: desk gained ${:.2} ≤ 3 % of the $1,250 allowance; bob's $5,000 untouched)", desk_gain);
    }
}

#[test]
fn audit_05_user_lead_boundaries() {
    let mut w = opened(KIND_STABLE, 0, 0);
    let c = cutoff(2);
    w.warp(c - LEAD - 1);
    let ok_before = w.pdep(P1, LONG2, TOK).is_ok();
    w.warp(c - LEAD);
    let at_edge = w.pdep(P2, LONG2, TOK);
    let edge_refused = matches!(&at_edge, Err(anchor_lang::error::Error::AnchorError(x)) if x.error_code_number == perr(PerpError::UserWindowClosed));
    let member_day = w.dep(ALICE, 10 * USD, 0).unwrap();
    println!("audit_05: user 1s before edge ok={}, user at edge refused={}, member at edge booked on day {}", ok_before, edge_refused, member_day);
    if ok_before && edge_refused && member_day == 3 {
        println!("SAFE: audit_05 user lead boundaries");
    } else {
        println!("VULNERABLE: audit_05 user lead boundaries");
        panic!("audit_05 vulnerable");
    }
}

#[test]
fn audit_06_one_x_guard_counts_pending_deposits() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 10 * TOK).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.vcredit();
    w.at_member(3);
    w.pdep(P1, SHORT2, 100 * TOK).unwrap();
    w.at_gap(3);
    w.dep(BOB, 0, 100 * TOK).unwrap();
    w.dep(CAROL, 10_000 * USD, 0).unwrap();
    let r = w.enter(KEEPER, 110 * TOK);
    println!("audit_06: perp_enter 110 TOK (alice owns 10) -> {:?}", r.as_ref().map(|_| ()));
    if r.is_err() {
        println!("SAFE: audit_06 guard refused");
        return;
    }
    println!("VULNERABLE: audit_06 stock vault entered pending deposits");
    panic!("audit_06 vulnerable");
}

// ======================================================== fix review, round 2 (2026-12-03)
// /root/ops/audit/sharepot-solana/20261202-2137/fix-review/{security,reliability}.md. Tests marked [r1-api] use only
// what the World offered after round 1, so they also run (and fail) against the round-1 engine.

// [r1-api]
/// FR-1: day 3 settled but the vault's close_day for it did not happen (keeper down), then day 4 was skipped:
/// close_day cannot price day 3 until day 5 settles, so day 3 must not block day 5's gap either.
#[test]
fn r2_fr1_a_settled_unclosed_day_then_a_skip_does_not_freeze_the_gap() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 10 * TOK).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.vcredit();
    w.at_member(3);
    w.dep(BOB, 500 * USD, 0).unwrap();
    w.settle(3, val(100)); // no close_day after it
    w.skip(4);
    w.at_gap(5);
    assert!(is_verr(&w.close(), VaultError::NotLatestClose)); // close_day cannot price day 3 now
    let r = w.enter(KEEPER, TOK);
    println!("r2_fr1: perp_enter in day 5's gap (day 3 settled, unclosed; day 4 skipped) -> {:?}", r.as_ref().map(|_| ()));
    r.unwrap();
    w.settle(5, val(100));
    w.vcredit();
    w.close().unwrap();
    assert_eq!(w.vdays[&3].priced_at_day, 5); // priced with the next settled day, like a skipped day's requests
    w.check();
}

// [r1-api]
/// FR-2 (fr_02): with keeper + desk leaked and no member activity (nobody runs close_day), the cap used to stay at
/// the last close's NAV: a linear drain of ~3 % of the ORIGINAL NAV a day. Now the daily part follows the vault's
/// value: after 10 perp days of round trips at the bound, a $10,000 vault keeps most of it.
#[test]
fn r2_fr2_the_cap_shrinks_with_the_vault() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 10_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    let nav0 = w.nav_true(val(100));
    for day in 3..13u64 {
        w.at_gap(day);
        round_trips(&mut w, 60);
        w.settle(day, val(100)); // no member activity: nothing for close_day
    }
    let left = w.nav_true(val(100)) / nav0;
    println!("r2_fr2: after 10 perp days of round trips: {:.1}% of the vault left", left * 100.0);
    // day 1: ≤ 3.09 % × (25 % + the $10,000 deposit allowance); days 2-10: ≤ 3.09 % × 25 % of what is left
    assert!(left >= (1.0 - 0.0309 * 1.25) * (1.0 - 0.0309 * 0.25f64).powi(9) - 0.001, "only {:.1}% left", left * 100.0);
}

/// FR-2 / R-11, per day and over ten days, both leaked keys, the default cap, no member activity (nobody runs
/// close_day; bob's $5,000 deposit stays pending the whole time): each perp day loses at most bound / (1 − bound)
/// (3.09 %: a sale at −3 % counts the USDC it brings) of that day's allowance (25 % of the vault's value at the day's
/// start + the flow allowance left) — the first day ≤ 3.9 %, the next ≤ 0.78 % of what is left — and the pending
/// deposit is never touched.
#[test]
fn r2_fr2_drain_bound_per_day_and_over_ten_days() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 10_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_member(3);
    w.dep(BOB, 5_000 * USD, 0).unwrap(); // pending: never priced in this test
    let lv = w.pool.last_value;
    let nav0 = w.nav_true(val(100));
    let mut prev = nav0;
    let mut bound = 1.0;
    for day in 3..13u64 {
        w.at_gap(day);
        let cap = (w.nav_now() * w.v.turnover_bps as u128 / BPS) as f64 + w.v.flow_left as f64;
        let desk0 = w.uu[&DESK] as f64 + w.us[&DESK] as f64 * px(lv);
        round_trips(&mut w, 60);
        let gain = w.uu[&DESK] as f64 + w.us[&DESK] as f64 * px(lv) - desk0;
        let nav = w.nav_true(val(100));
        let k = 0.03 / 0.97;
        bound *= 1.0 - k * cap / prev;
        println!("r2_fr2: perp day {day:>2}: allowance ${:>8.2}; keeper+desk took ${:>6.2} = {:.2}% of the vault; left ${:>8.2} = {:.1}% of $10,000 (bound {:.1}%)",
            cap / 1e6, gain / 1e6, gain * 100.0 / prev, nav / 1e6, nav * 100.0 / nav0, bound * 100.0);
        assert!(gain <= k * cap + 1e6, "day {day}: took {gain} of a {cap} allowance");
        assert!(gain <= 0.039 * prev + 1e6, "day {day}: more than 3.9 % in a day");
        assert!(w.usdc as u128 >= w.v.pending_usdc as u128 + w.v.owed_usdc as u128, "bob's pending USDC spent");
        assert_eq!(w.v.pending_usdc, 5_000 * USD);
        w.settle(day, val(100));
        prev = nav;
    }
    let left = prev / nav0;
    println!("r2_fr2: after 10 perp days {:.1}% of the vault is left (before the fix: ~70 %, linear to 0 by day 38)", left * 100.0);
    assert!(left >= bound - 0.001 && left >= (1.0 - 0.039) * (1.0 - 0.0078f64).powi(9) - 0.001);
    w.check();
}

// [r1-api]
/// R-7: a cap below 50 % (here 0) and a skip right after a close used to strand that close's flow allowance: the
/// stock vault could not buy the half of a big deposit. It is carried until used.
#[test]
fn r2_r7_the_flow_allowance_survives_a_skip() {
    let mut w = opened(KIND_STOCK, 0, 0);
    engine::configure(&mut w.v, &key(ADMIN), Setting::Turnover(0)).unwrap();
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.skip(3); // the keeper missed day 2's trade; day 3 has no close
    w.at_gap(4);
    let r = w.buy(KEEPER, 500 * USD, 5 * TOK);
    println!("r2_r7: buying the half of alice's deposit after a skip, cap 0 -> {:?}", r.as_ref().map(|_| ()));
    r.unwrap();
    assert!(w.buy(KEEPER, 501 * USD, w.tok_for(501 * USD) + 1).is_err()); // the allowance is the deposit, no more
    // a later close with a small deposit adds to what is left (not replaces it)
    w.at_member(5);
    w.dep(CAROL, USD, 0).unwrap();
    w.settle(4, val(100));
    w.settle(5, val(100));
    w.close().unwrap();
    w.buy(KEEPER, 500 * USD, 5 * TOK).unwrap();
}

/// The flow allowance cannot be pumped by a big deposit that leaves again (R-11): it is capped at the vault's NAV
/// after each close, so a leaked keeper + desk with capital gain no extra turnover from it.
#[test]
fn r2_the_flow_allowance_cannot_be_pumped() {
    let mut w = opened(KIND_STOCK, 0, 0);
    engine::configure(&mut w.v, &key(ADMIN), Setting::Turnover(0)).unwrap();
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_member(3);
    w.dep(MALLORY, 100_000 * USD, 0).unwrap();
    w.settle(3, val(100));
    w.close().unwrap();
    assert_eq!(w.v.flow_left, 101_000 * USD);
    w.at_member(4);
    let sh = w.shares_of(MALLORY);
    w.wd(MALLORY, sh).unwrap();
    w.settle(4, val(100));
    w.close().unwrap();
    w.claim(MALLORY).unwrap();
    assert_eq!(w.v.flow_left, 1_000 * USD); // capped at what is left in the vault
    w.buy(KEEPER, 1_000 * USD, 10 * TOK).unwrap();
    assert_err!(w.sell(KEEPER, 10 * TOK, 1_000 * USD), TurnoverCap);
}

/// Withdrawals add nothing to the flow allowance (they are paid by exempt sales): a member leaving does not open
/// turnover for the keeper.
#[test]
fn r2_withdrawals_add_no_flow_allowance() {
    let mut w = opened(KIND_STOCK, 0, 0);
    engine::configure(&mut w.v, &key(ADMIN), Setting::Turnover(0)).unwrap();
    w.at_member(2);
    w.dep(ALICE, 2_000 * USD, 0).unwrap();
    w.dep(BOB, 2_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_gap(3);
    w.buy(KEEPER, 2_000 * USD, 20 * TOK).unwrap();
    w.sell(KEEPER, 20 * TOK, 2_000 * USD).unwrap();
    assert_eq!(w.v.flow_left, 0);
    w.at_member(4);
    let sh = w.shares_of(ALICE);
    w.wd(ALICE, sh).unwrap();
    w.settle(3, val(100));
    w.settle(4, val(100));
    w.close().unwrap();
    assert_eq!((w.v.owed_usdc, w.v.flow_left), (2_000 * USD, 0));
    assert_err!(w.buy(KEEPER, 100 * USD, TOK), TurnoverCap);
    assert_eq!(w.claim(ALICE).unwrap(), 2_000 * USD); // paid from the USDC it holds
}

// [r1-api]
/// R-4: every member left and the stock rose a little before it was sold: the sale that covers what is owed must
/// be allowed to round up (one stock unit), or the last claimer is stuck for a few raw units — also with a cap of 0.
#[test]
fn r2_r4_the_last_member_claims_in_full_after_a_small_rise() {
    for &bps in &[DEFAULT_TURNOVER_BPS, 0] {
        for &up in &[1u64, 37, 100, 300] {
            // up: the rise in hundredths of a percent (0.01 % … 3 %)
            let mut w = opened(KIND_STOCK, 0, 0);
            engine::configure(&mut w.v, &key(ADMIN), Setting::Turnover(bps)).unwrap();
            w.at_member(2);
            w.dep(ALICE, 1_000 * USD, 0).unwrap();
            w.settle(2, val(100));
            w.close().unwrap();
            w.at_gap(3);
            w.buy(KEEPER, 1_000 * USD, 10 * TOK).unwrap(); // all in stock
            w.at_member(4);
            let sh = w.shares_of(ALICE);
            w.wd(ALICE, sh).unwrap();
            w.settle(3, val(100));
            w.settle(4, val(100));
            w.close().unwrap(); // owed $1,000
            let v5 = val(100) + val(100) * up / 10_000;
            w.settle(5, v5); // the stock is worth a little more when the keeper sells
            let owed = w.owed_of(ALICE);
            let short = owed - w.usdc.min(w.v.usdc_ledger);
            let need = ((short as f64 / px(v5)).ceil() as u64).min(w.stock); // the sale rounded up to cover it
            let out = (need as f64 * px(v5)).ceil() as u64;
            let s = w.sell(KEEPER, need, out);
            let c = w.claim(ALICE);
            assert!(s.is_ok() && c.as_ref().ok() == Some(&owed), "cap {bps}, +{}%: sale {:?}, claim {:?}", up as f64 / 100.0, s, c);
        }
    }
    println!("r2_r4: alice claimed her $1,000 in full after +0.01 %…+3 %, with the default cap and with a cap of 0");
}

// [r1-api]
/// R-10: a sale may not take members' unpriced stock deposits (only the vault's own stock).
#[test]
fn r2_r10_a_sale_never_takes_pending_stock() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 10 * TOK).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_member(3);
    w.dep(BOB, 0, 100 * TOK).unwrap(); // pending
    let r = w.sell(KEEPER, 11 * TOK, 1_100 * USD);
    println!("r2_r10: selling 11 tokens (10 own + 1 of bob's pending) -> {:?}", r.as_ref().map(|_| ()));
    assert!(r.is_err(), "bob's pending stock was sold");
    w.sell(KEEPER, 10 * TOK, 1_000 * USD).unwrap();
}

// [r1-api]
/// FR-3 (fr_03): the keeper ALONE exited the stable vault's whole hedge; the claimed stock stayed loose (selling
/// needs the desk) and the 0x vault was long. The stable vault's perp_exit needs the desk (or the admin) now.
#[test]
fn r2_fr3_the_keeper_alone_cannot_take_the_hedge_apart() {
    let mut w = opened(KIND_STABLE, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 10_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_gap(3);
    w.vcredit();
    w.hedge_buy(KEEPER, 10_000 * USD, 100 * TOK).unwrap();
    w.settle(3, val(100));
    w.vcredit();
    w.at_gap(4);
    let sh = w.vpos().unwrap().shares;
    let r = w.exit(KEEPER, sh);
    println!("r2_fr3: the keeper alone exits the stable vault's hedge -> {:?}", r.as_ref().map(|_| ()));
    assert!(r.is_err(), "the keeper alone unhedged the stable vault");
    assert_eq!(w.vpos().unwrap().n_exits, 0);
}

/// FR-3, the other half: stock the stable vault holds loose (an exit for withdrawals the keeper did not sell, an
/// exit claimed by an outsider) can be sold by the desk alone, at no less than the last close − 3 %, within the
/// turnover cap (exempt when it pays what is owed).
#[test]
fn r2_fr3_the_desk_alone_sells_the_stable_vaults_loose_stock() {
    let mut w = opened(KIND_STABLE, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 10_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    w.at_gap(3);
    w.vcredit();
    w.hedge_buy(KEEPER, 10_000 * USD, 100 * TOK).unwrap();
    w.settle(3, val(100));
    w.vcredit();
    w.at_gap(4);
    let sh = w.vpos().unwrap().shares;
    w.exit_with(KEEPER, Some(DESK), sh / 2).unwrap(); // the strategy steps half out (no member leaves)
    w.settle(4, val(100));
    w.vclaim(4).unwrap();
    assert_eq!(w.stock, 50 * TOK); // loose: the stable vault is long $5,000 until it is sold
    assert_err!(w.desk_sell(KEEPER, 50 * TOK, 5_000 * USD), NotDesk);
    assert_err!(w.desk_sell(DESK, 50 * TOK, 4_849 * USD), PriceOutOfBound);
    assert_err!(w.desk_sell(DESK, 51 * TOK, 5_100 * USD), NotOwnStock);
    // the cap applies: 25 % of $10,000 + the $2,500 left of alice's deposit allowance → $5,000 today
    assert_eq!(engine::turnover_room(&w.v, &w.pool, w.nav_now()).unwrap(), 5_000 * USD as u128);
    w.desk_sell(DESK, 30 * TOK, 3_000 * USD).unwrap();
    assert_err!(w.desk_sell(DESK, 20 * TOK, 2_000 * USD + 1), TurnoverCap);
    w.settle(5, val(100));
    w.desk_sell(DESK, 20 * TOK, 2_000 * USD + 1).unwrap(); // the next perp day: the rest
    assert_eq!(w.stock, 0);
    // the stock vault has no desk_sell
    let mut s = opened(KIND_STOCK, 0, 0);
    s.at_member(2);
    s.dep(ALICE, 0, 10 * TOK).unwrap();
    s.settle(2, val(100));
    s.close().unwrap();
    assert_err!(s.desk_sell(DESK, TOK, 100 * USD), WrongKind);
    w.check();
}

// ------------------------------------------------------ the fix review's own test, adapted
// fix-review/security/fr_tests.rs fr_02, same scenario and attacker; adapted only in what it measures: the
// original counts the vault's USDC alone, but under the new cap the attacker's sell legs are refused and the vault
// ends up holding STOCK (still the members'). Here: the vault's value (USDC + stock at the close), as nav_true.
#[test]
fn fr_02_turnover_cap_does_not_shrink_with_the_bleed() {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 10_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    let nav0 = w.nav_true(val(100));
    let lv = w.pool.last_value;
    let mut day = 3;
    for _ in 0..40 {
        w.at_gap(day);
        loop {
            let own = engine::own_usdc(&w.v, w.usdc) as u64;
            let left = engine::turnover_left(&w.v, &w.pool).unwrap() as u64;
            let u = own.min(left / 2);
            if u < USD {
                break;
            }
            let mut got = (u as f64 / 1.03 / px(lv)).ceil() as u64;
            while engine::check_buy_price(&w.v, &w.pool, u, got).is_err() {
                got += 1;
            }
            if w.buy(KEEPER, u, got).is_err() {
                break;
            }
            let worth = engine::usd(&w.v, got as u128, lv, true).unwrap();
            let min_out = crate::math::mul_div_ceil(worth, BPS - w.v.trade_bound_bps as u128, BPS).unwrap() as u64;
            if w.sell(KEEPER, got, min_out).is_err() {
                break;
            }
        }
        w.settle(day, val(100));
        day += 1;
    }
    let left_pct = w.nav_true(val(100)) * 100.0 / nav0;
    println!("fr_02: after 40 perp days with no close: vault value ${:.2} of ${:.2} ({:.1}% left; its USDC ${:.2}, the rest in stock)",
        w.nav_true(val(100)) / 1e6, nav0 / 1e6, left_pct, w.usdc as f64 / 1e6);
    if left_pct < 0.97f64.powi(40) * 100.0 {
        println!("VULNERABLE: fr_02 linear drain");
        panic!("fr_02 vulnerable");
    } else {
        println!("SAFE: fr_02 (adapted: measures the vault's value, not its USDC alone)");
    }
}

// ======================================================== fix review, round 3 (2026-12-03)
// /root/ops/audit/sharepot-solana/20261202-2137/fix-review/round3.md R3-1. Tests marked [r2-api] use only what the
// World offered after round 2, so they also run (and fail) against the round-2 engine.

/// The auditor's cycle (fix-review/round3/r3_flow_pump_final.rs): a $10,000 stock vault (alice); keeper + desk leaked
/// and draining at the edge of the bound with `round_trips`; mallory (the same attacker) deposits $10,000 on odd
/// days and withdraws it all on even days. `smart`: drain only in the gaps where mallory's money is pending (not at
/// risk). Returns (alice's share of the start, the desk's gain, mallory's net, keeper+desk+mallory net) in dollars.
fn r3_cycle(smart: bool) -> (f64, f64, f64, f64) {
    let mut w = opened(KIND_STOCK, 0, 0);
    w.at_member(2);
    w.dep(ALICE, 10_000 * USD, 0).unwrap();
    w.settle(2, val(100));
    w.close().unwrap();
    let lv = w.pool.last_value;
    let nav0 = w.nav_true(val(100));
    let m0 = w.uu[&MALLORY] as f64;
    let desk0 = w.uu[&DESK] as f64 + w.us[&DESK] as f64 * px(lv);
    let mut mal_in = false;
    for day in 3..13u64 {
        w.at_member(day);
        let _ = w.claim(MALLORY);
        if !mal_in {
            w.dep(MALLORY, 10_000 * USD, 0).unwrap();
            mal_in = true;
        } else {
            let sh = w.shares_of(MALLORY);
            if sh > 0 {
                w.wd(MALLORY, sh).unwrap();
            }
            mal_in = false;
        }
        w.at_gap(day);
        if !smart || mal_in {
            round_trips(&mut w, 60);
        }
        let _ = w.claim(MALLORY);
        w.settle(day, val(100));
        if w.v.open_days[..w.v.n_open as usize].iter().any(|&d| d <= day) {
            w.close().unwrap();
        }
    }
    w.at_member(13);
    let _ = w.claim(MALLORY);
    let nav = w.nav_true(val(100));
    let alice = w.shares_of(ALICE) as f64 / w.v.total_shares as f64 * nav;
    let mal_left = w.shares_of(MALLORY) as f64 / w.v.total_shares.max(1) as f64 * nav + w.owed_of(MALLORY) as f64;
    let mal = w.uu[&MALLORY] as f64 - m0 + mal_left;
    let desk = w.uu[&DESK] as f64 + w.us[&DESK] as f64 * px(lv) - desk0;
    w.check();
    (alice / nav0, desk / 1e6, mal / 1e6, (desk + mal) / 1e6)
}

// [r2-api]
/// R3-1: the deposit/withdraw cycle refilled the flow allowance up to the NAV every other day (withdrawals did not
/// take it back): draining only while mallory's money was pending, alice kept 82.6 % after 10 perp days. Now each
/// close's allowance is net of its withdrawals: alice keeps what she keeps without the cycle (≥ 90 %).
#[test]
fn r3_a_deposit_withdraw_cycle_does_not_refill_the_allowance() {
    let (a, desk, mal, net) = r3_cycle(true);
    println!("r3: cycle, drained only while mallory is out: alice keeps {:.1}%; desk took ${desk:.2}; mallory net ${mal:.2}; attackers net ${net:.2}", a * 100.0);
    assert!(a >= 0.90, "alice keeps only {:.1}%", a * 100.0);
}

/// R3-1, the other way to run the cycle: drain in every gap, also while mallory's own $10,000 is in the vault. Her
/// deposit legitimately adds $10,000 of allowance while it is there (it needs trading), but the drain then hits her
/// money pro rata too: the attackers' net gain from alice is bounded per cycle by the price bound on her part.
#[test]
fn r3_draining_while_the_cycling_money_is_in_costs_the_attacker_too() {
    let (a, desk, mal, net) = r3_cycle(false);
    println!("r3: cycle, drained in every gap: alice keeps {:.1}%; desk took ${desk:.2}; mallory net ${mal:.2}; attackers net ${net:.2}", a * 100.0);
    // alice's loss is what the attackers gain (within rounding): nothing else leaves the vault
    assert!(((1.0 - a) * 10_000.0 - net).abs() < 1.0, "alice lost {:.2}, attackers gained {net:.2}", (1.0 - a) * 10_000.0);
    // ≤ 0.78 % a day on her own + ≤ 3.09 % × her share of mallory's $10,000 allowance every other day
    assert!(a >= (1.0 - 0.0309 * 1.25) * (1.0 - 0.0078 - 0.0309 * 0.5 * 0.5f64).powi(9) - 0.005, "alice keeps only {:.1}%", a * 100.0);
}

/// The flow allowance never exceeds the vault: unused allowance waiting while the vault's value falls is cut to the
/// NAV at the next close.
#[test]
fn r3_the_flow_allowance_never_exceeds_the_vault() {
    let mut w = opened(KIND_STOCK, 0, 0);
    engine::configure(&mut w.v, &key(ADMIN), Setting::Turnover(0)).unwrap();
    w.at_member(2);
    w.dep(ALICE, 0, 10 * TOK).unwrap(); // $1,000 of stock
    w.settle(2, val(100));
    w.close().unwrap();
    assert_eq!(w.v.flow_left, 1_000 * USD);
    w.at_member(3);
    w.dep(BOB, USD, 0).unwrap();
    w.settle(3, val(40)); // the stock falls 60 %: the vault is worth $400 (+ bob's dollar)
    w.close().unwrap();
    assert_eq!((w.v.last_nav, w.v.flow_left), (401 * USD, 401 * USD));
    w.sell(KEEPER, 10 * TOK, 400 * USD).unwrap();
    assert_err!(w.buy(KEEPER, 2 * USD, w.tok_for(2 * USD) + 1), TurnoverCap);
}

// ======================================================== live fix (2026-12-03): pending stock off by one
// Found by the Base port's invariant run: close_day converted the vault's stock down and members' pending stock up,
// separately, so a vault whose only stock is pending came out at NAV −1 raw unit whenever that stock is not a whole
// number of USDC raw units → Insolvent at its first close (or after everyone left), every pending request stuck.
// Tests marked [r3-api] use only what the World offered after round 3, so they also run (and fail) before the fix.

/// The devnet SPY value: 1 SPYx (1e8 raw) is worth 744,573,753.3 USDC raw units.
const LIVE_VALUE: u64 = 74_457_375_330;

fn live_world() -> World {
    let mut w = World::new(KIND_STOCK, 0, 0);
    w.at_member(1);
    w.settle(1, LIVE_VALUE);
    w
}

// [r3-api]
/// A new stock vault whose only asset is 1 SPYx deposited (pending) prices it at its first close; then, with that
/// SPYx its own and 1 more pending, NAV is the floor and the entries' NAV the ceiling of 744,573,753.3, and the
/// turnover base is the same floor.
#[test]
fn live_a_vault_holding_only_pending_stock_prices_at_its_first_close() {
    let mut w = live_world();
    w.at_member(2);
    w.dep(ALICE, 0, TOK).unwrap();
    w.settle(2, LIVE_VALUE);
    let r = w.close();
    println!("live: first close of a vault holding only 1 pending SPYx at {LIVE_VALUE} -> {:?}", r.as_ref().map(|c| (c.nav, c.nav_hi)));
    r.unwrap();
    assert_eq!(w.shares_of(ALICE), 744_573_753 * INITIAL_SHARES);
    assert_eq!(w.v.last_nav, 744_573_753);
    w.at_member(3);
    w.dep(BOB, 0, TOK).unwrap(); // pending, next to alice's own SPYx
    assert_eq!(w.nav_now(), 744_573_753); // own stock 1 SPYx, the pending one netted out in tokens
    w.settle(3, LIVE_VALUE);
    let c = w.close().unwrap();
    assert_eq!((c.nav, c.nav_hi), (744_573_753, 744_573_754)); // exits at the floor, entries at the ceiling
    assert_eq!(w.v.last_nav, 2 * 744_573_753);
    w.check();
}

// [r3-api]
/// Everyone left (the vault is empty again), then the next member deposits only stock: its close must not be
/// Insolvent either.
#[test]
fn live_everyone_left_then_a_stock_only_deposit() {
    let mut w = live_world();
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.settle(2, LIVE_VALUE);
    w.close().unwrap();
    w.at_member(3);
    let sh = w.shares_of(ALICE);
    w.wd(ALICE, sh).unwrap();
    w.settle(3, LIVE_VALUE);
    w.close().unwrap();
    assert_eq!(w.claim(ALICE).unwrap(), 1_000 * USD);
    assert_eq!((w.v.total_shares, w.usdc, w.stock), (0, 0, 0));
    w.at_member(4);
    w.dep(BOB, 0, TOK).unwrap();
    w.settle(4, LIVE_VALUE);
    let r = w.close();
    println!("live: after everyone left, a 1 SPYx-only deposit's close -> {:?}", r.as_ref().map(|c| c.nav));
    r.unwrap();
    assert_eq!(w.shares_of(BOB), 744_573_753 * INITIAL_SHARES);
    w.check();
}

/// Less stock in the account than members have pending (only after an issuer took some out with its permanent
/// delegate): the shortfall in tokens is a liability, rounded against the person being paid both ways.
#[test]
fn live_more_pending_stock_than_held_is_a_liability_in_tokens() {
    let mut w = live_world();
    w.at_member(2);
    w.dep(ALICE, 1_000 * USD, 0).unwrap();
    w.settle(2, LIVE_VALUE);
    w.close().unwrap();
    w.at_member(3);
    w.dep(BOB, 0, TOK).unwrap();
    w.stock -= TOK / 2; // the issuer burns half a SPYx from the vault's account
    w.settle(3, LIVE_VALUE);
    let c = w.close().unwrap();
    // 0.5 SPYx short = 372,286,876.65 USDC raw: NAV = $1,000 − ceil(that), the entries' NAV = $1,000 − floor(that)
    assert_eq!((c.nav, c.nav_hi), (1_000 * USD as u128 - 372_286_877, 1_000 * USD as u128 - 372_286_876));
}

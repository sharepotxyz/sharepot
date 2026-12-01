//! floor(a * b / d) with a 256-bit intermediate product, so share and token products never overflow u128.
//! Every product in the settlement is taken through here (see the bounds in `engine`).

/// floor(a * b / d). None if d == 0 or the quotient does not fit in u128.
pub fn mul_div(a: u128, b: u128, d: u128) -> Option<u128> {
    if d == 0 {
        return None;
    }
    let (hi, lo) = mul_wide(a, b);
    if hi == 0 {
        return Some(lo / d);
    }
    if hi >= d {
        return None; // quotient >= 2^128
    }
    // Long division of (hi:lo) by d, one bit at a time; hi < d keeps the remainder below d after each step.
    let mut rem = hi;
    let mut q: u128 = 0;
    for i in (0..128).rev() {
        let carry = rem >> 127;
        rem = (rem << 1) | ((lo >> i) & 1);
        q <<= 1;
        if carry == 1 || rem >= d {
            rem = rem.wrapping_sub(d);
            q |= 1;
        }
    }
    Some(q)
}

/// Full 256-bit product of two u128, as (high, low).
fn mul_wide(a: u128, b: u128) -> (u128, u128) {
    const M: u128 = u64::MAX as u128;
    let (a1, a0) = (a >> 64, a & M);
    let (b1, b0) = (b >> 64, b & M);
    let p00 = a0 * b0;
    let p01 = a0 * b1;
    let p10 = a1 * b0;
    let p11 = a1 * b1;
    // middle = high half of p00 + low halves of the cross terms (each < 2^64, so the sum < 2^66)
    let mid = (p00 >> 64) + (p01 & M) + (p10 & M);
    let lo = (p00 & M) | (mid << 64);
    let hi = p11 + (p01 >> 64) + (p10 >> 64) + (mid >> 64);
    (hi, lo)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_values_match_native() {
        for &(a, b, d) in &[(0u128, 5u128, 3u128), (7, 9, 4), (1_000_000, 999_999, 7), (u64::MAX as u128, u64::MAX as u128, 3)] {
            assert_eq!(mul_div(a, b, d), Some(a * b / d));
        }
    }

    #[test]
    fn wide_products() {
        // (2^127) * 4 / 8 = 2^126
        assert_eq!(mul_div(1u128 << 127, 4, 8), Some(1u128 << 126));
        // u128::MAX * u128::MAX / u128::MAX = u128::MAX
        assert_eq!(mul_div(u128::MAX, u128::MAX, u128::MAX), Some(u128::MAX));
        // 1e37 * 1e18 / 1e19 = 1e36
        let e = |n: u32| 10u128.pow(n);
        assert_eq!(mul_div(e(37), e(18), e(19)), Some(e(36)));
        // floor: (2^128 + 1) / 3 style
        assert_eq!(mul_div(u128::MAX, 2, 3), Some(((u128::MAX / 3) * 2) + ((u128::MAX % 3) * 2) / 3));
    }

    #[test]
    fn overflow_and_zero() {
        assert_eq!(mul_div(u128::MAX, 2, 1), None);
        assert_eq!(mul_div(1, 1, 0), None);
    }

    #[test]
    fn random_against_split_reference() {
        // reference: compute with the product split so it stays in u128 (a < 2^64 only)
        let mut s: u64 = 0x9e3779b97f4a7c15;
        for _ in 0..20_000 {
            s ^= s << 13;
            s ^= s >> 7;
            s ^= s << 17;
            let a = (s as u128) >> (s % 40);
            let b = ((s.rotate_left(17) as u128) << 40) | (s as u128 & 0xffff);
            let d = ((s.rotate_left(31) as u128) << 20) | 1;
            // exact via u128 when it fits, else via the identity floor(a*b/d) = q*b + floor(r*b/d) with a = q*d + r
            let q = a / d;
            let r = a % d;
            let expect = q.checked_mul(b).and_then(|x| r.checked_mul(b).map(|y| x + y / d));
            if let Some(e) = expect {
                assert_eq!(mul_div(a, b, d), Some(e));
            }
        }
    }
}

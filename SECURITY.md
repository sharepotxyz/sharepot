# Security reviews — SharePot Perp on Solana

The reviews below were run by us, not by an outside auditor: separate white-box, reliability and black-box reviewers,
each finding reproduced (a failing test or script) before it was counted. Severities are graded as if the code ran on
mainnet; today everything runs on devnet with test tokens. The reports and their reproduction scripts are not
published.

## What was reviewed and what came of it

| Date | Scope | Findings (high / medium / low) | Outcome |
|---|---|---|---|
| 2026-12-01 | Pool program (`programs/sharepot-perp`), daily job and verifier, live site | 1 / 11 / 18 | 10 fixed and confirmed (`b9bcf77`, `edffeef`, `dfccc41`, `64b21d5`, and monitoring outside this repo). 6 accepted for devnet: the high one and four medium ones are what a stolen admin or operator key could do, one low is the faucet's limits. 14 left open: 2 medium (the issuer's controls of SPYx, see below; an order preview that counted cancellable entries, since narrowed by the 15:40 user deadline) and 12 low (some fixed since, e.g. the pages' Content-Security-Policy in `f67d043`). |
| 2026-12-02/03 | Vault program (`programs/sharepot-vault`), keeper (`server/solana-vault`), site; black-box after the devnet launch | 3 / 10 / 7 | The 3 high ones fixed (share inflation by a gift to the vault, a keeper that could trade with no daily cap, the 1x guard counting other members' pending deposits): `a3e89ea`, `e354a3e`, `aeac779`. 13 confirmed fixed by the re-reviews below; 1 medium not fixed (vault withdrawals, below); 1 medium and 5 low not re-reviewed. |
| 2026-12-03 | Re-review of the vault fixes, 2 rounds | round 2: 6 medium or higher, 2 medium-low, 11 low; round 3: 1 medium, 3 medium-low, 2 low | Fixed in `ca09c4d`, `8e07e08`, `3d13dc7`, `6037637` (round 2) and `e765497`, `bd6123d`, `e6c03e8` (round 3), except two low ones listed below (the desk's single live price source; the vault's books after the issuer moves its tokens). |
| 2026-12-03 | Prices: Alpaca as the second source of the official close and of dividends | 0 / 3 / 4 | The 3 medium ones fixed in `3b63b3c`. |
| 2026-12-04 | The value by SPY's total return | 1 / 3 / 4 | The high one (SPY's "no dividend today" rested on one source) and 2 medium fixed in `d33820a`; the third medium was the switch-over timing. |
| 2026-12-04 | Fees to the platform (both chains) | 0 / 2 / 4 | The 2 medium ones (both about the order of the switch-over) and 3 low fixed in `a56182a`. |

Not yet reviewed: the blink endpoints and the demo replay pool, both added on 2026-12-06.

Before each commit, a check runs the server tests, the contract tests when the programs change, a secret scan and the
web type check.

## Open before any mainnet use

- **One admin key.** It can propose a value and settle at once, change the dispute window, pause new requests, and it
  is both programs' upgrade authority. Mainnet needs a multisig with a timelock, separate from the upgrade authority,
  and an exit that works while paused.
- **The operator key's reach.** It can schedule a day that is not a session, skip a real one after its close, and
  propose a move of up to 50 % a day; today these are only detected and alerted. Mainnet needs on-chain limits
  (spacing between closes, skips only before a close, a much smaller daily cap).
- **Prices.** Every close needs two sources to agree and a second host can reject it, but both are web sources and the
  desk's live price has one; mainnet needs a second live source and a stronger feed for the closes.
- **The keeper and the desk on one host.** One compromise gets both keys; the program's price bound and daily turnover
  cap slow a drain but do not stop it. Mainnet needs the two keys apart and a real market instead of our test desk.
- **Vault withdrawals.** What a withdrawing member is owed is fixed at the close, but the stock that pays it is sold
  later; on devnet our own seed deposits cover the gap, mainnet needs a different rule.
- **The issuer's controls of real SPYx.** The issuer can pause or freeze the token, move it with a permanent delegate
  and switch on a transfer hook; these apply to the pool's and the vaults' SPYx like to any holder's. Mainnet needs
  them watched and the pool's holdings reconciled.

Found something? Write to hello@sharepot.xyz.

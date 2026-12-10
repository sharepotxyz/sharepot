# Security reviews — SharePot Perp on Base

The reviews below were run by us, not by an outside auditor: separate white-box, reliability and black-box reviewers,
each finding reproduced (a failing test or script) before it was counted. Severities are graded as if the code ran on
mainnet; today everything runs on Base Sepolia with test tokens. The reports and their reproduction scripts are not
published.

## What was reviewed and what came of it

| Date | Scope | Findings (high / medium / low) | Outcome |
|---|---|---|---|
| 2026-11-22 | Pool contract (version 1), close job and verifier (`server/evm/perp.mjs`), live site; two rounds | round 1: 1 / 6 / 13; round 2: 0 / 5 / 8 | The high one (a price source that failed left a pool silently unsettled) and 8 more fixed in `a8baefa`, one in `cdc0b76`; 2 fixed outside this repo (the admin's manual propose script, the verifier's checkout). Left open: the admin's powers, the order preview, stuck transactions (below), one about our servers' configuration, and lows. |
| 2026-11-22 | Black-box pass on the site, new checks, regression | 0 / 7 / 8 | Pages that went blank or stuck on a failed read, the faucet on the first screen, and our test wallet labelled as ours: `cdc0b76`. The operator's tightly packed days fixed for the version 2 and 3 pools only (`8dfe567`, below). |
| 2026-11-24 | New checks, regression | 0 / 2 / 7 | Browser caching fixed in the CDN's settings; later, the event index's lag in `7cbcf88` and a real Content-Security-Policy in `43359fd`. Left open: the close job does not replace a stuck transaction (medium). |
| 2026-12-03 | Prices: Alpaca as the second source of the official close and of dividends (both chains) | 0 / 3 / 4 | All 7 fixed in `3b63b3c`. |
| 2026-12-03 | Before the vaults' launch: pool version 2, the vault contracts and deploy script, keeper and desk, site and vault page | 3 / 6 / 24 across three reports (a few found twice) | The 3 high ones fixed: a stolen operator key could have a vault price a withdrawal at a fake close (the close guard), a late close in one pool could freeze the stable vault's members, a dropped transaction could stall the keeper for good: `8dfe567`, `0eb224b`; with `1188ab6`, `7cbcf88`, `edf4102`, `4dc319e`, `51f19dd`, `e1416ad`, `64a5885`. Two medium ones accepted in [`evm/VAULT-SPEC.md`](evm/VAULT-SPEC.md) §8 (below). |
| 2026-12-03 | Re-review of the vault fixes, 2 rounds | round 2: 2 / 6 / 17 (security and reliability, three items in both); round 3: 1 / 0 / 1 | Round 2 fixed in `c76dde5`, `3221bfb`, `2d4996e`, `34aab21`, `83fe978`, `41f0f57`, `7e16352`; round 3 (a second rejection could clear the first) in `c81e324`. A few lows documented instead. |
| 2026-12-04 | Fees to the platform (both chains) | 0 / 2 / 4 | Fixed in `a56182a`; Base's medium one (a vault could not tell a version 2 pool from a version 3 one) by version 3 and vaults that refuse older pools (`3a72fd7`). Not re-reviewed. |

Not yet reviewed: everything after 2026-12-04 — the vault keeper's testnet thresholds and the platform's top-ups
(12-06), the history page by pool address (12-06), the demo replay pool (12-07: its own admin and operator key, no
guardian, a 30-second dispute window, and its next move is in a public file by design) and the site's read caching
(12-09).

Before each commit, a check runs the server tests, the contract tests when the contracts change, a secret scan and the
web type check.

## The verifier at work

NVDA went ex-dividend ($0.25) on 2 December. The job's first proposal for that close left the dividend out, and the
verifier first agreed with it, because it read the same Yahoo answer. Once Yahoo published the dividend, the verifier
recomputed, rejected the proposal on-chain within the dispute window, and the corrected value settled after a new
6-hour window. Since `85bc5e8` and `3b63b3c` (12-03) every dividend, "none" included, needs a second source; the
regression test is the first one in [`server/official-close.test.mjs`](server/official-close.test.mjs).

## Open before any mainnet use

- **One admin key over the pools and the vaults.** It can propose any value and settle it at once, set the dispute
  window to any length (`setDisputeWindow` has no bounds), list any address as a vault (a listed address pays no fee
  and may act in the last 20 minutes), and pause the pool, which stops exit requests as well as entries. On a vault it
  sets the keeper, the desk and their limits and can let it price at any settled close. Mainnet needs a multisig with a
  timelock, a bounded dispute window and an exit that works while paused or when no day is scheduled.
- **The operator key's reach.** It can schedule days that are not sessions (at least 6 hours apart, at most 30 days
  ahead), skip a real one after its close (before the next cutoff) and propose a move of up to 50 % a day; the
  verifier checks proposals, not the schedule or skips. The three version 1 pools, retired but still settling for
  their holders, predate the 6-hour spacing and the two-step admin hand-over.
- **Stuck transactions.** The close job, the verifier's rejections, the faucet and the demo pool's job send with the
  node's default fees and never replace a stuck transaction; a re-proposal also overwrites the day's evidence file, so
  the hash of a stuck first proposal would no longer match the file the site serves. Only the vault keeper replaces
  its transactions.
- **Prices.** A close needs Yahoo and Alpaca's consolidated tape on the same cent, and every dividend a second source;
  Chainlink on Base mainnet is a 1 % sanity check, and the verifier reads the same public sources. Mainnet needs a
  stronger feed for the closes.
- **The keeper's and the desk's keys together.** With both stolen, the program's bounds (trades within 3 % of the last
  close, the daily turnover cap) limit the stable vault's loss to about 3.1 % of its value a day
  (`test_stableDrainBoundAtTheDeployedTurnover`) but do not stop it. Mainnet needs them apart and a real market
  instead of our test desk.
- **Vault withdrawals.** What a withdrawing member is owed is fixed at the close, but the stock that pays it is sold
  later, possibly at the bottom of the price bound; `claim` waits until the USDC is there. Mainnet needs withdrawals
  paid from the assets as they are.
- **Retired pools** take no entries on the site, but their contracts would accept one sent directly.
- **The order preview** counts entries that can still be taken back; since the 20-minute user deadline it leads with
  what can no longer change, but a large entry cancelled before 15:40 can still make a side look fuller than it ends.
- **The United States block** lives on the site only: the country Cloudflare reports. An unknown or missing country
  passes, and the contracts serve anyone who calls them directly.
- **The issuer's controls of the real tokens.** Coinbase can pause its tokens or block addresses; that applies to
  the pools' and the vaults' holdings like to anyone's. Mainnet needs them watched and the pools' holdings reconciled.

Found something? Write to hello@sharepot.xyz.

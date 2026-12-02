# SharePot Perp — a perpetual pool for SPY on Solana

**Solana Perps and Prediction Markets hackathon · live on Solana devnet: <https://solana.sharepot.xyz>**

Put SPY in — as the xStocks token SPYx — and choose what it does: **lock its dollar value** (Hedge), go **up to 3x
long**, or go **short**. Once a day, at the official close, the side that lost moves SPYx to the side that won, and the
crowded side pays the thin side a small funding. Nobody borrows, so nobody is ever liquidated; everything goes in and
comes out as SPYx itself.

Try it in two minutes, no wallet extension needed: open the site, pick *Test wallet (browser)*, get free test tokens
on the Faucet page, then enter a tier (or connect a Solana wallet such as Phantom, Solflare or Backpack). Every close the pool settled on, with
the sha256 of its price evidence, is on <https://solana.sharepot.xyz/history> — press *Check* and your browser
re-hashes the evidence itself.

## Who it is for

- **Someone holding SPY who is worried about the next few days and does not want to sell.** Put SPYx in *Hedge*: its
  dollar value is locked while you keep the token, and while more people are long than hedged, the longs pay you
  funding every day. It is the old "hold the stock, short the perp, earn funding" trade, in one deposit.
- **Someone who wants 2x or 3x SPY without a margin account.** Like a leveraged ETF (SSO, UPRO), the multiple resets at
  every close; unlike a perp exchange there is no liquidation price, no margin call, and an intraday wick does nothing.
  The most you can lose is what you put in.

## Why on Solana

- **SPY is here.** An index fund trades on-chain as SPYx on Solana (about $2.8M of Jupiter liquidity when we built
  this). Our Base version had to use single stocks: the 358 Coinbase stock tokens on Base were all individual
  companies when we checked (2026-11-16).
- **The token's own rules are readable on-chain.** SPYx is a Token-2022 mint whose *Scaled UI Amount* multiplier
  carries reinvested dividends; the pool values a day as *official close × that multiplier*, so a dividend is never a
  fake move.
- **A day settles in one cheap transaction** that touches five tier accounts, never the users' positions — anyone can
  send it once the dispute window is over.

## Built during the hackathon (Dec 1–8, 2026)

All of the Solana pool was written after the hackathon opened: the first commit, `9efa152`, is from
2026-12-01 15:43 UTC.

- **The program** — [`programs/sharepot-perp`](programs/sharepot-perp) (Anchor 1.2): five tiers including **Long 3x**
  (new — the Base version stops at 2x), per-tier share accounting so a settlement never iterates over users, entries
  and exits as requests filled at the close, gains and funding only on the matched part of each side, losses capped at
  what a tier holds, every product through a 256-bit `mul_div`, Token-2022 `transfer_checked`, and a refusal to open a
  pool on a mint with an active transfer hook. Tests: [`src/engine/tests.rs`](programs/sharepot-perp/src/engine/tests.rs)
  (55, including a 200-seed solvency fuzz) and [`tests/sharepot-perp.ts`](tests/sharepot-perp.ts) on a local
  validator. We broke the money logic on purpose 15 ways; the tests caught every one.
- **The daily job and an independent verifier** — [`server/solana-perp/perp.mjs`](server/solana-perp/perp.mjs):
  schedules NYSE sessions (half days included), proposes *close × SPYx multiplier* once Yahoo's final close and
  Nasdaq's official close agree to the cent, settles after the dispute window. Its `verify` mode runs on a second host
  with a reject-only *guardian* key. It also handles a closure the calendar did not know about (both sources must
  agree the day never traded), alerts on a schedule that does not match the real sessions, stops itself if the RPC
  hangs, and gives the admin a rescue for a day that could not be priced in time.
- **The site** — <https://solana.sharepot.xyz> ([`web/src/sperp-*.ts`](web/src), [`server/solana-perp/site.mjs`](server/solana-perp/site.mjs)):
  every position says what it actually is right now ("you chose Short 1x, 20 % matched, so you are 0.6x long"), with
  the funding, the matched share, the move that would zero it and the close an order will use. A one-click devnet
  faucet; our six demo bots are labelled as ours and not counted as users.
- **An end-to-end run** — [`scripts/solana-perp-e2e.sh`](scripts/solana-perp-e2e.sh): a local validator, a fake
  calendar, the real job, verifier, site and a browser wallet — entry, close, exit, withdrawal, a wrong close rejected
  by the guardian, a day with no close rescued — 33 checks.
- **A security review before launch** — white-box, reliability and black-box passes on this code. Fixed this week:
  a closure that froze the next day ([`b9bcf77`](https://github.com/sharepotxyz/sharepot/commit/b9bcf77)), silent schedule faults and a job with no
  deadline (same), the faucet open to cross-site requests and IPv6 rotation ([`edffeef`](https://github.com/sharepotxyz/sharepot/commit/edffeef),
  `b9bcf77`), a wrong fee shown for a cancelled entry (`edffeef`), no tool for a day past its skip deadline
  ([`64b21d5`](https://github.com/sharepotxyz/sharepot/commit/64b21d5)). What is still open is listed under *Trust model* below.

**What existed before, and what it shares.** SharePot started in September 2026 as daily four-range pools on Solana
devnet (documented on the [`main`](https://github.com/sharepotxyz/sharepot/tree/main) branch). The same perp-pool design first shipped on Base Sepolia on
2026-11-18 as a Solidity contract for another hackathon ([`base-perp`](https://github.com/sharepotxyz/sharepot/tree/base-perp) branch). This week's
Solana program is a new implementation in Rust; the job, verifier and site reuse that codebase's price pipeline
(`server/prices.mjs`) and page layout (`web/src/perp-*.ts`) with a new Solana data layer.

## On devnet

| | Address |
|---|---|
| Program | [`HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X`](https://explorer.solana.com/address/HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X?cluster=devnet) |
| SPY pool | [`7EfW9acZvE9NQWLYop2dcgdDLxp8um7QdRPXuTd9Vc7A`](https://explorer.solana.com/address/7EfW9acZvE9NQWLYop2dcgdDLxp8um7QdRPXuTd9Vc7A?cluster=devnet) |
| SPYx (test mint with the xStocks extension set) | [`DbY2ecsnpseWWtfCFeChGN88CruVqxx9mZ1s7NcySgFx`](https://explorer.solana.com/address/DbY2ecsnpseWWtfCFeChGN88CruVqxx9mZ1s7NcySgFx?cluster=devnet) |
| Value priced from mainnet SPYx | [`XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W`](https://explorer.solana.com/address/XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W) |

| Tier | What you hold, fully matched | In-pool multiple |
|---|---|---|
| 0 Long 3x | +3x SPY | 2 (long) |
| 1 Long 2x | +2x SPY | 1 (long) |
| 2 Hedge | 0 — dollar value locked | 1 (short) |
| 3 Short 1x | −1x SPY | 2 (short) |
| 4 Short 2x | −2x SPY | 3 (short) |

SPYx itself is already +1x, so a tier adds only its in-pool multiple. The part of a side that finds nobody across just
holds SPYx; the site says so for every position.

## How a day works

1. **Before the bell** (16:00 New York, 13:00 on half days) you request an entry or an exit; it fills at that day's
   close. An entry can be taken back until the bell (the 0.1 % entry fee is kept).
2. **After the bell** the job proposes *close × SPYx multiplier* with the sha256 of its evidence, once Yahoo and
   Nasdaq agree to the cent (Nasdaq publishes after the after-hours session). The operator cannot move the value more
   than 50 % from the last settled one.
3. **For 6 hours** the value can be disputed: a second host recomputes it and rejects it on-chain if it differs.
4. **Settlement**: the matched part of each side moves by its tier's multiple of SPY's move; the crowded side pays the
   thin side funding of 0.1 % a day × (long − short) / (long + short), on the matched part only. A tier can lose at
   most what it holds; it never goes negative, and nobody owes anything.

## Run it

```bash
anchor build -p sharepot_perp
bash scripts/test-perp-local.sh            # 55 engine tests, then a run on a fresh local validator (~4 min)
node --test server/solana-perp/*.test.mjs  # the job, the site and the price rules (24 tests)
bash scripts/solana-perp-e2e.sh            # end to end with a browser wallet on a local validator (~14 min, 33 checks)
```

## Trust model, stated plainly

The **operator** key schedules the trading days, proposes each value (never a move over 50 %) and skips a day that
never traded. The **guardian** key, on another host, can only reject a proposal. The **admin** key can pause new
requests (an entry can still be taken back), change the fee and funding within hard caps, propose a value itself and settle at once (the way out for a
stuck day), and is the program's upgrade authority. Our own review lists what has to change before any mainnet
launch: the admin and the upgrade authority as separate multisigs with a timelock; the operator no longer able to
append days that are not sessions or skip a real one after its close (today both are only detected and alerted);
monitoring of the SPYx issuer's controls (pause, freeze, permanent delegate, a transfer hook it could switch on later),
which apply to the pool's vault like to any holder. This is a devnet build: the tokens have no value.

Open-source components: Anchor, `@coral-xyz/anchor`, `@solana/web3.js`, `@solana/spl-token`, Wallet Standard, Vite
(see `Cargo.toml` and `package.json`). No third-party program code.

## License

MIT

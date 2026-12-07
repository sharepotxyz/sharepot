# SharePot Perp — keep your SPY, lock its dollar value

**A daily-settled perpetual pool for SPY on Solana · Solana Perps and Prediction Markets hackathon · live on devnet:
<https://solana.sharepot.xyz>**

**Demo video (2:34, a whole cycle on the live site):** <https://x.com/OpjJames/status/2129865455515161060>

The Fed announces its decision on Wednesday, December 9. You hold SPY in your Solana wallet as SPYx, the xStocks
token, and you don't want to sell it and buy it back later.

In SharePot you put the SPYx in **Hedge** by 15:40 New York the day before: you keep the token, and from that close its
dollar value is locked on the part someone takes the other side of. The same pool offers **up to 3x long** or a
**short** with no margin account; once a day, at SPY's close, the side that lost moves SPYx to the side that won, and
nobody is liquidated, because nobody borrows.

Try it in two minutes, no wallet extension needed: pick *Test wallet (browser)*, get test tokens on the Faucet page and
enter a tier (or connect Phantom, Solflare or Backpack). To see a whole cycle without waiting for SPY's close, use the
[demo replay pool](#a-whole-cycle-in-about-ten-minutes-the-demo-replay-pool) (about ten minutes from entry to
withdrawal), or open [one of our demo bots](https://solana.sharepot.xyz/me?address=4Mxota9YUgSCADx7Wr4a5kksPTLrYYaqeyh2JiF6AqyR)
(entry, settled closes, exit, withdrawal, each with its transaction) or the
[daily closes](https://solana.sharepot.xyz/history), where *Check* re-hashes each day's price evidence in your browser.

## Who is on the other side

When the longs are the crowd (people who want 2x or 3x SPY), the hedger is on the thin side: matched in full, and paid
funding by the crowded side (0.1 % a day × the imbalance, on the matched part). When one side has been 20 % ahead for
3 closes, a [vault](https://solana.sharepot.xyz/vault) fills the thin side: on devnet the stock vault entered Long 2x
with 1.198 SPYx at the 4 December close, when shorts were crowded.

On devnet today the shorts are the crowd: about 79 % of the short side, Hedge included, is matched at the next close,
and it pays the funding (read 2026-12-06). The site shows your matched share before you enter.

Seven wallets are our demo bots (six trade in the pool, one only uses the vaults), labelled as ours on the site and not
counted as users; the two vaults and the platform's fee account hold positions too. Three other wallets have used it: two
are test wallets of our own security review (labelled as ours on the site too; both cancelled their entries), one entered 3 SPYx in Hedge and 1 in Long
3x on 2 December.

## Why not Phoenix or Hyperliquid

They serve traders: Phoenix's [SPY perp](https://docs.phoenix.trade/phoenix/real-world-assets/market-specs.md) on
Solana and trade[XYZ]'s [S&P 500 perp](https://press.spglobal.com/2026-03-18-S-P-Dow-Jones-Indices-Licenses-S-P-500-R-to-Trade-XYZ-for-Perpetual-Contracts-on-Hyperliquid)
on Hyperliquid (since 2026-03-18) are traded on margin (on Phoenix: USDC, SOL or cbBTC) and liquidate. SharePot is for
someone who already holds SPYx and wants to keep it: SPYx in, SPYx out, one settlement a day at the close, no
liquidation.

[SHIFT](https://shiftrwa.gitbook.io/shift_education/tokenized-stocks-trade.md)'s SPX3L / SPX3S on Jupiter are never
liquidated either, but they are fixed 3x tokens that track daily-reset leveraged ETFs, with no Hedge that keeps your
SPYx. (Read 2026-12-06.)

Keeping the SPYx and shorting SPY on Phoenix hedges too, but it needs margin beside the SPYx and the short can be
liquidated in a rally. An option can put a floor under a stock token ([Roster Finance](https://hackathons.solana.com/hackathons/stocklana/projects/a3436f56-dc4f-4454-9405-533b48823a52),
the Stocklana winner, sells puts on tokenized stocks), but a put costs a premium up front and expires; Hedge has
neither, and pays or earns funding only on its matched part. Leverage resets daily, like a 2x or 3x ETF: one
settlement a day at the close, no intraday price, nothing to liquidate on.

## Why on Solana

- **SPY is here.** The index fund trades on-chain as SPYx: about 95,900 SPYx (≈ $70M at SPY's 4 December close), 1,157
  accounts holding at least one, read from the mainnet mint on 2026-12-06. Our Base version had to use single stocks:
  the 358 Coinbase stock tokens on Base were all individual companies when we checked (2026-11-16).
- **The collateral and the payout are SPYx itself**, moved with Token-2022 `transfer_checked`; the program refuses to
  open a pool on a mint with an active transfer hook.
- **Programs compose.** The vaults are a second program that holds positions in the pool through CPI, signed by a PDA.
  A day settles in one transaction that anyone can send after the dispute window, with the sha256 of its price
  evidence on-chain.

## Hedge from a post: a Solana Action (blink)

Every tier is also a [Solana Action](https://solana.com/docs/advanced/actions): a link that a blink client (dial.to, or a
wallet extension that unfurls blinks on X) shows as a card with buttons. The card says in plain words what the tier
does and which close it fills at; *Hedge 1 SPYx*, *Hedge 5 SPYx* or any amount sends one transaction, signed in your
own wallet: the pool's `request_deposit` from your own SPYx account, nothing else.

The site only builds and simulates that transaction, with no key of its own, and turns a request down with the reason
before your wallet asks you to sign: in the 20 minutes before the bell, with no SPYx, or without enough SOL (the last
two point to the faucet).

Try it on devnet: <https://dial.to/?action=solana-action:https://solana.sharepot.xyz/api/actions/enter/hedge&cluster=devnet>
(other tiers: `long2x`, `long3x`, `short1x`, `short2x`), or in the demo pool:
<https://dial.to/?action=solana-action%3Ahttps%3A%2F%2Fsolana.sharepot.xyz%2Fapi%2Factions%2Fenter%2Fhedge%3Fs%3DREPLAY&cluster=devnet>.
A post can carry <https://solana.sharepot.xyz/enter/hedge>: [`actions.json`](https://solana.sharepot.xyz/actions.json)
maps it to the action. Code: [`server/solana-perp/actions.mjs`](server/solana-perp/actions.mjs); tests:
[`actions.test.mjs`](server/solana-perp/actions.test.mjs), [`scripts/solana-action-local.sh`](scripts/solana-action-local.sh).

## A whole cycle in about ten minutes: the demo replay pool

"SPY replay (demo)" is a second pool on the same program and the same test SPYx, with a clock that runs on demand: a
day stays open until someone uses it, closes about 5 minutes after its first entry or exit, and moves by one of SPY's
real daily total returns, replayed in order: the 60 sessions from 11 September to 4 December 2026, close plus
dividend, recorded once from Yahoo in [`server/fixtures/spy-replay.json`](server/fixtures/spy-replay.json) with the raw
response beside it. Each close is proposed at once and settled after a 30-second dispute window, then the next day
opens; the first day settled on 2026-12-06 at 20:39 UTC.

It has its own tab on the site and never counts in the SPY pool. It has no vaults: our demo bots trade it three times a
day and stand in for them, keeping the long side bigger so a Hedge of up to 5 SPYx there is fully matched. No second
server checks it (each day's evidence names the session it replayed). Code:
[`server/solana-perp/replay.mjs`](server/solana-perp/replay.mjs); end to end:
[`scripts/solana-replay-local.sh`](scripts/solana-replay-local.sh).

## Built during the hackathon (Dec 1–8, 2026)

The mechanism was first built in Solidity on Base Sepolia for another hackathon (first commit 2026-11-17, the
[`base-perp`](https://github.com/sharepotxyz/sharepot/tree/base-perp) branch). The Solana programs are a rewrite in Rust
made during this hackathon: the first commit, `9efa152`, is from 2026-12-01 15:43 UTC (4,532 of its 7,799 lines are the
generated IDL).

- **12-01 · The pool program** — [`programs/sharepot-perp`](programs/sharepot-perp) (Anchor 1.2): five tiers including
  **Long 3x** (Base stops at 2x), per-tier share accounting so a settlement never iterates over users, requests filled
  at the close, gains and funding only on the matched part, losses capped at what a tier holds, every product through
  a 256-bit `mul_div`. Tests: 62 native ones, mostly in [`src/engine/tests.rs`](programs/sharepot-perp/src/engine/tests.rs) (one a
  200-seed solvency fuzz), and [`tests/sharepot-perp.ts`](tests/sharepot-perp.ts) on a local validator.
- **12-01 · The daily job and an independent verifier** — [`server/solana-perp/perp.mjs`](server/solana-perp/perp.mjs):
  schedules NYSE sessions (half days included), proposes each value with the sha256 of its evidence and settles after
  the dispute window; its `verify` mode runs on a second host with a reject-only *guardian* key.
- **12-01 · The site** — <https://solana.sharepot.xyz> ([`web/src/sperp-*.ts`](web/src),
  [`server/solana-perp/site.mjs`](server/solana-perp/site.mjs)): every position says what it actually is right now
  ("you chose Short 1x, 20 % matched, so you are 0.6x long"), a one-click devnet faucet, our demo bots labelled.
- **12-02 · The vaults** — [`programs/sharepot-vault`](programs/sharepot-vault) (on devnet since 12-03), the keeper
  [`server/solana-vault`](server/solana-vault) and the [vault page](https://solana.sharepot.xyz/vault). The stable
  vault (USDC in, 0x SPY) fills the short side through Hedge when longs are crowded; the stock vault (USDC or SPYx in,
  0.5x–1x SPY) fills the long side through Long 2x when shorts are crowded. Deposits and withdrawals are priced at the
  close and withdrawals are paid in USDC; the keeper runs on a separate host as its own user, and the program lets it
  move a vault's money only between the vault's own accounts and its one tier ([details](https://solana.sharepot.xyz/docs#vaults)).
- **12-02 · A user deadline** 20 minutes before the bell; in those minutes only the vaults act, on the final queue.
- **12-04 · Value by SPY's total return** (from the 4 December close; see *How a day works*), and **fees to the
  platform**: the 0.1 % fee goes to the platform's fee account, and the vaults, listed in the pool, pay none.
- **12-06 · A blink for every tier** — the five tiers as Solana Actions
  ([above](#hedge-from-a-post-a-solana-action-blink)).
- **12-06 · The demo replay pool** — a second pool whose day closes about 5 minutes after its first request
  ([above](#a-whole-cycle-in-about-ten-minutes-the-demo-replay-pool)).
- **End-to-end runs** — [`scripts/solana-perp-e2e.sh`](scripts/solana-perp-e2e.sh) and
  [`scripts/solana-vault-e2e.sh`](scripts/solana-vault-e2e.sh): a local validator, a fake fast calendar, the real job,
  verifier, keeper, site and a browser wallet.
- **Security reviews** — the pool (12-01), the vaults (12-02/03), then each change to prices and fees (the 12-06
  blink and demo pool not yet): white-box, reliability and black-box passes. What they found, what was fixed and what is still open:
  [SECURITY.md](SECURITY.md).

**Not part of this entry.** The repo also holds SharePot's earlier daily pools on Solana (September 2026, the
[`main`](https://github.com/sharepotxyz/sharepot/tree/main) branch) and the Base version (`evm/`, `server/evm/`,
`server/evm-vault/`, `scripts/base-*`), built for other hackathons. The Solana site reuses the Base site's price
pipeline (`server/prices.mjs`, `server/total-return.mjs`) and page layout (`web/src/perp-*.ts`).

## On devnet

| | Address |
|---|---|
| Pool program | [`HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X`](https://explorer.solana.com/address/HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X?cluster=devnet) |
| Vault program | [`6ijx8wEhvUx9DymkaWMe77DH9o4UjDpeQD2RWymL9MGd`](https://explorer.solana.com/address/6ijx8wEhvUx9DymkaWMe77DH9o4UjDpeQD2RWymL9MGd?cluster=devnet) |
| SPY pool | [`7EfW9acZvE9NQWLYop2dcgdDLxp8um7QdRPXuTd9Vc7A`](https://explorer.solana.com/address/7EfW9acZvE9NQWLYop2dcgdDLxp8um7QdRPXuTd9Vc7A?cluster=devnet) |
| Demo replay pool | [`8JNvThbqkPj4KeS7FdMrm4zwMRyAm1hNBbTtKpFpN3ay`](https://explorer.solana.com/address/8JNvThbqkPj4KeS7FdMrm4zwMRyAm1hNBbTtKpFpN3ay?cluster=devnet) |
| Stable vault | [`BAC2YbXwYysPWTSA7uDpSiZ6VMwDKpQCvGY2tvyNRwTx`](https://explorer.solana.com/address/BAC2YbXwYysPWTSA7uDpSiZ6VMwDKpQCvGY2tvyNRwTx?cluster=devnet) |
| Stock vault | [`ECz1peQ3P28yD5aPsmvbgTSP1nvkwFjtDMT48S2AEC3A`](https://explorer.solana.com/address/ECz1peQ3P28yD5aPsmvbgTSP1nvkwFjtDMT48S2AEC3A?cluster=devnet) |
| Platform fee account | [`Ak3jhQYWcLa61EiuzhxLXTGBckF1Tdb1cTYiTW6pS9jN`](https://explorer.solana.com/address/Ak3jhQYWcLa61EiuzhxLXTGBckF1Tdb1cTYiTW6pS9jN?cluster=devnet) |
| SPYx (test mint with the xStocks extension set) | [`DbY2ecsnpseWWtfCFeChGN88CruVqxx9mZ1s7NcySgFx`](https://explorer.solana.com/address/DbY2ecsnpseWWtfCFeChGN88CruVqxx9mZ1s7NcySgFx?cluster=devnet) |
| SPYx on mainnet (reference) | [`XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W`](https://explorer.solana.com/address/XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W) |

**Check the deployed programs.** `solana program dump <program id> out.so -u devnet && sha256sum out.so` (read
2026-12-06):

| Program | sha256 of the deployed bytes | Size |
|---|---|---|
| Pool `HyjRRs…` | `7f160cad09ed4e648a4e1d9bdb85eb23ac429e1565b84cd72b0bc60b122319b3` | 441,096 bytes |
| Vault `6ijx8w…` | `7d286b14f59c647cad24c973f7f628709e7a17fb738cda08afd667c6adfacd9a` | 683,552 bytes |

Rebuilding gives the same bytes: a fresh clone of this branch, built with anchor-cli 1.2.0 and solana-cli 4.2.2 (its
cargo-build-sbf reports 4.1.0, platform-tools v1.54) by `anchor build -p sharepot_perp && anchor build -p
sharepot_vault`, matched both hashes byte for byte (`sha256sum target/deploy/*.so`). We checked this on our own build
machine on 2026-12-06, not on another one; the binaries hold no path from that machine.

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

1. **Until 15:40 New York** (20 minutes before the bell; 12:40 on half days) you request an entry or an exit; it fills
   at that day's close. An entry can be taken back until then (the 0.1 % fee is kept). In the last 20 minutes only the
   vaults act.
2. **About 7 hours after the bell** the job proposes the new value with the sha256 of its evidence: the last value
   moved by SPY's total return that day, i.e. the official close plus any dividend going ex that day (Yahoo's
   *adjusted close*). Yahoo and Alpaca must agree on the close to the cent, and two sources must agree on the dividend
   or that there is none; Yahoo posts it only in its end-of-day update, and Nasdaq keeps no SPY dividend history, hence
   the 7 hours. The operator cannot move the value more than 50 % in a day.
3. **For 6 hours** the value can be disputed: a second host recomputes it and rejects it on-chain if it differs.
4. **Settlement**: the matched part of each side moves by its tier's multiple of SPY's move; the crowded side pays the
   thin side funding of 0.1 % a day × (long − short) / (long + short), on the matched part only. A tier can lose at
   most what it holds; it never goes negative, and nobody owes anything.

Until the 4 December close the value was the close × SPYx's multiplier. We dropped it because the issuer moves that
multiplier on a dividend's payment date, weeks after the ex-date (SPYx's last change took effect on 2026-10-31, read
from the mainnet mint), so the dividend showed up as a fake drop and a late jump.

## Run it

Needs Rust, the Solana CLI (Agave 4.x), Anchor CLI 1.2.0 and Node 22. Every key the scripts use is a throwaway one for a
local validator (see [`scripts/local-wallet.sh`](scripts/local-wallet.sh)).

```bash
npm ci && (cd server && npm ci) && (cd web && npm ci)
anchor build -p sharepot_perp && anchor build -p sharepot_vault   # a "Program ID mismatch" notice is expected: no keypair
(cd server && node --test solana-perp/*.test.mjs solana-vault/*.test.mjs)   # job, site, prices, keeper, blink, replay (121 tests)
bash scripts/test-perp-local.sh     # 62 native tests, then the program on a fresh local validator
bash scripts/test-vault-local.sh    # 77 vault + 62 perp native tests, then both programs on a local validator
npm i --no-save puppeteer           # the end-to-end runs drive a browser wallet (puppeteer downloads a Chrome)
bash scripts/solana-perp-e2e.sh     # end to end on a local validator (~15 min)
bash scripts/solana-vault-e2e.sh    # the vaults end to end (~16 min)
```

## Trust model, stated plainly

The **operator** key schedules the trading days, proposes each value (never a move over 50 %) and skips a day that
never traded. The **guardian** key, on another host, can only reject a proposal. The **admin** key can pause new
requests (an entry can still be taken back), change the fee and funding within hard caps, propose a value itself and
settle at once (the way out for a stuck day), and is the programs' upgrade authority. The vault **keeper** can only move
a vault's money between the vault's own accounts, its one tier and our test desk, within a price bound. Our own review
lists what has to change before any mainnet launch: the admin and the upgrade authority as separate multisigs with a
timelock; the operator no longer able to append days that are not sessions or skip a real one after its close (today
both are only detected and alerted); monitoring of the SPYx issuer's controls (pause, freeze, permanent delegate, a
transfer hook it could switch on later), which apply to the pool's vault like to any holder. This is a devnet build:
the tokens have no value.

The security reviews, what they found, what was fixed and what is still open: [SECURITY.md](SECURITY.md).

Open-source components: Anchor, `@coral-xyz/anchor`, `@solana/web3.js`, `@solana/spl-token`, Wallet Standard, Vite
(see `Cargo.toml` and `package.json`). No third-party program code.

## License

MIT

# SharePot Perp — perpetual pools for tokenized stocks on Base

**Base Stocks Maxxing Season · Programmable Stock Markets track · live on Base Sepolia: <https://base.sharepot.xyz>**

Put a stock token in — NVDA, TSLA or META, as Coinbase-style tokenized stocks — and choose what it does:
**Long 2x**, **Hedge** (its dollar value locked), **Short 1x** or **Short 2x**. Once a day, at the official close,
the side that lost moves stock tokens to the side that won, and the crowded side pays the thin side a small funding.
Nobody borrows, so nobody is ever liquidated; everything goes in and comes out as the stock token itself.

Say you hold 10 NVDAc and NVDA reports soon. Put them in Hedge before the close: if NVDA falls 14 % at the next close
you take back about 11.6 NVDAc, if it rises 10 % about 9.1 — the same dollars either way, for the part of your entry
that holders of Long 2x on the other side match (the site shows that part before you sign; fees and funding aside).
When one side runs well ahead, a vault can take part of the thin side and earn the funding (see *Who is on the other
side*); on this testnet the money in the vaults is ours so far, and the site labels it.

Try it in two minutes, no wallet extension needed: open the site, pick *Test wallet (in this browser)*, get free test
tokens on the Faucet page, then enter a tier. Every close the pools settled on, with the sha256 of its price evidence,
is on <https://base.sharepot.xyz/history> — press *Check* and your browser re-hashes the evidence itself. NVDA's
−14 % close of 20 Nov is in the first NVDA pool:
<https://base.sharepot.xyz/history?pool=0x834412789E5D585f4835670909f64Aaf6dacAC5F#day-3>.

## A whole cycle in about ten minutes: the demo replay pool

A live pool settles once a trading day, so seeing an entry close, settle and come back out takes a day or two. The
site's **Demo** tab, "NVDA replay (demo)", is a second SharePotPerp contract (the same reviewed version 3 code) on the
same test NVDAc, whose clock runs on demand: a day stays open until someone uses it, closes about 5 minutes after its
first entry or exit, and moves by one of NVDA's real daily total returns, replayed in order — the 60 sessions from
11 September to 4 December 2026, close plus dividend, recorded once from Yahoo in
[`server/fixtures/nvda-replay.json`](server/fixtures/nvda-replay.json) with the raw response beside it. Each close is
proposed at once and settled after a 30-second dispute window, then the next day opens: enter, watch the close,
*Check* its evidence on the history page, exit and withdraw within about ten minutes.

It is labelled as a demo everywhere and never counts in the NVDA pool; the vaults do not trade it. Our demo bots trade
it three times a day and keep its long side bigger, so a Hedge of up to 5 NVDAc there is fully matched. Its own key
is its admin and operator (moving a day's close earlier is the admin's `reschedule`, only ever earlier than scheduled)
and has no role on any live pool; its fees go to the platform like the live pools'. No second server checks it: each
day's evidence names the session it replayed, so anyone can recompute it from the file. Code:
[`server/evm/replay.mjs`](server/evm/replay.mjs); end to end on anvil:
[`scripts/base-replay-local.sh`](scripts/base-replay-local.sh).

## Built during the Quest Period (Nov 5 – Dec 12, 2026)

New for this season (the first commit of it is `ff8850e`, 2026-11-17; 131 commits since, to 2026-12-06; 72
of them touch the Base contracts, servers or site, the others a Solana version of the same pools made for another
hackathon):

- **The pool contract** — [`evm/src/SharePotPerp.sol`](evm/src/SharePotPerp.sol), now version 3. Version 1
  (2026-11-17) is the pool itself; version 2 (2026-12-03) adds a *user lead* (ordinary users' requests stop 20 minutes
  before each bell, so the listed vaults act on the day's final queue) and a list of vaults; version 3 (2026-12-04)
  lets the listed vaults in and out fee-free and sends every fee to the platform's fee account. Tested in
  [`evm/test/SharePotPerp.t.sol`](evm/test/SharePotPerp.t.sol) and
  [`evm/test/SharePotPerpV2.t.sol`](evm/test/SharePotPerpV2.t.sol); the test stock token, also the test USDC
  (6 decimals), is [`evm/src/MockStock.sol`](evm/src/MockStock.sol); deployment
  [`evm/script/DeployPerp.s.sol`](evm/script/DeployPerp.s.sol) and [`evm/script/DeployVaults.s.sol`](evm/script/DeployVaults.s.sol).
- **The vaults** — [`evm/src/StockVault.sol`](evm/src/StockVault.sol), one per pool (USDC and/or the stock, at most
  1x: it enters the pool's Long 2x when shorts are crowded), and [`evm/src/StableVault.sol`](evm/src/StableVault.sol),
  one for NVDA, TSLA and META (USDC, 0x the stock: it buys a stock and holds it in that pool's Hedge when longs are
  crowded), on [`VaultBase.sol`](evm/src/VaultBase.sol), [`VaultMath.sol`](evm/src/VaultMath.sol) and
  [`VaultPools.sol`](evm/src/VaultPools.sol). Anyone can deposit; a vault earns the funding the crowded side pays.
  Spec and audit trail: [`evm/VAULT-SPEC.md`](evm/VAULT-SPEC.md); attack, invariant and fuzz tests in
  `evm/test/Vault*.t.sol`. Their keeper and desk: [`server/evm-vault/`](server/evm-vault).
- **On Base Sepolia** (below): three version 3 pools with a stock vault each, the stable vault and the test USDC; the
  six older pools (versions 1 and 2) stay open for their holders' exits.
- **The close job** — [`server/evm/perp.mjs`](server/evm/perp.mjs): schedules NYSE sessions, proposes each close with
  the hash of its evidence, settles after the dispute window. Its `verify` mode runs on a second host with a
  reject-only *guardian* key and rejects any close it cannot reproduce.
- **The site** — `web/perp*.html`, `web/src/perp-*.ts`, `web/src/bvault*.ts`, served with a small API by
  [`server/evm/perp-site.mjs`](server/evm/perp-site.mjs) (daily closes and their evidence, a wallet's activity, the
  vaults, a test-ETH faucet).
- **Demo bots** that keep both sides of the testnet pools populated; the site labels every one of them as ours.
- **The demo replay pool** (2026-12-07, above) — [`server/evm/replay.mjs`](server/evm/replay.mjs): NVDA's recorded
  daily moves on an on-demand clock, its own tab on the site, no contract change.
- **Tests** — 191 Foundry tests (`forge test`; 17 of them for the earlier SharePot.sol), the servers'
  Node tests, and the end-to-end runs under *Run it*.

Reused from our earlier SharePot (further down this page): the official-close module
[`server/prices.mjs`](server/prices.mjs) (Yahoo and Nasdaq, the NYSE calendar; Alpaca's consolidated tape was added to
it this season), the EVM wallet layer and the alerting helpers.

## Contracts (Base Sepolia, chain 84532)

The live pools (version 3), each with its stock vault; every link opens the contract on Sourcify.

| Stock | Pool | Stock vault | Token |
|---|---|---|---|
| NVDA | [`0xa5f0CF6aDCE0d99AE716C108F5df2BFEB85f4e45`](https://repo.sourcify.dev/84532/0xa5f0CF6aDCE0d99AE716C108F5df2BFEB85f4e45) | [`0x07714ef7701935749d5FD88795c619f7D35d2567`](https://repo.sourcify.dev/84532/0x07714ef7701935749d5FD88795c619f7D35d2567) | [`0xdFe9b139A9DA77Fe3de7Bc4656443c934b497915`](https://repo.sourcify.dev/84532/0xdFe9b139A9DA77Fe3de7Bc4656443c934b497915) (NVDAc, test token) |
| TSLA | [`0xA75b457A5b12e4482a165a07594a146BdcB95Dc0`](https://repo.sourcify.dev/84532/0xA75b457A5b12e4482a165a07594a146BdcB95Dc0) | [`0x964Eb92e0eAf820Eb80BDF0775737035664cCBeb`](https://repo.sourcify.dev/84532/0x964Eb92e0eAf820Eb80BDF0775737035664cCBeb) | [`0x1cC48bc9193f92aF35B254f4e0DE3fECD68712D6`](https://repo.sourcify.dev/84532/0x1cC48bc9193f92aF35B254f4e0DE3fECD68712D6) (TSLAc, test token) |
| META | [`0x7eB0828E562ae905973874935Cfb9F6abB387841`](https://repo.sourcify.dev/84532/0x7eB0828E562ae905973874935Cfb9F6abB387841) | [`0x3115115Ae899f8B5b33cD515336A2438a34ea2aF`](https://repo.sourcify.dev/84532/0x3115115Ae899f8B5b33cD515336A2438a34ea2aF) | [`0x1E5C148E8953839C5fCa7C28223978ea874049DD`](https://repo.sourcify.dev/84532/0x1E5C148E8953839C5fCa7C28223978ea874049DD) (METAc, test token) |

The stable vault (one for all three pools): [`0x95b859d826C3aa65fCB43AC58841D961C5a65A92`](https://repo.sourcify.dev/84532/0x95b859d826C3aa65fCB43AC58841D961C5a65A92).
The test USDC the vaults take: [`0xBa04Eee2fD9a255C261BCD344D7Fd0654C961807`](https://repo.sourcify.dev/84532/0xBa04Eee2fD9a255C261BCD344D7Fd0654C961807).
The demo replay pool, *NVDA replay (demo)* (above), on the same NVDAc: [`0x8636f6b275f520881285FF69D93B1cdA0BC3b0F8`](https://repo.sourcify.dev/84532/0x8636f6b275f520881285FF69D93B1cdA0BC3b0F8).

Retired pools (exit only: nobody can enter; their holders withdraw as before, and their closes stay on the history page):

| Stock | Version 1 (18 Nov – 4 Dec) | Version 2 (4 Dec) |
|---|---|---|
| NVDA | [`0x834412789E5D585f4835670909f64Aaf6dacAC5F`](https://repo.sourcify.dev/84532/0x834412789E5D585f4835670909f64Aaf6dacAC5F) | [`0xFd98BAa2B8B3E13D4d35df774a9B76e6c6954A75`](https://repo.sourcify.dev/84532/0xFd98BAa2B8B3E13D4d35df774a9B76e6c6954A75) |
| TSLA | [`0x859fAcbA35D439Bce7701b176A85065bAE2eB287`](https://repo.sourcify.dev/84532/0x859fAcbA35D439Bce7701b176A85065bAE2eB287) | [`0x203FB32eeE50cF6378703880d2F2AA3913765287`](https://repo.sourcify.dev/84532/0x203FB32eeE50cF6378703880d2F2AA3913765287) |
| META | [`0x326C7f39F768112851867C580d6dA89B99B49a40`](https://repo.sourcify.dev/84532/0x326C7f39F768112851867C580d6dA89B99B49a40) | [`0xc4cCf2BD6F3D2eD56A0EAE75CE00dFA3382264f3`](https://repo.sourcify.dev/84532/0xc4cCf2BD6F3D2eD56A0EAE75CE00dFA3382264f3) |

## How a day works

1. **Until 20 minutes before the bell** (15:40 New York on a full day) you request an entry or an exit; it fills at
   that day's close. An entry can be taken back until then (the 0.1 % entry fee is kept). The pool's listed vaults may
   still request until the bell, so they act on the day's final queue.
2. **About 30 minutes after the bell** the operator proposes the day's value — the last value moved by the stock's
   total return (the close, plus any dividend going ex that day) — with the sha256 of its price evidence: Yahoo's
   final close, matched to the cent by Alpaca's consolidated-tape (SIP) daily close and, once Nasdaq has published it,
   by Nasdaq's official close; the day's dividend (an amount added back on its ex-date, or none) must be confirmed by
   two of Yahoo, Alpaca and Nasdaq; Chainlink's feed for the stock **on Base mainnet**, times the issuer's multiplier
   read from the real token there, must be within 1 %. Without Alpaca the close waits for Nasdaq. The operator can
   never propose a move over 50 % in a day.
3. **For 6 hours** the close can be disputed: an independent host recomputes it on every run and rejects it on-chain if
   it differs, or if a source published later contradicts it.
4. **Settlement**: the matched part of each side moves by its tier's multiple of the stock's move; the crowded side pays
   funding to the thin side. A tier can lose at most what it holds; it never goes negative.

## Who is on the other side

Holders who want the opposite exposure: Long 2x on one side, Hedge, Short 1x and Short 2x on the other. Only the
matched part moves (the smaller side's exposure); the rest of the crowded side simply holds the stock token that day,
and the entry preview shows how much of yours would be matched before you sign. When one side runs well ahead, the
vaults can step in: a stock vault enters its pool's Long 2x when shorts are crowded, the stable vault buys the stock
and enters Hedge when longs are crowded, and they earn the funding the crowded side pays. They follow their keeper's
plan (`server/evm-vault/`, shown on the site before each close), fill only part of a gap, sized for that funding and
within their own limits (their size, a daily turnover cap); on this testnet the money in them is the platform's so
far, labelled as such on the site, like the demo bots.

## Read the pool from your own code

Every number the site shows comes from public view functions, so a wallet, a portfolio tracker, a vault that holds
the Hedge tier, or a bot can read them directly. Tiers: `0` Long 2x, `1` Hedge, `2` Short 1x, `3` Short 2x; token
amounts have 8 decimals; leverage and funding are in basis points (`16732` = 1.6732x long, `-20000` = 2x short).

```bash
POOL=0xa5f0CF6aDCE0d99AE716C108F5df2BFEB85f4e45   # the NVDA pool
RPC=https://sepolia.base.org
WALLET=0x96490AB6A9A20bc342D06157Fb25fb9C24d035c3   # one of our labelled demo bots, in the Hedge tier (Dec 6)

SHARES=$(cast call $POOL "sharesOf(address,uint8)(uint256)" $WALLET 1 --rpc-url $RPC | awk '{print $1}')
cast call $POOL "sharesToTokens(uint8,uint256)(uint256)" 1 $SHARES --rpc-url $RPC   # its NVDAc in the Hedge tier
cast call $POOL "effectiveLeverageBps(uint8)(int256)" 0 --rpc-url $RPC              # Long 2x right now, matched part included
cast call $POOL "fundingRateBps()(int256)" --rpc-url $RPC                           # > 0: longs pay shorts
cast call $POOL "exposures()(uint256,uint256,uint256)" --rpc-url $RPC               # long, short, matched
cast call $POOL "lastValue()(uint256)" --rpc-url $RPC                               # the last settled value, 8 decimals
cast call $POOL "vaults()(address[])" --rpc-url $RPC                                # the vaults listed in this pool
```

The same from a web app, with [viem](https://viem.sh) and the ABI in [`evm/abi/SharePotPerp.json`](evm/abi/SharePotPerp.json):

```ts
import { createPublicClient, http } from "viem";
import { baseSepolia } from "viem/chains";
import abi from "./evm/abi/SharePotPerp.json" with { type: "json" };
const wallet = "0x96490AB6A9A20bc342D06157Fb25fb9C24d035c3";   // any address
const pool = "0xa5f0CF6aDCE0d99AE716C108F5df2BFEB85f4e45";
const client = createPublicClient({ chain: baseSepolia, transport: http() });
const shares = await client.readContract({ address: pool, abi, functionName: "sharesOf", args: [wallet, 1] });
const tokens = await client.readContract({ address: pool, abi, functionName: "sharesToTokens", args: [1, shares] });
```

## Run it

Foundry and Node 22.

```bash
# contracts: 191 tests
(cd evm && forge install foundry-rs/forge-std --no-git && forge test)
# the servers' and the site's packages, once (viem …; the ledger check bundles a page module)
(cd server && npm ci) && (cd web && npm ci)
# offline, 5–10 minutes, nothing leaves the machine (69 checks): on a local anvil chain, a version 1 pool then retired,
# the three version 3 pools, the test USDC and the vaults; the real daily job and its verifier on a fake fast calendar;
# the vault keeper and its desk; the site and its API
bash scripts/base-vault-e2e.sh
# the /me ledger checked against a real pool on anvil (offline)
bash scripts/perp-ledger-e2e.sh
# the demo replay pool's whole cycle on anvil, with its job and the site's API (offline, ~3 minutes)
bash scripts/base-replay-local.sh
```

`scripts/perp-e2e.sh` replays the real NVDA and TSLA closes of 2–5 Nov 2026, read live; it needs a source that still
confirms those days to the cent (an Alpaca paper data key in `ALPACA_ENV_FILE`; Nasdaq no longer serves them), and
without one it stops at once and says so.

## Trust model, stated plainly

The **operator** key schedules the trading days and proposes each close (never a move over 50 %). The **guardian** key,
on another host, can only reject a proposal. The **admin** key can pause new requests, change the fee and funding rate
within hard caps (1 % each), set the user lead (up to an hour) and the list of vaults, change the treasury, raise the
operator's daily move cap, replace or remove the guardian, propose a close itself (the way out for a real day past
50 %) and settle a proposal at once. It can also set the dispute window to any length: `setDisputeWindow` has no
lower or upper bound. On a mainnet launch the admin would be a multisig with a timelock. The site does not let
visitors in the United States transact. This is a testnet build: the tokens have no value.

---

## Earlier work — the SharePot daily pools (Solana devnet · Robinhood Chain testnet)

# SharePot — bet with your stock tokens, get paid in them

Daily parimutuel pools on US stocks where **the stake and the payout are the tokenized stock itself** — any issuer's
token on Solana: xStocks (SPCXx, TSLAx, NVDAx, SPYx), Backpack Securities (SPCX) and Ondo Global Markets (SPCXon,
TSLAon, NVDAon, SPYon). Holders put their shares to work without selling them:

* **Hedge without selling.** Hold 10 TSLAx and worried about today? Stake 1 TSLAx on "Big drop". If Tesla falls hard,
  you receive extra TSLAx on exactly the day your shares lose value.
* **Add upside without buying.** Stake on "Big gain" instead and a win adds shares on the day the price jumps.
* A wrong call costs only what you staked. You never swap out of the stock, so you never leave your position.

Built for the Solana Foundation **Stocklana** hackathon (September 2026).

**Try it (devnet): <https://devnet.sharepot.xyz>** — connect Phantom / Solflare / Backpack set to devnet, or use the built-in
browser test wallet, then press "Get test tokens": every wallet gets mock tokens of every pool open today plus a little
SOL for fees. A new stock pool opens for every token at each US opening bell; a pre-IPO or meme day's pool opens at
11:00 UTC the day before.

Updates: [@sharepotxyz on X](https://x.com/sharepotxyz) · contact: hello@sharepot.xyz

## How a market works

* **One market per stock per US trading session.** The market for session S opens at the previous session's opening
  bell and **stops taking bets at S's opening bell (09:30 New York)**, so there is always exactly one pool per stock you
  can bet into, around the clock.
* It settles on the **official close of S against the official close of the session before**, in four ranges:
  big drop / small drop / small gain / big gain. The cuts are set near the quartiles of each stock's daily moves over
  the last 12 weeks (TSLA −1.75 % / 0 / +2 %, NVDA −1.5 % / 0 / +2.25 %, SPY −0.5 % / 0 / +0.5 %), so every range
  starts out roughly equally likely. Odds then move with the pools.
* Session times come from the NYSE holiday calendar built into the server (holidays, early closes, daylight saving;
  checked session by session against a broker's market calendar for the rest of 2026). Before it opens a market the
  opener also asks Nasdaq's live market status for the next session and follows Nasdaq if the two disagree (an
  unscheduled closure). Years beyond the published table are generated from the exchange's standing holiday rules
  (`nyseYearByRule`, tested against NYSE's published lists for 2022 and 2024–2027), so nothing is added by hand each year.

## Many issuers, one question

The same stock often trades on Solana as several tokens: SpaceX as SPCXx (xStocks), SPCX (Backpack Securities) and
SPCXon (Ondo Global Markets); Tesla as TSLAx and TSLAon. The tokens are not interchangeable (different issuers,
decimals and dividend multipliers), so **each token gets its own pool**. All pools of a stock ask the same question and
resolve on the same official close; each is staked and paid in its own token.

## Dividends, splits and other corporate actions

* **What is predicted is the total-return move**: (close + any dividend going ex that session) ÷ previous close − 1,
  with both closes on the same share basis. An ex-dividend day therefore doesn't count as a drop (SPY 2026-06-18: price
  +0.78 %, total return +1.04 %), and a split doesn't show up as a −90 % day (NVDA's 10-for-1 on 2024-06-10 settles at
  +0.75 %). The dividend and split lines are part of the published raw price data.
* **The tokens themselves** carry dividends and splits as a `ScaledUiAmount` multiplier that the issuer applies to every
  balance, vaults included. The program books raw units, so every stake, pool and payout moves by the same ratio and
  keeps its share of the pot; the site shows amounts with the multiplier applied, exactly as wallets do.
* New shares issued for cash are a real price move and count. Stock dividends and bonus issues are splits; capital
  reductions are reverse splits or cash returns, handled as above.
* Anything that can't be expressed this way — a spin-off, a merger that delists the stock, a halt for the whole
  session — voids the market and refunds every stake in full.

## How the money works

* Each range has its own pool, denominated in the market's stock token. **Winners get their stake back plus a pro-rata
  share of every losing pool**, paid in the same stock.
* **The fee (3 %) is charged only on what a winner takes from the losing pools**, never on the winner's own stake.
  Bets in the first quarter of the betting window (up to 6 h) pay 2 %. The rate is locked into the position when you
  bet, stake-weighted, so a late top-up cannot inherit an early rate.
* **Fees are collected in the stock itself.** A pool staked in NVDAx pays its fee in NVDAx, swept to that token's
  treasury account.
* **There is no house prize** on any network (`seed_market` exists for a deliberate promotion, switched on with
  `SEED_MARKETS=1`). If nobody picked the winning
  range, everyone is refunded; a **voided** market refunds everyone in full.
* Payouts are **pushed** to wallets by a permissionless crank after the dispute window. Nobody has to claim.
* **The one case the crank cannot pay**: the owner's token account for that stock was closed, frozen, or set to require a memo on incoming transfers after the bet.
  The crank reopens a closed account at its own cost when the payout is worth at least $0.50; a smaller one waits for
  the owner to reopen it. A position still unpayable 30 days after resolution can be forfeited to the treasury
  (`forfeit_position`; the program checks both the delay and the account), so a market can always be closed. The site
  asks for stakes of about $1 or more for the same reason.

## Why this works with no house money

SharePot is parimutuel, so **there is no house on the other side of your bet** — the players are each other's
counterparty. Three consequences worth stating plainly, because "who pays me if I win?" is the first question anyone
asks:

* **Nobody needs to fund the prize.** Winners are paid out of the losing ranges, which is money players put in
  themselves. The program never owes more than the vault holds.
* **A market with no counterparty cannot lose you money.** If everyone picks the same range, the losing pools are
  empty and every stake comes back. If nobody picks the winning range, everyone is refunded and no fee is charged
  (`compute_payout` in [`programs/sharepot/src/lib.rs`](programs/sharepot/src/lib.rs)). The worst case is a wasted
  session, not a loss.
* **The cold-start problem is about depth, not solvency.** Splitting a day's volume across 9 pools × 4 ranges makes
  every range look thin, which is why a mainnet launch starts with one or two pools rather than all nine.

## Leaderboard

Every settled market scores the wallets that were in it:

    points = shares staked × the official close the market settled on

That is what the stake was worth, in dollars, at settlement. Every range you bet counts, won or lost: one share on
each of the four ranges of a $212 close is 848 points, and only one of them can pay. The close is the one in the
evidence file the result was derived from, so NVDAx and NVDAon score alike and no token quote is involved. It is
frozen into the settlement record at payout time (`server/resolve.mjs`); `server/points.mjs` only adds up what the
crank wrote. The board is at `/leaderboard.html`, backed by `GET /api/leaderboard?window=7d|30d|all`.

## Invite links

Anyone who has placed a bet gets a link (`/?ref=CODE`, code derived from the wallet address). A wallet that arrives
through it and places its **first** bet is bound to that code — the wallet signs the binding, so nobody can claim
someone else's wallet, and the file is keyed by address, so the binding holds on devnet and mainnet alike.

Fees are charged on winnings only, in the pool's token. When a bound wallet's winning bet settles, the referrer earns
20 % of that fee (25 % from 10 000 all-time points, 30 % from 100 000) and the invitee gets 10 % of it back, both in
the same token. `deploy/referral-payout-remote.sh` pays the balance out once a week straight from the treasury (rebates are a
share of collected fees, so it always holds enough), from the machine that keeps the treasury key, never the app host;
before a settlement row earns anyone a rebate the payer finds its transaction on-chain and requires this program's
`PositionSettled` event for the same market, owner and fee (`server/settlement-proof.mjs`), so the app host's files
cannot invent fees; one run never sends more than $2,000 without a human; a wallet that does not hold the token yet
gets its account opened once the rebate reaches $10.
`data/referral-payouts.jsonl` is the ledger, `data/referrals.json` the bindings, and everything else is recomputed from
`settlements.jsonl` so nothing is counted twice. Rules and maths: `server/referrals.mjs` (tests in
`referrals.test.mjs`).

## Why you can trust the settlement

1. **The server never holds funds.** Stakes sit in a program-owned vault per market; only the program's payout math can
   move them.
2. **The proposer submits a number, not a winner.** The resolver reads the official daily closes (Yahoo Finance chart
   API; Alpaca's SIP daily bars agree with it to the cent), computes the close-to-close
   move and proposes it together with the **sha256 of the raw price response**. The winning range is derived
   **on-chain** from the market's thresholds.
   Before it proposes, the number has to pass three checks, and a failed check holds the market for the next run
   instead of posting a wrong result: the bar before the target must be the calendar's previous session (a dropped bar
   would silently shift "previous close" back a day); the target bar must be final (the source's last regular trade
   at or after the closing bell, so an intraday price is never mistaken for the close); and the close must **match
   Nasdaq's official close to the cent** — an independent second source with no key. Closes that differ but leave
   the day in the same range settle on the primary, with the difference written into the evidence; closes that put
   the day in different ranges are never proposed, and if 24 h of retries do not reconcile them the market refunds
   itself. If Nasdaq has nothing for the
   day yet the resolver waits up to two hours after the bell, then proceeds on the primary alone and says so in the
   published evidence. Fetches retry on network errors; whatever still fails is retried by cron every ten minutes.
3. **Anyone can check the number.** The raw response is published byte for byte; the market page re-hashes it **in
   your browser** and shows whether it matches the hash stored on-chain.
4. **Dispute window.** A proposal can be disputed (wallet-signed) for six hours on devnet; it can be corrected by
   re-proposing, which restarts the window. After the window anyone can finalize. A dispute, a held-back market, a
   disagreement between the price sources, a market that is overdue or a payout that keeps failing each page the
   operator (Telegram), so the window is never left to run out unwatched.
5. **Betting closes before any of the answer exists.** Bets stop at the opening bell of the session being predicted.
6. **Integer math end to end.** Moves are stored in ppm and floored, so a fall of any size can never round onto the
   0 % threshold; the page floors to whole basis points for the same reason.

### Trust model, stated plainly

* **The proposer key can propose any number.** The checks above run off-chain, in the same process that holds the key.
  A compromised resolver could propose a wrong move; the range still comes from the on-chain thresholds, but a wrong
  input gives a wrong range. What stops it is the six-hour window and a second machine: `server/verify-proposals.mjs`
  runs every ten minutes on a different host that holds the admin key, fetches the closes itself (for on-chain closes:
  from its own per-minute samples), and **voids a proposal whose range it cannot reproduce** — a full refund, never a
  different winner. A proposal it still cannot check 45 minutes before the window closes (no price source
  answered) is voided too: nothing settles on a value nobody re-derived (`server/verify-policy.mjs`). For an on-chain close, a disagreement within 0.5 % of a threshold only pages the operator (two samplers never see the same quotes). Disputes are recorded off-chain and
  have no on-chain effect by themselves.
* **The admin is fully trusted.** The admin can finalize inside the window, void any open or proposed market
  (full refund), and change the proposer, treasury and fee (capped at 10 %; a bet already placed keeps its rate). The admin cannot move
  vault funds anywhere but to winners (per the payout math) or, after every position is settled, fees and dust to the
  treasury.
* **The issuer is trusted by construction.** Every xStock carries a permanent delegate and a pause switch; the vaults
  are ordinary token accounts to the issuer. Nothing on Solana can change that, so the site says it on every page.
  On Robinhood Chain the same holds in ERC-20 terms: the issuer can pause a Stock Token, block any address — the
  contract included — from sending or receiving it, and burn from any address.
* **On devnet** both keys are single hot keys: the proposer lives on the server, the admin does not. **Before mainnet**
  the admin, the upgrade authority and the treasury move to a 2-of-3 Squads multisig that the server is not a member
  of; the server keeps only the proposer key, which can never touch funds. Corrections then need a second signature
  and the window gives the time to gather it.
* **A market whose price never comes refunds itself.** Still unproposed 24 h after its resolve time (a session that
  never traded, a token whose quotes disappeared), a market may be voided by the proposer (`void_stale_market`; the
  program checks the delay) and the crank refunds every stake. That is the only power the proposer has beyond
  proposing a number: it can return money, never pick a winner.

We do not settle on Pyth: since 2026-08-26 Hermes requires an API key for both latest and historical prices, and its
equity feed reports the last trade before 16:00, not the official closing print these markets are defined on.

## Built for xStocks specifically

xStocks are Token-2022 mints with several extensions. The program and the tests take each of them into account:

* **Token-2022 transfers.** Every movement uses `transfer_checked` through the token interface; classic SPL mints work
  through the same path.
* **One mint per market.** Each market records its stock mint; bets, payouts and fee sweeps must use that mint and the
  matching token accounts (wrong mint, wrong wallet or wrong treasury account are rejected).
* **Extension-aware vaults.** Vault accounts are sized for whatever account extensions the mint requires.
* **Booked at what arrives.** `place_bet` and `seed_market` record the vault's balance change, not the amount sent,
  so mints with a transfer fee (Tessera, PreStocks) run pools that never exceed their vault. Only an active transfer
  hook is refused at `create_market`. xStocks, Ondo Global Markets and Backpack Securities tokens carry neither; the
  program itself is issuer-agnostic.
* **Dividends and splits.** All accounting is in raw units, so a `ScaledUiAmount` multiplier change scales every pool,
  stake and payout alike (tested mid-market).
* **Issuer controls, disclosed.** The issuer holds a permanent delegate, a pause switch and an (empty) transfer-hook
  slot on every xStock. It can move or freeze tokens in any account, these vaults included; while a mint is paused no
  bet, payout or sweep for it can move. The tests pause and resume a mint mid-market and show that everything settles
  correctly afterwards. The site states this on every page.

## SharePot on Robinhood Chain

The same product runs on a second chain: [Robinhood Chain](https://docs.robinhood.com/chain), an Ethereum L2 (chain
id 4663; testnet 46630), staked in Robinhood's own Stock Tokens — on the testnet TSLA, AMZN, PLTR, NFLX and AMD, the
ones the issuer's faucet hands out. [`evm/src/SharePot.sol`](evm/src/SharePot.sol) is a port of the program with the
same money model, instruction for instruction; the pages are one code base built twice (`VITE_CHAIN=evm`), and a
switch in the top bar links the two sites. Pools are separate per chain — a TSLA pool on Solana and one on Robinhood
Chain are two pots — but both settle on the same official close, read by the same resolver code
([`server/evm/resolve.mjs`](server/evm/resolve.mjs) imports the price module the Solana resolver uses), so one day's
TSLA never has two answers. Addresses live in [`server/evm/chains.json`](server/evm/chains.json).

What the EVM changes, and what it does not:

* **One contract is the vault for every market.** Each market's tokens are tracked in its own `held` counter, never
  read from the contract's balance, so two markets in the same token cannot see each other's funds and tokens sent
  straight to the contract belong to nobody's pool. Bets and seeds are still booked at what actually arrived.
* **No token accounts.** A position is a storage entry, a payout goes to the owner's address, a settled position is
  deleted. `forfeitPosition` (30 days after resolution; the admin at once) first tries to pay the owner and only when
  that transfer fails — the issuer has blocked the address — pays the treasury. A paused token fails both transfers,
  so a pause never forfeits anyone.
* **Robinhood Stock Tokens are plain ERC-20s** with 18 decimals and an ERC-8056 multiplier for dividends and splits;
  the contract accounts in raw units exactly as on Solana, so a multiplier change scales every pool, stake and
  payout alike. Their issuer controls: Robinhood can pause a token, block any address from sending or receiving it
  (this contract included) and burn from any address. The site says so on every page.
* **Approve, then bet.** The first stake in a token is two signatures (an ERC-20 approval for the contract, then the
  bet), one after that.
* **Positions live in a mapping,** so who holds one comes from the contract's events: the server keeps an index
  ([`server/evm/index-events.mjs`](server/evm/index-events.mjs)) that the crank and the "My bets" page read.
* **Invite links work here too:** a first-time bettor is bound to the code it arrived with by an EIP-191 signature,
  and the referrer's rebate is paid from the same ledger as on Solana. The testnet site hands out a little gas and
  mints the day's meme tokens itself; Stock Tokens come from Robinhood's faucet: 0.05 test ETH and five of each a day.
* **Not on this chain yet:** filing a dispute from the site, and the second machine that re-derives every result
  (both are built on Solana wallet signatures and the Solana admin key). A proposed result stands for one hour, in
  which the admin can re-propose or void it; questions go to hello@sharepot.xyz. The site's footer and Docs say so.

The contract has the program's functions under the same names (`createMarket`, `seedMarket`, `placeBet`,
`proposeResolution`, `finalizeResolution`, `voidMarket`, `voidStaleMarket`, `settlePosition`, `forfeitPosition`,
`sweepMarket`, `updateConfig`) and the same hard limits (fee ≤ 10 %, 2–8 ranges, 24 h stale void, 30-day forfeit
grace). Seventeen Foundry tests cover the same scenarios as the Solana suite plus the shared vault, blocked owners and
a token that returns nothing (`cd evm && forge test`).

## Pre-IPO tokens and memes: the same pool, an on-chain close

Two more token classes run on the same program. There is no exchange for them, so **a day's close is read on-chain**:

* **Pre-IPO**: T-OpenAI and T-Kalshi (Tessera) and OpenAI (PreStocks), one pool per token per UTC day. The pool
  settles on the token's on-chain price, the only price anyone can actually trade at.
* **Memes**: `server/select-chain.mjs` runs at 11:00 UTC and picks the ten Solana tokens with the most 24-hour traded
  volume (Jupiter's top-traded list) for the next day, subject to filters: mint and freeze authority given up, liquidity
  ≥ $500k, first pool ≥ 3 days old, no wrapped/bridged assets, no tokenized stocks, DeFi or "strict"-list tokens.
  They are recorded in `data/chain-tokens.json`; on devnet the opener mints a mock per token and stocks the faucet.
* **Close** = median of one Jupiter quote per minute during the day's last hour (23:00–24:00 UTC), sampled by
  `server/sample-prices.mjs` into `data/ticks/<date>.jsonl`. Metric tag `<SYMBOL>.day:<date>`; the move is that day's
  close against the previous day's, both read from the samples at resolution and published together as evidence.
  Fewer than 40 usable quotes on either day voids the market (full refund). Jupiter is the one settlement source —
  the same feed the site shows as "now" and "prev close". Every sample also records a second quote (DexScreener),
  published with the evidence for comparison only: two venues trade at different prices, so it never decides or
  holds a market.
* **Three ranges** (down / flat / up) cut at ± the token's median absolute daily move over 60 days (GeckoTerminal).
  A day's pool opens at 11:00 UTC the day before and locks at 12:00 UTC on the day, so there is always one to bet into
  (tomorrow's opens before today's locks); resolution after 00:05 the next day, same dispute window and crank as the
  stock pools.
* **Transfer fees.** Tessera (0.2 %) and PreStocks (0.5 %) mints charge on every transfer. `place_bet` and `seed_market`
  book what the vault actually received (balance before/after the transfer), so the pools never exceed the vault and a
  payout simply lands net of the issuer's fee. Before a fee-mint vault is closed the crank harvests the withheld fees to
  the mint (`HarvestWithheldTokensToMint`, permissionless); Token-2022 refuses to close an account holding any.

## Layout

```
programs/sharepot   Anchor program (Rust): per-stock parimutuel pools, Token-2022, on-chain range derivation
tests/              15 tests against a local validator with mock xStocks carrying the real TSLAx extension set
server/             market opener (NYSE calendar), resolver + settlement crank, API + devnet faucet + static site
web/                market pages, Wallet Standard betting (Phantom, Solflare, Backpack), "My bets"
scripts/            devnet bootstrap (mock xStocks, faucet, config), replay markets for demos, admin tools
idl/                program IDL + TypeScript types
examples/           automate.mjs: list open pools, bet, read results from a script
```

## Languages

The site speaks English, 繁體中文, 简体中文, 日本語, 한국어 and Español. The server picks one per request — a `?lang=`
link, then the picker's cookie, then the browser's `Accept-Language` — and sends the page already in that language
(static text, the pre-rendered market cards, dates in the viewer's locale), so nothing flashes in English first. The
page's scripts get the same dictionary from a cacheable `/i18n/<lang>.js`. Dictionaries are plain JSON in
`web/src/i18n/`; `server/i18n.test.mjs` fails if a language misses a key, a `{slot}` or a tag, or if a page's English
drifts from `en.json`. Adding a language is two JSON files and one row in `LANGS`.

## Program

Instruction | Who | What
--- | --- | ---
`initialize` / `update_config` | admin | proposer, treasury owner, fee (≤ 10 % hard cap), early-bird, dispute window, min bet, pause
`create_market` | admin or proposer | stock mint, metric tag, question hash, thresholds + range count, open/close/resolve times; creates the vault
`seed_market` | anyone | add a fee-free prize in the market's stock
`place_bet` | anyone | range index + amount of the stock; fee rate locked into the position
`propose_resolution` | proposer or admin | observed move + evidence hash; range derived on-chain; starts the dispute window
`finalize_resolution` | anyone after the window, admin any time | locks the outcome
`void_market` | admin | refund everyone
`void_stale_market` | proposer or admin | refund everyone in a market still unproposed 24 h after its resolve time
`settle_position` | anyone | pay one position in the stock, close it, refund its rent to the payer
`forfeit_position` | anyone after 30 days, admin any time | only if the owner's token account is gone, frozen or set to require memos: the payout goes to the treasury, the position closes
`sweep_market` | anyone | after all positions are settled: fees + dust to the treasury's account for that stock, close the vault and the market account; their rent goes back to the proposer that paid it

Program id: `8TzdVXpqa52o3fBvYynSxHTWP4zuWfZmTvSkpdLT9rWW`. The EVM contract ([`evm/src/SharePot.sol`](evm/src/SharePot.sol))
has the same functions under the same names; its addresses are in [`server/evm/chains.json`](server/evm/chains.json).

## Automation: the API and the program

A bot needs three things: which pools are open, a way to bet, and the results. The first and the third are the
public read API (no key, open CORS); the second is the program, signed by the bot's own wallet. There is no
server-side bet endpoint, so nobody can bet with your tokens but you.

Endpoint | What
--- | ---
`GET /api/markets`, `GET /api/markets/<id>` | every market / one market. `status`: 0 open, 1 proposed, 2 resolved, 3 voided, 4 settled and swept. A bet is accepted while status is 0 and now is between `openTs` and `closeTs` (unix seconds)
`GET /api/config` | fee, early-bird discount, dispute window, minimum bet (base units)
`GET /api/stocks`, `GET /api/prices` | the tokens with mints and decimals; the live prices the site shows
`GET /api/evidence/<id>`, `…/raw` | the settlement evidence; `/raw` is the exact bytes whose sha256 is on-chain
`GET /api/positions/<wallet>` | every payout the crank pushed to a wallet, with its signature
`GET /api/leaderboard?window=7d\|30d\|all` | the points board
`POST /api/faucet {"address"}` | devnet only: mock shares of every open pool plus a little SOL, once a day per wallet

Units: `thresholds` and the observed move `proposedValue` are in ppm (1 % = 10 000); range 0 is below the first
threshold, the last range at or above the last one, `outcome` is the winning range. `pools` and bet amounts are in base
units (shares × 10^`decimals`). Betting is the program's `place_bet(range, amount)` instruction (IDL in `idl/`);
payouts are pushed to the wallet after the dispute window, nothing to claim. Market data is cached for 15 s; the
faucet, disputes and feedback are limited per address and per day.

[`examples/automate.mjs`](examples/automate.mjs) does all of it in 80 lines (Node 22, `cd server && npm ci` once):

```sh
node examples/automate.mjs markets                 # open pools: id, ranges, closes in, pool sizes
node examples/automate.mjs bet 153 1 0.5           # 0.5 shares on range 1 of market #153, signed by KEYPAIR
node examples/automate.mjs results <wallet>        # settled markets, and what that wallet was paid
```

## Running it locally

```bash
anchor build
./scripts/test-local.sh                       # fresh validator + the 15 tests

# a local cluster with mock xStocks, a faucet and today's markets
solana-test-validator --reset --bpf-program 8TzdVXpqa52o3fBvYynSxHTWP4zuWfZmTvSkpdLT9rWW target/deploy/sharepot.so &
export ANCHOR_PROVIDER_URL=http://127.0.0.1:8899 ANCHOR_WALLET=~/.config/solana/id.json
SHAREPOT_SECRETS=./.local npx ts-node scripts/devnet-setup.ts
CLUSTER=localnet STATE=./.local/state.json node server/open-markets.mjs
(cd server && npm i) && (cd web && npm i && VITE_CLUSTER=localnet npm run build)
CLUSTER=localnet SHAREPOT_SECRETS=./.local CLUSTER_RPC=http://127.0.0.1:8899 node server/api.mjs   # site + API on :5041

# watch a full cycle in minutes: a market on a past session, resolved from its real official close
SYMBOL=TSLA SESSION=2026-09-11 BET_SECS=120 CLUSTER=localnet STATE=./.local/state.json node scripts/quick-market.mjs
CLUSTER=localnet SHAREPOT_SECRETS=./.local ADMIN_FINALIZE=1 ADMIN_KEYPAIR=$ANCHOR_WALLET node server/resolve.mjs
```

The EVM side, on a local chain (Foundry: `forge`, `anvil`, `cast`):

```bash
cd evm && forge test                                                              # the 17 contract tests
anvil &                                                                           # a local chain; account 0 = admin
PROPOSER=<addr> TREASURY=<addr> MOCK_STOCKS="TSLA AMZN" forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --unlocked --sender <an anvil account>
# put the printed addresses into a chains.json entry ("local": rpc, pot, deployBlock 0, stocks with thresholdsBps), then
cd ../server && EVM_CHAIN=local EVM_CHAINS=./chains.local.json EVM_PROPOSER_KEY_FILE=<file> node evm/open-markets.mjs
EVM_CHAIN=local EVM_CHAINS=./chains.local.json EVM_PROPOSER_KEY_FILE=<file> node evm/resolve.mjs
(cd ../web && VITE_CHAIN=evm VITE_OUT_DIR=dist-evm-local VITE_EVM_POT=<pot> VITE_EVM_RPC=http://127.0.0.1:8545 VITE_EVM_CHAIN_ID=31337 npx vite build)
EVM_CHAIN=local EVM_CHAINS=./chains.local.json STATIC_DIR=../web/dist-evm-local PORT=5042 node evm/api.mjs   # site + API on :5042
```

## Status and next steps

* devnet: live since 2026-09-14 — program `8TzdVXpqa52o3fBvYynSxHTWP4zuWfZmTvSkpdLT9rWW`, config
  `3tS4yRS8HrrSnNi4or5UGbfAyFpFrXTJAF3BNMivF5Uh`; nine mock stock tokens copying each issuer's mainnet extension set
  and decimals; markets open and settle on a schedule (`deploy/crontab.txt`), payouts are pushed automatically.
* Robinhood Chain testnet: the same pools in Robinhood's test Stock Tokens (`server/evm/chains.json` has the contract
  address; `deploy/crontab-evm.txt` the schedule), reachable from the chain switch in the top bar.
* Next: weekend markets on the 24/7 xStock price, mainnet with real xStocks after an audit, upgrade authority and
  treasury behind a Squads multisig; Robinhood Chain mainnet once the testnet has run a few weeks of sessions.

## License

MIT

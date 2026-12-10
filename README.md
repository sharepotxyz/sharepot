# SharePot Perp — keep your NVDAc, lock its dollar value

**Daily-settled perpetual pools for Coinbase's tokenized stocks on Base · Base Stocks Maxxing Season, Programmable Stock
Markets track · live on Base Sepolia: <https://base.sharepot.xyz>**

**Demo video (2:29, on X):** <https://x.com/OpjJames/status/2130917223720186176>

Say you hold 10 NVDAc, Coinbase's NVDA token on Base, and NVDA reports earnings soon. You don't want to sell it and buy
it back later.

In SharePot you put the NVDAc in **Hedge** by 15:40 New York: your position stays in NVDAc, and from that close its
dollar value is locked on the part someone takes the other side of. If NVDA falls 14 % at the next close you take
back about 11.6 NVDAc; if it rises 10 %, about 9.1 (fees and funding aside). The same pool offers **Long 2x**,
**Short 1x** and **Short 2x**. Once a day, at the official close, the side that lost moves stock tokens to the side
that won, and nobody is liquidated, because nobody borrows. There is one pool per stock: NVDA, TSLA and META.

Try it in two minutes, no wallet extension needed: pick *Test wallet (in this browser)*, get test tokens on the Faucet
page and enter a tier. To see a whole cycle without waiting for the close, use the
[demo pool](#a-whole-cycle-in-about-ten-minutes-the-demo-replay-pool) (about ten minutes from entry to withdrawal), or
open the [daily closes](https://base.sharepot.xyz/history), where *Check* re-hashes each day's price evidence in your
browser. NVDA's −14 % close of 20 November is in the first NVDA pool:
<https://base.sharepot.xyz/history?pool=0x834412789E5D585f4835670909f64Aaf6dacAC5F#day-3-0x83441278>.

## Who is on the other side

Holders who want the opposite exposure: Long 2x on one side; Hedge, Short 1x and Short 2x on the other. Only the
matched part moves (the smaller side in full, the bigger side pro rata); the rest of the crowded side just holds the
stock token that day, and the site shows your matched share before you sign. The crowded side pays the thin side
funding: 0.1 % a day × (long − short) / (long + short), on the matched part only. Read on 2026-12-10, before that day's
close: shorts ahead in NVDA and TSLA, longs ahead in META; 82–85 % of the crowded side matched.

When one side stays ahead, a [vault](https://base.sharepot.xyz/vault) fills part of the thin side and earns that
funding. Each pool has a **stock vault** (USDC or the stock in, at most 1x the stock) that enters Long 2x when shorts
are crowded; one **stable vault** (USDC in, 0x) buys the stock and holds it in Hedge when longs are crowded. On Base
Sepolia a vault enters once the others' side is 3 % ahead after a settled close and again in the day's final queue,
fills about half the gap (the size that leaves it the most funding) and leaves below 1 %. The pools list both vaults,
so they enter and exit fee-free; the 0.1 % fee users pay on each entry and exit goes to the platform's fee account.

At the 8 December close both kinds acted, at 15:41 New York, in the 20 minutes where only the vaults may: the TSLA
stock vault entered Long 2x with 28.47 TSLAc ([its events](https://base.sharepot.xyz/api/vault-events?s=TSLA)), and
the stable vault bought 27.84 METAc for 18,447.53 test USDC and put them in META's Hedge
([its events](https://base.sharepot.xyz/api/vault-events?v=stable)). The keeper's plan for the next close is public
before it acts: <https://base.sharepot.xyz/api/vault-plan>.

The money in the vaults is the platform's, from its seed wallet, apart from 555 to 888 test USDC that one other wallet
put into each vault on 4 December. That seed wallet, our demo bots (they keep both sides of the pools populated) and
our own test wallets (from a review and from recording the demo video) are labelled as ours on the site; none is
counted as a user.

## Why not a USDC-margined stock perp or a loan

Stock perps such as trade.xyz's are [margined and settled in USDC](https://docs.trade.xyz/perp-mechanics/overview): to
hedge NVDAc there you post USDC margin beside it, and the short can be liquidated in a rally. Coinbase's stock tokens
can back USDC loans on Aave V4 on Base since 25 September 2026
([The Block](https://theblock.co/news/defi/2026-09-25-aave-v4-on-base-adds-coinbase-tokenized-stocks-as-collateral-for-usdc-loans-416372)):
that lends against NVDAc but does not lock its value, and the loan is liquidated if the stock falls far enough.

In SharePot the position stays in NVDAc, moves only at the official close, and its worst case is known up front: a
tier can reach zero, never below, and nobody owes anything. Long 2x reaches zero only on a −50 % day; NVDA's worst day
since its 1999 listing was −35.2 % (6 August 2004). Leverage resets at each close, like a 2x ETF.

The closest design is Tracer's (later Mycelium's) Perpetual Pools on Arbitrum: long and short pools that pass value to
each other at each rebalance, with queued entries and no liquidation. Those pools hold USDC and track crypto prices,
rebalancing every hour; here the pool holds the stock token itself and moves once a day at the official close, each
value posted with its evidence hash and open to a reject-only verifier, and a Hedge tier locks the token's dollar value.

## Why on Base

- **The stock tokens are here.** Coinbase's tokenized stocks (NVDAc, TSLAc, METAc, …) exist natively only on Base
  ([Base docs](https://docs.base.org/build-on-base/integrate-defi/list-tokenized-stocks)). The pools take the token
  itself in and pay it out; on Base Sepolia they use our own stand-in tokens.
- **The close is cross-checked on Base.** Each proposed close is compared with Chainlink's feed for that stock on Base
  mainnet, times the multiplier read from the real token there; more than 1 % apart holds the day for a human. The 42
  closes settled from 18 November to 8 December were all within 1 %, 41 within 0.5 %, the largest 0.56 % (TSLA,
  2 December).
- **The same measure as Coinbase's feeds.** The pools move by the stock's total return (dividends added back); the
  feeds report total-return values for these tokens, whose cash dividends raise the token's multiplier instead of being
  paid out (same docs).
- **Contracts compose.** The vaults are separate contracts that hold positions in the pools, and a pool's state is
  public view functions any Base app, vault or bot can read ([below](#read-the-pool-from-your-own-code)).

## A whole cycle in about ten minutes: the demo replay pool

A live pool settles once a trading day, so seeing an entry close, settle and come back out takes a day or two. The
site's **Demo** tab, "NVDA replay (demo)" (<https://base.sharepot.xyz/?s=REPLAY>), is a second SharePotPerp contract,
the same version 3 code, on the same test NVDAc, whose clock runs on demand: a day closes about 5 minutes after the
first request that lands in it (24 hours after it opened if none does) and moves by one of NVDA's real daily total
returns, replayed in order: the 60 sessions from 11 September to 4 December 2026, close plus dividend, recorded once
from Yahoo in [`server/fixtures/nvda-replay.json`](server/fixtures/nvda-replay.json) with the raw response beside it.
Each close is proposed at once and settled after a 30-second dispute window, then the next day opens; the first
settled on 2026-12-07 at 17:02 UTC.

It is labelled as a demo everywhere and never counts in the NVDA pool; the vaults do not trade it. Our demo bots trade
it three times a day and keep its long side bigger, so a Hedge of up to 5 NVDAc there is fully matched. Its own key is
its admin and operator and has no role in any live pool; its fees go to the platform. No second server checks it: each
day's evidence names the session it replayed, so anyone can recompute it from the file. Code:
[`server/evm/replay.mjs`](server/evm/replay.mjs); end to end on anvil:
[`scripts/base-replay-local.sh`](scripts/base-replay-local.sh).

## Built during the Quest Period (Nov 5 – Dec 12, 2026)

SharePot Perp is new this season: its first commit, `ff8850e`, is from 2026-11-17. From it to `c61113c`
(2026-12-09) there are 160 commits; 97 touch the Base contracts, servers, site, price modules or scripts, and most of
the others a Solana version of the same pools made for another hackathon. Dates are commit dates.

- **11-17 · The pool contract** — [`evm/src/SharePotPerp.sol`](evm/src/SharePotPerp.sol): tiers accounted as share
  pools (a settlement never iterates over users), requests filled at the close, gains and funding only on the matched
  part, losses capped at what a tier holds. The close job [`server/evm/perp.mjs`](server/evm/perp.mjs) with its
  `verify` mode, and the site <https://base.sharepot.xyz>, the same day.
- **11-18 · Three pools** (NVDA, TSLA, META) on Base Sepolia, an entry that can be taken back before the bell, and a
  close past the 50 % daily cap held for the admin. Every close since 18 November is on the history page.
- **11-19 to 11-24 · The site and the job hardened** — My activity with each close's move and funding per position,
  partly matched positions shown in tokens and dollars, alerts on every failure, a verifier that rejects what it cannot
  reproduce; fixes from our first reviews.
- **12-03 · Alpaca's consolidated tape (SIP)** as the second source of the official close, and every dividend
  confirmed by a second source.
- **12-03 · Version 2 of the pool** — a user deadline 20 minutes before each bell (only listed vaults act after it)
  and a list of vaults; consecutive cutoffs at least 6 hours apart; a two-step admin hand-over.
- **12-03 · The vaults** — [`evm/src/StockVault.sol`](evm/src/StockVault.sol),
  [`evm/src/StableVault.sol`](evm/src/StableVault.sol) on [`VaultBase.sol`](evm/src/VaultBase.sol),
  [`VaultMath.sol`](evm/src/VaultMath.sol) and [`VaultPools.sol`](evm/src/VaultPools.sol); spec and audit trail in
  [`evm/VAULT-SPEC.md`](evm/VAULT-SPEC.md); attack, invariant and fuzz tests in `evm/test/Vault*.t.sol`; the keeper
  and its desk in [`server/evm-vault/`](server/evm-vault); the [vault page](https://base.sharepot.xyz/vault).
- **12-04 · Version 3 and fees to the platform** — the listed vaults enter and exit fee-free and every fee goes to
  the platform's fee account. The three version 3 pools, the vaults and the test USDC on Base Sepolia; the six older
  pools retired (the site takes no new entries into them).
- **12-06 · Vault thresholds for the testnet** (3 % ahead after one close, out below 1 %), the platform's vault
  top-ups, and the history page's *Check* for any pool, retired ones included.
- **12-07 · The demo replay pool** ([above](#a-whole-cycle-in-about-ten-minutes-the-demo-replay-pool)): a job, a tab
  on the site and an anvil end-to-end run; no contract change.
- **Tests** — 191 Foundry tests (17 of them for the earlier `SharePot.sol`), the servers' Node tests and the end-to-end
  runs under [Run it](#run-it).
- **Security reviews** — white-box, reliability and black-box passes on the pool (11-22, 11-24), the vaults (12-03,
  three rounds), the price sources (12-03) and the fees (12-04): [SECURITY.md](SECURITY.md).

## Earlier SharePot work

Before this season SharePot built daily parimutuel pools staked and paid out in tokenized stocks, on Solana devnet for
the Solana Foundation's Stocklana hackathon (September 2026) and on Robinhood Chain testnet. They are described on the
[`main`](https://github.com/sharepotxyz/sharepot/tree/main) branch, and their code is still in this repo
(`programs/sharepot`, `evm/src/SharePot.sol`, `server/`); SharePot Perp reuses from it the official-close module
[`server/prices.mjs`](server/prices.mjs) (Yahoo, Nasdaq, the NYSE calendar; Alpaca was added this season), the EVM
wallet layer and the alerting helpers. A Solana version of these perpetual pools, built for another hackathon, has its
own branch: [`solana-perp`](https://github.com/sharepotxyz/sharepot/tree/solana-perp).

## On Base Sepolia (chain 84532)

The live pools (version 3), each with its stock vault; these links open the verified source on Sourcify (the vaults
are a partial match: the same bytecode, different metadata).

| Stock | Pool | Stock vault | Token (test) |
|---|---|---|---|
| NVDA | [`0xa5f0CF6aDCE0d99AE716C108F5df2BFEB85f4e45`](https://repo.sourcify.dev/84532/0xa5f0CF6aDCE0d99AE716C108F5df2BFEB85f4e45) | [`0x07714ef7701935749d5FD88795c619f7D35d2567`](https://repo.sourcify.dev/84532/0x07714ef7701935749d5FD88795c619f7D35d2567) | [NVDAc `0xdFe9b139…7915`](https://repo.sourcify.dev/84532/0xdFe9b139A9DA77Fe3de7Bc4656443c934b497915) |
| TSLA | [`0xA75b457A5b12e4482a165a07594a146BdcB95Dc0`](https://repo.sourcify.dev/84532/0xA75b457A5b12e4482a165a07594a146BdcB95Dc0) | [`0x964Eb92e0eAf820Eb80BDF0775737035664cCBeb`](https://repo.sourcify.dev/84532/0x964Eb92e0eAf820Eb80BDF0775737035664cCBeb) | [TSLAc `0x1cC48bc9…12D6`](https://repo.sourcify.dev/84532/0x1cC48bc9193f92aF35B254f4e0DE3fECD68712D6) |
| META | [`0x7eB0828E562ae905973874935Cfb9F6abB387841`](https://repo.sourcify.dev/84532/0x7eB0828E562ae905973874935Cfb9F6abB387841) | [`0x3115115Ae899f8B5b33cD515336A2438a34ea2aF`](https://repo.sourcify.dev/84532/0x3115115Ae899f8B5b33cD515336A2438a34ea2aF) | [METAc `0x1E5C148E…49DD`](https://repo.sourcify.dev/84532/0x1E5C148E8953839C5fCa7C28223978ea874049DD) |

| | Address |
|---|---|
| Stable vault (all three pools) | [`0x95b859d826C3aa65fCB43AC58841D961C5a65A92`](https://repo.sourcify.dev/84532/0x95b859d826C3aa65fCB43AC58841D961C5a65A92) |
| Test USDC (the vaults' currency) | [`0xBa04Eee2fD9a255C261BCD344D7Fd0654C961807`](https://repo.sourcify.dev/84532/0xBa04Eee2fD9a255C261BCD344D7Fd0654C961807) |
| Demo replay pool, *NVDA replay (demo)* | [`0x8636f6b275f520881285FF69D93B1cdA0BC3b0F8`](https://repo.sourcify.dev/84532/0x8636f6b275f520881285FF69D93B1cdA0BC3b0F8) |
| Platform fee account | [`0x147FA6454aB1392af694c5641564d93DeB93B735`](https://sepolia.basescan.org/address/0x147FA6454aB1392af694c5641564d93DeB93B735) |

Retired pools: the site takes no new entries into them (their contracts would still accept one sent straight to
them); they are scheduled and settled while they hold anything, so their holders exit as before, and their closes stay
on the history page. Version 1 is verified on Sourcify; the version 2 pools are not, so they link to Basescan.

| Stock | Version 1 (live 18 Nov – 4 Dec) | Version 2 (4 Dec) |
|---|---|---|
| NVDA | [`0x834412789E5D585f4835670909f64Aaf6dacAC5F`](https://repo.sourcify.dev/84532/0x834412789E5D585f4835670909f64Aaf6dacAC5F) | [`0xFd98BAa2B8B3E13D4d35df774a9B76e6c6954A75`](https://sepolia.basescan.org/address/0xFd98BAa2B8B3E13D4d35df774a9B76e6c6954A75) |
| TSLA | [`0x859fAcbA35D439Bce7701b176A85065bAE2eB287`](https://repo.sourcify.dev/84532/0x859fAcbA35D439Bce7701b176A85065bAE2eB287) | [`0x203FB32eeE50cF6378703880d2F2AA3913765287`](https://sepolia.basescan.org/address/0x203FB32eeE50cF6378703880d2F2AA3913765287) |
| META | [`0x326C7f39F768112851867C580d6dA89B99B49a40`](https://repo.sourcify.dev/84532/0x326C7f39F768112851867C580d6dA89B99B49a40) | [`0xc4cCf2BD6F3D2eD56A0EAE75CE00dFA3382264f3`](https://sepolia.basescan.org/address/0xc4cCf2BD6F3D2eD56A0EAE75CE00dFA3382264f3) |

| Tier | What you hold, fully matched | In-pool multiple |
|---|---|---|
| 0 Long 2x | +2x the stock | 1 (long) |
| 1 Hedge | 0 — dollar value locked | 1 (short) |
| 2 Short 1x | −1x the stock | 2 (short) |
| 3 Short 2x | −2x the stock | 3 (short) |

The stock token itself is already +1x, so a tier adds only its in-pool multiple. The part of a side that finds nobody
across just holds the token; the site says so for every position.

## How a day works

1. **Until 15:40 New York** (20 minutes before the bell; 12:40 on half days) you request an entry or an exit; it
   fills at that day's close. An entry can be taken back until then (the 0.1 % entry fee is kept). In the last 20
   minutes only the pool's listed vaults act, on the day's final queue.
2. **About 30 minutes after the bell** the operator proposes the day's value with the sha256 of its price evidence:
   the last value moved by the stock's total return, i.e. the close plus any dividend going ex that day. Yahoo's close
   must equal Alpaca's consolidated-tape (SIP) daily close to the cent (since 3 December; before that Yahoo's close was
   checked against Chainlink and, when published, Nasdaq's), and Nasdaq's official close too once it has published (at
   proposal time it usually has not);
   every dividend, "none" included, needs a second source. Chainlink on Base mainnet must be within 1 % (above). The
   operator can never propose a move over 50 % in a day.
3. **For 6 hours** the value can be disputed: a verifier on a second host recomputes it from the same public sources
   and rejects it on-chain if it differs, or if a source published later contradicts it. NVDA's first proposal for
   2 December left out the $0.25 dividend going ex that day; it was rejected and the corrected value settled.
4. **Settlement**, by anyone once the window is over: the matched part of each side moves by its tier's multiple of
   the stock's move, and the crowded side pays the funding. A tier can lose at most what it holds. A filled exit is
   then withdrawn with `claim`, always to its owner.

## Read the pool from your own code

Tiers: `0` Long 2x, `1` Hedge, `2` Short 1x, `3` Short 2x; token amounts have 8 decimals; leverage and funding are in
basis points. The ABI is in [`evm/abi/SharePotPerp.json`](evm/abi/SharePotPerp.json).

```bash
POOL=0xa5f0CF6aDCE0d99AE716C108F5df2BFEB85f4e45   # the NVDA pool
RPC=https://sepolia.base.org
WALLET=0x96490AB6A9A20bc342D06157Fb25fb9C24d035c3   # one of our labelled demo bots, in the Hedge tier
SHARES=$(cast call $POOL "sharesOf(address,uint8)(uint256)" $WALLET 1 --rpc-url $RPC | awk '{print $1}')
cast call $POOL "sharesToTokens(uint8,uint256)(uint256)" 1 $SHARES --rpc-url $RPC   # its NVDAc in Hedge
cast call $POOL "effectiveLeverageBps(uint8)(int256)" 0 --rpc-url $RPC              # Long 2x now, matched part included
cast call $POOL "exposures()(uint256,uint256,uint256)" --rpc-url $RPC               # long, short, matched
cast call $POOL "vaults()(address[])" --rpc-url $RPC                                # the vaults this pool lists
```

## Run it

Foundry and Node 22. The scripts read our own servers' paths from an env file outside the repo; elsewhere, set
`SHAREPOT_OPS_DIR` to any folder, as below. Every key the local runs use is anvil's public test mnemonic.

```bash
(cd evm && forge install foundry-rs/forge-std --no-git && FOUNDRY_PROFILE=dev forge test)   # 191 tests, ~2 min (the default
#   profile, the optimised build that was deployed, runs the same tests in ~12 min)
(cd server && npm ci) && (cd web && npm ci)
(cd server && node --test evm/*.test.mjs evm-vault/*.test.mjs prices.test.mjs official-close.test.mjs \
  evidence-route.test.mjs vault-index.test.mjs verify-policy.test.mjs)   # job, site, keeper, prices (122 tests)
export SHAREPOT_OPS_DIR=$PWD
bash scripts/base-vault-e2e.sh      # offline: pools, vaults, the real job, verifier, keeper and site on anvil
bash scripts/perp-ledger-e2e.sh     # the My activity ledger against a real pool on anvil
bash scripts/base-replay-local.sh   # the demo replay pool's whole cycle on anvil
```

On a fresh clone (2026-12-10) the ledger run and the demo pool's run (28 checks) pass in under two minutes each. The
vault run takes about 8 minutes and passes all 80 of its checks.

`scripts/perp-e2e.sh` replays the real NVDA and TSLA closes of 2–5 November 2026, read live; it needs a source that
still confirms those days to the cent (an Alpaca paper data key in `ALPACA_ENV_FILE`), and without one it stops at once
and says so.

## Trust model, stated plainly

The **operator** key schedules the trading days (never more than 30 days ahead, at least 6 hours apart) and proposes
each value (never a move over 50 %); it can skip a day with no usable close, but only before the next day's close. The
**guardian** key, on another host, can only reject: a pool's proposal, or a vault's use of a settled close. The
**admin** key can do what the operator and the guardian do, pause new entries and exits (an entry can still be taken
back, a settled exit still withdrawn), change the fee and funding within hard caps (1 % each), set the user deadline
(up to an hour) and the list of vaults, change the treasury, the operator and the guardian, set the daily move cap (up
to 100 %), move a day's cutoff earlier, propose a value itself and settle it at once (the way out for a real day past
50 %). `setDisputeWindow` has no lower or upper bound. The same admin key runs the vaults' settings (keeper, desk,
limits) and can let a vault price at any settled close. The contracts are not upgradeable: a new version is a new
contract, which is why there are six retired pools.

The vault **keeper** and its **desk** can move a vault's money only between the vault's own USDC, its own stock tokens
and its position in its one tier: within 3 % of the last close, under a daily turnover cap, a pool entry at most once a
day, and every buy signed by both keys. Before any mainnet launch: the admin as a multisig with a timelock and a
bounded dispute window, stuck transactions replaced in the close job, the keeper's and the desk's keys held apart, and
the real token issuer's controls watched (Coinbase can pause the tokens or block addresses, these pools
included). The site does not let visitors that Cloudflare places in the United States transact; the contracts cannot
see where a wallet is. This is a testnet build: the tokens have no value.

The security reviews, what they found, what was fixed and what is still open: [SECURITY.md](SECURITY.md).

## License

MIT

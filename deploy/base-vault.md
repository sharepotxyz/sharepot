# SharePot vaults on Base Sepolia — deploy checklist (what the lead runs, in order)

Phase 2 of evm/VAULT-SPEC.md: three new version 2 pools (NVDA, TSLA, META: user lead 20 min, vault list), one stock
vault per pool, ONE stable vault for all three, the keeper + desk on Tokyo, the site's endpoints. The three live pools
(`0x8344…AC5F`, `0x859f…B287`, `0x326C…9a40`) become **retired**: the site offers their holders exit and withdrawal
only, the daily job and the Tokyo verifier keep settling them while they hold anything, the demo bots leave them.
Everything runs on the Tokyo host from the reviewed `main` checkout (`$OPS/repo`) unless it says VPS.
Host-specific values are placeholders, defined in the operator's environment, not in this repo (deploy/ops-env.md):
`$VPS` (the site host's ssh login), `$SSH_KEY` (root's ssh key for it), `$SECRETS` (the secrets folder), `$OPS` (the
operator folder), `$KEEPER_HOME` (the Base keeper user's home), `$NODE_DIR` (its node runtime) — `. /etc/sharepot/ops.env`,
then the one line of deploy/ops-env.md with `KEEPER_HOME=$SHAREPOT_BASE_KEEPER_HOME`. Keys are only ever named by
path; no command here prints one. `E=$SECRETS/evm`, `RPC=https://sepolia.base.org` (or the private one in
`$SECRETS/base-sepolia-rpc`: never echo it).

| Host | Runs | Keys |
|---|---|---|
| VPS (`$VPS`) | the site (pm2 `sharepot-base`), the perp daily job, the demo bots | perp operator, gas faucet, bots — **never** a vault key |
| Tokyo, user `vaultkeeper-base` | the Base vault keeper + its desk, every 2 min, from `$KEEPER_HOME/app` — its own user, home, keys, spool, lock and cgroup scope: the Solana keeper's `vaultkeeper` cannot read its keys, nor it the Solana ones (audit 2026-12-03 whitebox-app #1) | copies in `$KEEPER_HOME/keys/`: `base-vault-keeper.key`, `base-vault-desk.key`, `alpaca-data.env` (+ `base-sepolia-rpc` if a private RPC exists) |
| Tokyo, root | the cron wrapper `$OPS/base-vault-keeper-cron.sh` (runs the keeper as `vaultkeeper-base`, then restocks the desk, publishes, forwards alerts), the perp verifier, the dashboard | the platform seed (desk restocks), the pools' admin, guardian, deployer (as an encrypted keystore for forge), root's ssh key — never readable by `vaultkeeper-base` |

Who is who (read from the chain 2026-12-03): the pools' admin `0x22c7…F533` (`$E/perp-admin.key`), operator
`0xa6E9…Ecd7` (`$E/perp-operator.key`, VPS), the deployer `0x147F…B735` (`$E/deployer.env`: owner of the mock
NVDAc/TSLAc/METAc — anyone may mint them, 10,000 a call; the old pools' treasury). New: the vault keeper, the desk, the
platform seed (step 1). The mock USDC is deployed by DeployVaults (anyone may mint 1,000,000 a call): the pages mint it
from the visitor's wallet, no faucet.

## 0. Before

- [ ] `main` has this branch merged, the security review mark is current (`deploy-base.sh` refuses otherwise).
- [ ] Tests green: `node --test server/evm-vault/*.test.mjs server/vault-index.test.mjs server/solana-vault/wrapper.test.mjs server/solana-perp/site.test.mjs`,
      `(cd evm && forge test)`, `bash scripts/base-vault-e2e.sh` (anvil, ~5 min, 48 checks; results in `/tmp/bvault-e2e`).
- [ ] **Do not run `deploy-base.sh` between the merge and step 4's commit**: the merged `chains.json` already has the
      new pools as placeholders (`"pool": ""`) and the old ones retired, so the build refuses ("every deployed pool is
      retired and the new pools are placeholders") and nothing is restarted — the live site keeps running the old build.
- [ ] The deployer and the pools' admin have Base Sepolia ETH (the deploy ≈ 0.05 ETH; setup sends 0.13 ETH from the admin).
- [ ] No private key on any command line, ever (every local user can read `/proc/<pid>/cmdline`: audit 2026-12-03
      whitebox-app #2): forge gets the deployer as an encrypted keystore (step 2), every other script reads key FILES.

## 1. Keys (Tokyo; prints addresses only; they never leave this host)

```bash
cd $OPS/repo
node scripts/base-vault-init.mjs keys --keeper-key $E/base-vault-keeper.key --desk-key $E/base-vault-desk.key --seed-key $E/base-vault-seed.key
```

## 2. Contracts (forge; the deployer broadcasts, the pools' admin becomes the admin of everything)

The deployer's key reaches forge only as an encrypted keystore (Web3 secret storage v3) and a password file, both 600
under `$E`: their PATHS are on the command line, never the key.

```bash
cd $OPS/repo
node scripts/base-vault-init.mjs keystore --key $E/deployer.env --out $E/deployer.keystore.json --password-file $E/deployer.keystore.pass   # prints the address
cd evm
OPERATOR=$(cast call 0x834412789E5D585f4835670909f64Aaf6dacAC5F 'operator()(address)' --rpc-url "$RPC")
GUARDIAN=$(cast call 0x834412789E5D585f4835670909f64Aaf6dacAC5F 'guardian()(address)' --rpc-url "$RPC")
ADMIN=$(cast call 0x834412789E5D585f4835670909f64Aaf6dacAC5F 'admin()(address)' --rpc-url "$RPC")
KEEPER=<keeper address of step 1> DESK=<desk address of step 1> DEPLOYER=<the address the keystore step printed>
TREASURY=<the platform's fee account: the owner's wallet>   # the pools' fees are the platform's (2026-12-04)
OPERATOR=$OPERATOR GUARDIAN=$GUARDIAN ADMIN=$ADMIN KEEPER=$KEEPER DESK=$DESK TREASURY=$TREASURY forge script script/DeployVaults.s.sol --rpc-url "$RPC" --broadcast --slow \
  --keystore $E/deployer.keystore.json --password-file $E/deployer.keystore.pass --sender $DEPLOYER
```

It deploys the mock USDC, the linked library VaultPools, the stable vault (turnover 10,000 bps), per token a v2 pool
(long 2x, hedge, short 1x, short 2x; treasury = `TREASURY`, the platform's fee account; 10/10 bps; dispute 6 h; user lead 1,200 s; vaults
[stable, its stock vault]) and its stock vault (turnover 2,500), lists the pools in the stable vault, and has every
pool and every vault PROPOSE ADMIN (two steps: setup, step 4, accepts on each). GUARDIAN and ADMIN are required. The broadcast record is `evm/broadcast/DeployVaults.s.sol/84532/run-latest.json`.

## 3. Config (dry run first)

```bash
cd $OPS/repo
B=evm/broadcast/DeployVaults.s.sol/84532/run-latest.json
EVM_CHAIN=base-sepolia node scripts/base-vault-init.mjs config --broadcast $B --seed-key $E/base-vault-seed.key          # read it
EVM_CHAIN=base-sepolia node scripts/base-vault-init.mjs config --broadcast $B --seed-key $E/base-vault-seed.key --yes    # writes server/evm/chains.json
git diff server/evm/chains.json
```

It fills each new pool's `pool`, `deployBlock` and `stockVault` (matched by its stock token), `usdc`, `stableVault`,
`vaultsDeployBlock`, and adds the seed to `perpDemoWallets` (the pages label it as ours). The old pools keep
`retired: true` (already in the merged config).

## 4. Setup (dry run, `--yes`, then again: all "done")

```bash
S=(setup --admin-key $E/perp-admin.key --keeper-key $E/base-vault-keeper.key --desk-key $E/base-vault-desk.key --seed-key $E/base-vault-seed.key)
EVM_CHAIN=base-sepolia node scripts/base-vault-init.mjs "${S[@]}"
EVM_CHAIN=base-sepolia node scripts/base-vault-init.mjs "${S[@]}" --yes
EVM_CHAIN=base-sepolia node scripts/base-vault-init.mjs "${S[@]}"
```

Each step is read from the chain and skipped when done: the admin accepts each vault and each pool (both only propose
it); keeper and desk are the step-1 keys; turnover 10,000 (stable) / 2,500 (stock); the close guard's settings (a move
over 25 % held a day after its proposal unless acked; nothing priced under a 1 h dispute window or sooner than 1 h
after a proposal); each pool: user lead 1,200 s, vaults [stable, its stock vault],
the treasury = `--treasury` (the platform's fee account; the vaults are fee-free as listed vaults), listed in the stable vault; ETH for the keeper (0.05), the desk (0.05) and the seed (0.03)
from the admin key; the desk's 1,000,000 test USDC and 1,000 of each stock (public mints, sent by the seed key). Then
commit `server/evm/chains.json` on `main` (with the security review mark).

## 5. The site and the job (VPS) and the keeper's code (Tokyo)

`deploy-base.sh` (outside the repo) needs one addition, after its `verify-app` block: the keeper's reviewed copy in the
Base keeper user's home (root-owned, its own: the Solana keeper keeps its own copy), the Tokyo wrapper, and the demo bots' second
run moved out of the user lead (their `:47` run is in the 15:40–16:00 ET gap, where every request is refused):

```bash
if [ -d "$KEEPER_HOME/app" ]; then
  rsync -a --delete --exclude '*.test.mjs' server/ "$KEEPER_HOME/app/server/"
  mkdir -p "$KEEPER_HOME/app/evm" "$KEEPER_HOME/app/idl" && rsync -a --delete evm/abi/ "$KEEPER_HOME/app/evm/abi/" && rsync -a idl/sharepot_perp.json "$KEEPER_HOME/app/idl/"
  chown -R root:root "$KEEPER_HOME/app" && chmod -R u+rwX,go+rX,go-w "$KEEPER_HOME/app"
  install -m 0700 scripts/base-vault-keeper-cron.sh "$OPS/base-vault-keeper-cron.sh"
  install -m 0600 scripts/solana-vault-publish.py "$OPS/solana-vault-publish.py"           # now also --kind evm
  echo "Base vault keeper code on Tokyo updated to this version ($KEEPER_HOME/app)"
fi
# BLINE: '17,37 * * * * …perp-bot.mjs…' instead of '17,47' (and the same change in the sharepot crontab on the VPS)
```

Then `$OPS/deploy-base.sh`: the site restarts with the three new pools and the vaults (`/api/health`:
`pools` = the new ones, `retiredPools` = the old ones, `vaults`, `usdc`, `userLeadSecs: 1200`), the daily job (VPS,
unchanged cron line) schedules the new pools and keeps settling the old ones while they hold anything (once one holds
nothing it schedules no new day, settles the ~2 weeks already scheduled, then leaves it), the Tokyo verifier
(`verify-cron-perp.sh`, unchanged) checks the new pools' proposals with the same guardian key, and the demo bots
(chains.json) enter only the new pools and exit and withdraw what they hold in the old ones.

## 6. The platform's seed deposit (inside a member window, i.e. not 15:40–16:00 ET; dry run first)

```bash
EVM_CHAIN=base-sepolia node scripts/base-vault-init.mjs seed --seed-key $E/base-vault-seed.key
EVM_CHAIN=base-sepolia node scripts/base-vault-init.mjs seed --seed-key $E/base-vault-seed.key --yes
```

$1,000 of test USDC in the stable vault and in each stock vault, never withdrawn (a vault whose members all leave
keeps a NAV and a turnover cap; a fall before its exits fill is shared). Done where the seed already has shares or a
deposit waiting.

### 6a. More of the platform's money in one vault (`seed --top-up`; dry run first)

A vault fills the thin side with V* ≈ half the lead, capped by its room: a stock vault puts at most its stock half into
Long 2x (1x: its NAV ≈ 2 × what it fills), the stable vault its NAV less a 1 % reserve across all pools. The seed adds
to ONE vault per call — USDC, and into a stock vault its stock too (the half/half at once, no desk trade before the
next gap):

```bash
cd $OPS/repo
T=(seed --top-up --seed-key $E/base-vault-seed.key)
EVM_CHAIN=base-sepolia EVM_RPC_FILE=$SECRETS/base-sepolia-rpc node scripts/base-vault-init.mjs "${T[@]}" --vault NVDA --usdc 6250 --stock 45           # read it
EVM_CHAIN=base-sepolia EVM_RPC_FILE=$SECRETS/base-sepolia-rpc node scripts/base-vault-init.mjs "${T[@]}" --vault NVDA --usdc 6250 --stock 45 --yes
# the same for --vault TSLA, --vault META, --vault stable (USDC only)
```

It prints the close the deposit is priced at (before the user deadline, 15:40 New York: that day's close; in the gap:
the next one), the deadline, and the vault's NAV and room after that close. A second run before that close sends
nothing (the seed's deposit already waits for it); one while an earlier deposit is unpriced fails (PendingOtherDay).
The money is the keeper's to use from the gap after that close has settled (~6 h 40 min after the bell) and the
vault has priced it (its next run). Like the first seed, its shares are the platform's, labelled as ours on the pages.

## 6b. The old pools' treasury leaves them (after their users; dry run first)

The retired pools are settled while anyone but their old treasury holds more than dust (`PERP_RETIRED_DUST_RAW`); the
treasury (the deployer, `0x147F…B735`) holds their fee shares, and every user's exit fee adds to them, so it leaves
LAST: once the job's log says so ("only the old treasury's fee shares are left"; log only, once a day at the 00:00 UTC run, no Telegram), and while days
are still scheduled there (~2 weeks after the last user):

```bash
EVM_CHAIN=base-sepolia node scripts/base-vault-init.mjs retire-treasury --treasury-key $E/deployer.env          # read it
EVM_CHAIN=base-sepolia node scripts/base-vault-init.mjs retire-treasury --treasury-key $E/deployer.env --yes    # asks to exit every share
# after that close has settled (~7 h): withdraws the exits that filled
EVM_CHAIN=base-sepolia node scripts/base-vault-init.mjs retire-treasury --treasury-key $E/deployer.env --yes
```

## 6c. Whoever is left in a retired pool after its last day

Holders below the dust threshold (under 0.01 token, `PERP_RETIRED_DUST_RAW`) no longer keep a retired pool scheduled.
The job's log line "holders below the dust threshold are left" (log only, no Telegram) names their addresses (from
the site's event index on the VPS) and how many days are still scheduled: until the last one they exit as anyone does
(the site's exit button on the retired pool, or `requestRedeem`, then `claim` after the close). After the last day — or
when the old treasury's fee shares are the last thing in a pool with no day left (its log line says "the operator must
schedule one") — one run of the job on the VPS schedules ONE more day in that pool (the next session), and the next
runs propose and settle it as usual:

```bash
# on the VPS, as sharepot, the cron line's environment plus PERP_SCHEDULE_RETIRED (the pool's label, as in
# the log: "NVDA-old-8344"; comma-separated for several)
cd $S/apps/sharepot && PERP_SCHEDULE_RETIRED=NVDA-old-8344 ALPACA_ENV_FILE=$S/secrets/alpaca-data.env SECOND_SOURCE_GRACE_SECS=1800 \
  EVM_CHAIN=base-sepolia DATA_DIR=$S/data EVM_PROPOSER_KEY_FILE=$S/secrets/evm/perp-operator.key \
  flock -n $S/locks/perp-base-sepolia.lock node server/evm/perp.mjs
# the log: "PERP_SCHEDULE_RETIRED: one more day scheduled for what is left"; tell the holders (or run 6b) before its cutoff
```

## 7. The keeper on Tokyo (once; the order matters)

```bash
cd $OPS/repo
# its own user vaultkeeper-base, its home, its keys (prints paths and yes/no only). It must end with every "ok: … cannot
# read …": every path of the operator env's deny list (root's ssh key, Telegram, the seed, the pools' admin/guardian/
# operator, the deployer and every other key on the host), AND the Solana keeper's keys for vaultkeeper-base and the
# Base keys for vaultkeeper (neither keeper can read the other chain's keys)
bash scripts/base-vault-keeper-setup.sh
# its code: the rsync block of step 5 (or deploy-base.sh again now that $KEEPER_HOME/app exists)
# the site's data dir for the keeper's files exists (the site makes it at start: perp/base-sepolia/<stable vault>)
SV=$(node -e 'console.log(require("./server/evm/chains.json")["base-sepolia"].stableVault.toLowerCase())')
ssh -o BatchMode=yes -i "$SSH_KEY" "$VPS" "test -d ~/data/perp/base-sepolia/$SV && echo site data dir ok"
# a dry run as the keeper user: computes and prints the plan, sends and writes nothing
(cd "$KEEPER_HOME/app" && runuser -u vaultkeeper-base -- env -i HOME="$KEEPER_HOME" EVM_CHAIN=base-sepolia CLUSTER=base-sepolia DATA_DIR="$KEEPER_HOME/data" ALPACA_ENV_FILE="$KEEPER_HOME/keys/alpaca-data.env" "$NODE_DIR/bin/node" server/evm-vault/keeper.mjs plan | tail -5)
# one real run through the wrapper, then its log
"$OPS/base-vault-keeper-cron.sh"; tail -20 "$OPS/logs/vault-keeper-base-sepolia.log"
# the cron line (deploy/crontab-base-vault.txt, the operator folder filled in): back up first, match on the wrapper's full path only
crontab -l > /tmp/cron.bak && { crontab -l | grep -qF "$OPS/base-vault-keeper-cron.sh" || (crontab -l; echo "1-59/2 * * * * $OPS/base-vault-keeper-cron.sh") | crontab -; }
```

### 7b. The keeper's thresholds per network (server/evm-vault/network-settings.json)

The wrapper runs the keeper under `env -i` with its paths only, so a `VAULT_ENTER_BPS=…` in a crontab or a shell never
reaches it. A network's own thresholds live in `server/evm-vault/network-settings.json`, keyed by `EVM_CHAIN`, and
travel with the reviewed code: deploy-base.sh's rsync of `server/` into `$KEEPER_HOME/app` (root-owned,
read-only to `vaultkeeper-base`: the keeper cannot change its own thresholds). Order: environment > the network's
entry > config.mjs's defaults (20 % ahead for 3 closes in a row, out below 5 %: a network without an entry, mainnet's).
Base Sepolia since 2026-12-06: `VAULT_ENTER_BPS 300`, `VAULT_EXIT_BPS 100`, `VAULT_STREAK 1` — a vault fills the thin
side at the gap after the first settled close that shows its side 3 % ahead (and the final queue still does), and
leaves once that lead is below 1 %. Each run logs what is in force:
`settings: a vault enters once its side is 3% ahead for 1 close in a row and leaves below 1% (… from network-settings.json base-sepolia)`.
The streaks are kept with the threshold they were counted at: after a change, the next run counts each pool again from
its latest settled close (the log adds "counted again from this close at 3%"). Nothing else changes on the host: no
wrapper, setup or crontab edit. Check after the deploy:

```bash
(cd "$KEEPER_HOME/app" && runuser -u vaultkeeper-base -- env -i HOME="$KEEPER_HOME" EVM_CHAIN=base-sepolia CLUSTER=base-sepolia DATA_DIR="$KEEPER_HOME/data" ALPACA_ENV_FILE="$KEEPER_HOME/keys/alpaca-data.env" "$NODE_DIR/bin/node" server/evm-vault/keeper.mjs plan | grep -E 'settings:|enters only|ahead')
grep -E 'settings:|counted again' "$OPS/logs/vault-keeper-base-sepolia.log" | tail -5
```

The root crontab is watched by the host's crontab sentinel: one added line is taken into its baseline. The
Tokyo dashboard (`$OPS/dash/perp.py`) reads `/api/health`'s `vaultKeeper` on its own, as `sperp.py` does for
Solana: a stale or failing keeper, a missed gap, low or unknown ETH, an insolvent vault, the stable vault's sessions
blocked by a late pool or a stuck transaction turns red and goes to Telegram.

## 8. Check

- `curl -s https://base.sharepot.xyz/api/health` → `pools` (3, each with `stockVault`), `retiredPools` (3), `vaults`,
  `usdc`, `userLeadSecs: 1200`, `treasury` = the platform's fee account (`TREASURY`), `ok: true`, `vaultKeeper[*]`: `stale: false`,
  `ageSecs` < 180, `keeperEth`/`deskEth` > 0.005, `missed`/`sessionsBlocked` false, `insolvent` [], `stuckTx` 0
  (`ok` is false when any of those is wrong; `error` is a kind such as `rpc` or `keys`, the message is in the Tokyo log).
- `curl -s https://base.sharepot.xyz/api/vault-plan` is not `null` within 4 minutes: three pools, streaks, actions.
- Tokyo `$OPS/logs/vault-keeper-base-sepolia.log`: no `FAILED`; each run ends with `[vault publish] …:
  published …` and `[vault wrapper] keeper exit 0`; `[desk restock base-sepolia] desk stocked`.
- `ps -o user= -C node` while it runs shows `vaultkeeper-base` (the Solana keeper: `vaultkeeper`); `$KEEPER_HOME/keys/`
  has no `base-vault-seed.key`, the Solana keeper's (`$SHAREPOT_SOLANA_KEEPER_HOME/keys/`) no Base key.
- After the first close of the new pools (the evening after the deploy): the vaults' days priced (`/api/vault-events?v=stable`:
  `Closed`), the stock vaults half/half (`Traded`). Once a side is ahead by the network's threshold for its streak of
  settled closes (Base Sepolia: 3 % after one close, 7b; the defaults: 20 % for three) the vaults act in the gap
  (20 min before the bell): the log shows the decisions and `desk +x.xx%`; after the cutoff `vaultKeeper[*].lastGap.result`
  is `done` or `none` (`missed` also sends a Telegram).
- The old pools: `/api/days?pool=0x8344…` still answers; the job's log says `retired and empty …` once one holds nothing.
- A held close (the vaults' close guard: a move over 25 %, a rejection, a proposal younger than 1 h, a pool whose
  dispute window is below 1 h; evm/VAULT-SPEC.md §3b): the keeper's Telegram names the vault, the pool, the value and
  when it releases itself (a move: 24 h after the proposal — and the move's next close is not held again: the keeper
  keeps each vault's reference on the pool's newest close at least a day old, `syncGuard`; a young proposal is not
  alerted, it releases within the hour); a real move, at once:
  `EVM_CHAIN=base-sepolia node scripts/base-vault-init.mjs close ack <SYM> --vault stable|stock --admin-key $E/perp-admin.key --yes`,
  a wrong one: `close reject …` (the pool's guardian key may reject too). `/api/health` lists it under `heldCloses`.
  A pool's dispute window below 1 h never releases by itself (`heldCloses` reason `window`): its Telegram says so; the
  fix is the pool's `setDisputeWindow(3600)` (the pools' admin), and each close until then needs `close ack`. When it
  is over the keeper says so ("… is no longer held").
- A pool stuck for good: `removePool(pool)` on the stable vault (admin). From then on it counts zero in the vault's NAV;
  if it still holds the vault's assets, the deposits waiting at that moment are paid back when their session is
  priced and new deposits are refused until it is recovered (`RecoveryPending`; withdrawals work). The keeper recovers
  it by itself (asks its position at the removal out, claims the exits, the desk buys the stock back at a live price
  within the vault's bound) and says once when deposits reopen. (Were the stable vault the pool's treasury — the layout
  before 2026-12-04 — fee shares it got later would not be part of the recovery and reopen nothing; point the treasury
  elsewhere with `setTreasury`.) Drop it with `abandonPool(pool)` when done. The desk never buys the stock at a
  stale close: a removed pool chains.json no longer names (no live price), or a price outside the bound, is a daily
  Telegram and waits for the admin — list the pool again (as `retired`) or `abandonPool(pool)`, which writes off what
  is left and reopens deposits.
- A stuck transaction (the keeper's or the desk's): unmined 3 min → replaced at its nonce by a cancel, 30 % over the
  last one the node took and 25 % over the chain's fee, never above `VAULT_MAX_FEE_GWEI` (5) nor 10 % of the key's ETH
  (`VAULT_MAX_FEE_BALANCE_BPS`); at that cap it stops and the Telegram "a stuck transaction needs a human" gives the
  steps: ETH to the key (the cap follows its balance and the keeper tries again by itself), or by hand on Tokyo:
  `cd $OPS/repo && EVM_CHAIN=base-sepolia EVM_RPC_FILE=$SECRETS/base-sepolia-rpc node scripts/base-vault-init.mjs unstick --key $E/base-vault-keeper.key --nonce <n> --max-fee-gwei <g>`
  (prints what it would send; `--yes` sends). Nothing else is sent from that key until the nonce is used.
- Alerts (Tokyo `tg-notify.sh`, keys per kind): a run failing for 30 min, a failure inside a gap, a missed close, the
  keeper's or the desk's ETH below 0.005, an empty gap, a trade that did not fit the turnover cap (once per vault, pool
  and day), an exit claimed behind a vault's back, a transaction unmined for 3 min (replaced at its nonce by a cancel
  within the fee cap; at the cap "needs a human", above), the stable vault's sessions waiting on a late or held pool (the
  oldest 12 h past its close: nobody is refused — a request for an earlier session joins the latest open one and is
  priced at its later close; a close prices at most 32 sessions, the next run the rest — but members wait for their
  prices), the wrapper's own (the keeper
  killed by its timeout, an exit other than 0/1, or an exit 1 the keeper did not record: once per cause, the keeper's
  own failures are its own "failing for 30 min"), a held close (with the `close ack|reject` command; a pool's dispute
  window below 1 h with its fix), a removed pool being recovered (deposits refused), recovered (once), or its stock
  waiting for the admin, an insolvent vault (only the admin's `topUp` refills it; USDC sent any other way is ignored
  by its books), a failed copy to the site, the desk's top-ups at their daily cap or failing, bad settings. A held
  close, waiting sessions and a stuck transaction each get one "… is over" message when they clear (after a good run).
- The job (VPS): a retired pool left with only dust holders (named, once) or only the old treasury's fee shares, and
  whether a day must be scheduled for them (6c).

## Rollback

Vaults off without touching the chain: empty `usdc` and `stableVault` in `server/evm/chains.json`, deploy, remove the
keeper's line from Tokyo's root crontab (by its full path, `$OPS/base-vault-keeper-cron.sh`; back up first).
The new pools keep running as pools (the site shows them; their user lead stays: `setUserLead(0)` by the admin turns it
off). To bring the old pools back as live ones, remove their `retired` flags (and the new pools' entries) in the same
commit. Members' money stays in the vaults: withdrawals keep working on-chain; claims need USDC in the vault (a keeper
run, or the admin's `topUp`).

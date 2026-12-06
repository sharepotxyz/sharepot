# SharePot vaults on Solana devnet — deploy checklist (what the lead runs, in order)

Phase 2 (keeper, desk, site endpoints) on the devnet SPY pool `7EfW9acZvE9NQWLYop2dcgdDLxp8um7QdRPXuTd9Vc7A`.
Everything below runs on the Tokyo host from the reviewed `main` checkout (`/root/stocklana/repo`), unless it says VPS.
Keys are only ever named by path; no command here prints one. `D=/root/stocklana/secrets/devnet`,
`RPC=$(cat /root/stocklana/secrets/devnet-rpc)` (private: never echo it).

Where things run (since the pre-launch audit of 2026-12-02, 清單外 D: a compromise of the public web server must not
reach the keys that move vault money):

| Host | Runs | Keys |
|---|---|---|
| VPS (`sharepot@207.180.222.242`) | the site (pm2 `sharepot-solana-perp`), the perp daily job, the demo bots | faucet, perp operator, bots — **never** the vault keeper or desk |
| Tokyo, user `vaultkeeper` | the vault keeper + its desk, every 2 min, from the reviewed copy `/srv/vault-keeper/app` | copies in `/srv/vault-keeper/keys/` (600, its own): vault keeper, vault desk, the devnet RPC URL — nothing else (not the faucet) |
| Tokyo, root | the cron wrapper `/root/stocklana/solana-vault-keeper-cron.sh` (runs the keeper as `vaultkeeper`, then restocks the desk, publishes and forwards), the perp verifier | root's ssh key to the VPS, Telegram, the faucet (desk top-ups), guardian, deployer — never readable by `vaultkeeper` |

The keeper does not run as root (fix review FR-5: this host holds other projects' real-money keys): the root cron
wrapper starts it as the unprivileged `vaultkeeper` — with an empty environment down the whole command, without the
wrapper's lock fd, in a cgroup scope (`systemd-run --scope`: MemoryMax 768M, TasksMax 96, CPUQuota 100 %) under
`prlimit` (processes, files, file size, no core), its output cut at 2 MB a run — and kills whatever of that user is
still running afterwards (round 3: R3-2, R3-4, R3-7). The user is in `/etc/cron.deny` and `/etc/at.deny`. Then, as
root: it tops the desk up from the faucet key (`server/solana-vault/desk-restock.mjs`: below `DESK_MIN_*` to twice
that, at most `DESK_DAY_MAX_*` a day, from the chain alone: R3-5), validates the files the keeper wrote for the pools
in the reviewed config only (no links, owned by the keeper, one link, size limits, JSON of the right pool:
`scripts/solana-vault-publish.py`, R3-6), copies them into the site's data dir on the VPS (scp to temporary names +
one ssh rename, `/root/.ssh/sharepot_ops`, BatchMode, once per run) and forwards at most 3 of the keeper's alerts a
run and 10 an hour to Telegram (`/root/stocklana/tg-notify.sh`, as plain arguments, throttle keys chosen by root from
a fixed list of kinds, links defanged; what is held back is counted in one line: R3-3). A lock held for more than 3
runs alerts. The site serves the files as before. A failed copy alerts (once, every 6 h, and when it recovers); the vaults
keep running. The Tokyo dashboard (`/root/stocklana/dash/sperp.py`) watches `/api/health`'s `vaultKeeper` on its own:
a stale or failing keeper, a missed gap or a keeper low on SOL turns red and goes to Telegram (`dash_alert.py`).

Who is who on devnet (read from the chain 2026-12-02):

| Role | Key | Address |
|---|---|---|
| perp pool admin, perp program upgrade authority, **mock SPYx mint authority** | `secrets/devnet-deployer.json` | `AEVZKK…Pe66` |
| perp operator (daily job, VPS) | `$D/perp-operator.json` | `5DTFCK…TydC` |
| old perp treasury (holds the 200 SPYx hedge seed) | `$D/perp-treasury.json` | `Ak3jhQ…S9jN` |
| faucet (site + bots; holds ~97,700 SPYx; becomes the **mock USDC mint authority**) | `$D/faucet.json` | `3m8wzq…3CrY` |
| vault program id | `secrets/sharepot-vault-program.json` | `6ijx8w…MGd` |
| vault keeper (new, **Tokyo only**; a copy for `vaultkeeper`) | `$D/vault-keeper.json` | created in step 2 |
| vault desk (new, **Tokyo only**; a copy for `vaultkeeper`) | `$D/vault-desk.json` | created in step 2 |
| platform seed (new, Tokyo) | `$D/vault-seed.json` | created in step 2; its $1,000 in each vault is never withdrawn (step 4b) |

The desk is restocked from the faucet key by the root wrapper after every keeper run: USDC by minting (the faucet key
is the mock USDC's mint authority), SPYx by transfer (the faucet holds the supply; the SPYx mint authority is the
deployer = the pool admin, which must never be on the VPS). If the faucet's SPYx runs low it alerts ("the faucet
cannot stock the vault desk"); mint more to it from Tokyo with the deployer key. A trade larger than the desk holds
waits for the next run (raise `DESK_MIN_*` in the wrapper if vaults outgrow 100,000 USDC / 200 SPYx). The desk trades at the live price (Yahoo's last SPY trade,
read-only, ≤ 2 min old while the market is open), never beyond the program's ±3 % of the last close.

## 0. Before

- [ ] `main` has this branch merged, the security review mark is current (`deploy-solana-perp.sh` refuses otherwise).
- [ ] Tests green: `node --test server/solana-vault/strategy.test.mjs server/solana-vault/keeper.test.mjs server/solana-perp/site.test.mjs`,
      `scripts/test-vault-local.sh`, `scripts/test-perp-local.sh`, `scripts/solana-vault-e2e.sh`.
- [ ] The deployer has SOL: the vault program (~600 KB) costs ~4.2 SOL of rent, the perp extension ~0.1 SOL, the
      vault accounts and USDC mint < 0.1 SOL, the keeper's float 1 SOL. `solana balance -u devnet -k secrets/devnet-deployer.json`.

## 1. Programs (solana CLI, Tokyo)

```bash
cd /root/stocklana/repo && nice -n 10 anchor build -p sharepot_perp && nice -n 10 anchor build -p sharepot_vault
# the new perp .so (440,864 bytes) is larger than the deployed one (program data 427,856): extend first
solana program extend HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X 20000 -u "$RPC" -k secrets/devnet-deployer.json
solana program deploy target/deploy/sharepot_perp.so --program-id HyjRRsY22B6WBYqUH44ztH2J77E7kMNQ4A24rYcVzQ7X -u "$RPC" -k secrets/devnet-deployer.json
solana program deploy target/deploy/sharepot_vault.so --program-id secrets/sharepot-vault-program.json -u "$RPC" -k secrets/devnet-deployer.json
```

**From the perp upgrade until step 3's `migrate_pool`, the pool cannot be read by the program**: every request,
proposal and settlement fails (`AccountDidNotDeserialize`). Run step 3 straight after. The server code in this branch
reads both layouts (it pads a not-yet-migrated pool), so the site keeps showing the pool meanwhile.

## 2. Keeper and desk keys (Tokyo; prints addresses only; they never leave this host)

```bash
node scripts/solana-vault-init.mjs keys --keeper-key $D/vault-keeper.json --desk-key $D/vault-desk.json --seed-key $D/vault-seed.json
```

Put the printed seed address into `server/solana-perps.json` devnet `demoWallets` (with step 4's commit): the pages
label it as ours.

## 3. Setup (dry run first, then `--yes`)

`server/solana-perps.json` devnet already has `"vaultProgramId": "6ijx8wEhvUx9DymkaWMe77DH9o4UjDpeQD2RWymL9MGd"` and
`"usdcMint": ""` (empty = vaults off everywhere: keeper, site, bots).

```bash
cd /root/stocklana/repo
A=(setup --admin /root/stocklana/secrets/devnet-deployer.json --keeper-key $D/vault-keeper.json --desk-key $D/vault-desk.json --faucet-key $D/faucet.json)
SOLANA_PERP_NET=devnet CLUSTER_RPC="$RPC" node scripts/solana-vault-init.mjs "${A[@]}"          # read it
SOLANA_PERP_NET=devnet CLUSTER_RPC="$RPC" node scripts/solana-vault-init.mjs "${A[@]}" --yes    # do it
SOLANA_PERP_NET=devnet CLUSTER_RPC="$RPC" node scripts/solana-vault-init.mjs "${A[@]}"          # all "done"
```

Steps it takes, each checked and skipped when already done (header of the script): migrate_pool → vault program is
deployed → mock USDC (classic SPL, 6 decimals, mint authority = faucet key) → init_vault stable (hedge tier 2) and stock
(Long 2x tier 1), value scale 1e8 → perp `Vaults([stable Authority, stock Authority])` → perp `UserLead(1200)` →
perp `Treasury(--treasury)` (the platform's fee account, 2026-12-04; the vaults are fee-free as listed vaults) → `credit` both vault positions → desk funded (1,000,000 USDC minted, 1,000 SPYx from
the faucet) → keeper topped up to 1 SOL → the stable vault's `configure Turnover(10000)` (the stock vault keeps the program's 2500).

Optional, separate, off by default — the old treasury's 200 SPYx hedge seed (`Ak3j…`, now an ordinary position):
`node scripts/solana-vault-init.mjs retire-seed --treasury-key $D/perp-treasury.json [--yes]` requests its exit (run it
again after the close to withdraw). Fee-free only while `Ak3j…` is still the treasury, i.e. before `setup --yes`; after
that 0.1 % (to the treasury: the stable vault in the 12-03 layout, the platform since 2026-12-04). Today that seed is most of the short side (others' r ≈ −97 %): while it is there the
stock vault will enter Long 2x after three closes; once it is gone the pool's demo positions decide.

## 4. Config (commit on main)

Put the printed `usdcMint` into `server/solana-perps.json` devnet (`vaultProgramId` is there already) and commit.

## 4b. The platform's seed deposit (after step 4's config is deployed or at least committed; dry run first)

A vault whose members all leave has a last NAV of 0 (and the desk-trade cap with it), and a fall before its exits fill
is a shortfall nobody shares (fix review R-9). So the platform keeps $1,000 of test USDC in each vault, from the seed
key, never withdrawn. The faucet key mints it and gives the seed key its SOL; a vault where the seed already has shares
or a deposit waiting is reported as done.

```bash
S=(seed --seed-key $D/vault-seed.json --faucet-key $D/faucet.json --usdc 1000)
SOLANA_PERP_NET=devnet CLUSTER_RPC="$RPC" node scripts/solana-vault-init.mjs "${S[@]}"          # read it
SOLANA_PERP_NET=devnet CLUSTER_RPC="$RPC" node scripts/solana-vault-init.mjs "${S[@]}" --yes    # do it (inside a member window)
SOLANA_PERP_NET=devnet CLUSTER_RPC="$RPC" node scripts/solana-vault-init.mjs "${S[@]}"          # both "done" after the next close
```

## 5. The site on the VPS (sharepot@207.180.222.242) and the keeper's code on Tokyo

The VPS gets **no** vault key and **no** keeper cron line (if `~/secrets/devnet/vault-keeper.json` or
`vault-desk.json` were ever copied there, delete them and make new keys: step 2, then the vault's `configure`).
`deploy-solana-perp.sh` (outside the repo) needs one addition, next to its `verify-app` block: the keeper's reviewed
copy in the keeper user's home, root-owned (it can read its code, never change it; `/srv/vault-keeper/app` exists
once 5b's setup ran). `server/` brings its `node_modules`:

```bash
if [ -d /srv/vault-keeper/app ]; then
  rsync -a --delete --exclude '*.test.mjs' server/ /srv/vault-keeper/app/server/ && rsync -a idl/sharepot_perp.json idl/sharepot_vault.json /srv/vault-keeper/app/idl/
  chown -R root:root /srv/vault-keeper/app && chmod -R u+rwX,go+rX,go-w /srv/vault-keeper/app
  install -m 0700 scripts/solana-vault-keeper-cron.sh /root/stocklana/solana-vault-keeper-cron.sh && install -m 0600 scripts/solana-vault-publish.py /root/stocklana/solana-vault-publish.py
  echo "vault keeper code on Tokyo updated to this version (/srv/vault-keeper/app)"
fi
```

Then, as for every site change:

```bash
/root/stocklana/deploy-solana-perp.sh        # syncs the code, builds the site, restarts sharepot-solana-perp (pm2), refreshes the keeper's copy
```

The bots' crontab line needs nothing new (they read `usdcMint` from the config; `VAULT_P` defaults to 0.1).

## 5b. The keeper on Tokyo (once; the order matters)

```bash
cd /root/stocklana/repo
# the unprivileged user, its home, the node runtime in /opt/node22 and the copies of its keys (prints paths and
# yes/no checks only: it must end with "ok: vaultkeeper cannot read" for root's ssh key, Telegram, guardian, deployer)
bash scripts/solana-vault-keeper-setup.sh
# its code (the rsync block of step 5, or run deploy-solana-perp.sh again now that /srv/vault-keeper/app exists)
# ssh to the site works without a prompt (the copy uses BatchMode: an unknown host key fails, it is never accepted blindly)
ssh -o BatchMode=yes -i /root/.ssh/sharepot_ops sharepot@207.180.222.242 'test -d ~/data/perp/solana-devnet && echo site data dir ok'
# a dry run as the keeper user: computes and prints the plan, sends and writes nothing
(cd /srv/vault-keeper/app && runuser -u vaultkeeper -- env -i HOME=/srv/vault-keeper SOLANA_PERP_NET=devnet CLUSTER_RPC_FILE=/srv/vault-keeper/keys/devnet-rpc DATA_DIR=/srv/vault-keeper/data /opt/node22/bin/node server/solana-vault/keeper.mjs plan | tail -5)
# one real run by hand through the wrapper, then read its log
/root/stocklana/solana-vault-keeper-cron.sh; tail -20 /root/stocklana/logs/vault-keeper-solana-devnet.log
# the cron line (deploy/crontab-solana-vault.txt): back up first, match on the wrapper's full path only
crontab -l > /tmp/cron.bak && { crontab -l | grep -qF '/root/stocklana/solana-vault-keeper-cron.sh' || (crontab -l; grep -v '^#' /root/stocklana/repo/deploy/crontab-solana-vault.txt | grep -v '^\s*$') | crontab -; }
```

The root crontab is watched by the sentinel (`/root/ops/crontab/`): one added line is taken into its baseline.

## 6. Check

- `curl -s https://solana.sharepot.xyz/api/health` → `vaults` (2), `usdcMint`, `userLeadSecs: 1200`, `ok: true` and
  `vaultKeeper[0]`: `stale: false`, `ageSecs` < 180, `keeperSol` ≈ 1 (`ok` is false while the keeper is stale).
- within 2 minutes `curl -s https://solana.sharepot.xyz/api/vault-plan` is not `null`; `day`, `streak`, both actions.
- Tokyo `/root/stocklana/logs/vault-keeper-solana-devnet.log`: a few lines per run, no `FAILED`, each run ending with
  `[vault publish] <pool>: published …` and `[vault wrapper] keeper exit 0` (a `publish FAILED` means the copy to the
  site did not go through: check the ssh line of 5b; a `refused …` line means the keeper wrote something the wrapper
  would not pass on).
- `ps -o user= -C node` while it runs shows `vaultkeeper`, never root; `systemd-cgls` shows it in its own `run-*.scope`;
  `crontab -l -u vaultkeeper` is refused for the user itself; `/srv/vault-keeper/keys/` has no `faucet.json`.
- a faucet claim with `{"address": …, "token": "usdc"}` from the site gives test USDC.
- `https://solana.sharepot.xyz/vault` loads; after the first close `/api/vault-history?s=SPY` has a row per close, and
  `/api/vault-events?s=SPY&kind=0` the vaults' own events (the site indexes each vault account every 30 s).
- first gap (20 min before the next NYSE close): the log shows the decision (and `desk +x.xx%`, the live move it
  priced at); `final: true` in the plan after it; after the cutoff `vaultKeeper[0].lastGap.result` is `done` or `none`
  (`missed` also sends a Telegram).
- alerts the keeper sends (Tokyo's `tg-notify.sh`, keys per network): a run failing for 30 min (a run stopped at its
  100 s deadline counts), a failure inside the gap (at once), a missed close, the keeper below 0.1 SOL, an empty gap,
  a failed copy to the site, bad settings (it refuses to start), the faucet unable to stock the desk, the desk's
  top-ups at their daily cap or failing, the wrapper's lock stuck, the keeper leaving processes behind, a trade that did
  not fit the turnover cap (once per vault and perp day; the vault's `configure Turnover(bps)`, admin, 0–20000:
  setup sets the stable vault to 10000 so a full hedge entry or exit fits one gap, the stock vault keeps the
  program's 2500), and an insolvent vault. Insolvent: only the admin's `top_up` (vault program, from the
  admin's own USDC account, on Tokyo) refills it; USDC sent to the vault's account any other way is ignored by its
  books. The admin alone may `perp_cancel` a vault's entry (emergencies only; each cancel keeps the perp's entry fee).

## Rollback

Vaults off without touching the chain: empty `usdcMint` in `server/solana-perps.json`, deploy, remove the keeper's line
from Tokyo's root crontab (by its full path, `/root/stocklana/solana-vault-keeper-cron.sh`; back up first). The user
lead stays on the pool (perp `configure UserLead(0)` by the admin turns it off); members' money stays in the vaults
(withdrawals keep working on-chain; claims need a keeper or anyone selling through the desk — re-enable the keeper to
pay them).

## 2026-12-04: the fees are the platform's (perp program upgrade + treasury switch, in this order)

1. Upgrade the perp program in place (the listed Vaults become fee-free; `engine::is_exempt`), **outside** the 20-minute
   gap before a cutoff (a vault's second request of that day would be refused, `BucketMismatch`, until the cutoff).
2. `node scripts/solana-vault-init.mjs setup … --treasury <the platform's fee account>` (dry run first): step 7 checks
   that the stable vault's Authority is in the pool's Vaults, and in ONE transaction sweeps the fee shares waiting for
   the stable vault into its hedge position (its NAV counts them) and switches the treasury. Without the sweep the new
   treasury would take them and the stable vault's NAV would drop at its next close (fees review F1).
3. Deploy the site (the vault pages say the vaults are fee-free and the users' fees go to the platform).

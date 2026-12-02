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
| Tokyo (this host, root) | the vault keeper + its desk (`/root/stocklana/solana-vault-keeper-cron.sh`, every 2 min, from the reviewed copy `/root/stocklana/vault-app`), the perp verifier | vault keeper, vault desk, faucet (desk top-ups), guardian, deployer |

The keeper copies its public files (`vault-plan.json`, `vault-history.json`, `vault-status.json`) into the site's data
dir on the VPS after every run (scp to temporary names + one ssh rename, `/root/.ssh/sharepot_ops`, BatchMode); the
site serves them as before. A failed copy alerts; the vaults keep running.

Who is who on devnet (read from the chain 2026-12-02):

| Role | Key | Address |
|---|---|---|
| perp pool admin, perp program upgrade authority, **mock SPYx mint authority** | `secrets/devnet-deployer.json` | `AEVZKK…Pe66` |
| perp operator (daily job, VPS) | `$D/perp-operator.json` | `5DTFCK…TydC` |
| old perp treasury (holds the 200 SPYx hedge seed) | `$D/perp-treasury.json` | `Ak3jhQ…S9jN` |
| faucet (site + bots; holds ~97,700 SPYx; becomes the **mock USDC mint authority**) | `$D/faucet.json` | `3m8wzq…3CrY` |
| vault program id | `secrets/sharepot-vault-program.json` | `6ijx8w…MGd` |
| vault keeper (new, **Tokyo only**) | `$D/vault-keeper.json` | created in step 2 |
| vault desk (new, **Tokyo only**) | `$D/vault-desk.json` | created in step 2 |

The desk restocks itself from the faucet key (on Tokyo too): USDC by minting (the faucet key is the mock USDC's mint
authority), SPYx by transfer (the faucet holds the supply; the SPYx mint authority is the deployer = the pool admin,
which must never be on the VPS). If the faucet's SPYx runs low the keeper alerts ("the faucet cannot stock the vault
desk"); mint more to it from Tokyo with the deployer key. The desk trades at the live price (Yahoo's last SPY trade,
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
node scripts/solana-vault-init.mjs keys --keeper-key $D/vault-keeper.json --desk-key $D/vault-desk.json
```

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
perp `Treasury(stable Authority)` → `credit` both vault positions → desk funded (1,000,000 USDC minted, 1,000 SPYx from
the faucet) → keeper topped up to 1 SOL.

Optional, separate, off by default — the old treasury's 200 SPYx hedge seed (`Ak3j…`, now an ordinary position):
`node scripts/solana-vault-init.mjs retire-seed --treasury-key $D/perp-treasury.json [--yes]` requests its exit (run it
again after the close to withdraw). Fee-free only while `Ak3j…` is still the treasury, i.e. before `setup --yes`; after
that 0.1 % (to the stable vault). Today that seed is most of the short side (others' r ≈ −97 %): while it is there the
stock vault will enter Long 2x after three closes; once it is gone the pool's demo positions decide.

## 4. Config (commit on main)

Put the printed `usdcMint` into `server/solana-perps.json` devnet (`vaultProgramId` is there already) and commit.

## 5. The site on the VPS (sharepot@207.180.222.242) and the keeper's code on Tokyo

The VPS gets **no** vault key and **no** keeper cron line (if `~/secrets/devnet/vault-keeper.json` or
`vault-desk.json` were ever copied there, delete them and make new keys: step 2, then the vault's `configure`).
`deploy-solana-perp.sh` (outside the repo) needs one addition, next to its `verify-app` block: the keeper's reviewed
copy, which the Tokyo cron wrapper runs (never the working tree):

```bash
mkdir -p /root/stocklana/vault-app/idl /root/stocklana/vault-data
rsync -a --delete --exclude '*.test.mjs' server/ /root/stocklana/vault-app/server/ && rsync -a idl/sharepot_perp.json idl/sharepot_vault.json /root/stocklana/vault-app/idl/
echo "vault keeper code on Tokyo updated to this version (/root/stocklana/vault-app)"
```

Then, as for every site change:

```bash
/root/stocklana/deploy-solana-perp.sh        # syncs the code, builds the site, restarts sharepot-solana-perp (pm2), refreshes vault-app
```

The bots' crontab line needs nothing new (they read `usdcMint` from the config; `VAULT_P` defaults to 0.1).

## 5b. The keeper on Tokyo (root crontab, once)

```bash
cp /root/stocklana/repo/scripts/solana-vault-keeper-cron.sh /root/stocklana/solana-vault-keeper-cron.sh && chmod 755 /root/stocklana/solana-vault-keeper-cron.sh
# ssh to the site works without a prompt (the copy uses BatchMode: an unknown host key fails, it is never accepted blindly)
ssh -o BatchMode=yes -i /root/.ssh/sharepot_ops sharepot@207.180.222.242 'test -d ~/data/perp/solana-devnet && echo site data dir ok'
# a dry run from the reviewed copy: computes and prints the plan, sends and writes nothing, needs no key
(cd /root/stocklana/vault-app && SOLANA_PERP_NET=devnet CLUSTER_RPC="$RPC" DATA_DIR=/root/stocklana/vault-data PATH=/root/stocklana/tools/node22/bin:$PATH node server/solana-vault/keeper.mjs plan | tail -5)
# one real run by hand, then read its log
/root/stocklana/solana-vault-keeper-cron.sh; tail -20 /root/stocklana/logs/vault-keeper-solana-devnet.log
# the cron line (deploy/crontab-solana-vault.txt): back up first, match on the wrapper's full path only
crontab -l > /tmp/cron.bak && { crontab -l | grep -qF '/root/stocklana/solana-vault-keeper-cron.sh' || (crontab -l; grep -v '^#' /root/stocklana/repo/deploy/crontab-solana-vault.txt | grep -v '^\s*$') | crontab -; }
```

The root crontab is watched by the sentinel (`/root/ops/crontab/`): one added line is taken into its baseline.

## 6. Check

- `curl -s https://solana.sharepot.xyz/api/health` → `vaults` (2), `usdcMint`, `userLeadSecs: 1200`, `ok: true` and
  `vaultKeeper[0]`: `stale: false`, `ageSecs` < 180, `keeperSol` ≈ 1 (`ok` is false while the keeper is stale).
- within 2 minutes `curl -s https://solana.sharepot.xyz/api/vault-plan` is not `null`; `day`, `streak`, both actions.
- Tokyo `/root/stocklana/logs/vault-keeper-solana-devnet.log`: a few lines per run, no `FAILED` (a `publish FAILED`
  means the copy to the site did not go through: check the ssh line of 5b).
- a faucet claim with `{"address": …, "token": "usdc"}` from the site gives test USDC.
- `https://solana.sharepot.xyz/vault` loads; after the first close `/api/vault-history?s=SPY` has a row per close, and
  `/api/vault-events?s=SPY&kind=0` the vaults' own events (the site indexes each vault account every 30 s).
- first gap (20 min before the next NYSE close): the log shows the decision (and `desk +x.xx%`, the live move it
  priced at); `final: true` in the plan after it; after the cutoff `vaultKeeper[0].lastGap.result` is `done` or `none`
  (`missed` also sends a Telegram).
- alerts the keeper sends (Tokyo's `tg-notify.sh`, keys per network): a run failing for 30 min (a run stopped at its
  100 s deadline counts), a failure inside the gap (at once), a missed close, the keeper below 0.1 SOL, an empty gap,
  a failed copy to the site, bad settings (it refuses to start), the faucet unable to stock the desk, a trade that did
  not fit the day's turnover cap (once per vault and perp day; the vault's `configure Turnover(bps)`, admin, raises
  it, 0–20000, default 10000), and an insolvent vault. Insolvent: only the admin's `top_up` (vault program, from the
  admin's own USDC account, on Tokyo) refills it; USDC sent to the vault's account any other way is ignored by its
  books. The admin alone may `perp_cancel` a vault's entry (emergencies only; each cancel keeps the perp's entry fee).

## Rollback

Vaults off without touching the chain: empty `usdcMint` in `server/solana-perps.json`, deploy, remove the keeper's line
from Tokyo's root crontab (by its full path, `/root/stocklana/solana-vault-keeper-cron.sh`; back up first). The user
lead stays on the pool (perp `configure UserLead(0)` by the admin turns it off); members' money stays in the vaults
(withdrawals keep working on-chain; claims need a keeper or anyone selling through the desk — re-enable the keeper to
pay them).

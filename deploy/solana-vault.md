# SharePot vaults on Solana devnet — deploy checklist (what the lead runs, in order)

Phase 2 (keeper, desk, site endpoints) on the devnet SPY pool `7EfW9acZvE9NQWLYop2dcgdDLxp8um7QdRPXuTd9Vc7A`.
Everything below runs on the Tokyo host from the reviewed `main` checkout (`/root/stocklana/repo`), unless it says VPS.
Keys are only ever named by path; no command here prints one. `D=/root/stocklana/secrets/devnet`,
`RPC=$(cat /root/stocklana/secrets/devnet-rpc)` (private: never echo it).

Who is who on devnet (read from the chain 2026-12-02):

| Role | Key | Address |
|---|---|---|
| perp pool admin, perp program upgrade authority, **mock SPYx mint authority** | `secrets/devnet-deployer.json` | `AEVZKK…Pe66` |
| perp operator (daily job, VPS) | `$D/perp-operator.json` | `5DTFCK…TydC` |
| old perp treasury (holds the 200 SPYx hedge seed) | `$D/perp-treasury.json` | `Ak3jhQ…S9jN` |
| faucet (site + bots; holds ~97,700 SPYx; becomes the **mock USDC mint authority**) | `$D/faucet.json` | `3m8wzq…3CrY` |
| vault program id | `secrets/sharepot-vault-program.json` | `6ijx8w…MGd` |
| vault keeper (new, VPS) | `$D/vault-keeper.json` | created in step 2 |
| vault desk (new, VPS) | `$D/vault-desk.json` | created in step 2 |

The desk restocks itself from the faucet key: USDC by minting (the faucet key is the mock USDC's mint authority),
SPYx by transfer (the faucet holds the supply; the SPYx mint authority is the deployer = the pool admin, which must
never be on the VPS). If the faucet's SPYx ever runs low, mint more to it from Tokyo with the deployer key.

## 0. Before

- [ ] `main` has this branch merged, the security review mark is current (`deploy-solana-perp.sh` refuses otherwise).
- [ ] Tests green: `node --test server/solana-vault/strategy.test.mjs server/solana-perp/site.test.mjs`,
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

## 2. Keeper and desk keys (Tokyo; prints addresses only)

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

## 5. VPS (sharepot@207.180.222.242)

```bash
# keys, without showing them (same pattern as perp-operator in deploy-solana-perp.sh)
SSH="ssh -o BatchMode=yes -i /root/.ssh/sharepot_ops" H=sharepot@207.180.222.242
for k in vault-keeper vault-desk; do $SSH $H "test -s ~/secrets/devnet/$k.json" || $SSH $H "umask 077; cat > ~/secrets/devnet/$k.json" < $D/$k.json; done
/root/stocklana/deploy-solana-perp.sh        # syncs the code, builds the site, restarts sharepot-solana-perp (pm2)
# the keeper's cron line (deploy/crontab-solana-vault.txt), once:
$SSH $H 'crontab -l | grep -qF "node server/solana-vault/keeper.mjs" || { crontab -l > ~/crontab.bak.$(date +%Y%m%d-%H%M%S); (crontab -l; echo "# SharePot vaults keeper (deploy/crontab-solana-vault.txt)"; grep -v "^#" ~/apps/sharepot/deploy/crontab-solana-vault.txt | grep -v "^\s*$") | crontab -; }'
```

`deploy-solana-perp.sh` (outside the repo) does not know the two new keys or the keeper line yet: add the loop and the
crontab check above to it, next to its perp-operator and perp-crontab blocks, so a fresh VPS gets them too.
The bots' crontab line needs nothing new (they read `usdcMint` from the config; `VAULT_P` defaults to 0.1).

## 6. Check

- `curl -s https://solana.sharepot.xyz/api/health` → `vaults` (2), `usdcMint`, `userLeadSecs: 1200`.
- within 2 minutes `curl -s https://solana.sharepot.xyz/api/vault-plan` is not `null`; `day`, `streak`, both actions.
- VPS `~/logs/vault-keeper-solana-devnet.log`: one line per run, no `FAILED`.
- a faucet claim with `{"address": …, "token": "usdc"}` from the site gives test USDC.
- `https://solana.sharepot.xyz/vault` loads; after the first close `/api/vault-history?s=SPY` has a row per close, and
  `/api/vault-events?s=SPY&kind=0` the vaults' own events (the site indexes each vault account every 30 s).
- first gap (20 min before the next NYSE close): the log shows the decision; `final: true` in the plan after it.
- before going live on devnet you can dry-run the keeper by hand: `VAULT_KEEPER_KEY_FILE=… node server/solana-vault/keeper.mjs plan`
  (computes and prints the plan; sends and writes nothing).

## Rollback

Vaults off without touching the chain: empty `usdcMint` in `server/solana-perps.json`, deploy, remove the keeper's cron
line. The user lead stays on the pool (perp `configure UserLead(0)` by the admin turns it off); members' money stays in
the vaults (withdrawals keep working on-chain; claims need a keeper or anyone selling through the desk — re-enable the
keeper to pay them).

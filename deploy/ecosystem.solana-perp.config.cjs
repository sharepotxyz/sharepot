// pm2 process for SharePot Perp on Solana devnet: static pages from web/dist-solana-perp + the API (/api/health,
// /api/days, /api/evidence, /api/activity, /api/vault-plan, /api/faucet, /api/feedback) and the event index, on
// 127.0.0.1:5045 (Caddy fronts it as solana.sharepot.xyz, only for Cloudflare's edge). Runs as the `sharepot` unix user
// next to the others. /api/vault-plan, /api/vault-history and the keeper part of /api/health serve
// DATA_DIR/perp/solana-devnet/<pool>/vault-{plan,history,status}.json, which the vault keeper copies here from the
// Tokyo host after every run (a root cron job there, not on this host: the keeper and desk keys never live on the web
// server; deploy/crontab-solana-vault.txt, checklist deploy/solana-vault.md). This process only holds the faucet key.
// The faucet also mints test USDC ({"token": "usdc"}, FAUCET_USDC per claim) once server/solana-perps.json has
// `usdcMint`: the faucet key is that mint's authority.
//   pm2 start deploy/ecosystem.solana-perp.config.cjs && pm2 save
// Reads go to the hosts' private devnet RPC (the same file the crons use); the browser uses the public endpoint
// (server/solana-perps.json `rpc`). The faucet pays from the devnet faucet key the four-range site uses (it holds the
// mock SPYx supply and a little SOL).
const HOME = "/home/sharepot";
const fs = require("fs");
let RPC = ""; try { RPC = fs.readFileSync(`${HOME}/secrets/devnet/rpc-url`, "utf8").trim(); } catch {}
module.exports = {
  apps: [
    {
      name: "sharepot-solana-perp",
      cwd: `${HOME}/apps/sharepot`,
      script: "server/solana-perp/site.mjs",
      env: { SOLANA_PERP_NET: "devnet", ...(RPC ? { CLUSTER_RPC: RPC } : {}), STATIC_DIR: `${HOME}/apps/sharepot/web/dist-solana-perp`, DATA_DIR: `${HOME}/data`, PORT: "5045", FAUCET_KEYPAIR: `${HOME}/secrets/devnet/faucet.json`, FAUCET_USDC: "5000" },
      max_memory_restart: "200M",
      out_file: `${HOME}/logs/solana-perp-site.out.log`,
      error_file: `${HOME}/logs/solana-perp-site.err.log`,
    },
  ],
};

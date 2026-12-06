import { defineConfig, type Plugin } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import { resolve } from "path";
// SharePot Perp on Solana (solana.sharepot.xyz): the Base site's pages (perp.ts, perp-history.ts, perp-me.ts) built
// against Solana. Every import of perp-core / perp-shell / wallet-evm / perp-ext from those pages resolves to the Solana
// module with the same exports (sperp-core, sperp-shell, sperp-wallet, sperp-ext: the vaults, the user lead and the
// next close forecast); the faucet, docs and vaults pages have Solana entry points of their own. Built by
// scripts/build-solana-perp.sh into web/dist-solana-perp (VITE_SPERP_* from server/solana-perps.json).
const SWAP: Record<string, string> = { "./perp-core": "src/sperp-core.ts", "./perp-shell": "src/sperp-shell.ts", "./wallet-evm": "src/sperp-wallet.ts", "./perp-ext": "src/sperp-ext.ts" };
const swap: Plugin = {
  name: "sperp-swap",
  enforce: "pre",
  resolveId(source, importer) {
    if (!SWAP[source] || !importer || /[\\/]sperp-[^\\/]+\.ts$/.test(importer)) return null;
    return resolve(__dirname, SWAP[source]);
  },
};
export default defineConfig({
  plugins: [swap, nodePolyfills({ include: ["buffer", "process", "stream", "util"], globals: { Buffer: true, process: true } })],
  build: {
    target: "es2020", outDir: process.env.VITE_OUT_DIR || "dist-solana-perp", emptyOutDir: true,
    rollupOptions: { input: { sperp: resolve(__dirname, "sperp.html"), sperpHistory: resolve(__dirname, "sperp-history.html"), sperpMe: resolve(__dirname, "sperp-me.html"), sperpFaucet: resolve(__dirname, "sperp-faucet.html"), sperpDocs: resolve(__dirname, "sperp-docs.html"), sperpVault: resolve(__dirname, "sperp-vault.html") } },
  },
  define: { "process.env.ANCHOR_BROWSER": true },
});

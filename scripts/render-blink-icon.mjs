// Renders the Solana Action's image (web/public/blink-spy.png, 800 x 800: blink clients show it square) from the
// HTML below with a headless browser. Run by hand after changing the words; the PNG is committed.
//   node scripts/render-blink-icon.mjs [puppeteer module dir]
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const puppeteer = createRequire(process.argv[2] ? path.join(process.argv[2], "x.js") : (process.env.PUPPETEER_FROM || path.join(process.cwd(), "x.js")))("puppeteer");
const logo = fs.readFileSync(path.join(REPO, "web/public/favicon.svg"), "utf8");
const tiers = [["Long 3x", "#34c38f"], ["Long 2x", "#34c38f"], ["Hedge", "#ffd166"], ["Short 1x", "#f2545b"], ["Short 2x", "#f2545b"]];
const html = `<!doctype html><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0}body{width:800px;height:800px;font-family:"Noto Sans","DejaVu Sans",sans-serif;color:#f4f5fb;
background:radial-gradient(circle at 85% 10%,rgba(139,123,255,.45),transparent 45%),radial-gradient(circle at 10% 95%,rgba(52,195,143,.35),transparent 45%),linear-gradient(160deg,#0d1240,#150b33 60%,#0a1a2a)}
.wrap{position:absolute;inset:0;padding:56px 60px 48px;display:flex;flex-direction:column}
.brand{display:flex;align-items:center;gap:20px;font-size:44px;font-weight:700}.brand svg{width:84px;height:84px}
.brand b{background:linear-gradient(90deg,#8b7bff,#34c38f);-webkit-background-clip:text;color:transparent}
h1{margin-top:52px;font-size:72px;line-height:1.08;font-weight:800;letter-spacing:-1px}h1 span{color:#ffd166}
.sub{margin-top:22px;font-size:31px;color:#c9cbe6;line-height:1.3}
.tiers{margin-top:auto;display:flex;flex-wrap:wrap;gap:12px}.tiers div{font-size:27px;font-weight:700;padding:9px 20px;border-radius:999px;border:3px solid;background:rgba(255,255,255,.06)}
.foot{margin-top:28px;display:flex;justify-content:space-between;align-items:center;font-size:26px;color:#a9abc9}
.sol{display:flex;align-items:center;gap:12px;font-weight:700;color:#f4f5fb}.sol i{width:34px;height:26px;background:linear-gradient(135deg,#9945ff,#14f195);clip-path:polygon(15% 0,100% 0,85% 30%,0 30%,15% 35%,100% 35%,85% 65%,0 65%,15% 70%,100% 70%,85% 100%,0 100%)}
</style><div class="wrap">
<div class="brand">${logo}<span>SharePot <b>Perp</b></span></div>
<h1>Keep your SPYx.<br><span>Lock its value</span><br>or go up to 3x.</h1>
<div class="sub">Settled once a day at SPY's close,<br>paid in SPYx. No liquidations.</div>
<div class="tiers">${tiers.map(([t, c]) => `<div style="border-color:${c};color:${c}">${t}</div>`).join("")}</div>
<div class="foot"><span>solana.sharepot.xyz</span><span class="sol"><i></i>Solana devnet</span></div>
</div>`;
const browser = await puppeteer.launch({ headless: "new", args: ["--no-sandbox"] });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 800, height: 800 });
  await page.setContent(html, { waitUntil: "load" });
  const out = path.join(REPO, "web/public/blink-spy.png");
  await page.screenshot({ path: out, type: "png" });
  console.log(`wrote ${out} (${fs.statSync(out).size} bytes)`);
} finally { await browser.close(); }

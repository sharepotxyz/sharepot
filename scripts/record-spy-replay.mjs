// Records, once, the sessions a demo replay pool replays (server/solana-perp/replay.mjs on Solana, server/evm/replay.mjs
// on Base): a stock's last N daily bars from Yahoo's chart API (the same request server/prices.mjs yahooDaily makes for
// the real pool: the official close of each session, not dividend-adjusted, and each dividend on its ex-date), N + 1
// bars so the first replayed session has its previous close. Writes server/fixtures/<symbol>-replay.json (the sessions,
// where they came from, the sha256 of the raw response) and server/fixtures/<symbol>-replay.yahoo.json (the raw
// response, byte for byte, so anyone can re-derive them). Run by hand; the files are committed and never fetched again.
//   node scripts/record-spy-replay.mjs [--sessions 60] [--to YYYY-MM-DD]                SPY (the Solana demo pool)
//   node scripts/record-spy-replay.mjs --symbol NVDA --sessions 60 --to 2026-12-04       NVDA (the Base demo pool)
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { addDays, nyDate, sessions, yahooDaily } from "../server/prices.mjs";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : d; };
const N = Number(arg("sessions", 60));
const SYM = String(arg("symbol", "SPY")).toUpperCase(), low = SYM.toLowerCase();
if (!/^[A-Z]{1,6}$/.test(SYM)) throw new Error("--symbol: 1 to 6 capital letters");
// the last session whose close is final: before today's bell, yesterday's
const to = arg("to", nyDate(Math.floor(Date.now() / 1000) - 86_400));
const from = addDays(to, -Math.ceil(N * 1.6) - 10);
const cal = (await sessions(from, to)).map((s) => s.date);
const y = await yahooDaily(SYM, from, to);
const bars = y.bars.filter((b) => b.date <= to);
// every bar a session of the NYSE table, and every session of the table there: no gaps, no extra rows
const want = cal.slice(-(N + 1)), got = bars.slice(-(N + 1)).map((b) => b.date);
if (want.length !== N + 1 || JSON.stringify(want) !== JSON.stringify(got)) throw new Error(`Yahoo's bars do not match the NYSE sessions: ${JSON.stringify({ want: want.slice(-5), got: got.slice(-5) })}`);
if (bars.some((b) => b.split)) throw new Error("a split in the window: pick another one");
const use = bars.slice(-(N + 1));
const raw = Buffer.from(y.raw);
const doc = {
  what: `${SYM}'s ${N} NYSE sessions ${use[1].date} … ${use[N].date}, replayed in order by the demo pool "${SYM} replay (demo)": its day d replays session ((d - 1) mod ${N}) + 1. Each session's move is ${SYM}'s total return that day, (close + dividend going ex - previous close) / previous close, as the real pool computes it (server/total-return.mjs movePpmOf). sessions[0] is only the first session's previous close.`,
  symbol: SYM,
  source: { url: y.url, fetchedAt: new Date().toISOString(), raw: `server/fixtures/${low}-replay.yahoo.json`, rawSha256: crypto.createHash("sha256").update(raw).digest("hex"),
    fields: "chart.result[0].indicators.quote[0].close (the session's close, split-adjusted, not dividend-adjusted) and chart.result[0].events.dividends (amount on its ex-date, New York date)" },
  // to the 1/10,000 $ the arithmetic uses (Yahoo sends floats: 761.6900024414062 is 761.69)
  sessions: use.map((b) => ({ date: b.date, close: Math.round(b.close * 10_000) / 10_000, dividend: Math.round(b.dividend * 10_000) / 10_000 })),
};
fs.mkdirSync(path.join(REPO, "server/fixtures"), { recursive: true });
fs.writeFileSync(path.join(REPO, `server/fixtures/${low}-replay.yahoo.json`), raw);
fs.writeFileSync(path.join(REPO, `server/fixtures/${low}-replay.json`), JSON.stringify(doc, null, 1) + "\n");
console.log(`recorded ${SYM}: ${N} sessions ${use[1].date} … ${use[N].date}; dividends: ${JSON.stringify(doc.sessions.filter((s) => s.dividend))}`);

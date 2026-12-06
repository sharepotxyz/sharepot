// The demo replay pool ("SPY replay (demo)", chain.mjs REPLAY_POOLS): a second pool on the same program whose value
// moves, day after day, by SPY's REAL past total return, replayed in order from a file recorded once
// (server/fixtures/spy-replay.json, scripts/record-spy-replay.mjs: 60 sessions of Yahoo's daily bars, close and
// dividend, with the raw response beside it), and whose clock runs on demand: a day stays open (its cutoff `idleSecs`,
// 24 h, ahead) until a request lands in it; then the job moves its cutoff earlier, to `daySecs` (5 min) from then
// (reschedule: the pool's admin, which is the replay job's own key), so a visitor sees the close about 5 minutes after
// entering, can exit in the next day the same way and withdraw — about ten minutes in all — and a day nobody uses costs
// one Day account's rent a day instead of 288.
//   - Day d of the pool replays session ((d − 1) mod N) + 1 of the file (sessions[0] is only the first one's previous
//     close): its move is (close + dividend going ex − previous close) / previous close, the real pool's rule, with the
//     same integer arithmetic (total-return.mjs movePpmOf; one session: floor(last × (1e6 + ppm) / 1e6); days skipped
//     on-chain in between each add their own session, floor per step, gapStep). The first settlement is the replayed
//     session's close itself, as the real pool's first was.
//   - The clock (onDemandPlan): no open day → open one, its cutoff idleSecs ahead (within the day's SOL budget:
//     replayBudget); the open day holds a request and its cutoff is further than daySecs away → move it to now +
//     daySecs. The job settles each day after the pool's dispute window as on any pool.
//   - The evidence file of a day has the real pool's shape (sessions with the previous close, the close, the dividend
//     and the move; the site's history shows them and its Check re-hashes the file) plus `replay`: which session of
//     which file (its sha256), and that it is a replay.
// Not checked by the verifier on the other host (the dispute window is seconds long and the file is public: anyone can
// recompute a day from it); the pages say so. The operator steps are perp.mjs `replay`.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PPM, SCALE, gapStep, movePpmOf } from "../total-return.mjs";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const c4 = (x) => BigInt(Math.round(x * 10_000));

/** The recorded sessions: { file (as configured), sha256 (of its bytes), doc, sessions, n } — checked: dates
 *  increasing, closes > 0, dividends ≥ 0 and under 2 % of the close, at least two sessions. */
export function loadFixture(file) {
  const abs = path.isAbsolute(file) ? file : path.join(REPO, file);
  const bytes = fs.readFileSync(abs), doc = JSON.parse(bytes.toString("utf8")), s = doc?.sessions;
  if (!Array.isArray(s) || s.length < 2) throw new Error(`${file}: no sessions`);
  s.forEach((x, i) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(x?.date ?? "") || (i && x.date <= s[i - 1].date)) throw new Error(`${file}: session ${i} date ${x?.date} out of order`);
    if (!(x.close > 0) || !(x.dividend >= 0) || x.dividend > x.close * 0.02) throw new Error(`${file}: session ${i} (${x.date}) close ${x.close} dividend ${x.dividend}`);
  });
  return { file, sha256: crypto.createHash("sha256").update(bytes).digest("hex"), doc, sessions: s, n: s.length - 1 };
}

/** The session pool day `day` (1, 2, …) replays: its index in the file (1…N) and its numbers. */
export function replayed(fx, day) {
  const i = ((day - 1) % fx.n + fx.n) % fx.n + 1, s = fx.sessions[i], p = fx.sessions[i - 1];
  return { day, index: i, date: s.date, close: s.close, dividend: s.dividend, prevDate: p.date, prevClose: p.close, movePpm: Number(movePpmOf(p.close, s.close, s.dividend)) };
}

/** The value of pool day `day` chained from `lastValue` (the last settled value, 0n before the first) across `skipped`
 *  (the pool days skipped on-chain since that one, oldest first: each adds its own session). { value, steps }. */
export function replayValue(fx, lastValue, day, skipped = []) {
  const steps = [...skipped, day].map((d) => replayed(fx, d));
  if (lastValue === 0n) { const s = steps[steps.length - 1]; return { value: c4(s.close) * (SCALE / 10_000n), steps: [s], first: true }; }
  if (steps.length === 1) return { value: (lastValue * (PPM + BigInt(steps[0].movePpm))) / PPM, steps, first: false };
  return { value: steps.reduce((v, s) => gapStep(v, s), lastValue), steps, first: false };
}

/** The evidence file of a replayed day (the real pool's shape, value.mjs valueFor, plus `replay`). */
export function replayEvidence({ pool, fx, day, cutoff, lastValue, lastDay, r }) {
  const last = r.steps[r.steps.length - 1], gap = r.steps.length > 1;
  const ppm = "movePpm = floor((round((close + dividend) x 1e4) - round(prevClose x 1e4)) x 1e6 / round(prevClose x 1e4))";
  const session = { date: last.date, close: last.close, prevDate: last.prevDate, prevClose: last.prevClose, dividend: last.dividend, movePpm: r.first ? null : last.movePpm,
    official: { rule: "replay", agreed: true, close: last.close }, ...(gap ? { gapSteps: r.steps.map((s) => ({ date: s.date, prevClose: s.prevClose, close: s.close, dividend: s.dividend })) } : {}) };
  return {
    rule: "total-return", symbol: fx.doc.symbol ?? "SPY", token: pool.tokenSymbol, date: last.date, cutoff, from: r.first ? null : (lastDay ? replayed(fx, lastDay).date : null),
    lastValue: lastValue.toString(), value: r.value.toString(), close: last.close,
    formula: r.first ? "the first settlement: value = round(close x 1e4) x 1e4"
      : gap ? "days skipped since the last settled one: value = lastValue, then for each step of sessions[0].gapSteps in order value = floor(value x round((close + dividend) x 1e4) / round(prevClose x 1e4))"
        : `one session since the last settled one: value = floor(lastValue x (1e6 + movePpm) / 1e6), ${ppm}, with sessions[0].prevClose, close and dividend`,
    sessions: [session],
    dividends: r.steps.filter((s) => s.dividend > 0).map((s) => ({ date: s.date, source: "replay", amount: s.dividend, agreed: true, used: s.dividend })),
    replay: { pool: pool.name ?? pool.symbol, day, sessions: r.steps.map((s) => ({ day: s.day, index: s.index, date: s.date })), of: fx.n, file: fx.file, fileSha256: fx.sha256, recordedFrom: fx.doc.source?.url ?? null,
      note: "A demo pool: its days are minutes long and each one moves by SPY's real total return of a past session, replayed in order from the recorded file. Not today's market; not checked by a second host." },
    evidence: [{ source: `file:${fx.file}`, sha256: fx.sha256 }],
  };
}

/** Whether a day holds any request: an entry (either fee bucket) or an exit of the tier's current generation. */
export function hasRequests(day, st) {
  return day.batches.some((t) => t.some((b) => b.depIn > 0n)) || day.redQueued.some((q, i) => day.redGen[i] === st.tiers[i]?.gen && (q[0] > 0n || q[1] > 0n));
}

/** What the replay job does to the clock now (pure). `open`: the day whose window holds `now` (or null), `requests`:
 *  whether it holds any, `canOpen`: the day's budget allows a new Day account. Returns { open: cutoff } (a new idle
 *  day), { close: { day, cutoff } } (move the open day's cutoff earlier), { held: reason } or {}. A cutoff already
 *  within daySecs (+ `slack`) is left alone: the job only ever moves a cutoff earlier, never later. */
export function onDemandPlan({ now, open, requests, canOpen, daySecs, idleSecs, slack = 15 }) {
  if (!open) return canOpen ? { open: now + idleSecs } : { held: "the daily SOL budget is spent: no new day until tomorrow (UTC)" };
  if (requests && open.cutoff > now + daySecs + slack) return { close: { day: open.day, cutoff: now + daySecs } };
  return {};
}

/** The replay operator's spending today (UTC), from its balance: the first balance seen today, plus every top-up seen
 *  since (a balance higher than the last one), minus the balance now. State: `file` (the pool's data folder). Returns
 *  { spentSol, leftSol } against `dailySol`. */
export function replayBudget(file, lamports, dailySol, today = new Date().toISOString().slice(0, 10)) {
  let s = null; try { s = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  if (!s || s.date !== today) s = { date: today, start: lamports, last: lamports, alerted: false };
  if (lamports > s.last) s.start += lamports - s.last;   // a top-up is not negative spending
  s.last = lamports;
  const tmp = `${file}.tmp${process.pid}`; fs.writeFileSync(tmp, JSON.stringify(s)); fs.renameSync(tmp, file);
  const spentSol = (s.start - lamports) / 1e9;
  return { spentSol, leftSol: dailySol - spentSol, state: s, file };
}
/** Marks today's budget alert as sent (one Telegram a day). */
export function budgetAlerted(b) { b.state.alerted = true; const tmp = `${b.file}.tmp${process.pid}`; fs.writeFileSync(tmp, JSON.stringify(b.state)); fs.renameSync(tmp, b.file); }

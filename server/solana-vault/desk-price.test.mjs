// node --test server/solana-vault/desk-price.test.mjs — members who left wait on a desk sale and the desk has no
// confirmed price (two feeds, solana-perp/sources.mjs confirmedLive): one Telegram once that has lasted 2 h, counted
// from when the last session's SIP close became readable (fix review of 85bc5e8, item 7). Alerts go to a capture file
// through NOTIFY_EXEC; nothing reaches Telegram or any network.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sp-desk-noprice-"));
const capture = path.join(tmp, "alerts.txt"), notifyExec = path.join(tmp, "notify.sh");
fs.writeFileSync(notifyExec, `#!/bin/sh\nprintf '%s\\t%s\\n' "$1" "$3" >> "${capture}"\n`, { mode: 0o755 });
Object.assign(process.env, { NOTIFY_EXEC: notifyExec, NOTIFY_STATE: path.join(tmp, "notify-state.json"), TELEGRAM_CONFIG: "/nonexistent/telegram.json" });
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const { noPriceWatch, lastSipReadable, watchNoPrice, clearNoPrice, DESK_NO_PRICE_ALERT_SECS } = await import("./desk.mjs");
const { nyToUnix } = await import("../prices.mjs");
const { notifyFlush } = await import("../notify.mjs");
const alerts = () => (fs.existsSync(capture) ? fs.readFileSync(capture, "utf8").split("\n").filter(Boolean) : []);

const BELL = nyToUnix("2026-12-02", "16:00");

test("noPriceWatch: one alert after 2 h without a confirmed price, never before the SIP close is readable", () => {
  assert.equal(DESK_NO_PRICE_ALERT_SECS, 7200);
  // during the session (the last SIP close, the day before's, is long readable): 2 h from the first miss
  const t0 = nyToUnix("2026-12-02", "11:00"), y = nyToUnix("2026-12-01", "16:17");
  let w = noPriceWatch(null, { now: t0, readableFrom: y });
  assert.deepEqual(w, { state: { since: t0, alerted: false }, alert: false });
  assert.equal(noPriceWatch(w.state, { now: t0 + 7199, readableFrom: y }).alert, false);
  w = noPriceWatch(w.state, { now: t0 + 7200, readableFrom: y });
  assert.equal(w.alert, true);
  assert.equal(noPriceWatch(w.state, { now: t0 + 9000, readableFrom: y }).alert, false, "once");
  // after the bell: no price is expected until the SIP close is readable (bell + 17 min); 2 h count from there
  const after = BELL + 5 * 60, readable = BELL + 17 * 60;
  w = noPriceWatch(null, { now: after, readableFrom: readable });
  assert.equal(noPriceWatch(w.state, { now: readable + 7199, readableFrom: readable }).alert, false);
  assert.equal(noPriceWatch(w.state, { now: readable + 7200, readableFrom: readable }).alert, true);
});

test("lastSipReadable: the last session's bell + 15 min + 2 min", async () => {
  assert.equal(await lastSipReadable(nyToUnix("2026-12-02", "16:30")), BELL + 17 * 60);
  assert.equal(await lastSipReadable(nyToUnix("2026-12-02", "15:00")), nyToUnix("2026-12-01", "16:17"));
  assert.equal(await lastSipReadable(nyToUnix("2026-11-27", "14:00")), nyToUnix("2026-11-27", "13:17"), "a half day");
});

test("watchNoPrice: the state is kept per vault in the pool's file; one Telegram; a price back ends the stall", async () => {
  const file = path.join(tmp, "desk-noprice.json"), t0 = nyToUnix("2026-12-02", "11:00");
  const watch = (now) => watchNoPrice(file, "stock", { now, title: "Vaults test SPY: members who left wait on a desk sale with no confirmed price", owed: "$12.00", why: "no live price (no second live price: Alpaca unavailable (403))", key: "vault-desk-noprice-test" });
  assert.equal((await watch(t0)).alert, false);
  assert.equal((await watch(t0 + 3600)).alert, false);
  assert.equal((await watch(t0 + 7300)).alert, true);
  assert.equal((await watch(t0 + 7500)).alert, false);
  await notifyFlush();
  assert.equal(alerts().filter((l) => l.includes("vault-desk-noprice-test")).length, 1);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))), ["stock"]);
  clearNoPrice(file, "stock");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {});
  assert.equal((await watch(t0 + 20_000)).state.since, t0 + 20_000, "a new stall starts its own clock");
});

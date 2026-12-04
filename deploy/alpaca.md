# Alpaca as a price source — deploy notes (perp pools on both chains, their verifiers, the vault desk)

Branch `alpaca-prices`. Nothing here is deployed by the branch itself: the lead runs these steps, in this order.
No command below prints a key. The key is only ever named by path, copied through stdin, and checked by name and
length.

## What changes

* **The official close** of a perp pool's session (`server/prices.mjs` `officialClose`, used by
  `closeMove(…, { official: true })`): Yahoo's final daily close is official when **Alpaca's SIP daily bar** (raw, the
  consolidated tape) is on the same cent; Nasdaq's historical close is a third check when it has the day (present and
  on another cent → hold + alert). Alpaca is asked only from the bell + 15 min + 2 min (half days: 13:17 New York);
  the free plan refuses SIP data newer than 15 min. So a day can be proposed **30 min after the bell** (the job's
  `PERP_PROPOSE_DELAY_SECS`) instead of waiting ~4 h for Nasdaq.
* **When Alpaca cannot answer** (no key file, 403, unreachable, no bar for the day): the rule before Alpaca — Yahoo and
  Nasdaq on one cent, i.e. wait for Nasdaq. Yahoo and Alpaca on different cents: Nasdaq decides (on Yahoo's cent →
  the old rule stands; elsewhere → hold + alert). **Never weaker:** Yahoo alone is not a close any more, on either
  chain — on Base, "Yahoo + Chainlink within 1 %" after Nasdaq's 30-min grace used to pass; Chainlink is now a sanity
  check only (it can hold a day, never confirm one).
* **Dividends (both chains; Solana since 2026-12-04, when its value stopped being close × multiplier and took Base's
  total-return chain, server/total-return.mjs)** — `confirmDividends`, every day, "none"
  included. Yahoo posts an ex-dividend event only in its end-of-day rebuild (~5–6 h after the bell), so before that
  its "no dividend" says nothing. The other two sources: Alpaca's corporate actions (13 months back, so a payer always
  has entries) and Nasdaq's dividend history (both list declared dividends weeks ahead). Nasdaq keeps that history only
  for symbols it lists: for SPY (NYSE Arca) it answers "Dividend History for Non-Nasdaq symbols is not available", which
  is no answer, never a "none" (fix review 2026-12-04 H1; only its "never provided a dividend" wording — TSLA — is). So
  a SPY day's "none" is Alpaca's plus Yahoo's after its end-of-day update (bell + `YAHOO_REBUILD_SECS`, 7 h): the
  Solana pool proposes about 7 h after the bell and settles before the next open. NVDA, TSLA and META are unchanged.
  * Yahoo lists an amount: Alpaca on the same amount confirms it; otherwise Nasdaq decides (two of three, Yahoo one of
    them). Nobody else on Yahoo's amount: held for a human (alert, with the override command).
  * Yahoo lists none: if Alpaca or Nasdaq lists one (an Alpaca entry without a usable rate counts), the day waits for
    Yahoo's rebuild; still none after it (bell + `YAHOO_REBUILD_SECS`, 7 h): held for a human. If nobody lists one,
    "none" needs **two** sources saying so: Alpaca (entries, none that day), Nasdaq (history, none that day), Yahoo
    after its rebuild. An empty Alpaca answer is "no record", not "none" — except when Nasdaq has no dividend on record
    either (the stock pays none: TSLA, recorded 2026-12-03). Short of two, the day waits, never proposes on one source.
  * A human can settle a dispute: the admin's dividend override (below, "When a dividend is disputed").
* **The verifier** recomputes every run until the day settles, and **rejects** — even a proposal it matched before —
  when the sources now contradict it: Nasdaq's official close published on another cent, or Alpaca and Nasdaq both
  listing a dividend the value lacks or another amount (`server/perp-verify.mjs`, shared by both chains).
* **Base's "held" Telegram** waits for what the hold waits for: Nasdaq (Alpaca unavailable or on another cent) 5 h
  after the bell (`PERP_HOLD_ALERT_NASDAQ_SECS`), a dividend or Yahoo's blank rebuild 8 h
  (`PERP_HOLD_ALERT_DIVIDEND_SECS`), anything else 2 h (`PERP_HOLD_ALERT_SECS`); a hold flagged for a human at once.
  It names the deadline (the next day's cutoff) and, for a dividend dispute, the override command.
* **The vault desk's live price** (`server/solana-perp/sources.mjs` `confirmedLive`, the keeper's `liveOf`): market
  open — Yahoo's last regular trade and Alpaca's latest IEX trade, both ≤ 2 min old, within 0.2 %; market closed —
  Yahoo's final price and Alpaca's SIP close of that session (from 15 min after the bell), within 0.2 %. Otherwise no
  price, no trade, and the reason is in the vault plan (`desk no price: …`). When members who left are owed USDC that
  only a desk sale can raise and no confirmed price has come for 2 h (counted from when the last session's SIP close
  became readable), one Telegram ("members who left wait on a desk sale with no confirmed price";
  `server/solana-vault/desk.mjs` `watchNoPrice`, state in the pool's `desk-noprice.json`).
* **The key:** read only from the file `ALPACA_ENV_FILE` names, inside the process; only a **paper** key id (`PK…`) is
  taken — a live trading key (`AK…`, same variable names) is refused before any request, and the perp jobs and
  verifiers refuse to start with it. No message names the key file (the path goes to the process's own log only), and
  the evidence names Alpaca's reads `alpaca-sip` / `alpaca-corporate-actions` with the request's path, no URL.
  `PRICE_SOURCE=alpaca` (Alpaca as the primary, keys from the environment) is gone. The prediction-market resolvers
  (`server/resolve.mjs`, `server/evm/resolve.mjs`, the `verify-proposals.mjs`) keep their own rule, unchanged.
* The sites show the evidence's `crossCheck` as "Nasdaq"; a day confirmed by Alpaca before Nasdaq published shows
  Nasdaq as "none" there. Showing `sessions[].official` (and Base's `dividends`) is a web follow-up, not on this branch.

### The 2026-12-03 incident (Base NVDA day 10, 2026-12-02), for the record

The close was never wrong: Yahoo, Nasdaq's table and Alpaca's SIP bar all say 151.72. The two proposals differ only by
NVDA's $0.25 dividend going ex on 2026-12-02: 156.669509 × 151.72 / 156.67 = **151.71937919** (proposed ~21:30Z,
right after the 30-min propose delay) against 156.669509 × (151.72 + 0.25) / 156.67 = **151.96942373**. At 21:30Z
Yahoo's chart carried no dividend event for that day; `yahooDaily` turns a missing event into a dividend of 0, and
nothing checked the dividend (Nasdaq and Chainlink only ever see the close). The close itself passed on Yahoo alone +
Chainlink (20 bps) because Nasdaq's 30-min grace had run out. The Tokyo verifier read the same Yahoo response and
matched (last at 00:53Z). Yahoo blanked the bar during its rebuild (01:03–02:43Z) and brought it back with the
dividend; the verifier then recomputed 151.96942373 and rejected (02:43Z); the job re-proposed. The regression test
(`server/official-close.test.mjs`, first test) replays the recorded responses: the old code proposes exactly
15171937919, the new code holds until Yahoo's response has the dividend, then proposes 15196942373.

## Where the key lives

The owner's Alpaca **paper** account, market data only (live endpoints refuse it):
`/root/stocklana/secrets/alpaca-data.env` on Tokyo, 600, two lines `ALPACA_KEY_ID=` and `ALPACA_SECRET_KEY=`.

| Who reads it | Path (`ALPACA_ENV_FILE`) | How it gets there |
|---|---|---|
| Base perp job (VPS, user `sharepot`) | `/home/sharepot/secrets/alpaca-data.env` (600) | step 1 |
| Solana perp job (VPS, user `sharepot`) | same file | step 1 |
| Tokyo verifiers (root): `verify-cron-perp.sh`, `verify-cron-solana-perp.sh`; admin wrappers `perp-admin-propose.sh`, `solana-perp-admin-propose.sh` | `/root/stocklana/secrets/alpaca-data.env` (the original) | step 3 |
| Vault keeper (Tokyo, user `vaultkeeper`, empty environment) | `/srv/vault-keeper/keys/alpaca-data.env` (vaultkeeper 600) | step 4 (setup script) |

**Never** `/root/panel/.env`: that is another project's LIVE trading key. Do not copy it, do not point
`ALPACA_ENV_FILE` at it.

## Steps, in order

Do steps 1–4 first (with the code still old they change nothing: the old code never reads `ALPACA_ENV_FILE` unless
`PRICE_SOURCE=alpaca`), then step 5 in a quiet window, when no day is between its bell and its settlement: a day is
proposed 30 min after the bell and settles 6 h later, so between 23:00 and 15:30 New York (04:00–20:30Z in winter).
Paste the code blocks as they are: the heredoc terminators must start their line. Run each block as its own command
(a terminator line inside a longer paste ends the heredoc early, and the lines after it run as shell commands).

### 0. Check the source file (names and lengths only)

```bash
python3 -I -c "import sys;[print(l.split('=',1)[0],len(l.split('=',1)[1].strip())) for l in open(sys.argv[1]) if '=' in l]" /root/stocklana/secrets/alpaca-data.env
# expect: ALPACA_KEY_ID 26 / ALPACA_SECRET_KEY 44
```

### 1. VPS: copy the key (through stdin, never on a command line) and check it arrived whole

```bash
ssh -i /root/.ssh/sharepot_ops sharepot@207.180.222.242 'umask 077; mkdir -p ~/secrets && cat > ~/secrets/alpaca-data.env && chmod 600 ~/secrets/alpaca-data.env' < /root/stocklana/secrets/alpaca-data.env
sha256sum < /root/stocklana/secrets/alpaca-data.env | cut -c1-8
ssh -i /root/.ssh/sharepot_ops sharepot@207.180.222.242 'sha256sum < ~/secrets/alpaca-data.env | cut -c1-8; stat -c "%a %U" ~/secrets/alpaca-data.env'
# the two 8-character fingerprints must be equal; "600 sharepot"
```

### 2. VPS: the two perp job lines get `ALPACA_ENV_FILE`

sharepot's crontab; backup first. Each line is found by its full script path and must be the only one; the variable
goes right after `cd $S/apps/sharepot && `, so the substrings deploy-base.sh and deploy-solana-perp.sh look for stay
intact and they never add a second line. deploy/crontab-perp.txt and deploy/crontab-solana-perp.txt show the lines as
they should read afterwards.

```bash
ssh -i /root/.ssh/sharepot_ops sharepot@207.180.222.242 'bash -s' <<'REMOTE'
set -euo pipefail
command -v python3 >/dev/null
crontab -l > ~/crontab.bak.alpaca-$(date +%Y%m%d-%H%M%S)
f=$(mktemp); crontab -l > "$f"
python3 - "$f" <<'PY'
import sys
p = sys.argv[1]; t = open(p).read()
for marker in ("node server/evm/perp.mjs", "node server/solana-perp/perp.mjs"):
    lines = [l for l in t.splitlines() if marker in l and not l.lstrip().startswith("#")]
    assert len(lines) == 1, (marker, len(lines))
    old = lines[0]
    if "ALPACA_ENV_FILE=" in old: continue
    assert old.count("cd $S/apps/sharepot && ") == 1, marker
    t = t.replace(old, old.replace("cd $S/apps/sharepot && ", "cd $S/apps/sharepot && ALPACA_ENV_FILE=$S/secrets/alpaca-data.env ", 1))
open(p, "w").write(t)
PY
crontab "$f"; rm -f "$f"
crontab -l | grep -cF 'ALPACA_ENV_FILE=$S/secrets/alpaca-data.env'   # expect 2
REMOTE
```

### 3. Tokyo: the verifiers and the admin wrappers read the original file

One line after each wrapper's `SECOND_SOURCE_GRACE_SECS` export (backups first; `bash -n` after). No crontab line
changes on Tokyo: the cron lines call these wrappers.

```bash
cd /root/stocklana && for f in verify-cron-perp.sh verify-cron-solana-perp.sh perp-admin-propose.sh solana-perp-admin-propose.sh; do cp -p "$f" "$f.bak-alpaca"; done
python3 - <<'PY'
import re
LINE = "# Alpaca's paper data key (market data only): the official close asks its SIP daily bar (deploy/alpaca.md)\nexport ALPACA_ENV_FILE=/root/stocklana/secrets/alpaca-data.env\n"
for f in ["verify-cron-perp.sh", "verify-cron-solana-perp.sh", "perp-admin-propose.sh", "solana-perp-admin-propose.sh"]:
    p = "/root/stocklana/" + f; t = open(p).read()
    if "ALPACA_ENV_FILE=" in t: continue
    m = re.findall(r"^export SECOND_SOURCE_GRACE_SECS=.*\n", t, re.M)
    assert len(m) == 1, (f, len(m))
    t = t.replace(m[0], m[0] + LINE, 1)
    open(p, "w").write(t)
PY
for f in verify-cron-perp.sh verify-cron-solana-perp.sh perp-admin-propose.sh solana-perp-admin-propose.sh; do bash -n "$f" && grep -c '^export ALPACA_ENV_FILE=' "$f"; done
```

And the Base admin wrapper writes a dividend override where Tokyo's verifier reads it too (one line after its
`DATA_DIR` export; see "When a dividend is disputed" below):

```bash
cd /root/stocklana && python3 - <<'PY'
p = "/root/stocklana/perp-admin-propose.sh"; t = open(p).read()
old = "export DATA_DIR=/root/stocklana/perp-admin-data\n"
if "PERP_DIVIDEND_ALSO_DATA_DIRS" not in t:
    assert t.count(old) == 1
    t = t.replace(old, old + "# a dividend override (PERP_DIVIDEND + PERP_DIVIDEND_REASON) also goes to the verifier's data folder (deploy/alpaca.md)\nexport PERP_DIVIDEND_ALSO_DATA_DIRS=/root/stocklana/verify-data\n", 1)
    open(p, "w").write(t)
PY
bash -n perp-admin-propose.sh && grep -c '^export PERP_DIVIDEND_ALSO_DATA_DIRS=' perp-admin-propose.sh
```

### 4. Tokyo: the vault keeper's copy

Proposed change to `scripts/solana-vault-keeper-setup.sh` (not made on this branch):

```diff
@@ header comment
-#     keys/                     root:vaultkeeper 750   copies of the keeper and desk keys and the devnet RPC URL, each
+#     keys/                     root:vaultkeeper 750   copies of the keeper and desk keys, the devnet RPC URL and
+#                                                      Alpaca's paper data key (the desk's second live price), each
@@ after: copy "$RPC_SRC" devnet-rpc || ok=1
+# Alpaca's paper data key, market data only (deploy/alpaca.md); never the live trading key in /root/panel/.env
+copy /root/stocklana/secrets/alpaca-data.env alpaca-data.env || ok=1
@@ the "what the keeper user must not reach" list
-for f in /root/.ssh/sharepot_ops /root/secrets/telegram.json /root/stocklana/secrets/devnet/faucet.json /root/stocklana/secrets/devnet/perp-guardian.json /root/stocklana/secrets/devnet-deployer.json /root/stocklana/secrets/devnet/vault-keeper.json; do
+for f in /root/.ssh/sharepot_ops /root/secrets/telegram.json /root/stocklana/secrets/devnet/faucet.json /root/stocklana/secrets/devnet/perp-guardian.json /root/stocklana/secrets/devnet-deployer.json /root/stocklana/secrets/devnet/vault-keeper.json /root/stocklana/secrets/alpaca-data.env /root/panel/.env; do
```

and to `scripts/solana-vault-keeper-cron.sh` (the keeper's `env -i` list), which is then copied to `/root/stocklana/`
as deploy/solana-vault.md says:

```diff
-  VAULT_KEEPER_KEY_FILE="$H/keys/vault-keeper.json" VAULT_DESK_KEY_FILE="$H/keys/vault-desk.json"
+  VAULT_KEEPER_KEY_FILE="$H/keys/vault-keeper.json" VAULT_DESK_KEY_FILE="$H/keys/vault-desk.json" ALPACA_ENV_FILE="$H/keys/alpaca-data.env"
```

Not added to the wrapper's "refuse" loop on purpose: without the key the keeper still runs (closes, payouts, plans);
only desk trades stop, with "no second live price: Alpaca unavailable (no Alpaca key …)" in the plan. Then, as root:
`bash scripts/solana-vault-keeper-setup.sh` → expect `key copy: /srv/vault-keeper/keys/alpaca-data.env (copied)` and
`ok: vaultkeeper cannot read /root/panel/.env`.

### 5. Merge `alpaca-prices` into `main` and deploy the code (in the quiet window)

`deploy-base.sh`, then `deploy-solana-perp.sh`. Each syncs the VPS app and refreshes Tokyo's `verify-app` within
seconds; the Solana one also refreshes `/srv/vault-keeper/app`. The job and its verifier thus switch rules together.
(A verifier on new code without the key only waits for Nasdaq: slower, never a reject of a right value. A Solana
verifier on old code would not confirm a 21:30Z proposal until Nasdaq publishes — which is why both go together.)
`server/fixtures/` (test data, ~35 KB) is synced along with `server/`; harmless.

### 6. Check, the first evening after

* VPS `~/logs/perp-base-sepolia.log` and `~/logs/perp-solana-devnet.log`: `day N (date) proposed …` about 30 min
  after the bell (21:30Z in winter, 20:30Z in summer, 18:30Z on a winter half day), not ~01:00Z.
* The evidence: `curl -s https://base.sharepot.xyz/api/evidence/NVDA/<day> | python3 -c "import json,sys;d=json.load(sys.stdin);print(d['sessions'][-1]['official'], d.get('dividends'))"`
  → `rule: yahoo+alpaca-sip`, `agreed: true`, Alpaca's close on Yahoo's cent.
* Tokyo `/root/stocklana/logs/verify-cron-perp.log` and `verify-cron-solana-perp.log`: `verified` a few minutes after
  each proposal.
* **Must pass:** vault keeper log `/root/stocklana/logs/vault-keeper-solana-devnet.log` shows `desk +x.xx%` in the gap
  lines of the first session after the deploy. `desk … no price: … no Alpaca key …` means step 4 was missed: without
  the key the desk never trades (members who left and are owed a sale alert after 2 h).
* A line saying `Alpaca unavailable (no Alpaca key …)`: the key is not where that process looks (steps 1–4); the
  process's own log has one `[prices] Alpaca key: <path>: <code>` line saying which file it tried.
* A run that stops at once with `refusing to start: no Alpaca key: the key file's ALPACA_KEY_ID is not a paper key id`:
  `ALPACA_ENV_FILE` names a key that is not the paper data key (a live trading key?). Fix the path; nothing was sent.
* The same-day SIP daily bar (bell + 17 min) has not been watched live before this deploy. If Alpaca's bar is not
  final that early, the cent check holds the day ("Yahoo … and Alpaca SIP … are not on one cent … waiting for
  Nasdaq"); it never proposes on it. Tell the developer if that line shows up.

## When a dividend is disputed: the override (Base; Solana since 2026-12-04)

The "held" Telegram says so ("only a human can decide this day's dividend") and gives the command. Check the right
amount at the issuer (its dividend announcement: amount and ex-date), then on Tokyo:

```bash
PERP_DIVIDEND=0.25 PERP_DIVIDEND_REASON="NVDA declared \$0.25 on 2026-11-17, ex 2026-12-02 (investor.nvidia.com)" /root/stocklana/perp-admin-propose.sh NVDA 10
```

It recomputes the day with that dividend (the close still needs its two sources), refuses if the move is past the
daily cap (the override never lifts it) or if the day's move does not span that date, writes the amount, the reason
and the time into `dividends.json` in its own data folder and in Tokyo's verifier's (`PERP_DIVIDEND_ALSO_DATA_DIRS`,
step 3), proposes with the admin key, and puts the evidence file (`dividends: [{ source: "human", amount, reason }]`)
on the site. The verifier then recomputes the same value; the dispute window and the settle run as on any day.
`PERP_DIVIDEND=0` records "no dividend". A skip does not help a dividend dispute: the next day's move spans the day
and asks for the same dividend. The wrapper runs from `/root/stocklana/repo`, so this needs the merged code.

Solana, the same with its wrapper (it runs the reviewed copy in `/root/stocklana/verify-app`):

```bash
PERP_DIVIDEND=1.95 PERP_DIVIDEND_REASON="SPY declared \$1.95, ex 2026-12-18 (ssga.com)" /root/stocklana/solana-perp-admin-propose.sh SPY 15
```

`solana-perp-admin-propose.sh` needs one line for Tokyo's verifier to see the override (not in the repo; add it after
its `export DATA_DIR=` line): `export PERP_DIVIDEND_ALSO_DATA_DIRS=/root/stocklana/verify-data`. Without it the
verifier recomputes without the human's amount, cannot match, and rejects the proposal in its window's last hour.

### 7. Rollback

Redeploy the previous `main` (`deploy-base.sh`, `deploy-solana-perp.sh`). The `ALPACA_ENV_FILE` lines can stay
(unused by the old code) or be restored from the backups (`~/crontab.bak.alpaca-*` on the VPS, `*.bak-alpaca` on
Tokyo).

## Tests

With Node 22 (the system `/usr/bin/node` is 18 and cannot load `solana-perp/chain.mjs`'s JSON import):

```bash
PATH=/root/stocklana/tools/node22/bin:$PATH node --test server/official-close.test.mjs server/solana-perp/value.test.mjs server/solana-perp/sources.test.mjs server/solana-vault/desk-price.test.mjs
```

Recorded responses in `server/fixtures/prices/`, no network. Proposed for `/root/stocklana/security-check.sh`'s server
test list (not changed by this branch; it already puts Node 22 first in PATH): those four files.

#!/usr/bin/env python3
"""Run by root (scripts/solana-vault-keeper-cron.sh), after the vault keeper ran as the unprivileged `vaultkeeper`
user: takes what the keeper wrote, checks it, and acts on it with root's means, so the keeper itself never holds the
ssh key to the web server or the Telegram config (audit 2026-12-02 fix review FR-5, round 3 R3-3 / R3-6).

  1. its public files, <home>/data/perp/solana-<net>/<pool>/vault-{plan,history,status}.json, for the pools of this
     network in the root-owned config (--config: the reviewed app copy's server/solana-perps.json; never a pool the
     keeper names): opened without following links (any path component), regular files owned by the keeper's data dir
     owner with one link, size-limited, parsed as JSON objects whose `pool` is the directory's name; the good ones are
     copied to a root-only staging dir (other pools' staging is deleted) and sent to the site's data dir in one scp
     (temporary names) and one ssh rename per pool, short timeouts, once per run. A failure alerts when it starts,
     every 6 h and when it recovers.
  2. its alerts, <home>/spool/alerts.jsonl (notify.mjs NOTIFY_SPOOL): at most 3 a run and 10 an hour; the throttle key
     is chosen here, `vaultkeeper:<chain>-<symbol>-<category>` from a fixed list of categories (anything else is
     "other"), so the keeper cannot slip past the notifier's 30-minute throttle by varying keys; the title must be the
     keeper's own prefix, links in the text are defanged, control characters removed, lengths cut; handed to the
     host's notifier as separate arguments (never a shell). What is held back is counted in one summary line. The
     spool is emptied.

Nothing here prints a key or the RPC URL. Exit 0 always (a publishing problem alerts; it never fails the cron run).
Usage: python3 -I solana-vault-publish.py --home H --net devnet --out DIR --config FILE --site user@host --key FILE
       --notify FILE [--site-dir data] [--scp scp] [--ssh ssh] [--timeout 10]   (--notify: the host's notifier)

The Base keeper (scripts/base-vault-keeper-cron.sh, server/evm-vault; its own user and home) is published by the same
code with `--kind evm --net base-sepolia --chain base-sepolia --config <app>/server/evm/chains.json`:
its files are one set for the chain, in a directory named by the chain's stable vault (chains.json `stableVault`; the
only directory taken), and each file must name that vault (`stable`: the address, or an object whose `vault` is it).
"""
import argparse, json, os, re, stat, subprocess, sys, time

FILES = {"vault-plan.json": 512 * 1024, "vault-history.json": 4 * 1024 * 1024, "vault-status.json": 64 * 1024}
B58 = re.compile(r"^[1-9A-HJ-NP-Za-km-z]{32,44}$")
HEX = re.compile(r"^0x[0-9a-f]{40}$")
CTRL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
SPOOL_MAX, ALERTS_PER_RUN, ALERTS_PER_HOUR = 256 * 1024, 3, 10
# the keeper's own alert kinds (server/solana-vault: notify keys `<net>:vault-<category>-<chain>-…`)
CATEGORIES = ["deadline-gap", "deadline", "desk-faucet", "desk-noprice", "failing", "gapfail", "gaprun", "insolvent", "keeper-sol", "keeper-eth",
              "missed", "nogap", "push-ok", "push", "sessions", "startup", "stray", "stuck", "turnover"]


def log(*a):
    print(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "[vault publish]", *a, flush=True)


def opendir(path_parts, root_fd=None):
    """Opens a directory path component by component, never following a link. Returns an fd."""
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY) if root_fd is None else os.dup(root_fd)
    try:
        for part in path_parts:
            if part in ("", ".", ".."):
                raise OSError(f"bad path component {part!r}")
            nfd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = nfd
        return fd
    except BaseException:
        os.close(fd)
        raise


def read_regular(dir_fd, name, limit, owner, write=False):
    """The bytes of a regular file `name` in `dir_fd` — not a link, one link only, owned by `owner` (None: any), at
    most `limit`+1 bytes read — and its fd when `write`; (None, None) when it does not exist."""
    try:
        fd = os.open(name, (os.O_RDWR if write else os.O_RDONLY) | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    except FileNotFoundError:
        return None, None
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or (owner is not None and st.st_uid != owner):
        os.close(fd)
        raise OSError(f"{name} is not a plain file of the keeper's")
    data = os.read(fd, limit + 1)
    if not write:
        os.close(fd)
        fd = None
    return data, fd


def owner_of(obj, kind):
    """The pool (Solana) or the stable vault (EVM, lower-case) a keeper file says it is for."""
    if kind != "evm":
        return obj.get("pool")
    v = obj.get("stable")
    if isinstance(v, dict):
        v = v.get("vault")
    return v.lower() if isinstance(v, str) else None


def valid(name, data, pool, kind="solana"):
    if data is None:
        return None
    if len(data) > FILES[name]:
        return f"{name}: larger than {FILES[name]} bytes"
    try:
        obj = json.loads(data.decode("utf-8"))
    except Exception:
        return f"{name}: not JSON"
    if not isinstance(obj, dict) or owner_of(obj, kind) != pool:
        return f"{name}: not this pool's"
    if name == "vault-history.json" and not isinstance(obj.get("closes"), list):
        return f"{name}: no closes"
    if name in ("vault-plan.json", "vault-status.json") and not isinstance(obj.get("at"), int):
        return f"{name}: no time"
    return None


def notify(cmd, title, body, key):
    try:
        subprocess.run([cmd, title, body, key], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20, check=False)
    except Exception as e:
        log("notifier failed:", type(e).__name__)


def last_line(b):
    lines = (b or b"").decode(errors="replace").strip().splitlines()
    return CTRL.sub(" ", lines[-1])[:200] if lines else ""


def write_atomic(dir_path, name, data):
    tmp = os.path.join(dir_path, f".{name}.tmp{os.getpid()}")
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, os.path.join(dir_path, name))


def load_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return default


def pools_of(config, net, kind="solana"):
    """{pool address: symbol} of this network from the root-owned config (a link or a file root does not own: none).
    EVM: {stable vault address (lower-case): "VAULTS"} and the live pools' symbols (for the alerts' categories)."""
    fd = os.open(config, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022:
            raise OSError("the config is not a root-owned file only root can write")
        cfg = json.loads(os.read(fd, 1024 * 1024).decode("utf-8")).get(net) or {}
    finally:
        os.close(fd)
    if kind == "evm":
        sv = cfg.get("stableVault")
        syms = [p.get("symbol") for p in cfg.get("perps") or [] if isinstance(p.get("symbol"), str) and re.fullmatch(r"[A-Z]{1,6}", p["symbol"]) and p.get("retired") is not True]
        return ({sv.lower(): "VAULTS"} if isinstance(sv, str) and HEX.fullmatch(sv.lower()) else {}), sorted(set(syms))
    out = {}
    for p in cfg.get("pools") or []:
        addr, sym = p.get("pool"), p.get("symbol")
        if isinstance(addr, str) and B58.fullmatch(addr) and isinstance(sym, str) and re.fullmatch(r"[A-Z]{1,6}", sym):
            out[addr] = sym
    return out, sorted(set(out.values()))


def main():
    ap = argparse.ArgumentParser()
    for k in ("--home", "--net", "--out", "--config", "--site", "--key"):
        ap.add_argument(k, required=True)
    ap.add_argument("--site-dir", default="data")
    ap.add_argument("--scp", default="scp")
    ap.add_argument("--ssh", default="ssh")
    ap.add_argument("--notify", default="")   # the host's notifier (the wrappers pass it); none: bad arguments
    ap.add_argument("--timeout", type=int, default=10)
    ap.add_argument("--kind", default="solana", choices=["solana", "evm"])
    ap.add_argument("--chain", default=None)
    ap.add_argument("--spool", default="alerts.jsonl")
    a = ap.parse_args()
    if not re.fullmatch(r"[a-z][a-z0-9-]*", a.net) or not re.fullmatch(r"[a-z_][a-z0-9_-]*@[A-Za-z0-9.-]+", a.site) or not re.fullmatch(r"[A-Za-z0-9._/-]+", a.site_dir) or ".." in a.site_dir.split("/") \
            or not re.fullmatch(r"alerts[a-z0-9-]*\.jsonl", a.spool) or (a.chain is not None and not re.fullmatch(r"[a-z][a-z0-9-]*", a.chain)) or not a.notify:
        log("bad arguments")
        return 0
    chain = a.chain or f"solana-{a.net}"
    addr_re = HEX if a.kind == "evm" else B58
    label = f"SharePot [{a.net}] · Vaults {chain}"
    os.makedirs(a.out, mode=0o700, exist_ok=True)
    home_parts = [p for p in os.path.abspath(a.home).split("/") if p]
    try:
        pools, symbols = pools_of(a.config, a.net, a.kind)
    except Exception as e:
        log("config refused:", e)
        pools, symbols = {}, []
    try:
        owner = os.stat(os.path.join(a.home, "data"), follow_symlinks=False).st_uid   # the keeper user (setup made it so)
    except OSError:
        owner = -1

    # ---------------------------------------------------------------- 1. the public files
    staged = {}
    try:
        net_fd = opendir(home_parts + ["data", "perp", chain])
    except FileNotFoundError:
        net_fd = None
    except OSError as e:
        log("data dir refused:", e)
        net_fd = None
    if net_fd is not None:
        try:
            names = set(os.listdir(net_fd))
            for pool in sorted(pools):
                if pool not in names:
                    continue
                try:
                    pfd = opendir([pool], net_fd)
                except OSError as e:
                    log(f"{pool}: refused ({e})")
                    continue
                try:
                    for name, limit in FILES.items():
                        try:
                            data, _ = read_regular(pfd, name, limit, owner)
                        except OSError as e:
                            log(f"{pool}/{name}: refused ({e})")
                            continue
                        bad = valid(name, data, pool, a.kind)
                        if bad:
                            log(f"{pool}: refused {bad}")
                            continue
                        if data is not None:
                            d = os.path.join(a.out, pool)
                            os.makedirs(d, mode=0o700, exist_ok=True)
                            write_atomic(d, name, data)
                            staged.setdefault(pool, []).append(name)
                finally:
                    os.close(pfd)
            others = [n for n in names if n not in pools]
            if others:
                log(f"ignored {len(others)} director{'y' if len(others) == 1 else 'ies'} that are not this network's pools")
        finally:
            os.close(net_fd)
    for d in os.listdir(a.out):   # staging only for the configured pools
        if addr_re.fullmatch(d) and d not in pools:
            for f in os.listdir(os.path.join(a.out, d)):
                os.unlink(os.path.join(a.out, d, f))
            os.rmdir(os.path.join(a.out, d))

    state_f = os.path.join(a.out, ".push-state.json")
    state = load_json(state_f, {})
    state = {k: v for k, v in state.items() if k in pools}
    ssh_opts = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o", "ServerAliveInterval=5", "-i", a.key]
    for pool, names in staged.items():
        remote = f"{a.site_dir}/perp/{chain}/{pool}"
        parts = []
        for n in names:
            src = os.path.join(a.out, pool, n)
            part = os.path.join(a.out, pool, f"{n}.part")
            with open(src, "rb") as fi, open(part, "wb") as fo:
                fo.write(fi.read())
            parts.append(part)
        err = None
        try:
            r = subprocess.run([a.scp, "-q", *ssh_opts, *parts, f"{a.site}:{remote}/"], stdin=subprocess.DEVNULL, capture_output=True, timeout=a.timeout)
            if r.returncode != 0:
                err = f"scp failed ({r.returncode}): {last_line(r.stderr)}"
            else:
                cmd = " && ".join(f"mv -f '{remote}/{n}.part' '{remote}/{n}'" for n in names)
                r = subprocess.run([a.ssh, *ssh_opts, a.site, cmd], stdin=subprocess.DEVNULL, capture_output=True, timeout=a.timeout)
                if r.returncode != 0:
                    err = f"ssh failed ({r.returncode}): {last_line(r.stderr)}"
        except subprocess.TimeoutExpired as e:
            err = f"{os.path.basename(str(e.cmd[0]))} timed out after {a.timeout} s"
        now = int(time.time())
        st = state.setdefault(pool, {})
        sym = pools[pool]
        tag = "" if a.kind == "evm" else f" {sym}"   # EVM: one set of files for the chain
        if err:
            log(f"{pool}: publish FAILED: {str(err)[:200]}")
            if not st.get("failingSince"):
                st["failingSince"] = now
            if now - st.get("alertedAt", 0) >= 6 * 3600:
                st["alertedAt"] = now
                notify(a.notify, f"{label}{tag}: the keeper's files do not reach the site", f"{str(err)[:300]}\nFailing since {time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime(st['failingSince']))}. The site's plan goes stale after 15 min and /api/health reports the keeper as stale; the vaults keep running. Check ssh from Tokyo to {a.site}.", f"vaultkeeper:push-{chain}-{sym}")
        else:
            log(f"{pool}: published {', '.join(names)}")
            if st.get("failingSince"):
                notify(a.notify, f"{label}{tag}: the keeper's files reach the site again", f"After failing since {time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime(st['failingSince']))}.", f"vaultkeeper:push-ok-{chain}-{sym}")
            state[pool] = {}
    write_atomic(a.out, ".push-state.json", json.dumps(state).encode())

    # ---------------------------------------------------------------- 2. the alerts
    try:
        sfd = opendir(home_parts + ["spool"])
    except OSError as e:
        log("spool dir refused:", e)
        return 0
    try:
        try:
            data, wfd = read_regular(sfd, a.spool, SPOOL_MAX, owner, write=True)
        except OSError as e:
            log("spool refused:", e)
            return 0
        if data is None:
            return 0
        os.ftruncate(wfd, 0)
        os.close(wfd)
    finally:
        os.close(sfd)
    now = int(time.time())
    astate_f = os.path.join(a.out, ".alert-state.json")
    sent_at = [t for t in load_json(astate_f, {}).get("sent", []) if isinstance(t, int) and now - t < 3600]
    syms = sorted(symbols, key=len, reverse=True)
    prefix = f"SharePot [{a.net}] · Vaults {chain}"
    sent = held = dropped = 0
    for line in data[:SPOOL_MAX].decode("utf-8", errors="replace").splitlines():
        try:
            x = json.loads(line)
            title, body, key = x["title"], x["body"], x["key"]
            if not all(isinstance(v, str) for v in (title, body, key)):
                raise ValueError
        except Exception:
            dropped += 1
            continue
        if sent >= ALERTS_PER_RUN or len(sent_at) >= ALERTS_PER_HOUR:
            held += 1
            continue
        title = CTRL.sub(" ", title)[:200]
        if not title.startswith(prefix):
            title = f"{prefix}: [unrecognised keeper alert] {title[len(f'SharePot [{a.net}] · '):] if title.startswith(f'SharePot [{a.net}] · ') else title}"[:200]
        body = re.sub(r"(?i)\b(https?)://", r"\1[:]//", CTRL.sub(" ", body.replace("\r", "")))[:1000]
        k = key.split(":", 1)[-1]
        cat = next((c for c in CATEGORIES if k.startswith(f"vault-{c}-")), "other")
        sym = next((s for s in syms if re.search(rf"\b{s}\b", title)), "all")
        notify(a.notify, title, body, f"vaultkeeper:{chain}-{sym}-{cat}")
        sent += 1
        sent_at.append(now)
    write_atomic(a.out, ".alert-state.json", json.dumps({"sent": sent_at}).encode())
    if held or dropped:
        notify(a.notify, f"{label}: keeper alerts held back", f"{held} alert(s) over the limit ({ALERTS_PER_RUN} a run, {ALERTS_PER_HOUR} an hour) and {dropped} malformed line(s) were not forwarded; the keeper's log on Tokyo has them all.", f"vaultkeeper:{chain}-held")
    log(f"forwarded {sent} alert(s){f', held back {held}' if held else ''}{f', dropped {dropped}' if dropped else ''}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        log("FAILED:", type(e).__name__, str(e)[:200])
        sys.exit(0)

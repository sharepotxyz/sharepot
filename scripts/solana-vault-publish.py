#!/usr/bin/env python3
"""Run by root (scripts/solana-vault-keeper-cron.sh), after the vault keeper ran as the unprivileged `vaultkeeper`
user: takes what the keeper wrote, checks it, and acts on it with root's means, so the keeper itself never holds the
ssh key to the web server or the Telegram config (audit 2026-12-02 fix review FR-5).

  1. its public files, <home>/data/perp/solana-<net>/<pool>/vault-{plan,history,status}.json: opened without
     following links (any path component), regular files only, size-limited, parsed as JSON objects whose `pool` is
     the directory's name; the good ones are copied to a root-only staging dir and sent to the site's data dir in one
     scp (temporary names) and one ssh rename per pool, with short timeouts, once per run. A failure alerts when it
     starts, every 6 h and when it recovers.
  2. its alerts, <home>/spool/alerts.jsonl (notify.mjs NOTIFY_SPOOL): at most 20 a run, each field length-limited and
     stripped of control characters, the key prefixed with `vaultkeeper:`, handed to the host's notifier as separate
     arguments (never through a shell); the spool is emptied.

Nothing here prints a key or the RPC URL. Exit 0 always (a publishing problem alerts; it never fails the cron run).
Usage: python3 -I solana-vault-publish.py --home H --net devnet --out DIR --site user@host --key FILE [--site-dir data]
       [--scp scp] [--ssh ssh] [--notify /root/stocklana/tg-notify.sh] [--timeout 10]
"""
import argparse, json, os, re, stat, subprocess, sys, time

FILES = {"vault-plan.json": 512 * 1024, "vault-history.json": 4 * 1024 * 1024, "vault-status.json": 64 * 1024}
B58 = re.compile(r"^[1-9A-HJ-NP-Za-km-z]{32,44}$")
CTRL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
SPOOL_MAX, ALERTS_MAX = 256 * 1024, 20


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


def read_regular(dir_fd, name, limit, write=False):
    """The bytes of a regular file `name` in `dir_fd` (not a link, at most `limit` bytes), or None."""
    try:
        fd = os.open(name, (os.O_RDWR if write else os.O_RDONLY) | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    except FileNotFoundError:
        return None, None
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        os.close(fd)
        raise OSError(f"{name} is not a regular file")
    data = os.read(fd, limit + 1)
    if not write:
        os.close(fd)
        fd = None
    return data, fd


def valid(name, data, pool):
    if data is None:
        return None
    if len(data) > FILES[name]:
        return f"{name}: larger than {FILES[name]} bytes"
    try:
        obj = json.loads(data.decode("utf-8"))
    except Exception:
        return f"{name}: not JSON"
    if not isinstance(obj, dict) or obj.get("pool") != pool:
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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--home", required=True)
    ap.add_argument("--net", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--site", required=True)
    ap.add_argument("--key", required=True)
    ap.add_argument("--site-dir", default="data")
    ap.add_argument("--scp", default="scp")
    ap.add_argument("--ssh", default="ssh")
    ap.add_argument("--notify", default="/root/stocklana/tg-notify.sh")
    ap.add_argument("--timeout", type=int, default=10)
    a = ap.parse_args()
    if not re.fullmatch(r"[a-z]+", a.net) or not re.fullmatch(r"[a-z_][a-z0-9_-]*@[A-Za-z0-9.-]+", a.site) or not re.fullmatch(r"[A-Za-z0-9._/-]+", a.site_dir) or ".." in a.site_dir.split("/"):
        log("bad arguments")
        return 0
    chain = f"solana-{a.net}"
    label = f"SharePot [{a.net}] · Vaults {chain}"
    os.makedirs(a.out, mode=0o700, exist_ok=True)
    home_parts = [p for p in os.path.abspath(a.home).split("/") if p]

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
            for pool in sorted(os.listdir(net_fd)):
                if not B58.fullmatch(pool):
                    continue
                try:
                    pfd = opendir([pool], net_fd)
                except OSError as e:
                    log(f"{pool}: refused ({e})")
                    continue
                try:
                    for name, limit in FILES.items():
                        try:
                            data, _ = read_regular(pfd, name, limit)
                        except OSError as e:
                            log(f"{pool}/{name}: refused ({e})")
                            continue
                        bad = valid(name, data, pool)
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
        finally:
            os.close(net_fd)

    state_f = os.path.join(a.out, ".push-state.json")
    try:
        with open(state_f) as f:
            state = json.load(f)
    except Exception:
        state = {}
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
        if err:
            log(f"{pool}: publish FAILED: {str(err)[:200]}")
            if not st.get("failingSince"):
                st["failingSince"] = now
            if now - st.get("alertedAt", 0) >= 6 * 3600:
                st["alertedAt"] = now
                notify(a.notify, f"{label}: the keeper's files do not reach the site", f"{str(err)[:300]}\nFailing since {time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime(st['failingSince']))}. The site's plan goes stale after 15 min and /api/health reports the keeper as stale; the vaults keep running. Check ssh from Tokyo to {a.site}.", f"vaultkeeper:push-{chain}-{pool}")
        else:
            log(f"{pool}: published {', '.join(names)}")
            if st.get("failingSince"):
                notify(a.notify, f"{label}: the keeper's files reach the site again", f"After failing since {time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime(st['failingSince']))}.", f"vaultkeeper:push-ok-{chain}-{pool}")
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
            data, wfd = read_regular(sfd, "alerts.jsonl", SPOOL_MAX, write=True)
        except OSError as e:
            log("spool refused:", e)
            return 0
        if data is None:
            return 0
        os.ftruncate(wfd, 0)
        os.close(wfd)
    finally:
        os.close(sfd)
    sent = dropped = 0
    for line in data[:SPOOL_MAX].decode("utf-8", errors="replace").splitlines():
        try:
            x = json.loads(line)
            title, body, key = x["title"], x["body"], x["key"]
            if not all(isinstance(v, str) for v in (title, body, key)):
                raise ValueError
        except Exception:
            dropped += 1
            continue
        if sent >= ALERTS_MAX:
            dropped += 1
            continue
        title = CTRL.sub(" ", title)[:300]
        if not title.startswith(f"SharePot [{a.net}] · "):
            title = f"SharePot [{a.net}] · [vault keeper] {title}"[:300]
        body = CTRL.sub(" ", body.replace("\r", ""))[:3000]
        key = "vaultkeeper:" + re.sub(r"[^A-Za-z0-9:._-]", "_", key)[:200]
        notify(a.notify, title, body, key)
        sent += 1
    if len(data) > SPOOL_MAX or dropped:
        notify(a.notify, f"{label}: keeper alerts dropped", f"{dropped} alert line(s) not forwarded (malformed or over {ALERTS_MAX} a run){'; the spool was larger than 256 KB' if len(data) > SPOOL_MAX else ''}.", f"vaultkeeper:dropped-{chain}")
    log(f"forwarded {sent} alert(s){f', dropped {dropped}' if dropped else ''}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        log("FAILED:", type(e).__name__, str(e)[:200])
        sys.exit(0)

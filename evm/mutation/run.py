#!/usr/bin/env python3
"""Mutation pass of the SharePot vaults: applies each mutation of mutations.py to a scratch copy of evm/ and runs
forge (profile `mutation`: shorter invariant campaigns). Plain mutations must make at least one test fail; naive-*
groups must make each named attack test fail. Prints one line per mutation and exits 1 if any survived.
Usage: evm/mutation/run.sh [ID ...]   (no IDs: all)"""
import os, re, shutil, subprocess, sys, tempfile, time
from concurrent.futures import ThreadPoolExecutor

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
EVM = os.path.dirname(HERE)
sys.path.insert(0, HERE)
from mutations import MUTATIONS  # noqa: E402

FORGE = os.path.expanduser("~/.foundry/bin/forge")


def copy_tree(dst):
    os.makedirs(dst)
    for name in ("src", "test", "script", "mutation"):
        shutil.copytree(os.path.join(EVM, name), os.path.join(dst, name))
    shutil.copy(os.path.join(EVM, "foundry.toml"), dst)
    os.symlink(os.path.realpath(os.path.join(EVM, "lib")), os.path.join(dst, "lib"))


def forge(cwd, extra):
    env = dict(os.environ, FOUNDRY_PROFILE="mutation")
    cmd = ["nice", "-n", "10", FORGE, "test", "--match-path", "test/*.t.sol", *extra]
    p = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, timeout=3600)
    return p.returncode, p.stdout + p.stderr


def run_one(m, workdir):
    mid, desc, edits, must_fail = m
    saved = {}
    try:
        for f, old, new in edits:
            path = os.path.join(workdir, f)
            if f not in saved:
                saved[f] = open(path).read()
            text = open(path).read()
            if text.count(old) != 1:
                return mid, desc, "BAD", f"text not found exactly once in {f}"
            open(path, "w").write(text.replace(old, new))
        extra = ["--match-test", "|".join(must_fail)] if must_fail else []
        t0 = time.time()
        rc, out = forge(workdir, extra)
        # the reason may itself hold brackets ("[1.3e10]"): take the name after the last "] " of the line
        failed = sorted(set(re.findall(r"^\[FAIL.*\] (\w+)\(", out, re.M)))
        if "Compiler run failed" in out:
            return mid, desc, "CAUGHT", "does not compile"
        if must_fail:
            missing = [t for t in must_fail if t not in failed]
            ok = not missing
            note = f"named tests failed: {', '.join(must_fail)}" if ok else f"still passing: {', '.join(missing)}"
        else:
            ok = bool(failed)
            note = f"{len(failed)} failing, e.g. {', '.join(failed[:3])}" if ok else "every test passed"
        return mid, desc, "CAUGHT" if ok else "SURVIVED", f"{note} ({time.time() - t0:.0f}s)"
    finally:
        for f, text in saved.items():
            open(os.path.join(workdir, f), "w").write(text)


def main():
    want = set(sys.argv[1:])
    todo = [m for m in MUTATIONS if not want or m[0] in want]
    jobs = int(os.environ.get("MUTATION_JOBS", "2"))
    root = tempfile.mkdtemp(prefix="sharepot-vault-mutation-")
    try:
        dirs = []
        for j in range(jobs):
            d = os.path.join(root, f"w{j}")
            copy_tree(d)
            rc, out = forge(d, ["--match-test", "test_version"])  # warm the build cache
            if rc != 0:
                print(out[-3000:])
                sys.exit("baseline build failed")
            dirs.append(d)
        results = []
        lock_free = list(dirs)

        def work(m):
            d = lock_free.pop()
            try:
                r = run_one(m, d)
            finally:
                lock_free.append(d)
            print(f"{r[0]}  {r[2]:<8}  {r[1]} — {r[3]}", flush=True)
            return r

        with ThreadPoolExecutor(max_workers=jobs) as ex:
            results = list(ex.map(work, todo))
        bad = [r for r in results if r[2] != "CAUGHT"]
        print(f"\n{len(results) - len(bad)}/{len(results)} caught" + ("" if not bad else f"; NOT caught: {', '.join(r[0] for r in bad)}"))
        sys.exit(1 if bad else 0)
    finally:
        shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    main()

# The operator's environment: this host's paths, outside the repo

The repo names no host: no address, no login, no ssh key, no key file's or folder's real path. The scripts that need
them on the keeper host (Tokyo) — the keeper wrappers and setup scripts, the local test and e2e scripts,
`deploy-devnet.sh` — read them from one file outside the repo, root's own:

    /etc/sharepot/ops.env          (another file: SHAREPOT_OPS_ENV=<file>)

Plain shell assignments (no `export`), paths and the site's ssh login only: never a key, a password or an RPC URL.
`root:root 600`; a script refuses a file that is not its user's own or that anyone else can write (root sources it).
A script stops, naming what is missing, when a value it needs is not set; the keeper wrappers also alert through the
notifier in the folder they are installed in.

| Name | What | Runbook placeholder |
|---|---|---|
| `SHAREPOT_OPS_DIR` | the operator folder: the reviewed checkout (`repo/`), the installed wrappers and `tg-notify.sh`, `logs/`, `locks/`, `vault-publish*/`, `tools/node22`, the test ledgers | `$OPS` |
| `SHAREPOT_SECRETS_DIR` | the secrets folder (`devnet/`, `evm/`, `devnet-rpc`, `base-sepolia-rpc`, `alpaca-data.env`, …) | `$SECRETS` |
| `SHAREPOT_SITE_HOST` | the site host's ssh login, `user@host` | `$VPS` |
| `SHAREPOT_SITE_KEY` | root's ssh key for it | `$SSH_KEY` |
| `SHAREPOT_KEEPER_NODE_DIR` | the node 22 runtime the keeper users run (the setup scripts copy `$OPS/tools/node22` there) | `$NODE_DIR` |
| `SHAREPOT_SOLANA_KEEPER_HOME` | the home of `vaultkeeper`, the Solana keeper's user | `$KEEPER_HOME` (deploy/solana-vault.md) |
| `SHAREPOT_BASE_KEEPER_HOME` | the home of `vaultkeeper-base`, the Base keeper's user | `$KEEPER_HOME` (deploy/base-vault.md) |
| `SHAREPOT_SOLANA_KEEPER_DENY_READ`, `SHAREPOT_BASE_KEEPER_DENY_READ` | space-separated paths the keeper user must not be able to read — root's ssh key, the Telegram config, the project's other keys and every other key on the host; the setup scripts check each one and warn | — |
| `SHAREPOT_PUPPETEER_FROM` | the e2e scripts' browser: puppeteer is required as if from this file | — |

The runbooks' placeholders, in a root shell on the host (shell variables, not exported):

```bash
. /etc/sharepot/ops.env
OPS=$SHAREPOT_OPS_DIR SECRETS=$SHAREPOT_SECRETS_DIR VPS=$SHAREPOT_SITE_HOST SSH_KEY=$SHAREPOT_SITE_KEY NODE_DIR=$SHAREPOT_KEEPER_NODE_DIR
KEEPER_HOME=$SHAREPOT_SOLANA_KEEPER_HOME   # deploy/solana-vault.md; deploy/base-vault.md: $SHAREPOT_BASE_KEEPER_HOME
```

Install or change it as root (nothing restarts: each script reads it when it starts):

```bash
install -d -o root -g root -m 0700 /etc/sharepot && install -o root -g root -m 0600 <the new file> /etc/sharepot/ops.env
bash -n /etc/sharepot/ops.env && echo syntax ok
```

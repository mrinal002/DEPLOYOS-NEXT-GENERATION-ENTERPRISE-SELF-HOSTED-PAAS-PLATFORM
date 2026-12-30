# Project audit

Date: 2026-12-31

## Repository

The directory was empty: no source, manifests, database configuration, or git history. There was no existing
functionality to preserve, so the project is initialised from scratch.

## Development machine

| Item               | Finding                              | Consequence                                                  |
| ------------------ | ------------------------------------ | ------------------------------------------------------------ |
| Node.js            | 24.14                                | Usable; the project targets Node 22 LTS or newer             |
| pnpm               | Not installed                        | Used through corepack, version pinned in `package.json`      |
| Docker             | Not installed                        | Real builds and containers cannot run here                   |
| CPU virtualization | Disabled in firmware (AMD SVM)       | Docker Desktop and WSL2 cannot start until it is enabled     |
| PostgreSQL         | 17 installed and in use on port 5432 | Left alone; tests start a private cluster on another port    |
| Redis              | Not installed                        | Tests start a temporary server through `redis-memory-server` |

## Risks carried forward

- Anything that depends on a Linux Docker daemon has to be verified in CI or on a VPS.
- GitHub App, SMTP, public DNS and Let's Encrypt need credentials or infrastructure that is not present.

See [PROGRESS.md](PROGRESS.md) for what has actually been verified and where.

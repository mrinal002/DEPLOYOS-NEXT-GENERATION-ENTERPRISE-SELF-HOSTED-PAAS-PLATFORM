# DeployOS

A self-hosted platform that turns a Git repository into a running app with an address, HTTPS, logs, metrics and rollback. It runs on one Linux server and grows by adding more.

> **Status: 0.1.0, not yet proven on a real server.** The control plane, dashboard and agent protocol are tested, but the parts that need a Linux Docker host have not been run yet. See [docs/PROGRESS.md](docs/PROGRESS.md) before relying on it.

## Install on a Linux server

You need a 64-bit server with systemd, 2 GB of memory (4 GB with monitoring), 15 GB of free disk, ports 80 and 443 open, and two DNS records pointing at it: `deploy.example.com` and `*.apps.example.com`.

From a source checkout:

```bash
sudo bash scripts/install.sh --domain deploy.example.com --apps-domain apps.example.com --email you@example.com
```

From a published release:

```bash
curl -fsSL https://YOUR-DOMAIN/install.sh | sudo bash -s -- --domain deploy.example.com --apps-domain apps.example.com --email you@example.com
```

The installer prints a one-time setup token. Open `https://deploy.example.com/setup` and use it to create the administrator. No default password exists.

## Develop

Needs Node 22.12+, pnpm (through corepack), PostgreSQL 15+, and Docker for real builds.

```bash
pnpm install
pnpm build
export TEST_DATABASE_URL=postgresql://user:password@127.0.0.1:5432/postgres
pnpm dev                 # API, agent and dashboard with sample apps, on http://localhost:5173
pnpm lint && pnpm typecheck && pnpm test
bash scripts/test-all.sh # integration and end-to-end
E2E_ENGINE=docker bash scripts/test-all.sh e2e
```

Each test run creates its own temporary database. Without `E2E_ENGINE=docker`, a test-only stand-in runs apps as local processes. It checks orchestration, not isolation or networking.

## Layout

| Folder                                 | Contents                                                        |
| -------------------------------------- | --------------------------------------------------------------- |
| `apps/api`                             | Control plane: REST and WebSocket API, scheduling, routing      |
| `apps/agent`                           | Runs on every execution server: clones, builds, runs containers |
| `apps/dashboard`                       | Vue dashboard                                                   |
| `packages`                             | Contracts, database, detection, events, logger, security        |
| `infrastructure`, `docker-compose.yml` | Images and monitoring configuration                             |
| `scripts`                              | Install, upgrade, backup, restore, health check, workers        |
| `tests`                                | Integration, end-to-end and installer tests                     |

## Documentation

[Implementation report](docs/IMPLEMENTATION_REPORT.md) · [Progress and evidence](docs/PROGRESS.md) · [Architecture](docs/ARCHITECTURE.md) · [Deployment](docs/DEPLOYMENT.md) · [Operations](docs/OPERATIONS.md) · [Upgrading and rollback](docs/UPGRADING.md) · [GitHub App](docs/GITHUB_APP.md) · [API](docs/API.md) · [Security and threat model](docs/SECURITY.md) · [Decisions](docs/TECHNICAL_DECISIONS.md) · [Plan](docs/IMPLEMENTATION_PLAN.md) · [Audit](docs/PROJECT_AUDIT.md)

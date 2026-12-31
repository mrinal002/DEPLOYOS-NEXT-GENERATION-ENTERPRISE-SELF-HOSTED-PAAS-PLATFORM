# Implementation report

Version 0.1.0, 31 December 2026.

## Summary

DeployOS is built end to end: control plane, execution agent, dashboard, installer and pipelines. Everything that can run without Docker was run and passes. **Real Docker builds, containers, Traefik, HTTPS and the installer have not run yet**, because the development computer cannot run Docker. By the specification's own definition the project is therefore not complete until those checks pass. [PROGRESS.md](PROGRESS.md) lists the evidence.

## Implemented features

- Accounts, email verification, password reset, sessions, API tokens, sign-in with GitHub
- Organizations, invitations, built-in and custom roles, audit log
- GitHub App: private repositories, deploy on push, pull request previews, commit statuses. Public repositories by URL
- Static detection for Node.js, Python, PHP, Go, Rust, Java, .NET, Ruby, static sites, Dockerfiles and monorepos, with evidence and overrides
- BuildKit builds with cache, limits, timeout, retry, cancel and live logs
- Recreate, rolling and blue-green deployments, rollback, restart, stop, start
- App addresses, custom domains with DNS verification, certificates
- Encrypted, versioned variables with import, export and references
- PostgreSQL, MySQL and Redis databases, volumes, backup and restore
- Logs with search, metrics, alerts, notifications by email and webhook
- Several servers with draining, heartbeat and placement
- Plans, limits and usage metering. Invoices have a table and a page, but nothing creates them until a payment provider is connected, and nothing is charged
- Dashboard with light and dark themes, command palette, shortcuts and phone layout

### Multi-user platform

- Users, administrators and organizations as described in [ARCHITECTURE.md](ARCHITECTURE.md#tenants), with safeguards listed in [SECURITY.md](SECURITY.md#administrators)
- 18 limits on plans, organizations and users, checked before anything is created
- All 22 acceptance scenarios with two administrators and two users are one test, `tests/e2e/tenants.test.ts`. Races, permissions, suspension and database constraints are in `tests/integration/admin.test.ts`
- Not included: administrator impersonation, on purpose, and payments, because no provider is connected. Billing notifications are therefore only sent for plan changes

## Architecture and services

Two backend programs, `apps/api` and `apps/agent`, and `apps/dashboard`. The 35 requested domains are modules; [ARCHITECTURE.md](ARCHITECTURE.md) maps them and [TECHNICAL_DECISIONS.md](TECHNICAL_DECISIONS.md) explains why they are not 35 servers.

## API

180 endpoints, listed in [API.md](API.md).

## Database models

48 models: `User`, `Session`, `AuthToken`, `ApiToken`, `Organization`, `Role`, `OrganizationMember`, `Invitation`, `Project`, `Environment`, `Service`, `RepositoryConnection`, `Repository`, `WebhookDelivery`, `RepositoryAnalysis`, `ServiceTarget`, `Deployment`, `DeploymentEvent`, `Build`, `Container`, `Server`, `ServerToken`, `AgentTask`, `Domain`, `Certificate`, `Variable`, `VariableVersion`, `DatabaseInstance`, `Volume`, `Backup`, `LogEntry`, `ServerMetric`, `ContainerMetric`, `AlertRule`, `Notification`, `NotificationChannel`, `Subscription`, `UsageRecord`, `Invoice`, `AuditLog`, `OutboxEvent`, `ProcessedEvent`, `DeadLetterEvent`, `GithubAccount`, `NotificationPreference`, `Plan`, `ResourceQuota`, `PlatformSetting`.

## Infrastructure components

Traefik, PostgreSQL, Redis, RustFS (S3), BuildKit. Optional: Prometheus, Grafana, Loki, Alloy, node-exporter.

## Test results

Unit, integration and end-to-end tests pass, also with real Docker. [PROGRESS.md](PROGRESS.md) has the numbers. Lint, type checks and builds pass.

## Security findings

See [SECURITY.md](SECURITY.md). Four problems were found and fixed; one moderate dependency advisory is open and not reachable.

## Known limitations

**Hosting**

- Apps do not move by themselves when a server fails. Redeploy them.
- Without a registry, a service stays on the server that built it.
- Volume size is counted against the plan but not enforced on disk.
- During a health check, private services can already receive some requests at the new version.
- If Traefik restarts while the API is down, apps have no routes until the API returns.

**Builds and Git**

- Compose files are translated, not run. Host mounts, privileged mode, devices, host networking, `extends`, profiles, one-time jobs and volumes shared by several services are left out, and the form says so.
- Projects put together from apps are a best guess. Database migrations, third-party keys and addresses fixed in server
  code still need the owner.
- All services of a Compose project must fit on one server, because they share a network there.
- Submodules are fetched only from the repository's own Git host and without its token, so private ones are left out.
- A monorepo build sees only the chosen root directory.
- Repositories added by URL do not deploy on push. That needs the GitHub App.
- Repositories that moved must be entered at their new address.

**Operations**

- Each app gets its own certificate. Let's Encrypt allows about 50 new ones per registered domain a week.
- The platform backup leaves out app volumes and databases.
- Grafana alerts need a contact point, and traces need an external collector.

**API and billing**

- The OpenAPI document does not describe responses.
- No payment provider is connected.

## Installation and production

Commands are in the [README](../README.md), full instructions in [DEPLOYMENT.md](DEPLOYMENT.md).

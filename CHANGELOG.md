# Changelog

Versions follow [Semantic Versioning](https://semver.org).

## Unreleased

- Multi-user platform: a personal workspace for everyone, one super administrator, and administrators with separate permissions.
- Administration area with 22 pages: users, organizations, limits, plans, deployments, containers, logs, audit and settings.
- Every user connects their own GitHub accounts and sees only repositories they can open on GitHub.
- **New project** goes from a GitHub repository to a live address in one flow.
- Limits per organization and per user, a fair build queue, and bandwidth metering.
- Apps in subfolders are found and offered with one click. Submodules on the same Git host are fetched. The port comes from a Dockerfile's final stage.
- Suspension, automatic rollback after a crash, notification choices, announcements, account page.
- **Upgrading:** the oldest administrator becomes the super administrator, and existing administrators keep every permission. GitHub accounts have to be connected once more before adding repositories; existing services keep deploying. Limits now also count across all organizations of one owner.

## 0.1.0

First version: organizations and roles, GitHub App and public repositories, detection for 25+ stacks, isolated BuildKit builds, recreate, rolling and blue-green deployments, rollback, custom domains with automatic HTTPS, PostgreSQL, MySQL and Redis, volumes and backups, logs, metrics and alerts, multiple servers, usage metering, and an installer for one Linux server.

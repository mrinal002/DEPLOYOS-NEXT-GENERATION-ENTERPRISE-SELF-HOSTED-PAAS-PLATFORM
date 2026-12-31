# Changelog

Versions follow [Semantic Versioning](https://semver.org).

## Unreleased

- Multi-user platform: a personal workspace for everyone, one super administrator, and administrators with separate permissions.
- Administration area with 22 pages: users, organizations, limits, plans, deployments, containers, logs, audit and settings.
- Every user connects their own GitHub accounts and sees only repositories they can open on GitHub.
- **New project** goes from a GitHub repository to a live address in one flow.
- Limits per organization and per user, a fair build queue, and bandwidth metering.
- Apps in subfolders are found and offered with one click. Submodules on the same Git host are fetched. The port comes from a Dockerfile's final stage.
- **Professional projects:** database migrations run once in the right order, services share volumes, Traefik routes become DeployOS addresses, .NET solutions and Java modules build together, and example passwords are replaced. Monitoring tools stay private.
- Images that bring their own init program (s6-overlay) start. Empty database passwords are created, `.env.production` and similar examples are read, and folders of the server that only hold data become volumes.
- Linked repositories with tests or documentation are no longer downloaded, so large projects are read in seconds instead of minutes.
- Services get memory that suits what they are, instead of 512 MB each. An app that is stopped for using too much memory now says so, also after a restart.
- An app with its own health check in its image is live only once that check passes.
- Blank database passwords written directly in a Compose file are created. Rails projects prepare their database once before they start.
- Repositories that cannot run on a server, such as Windows programs and phone apps, are refused with the reason before anything is created.
- **Whole projects:** a repository with a Compose file becomes one project in one step. Every service, volume and address is created, passwords and keys are generated, and services start in the right order. **Deploy all** updates everything together.
- **Several apps without a Compose file** become one project too: every app, the database they use, and one address that
  connects them. Ready-made images are used when the repository publishes them.
- **Delete project** can delete its databases and volumes as well, after you type its name.
- A project says so when new deployments are paused.
- Suspension, automatic rollback after a crash, notification choices, announcements, account page.
- **Upgrading:** the oldest administrator becomes the super administrator, and existing administrators keep every permission. GitHub accounts have to be connected once more before adding repositories; existing services keep deploying. Limits now also count across all organizations of one owner.

## 0.1.0

First version: organizations and roles, GitHub App and public repositories, detection for 25+ stacks, isolated BuildKit builds, recreate, rolling and blue-green deployments, rollback, custom domains with automatic HTTPS, PostgreSQL, MySQL and Redis, volumes and backups, logs, metrics and alerts, multiple servers, usage metering, and an installer for one Linux server.

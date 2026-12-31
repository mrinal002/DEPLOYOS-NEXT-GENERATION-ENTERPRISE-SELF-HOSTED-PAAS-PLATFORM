# Progress and evidence

## Multi-user platform, 31 December 2026

Run on a Linux server next to a live installation that was not touched. Docker tests used separate Docker daemons in containers, each with its own network and socket.

| Check                                                     | Result                                                                                                                                                     |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit tests                                                | 116 passed                                                                                                                                                 |
| Integration and end-to-end tests with the Docker stand-in | 88 passed                                                                                                                                                  |
| End-to-end tests with real Docker                         | 37 passed: the 22 acceptance scenarios, lifecycle, failures, strategies, GitHub, databases and volumes. Run before app discovery and submodules were added |
| All 15 supported stacks with real Docker                  | Passed, starting with two builds at once on a new daemon. Run before submodules were added                                                                 |
| Lint, formatting, type checks, build                      | Passed                                                                                                                                                     |
| Migration                                                 | Applied to a copy of a real installation's database                                                                                                        |
| Dashboard                                                 | Used in a headless browser before the app chooser was added                                                                                                |

**Not run:** a real GitHub App and real email.

Run Docker tests only against a separate daemon. On a server with a live installation, or beside an agent left over from an earlier run, both agents remove each other's containers.

## Version 0.1.0

"Run here" means on the Windows development computer, which has no Docker. CPU virtualization is off in its firmware, so Docker cannot start.

### Run here

| Check                                                          | Result                                                            |
| -------------------------------------------------------------- | ----------------------------------------------------------------- |
| Unit tests                                                     | 100 passed                                                        |
| Integration and end-to-end tests                               | 50 passed, 4 skipped because they need Docker                     |
| Lint, formatting, type checks, all builds                      | Passed                                                            |
| Dependency audit                                               | 1 moderate, see [SECURITY.md](SECURITY.md)                        |
| Compose, Traefik, Prometheus, Loki, Grafana and workflow files | Valid YAML, not loaded by the programs themselves                 |
| Shell scripts                                                  | Syntax checked only                                               |
| Release bundle                                                 | Built, checksum verified                                          |
| Dashboard                                                      | Used in a browser with real API data, light, dark and phone width |

The end-to-end tests run the real API, agent, PostgreSQL, Redis and Git, and real app processes over HTTP. Docker is replaced by a test-only stand-in, GitHub by a simulated API, and email by a small SMTP server.

They cover: sign-up to live address, logs, push to deploy, duplicate webhooks, pull request previews, rollback, all three strategies without failed requests, build failure, crash, cancel, timeouts, agent death, silent servers, Redis outage, and database, volume and backup orchestration.

### Written but never run

| Part                                                       | How to verify                    |
| ---------------------------------------------------------- | -------------------------------- |
| Docker builds, containers, limits and isolation            | CI `system` job                  |
| Real PostgreSQL, MySQL, Redis, volumes, backup and restore | CI `system` job, `data` suite    |
| DeployOS images and image scanning                         | CI `images` job                  |
| Traefik routing                                            | CI `install` job                 |
| Install, backup, restore, upgrade, uninstall               | CI `install` job                 |
| Let's Encrypt certificates                                 | A server with a domain           |
| Real GitHub App, real SMTP                                 | Your credentials                 |
| Extra execution servers                                    | Two servers on a private network |
| Grafana dashboards, Prometheus alerts, tracing             | A server with monitoring on      |

The workflows themselves have not run either, so expect to fix things on the first run.

# Progress and evidence

"Run here" means on the Windows development computer, which has no Docker. CPU virtualization is off in its firmware, so Docker cannot start.

## Run here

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

## Written but never run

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

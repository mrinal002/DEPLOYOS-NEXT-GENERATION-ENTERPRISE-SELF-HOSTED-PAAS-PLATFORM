# Implementation plan

| Phase | Work                                                 | State                                              |
| ----- | ---------------------------------------------------- | -------------------------------------------------- |
| 1–2   | Audit, architecture, monorepo                        | Done                                               |
| 3–4   | Database, authentication, organizations, permissions | Done                                               |
| 5–6   | GitHub, repository analysis                          | Built. GitHub is tested against a simulated API    |
| 7–9   | Builds, runtime, deployment orchestration            | Built. Real Docker not run yet                     |
| 10    | Networking, domains, HTTPS                           | Built. Traefik and Let's Encrypt not run yet       |
| 11    | Dashboard                                            | Done                                               |
| 12    | Monitoring and logs                                  | Built. Prometheus, Grafana and Loki not run yet    |
| 13    | Databases and storage                                | Built. Real Docker not run yet                     |
| 14    | Server management                                    | Done, with simulated servers                       |
| 15    | Security hardening                                   | Built. Isolation not tested yet                    |
| 16    | Billing foundations, notifications                   | Done. No payment provider                          |
| 17    | Full integration testing                             | Done here for everything that does not need Docker |
| 18    | Packaging and documentation                          | Written. Installer not run yet                     |

What remains is verification on Linux with Docker, in this order: CI `system` job, CI `install` job, then a real server with a domain, a GitHub App and SMTP.

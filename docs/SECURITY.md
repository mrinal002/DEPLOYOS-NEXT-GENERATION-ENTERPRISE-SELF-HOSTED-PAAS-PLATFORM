# Security and threat model

Every repository is treated as hostile code. Report problems privately to whoever runs your installation.

## Threats

| Threat                                   | Protection                                                                                                                            | What remains                                                                                      |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Build attacks the host                   | Runs in a separate BuildKit container with CPU, memory and time limits. No Docker socket                                              | BuildKit's container is privileged. Use a separate build server for untrusted code                |
| App escapes or exhausts the server       | Not privileged, most capabilities dropped, `no-new-privileges`, Docker's default seccomp and AppArmor, memory, CPU and process limits | Containers share the kernel. Images may run as root inside the container. Disk use is not limited |
| App reaches another tenant               | Separate Docker network per environment                                                                                               | An app can reach other apps' published ports on the server's Docker address                       |
| App or build reads cloud credentials     | Firewall rules block metadata addresses                                                                                               | Depends on iptables                                                                               |
| Repository URL points inside the network | Allowed hosts only, HTTPS, address check, no redirects                                                                                | —                                                                                                 |
| One organization reads another's data    | Every route needs a policy; without one it is refused. A test calls every documented route                                            | —                                                                                                 |
| Stolen database                          | Secrets use AES-256-GCM with a key outside the database. Passwords use scrypt. Tokens are stored as hashes                            | The settings file and platform backups hold the key                                               |
| Stolen session                           | HttpOnly cookies, rotating refresh tokens. Reusing an old one ends the session                                                        | —                                                                                                 |
| Cross-site requests                      | Required header, origin check, SameSite cookies                                                                                       | —                                                                                                 |
| Password guessing                        | Sliding limit per address, same answer for unknown accounts                                                                           | Many addresses can still guess slowly                                                             |
| Forged or repeated webhook               | Signature check, delivery IDs stored                                                                                                  | —                                                                                                 |
| Secrets in logs                          | Known secret values are masked before storage                                                                                         | A transformed value, such as base64, is not recognized                                            |
| Stolen agent credential                  | Works only for that server's tasks and can be revoked                                                                                 | It can read secrets of apps on that server                                                        |

The agent controls Docker, so it has root power on its server. That is unavoidable, and it is why the agent is a separate program that accepts no commands from the network. On a one-server installation it shares that server with the control plane, so **run other people's code only with separate execution servers**.

## Findings

- **Fixed during development:** 23 of 24 dependency advisories. The login limit could be doubled by waiting for the minute to change. A service with a volume could be scaled to two copies writing the same files. Git followed one redirect from an allowed host, which could have reached an internal address.
- **Open, moderate:** `cron-parser` below 5.10.1 through BullMQ ([GHSA-r9w7-75q6-r884](https://github.com/advisories/GHSA-r9w7-75q6-r884)). It needs a hostile cron expression. DeployOS uses fixed intervals and accepts no expressions from users, so it is not reachable. BullMQ 6 or later should be evaluated for the next version.
- **Not done:** container isolation, image scanning and an outside penetration test.

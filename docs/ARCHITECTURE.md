# Architecture

```mermaid
flowchart LR
  User --> Traefik
  GitHub -->|webhooks| Traefik
  Traefik --> Dashboard
  Traefik --> API[Control plane API]
  Traefik -->|app traffic| Apps
  API --> PostgreSQL
  API --> Redis
  API --> Storage[Object storage]
  Traefik -->|polls routes| API
  subgraph Execution server
    Agent --> BuildKit
    Agent --> Docker
    Docker --> Apps
  end
  Agent -->|leases work over HTTPS| API
```

## Control plane and execution plane

The control plane decides; agents do. An agent makes outbound calls to `/agent/v1`, leases tasks and reports results. It needs no inbound management port, and the control plane never touches Docker. Adding a server means starting an agent with a one-time token.

A task is a row in PostgreSQL with a lease. If an agent dies, the lease expires and the task is retried or failed with a reason. Results are handled exactly once. Secrets and short-lived clone tokens are added when a task is leased and are never written to the task row.

## Domains

Each folder in `apps/api/src` is a module. The 35 domains of the specification map to them:

| Module                                  | Domains                                                     |
| --------------------------------------- | ----------------------------------------------------------- |
| `core`                                  | API gateway concerns, access control, audit                 |
| `identity`, `organizations`, `projects` | Authentication, users, organizations, projects              |
| `repositories`                          | GitHub integration, repositories, webhooks                  |
| `deployments`                           | Build and deployment orchestration, history, rollback       |
| `infrastructure`                        | Servers and workers, agent protocol, task queue             |
| `networking`                            | Routes, domains, certificates                               |
| `variables`                             | Environment and secrets                                     |
| `data`                                  | Databases, volumes, backups                                 |
| `observability`                         | Logs, metrics, health, alerts                               |
| `notifications`, `billing`, `scheduler` | Notifications, usage, plans, billing, background jobs       |
| `apps/agent`                            | Build worker, build cache, container and runtime management |

Modules share one database but use each other through services and events. API and background work are the same image, chosen with `PROCESS_ROLES`, so they can be scaled apart.

## A deployment

`QUEUED → PREPARING → CLONING → DETECTING → BUILDING → PUSHING → SCHEDULING → STARTING → HEALTH_CHECKING → ACTIVE`

Any running state can become `FAILED` or `CANCELLED`; an active one can become `STOPPED`. A rollback starts at `ROLLING_BACK` and reuses the old image and its variables. Every transition is checked in one place, and a newer deployment replaces an older one that is still running.

| Strategy   | Behaviour                                                                                 |
| ---------- | ----------------------------------------------------------------------------------------- |
| Rolling    | Starts and switches copies one by one                                                     |
| Blue-green | Starts all copies, then switches traffic in one step                                      |
| Recreate   | Stops the old version first. Always used with a volume, so two versions never write to it |

With rolling and blue-green, the old version serves traffic until the new one passes its health check.

## Routing

Traefik polls an authenticated endpoint that is generated from the database. Switching traffic is one transaction on `Container.inRotation`, so a deployment and a rollback are the same operation.

## Events

State and event are committed together in an outbox, then relayed to Redis Streams at least once. Consumers deduplicate by event ID, retry, and move failures to a dead-letter table that an administrator can replay. Events carry a version and a correlation ID. If Redis is down, deployments continue and events wait in PostgreSQL.

# Technical decisions

1. **Two backend deployables, not 35.** The 35 domains are modules inside a control-plane API; the execution agent is
   separate because it needs different privileges and scales with servers. API and background processing are the same
   image selected with `PROCESS_ROLES`, so they can be scaled apart.
2. **Agents pull work.** Agents make outbound HTTPS calls and lease tasks. Execution servers need no inbound management
   port, and the Docker API is never exposed on a network.
3. **PostgreSQL is the source of truth for work.** Agent tasks are rows with leases. Redis loss delays events but cannot
   lose a deployment. BullMQ only triggers periodic jobs.
4. **Transactional outbox to Redis Streams.** State and event are committed together, then relayed at least once.
   Consumers deduplicate by event ID.
5. **Routing is derived, not pushed.** Traefik polls an authenticated endpoint generated from the database. Switching
   traffic is one database transaction, so rollback is the same operation.
6. **BuildKit in its own container.** User `RUN` steps execute in a resource-limited BuildKit builder with no Docker socket.
7. **Detection is static.** It reads manifests and never executes repository code. It runs on the agent, not the control plane.
8. **One table for server and worker.** Each server has exactly one agent, so `Server` represents both.
9. **Permissions are strings on a role**, validated against the contract list, rather than a join table.
10. **Pinned to mature majors** (Nest 11, Prisma 6, TypeScript 5.9, Vite 7). Newer majors existed at the start of the
    project; upgrades should be made one at a time with the full test suite.
11. **Zod contracts are the only schema source.** They validate requests, type the dashboard, and generate OpenAPI.
12. **RustFS for object storage.** MinIO's images were no longer available on Docker Hub when this was packaged. DeployOS
    uses only the S3 API, so any compatible service works.
13. **Traefik and the agent use host networking.** Traefik can then reach app ports on Docker's bridge address and on
    private addresses of other servers, and sees real client addresses. Internal services listen on 127.0.0.1.
14. **Logs and short-term metrics also live in PostgreSQL**, so the dashboard works without the optional monitoring stack.
15. **Fixed security versions of indirect dependencies** are listed under `overrides` in `pnpm-workspace.yaml`.
16. **Two layers of limits.** An organization has its plan's limits. Everything one owner has, across organizations, also
    shares an account limit, so more organizations never mean more capacity. An administrator can override either.
17. **Webhooks belong to the GitHub App.** GitHub sends one signed stream for all repositories, so there is no secret per
    repository to store. Registering or removing a webhook switches whether DeployOS acts on it.
18. **GitHub user tokens decide what is visible, installation tokens do the work.** User tokens are encrypted for one user
    and one GitHub account and are refreshed automatically. Clones use short-lived tokens for a single repository.
19. **Tenant keys are enforced by the database.** Composite foreign keys make it impossible to store, for example, a
    deployment whose organization differs from its project's.
20. **Administrator permissions are a list on the user**, checked per route, for the same reason as decision 9.

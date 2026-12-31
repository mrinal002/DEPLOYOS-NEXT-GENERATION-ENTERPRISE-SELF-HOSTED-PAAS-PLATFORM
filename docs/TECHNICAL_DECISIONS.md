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
21. **Compose files are translated into ordinary services.** Running them as they are would let a repository mount the
    server's files or its Docker socket. Translated services get the same limits, logs, rollback and hardening as any
    other. The Compose name is kept as a second network name, so the repository's own settings work unchanged.
22. **Published images come from a list of registries** (`IMAGE_REGISTRIES`), and are always pulled. A name can therefore
    never reach an address in the server's network or select an image that another customer built.
23. **Without a Compose file, a project is put together from its apps.** A small proxy gives the site and its API one
    address (`/_server/` reaches the API), because fixed CORS lists and `http://localhost` addresses in the code would
    otherwise break it. Secrets that only the app knows are generated. Other companies' keys are left empty and named.
24. **Workspace apps are built from the whole repository.** Installing happens once at the top, then the packages an app
    imports are built in order, then the app. Shared packages are never deployed on their own, and an app that opens no
    port runs as a background worker.
25. **One-time jobs are services that finish.** A Compose migration runs without restarts, exit code 0 makes its
    deployment active, and services that need it wait for that, also on later updates.
26. **A volume has one owner, and others in the project may share it.** Sharing is stored in the service's stack settings,
    so deleting and backing up still deal with one volume.
27. **Less protection needs consent.** A project that expects a VPN client only runs without it after the user agrees.
    Monitoring tools get no public address by default, because many have no login.
28. **Only what can serve or work in the background is an app.** Desktop programs, phone apps and libraries are refused
    during analysis, before anything is created.

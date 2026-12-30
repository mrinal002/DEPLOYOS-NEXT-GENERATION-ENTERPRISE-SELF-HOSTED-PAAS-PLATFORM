# API

The running platform serves a browsable reference at `/api/docs` and the OpenAPI document at `/api/openapi.json`. Requests are described in full; responses are not described yet.

## Conventions

- **Sign in:** the dashboard uses cookies. Programs use `Authorization: Bearer <token>` with a token from **Settings → API tokens**.
- **Cookie requests that change something** need the header `x-deployos-client: 1`.
- **Errors:** `{ "error": { "code", "message", "details", "requestId" } }`. A resource you may not see returns 404.
- **Pages:** lists that can grow return `items` and `nextCursor`; pass it back as `cursor`.
- **Safe retries:** send `Idempotency-Key` with `POST /deployments`.
- **Limits:** 429 means too many requests. Wait a minute.

Deploy from a script:

```bash
curl -X POST https://deploy.example.com/api/v1/deployments \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"serviceId\":\"$SERVICE_ID\"}"
```

## Live updates

Connect to `wss://deploy.example.com/api/v1/ws` from the dashboard's origin with its session cookie. API tokens cannot be used here. Send:

```json
{ "action": "subscribe", "channel": "deployment:DEPLOYMENT_ID" }
```

Channels are `org:ID`, `service:ID` and `deployment:ID`, up to 50 per connection. Messages look like `{ "channel": "…", "data": { "type": "…" } }`. Send `unsubscribe` to stop. Live messages can be missed while disconnected, so read the current state from the REST API after reconnecting.

## Endpoints (120)

### Authentication

| Method   | Path                           |
| -------- | ------------------------------ |
| `GET`    | `/api/v1/auth/status`          |
| `POST`   | `/api/v1/auth/setup`           |
| `POST`   | `/api/v1/auth/register`        |
| `POST`   | `/api/v1/auth/login`           |
| `POST`   | `/api/v1/auth/refresh`         |
| `POST`   | `/api/v1/auth/logout`          |
| `POST`   | `/api/v1/auth/verify-email`    |
| `POST`   | `/api/v1/auth/forgot-password` |
| `POST`   | `/api/v1/auth/reset-password`  |
| `GET`    | `/api/v1/auth/me`              |
| `GET`    | `/api/v1/auth/sessions`        |
| `DELETE` | `/api/v1/auth/sessions/{id}`   |
| `GET`    | `/api/v1/auth/tokens`          |
| `POST`   | `/api/v1/auth/tokens`          |
| `DELETE` | `/api/v1/auth/tokens/{id}`     |
| `GET`    | `/api/v1/auth/github`          |
| `GET`    | `/api/v1/auth/github/install`  |
| `GET`    | `/api/v1/auth/github/callback` |

### Organizations

| Method   | Path                                          |
| -------- | --------------------------------------------- |
| `GET`    | `/api/v1/organizations`                       |
| `POST`   | `/api/v1/organizations`                       |
| `PATCH`  | `/api/v1/organizations/{id}`                  |
| `DELETE` | `/api/v1/organizations/{id}`                  |
| `GET`    | `/api/v1/organizations/{id}/members`          |
| `PATCH`  | `/api/v1/organizations/{id}/members/{userId}` |
| `DELETE` | `/api/v1/organizations/{id}/members/{userId}` |
| `GET`    | `/api/v1/organizations/{id}/invitations`      |
| `POST`   | `/api/v1/organizations/{id}/invitations`      |
| `DELETE` | `/api/v1/invitations/{id}`                    |
| `POST`   | `/api/v1/invitations/accept`                  |
| `GET`    | `/api/v1/organizations/{id}/roles`            |
| `POST`   | `/api/v1/organizations/{id}/roles`            |
| `PUT`    | `/api/v1/roles/{id}`                          |
| `DELETE` | `/api/v1/roles/{id}`                          |
| `GET`    | `/api/v1/organizations/{id}/audit`            |

### Projects

| Method   | Path                                  |
| -------- | ------------------------------------- |
| `GET`    | `/api/v1/organizations/{id}/projects` |
| `POST`   | `/api/v1/projects`                    |
| `GET`    | `/api/v1/projects/{id}`               |
| `PATCH`  | `/api/v1/projects/{id}`               |
| `POST`   | `/api/v1/projects/{id}/delete`        |
| `POST`   | `/api/v1/projects/{id}/environments`  |
| `DELETE` | `/api/v1/environments/{id}`           |
| `POST`   | `/api/v1/services`                    |
| `GET`    | `/api/v1/services/{id}`               |
| `PATCH`  | `/api/v1/services/{id}`               |
| `POST`   | `/api/v1/services/{id}/delete`        |

### Repositories

| Method   | Path                                         |
| -------- | -------------------------------------------- |
| `GET`    | `/api/v1/organizations/{id}/repositories`    |
| `GET`    | `/api/v1/organizations/{id}/git-connections` |
| `GET`    | `/api/v1/git-connections/{id}/repositories`  |
| `DELETE` | `/api/v1/git-connections/{id}`               |
| `POST`   | `/api/v1/repositories`                       |
| `DELETE` | `/api/v1/repositories/{id}`                  |
| `GET`    | `/api/v1/repositories/{id}/branches`         |
| `GET`    | `/api/v1/repositories/{id}/commits`          |
| `POST`   | `/api/v1/repositories/analyze`               |
| `GET`    | `/api/v1/analyses/{id}`                      |
| `POST`   | `/api/v1/webhooks/github`                    |

### Variables

| Method   | Path                                     |
| -------- | ---------------------------------------- |
| `GET`    | `/api/v1/projects/{id}/variables`        |
| `POST`   | `/api/v1/projects/{id}/variables`        |
| `POST`   | `/api/v1/projects/{id}/variables/import` |
| `GET`    | `/api/v1/projects/{id}/variables/export` |
| `GET`    | `/api/v1/variables/{id}/value`           |
| `DELETE` | `/api/v1/variables/{id}`                 |

### Deployments

| Method | Path                                |
| ------ | ----------------------------------- |
| `GET`  | `/api/v1/deployments`               |
| `POST` | `/api/v1/deployments`               |
| `GET`  | `/api/v1/deployments/{id}`          |
| `POST` | `/api/v1/deployments/{id}/cancel`   |
| `POST` | `/api/v1/deployments/{id}/rollback` |
| `POST` | `/api/v1/deployments/{id}/redeploy` |
| `POST` | `/api/v1/services/{id}/restart`     |
| `POST` | `/api/v1/services/{id}/stop`        |
| `POST` | `/api/v1/services/{id}/start`       |

### Domains

| Method   | Path                            |
| -------- | ------------------------------- |
| `POST`   | `/api/v1/domains`               |
| `GET`    | `/api/v1/projects/{id}/domains` |
| `POST`   | `/api/v1/domains/{id}/verify`   |
| `DELETE` | `/api/v1/domains/{id}`          |

### Databases and volumes

| Method | Path                                   |
| ------ | -------------------------------------- |
| `GET`  | `/api/v1/organizations/{id}/databases` |
| `POST` | `/api/v1/databases`                    |
| `GET`  | `/api/v1/databases/{id}`               |
| `GET`  | `/api/v1/databases/{id}/credentials`   |
| `POST` | `/api/v1/databases/{id}/start`         |
| `POST` | `/api/v1/databases/{id}/stop`          |
| `POST` | `/api/v1/databases/{id}/restart`       |
| `POST` | `/api/v1/databases/{id}/delete`        |
| `POST` | `/api/v1/databases/{id}/backups`       |
| `POST` | `/api/v1/volumes`                      |
| `GET`  | `/api/v1/projects/{id}/volumes`        |
| `POST` | `/api/v1/volumes/{id}/attach`          |
| `POST` | `/api/v1/volumes/{id}/detach`          |
| `POST` | `/api/v1/volumes/{id}/delete`          |
| `POST` | `/api/v1/volumes/{id}/backups`         |
| `POST` | `/api/v1/backups/{id}/restore`         |

### Servers

| Method   | Path                           |
| -------- | ------------------------------ |
| `GET`    | `/api/v1/servers`              |
| `GET`    | `/api/v1/servers/{id}/metrics` |
| `POST`   | `/api/v1/servers/tokens`       |
| `PATCH`  | `/api/v1/servers/{id}`         |
| `DELETE` | `/api/v1/servers/{id}`         |

### Agent protocol

| Method | Path                            |
| ------ | ------------------------------- |
| `POST` | `/agent/v1/register`            |
| `POST` | `/agent/v1/heartbeat`           |
| `POST` | `/agent/v1/tasks/lease`         |
| `POST` | `/agent/v1/tasks/{id}/progress` |
| `POST` | `/agent/v1/tasks/{id}/finish`   |
| `POST` | `/agent/v1/logs`                |

### Observability

| Method   | Path                                  |
| -------- | ------------------------------------- |
| `GET`    | `/api/v1/services/{id}/logs`          |
| `GET`    | `/api/v1/deployments/{id}/logs`       |
| `GET`    | `/api/v1/services/{id}/metrics`       |
| `GET`    | `/api/v1/organizations/{id}/overview` |
| `GET`    | `/api/v1/services/{id}/alerts`        |
| `POST`   | `/api/v1/alerts`                      |
| `DELETE` | `/api/v1/alerts/{id}`                 |

### Notifications

| Method   | Path                                  |
| -------- | ------------------------------------- |
| `GET`    | `/api/v1/notifications`               |
| `POST`   | `/api/v1/notifications/read`          |
| `GET`    | `/api/v1/organizations/{id}/channels` |
| `POST`   | `/api/v1/organizations/{id}/channels` |
| `DELETE` | `/api/v1/channels/{id}`               |

### Billing

| Method | Path                                          |
| ------ | --------------------------------------------- |
| `GET`  | `/api/v1/organizations/{id}/billing`          |
| `GET`  | `/api/v1/organizations/{id}/usage`            |
| `POST` | `/api/v1/organizations/{id}/billing/checkout` |
| `PUT`  | `/api/v1/admin/organizations/{id}/plan`       |

### Administration

| Method | Path                                       |
| ------ | ------------------------------------------ |
| `GET`  | `/api/v1/admin/events/dead-letters`        |
| `POST` | `/api/v1/admin/events/dead-letters/replay` |

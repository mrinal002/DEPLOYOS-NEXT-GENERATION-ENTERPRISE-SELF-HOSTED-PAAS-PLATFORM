# Operations

| Task                   | Command                                        |
| ---------------------- | ---------------------------------------------- |
| Check health           | `deployos status`                              |
| Follow logs            | `deployos logs api`                            |
| Apply changed settings | `deployos up`                                  |
| Back up                | `deployos backup [--with-storage] [--keep 14]` |
| Restore                | `deployos restore FILE`                        |
| Upgrade                | `deployos upgrade --url BUNDLE_URL`            |
| Remove, keep data      | `deployos uninstall`                           |
| Remove everything      | `deployos uninstall --delete-data`             |

Settings are in `/etc/deployos/deployos.env`. [.env.example](../.env.example) describes each one.

## Backups

A platform backup holds the database, settings and certificates. **It does not hold your apps' databases and volumes.** Back those up from the dashboard; `--with-storage` adds the resulting files. Schedule backups yourself and copy them to another machine:

```
15 3 * * * root /usr/local/bin/deployos backup --with-storage
```

To move to a new server, install DeployOS there and restore the file. Test this before you need it.

## Monitoring

Grafana listens only on the server. Open a tunnel with `ssh -L 3001:127.0.0.1:3001 root@SERVER`, then go to http://localhost:3001 and sign in as `admin` with `GRAFANA_PASSWORD` from the settings. Alerts go nowhere until you add a contact point in Grafana. Traces need an external collector, set with `OTEL_EXPORTER_OTLP_ENDPOINT`.

## Rotating the encryption key

Add a key to the end of `ENCRYPTION_KEYS` (`v1:…,v2:…`) and run `deployos up`. New values use the last key. Keep old keys, because older values still need them.

## Problems

| Symptom                      | Look at                                                               |
| ---------------------------- | --------------------------------------------------------------------- |
| Deployment stays queued      | **Servers**: is one online with the build role and not draining?      |
| Build stops without an error | It probably ran out of memory. Raise `BUILD_MEMORY_MB`                |
| Health check fails           | The app must listen on `0.0.0.0` and on `PORT`                        |
| No certificate               | DNS must point here and port 80 must be open. `deployos logs traefik` |
| Server offline               | `docker logs deployos-agent` on that server                           |
| Events not delivered         | `GET /api/v1/admin/events/dead-letters`, then replay                  |

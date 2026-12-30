# Upgrading and rolling back

Read the [changelog](../CHANGELOG.md), then run:

```bash
sudo deployos upgrade --url https://YOUR-DOMAIN/deployos.tar.gz
```

From source, use `sudo deployos upgrade --source /path/to/checkout`.

The command checks the download, makes a backup, runs migrations and replaces DeployOS. Running apps are not restarted, but the dashboard and API are away for a short time. If the new version does not become healthy, the old one is started again.

## Extra servers

Upgrade agents after the main server:

```bash
curl -fsSL https://deploy.example.com/worker-install.sh | sudo bash -s -- --upgrade
```

## Going back later

Upgrade to the older bundle. This works between neighbouring versions, because migrations only add to the database. If that is not enough, `deployos restore FILE` returns to the backup made before the upgrade and loses everything since then.

## Rule for contributors

A migration must keep the previous version working. Remove or rename a column only in the release after the last one that reads it.

## Releasing

Add a section to `CHANGELOG.md`, then push a tag such as `v0.2.0`. The release workflow tests, publishes images for x86 and ARM, and attaches the bundle and `install.sh`.

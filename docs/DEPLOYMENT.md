# Production deployment

## Main server

1. Get a server: Ubuntu 24.04 or Debian 12, 4 CPUs, 8 GB of memory and 80 GB of disk is a comfortable start. The minimum is 2 GB of memory and 15 GB of free disk.
2. Create DNS `A` records for `deploy.example.com` and `*.apps.example.com`. Use a separate domain for apps if you can, so apps cannot set cookies for the dashboard's domain.
3. Open ports 80 and 443. Nothing else needs to be public.
4. Run the installer, as shown in the [README](../README.md).
5. Open `/setup` and enter the setup token.
6. Copy `/etc/deployos/deployos.env` somewhere safe. It holds the key that decrypts all secrets.
7. Optional: set up [GitHub](GITHUB_APP.md) and `SMTP_URL`, then run `deployos up`.

`install.sh --http` makes a plain HTTP test installation without a domain. Do not put real secrets in it.

The installer downloads Docker from get.docker.com if it is missing.

## More servers

Servers need a private network with the main server, because app traffic between them is plain HTTP. A provider network or WireGuard works.

1. Set `REGISTRY_URL` if apps should run on a different server than the one that built them, and put its credentials in `/etc/deployos/docker/config.json` on each server.
2. In the dashboard, open **Servers**, choose **Add server** and run the command it shows on the new server.
3. For untrusted code, give one server only the `build` role and the others only `runtime`.

Without a registry, an image exists only where it was built, so a service stays on that server.

## Object storage

RustFS runs on the main server by default. For backups that survive losing the server, point the `S3_*` settings at an external service.

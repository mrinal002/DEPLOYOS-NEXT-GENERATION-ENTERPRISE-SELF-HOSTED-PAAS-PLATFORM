# GitHub App

Needed for private repositories, deploy on push, pull request previews, commit statuses and sign-in with GitHub. Public repositories work without it.

1. Open **GitHub → Settings → Developer settings → GitHub Apps → New GitHub App**.
2. Fill in, with your own address:

| Field                                          | Value                                                    |
| ---------------------------------------------- | -------------------------------------------------------- |
| Homepage URL                                   | `https://deploy.example.com`                             |
| Callback URL                                   | `https://deploy.example.com/api/v1/auth/github/callback` |
| Request user authorization during installation | On                                                       |
| Webhook URL                                    | `https://deploy.example.com/api/v1/webhooks/github`      |
| Webhook secret                                 | Output of `openssl rand -hex 32`                         |

3. Repository permissions: **Contents** read, **Metadata** read, **Pull requests** read, **Commit statuses** read and write. Account permission: **Email addresses** read.
4. Subscribe to **Push** and **Pull request**.
5. Create the app, generate a client secret and a private key, and add to `/etc/deployos/deployos.env`:

```
GITHUB_APP_ID=123456
GITHUB_APP_SLUG=the-name-in-the-app-address
GITHUB_CLIENT_ID=...
GITHUB_CLIENT_SECRET=...
GITHUB_WEBHOOK_SECRET=...
GITHUB_PRIVATE_KEY=output of: base64 -w0 key.pem
```

6. Run `deployos up`, then choose **Connect GitHub** under **Settings → Git**.

DeployOS never stores repository tokens. It asks GitHub for a short-lived, read-only token for one repository when a build starts, and the build itself cannot see it. Previews are not made for pull requests from forks, because they would run a stranger's code with your variables.

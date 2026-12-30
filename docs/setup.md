# Setup

Done once by a maintainer with access to the Cloudflare account that holds
`submersion.app` and to the `submersion-app` organization. Start with a scratch
repository in the organization (issue types belong to organizations, so a personal
repository does not work) and switch to the real one at the end.

## 1. GitHub App

Create it under the organization's settings, Developer settings, GitHub Apps:

- Webhook URL: `https://report.submersion.app/v1/github/webhook`, with a new
  random secret.
- Repository permissions: **Issues, read and write**. Nothing else.
- Subscribe to events: **Issues**.
- Only on this account.

Generate a private key, then install the App on the scratch repository only. Note
the App ID, the App's name in its address (`github.com/apps/<slug>`) and the
installation ID, which is the number at the end of the address
of the installation's settings page.

## 2. Database

```bash
npm ci
```

```bash
npx wrangler login
```

```bash
npx wrangler d1 create report-relay
```

## 3. Configuration

In `wrangler.toml`, set `database_id`, `GITHUB_APP_ID`, `GITHUB_APP_SLUG`,
`GITHUB_INSTALLATION_ID`, and for now `GITHUB_REPOSITORY` to the scratch repository. Commit it; none of
these is a secret.

## 4. Deployment

Create a Cloudflare API token from the template "Edit Cloudflare Workers", limited
to the account and to the zone `submersion.app`, and add the permission
**D1, Edit**. Save it in this repository as the Actions secret
`CLOUDFLARE_API_TOKEN`, and the account's ID as `CLOUDFLARE_ACCOUNT_ID`.

Run the workflow **Deploy**. It tests, updates the database and creates the
Worker with its domain. Later deployments are the same workflow.

## 5. Worker secrets

The Worker refuses reports until these are set. GitHub's key has to be converted
to PKCS #8 first; this does it without leaving a copy on the disk:

```bash
openssl pkcs8 -topk8 -nocrypt -in downloaded-key.pem | npx wrangler secret put GITHUB_APP_KEY
```

The webhook secret from step 1:

```bash
npx wrangler secret put GITHUB_WEBHOOK_SECRET
```

A random key for the hashes. Changing it later makes the relay forget every token
and block:

```bash
openssl rand -hex 32 | npx wrangler secret put HASH_KEY
```

Delete the downloaded key file afterwards.

## 6. Labels

Create `reported-in-app` and `reporter-blocked` in the scratch repository and in
`submersion-app/submersion`.

## 7. End-to-end check

```bash
npm run send-test -- https://report.submersion.app
```

- [ ] The issue has the type Bug and the label `reported-in-app`.
- [ ] Nothing in it is linked, formatted or notified.
- [ ] Sending it twice made one issue (the script checks this).
- [ ] The App's settings, Advanced, show the webhook deliveries answered with 204.
- [ ] After closing the issue, `/v1/reports/status` with the printed token says
      `closed`.
- [ ] The label `reporter-blocked` adds a row to the table `blocks`, and removing
      it deletes that row:
      `npx wrangler d1 execute report-relay --remote --command "SELECT * FROM blocks"`

## 8. Going live

Install the App on `submersion-app/submersion` and remove the scratch repository
from the installation. Forget the trial reports, whose issue numbers would
otherwise point at real issues:

```bash
npx wrangler d1 execute report-relay --remote --command "DELETE FROM reports; DELETE FROM blocks"
```

Set `GITHUB_REPOSITORY` to `submersion-app/submersion`, commit it and run
**Deploy** again. Then a change in the app sets its relay address.

If the repository is ever renamed or moved, change `GITHUB_REPOSITORY` too. Until
then the relay publishes nothing.

## 9. Debug logs

The app offers to send a log once it has a public key. Create the pair on the
machine that is to read logs:

```bash
npm run log-key
```

It prints the public key, which is not a secret, and the path of the file with the
private one. Keep a copy of that file in a password manager: nobody can recover the
logs without it. Another maintainer creates their own pair, and the app seals each
log for all the public keys it has.

Add the public key to `maintainerLogKeys` in the app. Then try it, with the relay
pointed at a repository where a test issue does no harm:

```bash
npm run send-test -- https://report.submersion.app --log
```

- [ ] The issue says that a log was sent, and does not show it.
- [ ] The `npm run log` command that the script prints shows the log.
- [ ] After `/v1/reports/delete` with the printed token, it says there is none.

To retire a key, remove it from the app, and keep the file for 90 days after the
last app version that had it is out of use.

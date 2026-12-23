# Report relay

Lets people report a problem or ask for a change from inside the
[Submersion](https://github.com/submersion-app/submersion) app without a GitHub
account. The app sends the report here, and this service publishes it as an issue
or a comment on GitHub.

It is a [Cloudflare Worker](https://developers.cloudflare.com/workers/) with a D1
database, small enough for the free plan.

## What it keeps

Report text is passed on to GitHub and never stored or logged. The database holds:

| Data | Kept until |
|---|---|
| Report ID, hashes of its token, its text and the installation ID, issue or comment number, times, state | 30 days after the issue is closed or the report is removed in the app. 30 days after sending if it never reached GitHub |
| Hash of the installation ID and the issue or comment number of a block | The block is lifted |
| Counters by hash of the IP address or installation ID | Less than 24 hours |

Hashes of tokens, installation IDs and IP addresses are keyed with a secret.

## Limits

Five published reports a day for each installation, ten for each IP address, and a
hundred requests a day for each IP address. All three are variables in
[wrangler.toml](wrangler.toml).

## Blocking abuse

- **An issue:** add the label `reporter-blocked`. The installation that opened it
  can publish nothing more. Removing the label lifts the block.
- **A comment:** `npm run block -- comment <id>`, and the same with
  `--remove` to lift it. The ID is the number after `#issuecomment-` in its link.
  It works while the report's record exists.

To take down abusive text without lifting the block, delete the issue and leave
the label on it. `npm run block -- issue <number> --remove` lifts it later.

## Development

```bash
npm ci
npm test
npm run check
```

The tests run in the real Workers runtime with a local database; GitHub is a fake.
`test/fixtures/format_v1.json` is shared with the app, which shows people the
exact public text before they send it. A change to that text needs a new format
version in both places.

[docs/setup.md](docs/setup.md) describes the deployment.

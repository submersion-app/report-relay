# Report relay

Lets people report a problem or ask for a change from inside the
[Submersion](https://github.com/submersion-app/submersion) app without a GitHub
account. The app sends the report here, and this service publishes it as an issue
or a comment on GitHub.

It is a [Cloudflare Worker](https://developers.cloudflare.com/workers/) with a D1
database, small enough for the free plan.

## What it keeps

Report text is passed on to GitHub and never stored or logged. A debug log that
someone chose to send with a report never goes to GitHub: the app seals it for the
maintainers' keys, and the relay stores what it cannot read. The database holds:

| Data | Kept until |
|---|---|
| Report ID, hashes of its token, its text and the installation ID, issue or comment number, times, state | 30 days after the issue is closed or the report is removed in the app. 30 days after sending if it never reached GitHub |
| Sealed debug log, its size and time | 90 days after sending at most. Sooner: at once when the report is removed in the app, and with its report's record |
| Hash of the installation ID and the issue or comment number of a block | The block is lifted |
| Counters by hash of the IP address or installation ID | Less than 24 hours |
| Hash of a removed report's token, which stops a send still on its way | 24 hours at most |

Hashes of tokens, installation IDs and IP addresses are keyed with a secret.
Cloudflare can restore the database to an earlier time for 7 days on the free plan
and 30 days on a paid one, so deleted data is gone for good after that.

## Limits

Five published reports a day for each installation, ten for each IP address, and a
hundred requests a day for each IP address. A sealed log may have 512 KB, and all of
them together 300 MB; past either, the app offers to send the report without its log.
All five are variables in [wrangler.toml](wrangler.toml).

## Blocking abuse

- **An issue:** add the label `reporter-blocked`. The installation that opened it
  can publish nothing more. Removing the label lifts the block.
- **A comment:** `npm run block -- comment <id>`, and the same with
  `--remove` to lift it. The ID is the number after `#issuecomment-` in its link.
  It works while the report's record exists.

To take down abusive text without lifting the block, delete the issue and leave
the label on it. `npm run block -- issue <number> --remove` lifts it later.

## Reading a debug log

An issue whose Environment says "Debug log: sent privately to the maintainers" has
one. On a machine with the private key and access to the Cloudflare account:

```bash
npm run log -- 6301 --out ~/Downloads/crash.txt
```

Without `--out` it prints the log. With it, the file must be outside any git checkout,
so that nobody commits it by mistake. Where an issue has several logs, from comments,
it lists their references to choose from. If it finds none although the issue names
one, use the reference at the end of the report, such as `R-1A2B3C4D5E6F`: when
GitHub's answer got lost, the relay links log and issue up to two days later.

Delete saved copies when the issue is resolved, and never post a log or parts of it
that could identify someone.

[docs/setup.md](docs/setup.md#9-debug-logs) describes the keys.

## Development

```bash
npm ci
npm test
npm run check
```

The tests run in the real Workers runtime with a local database; GitHub is a fake.
The files in `test/fixtures` are shared with the app, which shows people the exact
public text before they send it, and seals the logs. A change to that text or to how
a log is sealed needs a new version in both places.

[docs/setup.md](docs/setup.md) describes the deployment.

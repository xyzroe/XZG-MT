# 🏷️ Releases and announcements

## How a release is made
1. Merge PRs into `main` with Conventional Commit titles (`feat:`, `fix:`, `docs:`, `ci:` ...).
   [Release Drafter](../.github/release-drafter.yml) (`draft-release-notes.yml`) labels them and keeps a **draft**
   release with the next patch version (`v$NEXT_PATCH_VERSION`) and the list of merged PRs. The draft is only the
   notes; it is not published by hand.
2. Push a tag `vX.Y.Z` on `main` (`git tag vX.Y.Z origin/main && git push origin vX.Y.Z`). `build-binaries.yml` then:
   - bumps `web-page/package.json` and `xzg-multi-tool-addon/config.json` to `X.Y.Z`, prepends the draft notes to
     `xzg-multi-tool-addon/CHANGELOG.md` and commits `chore(release): bump version to X.Y.Z` to `main`;
   - builds the web page and deploys it to the `web` branch (GitHub Pages, <https://mt.xyzroe.cc>);
   - builds the Go bridge binaries and the Docker images;
   - publishes the GitHub release `vX.Y.Z` with the draft notes and the binaries;
   - calls `notify-release.yml` (announcement, below).
3. Do not edit the version files by hand.

## Announcements (Telegram and Discord)
`.github/workflows/notify-release.yml` + `tools/release/notify_send.py`, the same as in xyzroe/XZG.
- Runs after the release job of a tag build, when a person publishes a release (`released`), or by hand
  (Actions -> Release Notification -> Run workflow: tag (empty = Latest), target, **dry_run**).
  Prereleases and `nightly` are refused (`tools/release/notify_tag.sh`).
- Text: `.github/announcements/<tag>.md` if present, else the release notes. A link to the web tool and to the release
  is added.
- Telegram: posted into the forum topic `TELEGRAM_THREAD_ID` (a rejected topic fails the job, never falls back to
  General), machine-translated into Russian with DeepL (English if no key / translation fails), as a rich message
  (fallback: `sendMessage` HTML split at 4096 chars).
- Discord: one webhook message with embeds.
- Timeouts, HTTP 429 and 5xx are retried for about 19 minutes; the two messengers run as independent matrix jobs.

| Name | Kind | Use |
| :-- | :-- | :-- |
| `TELEGRAM_BOT_TOKEN` | secret | bot token |
| `TELEGRAM_CHAT_ID` | secret | chat id |
| `TELEGRAM_THREAD_ID` | variable (a secret of the same name also works) | forum topic id |
| `DEEPL_API_KEY` | secret, optional | DeepL API Free key for the Russian text |
| `DISCORD_WEBHOOK` | secret | Discord webhook URL |

Offline tests (no network): `python3 tools/test/notify_send_test.py` and `bash tools/test/notify_tag_test.sh`.
Local dry run: `DRY_RUN=1 GITHUB_REPOSITORY=xyzroe/XZG-MT TELEGRAM_BOT_TOKEN=x TELEGRAM_CHAT_ID=x TELEGRAM_THREAD_ID=14 python3 tools/release/notify_send.py telegram v0.4.6 notes.md`.

# Daily GitHub PR digest

The production bot (`PRODUCTION=TRUE`) schedules a deterministic digest at **12:00
UTC every day** (`0 0 12 * * *`, explicit `Etc/UTC`; unaffected by DST). It starts
scheduling after Discord is ready, does not post on startup, and does not catch up
missed runs while offline. No LLM or external/Hermes cron is involved.

## Configuration and permissions

- Supply `GITHUB_TOKEN` through the existing production secret injection (see
  [Docker runtime secrets](docker-secrets.md)); local runs use dotenv. Never commit
  the token. A missing/blank token disables the digest and logs a configuration error.
- Prefer a fine-grained PAT owned by an account with access to Team-Sneakymouse,
  resource owner **Team-Sneakymouse**, **all repositories**, **Pull requests: Read
  and write** (write is needed for the Merge buttons), **Contents: Read and write**
  (merging requires it), **Actions: Read** (push tracking lists a run's jobs to detect
  docs-only runs, see [push-tracking.md](push-tracking.md#docs-only-runs)) and the
  automatically included **Metadata: Read** permission. Obtain organization
  approval where required. A classic PAT needs `repo` for private repositories and
  SSO authorization if the organization requires it.
- The bot enumerates every repository GitHub exposes to that token, including
  private repositories, then all open PRs, including drafts. Token/account access
  determines coverage: repositories hidden from the token cannot be detected.
- Discord destinations: the digest and new issue alerts go to **808030927937994772**,
  new PR alerts to the [dev update thread](https://discord.com/channels/391355330241757205/1561330944395313255)
  (**1561330944395313255**). The bot needs View Channel, Send Messages (in Threads)
  and Read Message History there. **Private repository names, PR titles, authors and
  links will be visible to everyone who can read them**; ensure this audience is
  intended.

## Behavior and failures

Results are sorted by repository name and PR number and grouped by repository.
Each PR is a Components V2 section with its link on the left and a **Merge** button
on the right (**Open draft** for drafts). Mentions are disabled. Long text is safely
shortened; complete PR links are retained. Messages respect the Components V2 limits
(40 components, 4,000 characters of text), so about 12 PRs fit per message, and
repository headings repeat across messages.
Unchanged PRs are included again each day; an empty snapshot sends nothing.

Every repository/PR page is fetched and validated before sending anything. Any
GitHub failure (including authorization, rate limits, timeout or invalid response)
aborts the whole digest and logs a separate `GithubPrStatus: collection failed`
error, never an empty or partial snapshot. GitHub requests have a 15-second timeout
and redirects disabled. Raw error objects/headers are not logged to protect tokens.

Discord delivery is sequential, not atomic. Each message is labeled **Part X/N**
so an interrupted delivery is identifiable as incomplete; a delivery error logs
how many parts were sent and stops the remaining parts. There are no automatic
retries that might duplicate messages; the next day collects a fresh snapshot.
An in-process guard prevents overlapping runs. Run one production bot instance;
there is no distributed scheduler lock. GitHub pagination is not an atomic snapshot
if repositories/PRs change during collection.

## Merge buttons

The button custom id is `ghpr-merge:<repo>:<number>` (the organization is implied);
the bot keeps no state, so buttons keep working across restarts. A repository name
too long for the 100-character custom id is cut and marked `~`; on click the bot
looks up the organization's repositories and merges only if exactly one name
starts with that prefix, otherwise it refuses and says so.

Members with the **Tech Team** role (`816744626751799366`) or the Administrator
permission may merge. Clicking merges the PR with GitHub's default merge method and
edits the digest message in place: only that button is replaced by a grey, disabled
**Merged by <user>**. Failures (not mergeable, conflicts, missing token permission,
already merged) are reported privately to the clicker and leave the message unchanged.

## Automatic updates

GitHub events keep the PR rows in digests and new PR alerts current. An event looks
through the latest 100 messages of the digest channel and the latest 500 of the dev
update thread, where every push posts a message too (no message IDs are stored), and
updates the row of that PR in each of them; older messages stay as they are.

| Event | Effect on the row |
|---|---|
| `pull_request`: closed, reopened, converted to draft, ready for review, edited, new commits | Title, `[DRAFT]` prefix and button follow the live state, as in [Refreshing a digest message](#refreshing-a-digest-message) |
| `pull_request_review` or `issue_comment` with a verdict from our PR reviewer | The button for the live state and the verdict |
| `status` with the context `MotherMouse review`, pending | Green but disabled **Merge (in review)**; grey is kept for finished PRs |
| `status` with the context `MotherMouse review`, finished | The button for the live state and the verdict |

Our own PR reviewer (kept in LoM Operations) reviews a PR when it is opened, reopened or
marked ready, and again when a team member comments `/review`. It posts as the GitHub user
`MotherMouse`, the bot's own account, and starts the text with a marker:

```
<!-- pr-review {"v":1,"verdict":"block","head":"<40-character commit SHA>"} -->
```

| Verdict | Meaning | Posted as | Button |
|---|---|---|---|
| `block` | At least one critical or major finding | PR review | Red **Merge anyway**, which merges like **Merge** |
| `pass` | Nothing critical or major | PR review | **Merge** |
| `incomplete` | The review did not finish | PR review | **Merge** |
| `skipped` | Usage limit reached, not reviewed | PR comment | **Merge** |
| `failed` | Reviewer error, not reviewed; `head` is `null` | PR comment | **Merge** |

The latest marker by time wins, across reviews and comments. A marker counts only at the
very start of a text written by `MotherMouse`; markers with an unknown version or verdict
are ignored. The daily digest and manual refresh show the verdict too, at two extra
requests per open PR.

The reviewer does not review again after a push, so a push counts as the fix: once the PR's
head differs from the marker's `head`, the button is a green **Merge** again. This includes
commits pushed while the review was running.

The reviewer also sets the commit status `MotherMouse review` on the PR's head: `pending`
while the PR waits in line or is in review, then `success` or `failure`. Only `pending`
disables the button; CI checks and other statuses do not. The verdict is always taken from
the marker, which is posted just before the final status. The status event names no PR, so
the bot looks up the repository's open PRs at that commit. A push moves the PR to a commit
without a status, which ends the block.

Pending reviews are kept in memory, from the events alone, so the token needs no access to
commit statuses. They are forgotten when the bot restarts, and a review counts as pending
for at most 30 minutes. A button still disabled after that comes back with the PR's next
event or a manual refresh.

Posting and editing PR messages runs one task at a time, so simultaneous events,
clicks and refreshes never overwrite each other. A Merge click is remembered in
memory, so the PR's other messages also name the Discord user instead of the bot's
GitHub account. If GitHub or Discord fails, the delivery returns 503 and can be
redelivered by hand.

The organization webhook must have the **Pull requests**, **Pull request reviews**, **Issue
comments** and **Statuses** events enabled.

## New PR alerts

When a PR is opened in any Team-Sneakymouse repository, the bot posts a single-PR
message in the dev update thread: **New pull request in <repo>** followed by the same row
as in the digest (link, title, author, Merge or Open draft button). Only the
`opened` action is announced; other actions at most update existing messages. PRs
opened by Dependabot (`dependabot[bot]`) are not announced; they still appear in the
daily digest, which has no exclusions. Other bots are announced.

The alert arrives through the organization webhook that also drives push tracking
(`POST /github`, see [push-tracking.md](push-tracking.md#github-webhook)), which
must have the **Pull requests** event enabled. It shares that route's signature check
and delivery deduplication, so it needs the push-tracking database; a redelivery
never posts twice. If posting to Discord fails, the delivery is released and returns
503, so it can be redelivered by hand from GitHub.

## New issue alerts

When an issue is opened in any Team-Sneakymouse repository, the bot posts a card in
the digest channel: a green container with the repository, `#number · title`, the
author (with their GitHub avatar), up to five labels, the start of the description
as a quote, and an **Open issue** link button. The refresh command does not apply to
it. Only the `opened` action is announced.

The description excerpt is at most 300 characters and 8 lines, ending in `…` when
cut. Issue template comments (`<!-- … -->`) are dropped. Bold, italics, code and
lists render as on GitHub; headings and masked links (`[text](url)`) are shown as
plain text, and mentions and HTML are neutralised like everywhere else. Issues
without a description show "No description provided." Avatars are only shown from
`avatars.githubusercontent.com`.

Issue alerts use the same webhook route, deduplication and failure handling as PR
alerts; the organization webhook must also have the
**Issues** event enabled.

## Refreshing a digest message

Works on digest messages and on new PR alerts. Rows normally update by themselves
([Automatic updates](#automatic-updates)); this catches up after missed events.

Right-click a digest message → **Apps → Refresh PR status** (registered in the
RawbTV guild; run `registerCommands.ts` after deploying). Anyone may use it. Only
the clicked message is refreshed; other parts of the same digest are left alone.

Each PR row is identified by the PR link in its text, then its button is rebuilt
from GitHub's live state: **Merge** (open), **Open draft** (draft; the title and
`[DRAFT]` prefix follow the live state too), grey disabled **Merged by <user>**, or
red disabled **Closed by <user>**. A row that already says *Merged by* is kept as is (merging is
final), so the Discord user recorded by the Merge button stays; otherwise the GitHub
login is used (`merged_by` of the PR, `closed_by` of its issue, which costs one
extra request per closed PR). Reopened PRs get their Merge button back.

Every lookup finishes before the message is edited; any GitHub failure leaves the
message untouched and is reported privately. The message is re-read just before the
edit so a Merge click during the lookups is not overwritten.

## Verification

```sh
bun test
bun run typecheck
bunx biome check src/GithubPrStatus.ts tests/GithubPrStatus.test.ts
```

Tests use fixtures and a loopback HTTP server, not production GitHub/Discord
credentials. After deployment, verify token repository coverage, destination
permissions, and the first scheduled noon-UTC delivery in production.

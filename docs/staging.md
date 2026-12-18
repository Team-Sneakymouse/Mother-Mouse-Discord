# `/staging`

Staging's plugin jars are managed by
[lom-release](https://github.com/Team-Sneakymouse/lom-release): `plugins.txt` lists every jar by
Maven coordinate, and every push to its `main` runs the **Apply to Staging** workflow
(`staging.yml`), which puts that set on Staging and restarts it when something changed. `/staging`
drafts changes to `plugins.txt` from Discord, commits a draft as one commit, so Staging restarts
once, and reports how the run went. It is registered in the RAWBTV
server only.

## Who can use it

`/staging` defaults to Administrators, like `/plugins`. Discord applies the server's command
permission overrides, so copy the role overrides that `/plugins` has to `/staging` in **Server
Settings → Integrations → Mother Mouse**. Outside RAWBTV the command refuses.

## Subcommands

`set`, `update` and `remove` only change the requester's **draft**; nothing reaches lom-release
until `commit`. Each requester has their own draft, keyed by plugin: a later change to the same
plugin replaces the earlier one. Drafts live in the bot's memory, so a bot restart drops them.
Every draft reply lists the draft.

- **`set plugin version`** drafts a plugin at any published version, newer or older. It can also
  add an in-house plugin (`io.github.team-sneakymouse`) that isn't on the list yet. Third-party
  plugins (`com.sneakyrp.thirdparty`) that are already on the list can change to another version in
  the `thirdparty` repository; adding a third-party plugin is refused, because uploading new
  third-party jars is an ops job. Setting a plugin to the version on the list takes it out of the
  draft.
- **`update`** drafts every plugin Staging runs (`plugins.txt` minus the `disable` lines in
  `servers/staging.txt`), in-house and third-party, at the newest version in its
  `maven-metadata.xml`. Plugins already in the draft keep their drafted change. A plugin whose
  versions can't be read keeps its version, and the reply names it.
- **`remove plugin`** drafts removing an in-house plugin. Third-party plugins are refused (ops job),
  and so is a plugin that a `servers/*.txt` overlay disables: the overlay would become invalid. The
  reply names the overlay. Removing a plugin the draft adds takes the add out of the draft.
- **`commit`** commits the draft to lom-release `main` as one commit and clears it. Changes the
  list already has by then are left out; if nothing is left, nothing is committed.
- **`discard`** drops the draft.
- **`status [plugin]`** shows the draft and the latest Apply to Staging run: its state, commit, the
  report's Result line when it has finished, and a link. With a plugin it also shows the plugin's
  line in `plugins.txt` (or that it isn't on the list) and the newest published version if that
  differs.

Autocomplete offers the plugins on the list (both groups) and, for `set`, the in-house artifacts in
Maven that aren't on the list, marked **add**. Versions come from the artifact's
`maven-metadata.xml`, newest first, without snapshots, with the version on the list marked
**current**. The Maven listing is cached for five minutes, version lists and `plugins.txt` for a
minute; a submitted command reads them fresh. Autocomplete answers within Discord's three seconds,
or with an empty list.

When drafting, `set` checks that the version is published, and for an in-house add that the
POM's `sneakyrp.deployment.type` includes `paper-plugin` (Staging runs Paper).

## Committing

The bot commits to lom-release `main` through the GitHub contents API, with the file's blob sha.
The draft's changes are applied to the current file in one edit: a version change touches only the
coordinate on the plugin's line, an add inserts one line at its
case-insensitive sorted place within its group, and a remove deletes the one line; every other line,
comment and blank line stays as it was. If `main` moved in the meantime, the bot reads the file
again and re-applies the draft, up to five times, waiting a little longer before each retry. If
the commit fails, the draft is kept. A third-party plugin removed from the list meanwhile is not
added back.

The commit message names a single change (`SneakyMisc 2026.12.17-aaa → 2026.12.18-bbb`,
`Add SneakyFoo 2026.12.18-ccc`, `Remove SneakyFoo`); for several it says `N plugin changes` and
lists each in the body. The public message lists up to 20. The body names the requester:
`Requested in Discord by <display name> (@<username>) via /staging.`

## Following the run

Refusals and status replies are only visible to the requester. After a commit the bot posts a
public message with the change, its commit link and any warnings, checks the run every
20 seconds and edits that message when its state changes. The edits use the bot's token, so they keep working
after the interaction's 15 minutes. When the run finishes, the message shows:

- **OK** or **FAILED** with the outcome from the `### Result` line of the release tool's report,
  read from the `apply` job's log, and a link to the run. A run that changed nothing reports
  **OK**: nothing to change, without restarting Staging.
- On drift, that someone changed Staging by hand outside lom-release, that nothing was applied,
  and up to ten of the differences.
- When the job failed before the tool reported (for example while fetching secrets), **FAILED**
  with the failed job and step.
- When the run was cancelled (usually because a newer run queued behind it: GitHub cancels the
  older pending run in the workflow's concurrency group), a note saying so, and the outcome of the
  newest later run on `main`, which includes the change.

The bot stops following after two hours and says to use `/staging status`. Following lives in
memory only: a bot restart drops it, and the message keeps its last state. `/staging status` shows
the outcome then.

## Warnings

The draft reply and the public message after the commit carry these warnings; none of them blocks
the commit.

- **Downgrade**: the chosen version was published before the current one. A jar older than the
  database migrations it already recorded refuses to start, so the run's health check may fail;
  the Result line then says so.
- **Database**, for an in-house add: the bot downloads the jar and lists its zip central directory.
  If it holds `db/migrations/V*.sql` scripts, the plugin uses SneakyDB migrations and an operator
  must create its schema in Staging's database first (team-development-policy
  `policy/database-migrations.md`), or the plugin won't start. If the jar can't be read, the
  warning says it couldn't check.

## What it can't do

- Add or remove third-party plugins, or upload jars to `thirdparty`.
- Change `servers/*.txt` overlays, or run the workflow's **adopt** or **accept-new-errors** modes.
- Change any server other than through lom-release. `/plugins update` never offers a server that
  lom-release manages (see [reposilite-webhook.md](reposilite-webhook.md#servers-managed-by-lom-release)).

## Configuration

- `GITHUB_TOKEN` needs **Contents: Read and write** and **Actions: Read** on lom-release (see
  [github-pr-status.md](github-pr-status.md#configuration-and-permissions) for the token itself).
  Without it, `/staging` replies with a configuration error.
- `MAVEN_USERNAME` and `MAVEN_PASSWORD` (see [reposilite-webhook.md](reposilite-webhook.md)) need
  read access to `thirdparty`'s metadata as well as the in-house repository `MAVEN_REPOSITORY`. If
  `thirdparty` answers 401 or 403, third-party changes say "Mother Mouse can't read the thirdparty
  Maven repository yet"; in-house changes keep working.
- The repository, workflow file, `thirdparty` repository and group are constants in code.

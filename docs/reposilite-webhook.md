# Automatic dev-server deployments

In production, the bot receives `POST /reposilite`. Configure the same secret as
`REPOSILITE_WEBHOOK_TOKEN` on the publisher and bot (production Infisical folder
`/MotherMouse`). Bearer authentication is required. The event header must match
the payload's UUID. Keep the existing `PELICAN_API_HOST`,
`PELICAN_APPLICATION_KEY`, and `PELICAN_CLIENT_KEY` configured.

Three optional variables in the same Infisical folder control how the bot reads
Maven (metadata, POMs, JARs and the artifact listing), for automatic uploads and
`/plugins update` alike. With both `MAVEN_USERNAME` and `MAVEN_PASSWORD` set,
those reads use HTTP Basic authentication; with either missing they stay
anonymous. The credentials are sent to the Maven server only, never to Pelican
or its upload URL. `MAVEN_REPOSITORY` (default `releases`) names the repository
read from. It must consist of letters, digits, `_` or `-`; any other value stops
deployments with an error.

Only main unclassified JARs in repository `releases` or `sneakymouse` (its new
name; both serve the same files), group `io.github.team-sneakymouse`, are
queued. The artifact is always read through `MAVEN_REPOSITORY`, whichever name
the event carries. Checksums, signatures, POMs, metadata, sources, javadoc,
other groups, other repositories, and snapshots receive 204 and are ignored.
The exact uploaded version's POM must explicitly declare
`sneakyrp.deployment.type` as a comma-separated list of `paper-plugin`,
`ignite-mod` and `velocity-plugin`, for example `paper-plugin,velocity-plugin`
for a JAR that runs on both. Unknown entries, empty entries, and combining
`paper-plugin` with `ignite-mod` make the whole property unsupported.
Exact-version events check this POM before fetching Maven version metadata;
artifacts without a supported property are ignored immediately.
Artifacts that are only `velocity-plugin` are also ignored here because there is
no dev proxy yet; deploy them manually (see [Velocity plugins](#velocity-plugins)).
Dual-platform artifacts are still deployed to Paper dev servers.

Targets must contain both case-sensitive phrases `Lords of Minecraft` and
`Dev Server` in their application API description. Servers that also contain
`Proxy` are never automatic targets. Paper plugins `sneakydb` and
`SneakyResourceOps` (exact, case-sensitive artifact IDs) additionally go to
servers whose description contains `Lords of Minecraft` and `Resource Builder`;
no other artifact is deployed to those automatically. The client API description is
checked again, against the phrases that selected the server, immediately before each upload.
Before adding or changing a scope, check it against the panel's real descriptions with
`bun tools/TestPelicanServers.ts`. It reads the Pelican credentials from a local `.env`,
so it runs on a developer machine only, never in CI or tests. Paper plugins that already have a
published JAR in `plugins/` go to `plugins/.update/`, because Paper only applies
staged updates for installed plugins. Plugins that are not installed yet go
straight into `plugins/`, and any staged copies of them in `plugins/.update/` are
deleted so a restart cannot replace the new install. Installed JARs are recognized
by exact published `<artifact>-<version>.jar` filenames (including the version
being uploaded), not prefixes or classifier JARs. Ignite mods go to `mods/`. Old
published copies in the destination are deleted only after verifying the new
upload. Installed Paper JARs remain for Paper's update mechanism. Configure
Paper's update folder as `.update`. This applies to automatic uploads and
`/plugins update` alike. No server is restarted.

### Load-order check

Before a Paper plugin is uploaded, by an event or `/plugins update`, the bot works out which plugins
the server loads at its next start (the JARs in `plugins/`, where one in `plugins/.update/` replaces
an installed one with the same plugin name) and refuses a JAR that closes a load-order loop there.
Paper reports such a loop as "Circular plugin loading detected" and sometimes crashes on it. A loop
that exists without the JAR does not count, so it blocks neither other plugins nor the JAR that
repairs it. The rules are Paper's, in `src/utils/PluginLoadOrder.ts`. lom-release checks its plugin
set by the same rules; both run the cases in `load-order-cases.json`, so change both copies together.

A refusal names the loop, the link that closes it and the usual fix, for example:

> **sneakyfoo** `2026.12.28-0123456789ab` was not delivered to Dev Main. It closes a plugin
> load-order loop: SneakyFoo → SneakyBar → MagicSpells → SneakyFoo (each waits for the next). The
> closing link is `SneakyBar` with `load: BEFORE` in SneakyFoo's `paper-plugin.yml`. Usual fix:
> `load: OMIT` with `join-classpath: true` there. Push the fix, or run `/plugins update` once another
> plugin's fix is delivered.

A refused event ends with the status `refused` and is not retried, so the push that repairs it is
not held up. Other servers still get the JAR. Only when an upload to another server failed is the
event retried, and then the refusing server is checked again: it takes the JAR if the loop is gone.

The bot reads only the descriptor out of each JAR on the server, with range requests, and remembers it
in `share/plugin-descriptors.json`, so a delivery only reads JARs that are new. The first delivery to
a server reads all of them and may wait for the panel's rate limit. The check takes at most
five minutes. A JAR that can't be read in that time, or at all, is left out of it: the delivery goes
through and its message names the JAR. A plugin that Paper won't load, because a plugin it requires is
missing, still counts.

Every request to the panel or Maven that is answered with "too many requests" waits as the answer
says, at most a minute at a time and three minutes in total.

Events are queued and deduplicated by ID in the table `discord_push_tracking.uploads`
(see [push tracking](push-tracking.md#storage)), so pending work and progress survive a bot
restart; an upload that was interrupted is repeated. Accepted events receive 202;
duplicates receive 200. A reused ID with a different payload receives 409.
Authentication failures receive 401, invalid payloads 400, and an unavailable queue or
missing token 503. Finished events are pruned after 30 days. If the database is
unavailable when the bot starts, the queue is kept in memory until the next restart, which
clears it.

Reposilite tries to deliver an event three times within a few seconds. An event sent while
the bot is down for longer is lost; use `/plugins update` for that plugin.

An accepted event starts the worker, which processes events in order until the queue is
empty or the next event waits for a retry. A five-second interval picks up due retries.
Publishers upload the POM just after the JAR, so while the
POM or metadata is not found, an event's first attempt looks again for up to 3.75 seconds
before it counts as failed.
Missing POMs or metadata and failed uploads are retried up to 12 processing attempts,
with delays from five seconds to five minutes. A delayed earlier event blocks later
events to prevent retries replacing a newer deployment. Targets are snapshotted on
the first successful lookup. Successful servers are skipped during subsequent
attempts. Manual and automatic deployments share temporary
server locks.

Best-effort notifications go to the dedicated [dev update thread](https://discord.com/channels/391355330241757205/1561330944395313255).
Uploads from a tracked push update that push's message (see [Commit history](#commit-history)); otherwise:
Each eligible upload event gets one message for its exact JAR version once
deployment preparation succeeds. POM, metadata, and target-discovery failures
before that point retry silently; terminal failures are logged. The bot
edits that message with retry progress, completion, or terminal failure instead of
sending separate start and completion posts. Later versions get new messages.
The bot reopens an archived thread and replaces a deleted message when possible;
it needs access to the thread and permission to send messages there. Notification
errors never prevent deployment. Message IDs are kept with the queued event.
Terminal failures are logged. Use `/plugins update` to deploy manually after
fixing a failed delivery, or publish a new artifact event.

## Servers managed by lom-release

`/plugins update` never offers a server whose plugin jars
[lom-release](https://github.com/Team-Sneakymouse/lom-release) manages (Staging, see
[`/staging`](staging.md)): such a jar would be drift there and fail the next run. The bot reads
lom-release's `servers/*.txt` overlays on `main` through the GitHub API with `GITHUB_TOKEN`,
collects their `server <identifier>` lines, and leaves those servers out of the server menu, the
reset and the release menu. It checks again right before uploading, because an older deployment
message can still hold such a server. If the overlays can't be read (no `GITHUB_TOKEN`, or GitHub
refuses), `/plugins update` refuses with that reason instead of offering servers that might be
managed. The token needs **Contents: Read** on lom-release. Automatic dev-server deployments don't
read the overlays.

## Velocity plugins

`/plugins update` also deploys POMs whose type list includes `velocity-plugin`.
Pelican servers whose description contains the case-sensitive phrase `Proxy`
(plus `Lords of Minecraft`) are treated as Velocity proxies. They only list and
accept releases that include `velocity-plugin`. Other servers only list and
accept releases that include `paper-plugin` or `ignite-mod`, so Velocity-only
releases never appear there. Dual-platform releases appear on both. The client
API description is checked again before each upload.

Velocity has no update folder, so artifacts deployed to a proxy go straight
into `plugins/`, and older published copies there are deleted after the upload
is verified. The
running proxy keeps using the JAR it already loaded. The new version is used
after you restart the proxy yourself. No restart is performed.

## Commit history

When the uploaded POM names its GitHub repository and commit, progress is shown on
that push's message instead (see [push tracking](push-tracking.md)), which already
lists the push's commits. The bot reads `<scm><url>` (falling back to the
project's `<url>`) and an immutable hash from `<scm><tag>` or the version suffix.
Only GitHub repositories in `Team-Sneakymouse` qualify; artifact names are not
assumed to match repository names. Uploads without that metadata, or whose commit
belongs to no tracked push, use the per-upload message described above, without
commit history.

The previous commit checkpoint file `share/reposilite-commits.json` is no longer
used and can be deleted.

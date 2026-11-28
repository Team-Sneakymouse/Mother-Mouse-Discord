# Bricktok memes

When Rawb reacts with **robRedGem** to a message in the memes channel (`1548080815903350894`), the bot puts that
message's images on Bricktok, the in-game phone's meme feed. The author still gets the red gem's Dragon Coins
([reward mail](reward-mail.md)); both run from the same reaction in `src/ReactionRewards.ts`. The memes part is
`src/BricktokMemes.ts`.

The images go into SneakyMobile's table `sneakymobile.memes` ([Team-Sneakymouse/SneakyMobile](https://github.com/Team-Sneakymouse/SneakyMobile),
`db/migrations/V001__init.sql`, `docs/postgres-cutover.md` "Memes") over the bot's PostgreSQL connection
(`postgresFromEnv()`). The table's trigger notifies the Minecraft servers, which load the meme at once; nothing needs
reloading. Without `PGHOST` nothing is stored and the bot logs why. There is only the live database; the bot never
writes to a dev one.

## What is stored

- **Sources:** every image attachment (and any attachment Discord gives no type), then every `http(s)` link in the
  text, once each. A link in `<…>` is taken exactly as written; a bare one loses trailing punctuation and Markdown
  (`**`, `_`, `~~`, `||`). Links that turn out not to be images (a Tenor page, a YouTube video) are ignored.
- **Formats:** decided by the bytes, not the name or the server's content type. PNG, JPEG and GIF are stored as they
  are (Bricktok shows a GIF's first frame); WebP is converted to PNG with Bun's built-in `Bun.Image`. Anything else,
  or anything over 8 MiB, is skipped with a log line.
- **Row:** `status = 'approved'`, `reviewed_by = 'rawb'`, `reviewed_at = now()` (the reaction is the approval),
  `submitted_by` = the author's Discord username, `creator` and `caption` NULL (Bricktok then shows a random creator
  and random tags). Removing the reaction changes nothing; reject or delete a meme in the table.
- **Path:** `<folder>/<message id>_<name>.<ext>`, sanitised the same way as the hand backfill of the earlier
  red-gemmed memes (2026-11), so both kinds of path look alike.
  - The folder is the author's Discord username with anything but letters, digits, `_`, `-` and `.` replaced by
    `_`, `..` collapsed and leading `_` and `.` removed (SneakyMobile skips such folders): `_achaka_` becomes
    `achaka_`. `admin` (any case) becomes `admin-user`, since `admin/` is hidden from the feed. A name with nothing
    left becomes `discord-<user id>`.
  - The name is the attachment's file name, or for a link the last segment of its URL path (URL-decoded), with every
    character outside `A-Za-z0-9._-` replaced by `_` and `..` collapsed (the table refuses it). Without one it is
    `image_<n>` or `link_<n>` (the n-th attachment or link).
  - The extension is lowercased and kept when it matches the stored type (`.JPEG` stays `.jpeg`), otherwise it is the
    type's own (`sticker.webp` is stored as `…_sticker.png`).
  - Two images of one message that end up with the same path get `_2`, `_3`, … The whole path, suffix included,
    stays within the table's 300 characters.
- **Duplicates:** an image whose sha256 is already in the table, under any path, is not stored again, and an existing
  path is never overwritten (`ON CONFLICT (path) DO NOTHING`). Rawb reacting again, or Discord delivering the reaction
  twice, stores nothing new. One statement both inserts and tells the three cases apart: stored, bytes already there,
  or path taken by other bytes. The sha256 check isn't a constraint: two different messages carrying the same image,
  gemmed at the same instant, could both go in; delete one by hand if it ever happens.

## Feedback

The bot reacts ✅ on the message when at least one image went in, or when every image was on Bricktok already. When
an image failed and none went in, there is no ✅. Failures are a download error, over 8 MiB, a WebP that wouldn't
convert, a failed insert, or the image's path already holding a different image (a link that now serves another
picture). The log says why for each image (`BricktokMemes: message <id>: …`); a failed insert goes to the error log
with the path. Nothing is ever thrown out of the listener.

## Links

Links are fetched the way SneakyMobile's `/sneakymobile bricktok upload` (`MemeUpload.java`) does it: `http` and
`https` only, every address of the host must be public (no loopback, private, link-local, CGNAT/NetBird
`100.64.0.0/10`, multicast or unique-local IPv6), redirects are followed by hand and checked the same way (at most 3),
8 MiB at most (by `Content-Length` and while reading), 20 s for the whole download, DNS lookups included.
Attachments are downloaded from Discord's CDN through the same path. As in SneakyMobile, the host is resolved for the
check and again by `fetch`: a host that changes its address between the two (DNS rebinding) could still reach a
private address. Only Rawb can trigger a download, and only an image response is ever stored.

## Access

- The PostgreSQL role needs `SELECT` and `INSERT` on `sneakymobile.memes`.
- The bot needs to see the channel, read its message history (for reactions on messages it hasn't cached) and add
  reactions (for the ✅). A missing ✅ permission is logged; the memes are still stored.

## Rollback

Reverting the change stops new memes; rows already stored stay. To take them out, delete them or set
`status = 'rejected'` (the servers drop them at once):

```sql
select path, submitted_by, created from sneakymobile.memes
where reviewed_by = 'rawb' and submitted_by is not null and created > '<deploy time>';
```

The hand backfill also used `reviewed_by = 'rawb'`, so check the `created` times before deleting.

## Tests

`tests/BricktokMemes.test.ts` covers the folder and path rules, the sources, the formats, the address guard and
downloads, and storing with a fake that keeps the insert's sha256 and path rules. Neither the Discord listener nor
real PostgreSQL is exercised; check those on the live bot after a deploy.

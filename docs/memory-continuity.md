# Memory and continuity

Saved chats and what Genius remembers: how to release it, go back, recover, and what is really proven. Checked on 26 December 2026 on
**synthetic data only** (an in-process Postgres with the migrations, a scripted model); saved designs and follow-ups were added on
27 December 2026 in the same way. No live data was read or written.

**Live project, probed on 27 December 2026** with the public key, asking only whether functions and tables exist: the probed objects of 1000, 1010
and 1020 exist (they answer "permission denied", made-up names answer "not found"). This does not prove that every trigger, policy and statement of
those files is in place; step 4 of the release does. The probed objects of **1030 and 1040 do not exist: they are not applied.**

## Migrations: 1000, then 1010, then 1020, then 1030, then 1040

| Order | File | What it adds | Needs |
|---|---|---|---|
| 1 | `supabase/migrations/1000_genius_private_chats.sql` | A saved chat is readable by its owner only | 0500 |
| 2 | `supabase/migrations/1010_genius_threads.sql` | Many chats, stored message by message; deletion marks; Memory Off; the gate in front of the AI memory | 1000 |
| 3 | `supabase/migrations/1020_genius_recall.sql` | Search page by page, complete export, forget or correct one fact, dated preferences, Memory Off for rewritten summaries and for the words in the audit log | 0300, 0850, 1000, 1010 |
| 4 | `supabase/migrations/1030_genius_designs.sql` | Unfinished designs with every revision, kept after the draft (30 minutes) and the approval (a day) are gone | 0300, 1010 |
| 5 | `supabase/migrations/1040_genius_files.sql` | The original files of a chat, removal of their objects from the bucket, complete export of design revisions and preferences, deletions that can be applied again after a restore | 0004, 0300, 0450, 0850, 1010, 1020, 1030 |

All five can be run again without harm. Existing single chats are imported by 1010 when their owner opens Genius, once each.

## How the app behaves without them

The app asks the database what it has, so the code can be released before the migrations.

| Database has | Behaviour |
|---|---|
| none | The one old chat is shown and left untouched. "New chat" is off and says which migrations are missing. New messages are answered, marked as not saved, and kept in that browser only. Nothing private is written into the shared document |
| 1000 | One private chat per person and workspace is saved. "New chat" stays off |
| 1000 + 1010 | All chat features. Search finds whole words only, first page only. Export has no manifest to check against. No "forget one fact" and no dated preferences |
| 1000 + 1010 + 1020 | Everything except saved designs: the list does not appear, and an expired draft has to be made again |
| 1000 to 1030 | Everything except original files: the text of an attachment is sent as before, the file itself is not kept. In the export `files`, `designs` and `preferenceHistory` are `null`, which means "this database cannot give all of them" |
| all five | Everything in this document |

Follow-ups about the same records need no migration. Without 1000 and 1010 they last as long as the chat does in that browser.

## Saved designs

- A design is kept when its draft or plan is saved: objective, requirements and refusals, open questions, modules and fields, links, automations, each instruction, runs, and the last result that was read back.
- Opening one (Chats panel, "Saved designs") compares it with the CRM and the person's role as they are now and lists what changed. It approves nothing.
- A plan whose approval is over becomes a new plan with its own hash and expiry. It is refused when it no longer fits, when the role lost the right, or when it was already applied.
- Keeping a design is extra work after the answer. If it fails, the draft or plan itself goes on and the server log says so.

## Original files of a chat

- PDF, Word, Excel, CSV, text, JSON, XML, PowerPoint and images, 4 per message and 4 to 12 MB each depending on the kind (`src/files/kinds.ts`), in the existing private bucket `user-files` and
  within the existing storage quota. `genius_files` keeps name, kind, size, owner, workspace, chat, version and SHA-256. A message holds only id, name, kind and size.
- A file is stored when the message is sent. If that fails, the message still goes out with the text and the page says that the original is missing.
- The same file sent again to the same chat is stored once. Other content under the same name becomes the next version.
- Every download goes through the server, which checks access and the checksum each time. No link is handed out, so taking access away works at once.
- Text and images open in the page, PDF in the browser's viewer; Office files can only be downloaded. Nothing is edited.
- **PDFs and images are stored but not read in this chat**, and the message says so to the model. Of long files Genius reads the first 20,000 characters.
- Text from a file is marked as data for the model. That lowers the risk of instructions hidden in a file; it cannot rule it out.
- Deleting the file, its message, its chat, the workspace or the account removes the file. Its object is put on `storage_purges` and removed at once or by
  the next `/api/queue-drain`. If that schedule does not run, objects wait on the list; nobody can open them through the app meanwhile.
- An upload that never finished is given up after an hour, a file of a chat that was never saved after a day.

## Follow-ups about the same records

An answer that found records keeps their ids (at most 500) and filters in its own saved message. "Their emails", "in sab ki report" or
"the remaining total" then read those records again as the person asking. Sums are exact decimals per currency and never come from the model.
Renamed, deleted and no longer matching records are named; ties, duplicates and unclear references are asked about.

`GENIUS_THREADS=off` on the server goes back to the single chat without touching the database. Chats written meanwhile stay in their tables.

## Release

1. Take a backup (below) and write down the row counts.
2. Release the app code. It works with the old database.
3. Apply those that are missing of 1000, 1010, 1020, 1030 and 1040 in this order, each in its own transaction. After 1030, check that a design appears under "Saved designs" for its owner and for nobody else.
4. Run the checks:
   - `select public.genius_schema_status();` returns `privacy: true`, `threads: true`, `version: 1020`.
   - With two ordinary accounts in one workspace, one of them an administrator: neither finds the other's chat in the list, in search, in the export or by its address.
   - New chat, reload, open by address, rename, archive and restore; delete a throwaway chat.
   - Turn Memory Off, send a message, and check that no `ai_facts` or `ai_conversations` row was added for that person.
   - The message count of an imported chat equals the number of items in its old document.
   - After 1040: attach a file, reload, open it; a second ordinary account must get "not found" for its address. Delete the chat, run the queue once, and check that `storage_purges` is empty and the object is gone from the bucket.
5. Watch for "not saved" reports and for `chat_setup_required` in the server log.

Before a release, in this repository:

```
bun run typecheck && bunx vitest run && bun run build
E2E_SCRIPT=tests/browser/history.mjs bash tests/browser/ops.sh
E2E_DB_UP_TO=0999 E2E_SCRIPT=tests/browser/history.mjs bash tests/browser/ops.sh
bash tests/browser/ops.sh
E2E_SCRIPT=tests/browser/memory.mjs bash tests/browser/ops.sh
E2E_DB_UP_TO=1029 E2E_SCRIPT=tests/browser/memory.mjs bash tests/browser/ops.sh
E2E_FAKE_MODEL=1 E2E_SCRIPT=tests/browser/chat.mjs bash tests/live/run.sh
LATENCY_SCRIPT=tests/live/memory-perf.mjs bash tests/live/latency.sh
```

One at a time: they share ports.

## Backup

Use the Supabase project's own backup or `pg_dump` of the whole database. A partial dump must include at least: `auth.users`, `workspaces`,
`workspace_members`, `crm_objects`, `genius_threads`, `genius_thread_members`, `genius_messages`, `genius_turn_requests`,
`genius_thread_state`, `genius_memory_prefs`, `genius_tombstones`, `genius_designs`, `genius_design_revisions`, `user_files`, `genius_files`,
`storage_purges`, `memstrata_facts` and the `ai_*` tables.

- **A database backup does not contain the files.** The bucket `user-files` needs its own copy.
- **Save the deletion journal regularly, outside the database:** `select public.genius_deletion_journal();` as the database owner. It holds ids and times, no
  content. Without one that is newer than the backup, what was deleted after the backup cannot be deleted again. Nothing saves it automatically yet.

- `genius_tombstones` matters: without it, deleted chats and forgotten facts can come back.
- The export in the Chats panel is a copy for one person. It cannot be imported again and is not a backup.

## Rollback

Prefer fixing forward or `GENIUS_THREADS=off`. Otherwise go newest first:

0. **1040:** run `supabase/rollback/1040_genius_files.down.sql`, then migrations 1020 and 1030 again. Files are no longer added or shown in
   chats; they stay stored, and deleting a chat still deletes them. Applying 1040 again brings them back. When a later step runs 1010 again,
   run 1040 again last, otherwise deleting a chat leaves some of the AI memory's copies of it.
1. **1030:** run `supabase/rollback/1030_genius_designs.down.sql`. Saved designs are no longer shown or added to. Their tables stay, and
   deleting a chat still deletes its designs. Applying 1030 again brings them back.
2. **1020:** run `supabase/rollback/1020_genius_recall.down.sql`, then migration 1010 again to put back its memory gate. Chats, facts and
   preferences stay. Lost until 1020 is back: Memory Off no longer covers rewritten summaries or the words in the audit log. "Forget
   everything" stays in place on purpose.
3. **1010:** run `supabase/rollback/1010_genius_threads.down.sql`. It copies each person's newest chat into the old single document, as much as
   fits, and removes the memory gate, so Memory Off is no longer enforced by the database. The other chats stay in their tables but are not
   shown. The tables are not dropped.
4. **1000:** avoid. It makes saved chats readable by every workspace member again, and refuses to run without
   `set genius.accept_chat_exposure = 'yes'`. Run it in one transaction with migration 0500, as its first comment explains.

Applying the migrations again afterwards keeps every message once.

## Recovery

| What happened | What to do |
|---|---|
| "Not saved" on the page | The words are in that browser and are sent again when the connection or sign-in is back. Do not clear its site data |
| An answer was cut off | It is marked as not finished. "Try again" uses the same request, so a stored answer is not paid for twice |
| A chat is missing | Look under Archived, then in the person's other workspaces and accounts, then in `genius_threads` |
| A chat was deleted by mistake | Only a backup has it. Restoring it into the live database also means removing its row in `genius_tombstones`; the owner has to ask for that |
| Restoring an older backup | Follow the steps below; do not let people in before step 4 is done |
| "The stored file is missing" or damaged | Copy that object back from the copy of the bucket; `genius_files_check()` names the paths |

### Restoring a backup

1. Keep people and the queue schedule out. If the old database can still be read, save a last journal from it.
2. Restore the database. Apply the migrations it lacks, up to 1040.
3. As the database owner: `select public.genius_reapply_deletions('<the journal>'::jsonb);`. The journal must be newer than the backup: whoever is not in its
   member and sharing lists loses access. If it stops half way, run it again; a finished second run answers `applied: 0`.
4. Delete the logins it names under `accountsToDelete` in the project's user list. Check that a chat you know was deleted is not there.
5. `select public.genius_files_check();` Copy `missing` objects back from the copy of the bucket. `unknown` objects are usually newer than the backup;
   nothing removes them by itself.
6. Start the queue schedule again, then let people in.

### The drill of 27 December 2026

`bunx vitest run tests/sql/recovery-drill.test.ts`. A real Postgres engine in the test process, a copy of its data directory as the backup, about 200 short
chats, and **simulated object storage: a folder on disk, not Supabase Storage**.

| Case | Result |
|---|---|
| Backup from before the deletions | Restored alone it brought back a deleted chat, a forgotten fact and a removed member, as expected. After step 3 they were gone, with the copies in the AI memory, a cached answer, files, a preference and a design. Memory Off, ended sharing and a lowered role were in force again. All other chats were unchanged |
| Missing object | Named by the check, refused with a clear message, readable again after copying it back |
| Interrupted deletions, interrupted cleanup | Nothing half done; the next run finished it |
| Interrupted migration 1040 | In a transaction: nothing changed. Cut off after a third: chats worked without files, and running it again completed it |
| Storage or database gone during an upload | The upload failed with a message, no space stayed used after the cleanup |
| Stale page | A page that still held a deleted chat or design could not save it back |

Measured in that run: backup 139 ms, restore 481 ms, deletions applied again 8 ms, files compared 2 ms, migration 1040 applied 12 ms. **These say nothing about the live project**, where
size and Supabase's own restore decide the time.

The drill found one gap that was then fixed: ended sharing and lowered roles were missing from the journal.

## Retention

| What | Kept |
|---|---|
| Chats and archived chats | Until their owner deletes them, or the workspace or account is deleted. There is no automatic expiry |
| Chats of a removed member | Stay stored, readable by nobody in the app, and are available again if the person is added back |
| A deleted chat | Its rows are removed at once, with what Genius learned from chats in that workspace. A mark without content stays. Backups keep it until they expire |
| Saved designs and their revisions | Until their owner deletes them or the chat they came from, or the workspace or account is deleted. "Forget everything" does not remove them |
| Facts and dated preferences | Until forgotten or the person forgets everything |
| Cached answers | 10 minutes, or 5 when they used memory |
| Unsaved words in the browser | Until the database confirms them, or the site data is cleared |

A chosen retention period, and how long backups are kept, are decisions of the owner. Neither is set here.

## Requirements: what is done, and what is not

"Done" means proven on synthetic data by the evidence named.

| Requirement | Status | Evidence | Gap |
|---|---|---|---|
| Chats are private | Done | `tests/sql/private-chat`, `genius-threads`, `genius-recall` with ordinary roles, administrator, outsider and removed member | Not checked on the live project |
| New chat, open by address, back/forward, rename, search, archive, delete, export | Done | `tests/browser/history.mjs`, 16 of 16 | Chromium only |
| Saved and unsaved mark, two devices, sign out and in, cleared storage | Done | `tests/browser/memory.mjs`: 24 of 24 with all migrations, 22 of 22 without 1030 and 1040 | A second device catches up when its page is looked at again or while an answer is pending, not live. The test triggers that moment itself |
| No action except a confirmed delete loses messages | Done | Same test compares the stored messages before and after each action, including offline | Chromium only |
| Nothing destructive without the migrations | Done | Same test with `E2E_DB_UP_TO=0999`, 6 of 6 | Only 1000 is covered by `tests/sql/chat-stages`, not in a browser. For 1000 + 1010 without 1020 only the older search and the kept rows are tested, after a rollback |
| Narrow screen | Done | Same test at 375 px | No real phone |
| Long chats | Done | 1,000 messages 90 days old, in `tests/sql/genius-threads` | Drawing such a chat in a browser was not timed |
| Messages up to 40,000 characters | Done | 12,001, 20,001 and 40,000 stored exactly | Longer ones are refused with a reason |
| Export sizes | Done | 0, 499, 500, 501 and 1,201 messages, complete and unchanged by later writes | Larger exports not tried; the file is built in the browser's memory |
| Memory Off, forget one fact, correct one, forget everything | Done | `tests/sql/genius-recall`, `tests/server-ai-memory-control`, panel in `tests/browser/memory.mjs` | None known. The browser test led to a fix: ten requests a minute stopped a person after about five facts. Single facts now have their own limit of 90; export and "forget everything" keep 10 |
| Dated preferences | Partly | Same SQL test, `tests/genius-preference` | Currency only in chat |
| Rollback | Done | `tests/sql/chat-rollback`, `genius-recall` (1020 twice, then 1010, then 1020 again) | Not rehearsed on Supabase |
| More than 1,200 of everything | Done | `tests/sql/genius-volume` (11): 1,205 facts, summaries, knowledge, AI conversations, chats, preferences, design revisions and attachments, complete, once each, in order, only one's own | The export is one file built in the browser's memory. The "Saved designs" list still shows the newest 50; the export has all |
| Restore drill | Partly | `tests/sql/recovery-drill` (11), local, simulated object storage | A Supabase backup has never been restored and checked. Do this in a separate project before relying on it |
| Attached files in a chat | Done, waiting for 1040 | `tests/sql/genius-files` (29), `tests/genius-chat-files-page` (9), attach, reload, download and delete in `tests/browser/memory.mjs` | Object storage is simulated in every test; nothing ran against Supabase Storage. After a file is deleted its name can show again in the message after a reload; opening it says "Not opened". The export lists files with their checksums, not their content |
| Files a person uploads outside a chat | Partly | The Files page lists all of them (1,207 in the volume test) | Deleting a chat leaves them; they are not in the chat export |
| Follow-ups about the same records ("that one", "those leads", "inki emails") | Done | `tests/sql/genius-record-sets` (22) and `genius-record-sets-chat` (2, page to database, with a simulated reload); `tests/genius-entities`; the conversation "leads over 50,000 USD, their emails, reload, report, combined value, without the highest, remaining total" in a browser, compared with the database, and once with the real model (8 of 8 checks, 8 model calls, English, synthetic data) | One run with the real model says little about how often it succeeds. At most 500 records and the last 4 result sets |
| "Where you left off" card | Done | `tests/browser/memory.mjs`; the saved state behind it in `tests/sql/chat-stages` and `genius-threads` | The hour away is simulated |
| Saved designs after a draft or approval expires | Done, waiting for 1030 | `tests/sql/genius-designs` (11: expiry, missing checkpoint, new process, changes since, renewed approval, lost right, isolation, deletion, rollback), `tests/genius-saved-design-page` (5), the list in `tests/browser/memory.mjs` | 1030 is not applied live. The result of a run that was interrupted is only recorded when it is continued |
| Timings | Partly | Scripted model, first word at 500 ms: 37 ms to the indicator and 655 ms to the first word (median of 12 warm turns; earlier 35 and about 650). See "Measurements". First message after a cold start: 61, 62 and 76 ms to the indicator in three runs, limit 100 ms | Not measured on the live site or with the real model |

## Measurements

`tests/live/memory-perf.mjs`, 27 December 2026: 61 chats with 3,400 messages, 200 leads, a scripted model that answers at once and an in-memory
Postgres on the same machine. "Before" is the restore point `restore/pre-memory-p1-202612271058`, one run each. Medians in ms; a real database adds
network time to every call. Differences of about 1 ms are noise.

| What | Samples | Before | Now |
|---|---|---|---|
| First page, 60 of 1,000 messages | 20 | 4.4 | 3.8 |
| Switch to another chat, 40 messages | 20 | 3.8 | 2.9 |
| List of chats | 20 | 4.7 | 4.1 |
| Search (slowest) | 20 | 8.2 (36.6) | 7.9 (29.9) |
| A message made durable | 20 | 3.0 | 2.7 |
| Greeting, first words | 20 | 7.3 | 7.5 |
| Question about records, answer | 10 | 63.4 | 69.6 |
| Follow-up about the same records, answer | 10 | not possible | 45.6 |

| Request | Database calls before | Now | Model calls | Prompt, estimated as characters / 4 |
|---|---|---|---|---|
| Greeting | 9 | 9 | 1 | 226 tokens |
| Question about records | 40 | 41 | 6 | 279, 2,823, 3,242, 40, 37 and 118 tokens; the same before |
| Follow-up about the same records | not possible | 21 | 0 | none |

A greeting stores itself and the progress of its own run. It reads no memory, preference, earlier chat or workspace record; the script fails if it does.
The extra call of a question reads the found records once more to keep them for follow-ups. Building the context was not timed separately; it is part of the
time to the answer.

## Streaming after a reload

`tests/browser/chat.mjs` used to want the first answer after a reload drawn in at least 4 pieces and sometimes saw 3. That exact miss did not come back in
23 reloads, so its cause is likely, not proven. The text reached the page in at least 8 pieces each time, usually 14 to 18 over about 425 ms. What
varied was the drawing: right after a reload the page was sometimes busy for up to 168 ms, and a short answer then fits into few drawings. Delivery was
not at fault. The test now checks the delivery itself (pieces, time span, exact full text delivered and shown) and uses a longer answer after the reload, with stricter
counts: 16 delivered pieces and 8 drawings. It passed 18 of 18.

# The copies of research on the Hub

Status on 1 Jan 2027: the store exists, with tests on invented data. Nothing uses it. There is no route, setting, default file or timer, and the reviewed check of what arrives is not part of it.

`server/researchCopies.ts` keeps the last complete copy of each project for the [private phone page](research-access.md#the-private-page). The originals stay on the laptop. The Hub keeps only texts that were cleared for it.

```ts
const copies = openResearchCopies(file);                       // a private file of its own, no default
const entry = researchEntry({ ..., source: copies.source });   // reading
const laptop = copies.receiver(machine, () => allowed, boundary); // writing. null without a boundary
```

## Reading

`copies.source` is a `ResearchReadSource`. Its JSON has the form of `shared/phoneResearch.ts`, and the store checks this before it accepts a copy.

- **Version.** The `ETag` is a hash over the project, its epoch, the number and digest of the copy, and everything that the page can get. It is stored with the copy, so it stays the same over a restart. Two copies never share it, also if an earlier content comes back.
- **Titles** come from the cleared text: the first heading, or the first line.
- **`sync`** is put together at each read and does not change the version. `away`: no accepted word for two minutes. `incomplete`: the laptop has something newer that is held back or did not arrive whole. `off` does not occur, because the copy is deleted then.
- A damaged copy gives an error (503), not a wrong text. Other projects still work.

## Writing

`receiver()` is for one machine, which its device credential named. Each call checks that this is the laptop that the operator set, and that the project came from it.

| Call | What it does |
|---|---|
| `head(project)` | The stored version, the `checks` counter and what is held back |
| `put(project, sha256, text)` | Checks one text and keeps it **in memory** for this machine and project |
| `deliver(...)` with `copy` | Replaces the whole copy in one transaction. If texts are missing, keeps the last complete copy and warns that a newer one is incomplete |
| `deliver(...)` with `off` | Deletes the copy and keeps its number, so that an older one cannot return |
| `deliver(...)` with `check` | Says that this version is still the newest, or why a newer one cannot come |

- **The boundary** is the reviewed check. `read()` must check the form and compare the digest of a copy with its content. `cleared()` must refuse a text that may not be on the Hub. The store trusts both. Without a boundary there is no receiver. Do not pass one that accepts everything.
- **Answers:** `accepted`, `duplicate` (a repeat, which does not count as news), `stale` (read the head and the user's choice again, and never only change the base), `incomplete` with the hashes that are missing, and `wrong-source`.
- Each accepted delivery advances `checks`. Once a project has a stored head, each incomplete attempt also advances it, preserving the time of the first gap. A delayed `check` with an older `after` cannot clear the warning. Read the head again and use its `checks` value as `after` for a fresh check.
- The laptop can reuse texts from the same project's stored copy. Before publishing, the Hub checks both waiting and reused texts against the current `cleared()` rule.
- Texts wait for ten minutes after the last upload from the same machine for the same project, with a 256 MiB limit across all waiting texts. A duplicate delivery leaves the next copy's waiting texts intact. After a restart, the laptop sends them again.

## When the user turns a copy off

- The title, the texts, the version and the epoch are deleted in one transaction. The file overwrites what it deletes. Only the project ID, the machine, the number, the times and the counts stay.
- The project has no epoch now, so no grant opens it. If it comes back, it gets a new epoch, and the old grants do not count. Grant it again.
- Call `owner.change(() => laptop.deliver(...))` for it, so that the grants also leave their file at once. Otherwise the next request deletes them.
- This does not reach backups of the disk, or blocks that the disk has not used again. **Leave this file out of backups.** A restored older file can show a copy that was turned off since. The laptop can send all copies again.

## Text for the temporary assistant

`copies.assistant(gate)` gives an `AssistantReader` (`server/assistantInput.ts`). It is for the trusted code of the Hub alone. No route and no device may get it.

```ts
const read = copies.assistant(gate);
const input = read({ project, epoch, context, permit }, words);   // all four from the stored session, never from a request
if (!input.ok) stop(input.reason);                                // there is no project text in it
```

- **Permission.** The caller has checked the permit before. The reader asks `gate.resume()` again and reads while that lock is held. So do not call it inside `enter()`, `resume()`, `change()` or a claim. Check the permission once more before the answer is stored or shown.
- **Version.** It gives the copy with exactly this epoch, number and digest, or `changed`. The store keeps one version. If a newer copy arrives, a session of the old one gets no more text. Do not replace the version of a session.
- **Other reasons:** `no-access`, `missing`, `too-long` (the words leave no room) and `unavailable` (damaged, busy or not known).
- **Content.** `texts` has the project text and then the words of the user, unchanged. Each source has its ID, its kind and its date between two marks that its writer cannot know. A note is called tentative. `given` has the ID and the hash of each text, so an answer can name what it used.
- **Limit.** At most 400,000 characters with the words, as in the assistant channel, and about 900 KB of JSON. The second limit counts first for Korean text, because the assistant program can send its input back in one line of at most 1 MB.
- **Larger projects.** The order is CURRENT, History (newest first, superseded records last) and then notes. A text is there whole or not at all. `notGiven` lists the rest, the text names as many as fit, and it says that this is not the whole project. **The order does not look at the question.** `complete` is true only if nothing is missing, also nothing that the laptop left out.
- A text that was not given was not checked for damage.
- Give the project text once for each chat of the assistant. A later turn needs only the new words and a check of the permission.

## Before it is connected

1. The reviewed contract and its boundary. Two things are missing in it now: when the laptop had read the copy (`copiedAt`), and that the texts go through a request of at most 1 MB.
2. Lines between notes, links between texts and the number of cuts are not stored, because this page does not show them. Another reader that needs them needs a new version of the file.
3. Each new copy reads all its texts again. With 18 MB this stopped the process for up to 0.7 s in a test.
4. If a copy is damaged and nothing changes on the laptop, it does not heal by itself. Delete the file, and let the laptop send everything from the start.
5. If the operator moves a project to another laptop, its copy here must first be turned off by the old one, or the file deleted.

// The copies of research that the Hub keeps for the phone, and the only way to change them. docs/research-copies.md.
//
// Nothing uses this yet: no route, setting, default file or timer.
// - The Hub stores texts that the laptop cleared and a reviewed boundary checked again. There is no raw form here.
//   No boundary is part of this file, and without one receiver() gives nothing that can write.
// - Texts wait in memory until the whole copy is here. So the file never holds a part of a copy.
// - The file has nothing of the registry, the pairing or the grants. Each of these keeps its own file and format.

import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { uniqueId } from "../shared/hubProtocol.ts";
import { CURRENT, readOverview, type PhoneCopy, type PhoneSync, type Significance } from "../shared/phoneResearch.ts";
import { assistantReader, type AssistantReader, type AssistantReading, type ExactCopy } from "./assistantInput.ts";
import { inTransaction, openGrantFile, type ResearchGate } from "./researchAccess.ts";
import type { ResearchReadSource, ResearchText } from "./researchEntry.ts";

/** One version of a project, as the laptop numbers it. `digest` is opaque here. */
export interface CopyVersion {
  seq: number;
  digest: string;
}
export interface CopyText {
  kind: "current" | "record" | "note";
  /** The same through edits. "current" for the kind "current". */
  id: string;
  /** Of the cleared text in UTF-8. */
  bytes: number;
  sha256: string;
  /** For a record only, otherwise null. */
  record: { date: string; significance: Significance | null; superseded: boolean } | null;
}
/** Why a newer copy cannot come. It names no file. */
export interface CopyHold {
  kind: string;
  reason: string;
  count: number;
}
/** What the laptop can say about a project, after the boundary read it. */
export type Delivery =
  | {
      kind: "copy"; project: string; base: CopyVersion | null; version: CopyVersion;
      title: string;
      /** When the laptop had read all of it, in ms. */
      copiedAt: number;
      /** How many files the laptop left out. */
      omitted: number;
      /** All texts, in the order of the page. Records are sorted by date later. */
      texts: CopyText[];
    }
  /** The user turned the copy off. `version` takes the next number, so that an older copy cannot come back. */
  | { kind: "off"; project: string; base: CopyVersion | null; version: CopyVersion }
  /** The laptop looked again. `after` is the `checks` that it read before. Empty `held`: this version is its newest. */
  | { kind: "check"; project: string; version: CopyVersion; after: number; held: CopyHold[] };

/** The reviewed check of all that arrives. Tests pass an invented one. */
export interface CopyBoundary {
  /** Throws if anything does not fit, also if the digest of a copy is not the one of its content. */
  read(delivery: unknown): Delivery;
  /** False if this text or title may not be on the Hub. */
  cleared(text: string): boolean;
}

export interface CopyHead {
  project: string;
  source: string;
  version: CopyVersion;
  /** False after the user turned the copy off. */
  live: boolean;
  /** Hub clock: when this version came, and when the laptop last said that it is its newest. */
  receivedAt: number;
  confirmedAt: number;
  /** Advances on each accepted delivery and incomplete attempt, so older checks cannot clear a newer gap. */
  checks: number;
  held: CopyHold[];
}
export type CopyOutcome =
  | { outcome: "accepted" | "duplicate"; head: CopyHead }
  /** Made from another version than the one here. Read the head and the user's choice again. */
  | { outcome: "stale"; head: CopyHead | null }
  /** These texts are not here, by their hash. The last complete copy stays. */
  | { outcome: "incomplete"; missing: string[] }
  | { outcome: "wrong-source" };

/** For one verified machine. Every call checks it again. */
export interface CopyReceiver {
  head(project: string): CopyHead | null;
  /** Keeps one text for the copy that comes next. A text of the present copy need not be sent again. */
  put(project: string, sha256: string, text: string): void;
  deliver(delivery: unknown): CopyOutcome;
}

const MAX_TEXT_BYTES = 12 * 1024 * 1024;
const MAX_TEXTS = 10_000;
const MAX_WAITING_BYTES = 256 * 1024 * 1024;
const WAITING_MS = 10 * 60_000;
const FRESH_MS = 120_000;
const TITLE = 200;
const SHA = /^[a-f0-9]{64}$/;
const DIGEST = /^[\w.-]{1,128}$/;

// "ARCp" in the file header, as in researchAccess.ts.
const APPLICATION = 0x41524370;
const SCHEMA = `
CREATE TABLE copies(
  project TEXT PRIMARY KEY, source TEXT NOT NULL, seq INTEGER NOT NULL, digest TEXT NOT NULL,
  received_at INTEGER NOT NULL, confirmed_at INTEGER NOT NULL, seen_at INTEGER NOT NULL, checks INTEGER NOT NULL,
  held TEXT NOT NULL, behind_since INTEGER,
  epoch TEXT UNIQUE, version TEXT UNIQUE, body TEXT,
  CHECK((epoch IS NULL)=(version IS NULL) AND (epoch IS NULL)=(body IS NULL))
) STRICT;
CREATE TABLE texts(
  project TEXT NOT NULL REFERENCES copies(project), id TEXT NOT NULL, sha256 TEXT NOT NULL, text TEXT NOT NULL,
  PRIMARY KEY(project, id)
) STRICT;
CREATE INDEX texts_by_hash ON texts(project, sha256);
PRAGMA application_id=${APPLICATION};
PRAGMA user_version=1;`;

interface Row {
  project: string; source: string; seq: number; digest: string; received_at: number; confirmed_at: number; seen_at: number; checks: number;
  held: string; behind_since: number | null; epoch: string | null; version: string | null; body: string | null;
}
/** The stored part of an overview. `texts` is a hash over the ID and the hash of each text. */
interface Body { title: string; copy: PhoneCopy; texts: string }
interface Waiting { texts: Map<string, string>; bytes: number; timer: NodeJS.Timeout }

// A project has no stored owner before its first complete delivery.
const waitingKey = (source: string, project: string) => JSON.stringify([source, project]);
const hash = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const listHash = (texts: readonly { id: string; sha256: string }[]): string =>
  hash(JSON.stringify(texts.map(({ id, sha256 }) => [id, sha256]).sort(([a], [b]) => (a! < b! ? -1 : 1))));
/** The ETag. It covers all that the page can get under it, so the same one never stands for two copies. */
const versionOf = (project: string, epoch: string, seq: number, digest: string, body: string): string =>
  hash(JSON.stringify([project, epoch, seq, digest, body]));
const same = (a: CopyVersion | null, b: CopyVersion | null): boolean => a?.seq === b?.seq && a?.digest === b?.digest;
const isTime = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

function need(ok: boolean, what: string): asserts ok {
  if (!ok) throw new Error(`The copy has an unexpected ${what}`);
}

/** The heading of a cleared text, or its first line. The page removes the marks and has a name for an empty one. */
function titleOf(text: string, kind: CopyText["kind"]): string {
  const body = text.replaceAll("\r\n", "\n").replace(/^---\n.*?\n---(?:\n|$)/s, "");
  const line = (kind === "note" ? undefined : /^#\s+(.+)$/m.exec(body)?.[1]) ?? body.split("\n").find((l) => l.trim() !== "")?.replace(/^\s*#{1,6}\s+/, "") ?? "";
  const letters = [...line.trim()];
  return letters.length > TITLE ? `${letters.slice(0, TITLE - 1).join("")}…` : letters.join("");
}

export interface ResearchCopiesOptions {
  /** After this time without word from the laptop, the page says that the copy may be behind. */
  freshMs?: number;
  /** How long texts wait for the rest of their copy. */
  waitingMs?: number;
  now?: () => number;
}

export interface ResearchCopies {
  /** For researchEntry(). It only reads, and every read goes to the file. */
  source: ResearchReadSource;
  /**
   * The way in for `sender`, the machine that its device credential names. `allowed` is the laptop that the operator
   * set, read again on each call, or null before that. Null without a boundary: then nothing can write.
   */
  receiver(sender: string, allowed: () => string | null, boundary: CopyBoundary | null): CopyReceiver | null;
  /** For the temporary assistant, and only for trusted code of the Hub. `gate` checks the permission on each call. */
  assistant(gate: ResearchGate): AssistantReader;
  close(): void;
}

/** `file` has no default. Its folder must exist and be private to this account. */
export function openResearchCopies(file: string, options: ResearchCopiesOptions = {}): ResearchCopies {
  const store = new CopyStore(file, options);
  return {
    source: {
      projectEpoch: (project) => store.projectEpoch(project),
      overview: (project) => store.overview(project),
      item: (project, version, id) => store.item(project, version, id),
    },
    receiver: (sender, allowed, boundary) => boundary && receiverOf(store, sender, allowed, boundary),
    assistant: (gate) => assistantReader(gate, (session, use) => store.exact(session, use)),
    close: () => store.close(),
  };
}

class CopyStore implements ResearchReadSource {
  private readonly db: DatabaseSync;
  private readonly waiting = new Map<string, Waiting>();
  private readonly freshMs: number;
  private readonly waitingMs: number;
  private readonly now: () => number;

  constructor(file: string, { freshMs = FRESH_MS, waitingMs = WAITING_MS, now = Date.now }: ResearchCopiesOptions) {
    this.freshMs = freshMs;
    this.waitingMs = waitingMs;
    this.now = now;
    this.db = openGrantFile(file, APPLICATION, SCHEMA, "research copies");
    // Deleted texts are overwritten in the file, and not only released. No part of a text goes to a temporary file.
    this.db.exec("PRAGMA secure_delete=ON; PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON");
  }

  close(): void {
    for (const key of [...this.waiting.keys()]) this.forget(key);
    this.db.close();
  }

  projectEpoch(project: string): string | null {
    return this.row(project)?.epoch ?? null;
  }

  /** Exactly the copy of this session, or none. Nothing can change it until `use` has returned. */
  exact<T extends object>({ project, epoch, context }: AssistantReading, use: (copy: ExactCopy) => T): T | "missing" | "changed" {
    this.db.exec("BEGIN");
    try {
      const row = this.row(project);
      if (!row || row.epoch === null) return "missing";
      if (row.epoch !== epoch || !same({ seq: row.seq, digest: row.digest }, context)) return "changed";
      const list = this.db.prepare("SELECT id, sha256, octet_length(text) AS size FROM texts WHERE project=?").all(project) as unknown as { id: string; sha256: string; size: number }[];
      const body = this.checked(row, list);
      const text = this.db.prepare("SELECT sha256, text FROM texts WHERE project=? AND id=?");
      return use({
        title: body.title, copy: body.copy, behind: row.behind_since !== null, version: row.version!, sizes: new Map(list.map((t) => [t.id, t.size])),
        text(id) {
          const found = text.get(project, id) as { sha256: string; text: string } | undefined;
          if (!found || hash(found.text) !== found.sha256) throw new Error("A stored text is damaged");
          return { sha256: found.sha256, text: found.text };
        },
      });
    } finally {
      this.db.exec("ROLLBACK");
    }
  }

  /** The stored part of an overview, if it belongs to this version and these texts. */
  private checked(row: Row, list: readonly { id: string; sha256: string }[]): Body {
    const body = JSON.parse(row.body!) as Body;
    if (row.version !== versionOf(row.project, row.epoch!, row.seq, row.digest, row.body!) || body.texts !== listHash(list)) {
      throw new Error("A stored copy is damaged");
    }
    return body;
  }

  // A text and its own hash can both be wrong. Read the version, full ID/hash list and requested text together.
  private snapshot(project: string, id: string | null) {
    return this.db.prepare(`SELECT copies.*, item.sha256, item.text,
      (SELECT json_group_array(json_object('id', id, 'sha256', sha256)) FROM texts WHERE texts.project=copies.project) AS list
      FROM copies LEFT JOIN texts AS item ON item.project=copies.project AND item.id=? WHERE copies.project=?`)
      .get(id, project) as unknown as (Row & { list: string; sha256: string | null; text: string | null }) | undefined;
  }

  overview(project: string): ResearchText | null {
    const row = this.snapshot(project, null);
    if (!row || row.epoch === null) return null;
    const body = this.checked(row, JSON.parse(row.list));
    return { epoch: row.epoch, version: row.version!, json: JSON.stringify({ format: 1, project, title: body.title, copy: body.copy, sync: this.sync(row) }) };
  }

  item(project: string, version: string, id: string): ResearchText | "changed" | null {
    const row = this.snapshot(project, id);
    if (!row || row.epoch === null) return null;
    if (row.version !== version) return "changed";
    this.checked(row, JSON.parse(row.list));
    if (row.sha256 === null) return null;
    if (row.text === null || hash(row.text) !== row.sha256) throw new Error("A stored text is damaged");
    return { epoch: row.epoch, version, json: JSON.stringify({ format: 1, id, text: row.text }) };
  }

  private sync(row: Row): PhoneSync {
    const quiet = this.now() - row.seen_at;
    // A clock that went back says nothing about the laptop, so the copy does not count as fresh.
    const stale: PhoneSync["stale"] = row.behind_since !== null ? { reason: "incomplete", since: row.behind_since }
      : quiet < 0 || quiet > this.freshMs ? { reason: "away", since: row.seen_at } : null;
    return { laptopSeenAt: row.seen_at, stale };
  }

  private row(project: string): Row | null {
    return (this.db.prepare("SELECT * FROM copies WHERE project=?").get(project) as unknown as Row | undefined) ?? null;
  }

  // ---- Only for receiverOf() -----------------------------------------------------------------------------

  head(project: string): CopyHead | null {
    const row = this.row(project);
    return row && {
      project, source: row.source, version: { seq: row.seq, digest: row.digest }, live: row.epoch !== null, receivedAt: row.received_at,
      confirmedAt: row.confirmed_at, checks: row.checks, held: JSON.parse(row.held) as CopyHold[],
    };
  }

  /** Keeps a checked text in memory. */
  wait(source: string, project: string, sha256: string, text: string): void {
    const key = waitingKey(source, project);
    const size = Buffer.byteLength(text);
    const entry = this.waiting.get(key) ?? { texts: new Map<string, string>(), bytes: 0, timer: setTimeout(() => this.forget(key), this.waitingMs).unref() };
    if (!entry.texts.has(sha256)) {
      const all = [...this.waiting.values()].reduce((sum, w) => sum + w.bytes, 0);
      if (all + size > MAX_WAITING_BYTES || entry.texts.size >= MAX_TEXTS) throw new Error("Too many texts wait for their copy");
      entry.texts.set(sha256, text);
      entry.bytes += size;
    }
    this.waiting.set(key, entry);
    entry.timer.refresh();
  }

  private forget(key: string): void {
    clearTimeout(this.waiting.get(key)?.timer);
    this.waiting.delete(key);
  }

  /** Decides and stores in one transaction. */
  apply(source: string, delivery: Delivery, boundary: CopyBoundary): CopyOutcome {
    const { project } = delivery;
    const result = inTransaction(this.db, (): CopyOutcome => {
      const row = this.row(project);
      const head = this.head(project);
      if (row && row.source !== source) return { outcome: "wrong-source" };
      const now = this.now();
      need(isTime(now), "time");
      if (delivery.kind === "check") {
        if (!row || !head || !same(head.version, delivery.version) || row.checks !== delivery.after) return { outcome: "stale", head };
        const held = delivery.held.length > 0;
        this.db.prepare("UPDATE copies SET checks=checks+1, seen_at=?, confirmed_at=?, held=?, behind_since=? WHERE project=?")
          .run(now, held ? row.confirmed_at : now, JSON.stringify(delivery.held), held ? row.behind_since ?? now : null, project);
        return { outcome: "accepted", head: this.head(project)! };
      }
      // A lost answer, or an old packet. It says nothing about the laptop now.
      if (head && same(head.version, delivery.version)) return { outcome: "duplicate", head };
      if (!same(head?.version ?? null, delivery.base)) return { outcome: "stale", head };
      if (delivery.kind === "off") {
        this.db.prepare("DELETE FROM texts WHERE project=?").run(project);
        this.store(source, delivery, now, null);
        return { outcome: "accepted", head: this.head(project)! };
      }
      return this.publish(source, delivery, row, now, boundary);
    });
    // A duplicate can arrive after the sender has started staging the next copy.
    if (result.outcome === "accepted") this.forget(waitingKey(source, project));
    return result;
  }

  private publish(source: string, copy: Extract<Delivery, { kind: "copy" }>, row: Row | null, now: number, boundary: CopyBoundary): CopyOutcome {
    const { project, texts } = copy;
    const old = new Map((this.db.prepare("SELECT id, sha256 FROM texts WHERE project=?").all(project) as unknown as { id: string; sha256: string }[]).map((t) => [t.id, t.sha256]));
    const ready = this.waiting.get(waitingKey(source, project))?.texts;
    const stored = this.db.prepare("SELECT text FROM texts WHERE project=? AND sha256=?");
    const bodies = new Map<string, string>();
    const missing = new Set<string>();
    for (const { sha256, bytes } of texts) {
      // Only from this project: the answer must not tell whether another one has the same text.
      const text = bodies.get(sha256) ?? ready?.get(sha256) ?? (stored.get(project, sha256) as { text: string } | undefined)?.text;
      // A damaged text counts as missing, so that the laptop sends it again.
      if (text === undefined || (!bodies.has(sha256) && hash(text) !== sha256)) { missing.add(sha256); continue; }
      need(Buffer.byteLength(text) === bytes, "size of a text");
      // A previous upload or stored copy may have passed a different clearance rule.
      if (!bodies.has(sha256)) need(boundary.cleared(text), "text");
      bodies.set(sha256, text);
    }
    if (missing.size) {
      // Keep the first gap time but invalidate any confirmation issued before this attempt.
      this.db.prepare("UPDATE copies SET behind_since=COALESCE(behind_since,?), checks=checks+1 WHERE project=?").run(now, project);
      return { outcome: "incomplete", missing: [...missing] };
    }

    const title = ({ sha256, kind }: CopyText) => titleOf(bodies.get(sha256)!, kind);
    const phone: PhoneCopy = {
      copiedAt: copy.copiedAt, omitted: copy.omitted, current: texts.some((t) => t.kind === "current"),
      records: texts.filter((t) => t.kind === "record").map((t) => ({ id: t.id, title: title(t), ...t.record! }))
        .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)),
      notes: texts.filter((t) => t.kind === "note").map((t) => ({ id: t.id, title: title(t) })),
    };
    need(readOverview({ format: 1, project, title: copy.title, copy: phone, sync: { laptopSeenAt: now, stale: null } }, project) !== null, "form for the page");
    const body = JSON.stringify({ title: copy.title, copy: phone, texts: listHash(texts) } satisfies Body);
    // The project gets a new epoch each time it comes back, so that a grant from before does not open it.
    const epoch = row?.epoch ?? randomUUID();
    this.store(source, copy, now, { epoch, version: versionOf(project, epoch, copy.version.seq, copy.version.digest, body), body });

    const next = new Map(texts.map((t) => [t.id, t.sha256]));
    const drop = this.db.prepare("DELETE FROM texts WHERE project=? AND id=?");
    const keep = (id: string, sha256: string | undefined) => old.get(id) === sha256 && next.get(id) === sha256 && !ready?.has(sha256!);
    for (const [id, sha256] of old) if (!keep(id, sha256)) drop.run(project, id);
    const add = this.db.prepare("INSERT INTO texts(project,id,sha256,text) VALUES(?,?,?,?)");
    for (const [id, sha256] of next) if (!keep(id, sha256)) add.run(project, id, sha256, bodies.get(sha256)!);
    return { outcome: "accepted", head: this.head(project)! };
  }

  /** Writes the head, and with it a new copy or none. */
  private store(source: string, { project, version }: Extract<Delivery, { kind: "copy" | "off" }>, now: number, copy: { epoch: string; version: string; body: string } | null): void {
    this.db.prepare(`INSERT INTO copies(project,source,seq,digest,received_at,confirmed_at,seen_at,checks,held,behind_since,epoch,version,body)
      VALUES(?,?,?,?,?,?,?,1,'[]',NULL,?,?,?)
      ON CONFLICT(project) DO UPDATE SET seq=excluded.seq, digest=excluded.digest, received_at=excluded.received_at, confirmed_at=excluded.confirmed_at,
        seen_at=excluded.seen_at, checks=checks+1, held='[]', behind_since=NULL, epoch=excluded.epoch, version=excluded.version, body=excluded.body`)
      .run(project, source, version.seq, version.digest, now, now, now, copy?.epoch ?? null, copy?.version ?? null, copy?.body ?? null);
  }
}

/** The boundary is trusted for what may be on the Hub. This checks only what the store itself depends on. */
function checkDelivery(d: Delivery): void {
  const isVersion = (v: CopyVersion) => Number.isSafeInteger(v.seq) && v.seq >= 1 && DIGEST.test(v.digest);
  need(uniqueId.test(d.project) && isVersion(d.version), "version");
  if (d.kind === "check") return;
  need(d.base === null || isVersion(d.base), "base");
  need(d.version.seq === (d.base?.seq ?? 0) + 1, "order");
  if (d.kind === "off") return;
  need(isTime(d.copiedAt) && isTime(d.omitted) && d.texts.length <= MAX_TEXTS, "size");
  need(new Set(d.texts.map((t) => t.id)).size === d.texts.length, "list of texts");
  for (const t of d.texts) {
    need(SHA.test(t.sha256) && isTime(t.bytes) && t.bytes <= MAX_TEXT_BYTES, "text");
    need((t.kind === "current") === (t.id === CURRENT) && (t.kind === "record") === (t.record !== null), "kind of text");
  }
}

function receiverOf(copies: CopyStore, sender: string, allowed: () => string | null, boundary: CopyBoundary): CopyReceiver {
  const mine = (head: CopyHead | null) => sender !== "" && sender === allowed() && (!head || head.source === sender);
  return {
    head(project) {
      const head = copies.head(project);
      if (!mine(head)) throw new Error("This machine may not send this project");
      return head;
    },
    put(project, sha256, text) {
      if (!uniqueId.test(project) || !mine(copies.head(project))) throw new Error("This machine may not send this project");
      need(Buffer.byteLength(text) <= MAX_TEXT_BYTES && hash(text) === sha256 && boundary.cleared(text), "text");
      copies.wait(sender, project, sha256, text);
    },
    deliver(raw) {
      if (!mine(null)) return { outcome: "wrong-source" };
      const delivery = boundary.read(raw);
      checkDelivery(delivery);
      need(delivery.kind !== "copy" || boundary.cleared(delivery.title), "title");
      return copies.apply(sender, delivery, boundary);
    },
  };
}

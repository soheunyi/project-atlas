// Local change signals only. A ticket orders local attempts, never versions of a Hub copy.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

export type ReadProblem = "partial" | "incomplete" | "read";
export type Observation = { kind: "change"; revision: string } | { kind: ReadProblem; revision: null };
export type LocalWork = Readonly<{
  projectId: string;
  generation: string;
  ticket: number;
  observedAt: number;
} & (Observation | { kind: "revoke"; revision: null })>;

interface Selection {
  projectId: string;
  fingerprint: string | null;
  identity: string | null;
}

interface Binding extends Selection {
  enabled: number;
  generation: string;
}

const schema = `
  CREATE TABLE store (id INTEGER PRIMARY KEY CHECK(id = 1), instance TEXT NOT NULL) STRICT;
  CREATE TABLE inventory (id INTEGER PRIMARY KEY CHECK(id = 1), source INTEGER NOT NULL, digest TEXT NOT NULL) STRICT;
  CREATE TABLE bindings (
    projectId TEXT PRIMARY KEY, fingerprint TEXT, identity TEXT, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), generation TEXT NOT NULL
  ) STRICT;
  CREATE TABLE pending (
    ticket INTEGER PRIMARY KEY AUTOINCREMENT, projectId TEXT NOT NULL REFERENCES bindings(projectId),
    generation TEXT NOT NULL, observedAt INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('change','partial','incomplete','read','revoke')),
    revision TEXT, CHECK((kind='change') = (revision IS NOT NULL))
  ) STRICT;
  CREATE UNIQUE INDEX one_per_kind ON pending(projectId, kind='revoke');
  PRAGMA application_id=0x52535131;
  PRAGMA user_version=2;
`;

function checkPrivate(file: string, folder = false) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if ((folder ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error("Unsafe research queue");
  return true;
}

// Provisioning is explicit. A restart can never silently recreate a lost
// preference database, adopt a neighbor's queue or follow a replaced file.
function openPrivate(home: string, directory: string, expected: string | null) {
  const file = path.join(directory, "research-sync.db");
  let db: DatabaseSync | undefined;
  try {
    if (realpathSync.native(home) !== home || realpathSync.native(directory) !== directory ||
        !checkPrivate(directory, true)) throw new Error();
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      if (checkPrivate(file + suffix) && expected === null) throw new Error();
    }
    if (expected === null) closeSync(openSync(file, "wx", 0o600));
    if (!checkPrivate(file)) throw new Error();
    const stamp = () => {
      const st = lstatSync(file, { bigint: true });
      if (st.ino <= 0n || st.birthtimeNs <= 0n) throw new Error();
      return [st.dev, st.ino, st.birthtimeNs].join(":");
    };
    const identity = stamp();
    db = new DatabaseSync(pathToFileURL(file).href + "?mode=rw");
    db.exec("PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE");
    if (expected === null) {
      db.exec(schema);
      db.prepare("INSERT INTO store VALUES(1,?)").run(randomUUID());
    }
    const instance = db.prepare("SELECT instance FROM store WHERE id=1").get()?.instance;
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (db.location() !== file || typeof instance !== "string" ||
        db.prepare("PRAGMA application_id").get()?.application_id !== 0x52535131 ||
        (version !== 2 && version !== 3)) throw new Error();
    const pin = createHash("sha256").update(JSON.stringify([home, directory, identity, instance])).digest("hex");
    if (expected !== null && pin !== expected) throw new Error();
    let lost = false;
    function check() {
      try {
        if (lost || !checkPrivate(directory, true) || realpathSync.native(directory) !== directory ||
            !checkPrivate(file) || stamp() !== identity) throw new Error();
      } catch {
        lost = true;
        throw new Error("Private research queue changed");
      }
    }
    check();
    if (version === 2) db.exec(`
      CREATE TABLE staged (projectId TEXT PRIMARY KEY, fingerprint TEXT, identity TEXT) STRICT;
      PRAGMA user_version=3;
    `);
    const staged = db.prepare("SELECT projectId,fingerprint,identity FROM staged").all() as unknown as Selection[];
    db.exec("COMMIT");
    return { db, pin, check, staged };
  } catch {
    db?.close();
    throw new Error("Cannot open private research queue");
  }
}

/** Once per new profile. Keep the returned pin independently of this directory. */
export function provisionResearchQueue({ home, directory }: { home: string; directory: string }) {
  const { db, pin } = openPrivate(home, directory, null);
  db.close();
  return pin;
}

/** Internal store. Persist preferences, retirements and the binding change in one transaction. */
export class ResearchQueue {
  private readonly db: DatabaseSync;

  // Presence means the current generation must be retired, even if a later
  // choice restores the exact same fingerprint and directory before retry.
  private readonly staged: Map<string, Selection>;
  private readonly unsaved = new Set<string>();

  readonly check: () => void;

  constructor(home: string, directory: string, storePin: string) {
    if (typeof storePin !== "string" || !/^[a-f0-9]{64}$/.test(storePin)) throw new Error("Missing private store pin");
    const store = openPrivate(home, directory, storePin);
    this.db = store.db;
    this.check = store.check;
    this.staged = new Map(store.staged.map(row => [row.projectId, row]));
  }

  close() {
    try { this.save([...this.staged.values()]); } finally { this.db.close(); }
  }

  get sourceGeneration() {
    return Number(this.db.prepare("SELECT source FROM inventory WHERE id=1").get()?.source ?? 0);
  }

  private write<T>(fn: () => T): T {
    this.check();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.check();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  bindings() {
    return this.db.prepare("SELECT * FROM bindings").all() as unknown as Binding[];
  }

  private bind(projectId: string, old: Binding | undefined, fingerprint: string | null, enabled: number,
    identity: string | null) {
    if (old) {
      this.db.prepare("DELETE FROM pending WHERE projectId=? AND kind!='revoke'").run(projectId);
      // A new binding cannot get past an unacknowledged revoke. Further offline transitions
      // need no second revoke because no intervening change could have been delivered.
      if (old.enabled && old.fingerprint !== null) {
        this.db.prepare(`INSERT INTO pending(projectId,generation,observedAt,kind)
          VALUES(?,?,?,'revoke') ON CONFLICT DO NOTHING`).run(projectId, old.generation, Date.now());
      }
    }
    this.db.prepare(`INSERT INTO bindings VALUES(?,?,?,?,?) ON CONFLICT(projectId) DO UPDATE SET
      fingerprint=excluded.fingerprint, identity=excluded.identity, enabled=excluded.enabled, generation=excluded.generation`)
      .run(projectId, fingerprint, identity, enabled, randomUUID());
  }

  private binding(projectId: string) {
    return this.db.prepare("SELECT * FROM bindings WHERE projectId=?").get(projectId) as unknown as Binding | undefined;
  }

  // Record first observations before touching pending work. A failed write
  // keeps the in-memory observations for retry, including a missing identity.
  private stage(projectId: string, old: Binding | undefined, fingerprint: string | null,
    identify: () => string | null, explicit = false) {
    const prior = this.staged.get(projectId) ?? old;
    const same = (prior?.fingerprint ?? null) === fingerprint;
    if (same && !explicit) return;
    const identity = identify();
    if (same && prior?.identity === identity) return;
    this.staged.set(projectId, { projectId, fingerprint, identity });
    this.unsaved.add(projectId);
  }

  private save(rows: Selection[]) {
    const changed = rows.filter(row => this.unsaved.has(row.projectId));
    if (!changed.length) return;
    this.write(() => {
      const save = this.db.prepare("INSERT OR REPLACE INTO staged VALUES(?,?,?)");
      for (const row of changed) save.run(row.projectId, row.fingerprint, row.identity);
    });
    for (const row of changed) this.unsaved.delete(row.projectId);
  }

  private apply(rows: Selection[], inventory?: { source: number; digest: string }) {
    // Commit the pin or detach first. Consume it only in the transaction
    // that rotates the binding and enqueues the old generation's revoke.
    this.save(rows);
    this.write(() => {
      for (const { projectId, fingerprint, identity } of rows) {
        const old = this.binding(projectId);
        if (old || fingerprint !== null) this.bind(projectId, old, fingerprint, old?.enabled ?? 1, identity);
        this.db.prepare("DELETE FROM staged WHERE projectId=?").run(projectId);
      }
      if (inventory) this.db.prepare("INSERT OR REPLACE INTO inventory VALUES(1,?,?)").run(inventory.source, inventory.digest);
    });
    for (const row of rows) this.staged.delete(row.projectId);
  }

  // An observed commit can prove one choice or detach while the rest of
  // the inventory is unusable. Never enumerate or retire other projects here.
  selection(projectId: string, fingerprint: string | null, identity: string | null, deferred: boolean) {
    this.check();
    this.stage(projectId, this.binding(projectId), fingerprint, () => identity, fingerprint !== null && !deferred);
    const row = this.staged.get(projectId);
    if (!row) return false;
    this.apply([row]);
    return true;
  }

  retryStaged() {
    for (const row of this.staged.values()) {
      try { this.apply([row]); } catch { /* Keep this project staged and retry the others independently. */ }
    }
  }

  reconcile(source: number, digest: string, fingerprints: Map<string, string>, identify: (id: string) => string | null) {
    this.check();
    const last = this.db.prepare("SELECT source,digest FROM inventory").get();
    if (last && (Number(last.source) > source || (last.source === source && last.digest !== digest))) return false;
    const previous = new Map(this.bindings().map(row => [row.projectId, row]));
    if (last?.source === source) {
      // Partial recovery can retire individual bindings without advancing
      // the inventory. A replay of the old digest cannot undo that work.
      const connected = [...previous.values()].filter(row => row.fingerprint !== null);
      return !this.staged.size && connected.length === fingerprints.size &&
        connected.every(row => row.fingerprint === fingerprints.get(row.projectId));
    }
    for (const [id, fingerprint] of fingerprints) {
      this.stage(id, previous.get(id), fingerprint, () => identify(id));
    }
    for (const id of new Set([...previous.keys(), ...this.staged.keys()])) {
      if (!fingerprints.has(id)) this.stage(id, previous.get(id), null, () => null);
    }
    this.apply([...this.staged.values()], { source, digest });
    return true;
  }

  setEnabled(projectId: string, enabled: boolean) {
    this.write(() => {
      const old = this.binding(projectId);
      if (!old) throw new Error("Unknown research project");
      if (old.enabled !== Number(enabled)) this.bind(projectId, old, old.fingerprint, Number(enabled), old.identity);
    });
  }

  enqueue(projectId: string, generation: string, observation: Observation, observedAt: number) {
    // A replay after a lost reply must keep the same ticket. Changed work gets a new one,
    // even when it returns to an earlier revision after an intervening read failure.
    return this.write(() => {
      if (!this.db.prepare("SELECT 1 FROM bindings WHERE projectId=? AND generation=? AND enabled=1 AND fingerprint IS NOT NULL")
        .get(projectId, generation)) return false;
      const prior = this.db.prepare("SELECT kind,revision FROM pending WHERE projectId=? AND kind!='revoke'").get(projectId);
      if (prior?.kind === observation.kind && prior.revision === observation.revision) return false;
      this.db.prepare(`INSERT OR REPLACE INTO pending(projectId,generation,observedAt,kind,revision)
        VALUES(?,?,?,?,?)`).run(projectId, generation, observedAt, observation.kind, observation.revision);
      return true;
    });
  }

  pending() {
    return this.db.prepare("SELECT * FROM pending ORDER BY ticket").all() as unknown as LocalWork[];
  }

  acknowledge(ticket: number, currentGeneration: string) {
    this.check();
    return this.db.prepare(`DELETE FROM pending WHERE ticket=? AND EXISTS
      (SELECT 1 FROM bindings b WHERE b.projectId=pending.projectId AND b.generation=?)`)
      .run(ticket, currentGeneration).changes === 1;
  }
}

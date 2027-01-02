// Gets the copies for the page, and decides what may stay on the screen. Research text is only in this state, never in
// the storage of the browser. Each text belongs to one version of one overview, and the two are never mixed. It also
// belongs to one grant: when the user gives access anew, nothing stays that was loaded before.

import { CURRENT, readItem, readOverview, type PhoneOverview } from "../../../shared/phoneResearch.ts";

export const ROOT = "/phone/research/";
/** `waiting`: a newer copy is there, so the Hub does not give this text of the shown one any more. */
export type ItemState = { state: "loading" | "failed" | "missing" | "waiting" } | { state: "ready"; text: string };
export interface ReaderState {
  /** `ended`: access is gone, and with it all that was shown. */
  phase: "loading" | "failed" | "ready" | "ended";
  /** Only after `ended`: the sign-in does not count any more, or it does not open this. */
  why: "sign-in" | "access" | null;
  projects: readonly string[];
  /** Titles of the projects, as far as they are known. */
  names: Readonly<Record<string, string>>;
  chosen: string | null;
  /** The copy on the screen, with the version as the server wrote it. */
  view: { version: string; overview: PhoneOverview } | null;
  /** Why there is no `view`. `regranted`: a text came under another grant, so all that was loaded before is gone. */
  blank: "loading" | "none" | "failed" | "unreadable" | "regranted" | null;
  items: Readonly<Record<string, ItemState>>;
  /** A newer copy is there. The user decides when to show it. */
  newer: boolean;
  /** The newer copy is on its way. */
  busy: boolean;
  /** The last look at the Hub failed. What was loaded before stays. */
  away: boolean;
}

/** The grant an answer was given under. null: the server names none. "unfit": it names one that cannot be compared. */
type Grant = string | null;
type Answer =
  | { kind: "ok"; json: unknown; version: string | null; grant: Grant }
  | { kind: "none" | "changed" | "unpinned" | "unreadable"; grant: Grant }
  | { kind: "sign-in" | "access" | "away" | "stopped" };
/** An answer about a project that this phone may read. Only these have a grant to compare. */
type Judged = Extract<Answer, { grant: Grant }>;
const judged = (a: Answer): a is Judged => "grant" in a;
/** `unpinned`: the version got lost on the way. The Hub still says under which grant it refused. */
const REFUSED: Record<number, "none" | "changed" | "unpinned"> = { 404: "none", 412: "changed", 428: "unpinned" };
const ANSWER_MS = 20_000;
// One strong version. A weak one could stand for another copy, so nothing can be asked with it.
const VERSION = /^"[\w.-]{1,128}"$/;
const GRANT_HEADER = "x-atlas-research-access";
const grantOf = (res: Response): Grant => {
  const sent = res.headers.get(GRANT_HEADER);
  return sent === null || /^[a-f0-9]{64}$/.test(sent) ? sent : "unfit";
};
const PROJECT = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

const EMPTY: ReaderState = {
  phase: "loading", why: null, projects: [], names: {}, chosen: null, view: null, blank: null, items: {}, newer: false, busy: false, away: false,
};

export function createReader(ask: typeof fetch = (...args) => fetch(...args)) {
  let state = EMPTY;
  const listeners = new Set<() => void>();
  const set = (next: Partial<ReaderState>) => {
    state = { ...state, ...next };
    for (const run of listeners) run();
  };
  /** Ends with the access. */
  const life = new AbortController();
  /** For the texts. Ends when another project, or another copy of it, comes on the screen. */
  let turn = new AbortController();
  /** For the overview. Ends with the next look, because only the newest one surely came after a change of access. */
  let looking = new AbortController();
  /** The look that is on its way: its place in the order of the requests, and a grant that it must not bring back. */
  let pending: { order: number; not?: Grant } | null = null;
  let order = 0;
  let lookedAt = 0;
  let polls = 0;
  /** Ends when the titles on their way could belong to an earlier grant. Whoever ends it looks for them again. */
  let naming = new AbortController();
  /** Projects whose title is not known, or has to be confirmed. */
  const due = new Set<string>();
  /** For each project, the grant of what was loaded. Only compared here: never shown, stored or sent. */
  const grants = new Map<string, Grant>();

  async function get(path: string, signal: AbortSignal, version?: string): Promise<Answer> {
    const own = new AbortController();
    const stop = () => own.abort();
    const timer = setTimeout(stop, ANSWER_MS);
    signal.addEventListener("abort", stop);
    try {
      if (signal.aborted) return { kind: "stopped" };
      const res = await ask(`${ROOT}api/projects${path}`, {
        headers: version === undefined ? {} : { "if-match": version },
        cache: "no-store", credentials: "same-origin", redirect: "error", referrerPolicy: "no-referrer", signal: own.signal,
      });
      const text = res.ok ? await res.text() : "";
      if (signal.aborted) return { kind: "stopped" };
      if (res.status === 401 || res.status === 403) return { kind: res.status === 401 ? "sign-in" : "access" };
      const grant = grantOf(res), refused = REFUSED[res.status];
      if (refused) return { kind: refused, grant };
      if (!res.ok) return { kind: "away" };
      try {
        return { kind: "ok", json: JSON.parse(text), version: res.headers.get("etag"), grant };
      } catch {
        return { kind: "unreadable", grant };
      }
    } catch {
      return { kind: signal.aborted ? "stopped" : "away" };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }

  /** Drops everything that was protected, also what is still on its way. */
  const end = (why: "sign-in" | "access") => {
    life.abort();
    turn.abort();
    looking.abort();
    pending = null;
    naming.abort();
    grants.clear();
    set({ ...EMPTY, phase: "ended", why });
  };
  const nextTurn = () => {
    turn.abort();
    turn = new AbortController();
  };
  /**
   * False if what was loaded does not belong to the grant of this answer. Then all of it is gone, with the titles of the
   * other projects, because one change of access is often a change of all. An answer without a grant proves nothing, so
   * it does not go with a text that has one. Only a server that never names a grant works as before.
   */
  const sameGrant = (project: string, grant: Grant): boolean => {
    const known = grants.get(project);
    if (grant !== "unfit" && (known === undefined || known === grant)) {
      grants.set(project, grant);
      return true;
    }
    nextTurn();
    naming.abort();
    grants.clear();
    for (const p of state.projects) due.add(p);
    if (grant !== "unfit") grants.set(project, grant);
    set({ names: {}, view: null, blank: "regranted", items: {}, newer: false, busy: false, away: false });
    return false;
  };
  const read = (answer: Answer, project: string) => {
    if (answer.kind !== "ok" || answer.grant === "unfit") return null;
    const overview = readOverview(answer.json, project);
    return overview && answer.version && VERSION.test(answer.version) ? { version: answer.version, overview } : null;
  };

  /**
   * Asks for the overview. `take` puts a newer copy on the screen. Without it, the newer copy is only offered. Takes the
   * place of a look that is still on its way. False if that happened to this one, or if the access is gone. A `quiet`
   * look leaves the reason for an empty page there until it knows better.
   */
  async function look(take: boolean, quiet = false): Promise<boolean> {
    const project = state.chosen;
    if (state.phase !== "ready" || project === null) return false;
    looking.abort();
    const { signal } = (looking = new AbortController());
    const own: NonNullable<typeof pending> = (pending = { order: ++order });
    lookedAt = Date.now();
    if (!state.view && !quiet) set({ blank: "loading" });
    set({ busy: take });
    const answer = await get(`/${project}`, signal);
    if (signal.aborted || answer.kind === "stopped") return false;
    pending = null;
    // It was on its way while a text showed a later grant.
    if (own.not !== undefined && judged(answer) && answer.grant === own.not) {
      set({ busy: false });
      return false;
    }
    if (answer.kind === "sign-in" || answer.kind === "access") {
      end(answer.kind);
      return false;
    }
    if (judged(answer)) sameGrant(project, answer.grant);
    arrived(answer, project, take);
    if (judged(answer) && naming.signal.aborted) await nameOthers();
    return true;
  }

  /** Puts the answer about the chosen project on the screen. */
  function arrived(answer: Answer, project: string, take: boolean): void {
    const was = state.view;
    if (answer.kind === "none") {
      due.delete(project);
      nextTurn();
      return set({ view: null, blank: "none", items: {}, newer: false, busy: false, away: false });
    }
    const view = read(answer, project);
    if (!view) return set({ busy: false, away: was !== null, blank: was ? null : answer.kind === "away" ? "failed" : "unreadable" });
    due.delete(project);
    const names = { ...state.names, [project]: view.overview.title };
    if (was && was.version === view.version) {
      // The same copy. Only what the Hub knows about the laptop can be new.
      const items = Object.fromEntries(Object.entries(state.items).filter(([, item]) => item.state !== "waiting"));
      return set({ names, view: { ...was, overview: { ...was.overview, sync: view.overview.sync } }, items, newer: false, busy: false, away: false });
    }
    if (was && !take) return set({ newer: true, busy: false, away: false });
    nextTurn();
    set({ names, view, blank: null, items: {}, newer: false, busy: false, away: false });
  }

  /** The list has IDs only. So the page asks for each other overview, and keeps the title and its grant alone. */
  async function nameOthers(): Promise<void> {
    naming.abort();
    const { signal } = (naming = new AbortController());
    for (const id of state.projects) {
      if (signal.aborted) return;
      if (!due.has(id)) continue;
      const answer = await get(`/${id}`, signal);
      if (answer.kind === "stopped") return;
      if (answer.kind === "sign-in") return end("sign-in");
      if (answer.kind === "access" && id === state.chosen) return end("access");
      // It was opened meanwhile, or the Hub does not answer.
      if (!due.has(id) || answer.kind === "away") continue;
      due.delete(id);
      const { [id]: was, ...names } = state.names;
      const grant = judged(answer) && answer.grant !== "unfit" ? answer.grant : undefined;
      // Without a new title, the old one stays only under the grant that it came with.
      const title = read(answer, id)?.overview.title ?? (grant !== undefined && grants.get(id) === grant ? was : undefined);
      if (grant === undefined) grants.delete(id);
      else grants.set(id, grant);
      set({ names: title === undefined ? names : { ...names, [id]: title }, ...(answer.kind === "access" ? { projects: state.projects.filter((p) => p !== id) } : {}) });
    }
  }

  return {
    get: () => state,
    subscribe: (run: () => void) => {
      listeners.add(run);
      return () => void listeners.delete(run);
    },
    async start(): Promise<void> {
      if (life.signal.aborted) return;
      naming.abort();
      grants.clear();
      due.clear();
      set(EMPTY);
      const answer = await get("", life.signal);
      if (answer.kind === "stopped") return;
      if (answer.kind === "sign-in" || answer.kind === "access") return end(answer.kind);
      const projects = answer.kind === "ok" ? (answer.json as { projects?: unknown } | null)?.projects : null;
      if (!Array.isArray(projects) || !projects.every((p) => typeof p === "string" && PROJECT.test(p))) return set({ phase: "failed" });
      for (const p of projects) due.add(p);
      set({ phase: "ready", projects, chosen: projects[0] ?? null });
      if (await look(true) && naming.signal.aborted) await nameOthers();
    },
    async choose(project: string): Promise<void> {
      if (state.phase !== "ready" || project === state.chosen || !state.projects.includes(project)) return;
      nextTurn();
      naming.abort();
      set({ chosen: project, view: null, blank: "loading", items: {}, newer: false, busy: false, away: false });
      await look(true);
    },
    /** Shows the newest copy. */
    async refresh(): Promise<void> {
      if (!state.busy) await look(true);
    },
    /** Looks if there is a newer copy, and if the titles still belong to this phone. A newer copy is only offered. */
    async check(): Promise<void> {
      naming.abort();
      for (const p of state.projects) if (p !== state.chosen) due.add(p);
      // A copy that the user already asked for is still taken.
      await look(state.busy);
    },
    /** When the page last asked for the overview, for whatever reason. */
    lookedAt: () => lookedAt,
    /**
     * For a page that stays open: a check that never takes the place of another request and never changes the screen for
     * a newer copy. It confirms one other title each time, so its cost does not grow with the number of projects.
     */
    async poll(): Promise<void> {
      if (state.phase !== "ready" || pending || state.blank === "regranted") return;
      const others = state.projects.filter((p) => p !== state.chosen);
      if (others.length > 0) due.add(others[polls++ % others.length]!);
      naming.abort();
      await look(false, true);
    },
    /** Loads one text of the copy on the screen. */
    async open(id: string): Promise<void> {
      const { view, chosen } = state;
      if (!view || state.items[id]?.state === "ready" || state.items[id]?.state === "loading") return;
      const { copy } = view.overview;
      if (id === CURRENT ? !copy.current : !copy.records.some((r) => r.id === id) && !copy.notes.some((n) => n.id === id)) return;
      const { signal } = turn;
      const put = (item: ItemState, more: Partial<ReaderState> = {}) => set({ ...more, items: { ...state.items, [id]: item } });
      // The Hub has another copy by now and would refuse.
      if (state.newer) return put({ state: "waiting" });
      put({ state: "loading" });
      const mine = ++order, before = grants.get(chosen!);
      const answer = await get(`/${chosen}/items/${id}`, signal, view.version);
      if (signal.aborted || answer.kind === "stopped") return;
      if (answer.kind === "sign-in" || answer.kind === "access") return end(answer.kind);
      // Loading the rest again by itself could go on for ever with a server that names the grant only sometimes.
      if (judged(answer) && !sameGrant(chosen!, answer.grant)) {
        // An overview that was asked before this text can be from before the change. A later one may still come, but
        // not with the grant that has just ended.
        if (pending && pending.order < mine) {
          looking.abort();
          pending = null;
        } else if (pending && before !== undefined) pending.not = before;
        return;
      }
      if (answer.kind === "changed" || (answer.kind === "ok" && answer.version !== view.version)) return put({ state: "waiting" }, { newer: true });
      if (answer.kind === "none") return put({ state: "missing" });
      const item = answer.kind === "ok" ? readItem(answer.json, id) : null;
      put(item ? { state: "ready", text: item.text } : { state: "failed" });
    },
  };
}
export type Reader = ReturnType<typeof createReader>;

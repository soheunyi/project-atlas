// Use the compiled launcher and real guarded save, but only a synthetic project and in-memory HTTP.
import fs from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { createFallbackClient } from "../web/src/laptopFallback/client.ts";
import { newNote } from "../web/src/research/notes.ts";
import { ResearchStore } from "../web/src/research/store.ts";

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

export function lateSaveTests(start: () => Promise<{
  token: string;
  dispatch: (url: string, init?: RequestInit) => Promise<Response>;
}>) {
  it.runIf(process.platform === "darwin").each(["Undo", "newer text"])(
    "protects %s when the original deletion commits after the reconnect GET arrives", async change => {
      const { dispatch, token } = await start();
      const syncing = gate(), resume = gate(), reading = gate();
      const project = "/api/fallback/atlas/tides";
      let timedOut: Promise<Response> | undefined;
      let reconnectView: Promise<Response> | undefined;
      let puts = 0;
      const client = createFallbackClient(() => [], async (url, init = {}) => {
        const answer = dispatch(String(url), init);
        if (init.method === "PUT" && ++puts === 2) {
          timedOut = answer;
          await syncing.wait;
          throw new DOMException("synthetic lost response", "TimeoutError");
        }
        if (url === project && timedOut && !reconnectView) {
          reconnectView = answer.then(res => res.clone());
          reading.release();
        }
        return answer;
      });
      const store = new ResearchStore("tides", {
        load: id => client.request("GET", "/api/atlas/" + id),
        save: (id, body) => client.request("PUT", "/api/atlas/" + id + "/map", body),
        link: async () => { throw new Error("no linking"); },
      });
      await client.connect(token);
      await store.load();
      store.addNote(newNote("n", 0, 0));
      store.finish("n", "original");
      await store.save();
      expect(store.get().saving).toBe("saved");

      // Pause the first temporary file sync before rename, not the response after commit.
      const original = fs.open;
      const pause = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        const handle = await original(...args);
        if (String(args[0]).endsWith(".tmp")) {
          const sync = handle.sync.bind(handle);
          handle.sync = async () => { syncing.release(); await resume.wait; await sync(); };
        }
        return handle;
      });
      try {
        store.remove("n");
        await store.save();
        expect(client.get().state).toBe("stopped");
        store.undo();
        if (change === "newer text") store.finish("n", change);
        const expected = change === "Undo" ? "original" : change;
        expect(store.atRisk).toBe(true);
        await client.connect(token);
        const reads = vi.spyOn(fs, "lstat");
        const reconnect = store.load();
        await reading.wait;
        // The request reached the handler. It must wait before reading the old folder.
        expect(reads.mock.calls.some(([file]) => file === store.get().root)).toBe(false);
        expect(store.atRisk).toBe(true);
        resume.release();
        expect((await timedOut!).status).toBe(200);
        await reconnect;
        expect(await (await reconnectView!).json()).toMatchObject({ state: "ready", map: { notes: [] } });
        expect(store.atRisk).toBe(true);
        await store.load();
        expect(store.get()).toMatchObject({ saving: "failed", map: { notes: [{ text: expected }] } });
        expect(store.atRisk).toBe(true);
        expect(puts).toBe(2);
        await store.save();
        expect(puts).toBe(3);
        expect(store.atRisk).toBe(false);
        const disk = await dispatch(project, { headers: { authorization: "Bearer " + token } });
        expect(await disk.json()).toMatchObject({ map: { notes: [{ text: expected }] } });
      } finally {
        resume.release();
        await timedOut;
        pause.mockRestore();
      }
    });
}

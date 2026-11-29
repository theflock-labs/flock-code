import fs from "node:fs";
import path from "node:path";
import { DEFAULT_SETTINGS } from "../shared/types";
import type { Collection, DocTypes, Id, Patch, Settings, Snapshot } from "../shared/types";

// The ledger on disk: one append-only JSONL file per collection.
//
// Every write is one appended line (the whole record, last one wins), flushed
// before the call returns. So nothing you say can be lost to a crash between
// "typed" and "saved", a torn last line costs that line and nothing else, and
// the files can be read with `tail`. Files are rewritten with only their live
// records when they have grown to more than twice that.

/** Something an agent is to be told, kept until it has been. Not shown in the
 *  window; it is how a report survives the app closing before its lead woke. */
export interface Mail {
  id: Id;
  to: Id;
  /** Who it is from, as the recipient should read it: "Remi", "Nova (engineer, API-12)". */
  from: string;
  kind: "note" | "report" | "answer" | "review" | "message" | "system";
  text: string;
  noteId?: Id;
  at: number;
  deliveredAt?: number;
}

interface AllDocs extends DocTypes {
  mail: Mail;
}
type AnyCollection = keyof AllDocs;

const COLLECTIONS: AnyCollection[] = ["teams", "agents", "notes", "tasks", "messages", "questions", "mail"];
const WINDOW_COLLECTIONS: Collection[] = ["teams", "agents", "notes", "tasks", "messages", "questions"];

export class Store {
  private maps = new Map<AnyCollection, Map<Id, { id: Id }>>();
  private lines = new Map<AnyCollection, number>();
  private settingsValue: Settings = structuredClone(DEFAULT_SETTINGS);
  private pending: Patch[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private listeners = new Set<(patches: Patch[]) => void>();
  /** Counters that must never repeat, even across restarts. */
  private counters: Record<string, number> = {};

  constructor(private dir: string) {
    for (const c of COLLECTIONS) this.maps.set(c, new Map());
  }

  // ── Loading ────────────────────────────────────────────────────────────────

  load(): void {
    for (const c of COLLECTIONS) {
      const file = this.file(c);
      const map = this.maps.get(c)!;
      let count = 0;
      if (fs.existsSync(file)) {
        const text = fs.readFileSync(file, "utf8");
        for (const line of text.split("\n")) {
          if (!line) continue;
          count += 1;
          try {
            const rec = JSON.parse(line) as { id: Id; _gone?: boolean };
            if (rec._gone) map.delete(rec.id);
            else map.set(rec.id, rec);
          } catch {
            // A torn line from a crash mid-append: skip it.
          }
        }
      }
      this.lines.set(c, count);
      if (count > map.size * 2 + 200) this.compact(c);
    }
    // Records written before a field existed get its default.
    for (const [id, doc] of this.maps.get("teams")!) {
      const t = doc as Partial<DocTypes["teams"]> & { id: Id };
      if (!Array.isArray(t.connectors) || t.inheritConnectors === undefined) {
        this.maps.get("teams")!.set(id, { ...t, connectors: t.connectors ?? [], inheritConnectors: t.inheritConnectors ?? true } as { id: Id });
      }
    }
    const meta = this.readJson<{ settings?: Partial<Settings>; counters?: Record<string, number> }>("meta.json");
    if (meta?.settings) {
      this.settingsValue = {
        ...structuredClone(DEFAULT_SETTINGS),
        ...meta.settings,
        chief: { ...DEFAULT_SETTINGS.chief, ...meta.settings.chief },
        defaults: {
          lead: { ...DEFAULT_SETTINGS.defaults.lead, ...meta.settings.defaults?.lead },
          workers: { ...DEFAULT_SETTINGS.defaults.workers, ...meta.settings.defaults?.workers },
        },
      };
    }
    this.counters = meta?.counters ?? {};
  }

  private file(c: AnyCollection): string {
    return path.join(this.dir, `${c}.jsonl`);
  }

  private readJson<T>(name: string): T | null {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, name), "utf8")) as T;
    } catch {
      return null;
    }
  }

  private writeMeta(): void {
    const file = path.join(this.dir, "meta.json");
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ settings: this.settingsValue, counters: this.counters }, null, 2));
    fs.renameSync(tmp, file);
  }

  private compact(c: AnyCollection): void {
    const map = this.maps.get(c)!;
    const file = this.file(c);
    const tmp = `${file}.tmp`;
    let out = "";
    for (const doc of map.values()) out += `${JSON.stringify(doc)}\n`;
    fs.writeFileSync(tmp, out);
    fs.renameSync(tmp, file);
    this.lines.set(c, map.size);
  }

  // ── Reading ────────────────────────────────────────────────────────────────

  get<C extends AnyCollection>(c: C, id: Id | null | undefined): AllDocs[C] | undefined {
    if (!id) return undefined;
    return this.maps.get(c)!.get(id) as AllDocs[C] | undefined;
  }

  all<C extends AnyCollection>(c: C): AllDocs[C][] {
    return [...this.maps.get(c)!.values()] as AllDocs[C][];
  }

  find<C extends AnyCollection>(c: C, pred: (doc: AllDocs[C]) => boolean): AllDocs[C][] {
    return this.all(c).filter(pred);
  }

  get settings(): Settings {
    return this.settingsValue;
  }

  snapshot(): Snapshot {
    return {
      settings: this.settingsValue,
      teams: this.all("teams"),
      agents: this.all("agents"),
      notes: this.all("notes"),
      tasks: this.all("tasks"),
      messages: this.all("messages"),
      questions: this.all("questions"),
    };
  }

  /** The next value of a named counter: 1, 2, 3… for as long as the ledger lives. */
  next(counter: string): number {
    const n = (this.counters[counter] ?? 0) + 1;
    this.counters[counter] = n;
    this.writeMeta();
    return n;
  }

  // ── Writing ────────────────────────────────────────────────────────────────

  /** Save a record (new or changed) and tell the window. */
  put<C extends AnyCollection>(c: C, doc: AllDocs[C]): AllDocs[C] {
    this.maps.get(c)!.set(doc.id, doc);
    fs.appendFileSync(this.file(c), `${JSON.stringify(doc)}\n`);
    this.lines.set(c, (this.lines.get(c) ?? 0) + 1);
    this.emit(c, doc);
    return doc;
  }

  /** Change some fields of a record. Returns the new record, or undefined if
   *  there is none with that id. */
  update<C extends AnyCollection>(c: C, id: Id, change: Partial<AllDocs[C]>): AllDocs[C] | undefined {
    const cur = this.get(c, id);
    if (!cur) return undefined;
    return this.put(c, { ...cur, ...change });
  }

  /** Change fields that are only worth knowing while the app runs (what an
   *  agent is doing this second): the window is told, the file is not. */
  touch<C extends AnyCollection>(c: C, id: Id, change: Partial<AllDocs[C]>): AllDocs[C] | undefined {
    const cur = this.get(c, id);
    if (!cur) return undefined;
    const doc = { ...cur, ...change };
    this.maps.get(c)!.set(id, doc);
    this.emit(c, doc);
    return doc;
  }

  remove(c: AnyCollection, id: Id): void {
    if (!this.maps.get(c)!.delete(id)) return;
    fs.appendFileSync(this.file(c), `${JSON.stringify({ id, _gone: true })}\n`);
    if (isWindowCollection(c)) this.queue({ collection: c, removed: id });
  }

  setSettings(patch: Partial<Settings>): void {
    this.settingsValue = { ...this.settingsValue, ...patch };
    this.writeMeta();
    this.queue({ settings: this.settingsValue });
  }

  // ── Telling the window ─────────────────────────────────────────────────────

  onPatches(cb: (patches: Patch[]) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit<C extends AnyCollection>(c: C, doc: AllDocs[C]): void {
    if (!isWindowCollection(c)) return;
    this.queue({ collection: c, doc } as Patch);
  }

  private queue(patch: Patch): void {
    this.pending.push(patch);
    if (this.flushTimer) return;
    // One message per frame-ish, however many records changed in it.
    this.flushTimer = setTimeout(() => this.flush(), 30);
  }

  flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (!this.pending.length) return;
    const batch = this.pending;
    this.pending = [];
    for (const cb of this.listeners) cb(batch);
  }
}

function isWindowCollection(c: AnyCollection): c is Collection {
  return (WINDOW_COLLECTIONS as string[]).includes(c);
}

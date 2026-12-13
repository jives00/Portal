import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

/**
 * The ToDo tab's data: lists, and items in them. One JSON file at `$DATA_DIR/todo.json`, written
 * atomically like the other stores. Every change bumps a server-wide `rev`; records keep the rev
 * they last changed at, and deletes leave a tombstone (`deletedAt`), so a client (the web page now,
 * an Android app later) can ask for "everything since rev N" and keep a local copy in step.
 * Ids are made by the client, so an offline client can create items and replay them later; a
 * create with an id that exists is an update, which makes replays safe.
 */

export const MAIN_ID = 'main';
export const LIST_KINDS = ['todo', 'ideas'] as const;
const DONE_KEEP_MS = 30 * 24 * 3600e3;
const TOMBSTONE_KEEP_MS = 60 * 24 * 3600e3;

const id = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
const stamp = z.string();

export const TagSchema = z
  .string()
  .trim()
  .toLowerCase()
  .transform((t) => t.replace(/^#+/, '').replace(/\s+/g, '-'))
  .pipe(z.string().min(1).max(30));

export const ListSchema = z.object({
  id,
  name: z.string().trim().min(1, 'name is required').max(40),
  /** `ideas` lists show one box per tag; `todo` lists are one plain box. */
  kind: z.enum(LIST_KINDS).default('todo'),
  order: z.number().default(0),
  updatedAt: stamp,
  rev: z.number().int(),
  deletedAt: stamp.nullable().default(null),
});
export type TodoList = z.infer<typeof ListSchema>;

export const ItemSchema = z.object({
  id,
  listId: id,
  text: z.string().trim().min(1, 'text is required').max(500),
  tags: z.array(TagSchema).max(5).default([]),
  doneAt: stamp.nullable().default(null),
  createdAt: stamp,
  updatedAt: stamp,
  rev: z.number().int(),
  deletedAt: stamp.nullable().default(null),
});
export type TodoItem = z.infer<typeof ItemSchema>;

const FileSchema = z.object({ rev: z.number().int(), lists: z.array(ListSchema), items: z.array(ItemSchema) });
type FileData = z.infer<typeof FileSchema>;

/** What a client may send for a list or an item. */
const ListInput = z.object({ id: id.optional(), name: z.string(), kind: z.enum(LIST_KINDS).optional(), order: z.number().optional() });
const ItemInput = z.object({
  id: id.optional(),
  listId: id.optional(),
  text: z.string(),
  tags: z.array(z.string()).optional(),
  createdAt: stamp.optional(),
});
const ItemPatch = z.object({
  listId: id.optional(),
  text: z.string().optional(),
  tags: z.array(z.string()).optional(),
  done: z.boolean().optional(),
  /** `false` brings back an item deleted a moment ago (undo). */
  deleted: z.literal(false).optional(),
});
const ListPatch = z.object({ name: z.string().optional(), order: z.number().optional() });

const httpError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const newId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

export class TodoStore {
  private data: FileData;

  constructor(private file: string, private log: { warn: (m: string) => void } = console, private now: () => Date = () => new Date()) {
    this.data = this.load();
    this.ensureDefaults();
  }

  /** Everything, or only what changed after `since` (tombstones included, so clients can drop them). */
  get(since?: number) {
    const { rev, lists, items } = this.data;
    if (since === undefined) {
      return { rev, lists: lists.filter((l) => !l.deletedAt), items: items.filter((i) => !i.deletedAt) };
    }
    return { rev, lists: lists.filter((l) => l.rev > since), items: items.filter((i) => i.rev > since) };
  }

  tags(): { tag: string; count: number }[] {
    const n = new Map<string, number>();
    for (const i of this.data.items) if (!i.deletedAt && !i.doneAt) for (const t of i.tags) n.set(t, (n.get(t) ?? 0) + 1);
    return [...n].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }

  addList(body: unknown): TodoList {
    const input = ListInput.parse(body);
    const name = input.name.trim();
    const live = this.data.lists.filter((l) => !l.deletedAt);
    const existing = input.id ? this.data.lists.find((l) => l.id === input.id) : undefined;
    if (live.some((l) => l.id !== input.id && l.name.toLowerCase() === name.toLowerCase())) {
      throw httpError(409, `There is already a list called "${name}"`);
    }
    const next = ListSchema.parse({
      id: input.id ?? newId(),
      name,
      kind: input.kind ?? existing?.kind ?? 'todo',
      order: input.order ?? existing?.order ?? Math.max(0, ...live.map((l) => l.order)) + 1,
      updatedAt: this.stamp(),
      rev: this.data.rev + 1,
      deletedAt: null,
    });
    this.put(this.data.lists, next);
    this.commit(next.rev);
    return next;
  }

  patchList(listId: string, body: unknown): TodoList {
    const patch = ListPatch.parse(body);
    const cur = this.list(listId);
    const name = patch.name !== undefined ? patch.name.trim() : cur.name;
    if (this.data.lists.some((l) => !l.deletedAt && l.id !== listId && l.name.toLowerCase() === name.toLowerCase())) {
      throw httpError(409, `There is already a list called "${name}"`);
    }
    const next = ListSchema.parse({ ...cur, name, order: patch.order ?? cur.order, updatedAt: this.stamp(), rev: this.data.rev + 1 });
    this.put(this.data.lists, next);
    this.commit(next.rev);
    return next;
  }

  /** Items in a deleted list move to the main list; they are never deleted with it. */
  removeList(listId: string): boolean {
    if (listId === MAIN_ID) throw httpError(400, 'The main list cannot be deleted');
    const cur = this.data.lists.find((l) => l.id === listId && !l.deletedAt);
    if (!cur) return false;
    const rev = this.data.rev + 1;
    const at = this.stamp();
    this.data.items = this.data.items.map((i) => (i.listId === listId && !i.deletedAt ? { ...i, listId: MAIN_ID, updatedAt: at, rev } : i));
    this.put(this.data.lists, { ...cur, deletedAt: at, updatedAt: at, rev });
    this.commit(rev);
    return true;
  }

  /** Creates an item; an existing id is updated instead, so replaying a queued create is harmless. */
  addItem(body: unknown): TodoItem {
    const input = ItemInput.parse(body);
    const listId = input.listId ?? MAIN_ID;
    this.list(listId);
    const existing = input.id ? this.data.items.find((i) => i.id === input.id) : undefined;
    const at = this.stamp();
    const next = ItemSchema.parse({
      id: input.id ?? newId(),
      listId,
      text: input.text,
      tags: dedupe(input.tags ?? []),
      doneAt: existing?.doneAt ?? null,
      createdAt: existing?.createdAt ?? input.createdAt ?? at,
      updatedAt: at,
      rev: this.data.rev + 1,
      deletedAt: null,
    });
    this.put(this.data.items, next);
    this.commit(next.rev);
    return next;
  }

  patchItem(itemId: string, body: unknown): TodoItem {
    const patch = ItemPatch.parse(body);
    const cur = this.data.items.find((i) => i.id === itemId);
    if (!cur || (cur.deletedAt && patch.deleted !== false)) throw httpError(404, 'No such item');
    if (patch.listId) this.list(patch.listId);
    const at = this.stamp();
    const next = ItemSchema.parse({
      ...cur,
      listId: patch.listId ?? cur.listId,
      text: patch.text ?? cur.text,
      tags: patch.tags ? dedupe(patch.tags) : cur.tags,
      doneAt: patch.done === undefined ? cur.doneAt : patch.done ? (cur.doneAt ?? at) : null,
      deletedAt: patch.deleted === false ? null : cur.deletedAt,
      updatedAt: at,
      rev: this.data.rev + 1,
    });
    this.put(this.data.items, next);
    this.commit(next.rev);
    return next;
  }

  removeItem(itemId: string): boolean {
    const cur = this.data.items.find((i) => i.id === itemId && !i.deletedAt);
    if (!cur) return false;
    const at = this.stamp();
    this.put(this.data.items, { ...cur, deletedAt: at, updatedAt: at, rev: this.data.rev + 1 });
    this.commit(this.data.rev + 1);
    return true;
  }

  /** Drops done items after 30 days and old tombstones. Run at start and hourly. */
  sweep(): number {
    const t = this.now().getTime();
    const keep = (i: TodoItem) =>
      !(i.doneAt && t - Date.parse(i.doneAt) > DONE_KEEP_MS) && !(i.deletedAt && t - Date.parse(i.deletedAt) > TOMBSTONE_KEEP_MS);
    const items = this.data.items.filter(keep);
    const lists = this.data.lists.filter((l) => !(l.deletedAt && t - Date.parse(l.deletedAt) > TOMBSTONE_KEEP_MS));
    const dropped = this.data.items.length - items.length + this.data.lists.length - lists.length;
    if (dropped) {
      this.data = { ...this.data, items, lists };
      this.write();
    }
    return dropped;
  }

  /** Copies the data file to `<dir>/todo-YYYY-MM-DD.json` once a day and keeps the newest `keep`. */
  backup(dir: string, keep = 14): void {
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `todo-${this.now().toISOString().slice(0, 10)}.json`);
    if (!fs.existsSync(target) && fs.existsSync(this.file)) fs.copyFileSync(this.file, target);
    const old = fs.readdirSync(dir).filter((f) => /^todo-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().slice(0, -keep);
    for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
  }

  private list(listId: string): TodoList {
    const l = this.data.lists.find((x) => x.id === listId && !x.deletedAt);
    if (!l) throw httpError(404, 'No such list');
    return l;
  }

  private stamp() {
    return this.now().toISOString();
  }

  private put<T extends { id: string }>(arr: T[], rec: T) {
    const i = arr.findIndex((x) => x.id === rec.id);
    if (i >= 0) arr[i] = rec;
    else arr.push(rec);
  }

  private commit(rev: number) {
    this.data.rev = rev;
    this.write();
  }

  private write() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  private ensureDefaults() {
    const at = this.stamp();
    let changed = false;
    if (!this.data.lists.some((l) => l.id === MAIN_ID && !l.deletedAt)) {
      this.data.rev += 1;
      this.put(this.data.lists, { id: MAIN_ID, name: 'ToDo', kind: 'todo', order: 0, updatedAt: at, rev: this.data.rev, deletedAt: null });
      changed = true;
    }
    if (!this.data.lists.some((l) => !l.deletedAt && l.kind === 'ideas') && this.data.lists.length <= 1) {
      this.data.rev += 1;
      this.put(this.data.lists, { id: 'ideas', name: 'Ideas', kind: 'ideas', order: 1, updatedAt: at, rev: this.data.rev, deletedAt: null });
      changed = true;
    }
    if (changed) this.write();
  }

  private load(): FileData {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const r = FileSchema.safeParse(raw);
      if (r.success) return r.data;
      this.log.warn(`${this.file} failed validation, starting empty (the daily backup has the old data): ${r.error.message}`);
      fs.copyFileSync(this.file, `${this.file}.invalid`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.log.warn(`Could not read ${this.file}: ${(err as Error).message}`);
    }
    return { rev: 0, lists: [], items: [] };
  }
}

function dedupe(tags: string[]): string[] {
  const out: string[] = [];
  for (const t of tags) {
    const parsed = TagSchema.parse(t);
    if (!out.includes(parsed)) out.push(parsed);
  }
  return out;
}

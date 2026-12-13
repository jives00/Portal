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
 * Lists sit in columns (`column`), and order is a number on every list and item (lower comes first); a client reorders by sending a value
 * between its new neighbours, so one move is one small change. An item may have a `parentId`, making
 * it a subtask of a top-level item in the same list (one level deep only).
 */

export const MAIN_ID = 'main';
/** The web page lays lists out in this many columns; a list's `column` is 0 to COLUMNS - 1. */
export const COLUMNS = 3;
const DONE_KEEP_MS = 30 * 24 * 3600e3;
const TOMBSTONE_KEEP_MS = 60 * 24 * 3600e3;

const id = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
const stamp = z.string();
/** A calendar day, `YYYY-MM-DD`; display only (no reminders). */
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'dueDate must be YYYY-MM-DD').refine((d) => !Number.isNaN(Date.parse(d)), 'dueDate is not a date');

export const ListSchema = z.object({
  id,
  name: z.string().trim().min(1, 'name is required').max(40),
  /** Which column the list sits in; `order` ranks lists within a column. */
  column: z.number().int().min(0).max(COLUMNS - 1).default(0),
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
  /** Set on a subtask: the top-level item it belongs to. Subtasks stay in their parent's list. */
  parentId: id.nullable().default(null),
  order: z.number().default(0),
  dueDate: day.nullable().default(null),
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
const column = z.number().int().min(0).max(COLUMNS - 1);
const ListInput = z.object({ id: id.optional(), name: z.string(), column: column.optional(), order: z.number().optional() });
const ItemInput = z.object({
  id: id.optional(),
  listId: id.optional(),
  text: z.string(),
  parentId: id.nullable().optional(),
  order: z.number().optional(),
  dueDate: day.nullable().optional(),
  createdAt: stamp.optional(),
});
const ItemPatch = z.object({
  listId: id.optional(),
  text: z.string().optional(),
  /** Make it a subtask of this item, or `null` to make it a top-level item again. */
  parentId: id.nullable().optional(),
  order: z.number().optional(),
  /** `null` clears it. */
  dueDate: day.nullable().optional(),
  done: z.boolean().optional(),
  /** `false` brings back an item deleted a moment ago (undo). */
  deleted: z.literal(false).optional(),
});
const ListPatch = z.object({ name: z.string().optional(), column: column.optional(), order: z.number().optional() });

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

  addList(body: unknown): TodoList {
    const input = ListInput.parse(body);
    const name = input.name.trim();
    const live = this.data.lists.filter((l) => !l.deletedAt);
    const existing = input.id ? this.data.lists.find((l) => l.id === input.id) : undefined;
    if (live.some((l) => l.id !== input.id && l.name.toLowerCase() === name.toLowerCase())) {
      throw httpError(409, `There is already a list called "${name}"`);
    }
    // A new list goes under the shortest column, at its bottom.
    const counts = Array.from({ length: COLUMNS }, (_, c) => live.filter((l) => l.column === c).length);
    const col = input.column ?? existing?.column ?? counts.indexOf(Math.min(...counts));
    const next = ListSchema.parse({
      id: input.id ?? newId(),
      name,
      column: col,
      order: input.order ?? existing?.order ?? Math.max(0, ...live.filter((l) => l.column === col).map((l) => l.order)) + 1,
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
    const next = ListSchema.parse({ ...cur, name, column: patch.column ?? cur.column, order: patch.order ?? cur.order, updatedAt: this.stamp(), rev: this.data.rev + 1 });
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
    const existing = input.id ? this.data.items.find((i) => i.id === input.id) : undefined;
    const parentId = input.parentId !== undefined ? input.parentId : (existing?.parentId ?? null);
    const parent = parentId ? this.parentFor(parentId, existing?.id) : null;
    const listId = parent ? parent.listId : (input.listId ?? existing?.listId ?? MAIN_ID);
    this.list(listId);
    const at = this.stamp();
    const next = ItemSchema.parse({
      id: input.id ?? newId(),
      listId,
      text: input.text,
      parentId,
      // New items go on top of a list; a new subtask goes at the bottom of its parent's.
      order: input.order ?? existing?.order ?? this.edgeOrder(listId, parentId, parent ? 'end' : 'start'),
      dueDate: input.dueDate !== undefined ? input.dueDate : (existing?.dueDate ?? null),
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
    const parentId = patch.parentId !== undefined ? patch.parentId : cur.parentId;
    const parent = parentId ? this.parentFor(parentId, cur.id) : null;
    if (parent && this.children(cur.id).length) throw httpError(400, 'An item with subtasks cannot become a subtask');
    if (cur.parentId && parentId === cur.parentId && patch.listId && patch.listId !== cur.listId) {
      throw httpError(400, 'A subtask moves with its parent');
    }
    const listId = parent ? parent.listId : (patch.listId ?? cur.listId);
    this.list(listId);
    const rev = this.data.rev + 1;
    const at = this.stamp();
    const done = patch.done === undefined ? cur.doneAt : patch.done ? (cur.doneAt ?? at) : null;
    const next = ItemSchema.parse({
      ...cur,
      listId,
      parentId,
      order: patch.order ?? (parentId !== cur.parentId ? this.edgeOrder(listId, parentId, parent ? 'end' : 'start') : cur.order),
      text: patch.text ?? cur.text,
      dueDate: patch.dueDate !== undefined ? patch.dueDate : cur.dueDate,
      doneAt: done,
      deletedAt: patch.deleted === false ? null : cur.deletedAt,
      updatedAt: at,
      rev,
    });
    // Subtasks follow their parent: to another list, into done, and back out of done or deletion.
    for (const c of this.children(cur.id, true)) {
      const moved = c.listId !== listId;
      let doneAt = c.doneAt;
      if (patch.done === true && !c.doneAt && !c.deletedAt) doneAt = done;
      else if (patch.done === false && c.doneAt && c.doneAt === cur.doneAt) doneAt = null;
      const restore = patch.deleted === false && c.deletedAt !== null && c.deletedAt === cur.deletedAt;
      if (moved || doneAt !== c.doneAt || restore) {
        this.put(this.data.items, { ...c, listId, doneAt, deletedAt: restore ? null : c.deletedAt, updatedAt: at, rev });
      }
    }
    this.put(this.data.items, next);
    this.commit(rev);
    return next;
  }

  removeItem(itemId: string): boolean {
    const cur = this.data.items.find((i) => i.id === itemId && !i.deletedAt);
    if (!cur) return false;
    const at = this.stamp();
    const rev = this.data.rev + 1;
    for (const c of this.children(cur.id)) this.put(this.data.items, { ...c, deletedAt: at, updatedAt: at, rev });
    this.put(this.data.items, { ...cur, deletedAt: at, updatedAt: at, rev });
    this.commit(rev);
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

  /** Live subtasks of an item (`withDeleted` adds the ones deleted along with it). */
  private children(parentId: string, withDeleted = false): TodoItem[] {
    return this.data.items.filter((i) => i.parentId === parentId && (withDeleted || !i.deletedAt));
  }

  private parentFor(parentId: string, selfId?: string): TodoItem {
    const p = this.data.items.find((i) => i.id === parentId && !i.deletedAt);
    if (!p || p.id === selfId) throw httpError(404, 'No such parent item');
    if (p.parentId) throw httpError(400, 'Subtasks go one level deep');
    return p;
  }

  /** An order value just before the first, or after the last, live item among the same siblings. */
  private edgeOrder(listId: string, parentId: string | null, edge: 'start' | 'end'): number {
    const orders = this.data.items.filter((i) => !i.deletedAt && i.listId === listId && i.parentId === parentId).map((i) => i.order);
    if (!orders.length) return 0;
    return edge === 'start' ? Math.min(...orders) - 1 : Math.max(...orders) + 1;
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
      this.put(this.data.lists, { id: MAIN_ID, name: 'ToDo', column: 0, order: 0, updatedAt: at, rev: this.data.rev, deletedAt: null });
      changed = true;
    }
    if (changed) this.write();
  }

  /**
   * Files from before manual ordering have no `order` on items, and may hold `kind` on lists and
   * `tags` on items (the zod schemas drop those on load; "ideas" lists simply become plain lists).
   * Items get an order that keeps today's look (newest first) and a new rev, so a client's cached
   * copy is replaced on its next pull.
   */
  private migrate(raw: unknown, data: FileData): FileData {
    const r = raw as { items?: { id?: string; order?: unknown }[]; lists?: { id?: string; column?: unknown }[] };
    const unordered = new Set((r.items ?? []).filter((i) => typeof i.order !== 'number').map((i) => i.id));
    const unplaced = new Set((r.lists ?? []).filter((l) => typeof l.column !== 'number').map((l) => l.id));
    if (!unordered.size && !unplaced.size) return data;
    const rev = data.rev + 1;
    if (unordered.size) {
      const byList = new Map<string, TodoItem[]>();
      for (const i of data.items) byList.set(i.listId, [...(byList.get(i.listId) ?? []), i]);
      for (const items of byList.values()) {
        items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
        items.forEach((i, n) => { if (unordered.has(i.id)) Object.assign(i, { order: n, rev }); });
      }
    }
    if (unplaced.size) {
      // Lists used to wrap across a grid; deal them into the columns the same way, row by row.
      [...data.lists].filter((l) => !l.deletedAt).sort((a, b) => a.order - b.order).forEach((l, n) => {
        if (unplaced.has(l.id)) Object.assign(l, { column: n % COLUMNS, rev });
      });
    }
    const out = { ...data, rev };
    this.data = out;
    this.write();
    return out;
  }

  private load(): FileData {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const r = FileSchema.safeParse(raw);
      if (r.success) return this.migrate(raw, r.data);
      this.log.warn(`${this.file} failed validation, starting empty (the daily backup has the old data): ${r.error.message}`);
      fs.copyFileSync(this.file, `${this.file}.invalid`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.log.warn(`Could not read ${this.file}: ${(err as Error).message}`);
    }
    return { rev: 0, lists: [], items: [] };
  }
}

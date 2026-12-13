import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAIN_ID, TodoStore } from '../src/todo/store';

let dir: string;
let clock: number;
const mk = () => new TodoStore(path.join(dir, 'todo.json'), { warn: () => {} }, () => new Date(clock));
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-'));
  clock = Date.parse('2026-12-13T12:00:00Z');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('TodoStore', () => {
  it('seeds only the main list', () => {
    const { lists } = mk().get();
    expect(lists.map((l) => [l.id, l.name])).toEqual([[MAIN_ID, 'ToDo']]);
  });

  it('adds items to the main list by default, newest on top', () => {
    const s = mk();
    const a = s.addItem({ text: '  buy filters ' });
    const b = s.addItem({ text: 'second' });
    expect(a).toMatchObject({ listId: MAIN_ID, text: 'buy filters', parentId: null });
    expect(b.order).toBeLessThan(a.order);
  });

  it('rejects empty text and unknown lists', () => {
    const s = mk();
    expect(() => s.addItem({ text: '   ' })).toThrow();
    expect(() => s.addItem({ text: 'x', listId: 'nope' })).toThrow(/No such list/);
  });

  it('treats a create with an existing id as an update (safe replay)', () => {
    const s = mk();
    s.addItem({ id: 'abc', text: 'one' });
    s.addItem({ id: 'abc', text: 'one' });
    expect(s.get().items).toHaveLength(1);
  });

  it('completes, undoes, deletes and restores', () => {
    const s = mk();
    const i = s.addItem({ text: 'x' });
    expect(s.patchItem(i.id, { done: true }).doneAt).toBeTruthy();
    expect(s.patchItem(i.id, { done: false }).doneAt).toBeNull();
    expect(s.removeItem(i.id)).toBe(true);
    expect(s.get().items).toHaveLength(0);
    expect(() => s.patchItem(i.id, { text: 'y' })).toThrow(/No such item/);
    expect(s.patchItem(i.id, { deleted: false }).deletedAt).toBeNull();
    expect(s.get().items).toHaveLength(1);
  });

  it('syncs by rev, including tombstones', () => {
    const s = mk();
    const a = s.addItem({ text: 'a' });
    const rev = s.get().rev;
    const b = s.addItem({ text: 'b' });
    s.removeItem(a.id);
    const delta = s.get(rev);
    expect(delta.items.map((i) => i.id).sort()).toEqual([a.id, b.id].sort());
    expect(delta.items.find((i) => i.id === a.id)?.deletedAt).toBeTruthy();
    expect(s.get(s.get().rev).items).toEqual([]);
  });

  it('moves items to the main list when their list is deleted, and protects main', () => {
    const s = mk();
    const l = s.addList({ name: 'Vacation' });
    const i = s.addItem({ text: 'passports', listId: l.id });
    expect(s.removeList(l.id)).toBe(true);
    expect(s.get().items.find((x) => x.id === i.id)?.listId).toBe(MAIN_ID);
    expect(() => s.removeList(MAIN_ID)).toThrow(/main list/);
  });

  it('refuses duplicate list names and renames', () => {
    const s = mk();
    expect(() => s.addList({ name: 'todo' })).toThrow(/already/);
    const l = s.addList({ name: 'Trips' });
    expect(s.patchList(l.id, { name: 'Vacation' }).name).toBe('Vacation');
  });

  it('stores an optional due date and lets it be changed or cleared', () => {
    const s = mk();
    expect(s.addItem({ text: 'a' }).dueDate).toBeNull();
    const b = s.addItem({ text: 'b', dueDate: '2026-12-24' });
    expect(b.dueDate).toBe('2026-12-24');
    expect(s.patchItem(b.id, { text: 'b2' }).dueDate).toBe('2026-12-24');
    expect(s.patchItem(b.id, { dueDate: '2027-01-02' }).dueDate).toBe('2027-01-02');
    expect(s.patchItem(b.id, { dueDate: null }).dueDate).toBeNull();
    expect(() => s.addItem({ text: 'x', dueDate: 'tomorrow' })).toThrow();
    expect(() => s.addItem({ text: 'x', dueDate: '2026-13-45' })).toThrow();
  });

  it('places lists in columns, new ones under the shortest, and lets them move', () => {
    const s = mk();
    const cols = () => s.get().lists.map((l) => l.column);
    const a = s.addList({ name: 'A' });
    const b = s.addList({ name: 'B' });
    const c = s.addList({ name: 'C' });
    expect(cols()).toEqual([0, 1, 2, 0]); // ToDo, A, B, C: filled in turn
    expect(s.patchList(c.id, { column: 2, order: 5 })).toMatchObject({ column: 2, order: 5 });
    expect(() => s.patchList(a.id, { column: 3 })).toThrow();
    expect(() => s.addList({ name: 'D', column: -1 })).toThrow();
    expect(b.column).toBe(2);
  });

  it('reorders items and lists by order', () => {
    const s = mk();
    const a = s.addItem({ text: 'a' });
    const b = s.addItem({ text: 'b' });
    const c = s.addItem({ text: 'c' });
    s.patchItem(c.id, { order: (a.order + b.order) / 2 });
    const sorted = s.get().items.sort((x, y) => x.order - y.order).map((i) => i.text);
    expect(sorted).toEqual(['b', 'c', 'a']);
    const l = s.addList({ name: 'Other' });
    expect(s.patchList(l.id, { order: -1 }).order).toBe(-1);
  });

  it('keeps subtasks one level deep, in their parent list, and moves them with it', () => {
    const s = mk();
    const l = s.addList({ name: 'Trip' });
    const p = s.addItem({ text: 'plan' });
    const c1 = s.addItem({ text: 'book', parentId: p.id });
    const c2 = s.addItem({ text: 'pack', parentId: p.id, listId: l.id });
    expect(c1.listId).toBe(MAIN_ID);
    expect(c2.listId).toBe(MAIN_ID);
    expect(c2.order).toBeGreaterThan(c1.order);
    expect(() => s.addItem({ text: 'deep', parentId: c1.id })).toThrow(/one level/);
    expect(() => s.addItem({ text: 'x', parentId: 'nope' })).toThrow(/No such parent/);
    const other = s.addItem({ text: 'other' });
    expect(() => s.patchItem(p.id, { parentId: other.id })).toThrow(/subtasks/);
    expect(() => s.patchItem(c1.id, { listId: l.id })).toThrow(/with its parent/);
    s.patchItem(p.id, { listId: l.id });
    expect(s.get().items.filter((i) => i.parentId === p.id).map((i) => i.listId)).toEqual([l.id, l.id]);
    expect(s.patchItem(c1.id, { parentId: null }).parentId).toBeNull();
  });

  it('completes, deletes and restores subtasks along with the parent', () => {
    const s = mk();
    const p = s.addItem({ text: 'p' });
    const a = s.addItem({ text: 'a', parentId: p.id });
    const b = s.addItem({ text: 'b', parentId: p.id });
    s.patchItem(a.id, { done: true });
    clock += 1000;
    s.patchItem(p.id, { done: true });
    expect(s.get().items.every((i) => i.doneAt)).toBe(true);
    s.patchItem(p.id, { done: false });
    const by = (id: string) => s.get().items.find((i) => i.id === id)!;
    expect(by(b.id).doneAt).toBeNull();
    expect(by(a.id).doneAt).toBeTruthy(); // done on its own earlier, stays done
    s.removeItem(p.id);
    expect(s.get().items).toHaveLength(0);
    s.patchItem(p.id, { deleted: false });
    expect(s.get().items).toHaveLength(3);
  });

  it('migrates an old file: ideas list kept, tags dropped, items ordered newest first', () => {
    const t = '2026-12-01T00:00:00Z';
    const old = {
      rev: 5,
      lists: [
        { id: 'main', name: 'ToDo', kind: 'todo', order: 0, updatedAt: t, rev: 1, deletedAt: null },
        { id: 'ideas', name: 'Ideas', kind: 'ideas', order: 1, updatedAt: t, rev: 2, deletedAt: null },
      ],
      items: [
        { id: 'a', listId: 'ideas', text: 'older', tags: ['x'], doneAt: null, createdAt: '2026-12-01T00:00:00Z', updatedAt: t, rev: 3, deletedAt: null },
        { id: 'b', listId: 'ideas', text: 'newer', tags: [], doneAt: null, createdAt: '2026-12-02T00:00:00Z', updatedAt: t, rev: 4, deletedAt: null },
      ],
    };
    fs.writeFileSync(path.join(dir, 'todo.json'), JSON.stringify(old));
    const s = mk();
    const { lists, items } = s.get();
    expect(lists.map((l) => l.name)).toEqual(['ToDo', 'Ideas']);
    expect(items.sort((x, y) => x.order - y.order).map((i) => i.text)).toEqual(['newer', 'older']);
    expect(items.every((i) => !('tags' in i) && i.rev > 5)).toBe(true);
    expect(lists.map((l) => l.column)).toEqual([0, 1]); // old lists deal out across the columns
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'todo.json'), 'utf8')).items[0]).not.toHaveProperty('tags');
    expect(mk().get().rev).toBe(s.get().rev); // migrating twice changes nothing
  });

  it('persists, sweeps old done items and backs up daily', () => {
    const s = mk();
    const a = s.addItem({ text: 'old' });
    s.addItem({ text: 'new' });
    s.patchItem(a.id, { done: true });
    expect(mk().get().items).toHaveLength(2);
    clock += 31 * 24 * 3600e3;
    expect(s.sweep()).toBe(1);
    expect(s.get().items.map((i) => i.text)).toEqual(['new']);
    s.backup(path.join(dir, 'b'));
    expect(fs.readdirSync(path.join(dir, 'b'))).toHaveLength(1);
  });
});

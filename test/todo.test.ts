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
  it('seeds the main list and an Ideas list', () => {
    const { lists } = mk().get();
    expect(lists.map((l) => [l.id, l.name, l.kind])).toEqual([[MAIN_ID, 'ToDo', 'todo'], ['ideas', 'Ideas', 'ideas']]);
  });

  it('adds items to the main list by default and normalizes tags', () => {
    const s = mk();
    const a = s.addItem({ text: '  buy filters ' });
    expect(a).toMatchObject({ listId: MAIN_ID, text: 'buy filters', tags: [] });
    const b = s.addItem({ listId: 'ideas', text: 'dark mode', tags: ['#Portal', 'portal', 'Dev Work'] });
    expect(b.tags).toEqual(['portal', 'dev-work']);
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
    expect(() => s.addList({ name: 'ideas' })).toThrow(/already/);
    const l = s.addList({ name: 'Trips' });
    expect(s.patchList(l.id, { name: 'Vacation' }).name).toBe('Vacation');
  });

  it('counts tags on open items only', () => {
    const s = mk();
    const a = s.addItem({ listId: 'ideas', text: 'a', tags: ['portal'] });
    s.addItem({ listId: 'ideas', text: 'b', tags: ['portal', 'trips'] });
    s.patchItem(a.id, { done: true });
    expect(s.tags()).toEqual([{ tag: 'portal', count: 1 }, { tag: 'trips', count: 1 }]);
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

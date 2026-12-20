/* The ToDo tab: a main list plus lists you make, each with its own add box. Every list is always
 * open. List boxes and the items in them are dragged into the order you want (the grip on a box's
 * title moves the box); an item can have subtasks, one level deep. Changes apply locally first and go
 * to the server through a queue kept in localStorage, so a lost connection loses nothing: the queue
 * replays when Portal is reachable again. Ids are made here, and a create with a known id is an
 * update on the server, so a replay is safe. The same routes (/api/todo, ?since=<rev>) are what an
 * Android app would use. Order is a number: a moved box or item gets one between its new neighbours. */

const KEY = 'portal-todo-v1';
const MAIN = 'main';
const RECENT_DONE = 8;
const COLS = 3; // list boxes sit in this many columns, stacked within each

/* Inside the Android app (which adds "PortalApp" to the user agent), lists sit in one column in an
 * order kept on the phone, so arranging them there leaves the desktop's columns alone. */
const APP = navigator.userAgent.includes('PortalApp');
const APP_ORDER_KEY = 'portal-todo-app-order-v1';
let appOrder = [];
try { appOrder = JSON.parse(localStorage.getItem(APP_ORDER_KEY) || '[]'); } catch {}

const T = {
  api: null, esc: null, toast: null, timer: null,
  rev: 0, lists: [], items: [], queue: [],
  flushing: false,
  edit: null, // item id being edited
  rename: null, // list id being renamed
  confirm: null, // list id asking to be deleted
  subAdd: null, // item id whose add-subtask box is open
  newList: false,
  drag: null, // { kind: 'item' | 'list', id } while something is being dragged
  sorting: false, // app only: the lists are being rearranged
  dirty: false, // a render was skipped during a drag
  undo: null,
  panels: new Map(),
};
try {
  const c = JSON.parse(localStorage.getItem(KEY) || 'null');
  if (c) Object.assign(T, { rev: c.rev || 0, lists: c.lists || [], items: c.items || [], queue: c.queue || [] });
} catch {}

/* Which parent tasks are folded up (subtasks hidden). A per-browser view preference, not synced. */
const FOLD_KEY = 'portal-todo-folded-v1';
let folded = new Set();
try { folded = new Set(JSON.parse(localStorage.getItem(FOLD_KEY) || '[]')); } catch {}
const saveFolded = () => { try { localStorage.setItem(FOLD_KEY, JSON.stringify([...folded])); } catch {} };

const $ = (id) => document.getElementById(id);
const save = () => { try { localStorage.setItem(KEY, JSON.stringify({ rev: T.rev, lists: T.lists, items: T.items, queue: T.queue })); } catch {} };
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const now = () => new Date().toISOString();
const live = (x) => !x.deletedAt;
const isNetwork = (err) => err instanceof TypeError;

/* ---------- data ---------- */

const ord = (x) => x.order ?? 0;
const byOrder = (a, b) => ord(a) - ord(b) || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
const lists = () => T.lists.filter(live).sort((a, b) => ord(a) - ord(b) || a.name.localeCompare(b.name));
/** The column a list sits in (a cached list from before columns existed is dealt out by position). */
const colOf = (l) => (Number.isInteger(l.column) ? l.column : lists().indexOf(l) % COLS);
const listsIn = (c) => lists().filter((l) => colOf(l) === c).sort((a, b) => ord(a) - ord(b) || a.name.localeCompare(b.name));
/** Lists in the phone's order; ones it hasn't placed yet keep the desktop's, column by column, at the end. */
function appLists() {
  const rank = (l) => { const i = appOrder.indexOf(l.id); return i < 0 ? appOrder.length : i; };
  return [0, 1, 2].flatMap(listsIn).sort((a, b) => rank(a) - rank(b));
}
function moveAppList(id, by) {
  const ids = appLists().map((l) => l.id);
  const at = ids.indexOf(id);
  if (at < 0 || at + by < 0 || at + by >= ids.length) return;
  ids.splice(at + by, 0, ...ids.splice(at, 1));
  appOrder = ids;
  try { localStorage.setItem(APP_ORDER_KEY, JSON.stringify(ids)); } catch {}
  render();
}
/** Open top-level items of a list, in the order shown. */
const openItems = (listId) => T.items.filter((i) => live(i) && !i.parentId && !i.doneAt && i.listId === listId).sort(byOrder);
/** Subtasks of an item, done ones included. */
const subs = (parentId) => T.items.filter((i) => live(i) && i.parentId === parentId).sort((a, b) => ord(a) - ord(b) || a.createdAt.localeCompare(b.createdAt));
/** Done top-level items, and done subtasks of tasks that are still open (those move here on their own). */
const recentDone = () => T.items.filter((i) => live(i) && i.doneAt && (!i.parentId || !T.items.find((p) => p.id === i.parentId)?.doneAt)).sort((a, b) => b.doneAt.localeCompare(a.doneAt));
/** A number that sorts between `a` and `b` (either may be missing: the start or end of the list). */
const between = (a, b) => (a === undefined ? (b === undefined ? 0 : b - 1) : b === undefined ? a + 1 : (a + b) / 2);

/** Applies a change locally and queues it for the server. */
function op(method, url, body, local) {
  local();
  T.queue.push({ method, url, body });
  save();
  render();
  flush();
}

async function flush() {
  if (T.flushing || !T.api) return;
  T.flushing = true;
  try {
    while (T.queue.length) {
      const q = T.queue[0];
      try {
        const rec = await T.api(q.url, { method: q.method, ...(q.body ? { body: JSON.stringify(q.body) } : {}) });
        T.queue.shift();
        if (rec && rec.id) merge(q.url.includes('/lists') ? 'lists' : 'items', [rec]);
      } catch (err) {
        if (isNetwork(err)) break; // keep the queue, try again later
        T.queue.shift(); // the server refused it (gone, duplicate name, ...): drop it and say so
        T.toast(String(err.message || err), false);
      }
      save();
    }
  } finally {
    T.flushing = false;
  }
  if (!T.queue.length) await pull();
}

function merge(kind, recs) {
  const arr = T[kind];
  for (const r of recs) {
    const i = arr.findIndex((x) => x.id === r.id);
    if (r.deletedAt && !T.queue.length) { if (i >= 0) arr.splice(i, 1); continue; }
    if (i >= 0) arr[i] = r; else arr.push(r);
  }
}

async function pull() {
  if (T.queue.length) return;
  try {
    const res = await T.api(`api/todo?since=${T.rev}`);
    if (T.queue.length) return; // something was typed while this was in flight
    merge('lists', res.lists);
    merge('items', res.items);
    T.rev = res.rev;
    save();
    render();
  } catch {}
}

async function refresh() {
  await flush();
  if (!T.queue.length) await pull();
}

/* ---------- actions ---------- */

function addItem(listId, text, parentId = null, dueDate = null) {
  text = text.trim();
  if (!text) return;
  const sibs = parentId ? subs(parentId) : openItems(listId);
  // New items go on top of a list; a new subtask goes under the others.
  const order = !sibs.length ? 0 : parentId ? ord(sibs[sibs.length - 1]) + 1 : ord(sibs[0]) - 1;
  const item = { id: uid(), listId, text, parentId, order, dueDate, doneAt: null, createdAt: now(), updatedAt: now(), rev: 0, deletedAt: null };
  op('POST', 'api/todo/items', { id: item.id, listId, text, parentId, order, dueDate, createdAt: item.createdAt }, () => T.items.push(item));
}

const PATCH_KEYS = ['listId', 'text', 'order', 'parentId', 'dueDate'];

/** Changes an item (and its subtasks, which follow it). `label` makes the change undoable. */
function patchItem(id, patch, label) {
  const it = T.items.find((x) => x.id === id);
  if (!it) return;
  const kids = T.items.filter((x) => live(x) && x.parentId === id);
  const before = { listId: it.listId, text: it.text, order: it.order, parentId: it.parentId, dueDate: it.dueDate ?? null, doneAt: it.doneAt };
  const kidsBefore = kids.map((k) => ({ k, listId: k.listId, doneAt: k.doneAt }));
  const body = {};
  op('PATCH', `api/todo/items/${id}`, body, () => {
    for (const k of PATCH_KEYS) if (patch[k] !== undefined) { it[k] = patch[k]; body[k] = patch[k]; }
    if (patch.done !== undefined) {
      it.doneAt = patch.done ? now() : null;
      body.done = patch.done;
      for (const k of kids) {
        if (patch.done && !k.doneAt) k.doneAt = it.doneAt;
        else if (!patch.done && k.doneAt === before.doneAt) k.doneAt = null;
      }
    }
    if (patch.listId !== undefined) for (const k of kids) k.listId = patch.listId;
  });
  if (label) setUndo(label, () => {
    const b = {};
    op('PATCH', `api/todo/items/${id}`, b, () => {
      Object.assign(it, before);
      for (const x of kidsBefore) Object.assign(x.k, { listId: x.listId, doneAt: x.doneAt });
      Object.assign(b, { listId: before.listId, text: before.text, order: before.order, parentId: before.parentId, dueDate: before.dueDate, done: !!before.doneAt });
    });
  });
}

function removeItem(id) {
  const it = T.items.find((x) => x.id === id);
  if (!it) return;
  const t = now();
  const kids = T.items.filter((x) => live(x) && x.parentId === id);
  op('DELETE', `api/todo/items/${id}`, null, () => { it.deletedAt = t; for (const k of kids) k.deletedAt = t; });
  setUndo('Deleted', () => op('PATCH', `api/todo/items/${id}`, { deleted: false }, () => { it.deletedAt = null; for (const k of kids) k.deletedAt = null; }));
}

/**
 * Moves a dragged item. `nestUnder` makes it a subtask of that item (last in its subtasks).
 * Otherwise it goes before or after `target` (an item id), or last when there is no target:
 * among a parent's subtasks if both are subtasks of one parent, else among a list's top-level items
 * (a subtask dropped there becomes a top-level item again).
 */
function dropItem(id, { listId, target, after, nestUnder }) {
  const it = T.items.find((x) => x.id === id);
  if (!it) return;
  if (nestUnder) {
    const parent = T.items.find((x) => x.id === nestUnder);
    if (!parent || parent.parentId || parent.id === id || it.parentId === parent.id || subs(id).length) return;
    const sibs = subs(parent.id);
    const order = sibs.length ? ord(sibs[sibs.length - 1]) + 1 : 0;
    patchItem(id, { parentId: parent.id, listId: parent.listId, order }, `Made a subtask of ${parent.text.length > 24 ? parent.text.slice(0, 24) + '…' : parent.text}`);
    return;
  }
  const t = target && T.items.find((x) => x.id === target);
  const among = it.parentId && t && t.parentId === it.parentId;
  const sibs = (among ? subs(it.parentId) : openItems(listId)).filter((x) => x.id !== id);
  let at = target ? sibs.findIndex((x) => x.id === target) : sibs.length;
  if (at < 0) return;
  if (target && after) at += 1;
  const order = between(sibs[at - 1] && ord(sibs[at - 1]), sibs[at] && ord(sibs[at]));
  const patch = {};
  if (order !== it.order) patch.order = order;
  if (it.parentId && !among) { patch.parentId = null; patch.listId = listId; }
  else if (!it.parentId && listId !== it.listId) patch.listId = listId;
  if (!Object.keys(patch).length) return;
  const to = T.lists.find((l) => l.id === listId);
  patchItem(id, patch, patch.listId || 'parentId' in patch ? (patch.parentId === null ? 'Made a top-level item' : `Moved to ${to?.name ?? 'list'}`) : undefined);
}

/** Moves a list box into `column`, before or after `target` (a list id), or to the bottom without one. */
function dropList(id, { column, target, after }) {
  const l = T.lists.find((x) => x.id === id);
  if (!l || id === target) return;
  const rest = listsIn(column).filter((x) => x.id !== id);
  let at = target ? rest.findIndex((x) => x.id === target) : rest.length;
  if (at < 0) return;
  if (target && after) at += 1;
  const next = between(rest[at - 1] && ord(rest[at - 1]), rest[at] && ord(rest[at]));
  if (column === colOf(l) && next === ord(l)) return;
  op('PATCH', `api/todo/lists/${id}`, { column, order: next }, () => { l.column = column; l.order = next; });
}

function setUndo(label, fn) {
  T.undo = fn;
  T.toast(label, true);
}
/** The page's Undo button calls this. */
export function todoUndo() {
  const fn = T.undo;
  T.undo = null;
  if (fn) fn();
  return !!fn;
}

function addList(name) {
  name = name.trim();
  if (!name) return;
  if (lists().some((l) => l.name.toLowerCase() === name.toLowerCase())) return T.toast(`There is already a list called "${name}"`, false);
  const sizes = Array.from({ length: COLS }, (_, c) => listsIn(c).length);
  const column = sizes.indexOf(Math.min(...sizes));
  const l = { id: uid(), name, column, order: Math.max(0, ...listsIn(column).map((x) => ord(x))) + 1, updatedAt: now(), rev: 0, deletedAt: null };
  op('POST', 'api/todo/lists', { id: l.id, name, column, order: l.order }, () => T.lists.push(l));
}

function renameList(id, name) {
  const l = T.lists.find((x) => x.id === id);
  name = name.trim();
  if (!l || !name || name === l.name) return;
  if (lists().some((x) => x.id !== id && x.name.toLowerCase() === name.toLowerCase())) return T.toast(`There is already a list called "${name}"`, false);
  op('PATCH', `api/todo/lists/${id}`, { name }, () => { l.name = name; });
}

function removeList(id) {
  const l = T.lists.find((x) => x.id === id);
  if (!l || id === MAIN) return;
  op('DELETE', `api/todo/lists/${id}`, null, () => {
    l.deletedAt = now();
    for (const i of T.items) if (i.listId === id) i.listId = MAIN; // its items move to the main list
  });
}

/* ---------- rendering ---------- */

const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
/** "Dec 24", with the year when it isn't this one. The date is display only; nothing reminds. */
function dueLabel(day) {
  const [y, m, d] = day.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(y !== new Date().getFullYear() ? { year: 'numeric' } : {}) });
}
const ICON_PENCIL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4"/></svg>';
const ICON_TRASH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>';

const CHECK = (i) => (i.doneAt ? `<button class="td-check on" data-undone="${T.esc(i.id)}" aria-label="Mark not done" title="Put back"></button>` : `<button class="td-check" data-done="${T.esc(i.id)}" aria-label="Mark done" title="Done"></button>`);

function rowHtml(i, top) {
  const e = T.esc;
  if (T.edit === i.id) {
    return `<div class="td-row editing">
      <input class="field td-edit" data-edit-text value="${e(i.text)}" maxlength="500" aria-label="Item text">
      <input class="field td-edit-due" type="date" data-edit-due value="${e(i.dueDate || '')}" aria-label="Due date">
      <button class="dd-link" data-save-edit="${e(i.id)}">Save</button>
      <button class="dd-link" data-cancel-edit>Cancel</button>
    </div>`;
  }
  const kids = top ? subs(i.id) : [];
  const due = i.dueDate ? `<span class="td-due${!i.doneAt && i.dueDate < today() ? ' over' : ''}" title="Due date">${e(dueLabel(i.dueDate))}</span>` : '';
  const isFolded = folded.has(i.id);
  const count = kids.length ? `<button class="td-subcount${isFolded ? ' folded' : ''}" data-fold="${e(i.id)}" aria-expanded="${!isFolded}" title="${isFolded ? 'Show' : 'Hide'} subtasks (${kids.filter((k) => k.doneAt).length} of ${kids.length} done)"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>${kids.filter((k) => k.doneAt).length}/${kids.length}</button>` : '';
  const others = top ? lists().filter((l) => l.id !== i.listId) : [];
  return `<div class="td-row">
    ${CHECK(i)}
    <span class="td-text${kids.length ? ' fit' : ''}" data-text="${e(i.id)}" title="Click to edit">${e(i.text)}</span>${count}
    ${top ? `<button class="td-act" data-addsub="${e(i.id)}" aria-label="Add subtask" title="Add subtask">+</button>
    <select class="td-move" data-move="${e(i.id)}" aria-label="Move to list" title="Move to another list">
      <option value="">⇄</option>${others.map((l) => `<option value="${e(l.id)}">${e(l.name)}</option>`).join('')}
    </select>` : ''}
    <button class="td-x" data-del="${e(i.id)}" aria-label="Delete" title="Delete">×</button>${due}
  </div>`;
}

function itemRow(i, top = true) {
  const e = T.esc;
  const kids = top ? subs(i.id).filter((k) => !k.doneAt) : []; // a finished subtask moves to Recently done
  const adding = top && T.subAdd === i.id;
  const subList = (kids.length && !folded.has(i.id)) || adding
    ? `<ul class="td-subs">${(folded.has(i.id) ? [] : kids).map((k) => itemRow(k, false)).join('')}${adding ? `<li><form class="td-subform" data-subform="${e(i.id)}" autocomplete="off"><input class="field td-subin" maxlength="500" placeholder="Add a subtask" aria-label="Add a subtask"></form></li>` : ''}</ul>`
    : '';
  return `<li class="td-item${top ? '' : ' td-sub'}${i.doneAt ? ' is-done' : ''}" draggable="${T.edit === i.id ? 'false' : 'true'}" data-id="${e(i.id)}">${rowHtml(i, top)}${subList}</li>`;
}

function listBody(list) {
  const items = openItems(list.id);
  return `<ul class="td-items">${items.map((i) => itemRow(i)).join('') || '<li class="td-empty">Nothing here yet</li>'}</ul>`;
}

function listHead(list) {
  const e = T.esc;
  const n = openItems(list.id).length;
  if (T.rename === list.id) {
    return `<form class="td-rename" data-rename-form="${e(list.id)}"><input class="field" name="name" value="${e(list.name)}" maxlength="40" aria-label="List name"><button class="dd-link">Save</button><button type="button" class="dd-link" data-cancel-rename>Cancel</button></form>`;
  }
  if (APP && T.sorting) {
    const at = appLists().findIndex((l) => l.id === list.id);
    return `<h2>${e(list.name)}</h2><span class="meta">${n}</span><span class="sp"></span>
      <button class="td-ib td-sortbtn" data-up="${e(list.id)}" aria-label="Move up"${at === 0 ? ' disabled' : ''}>▲</button>
      <button class="td-ib td-sortbtn" data-down="${e(list.id)}" aria-label="Move down"${at === lists().length - 1 ? ' disabled' : ''}>▼</button>`;
  }
  const actions = list.id === MAIN ? '' : T.confirm === list.id
    ? `<span class="dd-confirm">Delete ${e(list.name)}? Its items move to ToDo.
        <button class="dd-link danger" data-remove-list="${e(list.id)}">Delete</button>
        <button class="dd-link" data-cancel-confirm>Cancel</button></span>`
    : `<button class="td-ib" data-rename="${e(list.id)}" aria-label="Rename list" title="Rename">${ICON_PENCIL}</button><button class="td-ib danger" data-ask-remove="${e(list.id)}" aria-label="Delete list" title="Delete">${ICON_TRASH}</button>`;
  return `<span class="td-grip" title="Drag to rearrange the lists" aria-hidden="true">⋮⋮</span><h2>${e(list.name)}</h2><span class="meta">${n}</span><span class="sp"></span>${actions}`;
}

/** Each list's panel is built once, so a half-typed add box is never wiped by a refresh. */
function panelFor(list) {
  let p = T.panels.get(list.id);
  if (p) return p;
  const el = document.createElement('section');
  el.className = 'card td-list';
  el.dataset.list = list.id;
  el.innerHTML = `<div class="td-head"></div>
    <form class="td-add" autocomplete="off">
      <input class="field td-text-in" name="text" maxlength="500" placeholder="Add item" aria-label="Add an item">
      <input class="field td-due-in" name="due" type="date" aria-label="Due date (optional)" title="Due date (optional)">
      <button class="iconbtn td-plus" aria-label="Add" title="Add (Enter)" type="submit"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg></button>
    </form>
    <div class="td-body"></div>`;
  p = { el, head: el.querySelector('.td-head'), body: el.querySelector('.td-body'), sig: '' };
  const form = el.querySelector('.td-add');
  const text = form.querySelector('.td-text-in');
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    addItem(list.id, text.value, null, form.elements.due.value || null);
    text.value = '';
    form.elements.due.value = '';
    text.focus();
  });
  T.panels.set(list.id, p);
  return p;
}

function render() {
  const root = $('todoBody');
  if (!root) return;
  if (T.drag) { T.dirty = true; return; } // rebuilding the page mid-drag would cancel the drag
  T.dirty = false;
  const ls = lists();
  const ids = new Set(ls.map((l) => l.id));
  for (const [id, p] of T.panels) if (!ids.has(id)) { p.el.remove(); T.panels.delete(id); }
  const grid = root.querySelector('.td-grid') || root.appendChild(Object.assign(document.createElement('div'), { className: 'td-grid' }));
  while (grid.children.length < COLS) grid.appendChild(Object.assign(document.createElement('div'), { className: 'td-col' })).dataset.col = grid.children.length - 1;
  const place = new Map(); // list id -> [column, index in it]
  for (let c = 0; c < COLS; c++) listsIn(c).forEach((l, n) => place.set(l.id, [c, n]));
  ls.forEach((l) => {
    const p = panelFor(l);
    const head = listHead(l);
    if (p.headHtml !== head) { p.headHtml = head; p.head.className = 'td-head'; p.head.innerHTML = head; if (T.rename === l.id) p.head.querySelector('input')?.select(); }
    const body = listBody(l);
    if (p.bodyHtml !== body) { p.bodyHtml = body; p.body.innerHTML = body; }
    const [c, n] = place.get(l.id);
    const col = grid.children[c];
    if (col.children[n] !== p.el) col.insertBefore(p.el, col.children[n] || null);
  });
  if (APP) appLists().forEach((l, n) => { T.panels.get(l.id).el.style.order = n; });
  const done = recentDone().slice(0, RECENT_DONE);
  const dh = done.length
    ? `<div class="card td-done"><div class="td-box-h"><h3>Recently done</h3><span class="meta">kept 30 days</span></div>
        <ul class="td-items">${done.map((i) => `<li class="td-item done" data-id="${T.esc(i.id)}"><div class="td-row">${CHECK(i)}<span class="td-text">${T.esc(i.text)}</span>${i.parentId ? `<span class="td-due" title="Subtask of">${T.esc(T.items.find((p) => p.id === i.parentId)?.text.slice(0, 24) ?? '')}</span>` : ''}</div></li>`).join('')}</ul></div>`
    : '';
  let dn = root.querySelector('.td-donewrap');
  if (!dn) dn = root.appendChild(Object.assign(document.createElement('div'), { className: 'td-donewrap' }));
  if (dn.innerHTML !== dh) dn.innerHTML = dh;
  const pending = T.queue.length;
  $('todoMeta').textContent = pending ? `${pending} change${pending === 1 ? '' : 's'} waiting to sync` : '';
}

/* ---------- wiring ---------- */

export function initTodo({ api, esc, toast }) {
  T.api = api;
  T.esc = esc;
  T.toast = toast;
  const root = $('todoBody');

  const sort = $('todoSort');
  sort.hidden = !APP;
  sort.onclick = () => {
    T.sorting = !T.sorting;
    sort.textContent = T.sorting ? 'Done' : 'Sort lists';
    root.classList.toggle('sorting', T.sorting);
    T.edit = T.rename = T.confirm = T.subAdd = null;
    invalidate();
    render();
  };

  $('todoNewList').onclick = () => {
    T.newList = !T.newList;
    $('todoNewForm').hidden = !T.newList;
    if (T.newList) $('todoNewForm').elements.name.focus();
  };
  $('todoNewForm').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const f = ev.target.elements;
    addList(f.name.value);
    f.name.value = '';
    T.newList = false;
    ev.target.hidden = true;
  });
  $('todoNewForm').addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { T.newList = false; ev.currentTarget.hidden = true; ev.stopPropagation(); } });

  root.addEventListener('click', (ev) => {
    const t = ev.target.closest('button, .td-text[data-text]');
    if (!t) return;
    const d = t.dataset;
    if (d.done) patchItem(d.done, { done: true }, 'Marked done');
    else if (d.up) moveAppList(d.up, -1);
    else if (d.down) moveAppList(d.down, 1);
    else if (d.undone) patchItem(d.undone, { done: false });
    else if (d.del) removeItem(d.del);
    else if (d.text) { T.edit = d.text; invalidate(); render(); root.querySelector('[data-edit-text]')?.focus(); }
    else if (d.fold) { if (folded.has(d.fold)) folded.delete(d.fold); else folded.add(d.fold); saveFolded(); invalidate(); render(); }
    else if (d.addsub) { folded.delete(d.addsub); saveFolded(); T.subAdd = d.addsub; invalidate(); render(); root.querySelector('.td-subin')?.focus(); }
    else if (d.saveEdit) saveEdit(d.saveEdit);
    else if ('cancelEdit' in d) { T.edit = null; invalidate(); render(); }
    else if (d.rename) { T.rename = d.rename; invalidate(); render(); }
    else if ('cancelRename' in d) { T.rename = null; invalidate(); render(); }
    else if (d.askRemove) { T.confirm = d.askRemove; invalidate(); render(); }
    else if ('cancelConfirm' in d) { T.confirm = null; invalidate(); render(); }
    else if (d.removeList) { T.confirm = null; removeList(d.removeList); }
  });
  root.addEventListener('change', (ev) => {
    const s = ev.target.closest('[data-move]');
    if (!s || !s.value) return;
    const to = T.lists.find((l) => l.id === s.value);
    patchItem(s.dataset.move, { listId: s.value, order: ord(openItems(s.value)[0] ?? { order: 1 }) - 1 }, `Moved to ${to?.name ?? 'list'}`);
  });
  root.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && ev.target.matches('[data-edit-text], [data-edit-due]')) { ev.preventDefault(); saveEdit(ev.target.closest('[data-id]').dataset.id); }
    if (ev.key === 'Escape' && ev.target.closest('.editing, .td-rename, .td-subform')) { ev.stopPropagation(); T.edit = null; T.rename = null; T.subAdd = null; invalidate(); render(); }
  });
  root.addEventListener('submit', (ev) => {
    const sf = ev.target.closest('[data-subform]');
    if (sf) { // add a subtask and stay ready for the next one
      ev.preventDefault();
      const input = sf.querySelector('input');
      const parent = T.items.find((x) => x.id === sf.dataset.subform);
      if (parent && input.value.trim()) addItem(parent.listId, input.value, parent.id);
      root.querySelector('.td-subin')?.focus();
      return;
    }
    const f = ev.target.closest('[data-rename-form]');
    if (!f) return;
    ev.preventDefault();
    T.rename = null;
    renameList(f.dataset.renameForm, f.elements.name.value);
    invalidate();
    render();
  });
  // Closing the subtask box when focus leaves it (but not just because it was rebuilt after an add).
  root.addEventListener('focusout', (ev) => {
    if (!ev.target.matches?.('.td-subin')) return;
    setTimeout(() => { if (T.subAdd && !document.activeElement?.matches?.('.td-subin')) { T.subAdd = null; invalidate(); render(); } }, 150);
  });

  /* Drag and drop. A list box is picked up by the grip on its title; an item by anywhere on its row.
   * Items go before or after the row they are dropped on, or last when dropped on the box itself;
   * dropped on the middle of a row, an item becomes a subtask of it (one level deep). */
  const marks = () => root.querySelectorAll('.drop, .drop-before, .drop-after, .drop-nest, .dragging').forEach((n) => n.classList.remove('drop', 'drop-before', 'drop-after', 'drop-nest', 'dragging'));
  const stopDrag = () => {
    T.drag = null;
    root.classList.remove('listdrag');
    root.querySelectorAll('.td-list[draggable]').forEach((n) => n.removeAttribute('draggable'));
    marks();
    if (T.dirty) render();
  };
  /**
   * Where a dragged item would land, from the pointer: { panel, li, after, nest } or null.
   * On a top-level row the middle half nests the item under it (when it has no subtasks of its own),
   * and the top and bottom quarters put it before or after. Over a row's subtasks it nests too.
   */
  const itemTarget = (ev) => {
    const panel = ev.target.closest?.('.td-list');
    if (!panel) return null;
    const dragged = T.items.find((x) => x.id === T.drag.id);
    if (!dragged) return null;
    const canNest = !subs(dragged.id).length;
    const subLi = ev.target.closest('.td-sub');
    if (dragged.parentId && subLi && subLi.dataset.id !== dragged.id) {
      const sib = T.items.find((x) => x.id === subLi.dataset.id);
      if (sib && sib.parentId === dragged.parentId) {
        const r = subLi.getBoundingClientRect();
        return { panel, li: subLi, after: ev.clientY > r.top + r.height / 2 };
      }
    }
    const li = ev.target.closest('.td-item:not(.td-sub)');
    if (!li) return dragged.parentId ? null : { panel, li: null, after: true };
    if (li.dataset.id === dragged.id) return null;
    const row = li.querySelector(':scope > .td-row') || li;
    const r = row.getBoundingClientRect();
    if (!canNest) return { panel, li, after: ev.clientY > li.getBoundingClientRect().top + li.getBoundingClientRect().height / 2 };
    const f = (ev.clientY - r.top) / r.height;
    if (f < 0.25) return { panel, li, after: false };
    if (f > 1 && !dragged.parentId) return { panel, li, nest: true }; // over its subtasks
    if (f > 0.75 && f <= 1) return { panel, li, after: true };
    return li.dataset.id === dragged.parentId ? null : { panel, li, nest: true };
  };
  /** Where a dragged list box would land: a column, and before or after a box in it (or at its bottom). */
  const listTarget = (ev) => {
    const col = ev.target.closest?.('.td-col');
    if (!col) return null;
    const panel = ev.target.closest('.td-list');
    if (!panel) return { col };
    if (panel.dataset.list === T.drag.id) return null;
    const r = panel.getBoundingClientRect();
    return { col, panel, after: ev.clientY > r.top + r.height / 2 };
  };
  root.addEventListener('mousedown', (ev) => {
    const grip = ev.target.closest?.('.td-grip');
    if (grip) grip.closest('.td-list').draggable = true;
  });
  document.addEventListener('mouseup', () => { if (!T.drag) root.querySelectorAll('.td-list[draggable]').forEach((n) => n.removeAttribute('draggable')); });
  root.addEventListener('dragstart', (ev) => {
    if (ev.target.classList?.contains('td-list')) {
      T.drag = { kind: 'list', id: ev.target.dataset.list };
      ev.target.classList.add('dragging');
      root.classList.add('listdrag');
    } else {
      const li = ev.target.closest?.('.td-item[draggable="true"]');
      if (!li || li.closest('.td-done')) return;
      T.drag = { kind: 'item', id: li.dataset.id };
      li.classList.add('dragging');
      ev.stopPropagation();
    }
    ev.dataTransfer.effectAllowed = 'move';
    ev.dataTransfer.setData('text/plain', T.drag.id);
  });
  root.addEventListener('dragover', (ev) => {
    if (!T.drag) return;
    markDrop(ev);
  });
  function markDrop(ev) {
    root.querySelectorAll('.drop, .drop-before, .drop-after, .drop-nest').forEach((n) => n.classList.remove('drop', 'drop-before', 'drop-after', 'drop-nest'));
    if (T.drag.kind === 'list') {
      const tg = listTarget(ev);
      if (!tg) return;
      ev.preventDefault();
      if (tg.panel) tg.panel.classList.add(tg.after ? 'drop-after' : 'drop-before');
      else tg.col.classList.add('drop');
      return;
    }
    const tg = itemTarget(ev);
    if (!tg) return;
    ev.preventDefault();
    if (tg.li) tg.li.classList.add(tg.nest ? 'drop-nest' : tg.after ? 'drop-after' : 'drop-before');
    else tg.panel.classList.add('drop');
  }
  root.addEventListener('drop', (ev) => {
    const drag = T.drag;
    if (!drag) return;
    ev.preventDefault();
    if (drag.kind === 'list') {
      const tg = listTarget(ev);
      T.drag = null;
      marks();
      if (tg) dropList(drag.id, { column: Number(tg.col.dataset.col), target: tg.panel?.dataset.list, after: tg.after });
      return;
    }
    const tg = itemTarget(ev);
    T.drag = null;
    marks();
    if (tg) dropItem(drag.id, { listId: tg.panel.dataset.list, target: tg.nest ? undefined : tg.li?.dataset.id, after: tg.after, nestUnder: tg.nest ? tg.li.dataset.id : undefined });
  });
  document.addEventListener('dragend', stopDrag);

  window.addEventListener('online', refresh);
  render();
  if (T.queue.length) flush();
}

/** Forces list heads and bodies to rebuild on the next render (after local UI state changed). */
function invalidate() {
  for (const p of T.panels.values()) { p.headHtml = null; p.bodyHtml = null; }
}

function saveEdit(id) {
  const li = $('todoBody').querySelector(`.td-item[data-id="${CSS.escape(id)}"] .editing`);
  const text = li?.querySelector('[data-edit-text]').value.trim();
  const due = li?.querySelector('[data-edit-due]')?.value || null;
  T.edit = null;
  const it = T.items.find((x) => x.id === id);
  invalidate();
  const patch = {};
  if (text && it && text !== it.text) patch.text = text;
  if (it && li && due !== (it.dueDate || null)) patch.dueDate = due;
  if (Object.keys(patch).length) patchItem(id, patch);
  else render();
}

export function showTodo() {
  render();
  refresh();
  clearInterval(T.timer);
  T.timer = setInterval(() => { if (!document.hidden && !T.edit && !T.rename && !T.subAdd && !T.drag) refresh(); }, 10_000);
  // On a computer the first add box is ready to type in; on the phone that would pop up the keyboard.
  if (!APP) setTimeout(() => document.querySelector('.td-list .td-text-in')?.focus(), 50);
}

// Coming back to the tab (or the app) pulls straight away instead of waiting for the next tick.
document.addEventListener('visibilitychange', () => { if (!document.hidden && T.timer) refresh(); });

export function hideTodo() {
  clearInterval(T.timer);
  T.timer = null;
}

/** Escape while the tab is showing. Returns true when it closed something. */
export function todoKey(e) {
  if (e.key === 'Escape' && (T.edit || T.rename || T.confirm || T.subAdd)) { T.edit = T.rename = T.confirm = T.subAdd = null; invalidate(); render(); return true; }
  return false;
}

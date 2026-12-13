/* The ToDo tab: a main list plus lists you make, each with its own add box. An "ideas" list shows
 * one box per tag. Every list is always open. Changes apply locally first and go to the server through
 * a queue kept in localStorage, so a lost connection loses nothing: the queue replays when Portal is
 * reachable again. Ids are made here, and a create with a known id is an update on the server, so a
 * replay is safe. The same routes (/api/todo, ?since=<rev>) are what an Android app would use. */

const KEY = 'portal-todo-v1';
const MAIN = 'main';
const RECENT_DONE = 8;

const T = {
  api: null, esc: null, toast: null, timer: null,
  rev: 0, lists: [], items: [], queue: [],
  flushing: false,
  edit: null, // item id being edited
  rename: null, // list id being renamed
  confirm: null, // list id asking to be deleted
  newList: false,
  drafts: {}, // listId -> { tags: [] } while an add box has chips waiting
  undo: null,
  panels: new Map(),
};
try {
  const c = JSON.parse(localStorage.getItem(KEY) || 'null');
  if (c) Object.assign(T, { rev: c.rev || 0, lists: c.lists || [], items: c.items || [], queue: c.queue || [] });
} catch {}

const $ = (id) => document.getElementById(id);
const save = () => { try { localStorage.setItem(KEY, JSON.stringify({ rev: T.rev, lists: T.lists, items: T.items, queue: T.queue })); } catch {} };
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const now = () => new Date().toISOString();
const live = (x) => !x.deletedAt;
const isNetwork = (err) => err instanceof TypeError;

/* ---------- data ---------- */

const lists = () => T.lists.filter(live).sort((a, b) => a.order - b.order);
const openItems = (listId) => T.items.filter((i) => live(i) && !i.doneAt && i.listId === listId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
const recentDone = () => T.items.filter((i) => live(i) && i.doneAt).sort((a, b) => b.doneAt.localeCompare(a.doneAt));
const allTags = () => {
  const n = new Map();
  for (const i of T.items) if (live(i) && !i.doneAt) for (const t of i.tags) n.set(t, (n.get(t) || 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
};
const cleanTag = (s) => s.trim().toLowerCase().replace(/^#+/, '').replace(/\s+/g, '-').slice(0, 30);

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

function addItem(listId, text, tags) {
  text = text.trim();
  if (!text) return;
  const item = { id: uid(), listId, text, tags: [...new Set(tags)], doneAt: null, createdAt: now(), updatedAt: now(), rev: 0, deletedAt: null };
  op('POST', 'api/todo/items', { id: item.id, listId, text, tags: item.tags, createdAt: item.createdAt }, () => T.items.push(item));
}

function patchItem(id, patch, label, undoPatch) {
  const it = T.items.find((x) => x.id === id);
  if (!it) return;
  const before = { listId: it.listId, text: it.text, tags: [...it.tags], doneAt: it.doneAt };
  const body = {};
  op('PATCH', `api/todo/items/${id}`, body, () => {
    if (patch.listId !== undefined) { it.listId = patch.listId; body.listId = patch.listId; }
    if (patch.text !== undefined) { it.text = patch.text; body.text = patch.text; }
    if (patch.tags !== undefined) { it.tags = patch.tags; body.tags = patch.tags; }
    if (patch.done !== undefined) { it.doneAt = patch.done ? now() : null; body.done = patch.done; }
  });
  if (label) setUndo(label, () => {
    const b = {};
    op('PATCH', `api/todo/items/${id}`, b, () => {
      Object.assign(it, before);
      Object.assign(b, { listId: before.listId, text: before.text, tags: before.tags, done: !!before.doneAt });
    });
  });
}

function removeItem(id) {
  const it = T.items.find((x) => x.id === id);
  if (!it) return;
  op('DELETE', `api/todo/items/${id}`, null, () => { it.deletedAt = now(); });
  setUndo('Deleted', () => op('PATCH', `api/todo/items/${id}`, { deleted: false }, () => { it.deletedAt = null; }));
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

function addList(name, kind) {
  name = name.trim();
  if (!name) return;
  if (lists().some((l) => l.name.toLowerCase() === name.toLowerCase())) return T.toast(`There is already a list called "${name}"`, false);
  const l = { id: uid(), name, kind, order: Math.max(0, ...T.lists.map((x) => x.order)) + 1, updatedAt: now(), rev: 0, deletedAt: null };
  op('POST', 'api/todo/lists', { id: l.id, name, kind, order: l.order }, () => T.lists.push(l));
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

function itemRow(i, list, ctx) {
  const e = T.esc;
  if (T.edit === i.id) {
    return `<li class="td-item editing" data-id="${e(i.id)}">
      <input class="field td-edit" data-edit-text value="${e(i.text)}" maxlength="500" aria-label="Item text">
      ${list.kind === 'ideas' ? `<input class="field td-edit" data-edit-tags value="${e(i.tags.join(', '))}" placeholder="tags, comma separated" aria-label="Tags">` : ''}
      <button class="dd-link" data-save-edit="${e(i.id)}">Save</button>
      <button class="dd-link" data-cancel-edit>Cancel</button>
    </li>`;
  }
  const others = lists().filter((l) => l.id !== i.listId);
  const tags = list.kind === 'ideas' && ctx !== 'tag' ? i.tags.map((t) => `<span class="td-tag">${e(t)}</span>`).join('') : '';
  return `<li class="td-item" draggable="true" data-id="${e(i.id)}">
    <button class="td-check" data-done="${e(i.id)}" aria-label="Mark done" title="Done"></button>
    <span class="td-text" data-text="${e(i.id)}" title="Click to edit">${e(i.text)}</span>${tags}
    <select class="td-move" data-move="${e(i.id)}" aria-label="Move to list" title="Move to another list">
      <option value="">⇄</option>${others.map((l) => `<option value="${e(l.id)}">${e(l.name)}</option>`).join('')}
    </select>
    <button class="td-x" data-del="${e(i.id)}" aria-label="Delete" title="Delete">×</button>
  </li>`;
}

function box(title, rows, tag) {
  const e = T.esc;
  return `<div class="td-box" ${tag !== undefined ? `data-tagbox="${e(tag)}"` : ''}>
    <div class="td-box-h"><h3>${e(title)}</h3><span class="meta">${rows.length}</span></div>
    <ul class="td-items">${rows.join('') || '<li class="td-empty">Nothing here</li>'}</ul>
  </div>`;
}

function listBody(list) {
  const items = openItems(list.id);
  if (list.kind !== 'ideas') return `<ul class="td-items">${items.map((i) => itemRow(i, list)).join('') || '<li class="td-empty">Nothing here yet</li>'}</ul>`;
  const byTag = new Map();
  const untagged = [];
  for (const i of items) {
    if (!i.tags.length) untagged.push(i);
    for (const t of i.tags) { if (!byTag.has(t)) byTag.set(t, []); byTag.get(t).push(i); }
  }
  const tags = [...byTag.keys()].sort((a, b) => byTag.get(b).length - byTag.get(a).length || a.localeCompare(b));
  const boxes = tags.map((t) => box(t, byTag.get(t).map((i) => itemRow(i, list, 'tag')), t));
  if (untagged.length || !tags.length) boxes.push(box(tags.length ? 'No tag' : 'Ideas', untagged.map((i) => itemRow(i, list)), ''));
  return `<div class="td-boxes">${boxes.join('')}</div>`;
}

function listHead(list) {
  const e = T.esc;
  const n = openItems(list.id).length;
  if (T.rename === list.id) {
    return `<form class="td-rename" data-rename-form="${e(list.id)}"><input class="field" name="name" value="${e(list.name)}" maxlength="40" aria-label="List name"><button class="dd-link">Save</button><button type="button" class="dd-link" data-cancel-rename>Cancel</button></form>`;
  }
  const actions = list.id === MAIN ? '' : T.confirm === list.id
    ? `<span class="dd-confirm">Delete ${e(list.name)}? Its items move to ToDo.
        <button class="dd-link danger" data-remove-list="${e(list.id)}">Delete</button>
        <button class="dd-link" data-cancel-confirm>Cancel</button></span>`
    : `<button class="dd-link" data-rename="${e(list.id)}">Rename</button><button class="dd-link" data-ask-remove="${e(list.id)}">Delete</button>`;
  return `<h2>${e(list.name)}</h2><span class="meta">${n}</span><span class="sp"></span>${actions}`;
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
      <input class="field td-text-in" name="text" maxlength="500" placeholder="Add to this list" aria-label="Add an item">
      <div class="td-tagwrap" hidden>
        <div class="td-tagfield field"><span class="td-chips"></span><input class="td-tag-in" maxlength="30" placeholder="tags" aria-label="Tags" autocomplete="off"></div>
        <ul class="td-suggest" hidden></ul>
      </div>
      <button class="iconbtn td-plus" aria-label="Add" title="Add (Enter)" type="submit"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg></button>
    </form>
    <div class="td-body"></div>`;
  p = { el, head: el.querySelector('.td-head'), body: el.querySelector('.td-body'), sel: 0, sig: '' };
  wireAdd(list.id, p);
  T.panels.set(list.id, p);
  return p;
}

/** The add box: text, then (ideas lists) Tab → tag field → Enter adds a tag → Enter on empty adds the item. */
function wireAdd(listId, p) {
  const form = p.el.querySelector('.td-add');
  const text = form.querySelector('.td-text-in');
  const tagIn = form.querySelector('.td-tag-in');
  const chips = form.querySelector('.td-chips');
  const sug = form.querySelector('.td-suggest');
  const draft = () => (T.drafts[listId] ||= { tags: [] });
  const kind = () => T.lists.find((l) => l.id === listId)?.kind;

  const drawChips = () => {
    chips.innerHTML = draft().tags.map((t) => `<span class="td-tag">${T.esc(t)}</span>`).join('');
  };
  const matches = () => {
    const q = cleanTag(tagIn.value);
    return allTags().filter((t) => !draft().tags.includes(t) && (!q || t.includes(q))).slice(0, 6);
  };
  const drawSuggest = () => {
    const q = cleanTag(tagIn.value);
    const m = matches();
    const rows = m.map((t, i) => `<li class="${i === p.sel ? 'on' : ''}" data-tag="${T.esc(t)}">${T.esc(t)}</li>`);
    if (q && !m.includes(q) && !draft().tags.includes(q)) rows.push(`<li class="${p.sel === m.length ? 'on' : ''}" data-tag="${T.esc(q)}">New tag: ${T.esc(q)}</li>`);
    sug.innerHTML = rows.join('');
    sug.hidden = !rows.length || document.activeElement !== tagIn;
  };
  const pickTag = () => {
    const m = matches();
    const q = cleanTag(tagIn.value);
    const choice = p.sel < m.length ? m[p.sel] : q;
    if (choice && !draft().tags.includes(choice) && draft().tags.length < 5) draft().tags.push(choice);
    tagIn.value = '';
    p.sel = 0;
    drawChips();
    drawSuggest();
  };
  const submit = () => {
    addItem(listId, text.value, draft().tags);
    text.value = '';
    T.drafts[listId] = { tags: [] };
    drawChips();
    tagIn.value = '';
    sug.hidden = true;
    text.focus();
  };

  form.addEventListener('submit', (ev) => { ev.preventDefault(); submit(); });
  tagIn.addEventListener('input', () => { p.sel = 0; drawSuggest(); });
  tagIn.addEventListener('focus', drawSuggest);
  tagIn.addEventListener('blur', () => setTimeout(() => { sug.hidden = true; }, 120));
  tagIn.addEventListener('keydown', (ev) => {
    const n = sug.children.length;
    if (ev.key === 'Enter') {
      ev.preventDefault();
      if (tagIn.value.trim()) pickTag(); else submit(); // a second Enter adds the item
    } else if (ev.key === 'ArrowDown' && n) { ev.preventDefault(); p.sel = (p.sel + 1) % n; drawSuggest(); }
    else if (ev.key === 'ArrowUp' && n) { ev.preventDefault(); p.sel = (p.sel - 1 + n) % n; drawSuggest(); }
    else if (ev.key === 'Backspace' && !tagIn.value && draft().tags.length) { draft().tags.pop(); drawChips(); drawSuggest(); }
    else if (ev.key === 'Escape') { ev.stopPropagation(); tagIn.blur(); text.focus(); }
  });
  sug.addEventListener('mousedown', (ev) => {
    const li = ev.target.closest('[data-tag]');
    if (!li) return;
    ev.preventDefault();
    tagIn.value = li.dataset.tag;
    p.sel = matches().indexOf(li.dataset.tag);
    if (p.sel < 0) p.sel = matches().length;
    pickTag();
    tagIn.focus();
  });
  p.syncKind = () => { form.querySelector('.td-tagwrap').hidden = kind() !== 'ideas'; };
}

function render() {
  const root = $('todoBody');
  if (!root) return;
  const ls = lists();
  const ids = new Set(ls.map((l) => l.id));
  for (const [id, p] of T.panels) if (!ids.has(id)) { p.el.remove(); T.panels.delete(id); delete T.drafts[id]; }
  const grid = root.querySelector('.td-grid') || root.appendChild(Object.assign(document.createElement('div'), { className: 'td-grid' }));
  ls.forEach((l, idx) => {
    const p = panelFor(l);
    p.syncKind();
    const head = listHead(l);
    if (p.headHtml !== head) { p.headHtml = head; p.head.className = 'td-head'; p.head.innerHTML = head; if (T.rename === l.id) p.head.querySelector('input')?.select(); }
    const body = listBody(l);
    if (p.bodyHtml !== body) { p.bodyHtml = body; p.body.innerHTML = body; }
    if (grid.children[idx] !== p.el) grid.insertBefore(p.el, grid.children[idx] || null);
  });
  const done = recentDone().slice(0, RECENT_DONE);
  const dh = done.length
    ? `<div class="card td-done"><div class="td-box-h"><h3>Recently done</h3><span class="meta">kept 30 days</span></div>
        <ul class="td-items">${done.map((i) => `<li class="td-item done" data-id="${T.esc(i.id)}"><button class="td-check on" data-undone="${T.esc(i.id)}" aria-label="Mark not done" title="Put back"></button><span class="td-text">${T.esc(i.text)}</span></li>`).join('')}</ul></div>`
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

  $('todoNewList').onclick = () => {
    T.newList = !T.newList;
    $('todoNewForm').hidden = !T.newList;
    if (T.newList) $('todoNewForm').elements.name.focus();
  };
  $('todoNewForm').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const f = ev.target.elements;
    addList(f.name.value, f.kind.value);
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
    else if (d.undone) patchItem(d.undone, { done: false });
    else if (d.del) removeItem(d.del);
    else if (d.text) { T.edit = d.text; invalidate(); render(); root.querySelector('[data-edit-text]')?.focus(); }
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
    const it = T.items.find((x) => x.id === s.dataset.move);
    patchItem(s.dataset.move, { listId: s.value, ...(to && to.kind !== 'ideas' && it?.tags.length ? { tags: [] } : {}) }, `Moved to ${to?.name ?? 'list'}`);
  });
  root.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && ev.target.matches('[data-edit-text], [data-edit-tags]')) { ev.preventDefault(); saveEdit(ev.target.closest('[data-id]').dataset.id); }
    if (ev.key === 'Escape' && ev.target.closest('.editing, .td-rename')) { ev.stopPropagation(); T.edit = null; T.rename = null; invalidate(); render(); }
  });
  root.addEventListener('submit', (ev) => {
    const f = ev.target.closest('[data-rename-form]');
    if (!f) return;
    ev.preventDefault();
    T.rename = null;
    renameList(f.dataset.renameForm, f.elements.name.value);
    invalidate();
    render();
  });

  // Drag an item onto another list, or (in an ideas list) onto a tag box to give it that tag.
  let dragId = null;
  root.addEventListener('dragstart', (ev) => {
    const li = ev.target.closest?.('.td-item[draggable]');
    if (!li) return;
    dragId = li.dataset.id;
    ev.dataTransfer.effectAllowed = 'move';
    ev.dataTransfer.setData('text/plain', dragId);
  });
  root.addEventListener('dragover', (ev) => { if (dragId && ev.target.closest('.td-list')) { ev.preventDefault(); ev.target.closest('.td-list').classList.add('drop'); } });
  root.addEventListener('dragleave', (ev) => ev.target.closest?.('.td-list')?.classList.remove('drop'));
  root.addEventListener('drop', (ev) => {
    const panel = ev.target.closest('.td-list');
    if (!panel || !dragId) return;
    ev.preventDefault();
    panel.classList.remove('drop');
    const list = T.lists.find((l) => l.id === panel.dataset.list);
    const it = T.items.find((x) => x.id === dragId);
    const tagBox = ev.target.closest('[data-tagbox]');
    dragId = null;
    if (!list || !it) return;
    const patch = {};
    if (list.id !== it.listId) patch.listId = list.id;
    if (list.kind !== 'ideas') { if (it.tags.length) patch.tags = []; }
    else if (tagBox && tagBox.dataset.tagbox && !it.tags.includes(tagBox.dataset.tagbox)) patch.tags = [...it.tags, tagBox.dataset.tagbox].slice(0, 5);
    if (Object.keys(patch).length) patchItem(it.id, patch, `Moved to ${list.name}`);
  });
  document.addEventListener('dragend', () => { dragId = null; root.querySelectorAll('.drop').forEach((n) => n.classList.remove('drop')); });

  window.addEventListener('online', refresh);
  render();
  if (T.queue.length) flush();
}

/** Forces list heads and bodies to rebuild on the next render (after local UI state changed). */
function invalidate() {
  for (const p of T.panels.values()) { p.headHtml = null; p.bodyHtml = null; }
}

function saveEdit(id) {
  const li = $('todoBody').querySelector(`.editing[data-id="${CSS.escape(id)}"]`);
  const text = li?.querySelector('[data-edit-text]').value.trim();
  const tagsRaw = li?.querySelector('[data-edit-tags]')?.value;
  T.edit = null;
  const patch = {};
  const it = T.items.find((x) => x.id === id);
  if (text && it && text !== it.text) patch.text = text;
  if (tagsRaw !== undefined && it) {
    const tags = [...new Set(tagsRaw.split(',').map(cleanTag).filter(Boolean))].slice(0, 5);
    if (tags.join('|') !== it.tags.join('|')) patch.tags = tags;
  }
  invalidate();
  if (Object.keys(patch).length) patchItem(id, patch);
  else render();
}

export function showTodo() {
  render();
  refresh();
  clearInterval(T.timer);
  T.timer = setInterval(() => { if (!document.hidden && !T.edit && !T.rename) refresh(); }, 10_000);
  setTimeout(() => document.querySelector('.td-list .td-text-in')?.focus(), 50);
}

export function hideTodo() {
  clearInterval(T.timer);
  T.timer = null;
}

/** Escape while the tab is showing. Returns true when it closed something. */
export function todoKey(e) {
  if (e.key === 'Escape' && (T.edit || T.rename || T.confirm)) { T.edit = T.rename = T.confirm = null; invalidate(); render(); return true; }
  return false;
}

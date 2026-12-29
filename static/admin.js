'use strict';

// Who may read each chant source and book, and the user groups that can be
// given access. Every change is saved at once; a failed save reloads the page's
// data, so what is on screen is always what is stored.

const $ = (id) => document.getElementById(id);
let data = null;                 // GET /api/admin/access
const picking = new Set();       // rows set to "Selected people" with nobody added yet

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function button(cls, text, onClick) {
  const b = el('button', cls, text);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function status(text, cls = '') {
  $('ac-status').textContent = text;
  $('ac-status').className = cls;
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof out.detail === 'string' ? out.detail : `Error ${res.status}`);
  return out;
}

// Saves run one after another, so quick clicks can't land out of order.
let queue = Promise.resolve();
function save(message, method, url, body) {
  status('Saving…');
  queue = queue.then(async () => {
    try {
      await api(method, url, body);
      await load();
      status(message, 'ok');
    } catch (err) {
      await load().catch(() => {});
      status(`Not saved: ${err.message}`, 'error');
    }
  });
  return queue;
}

const user = (id) => data.users.find((u) => u.user_id === id);
const group = (id) => data.groups.find((g) => g.group_id === id);
const userLabel = (u) => u.name + (u.is_active ? '' : ' (inactive)');

// ── Names already chosen, plus a menu to add another ─────────────────────────
function tag(label, isGroup, onRemove) {
  const t = el('span', 'ac-tag' + (isGroup ? ' group' : ''), label);
  const x = button(null, '×', onRemove);
  x.setAttribute('aria-label', `Remove ${label}`);
  t.append(x);
  return t;
}

function adder(label, sections, onAdd) {
  const sel = el('select');
  sel.setAttribute('aria-label', label);
  sel.append(new Option(label, ''));
  let n = 0;
  for (const [title, options] of sections) {
    if (!options.length) continue;
    const og = el('optgroup');
    og.label = title;
    for (const [value, text] of options) og.append(new Option(text, value));
    sel.append(og);
    n += options.length;
  }
  if (!n) return null;
  sel.addEventListener('change', () => { if (sel.value) onAdd(sel.value); });
  return sel;
}

// ── Sources and books ─────────────────────────────────────────────────────────
function resourceRow(r) {
  const key = `${r.kind}/${r.code}`;
  const row = el('div', 'ac-row');
  const what = el('div');
  const counts = Object.entries(r.counts).map(([k, n]) => `${n.toLocaleString()} ${k}`);
  what.append(el('div', 'ac-name', r.name), el('div', 'ac-sub', [r.code, ...counts].join(' · ')));
  row.append(what);
  if (r.admin_only) {
    row.append(el('div', 'ac-fixed', 'Always admins only'));
    return row;
  }

  const put = (change, message) => save(message, 'PUT',
    `/api/admin/access/${r.kind}/${encodeURIComponent(r.code)}`,
    { is_public: r.is_public, user_ids: r.user_ids, group_ids: r.group_ids, ...change });

  const granted = r.user_ids.length + r.group_ids.length > 0;
  if (granted || r.is_public) picking.delete(key);
  const mode = r.is_public ? 'public' : granted || picking.has(key) ? 'some' : 'admins';
  const sel = el('select', 'ac-mode');
  sel.setAttribute('aria-label', `Who can see ${r.name}`);
  sel.append(new Option('Admins only', 'admins'), new Option('Selected people', 'some'),
    new Option('Public', 'public'));
  sel.value = mode;
  sel.addEventListener('change', () => {
    if (sel.value === 'public') {
      put({ is_public: true }, `${r.name} is now public.`);
    } else if (sel.value === 'admins') {
      picking.delete(key);
      put({ is_public: false, user_ids: [], group_ids: [] }, `${r.name} is now for admins only.`);
    } else {
      picking.add(key);
      if (r.is_public) put({ is_public: false }, `${r.name} is no longer public.`);
      else render();
    }
  });
  row.append(sel);

  if (mode === 'some') {
    const people = el('div', 'ac-people');
    const without = (ids, id) => ids.filter((x) => x !== id);
    for (const g of r.group_ids.map(group).filter(Boolean)) {
      people.append(tag(`${g.name} (group)`, true, () => put(
        { group_ids: without(r.group_ids, g.group_id) }, `${g.name} can no longer see ${r.name}.`)));
    }
    for (const u of r.user_ids.map(user).filter(Boolean)) {
      people.append(tag(userLabel(u), false, () => put(
        { user_ids: without(r.user_ids, u.user_id) }, `${u.name} can no longer see ${r.name}.`)));
    }
    if (!granted) people.append(el('span', 'ac-none', 'Admins only until you add someone.'));
    const add = adder('Add a person or group…', [
      ['Groups', data.groups.filter((g) => !r.group_ids.includes(g.group_id)).map((g) => [`g${g.group_id}`, g.name])],
      ['People', data.users.filter((u) => !u.is_admin && !r.user_ids.includes(u.user_id))
        .map((u) => [`u${u.user_id}`, userLabel(u)])],
    ], (value) => {
      const id = Number(value.slice(1));
      if (value[0] === 'g') put({ group_ids: [...r.group_ids, id] }, `${group(id).name} can now see ${r.name}.`);
      else put({ user_ids: [...r.user_ids, id] }, `${user(id).name} can now see ${r.name}.`);
    });
    people.append(add || el('span', 'ac-none', 'There is nobody else to add.'));
    row.append(people);
  }
  return row;
}

// ── Groups ────────────────────────────────────────────────────────────────────
function groupRow(g) {
  const url = `/api/admin/groups/${g.group_id}`;
  const put = (change, message) => save(message, 'PUT', url,
    { name: g.name, notes: g.notes, user_ids: g.user_ids, ...change });
  const row = el('div', 'ac-row');

  const what = el('div');
  const sees = data.resources.filter((r) => r.group_ids.includes(g.group_id)).map((r) => r.name);
  what.append(el('div', 'ac-name', g.name),
    el('div', 'ac-sub', sees.length ? `Can see: ${sees.join(', ')}` : 'Not given any source or book yet'));

  const actions = el('div', 'ac-group-actions');
  const idle = () => actions.replaceChildren(
    button('btn-secondary btn-sm', 'Rename', () => {
      const input = el('input', 'ac-group-name');
      input.type = 'text';
      input.maxLength = 80;
      input.value = g.name;
      input.setAttribute('aria-label', 'Group name');
      const done = () => {
        const name = input.value.trim();
        if (name && name !== g.name) put({ name }, `Renamed to ${name}.`);
        else render();
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') done();
        if (e.key === 'Escape') render();
      });
      what.replaceChildren(input);
      actions.replaceChildren(button('btn-primary btn-sm', 'Save name', done),
        button('btn-secondary btn-sm', 'Cancel', render));
      input.select();
    }),
    button('btn-secondary btn-sm', 'Delete', () => {
      const yes = button('btn-delete btn-sm', 'Delete group',
        () => save(`Deleted ${g.name}.`, 'DELETE', url));
      actions.replaceChildren(yes, button('btn-secondary btn-sm', 'Keep', idle));
      yes.focus();
    }));
  idle();

  const people = el('div', 'ac-people');
  for (const u of g.user_ids.map(user).filter(Boolean)) {
    people.append(tag(userLabel(u), false, () => put(
      { user_ids: g.user_ids.filter((x) => x !== u.user_id) }, `Removed ${u.name} from ${g.name}.`)));
  }
  if (!g.user_ids.length) people.append(el('span', 'ac-none', 'No members yet.'));
  const add = adder('Add a member…', [['People', data.users.filter((u) => !g.user_ids.includes(u.user_id))
    .map((u) => [u.user_id, userLabel(u)])]], (value) => put(
    { user_ids: [...g.user_ids, Number(value)] }, `Added ${user(Number(value)).name} to ${g.name}.`));
  if (add) people.append(add);

  row.append(what, actions, people);
  return row;
}

$('ac-new-group').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('ac-new-name').value.trim();
  if (!name) return;
  save(`Created ${name}.`, 'POST', '/api/admin/groups', { name }).then(() => {
    if (data.groups.some((g) => g.name === name)) $('ac-new-name').value = '';
  });
});

// ── Load ──────────────────────────────────────────────────────────────────────
function render() {
  const of = (kind) => data.resources.filter((r) => r.kind === kind).map(resourceRow);
  $('ac-sources').replaceChildren(...of('CHANT_SOURCE'));
  $('ac-books').replaceChildren(...of('BOOK'));
  $('ac-groups').replaceChildren(...data.groups.map(groupRow));
  $('ac-body').hidden = false;
}

async function load() {
  data = await api('GET', '/api/admin/access');
  render();
}

load().then(() => status(''), (err) => status(`Could not load: ${err.message}`, 'error'));

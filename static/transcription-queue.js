'use strict';

// Transcription Queue: placeholder chants (no score yet) that a book points at.
// Shows the printed page beside a GABC editor whose header is filled in from the
// page and the signed-in user. Unsaved work is kept per chant in localStorage.

const $ = id => document.getElementById(id);
const gabcEl = $('tq-gabc');

const state = {
  items: [],
  item: null,         // selected
  source: null,       // the engraved page the header cites (one of item.pages)
  viewPage: null,     // page on screen (‹ › moves it without changing the citation)
  transcriber: '',
  readOnly: false,
};

async function api(path, opts) {
  const res = await fetch(path, opts);
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const d = (await res.json()).detail;
      detail = typeof d === 'string' ? d : JSON.stringify(d);
    } catch (_) {}
    throw new Error(detail);
  }
  return res.json();
}

function showMsg(txt, isError) {
  $('tq-msg').textContent = txt;
  $('tq-msg').className = isError ? 'error' : '';
}

// ── GABC header ───────────────────────────────────────────────────────────────
const PARTS = {   // office part → [office-part header, annotation]
  an: ['Antiphona', 'Ant.'], hy: ['Hymnus', 'Hymn.'], rb: ['Responsorium breve', 'R. br.'],
  re: ['Responsorium', 'Resp.'], inv: ['Invitatorium', 'Inv.'], ps: ['Psalmus', 'Ps.'],
  in: ['Introitus', 'In.'], gr: ['Graduale', 'Gr.'], al: ['Alleluia', 'Al.'], tr: ['Tractus', 'Tr.'],
  of: ['Offertorium', 'Of.'], co: ['Communio', 'Co.'], se: ['Sequentia', 'Seq.'],
};
const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII'];

// '8g' → VIII g; anything not "digit + differentia" ('per.', '2*-4a') stays as it is
function splitMode(mode) {
  const m = /^([1-8])([a-gA-G]\d?)?$/.exec(mode);
  return m ? { mode: m[1], diff: m[2] || '', roman: ROMAN[+m[1]] } : { mode, diff: '', roman: mode };
}

function headerValues() {
  const part = $('tq-part').value.trim().toLowerCase();
  const { mode, diff, roman } = splitMode($('tq-mode').value.trim());
  const [officePart, abbr] = PARTS[part] || [part, part];
  const src = state.source;
  return [
    ['name', $('tq-incipit').value.trim()],
    ['office-part', officePart],
    ['mode', mode],
    ['mode-differentia', diff],
    ['book', src ? `${src.book_title}, p. ${src.page}` : ''],
    ['transcriber', state.transcriber],
    ['annotation', [abbr, roman, diff].filter(Boolean).join(' ')],
    ['commentary', src ? `${src.book_abbr} ${src.page}` : ''],
  ];
}

// GABC header values end at ';'
const clean = v => v.replace(/;/g, ',').replace(/\s+/g, ' ');

function freshGabc() {
  const lines = headerValues().filter(([, v]) => v).map(([k, v]) => `${k}:${clean(v)};`);
  return lines.join('\n') + '\n%%\n';
}

// Rewrite only the named header lines, so other lines and the notation survive.
function updateHeader(keys) {
  const text = gabcEl.value;
  const i = text.indexOf('%%');
  const body = i < 0 ? '\n' + text : text.slice(i + 2);
  const lines = (i < 0 ? '' : text.slice(0, i)).split('\n').filter(l => l.trim());
  for (const [k, v] of headerValues()) {
    if (!keys.includes(k)) continue;
    const at = lines.findIndex(l => l.startsWith(k + ':'));
    if (at >= 0) lines.splice(at, 1, ...(v ? [`${k}:${clean(v)};`] : []));
    else if (v) lines.push(`${k}:${clean(v)};`);
  }
  gabcEl.value = lines.join('\n') + '\n%%' + body;
  gabcChanged();
}

// ── Unsaved drafts ────────────────────────────────────────────────────────────
const FIELDS = ['incipit', 'part', 'mode', 'version'];
const draftKey = uuid => 'liturgio-transcription:' + uuid;

function readDraft(uuid) {
  try { return JSON.parse(localStorage.getItem(draftKey(uuid)) || 'null'); } catch (_) { return null; }
}
function writeDraft() {
  const draft = { gabc: gabcEl.value };
  for (const f of FIELDS) draft[f] = $('tq-' + f).value;
  if (state.source) draft.source = `${state.source.book}/${state.source.page}`;
  try { localStorage.setItem(draftKey(state.item.chant_uuid), JSON.stringify(draft)); } catch (_) {}
  markDraft(state.item.chant_uuid, true);
}
function dropDraft(uuid) {
  try { localStorage.removeItem(draftKey(uuid)); } catch (_) {}
  markDraft(uuid, false);
}
function markDraft(uuid, on) {
  const btn = [...$('tq-list').querySelectorAll('button')].find(b => b.dataset.uuid === uuid);
  if (btn) btn.querySelector('.tq-li-draft').textContent = on ? '●' : '';
}

let previewTimer;
function preview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => renderGabc(gabcEl.value, $('tq-preview')), 250);
}
function gabcChanged() {
  writeDraft();
  preview();
}

// ── List ──────────────────────────────────────────────────────────────────────
function fold(s) {
  return (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/æ/g, 'ae').replace(/œ/g, 'oe');
}

function visibleItems() {
  const book = $('tq-book').value;
  const q = fold($('tq-search').value.trim());
  return state.items.filter(i =>
    (!book || i.pages.some(p => p.book === book)) && (!q || fold(i.incipit).includes(q)));
}

// The page to list an item under: in the filtered book if there is one
function mainPage(item) {
  const book = $('tq-book').value;
  return item.pages.find(p => p.book === book) || item.pages[0] || null;
}

function renderList() {
  const items = visibleItems();
  $('tq-count').textContent = `${items.length} to transcribe`;
  $('tq-list').replaceChildren(...items.map(i => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.uuid = i.chant_uuid;
    btn.classList.toggle('active', i === state.item);
    const span = (cls, txt) => {
      const s = document.createElement('span');
      s.className = cls;
      s.textContent = txt;
      return s;
    };
    const p = mainPage(i);
    btn.append(
      span('tq-li-incipit', i.incipit || '(no incipit)'),
      span('tq-li-draft', readDraft(i.chant_uuid) ? '●' : ''),
      span('tq-li-page', p ? `${p.book_abbr} ${p.page}` : ''));
    btn.querySelector('.tq-li-draft').title = 'Unsaved draft in this browser';
    btn.addEventListener('click', () => select(i));
    const li = document.createElement('li');
    li.append(btn);
    return li;
  }));
}

function renderBooks() {
  const books = new Map();
  for (const i of state.items) for (const p of i.pages) books.set(p.book, p.book_title);
  for (const [code, title] of [...books].sort()) $('tq-book').add(new Option(title, code));
}

// ── Book page ─────────────────────────────────────────────────────────────────
function showPage(page) {
  state.viewPage = page;
  const src = state.source;
  const img = $('tq-img');
  $('tq-page-label').textContent = src ? `p. ${page}` : '';
  // Labels like '[37]' have no obvious neighbour
  const numeric = !!src && /^\d+$/.test(page);
  $('tq-page-prev').disabled = !numeric || +page <= 1;
  $('tq-page-next').disabled = !numeric;
  img.hidden = !src;
  $('tq-img-none').hidden = !!src;
  $('tq-img-wrap').scrollTop = 0;
  if (src) {
    img.alt = `${src.book_title}, page ${page}`;
    img.src = `/api/books/${encodeURIComponent(src.book)}/${encodeURIComponent(page)}/image`;
  } else {
    img.removeAttribute('src');
  }
}
$('tq-img').addEventListener('error', () => {
  if (!$('tq-img').hasAttribute('src')) return;
  $('tq-img').hidden = true;
  $('tq-img-none').hidden = false;
});
$('tq-page-prev').addEventListener('click', () => showPage(String(+state.viewPage - 1)));
$('tq-page-next').addEventListener('click', () => showPage(String(+state.viewPage + 1)));
$('tq-zoom').addEventListener('click', () => {
  $('tq-zoom').setAttribute('aria-pressed', String($('tq-img').classList.toggle('zoomed')));
});
$('tq-page-select').addEventListener('change', () => {
  state.source = state.item.pages[$('tq-page-select').value];
  showPage(state.source.page);
  updateHeader(['book', 'commentary']);
});

// ── Selection ─────────────────────────────────────────────────────────────────
function fillForm(draft) {
  const i = state.item;
  const fromDraft = draft && i.pages.find(p => `${p.book}/${p.page}` === draft.source);
  state.source = fromDraft || mainPage(i);
  const defaults = { incipit: i.incipit, part: i.office_part, mode: i.mode, version: i.version };
  for (const f of FIELDS) $('tq-' + f).value = draft?.[f] ?? defaults[f] ?? '';
  gabcEl.value = draft ? draft.gabc : freshGabc();
  $('tq-page-select').replaceChildren(...i.pages.map((p, n) =>
    new Option(`${p.book_title}, p. ${p.page}`, n, false, p === state.source)));
  showPage(state.source ? state.source.page : null);
  preview();
}

function select(item) {
  state.item = item;
  $('tq-empty').hidden = !!item;
  $('tq-editor').hidden = !item;
  for (const b of $('tq-list').querySelectorAll('button')) {
    const on = !!item && b.dataset.uuid === item.chant_uuid;
    b.classList.toggle('active', on);
    if (on) b.scrollIntoView({ block: 'nearest' });
  }
  if (!item) {
    $('tq-empty').textContent = 'Nothing to transcribe here.';
    return;
  }
  history.replaceState(null, '', '#' + item.chant_uuid);
  showMsg('');
  $('tq-title').textContent = item.incipit || '(no incipit)';
  $('tq-notes').textContent = item.notes || '';
  const uses = $('tq-uses');
  uses.open = false;
  uses.querySelector('summary').textContent = `Used in ${item.uses.length} place${item.uses.length === 1 ? '' : 's'}`;
  uses.querySelector('ul').replaceChildren(...item.uses.map(u => {
    const li = document.createElement('li');
    li.textContent = [u.label, u.book && `${u.book} p. ${u.page ?? '?'}`].filter(Boolean).join(' — ');
    return li;
  }));
  fillForm(readDraft(item.chant_uuid));
  gabcEl.focus();
  gabcEl.setSelectionRange(gabcEl.value.length, gabcEl.value.length);
}

function nextAfter(item) {
  const items = visibleItems();
  const n = items.indexOf(item);
  return [...items.slice(n + 1), ...items.slice(0, Math.max(n, 0))][0] || null;
}

// ── Form events ───────────────────────────────────────────────────────────────
gabcEl.addEventListener('input', gabcChanged);
$('tq-incipit').addEventListener('input', () => updateHeader(['name']));
$('tq-part').addEventListener('input', () => updateHeader(['office-part', 'annotation']));
$('tq-mode').addEventListener('input', () => updateHeader(['mode', 'mode-differentia', 'annotation']));
$('tq-version').addEventListener('input', writeDraft);

$('tq-book').addEventListener('change', () => { renderList(); select(visibleItems()[0] || null); });
$('tq-search').addEventListener('input', renderList);

$('tq-skip').addEventListener('click', () => select(nextAfter(state.item) || state.item));
$('tq-reset').addEventListener('click', () => {
  if (!confirm('Discard this draft and start again?')) return;
  dropDraft(state.item.chant_uuid);
  fillForm(null);
});

// ── Save ──────────────────────────────────────────────────────────────────────
let saving = false;
async function save() {
  const item = state.item;
  if (!item || saving) return;
  const gabc = gabcEl.value.trim();
  if (!hasGabcBody(gabc) || /%%$/.test(gabc)) { showMsg('Add the notation after the header first.', true); return; }
  saving = true;
  $('tq-save').disabled = true;
  showMsg('Saving…');
  try {
    if (state.readOnly) {
      // The review queue takes the score only; its header carries the rest
      await editQueue.submit('local_chants', { local_chant_id: item.chant_uuid.replace(/^local:/, '') }, {
        gabc,
        status: item.status || 'draft',
        translation_source_code: item.translation_source_code,
        is_text_exact: item.is_text_exact ?? true,
      });
    } else {
      await api('/api/transcription_queue/' + encodeURIComponent(item.chant_uuid), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gabc,
          incipit: $('tq-incipit').value,
          office_part: $('tq-part').value,
          mode: $('tq-mode').value,
          version: $('tq-version').value,
        }),
      });
    }
    dropDraft(item.chant_uuid);
    const next = nextAfter(item);
    const stillHere = state.item === item;   // the user may have moved on meanwhile
    state.items = state.items.filter(i => i !== item);
    renderList();
    if (stillHere) select(next);
    showMsg(`${state.readOnly ? 'Submitted for review' : 'Saved'}: ${item.incipit || item.chant_uuid}`);
  } catch (e) {
    showMsg('Not saved: ' + e.message, true);
  } finally {
    saving = false;
    $('tq-save').disabled = false;
  }
}
$('tq-save').addEventListener('click', save);
gabcEl.addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
});

// ── Init ──────────────────────────────────────────────────────────────────────
(async function init() {
  try {
    const user = await window.currentUser;
    state.transcriber = user?.display_name || '';
    state.readOnly = !!user?.read_only;
    if (state.readOnly) $('tq-save').textContent = 'Submit & next';
    state.items = await api('/api/transcription_queue');
    if (state.readOnly) {
      const pending = await editQueue.pending('local_chants');
      state.items = state.items.filter(i => !pending.get(i.chant_uuid.replace(/^local:/, ''))?.gabc);
    }
  } catch (e) {
    $('tq-empty').textContent = 'Could not load the queue: ' + e.message;
    return;
  }
  renderBooks();
  renderList();
  const wanted = decodeURIComponent(location.hash.slice(1));
  select(state.items.find(i => i.chant_uuid === wanted) || state.items[0] || null);
}());

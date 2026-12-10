'use strict';

// Compose page: create a local chant derived from (or new beside) a source chant.
// Opened in a new tab from Assignment Review (Compose button, ?handoff=<id> in
// localStorage) or from the Chant Browser context menu (?group=<key>&uuid=<chant_uuid>).

const $ = id => document.getElementById(id);

const state = {
  chant: null,              // {chant_uuid, incipit, mode, gabc_body, original_text, chant_page_num, printed_page_num, text_src}
  part: null,               // office part code (in/gr/al/…)
  text: null,               // selected text row (Assignment Review's CompositionText or a similar-text result)
  textSourceOptions: [],    // [{translation_source_code, display_name, short_code, printed_page_num, text_src}]
  manualTr: null,           // {translation_short_code, text_page_num} picked by hand; wins over state.text in the header
};

const cpTsrcList   = $('cp-translation-sources-list');
const cpSaveBtn    = $('cp-save-btn');
const cpMsg        = $('cp-msg');
const cpGabc       = $('cp-gabc');
const cpFindSimBtn = $('cp-find-similar');
const simModal     = $('similar-modal');
const simClose     = $('sim-close');
const simQuery     = $('sim-query');
const simSearchBtn = $('sim-search-btn');
const simStatus    = $('sim-status');
const simResults   = $('sim-results');

async function api(path, opts) {
  const res = await fetch(path, opts);
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json()).detail || detail; } catch (_) {}
    throw new Error(detail);
  }
  return res.status === 204 ? null : res.json();
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ── GABC header (same shape as Assignment Review's Copy GABC) ────────────────
const OFFICE_PART_NAMES = {
  'in': 'Introitus', 'gr': 'Gradualis', 'al': 'Alleluia',
  'of': 'Offertorium', 'co': 'Communio',
};
const ANNOT_ABBREVS = {
  'in': 'In.', 'gr': 'Gr.', 'al': 'Al.', 'of': 'Of.', 'co': 'Co.',
};
const ROMAN_MODES = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII'];

// Where the source chant is printed. Assignment Review hands over its active
// Chant source as source_title/source_abbr; the Chant Browser hands over
// GregoBase source titles; otherwise fall back to book codes. Unknown → no book line.

function chantBook(chant) {
  if (chant.source_title) {
    return {
      title: [chant.source_title, chant.source_year].filter(Boolean).join(', '),
      abbr: chant.source_abbr || null,
      page: chant.source_page || null,
    };
  }
  const code = chant.chant_page_num ? (chant.chant_book || chant.book) : chant.book;
  const page = chant.chant_page_num || chant.printed_page_num || null;
  if (!code) return { title: null, abbr: null, page: null };
  return { title: code, abbr: code, page };
}

function buildGabcHeaderLines(chant, partCode, textData) {
  const pc = (partCode || '').toLowerCase();
  const officePart = OFFICE_PART_NAMES[pc] || partCode || '';
  const annotPart  = ANNOT_ABBREVS[pc]  || pc;
  const modeNum    = parseInt(chant.mode, 10);
  const modeRoman  = (modeNum >= 1 && modeNum <= 8) ? ROMAN_MODES[modeNum] : (chant.mode || '');
  const annotation = [annotPart, modeRoman].filter(Boolean).join(' ');

  const commentaryParts = [];
  if (chant.incipit)                         commentaryParts.push(chant.incipit);
  const { title: bookTitle, abbr: bookAbbr, page: citePage } = chantBook(chant);
  if (citePage)                              commentaryParts.push([bookAbbr, citePage].filter(Boolean).join(' '));
  if (chant.text_src)                        commentaryParts.push(chant.text_src);
  if (textData?.translation_short_code) {
    const trPage = textData.text_page_num ? ` ${textData.text_page_num}` : '';
    commentaryParts.push(`tr. ${textData.translation_short_code}${trPage}`);
  }

  return [
    `name:${chant.incipit || ''};`,
    `office-part:${officePart};`,
    `mode:${chant.mode || ''};`,
    bookTitle ? `book:${bookTitle};` : null,
    `transcriber:John Costanzo;`,
    `annotation:${annotation};`,
    `commentary:${commentaryParts.join(', ')};`,
    `centering-scheme:english;`,
  ].join('\n');
}

// Body of a GABC file (after %%), or the whole thing when it has no header.
function gabcBody(gabc) {
  const i = gabc.indexOf('%%');
  return i < 0 ? gabc : gabc.slice(i + 2).replace(/^\r?\n/, '');
}

// Rewrite the header from the current chant/part/text, keeping the notation the
// user may have edited.
function refreshGabcHeader() {
  const chant = { ...(state.chant || {}), incipit: $('cp-incipit').value.trim(), mode: $('cp-mode').value.trim() };
  const part = $('cp-office-part').value.trim() || state.part;
  cpGabc.value = `${buildGabcHeaderLines(chant, part, state.manualTr || state.text)}\n%%\n${gabcBody(cpGabc.value)}`;
}

function parseGabcHeader(gabc) {
  const header = gabc.includes('%%') ? gabc.split('%%')[0] : '';
  const result = {};
  for (const line of header.split('\n')) {
    const m = line.match(/^([\w-]+):(.*?);\s*$/);
    if (m) result[m[1]] = m[2].trim();
  }
  return result;
}

// ── Translation source checkboxes ─────────────────────────────────────────────
const _tsrcOptions = new Map();  // translation_source_code → option

function buildSourceCitation(opt) {
  if (opt.printed_page_num) return `${opt.display_name || opt.translation_source_code} p.${opt.printed_page_num}`;
  if (opt.text_src)         return opt.text_src;
  return opt.display_name || opt.translation_source_code;
}

function checkedSourceOptions() {
  return [...cpTsrcList.querySelectorAll('input[type="checkbox"]:checked')]
    .map(cb => _tsrcOptions.get(cb.value))
    .filter(Boolean);
}

// chants.derived_from_text_id: the lit_part_sources row of the chant's own
// translation source (the first checked one). The selected text wins when its
// source matches; otherwise the source option's row for this epoch+part.
// Never a row of a different translation source.
function derivedFromTextId() {
  const tsrc = checkedSourceOptions()[0]?.translation_source_code;
  if (!tsrc) return null;
  if (state.text?.text_id && state.text.translation_source_code === tsrc) return state.text.text_id;
  return _tsrcOptions.get(tsrc)?.text_id || null;
}

function refreshDerivedFromTextId() {
  const id = derivedFromTextId();
  $('cp-derived-from-text-id').value = id ?? '';
}

function renderTsrcList() {
  const keep = new Set(checkedSourceOptions().map(o => o.translation_source_code));
  const current = state.text?.translation_source_code;
  if (current) keep.add(current);
  _tsrcOptions.clear();
  cpTsrcList.innerHTML = '';
  for (const opt of state.textSourceOptions) {
    _tsrcOptions.set(opt.translation_source_code, opt);
    const lbl = document.createElement('label');
    lbl.className = 'cp-tsrc-item';
    lbl.title = buildSourceCitation(opt);
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = opt.translation_source_code;
    cb.checked = keep.has(opt.translation_source_code);
    lbl.appendChild(cb);
    lbl.appendChild(document.createTextNode(' ' + (opt.short_code || opt.display_name || opt.translation_source_code)));
    cpTsrcList.appendChild(lbl);
  }
  if (!state.textSourceOptions.length) {
    cpTsrcList.innerHTML = '<span class="cp-tsrc-empty">None yet — use “Find similar texts” to pick one.</span>';
  }
  refreshDerivedFromTextId();
}

cpTsrcList.addEventListener('change', refreshDerivedFromTextId);

// ── Hand-picked translation source (found outside "Find similar") ──────────
async function loadAllTranslationSources() {
  let rows = [];
  try { rows = await api('/api/translation_sources'); } catch (_) { return; }
  const sel = $('cp-tsrc-add-select');
  for (const r of rows) {
    const o = document.createElement('option');
    o.value = r.code;
    o.textContent = r.short_code ? `${r.display_name} (${r.short_code})` : r.display_name;
    o.dataset.displayName = r.display_name || '';
    o.dataset.shortCode = r.short_code || '';
    sel.appendChild(o);
  }
}

$('cp-tsrc-add-btn').addEventListener('click', () => {
  const sel = $('cp-tsrc-add-select');
  const code = sel.value;
  if (!code) return;
  const o = sel.selectedOptions[0];
  const page = $('cp-tsrc-add-page').value.trim() || null;
  const opt = {
    translation_source_code: code,
    display_name: o.dataset.displayName,
    short_code: o.dataset.shortCode || null,
    printed_page_num: page,
  };
  state.textSourceOptions = state.textSourceOptions.filter(x => x.translation_source_code !== code);
  state.textSourceOptions.unshift(opt);
  renderTsrcList();
  const cb = cpTsrcList.querySelector(`input[value="${CSS.escape(code)}"]`);
  if (cb) cb.checked = true;
  refreshDerivedFromTextId();
  state.manualTr = { translation_short_code: opt.short_code || opt.display_name, text_page_num: page };
  refreshGabcHeader();
  sel.value = '';
  $('cp-tsrc-add-page').value = '';
});

function renderTextRef() {
  const t = state.text;
  $('cp-text-ref').hidden = !t;
  if (!t) return;
  const bits = [t.found_at_title || t.found_at_slug, t.translation_short_code,
    t.book ? `${t.book}${t.printed_page_num ? ' p.' + t.printed_page_num : ''}` : null].filter(Boolean);
  $('cp-text-ref-meta').textContent = bits.join(' · ');
  $('cp-text-latin').textContent = t.original_text || '';
  $('cp-text-english').textContent = t.vernacular_text || '';
}

// ── Populate the form ─────────────────────────────────────────────────────────
function populate() {
  const chant = state.chant || {};
  $('cp-incipit').value = chant.incipit || '';
  $('cp-mode').value = chant.mode || '';
  $('cp-version').value = 'english';
  $('cp-derived-from-uid').value = chant.chant_uuid || '';
  $('cp-office-part').value = state.part || '';
  $('cp-transcriber').value = 'Doctor J';
  $('cp-status').value = 'draft';
  $('cp-canonical-name').value = chant.incipit || '';
  $('cp-is-text-exact').value = '1';
  cpGabc.value = chant.gabc_body || '';
  if (chant.gabc_body) refreshGabcHeader();

  renderTsrcList();
  renderTextRef();

  $('cp-source-line').textContent = chant.chant_uuid
    ? `Source: ${chant.incipit || ''} (${chant.chant_uuid})`
    : 'No source chant — composing from scratch.';
  if (chant.incipit) document.title = `Liturgio — Compose: ${chant.incipit}`;
}

document.addEventListener('change', e => {
  if (e.target.name === 'cp-group-mode') {
    $('cp-canonical-name-wrap').hidden = (e.target.value === 'derived');
  }
});

// ── Find similar texts ────────────────────────────────────────────────────────
// Same lyric extraction as Assignment Review (see the comment there).
function gabcLyrics(gabc) {
  return String(gabc || '')
    .replace(/\([^)]*\)/g, '')
    .replace(/\{[^}]*\}/g, '')
    .replace(/<[^>]*>/g, '')
    .replace(/[*|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

let _simSeq = 0;

function openSimilarModal() {
  const chant = state.chant || {};
  const q = state.text?.original_text
    || chant.original_text
    || gabcLyrics(gabcBody(cpGabc.value) || chant.gabc_body)
    || $('cp-incipit').value
    || '';
  simModal.hidden = false;
  simQuery.value = q;
  simStatus.textContent = '';
  simResults.innerHTML = '';
  if (q.trim()) runSimilarSearch(); else simQuery.focus();
}

function closeSimilarModal() {
  simModal.hidden = true;
  cpFindSimBtn.focus();
}

async function runSimilarSearch() {
  const q = simQuery.value.trim();
  const mySeq = ++_simSeq;
  simResults.innerHTML = '';
  if (!q) { simStatus.textContent = ''; return; }
  simStatus.textContent = 'Searching…';
  let results;
  try {
    results = await api(`/api/lit_part_sources/similar?q=${encodeURIComponent(q)}&limit=30`);
  } catch (e) {
    if (mySeq !== _simSeq) return;
    simStatus.textContent = `Error: ${e.message}`;
    return;
  }
  if (mySeq !== _simSeq) return;
  simStatus.textContent = `${results.length} result${results.length === 1 ? '' : 's'}`;
  renderSimilarResults(results);
}

function renderSimilarResults(results) {
  simResults.innerHTML = '';
  for (const r of results) {
    const li = document.createElement('li');
    li.className = 'sim-result';
    li.tabIndex = 0;
    li.setAttribute('role', 'button');

    const metaBits = [`<span class="sim-score">${Math.round(r.score * 100)}%</span>`];
    if (r.part_code) {
      metaBits.push(`<span class="src-part part-${escapeHtml(r.part_code)}">${escapeHtml(r.part_code.toUpperCase())}</span>`);
    }
    metaBits.push(`<span class="sim-epoch">${escapeHtml(r.epoch_title || r.lit_epoch_slug || '')}</span>`);
    const tsrc = r.translation_short_code || r.translation_display_name;
    if (tsrc) metaBits.push(`<span class="sim-tsrc">${escapeHtml(tsrc)}</span>`);
    if (r.book) {
      const pg = r.printed_page_num ? ` p.${escapeHtml(r.printed_page_num)}` : '';
      metaBits.push(`<span class="sim-book">${escapeHtml(r.book)}${pg}</span>`);
    }
    if (r.review_status) metaBits.push(`<span class="sim-review-status">${escapeHtml(r.review_status)}</span>`);
    const meta = document.createElement('div');
    meta.className = 'sim-result-meta';
    meta.innerHTML = metaBits.join('');
    li.appendChild(meta);

    const latin = document.createElement('div');
    latin.className = 'sim-latin';
    latin.textContent = r.original_text || '';
    li.appendChild(latin);

    if (r.vernacular_text) {
      const eng = document.createElement('div');
      eng.className = 'sim-english';
      eng.textContent = r.vernacular_text;
      li.appendChild(eng);
    }

    li.addEventListener('click', () => selectSimilarResult(r));
    li.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectSimilarResult(r); }
    });
    simResults.appendChild(li);
  }
}

// Adopt a similar text: show it, add/check its translation source, fill the
// office part if blank, and rewrite the GABC header (commentary gets "tr. …").
function selectSimilarResult(r) {
  state.text = {
    text_id: r.text_id,
    original_text: r.original_text,
    vernacular_text: r.vernacular_text,
    text_src: r.text_src,
    found_at_slug: r.lit_epoch_slug,
    found_at_title: r.epoch_title,
    translation_source_code: r.translation_source_code,
    translation_short_code: r.translation_short_code,
    text_page_num: r.text_page_num,
    book: r.book,
    printed_page_num: r.printed_page_num,
  };
  if (r.translation_source_code
      && !state.textSourceOptions.some(o => o.translation_source_code === r.translation_source_code)) {
    state.textSourceOptions.unshift({
      translation_source_code: r.translation_source_code,
      display_name: r.translation_display_name,
      short_code: r.translation_short_code,
      printed_page_num: r.printed_page_num,
      text_src: r.text_src,
      text_id: r.text_id,
    });
  }
  if (!$('cp-office-part').value.trim() && r.part_code) {
    $('cp-office-part').value = r.part_code;
    state.part = r.part_code;
  }
  state.manualTr = null;
  renderTsrcList();
  renderTextRef();
  refreshGabcHeader();
  closeSimilarModal();
}

cpFindSimBtn.addEventListener('click', openSimilarModal);
simClose.addEventListener('click', closeSimilarModal);
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !simModal.hidden) closeSimilarModal();
});
simSearchBtn.addEventListener('click', runSimilarSearch);
simQuery.addEventListener('keydown', e => { if (e.key === 'Enter') runSimilarSearch(); });

// ── Save ──────────────────────────────────────────────────────────────────────
cpSaveBtn.addEventListener('click', saveComposition);

async function saveComposition() {
  const gabc = cpGabc.value.trim();
  if (!gabc) { showMsg('GABC cannot be empty.', 'error'); return; }

  const groupMode = document.querySelector('[name="cp-group-mode"]:checked')?.value || 'new';
  if (groupMode === 'derived' && !$('cp-derived-from-uid').value.trim()) {
    showMsg('Derived from UID is required when using "Derived from source".', 'error');
    return;
  }
  if (groupMode === 'new' && !$('cp-canonical-name').value.trim()) {
    showMsg('Group name is required for a new group.', 'error');
    return;
  }

  cpSaveBtn.disabled = true;
  showMsg('Saving…', '');
  try {
    await api('/api/local_chants', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        gabc,
        version:                 $('cp-version').value.trim() || 'english',
        incipit:                 $('cp-incipit').value.trim() || null,
        office_part:             $('cp-office-part').value.trim() || null,
        mode:                    $('cp-mode').value.trim() || null,
        transcriber:             $('cp-transcriber').value.trim() || 'Doctor J',
        translation_source_code: checkedSourceOptions()[0]?.translation_source_code || null,
        source_citation:         checkedSourceOptions().map(buildSourceCitation).join('; ') || null,
        is_text_exact:           parseInt($('cp-is-text-exact').value, 10),
        derived_from_uid:        $('cp-derived-from-uid').value.trim() || null,
        derived_from_text_id:    parseInt($('cp-derived-from-text-id').value, 10) || null,
        status:                  $('cp-status').value || 'draft',
        commentary:              parseGabcHeader(gabc)['commentary'] || null,
        chant_group_mode:        groupMode,
        canonical_name:          $('cp-canonical-name').value.trim() || null,
      }),
    });
    showMsg('Saved!', 'success');
  } catch (e) {
    showMsg('Error: ' + e.message, 'error');
  }
  cpSaveBtn.disabled = false;
}

function showMsg(txt, type) {
  cpMsg.textContent = txt;
  cpMsg.className = type;
}

// ── Init ──────────────────────────────────────────────────────────────────────
(async function init() {
  const p = new URLSearchParams(location.search);
  try {
    const handoff = p.get('handoff');
    if (handoff) {
      // Written by Assignment Review just before window.open; one-shot.
      const key = 'liturgio-compose:' + handoff;
      let data = null;
      try { data = JSON.parse(localStorage.getItem(key) || 'null'); localStorage.removeItem(key); } catch (_) {}
      if (data) {
        state.chant = data.chant || null;
        state.part = data.part || null;
        state.text = data.text || null;
        state.textSourceOptions = data.text_source_options || [];
      } else {
        showMsg('Compose data expired — reopen from Assignment Review, or fill in by hand.', 'error');
      }
    } else if (p.get('group')) {
      const d = await api('/api/browse/group/' + encodeURIComponent(p.get('group')));
      const v = d.versions.find(x => x.chant_uuid === p.get('uuid')) || d.versions[0];
      if (v) {
        const src = (v.sources || [])[0] || {};
        state.chant = {
          chant_uuid: v.chant_uuid, incipit: v.incipit, mode: v.mode, gabc_body: v.gabc_body,
          source_title: src.title || null, source_year: src.year || null, source_page: src.page || null,
        };
        state.part = v.part && v.part !== 'none' ? v.part : null;
      }
    }
  } catch (e) {
    showMsg('Could not load source chant: ' + e.message, 'error');
  }
  populate();
  loadAllTranslationSources();
}());

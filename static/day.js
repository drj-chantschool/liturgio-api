'use strict';

// ── Date helpers (local calendar dates — avoid UTC/ISO-string timezone shifts) ──
function toDateInputValue(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function fromDateInputValue(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}
function addDays(d, n) {
  const nd = new Date(d);
  nd.setDate(nd.getDate() + n);
  return nd;
}
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];
function formatLongDate(d) {
  return `${WEEKDAY_NAMES[d.getDay()]}, ${MONTH_NAMES[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

// ── State ────────────────────────────────────────────────────────────────────
const state = {
  date: new Date(),          // currently selected calendar date
  jurisdiction: 'US',
  dayData: null,             // last successful /api/day response
  activeSlug: null,
  activeService: null,       // { code, title } of the last service tab picked, kept across days
};

const _chantCache = new Map(); // chant_uuid -> ChantUuidResult

// ── DOM refs ─────────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const dateInput      = $('date-input');
const dateDisplay     = $('date-display');
const jurSelect       = $('jurisdiction-select');
const tabsEl          = $('observance-tabs');
const loadingEl       = $('day-loading');
const errorEl         = $('day-error');
const emptyEl         = $('day-empty');
const panelEl         = $('observance-panel');
const obsTitleEl      = $('observance-title');
const obsMetaEl       = $('observance-meta');
const serviceGroupsEl = $('service-groups');
const serviceTabsEl   = $('service-tabs') || (() => {
  // A day.html cached from before the service tabs (#10) lacks this row.
  const el = document.createElement('div');
  el.id = 'service-tabs';
  el.hidden = true;
  serviceGroupsEl.before(el);
  return el;
})();

// ── API helper ───────────────────────────────────────────────────────────────
async function apiFetch(url) {
  const res = await fetch(url);
  if (!res.ok) {
    const msg = await res.text().catch(() => res.statusText);
    throw new Error(`${res.status}: ${msg}`);
  }
  return res.json();
}

function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// ── Fetch + render a day ─────────────────────────────────────────────────────
async function loadDay() {
  const dateStr = toDateInputValue(state.date);
  dateInput.value = dateStr;
  // Keep the address bar shareable: copying it gives a link to this day.
  history.replaceState(null, '', `?date=${dateStr}&jurisdiction=${encodeURIComponent(state.jurisdiction)}`);
  dateDisplay.textContent = formatLongDate(state.date);

  loadingEl.hidden = false;
  errorEl.hidden = true;
  emptyEl.hidden = true;
  panelEl.hidden = true;
  tabsEl.innerHTML = '';

  try {
    const data = await apiFetch(`/api/day/${dateStr}?jurisdiction=${encodeURIComponent(state.jurisdiction)}`);
    state.dayData = data;
    loadingEl.hidden = true;

    if (!data.observances.length) {
      emptyEl.hidden = false;
      emptyEl.textContent = 'No liturgical calendar data for this date.';
      return;
    }

    state.activeSlug = data.observances[0].epoch_slug;
    renderTabs(data.observances);
    renderObservance(data.observances[0]);
  } catch (err) {
    loadingEl.hidden = true;
    errorEl.hidden = false;
    errorEl.textContent = `Error loading day: ${err.message}`;
  }
}

function roleLabel(obs) {
  const bits = [];
  if (obs.role === 'commemoration') bits.push('commemoration');
  if (obs.role === 'optional') bits.push('optional memorial');
  if (obs.is_transferred && obs.nominal_dt) bits.push(`transferred from ${obs.nominal_dt}`);
  return bits.join(' · ');
}

// Short badge labels for the tab chip — p_lit_rank.display_name is a full
// rubrical description (fine for the observance header) but far too long
// for a tab. Fall back to a humanized rank_code for anything not listed.
const RANK_SHORT_LABELS = {
  TRIDUUM: 'Triduum', PRINCIPAL_TEMPORAL: 'Principal Feast', SOLEMNITY: 'Solemnity',
  PROPER_SOLEMNITY: 'Solemnity', FEAST_OF_THE_LORD: 'Feast of the Lord', SUNDAY: 'Sunday',
  FEAST: 'Feast', PROPER_FEAST: 'Feast', PRIVILEGED_WEEKDAY: 'Privileged Weekday',
  MEMORIAL: 'Memorial', PROPER_MEMORIAL: 'Memorial', OPTIONAL_MEMORIAL: 'Optional Memorial',
  WEEKDAY: 'Weekday', UNDETERMINED: 'Undetermined',
};
function shortRank(obs) {
  if (obs.rank_code && RANK_SHORT_LABELS[obs.rank_code]) return RANK_SHORT_LABELS[obs.rank_code];
  if (obs.rank_code) return obs.rank_code.replace(/_/g, ' ').replace(/\w\S*/g, w => w[0] + w.slice(1).toLowerCase());
  return '';
}

function renderTabs(observances) {
  tabsEl.innerHTML = '';
  for (const obs of observances) {
    const btn = document.createElement('button');
    btn.className = 'chip observance-tab' + (obs.epoch_slug === state.activeSlug ? ' active' : '');
    btn.dataset.slug = obs.epoch_slug;
    const label = roleLabel(obs);
    btn.innerHTML = `<span class="tab-title">${escHtml(obs.title)}</span>` +
      `<span class="tab-rank">${escHtml(shortRank(obs))}</span>` +
      (label ? `<span class="tab-role">${escHtml(label)}</span>` : '') +
      `<span class="tab-slug">${escHtml(obs.epoch_slug)}</span>`;
    btn.addEventListener('click', () => {
      state.activeSlug = obs.epoch_slug;
      tabsEl.querySelectorAll('.observance-tab').forEach(b => b.classList.toggle('active', b === btn));
      renderObservance(obs);
    });
    tabsEl.appendChild(btn);
  }
}

const SERVICE_LABELS = {
  VESPERS1: 'I Vespers', VIGIL: 'Vigil', INVITATORY: 'Invitatory', OFFREAD: 'Matins',
  VIGILS: 'Vigil Office', LAUDS: 'Lauds', TERCE: 'Terce', MASS: 'Mass', SEXT: 'Sext',
  MIDDAY: 'Hor. Med.', NONE: 'None', VESPERS: 'Vespers', COMPLINE: 'Compline',
  ASHES: 'Distribution of Ashes', PALMS: 'Blessing and Procession of Palms',
  CANDLES: 'Blessing of Candles', GOODFRIDAY: 'Good Friday Liturgy', LOTIO: 'Washing of Feet',
};
function serviceLabel(code) { return SERVICE_LABELS[code] || code; }

function renderObservance(obs) {
  panelEl.hidden = false;
  emptyEl.hidden = true;

  obsTitleEl.textContent = obs.title;
  const metaBits = [obs.rank_display_name || obs.rank_code];
  const label = roleLabel(obs);
  if (label) metaBits.push(label);
  metaBits.push(obs.epoch_slug);
  obsMetaEl.textContent = metaBits.filter(Boolean).join('  ·  ');

  serviceTabsEl.innerHTML = '';
  serviceGroupsEl.innerHTML = '';

  // One tab per service, already in liturgical order (or the day's sub-epoch
  // order) from the API; subservices such as ASHES come inside their parent.
  const tabs = (obs.tabs || []).map(t => {
    const formulary = obs.formularies[t.formulary];
    return { code: t.service_code, formulary, title: '' };
  });
  if (!tabs.length) {
    serviceTabsEl.hidden = true;
    serviceGroupsEl.innerHTML = '<p class="day-empty-state">No chants loaded yet for this observance.</p>';
    return;
  }
  const hasVespers1 = tabs.some(t => t.code === 'VESPERS1');
  for (const t of tabs) {
    let name = serviceLabel(t.code);
    if (t.code === 'VESPERS' && hasVespers1) name = 'II Vespers';
    // A sub-epoch (e.g. Christmas "Mass at Night") is named by its own title.
    const f = t.formulary;
    if (f.sub_epoch && f.title) {
      name = Object.keys(f.services).length > 1 ? `${f.title} · ${name}` : f.title;
    }
    t.title = name;
  }

  serviceTabsEl.hidden = false;
  const buttons = tabs.map(t => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'service-tab';
    btn.textContent = t.title;
    btn.addEventListener('click', () => select(t));
    serviceTabsEl.appendChild(btn);
    return btn;
  });
  const select = (t) => {
    state.activeService = { code: t.code, title: t.title };
    buttons.forEach((b, i) => b.classList.toggle('active', tabs[i] === t));
    renderService(t.formulary, t.code);
  };
  // Stay on the same service when moving between days and observances.
  const prev = state.activeService;
  select((prev && (tabs.find(t => t.code === prev.code && t.title === prev.title)
                   || tabs.find(t => t.code === prev.code))) || tabs[0]);
}

function renderService(formulary, code) {
  serviceGroupsEl.innerHTML = '';
  // The API returns one entry per (part, chant_group), each listing every
  // source that assigns it; collapse them into one block per part. A
  // subservice's parts (e.g. ASHES within the Mass) get their own heading.
  let group = null, groupCode = code, byPart = null;
  const flush = () => {
    if (!byPart) return;
    for (const options of byPart.values()) group.appendChild(renderPartRow(options));
    serviceGroupsEl.appendChild(group);
  };
  for (const part of formulary.services[code] || []) {
    if (!byPart || part.service_code !== groupCode) {
      flush();
      group = document.createElement('section');
      group.className = 'service-group';
      groupCode = part.service_code;
      if (groupCode !== code) {
        const heading = document.createElement('div');
        heading.className = 'service-group-header';
        heading.textContent = serviceLabel(groupCode);
        group.appendChild(heading);
      }
      byPart = new Map();
    }
    if (!byPart.has(part.part_code)) byPart.set(part.part_code, []);
    byPart.get(part.part_code).push(part);
  }
  flush();
}

// chant_group.canonical_name reads "Dilexisti (in. mode 8) - 629"; the tab
// only needs the incipit.
function chantTabLabel(opt) {
  const name = (opt.chant_name || '').replace(/\s+-\s+\d+\s*$/, '').replace(/\s*\(.*$/, '').trim();
  if (name) return name;
  const who = [...new Set((opt.sources || []).map(s => s.assignment_authority_code).filter(Boolean))];
  return `${who.join(', ') || 'Text'} · text only`;
}

function sourceAuthorities(opt) {
  const codes = (opt.sources || []).map(s => s.assignment_authority_code).filter(Boolean);
  return [...new Set(codes)].join(' · ');
}

// What each source says about this chant: its option number, printed rubric
// and notes, and the epoch its assignment hangs on.
function renderSources(opt, pane) {
  const sources = opt.sources?.length ? opt.sources : [opt];
  const list = document.createElement('div');
  list.className = 'part-notes part-sources';
  for (const s of sources) {
    const line = document.createElement('div');
    line.className = 'part-source';
    const rubric = (s.option_txt || '').replace(/\s*:\s*$/, '').trim();
    const bits = [`Option ${s.option_num}`];
    if (rubric) bits.push(rubric);
    if (s.notes && s.notes !== s.option_txt && s.notes !== rubric) bits.push(s.notes);
    bits.push(s.lit_epoch_slug || 'psalter');
    line.innerHTML =
      `<span class="part-source-authority" title="${escHtml(s.authority_name || '')}">` +
      `${escHtml(s.assignment_authority_code || '—')}</span> ` + escHtml(bits.join(' · '));
    list.appendChild(line);
  }
  pane.appendChild(list);
}

function renderPartRow(options) {
  const first = options[0];
  const row = document.createElement('div');
  row.className = 'part-row';

  const header = document.createElement('div');
  header.className = 'part-row-header';
  header.innerHTML =
    `<span class="part-code part-${escHtml(first.part_code)}">${escHtml(first.part_code)}</span>` +
    `<span class="part-name">${escHtml(first.display_name)}</span>` +
    '<span class="part-authority"></span>';
  row.appendChild(header);
  const authorityEl = header.querySelector('.part-authority');

  // Option tabs sit in the header, after the part name, hanging off its
  // bottom edge so the active one opens into the notation pane below.
  let tabsEl = null;
  if (options.length > 1) {
    tabsEl = document.createElement('div');
    tabsEl.className = 'part-option-tabs';
    header.insertBefore(tabsEl, authorityEl);
  }

  // One pane per option, rendered on first show: notation laid out inside a
  // hidden (zero-width) pane would come out at the wrong width.
  const panes = options.map(opt => {
    const pane = document.createElement('div');
    pane.className = 'part-option-pane';
    pane.hidden = true;
    row.appendChild(pane);
    return { opt, pane, rendered: false };
  });

  const show = (idx) => {
    panes.forEach((p, i) => { p.pane.hidden = i !== idx; });
    tabsEl?.querySelectorAll('.part-option-tab').forEach((b, i) =>
      b.classList.toggle('active', i === idx));
    const p = panes[idx];
    authorityEl.textContent = sourceAuthorities(p.opt) || p.opt.assignment_authority_code || '';
    if (!p.rendered) {
      p.rendered = true;
      renderOptionPane(p.opt, p.pane);
    }
  };

  if (tabsEl) {
    options.forEach((opt, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'part-option-tab';
      btn.textContent = chantTabLabel(opt);
      btn.title = (opt.sources || []).map(s =>
        [s.assignment_authority_code, `option ${s.option_num}`, s.option_txt].filter(Boolean).join(' · ')).join('\n');
      btn.addEventListener('click', () => show(i));
      tabsEl.appendChild(btn);
    });
  }
  show(0);

  return row;
}

function renderOptionPane(part, pane) {
  const notationCol = document.createElement('div');
  notationCol.className = 'part-notation-col';
  notationCol.innerHTML =
    '<div class="part-col-label">Notation' +
    '<select class="part-version-select" hidden></select>' +
    '</div><div class="part-notation-body">&hellip;</div>';
  pane.appendChild(notationCol);

  setupVersionSelector(
    part,
    notationCol.querySelector('.part-version-select'),
    notationCol.querySelector('.part-notation-body'),
  );

  renderSources(part, pane);
}

// ── Chant version selector ───────────────────────────────────────────────────
// Each chant_group can hold several settings of the same chant (a Solesmes/
// gregobase edition, alternate versions, a local English singing edition,
// ...). The day API only tells us which one is currently assigned
// (part.chant_uuid); this lets the viewer pick any other version in the same
// group, defaulting to the local English one when the group has one.
const _versionsCache = new Map(); // chant_group_id -> [ChantInGroup, ...]

async function fetchGroupVersions(groupId) {
  let versions = _versionsCache.get(groupId);
  if (!versions) {
    versions = await apiFetch(`/api/chant_groups/${groupId}/chants`);
    _versionsCache.set(groupId, versions);
  }
  return versions;
}

function versionLabel(v) {
  const bits = [{ local: 'Local', gregobase: 'Gregobase' }[v.source] || v.source, v.version || 'unspecified'];
  if (v.incipit) bits.push(`“${v.incipit}”`);
  return bits.join(' · ');
}

async function loadChantNotation(uuid, container) {
  container.dataset.chantUuid = uuid || '';   // read by the right-click "Edit" menu
  if (!uuid) {
    container.innerHTML = '<em class="render-note">No chant assigned</em>';
    return;
  }
  try {
    let chant = _chantCache.get(uuid);
    if (!chant) {
      chant = await apiFetch(`/api/chant_by_uuid?uuid=${encodeURIComponent(uuid)}`);
      _chantCache.set(uuid, chant);
    }
    container.innerHTML = '';
    renderGabc(chant.gabc_body, container, chant.verses_html, chant.gabc_header);
  } catch (err) {
    container.innerHTML = `<em class="render-note error">${escHtml(err.message)}</em>`;
  }
}

async function setupVersionSelector(part, selectEl, notationBodyEl) {
  notationBodyEl.dataset.chantGroupId = part.chant_group_id ?? '';   // read by the right-click menu
  // No chant_group_id at all (e.g. text-only assignment) — nothing to pick from.
  if (part.chant_group_id == null) {
    await loadChantNotation(part.chant_uuid, notationBodyEl);
    return;
  }

  await loadChantNotation(part.chant_uuid, notationBodyEl); // show the assigned version immediately

  let versions;
  try {
    versions = await fetchGroupVersions(part.chant_group_id);
  } catch (err) {
    return; // keep showing the assigned version; selector just won't appear
  }
  if (!versions.length) return;

  const englishLocal = versions.find(v => v.source === 'local' && (v.version || '').toLowerCase() === 'english');
  const assigned = versions.find(v => `${v.source}:${v.chant_id}` === part.chant_uuid);
  const defaultVersion = englishLocal || assigned || versions[0];

  selectEl.innerHTML = versions.map(v => {
    const uuid = `${v.source}:${v.chant_id}`;
    return `<option value="${escHtml(uuid)}"${uuid === `${defaultVersion.source}:${defaultVersion.chant_id}` ? ' selected' : ''}>${escHtml(versionLabel(v))}</option>`;
  }).join('');
  selectEl.hidden = false;

  selectEl.addEventListener('change', () => {
    notationBodyEl.innerHTML = '&hellip;';
    loadChantNotation(selectEl.value, notationBodyEl);
  });

  const defaultUuid = `${defaultVersion.source}:${defaultVersion.chant_id}`;
  if (defaultUuid !== part.chant_uuid) {
    await loadChantNotation(defaultUuid, notationBodyEl);
  }
}

// ── Right-click "Edit" menu for local chants ─────────────────────────────────
// Local (non-gregobase) chants are editable in the main Chant Editor
// (index.html, served at /editor), which loads whatever chant is named in the URL hash — see
// app.js's init and assignments.js's "Edit" link (`/editor#${local_chant_id}`,
// target=_blank). Here that same jump lives on a right-click context menu
// instead of a button, scoped to whichever version is currently rendered.
const chantContextMenu = document.createElement('div');
chantContextMenu.id = 'chant-context-menu';
chantContextMenu.hidden = true;
document.body.appendChild(chantContextMenu);

function hideChantContextMenu() { chantContextMenu.hidden = true; }
document.addEventListener('click', hideChantContextMenu);
document.addEventListener('scroll', hideChantContextMenu, true);
window.addEventListener('resize', hideChantContextMenu);

serviceGroupsEl.addEventListener('contextmenu', (e) => {
  const notationBody = e.target.closest('.part-notation-body');
  const uuid = notationBody?.dataset.chantUuid;
  const groupId = notationBody?.dataset.chantGroupId;
  const isLocal = !!uuid && uuid.startsWith('local:');
  if (!isLocal && !groupId) return; // nothing to offer — leave the browser's own menu alone

  e.preventDefault();
  chantContextMenu.innerHTML = '';
  const addItem = (label, url) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ctx-menu-item';
    b.textContent = label;
    b.addEventListener('click', () => window.open(url, '_blank'));
    chantContextMenu.appendChild(b);
  };
  if (groupId) addItem('Show in chant browser…', `/browse?open=${encodeURIComponent(groupId)}`);
  if (isLocal) addItem('Edit chant…', `/editor#${uuid.slice('local:'.length)}`);
  chantContextMenu.style.left = `${e.pageX}px`;
  chantContextMenu.style.top = `${e.pageY}px`;
  chantContextMenu.hidden = false;
});

// ── Navigation wiring ────────────────────────────────────────────────────────
$('nav-prev-day').addEventListener('click', () => { state.date = addDays(state.date, -1); loadDay(); });
$('nav-next-day').addEventListener('click', () => { state.date = addDays(state.date, 1); loadDay(); });
$('nav-prev-week').addEventListener('click', () => { state.date = addDays(state.date, -7); loadDay(); });
$('nav-next-week').addEventListener('click', () => { state.date = addDays(state.date, 7); loadDay(); });
$('nav-today').addEventListener('click', () => { state.date = new Date(); loadDay(); });
dateInput.addEventListener('change', () => {
  if (dateInput.value) {
    state.date = fromDateInputValue(dateInput.value);
    loadDay();
  }
});
jurSelect.addEventListener('change', () => {
  state.jurisdiction = jurSelect.value;
  loadDay();
});

// ── Headers: hide on scroll-down, show on scroll-up (from anywhere) ─────────
(function () {
  const scroller = $('main');
  const headers  = $('day-headers');
  const JITTER   = 6;   // px of movement ignored, so trackpad noise doesn't flicker
  let last = scroller.scrollTop;
  scroller.addEventListener('scroll', () => {
    const y = scroller.scrollTop;
    if (y <= headers.offsetHeight) {
      headers.classList.remove('headers-hidden');   // near the top: always shown
    } else if (y > last + JITTER) {
      headers.classList.add('headers-hidden');
    } else if (y < last - JITTER) {
      headers.classList.remove('headers-hidden');
    } else {
      return;   // within jitter: keep the reference point
    }
    last = y;
  }, { passive: true });
})();

// ── Init ─────────────────────────────────────────────────────────────────────
jurSelect.value = state.jurisdiction;
loadDay();

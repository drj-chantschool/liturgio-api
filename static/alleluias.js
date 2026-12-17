'use strict';

// Mode → melody class → the chants of that class. Scores are engraved only
// when their section is opened (exsurge needs a laid-out container).

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

const BOOK_NAMES = { GRADUALE: 'GR 1974', GR08: 'GR 1908' };

const plural = (n, one, many) => `${n} ${n === 1 ? one : many || one + 's'}`;

async function renderMember(member, box) {
  const score = el('div');
  box.append(score);
  const res = await fetch('/api/chant_by_uuid?uuid=' + encodeURIComponent(member.chant_uuid));
  if (!res.ok) {
    score.append(el('em', 'render-note error', `Could not load the chant (${res.status})`));
    return;
  }
  const chant = await res.json();
  renderGabc(chant.gabc_body, score, chant.verses_html, chant.gabc_header);
}

function memberBox(member) {
  const box = el('article', 'al-member');
  const title = el('h3');
  const link = el('a', null, member.incipit);
  link.href = '/?open=' + member.chant_group_id;   // Chant Browser card
  title.append(link);
  const meta = [];
  if (member.version) meta.push('score: ' + member.version);
  if (!member.is_exact) meta.push('slight variant of the group’s melody');
  box.append(title, el('div', 'al-meta', meta.join(' · ')));
  for (const b of member.books) {
    let line = BOOK_NAMES[b.book] || b.book;
    if (b.pages.length) line += ' p. ' + b.pages.join(', ');
    if (b.uses.length) line += ' — ' + b.uses.join('; ');
    box.append(el('div', 'al-meta', line));
  }
  return box;
}

function classNode(cls) {
  const node = el('details', 'al-class');
  const summary = el('summary');
  const tone = el('span', 'al-tone');
  summary.append(el('strong', null, cls.label),
    el('span', 'al-count', plural(cls.members.length, 'chant')), tone);
  const members = el('div', 'al-members');
  node.append(summary, members);
  node.addEventListener('toggle', () => {
    if (!node.open || members.childElementCount) return;
    for (const m of cls.members) {
      const box = memberBox(m);
      members.append(box);
      renderMember(m, box);
    }
  });
  return { node, draw: () => renderGabc(cls.alleluia_gabc, tone) };
}

function modeNode({ mode, classes }) {
  const node = el('details', 'al-mode');
  const chants = classes.reduce((n, c) => n + c.members.length, 0);
  node.append(el('summary', null,
    `Mode ${mode} — ${plural(classes.length, 'melody', 'melodies')}, ${plural(chants, 'chant')}`));
  const built = classes.map(classNode);
  node.append(...built.map((b) => b.node));
  let drawn = false;
  node.addEventListener('toggle', () => {
    if (!node.open || drawn) return;
    drawn = true;
    built.forEach((b) => b.draw());
  });
  return node;
}

async function load() {
  const status = document.getElementById('al-status');
  const res = await fetch('/api/alleluia_classification');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    status.textContent = data.detail || `Could not load (${res.status})`;
    return;
  }
  const classes = data.modes.flatMap((m) => m.classes);
  const chants = classes.reduce((n, c) => n + c.members.length, 0);
  status.textContent = `${plural(chants, 'chant')} in ${plural(classes.length, 'melody', 'melodies')}; `
    + `${classes.filter((c) => c.members.length > 1).length} melodies are shared by more than one chant.`;
  document.getElementById('al-tree').append(...data.modes.map(modeNode));
}

load();

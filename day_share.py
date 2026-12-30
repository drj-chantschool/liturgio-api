"""Link previews (Open Graph / Twitter cards) for the public pages.

Crawlers run no JavaScript and carry no session, so /day?date=YYYY-MM-DD gets its
<meta> tags rendered server-side, and /day/og.png draws the card image.

Both are built from what an ANONYMOUS visitor may read: the caller is forced to
anonymous before get_day runs, so access.py's row policy decides which chants
appear. Nothing is public today, so the card shows feast and date only until a
book is made public on /admin; the chant list then fills in by itself.
"""
import datetime
import functools
import html
import os
import re
from typing import Callable, List, Optional, Tuple

from PIL import Image, ImageDraw, ImageFont

import access

_DIR = os.path.dirname(os.path.abspath(__file__))
_FONTS = os.path.join(_DIR, 'fonts')
_JUR = re.compile(r'[A-Za-z0-9_-]{1,32}')
MARKER = '<!--OG-->'
# Mass parts shown on the card, in order; the first named chant of each.
_PARTS = ('in', 'gr', 'al', 'tr', 'of', 'co')
_MAX_CHANTS = 5

SITE = 'Liturgio'
TAGLINE = 'Gregorian chant, day by day'
GENERIC_DESC = 'Browse the chants of the liturgical year.'

# Theme shared with static/icons/favicon.svg and og-image.png.
_TOP, _BOT = (0x2c, 0x2a, 0x26), (0x1a, 0x18, 0x15)
_CREAM, _GOLD, _BROWN, _MUTED = (0xe8, 0xdf, 0xc8), (0xe0, 0xbd, 0x78), (0x8b, 0x5e, 0x3c), (0xa8, 0x9f, 0x8a)


# ── Where we are ─────────────────────────────────────────────────────────────
def base_url(request) -> str:
    """https://host of the request, honouring the proxy's forwarded headers."""
    h = request.headers
    proto = (h.get('x-forwarded-proto') or request.url.scheme).split(',')[0].strip()
    host = (h.get('x-forwarded-host') or h.get('host') or request.url.netloc).split(',')[0].strip()
    if proto not in ('http', 'https') or not re.fullmatch(r'[A-Za-z0-9.\-:\[\]]+', host):
        return ''
    return f'{proto}://{host}'


# ── What the day holds, as an anonymous visitor sees it ──────────────────────
def _chant_title(name: Optional[str]) -> Optional[str]:
    """'Deus in loco sancto (in. mode 5) - 1026' -> 'Deus in loco sancto'."""
    if not name:
        return None
    t = re.split(r'\s*\(', name, maxsplit=1)[0].strip(' .…')
    return t or None


def summarize(get_day: Callable, date: str, jurisdiction: str = 'US') -> Optional[dict]:
    """{'date', 'feast', 'rank', 'chants': [(label, title)]} or None if no such day."""
    try:
        dt = datetime.date.fromisoformat(date)
    except ValueError:
        return None
    if not _JUR.fullmatch(jurisdiction):
        return None
    access.set_caller(None)          # anonymous, whoever is asking: the card is public
    try:
        day = get_day(date, jurisdiction)
    except Exception:
        return None
    if not day.observances:
        return None
    obs = next((o for o in day.observances if o.role == 'celebrated'), day.observances[0])
    chants: List[Tuple[str, str]] = []
    form = obs.formularies[0] if obs.formularies else None
    parts = form.services.get('MASS', []) if form else []
    for code in _PARTS:
        p = next((p for p in parts if p.part_code == code and _chant_title(p.chant_name)), None)
        if p:
            chants.append((p.display_name, _chant_title(p.chant_name)))
    return {
        'date': dt,
        'long_date': f'{dt.strftime("%A")}, {dt.strftime("%B")} {dt.day}, {dt.year}',
        'feast': obs.title,
        'rank': obs.rank_display_name,
        'chants': chants[:_MAX_CHANTS],
    }


# ── <meta> tags ──────────────────────────────────────────────────────────────
def meta_tags(base: str, *, title: str, description: str, image: str, url: Optional[str] = None) -> str:
    e = lambda s: html.escape(s, quote=True)
    tags = [
        ('property', 'og:type', 'website'),
        ('property', 'og:site_name', SITE),
        ('property', 'og:title', title),
        ('property', 'og:description', description),
        ('property', 'og:image', image),
        ('property', 'og:image:width', '1200'),
        ('property', 'og:image:height', '630'),
        ('name', 'twitter:card', 'summary_large_image'),
        ('name', 'twitter:title', title),
        ('name', 'twitter:description', description),
        ('name', 'twitter:image', image),
        ('name', 'description', description),
    ]
    if url:
        tags.append(('property', 'og:url', url))
    return '\n'.join(f'  <meta {k}="{e(n)}" content="{e(v)}">' for k, n, v in tags) + '\n'


def generic_meta(base: str) -> str:
    return meta_tags(base, title=f'{SITE} — {TAGLINE}', description=GENERIC_DESC,
                     image=f'{base}/static/icons/og-image.png')


def day_meta(base: str, s: dict, jurisdiction: str, query: str) -> str:
    desc = ' · '.join(f'{lab}: {t}' for lab, t in s['chants']) or f'Gregorian chant for {s["long_date"]}.'
    return meta_tags(base, title=f'{s["feast"]} — {s["long_date"]}', description=desc,
                     image=f'{base}/day/og.png?{query}', url=f'{base}/day?{query}')


def render_html(filename: str, tags: str) -> str:
    with open(os.path.join(_DIR, 'static', filename), encoding='utf-8') as f:
        src = f.read()
    return src.replace(MARKER, tags.strip() + '\n', 1)


# ── The card image ───────────────────────────────────────────────────────────
def _font(italic: bool, size: int, weight: int = 400) -> ImageFont.FreeTypeFont:
    f = ImageFont.truetype(os.path.join(_FONTS, 'LibreBaskerville-Italic.ttf' if italic else 'LibreBaskerville.ttf'), size)
    try:
        f.set_variation_by_axes([weight])
    except Exception:
        pass
    return f


def _wrap(d, text: str, font, width: int) -> List[str]:
    lines, cur = [], ''
    for w in text.split():
        trial = f'{cur} {w}'.strip()
        if cur and d.textlength(trial, font=font) > width:
            lines.append(cur)
            cur = w
        else:
            cur = trial
    return lines + [cur] if cur else lines


def _fit(d, text: str, width: int, max_lines: int, sizes=(76, 66, 56, 48, 40)):
    for size in sizes:
        font = _font(False, size, 700)
        lines = _wrap(d, text, font, width)
        if len(lines) <= max_lines:
            return font, lines
    return font, lines[:max_lines]


def _clip(d, text: str, font, width: int) -> str:
    if d.textlength(text, font=font) <= width:
        return text
    while text and d.textlength(text + '…', font=font) > width:
        text = text[:-1]
    return text.rstrip() + '…'


@functools.lru_cache(maxsize=256)
def render_card(long_date: str, feast: str, rank: str, chants: Tuple[Tuple[str, str], ...]) -> bytes:
    W, H = 1200, 630
    img = Image.new('RGB', (W, H))
    d = ImageDraw.Draw(img)
    for y in range(H):
        t = y / (H - 1)
        d.line([(0, y), (W, y)], fill=tuple(round(_TOP[i] + (_BOT[i] - _TOP[i]) * t) for i in range(3)))
    M, TW = 70, 1060

    d.text((M, 46), SITE, font=_font(False, 34, 700), fill=_GOLD)
    d.text((W - M, 52), long_date, font=_font(True, 28), fill=_MUTED, anchor='ra')

    font, lines = _fit(d, feast, TW, 2 if chants else 3,
                       sizes=(56, 50, 44, 38) if chants else (76, 66, 56, 48, 40))
    y = 112
    for ln in lines:
        d.text((M, y), ln, font=font, fill=_CREAM)
        y += int(font.size * 1.22)
    if rank:
        d.text((M, y + 4), rank, font=_font(True, 32), fill=_GOLD)
        y += 52

    if chants:
        y = y + 14
        lab_f, t_f = _font(False, 27, 700), _font(True, 29)
        for label, title in chants:
            d.text((M, y + 5), label.upper(), font=_font(False, 19, 700), fill=_BROWN)
            d.text((M + 210, y - 4), _clip(d, title, t_f, TW - 210), font=t_f, fill=_CREAM)
            y += 40
    else:
        d.text((M, 470), TAGLINE, font=_font(True, 34), fill=_MUTED)

    # staff along the foot, a gold punctum stepping across it
    for sy in (562, 578, 594, 610):
        d.line([(M, sy), (W - M, sy)], fill=_BROWN, width=2)
    for x, sy in [(900, 578), (944, 562), (988, 578), (1032, 594), (1076, 578)]:
        d.rectangle([x, sy - 8, x + 18, sy + 8], fill=_GOLD)

    import io
    buf = io.BytesIO()
    img.save(buf, 'PNG', optimize=True)
    return buf.getvalue()


def card_for(s: dict) -> bytes:
    return render_card(s['long_date'], s['feast'], s['rank'] or '', tuple(s['chants']))

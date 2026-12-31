"""Row access (access.py). Pure rewriting tests, then the real app against the
local database with a stubbed policy and stubbed logins; nothing is written.

    ..\\.venv\\Scripts\\python.exe -m pytest tests -q
"""
import json
import os
import re
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import access
import app as app_module
import auth
from access import BOOK, CHANT_SOURCE, Allowed, restrict
from fastapi.testclient import TestClient
from sqlalchemy import text

GR = Allowed(frozenset({'GREGOBASE'}), frozenset({'GRADUALE'}))
NOTHING = Allowed(frozenset(), frozenset())


# ── restrict() ────────────────────────────────────────────────────────────────
def test_select_gets_a_cte_per_table():
    out = restrict('SELECT 1 FROM chants c JOIN books b', GR, 's')
    assert "`chants` AS (SELECT * FROM `s`.`chants` WHERE origin_source IN ('GREGOBASE'))" in out
    assert "`books` AS (SELECT * FROM `s`.`books` WHERE book IN ('GRADUALE'))" in out


@pytest.mark.parametrize('sql', ['WITH a AS (SELECT * FROM chants) SELECT * FROM a',
                                 'with recursive a AS (SELECT * FROM chants) SELECT * FROM a'])
def test_existing_with_is_extended(sql):
    out = restrict(sql, NOTHING, 's')
    assert 'WHERE FALSE' in out and len(re.findall('with', out, re.I)) == 1


def test_changes_keep_the_original_where_whole():
    out = restrict('UPDATE chants SET mode = 1 WHERE a = 1 OR b = 2', GR, 's')
    assert out.endswith("WHERE (a = 1 OR b = 2) AND (origin_source IN ('GREGOBASE'))")
    assert 'AND (FALSE)' in restrict('DELETE FROM books WHERE book = 1', NOTHING, 's')


@pytest.mark.parametrize('sql', [
    'SELECT * FROM liturgio.chants', 'SELECT * FROM `liturgio` . `books`',
    'SELECT * FROM v_chant_item', 'SELECT * FROM gregobase_chants_bak_20261213',
    'UPDATE chants SET mode = 1', 'TRUNCATE TABLE chants', 'TABLE chants',
    'UPDATE chants c JOIN books b SET c.mode = 1 WHERE 1',
    'INSERT INTO chant_group (canonical_name) SELECT incipit FROM chants',
    'DELETE FROM books WHERE book IN (SELECT book FROM chant_indices WHERE 1)',
])
def test_unrestrictable_statements_are_refused(sql):
    with pytest.raises(RuntimeError):
        restrict(sql, GR, 's')


def test_chant_texts_follow_their_chants_source():
    assert "origin_source IN ('GREGOBASE')" in restrict('SELECT text_decode FROM chants_texts', GR, 's')
    assert 'FALSE' in restrict('SELECT text_decode FROM chants_texts', NOTHING, 's')


def test_unprotected_statements_are_untouched():
    for sql in ('SELECT * FROM chant_group', 'SELECT * FROM gregobase_chant_sources'):
        assert restrict(sql, NOTHING, 's') == sql


def test_adding_chants_needs_the_local_source():
    sql = 'INSERT INTO chants (a) VALUES (1)'
    assert restrict(sql, Allowed(frozenset({'LOCAL'}), frozenset()), 's') == sql
    with pytest.raises(access.HTTPException) as e:
        restrict('INSERT INTO chants (a) VALUES (1)', GR, 's')
    assert e.value.status_code == 403


def test_odd_codes_are_dropped_not_quoted():
    a = Allowed(frozenset({"x') OR 1=1 -- "}), frozenset())
    assert 'WHERE FALSE' in restrict('SELECT 1 FROM chants', a, 's')


# ── Policy ────────────────────────────────────────────────────────────────────
def policy(public=(), grants=()):
    p = access.Policy(lambda: None)
    p._load = lambda: (list(public), list(grants))
    return p


def test_grants_are_per_user_and_public_is_for_all():
    p = policy([(BOOK, 'OCO')], [(5, BOOK, 'GRADUALE'), (6, BOOK, 'GR08')])
    assert p.allowed(None).books == {'OCO'}
    assert p.allowed(5).books == {'OCO', 'GRADUALE'}


def test_unassigned_is_admin_only():
    assert policy().allowed(None) == policy().allowed(5) == NOTHING


# ── The app ───────────────────────────────────────────────────────────────────
USERS = {'reader': (5, 10), 'editor': (6, 50), 'admin': (7, 90)}


@pytest.fixture
def client(monkeypatch):
    """client(who, public=..., grants=...) → a TestClient signed in as `who` (None = nobody)."""
    monkeypatch.setattr(app_module._auth, '_touch', lambda *a: None)

    def make(who=None, public=((CHANT_SOURCE, 'GREGOBASE'), (BOOK, 'GRADUALE')), grants=()):
        user = None
        if who:
            uid, level = USERS[who]
            user = {'user_id': uid, 'role_level': level, 'role_code': who, 'role_name': who,
                    'username': who, 'display_name': who}
        monkeypatch.setattr(app_module._auth, 'current_user', lambda request: user)
        monkeypatch.setattr(app_module._policy, '_load', lambda: (list(public), list(grants)))
        return TestClient(app_module.app, follow_redirects=False)
    return make


@pytest.fixture(scope='module')
def db():
    with access.unrestricted(), app_module.ro().connect() as conn:
        yield lambda sql: conn.execute(text(sql))


@pytest.fixture(scope='module')
def samples(db):
    one = lambda sql: db(sql).scalar()
    return {
        'group': one("SELECT chant_group_id FROM chants GROUP BY chant_group_id "
                     "HAVING SUM(origin_source='LOCAL') AND SUM(origin_source='GREGOBASE') LIMIT 1"),
        'local': one("SELECT chant_uuid FROM chants WHERE origin_source='LOCAL' LIMIT 1"),
        'gnm_row': one("SELECT text_id FROM lit_part_sources WHERE book='GNM1' LIMIT 1"),
        'oco_row': one("SELECT text_id FROM lit_part_sources WHERE book='OCO' LIMIT 1"),
        'gr_row': one("SELECT text_id FROM lit_part_sources WHERE book='GRADUALE' LIMIT 1"),
        'gr_page': one("SELECT printed_page_num FROM books WHERE book='GRADUALE' LIMIT 1"),
        'oco_page': one("SELECT printed_page_num FROM books WHERE book='OCO' LIMIT 1"),
        'index_row': one("SELECT row_id FROM chant_indices WHERE book='GRADUALE' LIMIT 1"),
    }


def day_sources(body):
    return [s for o in body['observances'] for f in o['formularies']
            for parts in f['services'].values() for p in parts for s in p['sources']]


@pytest.mark.parametrize('path', ['/', '/day', '/static/browse.js', '/static/day.js', '/static/auth.js',
                                  '/api/browse?limit=5', '/api/browse/facets', '/api/day/2026-12-25'])
def test_public_pages(client, path):
    assert client().get(path).status_code == 200


@pytest.mark.parametrize('path', ['/api/me', '/api/chants', '/api/lit_part_sources', '/api/stats',
                                  '/api/books/GRADUALE/15/image', '/api/admin/access',
                                  '/api/intake_queue', '/api/edit_queue'])
def test_everything_else_needs_a_login(client, path):
    assert client().get(path).status_code == 401


def test_other_pages_send_visitors_to_login(client):
    for path in ('/editor', '/admin', '/profile', '/static/admin.html'):
        r = client().get(path)
        assert r.status_code == 303 and r.headers['location'].startswith('/login')
    assert client().post('/api/local_chants', json={}).status_code == 401


def test_admin_api_is_for_admins(client):
    for who in ('reader', 'editor'):
        assert client(who).get('/api/admin/access').status_code == 403
        assert client(who).put('/api/admin/access/BOOK/OCO', json={'is_public': True}).status_code == 403
    assert client('admin').get('/api/admin/access').status_code == 200
    assert client('admin').put('/api/admin/access/BOOK/NOPE', json={}).status_code == 404
    assert not auth._token_may('GET', '/api/admin/access')


@pytest.mark.parametrize('who', [None, 'reader', 'editor'])
def test_local_chants_are_hidden(client, samples, who):
    c = client(who)
    assert c.get('/api/chant_by_uuid', params={'uuid': samples['local']}).status_code == 404
    assert client('admin').get('/api/chant_by_uuid', params={'uuid': samples['local']}).status_code == 200
    group = f"/api/browse/group/{samples['group']}"
    assert {v['src'] for v in client(who).get(group).json()['versions']} == {'gregobase'}
    assert {v['src'] for v in client('admin').get(group).json()['versions']} == {'gregobase', 'local'}
    versions = client(who).get(f"/api/chant_groups/{samples['group']}/chants").json()
    assert {v['source'] for v in versions} == {'gregobase'}
    assert not any(g['n_local'] for g in client(who).get('/api/browse?limit=500').json()['groups'])


def test_local_chants_can_be_granted(client, samples):
    c = client('reader', grants=[(5, CHANT_SOURCE, 'LOCAL')])
    assert c.get('/api/chant_by_uuid', params={'uuid': samples['local']}).status_code == 200


def test_gregobase_can_be_closed_too(client):
    assert client(public=()).get('/api/browse?match=text&q=dominus').json()['total'] == 0


@pytest.mark.parametrize('date', ['2026-12-25', '2027-01-06', '2027-03-28', '2027-08-15'])
def test_day_view_shows_only_allowed_books(client, date):
    url = f'/api/day/{date}'
    anon = client().get(url).json()
    assert {s['book'] for s in day_sources(anon)} == {'GRADUALE'}
    assert not any((s['chant_uuid'] or '').startswith('local:') for s in day_sources(anon))
    assert day_sources(client(public=()).get(url).json()) == []
    granted = client('reader', grants=[(5, BOOK, 'OCO')]).get(url).json()
    assert {s['book'] for s in day_sources(granted)} == {'GRADUALE', 'OCO'}
    admin = {s['book'] for s in day_sources(client('admin').get(url).json())}
    assert admin >= {'OCO', 'LIBER_HYMNARIUS'}


def test_missal_rows_go_by_their_authority(client):
    def books(**kw):
        rows = client('editor', **kw).get('/api/lit_part_sources?provenanced=false&limit=5').json()
        return {r['assignment_authority_code'] for r in rows}
    assert books() == set()
    assert books(public=[(BOOK, 'MISSAL')]) == {'MISSAL'}


def test_page_images_follow_the_book(client, samples):
    c = client('editor')
    r = c.get(f"/api/books/GRADUALE/{samples['gr_page']}/image")
    assert r.status_code == 200 and r.headers['cache-control'].startswith('private')
    assert c.get(f"/api/books/OCO/{samples['oco_page']}/image").status_code == 404


def test_every_get_endpoint_works_restricted(client, samples):
    """No statement the app runs is one access.py refuses or breaks."""
    fill = {'chant_id': samples['local'][6:], 'text_id': samples['gr_row'], 'slug': 'ADV-I-01',
            'group_id': samples['group'], 'key': samples['group'], 'row_id': samples['index_row'],
            'date': '2026-12-25', 'question_id': 1, 'book': 'GRADUALE',
            'printed_page_num': samples['gr_page']}
    query = {'/api/chant_by_uuid': '?uuid=gregobase:1', '/api/gregobase_letters': '?part=in',
             '/api/lit_part_sources/similar': '?q=ad te levavi animam meam',
             '/api/edit_queue': '?mine=1', '/api/gr_index_browse': '?part=in&letter=a',
             '/api/lit_epochs/{slug}/composition_data': '?part_code=in'}
    seen = 0
    for path, ops in app_module.app.openapi()['paths'].items():
        if 'get' not in ops or not path.startswith('/api/') or path.startswith(('/api/admin', '/api/alleluia')):
            continue
        url = path.format(**fill) + query.get(path, '')
        r = client('editor').get(url)
        assert r.status_code in (200, 404), (url, r.status_code, r.text[:300])
        assert 'gnm1' not in json.dumps(r.headers.get('content-type') == 'application/json'
                                        and r.json() or '').lower() or 'intake' in url, url
        seen += 1
    assert seen > 30


def test_writes_to_hidden_rows_are_refused(client, samples):
    c = client('editor')
    for row in (samples['gnm_row'], samples['oco_row']):
        assert c.patch(f'/api/lit_part_sources/{row}', json={'notes': 'x'}).status_code == 404
        assert c.patch(f'/api/lit_part_assignments/{row}', json={'notes': 'x'}).status_code == 404
        assert c.delete(f'/api/assignments/{row}').status_code == 404
    chant = {'gabc': 'x', 'status': 'draft', 'is_text_exact': True}
    assert c.put(f"/api/chants/{samples['local'][6:]}", json=chant).status_code == 404
    assert c.post('/api/local_chants', json={'gabc': '(c4) x(f)', 'chant_group_mode': 'new'}
                  ).status_code == 403
    assert c.post('/api/edit_queue', json={
        'target_table': 'lit_part_sources', 'target_pk': {'text_id': samples['gnm_row']},
        'new_values': {'notes': 'x'}}).status_code == 404

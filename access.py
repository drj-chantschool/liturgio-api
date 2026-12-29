"""Row access: who may read which chants and which books.

Every chant has a source (chants.origin_source) and every book row a book
(p_sources.source_code). Each source and book is either public or restricted to
the users and groups granted it on /admin; one nobody has assigned yet is
readable by administrators only. Tables: liturgio-tools/sql/make-access-control.sql.

Enforcement is one hook on the SQL engines, not a filter in each endpoint, so a
new query is covered without its author having to remember. MySQL has no row
security, but a CTE hides a table of the same name for the whole statement, so

    SELECT ... FROM chants c JOIN lit_part_sources lps ...

run for anyone but an administrator becomes

    WITH `chants` AS (SELECT * FROM `liturgio`.`chants` WHERE origin_source IN (...)),
         `lit_part_sources` AS (...)
    SELECT ... FROM chants c JOIN lit_part_sources lps ...

MySQL merges such CTEs into the query, so its indexes still apply. UPDATE and
DELETE get the same condition added to their WHERE. A statement on a protected
table in any other form is refused.

The caller is a context variable set by the auth middleware. With none set (a
script importing app), the caller is an anonymous visitor; see unrestricted().
"""
import contextlib
import logging
import re
import threading
import time
from contextvars import ContextVar
from typing import Callable, FrozenSet, List, NamedTuple, Optional

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import event, text
from sqlalchemy.exc import DBAPIError

ADMIN_LEVEL = 90
CHANT_SOURCE, BOOK = 'CHANT_SOURCE', 'BOOK'
_CACHE_TTL = 10     # seconds; each instance re-reads the policy tables this often

_log = logging.getLogger('liturgio.access')


def is_admin_only(kind: str, code: str) -> bool:
    """Never assignable, whatever the tables say: our own chants and the
    Graduale Novi Mundi books (GNM, GNM1, GNM-simplex and later volumes)."""
    code = code.upper()
    return code == 'LOCAL' if kind == CHANT_SOURCE else code.startswith('GNM')


# ── Who is asking ─────────────────────────────────────────────────────────────
class Caller(NamedTuple):
    user_id: Optional[int]      # None = not signed in
    is_admin: bool


ANONYMOUS = Caller(None, False)
_caller: ContextVar[Caller] = ContextVar('liturgio_caller', default=ANONYMOUS)


def set_caller(user: Optional[dict]):
    _caller.set(Caller(user['user_id'], user['role_level'] >= ADMIN_LEVEL) if user else ANONYMOUS)


@contextlib.contextmanager
def unrestricted():
    """For local scripts that call the endpoints in-process and need every row."""
    token = _caller.set(Caller(None, True))
    try:
        yield
    finally:
        _caller.reset(token)


# ── What they may read ────────────────────────────────────────────────────────
class Allowed(NamedTuple):
    sources: FrozenSet[str]
    books: FrozenSet[str]


class Policy:
    """The policy tables, cached for _CACHE_TTL seconds."""

    def __init__(self, ro: Callable):
        self._ro = ro
        self._lock = threading.Lock()
        self._rows: Optional[tuple] = None
        self._read_at = 0.0

    def invalidate(self):
        with self._lock:
            self._rows = None

    def _load(self) -> tuple:
        with self._lock:
            if self._rows is not None and time.monotonic() - self._read_at < _CACHE_TTL:
                return self._rows
        try:
            with self._ro().connect() as conn:
                public = conn.execute(text(
                    "SELECT resource_kind, resource_code FROM access_policy WHERE is_public = 1")).all()
                grants = conn.execute(text("""
                    SELECT user_id, resource_kind, resource_code FROM access_user_grant
                    UNION
                    SELECT m.user_id, g.resource_kind, g.resource_code
                    FROM access_group_grant g JOIN app_group_member m ON m.group_id = g.group_id""")).all()
        except DBAPIError as exc:
            if getattr(exc.orig, 'errno', None) != 1146:
                raise
            # Tables not created on this server yet: only administrators see anything.
            _log.error('Access-control tables are missing; run make-access-control.sql')
            public, grants = [], []
        rows = ([tuple(r) for r in public], [tuple(r) for r in grants])
        with self._lock:
            self._rows, self._read_at = rows, time.monotonic()
        return rows

    def allowed(self, user_id: Optional[int]) -> Allowed:
        public, grants = self._load()
        items = set(public)
        if user_id is not None:
            items |= {(kind, code) for uid, kind, code in grants if uid == user_id}
        items = {(k, c) for k, c in items if not is_admin_only(k, c)}
        return Allowed(frozenset(c for k, c in items if k == CHANT_SOURCE),
                       frozenset(c for k, c in items if k == BOOK))


# ── Statement rewriting ───────────────────────────────────────────────────────
_SAFE_CODE = re.compile(r'[A-Za-z0-9_.-]+')


def _in(col: str, codes) -> str:
    # Inlined, not bound: the hook runs after parameters are compiled.
    codes = sorted(c for c in codes if _SAFE_CODE.fullmatch(c))
    return f"{col} IN ({', '.join(repr(c) for c in codes)})" if codes else 'FALSE'


def _by_book(a: Allowed, schema: str) -> str:
    return _in('book', a.books)


def _by_book_or_authority(a: Allowed, schema: str) -> str:
    # Text rows not taken from a page (the Missal's) have no book; the authority stands in.
    return (f"({_in('book', a.books)} OR (book IS NULL AND "
            f"{_in('assignment_authority_code', a.books)}))")


def _gregobase(a: Allowed, schema: str) -> str:
    return 'TRUE' if 'GREGOBASE' in a.sources else 'FALSE'


# Table -> the condition a visible row meets. Everything FK'd to books (or to
# p_sources as a book), plus chants and the GregoBase copies it is built from.
_CONDITIONS = {
    'chants': lambda a, schema: _in('origin_source', a.sources),
    'gregobase_chants': _gregobase,
    'gregobase_chants_texts': _gregobase,
    'books': _by_book,
    'book_toc': _by_book,
    'chant_indices': _by_book,
    'lit_part_sources': _by_book_or_authority,
    'kyriale_mass': _by_book,
    'kyriale_mass_part': lambda a, schema: (
        f"kyriale_id IN (SELECT kyriale_id FROM `{schema}`.`kyriale_mass` WHERE {_by_book(a, schema)})"),
}
_TABLES = '|'.join(_CONDITIONS)
_MENTION = re.compile(rf'(?<![\w.:])`?({_TABLES})\b', re.I)
# Ways round the CTEs: a schema-qualified name, the view over chants, backups.
_BYPASS = re.compile(rf'\.\s*`?(?:{_TABLES})\b|\bv_chant_item\b|\b\w+_bak(?:_\w+)?\b', re.I)
_READ = re.compile(r'\s*(?:(WITH(?:\s+RECURSIVE)?)|SELECT)\b', re.I)
_CHANGE = re.compile(rf'\s*(?:UPDATE|DELETE\s+FROM)\s+({_TABLES})\s+(?:SET\b.*?\s)?WHERE\s+(.*)', re.I | re.S)
_INSERT = re.compile(rf'\s*INSERT\s+INTO\s+({_TABLES})\s*\([^()]*\)\s*VALUES\b', re.I)


def restrict(sql: str, allowed: Allowed, schema: str) -> str:
    """`sql` limited to the rows `allowed` covers. Raises if it can't be."""
    if _BYPASS.search(sql):
        raise RuntimeError('Statement reads a protected table in a way access.py cannot restrict')
    tables = {m.lower() for m in _MENTION.findall(sql)}
    if not tables:
        return sql

    m = _READ.match(sql)
    if m:
        ctes = ',\n'.join(f'`{t}` AS (SELECT * FROM `{schema}`.`{t}` WHERE {_CONDITIONS[t](allowed, schema)})'
                          for t in sorted(tables))
        if m.group(1):
            return f'{m.group(1)} {ctes},{sql[m.end():]}'
        return f'WITH {ctes}\n{sql}'

    m = _CHANGE.fullmatch(sql)
    if m and tables == {m.group(1).lower()} and len(re.findall(r'\bWHERE\b', sql, re.I)) == 1:
        return f'{sql[:m.start(2)]}({m.group(2)}) AND ({_CONDITIONS[m.group(1).lower()](allowed, schema)})'

    m = _INSERT.match(sql)
    if m and tables == {m.group(1).lower()}:
        # The app only ever inserts LOCAL chants and lit_part_sources rows; the
        # latter's endpoint reads the row back, so an invisible one rolls back.
        if m.group(1).lower() == 'lit_part_sources':
            return sql
        if m.group(1).lower() == 'chants' and 'LOCAL' in allowed.sources:
            return sql
        raise HTTPException(403, 'Only administrators can add chants')
    raise RuntimeError('Statement uses a protected table in a form access.py cannot restrict')


def install(engine, policy: Policy):
    """Apply the policy to every statement `engine` runs."""
    schema = engine.url.database

    @event.listens_for(engine, 'before_cursor_execute', retval=True)
    def _restrict(conn, cursor, statement, parameters, context, executemany):
        caller = _caller.get()
        if not caller.is_admin and (_MENTION.search(statement) or _BYPASS.search(statement)):
            statement = restrict(statement, policy.allowed(caller.user_id), schema)
        return statement, parameters


# ── Admin API (/admin) ────────────────────────────────────────────────────────
# auth.py lets only administrators reach /api/admin/, and never a bearer token.
class ResourceAccess(BaseModel):
    is_public: bool = False
    user_ids: List[int] = []
    group_ids: List[int] = []


class GroupBody(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    notes: Optional[str] = Field(None, max_length=500)
    user_ids: List[int] = []


ACCESS_DISABLED = 'Access changes are not enabled on this server yet (see DEPLOYMENT_PLAN.md)'


def _db_error(exc: DBAPIError):
    errno = getattr(exc.orig, 'errno', None)
    if errno in (1045, 1142, 1143, 1146):       # no DB user / grant / table yet
        raise HTTPException(503, ACCESS_DISABLED)
    if errno == 1062:
        raise HTTPException(409, 'There is already a group with that name')
    if errno == 1452:
        raise HTTPException(400, 'Unknown user or group; reload the page')
    raise exc


def _resources(conn) -> dict:
    """{(kind, code): {...}} for every chant source and book that has rows."""
    out = {}
    for code, n in conn.execute(text(
            "SELECT origin_source, COUNT(*) FROM chants GROUP BY origin_source ORDER BY origin_source")):
        name = {'LOCAL': 'Liturgio’s own chants', 'GREGOBASE': 'GregoBase'}.get(code, code)
        out[(CHANT_SOURCE, code)] = {'name': name, 'counts': {'chants': n}}
    counts: dict = {}
    for label, sql in (
            ('pages', "SELECT book, COUNT(*) FROM books GROUP BY book"),
            ('assignments', "SELECT COALESCE(book, assignment_authority_code) AS b, COUNT(*) "
                            "FROM lit_part_sources GROUP BY b"),
            ('index entries', "SELECT book, COUNT(*) FROM chant_indices GROUP BY book"),
            ('Kyriale Masses', "SELECT book, COUNT(*) FROM kyriale_mass GROUP BY book")):
        for code, n in conn.execute(text(sql)):
            if code is not None:
                counts.setdefault(code, {})[label] = n
    names = dict(conn.execute(text(
        "SELECT source_code, display_name FROM p_sources ORDER BY sort_order, source_code")).all())
    for code in [c for c in names if c in counts] + sorted(set(counts) - set(names)):
        out[(BOOK, code)] = {'name': names.get(code) or code, 'counts': counts[code]}
    return out


def _clean_group(body: GroupBody) -> dict:
    name = body.name.strip()
    if not name:
        raise HTTPException(422, 'Enter a group name')
    return {'name': name, 'notes': (body.notes or '').strip() or None}


def _set_members(conn, group_id: int, user_ids: List[int]):
    conn.execute(text('DELETE FROM app_group_member WHERE group_id = :g'), {'g': group_id})
    for uid in sorted(set(user_ids)):
        conn.execute(text('INSERT INTO app_group_member (group_id, user_id) VALUES (:g, :u)'),
                     {'g': group_id, 'u': uid})


def admin_router(ro: Callable, writer: Callable, policy: Policy) -> APIRouter:
    router = APIRouter(prefix='/api/admin')

    @contextlib.contextmanager
    def write():
        try:
            with writer().begin() as conn:
                yield conn
        except DBAPIError as exc:
            _db_error(exc)
        finally:
            policy.invalidate()

    @router.get('/access')
    def get_access():
        """Everything the page shows: sources and books with who may read them, users, groups."""
        try:
            with ro().connect() as conn:
                resources = _resources(conn)
                public = {(k, c) for k, c in conn.execute(text(
                    'SELECT resource_kind, resource_code FROM access_policy WHERE is_public = 1'))}
                user_grants: dict = {}
                for k, c, uid in conn.execute(text(
                        'SELECT resource_kind, resource_code, user_id FROM access_user_grant')):
                    user_grants.setdefault((k, c), []).append(uid)
                group_grants: dict = {}
                for k, c, gid in conn.execute(text(
                        'SELECT resource_kind, resource_code, group_id FROM access_group_grant')):
                    group_grants.setdefault((k, c), []).append(gid)
                members: dict = {}
                for gid, uid in conn.execute(text('SELECT group_id, user_id FROM app_group_member')):
                    members.setdefault(gid, []).append(uid)
                users = conn.execute(text("""
                    SELECT u.user_id, u.username, u.display_name, u.is_active, r.role_level,
                           r.display_name AS role_name
                    FROM app_user u JOIN p_app_role r ON r.role_code = u.role_code
                    ORDER BY COALESCE(u.display_name, u.username)""")).mappings().all()
                groups = conn.execute(text(
                    'SELECT group_id, group_name, notes FROM app_group ORDER BY group_name')).mappings().all()
        except DBAPIError as exc:
            _db_error(exc)
        return {
            'resources': [{
                'kind': k, 'code': c, 'name': r['name'], 'counts': r['counts'],
                'admin_only': is_admin_only(k, c),
                'is_public': (k, c) in public and not is_admin_only(k, c),
                'user_ids': user_grants.get((k, c), []), 'group_ids': group_grants.get((k, c), []),
            } for (k, c), r in resources.items()],
            'users': [{
                'user_id': u['user_id'], 'username': u['username'],
                'name': u['display_name'] or u['username'], 'role_name': u['role_name'],
                'is_active': bool(u['is_active']), 'is_admin': u['role_level'] >= ADMIN_LEVEL,
            } for u in users],
            'groups': [{
                'group_id': g['group_id'], 'name': g['group_name'], 'notes': g['notes'],
                'user_ids': members.get(g['group_id'], []),
            } for g in groups],
        }

    @router.put('/access/{kind}/{code}')
    def put_access(kind: str, code: str, body: ResourceAccess, request: Request):
        """Replace who may read one source or book."""
        with ro().connect() as conn:
            if (kind, code) not in _resources(conn):
                raise HTTPException(404, 'No such chant source or book')
        if is_admin_only(kind, code):
            raise HTTPException(409, f'{code} is for administrators only')
        key = {'k': kind, 'c': code}
        with write() as conn:
            conn.execute(text("""
                INSERT INTO access_policy (resource_kind, resource_code, is_public, updated_by)
                VALUES (:k, :c, :p, :by)
                ON DUPLICATE KEY UPDATE is_public = VALUES(is_public), updated_by = VALUES(updated_by)
            """), {**key, 'p': int(body.is_public), 'by': request.state.user['user_id']})
            for table, col, ids in (('access_user_grant', 'user_id', body.user_ids),
                                    ('access_group_grant', 'group_id', body.group_ids)):
                conn.execute(text(f'DELETE FROM {table} WHERE resource_kind = :k AND resource_code = :c'), key)
                for i in sorted(set(ids)):
                    conn.execute(text(f'INSERT INTO {table} (resource_kind, resource_code, {col}) '
                                      f'VALUES (:k, :c, :i)'), {**key, 'i': i})
        return {'ok': True}

    @router.post('/groups', status_code=201)
    def create_group(body: GroupBody):
        fields = _clean_group(body)
        with write() as conn:
            gid = conn.execute(text('INSERT INTO app_group (group_name, notes) VALUES (:name, :notes)'),
                               fields).lastrowid
            _set_members(conn, gid, body.user_ids)
        return {'group_id': gid}

    @router.put('/groups/{group_id}')
    def update_group(group_id: int, body: GroupBody):
        """Replace a group's name, notes and members."""
        fields = _clean_group(body)
        with write() as conn:
            if not conn.execute(text('SELECT 1 FROM app_group WHERE group_id = :g'), {'g': group_id}).first():
                raise HTTPException(404, 'Group not found')
            conn.execute(text('UPDATE app_group SET group_name = :name, notes = :notes WHERE group_id = :g'),
                         {**fields, 'g': group_id})
            _set_members(conn, group_id, body.user_ids)
        return {'ok': True}

    @router.delete('/groups/{group_id}')
    def delete_group(group_id: int):
        """Delete a group; its memberships and grants go with it."""
        with write() as conn:
            if not conn.execute(text('DELETE FROM app_group WHERE group_id = :g'), {'g': group_id}).rowcount:
                raise HTTPException(404, 'Group not found')
        return {'ok': True}

    return router

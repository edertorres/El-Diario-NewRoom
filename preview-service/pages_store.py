"""Páginas de una edición guardadas en el servidor: textos por nota (con versión y bloqueo), ajustes, fotos y estado de envío.

SQLite en modo WAL (`database/pages.db`); las fotos van a `uploads/pages/<clave>/`. Todo es síncrono y barato: cada llamada abre su
conexión, así que las rutas de FastAPI pueden ser `def` normales (se ejecutan en el pool de hilos) sin bloquearse entre sí.

Cambios por sondeo: cada escritura de nota o foto toma el siguiente número de una secuencia global (`seq`); el cliente pide
`changes(since=<último seq>)` y recibe solo lo posterior. Los bloqueos duran `LOCK_TTL` segundos y se renuevan con un latido.
"""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Dict, List, Optional

LOCK_TTL = 90          # segundos que vive un bloqueo sin latido
ACTIVE_WINDOW = 30     # una nota o foto escrita hace menos de esto cuenta como "en edición" en el planillo (además de los bloqueos)
MAX_TEXT = 400_000     # caracteres por nota
MAX_FIT = 200_000      # bytes del JSON de ajustes
MAX_IMAGE = 25 * 1024 * 1024
MAX_IMAGES_PER_PAGE = 80

_UNSET: Any = object()


class StoreError(Exception):
    """Error de dominio con el código HTTP que le corresponde."""
    status = 400

    def __init__(self, detail: str, **extra: Any):
        super().__init__(detail)
        self.detail = detail
        self.extra = extra


class BadRequest(StoreError):
    status = 422


class Forbidden(StoreError):
    status = 403


class NotFound(StoreError):
    status = 404


class Conflict(StoreError):
    """409: la versión base no es la actual. `current` trae la nota del servidor."""
    status = 409


class Locked(StoreError):
    """423: otra persona tiene la nota."""
    status = 423


class TooLarge(StoreError):
    status = 413


def norm_label(label: str) -> str:
    """Igual que `normalizeTag` del frontend: sin espacios y en mayúsculas."""
    return re.sub(r"\s+", "", (label or "").strip()).upper()


def _safe(s: str, limit: int = 80) -> str:
    out = re.sub(r"[^A-Za-z0-9._-]+", "_", s).strip("._")
    return (out or "x")[:limit]


def _now() -> float:
    return time.time()


def _avisos(r: sqlite3.Row) -> List[str]:
    """Avisos colocados por el maquetador (nombres de archivo), en el orden en que se guardaron."""
    try:
        v = json.loads(r["avisos"]) if r["avisos"] else []
    except ValueError:
        v = []
    return [x for x in v if isinstance(x, str)] if isinstance(v, list) else []


SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
INSERT OR IGNORE INTO meta (k, v) VALUES ('seq', 0);
CREATE TABLE IF NOT EXISTS pages (
    key TEXT PRIMARY KEY,
    edition_folder_id TEXT,
    page_folder_id TEXT,
    template_source TEXT,
    con_aviso INTEGER NOT NULL DEFAULT 0,
    sent_at REAL,
    sent_by TEXT,
    sent_seq INTEGER NOT NULL DEFAULT 0,
    changed_seq INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    updated_by TEXT
);
CREATE TABLE IF NOT EXISTS stories (
    page_key TEXT NOT NULL,
    label TEXT NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    fit_json TEXT,
    version INTEGER NOT NULL DEFAULT 0,
    seq INTEGER NOT NULL DEFAULT 0,
    updated_by TEXT,
    updated_by_name TEXT,
    updated_at REAL NOT NULL,
    PRIMARY KEY (page_key, label)
);
CREATE INDEX IF NOT EXISTS stories_seq ON stories (page_key, seq);
CREATE TABLE IF NOT EXISTS locks (
    page_key TEXT NOT NULL,
    label TEXT NOT NULL,
    email TEXT NOT NULL,
    name TEXT,
    expires_at REAL NOT NULL,
    PRIMARY KEY (page_key, label)
);
CREATE TABLE IF NOT EXISTS images (
    page_key TEXT NOT NULL,
    label TEXT NOT NULL,
    filename TEXT NOT NULL,
    path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    mime TEXT,
    size INTEGER NOT NULL DEFAULT 0,
    seq INTEGER NOT NULL DEFAULT 0,
    uploaded_by TEXT,
    updated_at REAL NOT NULL,
    PRIMARY KEY (page_key, label)
);
CREATE TABLE IF NOT EXISTS users (
    email TEXT PRIMARY KEY,
    name TEXT,
    picture TEXT,
    role TEXT NOT NULL DEFAULT 'redactor',
    status TEXT NOT NULL DEFAULT 'pendiente',
    sections TEXT,
    created_at REAL NOT NULL,
    approved_at REAL,
    approved_by TEXT,
    last_access REAL
);
CREATE TABLE IF NOT EXISTS user_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at REAL NOT NULL,
    actor TEXT NOT NULL,
    target TEXT NOT NULL,
    field TEXT NOT NULL,
    old TEXT,
    new TEXT
);
CREATE INDEX IF NOT EXISTS user_audit_at ON user_audit (at);
"""

# Usuarios: roles en orden (cada uno incluye los anteriores) y estados
ROLES = ("redactor", "maquetador", "admin")
STATUSES = ("pendiente", "activo", "desactivado")
SYSTEM = "sistema"
MAX_SECTIONS = 60
MAX_BULK_USERS = 200
NOT_REGISTERED = "no_registrado"  # estado que ve quien entra con Google sin que el admin lo haya dado de alta (no se guarda en la tabla)
_EMAIL_RE = re.compile(r"^[^@\s,;<>()\[\]\\\"]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,}$")


def role_rank(role: Optional[str]) -> int:
    return ROLES.index(role) + 1 if role in ROLES else 0


def roles_of(role: str, status: str) -> List[str]:
    """Roles efectivos: los del rol y los inferiores; ninguno si la cuenta no está activa."""
    return list(ROLES[:role_rank(role)]) if status == "activo" else []


def norm_sections(raw: Any) -> List[str]:
    if raw is None:
        return []
    if not isinstance(raw, (list, tuple)):
        raise BadRequest("Las secciones deben ser una lista de textos")
    out: List[str] = []
    for x in raw:
        t = re.sub(r"\s+", " ", str(x or "")).strip()[:60]
        if t and t.upper() not in {o.upper() for o in out}:
            out.append(t)
    if len(out) > MAX_SECTIONS:
        raise BadRequest(f"Máximo {MAX_SECTIONS} secciones")
    return out


class PageStore:
    def __init__(self, db_path: Path, uploads_dir: Path):
        self.db_path = Path(db_path)
        self.uploads_dir = Path(uploads_dir)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.uploads_dir.mkdir(parents=True, exist_ok=True)
        conn = self._connect()
        try:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(SCHEMA)
            # columnas añadidas después (bases ya creadas): `avisos` = nombres de archivo de los avisos que el maquetador colocó
            if "avisos" not in {r["name"] for r in conn.execute("PRAGMA table_info(pages)")}:
                conn.execute("ALTER TABLE pages ADD COLUMN avisos TEXT")
            conn.commit()
        finally:
            conn.close()

    # ── conexión ────────────────────────────────────────────────────────────
    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=15, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout=15000")
        conn.execute("PRAGMA synchronous=NORMAL")
        return conn

    @contextmanager
    def _tx(self):
        """Transacción de escritura (BEGIN IMMEDIATE: las escrituras se serializan, las lecturas no esperan por el WAL)."""
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            try:
                yield conn
            except BaseException:
                conn.execute("ROLLBACK")
                raise
            else:
                conn.execute("COMMIT")
        finally:
            conn.close()

    @contextmanager
    def _read(self):
        conn = self._connect()
        try:
            yield conn
        finally:
            conn.close()

    @staticmethod
    def _next_seq(conn: sqlite3.Connection) -> int:
        conn.execute("UPDATE meta SET v = v + 1 WHERE k = 'seq'")
        return conn.execute("SELECT v FROM meta WHERE k = 'seq'").fetchone()[0]

    @staticmethod
    def _cur_seq(conn: sqlite3.Connection) -> int:
        return conn.execute("SELECT v FROM meta WHERE k = 'seq'").fetchone()[0]

    # ── páginas ─────────────────────────────────────────────────────────────
    @staticmethod
    def _ensure_page(conn: sqlite3.Connection, key: str, user: dict) -> None:
        if not key or len(key) > 80:
            raise StoreError("Clave de página no válida")
        now = _now()
        conn.execute(
            "INSERT OR IGNORE INTO pages (key, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?)",
            (key, now, now, user.get("email")),
        )

    @staticmethod
    def _touch(conn: sqlite3.Connection, key: str, user: dict, seq: Optional[int] = None) -> None:
        """Marca la página como modificada; `seq` (si el cambio es de contenido) alimenta "cambios sin enviar"."""
        conn.execute("UPDATE pages SET updated_at = ?, updated_by = ?, changed_seq = COALESCE(?, changed_seq) WHERE key = ?",
                     (_now(), user.get("email"), seq, key))

    @staticmethod
    def _story_dict(r: sqlite3.Row) -> dict:
        fit = None
        if r["fit_json"]:
            try:
                fit = json.loads(r["fit_json"])
            except ValueError:
                fit = None
        return {
            "label": r["label"], "text": r["text"], "fit": fit, "version": r["version"], "seq": r["seq"],
            "updated_by": r["updated_by"], "updated_by_name": r["updated_by_name"], "updated_at": r["updated_at"],
        }

    @staticmethod
    def _page_meta(r: sqlite3.Row) -> dict:
        src = None
        if r["template_source"]:
            try:
                src = json.loads(r["template_source"])
            except ValueError:
                src = None
        return {
            "key": r["key"], "edition_folder_id": r["edition_folder_id"], "page_folder_id": r["page_folder_id"],
            "template_source": src, "con_aviso": bool(r["con_aviso"]), "avisos": _avisos(r), "sent_at": r["sent_at"], "sent_by": r["sent_by"],
            "created_at": r["created_at"], "updated_at": r["updated_at"], "updated_by": r["updated_by"],
        }

    @staticmethod
    def _locks(conn: sqlite3.Connection, key: str) -> List[dict]:
        now = _now()
        rows = conn.execute("SELECT label, email, name, expires_at FROM locks WHERE page_key = ? AND expires_at > ?", (key, now)).fetchall()
        return [{"label": r["label"], "email": r["email"], "name": r["name"], "expires_at": r["expires_at"]} for r in rows]

    @staticmethod
    def _images(conn: sqlite3.Connection, key: str) -> List[dict]:
        rows = conn.execute(
            "SELECT label, filename, sha256, mime, size, seq, uploaded_by FROM images WHERE page_key = ? ORDER BY label", (key,)
        ).fetchall()
        return [dict(r) for r in rows]

    def get_page(self, key: str) -> Optional[dict]:
        with self._read() as conn:
            p = conn.execute("SELECT * FROM pages WHERE key = ?", (key,)).fetchone()
            if not p:
                return None
            stories = {r["label"]: self._story_dict(r) for r in conn.execute("SELECT * FROM stories WHERE page_key = ?", (key,))}
            out = self._page_meta(p)
            out.update({"stories": stories, "locks": self._locks(conn, key), "images": self._images(conn, key), "seq": self._cur_seq(conn)})
            return out

    def put_page(self, key: str, user: dict, *, edition_folder_id: Any = _UNSET, page_folder_id: Any = _UNSET,
                 template_source: Any = _UNSET, con_aviso: Any = _UNSET, avisos: Any = _UNSET) -> dict:
        """Crea la página o actualiza sus metadatos (solo los campos enviados)."""
        with self._tx() as conn:
            self._ensure_page(conn, key, user)
            sets, vals = [], []
            for col, val in (("edition_folder_id", edition_folder_id), ("page_folder_id", page_folder_id)):
                if val is not _UNSET:
                    sets.append(f"{col} = ?")
                    vals.append(val)
            if template_source is not _UNSET:
                sets.append("template_source = ?")
                vals.append(json.dumps(template_source, ensure_ascii=False) if template_source is not None else None)
            if con_aviso is not _UNSET:
                sets.append("con_aviso = ?")
                vals.append(1 if con_aviso else 0)
            if avisos is not _UNSET:
                names = [str(x)[:200] for x in (avisos or [])][:100]
                sets.append("avisos = ?")
                vals.append(json.dumps(names, ensure_ascii=False))
            if sets:
                conn.execute(f"UPDATE pages SET {', '.join(sets)} WHERE key = ?", (*vals, key))
                self._touch(conn, key, user)
        page = self.get_page(key)
        assert page is not None
        return page

    # ── notas ───────────────────────────────────────────────────────────────
    def put_story(self, key: str, label: str, user: dict, *, base_version: int, text: Any = _UNSET, fit: Any = _UNSET) -> dict:
        """Guarda la nota. 423 si otra persona la tiene bloqueada; 409 si `base_version` no es la actual."""
        label = norm_label(label)
        if not label:
            raise StoreError("Etiqueta vacía")
        if text is not _UNSET and len(text) > MAX_TEXT:
            raise TooLarge("Texto demasiado largo")
        fit_json = _UNSET
        if fit is not _UNSET:
            fit_json = json.dumps(fit, ensure_ascii=False) if fit is not None else None
            if fit_json is not None and len(fit_json) > MAX_FIT:
                raise TooLarge("Ajustes demasiado grandes")
        with self._tx() as conn:
            lock = conn.execute("SELECT email, name FROM locks WHERE page_key = ? AND label = ? AND expires_at > ?", (key, label, _now())).fetchone()
            if lock and lock["email"] != user["email"]:
                raise Locked(f"En uso por {lock['name'] or lock['email']}", owner={"email": lock["email"], "name": lock["name"]})
            self._ensure_page(conn, key, user)
            row = conn.execute("SELECT * FROM stories WHERE page_key = ? AND label = ?", (key, label)).fetchone()
            cur_version = row["version"] if row else 0
            if base_version != cur_version:
                raise Conflict("La nota cambió en el servidor", current=self._story_dict(row) if row else None)
            new_text = row["text"] if row else ""
            new_fit = row["fit_json"] if row else None
            if text is not _UNSET:
                new_text = text
            if fit_json is not _UNSET:
                new_fit = fit_json
            if row and new_text == row["text"] and new_fit == row["fit_json"]:
                return self._story_dict(row)  # sin cambios: no sube la versión
            seq = self._next_seq(conn)
            now = _now()
            conn.execute(
                "INSERT INTO stories (page_key, label, text, fit_json, version, seq, updated_by, updated_by_name, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT (page_key, label) DO UPDATE SET text = excluded.text, fit_json = excluded.fit_json, version = excluded.version, "
                "seq = excluded.seq, updated_by = excluded.updated_by, updated_by_name = excluded.updated_by_name, updated_at = excluded.updated_at",
                (key, label, new_text, new_fit, cur_version + 1, seq, user["email"], user.get("name"), now),
            )
            self._touch(conn, key, user, seq)
            return self._story_dict(conn.execute("SELECT * FROM stories WHERE page_key = ? AND label = ?", (key, label)).fetchone())

    # ── bloqueos ────────────────────────────────────────────────────────────
    def acquire_lock(self, key: str, label: str, user: dict) -> dict:
        """Toma o renueva el bloqueo. 423 si lo tiene otra persona (y no ha vencido)."""
        label = norm_label(label)
        if not label:
            raise StoreError("Etiqueta vacía")
        with self._tx() as conn:
            self._ensure_page(conn, key, user)
            now = _now()
            lock = conn.execute("SELECT email, name FROM locks WHERE page_key = ? AND label = ? AND expires_at > ?", (key, label, now)).fetchone()
            if lock and lock["email"] != user["email"]:
                raise Locked(f"En uso por {lock['name'] or lock['email']}", owner={"email": lock["email"], "name": lock["name"]})
            exp = now + LOCK_TTL
            conn.execute(
                "INSERT INTO locks (page_key, label, email, name, expires_at) VALUES (?, ?, ?, ?, ?) "
                "ON CONFLICT (page_key, label) DO UPDATE SET email = excluded.email, name = excluded.name, expires_at = excluded.expires_at",
                (key, label, user["email"], user.get("name"), exp),
            )
            conn.execute("DELETE FROM locks WHERE expires_at <= ?", (now,))
            return {"label": label, "email": user["email"], "name": user.get("name"), "expires_at": exp}

    def release_lock(self, key: str, label: str, user: dict) -> bool:
        label = norm_label(label)
        with self._tx() as conn:
            cur = conn.execute("DELETE FROM locks WHERE page_key = ? AND label = ? AND email = ?", (key, label, user["email"]))
            return cur.rowcount > 0

    # ── cambios por sondeo ──────────────────────────────────────────────────
    def changes(self, key: str, since: int) -> dict:
        with self._read() as conn:
            seq = self._cur_seq(conn)
            p = conn.execute("SELECT sent_at, sent_by, updated_at, updated_by FROM pages WHERE key = ?", (key,)).fetchone()
            stories = [self._story_dict(r) for r in conn.execute("SELECT * FROM stories WHERE page_key = ? AND seq > ? ORDER BY seq", (key, since))]
            return {
                "seq": seq, "stories": stories, "locks": self._locks(conn, key), "images": self._images(conn, key),
                "sent_at": p["sent_at"] if p else None, "sent_by": p["sent_by"] if p else None,
                "server_time": _now(),
            }

    # ── fotos ───────────────────────────────────────────────────────────────
    def _page_dir(self, key: str) -> Path:
        return self.uploads_dir / "pages" / _safe(key.replace("|", "_"), 60)

    def put_image(self, key: str, label: str, user: dict, *, filename: str, mime: Optional[str], data: bytes) -> dict:
        label = norm_label(label)
        if not label:
            raise StoreError("Etiqueta vacía")
        if len(data) > MAX_IMAGE:
            raise TooLarge("La foto supera el límite de 25 MB")
        if not data:
            raise StoreError("Archivo vacío")
        sha = hashlib.sha256(data).hexdigest()
        d = self._page_dir(key)
        d.mkdir(parents=True, exist_ok=True)
        fname = Path(filename or "foto").name
        path = d / f"{sha[:16]}_{_safe(fname, 100)}"
        with self._tx() as conn:
            self._ensure_page(conn, key, user)
            old = conn.execute("SELECT path FROM images WHERE page_key = ? AND label = ?", (key, label)).fetchone()
            if not old:
                n = conn.execute("SELECT COUNT(*) FROM images WHERE page_key = ?", (key,)).fetchone()[0]
                if n >= MAX_IMAGES_PER_PAGE:
                    raise TooLarge("Demasiadas fotos en la página")
            if not path.exists():
                tmp = path.with_suffix(path.suffix + ".part")
                tmp.write_bytes(data)
                tmp.replace(path)
            seq = self._next_seq(conn)
            conn.execute(
                "INSERT INTO images (page_key, label, filename, path, sha256, mime, size, seq, uploaded_by, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT (page_key, label) DO UPDATE SET filename = excluded.filename, path = excluded.path, sha256 = excluded.sha256, "
                "mime = excluded.mime, size = excluded.size, seq = excluded.seq, uploaded_by = excluded.uploaded_by, updated_at = excluded.updated_at",
                (key, label, fname, str(path), sha, mime, len(data), seq, user["email"], _now()),
            )
            self._touch(conn, key, user, seq)
            if old and old["path"] != str(path):
                self._drop_file_if_unused(conn, old["path"])
            return {"label": label, "filename": fname, "sha256": sha, "mime": mime, "size": len(data), "seq": seq}

    @staticmethod
    def _drop_file_if_unused(conn: sqlite3.Connection, path: str) -> None:
        if conn.execute("SELECT 1 FROM images WHERE path = ?", (path,)).fetchone():
            return
        try:
            Path(path).unlink()
        except OSError:
            pass

    def get_image(self, key: str, label: str) -> dict:
        label = norm_label(label)
        with self._read() as conn:
            r = conn.execute("SELECT filename, path, mime, sha256 FROM images WHERE page_key = ? AND label = ?", (key, label)).fetchone()
        if not r or not Path(r["path"]).exists():
            raise NotFound("Foto no encontrada")
        return dict(r)

    def delete_image(self, key: str, label: str, user: dict) -> bool:
        label = norm_label(label)
        with self._tx() as conn:
            r = conn.execute("SELECT path FROM images WHERE page_key = ? AND label = ?", (key, label)).fetchone()
            if not r:
                return False
            conn.execute("DELETE FROM images WHERE page_key = ? AND label = ?", (key, label))
            seq = self._next_seq(conn)
            self._touch(conn, key, user, seq)
            self._drop_file_if_unused(conn, r["path"])
            return True

    # ── envío y resumen ─────────────────────────────────────────────────────
    def mark_sent(self, key: str, user: dict) -> dict:
        with self._tx() as conn:
            self._ensure_page(conn, key, user)
            now = _now()
            conn.execute("UPDATE pages SET sent_at = ?, sent_by = ?, sent_seq = ? WHERE key = ?", (now, user["email"], self._cur_seq(conn), key))
            self._touch(conn, key, user)
        page = self.get_page(key)
        assert page is not None
        return page

    def summary(self, iso: str) -> List[dict]:
        """Estado de cada página de la edición `iso` (AAAA-MM-DD) que tiene registro."""
        prefix = f"{iso}|"
        now = _now()
        out: List[dict] = []
        with self._read() as conn:
            for p in conn.execute("SELECT * FROM pages WHERE key LIKE ? ESCAPE '\\' ORDER BY key", (prefix.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%",)):
                key = p["key"]
                stories = conn.execute("SELECT COUNT(*) FROM stories WHERE page_key = ? AND TRIM(text) <> ''", (key,)).fetchone()[0]
                images = conn.execute("SELECT COUNT(*) FROM images WHERE page_key = ?", (key,)).fetchone()[0]
                locks = self._locks(conn, key)
                editors: Dict[str, str] = {l["email"]: l["name"] or l["email"] for l in locks}
                last = conn.execute(
                    "SELECT who, name, at FROM (SELECT updated_by AS who, updated_by_name AS name, updated_at AS at FROM stories WHERE page_key = ? "
                    "UNION ALL SELECT uploaded_by, uploaded_by, updated_at FROM images WHERE page_key = ?) ORDER BY at DESC LIMIT 1", (key, key)
                ).fetchone()
                if last and last["who"] and now - last["at"] < ACTIVE_WINDOW:
                    editors.setdefault(last["who"], last["name"] or last["who"])
                has_content = stories > 0 or images > 0
                out.append({
                    "key": key, "number": key.split("|", 1)[1] if "|" in key else "", "has_content": has_content,
                    "editing": sorted(editors.values()), "sent_at": p["sent_at"], "sent_by": p["sent_by"],
                    "unsent": has_content and (p["sent_at"] is None or p["changed_seq"] > p["sent_seq"]),
                    "con_aviso": bool(p["con_aviso"]), "avisos": _avisos(p), "updated_at": p["updated_at"], "updated_by": p["updated_by"],
                    "template_source": json.loads(p["template_source"]).get("kind") if p["template_source"] else None,
                })
        return out


    # ── usuarios ────────────────────────────────────────────────────────────
    @staticmethod
    def _user_dict(r: sqlite3.Row) -> dict:
        try:
            sections = json.loads(r["sections"]) if r["sections"] else []
        except ValueError:
            sections = []
        return {
            "email": r["email"], "name": r["name"] or r["email"].split("@")[0], "picture": r["picture"], "role": r["role"], "status": r["status"],
            "roles": roles_of(r["role"], r["status"]), "sections": sections if isinstance(sections, list) else [],
            "created_at": r["created_at"], "approved_at": r["approved_at"], "approved_by": r["approved_by"], "last_access": r["last_access"],
        }

    @staticmethod
    def _audit(conn: sqlite3.Connection, actor: str, target: str, field: str, old: Any, new: Any, at: float) -> None:
        conn.execute("INSERT INTO user_audit (at, actor, target, field, old, new) VALUES (?,?,?,?,?,?)",
                     (at, actor, target, field, None if old is None else str(old), None if new is None else str(new)))

    def sign_in(self, email: str, name: str, picture: Optional[str], *, trusted_domains: List[str] = (), admin_emails: List[str] = (),
                import_emails: List[str] = (), import_maquetadores: List[str] = (), touch_after: float = 60.0) -> dict:
        """Devuelve el usuario con su rol y estado actuales; da de alta solo a los correos de confianza.

        - Con la tabla vacía (una sola vez) se importan las listas antiguas: `import_emails` activos redactores y `import_maquetadores` activos maquetadores.
        - `admin_emails`: activo y admin, también si ya existía. Dominio de confianza: activo y redactor.
        - Cualquier otro correo que no esté en la tabla NO se crea: devuelve estado `no_registrado` con los correos de los admins activos
          (`admins`) para que sepa a quién pedir el alta. Los `pendiente` que ya existían se conservan.
        El último acceso se escribe como mucho una vez por `touch_after` segundos (la lectura de cada petición no escribe).
        """
        email = email.strip().lower()
        now = _now()
        domain = email.rsplit("@", 1)[-1]
        trusted = domain in [d.strip().lower().lstrip("@") for d in trusted_domains]
        is_admin = email in [a.strip().lower() for a in admin_emails]
        # camino rápido, sin transacción de escritura: usuario conocido, sin cambios que hacer y accedió hace poco
        with self._read() as conn:
            r = conn.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
            flag = conn.execute("SELECT v FROM meta WHERE k = 'users_imported'").fetchone()
        if r is None and flag is not None and not trusted and not is_admin:
            return self._not_registered(email, name, picture)
        if (r is not None and flag is not None and not (is_admin and (r["role"] != "admin" or r["status"] != "activo"))
                and r["name"] == name and r["picture"] == picture and r["last_access"] is not None and now - r["last_access"] < touch_after):
            return self._user_dict(r)
        with self._tx() as conn:
            if conn.execute("SELECT v FROM meta WHERE k = 'users_imported'").fetchone() is None:
                conn.execute("INSERT INTO meta (k, v) VALUES ('users_imported', 1)")
                if conn.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 0:
                    for lst, role in ((import_emails, "redactor"), (import_maquetadores, "maquetador")):
                        for e in lst:
                            e = e.strip().lower()
                            if not e or "@" not in e:
                                continue
                            conn.execute(
                                "INSERT INTO users (email, name, role, status, created_at, approved_at, approved_by) VALUES (?,?,?,?,?,?,?) "
                                "ON CONFLICT(email) DO UPDATE SET role = excluded.role", (e, None, role, "activo", now, now, SYSTEM))
                            self._audit(conn, SYSTEM, e, "importación", None, f"activo/{role}", now)
            r = conn.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
            if r is None and not (trusted or is_admin):
                pass  # no registrado: no se crea (la respuesta se arma al salir)
            elif r is None:
                role, status = ("admin", "activo") if is_admin else ("redactor", "activo")
                conn.execute("INSERT INTO users (email, name, picture, role, status, created_at, approved_at, approved_by, last_access) VALUES (?,?,?,?,?,?,?,?,?)",
                             (email, name, picture, role, status, now, now, SYSTEM, now))
                self._audit(conn, SYSTEM, email, "alta", None, f"{status}/{role}", now)
            else:
                role, status = r["role"], r["status"]
                if is_admin and (role != "admin" or status != "activo"):
                    if role != "admin":
                        self._audit(conn, SYSTEM, email, "rol", role, "admin", now)
                    if status != "activo":
                        self._audit(conn, SYSTEM, email, "estado", status, "activo", now)
                    role, status = "admin", "activo"
                    conn.execute("UPDATE users SET role = ?, status = ?, approved_at = ?, approved_by = ? WHERE email = ?", (role, status, now, SYSTEM, email))
                conn.execute("UPDATE users SET name = ?, picture = ?, last_access = ? WHERE email = ?", (name, picture, now, email))
            row = conn.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
        return self._user_dict(row) if row is not None else self._not_registered(email, name, picture)

    def _not_registered(self, email: str, name: str, picture: Optional[str]) -> dict:
        with self._read() as conn:
            admins = [r["email"] for r in conn.execute(
                "SELECT email FROM users WHERE role = 'admin' AND status = 'activo' ORDER BY email").fetchall()]
        return {"email": email, "name": name, "picture": picture, "role": "redactor", "status": NOT_REGISTERED, "roles": [], "sections": [],
                "created_at": None, "approved_at": None, "approved_by": None, "last_access": None, "admins": admins}

    def get_user(self, email: str) -> Optional[dict]:
        with self._read() as conn:
            r = conn.execute("SELECT * FROM users WHERE email = ?", (email.strip().lower(),)).fetchone()
        return self._user_dict(r) if r else None

    def list_users(self, status: Optional[str] = None) -> List[dict]:
        if status is not None and status not in STATUSES:
            raise BadRequest(f"Estado no válido: {status}")
        with self._read() as conn:
            rows = conn.execute("SELECT * FROM users" + (" WHERE status = ?" if status else "") + " ORDER BY COALESCE(name, email) COLLATE NOCASE, email",
                                (status,) if status else ()).fetchall()
        return [self._user_dict(r) for r in rows]

    def update_user(self, actor: str, email: str, *, role: Any = _UNSET, status: Any = _UNSET, sections: Any = _UNSET) -> dict:
        """Cambia rol, estado o secciones de un usuario y anota cada cambio en `user_audit`.

        Un admin no puede quitarse a sí mismo el rol ni desactivarse, y nunca puede quedar la app sin un admin activo."""
        email, actor = email.strip().lower(), actor.strip().lower()
        if role is not _UNSET and role not in ROLES:
            raise BadRequest(f"Rol no válido: {role}")
        if status is not _UNSET and status not in STATUSES:
            raise BadRequest(f"Estado no válido: {status}")
        new_sections = norm_sections(sections) if sections is not _UNSET else _UNSET
        now = _now()
        with self._tx() as conn:
            r = conn.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
            if r is None:
                raise NotFound("Ese usuario no existe")
            new_role = r["role"] if role is _UNSET else role
            new_status = r["status"] if status is _UNSET else status
            if email == actor and (role_rank(new_role) < role_rank("admin") or new_status != "activo") and r["role"] == "admin" and r["status"] == "activo":
                raise Forbidden("No puedes quitarte el rol de administrador ni desactivarte a ti mismo", code="self_lockout")
            if r["role"] == "admin" and r["status"] == "activo" and (new_role != "admin" or new_status != "activo"):
                others = conn.execute("SELECT COUNT(*) FROM users WHERE role = 'admin' AND status = 'activo' AND email <> ?", (email,)).fetchone()[0]
                if others == 0:
                    raise Conflict("Debe quedar al menos un administrador activo", code="last_admin")
            if new_role != r["role"]:
                conn.execute("UPDATE users SET role = ? WHERE email = ?", (new_role, email))
                self._audit(conn, actor, email, "rol", r["role"], new_role, now)
            if new_status != r["status"]:
                conn.execute("UPDATE users SET status = ? WHERE email = ?", (new_status, email))
                if new_status == "activo":
                    conn.execute("UPDATE users SET approved_at = ?, approved_by = ? WHERE email = ?", (now, actor, email))
                self._audit(conn, actor, email, "estado", r["status"], new_status, now)
            if new_sections is not _UNSET:
                old = self._user_dict(r)["sections"]
                if new_sections != old:
                    conn.execute("UPDATE users SET sections = ? WHERE email = ?", (json.dumps(new_sections, ensure_ascii=False) if new_sections else None, email))
                    self._audit(conn, actor, email, "secciones", ", ".join(old), ", ".join(new_sections), now)
            row = conn.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
        return self._user_dict(row)

    @staticmethod
    def parse_emails(raw: Any) -> List[str]:
        """Separa por saltos de línea, comas, punto y coma o espacios; conserva el orden y no filtra nada (la validación va aparte)."""
        items = [raw] if isinstance(raw, str) else list(raw or [])
        return [p.strip().lower() for it in items for p in re.split(r"[\s,;]+", str(it)) if p.strip()]

    def add_users(self, actor: str, emails: Any, role: str = "redactor", sections: Any = None) -> dict:
        """Alta de varios usuarios por el admin: `activo`, con el rol y las secciones dadas y sin `last_access` (aún no han entrado).

        Devuelve `{"created": [...], "existing": [...], "invalid": [...]}`; los duplicados de la entrada se descartan y los que ya existen no se tocan."""
        actor = actor.strip().lower()
        if role not in ROLES:
            raise BadRequest(f"Rol no válido: {role}")
        secs = norm_sections(sections) if sections else []
        parsed = list(dict.fromkeys(self.parse_emails(emails)))
        if not parsed:
            raise BadRequest("Indica al menos un correo")
        if len(parsed) > MAX_BULK_USERS:
            raise BadRequest(f"Máximo {MAX_BULK_USERS} correos por vez")
        invalid = [e for e in parsed if not _EMAIL_RE.match(e)]
        now = _now()
        created: List[dict] = []
        existing: List[str] = []
        with self._tx() as conn:
            for e in parsed:
                if e in invalid:
                    continue
                if conn.execute("SELECT 1 FROM users WHERE email = ?", (e,)).fetchone():
                    existing.append(e)
                    continue
                conn.execute("INSERT INTO users (email, name, role, status, sections, created_at, approved_at, approved_by) VALUES (?,?,?,?,?,?,?,?)",
                             (e, None, role, "activo", json.dumps(secs, ensure_ascii=False) if secs else None, now, now, actor))
                self._audit(conn, actor, e, "alta", None, f"activo/{role}", now)
                if secs:
                    self._audit(conn, actor, e, "secciones", None, ", ".join(secs), now)
                created.append(self._user_dict(conn.execute("SELECT * FROM users WHERE email = ?", (e,)).fetchone()))
        return {"created": created, "existing": existing, "invalid": invalid}

    def delete_user(self, actor: str, email: str) -> None:
        """Quita a alguien que nunca ha entrado (corregir un correo mal escrito). A quien ya entró se le desactiva, no se le borra."""
        email, actor = email.strip().lower(), actor.strip().lower()
        now = _now()
        with self._tx() as conn:
            r = conn.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
            if r is None:
                raise NotFound("Ese usuario no existe")
            if r["last_access"] is not None:
                raise Conflict("Ese usuario ya entró en la app: desactívalo en lugar de quitarlo", code="has_entered")
            if r["role"] == "admin" and r["status"] == "activo":
                if conn.execute("SELECT COUNT(*) FROM users WHERE role = 'admin' AND status = 'activo' AND email <> ?", (email,)).fetchone()[0] == 0:
                    raise Conflict("Debe quedar al menos un administrador activo", code="last_admin")
            conn.execute("DELETE FROM users WHERE email = ?", (email,))
            self._audit(conn, actor, email, "baja", f"{r['status']}/{r['role']}", None, now)

    def user_audit(self, limit: int = 200, target: Optional[str] = None) -> List[dict]:
        with self._read() as conn:
            rows = conn.execute("SELECT * FROM user_audit" + (" WHERE target = ?" if target else "") + " ORDER BY id DESC LIMIT ?",
                                ((target.strip().lower(), limit) if target else (limit,))).fetchall()
        return [{"id": r["id"], "at": r["at"], "actor": r["actor"], "target": r["target"], "field": r["field"], "old": r["old"], "new": r["new"]} for r in rows]

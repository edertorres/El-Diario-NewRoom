import json
import os
import re
import tempfile
import shutil
import logging
import time
import uuid
import sqlite3
import csv
import io
import asyncio
import threading
from pathlib import Path
from typing import Dict, List, Optional

from fastapi import Depends, FastAPI, File, Header, UploadFile, HTTPException, Form, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel

import httpx
import designcraft_engine
import copyfit
import layout_ops
import pages_store

# Configurar logging
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)
logger = logging.getLogger("preview-service")

app = FastAPI(title="IDML Preview Service (DesignCraft)", version="1.0.0")

ALLOWED_ORIGINS = [
    "http://localhost:5173",
    "http://localhost:4173",
    "https://redaccion.rreditores.com",
    "https://newsroom.rreditores.com",
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Convert-Warnings", "X-Layout-Ads"],
)

# ── Google OAuth (el client secret vive solo en el backend) ─────────────────
GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"


class GoogleTokenRequest(BaseModel):
    code: str
    redirect_uri: str


class GoogleRefreshRequest(BaseModel):
    refresh_token: str


async def _google_token_request(payload: dict) -> dict:
    client_id = os.environ.get("GOOGLE_DRIVE_CLIENT_ID") or os.environ.get("VITE_GOOGLE_DRIVE_CLIENT_ID", "")
    client_secret = os.environ.get("GOOGLE_DRIVE_CLIENT_SECRET", "")
    if not client_id or not client_secret:
        raise HTTPException(status_code=500, detail="GOOGLE_DRIVE_CLIENT_ID/GOOGLE_DRIVE_CLIENT_SECRET no configurados en el backend")
    async with httpx.AsyncClient(timeout=15) as client:
        resp = await client.post(
            GOOGLE_TOKEN_URL,
            data={**payload, "client_id": client_id, "client_secret": client_secret},
        )
    try:
        data = resp.json()
    except ValueError:
        data = {"error": "invalid_response"}
    if resp.status_code != 200:
        # Solo se reenvía el error de Google; nunca el secret
        raise HTTPException(
            status_code=resp.status_code if resp.status_code < 500 else 502,
            detail=data.get("error_description") or data.get("error") or "Token request failed",
        )
    return data


@app.post("/auth/google/token")
async def google_exchange_code(req: GoogleTokenRequest):
    """Intercambia el authorization code por tokens usando el client secret del servidor."""
    if req.redirect_uri not in ALLOWED_ORIGINS:
        raise HTTPException(status_code=400, detail="redirect_uri no permitido")
    return await _google_token_request({
        "code": req.code,
        "redirect_uri": req.redirect_uri,
        "grant_type": "authorization_code",
    })


@app.post("/auth/google/refresh")
async def google_refresh_token(req: GoogleRefreshRequest):
    """Renueva el access token usando el client secret del servidor."""
    return await _google_token_request({
        "refresh_token": req.refresh_token,
        "grant_type": "refresh_token",
    })


BASE_DIR = Path(__file__).parent
TEMP_BASE = BASE_DIR / "temp"
TEMP_BASE.mkdir(parents=True, exist_ok=True)

JOB_TTL = 600  # segundos que viven los assets de un job
MAX_CONCURRENT_JOBS = 4
_analyze_sem = asyncio.Semaphore(MAX_CONCURRENT_JOBS)
_jobs_lock = threading.Lock()
_jobs: dict = {}

# ── Base de Datos SQLite para Logs ───────────────────────────────────────────
DB_PATH = BASE_DIR / "database" / "logs.db"
DB_PATH.parent.mkdir(parents=True, exist_ok=True)

def init_db():
    conn = sqlite3.connect(DB_PATH)
    cursor = conn.cursor()
    cursor.execute('''
        CREATE TABLE IF NOT EXISTS logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp TEXT NOT NULL,
            user_email TEXT,
            category TEXT,
            template TEXT,
            destination TEXT
        )
    ''')
    conn.commit()
    conn.close()
    logger.info(f"Base de datos inicializada en {DB_PATH}")

init_db()

class LogEntry(BaseModel):
    timestamp: Optional[str] = None
    user_email: str
    category: str
    template: str
    destination: str



# ── Páginas de la edición en el servidor (persistencia y colaboración) ───────
# Autenticación: el frontend manda el access token de Google; se valida contra userinfo (caché de 5 min por token; solo la identidad).
# Permisos: tabla `users` (el admin da de alta las cuentas con POST /users; solo se crean solas las de ADMIN_EMAILS y ALLOWED_EMAIL_DOMAINS; ver `PageStore.sign_in`). Rol y estado se leen de la base en cada petición,
# así que un cambio del admin vale al instante y no hay caché de rol que invalidar.
# Variables: ALLOWED_EMAIL_DOMAINS = dominios de confianza (entran activos como redactores); ADMIN_EMAILS = admins de arranque (basta con esta);
# ALLOWED_EMAILS y MAQUETADOR_EMAILS = solo importación inicial (una vez, con la tabla de usuarios vacía).
# GOOGLE_USERINFO_URL solo se cambia en pruebas (apuntar a un userinfo simulado).
USERINFO_URL = os.environ.get("GOOGLE_USERINFO_URL", "https://www.googleapis.com/oauth2/v3/userinfo")
TOKEN_CACHE_TTL = 300
_token_cache: Dict[str, tuple] = {}
_token_lock = threading.Lock()


def _csv_env(name: str) -> List[str]:
    return [x.strip().lower() for x in os.environ.get(name, "").split(",") if x.strip()]


async def _google_identity(authorization: Optional[str]) -> dict:
    token = ""
    if authorization and authorization.lower().startswith("bearer "):
        token = authorization[7:].strip()
    if not token:
        raise HTTPException(status_code=401, detail="Falta el token de Google")
    now = time.time()
    with _token_lock:
        hit = _token_cache.get(token)
        if hit and hit[1] > now:
            return hit[0]
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.get(USERINFO_URL, headers={"Authorization": f"Bearer {token}"})
    except httpx.HTTPError:
        raise HTTPException(status_code=503, detail="No se pudo validar la sesión con Google")
    if resp.status_code in (400, 401, 403):
        raise HTTPException(status_code=401, detail="Sesión de Google no válida o vencida")
    if resp.status_code != 200:
        raise HTTPException(status_code=503, detail="No se pudo validar la sesión con Google")
    try:
        info = resp.json()
    except ValueError:
        raise HTTPException(status_code=503, detail="Respuesta no válida de Google")
    email = str(info.get("email") or "").strip().lower()
    if not email or info.get("email_verified") is False:
        raise HTTPException(status_code=401, detail="La cuenta de Google no tiene un correo verificado")
    picture = info.get("picture")
    ident = {"email": email, "name": str(info.get("name") or email.split("@")[0]), "picture": picture if isinstance(picture, str) else None}
    with _token_lock:
        if len(_token_cache) > 500:
            for k in [k for k, v in _token_cache.items() if v[1] <= now]:
                _token_cache.pop(k, None)
        _token_cache[token] = (ident, now + TOKEN_CACHE_TTL)
    return ident


async def _session_user(authorization: Optional[str]) -> dict:
    ident = await _google_identity(authorization)
    return await asyncio.to_thread(
        PAGES.sign_in,
        ident["email"], ident["name"], ident["picture"],
        trusted_domains=_csv_env("ALLOWED_EMAIL_DOMAINS"), admin_emails=_csv_env("ADMIN_EMAILS"),
        import_emails=_csv_env("ALLOWED_EMAILS"), import_maquetadores=_csv_env("MAQUETADOR_EMAILS"),
    )


async def session_user(authorization: Optional[str] = Header(default=None)) -> dict:
    """Cualquier token válido; da de alta al usuario la primera vez. Devuelve su fila (rol y estado actuales) sin exigir que esté activo."""
    return await _session_user(authorization)


async def current_user(authorization: Optional[str] = Header(default=None)) -> dict:
    """Usuario activo: pendientes y desactivados reciben 403 con `code` (`account_pending` / `account_disabled`)."""
    user = await _session_user(authorization)
    if user["status"] == pages_store.NOT_REGISTERED:
        raise HTTPException(status_code=403, detail={"code": "account_not_registered", "message": "Tu cuenta no está dada de alta: pide al administrador que te añada"})
    if user["status"] == "pendiente":
        raise HTTPException(status_code=403, detail={"code": "account_pending", "message": "Tu acceso está pendiente de aprobación"})
    if user["status"] != "activo":
        raise HTTPException(status_code=403, detail={"code": "account_disabled", "message": "Tu acceso está desactivado"})
    return user


def _need_role(user: dict, role: str, msg: str) -> dict:
    if pages_store.role_rank(user["role"]) < pages_store.role_rank(role):
        raise HTTPException(status_code=403, detail={"code": "role_required", "message": msg})
    return user


def is_maquetador(user: dict) -> bool:
    return pages_store.role_rank(user["role"]) >= pages_store.role_rank("maquetador")


async def maquetador_user(user: dict = Depends(current_user)) -> dict:
    return _need_role(user, "maquetador", "Solo un maquetador puede usar el modo maquetador")


async def admin_user(user: dict = Depends(current_user)) -> dict:
    return _need_role(user, "admin", "Solo un administrador puede gestionar usuarios")


def _public_user(u: dict) -> dict:
    out = {k: u[k] for k in ("email", "name", "picture", "role", "status", "roles", "sections")}
    if "admins" in u:
        out["admins"] = u["admins"]  # solo en `no_registrado`: correos de contacto de los admins activos, nada más
    return out


@app.get("/me")
def me(user: dict = Depends(session_user)):
    """Siempre responde (también a pendientes, desactivados y no registrados) para que el frontend muestre su pantalla de espera."""
    return _public_user(user)


PAGES = pages_store.PageStore(BASE_DIR / "database" / "pages.db", BASE_DIR / "uploads")


def _raise(e: pages_store.StoreError):
    raise HTTPException(status_code=e.status, detail={"message": e.detail, **e.extra})


class PagePut(BaseModel):
    edition_folder_id: Optional[str] = None
    page_folder_id: Optional[str] = None
    template_source: Optional[dict] = None
    con_aviso: Optional[bool] = None
    avisos: Optional[List[str]] = None


class StoryPut(BaseModel):
    base_version: int = 0
    text: Optional[str] = None
    fit: Optional[dict] = None


@app.get("/pages/{key}")
def get_page(key: str, user: dict = Depends(current_user)):
    page = PAGES.get_page(key)
    me = {"me": user["email"], "me_name": user["name"]}  # quién es el servidor: el frontend distingue así sus bloqueos de los ajenos
    return {"exists": False, "key": key, "stories": {}, "locks": [], "images": [], "seq": 0, **me} if page is None else {"exists": True, **page, **me}


@app.put("/pages/{key}")
def put_page(key: str, body: PagePut, user: dict = Depends(current_user)):
    sent = body.model_fields_set
    kw = {f: getattr(body, f) for f in ("edition_folder_id", "page_folder_id", "template_source", "con_aviso", "avisos") if f in sent}
    if "avisos" in kw and not is_maquetador(user):
        raise HTTPException(status_code=403, detail="Solo un maquetador puede registrar los avisos de la página")
    try:
        return {"exists": True, **PAGES.put_page(key, user, **kw)}
    except pages_store.StoreError as e:
        _raise(e)


@app.put("/pages/{key}/stories/{label}")
def put_story(key: str, label: str, body: StoryPut, user: dict = Depends(current_user)):
    sent = body.model_fields_set
    kw = {}
    if "text" in sent and body.text is not None:
        kw["text"] = body.text
    if "fit" in sent:
        kw["fit"] = body.fit
    try:
        return PAGES.put_story(key, label, user, base_version=body.base_version, **kw)
    except pages_store.StoreError as e:
        _raise(e)


@app.post("/pages/{key}/locks/{label}")
def take_lock(key: str, label: str, user: dict = Depends(current_user)):
    try:
        return PAGES.acquire_lock(key, label, user)
    except pages_store.StoreError as e:
        _raise(e)


@app.delete("/pages/{key}/locks/{label}")
def drop_lock(key: str, label: str, user: dict = Depends(current_user)):
    return {"released": PAGES.release_lock(key, label, user)}


@app.get("/pages/{key}/changes")
def page_changes(key: str, since: int = Query(0, ge=0), user: dict = Depends(current_user)):
    return {**PAGES.changes(key, since), "me": user["email"]}


@app.post("/pages/{key}/images/{label}")
async def upload_page_image(key: str, label: str, file: UploadFile = File(...), user: dict = Depends(current_user)):
    data = await file.read(pages_store.MAX_IMAGE + 1)
    try:
        return PAGES.put_image(key, label, user, filename=file.filename or "foto", mime=file.content_type, data=data)
    except pages_store.StoreError as e:
        _raise(e)


@app.get("/pages/{key}/images/{label}")
def download_page_image(key: str, label: str, user: dict = Depends(current_user)):
    try:
        img = PAGES.get_image(key, label)
    except pages_store.StoreError as e:
        _raise(e)
    return FileResponse(img["path"], media_type=img["mime"] or "application/octet-stream", filename=img["filename"],
                        headers={"ETag": img["sha256"], "Cache-Control": "private, max-age=3600"})


@app.delete("/pages/{key}/images/{label}")
def delete_page_image(key: str, label: str, user: dict = Depends(current_user)):
    return {"deleted": PAGES.delete_image(key, label, user)}


@app.post("/pages/{key}/sent")
def page_sent(key: str, user: dict = Depends(current_user)):
    return {"exists": True, **PAGES.mark_sent(key, user)}


@app.get("/editions/{iso}/summary")
def edition_summary(iso: str, user: dict = Depends(current_user)):
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", iso):
        raise HTTPException(status_code=400, detail="Fecha no válida (AAAA-MM-DD)")
    return {"iso": iso, "pages": PAGES.summary(iso), "server_time": time.time()}


# ── Administración de usuarios (solo admin) ──────────────────────────────────

class UserPatch(BaseModel):
    role: Optional[str] = None
    status: Optional[str] = None
    sections: Optional[List[str]] = None


@app.get("/users")
def list_users(status: Optional[str] = Query(None), user: dict = Depends(admin_user)):
    try:
        return {"users": PAGES.list_users(status), "pending": len(PAGES.list_users("pendiente"))}
    except pages_store.StoreError as e:
        _raise(e)


@app.get("/users/audit")
def users_audit(limit: int = Query(200, ge=1, le=1000), email: Optional[str] = Query(None), user: dict = Depends(admin_user)):
    return {"audit": PAGES.user_audit(limit, email)}


class UsersAdd(BaseModel):
    emails: List[str]
    role: str = "redactor"
    sections: Optional[List[str]] = None


@app.post("/users")
def add_users(body: UsersAdd, user: dict = Depends(admin_user)):
    try:
        return PAGES.add_users(user["email"], body.emails, body.role, body.sections)
    except pages_store.StoreError as e:
        _raise(e)


@app.delete("/users/{email}")
def delete_user(email: str, user: dict = Depends(admin_user)):
    try:
        PAGES.delete_user(user["email"], email)
    except pages_store.StoreError as e:
        _raise(e)
    return {"deleted": email.strip().lower()}


@app.patch("/users/{email}")
def patch_user(email: str, body: UserPatch, user: dict = Depends(admin_user)):
    sent = body.model_fields_set
    kw = {f: getattr(body, f) for f in ("role", "status", "sections") if f in sent and (f == "sections" or getattr(body, f) is not None)}
    try:
        return PAGES.update_user(user["email"], email, **kw)
    except pages_store.StoreError as e:
        _raise(e)


# ── Jobs de análisis (limpieza de assets) ────────────────────────────────────

def _cleanup_stale_jobs():
    """Borra los jobs con más de 10 minutos para no llenar el disco."""
    while True:
        time.sleep(300)
        now = time.time()
        with _jobs_lock:
            stale = [jid for jid, job in _jobs.items() if now - job["created_at"] > JOB_TTL]
            for jid in stale:
                job = _jobs.pop(jid)
                _layout_locks.pop(jid, None)
                shutil.rmtree(job["tmp_dir"], ignore_errors=True)

threading.Thread(target=_cleanup_stale_jobs, daemon=True).start()


def _safe_filename(name: str) -> str:
    """Solo el nombre base (sin directorios); se conserva tal cual para reenlazar por nombre."""
    base = os.path.basename((name or "").replace("\\", "/"))
    return base if base not in ("", ".", "..") else "file"


# Claves del estado del motor que dependen solo del IDML original (no de textos ni de fotos)
_STATE_KEYS = ("inspect", "links", "idml_info", "got0", "mapping", "map_warnings")


class RenderOpts(BaseModel):
    """Opciones de render comunes a /analyze y /preview-texts (por defecto: todo, como antes)."""
    pdf: bool = True
    marks: bool = True
    pages: Optional[List[int]] = None
    scale: Optional[float] = None
    fmt: str = "png"


def _parse_render_opts(pdf: bool, marks: bool, pages: Optional[str], scale: Optional[float], fmt: str) -> RenderOpts:
    if fmt not in ("png", "webp"):
        raise HTTPException(status_code=422, detail="format debe ser 'png' o 'webp'")
    plist: Optional[List[int]] = None
    if pages is not None and pages.strip():
        try:
            plist = [int(x) for x in pages.split(",") if x.strip() != ""]
        except ValueError:
            raise HTTPException(status_code=422, detail="pages debe ser una lista de enteros separados por comas")
        if not plist or any(i < 0 for i in plist):
            raise HTTPException(status_code=422, detail="pages debe contener índices de página >= 0")
    if scale is not None and not 0.5 <= scale <= 3:
        raise HTTPException(status_code=422, detail="scale debe estar entre 0.5 y 3")
    return RenderOpts(pdf=pdf, marks=marks, pages=plist, scale=scale, fmt=fmt)


_PAGE_FILE = re.compile(r"page-(\d+)(-clean)?\.(png|webp)")


def _inherit_pages(base_dir: Path, tmp_dir: Path, pages: List[dict]) -> None:
    """Las páginas que este análisis no renderizó heredan (enlace duro) la última imagen del job base, para que el
    cliente pueda seguir mostrándola (desactualizada) sin depender de que el job anterior no expire."""
    wanted = {f"{p['index'] + 1:03d}": p for p in pages if not p.get("rendered", True)}
    if not wanted:
        return
    for f in base_dir.iterdir():
        m = _PAGE_FILE.fullmatch(f.name)
        p = wanted.get(m.group(1)) if m else None
        if not p or (tmp_dir / f.name).exists():
            continue
        _link_or_copy(f, tmp_dir / f.name)
        p["pngClean" if m.group(2) else "png"] = f.name


def _run_analyze(job_id: str, tmp_dir: Path, idml_path: Path, image_paths: List[Path],
                 mode: str, fill_threshold: float, texts: Optional[dict] = None,
                 opts: Optional[RenderOpts] = None, state: Optional[dict] = None,
                 inherit_from: Optional[Path] = None, styled_labels: Optional[set] = None,
                 gaps: bool = False) -> dict:
    opts = opts or RenderOpts()
    result = designcraft_engine.analyze(
        idml_path, image_paths, mode, fill_threshold, out_dir=tmp_dir, texts=texts,
        pdf=opts.pdf, marks=opts.marks, pages=opts.pages, scale=opts.scale, fmt=opts.fmt,
        state=state if state is not None else {}, styled_labels=styled_labels, gaps=gaps,
    )
    with _jobs_lock:
        if job_id in _jobs:
            _jobs[job_id]["state"] = result.pop("_state")  # base de los refrescos y del PDF bajo demanda
    result.pop("_state", None)
    if inherit_from is not None:
        _inherit_pages(inherit_from, tmp_dir, result["pages"])
    base = f"assets/{job_id}"
    return {
        "jobId": job_id,
        "pages": [{**p, "png": f"{base}/{p['png']}" if p["png"] else "",
                   "pngClean": f"{base}/{p['pngClean']}" if p["pngClean"] else ""}
                  for p in result["pages"]],
        "frames": result["frames"],
        "images": result.get("images", []),
        "pdf": f"{base}/{result['pdf']}" if result["pdf"] else None,
        "pdfClean": f"{base}/{result['pdfClean']}" if result["pdfClean"] else None,
        "warnings": result["warnings"],
    }


@app.post("/analyze")
async def analyze_idml(
    file: UploadFile = File(...),
    images: List[UploadFile] = File(default=[]),
    mode: str = Form("page"),
    fill_threshold: float = Form(0.9),
    pdf: bool = Form(True),
    marks: bool = Form(True),
    pages: Optional[str] = Form(None),
    scale: Optional[float] = Form(None),
    format: str = Form("png"),
):
    """Renderiza el IDML con DesignCraft y devuelve PNG por página, PDF y la capacidad por frame.

    Las URLs devueltas son relativas al servicio (p. ej. `assets/<jobId>/page-001.png`).
    Opcionales (por defecto, todo como antes): `pdf=false` no exporta el PDF (se pide luego a /pdf),
    `marks=false` no dibuja la capa de marcas (solo `pngClean`), `pages=0,2` renderiza solo esas páginas
    (0-based; las demás vienen con rendered=false), `scale` (0.5-3) y `format=webp` (más ligero).
    """
    if mode not in ("page", "template"):
        raise HTTPException(status_code=422, detail="mode debe ser 'page' o 'template'")
    if not 0 < fill_threshold <= 1:
        raise HTTPException(status_code=422, detail="fill_threshold debe estar en (0, 1]")
    opts = _parse_render_opts(pdf, marks, pages, scale, format)

    job_id = uuid.uuid4().hex
    tmp_dir = Path(tempfile.mkdtemp(prefix="dc-", dir=TEMP_BASE))
    try:
        idml_path = tmp_dir / "input.idml"
        idml_path.write_bytes(await file.read())
        image_paths: List[Path] = []
        links_dir = tmp_dir / "Links"
        links_dir.mkdir()
        for img in images:
            p = links_dir / _safe_filename(img.filename)
            p.write_bytes(await img.read())
            image_paths.append(p)
        with _jobs_lock:
            _jobs[job_id] = {"tmp_dir": str(tmp_dir), "created_at": time.time()}
        async with _analyze_sem:
            return await asyncio.to_thread(
                _run_analyze, job_id, tmp_dir, idml_path, image_paths, mode, fill_threshold, None, opts, gaps=opts.pdf
            )
    except designcraft_engine.DesignCraftError as exc:
        logger.error("DesignCraft falló: %s", exc)
        _drop_job(job_id, tmp_dir)
        raise HTTPException(status_code=422, detail=f"No se pudo analizar el IDML: {exc}")
    except Exception as exc:
        logger.exception("Error en /analyze")
        _drop_job(job_id, tmp_dir)
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/preview-texts")
async def preview_texts(
    texts: str = Form(...),
    stories: Optional[str] = Form(None),
    job_id: Optional[str] = Form(None),
    file: Optional[UploadFile] = File(None),
    images: List[UploadFile] = File(default=[]),
    mode: str = Form("page"),
    fill_threshold: float = Form(0.9),
    pdf: bool = Form(True),
    marks: bool = Form(True),
    pages: Optional[str] = Form(None),
    scale: Optional[float] = Form(None),
    format: str = Form("png"),
    gaps: bool = Form(True),
):
    """Re-analiza un IDML aplicando los textos {etiqueta: texto} (JSON en `texts`).

    `stories` (opcional, JSON {ruta: xml}, p. ej. "Stories/Story_u1db.xml") trae el XML de cada historia con el
    texto ya inyectado con la lógica de la exportación (intertítulos, crédito, viñetas...): se sustituye tal cual
    en la copia del IDML del job, de modo que el render coincide con lo que se exportará. Las etiquetas cubiertas
    por `stories` no se reaplican como texto plano; `texts` sigue sirviendo para contar y para el resto.

    Acepta las mismas opciones de render que /analyze (pdf, marks, pages, scale, format). `gaps` (por defecto sí) añade
    a cada marco `gaps: [{column, lines, frameId}]` (huecos al pie de columna por reglas de separación, medidos con el
    PDF del render de las páginas pedidas) y `gapPages` (páginas analizadas). Reutiliza el
    estado del análisis base (inspección, texto original y capacidades ya medidas): solo se vuelve a
    medir la capacidad de las historias cuyo texto cambió, y con `pdf=false&marks=false&pages=N` basta
    una invocación del CLI.

    Reutiliza el IDML y las imágenes de un análisis previo (`job_id`, sin volver a subirlos);
    si ese job expiró o no se envía, hay que enviar `file` (e `images`). Crea un job nuevo,
    de modo que los PNG que el cliente aún muestra no se pisan. Devuelve lo mismo que /analyze.
    """
    if mode not in ("page", "template"):
        raise HTTPException(status_code=422, detail="mode debe ser 'page' o 'template'")
    if not 0 < fill_threshold <= 1:
        raise HTTPException(status_code=422, detail="fill_threshold debe estar en (0, 1]")
    try:
        parsed = json.loads(texts)
    except ValueError:
        raise HTTPException(status_code=422, detail="texts debe ser un JSON {etiqueta: texto}")
    if not isinstance(parsed, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in parsed.items()):
        raise HTTPException(status_code=422, detail="texts debe ser un JSON {etiqueta: texto}")
    story_xml: Dict[str, str] = {}
    if stories is not None and stories.strip():
        try:
            story_xml = json.loads(stories)
        except ValueError:
            raise HTTPException(status_code=422, detail="stories debe ser un JSON {ruta: xml}")
        if not isinstance(story_xml, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in story_xml.items()):
            raise HTTPException(status_code=422, detail="stories debe ser un JSON {ruta: xml}")
    opts = _parse_render_opts(pdf, marks, pages, scale, format)

    base_dir: Optional[Path] = None
    base_state: dict = {}
    if job_id:
        if not re.fullmatch(r"[0-9a-f]{32}", job_id):
            raise HTTPException(status_code=422, detail="job_id no válido")
        with _jobs_lock:
            base = _jobs.get(job_id)
            if base:
                base["created_at"] = time.time()  # el job base sigue en uso: no expira
                base_dir = Path(base["tmp_dir"])
                base_state = base.get("state") or {}
        if base_dir and not (base_dir / "input.idml").is_file():
            base_dir = None
    if base_dir is None and file is None:
        raise HTTPException(status_code=410, detail="El análisis previo expiró: envía el IDML de nuevo")

    new_id = uuid.uuid4().hex
    tmp_dir = Path(tempfile.mkdtemp(prefix="dc-", dir=TEMP_BASE))
    try:
        idml_path = tmp_dir / "input.idml"
        links_dir = tmp_dir / "Links"
        image_paths: List[Path] = []
        if base_dir is not None:
            _link_or_copy(base_dir / "input.idml", idml_path)  # nunca se modifican: enlace duro, no copia
            if (base_dir / "Links").is_dir():
                shutil.copytree(base_dir / "Links", links_dir, copy_function=_link_or_copy)
        else:
            idml_path.write_bytes(await file.read())
            links_dir.mkdir()
        for img in images:
            dest = links_dir / _safe_filename(img.filename)
            dest.unlink(missing_ok=True)  # puede ser un enlace duro al archivo del job base
            dest.write_bytes(await img.read())
        # Estado heredado del análisis base: si llegan fotos nuevas, los enlaces del documento pueden cambiar
        state = {k: base_state[k] for k in _STATE_KEYS if k in base_state}
        if images:
            state.pop("inspect", None)
            state.pop("links", None)
        state["cap"] = dict(base_state.get("cap", {}))
        if links_dir.is_dir():
            image_paths = sorted(p for p in links_dir.iterdir() if p.is_file())
        styled: Optional[set] = None
        if story_xml:
            try:
                styled = designcraft_engine.patch_idml_stories(idml_path, idml_path, story_xml)
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=f"stories no válido: {exc}")
            designcraft_engine.refresh_state_for_patched(state, idml_path)
        with _jobs_lock:
            _jobs[new_id] = {"tmp_dir": str(tmp_dir), "created_at": time.time()}
        async with _analyze_sem:
            return await asyncio.to_thread(
                _run_analyze, new_id, tmp_dir, idml_path, image_paths, mode, fill_threshold, parsed, opts, state, base_dir,
                styled, gaps
            )
    except HTTPException:
        _drop_job(new_id, tmp_dir)
        raise
    except designcraft_engine.DesignCraftError as exc:
        logger.error("DesignCraft falló en /preview-texts: %s", exc)
        _drop_job(new_id, tmp_dir)
        raise HTTPException(status_code=422, detail=f"No se pudo analizar el IDML: {exc}")
    except Exception as exc:
        logger.exception("Error en /preview-texts")
        _drop_job(new_id, tmp_dir)
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/copyfit")
async def copyfit_stories(
    job_id: str = Form(...),
    stories: str = Form(...),
    targets: Optional[str] = Form(None),
    max_delta: Optional[int] = Form(None),
    recipe: Optional[str] = Form(None),
):
    """Ajustar: microajuste de tracking por párrafo (sin IA) para quitar huecos al pie de columna y reducir sobrantes.

    `job_id`: un análisis previo (/analyze o /preview-texts) del mismo documento. `stories` (JSON {ruta: xml}) como en
    /preview-texts, SIN ajustes de tracking previos. `targets` (JSON, lista de rutas de `stories`; por defecto todas las
    de varias columnas). `max_delta`: ± milésimas de em respecto al tracking efectivo (por defecto la etiqueta de documento
    CUADRAR_TRACKING de la plantilla, o 10; tope 20). `recipe` (JSON {uniform, scale}): no busca, solo mide cada historia con esa
    receta de tipografía (para comparar variantes del texto en igualdad de condiciones). Devuelve por historia {tracking: {índice de ParagraphStyleRange:
    valor absoluto}, before, after, applied, status, message}; si no mejora, `applied=false` y no hay que cambiar nada.
    """
    if not re.fullmatch(r"[0-9a-f]{32}", job_id):
        raise HTTPException(status_code=422, detail="job_id no válido")
    try:
        story_xml = json.loads(stories)
        tlist = json.loads(targets) if targets else None
    except ValueError:
        raise HTTPException(status_code=422, detail="stories/targets deben ser JSON")
    if not isinstance(story_xml, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in story_xml.items()):
        raise HTTPException(status_code=422, detail="stories debe ser un JSON {ruta: xml}")
    if tlist is not None and (not isinstance(tlist, list) or not all(t in story_xml for t in tlist)):
        raise HTTPException(status_code=422, detail="targets debe ser una lista de rutas presentes en stories")
    if max_delta is not None and max_delta < 0:
        raise HTTPException(status_code=422, detail="max_delta no válido")
    try:
        recipe_d = json.loads(recipe) if recipe else None
    except ValueError:
        raise HTTPException(status_code=422, detail="recipe debe ser JSON")
    if recipe_d is not None and not isinstance(recipe_d, dict):
        raise HTTPException(status_code=422, detail="recipe debe ser un objeto {uniform, scale}")
    with _jobs_lock:
        job = _jobs.get(job_id)
        if job:
            job["created_at"] = time.time()
    if not job or not (Path(job["tmp_dir"]) / "input.idml").is_file() or not (job.get("state") or {}).get("mapping"):
        raise HTTPException(status_code=410, detail="El análisis expiró: vuelve a generar la vista")
    base_dir = Path(job["tmp_dir"])
    state = job["state"]
    work_root = Path(tempfile.mkdtemp(prefix="cf-", dir=TEMP_BASE))
    try:
        idml_path = work_root / "input.idml"
        _link_or_copy(base_dir / "input.idml", idml_path)
        if (base_dir / "Links").is_dir():
            shutil.copytree(base_dir / "Links", work_root / "Links", copy_function=_link_or_copy)
        try:
            designcraft_engine.patch_idml_stories(idml_path, idml_path, story_xml)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=f"stories no válido: {exc}")
        async with _analyze_sem:
            return await asyncio.to_thread(copyfit.run, idml_path, state, story_xml, tlist, max_delta, 3, work_root, recipe_d)
    except HTTPException:
        raise
    except designcraft_engine.DesignCraftError as exc:
        logger.error("DesignCraft falló en /copyfit: %s", exc)
        raise HTTPException(status_code=422, detail=f"No se pudo ajustar: {exc}")
    except Exception as exc:
        logger.exception("Error en /copyfit")
        raise HTTPException(status_code=500, detail=str(exc))
    finally:
        shutil.rmtree(work_root, ignore_errors=True)


@app.post("/convert")
async def convert_designcraft(file: UploadFile = File(...)):
    """Convierte una plantilla .designcraft en IDML. Los avisos van en el header X-Convert-Warnings (JSON)."""
    name = _safe_filename(file.filename)
    if not name.lower().endswith(".designcraft"):
        raise HTTPException(status_code=422, detail="El archivo debe tener extensión .designcraft")
    tmp_dir = Path(tempfile.mkdtemp(prefix="dcconv-", dir=TEMP_BASE))
    try:
        src = tmp_dir / "input.designcraft"
        src.write_bytes(await file.read())
        dst = tmp_dir / "output.idml"
        async with _analyze_sem:
            warnings = await asyncio.to_thread(designcraft_engine.convert_designcraft_to_idml, src, dst)
        return Response(
            content=dst.read_bytes(),
            media_type="application/vnd.adobe.indesign-idml-package",
            headers={"X-Convert-Warnings": json.dumps(warnings, ensure_ascii=True)},
        )
    except designcraft_engine.DesignCraftError as exc:
        logger.error("Conversión .designcraft falló: %s", exc)
        raise HTTPException(status_code=422, detail=f"No se pudo convertir la plantilla: {exc}")
    except Exception as exc:
        logger.exception("Error en /convert")
        raise HTTPException(status_code=500, detail=str(exc))
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


@app.post("/convert-idml")
async def convert_idml(file: UploadFile = File(...), images: List[UploadFile] = File(default=[])):
    """Convierte un IDML en .designcraft conservando las etiquetas de script. Avisos en el header X-Convert-Warnings (JSON).

    `images` (opcional): las fotos que el IDML enlaza por nombre relativo (`file:NOMBRE.jpg`, la carpeta del propio IDML). Se
    reenlazan en el documento (aunque el IDML traiga una miniatura incrustada) y el .designcraft las vincula por nombre
    relativo a su propia carpeta (con una miniatura incrustada); sin ellas el marco quedaría con la miniatura de la plantilla."""
    name = _safe_filename(file.filename)
    if not name.lower().endswith(".idml"):
        raise HTTPException(status_code=422, detail="El archivo debe tener extensión .idml")
    tmp_dir = Path(tempfile.mkdtemp(prefix="idmlconv-", dir=TEMP_BASE))
    try:
        src = tmp_dir / "input.idml"
        src.write_bytes(await file.read())
        saved = []
        for img in images:
            # junto al .designcraft de salida: así el vínculo queda relativo (`FOTO1.jpg`) a la carpeta donde se suben ambos
            dest = tmp_dir / _safe_filename(img.filename)
            if dest.name not in ("input.idml", "output.designcraft"):
                dest.write_bytes(await img.read())
                saved.append(dest)
        dst = tmp_dir / "output.designcraft"
        async with _analyze_sem:
            warnings = await asyncio.to_thread(designcraft_engine.convert_idml_to_designcraft, src, dst, saved)
        return Response(
            content=dst.read_bytes(),
            media_type="application/octet-stream",
            headers={"X-Convert-Warnings": json.dumps(warnings, ensure_ascii=True)},
        )
    except designcraft_engine.DesignCraftError as exc:
        logger.error("Conversión IDML falló: %s", exc)
        raise HTTPException(status_code=422, detail=f"No se pudo convertir el IDML: {exc}")
    except Exception as exc:
        logger.exception("Error en /convert-idml")
        raise HTTPException(status_code=500, detail=str(exc))
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _link_or_copy(src, dst):
    """Enlace duro (instantáneo, sin duplicar imágenes grandes) o copia si el sistema de archivos no lo permite."""
    try:
        os.link(src, dst)
    except OSError:
        shutil.copyfile(src, dst)
    return dst


@app.post("/pdf")
async def make_pdf(job_id: str = Form(...), clean: bool = Form(False)):
    """Genera bajo demanda el PDF de un análisis (`clean=true`: sin marcas). Devuelve {"pdf": "assets/<job>/x.pdf"}.

    Los refrescos del editor no exportan PDF (`pdf=false`); se pide aquí al pulsar «Descargar PDF».
    """
    if not re.fullmatch(r"[0-9a-f]{32}", job_id):
        raise HTTPException(status_code=422, detail="job_id no válido")
    with _jobs_lock:
        job = _jobs.get(job_id)
        if job:
            job["created_at"] = time.time()
    if not job or not (Path(job["tmp_dir"]) / "input.idml").is_file() or not job.get("state"):
        raise HTTPException(status_code=410, detail="El análisis expiró: vuelve a generar la vista")
    tmp_dir = Path(job["tmp_dir"])
    try:
        async with _analyze_sem:
            name = await asyncio.to_thread(
                designcraft_engine.export_pdf, tmp_dir / "input.idml", job["state"], tmp_dir, clean
            )
        return {"pdf": f"assets/{job_id}/{name}"}
    except designcraft_engine.DesignCraftError as exc:
        logger.error("DesignCraft falló en /pdf: %s", exc)
        raise HTTPException(status_code=422, detail=f"No se pudo generar el PDF: {exc}")
    except Exception as exc:
        logger.exception("Error en /pdf")
        raise HTTPException(status_code=500, detail=str(exc))


def _drop_job(job_id: str, tmp_dir: Path):
    with _jobs_lock:
        _jobs.pop(job_id, None)
    _layout_locks.pop(job_id, None)
    shutil.rmtree(tmp_dir, ignore_errors=True)

# ── Modo maquetador: avisos y marcos de una página (rol maquetador o admin) ──────────────────────────────────────────────
# Un job de maquetación guarda la plantilla y los avisos; cada /layout/{job}/apply reproduce la lista completa de operaciones
# del cliente desde la plantilla (deshacer = mandar la lista sin la última). Si el job expira (JOB_TTL sin uso) responde 410 y el
# cliente vuelve a abrir (/layout/open) con lo que ya tiene en memoria.
MAX_LAYOUT_ADS = 24
_layout_locks: Dict[str, threading.Lock] = {}


def _layout_job(job_id: str) -> dict:
    if not re.fullmatch(r"[0-9a-f]{32}", job_id):
        raise HTTPException(status_code=422, detail="job_id no válido")
    with _jobs_lock:
        job = _jobs.get(job_id)
        if job and job.get("layout") and (Path(job["tmp_dir"]) / "ctx.json").is_file():
            job["created_at"] = time.time()
            return job
    raise HTTPException(status_code=410, detail="La sesión de maquetación expiró: vuelve a abrirla")


def _parse_ops(raw: str) -> List[dict]:
    try:
        ops = json.loads(raw)
    except ValueError:
        raise HTTPException(status_code=422, detail="ops debe ser un JSON [{op, ...}]")
    if not isinstance(ops, list) or len(ops) > 500 or not all(isinstance(o, dict) for o in ops):
        raise HTTPException(status_code=422, detail="ops debe ser una lista de operaciones")
    return ops


def _page_texts(page_key: Optional[str]) -> Dict[str, str]:
    """Textos que los redactores ya guardaron en el servidor, para decir cuánto deja de caber con la nueva maquetación."""
    page = PAGES.get_page(page_key) if page_key else None
    return {label: st["text"] for label, st in (page or {}).get("stories", {}).items() if (st.get("text") or "").strip()}


def _layout_run(job_id: str, job: dict, ops: List[dict], scale: float) -> dict:
    tmp = Path(job["tmp_dir"])
    with _layout_locks.setdefault(job_id, threading.Lock()):
        ctx = json.loads((tmp / "ctx.json").read_text("utf-8"))
        job["rev"] = job.get("rev", 0) + 1
        name = f"page-{job['rev']:03d}.png"
        result = layout_ops.run_job(tmp, ctx, job["page_number"], ops, _page_texts(job.get("page_key")), tmp / name, scale)
        for old in tmp.glob("page-*.png"):  # solo se conservan los dos últimos renders
            m = re.fullmatch(r"page-(\d+)\.png", old.name)
            if m and int(m.group(1)) < job["rev"] - 1:
                old.unlink(missing_ok=True)
    w, h = designcraft_engine._png_size(tmp / name) or (0, 0)
    result.update({"jobId": job_id, "rev": job["rev"], "page": {"png": f"assets/{job_id}/{name}", "pxWidth": w, "pxHeight": h,
                                                               "width": result["geo"]["width"], "height": result["geo"]["height"]}})
    return result


@app.post("/layout/open")
async def layout_open(
    template: UploadFile = File(...),
    ads: List[UploadFile] = File(default=[]),
    page_key: Optional[str] = Form(None),
    scale: float = Form(1.5),
    user: dict = Depends(maquetador_user),
):
    """Abre una sesión de maquetación: la plantilla (.designcraft) de la página y los avisos (AVISO*.pdf|jpg|png) de su carpeta.
    Devuelve `jobId`, la geometría (área útil, columnas comerciales, retícula), los marcos, los avisos con su propuesta de
    tamaño, las miniaturas (`thumbs`) y el render de la página tal como está la plantilla."""
    page_number = 1
    if page_key:
        m = re.fullmatch(r"\d{4}-\d{2}-\d{2}\|(\d{1,3})", page_key)
        if not m:
            raise HTTPException(status_code=422, detail="page_key no válida (AAAA-MM-DD|NN)")
        page_number = int(m.group(1))
    if not 0.5 <= scale <= 3:
        raise HTTPException(status_code=422, detail="scale debe estar entre 0.5 y 3")
    if len(ads) > MAX_LAYOUT_ADS:
        raise HTTPException(status_code=422, detail=f"Demasiados avisos (máximo {MAX_LAYOUT_ADS})")
    job_id = uuid.uuid4().hex
    tmp_dir = Path(tempfile.mkdtemp(prefix="lay-", dir=TEMP_BASE))
    try:
        (tmp_dir / "ads").mkdir()
        (tmp_dir / "base.designcraft").write_bytes(await template.read())
        saved: Dict[str, Path] = {}
        for up in ads:
            name = _safe_filename(up.filename)
            if not layout_ops.is_ad_file(name):
                raise HTTPException(status_code=422, detail=f"{name} no es un aviso (AVISO….pdf, .jpg o .png)")
            data = await up.read(layout_ops.MAX_AD_BYTES + 1)
            if len(data) > layout_ops.MAX_AD_BYTES:
                raise HTTPException(status_code=413, detail=f"{name} pesa demasiado")
            (tmp_dir / "ads" / name).write_bytes(data)
            saved[name] = tmp_dir / "ads" / name
        job = {"tmp_dir": str(tmp_dir), "created_at": time.time(), "layout": True, "page_key": page_key, "page_number": page_number, "email": user["email"]}
        async with _analyze_sem:
            def go():
                ctx = layout_ops.read_context(tmp_dir / "base.designcraft", saved)
                (tmp_dir / "ctx.json").write_text(json.dumps(ctx), "utf-8")
                thumbs = {}
                for i, name in enumerate(saved, 1):
                    if layout_ops.make_thumb(saved[name], tmp_dir / f"ad-{i:02d}.png"):
                        thumbs[name] = f"assets/{job_id}/ad-{i:02d}.png"
                with _jobs_lock:
                    _jobs[job_id] = job
                out = _layout_run(job_id, job, [], scale)
                out["thumbs"] = thumbs
                return out
            return await asyncio.to_thread(go)
    except HTTPException:
        _drop_job(job_id, tmp_dir)
        raise
    except layout_ops.LayoutError as exc:
        _drop_job(job_id, tmp_dir)
        raise HTTPException(status_code=422, detail=str(exc))
    except designcraft_engine.DesignCraftError as exc:
        logger.error("DesignCraft falló en /layout/open: %s", exc)
        _drop_job(job_id, tmp_dir)
        raise HTTPException(status_code=422, detail=f"No se pudo abrir la plantilla: {exc}")
    except Exception as exc:
        logger.exception("Error en /layout/open")
        _drop_job(job_id, tmp_dir)
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/layout/{job_id}/apply")
async def layout_apply(job_id: str, ops: str = Form("[]"), scale: float = Form(1.5), user: dict = Depends(maquetador_user)):
    """Aplica la lista completa de operaciones [{op: placeAd|move|resize|removeAd|autoArrange, ...}] sobre la plantilla del job y
    devuelve la geometría nueva, los avisos "Revisar", lo que ya no cabe del texto de los redactores y el render."""
    job = _layout_job(job_id)
    parsed = _parse_ops(ops)
    if not 0.5 <= scale <= 3:
        raise HTTPException(status_code=422, detail="scale debe estar entre 0.5 y 3")
    try:
        async with _analyze_sem:
            return await asyncio.to_thread(_layout_run, job_id, job, parsed, scale)
    except layout_ops.LayoutError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    except designcraft_engine.DesignCraftError as exc:
        logger.error("DesignCraft falló en /layout/apply: %s", exc)
        raise HTTPException(status_code=422, detail=f"No se pudo aplicar el cambio: {exc}")
    except Exception as exc:
        logger.exception("Error en /layout/apply")
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/layout/{job_id}/export")
async def layout_export(job_id: str, ops: str = Form("[]"), user: dict = Depends(maquetador_user)):
    """Genera el .designcraft de la página con las operaciones dadas (avisos incrustados). Los avisos colocados van en el header
    `X-Layout-Ads` (JSON con los nombres de archivo)."""
    job = _layout_job(job_id)
    parsed = _parse_ops(ops)
    try:
        async with _analyze_sem:
            result = await asyncio.to_thread(_layout_run, job_id, job, parsed, 1.0)
        cur = Path(job["tmp_dir"]) / "cur.designcraft"
        placed = [a["file"] for a in result["ads"] if a["placed"]]
        return Response(content=cur.read_bytes(), media_type="application/octet-stream",
                        headers={"X-Layout-Ads": json.dumps(placed, ensure_ascii=True)})
    except layout_ops.LayoutError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    except designcraft_engine.DesignCraftError as exc:
        logger.error("DesignCraft falló en /layout/export: %s", exc)
        raise HTTPException(status_code=422, detail=f"No se pudo generar el .designcraft: {exc}")
    except Exception as exc:
        logger.exception("Error en /layout/export")
        raise HTTPException(status_code=500, detail=str(exc))



@app.get("/assets/{job_id}/{file}")
async def get_asset(job_id: str, file: str):
    """Sirve un PNG/WebP o el PDF de un job. Solo nombres planos, sin rutas."""
    if not re.fullmatch(r"[0-9a-f]{32}", job_id) or not re.fullmatch(r"(page-\d+(-clean)?\.(png|webp)|document(-clean)?\.pdf|ad-\d+\.png)", file):
        raise HTTPException(status_code=404, detail="Asset no encontrado")
    with _jobs_lock:
        job = _jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job expirado o inexistente")
    path = Path(job["tmp_dir"]) / file
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Asset no encontrado")
    media = "application/pdf" if file.endswith(".pdf") else "image/webp" if file.endswith(".webp") else "image/png"
    return FileResponse(path, media_type=media)


@app.get("/health")
def health():
    return {"status": "ok"}


# ── Endpoints de Logs ────────────────────────────────────────────────────────

@app.post("/logs")
async def create_log(entry: LogEntry):
    try:
        conn = sqlite3.connect(DB_PATH)
        cursor = conn.cursor()
        
        # Si no viene timestamp, generarlo en la hora de Colombia (UTC-5)
        ts = entry.timestamp
        if not ts:
            from datetime import datetime, timezone, timedelta
            bogota_tz = timezone(timedelta(hours=-5))
            ts = datetime.now(bogota_tz).strftime('%Y-%m-%d %H:%M:%S')
            
        cursor.execute(
            "INSERT INTO logs (timestamp, user_email, category, template, destination) VALUES (?, ?, ?, ?, ?)",
            (ts, entry.user_email, entry.category, entry.template, entry.destination)
        )
        conn.commit()
        conn.close()
        return {"status": "success"}
    except Exception as e:
        logger.error(f"Error guardando log: {e}")
        raise HTTPException(status_code=500, detail=str(e))

@app.get("/logs")
async def get_logs(limit: int = 100, offset: int = 0, start_date: Optional[str] = None, end_date: Optional[str] = None):
    try:
        conn = sqlite3.connect(DB_PATH)
        conn.row_factory = sqlite3.Row
        cursor = conn.cursor()
        
        query = "SELECT * FROM logs"
        count_query = "SELECT COUNT(*) FROM logs"
        params = []
        where_clauses = []
        
        if start_date:
            where_clauses.append("timestamp >= ?")
            params.append(f"{start_date} 00:00:00")
        
        if end_date:
            where_clauses.append("timestamp <= ?")
            params.append(f"{end_date} 23:59:59")
            
        if where_clauses:
            query += " WHERE " + " AND ".join(where_clauses)
            count_query += " WHERE " + " AND ".join(where_clauses)
            
        query += " ORDER BY id DESC LIMIT ? OFFSET ?"
        params.extend([limit, offset])
        
        cursor.execute(query, params)
        rows = cursor.fetchall()
        
        total_cursor = conn.cursor()
        total_cursor.execute(count_query, params[:-2] if where_clauses else [])
        total = total_cursor.fetchone()[0]
        
        conn.close()
        
        result = [dict(row) for row in rows]
        return {"total": total, "logs": result}
    except Exception as e:
        logger.error(f"Error obteniendo logs: {e}")
        raise HTTPException(status_code=500, detail=str(e))

@app.get("/logs/export")
async def export_logs(start_date: Optional[str] = None, end_date: Optional[str] = None):
    try:
        conn = sqlite3.connect(DB_PATH)
        conn.row_factory = sqlite3.Row
        cursor = conn.cursor()
        
        query = "SELECT * FROM logs"
        params = []
        where_clauses = []
        
        if start_date:
            where_clauses.append("timestamp >= ?")
            params.append(f"{start_date} 00:00:00")
        
        if end_date:
            where_clauses.append("timestamp <= ?")
            params.append(f"{end_date} 23:59:59")
            
        if where_clauses:
            query += " WHERE " + " AND ".join(where_clauses)
            
        query += " ORDER BY id DESC"
        
        cursor.execute(query, params)
        rows = cursor.fetchall()
        conn.close()

        output = io.StringIO()
        writer = csv.writer(output)
        
        # Header
        writer.writerow(["ID", "Fecha/Hora", "Usuario", "Categoría", "Plantilla", "Carpeta Destino"])
        
        for row in rows:
            writer.writerow([row["id"], row["timestamp"], row["user_email"], row["category"], row["template"], row["destination"]])
        
        output.seek(0)
        
        filename = f"reporte_logs_{time.strftime('%Y%m%d_%H%M%S')}.csv"
        
        return StreamingResponse(
            iter([output.getvalue()]),
            media_type="text/csv",
            headers={"Content-Disposition": f"attachment; filename={filename}"}
        )
    except Exception as e:
        logger.error(f"Error exportando logs: {e}")
        raise HTTPException(status_code=500, detail=str(e))

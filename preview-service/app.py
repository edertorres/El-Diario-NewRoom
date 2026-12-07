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

from fastapi import FastAPI, File, UploadFile, HTTPException, Form
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel

import httpx
import designcraft_engine
import copyfit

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
    expose_headers=["X-Convert-Warnings"],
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
    shutil.rmtree(tmp_dir, ignore_errors=True)


@app.get("/assets/{job_id}/{file}")
async def get_asset(job_id: str, file: str):
    """Sirve un PNG/WebP o el PDF de un job. Solo nombres planos, sin rutas."""
    if not re.fullmatch(r"[0-9a-f]{32}", job_id) or not re.fullmatch(r"(page-\d+(-clean)?\.(png|webp)|document(-clean)?\.pdf)", file):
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

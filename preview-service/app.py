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
from typing import List, Optional

from fastapi import FastAPI, File, UploadFile, HTTPException, Form
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel

import httpx
import designcraft_engine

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


def _run_analyze(job_id: str, tmp_dir: Path, idml_path: Path, image_paths: List[Path],
                 mode: str, fill_threshold: float) -> dict:
    result = designcraft_engine.analyze(idml_path, image_paths, mode, fill_threshold, out_dir=tmp_dir)
    base = f"assets/{job_id}"
    return {
        "jobId": job_id,
        "pages": [{**p, "png": f"{base}/{p['png']}", "pngClean": f"{base}/{p['pngClean']}"}
                  for p in result["pages"]],
        "frames": result["frames"],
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
):
    """Renderiza el IDML con DesignCraft y devuelve PNG por página, PDF y la capacidad por frame.

    Las URLs devueltas son relativas al servicio (p. ej. `assets/<jobId>/page-001.png`).
    """
    if mode not in ("page", "template"):
        raise HTTPException(status_code=422, detail="mode debe ser 'page' o 'template'")
    if not 0 < fill_threshold <= 1:
        raise HTTPException(status_code=422, detail="fill_threshold debe estar en (0, 1]")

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
                _run_analyze, job_id, tmp_dir, idml_path, image_paths, mode, fill_threshold
            )
    except designcraft_engine.DesignCraftError as exc:
        logger.error("DesignCraft falló: %s", exc)
        _drop_job(job_id, tmp_dir)
        raise HTTPException(status_code=422, detail=f"No se pudo analizar el IDML: {exc}")
    except Exception as exc:
        logger.exception("Error en /analyze")
        _drop_job(job_id, tmp_dir)
        raise HTTPException(status_code=500, detail=str(exc))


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


def _drop_job(job_id: str, tmp_dir: Path):
    with _jobs_lock:
        _jobs.pop(job_id, None)
    shutil.rmtree(tmp_dir, ignore_errors=True)


@app.get("/assets/{job_id}/{file}")
async def get_asset(job_id: str, file: str):
    """Sirve un PNG o el PDF de un job. Solo nombres planos, sin rutas."""
    if not re.fullmatch(r"[0-9a-f]{32}", job_id) or not re.fullmatch(r"(page-\d+(-clean)?\.png|document(-clean)?\.pdf)", file):
        raise HTTPException(status_code=404, detail="Asset no encontrado")
    with _jobs_lock:
        job = _jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job expirado o inexistente")
    path = Path(job["tmp_dir"]) / file
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Asset no encontrado")
    media = "application/pdf" if file.endswith(".pdf") else "image/png"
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

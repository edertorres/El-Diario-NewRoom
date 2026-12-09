"""Páginas en el servidor: notas con versión y bloqueo, cambios por sondeo, fotos, resumen de la edición y autenticación (userinfo simulado)."""
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

os.environ.setdefault("DC_BIN", "/home/eder/.local/bin/designcraft-cli")
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient  # noqa: E402

import app as appmod  # noqa: E402
import pages_store as ps  # noqa: E402

KEY = "2026-12-03|07"
USERS = {
    "tok-ana": {"email": "Ana@Example.com", "name": "Ana", "email_verified": True},
    "tok-beto": {"email": "beto@example.com", "name": "Beto", "email_verified": True},
    "tok-ajeno": {"email": "x@otro.org", "name": "Ajeno", "email_verified": True},
    "tok-sinverificar": {"email": "z@example.com", "name": "Z", "email_verified": False},
}
HITS = {"n": 0}


class _Userinfo(BaseHTTPRequestHandler):
    def do_GET(self):
        HITS["n"] += 1
        tok = (self.headers.get("Authorization") or "").replace("Bearer ", "")
        u = USERS.get(tok)
        self.send_response(200 if u else 401)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(u or {"error": "invalid_token"}).encode())

    def log_message(self, *a):
        pass


@pytest.fixture(scope="module")
def userinfo_url():
    srv = HTTPServer(("127.0.0.1", 0), _Userinfo)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_port}/userinfo"
    srv.shutdown()


@pytest.fixture()
def client(tmp_path, monkeypatch, userinfo_url):
    monkeypatch.setattr(appmod, "PAGES", ps.PageStore(tmp_path / "pages.db", tmp_path / "uploads"))
    monkeypatch.setattr(appmod, "USERINFO_URL", userinfo_url)
    monkeypatch.delenv("ALLOWED_EMAILS", raising=False)
    monkeypatch.delenv("ALLOWED_EMAIL_DOMAINS", raising=False)
    appmod._token_cache.clear()
    return TestClient(appmod.app)


def H(tok):
    return {"Authorization": f"Bearer {tok}"}


ANA, BETO = H("tok-ana"), H("tok-beto")


def put(client, label, base, text, h=ANA, **kw):
    return client.put(f"/pages/{KEY}/stories/{label}", json={"base_version": base, "text": text, **kw}, headers=h)


# ── autenticación ────────────────────────────────────────────────────────────
def test_sin_token_401(client):
    assert client.get(f"/pages/{KEY}").status_code == 401
    assert client.get(f"/pages/{KEY}", headers={"Authorization": "Bearer malo"}).status_code == 401
    assert client.get(f"/pages/{KEY}", headers={"Authorization": "Basic abc"}).status_code == 401


def test_userinfo_valida_y_cachea(client):
    before = HITS["n"]
    for _ in range(3):
        assert client.get(f"/pages/{KEY}", headers=ANA).status_code == 200
    assert HITS["n"] - before == 1  # una sola consulta a Google por token en 5 min


def test_correo_sin_verificar_401(client):
    assert client.get(f"/pages/{KEY}", headers=H("tok-sinverificar")).status_code == 401


def test_lista_de_correos_y_dominios(client, monkeypatch):
    monkeypatch.setenv("ALLOWED_EMAIL_DOMAINS", "example.com")
    assert client.get(f"/pages/{KEY}", headers=ANA).status_code == 200
    assert client.get(f"/pages/{KEY}", headers=H("tok-ajeno")).status_code == 403
    monkeypatch.setenv("ALLOWED_EMAILS", "x@otro.org")
    appmod._token_cache.clear()
    assert client.get(f"/pages/{KEY}", headers=H("tok-ajeno")).status_code == 200


# ── páginas y notas ──────────────────────────────────────────────────────────
def test_pagina_inexistente_y_creacion(client):
    r = client.get(f"/pages/{KEY}", headers=ANA)
    assert r.json()["exists"] is False
    src = {"kind": "galeria", "name": "Plantilla A", "idmlFileId": "abc"}
    r = client.put(f"/pages/{KEY}", json={"edition_folder_id": "e1", "page_folder_id": "p1", "template_source": src, "con_aviso": True}, headers=ANA)
    assert r.status_code == 200
    g = client.get(f"/pages/{KEY}", headers=BETO).json()
    assert g["exists"] and g["template_source"] == src and g["con_aviso"] is True and g["page_folder_id"] == "p1"
    # un PUT parcial no borra lo demás
    client.put(f"/pages/{KEY}", json={"con_aviso": False}, headers=ANA)
    g = client.get(f"/pages/{KEY}", headers=ANA).json()
    assert g["template_source"] == src and g["con_aviso"] is False


def test_guardar_nota_con_version_y_409(client):
    r = put(client, "texto1", 0, "Hola")
    assert r.status_code == 200 and r.json()["version"] == 1 and r.json()["label"] == "TEXTO1"
    r = put(client, "TEXTO1", 1, "Hola mundo", h=BETO)
    assert r.status_code == 200 and r.json()["version"] == 2 and r.json()["updated_by"] == "beto@example.com"
    # Ana sigue en la versión 1: choque
    r = put(client, "TEXTO1", 1, "Mi versión")
    assert r.status_code == 409
    cur = r.json()["detail"]["current"]
    assert cur["text"] == "Hola mundo" and cur["version"] == 2
    # una nota nueva con versión base errónea también choca
    assert put(client, "TEXTO9", 5, "x").status_code == 409
    # sin cambios no sube la versión
    r = put(client, "TEXTO1", 2, "Hola mundo")
    assert r.json()["version"] == 2


def test_ajustes_y_texto_se_guardan_por_separado(client):
    fit = {"hash": "abc", "tracking": {"0": -5}}
    r = client.put(f"/pages/{KEY}/stories/TEXTO1", json={"base_version": 0, "text": "uno", "fit": fit}, headers=ANA)
    assert r.json()["fit"] == fit and r.json()["version"] == 1
    # solo texto: el ajuste se conserva
    r = client.put(f"/pages/{KEY}/stories/TEXTO1", json={"base_version": 1, "text": "dos"}, headers=ANA)
    assert r.json()["fit"] == fit
    # fit = null lo quita
    r = client.put(f"/pages/{KEY}/stories/TEXTO1", json={"base_version": 2, "fit": None}, headers=ANA)
    assert r.json()["fit"] is None and r.json()["text"] == "dos"


def test_bloqueo_ajeno_423_y_liberacion(client):
    assert client.post(f"/pages/{KEY}/locks/TEXTO1", headers=ANA).status_code == 200
    r = client.post(f"/pages/{KEY}/locks/texto1", headers=BETO)
    assert r.status_code == 423 and r.json()["detail"]["owner"]["email"] == "ana@example.com"
    assert put(client, "TEXTO1", 0, "intruso", h=BETO).status_code == 423
    # otra nota sí se puede editar a la vez
    assert put(client, "TEXTO2", 0, "de Beto", h=BETO).status_code == 200
    # la dueña renueva y escribe
    assert client.post(f"/pages/{KEY}/locks/TEXTO1", headers=ANA).status_code == 200
    assert put(client, "TEXTO1", 0, "de Ana").status_code == 200
    # al soltar, Beto puede tomarla
    assert client.delete(f"/pages/{KEY}/locks/TEXTO1", headers=BETO).json()["released"] is False  # no es suyo
    assert client.delete(f"/pages/{KEY}/locks/TEXTO1", headers=ANA).json()["released"] is True
    assert client.post(f"/pages/{KEY}/locks/TEXTO1", headers=BETO).status_code == 200


def test_bloqueo_vencido(client, monkeypatch):
    assert client.post(f"/pages/{KEY}/locks/TEXTO1", headers=ANA).status_code == 200
    real = time.time
    monkeypatch.setattr(ps, "_now", lambda: real() + ps.LOCK_TTL + 1)
    assert client.post(f"/pages/{KEY}/locks/TEXTO1", headers=BETO).status_code == 200
    assert put(client, "TEXTO1", 0, "ya puede", h=BETO).status_code == 200
    ch = client.get(f"/pages/{KEY}/changes?since=0", headers=ANA).json()
    assert [(l["label"], l["email"]) for l in ch["locks"]] == [("TEXTO1", "beto@example.com")]


def test_changes_since(client):
    put(client, "TEXTO1", 0, "a")
    s1 = client.get(f"/pages/{KEY}/changes?since=0", headers=BETO).json()
    assert [x["label"] for x in s1["stories"]] == ["TEXTO1"] and s1["seq"] >= 1
    put(client, "TEXTO2", 0, "b")
    s2 = client.get(f"/pages/{KEY}/changes?since={s1['seq']}", headers=BETO).json()
    assert [x["label"] for x in s2["stories"]] == ["TEXTO2"]
    s3 = client.get(f"/pages/{KEY}/changes?since={s2['seq']}", headers=BETO).json()
    assert s3["stories"] == [] and s3["seq"] == s2["seq"]
    client.post(f"/pages/{KEY}/locks/TEXTO1", headers=ANA)
    assert client.get(f"/pages/{KEY}/changes?since={s3['seq']}", headers=BETO).json()["locks"][0]["name"] == "Ana"


# ── fotos ────────────────────────────────────────────────────────────────────
def test_fotos_subir_bajar_reemplazar_borrar(client, tmp_path):
    data = b"\x89PNG\r\n\x1a\n" + os.urandom(64)
    r = client.post(f"/pages/{KEY}/images/FOTO1", files={"file": ("portada.png", data, "image/png")}, headers=ANA)
    assert r.status_code == 200 and r.json()["size"] == len(data)
    g = client.get(f"/pages/{KEY}/images/foto1", headers=BETO)
    assert g.status_code == 200 and g.content == data and g.headers["content-type"] == "image/png"
    page = client.get(f"/pages/{KEY}", headers=BETO).json()
    assert [(i["label"], i["filename"]) for i in page["images"]] == [("FOTO1", "portada.png")]
    ch = client.get(f"/pages/{KEY}/changes?since=0", headers=BETO).json()
    assert ch["images"][0]["sha256"] == r.json()["sha256"]
    # reemplazo: el archivo viejo desaparece
    files_before = list((tmp_path / "uploads" / "pages").rglob("*.png"))
    data2 = b"\x89PNG\r\n\x1a\n" + os.urandom(80)
    client.post(f"/pages/{KEY}/images/FOTO1", files={"file": ("otra.png", data2, "image/png")}, headers=ANA)
    files_after = list((tmp_path / "uploads" / "pages").rglob("*.png"))
    assert len(files_before) == 1 and len(files_after) == 1 and files_after != files_before
    assert client.get(f"/pages/{KEY}/images/FOTO1", headers=ANA).content == data2
    assert client.delete(f"/pages/{KEY}/images/FOTO1", headers=ANA).json()["deleted"] is True
    assert client.get(f"/pages/{KEY}/images/FOTO1", headers=ANA).status_code == 404
    assert list((tmp_path / "uploads" / "pages").rglob("*.png")) == []
    assert client.delete(f"/pages/{KEY}/images/FOTO1", headers=ANA).json()["deleted"] is False


def test_foto_demasiado_grande_413(client, monkeypatch):
    monkeypatch.setattr(ps, "MAX_IMAGE", 100)
    r = client.post(f"/pages/{KEY}/images/FOTO1", files={"file": ("g.png", b"x" * 200, "image/png")}, headers=ANA)
    assert r.status_code == 413


def test_nombre_de_foto_no_sale_de_la_carpeta(client, tmp_path):
    client.post(f"/pages/{KEY}/images/FOTO1", files={"file": ("../../etc/passwd.png", b"abc", "image/png")}, headers=ANA)
    base = tmp_path / "uploads" / "pages"
    for f in base.rglob("*"):
        assert str(f.resolve()).startswith(str(base.resolve()))


# ── resumen, envío ───────────────────────────────────────────────────────────
def test_resumen_de_la_edicion(client):
    k2 = "2026-12-03|08"
    assert client.get("/editions/2026-12-03/summary", headers=ANA).json()["pages"] == []
    put(client, "TEXTO1", 0, "algo")
    client.put(f"/pages/{k2}", json={"con_aviso": True}, headers=ANA)  # abierta pero vacía
    client.put("/pages/2026-12-04|07", json={}, headers=ANA)  # otra edición
    s = {p["key"]: p for p in client.get("/editions/2026-12-03/summary", headers=BETO).json()["pages"]}
    assert set(s) == {KEY, k2}
    assert s[KEY]["has_content"] and s[KEY]["sent_at"] is None and "Ana" in s[KEY]["editing"]  # escribió hace segundos
    assert not s[k2]["has_content"] and s[k2]["con_aviso"] is True
    # enviada
    r = client.post(f"/pages/{KEY}/sent", headers=BETO)
    assert r.status_code == 200 and r.json()["sent_by"] == "beto@example.com"
    s = {p["key"]: p for p in client.get("/editions/2026-12-03/summary", headers=ANA).json()["pages"]}
    assert s[KEY]["sent_at"] and s[KEY]["unsent"] is False
    # cambios tras enviar
    put(client, "TEXTO1", 1, "algo más")
    s = {p["key"]: p for p in client.get("/editions/2026-12-03/summary", headers=ANA).json()["pages"]}
    assert s[KEY]["unsent"] is True
    # borrar una foto también cuenta como cambio sin enviar
    client.post(f"/pages/{KEY}/images/F", files={"file": ("a.png", b"abc", "image/png")}, headers=ANA)
    client.post(f"/pages/{KEY}/sent", headers=ANA)
    client.delete(f"/pages/{KEY}/images/F", headers=ANA)
    s = {p["key"]: p for p in client.get("/editions/2026-12-03/summary", headers=ANA).json()["pages"]}
    assert s[KEY]["unsent"] is True


def test_el_servidor_dice_quien_eres(client):
    assert client.get(f"/pages/{KEY}", headers=ANA).json()["me"] == "ana@example.com"
    assert client.get(f"/pages/{KEY}/changes", headers=BETO).json()["me"] == "beto@example.com"


def test_enviar_no_cuenta_como_editar(client, monkeypatch):
    put(client, "TEXTO1", 0, "algo")
    real = time.time
    monkeypatch.setattr(ps, "_now", lambda: real() + ps.ACTIVE_WINDOW + 5)  # pasó el rato desde la última escritura
    client.post(f"/pages/{KEY}/sent", headers=BETO)
    p = client.get("/editions/2026-12-03/summary", headers=ANA).json()["pages"][0]
    assert p["editing"] == [] and p["sent_at"] and p["unsent"] is False


def test_resumen_fecha_invalida_y_editores_por_bloqueo(client):
    assert client.get("/editions/hoy/summary", headers=ANA).status_code == 400
    client.post(f"/pages/{KEY}/locks/TEXTO1", headers=BETO)
    p = client.get("/editions/2026-12-03/summary", headers=ANA).json()["pages"][0]
    assert p["editing"] == ["Beto"]


def test_escrituras_concurrentes_no_se_pisan(client):
    """Varios hilos guardando la misma nota con la misma versión base: solo uno gana, los demás reciben 409."""
    codes = []

    def go(i):
        codes.append(put(client, "TEXTO1", 0, f"hilo {i}").status_code)

    ts = [threading.Thread(target=go, args=(i,)) for i in range(6)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert sorted(codes) == [200] + [409] * 5

"""Administración de usuarios: alta automática, importación inicial única, 403 a pendientes y desactivados, PATCH con auditoría,
protección del último admin y permisos de los endpoints."""
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

os.environ.setdefault("DC_BIN", "/home/eder/.local/bin/designcraft-cli")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from fastapi.testclient import TestClient  # noqa: E402

import app as appmod  # noqa: E402
import pages_store as ps  # noqa: E402

KEY = "2026-12-03|07"
USERS = {t: {"email": e, "name": t.split("-")[1].title(), "email_verified": True} for t, e in {
    "tok-ana": "ana@example.com", "tok-beto": "beto@example.com", "tok-ext": "ext@otro.org", "tok-root": "Root@Otro.org",
    "tok-root2": "root2@otro.org", "tok-viejo": "viejo@otro.org", "tok-maq": "maq@otro.org"}.items()}


class _Userinfo(BaseHTTPRequestHandler):
    def do_GET(self):
        u = USERS.get((self.headers.get("Authorization") or "").replace("Bearer ", ""))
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
def env(tmp_path, monkeypatch, userinfo_url):
    for v in ("ALLOWED_EMAILS", "ALLOWED_EMAIL_DOMAINS", "MAQUETADOR_EMAILS", "ADMIN_EMAILS"):
        monkeypatch.delenv(v, raising=False)
    monkeypatch.setattr(appmod, "PAGES", ps.PageStore(tmp_path / "pages.db", tmp_path / "uploads"))
    monkeypatch.setattr(appmod, "USERINFO_URL", userinfo_url)
    appmod._token_cache.clear()
    return TestClient(appmod.app), monkeypatch


def H(t):
    return {"Authorization": f"Bearer {t}"}


def me(c, t):
    return c.get("/me", headers=H(t)).json()


def test_alta_automatica_por_dominio_y_pendiente(env):
    c, mp = env
    mp.setenv("ALLOWED_EMAIL_DOMAINS", "example.com")
    ana = me(c, "tok-ana")
    assert (ana["status"], ana["role"], ana["roles"]) == ("activo", "redactor", ["redactor"])
    ext = me(c, "tok-ext")
    assert (ext["status"], ext["roles"]) == ("pendiente", [])
    assert [u["email"] for u in appmod.PAGES.list_users("pendiente")] == ["ext@otro.org"]
    assert [a["field"] for a in appmod.PAGES.user_audit()] == ["alta", "alta"]


def test_pendiente_y_desactivado_reciben_403_con_codigo(env):
    c, mp = env
    mp.setenv("ADMIN_EMAILS", "root@otro.org")
    me(c, "tok-root")
    assert me(c, "tok-ext")["status"] == "pendiente"
    calls = [("get", f"/pages/{KEY}"), ("put", f"/pages/{KEY}"), ("get", f"/pages/{KEY}/changes"), ("post", f"/pages/{KEY}/locks/T1"),
             ("get", "/editions/2026-12-03/summary"), ("post", f"/pages/{KEY}/sent"), ("post", "/layout/x/apply"), ("post", "/layout/open")]
    for m, path in calls:
        r = getattr(c, m)(path, headers=H("tok-ext"))
        assert r.status_code == 403 and r.json()["detail"]["code"] == "account_pending", (m, path, r.text)
    assert c.patch("/users/ana@example.com", json={}, headers=H("tok-ext")).status_code == 403
    # aprobado: entra; desactivado: 403 distinto, y /me sigue respondiendo
    assert c.patch("/users/ext@otro.org", json={"status": "activo"}, headers=H("tok-root")).status_code == 200
    assert c.get(f"/pages/{KEY}", headers=H("tok-ext")).status_code == 200
    c.patch("/users/ext@otro.org", json={"status": "desactivado"}, headers=H("tok-root"))
    r = c.get(f"/pages/{KEY}", headers=H("tok-ext"))
    assert r.status_code == 403 and r.json()["detail"]["code"] == "account_disabled"
    assert me(c, "tok-ext")["status"] == "desactivado"
    assert c.get("/me").status_code == 401


def test_admin_emails_tambien_si_ya_existia(env):
    c, mp = env
    assert me(c, "tok-root")["status"] == "pendiente"  # ya existe como pendiente
    mp.setenv("ADMIN_EMAILS", " ROOT@otro.org ")
    root = me(c, "tok-root")
    assert (root["role"], root["status"], root["roles"]) == ("admin", "activo", ["redactor", "maquetador", "admin"])
    assert c.get("/users", headers=H("tok-root")).status_code == 200


def test_importacion_inicial_una_sola_vez(env):
    c, mp = env
    mp.setenv("ALLOWED_EMAILS", "ana@example.com, viejo@otro.org")
    mp.setenv("MAQUETADOR_EMAILS", "maq@otro.org")
    assert me(c, "tok-ana")["status"] == "activo"
    assert me(c, "tok-maq")["roles"] == ["redactor", "maquetador"]
    assert me(c, "tok-viejo")["role"] == "redactor"
    assert me(c, "tok-ext")["status"] == "pendiente"
    # después las variables dejan de mandar: un correo nuevo en la lista no entra
    mp.setenv("ALLOWED_EMAILS", "ana@example.com,ext@otro.org,beto@example.com")
    assert me(c, "tok-beto")["status"] == "pendiente"
    assert me(c, "tok-ext")["status"] == "pendiente"
    # ni se reimporta si se vacía la tabla de nuevo: la marca de importación ya está puesta
    with appmod.PAGES._tx() as conn:
        conn.execute("DELETE FROM users")
    assert me(c, "tok-ana")["status"] == "pendiente"


def test_patch_con_auditoria_y_secciones(env):
    c, mp = env
    mp.setenv("ADMIN_EMAILS", "root@otro.org")
    me(c, "tok-root")
    me(c, "tok-ext")
    r = c.patch("/users/EXT@otro.org", json={"status": "activo", "role": "maquetador", "sections": [" Deportes ", "deportes", "Política"]}, headers=H("tok-root"))
    assert r.status_code == 200, r.text
    u = r.json()
    assert (u["status"], u["role"], u["sections"], u["approved_by"]) == ("activo", "maquetador", ["Deportes", "Política"], "root@otro.org")
    # efecto inmediato con el mismo token en caché
    assert me(c, "tok-ext")["roles"] == ["redactor", "maquetador"]
    log = c.get("/users/audit", headers=H("tok-root")).json()["audit"]
    mine = [(a["field"], a["old"], a["new"]) for a in log if a["target"] == "ext@otro.org" and a["actor"] == "root@otro.org"]
    assert sorted(mine) == [("estado", "pendiente", "activo"), ("rol", "redactor", "maquetador"), ("secciones", "", "Deportes, Política")]
    # sin cambios no se audita
    n = len(log)
    c.patch("/users/ext@otro.org", json={"role": "maquetador"}, headers=H("tok-root"))
    assert len(c.get("/users/audit", headers=H("tok-root")).json()["audit"]) == n
    # filtro y validaciones
    assert [x["email"] for x in c.get("/users?status=pendiente", headers=H("tok-root")).json()["users"]] == []
    assert c.get("/users?status=raro", headers=H("tok-root")).status_code == 422
    assert c.patch("/users/ext@otro.org", json={"role": "jefe"}, headers=H("tok-root")).status_code == 422
    assert c.patch("/users/nadie@otro.org", json={"role": "admin"}, headers=H("tok-root")).status_code == 404


def test_ultimo_admin_y_autoproteccion(env):
    c, mp = env
    mp.setenv("ADMIN_EMAILS", "root@otro.org,root2@otro.org")
    me(c, "tok-root")
    me(c, "tok-root2")
    mp.delenv("ADMIN_EMAILS")  # ADMIN_EMAILS solo arranca: mientras esté puesta re-promueve a esos correos en cada acceso
    for body in ({"role": "redactor"}, {"status": "desactivado"}):
        r = c.patch("/users/root@otro.org", json=body, headers=H("tok-root"))
        assert r.status_code == 403 and r.json()["detail"]["code"] == "self_lockout"
    # otro admin sí puede degradar a root; root2 queda como único admin activo
    assert c.patch("/users/root@otro.org", json={"role": "maquetador"}, headers=H("tok-root2")).status_code == 200
    assert c.get("/users", headers=H("tok-root")).status_code == 403  # ya no es admin
    for body in ({"status": "desactivado"}, {"role": "maquetador"}):
        assert c.patch("/users/root2@otro.org", json=body, headers=H("tok-root2")).status_code == 403  # a sí mismo
    # nunca cero admins activos, aunque lo intente otro: ext es admin, root2 se degrada y ext no puede desactivarse ni degradarse
    me(c, "tok-ext")
    assert c.patch("/users/ext@otro.org", json={"status": "activo", "role": "admin"}, headers=H("tok-root2")).status_code == 200
    assert c.patch("/users/root2@otro.org", json={"role": "maquetador"}, headers=H("tok-ext")).status_code == 200
    assert c.patch("/users/ext@otro.org", json={"status": "desactivado"}, headers=H("tok-ext")).status_code == 403
    assert [u["email"] for u in appmod.PAGES.list_users("activo") if u["role"] == "admin"] == ["ext@otro.org"]
    # la regla del último admin vale por sí sola cuando el actor es otra persona (p. ej. alguien que dejó de ser admin a la vez)
    with pytest.raises(ps.Conflict) as e:
        appmod.PAGES.update_user("alguien@x.org", "ext@otro.org", status="desactivado")
    assert e.value.extra["code"] == "last_admin"


def test_permisos_de_los_endpoints_de_admin(env):
    c, mp = env
    mp.setenv("ALLOWED_EMAIL_DOMAINS", "example.com")
    mp.setenv("MAQUETADOR_EMAILS", "maq@otro.org")
    assert me(c, "tok-ana")["status"] == "activo"  # importación (vacía salvo maq) y alta por dominio
    for m, path in (("get", "/users"), ("get", "/users/audit"), ("patch", "/users/ana@example.com")):
        assert getattr(c, m)(path, headers=H("tok-ana")).status_code == 403
        assert getattr(c, m)(path, headers=H("tok-maq")).status_code == 403
        assert getattr(c, m)(path).status_code == 401
    # un maquetador no es admin; un admin sí incluye maquetador (puede abrir el modo maquetador)
    mp.setenv("ADMIN_EMAILS", "ana@example.com")
    assert me(c, "tok-ana")["roles"] == ["redactor", "maquetador", "admin"]
    assert c.post("/layout/x/apply", data={"ops": "[]"}, headers=H("tok-ana")).status_code != 403

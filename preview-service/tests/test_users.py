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


def legacy_pending(*emails):
    """Los pendientes ya no se crean solos; los que existían de antes se simulan insertándolos."""
    with appmod.PAGES._tx() as conn:
        for e in emails:
            conn.execute("INSERT INTO users (email, name, role, status, created_at, last_access) VALUES (?,?,?,?,?,?)", (e, None, "redactor", "pendiente", 1.0, 1.0))


def test_alta_automatica_por_dominio_y_pendiente(env):
    c, mp = env
    mp.setenv("ALLOWED_EMAIL_DOMAINS", "example.com")
    ana = me(c, "tok-ana")
    assert (ana["status"], ana["role"], ana["roles"]) == ("activo", "redactor", ["redactor"])
    ext = me(c, "tok-ext")  # fuera de la tabla y sin dominio de confianza: no se crea
    assert (ext["status"], ext["roles"]) == ("no_registrado", [])
    assert [u["email"] for u in appmod.PAGES.list_users()] == ["ana@example.com"]
    assert [a["field"] for a in appmod.PAGES.user_audit()] == ["alta"]
    legacy_pending("ext@otro.org")  # un pendiente antiguo se conserva y sigue como pendiente
    assert me(c, "tok-ext")["status"] == "pendiente"


def test_pendiente_y_desactivado_reciben_403_con_codigo(env):
    c, mp = env
    mp.setenv("ADMIN_EMAILS", "root@otro.org")
    me(c, "tok-root")
    legacy_pending("ext@otro.org")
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
    legacy_pending("root@otro.org")  # ya existe como pendiente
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
    assert me(c, "tok-ext")["status"] == "no_registrado"
    # después las variables dejan de mandar: un correo nuevo en la lista no entra
    mp.setenv("ALLOWED_EMAILS", "ana@example.com,ext@otro.org,beto@example.com")
    assert me(c, "tok-beto")["status"] == "no_registrado"
    assert me(c, "tok-ext")["status"] == "no_registrado"
    # ni se reimporta si se vacía la tabla de nuevo: la marca de importación ya está puesta
    with appmod.PAGES._tx() as conn:
        conn.execute("DELETE FROM users")
    assert me(c, "tok-ana")["status"] == "no_registrado"


def test_patch_con_auditoria_y_secciones(env):
    c, mp = env
    mp.setenv("ADMIN_EMAILS", "root@otro.org")
    me(c, "tok-root")
    legacy_pending("ext@otro.org")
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
    legacy_pending("ext@otro.org")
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


# ── alta por el administrador y rechazo de cuentas no registradas ──────────────

def admin_env(c, mp):
    mp.setenv("ADMIN_EMAILS", "root@otro.org")
    return me(c, "tok-root")


def test_no_registrado_se_rechaza_no_se_crea_y_lista_admins(env):
    c, mp = env
    mp.setenv("ADMIN_EMAILS", "root@otro.org,root2@otro.org")
    me(c, "tok-root")
    m = me(c, "tok-ext")
    assert (m["status"], m["roles"], m["admins"]) == ("no_registrado", [], ["root@otro.org"])  # root2 aún no entró: no está en la tabla
    assert set(m) == {"email", "name", "picture", "role", "status", "roles", "sections", "admins"}  # solo correos, sin datos de los admins
    assert appmod.PAGES.get_user("ext@otro.org") is None
    r = c.get(f"/pages/{KEY}", headers=H("tok-ext"))
    assert r.status_code == 403 and r.json()["detail"]["code"] == "account_not_registered"
    assert c.get("/users", headers=H("tok-ext")).status_code == 403
    assert appmod.PAGES.get_user("ext@otro.org") is None
    # un admin desactivado no aparece como contacto
    appmod.PAGES.add_users("root@otro.org", ["a2@otro.org"], "admin")
    appmod.PAGES.update_user("root@otro.org", "a2@otro.org", status="desactivado")
    assert me(c, "tok-ext")["admins"] == ["root@otro.org"]


def test_dominio_de_confianza_y_admin_emails_siguen_creandose(env):
    c, mp = env
    mp.setenv("ALLOWED_EMAIL_DOMAINS", "example.com")
    mp.setenv("ADMIN_EMAILS", "root@otro.org")
    assert (me(c, "tok-ana")["status"], me(c, "tok-ana")["role"]) == ("activo", "redactor")
    root = me(c, "tok-root")
    assert (root["status"], root["role"]) == ("activo", "admin") and "admins" not in root
    assert me(c, "tok-ext")["status"] == "no_registrado"


def test_alta_multiple_con_existentes_invalidos_y_auditoria(env):
    c, mp = env
    admin_env(c, mp)
    body = {"emails": ["  EXT@otro.org ", "beto@example.com; ana@example.com\nmal@correo, ext@otro.org", "sinarroba", "a@b", "root@otro.org"],
            "role": "maquetador", "sections": [" Deportes ", "deportes", "Política"]}
    r = c.post("/users", json=body, headers=H("tok-root"))
    assert r.status_code == 200, r.text
    out = r.json()
    created = [u["email"] for u in out["created"]]
    assert created == ["ext@otro.org", "beto@example.com", "ana@example.com"]
    assert out["existing"] == ["root@otro.org"]
    assert out["invalid"] == ["mal@correo", "sinarroba", "a@b"]
    u = out["created"][0]
    assert (u["status"], u["role"], u["sections"], u["last_access"], u["approved_by"]) == ("activo", "maquetador", ["Deportes", "Política"], None, "root@otro.org")
    # sin duplicados y el existente no se toca
    assert len([x for x in appmod.PAGES.list_users() if x["email"] == "ext@otro.org"]) == 1
    assert appmod.PAGES.get_user("root@otro.org")["role"] == "admin"
    log = c.get("/users/audit", headers=H("tok-root")).json()["audit"]
    altas = [(a["target"], a["new"]) for a in log if a["field"] == "alta" and a["actor"] == "root@otro.org"]
    assert sorted(altas) == [("ana@example.com", "activo/maquetador"), ("beto@example.com", "activo/maquetador"), ("ext@otro.org", "activo/maquetador")]
    assert len([a for a in log if a["field"] == "secciones" and a["target"] == "ext@otro.org"]) == 1
    # el dado de alta entra directo (sin esperar aprobación), con su rol, y se rellena el último acceso
    m = me(c, "tok-ext")
    assert (m["status"], m["roles"]) == ("activo", ["redactor", "maquetador"])
    assert appmod.PAGES.get_user("ext@otro.org")["last_access"] is not None
    assert c.get(f"/pages/{KEY}", headers=H("tok-ext")).status_code == 200


def test_alta_validaciones_y_permisos(env):
    c, mp = env
    mp.setenv("ALLOWED_EMAIL_DOMAINS", "example.com")
    admin_env(c, mp)
    me(c, "tok-ana")
    assert c.post("/users", json={"emails": ["x@y.org"]}, headers=H("tok-ana")).status_code == 403
    assert c.post("/users", json={"emails": ["x@y.org"]}).status_code == 401
    assert c.post("/users", json={"emails": ["x@y.org"]}, headers=H("tok-ext")).status_code == 403  # no registrado
    assert c.post("/users", json={"emails": ["x@y.org"], "role": "jefe"}, headers=H("tok-root")).status_code == 422
    assert c.post("/users", json={"emails": []}, headers=H("tok-root")).status_code == 422
    assert c.post("/users", json={"emails": [f"u{i}@y.org" for i in range(201)]}, headers=H("tok-root")).status_code == 422
    r = c.post("/users", json={"emails": ["x@y.org"]}, headers=H("tok-root")).json()  # rol por defecto: redactor
    assert r["created"][0]["role"] == "redactor"
    for m_, path in (("delete", "/users/x@y.org"),):
        assert getattr(c, m_)(path, headers=H("tok-ana")).status_code == 403
        assert getattr(c, m_)(path).status_code == 401


def test_borrado_solo_de_quien_nunca_entro(env):
    c, mp = env
    admin_env(c, mp)
    c.post("/users", json={"emails": ["ext@otro.org", "mal@otro.org"]}, headers=H("tok-root"))
    assert c.delete("/users/nadie@otro.org", headers=H("tok-root")).status_code == 404
    r = c.delete("/users/MAL@otro.org", headers=H("tok-root"))
    assert r.status_code == 200 and appmod.PAGES.get_user("mal@otro.org") is None
    assert any(a["field"] == "baja" and a["target"] == "mal@otro.org" and a["actor"] == "root@otro.org" for a in c.get("/users/audit", headers=H("tok-root")).json()["audit"])
    me(c, "tok-ext")  # entra
    r = c.delete("/users/ext@otro.org", headers=H("tok-root"))
    assert r.status_code == 409 and r.json()["detail"]["code"] == "has_entered"
    assert appmod.PAGES.get_user("ext@otro.org") is not None
    assert c.patch("/users/ext@otro.org", json={"status": "desactivado"}, headers=H("tok-root")).status_code == 200  # se desactiva, no se borra
    # quien se quitó sigue sin poder entrar
    assert me(c, "tok-ext")["status"] == "desactivado"


def test_borrado_respeta_ultimo_admin_y_a_si_mismo(env):
    c, mp = env
    admin_env(c, mp)
    # root ya entró: no se puede borrar (ni a sí mismo)
    assert c.delete("/users/root@otro.org", headers=H("tok-root")).status_code == 409
    # admin que nunca entró: se puede quitar si hay otro admin activo; si fuera el último, la regla lo impide
    appmod.PAGES.add_users("root@otro.org", ["nuevo@otro.org"], "admin")
    assert c.delete("/users/nuevo@otro.org", headers=H("tok-root")).status_code == 200
    with appmod.PAGES._tx() as conn:
        conn.execute("UPDATE users SET last_access = NULL WHERE email = 'root@otro.org'")
    with pytest.raises(ps.Conflict) as e:
        appmod.PAGES.delete_user("alguien@x.org", "root@otro.org")
    assert e.value.extra["code"] == "last_admin"

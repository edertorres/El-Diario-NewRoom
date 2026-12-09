"""Modo maquetador con designcraft-cli: colocar un PDF y una JPG, acortar, mover, redimensionar, quitar y recolocar; exportar y
reabrir; y los endpoints /me y /layout/* con su control de roles (403 sin rol de maquetador)."""
import json
import os
import sys
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest
from PIL import Image, ImageDraw

os.environ.setdefault("DC_BIN", "/home/eder/.local/bin/designcraft-cli")
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import designcraft_engine as eng  # noqa: E402
import layout_ops as lo  # noqa: E402

TEMPLATE = ROOT / "tests" / "fixtures" / "layout_page.designcraft"
pytestmark = pytest.mark.skipif(not (TEMPLATE.exists() and Path(eng.DC_BIN).exists()), reason="designcraft-cli o plantilla no disponibles")

PDF_AD, JPG_AD = "AVISO_FERRETERIA.pdf", "AVISO_X.jpg"


def _make_ad(path: Path, w_pt: float, h_pt: float, color):
    im = Image.new("RGB", (round(w_pt * 300 / 72), round(h_pt * 300 / 72)), color)
    ImageDraw.Draw(im).rectangle([10, 10, im.width - 10, im.height - 10], outline=(160, 0, 0), width=14)
    if path.suffix == ".pdf":
        im.save(path, resolution=300)
    else:
        im.save(path, dpi=(300, 300))


@pytest.fixture()
def job(tmp_path):
    (tmp_path / "ads").mkdir()
    (tmp_path / "base.designcraft").write_bytes(TEMPLATE.read_bytes())
    _make_ad(tmp_path / "ads" / PDF_AD, 369, 425, (250, 230, 120))  # 3 columnas x 15 cm
    _make_ad(tmp_path / "ads" / JPG_AD, 113, 227, (150, 220, 250))  # 1 columna x 8 cm
    ctx = lo.read_context(tmp_path / "base.designcraft", {n: tmp_path / "ads" / n for n in (PDF_AD, JPG_AD)})
    return tmp_path, ctx


def run(job, ops, page=7, texts=None):
    d, ctx = job
    return lo.run_job(d, ctx, page, ops, texts, d / "p.png")


def frame(res, key):
    return next(f for f in res["frames"] if f["ref"] == key or f["label"] == key)


def test_context_reads_real_template(job):
    _, ctx = job
    assert len(ctx["frames"]) == 28 and ctx["pages"] == 1
    g = ctx["geo"]
    assert g["width"] == pytest.approx(807.87, abs=0.01) and g["gutter"] == pytest.approx(14.15, abs=0.01)
    assert len(g["design_cols"]) == 15
    labels = {f["label"] for f in ctx["frames"]}
    assert {"TEXTO1", "TEXTO2", "FOTO1", "TITULO1"} <= labels
    assert ctx["ads"][PDF_AD]["w"] == pytest.approx(369, abs=0.5) and ctx["ads"][PDF_AD]["kind"] == "pdf"
    assert ctx["ads"][JPG_AD]["h"] == pytest.approx(227, abs=0.5) and ctx["ads"][JPG_AD]["dpi"] == 300
    assert ctx["ads"][PDF_AD]["label"] == "AVISO_FERRETERIA" and lo.ad_label("AVISO 3 col.png") == "AVISO_3_col" and lo.ad_label("AVISO1.pdf") == "AVISO_1"
    assert lo.is_ad_file("aviso_x.JPG") and not lo.is_ad_file("FOTO1.jpg") and not lo.is_ad_file("AVISO.designcraft")


def test_place_pdf_and_jpg_at_the_foot_outer_side_shortening_what_they_cover(job):
    res = run(job, [{"op": "placeAd", "file": PDF_AD}, {"op": "placeAd", "file": JPG_AD}])
    area = res["geo"]["area"]
    pdf, jpg = frame(res, f"ad:{PDF_AD}"), frame(res, f"ad:{JPG_AD}")
    # página 7 (impar): el primero pegado a la derecha y al pie; el segundo, a su izquierda en la misma franja
    assert pdf["rect"][2] == pytest.approx(area[2], abs=0.05) and pdf["rect"][3] == pytest.approx(area[3], abs=0.05)
    assert pdf["rect"][2] - pdf["rect"][0] == pytest.approx(367.1, abs=0.1) and pdf["rect"][3] - pdf["rect"][1] == pytest.approx(420, abs=0.05)
    assert jpg["rect"][3] == pytest.approx(area[3], abs=0.05) and jpg["rect"][2] == pytest.approx(pdf["rect"][0] - res["geo"]["gutter"], abs=0.05)
    assert jpg["rect"][3] - jpg["rect"][1] == pytest.approx(228, abs=0.05)
    assert pdf["label"] == "AVISO_FERRETERIA" and jpg["label"] == "AVISO_X" and pdf["ad"] and jpg["ad"]
    # la foto que tapaba el aviso se acorta hasta (tope del aviso - medianil) en la retícula; los demás quedan en revisión
    top = pdf["rect"][1] - res["geo"]["gutter"]
    foto = frame(res, "FOTO1")
    assert foto["rect"][3] == pytest.approx(648, abs=0.01) and foto["rect"][3] <= top and (foto["rect"][3] - 36) % 12 == 0
    assert frame(res, "CHIMENEA1")["rect"][3] == pytest.approx(648, abs=0.01)
    assert {r["label"] for r in res["reviews"]} >= {"TEXTO2", "TITULO2", "LEYENDA1"}
    assert any(r["reason"] == "el aviso tapa TEXTO2" for r in res["reviews"])
    assert all(f["review"] for f in res["frames"] if f["label"] == "TEXTO2")
    assert [a["placed"] for a in res["ads"]] == [True, True] and res["ads"][0]["cols"] == 3 and res["ads"][1]["cols"] == 1
    assert (job[0] / "p.png").stat().st_size > 10_000


def test_left_side_on_even_pages(job):
    res = run(job, [{"op": "placeAd", "file": PDF_AD}], page=8)
    pdf = frame(res, f"ad:{PDF_AD}")
    assert pdf["rect"][0] == pytest.approx(res["geo"]["area"][0], abs=0.05) and res["geo"]["outer"] == "left"


def test_exported_designcraft_keeps_labels_ads_embedded_and_text_wrap(job):
    d, ctx = job
    run(job, [{"op": "placeAd", "file": PDF_AD}])
    out = d / "cur.designcraft"
    with zipfile.ZipFile(out) as z:
        doc = json.loads(z.read("document.json"))
        assets = [n for n in z.namelist() if n.startswith("assets/")]
    items = {i["id"]: i for i in doc["spreads"][0]["items"]}
    labels = {i["label"] for i in items.values() if i.get("label")}
    assert {"TEXTO1", "TEXTO2", "FOTO1", "TITULO1", "AVISO_FERRETERIA"} <= labels
    ad = next(i for i in items.values() if i.get("label") == "AVISO_FERRETERIA")
    assert ad["name"] == "AVISO_FERRETERIA" and ad["wrap"]["mode"] == "boundingBox"
    g = ctx["geo"]["gutter"]
    assert ad["wrap"]["offsets"] == pytest.approx([g, g, 0, g], abs=0.001)  # un medianil hacia arriba y a los lados
    assert ad["content"]["type"] == "graphic" and ad["content"]["asset"] is not None
    assert assets, "el aviso va incrustado en el .designcraft"
    # reabrir el resultado como plantilla: el aviso ya cuenta como colocado y se ve en el render
    sub = d / "reopen"
    (sub / "ads").mkdir(parents=True)
    (sub / "base.designcraft").write_bytes(out.read_bytes())
    for n in (PDF_AD, JPG_AD):
        (sub / "ads" / n).write_bytes((d / "ads" / n).read_bytes())
    ctx2 = lo.read_context(sub / "base.designcraft", {n: sub / "ads" / n for n in (PDF_AD, JPG_AD)})
    placed = [f for f in ctx2["frames"] if f["ad"]]
    assert [f["label"] for f in placed] == ["AVISO_FERRETERIA"]
    res2 = lo.run_job(sub, ctx2, 7, [], None, sub / "p.png")
    pa = {a["file"]: a for a in res2["ads"]}
    assert pa[PDF_AD]["placed"] and not pa[JPG_AD]["placed"]
    with pytest.raises(lo.LayoutError, match="ya está colocado"):
        lo.run_job(sub, ctx2, 7, [{"op": "placeAd", "file": PDF_AD}], None, sub / "p.png")
    res3 = lo.run_job(sub, ctx2, 7, [{"op": "placeAd", "file": JPG_AD}], None, sub / "p.png")  # el segundo se apila junto al que ya estaba
    assert frame(res3, f"ad:{JPG_AD}")["rect"][2] == pytest.approx(frame(res3, placed[0]["ref"])["rect"][0] - ctx2["geo"]["gutter"], abs=0.05)


def test_move_and_resize_snap_to_columns_and_grid_and_alt_disables_it(job):
    res = run(job, [{"op": "resize", "ref": "29", "rect": [200.0, 757.0, 395.0, 811.0]}])
    f = frame(res, "29")  # frame 29: 2.º tramo de TEXTO1
    assert f["rect"][1] == pytest.approx(756, abs=0.01) and f["rect"][3] == pytest.approx(816, abs=0.01)
    edges = res["geo"]["edges"]
    assert any(abs(f["rect"][0] - e) < 0.01 for e in edges) and any(abs(f["rect"][2] - e) < 0.01 for e in edges)
    free = run(job, [{"op": "resize", "ref": "29", "rect": [200.0, 757.0, 395.0, 811.0], "snap": False}])
    assert frame(free, "29")["rect"] == pytest.approx([200.0, 757.0, 395.0, 811.0], abs=0.02)
    mv = run(job, [{"op": "move", "ref": "25", "rect": [31.0, 230.5, 999.0, 999.0]}])  # mover conserva el tamaño
    orig = next(x for x in job[1]["frames"] if x["ref"] == "25")["rect"]
    m = frame(mv, "25")["rect"]
    assert m[2] - m[0] == pytest.approx(orig[2] - orig[0], abs=0.02) and m[3] - m[1] == pytest.approx(orig[3] - orig[1], abs=0.02)
    assert m[0] == pytest.approx(job[1]["geo"]["left"], abs=0.02) and (m[1] - 36) % 12 == pytest.approx(0, abs=0.02)
    # mover un aviso vuelve a acortar lo que tapa en su nueva posición
    base_foto = frame(run(job, [{"op": "placeAd", "file": JPG_AD}]), "FOTO1")["rect"][3]
    moved = run(job, [{"op": "placeAd", "file": JPG_AD}, {"op": "move", "ref": f"ad:{JPG_AD}", "rect": [420.0, 620.0, 600.0, 900.0]}])
    assert frame(moved, "FOTO1")["rect"][3] == pytest.approx(600, abs=0.01) and 600 < base_foto


def test_photo_is_reframed_with_fill_when_shortened(job):
    d, _ = job
    run(job, [{"op": "placeAd", "file": PDF_AD}])
    doc = json.loads(zipfile.ZipFile(d / "cur.designcraft").read("document.json"))
    foto = next(i for i in doc["spreads"][0]["items"] if i.get("label") == "FOTO1")
    sx = foto["content"]["xf"][0]
    assert sx > 0  # el contenido sigue ahí, escalado para cubrir el marco más corto (fill)


def test_remove_ad_restores_what_it_shortened_and_auto_arrange_resets_manual_changes(job):
    orig_foto = next(f for f in job[1]["frames"] if f["label"] == "FOTO1")["rect"]
    res = run(job, [{"op": "placeAd", "file": PDF_AD}, {"op": "removeAd", "ref": f"ad:{PDF_AD}"}])
    assert frame(res, "FOTO1")["rect"] == pytest.approx(orig_foto, abs=0.02)
    assert not [f for f in res["frames"] if f["ad"]] and res["reviews"] == [] and [a["placed"] for a in res["ads"]] == [False, False]
    moved = [{"op": "placeAd", "file": JPG_AD}, {"op": "move", "ref": f"ad:{JPG_AD}", "rect": [100.0, 300.0, 300.0, 500.0]}]
    away = frame(run(job, moved), f"ad:{JPG_AD}")["rect"]
    res = run(job, moved + [{"op": "autoArrange"}])
    back, area = frame(res, f"ad:{JPG_AD}")["rect"], res["geo"]["area"]
    assert away[0] < 200 and back[2] == pytest.approx(area[2], abs=0.05) and back[3] == pytest.approx(area[3], abs=0.05)
    with pytest.raises(lo.LayoutError):
        run(job, [{"op": "volar"}])
    with pytest.raises(lo.LayoutError):
        run(job, [{"op": "move", "ref": "9999", "rect": [1, 1, 50, 50]}])
    with pytest.raises(lo.LayoutError, match="no está en la carpeta"):
        run(job, [{"op": "placeAd", "file": "AVISO_NO.pdf"}])


def test_overset_counts_the_text_the_editors_wrote_that_no_longer_fits(job):
    texts = {"TEXTO1": "Texto de prueba del redactor, con **negrita** y más palabras para llenar el marco. " * 120, "TITULO1": "Un titular"}
    res = run(job, [], texts=texts)
    t1 = next(o for o in res["overset"] if o["label"] == "TEXTO1")
    assert t1["lines"] > 10 and t1["chars"] > 100
    assert all(o["label"] != "TITULO1" for o in res["overset"])
    assert lo._plain("=Intertítulo\n**negrita** y @@crédito\n\\=literal") == "Intertítulo\nnegrita y  crédito\n=literal"


def test_open_rejects_bad_template_and_unreadable_ads(tmp_path):
    bad = tmp_path / "x.designcraft"
    bad.write_bytes(b"no es un zip")
    with pytest.raises(lo.LayoutError, match="no es un .designcraft válido"):
        lo.read_context(bad, {})
    junk = tmp_path / "AVISO_ROTO.pdf"
    junk.write_bytes(b"%PDF-1.4 nada")
    with pytest.raises(lo.LayoutError):
        lo.measure_ad(junk)


# --------------------------------------------------------------------------- #
# Endpoints
# --------------------------------------------------------------------------- #
USERS = {
    "tok-ana": {"email": "ana@example.com", "name": "Ana", "email_verified": True},
    "tok-maq": {"email": "Maq@Example.com", "name": "Maquetador", "email_verified": True},
}


class _Userinfo(BaseHTTPRequestHandler):
    def do_GET(self):
        u = USERS.get((self.headers.get("Authorization") or "").replace("Bearer ", ""))
        self.send_response(200 if u else 401)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(u or {"error": "invalid_token"}).encode())

    def log_message(self, *a):
        pass


@pytest.fixture()
def client(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    import app as appmod
    import pages_store as ps
    srv = HTTPServer(("127.0.0.1", 0), _Userinfo)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    monkeypatch.setattr(appmod, "PAGES", ps.PageStore(tmp_path / "pages.db", tmp_path / "uploads"))
    monkeypatch.setattr(appmod, "USERINFO_URL", f"http://127.0.0.1:{srv.server_port}/userinfo")
    monkeypatch.setattr(appmod, "TEMP_BASE", tmp_path / "temp")
    (tmp_path / "temp").mkdir()
    # importación inicial de las listas antiguas (la tabla de usuarios arranca vacía)
    monkeypatch.setenv("MAQUETADOR_EMAILS", " maq@example.com , otro@example.com")
    monkeypatch.setenv("ALLOWED_EMAILS", "ana@example.com")
    monkeypatch.delenv("ALLOWED_EMAIL_DOMAINS", raising=False)
    monkeypatch.delenv("ADMIN_EMAILS", raising=False)
    appmod._token_cache.clear()
    yield TestClient(appmod.app), appmod, tmp_path
    srv.shutdown()


H_ANA, H_MAQ = {"Authorization": "Bearer tok-ana"}, {"Authorization": "Bearer tok-maq"}


def _open(c, tmp, headers=H_MAQ, key="2026-12-07|07", ads=None):
    d = tmp / "adsrc"
    d.mkdir(exist_ok=True)
    _make_ad(d / PDF_AD, 369, 425, (250, 230, 120))
    _make_ad(d / JPG_AD, 113, 227, (150, 220, 250))
    files = [("template", ("07.designcraft", TEMPLATE.read_bytes(), "application/octet-stream"))]
    for n in (ads or [PDF_AD, JPG_AD]):
        files.append(("ads", (n, (d / n).read_bytes(), "application/octet-stream")))
    return c.post("/layout/open", files=files, data={"page_key": key}, headers=headers)


def test_me_and_roles(client):
    c, _, _ = client
    assert c.get("/me").status_code == 401
    ana = c.get("/me", headers=H_ANA).json()
    assert (ana["email"], ana["name"], ana["roles"], ana["status"]) == ("ana@example.com", "Ana", ["redactor"], "activo")
    assert c.get("/me", headers=H_MAQ).json()["roles"] == ["redactor", "maquetador"]  # sin importar mayúsculas ni espacios en la lista


def test_layout_endpoints_need_the_maquetador_role(client):
    c, _, tmp = client
    assert _open(c, tmp, headers=H_ANA).status_code == 403
    assert _open(c, tmp, headers={}).status_code == 401
    opened = _open(c, tmp)
    assert opened.status_code == 200, opened.text
    job = opened.json()["jobId"]
    for path, data in ((f"/layout/{job}/apply", {"ops": "[]"}), (f"/layout/{job}/export", {"ops": "[]"})):
        assert c.post(path, data=data, headers=H_ANA).status_code == 403
        assert c.post(path, data=data).status_code == 401
    # solo un maquetador registra los avisos de la página
    assert c.put("/pages/2026-12-07%7C07", json={"avisos": [PDF_AD]}, headers=H_ANA).status_code == 403
    assert c.put("/pages/2026-12-07%7C07", json={"con_aviso": True}, headers=H_ANA).status_code == 200


def test_open_apply_export_flow_and_registry(client):
    c, appmod, tmp = client
    c.put("/pages/2026-12-07%7C07", json={"page_folder_id": "p7"}, headers=H_ANA)
    c.put("/pages/2026-12-07%7C07/stories/TEXTO1", json={"base_version": 0, "text": "Texto del redactor. " * 400}, headers=H_ANA)
    r = _open(c, tmp)
    body = r.json()
    job = body["jobId"]
    assert body["geo"]["outer"] == "right" and len(body["geo"]["columns"]) == 6 and not any(a["placed"] for a in body["ads"])
    assert set(body["thumbs"]) == {PDF_AD, JPG_AD}
    for url in [body["page"]["png"], *body["thumbs"].values()]:
        got = c.get("/" + url)
        assert got.status_code == 200 and got.headers["content-type"] == "image/png" and len(got.content) > 500
    assert body["page"]["pxWidth"] > 500
    assert any(o["label"] == "TEXTO1" for o in body["overset"]), "usa los textos guardados en el servidor"
    ops = [{"op": "placeAd", "file": PDF_AD}, {"op": "placeAd", "file": JPG_AD}]
    a = c.post(f"/layout/{job}/apply", data={"ops": json.dumps(ops)}, headers=H_MAQ).json()
    assert [x["placed"] for x in a["ads"]] == [True, True] and a["reviews"] and a["page"]["png"] != body["page"]["png"]
    assert c.get("/" + a["page"]["png"]).status_code == 200
    bad = c.post(f"/layout/{job}/apply", data={"ops": json.dumps([{"op": "placeAd", "file": "AVISO_NO.pdf"}])}, headers=H_MAQ)
    assert bad.status_code == 422 and "no está en la carpeta" in bad.json()["detail"]
    assert c.post(f"/layout/{job}/apply", data={"ops": "no json"}, headers=H_MAQ).status_code == 422
    ex = c.post(f"/layout/{job}/export", data={"ops": json.dumps(ops)}, headers=H_MAQ)
    assert ex.status_code == 200 and json.loads(ex.headers["X-Layout-Ads"]) == [PDF_AD, JPG_AD]
    out = tmp / "out.designcraft"
    out.write_bytes(ex.content)
    assert zipfile.ZipFile(out).read("mimetype").decode().strip() == eng.DC_MIMETYPE
    # el .designcraft exportado se convierte a IDML como cualquier plantilla (el aviso incrustado no depende de la carpeta del job)
    import shutil
    shutil.rmtree(appmod._jobs[job]["tmp_dir"] + "/ads")
    idml = tmp / "out.idml"
    eng.convert_designcraft_to_idml(out, idml)
    assert zipfile.is_zipfile(idml)
    # registro de la página: nombres de los avisos colocados
    put = c.put("/pages/2026-12-07%7C07", json={"avisos": [PDF_AD, JPG_AD], "con_aviso": True, "template_source": {"kind": "carpeta", "id": "f1", "name": "07.designcraft"}}, headers=H_MAQ)
    assert put.status_code == 200 and put.json()["avisos"] == [PDF_AD, JPG_AD]
    assert c.get("/pages/2026-12-07%7C07", headers=H_ANA).json()["avisos"] == [PDF_AD, JPG_AD]
    assert c.get("/editions/2026-12-07/summary", headers=H_ANA).json()["pages"][0]["avisos"] == [PDF_AD, JPG_AD]


def test_expired_job_and_bad_uploads(client):
    c, _, tmp = client
    assert c.post("/layout/" + "0" * 32 + "/apply", data={"ops": "[]"}, headers=H_MAQ).status_code == 410
    assert c.post("/layout/nope/apply", data={"ops": "[]"}, headers=H_MAQ).status_code == 422
    files = [("template", ("x.designcraft", TEMPLATE.read_bytes(), "application/octet-stream")), ("ads", ("FOTO1.jpg", b"x", "image/jpeg"))]
    r = c.post("/layout/open", files=files, headers=H_MAQ)
    assert r.status_code == 422 and "no es un aviso" in r.json()["detail"]
    r = c.post("/layout/open", files=[("template", ("x.designcraft", b"zzz", "application/octet-stream"))], headers=H_MAQ)
    assert r.status_code == 422
    assert c.post("/layout/open", files=[("template", ("x.designcraft", TEMPLATE.read_bytes(), "x"))], data={"page_key": "mal"}, headers=H_MAQ).status_code == 422
    assert not any((tmp / "temp").iterdir()), "los jobs fallidos no dejan carpetas"

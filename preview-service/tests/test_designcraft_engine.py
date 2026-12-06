import os
import re
import shutil
import subprocess
import sys
import time
import zipfile
from pathlib import Path

import pytest

os.environ.setdefault("DC_BIN", "/home/eder/.local/bin/designcraft-cli")
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import designcraft_engine as eng  # noqa: E402

IDML = ROOT.parent / "4.idml"
BODY_STORY = "u209"  # TEXTO2 -> frame 52 en DesignCraft


pytestmark = pytest.mark.skipif(
    not (IDML.exists() and Path(eng.DC_BIN).exists()),
    reason="designcraft-cli o 4.idml no disponibles",
)


def _frame(result, label):
    return next(f for f in result["frames"] if f["label"] == label)


def test_template_capacity_and_underfill(tmp_path):
    t0 = time.time()
    r = eng.analyze(IDML, [], "template", out_dir=tmp_path)
    assert time.time() - t0 < 3

    f = _frame(r, "TEXTO2")
    assert f["frameIds"] == [52] and f["storyId"] == 7
    assert f["chars"] == 1125
    # capacidad con la estructura de la plantilla (3 párrafos con un intertítulo, todo con su estilo real): ~1135.
    # Con texto de un solo párrafo la real es ~1330 (ver test_capacity_matches_real_spanish_text)
    assert f["capacityChars"] == pytest.approx(1135, rel=0.06)
    assert f["status"] == "ok"
    assert _frame(r, "TENGALO")["status"] == "underfill"
    assert f["oversetChars"] == 0
    assert f["page"] == 0
    x0, y0, x1, y1 = f["bounds"]
    page = r["pages"][0]
    assert 0 <= x0 < x1 <= page["width"] and 0 <= y0 < y1 <= page["height"]

    # historia encadenada en 4 frames
    body = _frame(r, "TEXTO1")
    assert len(body["frameIds"]) == 4 and body["capacityChars"] > body["chars"]
    # historia vacía en la pasteboard
    assert _frame(r, "SOBRANTES")["status"] == "empty"
    # el sumario ya viene desbordado en la plantilla
    assert _frame(r, "SUMARIO")["status"] == "overflow"


def test_png_and_pdf_exist(tmp_path):
    r = eng.analyze(IDML, [], "page", out_dir=tmp_path)
    assert len(r["pages"]) == 1
    png = tmp_path / r["pages"][0]["png"]
    assert png.stat().st_size > 1000 and png.read_bytes()[:4] == b"\x89PNG"
    assert r["pages"][0]["pxWidth"] == round(r["pages"][0]["width"] * eng.RENDER_SCALE)
    pdf = tmp_path / r["pdf"]
    assert pdf.read_bytes()[:5] == b"%PDF-"


def test_injected_long_text_overflows(tmp_path):
    long_idml = tmp_path / "long.idml"
    word_text = " ".join(["palabra"] * 600)
    with zipfile.ZipFile(IDML) as zin, zipfile.ZipFile(long_idml, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename == f"Stories/Story_{BODY_STORY}.xml":
                xml = data.decode("utf-8")
                xml, n = re.subn(r"<Content>.*?</Content>", f"<Content>{word_text}</Content>", xml, count=1, flags=re.S)
                assert n == 1
                data = xml.encode("utf-8")
            zout.writestr(item, data)
    r = eng.analyze(long_idml, [], "page", out_dir=tmp_path / "out")
    f = _frame(r, "TEXTO2")
    assert f["status"] == "overflow"
    assert f["oversetChars"] > 0 and f["oversetWords"] > 0
    assert f["capacityChars"] == pytest.approx(1293, rel=0.1)
    assert f["fillPct"] > 100


def test_labels_replicate_find_script_label():
    order, labels, _ = eng._idml_story_info(IDML)
    assert labels["u209"] == "TEXTO2" and labels["u171"] == "TEXTO1"
    assert len(order) == 17


def test_analyze_endpoint_and_assets(tmp_path):
    fastapi_testclient = pytest.importorskip("fastapi.testclient")
    import app as app_module

    client = fastapi_testclient.TestClient(app_module.app)
    with open(IDML, "rb") as fh:
        res = client.post("/analyze", files={"file": ("4.idml", fh)}, data={"mode": "page", "fill_threshold": "0.9"})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["pdf"].startswith(f"assets/{body['jobId']}/")
    png = client.get("/" + body["pages"][0]["png"])
    assert png.status_code == 200 and png.headers["content-type"] == "image/png"
    assert client.get("/" + body["pdf"]).headers["content-type"] == "application/pdf"
    assert client.get(f"/assets/{body['jobId']}/..%2Finput.idml").status_code == 404
    assert client.get(f"/assets/{body['jobId']}/input.idml").status_code == 404
    assert client.get("/assets/..%2F/page-001.png").status_code == 404
    app_module._drop_job(body["jobId"], Path(app_module._jobs[body["jobId"]]["tmp_dir"]))


def _long_idml(tmp_path, words=600):
    long_idml = tmp_path / "long.idml"
    word_text = " ".join(["palabra"] * words)
    with zipfile.ZipFile(IDML) as zin, zipfile.ZipFile(long_idml, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename == f"Stories/Story_{BODY_STORY}.xml":
                xml = data.decode("utf-8")
                xml, n = re.subn(r"<Content>.*?</Content>", f"<Content>{word_text}</Content>", xml, count=1, flags=re.S)
                assert n == 1
                data = xml.encode("utf-8")
            zout.writestr(item, data)
    return long_idml


def test_marked_png_differs_from_clean_and_pdf_has_label(tmp_path):
    out = tmp_path / "out"
    r = eng.analyze(_long_idml(tmp_path), [], "page", out_dir=out)
    p = r["pages"][0]
    marked, clean = out / p["png"], out / p["pngClean"]
    assert p["pngClean"] == p["png"].replace(".png", "-clean.png")
    assert marked.read_bytes()[:4] == clean.read_bytes()[:4] == b"\x89PNG"
    assert marked.read_bytes() != clean.read_bytes()
    assert (p["pxWidth"], p["pxHeight"]) == eng._png_size(clean)
    assert r["pdf"] == "document.pdf" and r["pdfClean"] == "document-clean.pdf"
    pdftotext = shutil.which("pdftotext")
    if pdftotext:
        txt = subprocess.run([pdftotext, str(out / r["pdf"]), "-"], capture_output=True, text=True).stdout
        clean_txt = subprocess.run([pdftotext, str(out / r["pdfClean"]), "-"], capture_output=True, text=True).stdout
        # la etiqueta puede intercalarse con texto de la página: se comprueba por tokens
        assert "Faltan" in txt and re.search(r"\+\d+", txt)
        assert not re.search(r"\+\d+ car", clean_txt) and "Faltan" not in clean_txt
    else:
        assert (out / r["pdf"]).stat().st_size != (out / r["pdfClean"]).stat().st_size


def test_marks_endpoint_serves_clean_assets(tmp_path):
    fastapi_testclient = pytest.importorskip("fastapi.testclient")
    import app as app_module

    client = fastapi_testclient.TestClient(app_module.app)
    with open(IDML, "rb") as fh:
        res = client.post("/analyze", files={"file": ("4.idml", fh)}, data={"mode": "page", "fill_threshold": "0.9"})
    body = res.json()
    assert client.get("/" + body["pages"][0]["pngClean"]).headers["content-type"] == "image/png"
    assert client.get("/" + body["pdfClean"]).headers["content-type"] == "application/pdf"
    app_module._drop_job(body["jobId"], Path(app_module._jobs[body["jobId"]]["tmp_dir"]))


def test_relinked_photo_keeps_aspect_ratio(tmp_path):
    """Foto 2000x500 en un marco ~522x253: debe cubrir el marco sin deformarse (círculo redondo)."""
    from PIL import Image, ImageDraw

    src = tmp_path / "src"
    src.mkdir()
    img = Image.new("RGB", (2000, 500), (240, 240, 200))
    ImageDraw.Draw(img).ellipse((750, 0, 1250, 500), fill=(200, 30, 30))
    img.save(src / "FOTO1.jpg", quality=95)

    out = tmp_path / "out"
    r = eng.analyze(IDML, [src / "FOTO1.jpg"], "template", out_dir=out)
    p = r["pages"][0]
    clean = Image.open(out / p["pngClean"]).convert("RGB")
    k = p["pxWidth"] / p["width"]
    x0, y0, x1, y1 = (int(v * k) for v in (212.6, 376.2, 734.2, 629.5))  # marco de FOTO1
    crop = clean.crop((x0 + 4, y0 + 4, x1 - 4, y1 - 4))

    def is_red(px):
        return px[0] > 150 and px[1] < 90 and px[2] < 90

    w, h = crop.size
    cols = [x for x in range(w) if any(is_red(crop.getpixel((x, y))) for y in range(0, h, 4))]
    rows = [y for y in range(h) if any(is_red(crop.getpixel((x, y))) for x in range(0, w, 4))]
    assert cols and rows
    red_w, red_h = cols[-1] - cols[0] + 1, rows[-1] - rows[0] + 1
    # círculo: alto = frame (recortado arriba/abajo) y ancho ≈ alto; deformado sería ~0.25 o ~1.9
    assert red_w / red_h == pytest.approx(1.0, abs=0.06)
    # cubre el marco: sin franjas grises (relleno del marco K=65) en los bordes laterales
    assert crop.getpixel((2, h // 2)) != (127, 127, 127) and abs(crop.getpixel((2, h // 2))[0] - 240) < 10
    # centrado
    assert (cols[0] + cols[-1]) / 2 == pytest.approx(w / 2, abs=4)


def _captured_marks(tmp_path, monkeypatch, idml):
    scripts = []
    orig = eng._mark_script
    monkeypatch.setattr(eng, "_mark_script", lambda *a, **k: scripts.append(orig(*a, **k)) or scripts[-1])
    r = eng.analyze(idml, [], "page", out_dir=tmp_path / "out")
    return r, scripts[-1]


def test_label_text_is_visible_and_uses_own_swatches(tmp_path, monkeypatch):
    import json

    r, script = _captured_marks(tmp_path, monkeypatch, _long_idml(tmp_path))
    lines = script.split("\n")
    # swatches propios y estilo propio, sin heredar de la plantilla
    assert all(f'"{n}"' in script for n in (eng._SW_ROJO, eng._SW_AMBAR, eng._SW_BLANCO, eng._SW_NEGRO))
    assert "PV " not in script and eng.MARK_PARA_STYLE in script
    assert all(l.startswith(("swatch.create", "style.", "layer.new", "frame.create", "object.", "text.select", "type.char"))
               for l in lines)

    # la etiqueta ámbar y la roja existen y se dibujan con texto/fondo de contraste
    labels = {}
    for i, l in enumerate(lines):
        if l.startswith("frame.create") and '"content": "text"' in l:
            params = json.loads(l.split(" ", 1)[1])
            fill = json.loads(lines[i + 1].split(" ", 1)[1])["swatch"]
            fg = json.loads(lines[i + 6].split(" ", 1)[1])["attrs"]["fill"]
            labels[params["text"]] = (i, fill, fg)
    amber = next(v for t, v in labels.items() if t.startswith("Faltan"))
    red = next(v for t, v in labels.items() if t.startswith("+"))
    assert amber[1:] == (eng._SW_AMBAR, eng._SW_NEGRO) and red[1:] == (eng._SW_ROJO, eng._SW_BLANCO)

    # el texto de la etiqueta está en el PDF marcado (no desbordado/invisible)
    pdftotext = shutil.which("pdftotext")
    if pdftotext:
        txt = subprocess.run([pdftotext, str(tmp_path / "out" / r["pdf"]), "-"], capture_output=True, text=True).stdout
        # pdftotext intercala la etiqueta con el texto que la rodea: se comprueba por tokens
        assert "Faltan" in txt and re.search(r"\+4121", txt)

    # el CLI confirma el color de relleno y que el texto cabe en su frame
    idx = amber[0]
    probe = tmp_path / "probe.dc"
    probe.write_text(script + "\n" + "\n".join([
        f'text.select {{"story": "${idx}.story", "anchor": 0, "focus": 3}}',
        "type.selectionAttrs {}",
        f'story.get {{"story": "${idx}.story"}}',
    ]) + "\n")
    out = subprocess.run([eng.DC_BIN, "script", str(probe), "--in", str(_long_idml(tmp_path))],
                         capture_output=True, text=True, timeout=60).stdout
    res = json.loads(out[out.index("{"):])["results"]
    attrs, story = res[-2], res[-1]
    assert attrs["chars"]["fill"] == eng._SW_NEGRO
    assert attrs["chars"]["fontFamily"] == eng.MARK_FONT and attrs["chars"]["size"] == eng._LABEL_PT
    assert attrs["chars"]["tracking"] == 0 and attrs["paragraphStyle"] == eng.MARK_PARA_STYLE
    assert story["lines"] >= 1 and not story["overset"]


def test_labels_stay_inside_page(tmp_path, monkeypatch):
    import json

    _, script = _captured_marks(tmp_path, monkeypatch, _long_idml(tmp_path))
    r = eng.analyze(IDML, [], "page", out_dir=tmp_path / "o2")
    pw, ph = r["pages"][0]["width"], r["pages"][0]["height"]
    for l in script.split("\n"):
        if l.startswith("frame.create") and '"content": "text"' in l:
            x0, y0, x1, y1 = json.loads(l.split(" ", 1)[1])["rect"]
            assert 0 <= x0 < x1 <= pw and 0 <= y0 < y1 <= ph

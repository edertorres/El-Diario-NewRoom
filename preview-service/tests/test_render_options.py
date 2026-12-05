"""Optimización del refresco del editor: PDF y marcas bajo demanda, página única, WebP, caché de capacidad y
número de invocaciones del CLI."""
import json
import os
import sys
from pathlib import Path

import pytest

os.environ.setdefault("DC_BIN", "/home/eder/.local/bin/designcraft-cli")
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import designcraft_engine as eng  # noqa: E402

IDML = ROOT.parent / "4.idml"
needs_cli = pytest.mark.skipif(
    not (IDML.exists() and Path(eng.DC_BIN).exists()),
    reason="designcraft-cli o 4.idml no disponibles",
)
LIGHT = dict(pdf=False, marks=False, pages=[0], scale=1.25, fmt="webp")


@pytest.fixture
def cli_log(monkeypatch):
    """Registra cada invocación del CLI: [{cmds: [ids], raw: [args]}]."""
    log = []
    orig = eng._run_steps

    def spy(idml, steps):
        log.append({
            "cmds": [s for s in steps if not isinstance(s, eng._Raw)],
            "raw": [str(a) for s in steps if isinstance(s, eng._Raw) for a in s],
        })
        return orig(idml, steps)

    monkeypatch.setattr(eng, "_run_steps", spy)
    return log


def _is_probe(cmd) -> bool:
    """Sondeo de capacidad: sustituye el texto por (texto + relleno del motor)."""
    return cmd[0] == "story.replaceRange" and "gobernación de risaralda informó" in cmd[1]["text"].lower()


@pytest.fixture(scope="module")
def two_pages(tmp_path_factory):
    """4.idml con una segunda página (conserva las etiquetas)."""
    d = tmp_path_factory.mktemp("two")
    eng.convert_idml_to_designcraft(IDML, d / "a.designcraft")
    eng._run_cli(d / "a.designcraft", [("layout.pages.insert", {"count": 1}),
                                        ("file.save", {"path": str(d / "b.designcraft")})])
    eng.convert_designcraft_to_idml(d / "b.designcraft", d / "two.idml")
    return d / "two.idml"


@needs_cli
def test_refresh_without_pdf_or_marks_only_clean_page_webp(tmp_path):
    r = eng.analyze(IDML, [], "page", out_dir=tmp_path, **LIGHT)
    assert r["pdf"] is None and r["pdfClean"] is None
    assert not list(tmp_path.glob("*.pdf"))
    p = r["pages"][0]
    assert p["rendered"] and p["png"] == "" and p["pngClean"] == "page-001-clean.webp"
    assert (tmp_path / "page-001-clean.webp").read_bytes()[:4] == b"RIFF"
    assert not list(tmp_path.glob("page-*.png")) and not (tmp_path / "page-001.webp").exists()
    assert p["pxWidth"] == round(p["width"] * 1.25)
    assert (tmp_path / p["pngClean"]).stat().st_size < 250_000  # objetivo 100-200 KB (antes ~800 KB en PNG a escala 2)


@needs_cli
def test_webp_is_much_lighter_than_png(tmp_path):
    png = eng.analyze(IDML, [], "page", out_dir=tmp_path / "p", pdf=False, marks=False)
    webp = eng.analyze(IDML, [], "page", out_dir=tmp_path / "w", pdf=False, marks=False, fmt="webp")
    a = (tmp_path / "p" / png["pages"][0]["pngClean"]).stat().st_size
    b = (tmp_path / "w" / webp["pages"][0]["pngClean"]).stat().st_size
    assert b < a / 2


@needs_cli
def test_default_options_keep_full_output(tmp_path):
    """Sin opciones se mantiene el comportamiento anterior: PNG con y sin marcas y ambos PDF."""
    r = eng.analyze(IDML, [], "page", out_dir=tmp_path)
    p = r["pages"][0]
    assert p["png"] == "page-001.png" and p["pngClean"] == "page-001-clean.png" and p["rendered"]
    assert r["pdf"] == "document.pdf" and r["pdfClean"] == "document-clean.pdf"
    assert (tmp_path / "document.pdf").read_bytes()[:4] == b"%PDF"
    assert p["pxWidth"] == round(p["width"] * eng.RENDER_SCALE)


@needs_cli
def test_marks_on_demand_and_pdf_on_demand(tmp_path):
    state = {}
    light = eng.analyze(IDML, [], "page", out_dir=tmp_path / "a", state=state, pdf=False, marks=True, pages=[0], fmt="webp")
    p = light["pages"][0]
    assert p["png"] == "page-001.webp" and p["pngClean"] == "page-001-clean.webp"
    assert (tmp_path / "a" / "document.pdf").exists() is False
    # el PDF se genera bajo demanda desde el estado del análisis
    out = tmp_path / "a"
    marked = eng.export_pdf(IDML, light["_state"], out, clean=False)
    clean = eng.export_pdf(IDML, light["_state"], out, clean=True)
    assert (marked, clean) == ("document.pdf", "document-clean.pdf")
    assert (out / marked).read_bytes()[:4] == b"%PDF" and (out / clean).read_bytes()[:4] == b"%PDF"
    assert (out / marked).stat().st_size != (out / clean).stat().st_size  # el marcado lleva las etiquetas dibujadas


@needs_cli
def test_pdf_on_demand_includes_user_texts(tmp_path):
    r = eng.analyze(IDML, [], "page", out_dir=tmp_path, texts={"ANTETITULO": "ZXQWUNICO"}, **LIGHT)
    name = eng.export_pdf(IDML, r["_state"], tmp_path, clean=True)
    import subprocess
    txt = subprocess.run(["pdftotext", str(tmp_path / name), "-"], capture_output=True, text=True).stdout
    assert "ZXQWUNICO" in txt


@needs_cli
def test_single_page_render_on_multipage_document(tmp_path, two_pages, cli_log):
    r = eng.analyze(two_pages, [], "page", out_dir=tmp_path, pdf=False, marks=False, pages=[1], fmt="webp")
    assert [p["rendered"] for p in r["pages"]] == [False, True]
    assert r["pages"][0]["png"] == r["pages"][0]["pngClean"] == ""
    assert r["pages"][1]["pngClean"] == "page-002-clean.webp" and (tmp_path / "page-002-clean.webp").exists()
    assert not (tmp_path / "page-001-clean.webp").exists()
    assert r["pages"][0]["pxWidth"] > 0  # la geometría de las no renderizadas sigue disponible
    assert any("--page" in c["raw"] and "1" in c["raw"] for c in cli_log)
    assert not any("--all-pages" in c["raw"] for c in cli_log)
    # todas las páginas por defecto
    allp = eng.analyze(two_pages, [], "page", out_dir=tmp_path / "all", pdf=False, marks=False)
    assert [p["rendered"] for p in allp["pages"]] == [True, True]
    with pytest.raises(eng.DesignCraftError):
        eng.analyze(two_pages, [], "page", out_dir=tmp_path / "bad", pages=[5])


@needs_cli
def test_cli_invocations_and_capacity_cache(tmp_path, cli_log):
    state = {}
    first = eng.analyze(IDML, [], "page", out_dir=tmp_path / "a", state=state, **LIGHT)
    assert len(cli_log) <= 3  # inspect + textos originales + (render + lectura + sondeo)
    n_stories = len(first["frames"])
    assert len(state["cap"]) == n_stories

    # refresco con otro texto en UN marco: una sola invocación y solo se sondea ese marco
    cli_log.clear()
    st2 = {k: v for k, v in state.items() if k != "cap"}
    st2["cap"] = dict(state["cap"])
    texts = {f["label"]: "x" for f in first["frames"]}
    texts["TEXTO1"] = "Un párrafo de prueba para el cuerpo. " * 12
    # primera vez con textos de usuario para TODOS los marcos (como el editor): cambian respecto al original
    eng.analyze(IDML, [], "page", out_dir=tmp_path / "b", state=st2, texts=texts, **LIGHT)
    cli_log.clear()
    st3 = {k: v for k, v in st2.items() if k != "cap"}
    st3["cap"] = dict(st2["cap"])
    texts2 = dict(texts, TEXTO1=texts["TEXTO1"] + "Y más texto.")
    r = eng.analyze(IDML, [], "page", out_dir=tmp_path / "c", state=st3, texts=texts2, **LIGHT)
    assert len(cli_log) == 1
    probed = {c[1]["story"] for c in cli_log[0]["cmds"] if _is_probe(c)}
    t1 = next(f for f in r["frames"] if f["label"] == "TEXTO1")
    assert probed == {t1["storyId"]}

    # mismo texto otra vez: no se sondea nada y el resultado es idéntico
    cli_log.clear()
    st4 = {k: v for k, v in st3.items() if k != "cap"}
    st4["cap"] = dict(st3["cap"])
    r2 = eng.analyze(IDML, [], "page", out_dir=tmp_path / "d", state=st4, texts=texts2, **LIGHT)
    assert len(cli_log) == 1 and not any(_is_probe(c) for c in cli_log[0]["cmds"])
    key = ("label", "chars", "words", "capacityChars", "capacityWords", "oversetChars", "status")
    assert [[f[k] for k in key] for f in r2["frames"]] == [[f[k] for k in key] for f in r["frames"]]


@needs_cli
def test_cached_capacity_equals_fresh_measurement(tmp_path):
    """La caché no cambia las cifras: un análisis sin estado da lo mismo que uno que reutiliza capacidades."""
    texts = {"TEXTO1": "Una frase de prueba para medir. " * 20, "TITULO1": "Título corto de prueba"}
    state = {}
    eng.analyze(IDML, [], "page", out_dir=tmp_path / "a", state=state, texts=texts, **LIGHT)
    cached = eng.analyze(IDML, [], "page", out_dir=tmp_path / "b", state=state, texts=texts, **LIGHT)
    fresh = eng.analyze(IDML, [], "page", out_dir=tmp_path / "c", texts=texts, **LIGHT)
    key = ("label", "chars", "words", "capacityChars", "capacityWords", "oversetChars", "status")
    assert [[f[k] for k in key] for f in cached["frames"]] == [[f[k] for k in key] for f in fresh["frames"]]


@needs_cli
def test_capacity_cache_key_ignores_trailing_newlines(tmp_path, cli_log):
    """El texto original de DesignCraft acaba en "\\n" y el del editor no: miden igual y comparten caché."""
    state = {}
    first = eng.analyze(IDML, [], "page", out_dir=tmp_path / "a", state=state, **LIGHT)
    got0 = state["got0"]
    texts = {}
    for f in first["frames"]:
        t = got0[f["storyId"]]["text"]
        texts[f["label"]] = t.rstrip("\n")
    cli_log.clear()
    st = {k: v for k, v in state.items() if k != "cap"}
    st["cap"] = dict(state["cap"])
    eng.analyze(IDML, [], "page", out_dir=tmp_path / "b", state=st, texts=texts, **LIGHT)
    assert len(cli_log) == 1
    assert not any(_is_probe(c) for c in cli_log[0]["cmds"])


@needs_cli
def test_endpoints_pdf_on_demand_and_light_refresh(tmp_path):
    pytest.importorskip("fastapi")
    pytest.importorskip("multipart")
    from fastapi.testclient import TestClient
    import app as appmod

    c = TestClient(appmod.app)
    with open(IDML, "rb") as fh:
        first = c.post("/analyze", files={"file": ("a.idml", fh)}, data={"mode": "template"})
    assert first.status_code == 200, first.text
    jid = first.json()["jobId"]
    assert first.json()["pdf"] and first.json()["pages"][0]["png"].endswith("page-001.png")  # defecto: todo

    light = {"pdf": "false", "marks": "false", "pages": "0", "scale": "1.25", "format": "webp"}
    r = c.post("/preview-texts", data={"job_id": jid, "texts": json.dumps({"ANTETITULO": "ZXQWUNICO"}), **light})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["pdf"] is None and body["pdfClean"] is None and body["pages"][0]["png"] == ""
    img = c.get("/" + body["pages"][0]["pngClean"])
    assert img.status_code == 200 and img.headers["content-type"] == "image/webp"
    assert len(img.content) < 250_000
    assert c.get(f"/assets/{body['jobId']}/document.pdf").status_code == 404  # aún no existe

    # PDF bajo demanda (con y sin marcas) con los textos de ese análisis
    for clean, name in ((False, "document.pdf"), (True, "document-clean.pdf")):
        p = c.post("/pdf", data={"job_id": body["jobId"], "clean": str(clean).lower()})
        assert p.status_code == 200, p.text
        assert p.json()["pdf"] == f"assets/{body['jobId']}/{name}"
        dl = c.get("/" + p.json()["pdf"])
        assert dl.status_code == 200 and dl.content[:4] == b"%PDF"

    # job inexistente / id inválido
    assert c.post("/pdf", data={"job_id": "0" * 32, "clean": "true"}).status_code == 410
    assert c.post("/pdf", data={"job_id": "../x", "clean": "true"}).status_code == 422
    # opciones inválidas
    assert c.post("/preview-texts", data={"job_id": jid, "texts": "{}", "format": "gif"}).status_code == 422
    assert c.post("/preview-texts", data={"job_id": jid, "texts": "{}", "pages": "a"}).status_code == 422
    assert c.post("/preview-texts", data={"job_id": jid, "texts": "{}", "scale": "9"}).status_code == 422


@needs_cli
def test_endpoint_inherits_previous_images_for_unrendered_pages(tmp_path, two_pages):
    pytest.importorskip("fastapi")
    pytest.importorskip("multipart")
    from fastapi.testclient import TestClient
    import app as appmod

    c = TestClient(appmod.app)
    with open(two_pages, "rb") as fh:
        first = c.post("/analyze", files={"file": ("a.idml", fh)}, data={"mode": "page"})
    body = first.json()
    assert [p["rendered"] for p in body["pages"]] == [True, True]
    r = c.post("/preview-texts", data={"job_id": body["jobId"], "texts": json.dumps({"ANTETITULO": "Nuevo"}),
                                       "pages": "0", "marks": "false", "pdf": "false", "format": "webp"})
    out = r.json()
    p0, p1 = out["pages"]
    assert p0["rendered"] and p0["pngClean"].endswith("page-001-clean.webp")
    # la pág. 2 no se renderizó, pero conserva (en el job nuevo) su imagen anterior para mostrarla desactualizada
    assert not p1["rendered"] and p1["pngClean"].endswith("page-002-clean.png")
    assert c.get("/" + p1["pngClean"]).status_code == 200

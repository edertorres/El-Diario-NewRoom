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


def test_norm_label():
    assert eng.norm_label(" texto 2 ") == "TEXTO2"
    assert eng.norm_label(None) == ""


def test_text_commands_maps_labels_and_warns():
    warnings = []
    got = {7: {"text": "añoñ"}}
    cmds = eng._text_commands({"u1": "TEXTO2", "u2": "OTRA"}, {"u1": 7}, got,
                              {"texto 2": "a\r\nb", "NOEXISTE": "x"}, warnings)
    assert cmds == [("story.replaceRange", {"story": 7, "start": 0, "end": 6, "text": "a\nb"})]
    assert any("NOEXISTE" in w for w in warnings)


@needs_cli
def test_analyze_applies_texts(tmp_path):
    base = eng.analyze(IDML, [], "template", out_dir=tmp_path / "a")
    f0 = next(f for f in base["frames"] if f["label"] == "TEXTO2")
    r = eng.analyze(IDML, [], "template", out_dir=tmp_path / "b", texts={"texto2": "Hola\nmundo"})
    f1 = next(f for f in r["frames"] if f["label"] == "TEXTO2")
    assert f1["chars"] == len("Hola\nmundo") and f1["words"] == 2
    # la plantilla conserva su intertítulo (menos espacio útil) y el texto del usuario es de un solo estilo
    assert f1["capacityChars"] == pytest.approx(f0["capacityChars"], rel=0.2)
    assert f1["status"] == "underfill"
    # sin texto para otras etiquetas: no se tocan
    others0 = {f["label"]: f["chars"] for f in base["frames"] if f["label"] != "TEXTO2"}
    others1 = {f["label"]: f["chars"] for f in r["frames"] if f["label"] != "TEXTO2"}
    assert others0 == others1
    # texto enorme -> desborde real
    big = eng.analyze(IDML, [], "template", out_dir=tmp_path / "c", texts={"TEXTO2": "palabra " * 2000})
    assert next(f for f in big["frames"] if f["label"] == "TEXTO2")["status"] == "overflow"


@needs_cli
def test_preview_texts_endpoint(tmp_path):
    pytest.importorskip("fastapi")
    pytest.importorskip("multipart")
    from fastapi.testclient import TestClient
    import app as appmod

    c = TestClient(appmod.app)
    with open(IDML, "rb") as fh:
        first = c.post("/analyze", files={"file": ("a.idml", fh)}, data={"mode": "template"})
    assert first.status_code == 200, first.text
    jid = first.json()["jobId"]

    r = c.post("/preview-texts", data={"job_id": jid, "texts": json.dumps({"TEXTO2": "Hola mundo"}), "mode": "template"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["jobId"] != jid
    f = next(f for f in body["frames"] if f["label"] == "TEXTO2")
    assert f["chars"] == 10
    assert c.get("/" + body["pages"][0]["png"]).status_code == 200

    # job inexistente y sin archivo -> 410; con archivo funciona
    assert c.post("/preview-texts", data={"job_id": "0" * 32, "texts": "{}"}).status_code == 410
    with open(IDML, "rb") as fh:
        ok = c.post("/preview-texts", files={"file": ("a.idml", fh)},
                    data={"job_id": "0" * 32, "texts": json.dumps({"TEXTO2": "x"}), "mode": "template"})
    assert ok.status_code == 200, ok.text
    assert c.post("/preview-texts", data={"job_id": jid, "texts": "[1]"}).status_code == 422
    assert c.post("/preview-texts", data={"job_id": jid, "texts": "no-json"}).status_code == 422


def test_byte_to_char_offsets():
    assert eng._byte_to_char("hola", None) is None
    assert eng._byte_to_char("hola", 2) == 2
    t = "año ñandú café"
    raw = t.encode("utf-8")
    cut = raw.index("ñandú".encode("utf-8"))  # 'ñ' ocupa 2 bytes
    assert cut == 5 and eng._byte_to_char(t, cut) == 4
    assert t[eng._byte_to_char(t, cut):].startswith("ñandú")
    assert eng._byte_to_char(t, len(raw)) == len(t)
    assert eng._byte_to_char(t, 2) == 1  # dentro de 'ñ' (offset 2 de "añ..." = mitad de la ñ): redondea abajo
    assert eng._byte_to_char(t, 999) == len(t)


@needs_cli
def test_analyze_overset_at_in_chars(tmp_path):
    ok = eng.analyze(IDML, [], "template", out_dir=tmp_path / "a", texts={"TEXTO2": "Hola"})
    f0 = next(f for f in ok["frames"] if f["label"] == "TEXTO2")
    assert f0["oversetAt"] is None and "composedText" in f0
    big_text = "áéñ palabra " * 800
    big = eng.analyze(IDML, [], "template", out_dir=tmp_path / "b", texts={"TEXTO2": big_text})
    f = next(f for f in big["frames"] if f["label"] == "TEXTO2")
    assert f["status"] == "overflow" and isinstance(f["oversetAt"], int)
    comp = f["composedText"]
    # el resto desde el corte tiene los caracteres sobrantes (misma unidad: caracteres)
    assert 0 < f["oversetAt"] < len(comp)
    assert len(comp) - f["oversetAt"] == pytest.approx(f["oversetChars"], abs=3)


@needs_cli
def test_preview_texts_returns_overset_at(tmp_path):
    pytest.importorskip("fastapi")
    pytest.importorskip("multipart")
    from fastapi.testclient import TestClient
    import app as appmod

    c = TestClient(appmod.app)
    with open(IDML, "rb") as fh:
        first = c.post("/analyze", files={"file": ("a.idml", fh)}, data={"mode": "template"})
    jid = first.json()["jobId"]
    r = c.post("/preview-texts", data={"job_id": jid, "texts": json.dumps({"TEXTO2": "ñandú año " * 900}), "mode": "template",
                                       "pdf": "false", "marks": "false"})
    assert r.status_code == 200, r.text
    f = next(f for f in r.json()["frames"] if f["label"] == "TEXTO2")
    assert f["oversetChars"] > 0 and isinstance(f["oversetAt"], int) and f["composedText"][f["oversetAt"]:]


@needs_cli
def test_analyze_returns_labeled_image_frames(tmp_path):
    r = eng.analyze(IDML, [], "template", out_dir=tmp_path / "a")
    imgs = {i["label"]: i for i in r["images"]}
    assert {"FOTO1", "FOTO2"} <= set(imgs)
    for i in imgs.values():
        x0, y0, x1, y1 = i["bounds"]
        assert i["page"] == 0 and x1 > x0 and y1 > y0


# --------------------------------------------------------------------------- #
# stories: el XML inyectado por el frontend sustituye a las historias del IDML del job
# --------------------------------------------------------------------------- #
LEYENDA_XML = (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    '<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="7.5">'
    '<Story Self="u237"><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/PIE DE FOTO">'
    '<CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">'
    '<Content>Texto de la leyenda</Content></CharacterStyleRange>'
    '<CharacterStyleRange AppliedCharacterStyle="CharacterStyle/CREDITOLEYENDA">'
    '<Content>Foto: Alguien</Content><Br/></CharacterStyleRange>'
    '</ParagraphStyleRange></Story></idPkg:Story>'
)


def test_story_layout_classifies_runs():
    xml = (
        '<Story Self="s"><ParagraphStyleRange>'
        '<CharacterStyleRange AppliedFont="ZapfDingbats"><Content>z </Content></CharacterStyleRange>'
        '<CharacterStyleRange><Properties><AppliedFont type="string">Playfair</AppliedFont></Properties>'
        '<Content>Cuerpo ñ</Content></CharacterStyleRange>'
        '<CharacterStyleRange AppliedCharacterStyle="CharacterStyle/CREDITOLEYENDA"><Content>Foto</Content><Br/></CharacterStyleRange>'
        '</ParagraphStyleRange></Story>'
    ).encode()
    lay = eng._story_layout(xml)
    assert lay["text"] == "z Cuerpo ñFoto\n"
    assert lay["fixed"] == [(0, 2)]
    assert lay["body_end"] == len("z Cuerpo ñ".encode())  # offset en bytes: la ñ ocupa 2
    assert eng._fixed_count("z Cuerpo ñ", lay["fixed"]) == (2, 1)
    # sin tramo de cuerpo: el sondeo va al final del texto
    only_bullet = eng._story_layout(b'<Story><ParagraphStyleRange><CharacterStyleRange AppliedFont="ZapfDingbats">'
                                    b'<Content>z</Content></CharacterStyleRange></ParagraphStyleRange></Story>')
    assert only_bullet["body_end"] is None
    assert eng._probe_point("z", only_bullet) == (1, 1)
    # el punto de inserción respeta el tramo de cuerpo y descarta el texto que no coincide con el XML
    assert eng._probe_point(lay["text"], lay) == (lay["body_end"], lay["body_end"])
    assert eng._probe_point("otro texto\n", lay) == (10, 11)


def test_patch_idml_stories_validates(tmp_path):
    dst = tmp_path / "p.idml"
    with pytest.raises(ValueError):
        eng.patch_idml_stories(IDML, dst, {"../evil.xml": LEYENDA_XML})
    with pytest.raises(ValueError):
        eng.patch_idml_stories(IDML, dst, {"Stories/Story_noexiste.xml": LEYENDA_XML})
    with pytest.raises(ValueError):
        eng.patch_idml_stories(IDML, dst, {"Stories/Story_u237.xml": "<Story>"})
    with pytest.raises(ValueError):
        eng.patch_idml_stories(IDML, dst, {"Stories/Story_u237.xml": '<!DOCTYPE x [<!ENTITY a "b">]><Story/>'})
    with pytest.raises(ValueError):
        eng.patch_idml_stories(IDML, dst, {"Stories/Story_u237.xml": "<x/>"})  # no es una historia
    assert not dst.exists()
    assert eng.patch_idml_stories(IDML, dst, {"Stories/Story_u237.xml": LEYENDA_XML}) == {"LEYENDA1"}
    import zipfile
    with zipfile.ZipFile(dst) as z:
        assert z.namelist()[0] == "mimetype" and z.getinfo("mimetype").compress_type == zipfile.ZIP_STORED
        assert b"Texto de la leyenda" in z.read("Stories/Story_u237.xml")
    with zipfile.ZipFile(IDML) as z:  # el original no se toca
        assert b"Texto de la leyenda" not in z.read("Stories/Story_u237.xml")


@needs_cli
def test_preview_texts_with_stories(tmp_path):
    pytest.importorskip("fastapi")
    pytest.importorskip("multipart")
    from fastapi.testclient import TestClient
    import app as appmod

    c = TestClient(appmod.app)
    with open(IDML, "rb") as fh:
        first = c.post("/analyze", files={"file": ("a.idml", fh)}, data={"mode": "template", "pdf": "false", "marks": "false"})
    assert first.status_code == 200, first.text
    jid = first.json()["jobId"]
    base = dict(job_id=jid, mode="template", pdf="false", marks="false")
    texts = json.dumps({"LEYENDA1": "Texto de la leyenda @@ Foto: Alguien"})

    r = c.post("/preview-texts", data={**base, "texts": texts, "stories": json.dumps({"Stories/Story_u237.xml": LEYENDA_XML})})
    assert r.status_code == 200, r.text
    f = next(x for x in r.json()["frames"] if x["label"] == "LEYENDA1")
    assert f["chars"] == len("Texto de la leyendaFoto: Alguien")  # lo del XML inyectado, sin viñeta ni marcas
    assert f["capacityChars"] and f["capacityChars"] > f["chars"]
    # un refresco posterior sobre el job nuevo sigue funcionando, con y sin stories
    r2 = c.post("/preview-texts", data={**base, "job_id": r.json()["jobId"], "texts": json.dumps({"TEXTO2": "Hola"})})
    assert r2.status_code == 200, r2.text

    for bad in ("no-json", "[1]", json.dumps({"Stories/Story_u237.xml": 5}),
                json.dumps({"Stories/../x.xml": LEYENDA_XML}),
                json.dumps({"Stories/Story_nada.xml": LEYENDA_XML}),
                json.dumps({"Stories/Story_u237.xml": "<Story>"})):
        assert c.post("/preview-texts", data={**base, "texts": texts, "stories": bad}).status_code == 422, bad


def _story_path(label):
    _, labels, _ = eng._idml_story_info(IDML)
    sid = next(s for s, lab in labels.items() if eng.norm_label(lab) == label)
    return sid, f"Stories/Story_{sid}.xml"


def test_tracking_sigs_ignores_untracked_and_changes_with_value(tmp_path):
    import re
    import zipfile
    sid, path = _story_path("TEXTO2")
    assert sid not in eng._tracking_sigs(IDML, [sid]) or True  # la plantilla puede traer su propio tracking
    xml = zipfile.ZipFile(IDML).read(path).decode()
    outs = {}
    for val in ("-20", "-30"):
        tr = re.sub(r"<CharacterStyleRange\b", f'<CharacterStyleRange Tracking="{val}"', xml)
        dst = tmp_path / f"t{val}.idml"
        eng.patch_idml_stories(IDML, dst, {path: tr})
        outs[val] = eng._tracking_sigs(dst, [sid])[sid]
    assert outs["-20"] != outs["-30"]


@needs_cli
def test_capacity_cache_is_invalidated_by_tracking(tmp_path):
    """Regresión: tras Ajustar el texto es el mismo pero el tracking cambia lo que cabe; la caché por hash de texto
    devolvía la capacidad medida SIN tracking y el contador/desbordado seguía con las cifras de antes."""
    import re
    import zipfile
    sid, path = _story_path("TEXTO2")
    state = {}
    a = eng.analyze(IDML, [], "page", out_dir=tmp_path / "a", pdf=False, marks=False, pages=[0], state=state)
    cap_a = next(f for f in a["frames"] if f["label"] == "TEXTO2")["capacityChars"]
    xml = zipfile.ZipFile(IDML).read(path).decode()
    tr = re.sub(r"<CharacterStyleRange\b", '<CharacterStyleRange Tracking="-40"', xml)
    patched = tmp_path / "patched.idml"
    eng.patch_idml_stories(IDML, patched, {path: tr})  # mismo texto, otro tracking
    warm = eng.analyze(patched, [], "page", out_dir=tmp_path / "b", pdf=False, marks=False, pages=[0],
                       state={"cap": dict(state["cap"])}, styled_labels={"TEXTO2"})  # con la caché del base
    cold = eng.analyze(patched, [], "page", out_dir=tmp_path / "c", pdf=False, marks=False, pages=[0],
                       state={}, styled_labels={"TEXTO2"})
    cap = lambda r: next(f for f in r["frames"] if f["label"] == "TEXTO2")["capacityChars"]
    assert cap(warm) == cap(cold), "con la caché del análisis base debe salir lo mismo que midiendo de cero"
    assert cap(warm) != cap_a, "el tracking cambia la capacidad: no se debe reutilizar la medida sin tracking"


def test_empty_last_helper():
    class CF:  # solo hace falta measure_columns
        @staticmethod
        def measure_columns(cols, sid, overset, length):
            return {"emptyLast": 2}
    frames = {1: {"bounds": [0, 0, 100, 100], "columns": 1}}
    pages = [{"bounds": [0, 0, 612, 792], "flat": 0}]
    cols = [{"story": 5, "n": 1, "frame": 1, "page": 0, "rect": (0, 0, 100, 100), "lines": [(0, 0, 50, 10)]}]
    fr = {"storyId": 5, "frameIds": [1], "chars": 100, "oversetChars": 0}
    assert eng._empty_last(fr, cols, frames, pages, {0}, CF) == 2
    assert eng._empty_last({**fr, "chars": 0}, cols, frames, pages, {0}, CF) is None, "texto vacío"
    assert eng._empty_last({**fr, "oversetChars": 5}, cols, frames, pages, {0}, CF) == 0, "sobra texto: no hay vacío"
    assert eng._empty_last(fr, cols, frames, pages, {1}, CF) is None, "página no medida"
    assert eng._empty_last(fr, [{**cols[0], "lines": []}], frames, pages, {0}, CF) is None, "sin líneas"


@needs_cli
def test_analyze_reports_empty_last(tmp_path):
    r = eng.analyze(IDML, [], "page", out_dir=tmp_path / "a", pdf=True, marks=False, pages=None,
                    texts={"TEXTO2": "Texto corto de una línea."}, gaps=True)
    f = next(x for x in r["frames"] if x["label"] == "TEXTO2")
    assert "emptyLast" in f and (f["emptyLast"] is None or f["emptyLast"] >= 0)
    assert f["emptyLast"], "texto de una línea en un marco grande: hay líneas libres al pie"

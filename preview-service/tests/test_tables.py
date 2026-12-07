"""Tablas reales (<Table> en la historia): story_info/layout, geometría y filas que no caben, Ajustar sin falsas viudas e ida y vuelta
.designcraft. DesignCraft real con tests/fixtures/copyfit.idml (TEXTO1 = Story_u10); los XML de las historias con tabla los generó la app
(services/idmlEngine.ts, ver tests/tables.test.ts): tabla_xmls.json = texto con una tabla de encabezado (9 filas) entre párrafos;
tabla_larga_xmls.json = tabla de 140 filas que no cabe en el marco."""
import json
import os
import re
import shutil
import sys
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

os.environ.setdefault("DC_BIN", "/home/eder/.local/bin/designcraft-cli")
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import copyfit  # noqa: E402
import designcraft_engine as eng  # noqa: E402

FIX = ROOT / "tests" / "fixtures"
BASE = FIX / "copyfit.idml"
T1 = "Stories/Story_u10.xml"
needs_cli = pytest.mark.skipif(not (BASE.exists() and Path(eng.DC_BIN).exists()), reason="designcraft-cli o fixture no disponibles")


def _xmls(name):
    return json.loads((FIX / name).read_text(encoding="utf-8"))


def _patched(tmp_path, name):
    idml = tmp_path / "input.idml"
    xm = _xmls(name)
    done = eng.patch_idml_stories(BASE, idml, xm)
    return idml, xm, done


def _analyze(tmp_path, name):
    idml, xm, done = _patched(tmp_path, name)
    state: dict = {}
    r = eng.analyze(idml, [], "page", 0.9, out_dir=tmp_path, state=state, pdf=False, marks=False, pages=[0], scale=1, gaps=True, styled_labels=done)
    return idml, xm, state, next(f for f in r["frames"] if f["label"] == "TEXTO1")


def test_patch_accepts_styles_and_rejects_other_resources(tmp_path):
    xm = _xmls("tabla_xmls.json")
    assert "Resources/Styles.xml" in xm and 'Self="TableStyle/TABLA"' in xm["Resources/Styles.xml"]
    with pytest.raises(ValueError):
        eng.patch_idml_stories(BASE, tmp_path / "x.idml", {"Resources/Graphic.xml": "<a/>"})
    with pytest.raises(ValueError):
        eng.patch_idml_stories(BASE, tmp_path / "x.idml", {"Resources/Styles.xml": "<Story/>"})


def test_story_info_skips_table_cells_and_layout_counts_three_bytes(tmp_path):
    idml, xm, _ = _patched(tmp_path, "tabla_xmls.json")
    _, labels, texts = eng._idml_story_info(idml)
    t = texts["u10"]
    assert t.count(eng.TABLE_MARK) == 1 and "Municipio 3" not in t and "Registraduría" in t  # solo el marcador; título y fuente son texto
    lay = eng._story_layout(xm[T1].encode("utf-8"))
    assert lay["text"].count(eng.TABLE_MARK) == 1 and len(eng.TABLE_MARK.encode("utf-8")) == 3
    assert lay["tables"] == [{"header": 1, "body": 8, "footer": 0}]
    a, b = next(f for f in lay["fixed"] if lay["text"].encode("utf-8")[f[0]:f[1]] == eng.TABLE_MARK.encode("utf-8"))
    assert b - a == 3, "la tabla es texto fijo (no cuenta como cuerpo)"


@needs_cli
def test_table_renders_and_rows_fit(tmp_path):
    _, _, _, f = _analyze(tmp_path, "tabla_xmls.json")
    assert f["tableRows"] == 9 and f["tableOverset"] == 0
    assert f["status"] in ("ok", "underfill", "overflow")


@needs_cli
def test_long_table_reports_rows_that_do_not_fit(tmp_path):
    _, _, _, f = _analyze(tmp_path, "tabla_larga_xmls.json")
    assert f["tableRows"] == 141 and f["tableOverset"] > 0
    assert f["tableOverset"] < f["tableRows"]
    assert f["status"] == "overflow"


def test_without_tables_no_table_fields(tmp_path):
    if not (BASE.exists() and Path(eng.DC_BIN).exists()):
        pytest.skip("designcraft-cli o fixture no disponibles")
    idml = tmp_path / "plain.idml"
    shutil.copy(BASE, idml)
    r = eng.analyze(idml, [], "page", 0.9, out_dir=tmp_path, pdf=False, marks=False, pages=[0], scale=1)
    assert all("tableRows" not in f for f in r["frames"])


# ---------- Ajustar: las filas de la tabla no son líneas de texto ----------
def _line(text, y, x0=0.0, x1=100.0):
    words, x = [], x0
    for w in text.split():
        words.append((x, x + 5 * len(w), w))
        x += 5 * len(w) + 3
    return (x0, y, x1 if text.endswith("*") else x, y + 10, words)


def _tbox(y0, y1):
    return (0.0, y0, 100.0, y1, [], "T")


def _cols(*columns):
    return [{"story": 1, "n": i + 1, "frame": 1, "page": 0, "rect": (0, 0, 100, 200),
             "lines": [(_tbox(*l[1]) if l[0] == "T" else _line(l[0], l[1])) for l in col]} for i, col in enumerate(columns)]


def _paras(*texts):
    return [SimpleNamespace(idx=i, text=t) for i, t in enumerate(texts)]


def test_table_boxes_are_not_text_lines_nor_false_widows():
    # párrafo 0 (4 líneas, la última sola arriba de la col. 2 = viuda REAL), tabla (párrafo 1, sin texto), párrafo 2 de una línea
    # justo debajo de la tabla (sería "huérfana/viuda" falsa si la caja de la tabla se contara como una línea de otro párrafo)
    p = _paras("uno dos tres cuatro cinco seis siete ocho nueve diez once doce trece catorce", "", "fin de la nota")
    cols = _cols([("uno dos tres cuatro", 10), ("cinco seis siete ocho", 20), ("nueve diez once doce", 30), ("T", (40, 190))],
                 [("trece catorce", 10), ("T", (20, 60)), ("fin de la nota", 70)])
    got = [(b["kind"], b["column"]) for b in copyfit.story_breaks(cols, 1, p)]
    assert got == [("widow", 2)], "solo la viuda real; las cajas de la tabla no producen avisos"
    lp = copyfit.line_paragraphs(cols, 1, p)
    assert lp == [[0, 0, 0, -1], [0, -1, 2]]
    m = copyfit.measure_columns(cols, 1, 0, 100, p)
    assert m["lines"] == 5, "5 líneas de texto; las 2 cajas de tabla no cuentan"


def test_table_box_between_halves_of_a_paragraph_is_ignored():
    p = _paras("uno dos tres cuatro cinco seis", "", "otro párrafo distinto aparte")
    cols = _cols([("uno dos tres cuatro", 10), ("T", (30, 150))], [("cinco seis", 10), ("T", (20, 40)), ("otro párrafo distinto aparte", 50)])
    # el párrafo 0 se parte entre columnas con una tabla en medio: es viuda (cinco seis, sola en la col. 2); lo demás, nada
    assert [(b["kind"], b["column"]) for b in copyfit.story_breaks(cols, 1, p)] == [("widow", 2)]


@needs_cli
def test_copyfit_measures_with_table_without_false_breaks(tmp_path):
    idml, xm, state, f = _analyze(tmp_path, "tabla_xmls.json")
    assert f["breaks"] == [] and f["tableRows"] == 9
    res = copyfit.run(idml, state, {T1: xm[T1]}, [T1], None, 3, tmp_path, recipe={"uniform": 0})["results"][T1]
    assert res["status"] == "measured"
    b = res["before"]
    assert b["widows"] == 0 and b["orphans"] == 0 and b["syll"] == 0 and b["breaks"] == []
    # las celdas no se contaron como líneas de texto: 3+2+... párrafos de cuerpo y no ~50 líneas de tabla
    assert b["lines"] < 45
    # el tracking del texto no toca la tabla (sus párrafos no son candidatos) y el XML sigue siendo válido
    cand = copyfit.candidates(copyfit.parse_paragraphs(xm[T1]), copyfit.style_trackings(idml))
    paras = copyfit.parse_paragraphs(xm[T1])
    assert all("<Table " not in xm[T1][paras[i].start:paras[i].end] for i in cand)
    out = copyfit.apply_fit(xm[T1], {i: -10 for i in cand}, {})
    assert out.count("<Table ") == 1 and out.count("<Cell ") == xm[T1].count("<Cell ")


# ---------- ida y vuelta .designcraft (exportación a Drive) ----------
@needs_cli
def test_designcraft_roundtrip_keeps_the_table(tmp_path):
    idml, xm, _ = _patched(tmp_path, "tabla_xmls.json")
    dc = tmp_path / "out.designcraft"
    eng.convert_idml_to_designcraft(idml, dc)
    back = tmp_path / "back.idml"
    eng.convert_designcraft_to_idml(dc, back)
    _, _, texts = eng._idml_story_info(back)
    lab = {l: s for s, l in eng._idml_story_info(back)[1].items()}
    t = texts[lab["TEXTO1"]] if "TEXTO1" in lab else next(v for v in texts.values() if eng.TABLE_MARK in v)
    assert t.count(eng.TABLE_MARK) == 1
    with zipfile.ZipFile(back) as z:
        sx = "".join(z.read(n).decode("utf-8") for n in z.namelist() if n.startswith("Stories/"))
    assert sx.count("<Table ") == 1 and "Municipio 3" in sx
    r = eng.analyze(back, [], "page", 0.9, out_dir=tmp_path / "rt", pdf=False, marks=False, pages=[0], scale=1)
    f = next(x for x in r["frames"] if x["label"] == "TEXTO1")
    assert f.get("tableRows") == 9 and f.get("tableOverset") == 0

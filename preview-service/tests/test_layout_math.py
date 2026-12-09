"""Modo maquetador, cálculo puro (sin CLI): columnas comerciales, propuesta de tamaño, lado exterior, apilado, ajuste a columnas y
retícula, acortado con umbral de 3 líneas y líneas que sobran. Los casos de ajuste los comparte `tests/layoutMath.test.ts`."""
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import layout_math as lm  # noqa: E402

# Página de la plantilla real (1.designcraft, 15 columnas de diseño): 807,87 x 1133,86 pt, márgenes 29,76/49,6, medianil 14,15
GEO = lm.PageGeo(width=807.874015748, height=1133.858267716, left=29.763779527559, right=29.763779527559, top=49.606299212598,
                 bottom=49.606299212598, gutter=14.15, grid=12, grid_origin=36)
AREA = GEO.area


def approx(a, b, tol=0.01):
    return all(abs(x - y) <= tol for x, y in zip(a, b)) and len(a) == len(b)


def test_commercial_columns_of_the_real_page():
    cols = lm.commercial_columns(GEO)
    assert len(cols) == 6
    assert lm.column_width(GEO) == pytest.approx(112.93, abs=0.01)
    assert cols[0][0] == pytest.approx(29.76, abs=0.01) and cols[-1][1] == pytest.approx(778.11, abs=0.01)
    assert all(b[0] - a[1] == pytest.approx(14.15, abs=0.001) for a, b in zip(cols, cols[1:]))
    assert lm.span_width(3, GEO) == pytest.approx(367.10, abs=0.01)
    assert lm.span_width(6, GEO) == pytest.approx(AREA[2] - AREA[0], abs=0.001)


@pytest.mark.parametrize("width,cols", [(10, 1), (113, 1), (240, 2), (369, 3), (480, 4), (748, 6), (2000, 6)])
def test_nearest_commercial_columns(width, cols):
    assert lm.columns_for_width(width, GEO) == cols


@pytest.mark.parametrize("w,h,cols,height", [(113, 227, 1, 228), (369, 425, 3, 420), (748, 300, 6, 300)])
def test_proposal_for_1_3_and_6_columns(w, h, cols, height):
    p = lm.propose_size(w, h, GEO)
    assert p["cols"] == cols and p["note"] is None
    assert p["width"] == pytest.approx(lm.span_width(cols, GEO))
    assert p["height"] == height and p["height"] % 12 == 0


def test_proposal_warns_beyond_5_percent_and_forced_columns():
    p = lm.propose_size(400, 450, GEO)  # 3 col = 367 pt: se reduce un 8 %
    assert p["cols"] == 3 and p["note"] == "el aviso se reduce un 8 %"
    assert lm.propose_size(340, 300, GEO)["note"] == "el aviso se amplía un 8 %"
    f = lm.propose_size(369, 425, GEO, cols=2)
    assert f["cols"] == 2 and f["note"] == "el aviso se reduce un 35 %"
    assert lm.propose_size(113, 5000, GEO)["height"] <= AREA[3] - AREA[1]
    with pytest.raises(ValueError):
        lm.propose_size(0, 10, GEO)


def test_outer_side_right_on_odd_left_on_even():
    assert [lm.outer_side(n) for n in (1, 2, 7, 8)] == ["right", "left", "right", "left"]


def test_first_ad_sits_at_the_foot_on_the_outer_side():
    w, h = lm.span_width(3, GEO), 420
    r, fits = lm.find_slot(w, h, [], GEO, "right")
    assert fits and approx(r, [AREA[2] - w, AREA[3] - h, AREA[2], AREA[3]])
    r, fits = lm.find_slot(w, h, [], GEO, "left")
    assert fits and approx(r, [AREA[0], AREA[3] - h, AREA[0] + w, AREA[3]])


def test_two_ads_stack_inwards_in_the_same_strip_and_overflow_goes_above():
    w3, h = lm.span_width(3, GEO), 420
    a, _ = lm.find_slot(w3, h, [], GEO, "right")
    b, fits = lm.find_slot(lm.span_width(2, GEO), 300, [a], GEO, "right")
    assert fits and b[3] == pytest.approx(AREA[3]) and b[2] == pytest.approx(a[0] - GEO.gutter)
    c, fits = lm.find_slot(lm.span_width(2, GEO), 200, [a, b], GEO, "right")  # 3 + 2 + 2 columnas no caben en 6
    assert fits and c[3] == pytest.approx(a[1] - GEO.gutter) and c[2] == pytest.approx(AREA[2])
    assert not lm._hit(c, a, GEO.gutter) and not lm._hit(c, b, GEO.gutter)
    # lado izquierdo: se apila hacia la derecha
    la, _ = lm.find_slot(w3, h, [], GEO, "left")
    lb, _ = lm.find_slot(lm.span_width(2, GEO), 300, [la], GEO, "left")
    assert lb[0] == pytest.approx(la[2] + GEO.gutter)


def test_ad_that_does_not_fit_reports_it():
    big = [AREA[0], AREA[1], AREA[2], AREA[3]]
    _, fits = lm.find_slot(lm.span_width(2, GEO), 300, [big], GEO, "right")
    assert not fits


def _frames(**kw):
    base = {
        "T1": {"rect": [30, 100, 300, 900], "kind": "<text frame>", "label": "TEXTO1"},
        "T2": {"rect": [420, 100, 778, 1080], "kind": "<text frame>", "label": "TEXTO2"},
        "F1": {"rect": [420, 100, 778, 700], "kind": "<image>", "label": "FOTO1"},
        "L": {"rect": [420, 100, 778, 101], "kind": "<line>", "label": ""},
    }
    base.update(kw)
    return base


AD = [411.0, 664.25, 778.11, 1084.25]  # 3 columnas x 420 pt, al pie y a la derecha


def test_shorten_cuts_text_and_photos_at_the_ad_top_minus_gutter_on_the_grid():
    changes, reviews = lm.shorten_overlaps(_frames(), AD, GEO)
    # 664,25 - 14,15 = 650,1 -> a la retícula hacia abajo: 648
    assert changes["T2"] == [420, 100, 778, 648] and changes["F1"] == [420, 100, 778, 648]
    assert "T1" not in changes and "L" not in changes and reviews == []  # T1 no comparte ancho; las líneas no se tocan
    assert all((v[3] - 36) % 12 == 0 for v in changes.values())


def test_shorten_leaves_for_review_when_fewer_than_3_lines_remain_or_fully_covered():
    frames = _frames(
        S={"rect": [420, 630, 778, 900], "kind": "<text frame>", "label": "TEXTO3"},   # quedaría de 18 pt (< 36)
        C={"rect": [430, 800, 700, 1000], "kind": "<text frame>", "label": "TEXTO4"},  # tapado entero
        G={"rect": [430, 700, 700, 900], "kind": "<group>", "label": ""},
    )
    changes, reviews = lm.shorten_overlaps(frames, AD, GEO)
    assert "S" not in changes and "C" not in changes and "G" not in changes
    assert sorted(r["ref"] for r in reviews) == ["C", "G", "S"]
    assert {r["label"]: r["reason"] for r in reviews}["TEXTO3"] == "el aviso tapa TEXTO3"
    assert any(r["reason"] == "el aviso tapa marco G" for r in reviews)
    # exactamente 3 líneas (36 pt) sí se acorta
    ok, rv = lm.shorten_overlaps({"A": {"rect": [420, 612, 778, 900], "kind": "<text frame>", "label": "A"}}, AD, GEO)
    assert ok["A"][3] == 648 and rv == []


def test_shorten_skips_ads_the_ones_already_above_and_other_columns():
    frames = _frames(
        AV={"rect": [420, 700, 778, 1000], "kind": "<image>", "label": "AVISO_X", "ad": True},
        ARR={"rect": [420, 100, 778, 640], "kind": "<text frame>", "label": "ARRIBA"},  # termina antes de tope - medianil
        IZQ={"rect": [30, 800, 400, 1080], "kind": "<text frame>", "label": "IZQ"},     # otra columna (a la izquierda del aviso)
    )
    changes, reviews = lm.shorten_overlaps(frames, AD, GEO, skip=["T1"])
    assert "AV" not in changes and "ARR" not in changes and "IZQ" not in changes and reviews == []


def test_lines_over():
    assert lm.lines_over(0, 100, 5) == 0
    assert lm.lines_over(513, 2405, 72) == 16  # 33,4 caracteres por línea
    assert lm.lines_over(10, 0, 0) == 1


# --- ajuste a columnas y retícula (casos compartidos con el frontend) ---------------------------------------------------
SNAP = json.loads((ROOT.parent / "tests" / "fixtures" / "layout_snap_cases.json").read_text("utf-8"))


@pytest.mark.parametrize("case", SNAP["cases"], ids=[c["name"] for c in SNAP["cases"]])
def test_snap_cases(case):
    geo = lm.PageGeo(width=807.87, height=1133.86, left=29.76, right=29.76, top=49.6, bottom=49.6, gutter=14.15,
                     grid=SNAP["geo"]["grid"], grid_origin=SNAP["geo"]["gridOrigin"])
    got = lm.snap_rect(case["rect"], geo, case["mode"], edges=SNAP["edges"], tol=SNAP["tol"], which=case.get("which"))
    assert approx(got, case["expect"]), got


def test_column_edges_of_the_page_cover_commercial_design_columns_and_margins():
    geo = lm.PageGeo(**{**GEO.__dict__, "design_cols": [(198.61, 218.93)]})
    edges = lm.column_edges(geo)
    assert len(edges) == 14 and edges == sorted(edges)
    assert any(abs(e - 198.61) < 0.01 for e in edges) and any(abs(e - 29.76) < 0.01 for e in edges) and any(abs(e - 778.11) < 0.01 for e in edges)
    assert lm.snap_grid(505, GEO) == 504 and lm.snap_grid(505, GEO, "ceil") == 516 and lm.snap_grid(515.9, GEO, "floor") == 504

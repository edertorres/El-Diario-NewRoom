"""Huecos al pie de columna: lógica pura (column_gaps) e integración con el PDF del render (pdftotext)."""
import os
import re
import shutil
import sys
import zipfile
from pathlib import Path

import pytest

os.environ.setdefault("DC_BIN", "/home/eder/.local/bin/designcraft-cli")
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import designcraft_engine as eng  # noqa: E402

IDML = ROOT.parent / "4.idml"
PAGES = [{"bounds": [0, 0, 600, 800], "flat": 0}]


def _line(x0, y0, x1, y1):
    return (x0, y0, x1, y1)


def _col_lines(x0, x1, top, n, pitch=12.0):
    return [_line(x0, top + i * pitch, x1, top + i * pitch + 9) for i in range(n)]


def test_gap_in_first_column_when_story_continues():
    # un marco de 2 columnas (0-300 y 300-600), alto 100..400; la col. 1 acaba en y≈292, la 2 está llena
    frames = {1: {"bounds": [0, 100, 600, 400], "story": 9, "columns": 2}}
    col1 = _col_lines(5, 290, 100, 16)            # 16 líneas: última baja a 100+15*12+9 = 289
    col2 = _col_lines(305, 590, 100, 25)          # llena
    got = eng.column_gaps([col1 + col2], [0], {9: [1]}, frames, PAGES)
    assert got[9] == [{"column": 1, "lines": 9, "frameId": 1}]  # (400-289)/12 ≈ 9 líneas


def test_no_gap_when_column_is_full_or_it_is_the_last_one():
    frames = {1: {"bounds": [0, 100, 600, 400], "story": 9, "columns": 2}}
    full = _col_lines(5, 290, 100, 25)            # hasta 100+24*12+9 = 397: sin hueco
    last = _col_lines(305, 590, 100, 5)           # última columna con texto: nunca se avisa
    assert eng.column_gaps([full + last], [0], {9: [1]}, frames, PAGES)[9] == []
    # texto solo en la primera columna: la historia no continúa -> sin aviso
    assert eng.column_gaps([_col_lines(5, 290, 100, 10)], [0], {9: [1]}, frames, PAGES)[9] == []


def test_threaded_frames_number_columns_across_frames():
    frames = {1: {"bounds": [0, 100, 300, 400], "story": 9, "columns": 1},
              2: {"bounds": [300, 100, 600, 400], "story": 9, "columns": 1}}
    a = _col_lines(5, 290, 100, 20)               # termina en 100+19*12+9=337 -> hueco de 63 pt ≈ 5 líneas
    b = _col_lines(305, 590, 100, 25)
    got = eng.column_gaps([a + b], [0], {9: [1, 2]}, frames, PAGES)
    assert got[9] == [{"column": 1, "lines": 5, "frameId": 1}]


def test_smaller_overlapping_frame_takes_its_lines():
    # un recuadro de otra historia dentro de la columna 1 no cuenta como texto de la historia grande
    frames = {1: {"bounds": [0, 100, 600, 400], "story": 9, "columns": 2},
              2: {"bounds": [10, 300, 290, 400], "story": 5, "columns": 1}}
    col1 = _col_lines(5, 290, 100, 16)            # acaba en 289
    box = _col_lines(15, 280, 310, 3)             # dentro del recuadro (y 310-343)
    col2 = _col_lines(305, 590, 100, 25)
    got = eng.column_gaps([col1 + box + col2], [0], {9: [1], 5: [2]}, frames, PAGES)
    assert got[9][0]["column"] == 1 and got[9][0]["lines"] >= 8
    assert got[5] == []


def test_empty_column_before_text_is_a_gap_and_unanalyzed_pages_are_skipped():
    frames = {1: {"bounds": [0, 100, 300, 400], "story": 9, "columns": 1},
              2: {"bounds": [300, 100, 600, 400], "story": 9, "columns": 1}}
    got = eng.column_gaps([_col_lines(305, 590, 100, 25)], [0], {9: [1, 2]}, frames, PAGES)
    assert got[9][0]["column"] == 1 and got[9][0]["lines"] > 20
    # frames en una página que no está en el PDF: sin juicio
    far = {1: {"bounds": [0, 900, 300, 1200], "story": 9, "columns": 1}}
    assert eng.column_gaps([[]], [0], {9: [1]}, far, PAGES + [{"bounds": [0, 800, 600, 1600], "flat": 1}])[9] == []


pytestmark_int = pytest.mark.skipif(
    not (IDML.exists() and Path(eng.DC_BIN).exists() and shutil.which(eng.PDFTOTEXT_BIN)),
    reason="designcraft-cli, 4.idml o pdftotext no disponibles",
)


def _with_keep(src: Path, dst: Path, style: str) -> None:
    with zipfile.ZipFile(src) as zin, zipfile.ZipFile(dst, "w") as zout:
        for info in zin.infolist():
            data = zin.read(info.filename)
            if info.filename == "Resources/Styles.xml":
                s = data.decode()
                s = re.sub(r'(<ParagraphStyle Self="ParagraphStyle/%s"[^>]*?) Imported' % re.escape(style),
                           r'\1 KeepAllLinesTogether="true" KeepLinesTogether="true" Imported', s, count=1)
                data = s.encode()
            zout.writestr(info, data)


@pytestmark_int
def test_analyze_reports_gaps_caused_by_keep_options(tmp_path):
    plain = eng.analyze(IDML, [], "page", out_dir=tmp_path / "a", pdf=False, marks=False, pages=[0], gaps=True)
    assert all(f["gaps"] == [] for f in plain["frames"]), "sin reglas de separación no hay huecos"
    assert all(f["gapPages"] == [0] for f in plain["frames"])
    keep = tmp_path / "keep.idml"
    _with_keep(IDML, keep, "TEXTO PRINCIPAL")
    r = eng.analyze(keep, [], "page", out_dir=tmp_path / "b", pdf=False, marks=False, pages=[0], gaps=True)
    found = [g for f in r["frames"] for g in f["gaps"]]
    assert found, "KeepAllLinesTogether en el cuerpo deja huecos al pie de columna"
    assert all(set(g) == {"column", "lines", "frameId"} and g["lines"] >= 1 for g in found)
    off = eng.analyze(keep, [], "page", out_dir=tmp_path / "c", pdf=False, marks=False, pages=[0])
    assert all("gaps" not in f for f in off["frames"]), "sin gaps=True no se mide (ni se paga el PDF)"
    assert not (tmp_path / "b" / "_gaps.pdf").exists(), "el PDF auxiliar se borra"


@pytestmark_int
def test_gaps_with_full_pdf_matches_single_page(tmp_path):
    keep = tmp_path / "keep.idml"
    _with_keep(IDML, keep, "TEXTO PRINCIPAL")
    a = eng.analyze(keep, [], "page", out_dir=tmp_path / "a", pdf=False, marks=False, pages=[0], gaps=True)
    b = eng.analyze(keep, [], "page", out_dir=tmp_path / "b", pdf=True, marks=False, pages=[0], gaps=True)
    assert [f["gaps"] for f in a["frames"]] == [f["gaps"] for f in b["frames"]]

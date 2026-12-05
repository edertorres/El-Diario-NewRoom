"""La capacidad que reporta analyze() debe coincidir con la real medida con texto español.

Real = máximo de caracteres de un texto periodístico (tildes, ñ, mayúsculas, cifras) que cabe sin
overset, hallado con designcraft-cli. Regresión de: restar `length` (bytes UTF-8) a `oversetChars`
(caracteres), que inflaba la capacidad en el nº de letras con tilde del relleno, y de añadir el
relleno al final (heredaba el estilo de la última tirada y no el del texto reemplazado).
"""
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

# Texto de prueba DISTINTO del relleno del motor
REAL = (
    "El Concejo de Medellín aprobó este martes, por mayoría, el plan de inversiones para la próxima "
    "vigencia, que contempla más de 2,3 billones de pesos para movilidad, educación y salud. «No fue "
    "una decisión sencilla, pero era necesaria para garantizar que los recursos lleguen a los barrios "
    "que más lo necesitan», aseguró la secretaria de Hacienda, Ana María Restrepo. Según el último "
    "informe de la Contraloría, el 62 % de las obras en ejecución presenta retrasos superiores a seis "
    "meses, principalmente por la falta de licencias y la escasez de materiales. Los habitantes de la "
    "comuna 13 llevan años esperando la ampliación de la vía, que debía entregarse en 2022 y hoy sigue "
    "en etapa de diseño; algunos comerciantes ya hablan de pérdidas. "
) * 12


def _cut(n):
    t = REAL[:n]
    if REAL[n] != " ":
        t = t[: t.rfind(" ")]
    return t.rstrip()


def _overset(story, text):
    cur = eng._run_cli(IDML, [("story.get", {"story": story})])[0][0]
    res, _ = eng._run_cli(IDML, [
        ("story.replaceRange", {"story": story, "start": 0, "end": len(cur["text"].encode()), "text": text}),
        ("story.get", {"story": story}),
    ])
    return res[-1].get("oversetChars")


def _real_capacity(story, hi):
    lo = 1  # mayor n que cabe (búsqueda binaria; el desborde es monótono salvo saltos de línea)
    while lo < hi - 1:
        mid = (lo + hi) // 2
        if _overset(story, _cut(mid)):
            hi = mid
        else:
            lo = mid
    return len(_cut(lo))


def test_fit_capacity_counts_characters_not_bytes():
    text = "ñandú ñandú ñandú ñandú"
    off = len("ñandú ñandú ".encode())  # offset de overset en bytes UTF-8
    cap = eng._fit_capacity(text, off)
    assert cap == {"chars": 11, "words": 2}  # "ñandú ñandú" (con length en bytes saldrían más)
    assert eng._fit_capacity("hola mundo", None) == {"chars": 10, "words": 2}


def test_filler_follows_case_of_the_text():
    assert eng._filler_for("TÍTULO EN MAYÚSCULAS", 50).isupper()
    f = eng._filler_for("Un título normal", 200)
    assert not f.isupper() and "ó" in f


@needs_cli
@pytest.mark.parametrize("label,story,hi,tol", [
    ("TEXTO1", 12, 4500, 0.06),   # 4 columnas encadenadas; plantilla con 8 párrafos (se descuentan líneas)
    ("TEXTO2", 7, 2200, 0.06),
    ("LEYENDA1", 11, 400, 0.06),
    ("CHIMENEA", 10, 400, 0.06),
    ("TENGALO", 19, 700, 0.06),
])
def test_capacity_matches_real_spanish_text(tmp_path, label, story, hi, tol):
    r = eng.analyze(IDML, [], "template", out_dir=tmp_path)
    f = next(x for x in r["frames"] if x["label"] == label)
    assert f["storyId"] == story
    # Con el texto del usuario (1 párrafo) la capacidad se mide con ese texto y coincide con la real
    one = eng.analyze(IDML, [], "template", out_dir=tmp_path / "u", texts={label: _cut(60)})
    g = next(x for x in one["frames"] if x["label"] == label)
    real = _real_capacity(story, hi)
    assert g["capacityChars"] == pytest.approx(real, rel=tol), (label, g["capacityChars"], real)
    # La capacidad de la plantilla (con sus párrafos) no se aparta más de ~10 % de la real de 1 párrafo
    assert f["capacityChars"] == pytest.approx(real, rel=0.12), (label, f["capacityChars"], real)
    # palabras coherentes con los caracteres (~6 car/palabra en español)
    assert 4.5 <= g["capacityChars"] / g["capacityWords"] <= 7.5

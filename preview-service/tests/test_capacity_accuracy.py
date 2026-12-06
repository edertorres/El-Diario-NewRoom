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


# LEYENDA1, CHIMENEA y SUMARIO tienen estilos mixtos (viñeta en ZapfDingbats, crédito, tramos distintos): su
# capacidad real se mide con el estilo de cada tramo en test_mixed_style_capacity, no sustituyendo todo el texto
# (eso pintaría todo con el estilo de la viñeta).
@needs_cli
@pytest.mark.parametrize("label,story,hi,tol", [
    ("TEXTO1", 12, 4500, 0.06),   # 4 columnas encadenadas; plantilla con 8 párrafos (se descuentan líneas)
    ("TEXTO2", 7, 2200, 0.06),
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
    # La capacidad de la plantilla (con sus párrafos e intertítulos, cada uno con su estilo) no se aparta más
    # de ~16 % de la real de 1 párrafo
    assert f["capacityChars"] == pytest.approx(real, rel=0.16), (label, f["capacityChars"], real)
    # palabras coherentes con los caracteres (~6 car/palabra en español)
    assert 4.5 <= g["capacityChars"] / g["capacityWords"] <= 7.5


# --------------------------------------------------------------------------- #
# Marcos con estilos mixtos: capacidad frente a la real con el estilo de cada tramo
# --------------------------------------------------------------------------- #
import zipfile  # noqa: E402
import xml.etree.ElementTree as ET  # noqa: E402

ET.register_namespace("idPkg", "http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging")
_L = eng._local


def _story_xml_with_body(sid, text):
    """XML de la historia como lo deja la inyección: viñetas (símbolos) intactas, UN tramo de cuerpo con `text`
    y sin crédito. Es independiente de replaceRange (cada medición carga un IDML nuevo)."""
    with zipfile.ZipFile(IDML) as z:
        root = ET.fromstring(z.read(f"Stories/Story_{sid}.xml"))
    placed = False
    for psr in [e for e in root.iter() if _L(e.tag) == "ParagraphStyleRange"]:
        for csr in [c for c in psr if _L(c.tag) == "CharacterStyleRange"]:
            symbol = bool(eng._SYMBOL_FONT.search(eng._csr_font(csr)))
            if symbol:
                continue
            if placed or eng._CREDIT_STYLE in (csr.get("AppliedCharacterStyle") or ""):
                psr.remove(csr)
                continue
            for c in list(csr):
                if _L(c.tag) in ("Content", "Br"):
                    csr.remove(c)
            ET.SubElement(csr, "Content").text = text
            ET.SubElement(csr, "Br")
            placed = True
    return ET.tostring(root, encoding="unicode")


def _patched(tmp_path, sid, text, name="p.idml"):
    dst = tmp_path / name
    eng.patch_idml_stories(IDML, dst, {f"Stories/Story_{sid}.xml": _story_xml_with_body(sid, text)})
    return dst


def _mixed_real_capacity(tmp_path, sid, story, hi):
    lo = 1
    while lo < hi - 1:
        mid = (lo + hi) // 2
        idml = _patched(tmp_path, sid, _cut(mid))
        g = eng._run_cli(idml, [("story.get", {"story": story})])[0][0]
        if g.get("oversetChars"):
            hi = mid
        else:
            lo = mid
    return len(_cut(lo))


@needs_cli
@pytest.mark.parametrize("label,sid,story,hi", [
    ("LEYENDA1", "u237", 11, 500),
    ("CHIMENEA", "u265", 10, 500),
    ("SUMARIO", "u1db", 13, 1000),
])
def test_mixed_style_capacity(tmp_path, label, sid, story, hi):
    """La capacidad editable (sin viñetas) de un marco con estilos mixtos coincide con la real medida
    con el texto en su tramo de cuerpo; antes se medía con el estilo de la viñeta."""
    text = _cut(60)
    idml = _patched(tmp_path, sid, text)
    r = eng.analyze(idml, [], "page", out_dir=tmp_path / "o", texts={label: text},
                    styled_labels={eng.norm_label(label)}, pdf=False, marks=False, pages=[0])
    f = next(x for x in r["frames"] if x["label"] == label)
    assert f["chars"] == len(text)  # la viñeta no cuenta como texto del usuario
    real = _mixed_real_capacity(tmp_path, sid, story, hi)
    assert f["capacityChars"] == pytest.approx(real, rel=0.12), (label, f["capacityChars"], real)  # marcos de 4-5 líneas: el salto de línea cuantiza

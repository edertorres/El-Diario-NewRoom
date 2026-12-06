"""Ajustar (copyfit): microajuste de tracking por párrafo. Usa DesignCraft real con tests/fixtures/copyfit.idml
(TEXTO1 = Story_u10, 1 marco de 1 columna + 1 de 3, con sobrante; TEXTO2 = Story_u11, 1 marco de 3 columnas con un hueco)."""
import os
import shutil
import sys
import zipfile
from pathlib import Path

import pytest

os.environ.setdefault("DC_BIN", "/home/eder/.local/bin/designcraft-cli")
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import copyfit  # noqa: E402
import designcraft_engine as eng  # noqa: E402

FIXTURE = ROOT / "tests" / "fixtures" / "copyfit.idml"
T1, T2 = "Stories/Story_u10.xml", "Stories/Story_u11.xml"

needs_cli = pytest.mark.skipif(not (FIXTURE.exists() and Path(eng.DC_BIN).exists()), reason="designcraft-cli o fixture no disponibles")


@pytest.fixture(scope="module")
def job(tmp_path_factory):
    d = tmp_path_factory.mktemp("cf")
    idml = d / "input.idml"
    shutil.copy(FIXTURE, idml)
    state: dict = {}
    eng.analyze(idml, [], "page", 0.9, out_dir=d, state=state, pdf=False, marks=False, pages=[0], scale=1)
    with zipfile.ZipFile(idml) as z:
        xmls = {p: z.read(p).decode() for p in (T1, T2)}
    return d, idml, state, xmls


def _fit(job, path, max_delta=None, xmls=None):
    d, idml, state, base = job
    return copyfit.run(idml, state, xmls or base, [path], max_delta, 3, d)["results"][path]


# ---------- lógica pura ----------
XML = ('<Story><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/A"><CharacterStyleRange Tracking="3" A="x">'
       '<Content>uno</Content></CharacterStyleRange></ParagraphStyleRange>'
       '<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/B"><CharacterStyleRange A="y"><Content>dos</Content>'
       '<Br/></CharacterStyleRange><CharacterStyleRange/></ParagraphStyleRange></Story>')


def test_parse_and_apply_tracking():
    ps = copyfit.parse_paragraphs(XML)
    assert [(p.idx, p.style, p.text, p.trackings) for p in ps] == [(0, "ParagraphStyle/A", "uno", [3.0]), (1, "ParagraphStyle/B", "dos", [None, None])]
    out = copyfit.apply_tracking(XML, {0: -25, 1: 4.5})
    assert out.count('Tracking="-25"') == 1 and 'Tracking="3"' not in out
    assert out.count('Tracking="4.5"') == 2
    assert copyfit.apply_tracking(XML, {}) == XML
    assert [p.trackings for p in copyfit.parse_paragraphs(out)] == [[-25.0], [4.5, 4.5]]


def test_template_range(tmp_path):
    p = tmp_path / "a.idml"
    with zipfile.ZipFile(p, "w") as z:
        z.writestr("designmap.xml", '<Document><Label><KeyValuePair Key="CUADRAR_TRACKING" Value="15"/></Label></Document>')
    assert copyfit.template_range(p) == 15
    with zipfile.ZipFile(tmp_path / "b.idml", "w") as z:
        z.writestr("designmap.xml", "<Document/>")
    assert copyfit.template_range(tmp_path / "b.idml") is None


@needs_cli
def test_effective_tracking_and_candidates(job):
    _, idml, _, xmls = job
    styles = copyfit.style_trackings(idml)
    assert styles["ParagraphStyle/TEXTOGENERAL"] == -15
    cand = copyfit.candidates(copyfit.parse_paragraphs(xmls[T2]), styles)
    assert cand and all(v == -15 for v in cand.values())
    paras = copyfit.parse_paragraphs(xmls[T2])
    assert all(paras[i].style.endswith("TEXTOGENERAL") and len(paras[i].text) >= 60 for i in cand)  # sin intertítulos


# ---------- DesignCraft real ----------
@needs_cli
def test_texto2_sin_huecos(job):
    r = _fit(job, T2, max_delta=20)
    assert r["before"]["holes"] >= 1
    assert r["applied"] and r["after"]["holes"] == 0 and r["status"] == "fitted"
    assert "Ajustado: 0 huecos" in r["message"]
    assert all(abs(v - (-15)) <= 20 for v in r["tracking"].values())  # tope del rango
    assert r["seconds"] < 15


@needs_cli
def test_texto1_sin_huecos_y_menos_sobrante(job):
    r = _fit(job, T1)  # rango por defecto ±10
    assert r["before"]["overset"] == 480
    assert r["applied"] and r["after"]["holes"] == 0 and r["after"]["overset"] < r["before"]["overset"]
    assert r["status"] == "cut" and "hay que cortar" in r["message"]
    assert all(abs(v - (-15)) <= 10 for v in r["tracking"].values())


@needs_cli
def test_si_no_mejora_no_cambia_nada(job):
    # rango 0: no hay margen; y un texto ya ajustado (el resultado de aplicar el ajuste) no se toca
    r0 = _fit(job, T2, max_delta=0)
    assert not r0["applied"] and r0["tracking"] == {} and r0["after"] == r0["before"]
    fitted = _fit(job, T2, max_delta=20)
    xml = copyfit.apply_tracking(job[3][T2], {int(k): v for k, v in fitted["tracking"].items()})
    again = _fit(job, T2, max_delta=20, xmls={**job[3], T2: xml})
    assert again["status"] == "ok" and not again["applied"] and again["tracking"] == {}


@needs_cli
def test_historia_de_una_columna_ya_no_se_omite(job):
    # Ajustar es por marco: también las historias de una columna se miden (aquí Story_u4 no es de cuerpo y no necesita nada)
    d, idml, state, xmls = job
    with zipfile.ZipFile(idml) as z:
        one = "Stories/Story_u4.xml"
        xml = z.read(one).decode()
    r = copyfit.run(idml, state, {one: xml}, [one], None, 3, d)["results"][one]
    assert r["status"] != "skip" and not r["applied"]


# ---------- por defecto (falta texto): se abre tracking para llegar al pie de la última columna ----------
def _truncate(xml, idx, n):
    """Deja solo los primeros n caracteres del primer <Content> del párrafo idx."""
    import re
    p = copyfit.parse_paragraphs(xml)[idx]
    body = xml[p.start:p.end]
    c = re.search(r"<Content>(.*?)</Content>", body, re.S)
    return xml[:p.start] + body[:c.start(1)] + c.group(1)[:n] + body[c.end(1):] + xml[p.end:]


def _fit_variant(job, xml_t1, max_delta=None):
    """copyfit.run sobre una variante de TEXTO1 (el IDML base lleva ya ese XML)."""
    d, idml, state, base = job
    v = d / "variant.idml"
    shutil.copy(idml, v)
    eng.patch_idml_stories(v, v, {T1: xml_t1})
    return copyfit.run(v, state, {T1: xml_t1}, [T1], max_delta, 3, d)["results"][T1]


@needs_cli
def test_por_defecto_llega_al_pie_con_tracking_abierto(job):
    # texto que cabe justo (párrafo 5 recortado) con el párrafo 9 apretado a -30: quedan 2 líneas libres al pie de la última
    # columna; abrir el tracking de ese párrafo (+10, el tope por defecto) las recupera sin crear huecos ni sobrante
    xml = copyfit.apply_tracking(_truncate(job[3][T1], 5, 190), {9: -30})
    r = _fit_variant(job, xml)
    b, a = r["before"], r["after"]
    assert b["holes"] == 0 and b["overset"] == 0 and b["emptyLast"] == 2
    assert r["applied"] and r["status"] == "fitted" and a["emptyLast"] == 0 and a["holes"] == 0 and a["overset"] == 0
    assert r["tracking"] == {"9": -20.0}  # un solo párrafo, +10 (se abre; nunca se aprieta por defecto)
    assert r["seconds"] < 10
    assert "faltan" not in r["message"]


@needs_cli
def test_por_defecto_no_alcanza_y_avisa_de_lo_que_faltan(job):
    # muy poco texto: ni abriendo el tracking llega al pie -> no cambia nada y avisa
    r = _fit_variant(job, _truncate(job[3][T1], 5, 75))
    assert r["before"]["holes"] == 0 and r["before"]["overset"] == 0 and r["before"]["emptyLast"] == 3
    assert not r["applied"] and r["tracking"] == {} and r["status"] == "none"
    assert r["message"] == "faltan ~3 líneas: añade texto."


@needs_cli
def test_por_defecto_aplica_lo_que_mejore_y_avisa(job):
    # algo mejora (4 -> 3 líneas libres) pero no llega: se aplica y se avisa de lo que aún falta
    r = _fit_variant(job, _truncate(job[3][T1], 5, 40))
    assert r["before"]["emptyLast"] == 4 and r["before"]["holes"] == 0
    assert r["applied"] and r["status"] == "short" and r["after"]["emptyLast"] < r["before"]["emptyLast"]
    assert r["after"]["holes"] == 0 and r["after"]["overset"] == 0
    assert "faltan ~" in r["message"] and "añade texto" in r["message"]
    assert len(r["tracking"]) <= copyfit.MAX_PARAS and all(abs(v - (-15)) <= 10 for v in r["tracking"].values())


@needs_cli
def test_endpoint_copyfit(tmp_path):
    from fastapi.testclient import TestClient
    import app as appmod
    c = TestClient(appmod.app)
    with open(FIXTURE, "rb") as f:
        a = c.post("/analyze", files={"file": ("a.idml", f, "application/octet-stream")}, data={"pdf": "false", "marks": "false", "pages": "0", "scale": "1"})
    assert a.status_code == 200, a.text
    job_id = a.json()["jobId"]
    with zipfile.ZipFile(FIXTURE) as z:
        stories = {T2: z.read(T2).decode()}
    import json
    r = c.post("/copyfit", data={"job_id": job_id, "stories": json.dumps(stories), "targets": json.dumps([T2]), "max_delta": "20"})
    assert r.status_code == 200, r.text
    res = r.json()["results"][T2]
    assert res["applied"] and res["after"]["holes"] == 0 and res["tracking"]
    assert c.post("/copyfit", data={"job_id": "0" * 32, "stories": "{}"}).status_code == 410
    assert c.post("/copyfit", data={"job_id": "x", "stories": "{}"}).status_code == 422

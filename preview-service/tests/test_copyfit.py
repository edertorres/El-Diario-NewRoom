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


def test_apply_fit_escala_y_keep():
    out = copyfit.apply_fit(XML, {0: -25}, {0: 98, 1: 101}, {1: (False, 1, 1)})
    assert out.count('HorizontalScale="98"') == 1 and out.count('HorizontalScale="101"') == 2
    assert out.count('Tracking="-25"') == 1 and 'Tracking="3"' not in out
    assert '<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/B" KeepLinesTogether="false" KeepFirstLines="1" KeepLastLines="1">' in out
    assert 'KeepLinesTogether' not in out.split("</ParagraphStyleRange>")[0]      # el párrafo 0 no se toca
    assert copyfit.apply_fit(out, {0: -20}, {0: 100}).count('HorizontalScale="100"') == 1  # se reescribe, no se duplica
    assert copyfit.apply_fit(XML) == XML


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
    assert "Ajustado con tracking: 0 huecos" in r["message"]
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
def test_texto1_uniforme_y_escala_mas_impacto(job):
    # Escalón A: tracking UNIFORME en todo el cuerpo (±10) y, como no basta, escala horizontal 98-102 %. Antes (tracking en
    # 1-3 párrafos) quedaban 305 caracteres sobrantes; ahora ~283.
    r = _fit(job, T1)
    assert r["before"]["overset"] == 480 and r["after"]["overset"] <= 285 and r["after"]["holes"] == 0
    assert r["uniform"] == -10 and set(r["tracking"].values()) == {-25.0}      # todos los párrafos de cuerpo, -15 - 10
    assert len(r["tracking"]) == 6                                            # los 6 párrafos de cuerpo, no 1-3
    assert r["scale"] and all(98 <= v <= 102 for v in r["scale"].values()) and set(r["scale"]) == set(r["tracking"])
    assert "tracking y escala" in r["message"]
    assert r["after"]["need"] < r["before"]["need"] or r["after"]["overLines"] <= r["before"]["overLines"]
    assert r["seconds"] < 15


@needs_cli
def test_keep_laxo_no_crea_viudas(job, monkeypatch):
    # Sin tracking ni escala, relajar "líneas juntas" del párrafo que causa el hueco lo quitaba, pero DesignCraft no respeta
    # KeepFirstLines/KeepLastLines y el corte dejaba una viuda/huérfana. Ahora es una restricción dura: se descarta la variante,
    # se deja el hueco y se avisa.
    monkeypatch.setattr(copyfit, "SCALE_TIGHT", ())
    monkeypatch.setattr(copyfit, "SCALE_OPEN", ())
    r = _fit(job, T1, max_delta=0)
    assert r["before"]["holes"] >= 1 and r["after"]["holes"] == r["before"]["holes"]
    assert r["keep"] == {} and r["tracking"] == {} and not r["applied"]
    assert r["after"]["widows"] + r["after"]["orphans"] == 0
    assert "viuda o huérfana" in r["message"] and "se deja el hueco" in r["message"]
    # sin la restricción (el comportamiento anterior) sí aplicaba el keep laxo y creaba una viuda/huérfana
    monkeypatch.setattr(copyfit.Metrics, "wo", property(lambda self: 0))
    r0 = _fit(job, T1, max_delta=0)
    assert r0["after"]["holes"] == 0 and len(r0["keep"]) == 1
    assert list(r0["keep"].values()) == [[False, 2, 2]]          # primeras/últimas nunca por debajo de 2
    assert r0["after"]["widows"] + r0["after"]["orphans"] >= 1


@needs_cli
def test_receta_mide_sin_buscar(job):
    # `recipe`: la misma tipografía (tracking uniforme + escala) sobre otro texto, sin búsqueda -> un par de composiciones
    d, idml, state, base = job
    ajustado = _fit(job, T1)
    r = copyfit.run(idml, state, base, [T1], None, 3, d, {"uniform": ajustado["uniform"], "scale": 99})["results"][T1]
    assert r["status"] == "measured" and r["after"]["overset"] <= 285 and r["evals"] <= 4 and r["seconds"] < 5
    assert set(r["tracking"].values()) == {-25.0} and set(r["scale"].values()) == {99.0}
    vacio = copyfit.run(idml, state, base, [T1], None, 3, d, {})["results"][T1]
    assert not vacio["applied"] and vacio["after"] == vacio["before"]


def _drop_para(xml, idx):
    p = copyfit.parse_paragraphs(xml)[idx]
    return xml[:p.start] + xml[p.end:]


def _add_intertitle_after(xml, idx, title="Un intertítulo nuevo"):
    """Copia el primer intertítulo del XML con otro texto y lo inserta tras el párrafo `idx`."""
    paras = copyfit.parse_paragraphs(xml)
    src = next(p for p in paras if p.style.endswith("INTERTITULO"))
    block = xml[src.start:src.end].replace(src.text, title)
    return xml[:paras[idx].end] + block + xml[paras[idx].end:]


@needs_cli
def test_lineas_ganadas_y_perdidas_con_un_intertitulo(job):
    # Medición con DesignCraft: cada intertítulo cuesta ~2 líneas (la suya y el espacio antes). `need` = líneas necesarias.
    base = _fit(job, T1, max_delta=0)["before"]
    xml = job[3][T1]
    quitado = _fit_variant(job, _drop_para(xml, 6), max_delta=0)["before"]       # sin un intertítulo
    anadido = _fit_variant(job, _add_intertitle_after(xml, 4), max_delta=0)["before"]  # con uno más
    # igual medido con la receta de tipografía (lo que usa el frontend para proponer): mismas líneas ganadas/perdidas
    rec = {"uniform": -10, "scale": 99}
    d, idml, state, _ = job
    for variant, expect in ((_drop_para(xml, 6), -1), (_add_intertitle_after(xml, 4), +1)):
        v = d / "variant.idml"
        shutil.copy(idml, v)
        eng.patch_idml_stories(v, v, {T1: variant})
        conj = copyfit.run(v, state, {T1: variant}, [T1], None, 3, d, rec)["results"][T1]["after"]
        ref = copyfit.run(idml, state, job[3], [T1], None, 3, d, rec)["results"][T1]["after"]
        assert (conj["need"] - ref["need"]) * expect >= 1, (conj, ref)
    assert base["need"] - quitado["need"] >= 1, (base, quitado)
    assert anadido["need"] - base["need"] >= 1, (base, anadido)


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
    # se abre (nunca se aprieta por defecto): tracking uniforme +10 en todo el cuerpo (el párrafo 9, a -30, pasa a -20)
    assert r["uniform"] == 10 and r["tracking"]["9"] == -20.0 and set(r["tracking"].values()) == {-5.0, -20.0}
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
    assert all(abs(v - (-15)) <= 10 for v in r["tracking"].values())



# ---------- sobrante pequeño: no pasarse y dejar líneas en blanco al pie ("cuadrar") ----------
def _old_behaviour(mp):
    """Constantes de antes: tracking uniforme de 5 en 5, sin retoque fino previo, sin pasada de relleno y sin castigo extra a las líneas en blanco."""
    mp.setattr(copyfit, "FINE_STEP", copyfit.STEP)
    mp.setattr(copyfit, "FINE_MAX_LINES", -1)
    mp.setattr(copyfit, "FILL_PASS", False)
    mp.setattr(copyfit, "W_EMPTY_SQUARE", copyfit.W_EMPTY)


def _small_over(job):
    # TEXTO1 con el párrafo 5 recortado 395 caracteres: sobran ~36 caracteres (2 líneas) sin huecos ni vacío al pie
    return _truncate(job[3][T1], 5, len(copyfit.parse_paragraphs(job[3][T1])[5].text) - 395)


@needs_cli
def test_sobrante_pequeno_cuadra_sin_lineas_en_blanco(job, monkeypatch):
    xml = _small_over(job)
    with monkeypatch.context() as mp:
        _old_behaviour(mp)
        old = _fit_variant(job, xml)
    new = _fit_variant(job, xml)
    b = new["before"]
    assert b["overset"] > 0 and b["overLines"] <= 2 and b["holes"] == 0 and b["emptyLast"] == 0
    # antes: el uniforme de 5 en 5 recuperaba de más (-10 en las 6 notas) y dejaba una línea en blanco al pie
    assert old["after"]["overset"] == 0 and old["after"]["emptyLast"] >= 1 and old["uniform"] == -10 and len(old["tracking"]) == 6
    # ahora: retoque fino de UN párrafo, cuadrado (sin sobrante ni líneas en blanco ni huecos ni viudas/huérfanas)
    a = new["after"]
    assert new["applied"] and new["status"] == "fitted"
    assert (a["overset"], a["emptyLast"], a["holes"], a["widows"] + a["orphans"]) == (0, 0, 0, 0)
    assert new["uniform"] == 0 and 1 <= len(new["tracking"]) <= 2
    assert "faltan" not in new["message"] and "Queda" not in new["message"]
    assert new["seconds"] < 12


@needs_cli
def test_uniforme_fino_y_pasada_de_relleno_cierran_lineas_libres(job, monkeypatch):
    # sin retoque fino y con el uniforme grueso de antes, el resultado deja una línea libre; la pasada de relleno la cierra
    xml = _small_over(job)
    with monkeypatch.context() as mp:
        _old_behaviour(mp)
        mp.setattr(copyfit, "FILL_PASS", True)
        mp.setattr(copyfit, "W_EMPTY_SQUARE", 60.0)
        filled = _fit_variant(job, xml)
    assert filled["after"]["overset"] == 0 and filled["after"]["emptyLast"] == 0 and filled["after"]["holes"] == 0
    assert filled["after"]["widows"] + filled["after"]["orphans"] == 0
    # sin retoque fino pero con saltos de 2 en 2 se queda con el mínimo que resuelve (no -10)
    with monkeypatch.context() as mp:
        mp.setattr(copyfit, "FINE_MAX_LINES", -1)
        mp.setattr(copyfit, "FILL_PASS", False)
        fine = _fit_variant(job, xml)
    assert fine["after"]["emptyLast"] == 0 and fine["after"]["overset"] == 0 and abs(fine["uniform"]) < 10


@needs_cli
def test_resultado_trae_el_tracking_base_por_parrafo(job):
    r = _fit(job, T1)
    cand = copyfit.candidates(copyfit.parse_paragraphs(job[3][T1]), copyfit.style_trackings(job[1]))
    assert r["base"] == {str(k): v for k, v in cand.items()}
    assert all(r["tracking"][k] == r["base"][k] + r["uniform"] for k in r["tracking"])


def test_mensaje_neutro_si_quedan_lineas_libres_tras_un_sobrante():
    m = copyfit.Metrics(holes=0, overset=0, overLines=0, lines=70, emptyLast=2, loose=0, runts=0, sig=(), cpl=25, lastFill=0.5, widows=0, orphans=0, syll=0, breaks=[])
    st = copyfit._St(u=-10)
    base_over = copyfit.Metrics(m, overset=36, emptyLast=0)
    neutral = copyfit._result_msg(m, st, False, base_over)
    assert "libres al pie" in neutral and "añade texto" not in neutral and "faltan" not in neutral
    # si el problema de partida era "falta texto", se avisa como siempre
    assert "faltan ~2 líneas: añade texto" in copyfit._result_msg(m, st, True, m)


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

"""Líneas sueltas (viudas, huérfanas, sílabas), última palabra sin cortes (NoBreak) y marcos vacíos sin ceñido.
Lógica pura + DesignCraft real con tests/fixtures/copyfit.idml (la plantilla 1.designcraft convertida: TEXTO1 = Story_u10 acaba
en "...pintores-/co." en la primera columna; SUMARIO1 = Story_u5)."""
import html
import json
import os
import re
import shutil
import subprocess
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

FIXTURE = ROOT / "tests" / "fixtures" / "copyfit.idml"
T1, T2 = "Stories/Story_u10.xml", "Stories/Story_u11.xml"
needs_cli = pytest.mark.skipif(not (FIXTURE.exists() and Path(eng.DC_BIN).exists()), reason="designcraft-cli o fixture no disponibles")


# ------------------------------------------------------------------ detección (lógica pura) ------------------------------
def _line(text, y, x0=0.0, x1=100.0):
    words, x = [], x0
    for w in text.split():
        words.append((x, x + 5 * len(w), w))
        x += 5 * len(w) + 3
    return (x0, y, x1 if text.endswith("*") else x, y + 10, words)


def _cols(*columns):
    """Columnas de una historia (id 1) con las líneas dadas ([(texto, y)] por columna)."""
    return [{"story": 1, "n": i + 1, "frame": 1, "page": 0, "rect": (0, 0, 100, 200), "lines": [_line(t, y) for t, y in col]}
            for i, col in enumerate(columns)]


def _paras(*texts):
    return [SimpleNamespace(idx=i, text=t) for i, t in enumerate(texts)]


def test_story_breaks_viuda_huerfana_silaba():
    p = _paras("uno dos tres cuatro cinco seis siete ocho nueve diez once doce trece catorce",
               "alfa beta gamma delta epsilon dseta eta theta iota kappa pintores-co.")
    # párrafo 0: 3 líneas en la col 1 y la última ("trece catorce") sola arriba de la col 2 = viuda;
    # párrafo 1: su primera línea sola al pie de la col 2 = huérfana, y acaba en "pintores-/co." = sílaba suelta
    cols = _cols([("uno dos tres cuatro", 10), ("cinco seis siete ocho", 20), ("nueve diez once doce", 30)],
                 [("trece catorce", 10), ("alfa beta gamma delta", 190)],
                 [("epsilon dseta eta theta", 10), ("iota kappa pintores-", 20), ("co.", 30)])
    got = [(b["kind"], b["column"], b["text"]) for b in copyfit.story_breaks(cols, 1, p)]
    assert got == [("widow", 2, "trece catorce"), ("orphan", 2, "alfa beta gamma delta"), ("syllable", 3, "co.")]


def test_story_breaks_no_falsos_positivos():
    p = _paras("uno dos tres cuatro cinco seis siete ocho", "INTERTITULO", "nueve diez once doce trece catorce quince dieciséis")
    # el intertítulo (un párrafo de una línea) arriba de una columna no es viuda, ni un párrafo entero dentro de una columna
    cols = _cols([("uno dos tres cuatro", 10), ("cinco seis siete ocho", 20)],
                 [("INTERTITULO", 10), ("nueve diez once doce", 20), ("trece catorce quince", 30), ("dieciséis", 40)])
    assert [b["kind"] for b in copyfit.story_breaks(cols, 1, p)] == []        # "dieciséis" (9 letras) no es sílaba suelta
    # sin alinear (el texto de los párrafos no es el de las líneas): no se inventa nada
    assert copyfit.story_breaks(cols, 1, _paras("otra cosa distinta por completo")) == []
    assert copyfit.story_breaks(cols, 1, []) == []
    # penalización y restricción dura en las métricas
    m = copyfit.Metrics(widows=1, orphans=1, syll=1, holes=0, overset=0, emptyLast=0, loose=0, runts=0)
    assert m.wo == 2 and m.penalty() == 2 * copyfit.W_WO + copyfit.W_SYLL


def test_story_breaks_dos_lineas_partidas_es_viuda_una_vez():
    p = _paras("uno dos tres cuatro cinco seis")
    cols = _cols([("uno dos tres cuatro", 190)], [("cinco seis", 10)])
    assert [(b["kind"], b["column"]) for b in copyfit.story_breaks(cols, 1, p)] == [("widow", 2)]


# ------------------------------------------------------------------ estilos -----------------------------------------------
@needs_cli
def test_style_keeps_nunca_menos_de_2():
    keeps = copyfit.style_keeps(FIXTURE)
    assert keeps["ParagraphStyle/TEXTOGENERAL"] == (2, 2)        # sin valor propio: el defecto de la plantilla/raíz (2/2)
    assert all(f >= 2 and l >= 2 for f, l in keeps.values())


# ------------------------------------------------------------------ detección con DesignCraft ------------------------------
@pytest.fixture(scope="module")
def job(tmp_path_factory):
    d = tmp_path_factory.mktemp("lb")
    idml = d / "input.idml"
    shutil.copy(FIXTURE, idml)
    state: dict = {}
    eng.analyze(idml, [], "page", 0.9, out_dir=d, state=state, pdf=False, marks=False, pages=[0], scale=1)
    return d, idml, state


@needs_cli
def test_analyze_reporta_silaba_suelta_pintores_co(job, tmp_path):
    _, idml, _ = job
    r = eng.analyze(idml, [], "page", 0.9, out_dir=tmp_path, pdf=False, marks=False, pages=[0], scale=1, gaps=True)
    fr = {f["label"]: f for f in r["frames"]}
    t1 = fr["TEXTO1"]
    assert {"kind": "syllable", "column": 1, "text": "co."} in t1["breaks"]    # la captura: "pintores-/co."
    assert set(t1["breaks"][0]) == {"kind", "column", "text"}
    # solo notas de cuerpo: títulos, leyendas, créditos... no llevan el campo (None = no se midió)
    for lab in ("TITULO1", "LEYENDA1", "CREDITO", "SUMARIO1", "CHIMENEA1", "FOLIO"):
        assert fr[lab]["breaks"] is None, lab


@needs_cli
def test_preview_texts_devuelve_breaks(job):
    pytest.importorskip("fastapi")
    pytest.importorskip("multipart")
    from fastapi.testclient import TestClient
    import app as appmod

    c = TestClient(appmod.app)
    with open(FIXTURE, "rb") as fh:
        first = c.post("/analyze", files={"file": ("a.idml", fh)}, data={"mode": "template", "pdf": "false", "marks": "false"})
    assert first.status_code == 200, first.text
    r = c.post("/preview-texts", data={"job_id": first.json()["jobId"], "texts": "{}", "mode": "template", "pdf": "false", "marks": "false"})
    assert r.status_code == 200, r.text
    t1 = next(f for f in r.json()["frames"] if f["label"] == "TEXTO1")
    assert any(b["kind"] == "syllable" and b["text"] == "co." for b in t1["breaks"])


def _with_text(xml, idx, text):
    p = [q for q in copyfit.parse_paragraphs(xml) if q.idx == idx][0]
    seg = re.sub(r"<Content>.*?</Content>", lambda m: "<Content>" + html.escape(text, quote=False) + "</Content>", xml[p.start:p.end], count=1, flags=re.S)
    return xml[:p.start] + seg + xml[p.end:]


@needs_cli
def test_ajustar_quita_viudas_y_nunca_las_crea(job):
    """TEXTO2 con "líneas juntas" desactivadas en todos los párrafos (aparecen viudas/huérfanas al partir los párrafos): Ajustar las
    recupera con tracking (restricción dura: nunca más que en el original) y las anuncia si no puede."""
    d, idml, state = job
    xml0 = zipfile.ZipFile(idml).read(T2).decode()
    paras = copyfit.parse_paragraphs(xml0)
    keepall = {p.idx: (False, 1, 1) for p in paras}
    fixed = 0
    for L in (186, 198, 390, 522, 546):
        t = paras[3].text[:L].rsplit(" ", 1)[0] + "."
        xml = copyfit.apply_fit(_with_text(xml0, 3, t), keep=keepall)
        r = copyfit.run(idml, state, {T2: xml}, [T2], 10, 3, d)["results"][T2]
        b, a = r["before"], r["after"]
        assert a["widows"] + a["orphans"] <= b["widows"] + b["orphans"], (L, r["message"])
        assert a["holes"] <= b["holes"] and a["overset"] <= b["overset"]
        assert all(v[1] >= 2 and v[2] >= 2 for v in r["keep"].values()), "nunca primeras/últimas por debajo de 2"
        if b["widows"] + b["orphans"] and a["widows"] + a["orphans"] == 0:
            fixed += 1
            assert r["applied"] and "Sin viudas ni huérfanas" in r["message"], r["message"]
        elif a["widows"] + a["orphans"]:
            assert "Aún queda" in r["message"], r["message"]
    assert fixed >= 2, "con tracking se recupera la línea suelta en varios casos"


@needs_cli
def test_ajustar_ya_ajustado_incluye_lineas_sueltas(job):
    """Sin huecos ni sobrante pero con sílaba suelta ("co."), Ajustar actúa (no dice "ya está ajustado")."""
    d, idml, state = job
    xml = zipfile.ZipFile(idml).read(T1).decode()
    r = copyfit.run(idml, state, {T1: xml}, [T1], 10, 3, d)["results"][T1]
    assert r["before"]["syll"] == 1 and r["before"]["breaks"][0]["text"] == "co."
    assert r["after"]["syll"] == 0 and "Sin sílabas sueltas" in r["message"]
    assert r["after"]["widows"] + r["after"]["orphans"] == 0


# ------------------------------------------------------------------ última palabra sin cortes ------------------------------
BASE_PARA = '<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/TEXTOGENERAL">{runs}</ParagraphStyleRange>'
CSR = '<CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]"{extra}><Content>{text}</Content>{br}</CharacterStyleRange>'


def _story(body):
    head = zipfile.ZipFile(FIXTURE).read(T1).decode()
    return head[:head.index("<ParagraphStyleRange")] + body + "\t</Story>\n</idPkg:Story>\n"


def _render_first_col(tmp_path, name, text, nobreak, hyph_last=False):
    """Líneas (texto) de la 1.ª columna del marco TEXTO1 con un párrafo que acaba en `text`."""
    if nobreak:
        i = text.rstrip().rfind(" ") + 1
        runs = CSR.format(extra="", text=html.escape(text[:i], quote=False), br="") + CSR.format(extra=' NoBreak="true"', text=html.escape(text[i:], quote=False), br="<Br/>")
    else:
        runs = CSR.format(extra="", text=html.escape(text, quote=False), br="<Br/>")
    p = BASE_PARA.format(runs=runs)
    if hyph_last:
        p = p.replace("<ParagraphStyleRange ", '<ParagraphStyleRange HyphenateLastWord="false" ', 1)
    idml = tmp_path / f"{name}.idml"
    with zipfile.ZipFile(FIXTURE) as zi, zipfile.ZipFile(idml, "w") as zo:
        for info in zi.infolist():
            zo.writestr(info, _story(p).encode() if info.filename == T1 else zi.read(info.filename))
    pdf = tmp_path / f"{name}.pdf"
    subprocess.run([eng.DC_BIN, "run", "--in", str(idml), "--pdf-options", '{"pages":"1"}', "--export", str(pdf)], check=True, capture_output=True)
    pages = copyfit.pdf_lines_words(pdf)
    return [" ".join(w[2] for w in ln[4]) for ln in sorted(pages[0], key=lambda l: l[1]) if ln[0] < 190 and 220 < ln[1] < 860]


@needs_cli
def test_nobreak_respetado_por_designcraft(tmp_path):
    """Medido: con NoBreak="true" en el tramo de la última palabra DesignCraft no la parte ("pintores-/co." -> "pintoresco.");
    HyphenateLastWord="false" del párrafo también; Hyphenation="false" en el tramo y U+2060 no tienen efecto."""
    filler = "Los comerciantes del centro insisten en que la ciudad necesita un plan de movilidad que no sacrifique el comercio tradicional ni a los peatones y los pintores artesanos".split()
    found = 0
    for k in range(0, 24):
        text = " ".join(filler[:k] + ["pintoresco."])
        base = _render_first_col(tmp_path, "b", text, nobreak=False)
        if len(base) < 2 or not base[-2].endswith("-") or "pintoresco." in base[-1]:
            continue                      # esta combinación no parte la última palabra (sí otra anterior)
        found += 1
        nb = _render_first_col(tmp_path, "n", text, nobreak=True)
        assert nb[-1].endswith("pintoresco.") and not nb[-2].endswith("-"), (k, base[-2:], nb[-2:])
        hl = _render_first_col(tmp_path, "h", text, nobreak=False, hyph_last=True)
        assert hl[-1].endswith("pintoresco."), (k, hl[-2:])
        if base[-1] == "co.":
            # la captura: "pintores-/co." deja una sílaba sola
            assert nb[-1] == "pintoresco." or nb[-1].endswith(" pintoresco.")
    assert found >= 2, "al menos dos largos de párrafo parten la última palabra sin NoBreak"


# ------------------------------------------------------------------ marcos vacíos sin ceñido -------------------------------
BLANK_SUMARIO = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" '
                 'DOMVersion="16.0"><Story Self="u5" AppliedTOCStyle="n" TrackChanges="false" StoryTitle="$ID/"><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/SUMARIO1">'
                 '<CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]"><Content/><Br/></CharacterStyleRange></ParagraphStyleRange></Story></idPkg:Story>')
FILLED_SUMARIO = BLANK_SUMARIO.replace("<Content/>", "<Content>Un sumario con texto del redactor.</Content>")


def _wrapped_fixture(dst):
    """El fixture con el marco de SUMARIO1 (u22) bajado sobre las columnas de TEXTO2 y con ceñido de cuadro."""
    def fix(m):
        if 'Self="u22"' not in m.group(1):
            return m.group(0)
        a = re.sub(r'ItemTransform="1 0 0 1 ([-\d.]+) ([-\d.]+)"', lambda t: f'ItemTransform="1 0 0 1 {t.group(1)} {float(t.group(2)) + 600}"', m.group(1))
        body = re.sub(r'TextWrapMode="\w+"', 'TextWrapMode="BoundingBoxTextWrap"', m.group(2))
        return f"<TextFrame{a}>{body}</TextFrame>"
    with zipfile.ZipFile(FIXTURE) as zi, zipfile.ZipFile(dst, "w") as zo:
        for info in zi.infolist():
            d = zi.read(info.filename)
            if info.filename.startswith("Spreads/"):
                d = re.sub(r"<TextFrame\b([^>]*[^/>])>(.*?)</TextFrame>", fix, d.decode(), flags=re.S).encode()
            zo.writestr(info, d)


def _band_lines(idml):
    pdf = idml.with_suffix(".pdf")
    subprocess.run([eng.DC_BIN, "run", "--in", str(idml), "--pdf-options", '{"pages":"1"}', "--export", str(pdf)], check=True, capture_output=True)
    return sum(1 for ln in copyfit.pdf_lines_words(pdf)[0] if ln[0] >= 207 and 940 <= ln[1] <= 1010)   # líneas de TEXTO2 junto al marco


def test_unwrap_empty_frames_puro():
    tf = lambda sid, mode: f'<TextFrame Self="f{sid}" ParentStory="{sid}"><TextWrapPreference TextWrapMode="{mode}"/></TextFrame>'
    rect = '<Rectangle Self="r"><TextWrapPreference TextWrapMode="BoundingBoxTextWrap"/></Rectangle>'
    selfclosing = '<TextFrame Self="x" ParentStory="e"/>'
    xml = f"<Spread>{tf('e', 'BoundingBoxTextWrap')}{tf('c', 'BoundingBoxTextWrap')}{selfclosing}{rect}</Spread>"
    out = eng.unwrap_empty_frames(xml, {"e"})
    assert 'Self="fe" ParentStory="e"><TextWrapPreference TextWrapMode="None"' in out
    assert 'Self="fc" ParentStory="c"><TextWrapPreference TextWrapMode="BoundingBoxTextWrap"' in out     # con texto: intacto
    assert out.endswith(selfclosing + rect + "</Spread>")                                                    # fotos y marcos autocerrados, intactos
    assert eng.unwrap_empty_frames(xml, set()) == xml
    root = lambda s: __import__("xml.etree.ElementTree", fromlist=["x"]).fromstring(s)
    assert eng.story_is_empty(root("<Story><P><C><Content/><Br/></C></P></Story>"))
    assert eng.story_is_empty(root("<Story><P><C><Content> \n</Content></C></P></Story>"))
    assert not eng.story_is_empty(root("<Story><P><C><Content>a</Content></C></P></Story>"))
    assert not eng.story_is_empty(root("<Story><P><C><Content/><Rectangle/></C></P></Story>"))     # objeto anclado


@needs_cli
def test_marco_vacio_con_cenido_no_reserva_espacio(tmp_path):
    """Un marco etiquetado vacío con ceñido de cuadro sigue empujando el texto de otros marcos (medido con DesignCraft); al parchear
    sus historias vacías se le quita el ceñido. Con texto del redactor, o si el marco no está vacío, conserva el suyo."""
    base = tmp_path / "base.idml"
    _wrapped_fixture(base)
    # con texto el ceñido manda: 3 líneas junto al marco (una por columna)
    filled = tmp_path / "filled.idml"
    eng.patch_idml_stories(base, filled, {"Stories/Story_u5.xml": FILLED_SUMARIO})
    assert _band_lines(filled) == 3
    with zipfile.ZipFile(filled) as z:
        assert 'TextWrapMode="BoundingBoxTextWrap"' in z.read("Spreads/Spread_u14.xml").decode()
    # vacío SIN quitar el ceñido (lo que pasaba): el blanco sigue ahí
    blank_wrapped = tmp_path / "bw.idml"
    with zipfile.ZipFile(base) as zi, zipfile.ZipFile(blank_wrapped, "w") as zo:
        for info in zi.infolist():
            zo.writestr(info, BLANK_SUMARIO.encode() if info.filename == "Stories/Story_u5.xml" else zi.read(info.filename))
    assert _band_lines(blank_wrapped) == 3
    # vacío con el parche: sin ceñido, el texto de TEXTO2 llena la franja
    blank = tmp_path / "blank.idml"
    assert eng.patch_idml_stories(base, blank, {"Stories/Story_u5.xml": BLANK_SUMARIO}) == {"SUMARIO1"}
    assert _band_lines(blank) > 3
    with zipfile.ZipFile(blank) as z:
        sp = z.read("Spreads/Spread_u14.xml").decode()
    frame = re.search(r'<TextFrame\b[^>]*Self="u22"[^>]*>.*?</TextFrame>', sp, re.S).group(0)
    assert 'TextWrapMode="None"' in frame
    texto2 = re.search(r'<TextFrame\b[^>]*Self="u16"[^>]*>.*?</TextFrame>', sp, re.S).group(0)
    assert 'TextWrapMode="BoundingBoxTextWrap"' in texto2, "los marcos con texto no se tocan"
    assert sp.count("<Rectangle") == zipfile.ZipFile(base).read("Spreads/Spread_u14.xml").decode().count("<Rectangle"), "fotos intactas"

"""Ajustar (escalón A, sin LLM): ajuste tipográfico automático de una historia de cuerpo (de una o varias columnas, o
enlazada), en los dos sentidos: por exceso (aprieta para quitar huecos al pie de columna y reducir el texto sobrante) y por
defecto (abre para que el texto llegue AL PIE de la última columna, con todas las columnas parejas).

Recursos, por escalones (cada uno solo si el anterior no basta; el cuerpo de letra y el texto no se tocan):
  1. tracking UNIFORME en todos los párrafos de cuerpo de la nota (±`DEFAULT_RANGE`, ver más abajo) y después retoque por
     párrafo (1-3 párrafos) para cerrar lo que falte;
  2. escala horizontal 98-102 % (`HorizontalScale` en los CharacterStyleRange del cuerpo);
  3. reglas de separación más laxas SOLO en el párrafo que causa un hueco al pie de columna: `KeepLinesTogether=false`
     manteniendo `KeepFirstLines`/`KeepLastLines` en lo que define el estilo (nunca menos de 2).

Medido con DesignCraft: ignora `KeepFirstLines`/`KeepLastLines` (1, 2 y 3 componen igual), así que con `KeepLinesTogether=false`
crea viudas y huérfanas aunque el estilo pida 2/2; por eso la protección NO puede ser la opción sino la MEDIDA del render
(en InDesign sí valen 2/2, y se escriben así). Viudas y huérfanas son una RESTRICCIÓN DURA: ninguna variante puede dejar más viudas/huérfanas que el original, aunque quite un
hueco (si un hueco solo se arregla con una viuda, se deja el hueco y se avisa). Cómo se detectan (`story_breaks`): con el PDF
del render se agrupan las líneas por columna (`column_gaps(cols_out=...)`) y cada línea se asigna a su párrafo alineando por
caracteres alfanuméricos el texto de las líneas con el texto de los párrafos (`line_paragraphs`; en `/analyze` los párrafos
son los del texto compuesto por DesignCraft, en `/copyfit` los del XML). Es más fiable que la sangría de primera línea (que
depende de la plantilla y no existe en los párrafos sin sangría) o que mirar solo "línea corta arriba de columna" (un
intertítulo también lo es). Viuda: la ÚLTIMA línea de un párrafo que ocupa más de una columna/marco queda sola arriba de una
columna; huérfana: la PRIMERA queda sola al pie. Sílaba suelta: la última línea de un párrafo de varias líneas es una sola
palabra de <= 3 caracteres, o un resto de <= 4 tras un guion de corte. Si el alineado no cuadra se devuelve "sin medida" (no se
inventan avisos).

Cómo funciona: cada variante modifica los párrafos de cuerpo, se compone con DesignCraft (`story.get` + export PDF de las
páginas de la historia en UNA invocación), se mide el PDF (`pdftotext -bbox-layout`: líneas por columna, espaciado entre
palabras, última línea de cada párrafo) y se puntúa. La búsqueda del retoque es voraz: en cada ronda se prueban los párrafos
candidatos (de menor a mayor delta, parando en el primer delta que cambia el número de líneas), con varias variantes en
paralelo, y si ninguno mejora solo, parejas (uno se abre, otro se aprieta). Solo se devuelve un ajuste si MEJORA (menos huecos,
menos sobrante o menos vacío al pie de la última columna, sin empeorar huecos ni sobrante); si no, no se cambia nada. Si no se
alcanza el objetivo se aplica lo que mejore y se avisa de lo que falta ("sobran ~N líneas" / "faltan ~N líneas"): entonces el
frontend propone los escalones B (intertítulo) y C (IA a medida), que se miden con `run(..., recipe=...)`.

Rango: ±`DEFAULT_RANGE` milésimas de em respecto al tracking efectivo del párrafo (override o estilo), ampliable por
plantilla (etiqueta de documento `CUADRAR_TRACKING` en designmap.xml, ver `template_range`) o por petición, con tope
absoluto `ABS_CAP`.
"""
import html
import json
import logging
import os
import re
import tempfile
import threading
import time
import zipfile
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import designcraft_engine as eng

logger = logging.getLogger("preview-service")

DEFAULT_RANGE = 10      # ± milésimas de em respecto al tracking efectivo del párrafo
ABS_CAP = 20            # tope absoluto del delta
STEP = 5                # granularidad de las pruebas
MIN_CHARS = 60          # solo párrafos de cuerpo con al menos este texto
MAX_ROUNDS = 6
MAX_SECONDS = 20.0      # presupuesto de tiempo por petición
WORKERS = 3
TEMPLATE_KEY = "CUADRAR_TRACKING"

W_OVERSET = 3.0         # por carácter sobrante
W_HOLE = 100.0          # por línea libre al pie de una columna que no es la última
W_UNI = 0.3             # por milésima de em de tracking uniforme (invisible, pero cuanto menos mejor)
W_SCALE = 6.0           # por punto porcentual de escala horizontal
KEEP_MAX_TRIES = 8      # párrafos que se prueban con las reglas de líneas juntas relajadas
W_KEEP = 4.0            # por párrafo con las reglas de líneas juntas relajadas
SCALE_TIGHT = (99, 98)  # escala horizontal para ganar espacio
SCALE_OPEN = (101, 102) # y para llenar
W_ADJ = 0.5             # por milésima de em de ajuste
W_PARA = 3.0            # por párrafo tocado
LOOSE_RATIO = 1.35      # línea justificada "abierta": espacio entre palabras > 1,35 × la mediana
LOOSE_MIN_PT = 0.8      # y al menos 0,8 pt más que la mediana
W_WO = 60.0             # por viuda/huérfana (además de ser restricción dura: nunca más que en el original)
W_SYLL = 25.0           # por sílaba suelta al final de párrafo (última línea de <= 3 caracteres o resto tras guion)
SYLL_MAX = 3            # última línea de una sola palabra con como mucho este número de caracteres alfanuméricos
SYLL_HYPH_MAX = 4       # o, tras un guion de corte de la línea anterior, este
W_EMPTY = 30.0          # por línea libre al pie de la ÚLTIMA columna (texto corto): menos que un hueco (W_HOLE)
W_EMPTY_SQUARE = 60.0   # idem cuando el problema de partida era sobrante o hueco ("cuadrar": no pasarse y dejar líneas en blanco)
FINE_STEP = 2           # granularidad del tracking uniforme y del retoque cuando falta poco (busca el MÍNIMO que resuelve)
FILL_PASS = True        # pasada final que cierra las líneas libres al pie cuando el problema era sobrante o hueco
FINE_CANDS = 4          # en el retoque fino solo se prueban los párrafos con más probabilidad de ganar justo una línea
FINE_MAX_LINES = 2      # "poco": sobrante, hueco o vacío de como mucho estas líneas -> primero retoque fino por párrafo
MIN_GAIN = 1.0
REFINE_MAX_LINES = 4    # el retoque por párrafo solo se intenta si lo que falta son pocas líneas (cada retoque gana ~1)
MAX_PARAS = 3           # como mucho este número de párrafos tocados (mínimo cambio)
OPEN_MIN_FILL = 0.55    # por defecto solo se abren los párrafos cuya última línea ya está bastante llena
OPEN_MAX_CANDS = 6


# --------------------------------------------------------------------------- #
# Párrafos del XML de la historia
# --------------------------------------------------------------------------- #
_PSR_TAG = re.compile(r"<(/?)ParagraphStyleRange\b([^>]*?)(/?)>")
_CSR_TAG = re.compile(r"<CharacterStyleRange\b([^>]*?)(/?)>")
_CONTENT = re.compile(r"<Content>(.*?)</Content>", re.S)
_TRACKING_ATTR = re.compile(r'\sTracking="[^"]*"')


class Para:
    __slots__ = ("idx", "start", "end", "style", "text", "nested", "trackings")

    def __init__(self, idx, start, end, style, text, nested, trackings):
        self.idx, self.start, self.end, self.style, self.text = idx, start, end, style, text
        self.nested, self.trackings = nested, trackings


def parse_paragraphs(xml: str) -> List[Para]:
    """ParagraphStyleRange de primer nivel (los anidados, de objetos anclados, no cuentan) en orden.
    El índice es el que usa el frontend (`utils/copyfit.ts`): mismo criterio, mismos números."""
    out: List[Para] = []
    depth, start, attrs, nested = 0, 0, "", False
    for m in _PSR_TAG.finditer(xml):
        closing, a, selfclose = m.group(1), m.group(2), m.group(3)
        if closing:
            depth -= 1
            if depth == 0:
                out.append(_mk_para(len(out), xml, start, m.end(), attrs, nested))
            continue
        if selfclose:
            if depth == 0:
                out.append(_mk_para(len(out), xml, m.start(), m.end(), a, False))
            else:
                nested = True
            continue
        if depth == 0:
            start, attrs, nested = m.start(), a, False
        else:
            nested = True
        depth += 1
    return out


def _mk_para(idx: int, xml: str, start: int, end: int, attrs: str, nested: bool) -> Para:
    sm = re.search(r'AppliedParagraphStyle="([^"]*)"', attrs)
    body = xml[start:end]
    # el texto de las celdas de una tabla no es del párrafo (DesignCraft la ve como un solo carácter U+E009)
    text = "" if "<Table " in body else html.unescape("".join(_CONTENT.findall(body)))
    trackings = []
    for c in _CSR_TAG.finditer(body):
        t = re.search(r'\sTracking="([^"]*)"', c.group(1))
        trackings.append(float(t.group(1)) if t else None)
    return Para(idx, start, end, html.unescape(sm.group(1)) if sm else "", text, nested, trackings)


def _set_attrs(attrs: str, values: Dict[str, str]) -> str:
    for k in values:
        attrs = re.sub(r'\s%s="[^"]*"' % k, "", attrs)
    return attrs + "".join(f' {k}="{v}"' for k, v in values.items())


def apply_fit(xml: str, tracking: Optional[Dict[int, float]] = None, scale: Optional[Dict[int, float]] = None,
              keep: Optional[Dict[int, tuple]] = None) -> str:
    """Escribe los ajustes en los párrafos indicados (por índice de ParagraphStyleRange de primer nivel):
    `tracking` ({índice: milésimas de em absolutas}) y `scale` ({índice: % de escala horizontal}) en cada
    CharacterStyleRange; `keep` ({índice: (líneas juntas, primeras líneas, últimas líneas)}) en el ParagraphStyleRange."""
    tracking, scale, keep = tracking or {}, scale or {}, keep or {}
    idxs = set(tracking) | set(scale) | set(keep)
    if not idxs:
        return xml
    out, pos = [], 0
    for p in parse_paragraphs(xml):
        if p.idx not in idxs:
            continue
        vals: Dict[str, str] = {}
        if p.idx in tracking:
            vals["Tracking"] = f"{tracking[p.idx]:g}"
        if p.idx in scale:
            vals["HorizontalScale"] = f"{scale[p.idx]:g}"

        def csr(m, vals=vals):
            return f'<CharacterStyleRange{_set_attrs(m.group(1), vals)}{m.group(2)}>'
        seg = xml[p.start:p.end]
        if vals:
            seg = _CSR_TAG.sub(csr, seg)
        if p.idx in keep:
            together, first, last = keep[p.idx]
            pv = {"KeepLinesTogether": "true" if together else "false", "KeepFirstLines": str(int(first)), "KeepLastLines": str(int(last))}
            seg = _PSR_TAG.sub(lambda m: f'<ParagraphStyleRange{_set_attrs(m.group(2), pv)}{m.group(3)}>', seg, count=1)
        out.append(xml[pos:p.start])
        out.append(seg)
        pos = p.end
    out.append(xml[pos:])
    return "".join(out)


def apply_tracking(xml: str, tracking: Dict[int, float]) -> str:
    """Escribe `Tracking` en cada CharacterStyleRange de los párrafos indicados ({índice: valor absoluto})."""
    return apply_fit(xml, tracking)


def style_trackings(idml: Path) -> Dict[str, float]:
    """Tracking efectivo de cada estilo de párrafo ({Self: valor}), siguiendo `BasedOn`."""
    with zipfile.ZipFile(idml) as z:
        root = ET.fromstring(z.read("Resources/Styles.xml"))
    raw: Dict[str, Tuple[Optional[float], Optional[str]]] = {}
    for el in root.iter():
        if eng._local(el.tag) != "ParagraphStyle":
            continue
        base = None
        for ch in el.iter():
            if eng._local(ch.tag) == "BasedOn" and ch.text:
                base = ch.text.strip()
        t = el.get("Tracking")
        raw[el.get("Self", "")] = (float(t) if t not in (None, "") else None, base)
    out: Dict[str, float] = {}
    for name in raw:
        cur, seen, val = name, set(), 0.0
        while cur in raw and cur not in seen:
            seen.add(cur)
            t, base = raw[cur]
            if t is not None:
                val = t
                break
            cur = base or ""
        out[name] = val
    return out


KEEP_DEFAULT = 2   # KeepFirstLines/KeepLastLines por defecto (InDesign/DesignCraft: 2): el mínimo que Ajustar respeta siempre


def style_keeps(idml: Path) -> Dict[str, Tuple[int, int]]:
    """(KeepFirstLines, KeepLastLines) efectivos de cada estilo de párrafo ({Self: (primeras, últimas)}), siguiendo `BasedOn`;
    sin valor en la cadena, el defecto (2/2). Nunca menos de 2: son la protección de viudas y huérfanas."""
    with zipfile.ZipFile(idml) as z:
        root = ET.fromstring(z.read("Resources/Styles.xml"))
    raw: Dict[str, Tuple[Optional[int], Optional[int], Optional[str]]] = {}
    for el in root.iter():
        if eng._local(el.tag) != "ParagraphStyle":
            continue
        base = None
        for ch in el.iter():
            if eng._local(ch.tag) == "BasedOn" and ch.text:
                base = ch.text.strip()
        f, l = el.get("KeepFirstLines"), el.get("KeepLastLines")
        raw[el.get("Self", "")] = (int(float(f)) if f not in (None, "") else None, int(float(l)) if l not in (None, "") else None, base)
    out: Dict[str, Tuple[int, int]] = {}
    for name in raw:
        first = last = None
        cur, seen = name, set()
        while cur in raw and cur not in seen and (first is None or last is None):
            seen.add(cur)
            f, l, base = raw[cur]
            first = f if first is None else first
            last = l if last is None else last
            cur = base or ""
        out[name] = (max(KEEP_DEFAULT, first if first is not None else KEEP_DEFAULT), max(KEEP_DEFAULT, last if last is not None else KEEP_DEFAULT))
    return out


def template_range(idml: Path) -> Optional[int]:
    """Rango de tracking de la plantilla: etiqueta de documento `CUADRAR_TRACKING` (KeyValuePair en designmap.xml,
    Archivo > Información de archivo / script `document.insertLabel("CUADRAR_TRACKING", "15")`). None si no existe."""
    try:
        with zipfile.ZipFile(idml) as z:
            dm = z.read("designmap.xml").decode("utf-8", "replace")
    except (KeyError, zipfile.BadZipFile, OSError):
        return None
    m = re.search(r'<KeyValuePair\b[^>]*\bKey="%s"[^>]*\bValue="(\d+(?:\.\d+)?)"' % TEMPLATE_KEY, dm)
    if not m:
        m = re.search(r'<KeyValuePair\b[^>]*\bValue="(\d+(?:\.\d+)?)"[^>]*\bKey="%s"' % TEMPLATE_KEY, dm)
    return int(float(m.group(1))) if m else None


def candidates(paras: List[Para], styles: Dict[str, float]) -> Dict[int, float]:
    """{índice: tracking efectivo} de los párrafos de cuerpo ajustables: estilo dominante de la historia (no
    intertítulos, créditos ni leyendas), con texto suficiente, sin objetos anclados y con tracking uniforme."""
    weight: Dict[str, int] = {}
    for p in paras:
        weight[p.style] = weight.get(p.style, 0) + len(p.text)
    if not weight:
        return {}
    dominant = max(weight, key=weight.get)
    out: Dict[int, float] = {}
    for p in paras:
        if p.style != dominant or p.nested or len(p.text.strip()) < MIN_CHARS or "￼" in p.text or "\x08" in p.text:
            continue
        ov = set(p.trackings)
        if len(ov) > 1:
            continue
        v = ov.pop() if ov else None
        out[p.idx] = v if v is not None else styles.get(p.style, 0.0)
    return out


# --------------------------------------------------------------------------- #
# Medida del PDF
# --------------------------------------------------------------------------- #
_LINE_BLOCK = re.compile(r'<line xMin="([\d.\-]+)" yMin="([\d.\-]+)" xMax="([\d.\-]+)" yMax="([\d.\-]+)">(.*?)</line>', re.S)
_WORD = re.compile(r'<word xMin="([\d.\-]+)" yMin="[\d.\-]+" xMax="([\d.\-]+)" yMax="[\d.\-]+">(.*?)</word>', re.S)


def pdf_lines_words(pdf: Path, timeout: int = 20) -> Optional[List[List[tuple]]]:
    """Como `designcraft_engine._pdf_text_lines` pero cada línea trae además sus palabras:
    (x0, y0, x1, y1, [(x0, x1, texto)]). Las cuatro primeras posiciones son compatibles con `column_gaps`."""
    import subprocess
    try:
        proc = subprocess.run([eng.PDFTOTEXT_BIN, "-bbox-layout", str(pdf), "-"], capture_output=True, text=True, timeout=timeout)
    except (FileNotFoundError, subprocess.TimeoutExpired, OSError):
        return None
    if proc.returncode != 0:
        return None
    pages: List[List[tuple]] = []
    for chunk in proc.stdout.split("<page ")[1:]:
        lines = []
        for m in _LINE_BLOCK.finditer(chunk):
            words = [(float(w.group(1)), float(w.group(2)), html.unescape(w.group(3))) for w in _WORD.finditer(m.group(5))]
            lines.append((float(m.group(1)), float(m.group(2)), float(m.group(3)), float(m.group(4)), words))
        pages.append(lines)
    return pages


def _alnum(s: str) -> str:
    return re.sub(r"[\W_]+", "", s.lower())


class Metrics(dict):
    """holes, overset, overLines, lines, emptyLast, loose, runts, sig, lastFill, widows, orphans, syll, breaks."""

    def penalty(self, w_empty: float = W_EMPTY) -> float:
        return (W_OVERSET * self["overset"] + W_HOLE * self["holes"] + w_empty * self["emptyLast"]
                + self["loose"] + self["runts"] + W_WO * self.wo + W_SYLL * self.get("syll", 0))

    @property
    def wo(self) -> int:
        """Viudas + huérfanas (la restricción dura de "Ajustar")."""
        return int(self.get("widows", 0)) + int(self.get("orphans", 0))


def measure_columns(cols: List[dict], sid: int, overset: int, length: int, paras: Optional[list] = None) -> Metrics:
    """Métricas de la historia a partir de sus columnas (con líneas del PDF, ver `column_gaps(cols_out=...)`).
    `paras` (objetos con `idx` y `text`): párrafos de la historia, para detectar viudas, huérfanas y sílabas sueltas."""
    scols = sorted((c for c in cols if c["story"] == sid), key=lambda c: c["n"])
    lines_total = sum(len(text_lines(c)) for c in scols)
    # espacio medio entre palabras de las líneas justificadas (llegan hasta el borde derecho de su columna)
    gaps_by_line: List[Tuple[float, tuple, float]] = []
    runts = 0.0
    for c in scols:
        x0, _, x1, _ = c["rect"]
        for ln in text_lines(c):
            words = ln[4] if len(ln) > 4 else []
            full = ln[2] >= x1 - 3.0
            if full and len(words) >= 4:
                g = [b[0] - a[1] for a, b in zip(words, words[1:])]
                gaps_by_line.append((sum(g) / len(g), ln, x1 - x0))
            elif not full and words and (len(words) <= 2 or (ln[2] - ln[0]) < 0.12 * (x1 - x0)):
                runts += 6.0 if len(words) == 1 else 3.0
    loose = 0.0
    if len(gaps_by_line) >= 5:
        srt = sorted(g for g, _, _ in gaps_by_line)
        med = srt[len(srt) // 2]
        if med > 0:
            for g, _, _ in gaps_by_line:
                if g > LOOSE_RATIO * med and g - med > LOOSE_MIN_PT:
                    loose += min(12.0, 4.0 * (g / med - LOOSE_RATIO) + 2.0)
    holes = 0
    used = [i for i, c in enumerate(scols) if c["lines"]]
    pitches = []
    for c in scols:
        ys = sorted(l[1] for l in text_lines(c))
        pitches += [b - a for a, b in zip(ys, ys[1:]) if 4 < b - a < 80]
    pitch = sorted(pitches)[len(pitches) // 2] if pitches else 12.0
    empty_last = 0
    if used:
        for c in scols[:used[-1]]:
            bottom = max((l[3] for l in c["lines"]), default=c["rect"][1])
            gap = c["rect"][3] - bottom
            if gap >= pitch * 0.9:
                holes += int(gap / pitch + 0.1)
        lc = scols[used[-1]]
        gap = lc["rect"][3] - max(l[3] for l in lc["lines"])
        empty_last = int(gap / pitch + 0.1) if gap >= pitch * 0.9 else 0
        # columnas finales sin una sola línea (el texto acaba antes de ellas): todas sus líneas faltan
        for c in scols[used[-1] + 1:]:
            h = c["rect"][3] - c["rect"][1]
            if h >= pitch * 0.9:
                empty_last += int(h / pitch + 0.1)
    visible = max(1, length - overset)
    cpl = visible / max(1, lines_total)
    last_fill = 0.0
    if used:
        lc = scols[used[-1]]
        x0, _, x1, _ = lc["rect"]
        last = max(text_lines(lc) or lc["lines"], key=lambda l: (round(l[1]), l[0]))
        last_fill = round(min(1.0, max(0.0, (last[2] - x0) / max(1.0, x1 - x0))), 2)
    breaks = story_breaks(cols, sid, paras) if paras else []
    widows = sum(1 for b in breaks if b["kind"] == "widow")
    orphans = sum(1 for b in breaks if b["kind"] == "orphan")
    syll = sum(1 for b in breaks if b["kind"] == "syllable")
    return Metrics(cpl=round(cpl, 1), lastFill=last_fill, holes=holes, overset=overset, overLines=(-(-overset // max(1, int(cpl))) if overset else 0),
                   lines=lines_total, emptyLast=empty_last, loose=round(loose, 1), runts=runts, sig=(lines_total, overset, widows + orphans, syll),
                   widows=widows, orphans=orphans, syll=syll, breaks=breaks)


def last_line_fill(cols: List[dict], sid: int, paras: List[Para], cand: Dict[int, float]) -> Dict[int, float]:
    """Relleno (0-1) de la última línea de cada párrafo candidato, alineando las líneas del PDF con el texto de los
    párrafos (por caracteres alfanuméricos). {} si no cuadra (se probarán ambas direcciones)."""
    scols = sorted((c for c in cols if c["story"] == sid), key=lambda c: c["n"])
    seq = []  # (texto alfanumérico, relleno)
    for c in scols:
        x0, _, x1, _ = c["rect"]
        for ln in sorted(text_lines(c), key=lambda l: (round(l[1]), l[0])):
            txt = _alnum(" ".join(w[2] for w in ln[4])) if len(ln) > 4 else ""
            seq.append((txt, min(1.0, max(0.0, (ln[2] - x0) / max(1.0, x1 - x0)))))
    out: Dict[int, float] = {}
    i = 0
    for p in paras:
        target = _alnum(p.text)
        if not target:
            continue
        acc = ""
        j = i
        while j < len(seq) and len(acc) < len(target) * 0.9:
            acc += seq[j][0]
            j += 1
        while j < len(seq) and not acc.endswith(target[-4:]) and len(acc) < len(target) * 1.1 + 8:
            acc += seq[j][0]
            j += 1
        if j == i or not acc.endswith(target[-4:]):
            return {}  # sin alineación fiable
        if p.idx in cand:
            out[p.idx] = seq[j - 1][1]
        i = j
    return out


# --------------------------------------------------------------------------- #
# Búsqueda
# --------------------------------------------------------------------------- #
class _Ctx:
    """Todo lo necesario para componer y medir variantes de UNA historia."""

    def __init__(self, base_idml: Path, work: Path, state: dict, path: str, dc_id: int, pages: List[int],
                 frame_items: Dict[int, dict], sp_pages: List[dict], frames: List[int], xml: str):
        self.base_idml, self.work, self.state, self.path, self.dc_id = base_idml, work, state, path, dc_id
        self.pages, self.frame_items, self.sp_pages, self.frames, self.xml = pages, frame_items, sp_pages, frames, xml
        self.entries: Dict[str, bytes] = {}
        self.n = 0
        self.lock = threading.Lock()
        self.evals = 0
        self.cache: Dict[tuple, Tuple[Metrics, List[dict]]] = {}
        self.prep = list(state.get("prep_cmds") or [])
        self.paras = parse_paragraphs(xml)     # para detectar viudas/huérfanas en cada variante (el texto no cambia entre variantes)
        # tablas reales de la historia: sus filas ocupan sitio pero no son líneas de texto (se miden en cada variante)
        self.tables = [{"header": int(re.search(r'HeaderRowCount="(\d+)"', t).group(1) if 'HeaderRowCount="' in t else 0),
                        "body": int(re.search(r'BodyRowCount="(\d+)"', t).group(1) if 'BodyRowCount="' in t else 0)}
                       for t in re.findall(r"<Table\b[^>]*>", xml)]
        self.tids: Dict[int, List[int]] = {}
        if self.tables:
            base_id = max((s["id"] for s in state.get("inspect", {}).get("stories", [])), default=0) + 1
            try:
                self.tids = eng.table_ids(base_idml, self.prep, {dc_id: self.tables}, base_id)
            except Exception:  # noqa: BLE001  (accesorio: sin ello las filas se miden como texto)
                self.tids = {}

    def variant_idml(self, xml: str, tag: str) -> Path:
        dst = self.work / f"{tag}.idml"
        with zipfile.ZipFile(self.base_idml) as zin, zipfile.ZipFile(dst, "w") as zout:
            import copy
            for info in zin.infolist():
                data = xml.encode("utf-8") if info.filename == self.path else zin.read(info.filename)
                zout.writestr(copy.copy(info), data)
        return dst

    def evaluate(self, tracking: Dict[int, float], scale: Optional[Dict[int, float]] = None,
                 keep: Optional[Dict[int, tuple]] = None) -> Tuple[Metrics, List[dict]]:
        scale, keep = scale or {}, keep or {}
        key = (tuple(sorted(tracking.items())), tuple(sorted(scale.items())), tuple(sorted(keep.items())))
        with self.lock:
            if key in self.cache:
                return self.cache[key]
            self.n += 1
            tag = f"v{self.n}"
            self.evals += 1
        idml = self.variant_idml(apply_fit(self.xml, tracking, scale, keep), tag)
        pdf = self.work / f"{tag}.pdf"
        steps = list(self.prep) + [("story.get", {"story": self.dc_id}),
                                   eng._Raw(["--pdf-options", json.dumps({"pages": ",".join(str(p + 1) for p in self.pages)}),
                                             "--export", pdf])]
        res, _ = eng._run_steps(idml, steps)
        got = next((r for r in reversed(res) if eng._is_story_get(r)), None)
        if got is None:
            raise eng.DesignCraftError("story.get no devolvió la historia")
        lines = pdf_lines_words(pdf)
        pdf.unlink(missing_ok=True)
        if lines is None:
            idml.unlink(missing_ok=True)
            raise eng.DesignCraftError("pdftotext no disponible: no se puede medir")
        cols: List[dict] = []
        trects: Dict[int, List[tuple]] = {}
        if self.tids.get(self.dc_id):
            try:
                geo = eng.table_rows_geometry(idml, self.prep, {self.dc_id: self.tables}, self.tids, self.sp_pages)
                for pg, rect in (geo.get(self.dc_id) or {}).get("rects", []):
                    trects.setdefault(pg, []).append(rect)
            except Exception:  # noqa: BLE001
                trects = {}
        idml.unlink(missing_ok=True)
        eng.column_gaps(lines, self.pages, {self.dc_id: self.frames}, self.frame_items, self.sp_pages, cols_out=cols, table_rects=trects)
        length = len(got.get("text", ""))
        m = measure_columns(cols, self.dc_id, int(got.get("oversetChars") or 0), length, self.paras)
        m["sig"] = (*m["sig"], got.get("lines"))
        with self.lock:
            self.cache[key] = (m, cols)
        return m, cols


class _St:
    """Estado de una variante: tracking uniforme `u` (delta sobre el efectivo de cada párrafo candidato), retoques por
    párrafo `dev` ({índice: delta absoluto} solo de los que se apartan de `u`), escala horizontal uniforme `scale` (%,
    None = la del estilo) y `keep` ({índice: (juntas, primeras, últimas)})."""
    __slots__ = ("u", "dev", "scale", "keep")

    def __init__(self, u: int = 0, dev: Optional[Dict[int, float]] = None, scale: Optional[int] = None,
                 keep: Optional[Dict[int, tuple]] = None):
        self.u, self.dev, self.scale, self.keep = u, dev or {}, scale, keep or {}

    def with_(self, **kw) -> "_St":
        d = dict(u=self.u, dev=self.dev, scale=self.scale, keep=self.keep)
        d.update(kw)
        return _St(**d)

    def touched(self) -> Dict[int, float]:
        return {i: d for i, d in self.dev.items() if d != self.u}

    def cost(self) -> float:
        c = W_UNI * abs(self.u) + sum(W_ADJ * abs(d - self.u) + W_PARA for d in self.touched().values())
        if self.scale and self.scale != 100:
            c += W_SCALE * abs(100 - self.scale)
        return c + W_KEEP * len(self.keep)


def _score(m: Metrics, st: _St) -> float:
    return m.penalty() + st.cost()


def text_lines(c: dict) -> List[tuple]:
    """Líneas de texto de una columna (sin las cajas de filas de tabla)."""
    return [l for l in c["lines"] if not is_table_line(l)]


def is_table_line(ln: tuple) -> bool:
    """La "línea" es la caja de una fila de tabla (`designcraft_engine.column_gaps` la sustituye por las líneas de sus celdas):
    ocupa sitio en la columna, pero no es texto de ningún párrafo."""
    return len(ln) > 5 and ln[5] == "T"


def _align(seq: List[Tuple[int, str]], paras: List[Para]) -> Optional[List[int]]:
    """Índice de párrafo de cada línea de `seq` ((columna, texto alfanumérico)), alineando por caracteres; None si no cuadra."""
    owner = [-1] * len(seq)
    i = 0
    for p in paras:
        target = _alnum(p.text)
        if not target:
            continue
        acc, j = "", i
        while j < len(seq) and len(acc) < len(target) * 0.9:
            acc += seq[j][1]
            j += 1
        while j < len(seq) and not acc.endswith(target[-4:]) and len(acc) < len(target) * 1.1 + 8:
            acc += seq[j][1]
            j += 1
        if j == i or not acc.endswith(target[-4:]):
            if j >= len(seq) and i < len(seq):
                for k in range(i, len(seq)):   # el texto sobrante no tiene líneas: lo último, aunque truncado, es de este párrafo
                    owner[k] = p.idx
                break
            return None
        for k in range(i, j):
            owner[k] = p.idx
        i = j
    return owner


def line_paragraphs(cols: List[dict], sid: int, paras: List[Para]) -> Optional[List[List[int]]]:
    """Índice de párrafo de cada línea del PDF de la historia, por columna (alineando por caracteres alfanuméricos
    como `last_line_fill`). None si no cuadra. Las filas de tabla (ver `is_table_line`) no pertenecen a ningún párrafo (-1)
    y no intervienen en el alineado."""
    scols = sorted((c for c in cols if c["story"] == sid), key=lambda c: c["n"])
    seq: List[Tuple[int, str]] = []   # (columna, texto)
    tbl: List[bool] = []
    for ci, c in enumerate(scols):
        for ln in sorted(c["lines"], key=lambda l: (round(l[1]), l[0])):
            seq.append((ci, _alnum(" ".join(w[2] for w in ln[4])) if len(ln) > 4 else ""))
            tbl.append(is_table_line(ln))
    keep = [k for k, t in enumerate(tbl) if not t]
    sub = _align([seq[k] for k in keep], paras)
    if sub is None:
        return None
    owner = [-1] * len(seq)
    for k, o in zip(keep, sub):
        owner[k] = o
    out: List[List[int]] = [[] for _ in scols]
    for (ci, _), o in zip(seq, owner):
        out[ci].append(o)
    return out


def _line_text(ln: tuple) -> str:
    return " ".join(w[2] for w in ln[4]) if len(ln) > 4 else ""


def story_breaks(cols: List[dict], sid: int, paras: list) -> List[dict]:
    """Viudas, huérfanas y sílabas sueltas de la historia, en orden: [{kind: widow|orphan|syllable, column, text, paragraph}].
    `column` es la columna (1-based) de la historia con la línea suelta y `text` esa línea. [] si no hay nada o si las
    líneas del PDF no se pueden alinear con los párrafos (ver el docstring del módulo)."""
    scols = sorted((c for c in cols if c["story"] == sid), key=lambda c: c["n"])
    lp = line_paragraphs(cols, sid, paras)
    if not lp:
        return []
    # (párrafo, índice de columna, nº de columna, texto) de cada línea, en orden de lectura
    flat: List[Tuple[int, int, int, str]] = []
    for ci, c in enumerate(scols):
        lines = sorted(c["lines"], key=lambda l: (round(l[1]), l[0]))
        for ln, owner in zip(lines, lp[ci]):
            flat.append((owner, ci, c["n"], _line_text(ln)))
    by_para: Dict[int, List[Tuple[int, int, str]]] = {}
    for owner, ci, n, txt in flat:
        if owner >= 0:
            by_para.setdefault(owner, []).append((ci, n, txt))
    out: List[dict] = []
    for idx in sorted(by_para):
        ls = by_para[idx]
        if len(ls) < 2:
            continue
        first_col, last_col = ls[0][0], ls[-1][0]
        widow = False
        if first_col != last_col:
            in_first = sum(1 for x in ls if x[0] == first_col)
            in_last = sum(1 for x in ls if x[0] == last_col)
            if in_last == 1:
                out.append({"kind": "widow", "column": ls[-1][1], "text": ls[-1][2], "paragraph": idx})
                widow = True
            elif in_first == 1:
                out.append({"kind": "orphan", "column": ls[0][1], "text": ls[0][2], "paragraph": idx})
        words = ls[-1][2].split()
        if widow or len(words) != 1:
            continue  # la viuda ya es la línea suelta: no se duplica el aviso
        n_al = len(_alnum(words[0]))
        hyphen = ls[-2][2].rstrip().endswith(("-", "\u00ad"))
        if 0 < n_al <= SYLL_MAX or (hyphen and 0 < n_al <= SYLL_HYPH_MAX):
            out.append({"kind": "syllable", "column": ls[-1][1], "text": ls[-1][2], "paragraph": idx})
    return out


def hole_culprits(cols: List[dict], sid: int, paras: List[Para]) -> List[int]:
    """Párrafos que causan un hueco al pie de columna: el que abre la columna siguiente y el que lo precede (si hay
    hueco es porque una regla de separación movió uno de ellos entero)."""
    scols = sorted((c for c in cols if c["story"] == sid), key=lambda c: c["n"])
    lp = line_paragraphs(cols, sid, paras)
    if lp is None:
        return []
    used = [i for i, c in enumerate(scols) if c["lines"]]
    if not used:
        return []
    pitches = []
    for c in scols:
        ys = sorted(l[1] for l in text_lines(c))
        pitches += [b - a for a, b in zip(ys, ys[1:]) if 4 < b - a < 80]
    pitch = sorted(pitches)[len(pitches) // 2] if pitches else 12.0
    out: List[int] = []
    for ci in range(used[-1]):
        c = scols[ci]
        gap = c["rect"][3] - max((l[3] for l in c["lines"]), default=c["rect"][1])
        if gap < pitch * 0.9 or not lp[ci + 1]:
            continue
        first = lp[ci + 1][0]
        before = max((o for o in lp[ci] if o >= 0), default=None) if lp[ci] else None
        for idx in (first, before):
            if idx is not None and idx >= 0 and idx not in out:
                out.append(idx)
    return out


def fit_story(ctx: _Ctx, max_delta: int, deadline: float, pool: ThreadPoolExecutor) -> dict:
    """Busca el ajuste de la historia, por escalones (cada uno solo si el anterior no basta):
      1. tracking UNIFORME en todos los párrafos de cuerpo y luego retoque por párrafo (pocos) para cerrar;
      2. escala horizontal 98-102 % de los párrafos de cuerpo;
      3. líneas juntas / primeras / últimas más laxas (1/1) SOLO en el párrafo que causa un hueco al pie de columna.
    Devuelve el resultado (ver `run`)."""
    t0 = time.time()
    styles = style_trackings(ctx.base_idml)
    paras = parse_paragraphs(ctx.xml)
    cand = candidates(paras, styles)
    base_m, base_cols = ctx.evaluate({})
    res = {"path": ctx.path, "tracking": {}, "scale": {}, "keep": {}, "uniform": 0, "before": _public(base_m),
           "base": {str(k): v for k, v in cand.items()},   # tracking efectivo de cada párrafo de cuerpo SIN ajuste (el frontend lo usa para aplicar el ajuste a texto nuevo)
           "after": _public(base_m), "changed": 0, "applied": False, "evals": 0, "seconds": 0.0, "status": "ok", "message": ""}

    def finish(status: str, message: str, m: Optional[Metrics] = None, st: Optional[_St] = None):
        res.update(status=status, message=message, evals=ctx.evals, seconds=round(time.time() - t0, 2))
        if m is not None:
            res["after"] = _public(m)
        if st is not None:
            tr, sc, kp = parts(st)
            if tr or sc or kp:
                res.update(tracking={str(k): v for k, v in tr.items()}, scale={str(k): v for k, v in sc.items()},
                           keep={str(k): list(v) for k, v in kp.items()}, uniform=st.u, changed=len(set(tr) | set(sc) | set(kp)),
                           applied=True)
        return res

    def parts(st: _St):
        tr = {}
        for i in cand:
            d = st.dev.get(i, st.u)
            if d:
                tr[i] = cand[i] + d
        sc = {i: float(st.scale) for i in cand} if st.scale and st.scale != 100 else {}
        return tr, sc, dict(st.keep)

    if base_m["holes"] == 0 and base_m["overset"] == 0 and base_m["emptyLast"] == 0 and not base_m.wo and not base_m["syll"]:
        return finish("ok", "Ya está ajustado: sin huecos ni texto sobrante, y el texto llega al pie.")
    if not cand:
        return finish("none", _cut_msg(base_m) or "No hay párrafos de cuerpo que se puedan ajustar.")
    fills = last_line_fill(base_cols, ctx.dc_id, paras, cand)
    warn_short = base_m["holes"] == 0 and base_m["overset"] == 0   # el aviso "faltan" solo si ese era el problema
    ranked_open = sorted((i for i in cand if fills.get(i, 1.0) >= OPEN_MIN_FILL), key=lambda i: -fills.get(i, 0.5))
    open_cands = ranked_open[:OPEN_MAX_CANDS]
    steps = list(range(STEP, max_delta + 1, STEP))
    fsteps = list(range(FINE_STEP, max_delta + 1, FINE_STEP)) or steps   # tracking uniforme: del mínimo al máximo, de 2 en 2
    rsteps = steps                                                      # pasos del retoque por párrafo (finos si falta poco)
    clip = lambda v: max(-max_delta, min(max_delta, v))
    # Si el problema de partida era sobrante o hueco, el objetivo es CUADRAR: una línea en blanco al pie cuesta más
    square = not warn_short
    w_empty = W_EMPTY_SQUARE if square else W_EMPTY
    score = lambda m, st: m.penalty(w_empty) + st.cost()

    cur = _St()
    cur_m, cur_cols = base_m, base_cols
    cur_s = score(base_m, cur)

    def evalst(st: _St) -> Tuple[Metrics, List[dict]]:
        tr, sc, kp = parts(st)
        return ctx.evaluate(tr, sc, kp)

    blocked = []   # variantes que quitaban un hueco/sobrante pero dejaban una viuda/huérfana (se descartan y se avisa)

    def allowed(m: Metrics) -> bool:
        """Nunca peor que el original en huecos, sobrante ni viudas/huérfanas (RESTRICCIÓN DURA: una variante que deja una
        línea suelta se descarta aunque quite un hueco), y MEJOR que el paso actual en alguno de ellos (los arreglos
        solo estéticos -espacios abiertos- no justifican tocar nada). Quitar viudas/huérfanas sí cuenta como mejora; las
        sílabas sueltas solo si no empeora nada más."""
        if m["holes"] > base_m["holes"] or m["overset"] > base_m["overset"]:
            return False
        if m.wo > base_m.wo:
            if m["holes"] < cur_m["holes"] or m["overset"] < cur_m["overset"]:
                blocked.append(1)
            return False
        no_worse = m["holes"] <= cur_m["holes"] and m["overset"] <= cur_m["overset"] and m.wo <= cur_m.wo
        if m["holes"] < cur_m["holes"] or m["overset"] < cur_m["overset"]:
            return m.wo <= cur_m.wo or m.wo <= base_m.wo
        if m.wo < cur_m.wo and m["holes"] <= cur_m["holes"] and m["overset"] <= cur_m["overset"]:
            return m["emptyLast"] <= max(cur_m["emptyLast"], base_m["emptyLast"])
        if no_worse and m["emptyLast"] < cur_m["emptyLast"]:
            return True
        # arreglos solo de viudas/sílabas: no valen si dejan líneas en blanco nuevas al pie
        return no_worse and m["syll"] < cur_m["syll"] and m["emptyLast"] <= cur_m["emptyLast"]

    def deficit(m: Metrics) -> bool:
        return m["holes"] > 0 or m["overset"] > 0 or m["emptyLast"] > 0 or m.wo > 0 or m["syll"] > 0

    def breaks_only(m: Metrics) -> bool:
        """El único problema son líneas sueltas (viudas, huérfanas, sílabas)."""
        return m["holes"] == 0 and m["overset"] == 0 and m["emptyLast"] == 0 and (m.wo > 0 or m["syll"] > 0)

    def small(m: Metrics) -> bool:
        """Lo que falta es poco: el retoque por párrafo puede cerrarlo."""
        return max(m["holes"], m["overLines"], m["emptyLast"]) <= REFINE_MAX_LINES

    def break_cands(m_cols: List[dict]) -> List[int]:
        """Párrafos de cuerpo que causan líneas sueltas: el dueño de la línea y el anterior (apretar uno recupera la línea;
        abrir el anterior empuja dos líneas)."""
        out: List[int] = []
        ids = [p.idx for p in paras]
        for b in story_breaks(m_cols, ctx.dc_id, paras):
            k = ids.index(b["paragraph"]) if b["paragraph"] in ids else -1
            for j in (k, k - 1):
                if j >= 0 and paras[j].idx in cand and paras[j].idx not in out:
                    out.append(paras[j].idx)
        return out

    fine_on = False

    def pool_cands() -> List[int]:
        """Párrafos que se prueban al apretar. En el retoque fino, los que tienen la última línea más corta: son los que
        ganan una línea con el menor ajuste (una última línea casi llena no se recupera sin apretar mucho)."""
        if not fine_on:
            return list(cand)
        return sorted(cand, key=lambda i: fills.get(i, 0.5))[:FINE_CANDS]

    def run_task(task: List[_St]):
        """Variantes de menor a mayor ajuste; para en la primera que cambia el número de líneas."""
        out = []
        for st in task:
            if time.time() > deadline:
                break
            m, _ = evalst(st)
            out.append((st, m))
            if m["sig"] != cur_m["sig"]:
                break
        return out

    def best_of(tasks: List[List[_St]]) -> Optional[Tuple[float, _St, Metrics]]:
        best = None
        for out in pool.map(run_task, tasks):
            for st, m in out:
                if not allowed(m):
                    continue
                s = score(m, st)
                if s < cur_s - MIN_GAIN and (best is None or s < best[0]):
                    best = (s, st, m)
        return best

    def take(best):
        nonlocal cur, cur_m, cur_s, cur_cols
        cur_s, cur, cur_m = best
        cur_cols = ctx.evaluate(*parts(cur))[1]

    def under() -> bool:
        return cur_m["holes"] == 0 and cur_m["overset"] == 0

    def directions(i: int, stage: int) -> List[int]:
        if breaks_only(cur_m):
            return [-1, 1] if stage == 0 else []
        if under():
            return [1] if stage == 0 else []
        f = fills.get(i)
        pref = 0 if f is None else (1 if f >= 0.5 else -1)
        if stage == 0:
            return [pref] if pref else [1, -1]
        return [-pref] if pref else []

    def resolved(m: Metrics) -> bool:
        return m["holes"] == 0 and m["overset"] == 0 and m["emptyLast"] == 0 and m.wo <= base_m.wo and m["syll"] <= base_m["syll"]

    # --- Retoque por párrafo (el microajuste de siempre) para cerrar lo que falte ---
    def refine(rounds: int = MAX_ROUNDS, stages: Tuple[int, ...] = (0, 1, 2)):
        nonlocal cur
        for _ in range(rounds):
            if not deficit(cur_m) or not small(cur_m) or time.time() > deadline:
                break
            best = None
            for stage in stages:
                tasks: List[List[_St]] = []
                room = len(cur.touched())
                u = cur.u
                if stage < 2:
                    for i in (break_cands(cur_cols) if breaks_only(cur_m) else (open_cands if under() else pool_cands())):
                        if i not in cur.touched() and room >= MAX_PARAS:
                            continue
                        for sgn in directions(i, stage):
                            tasks.append([cur.with_(dev={**cur.dev, i: clip(u + sgn * s)}) for s in rsteps])
                elif under():  # parejas que se abren a la vez
                    ranked = list(open_cands)[:4]
                    for a in range(len(ranked)):
                        for b in range(a + 1, len(ranked)):
                            if len({*cur.touched(), ranked[a], ranked[b]}) > MAX_PARAS:
                                continue
                            tasks.append([cur.with_(dev={**cur.dev, ranked[a]: clip(u + s), ranked[b]: clip(u + s)}) for s in rsteps])
                else:  # parejas (una se abre, otra se aprieta)
                    ranked = sorted(cand, key=lambda i: -abs(fills.get(i, 0.5) - 0.5))[:5]
                    for a in range(len(ranked)):
                        for b in range(a + 1, len(ranked)):
                            if len({*cur.touched(), ranked[a], ranked[b]}) > MAX_PARAS:
                                continue
                            for sa, sb in ((1, -1), (-1, 1)):
                                tasks.append([cur.with_(dev={**cur.dev, ranked[a]: clip(u + sa * s), ranked[b]: clip(u + sb * s)}) for s in rsteps])
                if time.time() > deadline:
                    break
                best = best_of(tasks)
                if best:
                    break
            if not best:
                break
            take(best)

    def uniform_stage():
        """Escalón 1a: tracking uniforme en todo el cuerpo (de 2 en 2: se queda con el MÍNIMO que resuelve) y retoque."""
        dirs = [-1, 1] if breaks_only(base_m) else ([1] if under() else ([-1, 1] if (base_m["holes"] > 0 and base_m["overset"] == 0) else [-1]))
        best = best_of([[cur.with_(u=sg * s)] for sg in dirs for s in fsteps])
        if best:
            take(best)
        refine()

    # --- Escalón 0 (falta poco): retoque fino SOLO de los párrafos con más probabilidad de ganar justo una línea ---
    fine = (not breaks_only(base_m)) and max(base_m["holes"], base_m["overLines"], base_m["emptyLast"]) <= FINE_MAX_LINES
    if fine:
        rsteps, fine_on = fsteps, True
        refine(min(MAX_PARAS, max(1, base_m["overLines"], base_m["holes"], base_m["emptyLast"])), stages=(0,))
        fine_on = False
        if not resolved(cur_m):
            # el retoque fino no basta (o dejó algo): se compara con el uniforme desde cero y se queda lo mejor
            snap = (cur_s, cur, cur_m, cur_cols)
            cur, cur_m, cur_cols = _St(), base_m, base_cols
            cur_s = score(base_m, cur)
            rsteps = steps
            uniform_stage()
            if snap[0] < cur_s:
                cur_s, cur, cur_m, cur_cols = snap
        rsteps = steps
    else:
        uniform_stage()

    # --- Escalón 2: escala horizontal (solo si el tracking no bastó) ---
    scaled = False
    if deficit(cur_m) and time.time() < deadline:
        opts = SCALE_OPEN if under() else SCALE_TIGHT
        best = best_of([[cur.with_(scale=sc)] for sc in opts])
        if best:
            take(best)
            scaled = True

    # --- Escalón 3: líneas juntas más laxas, solo donde hay un hueco al pie de columna ---
    kept = False
    if cur_m["holes"] > 0 and time.time() < deadline:
        culp = hole_culprits(cur_cols, ctx.dc_id, paras)[:4]
        order = culp + [i for i in cand if i not in culp]   # primero los sospechosos del PDF, luego el resto de párrafos de cuerpo
        # Solo se desactiva "líneas juntas": primeras/últimas líneas se quedan en lo que define el estilo (mínimo 2), así
        # el hueco se quita sin crear viudas ni huérfanas (y si aun así las crea, `allowed` descarta la variante).
        keeps = style_keeps(ctx.base_idml)
        by_idx = {p.idx: p for p in paras}
        relaxed = lambda i: (False, *keeps.get(by_idx[i].style, (KEEP_DEFAULT, KEEP_DEFAULT)))
        tasks = [[cur.with_(keep={**cur.keep, i: relaxed(i)})] for i in order[:KEEP_MAX_TRIES]]
        if len(culp) > 1:
            tasks.append([cur.with_(keep={**cur.keep, **{i: relaxed(i) for i in culp}})])
        best = best_of(tasks)
        if best:
            take(best)
            kept = True

    if (scaled or kept) and deficit(cur_m):
        refine(3)

    # --- Pasada de relleno ("cuadrar"): si el problema era sobrante/hueco y se pasó (quedan líneas libres al pie), se
    # retrocede por pasos de 1 (tracking uniforme y escala) y se abren 1-2 párrafos hasta cerrarlas, sin volver a crear
    # sobrante, hueco ni viudas/huérfanas (`allowed` las exige) ---
    def fill_pass():
        for _ in range(3):
            if cur_m["emptyLast"] == 0 or cur_m["overset"] > 0 or time.time() > deadline:
                break
            tasks: List[List[_St]] = []
            if cur.u:
                sgn = 1 if cur.u > 0 else -1
                for v in range(0, cur.u, sgn):   # del uniforme actual hacia 0, de uno en uno (los retoques conservan su desvío)
                    tasks.append([cur.with_(u=v, dev={i: d + (v - cur.u) for i, d in cur.dev.items()})])
            if cur.scale and cur.scale != 100:
                tasks.append([cur.with_(scale=None)])
            if cur.touched():
                for i in list(cur.touched()):   # un párrafo retocado vuelve al uniforme
                    tasks.append([cur.with_(dev={k: d for k, d in cur.dev.items() if k != i})])
            best = best_of(tasks) if tasks else None
            if best:
                take(best)
                continue
            before = cur_s
            refine(2)
            if cur_s >= before:
                break

    if FILL_PASS and square and cur_m["emptyLast"] > 0 and cur_m["overset"] == 0:
        rsteps = fsteps
        fill_pass()
        rsteps = steps

    if not (cur.u or cur.touched() or cur.scale or cur.keep):
        msg = _cut_msg(base_m) or "No se pudo ajustar con microajustes de tipografía."
        if blocked and base_m["holes"] > 0:
            msg += " Quitar el hueco habría dejado una viuda o huérfana: se deja el hueco."
        return finish("none", msg)
    status = "cut" if cur_m["overset"] else ("short" if warn_short and cur_m["emptyLast"] else "fitted")
    msg = _result_msg(cur_m, cur, warn_short, base_m)
    if blocked and cur_m["holes"] > 0:
        msg += " Quitar el hueco habría dejado una viuda o huérfana: se deja el hueco."
    return finish(status, msg, cur_m, cur)


def _public(m: Metrics) -> dict:
    out = {k: m[k] for k in ("holes", "overset", "overLines", "lines", "emptyLast", "loose", "runts", "cpl", "lastFill")}
    out.update(widows=m.get("widows", 0), orphans=m.get("orphans", 0), syll=m.get("syll", 0),
               breaks=[{k: b[k] for k in ("kind", "column", "text")} for b in m.get("breaks", [])])
    out["need"] = needed_lines(m)
    return out


def needed_lines(m: Metrics) -> int:
    """Líneas de texto que necesita la historia: las compuestas más las que faltan para lo sobrante, menos las libres al
    pie. Comparable entre variantes del texto (p. ej. con o sin un intertítulo): su diferencia son líneas ganadas/perdidas."""
    return int(m["lines"]) + int(m["overLines"]) - int(m["emptyLast"])


def _cut_msg(m: Metrics) -> str:
    if m["overset"] > 0:
        n = max(1, m["overLines"])
        return f"No se puede ajustar sin cortar: sobran ~{n} {'línea' if n == 1 else 'líneas'}: hay que cortar texto."
    if m["holes"] > 0:
        return f"No se pudo quitar el hueco ({m['holes']} {'línea' if m['holes'] == 1 else 'líneas'}) con microajustes de tracking."
    if m["emptyLast"] > 0:
        return _short_msg(m)
    if m.wo > 0:
        return f"No se pudo evitar {_wo_text(m)} con microajustes de tracking."
    if m["syll"] > 0:
        return "No se pudo evitar la sílaba suelta al final con microajustes de tracking."
    return ""


def _wo_text(m: Metrics) -> str:
    w, o = int(m.get("widows", 0)), int(m.get("orphans", 0))
    parts = ([f"{w} viuda" + ("s" if w != 1 else "")] if w else []) + ([f"{o} huérfana" + ("s" if o != 1 else "")] if o else [])
    return " y ".join(parts)


def _short_msg(m: Metrics, prefix: str = "") -> str:
    n = max(1, m["emptyLast"])
    return f"{prefix}faltan ~{n} {'línea' if n == 1 else 'líneas'}: añade texto."


def _result_msg(m: Metrics, st: _St, warn_short: bool = False, base: Optional[Metrics] = None) -> str:
    what = []
    if st.u or st.touched():
        what.append("tracking")
    if st.scale and st.scale != 100:
        what.append("escala")
    if st.keep:
        what.append("líneas juntas")
    how = what[0] if len(what) == 1 else ", ".join(what[:-1]) + " y " + what[-1]
    msg = f"Ajustado con {how}: " + ("1 hueco" if m["holes"] == 1 else f"{m['holes']} huecos")

    def add(sentence: str) -> None:
        nonlocal msg
        msg += (" " if msg.endswith(".") else ". ") + sentence

    if m["overset"] > 0:
        k = max(1, m["overLines"])
        add(f"Aún sobran ~{k} {'línea' if k == 1 else 'líneas'}: hay que cortar.")
    elif warn_short and m["emptyLast"] > 0:
        add("Aún " + _short_msg(m))
    elif m["emptyLast"] > 0:
        # el problema era sobrante o hueco: no es que "falte texto", solo queda aire al pie (mensaje neutro)
        k = m["emptyLast"]
        add(f"Queda{'n' if k != 1 else ''} ~{k} {'línea libre' if k == 1 else 'líneas libres'} al pie.")
    if m.wo > 0:
        add(f"Aún queda {_wo_text(m)}.")
    elif base is not None and base.wo > 0:
        add("Sin viudas ni huérfanas.")
    if m["syll"] > 0 and base is not None and m["syll"] >= base["syll"]:
        add("Aún queda una sílaba suelta al final de un párrafo.")
    elif base is not None and base["syll"] > 0:
        add("Sin sílabas sueltas.")
    return msg


def measure_recipe(ctx: _Ctx, max_delta: int, recipe: dict) -> dict:
    """Mide la historia con la MISMA receta de tipografía que un ajuste ya elegido (tracking uniforme + escala), sin buscar:
    sirve para comparar variantes del texto (con o sin un intertítulo, con cambios de la IA) en igualdad de condiciones."""
    t0 = time.time()
    styles = style_trackings(ctx.base_idml)
    cand = candidates(parse_paragraphs(ctx.xml), styles)
    u = max(-max_delta, min(max_delta, int(recipe.get("uniform") or 0)))
    sc = recipe.get("scale")
    sc = int(sc) if sc and 90 <= int(sc) <= 110 and int(sc) != 100 else None
    tr = {i: cand[i] + u for i in cand} if u else {}
    scale = {i: float(sc) for i in cand} if sc else {}
    base_m, _ = ctx.evaluate({})
    m, _ = ctx.evaluate(tr, scale) if (tr or scale) else (base_m, None)
    return {"path": ctx.path, "status": "measured", "applied": bool(tr or scale), "message": "", "uniform": u,
            "tracking": {str(k): v for k, v in tr.items()}, "scale": {str(k): v for k, v in scale.items()}, "keep": {},
            "before": _public(base_m), "after": _public(m), "changed": len(tr or scale), "evals": ctx.evals,
            "seconds": round(time.time() - t0, 2)}


def run(base_idml: Path, state: dict, stories_xml: Dict[str, str], targets: Optional[List[str]] = None,
        max_delta: Optional[int] = None, workers: int = WORKERS, work_root: Optional[Path] = None,
        recipe: Optional[dict] = None) -> dict:
    """Ajusta las historias `targets` (rutas `Stories/Story_x.xml`; por defecto todas las de `stories_xml` que se
    puedan ajustar). `base_idml` ya trae `stories_xml` aplicadas; `state` es el estado del job (inspect, mapping,
    prep_cmds). Con `recipe` ({"uniform": delta de tracking, "scale": %}) no se busca: solo se mide cada historia con esa receta. Devuelve {"results": {ruta: {...}}, "range": N, "seconds": s}."""
    t0 = time.time()
    if "inspect" not in state or "mapping" not in state:
        raise eng.DesignCraftError("El job no tiene análisis base")
    rng = max_delta if max_delta is not None else template_range(base_idml)
    rng = DEFAULT_RANGE if rng is None else rng
    rng = max(0, min(ABS_CAP, int(rng)))
    inspect = state["inspect"]
    sp_pages = []
    for sp in inspect.get("spreads", []):
        for p in sp.get("pages", []):
            sp_pages.append({"bounds": p["bounds"], "flat": len(sp_pages)})
    frame_items: Dict[int, dict] = {}
    for sp in inspect.get("spreads", []):
        eng._collect_text_frames(sp.get("items", []), frame_items)
    dc_stories = {s["id"]: s for s in inspect.get("stories", [])}
    work = Path(tempfile.mkdtemp(prefix="cf-", dir=str(work_root) if work_root else None))
    links = base_idml.parent / "Links"
    if links.is_dir():
        try:
            os.symlink(links, work / "Links")
        except OSError:
            pass
    deadline = t0 + MAX_SECONDS
    results: Dict[str, dict] = {}
    try:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for path in (targets if targets is not None else [k for k in stories_xml if k.startswith("Stories/")]):
                xml = stories_xml.get(path)
                sid = path[len("Stories/Story_"):-len(".xml")]
                d = state["mapping"].get(sid)
                st = dc_stories.get(d) if d is not None else None
                if xml is None or st is None:
                    results[path] = {"path": path, "status": "skip", "applied": False, "tracking": {}, "message": "La historia no está en el documento."}
                    continue
                frames = st["frames"]
                pages = sorted({eng._page_of(frame_items[f]["bounds"], sp_pages)[0] for f in frames if f in frame_items} - {None})
                if not pages:
                    results[path] = {"path": path, "status": "skip", "applied": False, "tracking": {}, "message": "El marco no está en ninguna página."}
                    continue
                ctx = _Ctx(base_idml, work, state, path, d, pages, frame_items, sp_pages, frames, xml)
                results[path] = measure_recipe(ctx, rng, recipe) if recipe is not None else fit_story(ctx, rng, deadline, pool)
    finally:
        import shutil
        shutil.rmtree(work, ignore_errors=True)
    return {"results": results, "range": rng, "seconds": round(time.time() - t0, 2)}

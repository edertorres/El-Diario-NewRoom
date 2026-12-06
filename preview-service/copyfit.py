"""Ajustar: microajuste automático del tracking por párrafo (sin LLM) de una historia de cuerpo (de una o varias
columnas, o enlazada), en los dos sentidos: por exceso (aprieta para quitar huecos al pie de columna y reducir el texto
sobrante) y por defecto (abre para que el texto llegue AL PIE de la última columna, con todas las columnas parejas).

Cómo funciona: cada variante modifica `Tracking` en los CharacterStyleRange de unos pocos párrafos de cuerpo, se
compone con DesignCraft (`story.get` + export PDF de las páginas de la historia en UNA invocación), se mide el PDF
(`pdftotext -bbox-layout`: líneas por columna, espaciado entre palabras, última línea de cada párrafo) y se puntúa.
La búsqueda es voraz: en cada ronda se prueban los párrafos candidatos (de menor a mayor delta, parando en el primer
delta que cambia el número de líneas), con varias variantes en paralelo, y si ninguno mejora solo, parejas
(uno se abre, otro se aprieta). Solo se devuelve un ajuste si MEJORA (menos huecos, menos sobrante o menos vacío al pie de la última columna, sin
empeorar huecos ni sobrante); si no, no se cambia nada. Si no se alcanza el objetivo dentro de la tolerancia se aplica lo
que mejore y se avisa de lo que falta ("sobran ~N líneas: corta texto" / "faltan ~N líneas: añade texto").

Rango: ±`DEFAULT_RANGE` milésimas de em respecto al tracking efectivo del párrafo (override o estilo), ampliable por
plantilla (etiqueta de documento `CUADRAR_TRACKING` en designmap.xml, ver `template_range`) o por petición, con tope
absoluto `ABS_CAP`. El cuerpo de letra no se toca.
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
W_ADJ = 0.5             # por milésima de em de ajuste
W_PARA = 3.0            # por párrafo tocado
LOOSE_RATIO = 1.35      # línea justificada "abierta": espacio entre palabras > 1,35 × la mediana
LOOSE_MIN_PT = 0.8      # y al menos 0,8 pt más que la mediana
W_EMPTY = 30.0          # por línea libre al pie de la ÚLTIMA columna (texto corto): menos que un hueco (W_HOLE)
MIN_GAIN = 1.0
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
    text = html.unescape("".join(_CONTENT.findall(body)))
    trackings = []
    for c in _CSR_TAG.finditer(body):
        t = re.search(r'\sTracking="([^"]*)"', c.group(1))
        trackings.append(float(t.group(1)) if t else None)
    return Para(idx, start, end, html.unescape(sm.group(1)) if sm else "", text, nested, trackings)


def apply_tracking(xml: str, tracking: Dict[int, float]) -> str:
    """Escribe `Tracking` en cada CharacterStyleRange de los párrafos indicados ({índice: valor absoluto})."""
    if not tracking:
        return xml
    out, pos = [], 0
    for p in parse_paragraphs(xml):
        if p.idx not in tracking:
            continue
        val = f'{tracking[p.idx]:g}'

        def csr(m, val=val):
            attrs = _TRACKING_ATTR.sub("", m.group(1))
            return f'<CharacterStyleRange{attrs} Tracking="{val}"{m.group(2)}>'
        out.append(xml[pos:p.start])
        out.append(_CSR_TAG.sub(csr, xml[p.start:p.end]))
        pos = p.end
    out.append(xml[pos:])
    return "".join(out)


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
    """holes, overset, overLines, lines, emptyLast, loose, runts, sig, lastFill (por índice de párrafo)."""

    def penalty(self) -> float:
        return (W_OVERSET * self["overset"] + W_HOLE * self["holes"] + W_EMPTY * self["emptyLast"]
                + self["loose"] + self["runts"])


def measure_columns(cols: List[dict], sid: int, overset: int, length: int) -> Metrics:
    """Métricas de la historia a partir de sus columnas (con líneas del PDF, ver `column_gaps(cols_out=...)`)."""
    scols = sorted((c for c in cols if c["story"] == sid), key=lambda c: c["n"])
    lines_total = sum(len(c["lines"]) for c in scols)
    # espacio medio entre palabras de las líneas justificadas (llegan hasta el borde derecho de su columna)
    gaps_by_line: List[Tuple[float, tuple, float]] = []
    runts = 0.0
    for c in scols:
        x0, _, x1, _ = c["rect"]
        for ln in c["lines"]:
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
        ys = sorted(l[1] for l in c["lines"])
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
    return Metrics(holes=holes, overset=overset, overLines=(-(-overset // max(1, int(cpl))) if overset else 0),
                   lines=lines_total, emptyLast=empty_last, loose=round(loose, 1), runts=runts, sig=(lines_total, overset))


def last_line_fill(cols: List[dict], sid: int, paras: List[Para], cand: Dict[int, float]) -> Dict[int, float]:
    """Relleno (0-1) de la última línea de cada párrafo candidato, alineando las líneas del PDF con el texto de los
    párrafos (por caracteres alfanuméricos). {} si no cuadra (se probarán ambas direcciones)."""
    scols = sorted((c for c in cols if c["story"] == sid), key=lambda c: c["n"])
    seq = []  # (texto alfanumérico, relleno)
    for c in scols:
        x0, _, x1, _ = c["rect"]
        for ln in sorted(c["lines"], key=lambda l: (round(l[1]), l[0])):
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

    def variant_idml(self, xml: str, tag: str) -> Path:
        dst = self.work / f"{tag}.idml"
        with zipfile.ZipFile(self.base_idml) as zin, zipfile.ZipFile(dst, "w") as zout:
            import copy
            for info in zin.infolist():
                data = xml.encode("utf-8") if info.filename == self.path else zin.read(info.filename)
                zout.writestr(copy.copy(info), data)
        return dst

    def evaluate(self, tracking: Dict[int, float]) -> Tuple[Metrics, List[dict]]:
        key = tuple(sorted(tracking.items()))
        with self.lock:
            if key in self.cache:
                return self.cache[key]
            self.n += 1
            tag = f"v{self.n}"
            self.evals += 1
        idml = self.variant_idml(apply_tracking(self.xml, tracking), tag)
        pdf = self.work / f"{tag}.pdf"
        steps = list(self.prep) + [("story.get", {"story": self.dc_id}),
                                   eng._Raw(["--pdf-options", json.dumps({"pages": ",".join(str(p + 1) for p in self.pages)}),
                                             "--export", pdf])]
        res, _ = eng._run_steps(idml, steps)
        got = next((r for r in reversed(res) if eng._is_story_get(r)), None)
        if got is None:
            raise eng.DesignCraftError("story.get no devolvió la historia")
        lines = pdf_lines_words(pdf)
        for f in (idml, pdf):
            f.unlink(missing_ok=True)
        if lines is None:
            raise eng.DesignCraftError("pdftotext no disponible: no se puede medir")
        cols: List[dict] = []
        eng.column_gaps(lines, self.pages, {self.dc_id: self.frames}, self.frame_items, self.sp_pages, cols_out=cols)
        length = len(got.get("text", ""))
        m = measure_columns(cols, self.dc_id, int(got.get("oversetChars") or 0), length)
        m["sig"] = (m["sig"][0], m["sig"][1], got.get("lines"))
        with self.lock:
            self.cache[key] = (m, cols)
        return m, cols


def _score(m: Metrics, deltas: Dict[int, float]) -> float:
    return m.penalty() + sum(W_ADJ * abs(d) + W_PARA for d in deltas.values() if d)


def fit_story(ctx: _Ctx, max_delta: int, deadline: float, pool: ThreadPoolExecutor) -> dict:
    """Busca el ajuste de la historia. Devuelve el resultado (ver `run`)."""
    t0 = time.time()
    styles = style_trackings(ctx.base_idml)
    paras = parse_paragraphs(ctx.xml)
    cand = candidates(paras, styles)
    base_m, base_cols = ctx.evaluate({})
    res = {"path": ctx.path, "tracking": {}, "before": _public(base_m), "after": _public(base_m), "changed": 0,
           "applied": False, "evals": 0, "seconds": 0.0, "status": "ok", "message": ""}

    def finish(status: str, message: str, m: Optional[Metrics] = None, tr: Optional[Dict[int, float]] = None):
        res.update(status=status, message=message, evals=ctx.evals, seconds=round(time.time() - t0, 2))
        if m is not None:
            res["after"] = _public(m)
        if tr:
            res["tracking"] = {str(k): v for k, v in tr.items()}
            res["changed"] = len(tr)
            res["applied"] = True
        return res

    if base_m["holes"] == 0 and base_m["overset"] == 0 and base_m["emptyLast"] == 0:
        return finish("ok", "Ya está ajustado: sin huecos ni texto sobrante, y el texto llega al pie.")
    if not cand:
        return finish("none", _cut_msg(base_m) or "No hay párrafos de cuerpo que se puedan ajustar.")
    if max_delta < STEP:
        return finish("none", "El rango de tracking es demasiado pequeño.")
    fills = last_line_fill(base_cols, ctx.dc_id, paras, cand)
    # Solo falta texto (sin huecos ni sobrante): se abre tracking hasta llegar al pie de la última columna
    warn_short = base_m["holes"] == 0 and base_m["overset"] == 0   # el aviso "faltan" solo si ese era el problema
    ranked_open = sorted((i for i in cand if fills.get(i, 1.0) >= OPEN_MIN_FILL), key=lambda i: -fills.get(i, 0.5))
    open_cands = ranked_open[:OPEN_MAX_CANDS]
    under = warn_short   # se recalcula en cada ronda
    steps = list(range(STEP, max_delta + 1, STEP))
    cur: Dict[int, float] = {}          # índice -> delta aplicado
    cur_m, cur_s = base_m, _score(base_m, {})

    def abs_tr(deltas: Dict[int, float]) -> Dict[int, float]:
        return {i: cand[i] + d for i, d in deltas.items() if d}

    def allowed(m: Metrics) -> bool:
        """Nunca peor que el original en huecos ni sobrante, y MEJOR que el paso actual en alguno de los dos (los
        arreglos solo estéticos -espacios abiertos, líneas sueltas- no justifican tocar el tracking)."""
        if m["holes"] > base_m["holes"] or m["overset"] > base_m["overset"]:
            return False
        if m["holes"] < cur_m["holes"] or m["overset"] < cur_m["overset"]:
            return True
        # menos vacío al pie de la última columna, sin crear huecos ni sobrante respecto al paso actual
        return m["emptyLast"] < cur_m["emptyLast"] and m["holes"] <= cur_m["holes"] and m["overset"] <= cur_m["overset"]

    def run_task(task: List[Dict[int, float]]):
        """Variantes de menor a mayor delta; para en la primera que cambia el número de líneas."""
        out = []
        for d in task:
            if time.time() > deadline:
                break
            m, _ = ctx.evaluate(abs_tr(d))
            out.append((d, m))
            if m["sig"] != cur_m["sig"]:
                break
        return out

    def directions(i: int, stage: int) -> List[int]:
        if under:
            return [1] if stage == 0 else []
        f = fills.get(i)
        pref = 0 if f is None else (1 if f >= 0.5 else -1)
        if stage == 0:
            return [pref] if pref else [1, -1]
        return [-pref] if pref else []

    for _ in range(MAX_ROUNDS):
        if cur_m["holes"] == 0 and cur_m["overset"] == 0 and cur_m["emptyLast"] == 0:
            break
        under = cur_m["holes"] == 0 and cur_m["overset"] == 0
        best: Optional[Tuple[float, Dict[int, float], Metrics]] = None
        for stage in (0, 1, 2):
            tasks: List[List[Dict[int, float]]] = []
            room = len({i for i, d in cur.items() if d})  # párrafos ya tocados
            if stage < 2:
                for i in (open_cands if under else cand):
                    if i not in cur and room >= MAX_PARAS:
                        continue
                    for sgn in directions(i, stage):
                        tasks.append([{**cur, i: sgn * s} for s in steps])
            elif under:  # parejas que se abren a la vez
                ranked = list(open_cands)[:4]
                pairs = [((ranked[a], 1), (ranked[b], 1)) for a in range(len(ranked)) for b in range(a + 1, len(ranked))]
                for (ia, sa), (ib, sb) in pairs:
                    if len({*cur, ia, ib}) > MAX_PARAS:
                        continue
                    tasks.append([{**cur, ia: sa * s, ib: sb * s} for s in steps])
            else:  # parejas (una se abre, otra se aprieta)
                ranked = sorted(cand, key=lambda i: -abs(fills.get(i, 0.5) - 0.5))[:5]
                for a in range(len(ranked)):
                    for b in range(a + 1, len(ranked)):
                        if len({*cur, ranked[a], ranked[b]}) > MAX_PARAS:
                            continue
                        for sa, sb in ((1, -1), (-1, 1)):
                            tasks.append([{**cur, ranked[a]: sa * s, ranked[b]: sb * s} for s in steps])
            if time.time() > deadline:
                break
            for out in pool.map(run_task, tasks):
                for d, m in out:
                    if not allowed(m):
                        continue
                    s = _score(m, d)
                    if s < cur_s - MIN_GAIN and (best is None or s < best[0]):
                        best = (s, d, m)
            if best:
                break
        if not best:
            break
        cur_s, cur, cur_m = best[0], best[1], best[2]
    tr = abs_tr(cur)
    if not tr:
        return finish("none", (_cut_msg(base_m) or "No se pudo ajustar con microajustes de tracking."))
    status = "cut" if cur_m["overset"] else ("short" if warn_short and cur_m["emptyLast"] else "fitted")
    return finish(status, _result_msg(cur_m, len(tr), warn_short), cur_m, tr)


def _public(m: Metrics) -> dict:
    return {k: m[k] for k in ("holes", "overset", "overLines", "lines", "emptyLast", "loose", "runts")}


def _cut_msg(m: Metrics) -> str:
    if m["overset"] > 0:
        n = max(1, m["overLines"])
        return f"No se puede ajustar sin cortar: sobran ~{n} {'línea' if n == 1 else 'líneas'}: hay que cortar texto."
    if m["holes"] > 0:
        return f"No se pudo quitar el hueco ({m['holes']} {'línea' if m['holes'] == 1 else 'líneas'}) con microajustes de tracking."
    if m["emptyLast"] > 0:
        return _short_msg(m)
    return ""


def _short_msg(m: Metrics, prefix: str = "") -> str:
    n = max(1, m["emptyLast"])
    return f"{prefix}faltan ~{n} {'línea' if n == 1 else 'líneas'}: añade texto."


def _result_msg(m: Metrics, n: int, warn_short: bool = False) -> str:
    parts = [f"Ajustado: {m['holes']} huecos" if m["holes"] != 1 else "Ajustado: 1 hueco",
             f"tracking en {n} {'párrafo' if n == 1 else 'párrafos'}"]
    msg = ", ".join(parts)
    if m["overset"] > 0:
        k = max(1, m["overLines"])
        msg += f". Aún sobran ~{k} {'línea' if k == 1 else 'líneas'}: hay que cortar."
    elif warn_short and m["emptyLast"] > 0:
        msg += ". Aún " + _short_msg(m)
    return msg


def run(base_idml: Path, state: dict, stories_xml: Dict[str, str], targets: Optional[List[str]] = None,
        max_delta: Optional[int] = None, workers: int = WORKERS, work_root: Optional[Path] = None) -> dict:
    """Ajusta las historias `targets` (rutas `Stories/Story_x.xml`; por defecto todas las de `stories_xml` que se
    puedan ajustar). `base_idml` ya trae `stories_xml` aplicadas; `state` es el estado del job (inspect, mapping,
    prep_cmds). Devuelve {"results": {ruta: {...}}, "range": N, "seconds": s}."""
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
            for path in (targets if targets is not None else list(stories_xml)):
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
                results[path] = fit_story(ctx, rng, deadline, pool)
    finally:
        import shutil
        shutil.rmtree(work, ignore_errors=True)
    return {"results": results, "range": rng, "seconds": round(time.time() - t0, 2)}

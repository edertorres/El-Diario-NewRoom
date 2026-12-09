"""Motor de análisis/preview basado en DesignCraft (designcraft-cli).

Abre el IDML directamente, renderiza PNG por página y PDF, y mide la capacidad
real de cada historia etiquetada (ScriptLabel) agregando texto de relleno hasta
que desborda.
"""
import glob
import hashlib
import json
import logging
import os
import re
import shutil
import struct
import statistics
import subprocess
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Dict, Iterable, List, Optional

logger = logging.getLogger("preview-service")

DC_BIN = os.environ.get("DC_BIN", "/opt/designcraft/usr/bin/designcraft-cli")
DC_TIMEOUT = 60  # segundos por invocación
RENDER_SCALE = 2
WEBP_QUALITY = 75  # ~100-220 KB por página según la escala (el PNG a escala 2 pesa ~800 KB)
PROBE_ATTEMPTS = 3
PROBE_MAX_SIZE = 30000  # tope del relleno del primer sondeo

# Relleno para medir la capacidad: prosa periodística en español (tildes, ñ, mayúsculas iniciales,
# cifras, comillas y signos) para que la distribución de anchos de glifo y la longitud media de
# palabra se parezcan a la del texto real; el latín de "lorem ipsum" no tiene tildes ni ñ ni
# cifras y sesga la capacidad. Si el texto del marco está en mayúsculas, el relleno también.
_FILLER = (
    "La Gobernación de Risaralda informó este lunes que, durante los próximos tres meses, "
    "se invertirán cerca de 4.800 millones de pesos en la rehabilitación de las vías rurales "
    "afectadas por las lluvias. «Es una deuda histórica con el campo», señaló el secretario "
    "de Infraestructura, Carlos Alberto Giraldo, quien además anunció nuevas jornadas de "
    "atención en Pereira, Dosquebradas y La Virginia. Según los líderes comunales, más de "
    "2.500 familias de la zona cafetera siguen esperando respuestas por los daños en puentes, "
    "acueductos y escuelas. En otro frente, la Policía Metropolitana reportó una reducción "
    "del 18 % en los hurtos frente al año anterior, aunque los ciudadanos piden más "
    "presencia en los barrios del sur. Entre tanto, el equipo local se prepara para el "
    "partido del sábado, en el que buscará sumar su quinta victoria consecutiva ante un "
    "rival que llega con la moral en alto. "
)


# Palabras por carácter del relleno (espacios incluidos): sirve para estimar la capacidad de palabras
# cuando el texto del marco es el de la plantilla (en latín/lorem, de palabras más largas que las del español).
_FILLER_WPC = len(_FILLER.split()) / len(_FILLER.strip())


def _filler_for(base: str, size: int) -> str:
    """Relleno de `size` caracteres con el mismo registro de mayúsculas que `base`."""
    letters = [c for c in base if c.isalpha()]
    upper = len(letters) >= 5 and sum(c.isupper() for c in letters) / len(letters) >= 0.7
    src = _FILLER.upper() if upper else _FILLER
    return (src * (size // len(src) + 1))[:size]


class DesignCraftError(RuntimeError):
    pass


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #
class _Raw(list):
    """Argumentos crudos del CLI (--page, --scale, --export...) intercalados entre comandos."""


def _run_steps(idml: Path, steps: list):
    """Ejecuta `designcraft-cli run` con comandos y argumentos crudos EN ORDEN y devuelve (resultados, warnings).

    Cada paso es una tupla (id, params dict) -> `--cmd id=json`, o un `_Raw([...])` con argumentos tal cual.
    El CLI procesa los argumentos en orden: un `--export` refleja el estado del documento en ese punto,
    de modo que en una sola invocación se puede renderizar y luego medir capacidad (que altera el texto).
    Cada comando imprime una línea JSON (algunos no imprimen nada).
    """
    args = [DC_BIN, "run", "--in", str(idml)]
    for st in steps:
        if isinstance(st, _Raw):
            args += [str(a) for a in st]
        else:
            cid, params = st
            args += ["--cmd", f"{cid}={json.dumps(params, ensure_ascii=False)}"]
    try:
        proc = subprocess.run(args, capture_output=True, text=True, timeout=DC_TIMEOUT)
    except subprocess.TimeoutExpired:
        raise DesignCraftError(f"designcraft-cli superó {DC_TIMEOUT}s")
    except FileNotFoundError:
        raise DesignCraftError(f"No se encontró designcraft-cli en {DC_BIN}")
    if proc.returncode != 0:
        raise DesignCraftError((proc.stderr or proc.stdout).strip()[:500])
    results = []
    for line in proc.stdout.split("\n"):  # no splitlines(): U+2028 va dentro del JSON
        line = line.strip()
        if line.startswith(("{", "[")):
            try:
                results.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    warnings = [l[len("warning:"):].strip() for l in proc.stderr.splitlines() if l.startswith("warning:")]
    return results, warnings


def _run_cli(idml: Path, cmds: List[tuple], extra: Optional[List[str]] = None):
    """Ejecuta `designcraft-cli run` y devuelve (resultados JSON por comando, warnings).

    `cmds` es una lista de (id, params dict). `extra` son argumentos tras los
    comandos (--scale, --all-pages, --export...).
    """
    steps: list = list(cmds)
    if extra:
        steps.append(_Raw(extra))
    return _run_steps(idml, steps)


# --------------------------------------------------------------------------- #
# Conversión .designcraft -> .idml
# --------------------------------------------------------------------------- #
DC_MIMETYPE = "application/vnd.designcraft+zip"


def _designcraft_labels(path: Path) -> Dict[int, str]:
    """{id de item: etiqueta de script} leído del document.json del .designcraft."""
    labels: Dict[int, str] = {}

    def walk(o):
        if isinstance(o, dict):
            lab, iid = o.get("label"), o.get("id")
            if isinstance(lab, str) and lab.strip() and isinstance(iid, int):
                labels[iid] = lab.strip()
            for v in o.values():
                walk(v)
        elif isinstance(o, list):
            for v in o:
                walk(v)

    with zipfile.ZipFile(path) as z:
        if "document.json" not in z.namelist():
            return labels
        doc = json.loads(z.read("document.json").decode("utf-8"))
    walk(doc.get("spreads", []))
    return labels


def _inject_labels(idml_path: Path, labels: Dict[int, str]) -> int:
    """DesignCraft no escribe el ScriptLabel en el IDML: se añade como
    <Properties><Label><KeyValuePair Key="Label" Value=".."/></Label></Properties>
    en cada item cuyo Self es u<hex(id)>. Devuelve cuántas etiquetas se escribieron."""
    from xml.sax.saxutils import quoteattr

    by_self = {f"u{i:x}": lab for i, lab in labels.items()}
    done = 0
    tmp = idml_path.with_suffix(".tmp")
    with zipfile.ZipFile(idml_path) as zin, zipfile.ZipFile(tmp, "w") as zout:
        for info in zin.infolist():
            data = zin.read(info.filename)
            if re.match(r"Spreads/.*\.xml$", info.filename):
                text = data.decode("utf-8")

                def sub(m):
                    nonlocal done
                    lab = by_self.get(m.group(2))
                    if lab is None:
                        return m.group(0)
                    done += 1
                    kv = f'<Label><KeyValuePair Key="Label" Value={quoteattr(lab)}/></Label>'
                    name, attrs, selfclose = m.group(1), m.group(3), m.group(4)
                    head = f'<{name} Self="{m.group(2)}"{attrs}'
                    if selfclose:
                        return f"{head}><Properties>{kv}</Properties></{name}>"
                    return f"{head}><Properties>{kv}</Properties>"

                # Solo se etiqueta si el item no tiene ya <Properties> propio
                # (se maneja aparte para insertar dentro del existente).
                def sub_existing(m):
                    nonlocal done
                    lab = by_self.get(m.group(2))
                    if lab is None:
                        return m.group(0)
                    done += 1
                    kv = f'<Label><KeyValuePair Key="Label" Value={quoteattr(lab)}/></Label>'
                    return f"{m.group(1)}<Properties>{kv}"

                text = re.sub(r'(<\w+ Self="(u[0-9a-f]+)"[^>]*[^/]>\s*)<Properties>', sub_existing, text)
                text = re.sub(r'<(\w+) Self="(u[0-9a-f]+)"([^>]*?)(/?)>(?!\s*<Properties>)', sub, text)
                data = text.encode("utf-8")
            zout.writestr(info, data)
    tmp.replace(idml_path)
    return done


def convert_designcraft_to_idml(src, dst) -> List[str]:
    """Convierte un .designcraft en un IDML (dst). Devuelve la lista de avisos.

    Lanza DesignCraftError si el archivo no es un .designcraft válido o falla la conversión.
    """
    src, dst = Path(src), Path(dst)
    try:
        with zipfile.ZipFile(src) as z:
            names = z.namelist()
            mime = z.read("mimetype").decode("utf-8", "replace").strip() if "mimetype" in names else ""
    except zipfile.BadZipFile:
        raise DesignCraftError("El archivo no es un ZIP válido (no es un .designcraft)")
    if mime != DC_MIMETYPE or "document.json" not in names:
        raise DesignCraftError("El archivo no es una plantilla DesignCraft válida (mimetype/document.json)")

    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.unlink(missing_ok=True)
    res, warnings = _run_cli(src, [("file.idmlLosses", {}), ("file.exportIdml", {"path": str(dst)})])
    if len(res) < 2 or not dst.exists():
        raise DesignCraftError("DesignCraft no generó el IDML")
    losses = res[0] if isinstance(res[0], dict) else {}
    if losses.get("editorialNotes"):
        warnings.append(f"Se pierden {losses['editorialNotes']} nota(s) editorial(es) al convertir a IDML")
    if losses.get("endnotes"):
        warnings.append(f"{losses['endnotes']} nota(s) final(es) pasan a texto plano al convertir a IDML")
    try:
        labels = _designcraft_labels(src)
        written = _inject_labels(dst, labels)
    except Exception as e:  # noqa: BLE001
        raise DesignCraftError(f"No se pudieron conservar las etiquetas de script: {e}")
    if written < len(labels):
        warnings.append(f"Solo se conservaron {written} de {len(labels)} etiquetas de script")
    return warnings


# --------------------------------------------------------------------------- #
# Conversión .idml -> .designcraft (conserva las etiquetas de script)
# --------------------------------------------------------------------------- #
_LABELABLE = {"TextFrame", "Rectangle", "Oval", "Polygon", "GraphicLine", "Group"}
_GRAPHIC_TAGS = {"Image", "PDF", "EPS", "ImportedPage"}
MATCH_TOLERANCE = 1.0  # pt: máxima diferencia de bounds para emparejar


def _matrix(s: Optional[str]) -> List[float]:
    return [float(x) for x in s.split()] if s else [1, 0, 0, 1, 0, 0]


def _mul(a: List[float], b: List[float]) -> List[float]:
    """Aplica a y luego b (IDML: x' = a*x + c*y + tx)."""
    return [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
            a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
            a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]]


def _own_label(el: ET.Element) -> Optional[str]:
    props = el.find("Properties")
    if props is None:
        return None
    for kv in props.iter("KeyValuePair"):
        if kv.get("Key") == "Label" and (kv.get("Value") or "").strip():
            return kv.get("Value").strip()
    return None


def _idml_labeled_items(idml: Path) -> List[dict]:
    """Items etiquetados del IDML: {spread, label, id, bounds} con bounds relativos
    a la esquina sup-izq de la primera página de su spread (como DesignCraft)."""
    out: List[dict] = []
    with zipfile.ZipFile(idml) as z:
        dm = ET.fromstring(z.read("designmap.xml"))
        srcs = [e.get("src") for e in dm if _local(e.tag) == "Spread"]
        for si, src in enumerate(srcs):
            sp = ET.fromstring(z.read(src)).find("Spread")
            if sp is None:
                continue
            pages: List[tuple] = []
            found: List[dict] = []

            def walk(el, m):
                for ch in el:
                    tag = ch.tag
                    if tag == "Page":
                        t = _mul(_matrix(ch.get("ItemTransform")), m)
                        y0, x0 = [float(v) for v in ch.get("GeometricBounds").split()][:2]
                        pages.append((t[4] + x0, t[5] + y0))
                    elif tag in _LABELABLE:
                        t = _mul(_matrix(ch.get("ItemTransform")), m)
                        pts = [[float(v) for v in p.get("Anchor").split()] for p in ch.iter("PathPointType")]
                        label = _own_label(ch)
                        if pts and label:
                            xs = [t[0] * x + t[2] * y + t[4] for x, y in pts]
                            ys = [t[1] * x + t[3] * y + t[5] for x, y in pts]
                            graphic = tag in ("Rectangle", "Oval", "Polygon") and any(
                                _local(d.tag) in _GRAPHIC_TAGS for d in ch.iter())
                            found.append({"spread": si, "label": label, "id": ch.get("Self"), "graphic": graphic,
                                          "bounds": [min(xs), min(ys), max(xs), max(ys)]})
                        if tag == "Group":
                            walk(ch, t)

            walk(sp, _matrix(sp.get("ItemTransform")))
            ox, oy = pages[0] if pages else (0.0, 0.0)
            for f in found:
                b = f["bounds"]
                f["bounds"] = [b[0] - ox, b[1] - oy, b[2] - ox, b[3] - oy]
            out.extend(found)
    return out


def _dc_items(doc: dict) -> List[dict]:
    """Aplana document.inspect en [{spread, id, bounds}] con bounds en coordenadas de spread.

    Los hijos de un grupo vienen en el espacio interno del grupo: se trasladan
    con la diferencia entre los bounds del grupo y la unión de los de sus hijos.
    """
    out: List[dict] = []

    def walk(items, si, dx, dy):
        for it in items:
            b = it["bounds"]
            out.append({"spread": si, "id": it["id"], "bounds": [b[0] + dx, b[1] + dy, b[2] + dx, b[3] + dy]})
            kids = it.get("children") or it.get("items") or []
            if kids:
                gx = min(k["bounds"][0] for k in kids)
                gy = min(k["bounds"][1] for k in kids)
                walk(kids, si, b[0] + dx - gx, b[1] + dy - gy)

    for sp in doc.get("spreads", []):
        walk(sp.get("items", []), sp["index"], 0.0, 0.0)
    return out


def _match_labels(idml_items: List[dict], dc_items: List[dict]) -> tuple:
    """Empareja cada etiqueta con un único objeto DC (menor diferencia máxima de bounds).
    Devuelve ({id dc: etiqueta}, [etiquetas sin emparejar])."""
    pairs = []
    for i, it in enumerate(idml_items):
        for d in dc_items:
            if d["spread"] != it["spread"]:
                continue
            diff = max(abs(p - q) for p, q in zip(it["bounds"], d["bounds"]))
            if diff < MATCH_TOLERANCE:
                pairs.append((diff, i, d["id"]))
    pairs.sort()
    used_items, used_dc, assigned = set(), set(), {}
    for diff, i, did in pairs:
        if i in used_items or did in used_dc:
            continue
        used_items.add(i)
        used_dc.add(did)
        assigned[did] = idml_items[i]["label"]
    missing = [it["label"] for i, it in enumerate(idml_items) if i not in used_items]
    return assigned, missing


def convert_idml_to_designcraft(src, dst, images: Iterable = ()) -> List[str]:
    """Convierte un IDML en .designcraft (dst) conservando las etiquetas de script,
    que DesignCraft no importa: se reaplican emparejando por geometría.

    `images`: rutas de las fotos que el IDML enlaza por nombre; deben estar en la carpeta de `dst`. Se reenlazan (rellenando
    el marco sin deformar) y el .designcraft las vincula por nombre RELATIVO a su carpeta (más una miniatura incrustada):
    abierto junto a las fotos las resuelve. El IDML puede traer una miniatura incrustada de la plantilla; así se sustituye."""
    src, dst = Path(src), Path(dst)
    if not zipfile.is_zipfile(src):
        raise DesignCraftError("El archivo no es un IDML válido (no es un ZIP)")
    try:
        items = _idml_labeled_items(src)
    except (KeyError, ET.ParseError, ValueError) as e:
        raise DesignCraftError(f"IDML no válido: {e}")
    saved = {Path(i).name.lower(): Path(i) for i in images}
    res, warnings = _run_cli(src, [("document.inspect", {})] + ([("links.list", {})] if saved else []))
    if not res or not isinstance(res[0], dict):
        raise DesignCraftError("DesignCraft no pudo abrir el IDML")
    assigned, missing = _match_labels(items, _dc_items(res[0]))

    by_label: Dict[str, List[int]] = {}
    for did, label in assigned.items():
        by_label.setdefault(label, []).append(did)
    links = res[1] if len(res) > 1 and isinstance(res[1], list) else []
    cmds = _relink_commands(links, saved, ("missing", "modified", "embedded")) if saved else []
    cmds += [("object.label", {"label": label, "ids": ids}) for label, ids in by_label.items()]
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.unlink(missing_ok=True)
    cmds.append(("file.save", {"path": str(dst)}))
    _, w2 = _run_cli(src, cmds)
    warnings += w2
    if not dst.exists():
        raise DesignCraftError("DesignCraft no generó el .designcraft")
    for label in missing:
        warnings.append(f"No se pudo conservar la etiqueta de script '{label}' (no se encontró el objeto en DesignCraft)")
    return warnings


# --------------------------------------------------------------------------- #
# Etiquetas desde el IDML (replica findScriptLabel de services/idmlEngine.ts)
# --------------------------------------------------------------------------- #
def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _find_script_label(node: ET.Element) -> Optional[str]:
    for attr in ("Label", "label", "ScriptLabel", "Name"):
        val = node.get(attr)
        if val and val.strip() and not val.startswith("$ID/") and not val.startswith("u"):
            try:
                float(val)
                continue  # numérico
            except ValueError:
                return val.strip()
    for el in node.iter():
        if el is node:
            continue
        name = _local(el.tag).lower()
        if name == "keyvaluepair":
            key = (el.get("Key") or el.get("key") or "").lower()
            if key == "label":
                val = el.get("Value") or el.get("value")
                if val and val.strip():
                    return val.strip()
        if name == "label" and (el.text or "").strip():
            return el.text.strip()
    return None


# DesignCraft representa una tabla dentro del texto de la historia con este carácter (3 bytes UTF-8)
TABLE_MARK = "\ue009"


def _idml_story_info(idml_path: Path):
    """Devuelve (orden de historias del designmap, {storyId IDML: etiqueta}, {storyId: texto})."""
    order: List[str] = []
    labels: Dict[str, str] = {}
    texts: Dict[str, str] = {}
    with zipfile.ZipFile(idml_path) as z:
        names = z.namelist()
        if "designmap.xml" in names:
            dm = z.read("designmap.xml").decode("utf-8", "replace")
            order = [m.group(1) for m in re.finditer(r'src="Stories/Story_([^".]+)\.xml"', dm)]
        for n in sorted(x for x in names if re.match(r"Spreads/.*\.xml$", x)):
            root = ET.fromstring(z.read(n))
            for tf in root.iter():
                if _local(tf.tag) != "TextFrame":
                    continue
                sid = tf.get("ParentStory")
                lab = _find_script_label(tf)
                if sid and lab and sid not in labels:
                    labels[sid] = lab
        for sid in set(order) | set(labels):
            path = f"Stories/Story_{sid}.xml"
            if path not in names:
                continue
            root = ET.fromstring(z.read(path))
            parts: List[str] = []

            def walk(node) -> None:
                for el in node:
                    t = _local(el.tag)
                    if t == "Table":
                        parts.append(TABLE_MARK)  # DesignCraft cuenta cada tabla como U+E009; el texto de sus celdas no es de la historia
                    elif t == "Content":
                        parts.append(el.text or "")
                    elif t == "Br":
                        parts.append("\n")
                    else:
                        walk(el)

            walk(root)
            texts[sid] = "".join(parts)
    return order, labels, texts


# Fuentes de símbolos (viñetas): su tramo no es texto del usuario ni sirve para medir la capacidad
_SYMBOL_FONT = re.compile(r"zapf|dingbats|wingdings|webdings|symbol", re.I)
# Estilo de carácter del crédito de foto de una leyenda (va al final y no es "cuerpo")
_CREDIT_STYLE = "CREDITOLEYENDA"
# Estilos de párrafo de las tablas (los de la plantilla "TABLA…" o los que inyecta la app): su texto no es cuerpo
_TABLE_PSTYLE = re.compile(r"ParagraphStyle/TABLA\b")
_OBJECT_MARKS = ("\ufffc", "\x08")  # marcador de objeto anclado dentro de un Content


def _csr_font(csr) -> str:
    f = csr.get("AppliedFont") or ""
    if not f:
        for el in csr.iter():
            if _local(el.tag) == "AppliedFont":
                f = el.text or ""
                break
    return f


def _story_layout(xml: bytes) -> dict:
    """Estructura de una historia del IDML, en el mismo orden y con el mismo texto que `_idml_story_info`.

    Devuelve {"text": texto (Content + "\n" por Br), "body_end": offset en BYTES UTF-8 donde termina el
    último tramo de cuerpo (None si no hay), "fixed": [(ini, fin)] rangos en bytes de caracteres que no
    escribe el usuario: viñetas de fuente de símbolos y marcadores de objetos anclados}.
    Un tramo de cuerpo no usa fuente de símbolos, no es CREDITOLEYENDA y no contiene objetos anclados.
    """
    root = ET.fromstring(xml)
    parts: List[str] = []
    pos = [0]
    fixed: List[tuple] = []
    tables: List[dict] = []
    body_end: List[Optional[int]] = [None]

    def add(txt: str) -> tuple:
        a = pos[0]
        parts.append(txt)
        pos[0] += len(txt.encode("utf-8"))
        return a, pos[0]

    def csr_visit(csr, table_para: bool = False) -> None:
        style = csr.get("AppliedCharacterStyle") or ""
        symbol = bool(_SYMBOL_FONT.search(_csr_font(csr)))
        credit = _CREDIT_STYLE in style
        anchored = any(_local(c.tag) not in ("Properties", "Content", "Br", "Table") for c in csr)
        for c in csr:
            t = _local(c.tag)
            if t == "Table":
                # la tabla es un carácter (U+E009) que escribe la app, no el usuario: fijo, y no es "cuerpo"
                a, b = add(TABLE_MARK)
                fixed.append((a, b))
                tables.append({"header": int(c.get("HeaderRowCount") or 0), "body": int(c.get("BodyRowCount") or 0),
                               "footer": int(c.get("FooterRowCount") or 0)})
            elif t == "Content":
                txt = c.text or ""
                a, b = add(txt)
                if symbol:
                    fixed.append((a, b))
                else:
                    # marcadores de objeto anclado: fijos aunque el tramo sea de texto
                    off = a
                    for ch in txt:
                        n = len(ch.encode("utf-8"))
                        if ch in _OBJECT_MARKS:
                            fixed.append((off, off + n))
                        off += n
                    if not credit and not anchored and txt and not table_para:
                        body_end[0] = b
            elif t == "Br":
                add("\n")

    def visit(el, table_para: bool = False) -> None:
        for c in el:
            t = _local(c.tag)
            if t == "ParagraphStyleRange":
                # párrafos de tabla (título, fuente, filas con tabuladores): texto de la app, no es cuerpo para el sondeo
                visit(c, bool(_TABLE_PSTYLE.search(c.get("AppliedParagraphStyle") or "")))
            elif t == "CharacterStyleRange":
                csr_visit(c, table_para)
            elif t == "Content":
                add(c.text or "")
            elif t == "Br":
                add("\n")
            elif t not in ("Properties",):
                visit(c, table_para)

    story = next((e for e in root.iter() if _local(e.tag) == "Story"), root)
    visit(story)
    return {"text": "".join(parts), "body_end": body_end[0], "fixed": fixed, "tables": tables}


def _story_layouts(idml_path: Path, sids: Iterable[str]) -> Dict[str, dict]:
    """{storyId IDML: layout} de las historias pedidas (las que no existen o no parsean se omiten)."""
    out: Dict[str, dict] = {}
    with zipfile.ZipFile(idml_path) as z:
        names = set(z.namelist())
        for sid in sids:
            path = f"Stories/Story_{sid}.xml"
            if path not in names:
                continue
            try:
                out[sid] = _story_layout(z.read(path))
            except ET.ParseError:
                continue
    return out


_TRACKING_ATTR = re.compile(rb'<CharacterStyleRange\b[^>]*?\sTracking="([^"]*)"')


def _tracking_sigs(idml_path: Path, sids: Iterable[str]) -> Dict[str, str]:
    """{storyId IDML: firma} del tracking escrito en el XML de cada historia ('' si no hay ninguno)."""
    out: Dict[str, str] = {}
    with zipfile.ZipFile(idml_path) as z:
        names = set(z.namelist())
        for sid in sids:
            path = f"Stories/Story_{sid}.xml"
            if path not in names:
                continue
            vals = _TRACKING_ATTR.findall(z.read(path))
            if vals:
                out[sid] = hashlib.sha1(b"|".join(vals)).hexdigest()[:12]
    return out


_STORY_PATH = re.compile(r"Stories/Story_[A-Za-z0-9]+\.xml")
STYLES_PATH = "Resources/Styles.xml"  # con tablas, el cliente envía también los estilos "TABLA…" que la plantilla no trae
MAX_STYLES_XML = 8 * 1024 * 1024
MAX_STORY_XML = 2 * 1024 * 1024  # por historia
MAX_STORIES_TOTAL = 16 * 1024 * 1024


_TEXTFRAME_RE = re.compile(r"<TextFrame\b([^>]*[^/>])>(.*?)</TextFrame>", re.S)   # no self-closing: no arrastraría el elemento siguiente
_PARENT_STORY_RE = re.compile(r'\bParentStory="([^"]*)"')
_WRAP_MODE_RE = re.compile(r'(<TextWrapPreference\b[^>]*?\bTextWrapMode=")(?!None")[^"]*(")')


def story_is_empty(root: ET.Element) -> bool:
    """La historia no tiene texto (solo espacios/saltos) ni objetos anclados: un marco con ella está "vacío"."""
    for el in root.iter():
        name = _local(el.tag)
        if name == "Content" and (el.text or "").strip(" \t\r\n\u2028\u2029\ufeff"):
            return False
        if name in ("Rectangle", "Oval", "Polygon", "GraphicLine", "Group", "TextFrame", "Table", "Image", "EPS", "PDF", "PlacedPDF"):
            return False
    return True


def unwrap_empty_frames(spread_xml: str, empty_stories: set) -> str:
    """Pone `TextWrapMode="None"` (sin ceñido) en los marcos de texto cuya historia (`ParentStory`) está en `empty_stories`.
    Un marco de texto vacío no tiene nada que proteger, pero su ceñido (si la plantilla lo trae) sigue empujando el texto de
    los demás marcos que se le acercan, dejando un blanco sin explicación (solo se ve su viñeta). No toca marcos con texto,
    fotos (Rectangle/Oval/Polygon) ni otros elementos."""
    if not empty_stories:
        return spread_xml

    def fix(m: "re.Match") -> str:
        ps = _PARENT_STORY_RE.search(m.group(1))
        if not ps or ps.group(1) not in empty_stories:
            return m.group(0)
        body = _WRAP_MODE_RE.sub(r"\g<1>None\g<2>", m.group(2))
        return f"<TextFrame{m.group(1)}>{body}</TextFrame>"
    return _TEXTFRAME_RE.sub(fix, spread_xml)


def patch_idml_stories(src: Path, dst: Path, stories: Dict[str, str]) -> set:
    """Copia `src` en `dst` sustituyendo el XML de las historias dadas ({ruta: xml}).

    Valida cada entrada (ruta `Stories/Story_<id>.xml` existente en el IDML, XML bien formado, sin DTD ni
    entidades, tamaño acotado); lanza ValueError si algo no cuadra. Devuelve las etiquetas normalizadas
    (norm_label) de las historias sustituidas.
    """
    total = 0
    raw: Dict[str, bytes] = {}
    empty: set = set()   # ids de las historias que quedan sin texto
    for path, xml in stories.items():
        is_styles = path == STYLES_PATH
        if not isinstance(path, str) or not (is_styles or _STORY_PATH.fullmatch(path)):
            raise ValueError(f"Ruta de historia no válida: {path!r}")
        if not isinstance(xml, str):
            raise ValueError(f"XML no válido para {path}")
        data = xml.encode("utf-8")
        if not is_styles:
            total += len(data)
        if len(data) > (MAX_STYLES_XML if is_styles else MAX_STORY_XML) or total > MAX_STORIES_TOTAL:
            raise ValueError("Los XML de historias superan el tamaño permitido")
        if b"<!DOCTYPE" in data or b"<!ENTITY" in data:
            raise ValueError(f"{path}: no se admiten DTD ni entidades")
        try:
            root = ET.fromstring(data)
        except ET.ParseError as exc:
            raise ValueError(f"{path}: XML mal formado ({exc})")
        if is_styles:
            if _local(root.tag) not in ("Styles", "RootStyleGroup") and not any(_local(e.tag) == "RootParagraphStyleGroup" for e in root.iter()):
                raise ValueError(f"{path}: no es Styles.xml")
            raw[path] = data
            continue
        if not any(_local(e.tag) == "Story" for e in root.iter()):
            raise ValueError(f"{path}: no es una historia")
        raw[path] = data
        if story_is_empty(root):
            empty.add(path[len("Stories/Story_"):-len(".xml")])
    import copy
    with zipfile.ZipFile(src) as zin:
        names = set(zin.namelist())
        missing = [p for p in raw if p not in names]
        if missing:
            raise ValueError(f"La historia {missing[0]} no existe en el IDML")
        tmp = dst.with_suffix(".tmp")
        with zipfile.ZipFile(tmp, "w") as zout:
            for info in zin.infolist():  # mismo orden y compresión (mimetype primero y sin comprimir)
                data = raw.get(info.filename)
                if data is None:
                    data = zin.read(info.filename)
                    if empty and info.filename.startswith("Spreads/") and info.filename.endswith(".xml"):
                        # marcos vacíos sin ceñido de texto (ver unwrap_empty_frames)
                        data = unwrap_empty_frames(data.decode("utf-8"), empty).encode("utf-8")
                zout.writestr(copy.copy(info), data)
    dst.unlink(missing_ok=True)  # puede ser un enlace duro al IDML del job base
    tmp.replace(dst)
    _, labels, _ = _idml_story_info(dst)
    done = set()
    for path in raw:
        if path == STYLES_PATH:
            continue
        sid = path[len("Stories/Story_"):-len(".xml")]
        if sid in labels:
            done.add(norm_label(labels[sid]))
    return done


def refresh_state_for_patched(state: dict, idml_path: Path) -> None:
    """Tras sustituir historias del IDML: actualiza en `state` (copia del análisis base) lo que depende de su texto
    (texto de cada historia, sin invocar el CLI: es el mismo que lee DesignCraft del XML)."""
    if "idml_info" not in state:
        return
    info = _idml_story_info(idml_path)
    state["idml_info"] = info
    got0, mapping = state.get("got0"), state.get("mapping")
    if got0 is not None and mapping is not None:
        got0 = dict(got0)
        for sid, d in mapping.items():
            if sid in info[2] and d in got0:
                got0[d] = {**got0[d], "text": info[2][sid]}
        state["got0"] = got0


def _key(text: str) -> str:
    return re.sub(r"\W+", "", text or "")[:30]


def _map_stories(dc_ids: List[int], dc_texts: Dict[int, str], order, texts, warnings) -> Dict[str, int]:
    """IDML story id -> DesignCraft story id.

    DesignCraft numera las historias en el orden del designmap (a partir de 3).
    Se valida contra el contenido; si no cuadra se casa por contenido único.
    """
    mapping: Dict[str, int] = {}
    ids = sorted(dc_ids)
    if len(order) == len(ids):
        mapping = dict(zip(order, ids))
    bad = [s for s, d in mapping.items() if s in texts and d in dc_texts and _key(texts[s]) != _key(dc_texts[d])]
    if mapping and not bad:
        return mapping
    by_key: Dict[str, List[int]] = {}
    for d, t in dc_texts.items():
        by_key.setdefault(_key(t), []).append(d)
    fixed = dict(mapping)
    for s in (bad if mapping else order):
        cands = by_key.get(_key(texts.get(s, "")), [])
        if len(cands) == 1:
            fixed[s] = cands[0]
        else:
            fixed.pop(s, None)
            warnings.append(f"No se pudo casar la historia {s} del IDML con DesignCraft")
    return fixed


# --------------------------------------------------------------------------- #
# Geometría
# --------------------------------------------------------------------------- #
def _collect_text_frames(items, out: Dict[int, dict], outer_bounds=None):
    """Recorre items (con grupos). Dentro de grupos los bounds son locales, se usa el del grupo."""
    for it in items:
        b = outer_bounds or it.get("bounds")
        if it.get("kind") == "<text frame>" and it.get("id") is not None:
            out[it["id"]] = {"bounds": b, "story": it.get("story"), "columns": max(1, int(it.get("columns") or 1))}
        if it.get("children"):
            _collect_text_frames(it["children"], out, outer_bounds or it.get("bounds"))


def _page_of(bounds, pages: List[dict]):
    """Devuelve (índice de página, bounds relativos a la página) o (None, bounds)."""
    if not bounds:
        return None, None
    cx, cy = (bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2
    for p in pages:
        x0, y0, x1, y1 = p["bounds"]
        if x0 <= cx <= x1 and y0 <= cy <= y1:
            return p["flat"], [round(v, 2) for v in (bounds[0] - x0, bounds[1] - y0, bounds[2] - x0, bounds[3] - y0)]
    return None, [round(v, 2) for v in bounds]


def _byte_cut(text: str, offset: Optional[int]) -> tuple:
    """Divide `text` en (hasta el offset de bytes UTF-8, resto)."""
    if offset is None:
        return text, ""
    raw = text.encode("utf-8")
    return raw[:offset].decode("utf-8", "ignore"), raw[offset:].decode("utf-8", "ignore")


def _byte_to_char(text: str, offset: Optional[int]) -> Optional[int]:
    """Offset en BYTES UTF-8 -> índice en CARACTERES de `text` (None si no hay corte). Un offset que cae dentro de
    un carácter multibyte se redondea hacia abajo; uno mayor que el texto da len(text)."""
    if offset is None:
        return None
    raw = text.encode("utf-8")
    return len(raw[:max(0, offset)].decode("utf-8", "ignore"))


def _fixed_count(text: str, ranges: Optional[List[tuple]], limit: Optional[int] = None) -> tuple:
    """(caracteres, palabras) de `text` que ocupan los rangos fijos (viñetas, marcadores de objetos anclados).
    Los rangos son offsets en bytes UTF-8; solo cuentan los que empiezan antes de `limit` (y se recortan a él)."""
    if not ranges:
        return 0, 0
    raw = text.encode("utf-8")
    end = len(raw) if limit is None else min(limit, len(raw))
    chars = words = 0
    for a, b in ranges:
        if a >= end:
            continue
        seg = raw[a:min(b, end)].decode("utf-8", "ignore")
        chars += len(seg)
        words += len(seg.split())
    return chars, words


def _fit_capacity(text: str, overset: Optional[int], fixed: Optional[List[tuple]] = None) -> dict:
    """Capacidad de un marco a partir del texto que cabe (hasta `overset`, offset en BYTES UTF-8).

    Criterio (el mismo que usa el frontend, utils/pageEditor.ts countText): caracteres = longitud
    en caracteres Unicode del texto que cabe, sin espacios en los extremos; palabras = tramos
    separados por espacios en blanco. OJO: `story.get` devuelve `length` en BYTES UTF-8 y
    `oversetChars` en caracteres; restarlos mezcla unidades e infla la capacidad en el número
    de letras con tilde/ñ del texto completo (con un relleno grande, decenas o cientos de
    caracteres), por eso se cuenta sobre el texto recortado por bytes.
    """
    kept, _ = _byte_cut(text, overset)
    # Capacidad EDITABLE: sin los caracteres fijos (viñetas, marcadores) que el usuario no escribe
    fc, fw = _fixed_count(text, fixed, overset)
    return {"chars": max(0, len(kept.strip()) - fc), "words": max(0, _words(kept) - fw)}


def _png_size(path: Path):
    with open(path, "rb") as f:
        head = f.read(24)
    return struct.unpack(">II", head[16:24])


def _words(text: str) -> int:
    return len(text.split())


# --------------------------------------------------------------------------- #
# Marcas dibujadas dentro de la página (versión "marcada" del preview)
# --------------------------------------------------------------------------- #
MARK_LAYER = "Marcas preview"
# Swatches propios (nombres únicos, no dependen de la plantilla). Pares con contraste AA:
# blanco sobre rojo (6.5:1), casi negro sobre ámbar (9:1), blanco sobre gris oscuro (10:1).
_SW_ROJO, _SW_ROJO_CLARO, _SW_ROJO_OSCURO = "DC Marca Rojo", "DC Marca Rojo Claro", "DC Marca Rojo Oscuro"
_SW_AMBAR, _SW_GRIS = "DC Marca Ambar", "DC Marca Gris"
_SW_BLANCO, _SW_NEGRO = "DC Marca Texto Blanco", "DC Marca Texto Negro"
_SWATCHES = {  # nombre -> color
    _SW_ROJO: "#b91c1c", _SW_ROJO_CLARO: "#fee2e2", _SW_ROJO_OSCURO: "#7f1d1d",
    _SW_AMBAR: "#f59e0b", _SW_GRIS: "#374151",
    _SW_BLANCO: "#ffffff", _SW_NEGRO: "#111827",
}
# Estilo de párrafo propio, sin herencia: la plantilla puede tener un estilo por defecto con
# cuerpo 17 pt, interlineado 18 pt, sangrías o tracking que hacen desbordar la etiqueta (y un
# texto desbordado no se dibuja, de modo que "no se lee").
MARK_PARA_STYLE = "DC Marca"
MARK_FONT = "Liberation Sans"  # fonts-liberation está en el contenedor y en el sistema
_LABEL_PT = 11
_LABEL_H = 20
_BOX_PT = 8
_PAGE_PAD = 2


# --------------------------------------------------------------------------- #
# Huecos al pie de columna (reglas de separación)
# --------------------------------------------------------------------------- #
PDFTOTEXT_BIN = os.environ.get("PDFTOTEXT_BIN", "pdftotext")
GAP_MIN_LINES = 1  # avisar si el hueco es de al menos 1 línea
_PAGE_RE = re.compile(r'<page width="([\d.]+)" height="([\d.]+)">')
_LINE_RE = re.compile(r'<line xMin="([\d.\-]+)" yMin="([\d.\-]+)" xMax="([\d.\-]+)" yMax="([\d.\-]+)">')


def _pdf_text_lines(pdf: Path, timeout: int = 20) -> Optional[List[List[tuple]]]:
    """Líneas de texto de cada página del PDF ([(x0, y0, x1, y1)], en puntos, origen arriba-izquierda) con
    `pdftotext -bbox-layout` (poppler-utils). None si no está instalado o falla: la función es accesoria."""
    try:
        proc = subprocess.run([PDFTOTEXT_BIN, "-bbox-layout", str(pdf), "-"], capture_output=True, text=True, timeout=timeout)
    except (FileNotFoundError, subprocess.TimeoutExpired, OSError) as e:
        logger.warning("pdftotext no disponible (%s): sin aviso de huecos", e)
        return None
    if proc.returncode != 0:
        logger.warning("pdftotext falló: %s", proc.stderr.strip()[:200])
        return None
    pages: List[List[tuple]] = []
    for chunk in proc.stdout.split("<page ")[1:]:
        lines = [tuple(float(v) for v in m.groups()) for m in _LINE_RE.finditer("<page " + chunk)]
        pages.append(lines)
    return pages


def _run_script(idml: Path, steps: list) -> list:
    """Ejecuta pasos (id, params) con `designcraft-cli script --keep-going` (un paso fallido no corta los demás) y devuelve el
    resultado de cada uno: el dict del comando o {"error": ...}. Se usa para sondear tablas, donde fallar es normal."""
    import tempfile
    lines = [f"{cid} {json.dumps(p)}" for cid, p in steps]  # ensure_ascii: sin U+2028 crudo
    with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, dir=str(idml.parent), encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
        name = f.name
    try:
        proc = subprocess.run([DC_BIN, "script", name, "--in", str(idml), "--keep-going"], capture_output=True, text=True, timeout=DC_TIMEOUT)
    except subprocess.TimeoutExpired:
        raise DesignCraftError(f"designcraft-cli superó {DC_TIMEOUT}s")
    except FileNotFoundError:
        raise DesignCraftError(f"No se encontró designcraft-cli en {DC_BIN}")
    finally:
        try:
            os.unlink(name)
        except OSError:
            pass
    try:
        data = json.loads(proc.stdout)
    except ValueError:
        raise DesignCraftError((proc.stderr or proc.stdout).strip()[:300] or "script sin salida")
    res = data.get("results") if isinstance(data, dict) else None
    return res if isinstance(res, list) else []


MAX_TABLE_ROW_PROBES = 400


def table_ids(idml: Path, prep: list, tables_by_story: Dict[int, List[dict]], base_id: int) -> Dict[int, List[int]]:
    """Ids de tabla de DesignCraft por historia: siguen a los de las historias, así que se sondean (`table.goToRow`) y se casan por la
    historia que informan. `prep` son los pasos previos (relink, textos) para medir con el mismo estado que el render."""
    nt = sum(len(v) for v in tables_by_story.values())
    if not nt:
        return {}
    ids = list(range(base_id, base_id + nt + 12))
    found = _run_script(idml, list(prep) + [("table.goToRow", {"row": 1, "table": i}) for i in ids])[len(prep):]
    owner: Dict[int, int] = {}
    for i, r in zip(ids, found):
        if isinstance(r, dict) and "error" not in r and r.get("story") in tables_by_story:
            owner[i] = r["story"]
    return {sid: sorted(i for i, o in owner.items() if o == sid) for sid in tables_by_story}


def table_rows_geometry(idml: Path, prep: list, tables_by_story: Dict[int, List[dict]], tids: Dict[int, List[int]],
                        sp_pages: List[dict]) -> Dict[int, dict]:
    """Geometría de las filas de las tablas ya identificadas (ver `table_ids`)."""
    steps: list = []
    plan: List[int] = []
    for sid, tlist in tables_by_story.items():
        for t, tid in zip(tlist, tids.get(sid, [])):
            for sec, n in (("header", t["header"]), ("body", t["body"])):
                for r in range(1, n + 1):
                    if len(steps) < MAX_TABLE_ROW_PROBES:
                        steps.append(("table.goToRow", {"row": r, "section": sec, "table": tid}))
                        plan.append(sid)
    out: Dict[int, dict] = {sid: {"rows": 0, "overset": 0, "rects": []} for sid in tables_by_story}
    if not steps:
        return {}
    res = _run_script(idml, list(prep) + steps)[len(prep):]
    for sid, r in zip(plan, res):
        if not isinstance(r, dict) or "error" in r:
            continue
        out[sid]["rows"] += 1
        rb = r.get("rowBounds")
        if rb and r.get("page"):
            pg, rel = _page_of(rb, sp_pages)
            if pg is not None and rel:
                out[sid]["rects"].append((pg, tuple(rel)))
                continue
        out[sid]["overset"] += 1
    return {sid: v for sid, v in out.items() if v["rows"]}


def table_geometry(idml: Path, prep: list, tables_by_story: Dict[int, List[dict]], base_id: int, sp_pages: List[dict]) -> Dict[int, dict]:
    """Dónde cae cada tabla de las historias (la geometría de las filas, vía `table.goToRow`): {id de historia DesignCraft:
    {"rows": filas totales, "overset": filas que no caben (rowBounds nulo), "rects": [(página plana, (x0, y0, x1, y1) relativo a la
    página)]}}."""
    return table_rows_geometry(idml, prep, tables_by_story, table_ids(idml, prep, tables_by_story, base_id), sp_pages)


def column_gaps(pdf_lines: List[List[tuple]], pdf_pages: List[int], story_frames: Dict[int, List[int]],
                frame_items: Dict[int, dict], sp_pages: List[dict], min_lines: int = GAP_MIN_LINES,
                cols_out: Optional[List[dict]] = None,
                table_rects: Optional[Dict[int, List[tuple]]] = None) -> Dict[int, List[dict]]:
    """Huecos al pie de columna causados por reglas de separación (conservar con siguiente, líneas juntas...).

    Una columna de un marco de cuerpo (multicolumna o enlazado) con el texto terminado antes del pie, mientras la historia
    continúa en la columna siguiente, deja un hueco. Geometría: las columnas son el marco partido en N partes iguales
    (sin canaleta ni márgenes: DesignCraft no los da); el texto sale del PDF del render (líneas con su caja).
    Cada línea se atribuye a la columna más pequeña (de cualquier historia) que contiene su centro, de modo que un
    marco de texto superpuesto a otro no cuenta para el grande.
    `pdf_pages[k]` es el índice plano de la página que ocupa la posición k del PDF.
    Devuelve {id de historia DesignCraft: [{column, lines, frameId}]} solo para las historias analizadas; la columna
    es el número (1-based) dentro de la historia (todas las de todos sus marcos, en orden de enlace).
    `cols_out` (opcional) recibe las columnas con sus líneas ({story, n, frame, page, rect, lines}): lo usa "Ajustar".
    `table_rects` ({página plana: [(x0, y0, x1, y1)]}, relativos a la página): cajas de las filas de las tablas. Las líneas del
    PDF dentro de ellas (el texto de las celdas) no cuentan como texto de la historia; cada caja ocupa su sitio en la columna
    como una "línea" sin palabras (sexto elemento "T", ver copyfit.is_table_line).
    """
    page_pos = {pg: k for k, pg in enumerate(pdf_pages)}
    # columnas: (story, n_columna_en_la_historia, frameId, página, (x0, y0, x1, y1), área)
    cols: List[dict] = []
    for sid, fids in story_frames.items():
        n = 0
        for fid in fids:
            fi = frame_items.get(fid)
            if not fi or not fi.get("bounds"):
                n += int(fi.get("columns", 1)) if fi else 1
                continue
            pg, rel = _page_of(fi["bounds"], sp_pages)
            ncol = int(fi.get("columns", 1))
            for c in range(ncol):
                n += 1
                if pg is None or pg not in page_pos or not rel:
                    continue
                x0, y0, x1, y1 = rel
                w = (x1 - x0) / ncol
                cols.append({"story": sid, "n": n, "frame": fid, "page": pg,
                             "rect": (x0 + c * w, y0, x0 + (c + 1) * w, y1), "lines": []})
    by_page: Dict[int, List[dict]] = {}
    for c in cols:
        by_page.setdefault(c["page"], []).append(c)
    for pg, pcols in by_page.items():
        lines = pdf_lines[page_pos[pg]] if page_pos[pg] < len(pdf_lines) else []
        trects = (table_rects or {}).get(pg, [])
        for ln in lines:
            cx, cy = (ln[0] + ln[2]) / 2, (ln[1] + ln[3]) / 2
            if any(r[0] - 1 <= cx <= r[2] + 1 and r[1] - 1 <= cy <= r[3] + 1 for r in trects):
                continue
            best = None
            for c in pcols:
                x0, y0, x1, y1 = c["rect"]
                if x0 <= cx <= x1 and y0 - 2 <= cy <= y1 + 2:
                    area = (x1 - x0) * (y1 - y0)
                    if best is None or area < best[0]:
                        best = (area, c)
            if best:
                best[1]["lines"].append(ln)
    for pg, rects in (table_rects or {}).items():
        for r in rects:
            cx, cy = (r[0] + r[2]) / 2, (r[1] + r[3]) / 2
            best = None
            for c in by_page.get(pg, []):
                x0, y0, x1, y1 = c["rect"]
                if x0 <= cx <= x1 and y0 - 2 <= cy <= y1 + 2:
                    area = (x1 - x0) * (y1 - y0)
                    if best is None or area < best[0]:
                        best = (area, c)
            if best:
                best[1]["lines"].append((r[0], r[1], r[2], r[3], [], "T"))
    if cols_out is not None:
        cols_out.extend(cols)
    out: Dict[int, List[dict]] = {}
    for sid in story_frames:
        scols = sorted((c for c in cols if c["story"] == sid), key=lambda c: c["n"])
        out[sid] = []
        if len(scols) < 2:
            continue
        pitches = []
        for c in scols:
            ys = sorted(l[1] for l in c["lines"] if not (len(l) > 5 and l[5] == "T"))
            pitches += [b - a for a, b in zip(ys, ys[1:]) if 4 < b - a < 80]
        story_pitch = statistics.median(pitches) if pitches else None
        used = [i for i, c in enumerate(scols) if c["lines"]]
        if not used:
            continue
        last_used = used[-1]
        for i, c in enumerate(scols[:last_used]):
            # columnas contiguas en la misma página o ya vistas: se mide la que tiene texto o está vacía antes de la última con texto
            ys = sorted(l[1] for l in c["lines"] if not (len(l) > 5 and l[5] == "T"))
            local = [b - a for a, b in zip(ys, ys[1:]) if 4 < b - a < 80]
            pitch = statistics.median(local) if len(local) >= 2 else (story_pitch or 12.0)
            bottom = max((l[3] for l in c["lines"]), default=c["rect"][1])
            gap = c["rect"][3] - bottom
            lines_n = int(gap / pitch + 0.1) if gap >= pitch * 0.9 else 0
            if lines_n >= min_lines:
                out[sid].append({"column": c["n"], "lines": lines_n, "frameId": c["frame"]})
    return out


def _story_measure(fr: dict, cols: List[dict], frame_items: Dict[int, dict], sp_pages: List[dict],
                   analyzed: set, copyfit_mod):
    """Métricas de composición de la historia (`copyfit.measure_columns`) a partir del PDF del render, o None si no se
    pueden saber: texto vacío, algún marco de la historia en una página que este render no midió, o sin líneas."""
    if fr.get("chars", 0) <= 0:
        return None
    for fid in fr.get("frameIds", []):
        fi = frame_items.get(fid)
        pg, _ = _page_of(fi["bounds"] if fi else None, sp_pages)
        if pg is None or pg not in analyzed:
            return None
    scols = [c for c in cols if c["story"] == fr["storyId"]]
    if not scols or not any(c["lines"] for c in scols):
        return None
    return copyfit_mod.measure_columns(cols, fr["storyId"], int(fr.get("oversetChars", 0) or 0), max(1, fr["chars"]))


def _empty_last(fr: dict, cols: List[dict], frame_items: Dict[int, dict], sp_pages: List[dict],
                analyzed: set, copyfit_mod) -> Optional[int]:
    """Líneas libres al pie de la ÚLTIMA columna de la historia (texto que no llega al pie; 0 si llega o si sobra
    texto). None si no se puede saber: el texto está vacío, desborda, o algún marco de la historia está en una
    página que este render no midió (faltarían sus líneas). Misma medida que usa "Ajustar" (copyfit.measure_columns)."""
    if fr.get("chars", 0) <= 0:
        return None
    if fr.get("oversetChars", 0) > 0:
        return 0
    m = _story_measure(fr, cols, frame_items, sp_pages, analyzed, copyfit_mod)
    return None if m is None else int(m["emptyLast"])


_NON_BODY_LABEL = re.compile(r"^(TITULO|ANTETITULO|ANTE|SUBTITULO|LEYENDA|CREDITO|CHIMENEA|FOLIO|FECHA|SUMARIO|PIE|BALA|SOBRANTES|TITULAR|TENGALO)")


def _story_breaks(fr: dict, cols: List[dict], frame_items: Dict[int, dict], sp_pages: List[dict], analyzed: set,
                  copyfit_mod) -> Optional[List[dict]]:
    """Viudas, huérfanas y sílabas sueltas de una nota de cuerpo (`copyfit.story_breaks`) a partir del PDF del render y de los
    párrafos del texto compuesto: [{kind, column, text}]. None si no se pueden saber (vacía, algún marco en una página que
    este render no midió, sin líneas) o no es una nota de cuerpo (títulos, leyendas, créditos...)."""
    if _NON_BODY_LABEL.match(norm_label(fr.get("label"))):
        return None
    sm = _story_measure(fr, cols, frame_items, sp_pages, analyzed, copyfit_mod)
    if sm is None:
        return None
    from types import SimpleNamespace
    paras = [SimpleNamespace(idx=i, text=t) for i, t in enumerate(re.split(r"[\r\n]", fr.get("composedText") or ""))]
    return [{k: b[k] for k in ("kind", "column", "text")} for b in copyfit_mod.story_breaks(cols, fr["storyId"], paras)]


def _intersects(a, b) -> bool:
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


def _mark_script(frames: List[dict], stories: Dict[int, dict], got: Dict[int, dict],
                 frame_items: Dict[int, dict], sp_pages: List[dict]) -> str:
    """Script de DesignCraft (una línea `comando {json}` por paso) que dibuja las marcas."""
    lines: List[str] = []
    n = [0]  # índice del paso (para referirse a resultados previos con $N)

    def add(cid: str, params: dict) -> int:
        lines.append(f"{cid} {json.dumps(params)}")  # ensure_ascii: sin U+2028 crudo
        n[0] += 1
        return n[0] - 1

    for name, color in _SWATCHES.items():
        add("swatch.create", {"name": name, "color": color})
    add("style.paragraph.create", {
        "name": MARK_PARA_STYLE, "basedOn": "[No Paragraph Style]",
        "para": {"align": "left", "leftIndent": 0, "rightIndent": 0, "firstLineIndent": 0,
                 "lastLineIndent": 0, "spaceBefore": 0, "spaceAfter": 0, "hyphenate": False},
        "chars": {"fontFamily": MARK_FONT, "fontStyle": "Regular", "size": _LABEL_PT,
                  "leading": {"kind": "points", "value": round(_LABEL_PT * 1.2, 1)},
                  "tracking": 0, "hScale": 1, "vScale": 1, "baselineShift": 0, "fill": _SW_NEGRO},
    })
    add("layer.new", {"name": MARK_LAYER})

    def rect(b, color, weight, dashed=False):
        i = add("frame.create", {"rect": b, "content": "graphic"})
        add("object.fill", {"swatch": "[None]", "ids": [f"${i}.id"]})
        st = {"swatch": color, "weight": weight, "align": "inside", "ids": [f"${i}.id"]}
        if dashed:
            st["type"] = {"kind": "dashed", "pattern": [9, 5]}
        add("object.stroke", st)

    def text_box(b, text, fill, fg, size, bold, inset=2, vcenter=True):
        i = add("frame.create", {"rect": b, "content": "text", "text": text})
        add("object.fill", {"swatch": fill, "ids": [f"${i}.id"]})
        add("object.stroke", {"swatch": "[None]", "ids": [f"${i}.id"]})
        opts = {"inset": inset, "ignoreWrap": True, "noLineBreaks": vcenter, "ids": [f"${i}.id"]}
        if vcenter:
            opts["verticalJustification"] = "center"
        add("object.textFrameOptions", opts)
        # Todo explícito: nada se hereda del estilo por defecto de la plantilla.
        attrs = {"fill": fg, "fillTint": 1, "size": size, "leading": {"kind": "points", "value": round(size * 1.2, 1)},
                 "fontFamily": MARK_FONT, "fontStyle": "Bold" if bold else "Regular",
                 "tracking": 0, "hScale": 1, "vScale": 1, "baselineShift": 0}
        add("text.select", {"story": f"${i}.story", "anchor": 0, "focus": len(text.encode("utf-8"))})
        add("style.paragraph.apply", {"name": MARK_PARA_STYLE, "clearOverrides": True})
        add("type.char", {"attrs": attrs})

    placed: List[list] = []  # etiquetas ya dibujadas (para que no se tapen entre sí)

    def _overlap(a, b) -> float:
        return max(0.0, min(a[2], b[2]) - max(a[0], b[0])) * max(0.0, min(a[3], b[3]) - max(a[1], b[1]))

    def label(fb, pb, text, fill, fg, own):
        """Etiqueta pegada por fuera al borde superior del frame, alineada a su derecha.

        Si arriba no cabe en la página o taparía otro frame de texto u otra etiqueta, prueba
        otras posiciones (izquierda, dentro en la esquina superior derecha, abajo) y se queda
        con la primera que no tapa nada, o con la que menos tape. Siempre dentro de la página.
        """
        w = round(len(text) * _LABEL_PT * 0.7 + 12, 1)
        if pb:
            w = min(w, pb[2] - pb[0] - 2 * _PAGE_PAD)
        h = _LABEL_H
        others = [r for i, r in ((i, frame_items[i]["bounds"]) for i in frame_items)
                  if i not in own and r]
        xr, xl = fb[2], fb[0] + w
        cands = [(xr, fb[1] - h), (xl, fb[1] - h), (xr, fb[1]), (xl, fb[1]),
                 (xr, fb[3] + h), (xr, fb[3]), (xr, fb[1] - 2 * h), (xl, fb[1] - 2 * h)]
        best, best_cost = None, None
        for k, (x1, y0) in enumerate(cands):
            if pb:  # recorta a la página (frames estrechos o pegados al borde)
                x1 = max(min(x1, pb[2] - _PAGE_PAD), pb[0] + _PAGE_PAD + w)
                if y0 < pb[1] + _PAGE_PAD or y0 + h > pb[3] - _PAGE_PAD:
                    continue  # fuera de la página
            box = [x1 - w, y0, x1, y0 + h]
            # tapar otra etiqueta pesa mucho más que rozar el recuadro (holgado) de otro frame
            cost = sum(_overlap(box, o) for o in others) + 50 * sum(_overlap(box, o) for o in placed) + k * 0.01
            if best_cost is None or cost < best_cost:
                best, best_cost = box, cost
            if cost < 1:
                break
        if best is None:  # ninguna cabe en la página: esquina superior derecha, dentro
            best = [fb[2] - w, fb[1], fb[2], fb[1] + h]
        best = [round(v, 1) for v in best]
        placed.append(best)
        text_box(best, text, fill, fg, _LABEL_PT, True)

    all_rects = [fi["bounds"] for fi in frame_items.values() if fi.get("bounds")]
    page_b = {p["flat"]: p["bounds"] for p in sp_pages}

    for f in frames:
        st = f["status"]
        if st == "ok" or f["page"] is None:
            continue
        fids = [r["frameId"] for r in f["rects"] if r["page"] is not None and frame_items.get(r["frameId"])]
        if not fids:
            continue
        absb = [frame_items[i]["bounds"] for i in fids]
        if st == "overflow":
            lastb = absb[-1]
            rect(lastb, _SW_ROJO, 3)
            lastpage = next((r["page"] for r in f["rects"] if r["frameId"] == fids[-1]), None)
            label(lastb, page_b.get(lastpage), f"+{f['oversetChars']} car · +{f['oversetWords']} pal", _SW_ROJO, _SW_BLANCO, fids)
            g = got.get(f["storyId"], {})
            _, rest = _byte_cut(g.get("text", ""), g.get("overset"))
            rest = " ".join(rest.split())
            width = lastb[2] - lastb[0]
            if rest and width >= 60:
                per_line = max(10, int(width / (_BOX_PT * 0.5)) - 2)
                snippet = rest[: per_line * 2 - 2].rstrip() + ("…" if len(rest) > per_line * 2 - 2 else "")
                box = [lastb[0], lastb[3] + 3, lastb[2], lastb[3] + 3 + 2 * _BOX_PT * 1.3 + 6]
                pb = page_b.get(lastpage)
                fits = pb is None or (box[0] >= pb[0] and box[2] <= pb[2] and box[3] <= pb[3])
                others = [r for i, r in ((i, frame_items[i]["bounds"]) for i in frame_items)
                          if i not in fids and r]
                if fits and not any(_intersects(box, o) for o in others):
                    text_box([round(v, 1) for v in box], snippet, _SW_ROJO_CLARO, _SW_ROJO_OSCURO,
                             _BOX_PT, False, inset=3, vcenter=False)
        elif st == "underfill":
            for b in absb:
                rect(b, _SW_AMBAR, 2.5, dashed=True)
            missing = max(0, (f["capacityChars"] or 0) - f["chars"])
            page0 = next((r["page"] for r in f["rects"] if r["frameId"] == fids[0]), None)
            label(absb[0], page_b.get(page0), f"Faltan {missing} car ({f['fillPct']:.0f} %)", _SW_AMBAR, _SW_NEGRO, fids)
        elif st == "empty":
            for b in absb:
                rect(b, _SW_GRIS, 2)
            page0 = next((r["page"] for r in f["rects"] if r["frameId"] == fids[0]), None)
            label(absb[0], page_b.get(page0), "Sin texto", _SW_GRIS, _SW_BLANCO, fids)
    return "\n".join(lines)


# --------------------------------------------------------------------------- #
# Análisis
# --------------------------------------------------------------------------- #
def norm_label(label: Optional[str]) -> str:
    """Misma normalización que normalizeTag del frontend: sin espacios y en mayúsculas."""
    return re.sub(r"\s+", "", label or "").upper()


def _text_commands(labels: Dict[str, str], mapping: Dict[str, int], got: Dict[int, dict],
                   texts: Dict[str, str], warnings: List[str]) -> List[tuple]:
    """Comandos story.replaceRange que sustituyen el texto de cada historia etiquetada por el recibido.

    texts: {etiqueta: texto} (etiquetas normalizadas con norm_label). Offsets en bytes UTF-8.
    Un "\n" es un párrafo nuevo en DesignCraft.
    """
    wanted = {norm_label(k): v for k, v in texts.items()}
    cmds: List[tuple] = []
    used = set()
    for sid, lab in labels.items():
        key = norm_label(lab)
        d = mapping.get(sid)
        if key not in wanted or d is None or d not in got:
            continue
        used.add(key)
        end = len(got[d].get("text", "").encode("utf-8"))
        text = (wanted[key] or "").replace("\r\n", "\n").replace("\r", "\n")
        cmds.append(("story.replaceRange", {"story": d, "start": 0, "end": end, "text": text}))
    for key in wanted.keys() - used:
        warnings.append(f"Etiqueta {key} no encontrada: su texto no se aplicó")
    return cmds


def _image_frames(idml_path: Path, inspect: dict, sp_pages: List[dict]) -> List[dict]:
    """Marcos de imagen etiquetados: [{label, frameId, page, bounds}] (bounds relativos a la página, en pt).
    Se casan por geometría con los objetos de DesignCraft (los ids no coinciden con los del IDML)."""
    try:
        # los avisos que colocó el maquetador (AVISO_…) son publicidad ya puesta, no fotos que se rellenen
        items = [it for it in _idml_labeled_items(idml_path) if it.get("graphic") and not it["label"].upper().startswith("AVISO_")]
        if not items:
            return []
        dc_items = _dc_items(inspect)
        assigned, _ = _match_labels(items, dc_items)
    except Exception as e:  # accesorio: nunca debe tumbar el render
        logger.warning("No se pudieron localizar los marcos de imagen: %s", e)
        return []
    dc_bounds = {d["id"]: d["bounds"] for d in dc_items}
    out = []
    for did, label in assigned.items():
        pg, rel = _page_of(dc_bounds.get(did), sp_pages)
        if pg is None or rel is None:
            continue
        out.append({"label": label, "frameId": did, "page": pg, "bounds": rel})
    out.sort(key=lambda r: (r["page"], r["bounds"][1], r["bounds"][0]))
    return out


def _sha(text: str) -> str:
    return hashlib.sha1(text.encode("utf-8")).hexdigest()


def _probe_size(text: str, frame_ids: List[int], frame_items: Dict[int, dict]) -> int:
    """Caracteres de relleno del primer sondeo: suficientes para desbordar el marco a la primera
    (una pasada más cuesta una invocación entera del CLI). Se estima por el área de sus marcos
    (~20 pt² por carácter es más denso que cualquier texto real) con tope, y nunca menos que 2x el texto."""
    area = 0.0
    for fid in frame_ids:
        b = (frame_items.get(fid) or {}).get("bounds")
        if b:
            area += max(0.0, (b[2] - b[0]) * (b[3] - b[1]))
    return max(800, 2 * len(text), min(PROBE_MAX_SIZE, int(area / 20)))


def _probe_point(text: str, layout: Optional[dict]) -> tuple:
    """(inicio, fin) en bytes UTF-8 del tramo que sustituye el sondeo. Con un tramo de cuerpo conocido el
    relleno se INSERTA (inicio == fin) al final de ese tramo y hereda su estilo real (no el de una viñeta, de
    un crédito ni de un objeto anclado). Sin tramo de cuerpo conocido, el relleno se añade al final del texto
    (sustituyendo sus saltos finales)."""
    if layout is not None and layout["body_end"] is not None and layout["text"] == text:
        return layout["body_end"], layout["body_end"]
    return len(text.rstrip("\r\n").encode("utf-8")), len(text.encode("utf-8"))


def _probe_steps(pending: List[int], post_text: Dict[int, str], size: Dict[int, int],
                 layouts: Optional[Dict[int, dict]] = None) -> List[tuple]:
    """Comandos de sondeo: inserta el relleno en cada historia (ver `_probe_point`) y la lee."""
    steps: List[tuple] = []
    for d in pending:
        start, end = _probe_point(post_text[d], (layouts or {}).get(d))
        steps.append(("story.replaceRange", {"story": d, "start": start, "end": end,
                                             "text": " " + _filler_for(post_text[d], size[d])}))
    for d in pending:
        steps.append(("story.get", {"story": d}))
    return steps


def _is_story_get(r) -> bool:
    return isinstance(r, dict) and "text" in r and "oversetChars" in r and "frames" in r


def _convert_images(jobs: List[tuple]) -> None:
    """Convierte PNG -> WebP (calidad 80) en paralelo y borra el PNG. jobs: [(src png, dst webp)]."""
    from concurrent.futures import ThreadPoolExecutor
    from PIL import Image

    def one(job):
        src, dst = job
        with Image.open(src) as im:
            im.convert("RGB").save(dst, "WEBP", quality=WEBP_QUALITY, method=2)
        os.remove(src)

    with ThreadPoolExecutor(max_workers=min(4, max(1, len(jobs)))) as ex:
        list(ex.map(one, jobs))


def _relink_commands(links: List[dict], saved: Dict[str, Path], statuses=("missing", "modified")) -> List[tuple]:
    """Comandos que reenlazan las fotos de `saved` ({nombre en minúsculas: ruta}) a los vínculos del documento (`links.list`)."""
    relink_cmds: List[tuple] = []
    fit_ids: List[int] = []  # marcos gráficos con imagen reenlazada
    for l in links:
        if "asset" in l and l.get("status") in statuses and l.get("name", "").lower() in saved:
            path = str(saved[l["name"].lower()])
            uses = [u["id"] for u in l.get("uses", []) if "id" in u]
            if uses:
                # links.relink conserva el tamaño del gráfico viejo (se deforma con otra proporción);
                # file.place en el marco lee las dimensiones reales de la imagen nueva.
                relink_cmds += [("file.place", {"path": path, "frame": fid}) for fid in uses]
                fit_ids += uses
            else:
                relink_cmds.append(("links.relink", {"asset": l["asset"], "path": path}))
    if fit_ids:
        # Nunca deformar la foto: rellenar proporcionalmente, centrada (como en prensa).
        relink_cmds.append(("object.fittingOptions", {"ids": fit_ids, "autoFit": True,
                           "fitting": "fillProportionally", "align": 4}))
        relink_cmds.append(("object.fit", {"mode": "fillProportionally", "ids": fit_ids}))
    return relink_cmds


def analyze(idml_path, images: Iterable = (), mode: str = "page", fill_threshold: float = 0.9,
            out_dir=None, texts: Optional[Dict[str, str]] = None, pdf: bool = True, marks: bool = True,
            pages: Optional[Iterable[int]] = None, scale: Optional[float] = None, fmt: str = "png",
            state: Optional[dict] = None, styled_labels: Optional[Iterable[str]] = None,
            gaps: bool = False) -> dict:
    """Renderiza el IDML y mide capacidad por historia etiquetada.

    images: rutas de archivos de imagen (se copian a <out_dir>/Links y se reenlazan por nombre).
    texts: {etiqueta: texto} opcional; sustituye el texto de esas historias antes de renderizar y medir.
    styled_labels: etiquetas normalizadas (norm_label) cuyo texto YA está en el IDML con sus estilos reales
      (se sustituyó su XML con patch_idml_stories): no se reaplican con replaceRange, pero cuentan como texto del usuario.
    pdf: exporta el PDF limpio (y el marcado si marks) en este análisis; si no, se genera bajo demanda (export_pdf).
    marks: dibuja la capa de marcas y exporta las páginas marcadas; si no, `png` queda vacío.
    pages: índices (0-based) de las páginas a renderizar; None = todas. Las demás salen con rendered=False.
    scale: escala del render (por defecto RENDER_SCALE); fmt: "png" o "webp".
    gaps: calcula los huecos al pie de columna (frame["gaps"], ver column_gaps) con el PDF del render de las páginas
      pedidas (+~0,25 s: un export PDF en la misma invocación y pdftotext).
    state: dict mutable que el llamador conserva entre análisis del MISMO IDML: guarda el inspect, el texto
      original de las historias, el casado de etiquetas y las capacidades medidas (por etiqueta + hash del
      texto), de modo que un refresco solo vuelve a medir las historias cuyo texto cambió. Se devuelve
      actualizado en result["_state"] (con los comandos y el script de marcas para generar el PDF bajo demanda).
    Devuelve {pages:[{index,width,height,pxWidth,pxHeight,png,pngClean,rendered}], frames:[...], pdf, warnings}
    con nombres de archivo relativos a out_dir.
    """
    idml_path = Path(idml_path)
    out_dir = Path(out_dir) if out_dir else idml_path.parent
    out_dir.mkdir(parents=True, exist_ok=True)
    scale = RENDER_SCALE if scale is None else min(3.0, max(0.5, float(scale)))
    fmt = fmt if fmt in ("png", "webp") else "png"
    ext = fmt
    if fmt == "webp":
        try:
            import PIL  # noqa: F401
        except ImportError:
            fmt = ext = "png"
    state = state if state is not None else {}
    cache: Dict[str, dict] = state.setdefault("cap", {})
    for old in glob.glob(str(out_dir / "page-*.png")) + glob.glob(str(out_dir / "page-*.webp")):
        os.remove(old)
    warnings: List[str] = []

    # Imágenes -> Links/
    links_dir = out_dir / "Links"
    saved = {}
    for img in images:
        img = Path(img)
        links_dir.mkdir(exist_ok=True)
        dest = links_dir / img.name
        if img.resolve() != dest.resolve():
            shutil.copyfile(img, dest)
        saved[img.name.lower()] = dest

    # 1) Inspección + links (el documento original no cambia entre refrescos: se reutiliza)
    if "inspect" not in state:
        res, _ = _run_cli(idml_path, [("document.inspect", {}), ("links.list", {})])
        state["inspect"] = res[0]
        state["links"] = res[1] if len(res) > 1 and isinstance(res[1], list) else []
    inspect, links = state["inspect"], state["links"]
    # el índice de pantalla es la posición plana (los spreads pueden tener varias páginas)
    sp_pages = []
    for sp in inspect.get("spreads", []):
        for p in sp.get("pages", []):
            sp_pages.append({"bounds": p["bounds"], "flat": len(sp_pages)})
    frame_items: Dict[int, dict] = {}
    for sp in inspect.get("spreads", []):
        _collect_text_frames(sp.get("items", []), frame_items)
    stories = {s["id"]: s for s in inspect.get("stories", [])}

    n_pages = len(sp_pages)
    if pages is None:
        want_pages = None
    else:
        want_pages = sorted({int(i) for i in pages})
        if not want_pages or want_pages[0] < 0 or want_pages[-1] >= max(n_pages, 1):
            raise DesignCraftError("Página fuera de rango")

    if "idml_info" not in state:
        state["idml_info"] = _idml_story_info(idml_path)
    order, labels, idml_texts = state["idml_info"]

    # 2) Etiquetas -> historias DesignCraft (los ids no coinciden con los del IDML) y texto original
    dc_ids = list(stories)
    getcmds = [("story.get", {"story": i}) for i in dc_ids]
    if "got0" not in state:
        res0, _ = _run_cli(idml_path, getcmds)
        got0 = {i: res0[k] for k, i in enumerate(dc_ids) if k < len(res0)}
        mw: List[str] = []
        state["mapping"] = _map_stories(dc_ids, {i: g.get("text", "") for i, g in got0.items()}, order, idml_texts, mw)
        state["map_warnings"] = mw
        state["got0"] = got0
    got0, mapping = state["got0"], state["mapping"]
    warnings += state.get("map_warnings", [])

    # 3) Relink de fotos + textos del usuario
    relink_cmds = _relink_commands(links, saved)
    styled = {norm_label(x) for x in (styled_labels or ())}
    plain = {k: v for k, v in (texts or {}).items() if norm_label(k) not in styled}
    text_cmds: List[tuple] = _text_commands(labels, mapping, got0, plain, warnings) if plain else []
    prep_cmds = relink_cmds + text_cmds
    # texto de cada historia tras aplicar los del usuario (se predice: story.replaceRange lo guarda tal cual)
    post_text = {d: g.get("text", "") for d, g in got0.items()}
    for _, p in text_cmds:
        post_text[p["story"]] = p["text"]

    targets = []  # (label, idml_sid, dc_id)
    for sid, lab in labels.items():
        if sid in mapping and mapping[sid] in got0:
            targets.append((lab, sid, mapping[sid]))
        else:
            warnings.append(f"Historia etiquetada {lab} ({sid}) no encontrada en DesignCraft")

    # 4) Capacidad: el relleno se INSERTA al final del último tramo de cuerpo de la historia (sin viñetas
    # de símbolos, crédito ni objetos anclados, según su XML), de modo que hereda el estilo real del texto
    # (añadirlo al final de la historia heredaba el de la última tirada: una leyenda con "z" y "Foto:" en
    # otro estilo salía con el doble de capacidad). La capacidad es la EDITABLE: sin los caracteres fijos
    # (viñetas, marcadores) que el usuario no escribe. Si el texto de la historia no coincide con su XML
    # (se aplicó con replaceRange), se mide como antes: relleno tras el texto.
    # La cifra es la medida con el texto ACTUAL (sus saltos de párrafo y su registro de mayúsculas
    # cuentan), por eso cambia al editarlo; ver _fit_capacity para el criterio de conteo.
    # Solo se mide lo que no está en caché (etiqueta + hash del texto): un refresco tras editar un
    # marco mide únicamente ese marco.
    cap: Dict[int, dict] = {}
    wanted_keys = {norm_label(k) for k in (texts or {})} | styled
    user_stories = {d for lab, _, d in targets if norm_label(lab) in wanted_keys}
    # La clave ignora los saltos finales (el sondeo los descarta: `base` va sin ellos): el texto original de
    # DesignCraft termina en "\n" y el del usuario no, pero miden igual
    # El tracking (Ajustar/Ajustar) cambia cuánto cabe sin cambiar el texto: forma parte de la clave, o la caché
    # devolvería la capacidad medida SIN él y el contador seguiría diciendo lo de antes de ajustar.
    try:
        trk_sig = _tracking_sigs(idml_path, [sid for _, sid, _ in targets])
    except (zipfile.BadZipFile, OSError) as e:  # accesorio: sin él la clave es solo el texto
        logger.warning("No se pudo leer el tracking de las historias: %s", e)
        trk_sig = {}
    sid_of = {d: sid for _, sid, d in targets}

    def make_key(d: int) -> str:
        sig = trk_sig.get(sid_of[d], "")
        lab = norm_label(next(l for l, _, dd in targets if dd == d))
        return f"{lab}:{_sha(post_text[d].rstrip(chr(13) + chr(10)))}" + (f":t{sig}" if sig else "")

    ckey = {d: make_key(d) for _, _, d in targets}

    def store_cap(d: int, raw: dict) -> None:
        cache[ckey[d]] = raw
        cap[d] = dict(raw)
        if d not in user_stories:
            # Texto de la plantilla (placeholder): su longitud de palabra no es la del español;
            # la capacidad de palabras sale de los caracteres con la razón del relleno español.
            cap[d]["words"] = max(1, round(raw["chars"] * _FILLER_WPC))

    try:
        lay_by_sid = _story_layouts(idml_path, [sid for _, sid, _ in targets])
    except (zipfile.BadZipFile, KeyError, OSError) as e:  # accesorio: sin él se mide como antes
        logger.warning("No se pudo leer la estructura de las historias: %s", e)
        lay_by_sid = {}
    layouts: Dict[int, dict] = {d: lay_by_sid[sid] for _, sid, d in targets if sid in lay_by_sid}

    def fixed_before_probe(d: int) -> Optional[List[tuple]]:
        """Rangos fijos (bytes) anteriores al punto de inserción del sondeo; None si el XML no describe el texto."""
        lay = layouts.get(d)
        if lay is None or lay["text"] != post_text[d]:
            return None
        start = _probe_point(post_text[d], lay)[0]
        return [r for r in lay["fixed"] if r[0] < start]

    pending: List[int] = []
    for _, _, d in targets:
        raw = cache.get(ckey[d])
        if raw is not None:
            store_cap(d, raw)
        else:
            pending.append(d)
    size = {d: _probe_size(post_text[d], stories[d]["frames"], frame_items) for d in pending}
    logger.debug("analyze: %d historias, %d a medir (caché %d), páginas=%s, marks=%s, pdf=%s, fmt=%s", len(targets), len(pending), len(cache), want_pages, marks, pdf, fmt)

    # 5) Pasada principal en UNA invocación: relink + textos, export de las páginas pedidas (limpias),
    # lectura de las historias y primer sondeo de capacidad (que ya no afecta al render exportado).
    pdf_path = out_dir / "document.pdf"
    pdf_clean = out_dir / "document-clean.pdf"
    clean_dir = out_dir / "_clean"
    shutil.rmtree(clean_dir, ignore_errors=True)
    clean_dir.mkdir()
    for old in (pdf_path, pdf_clean):
        old.unlink(missing_ok=True)

    def export_pages(dest: Path, tag: str = "") -> list:
        steps: list = [_Raw(["--scale", scale])]
        if want_pages is None:
            steps.append(_Raw(["--all-pages", dest]))
        else:
            steps += [_Raw(["--page", i, "--export", dest / f"page-{i + 1:03d}.png"]) for i in want_pages]
        return steps

    gap_pdf = out_dir / "_gaps.pdf"
    gap_pdf.unlink(missing_ok=True)

    def main_pass(probe: List[int]):
        steps: list = list(prep_cmds)
        if pdf:
            steps.append(_Raw(["--export", pdf_clean]))
        elif gaps:  # PDF solo de las páginas pedidas (1-based), para medir los huecos
            opts = ["--pdf-options", json.dumps({"pages": ",".join(str(i + 1) for i in want_pages)})] if want_pages is not None else []
            steps.append(_Raw(opts + ["--export", gap_pdf]))
        steps += export_pages(clean_dir)
        steps += getcmds
        if probe:
            steps += _probe_steps(probe, post_text, size, layouts)
        return _run_steps(idml_path, steps)

    probed_inline = list(pending)
    try:
        res, rw = main_pass(probed_inline)
    except DesignCraftError:
        if not probed_inline:
            raise
        # El sondeo en línea falló (p. ej. el texto no se guardó tal cual): se repite sin sondeo
        probed_inline = []
        shutil.rmtree(clean_dir, ignore_errors=True)
        clean_dir.mkdir()
        res, rw = main_pass([])
    warnings += rw
    gets = [r for r in res if _is_story_get(r)]
    got = {i: gets[k] for k, i in enumerate(dc_ids) if k < len(gets)}
    probe_gets = gets[len(dc_ids):]
    for d in probed_inline:  # el texto real puede diferir del predicho: se mide con el real
        if d in got and got[d].get("text", "") != post_text[d]:
            post_text[d] = got[d].get("text", "")
            ckey[d] = make_key(d)
            size[d] = _probe_size(post_text[d], stories[d]["frames"], frame_items)
            probe_gets = []  # alinea mal: se ignoran todos los sondeos en línea
    todo: List[int] = []
    if probed_inline and len(probe_gets) == len(probed_inline):
        for k, d in enumerate(probed_inline):
            g = probe_gets[k]
            if g.get("oversetChars") is None or g.get("overset") is None:
                size[d] *= 2
                todo.append(d)
            else:
                store_cap(d, _fit_capacity(g["text"], g["overset"], fixed_before_probe(d)))
        attempts_left = PROBE_ATTEMPTS - 1
    else:
        todo = list(pending)
        attempts_left = PROBE_ATTEMPTS
    # Sondeos de reintento (el relleno no desbordó) en invocaciones aparte
    pending = todo
    for _ in range(attempts_left):
        if not pending:
            break
        res, _ = _run_cli(idml_path, text_cmds + _probe_steps(pending, post_text, size, layouts))
        pgets = [r for r in res if _is_story_get(r)][-len(pending):]
        nxt = []
        for k, d in enumerate(pending):
            g = pgets[k] if k < len(pgets) else {}
            if g.get("oversetChars") is None or g.get("overset") is None:
                size[d] *= 2
                nxt.append(d)
                continue
            store_cap(d, _fit_capacity(g["text"], g["overset"], fixed_before_probe(d)))
        pending = nxt
    for d in pending:
        warnings.append(f"No se pudo medir la capacidad de la historia {d} (el relleno no desbordó)")

    # 5b) Tablas: dónde caen y cuántas filas no caben (accesorio: sin ello solo faltan el aviso y el ajuste de las líneas de la tabla)
    tgeo: Dict[int, dict] = {}
    tables_by_story = {d: lay["tables"] for d, lay in layouts.items() if lay.get("tables")}
    if tables_by_story:
        try:
            tgeo = table_geometry(idml_path, prep_cmds, tables_by_story, (max(stories) + 1) if stories else 1, sp_pages)
        except Exception as e:  # noqa: BLE001
            logger.warning("No se pudo medir la geometría de las tablas: %s", e)

    # 6) Frames
    frames = []
    for lab, sid, d in targets:
        g = got[d]
        text = g.get("text", "")
        lay = layouts.get(d)
        fc, fw = _fixed_count(text, lay["fixed"]) if lay is not None and lay["text"] == text else (0, 0)
        chars = max(0, len(text.strip()) - fc)  # editables: sin viñetas ni marcadores fijos
        words = max(0, _words(text) - fw)
        oc = g.get("oversetChars") or 0
        c = cap.get(d)
        if g.get("oversetChars"):
            _, rest = _byte_cut(text, g.get("overset"))
            ow = _words(rest)
        else:
            ow = 0
        capc = c["chars"] if c else None
        fill = round(chars / capc * 100, 1) if capc else None
        if chars == 0:
            status = "empty"
        elif oc > 0:
            status = "overflow"
        elif fill is not None and fill < fill_threshold * 100:
            status = "underfill"
        else:
            status = "ok"
        fids = stories[d]["frames"]
        rects = []
        for fid in fids:
            fi = frame_items.get(fid)
            pg, rel = _page_of(fi["bounds"] if fi else None, sp_pages)
            rects.append({"frameId": fid, "page": pg, "bounds": rel})
        first = rects[0] if rects else {"page": None, "bounds": None}
        frames.append({
            "label": lab,
            "storyId": d,
            "frameIds": fids,
            "columns": sum(int(frame_items[f].get("columns", 1)) for f in fids if f in frame_items),
            "page": first["page"],
            "bounds": first["bounds"],
            "rects": rects,
            "chars": chars,
            "words": words,
            "capacityChars": capc,
            "capacityWords": c["words"] if c else None,
            "oversetChars": oc,
            "oversetWords": ow,
            # Texto compuesto por DesignCraft y punto de corte en CARACTERES de ese texto (None si cabe todo);
            # el frontend lo alinea con el texto del redactor para resaltar lo que no cabe.
            "composedText": text,
            "oversetAt": _byte_to_char(text, g.get("overset")) if oc > 0 else None,
            "fillPct": fill,
            "status": status,
        })
        if d in tgeo:
            # tablas reales del texto: filas totales y filas que no caben en el marco (avisos "N filas de la tabla no caben")
            frames[-1]["tableRows"] = tgeo[d]["rows"]
            frames[-1]["tableOverset"] = tgeo[d]["overset"]

    # 6b) Huecos al pie de columna (con el PDF de este render; accesorio: nunca tumba el análisis)
    if gaps:
        try:
            src = pdf_clean if pdf and pdf_clean.exists() else gap_pdf
            import copyfit  # import tardío: copyfit importa este módulo
            # con las palabras de cada línea (copyfit.pdf_lines_words): hacen falta para alinear líneas y párrafos (viudas, huérfanas)
            pdf_lines = (copyfit.pdf_lines_words(src) or _pdf_text_lines(src)) if src.exists() else None
            if pdf_lines is not None:
                all_pos = list(range(len(sp_pages)))
                pdf_pages = all_pos if (pdf and src == pdf_clean) or want_pages is None else list(want_pages)
                sf = {d: stories[d]["frames"] for _, _, d in targets}
                cols_all: List[dict] = []
                trects: Dict[int, List[tuple]] = {}
                for g in tgeo.values():
                    for pg, rect in g["rects"]:
                        trects.setdefault(pg, []).append(rect)
                found = column_gaps(pdf_lines, pdf_pages, sf, frame_items, sp_pages, cols_out=cols_all, table_rects=trects)
                for fr in frames:
                    fr["gaps"] = found.get(fr["storyId"], [])
                    fr["gapPages"] = pdf_pages  # páginas analizadas: los huecos de otras páginas no se tocan
                    fr["emptyLast"] = _empty_last(fr, cols_all, frame_items, sp_pages, set(pdf_pages), copyfit)
                    # Caracteres por línea y relleno de la última línea del render: el frontend calcula con ellos cuántas
                    # palabras faltan o sobran para cuadrar las columnas (utils/copyfit.balanceHint)
                    sm = _story_measure(fr, cols_all, frame_items, sp_pages, set(pdf_pages), copyfit)
                    fr["cpl"] = sm["cpl"] if sm else None
                    fr["lastFill"] = sm["lastFill"] if sm else None
                    fr["breaks"] = _story_breaks(fr, cols_all, frame_items, sp_pages, set(pdf_pages), copyfit)
        except Exception as e:  # noqa: BLE001
            logger.warning("No se pudieron calcular los huecos de columna: %s", e)
        finally:
            gap_pdf.unlink(missing_ok=True)

    # 7) Versión marcada: marcas dibujadas dentro de la página (solo si se pidió) y script para el PDF
    # marcado bajo demanda
    script = None
    try:
        script = _mark_script(frames, stories, got, frame_items, sp_pages)
    except Exception as e:  # noqa: BLE001 - accesorio: nunca debe tumbar el análisis
        logger.warning("No se pudo preparar el script de marcas: %s", e)
        warnings.append(f"No se pudieron preparar las marcas del preview: {e}")
    state["prep_cmds"] = prep_cmds
    state["mark_script"] = script
    marked_ok = False
    if marks and script is not None:
        try:
            steps = list(prep_cmds) + [("script.run", {"text": script})]
            if pdf:
                steps.append(_Raw(["--export", pdf_path]))
            steps += export_pages(out_dir)
            _, mw2 = _run_steps(idml_path, steps)
            warnings += mw2
            marked_ok = True
        except DesignCraftError as e:
            logger.warning("No se pudieron dibujar las marcas: %s", e)
            warnings.append(f"No se pudieron dibujar las marcas en el preview: {e}")
    if marks and not marked_ok:
        for png in glob.glob(str(clean_dir / "page-*.png")):
            shutil.copyfile(png, out_dir / Path(png).name)
        if pdf_clean.exists():
            shutil.copyfile(pdf_clean, pdf_path)
    for png in glob.glob(str(clean_dir / "page-*.png")):
        os.replace(png, out_dir / (Path(png).stem + "-clean.png"))
    shutil.rmtree(clean_dir, ignore_errors=True)

    # 8) Páginas (WebP si se pidió: más ligero para la red)
    rendered: Dict[int, tuple] = {}
    for png in sorted(glob.glob(str(out_dir / "page-[0-9][0-9][0-9]*.png"))):
        m = re.match(r"page-(\d+)", Path(png).name)
        i = int(m.group(1)) - 1
        if i not in rendered:
            rendered[i] = _png_size(Path(png))
    if fmt == "webp":
        jobs = [(p, p[:-4] + ".webp") for p in glob.glob(str(out_dir / "page-[0-9][0-9][0-9]*.png"))]
        _convert_images(jobs)
    out_pages = []
    for i, sp in enumerate(sp_pages):
        pw, ph = sp["bounds"][2] - sp["bounds"][0], sp["bounds"][3] - sp["bounds"][1]
        name = f"page-{i + 1:03d}"
        if i in rendered:
            px, py = rendered[i]
            png = f"{name}.{ext}" if marks else ""
            clean = f"{name}-clean.{ext}"
        else:
            px, py, png, clean = round(pw * scale), round(ph * scale), "", ""
        out_pages.append({
            "index": i, "width": round(pw, 2), "height": round(ph, 2),
            "pxWidth": px, "pxHeight": py, "png": png, "pngClean": clean,
            "rendered": i in rendered, "scale": scale,
        })
    if not rendered:
        raise DesignCraftError("DesignCraft no generó páginas")
    return {
        "pages": out_pages,
        "frames": frames,
        "images": _image_frames(idml_path, inspect, sp_pages),
        "pdf": "document.pdf" if pdf_path.exists() else None,
        "pdfClean": "document-clean.pdf" if pdf_clean.exists() else None,
        "warnings": warnings,
        "_state": state,
    }


def export_pdf(idml_path, state: dict, out_dir, clean: bool) -> str:
    """Genera bajo demanda el PDF de un análisis previo (state["prep_cmds"] = relink + textos).

    clean=False dibuja antes las marcas (state["mark_script"]). Devuelve el nombre de archivo en out_dir.
    """
    idml_path, out_dir = Path(idml_path), Path(out_dir)
    prep = list(state.get("prep_cmds") or [])
    name = "document-clean.pdf" if clean else "document.pdf"
    path = out_dir / name
    script = state.get("mark_script")
    if not clean and script:
        try:
            _run_cli(idml_path, prep + [("script.run", {"text": script})], ["--export", str(path)])
            return name
        except DesignCraftError as e:
            logger.warning("No se pudieron dibujar las marcas del PDF: %s", e)
    _run_cli(idml_path, prep, ["--export", str(path)])
    return name

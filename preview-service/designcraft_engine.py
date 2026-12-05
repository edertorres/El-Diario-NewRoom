"""Motor de análisis/preview basado en DesignCraft (designcraft-cli).

Abre el IDML directamente, renderiza PNG por página y PDF, y mide la capacidad
real de cada historia etiquetada (ScriptLabel) agregando texto de relleno hasta
que desborda.
"""
import glob
import json
import logging
import os
import re
import shutil
import struct
import subprocess
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Dict, Iterable, List, Optional

logger = logging.getLogger("preview-service")

DC_BIN = os.environ.get("DC_BIN", "/opt/designcraft/usr/bin/designcraft-cli")
DC_TIMEOUT = 60  # segundos por invocación
RENDER_SCALE = 2
PROBE_ATTEMPTS = 3

_FILLER = (
    "Lorem ipsum dolor sit amet, consectetur adipiscing elit, así como la niñez, "
    "el corazón y la canción de la montaña. Según los vecinos, también hubo más "
    "información sobre la administración y la situación económica del país. "
)


class DesignCraftError(RuntimeError):
    pass


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #
def _run_cli(idml: Path, cmds: List[tuple], extra: Optional[List[str]] = None):
    """Ejecuta `designcraft-cli run` y devuelve (resultados JSON por comando, warnings).

    `cmds` es una lista de (id, params dict). `extra` son argumentos tras los
    comandos (--scale, --all-pages, --export...). Cada comando imprime una línea JSON.
    """
    args = [DC_BIN, "run", "--in", str(idml)]
    for cid, params in cmds:
        args += ["--cmd", f"{cid}={json.dumps(params, ensure_ascii=False)}"]
    args += extra or []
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
            parts = []
            for el in root.iter():
                t = _local(el.tag)
                if t == "Content":
                    parts.append(el.text or "")
                elif t == "Br":
                    parts.append("\n")
            texts[sid] = "".join(parts)
    return order, labels, texts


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
            out[it["id"]] = {"bounds": b, "story": it.get("story")}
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
def analyze(idml_path, images: Iterable = (), mode: str = "page", fill_threshold: float = 0.9,
            out_dir=None) -> dict:
    """Renderiza el IDML y mide capacidad por historia etiquetada.

    images: rutas de archivos de imagen (se copian a <out_dir>/Links y se reenlazan por nombre).
    Devuelve {pages:[{index,width,height,pxWidth,pxHeight,png}], frames:[...], pdf, warnings}
    con nombres de archivo relativos a out_dir.
    """
    idml_path = Path(idml_path)
    out_dir = Path(out_dir) if out_dir else idml_path.parent
    pages_dir = out_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    for old in glob.glob(str(out_dir / "page-*.png")):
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

    # 1) Inspección + links
    res, _ = _run_cli(idml_path, [("document.inspect", {}), ("links.list", {})])
    inspect = res[0]
    links = res[1] if len(res) > 1 and isinstance(res[1], list) else []
    # el índice de pantalla es la posición plana (los spreads pueden tener varias páginas)
    sp_pages = []
    for sp in inspect.get("spreads", []):
        for p in sp.get("pages", []):
            sp_pages.append({"bounds": p["bounds"], "flat": len(sp_pages)})
    frame_items: Dict[int, dict] = {}
    for sp in inspect.get("spreads", []):
        _collect_text_frames(sp.get("items", []), frame_items)
    stories = {s["id"]: s for s in inspect.get("stories", [])}

    order, labels, idml_texts = _idml_story_info(idml_path)

    # 2) Etiquetas -> historias DesignCraft (los ids no coinciden con los del IDML)
    # Se obtiene el texto de todas las historias para validar el casado.
    dc_ids = list(stories)
    getcmds = [("story.get", {"story": i}) for i in dc_ids]

    # 3) Pasada de render: relink + story.get + PNGs + PDF
    cmds = []
    fit_ids: List[int] = []  # marcos gráficos con imagen reenlazada
    for l in links:
        if "asset" in l and l.get("status") in ("missing", "modified") and l.get("name", "").lower() in saved:
            path = str(saved[l["name"].lower()])
            uses = [u["id"] for u in l.get("uses", []) if "id" in u]
            if uses:
                # links.relink conserva el tamaño del gráfico viejo (se deforma con otra proporción);
                # file.place en el marco lee las dimensiones reales de la imagen nueva.
                cmds += [("file.place", {"path": path, "frame": fid}) for fid in uses]
                fit_ids += uses
            else:
                cmds.append(("links.relink", {"asset": l["asset"], "path": path}))
    if fit_ids:
        # Nunca deformar la foto: rellenar proporcionalmente, centrada (como en prensa).
        cmds.append(("object.fittingOptions", {"ids": fit_ids, "autoFit": True,
                     "fitting": "fillProportionally", "align": 4}))
        cmds.append(("object.fit", {"mode": "fillProportionally", "ids": fit_ids}))
    relink_cmds = list(cmds)
    pdf_path = out_dir / "document.pdf"
    pdf_clean = out_dir / "document-clean.pdf"
    clean_dir = out_dir / "_clean"
    shutil.rmtree(clean_dir, ignore_errors=True)
    clean_dir.mkdir()
    for old in (pdf_path, pdf_clean):
        old.unlink(missing_ok=True)
    cmds += getcmds
    res, rw = _run_cli(idml_path, cmds, [
        "--scale", str(RENDER_SCALE), "--all-pages", str(clean_dir), "--export", str(pdf_clean),
    ])
    warnings += rw
    # story.get son los últimos comandos; algunos comandos de ajuste no imprimen salida
    base = max(0, len(res) - len(dc_ids))
    got = {i: res[base + k] for k, i in enumerate(dc_ids) if base + k < len(res)}
    dc_texts = {i: g.get("text", "") for i, g in got.items()}

    mapping = _map_stories(dc_ids, dc_texts, order, idml_texts, warnings)
    targets = []  # (label, idml_sid, dc_id)
    for sid, lab in labels.items():
        if sid in mapping and mapping[sid] in got:
            targets.append((lab, sid, mapping[sid]))
        else:
            warnings.append(f"Historia etiquetada {lab} ({sid}) no encontrada en DesignCraft")

    # 4) Capacidad
    cap: Dict[int, dict] = {}
    pending = []
    for lab, sid, d in targets:
        g = got[d]
        if g.get("oversetChars"):  # ya desborda: la capacidad sale directa
            kept, _ = _byte_cut(g["text"], g.get("overset"))
            cap[d] = {"chars": g["length"] - g["oversetChars"], "words": _words(kept)}
        else:
            pending.append(d)
    size = {d: max(800, 2 * got[d]["length"]) for d in pending}
    for _ in range(PROBE_ATTEMPTS):
        if not pending:
            break
        cmds, offs = [], {}
        for d in pending:
            txt = got[d]["text"]
            base = txt.rstrip("\r\n")
            off = len(base.encode("utf-8"))
            offs[d] = base
            filler = (_FILLER * (size[d] // len(_FILLER) + 1))[:size[d]]
            cmds.append(("story.replaceRange", {"story": d, "start": off, "end": off, "text": " " + filler}))
        for d in pending:
            cmds.append(("story.get", {"story": d}))
        res, _ = _run_cli(idml_path, cmds)
        nxt = []
        for k, d in enumerate(pending):
            g = res[len(pending) + k]
            if g.get("oversetChars") is None or g.get("overset") is None:
                size[d] *= 2
                nxt.append(d)
                continue
            kept, _ = _byte_cut(g["text"], g["overset"])
            cap[d] = {"chars": g["length"] - g["oversetChars"], "words": _words(kept)}
        pending = nxt
    for d in pending:
        warnings.append(f"No se pudo medir la capacidad de la historia {d} (el relleno no desbordó)")

    # 5) Frames
    frames = []
    for lab, sid, d in targets:
        g = got[d]
        text = g.get("text", "")
        chars = len(text.strip())
        words = _words(text)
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
            "page": first["page"],
            "bounds": first["bounds"],
            "rects": rects,
            "chars": chars,
            "words": words,
            "capacityChars": capc,
            "capacityWords": c["words"] if c else None,
            "oversetChars": oc,
            "oversetWords": ow,
            "fillPct": fill,
            "status": status,
        })

    # 6) Versión marcada: marcas dibujadas dentro de la página y export de PNG/PDF
    try:
        script = _mark_script(frames, stories, got, frame_items, sp_pages)
        _, mw = _run_cli(idml_path, relink_cmds + [("script.run", {"text": script})], [
            "--scale", str(RENDER_SCALE), "--all-pages", str(pages_dir), "--export", str(pdf_path),
        ])
        warnings += mw
    except DesignCraftError as e:
        logger.warning("No se pudieron dibujar las marcas: %s", e)
        warnings.append(f"No se pudieron dibujar las marcas en el preview: {e}")
        for png in glob.glob(str(clean_dir / "page-*.png")):
            shutil.copyfile(png, pages_dir / Path(png).name)
        if pdf_clean.exists():
            shutil.copyfile(pdf_clean, pdf_path)
    for png in glob.glob(str(clean_dir / "page-*.png")):
        os.replace(png, pages_dir / (Path(png).stem + "-clean.png"))
    shutil.rmtree(clean_dir, ignore_errors=True)

    # 7) Páginas
    out_pages = []
    pngs = sorted(glob.glob(str(pages_dir / "page-[0-9][0-9][0-9]*.png")))
    pngs = [p for p in pngs if not p.endswith("-clean.png")]
    for i, png in enumerate(pngs):
        pw, ph = (sp_pages[i]["bounds"][2] - sp_pages[i]["bounds"][0],
                  sp_pages[i]["bounds"][3] - sp_pages[i]["bounds"][1]) if i < len(sp_pages) else (0, 0)
        px, py = _png_size(Path(png))
        out_pages.append({
            "index": i, "width": round(pw, 2), "height": round(ph, 2),
            "pxWidth": px, "pxHeight": py, "png": Path(png).name,
            "pngClean": Path(png).stem + "-clean.png",
        })
    if not out_pages:
        raise DesignCraftError("DesignCraft no generó páginas")
    return {
        "pages": out_pages,
        "frames": frames,
        "pdf": "document.pdf" if pdf_path.exists() else None,
        "pdfClean": "document-clean.pdf" if pdf_clean.exists() else None,
        "warnings": warnings,
    }

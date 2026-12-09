"""Modo maquetador: operaciones sobre el .designcraft de una página con `designcraft-cli`.

Un "job" de maquetación (carpeta en `temp/`) guarda `base.designcraft` (la plantilla de la página), los avisos subidos (`ads/`) y
`ctx.json` (geometría y medidas, leídas una sola vez). Cada `apply` parte SIEMPRE de la base y reproduce la lista completa de
operaciones del cliente (colocar, mover, redimensionar, quitar, recolocar): así deshacer/rehacer es mandar la lista sin la última
y, si el job expira, basta volver a abrirlo. La lógica de posiciones vive en `layout_math.py` (sin CLI); aquí solo se traduce el
resultado final a comandos del CLI, en dos invocaciones: (1) colocar los avisos nuevos y (2) mover/redimensionar lo que cambió,
guardar el .designcraft limpio y, aparte, probar con los textos de los redactores para contar lo que ya no cabe y renderizar.
"""
from __future__ import annotations

import json
import re
import subprocess
import zipfile
from pathlib import Path
from typing import Dict, List, Optional

import designcraft_engine as eng
import layout_math as lm

AD_FILE = re.compile(r"^AVISO.*\.(pdf|jpe?g|png)$", re.I)
AD_LABEL_PREFIX = "AVISO_"
MAX_AD_BYTES = 60 * 1024 * 1024
THUMB_PX = 240


class LayoutError(ValueError):
    """Operación o aviso no válidos (se responde 422)."""


# --------------------------------------------------------------------------- #
# Avisos: nombre, etiqueta y medida física
# --------------------------------------------------------------------------- #
def is_ad_file(name: str) -> bool:
    return bool(AD_FILE.match(name or ""))


def ad_label(name: str) -> str:
    """`AVISO_FERRETERIA.pdf` -> `AVISO_FERRETERIA`; `AVISO 3 col.jpg` -> `AVISO_3_col`. Sin el AVISO inicial repetido."""
    stem = re.sub(r"\.[^.]+$", "", Path(name).name)
    stem = re.sub(r"^aviso[\s_\-.]*", "", stem, flags=re.I)
    stem = re.sub(r"[^\w\-]+", "_", stem, flags=re.U).strip("_")
    return AD_LABEL_PREFIX + (stem or "1")


def _pdf_size(path: Path) -> Optional[tuple]:
    try:
        out = subprocess.run(["pdfinfo", "-box", str(path)], capture_output=True, text=True, timeout=20).stdout
        m = re.search(r"Page size:\s*([\d.]+)\s*x\s*([\d.]+)\s*pts", out)
        if m:
            w, h = float(m.group(1)), float(m.group(2))
            rot = re.search(r"Page rot:\s*(\d+)", out)
            return (h, w) if rot and int(rot.group(1)) % 180 == 90 else (w, h)
    except (OSError, subprocess.SubprocessError):
        pass
    m = re.search(rb"/MediaBox\s*\[\s*([\d.\-]+)\s+([\d.\-]+)\s+([\d.\-]+)\s+([\d.\-]+)\s*\]", path.read_bytes()[:4_000_000])
    if m:
        a = [float(x) for x in m.groups()]
        return abs(a[2] - a[0]), abs(a[3] - a[1])
    return None


def measure_ad(path: Path) -> dict:
    """Medida física del aviso en pt: un PDF, la de su página; una imagen, sus píxeles entre los ppp (300 si no los trae)."""
    ext = path.suffix.lower()
    if ext == ".pdf":
        size = _pdf_size(path)
        if not size or size[0] <= 0 or size[1] <= 0:
            raise LayoutError(f"No se pudo leer el tamaño del PDF {path.name}")
        return {"kind": "pdf", "w": size[0], "h": size[1], "dpi": None}
    try:
        from PIL import Image
        with Image.open(path) as im:
            px_w, px_h = im.size
            dpi = im.info.get("dpi")
    except Exception as e:  # noqa: BLE001
        raise LayoutError(f"No se pudo leer la imagen {path.name}: {e}")
    d = float(dpi[0]) if isinstance(dpi, (tuple, list)) and dpi and float(dpi[0]) > 1 else 300.0
    if not 30 <= d <= 2400:
        d = 300.0
    return {"kind": "image", "w": px_w / d * 72.0, "h": px_h / d * 72.0, "dpi": d}


def make_thumb(src: Path, dst: Path) -> bool:
    """Miniatura PNG del aviso (primera página del PDF o la imagen); False si no se pudo."""
    try:
        if src.suffix.lower() == ".pdf":
            base = dst.with_suffix("")
            subprocess.run(["pdftoppm", "-png", "-f", "1", "-l", "1", "-singlefile", "-scale-to", str(THUMB_PX), str(src), str(base)],
                           capture_output=True, timeout=30, check=True)
            return dst.is_file()
        from PIL import Image
        with Image.open(src) as im:
            im = im.convert("RGB")
            im.thumbnail((THUMB_PX, THUMB_PX))
            im.save(dst, "PNG")
        return True
    except Exception:  # noqa: BLE001
        return False


# --------------------------------------------------------------------------- #
# Lectura del documento
# --------------------------------------------------------------------------- #
def _baseline(path: Path) -> dict:
    try:
        with zipfile.ZipFile(path) as z:
            return json.loads(z.read("document.json").decode("utf-8")).get("settings", {}).get("baselineGrid") or {}
    except Exception:  # noqa: BLE001
        return {}


def _check_designcraft(path: Path) -> None:
    try:
        with zipfile.ZipFile(path) as z:
            mime = z.read("mimetype").decode("utf-8", "replace").strip() if "mimetype" in z.namelist() else ""
            ok = mime == eng.DC_MIMETYPE and "document.json" in z.namelist()
    except zipfile.BadZipFile:
        ok = False
    if not ok:
        raise LayoutError("La plantilla no es un .designcraft válido")


def _inspect(path: Path) -> dict:
    res, _ = eng._run_cli(path, [("document.inspect", {})])
    for r in res:
        if isinstance(r, dict) and "spreads" in r:
            return r
    raise eng.DesignCraftError("DesignCraft no devolvió el documento")


def read_context(base: Path, ads: Dict[str, Path]) -> dict:
    """Geometría y marcos de la plantilla (una sola vez por job). Todo en coordenadas de página, en pt."""
    _check_designcraft(base)
    insp = _inspect(base)
    sp = (insp.get("spreads") or [None])[0]
    if not sp or not sp.get("pages"):
        raise LayoutError("La plantilla no tiene páginas")
    page = sp["pages"][0]
    geo = lm.geo_from_inspect(page, _baseline(base))
    ox, oy = float(page["bounds"][0]), float(page["bounds"][1])
    labels = eng._designcraft_labels(base)
    frames = []
    for it in sp.get("items", []):
        b = it["bounds"]
        label = labels.get(it["id"], "")
        frames.append({
            "ref": str(it["id"]), "id": it["id"], "label": label, "kind": it.get("kind", ""), "story": it.get("story"),
            "rect": [b[0] - ox, b[1] - oy, b[2] - ox, b[3] - oy], "ad": label.upper().startswith(AD_LABEL_PREFIX),
        })
    ad_info, used = {}, set()
    for name, p in ads.items():
        lab = ad_label(name)
        while lab in used:
            lab += "_2"
        used.add(lab)
        ad_info[name] = {**measure_ad(p), "label": lab}
    return {"geo": geo.__dict__ | {"design_cols": [list(c) for c in geo.design_cols]}, "origin": [ox, oy], "frames": frames,
            "ads": ad_info, "pages": len(sp["pages"])}


def _geo(ctx: dict) -> lm.PageGeo:
    g = dict(ctx["geo"])
    g["design_cols"] = [tuple(c) for c in g.get("design_cols", [])]
    return lm.PageGeo(**g)


# --------------------------------------------------------------------------- #
# Modelo: reproduce la lista de operaciones sin tocar el CLI
# --------------------------------------------------------------------------- #
def normalize_ops(ops: List[dict]) -> List[dict]:
    """Aplica `removeAd` y `autoArrange` sobre la lista: quitar un aviso nuevo borra sus operaciones (los marcos que acortó
    vuelven solos); recolocar descarta mover/redimensionar y deja los avisos en la posición propuesta."""
    out: List[dict] = []
    for op in ops:
        kind = op.get("op")
        if kind == "placeAd":
            file = op.get("file")
            new = {"op": "placeAd", "file": file, **({"cols": op["cols"]} if op.get("cols") else {})}
            at = next((i for i, o in enumerate(out) if o.get("op") == "placeAd" and o.get("file") == file), None)
            if at is None:
                out.append(new)
            else:  # otro número de columnas: el aviso vuelve a su posición propuesta (sus arrastres anteriores se descartan)
                out[at] = new
                out = [o for o in out if not (o.get("op") in ("move", "resize") and str(o.get("ref")) == f"ad:{file}")]
        elif kind == "removeAd":
            ref = str(op.get("ref", ""))
            if ref.startswith("ad:"):
                out = [o for o in out if not (o.get("op") == "placeAd" and f"ad:{o.get('file')}" == ref)
                       and not (o.get("op") in ("move", "resize") and str(o.get("ref")) == ref)]
            else:
                out.append({"op": "removeAd", "ref": ref})
        elif kind == "autoArrange":
            out = [o for o in out if o.get("op") in ("placeAd", "removeAd")]
        elif kind in ("move", "resize"):
            out.append(op)
        else:
            raise LayoutError(f"Operación desconocida: {kind}")
    return out


class Model:
    def __init__(self, ctx: dict, page_number: int):
        self.ctx = ctx
        self.geo = _geo(ctx)
        self.side = lm.outer_side(page_number)
        self.frames: Dict[str, dict] = {f["ref"]: {**f, "rect": list(f["rect"]), "orig": list(f["rect"]), "deleted": False, "new": False}
                                         for f in ctx["frames"]}
        by_label = {v["label"]: k for k, v in ctx["ads"].items()}
        for f in self.frames.values():  # un aviso que la plantilla ya trae cuenta como colocado
            if f["ad"]:
                f["file"] = by_label.get(f["label"])
        self.reviews: Dict[str, dict] = {}
        self.notes: Dict[str, str] = {}
        self.cols: Dict[str, int] = {}
        self.slot_warnings: List[str] = []

    # -- utilidades
    def _live(self, ads_only: bool = False):
        return {r: f for r, f in self.frames.items() if not f["deleted"] and (f["ad"] or not ads_only)}

    def _ad_rects(self, skip: Optional[str] = None) -> List[lm.Rect]:
        return [f["rect"] for r, f in self._live(True).items() if r != skip]

    def _shorten(self, ref: str) -> None:
        ad = self.frames[ref]
        # lo que ya está en revisión se deja tal cual hasta que el maquetador lo decida
        changes, reviews = lm.shorten_overlaps(self._live(), ad["rect"], self.geo, skip=[ref, *self.reviews])
        for r, rect in changes.items():
            self.frames[r]["rect"] = rect
        for rv in reviews:
            self.reviews[rv["ref"]] = rv

    def _frame(self, ref) -> dict:
        f = self.frames.get(str(ref))
        if not f or f["deleted"]:
            raise LayoutError(f"No existe el marco {ref}")
        return f

    # -- operaciones
    def apply(self, op: dict) -> None:
        kind = op["op"]
        if kind == "placeAd":
            file = op.get("file")
            info = self.ctx["ads"].get(file)
            if not info:
                raise LayoutError(f"El aviso {file} no está en la carpeta de la página")
            if any(f.get("file") == file and not f["new"] for f in self._live(True).values()):
                raise LayoutError(f"El aviso {file} ya está colocado en la plantilla")
            size = lm.propose_size(info["w"], info["h"], self.geo, op.get("cols"))
            rect, fits = lm.find_slot(size["width"], size["height"], self._ad_rects(), self.geo, self.side)
            ref = f"ad:{file}"
            self.frames[ref] = {"ref": ref, "id": None, "label": info["label"], "kind": "<image>", "story": None, "rect": rect, "orig": rect,
                                "ad": True, "file": file, "deleted": False, "new": True}
            self.cols[file] = size["cols"]
            if size["note"]:
                self.notes[file] = f"{file}: {size['note']}"
            if not fits:
                self.slot_warnings.append(f"{file}: no cabe en la franja del pie; revisa su posición")
            self._shorten(ref)
        elif kind in ("move", "resize"):
            f = self._frame(op.get("ref"))
            r = [float(v) for v in op.get("rect") or []]
            if len(r) != 4 or r[2] <= r[0] or r[3] <= r[1]:
                raise LayoutError("Rectángulo no válido")
            snap = op.get("snap", True) is not False
            if kind == "move":
                w, h = f["rect"][2] - f["rect"][0], f["rect"][3] - f["rect"][1]
                r = [r[0], r[1], r[0] + w, r[1] + h]
                if snap:
                    r = lm.snap_rect(r, self.geo, "move")
            elif snap:
                r = lm.snap_rect(r, self.geo, "resize", which=op.get("which"))
            f["rect"] = r
            self.reviews.pop(f["ref"], None)
            if f["ad"]:
                self._shorten(f["ref"])
        elif kind == "removeAd":
            f = self._frame(op.get("ref"))
            if not f["ad"]:
                raise LayoutError("Solo se pueden quitar avisos")
            f["deleted"] = True
        else:
            raise LayoutError(f"Operación desconocida: {kind}")

    @classmethod
    def build(cls, ctx: dict, page_number: int, ops: List[dict]) -> "Model":
        m = cls(ctx, page_number)
        for op in normalize_ops(ops):
            m.apply(op)
        return m


# --------------------------------------------------------------------------- #
# Ejecución en el CLI
# --------------------------------------------------------------------------- #
def _dicts(results: list, key: str) -> List[dict]:
    return [r for r in results if isinstance(r, dict) and key in r]


def _plain(text: str) -> str:
    """Texto de un redactor sin el marcado de la app (`**negrita**`, `=intertítulo`, `\\`, `@@`) para medir lo que ocupa."""
    out = []
    for line in (text or "").replace("\r\n", "\n").split("\n"):
        s = line.replace("@@", " ")
        if s[:1] in ("=", "\\"):
            s = s[1:]
        out.append(s.replace("**", ""))
    return "\n".join(out)


def _same(a: lm.Rect, b: lm.Rect) -> bool:
    return all(abs(x - y) < 0.01 for x, y in zip(a, b))


def run_job(job_dir: Path, ctx: dict, page_number: int, ops: List[dict], texts: Optional[Dict[str, str]], out_png: Path,
            scale: float = 1.5) -> dict:
    """Reproduce `ops` sobre `base.designcraft`, deja el resultado en `cur.designcraft` y el render en `out_png`."""
    base, cur = job_dir / "base.designcraft", job_dir / "cur.designcraft"
    model = Model.build(ctx, page_number, ops)
    geo = model.geo
    ox, oy = ctx["origin"]
    off = lambda r: [r[0] + ox, r[1] + oy, r[2] + ox, r[3] + oy]  # noqa: E731

    # 1) colocar los avisos nuevos (en cualquier sitio: se llevan a su rectángulo en el paso 2)
    new_ads = [f for f in model._live(True).values() if f["new"]]
    stage = base
    ids: Dict[str, int] = {}
    actual: Dict[str, lm.Rect] = {}
    if new_ads:
        stage = job_dir / "stage.designcraft"
        stage.unlink(missing_ok=True)
        cmds: list = []
        for f in new_ads:
            info = ctx["ads"][f["file"]]
            r = off(f["rect"])
            place = {"path": str(job_dir / "ads" / f["file"]), "embed": True, "x": r[0], "y": r[1], "width": r[2] - r[0]}
            if info["kind"] == "pdf":
                place["pdfPage"] = 1
            cmds += [("file.place", place), ("object.rename", {"name": f["label"]}), ("object.label", {"label": f["label"]}),
                     ("object.textWrap", {"mode": "boundingBox", "offset": [geo.gutter, geo.gutter, 0, geo.gutter]})]
        cmds += [("document.inspect", {}), ("file.save", {"path": str(stage)})]
        res, _ = eng._run_cli(base, cmds)
        placed = _dicts(res, "asset")
        insp = next((r for r in res if isinstance(r, dict) and "spreads" in r), None)
        if len(placed) != len(new_ads) or insp is None:
            raise eng.DesignCraftError("DesignCraft no colocó los avisos")
        bounds = {it["id"]: it["bounds"] for it in insp["spreads"][0]["items"]}
        for f, p in zip(new_ads, placed):
            ids[f["ref"]] = p["id"]
            b = bounds[p["id"]]
            actual[f["ref"]] = [b[0] - ox, b[1] - oy, b[2] - ox, b[3] - oy]

    # 2) llevar cada marco a su rectángulo final, guardar el documento limpio y renderizar con los textos de los redactores
    cmds = []
    for ref, f in model.frames.items():
        fid = ids.get(ref) if f["new"] else f["id"]
        if f["deleted"]:
            if not f["new"]:
                cmds.append(("edit.clear", {"ids": [fid]}))
            continue
        cur_rect = actual.get(ref, f["orig"])
        if not _same(cur_rect, f["rect"]):
            cmds.append(("transform.resize", {"from": off(cur_rect), "to": off(f["rect"]), "ids": [fid]}))
        if f["new"]:  # el aviso se ve entero dentro de su marco (el alto va a la retícula: como mucho unos puntos de aire)
            cmds.append(("object.fit", {"mode": "fitProportionally", "ids": [fid]}))
        elif f["kind"] == "<image>" and not _same(f["orig"], f["rect"]):
            cmds.append(("object.fit", {"mode": "fillProportionally", "ids": [fid]}))
    cur.unlink(missing_ok=True)
    cmds.append(("file.save", {"path": str(cur)}))
    res, warns = eng._run_cli(stage, cmds)
    if not cur.is_file():
        raise eng.DesignCraftError("DesignCraft no guardó el documento")

    # render con los textos de los redactores (el documento guardado no los lleva)
    over: List[dict] = []
    cmds = []
    wanted = {eng.norm_label(k): _plain(v) for k, v in (texts or {}).items() if (v or "").strip()}
    cur_labels = eng._designcraft_labels(cur)
    insp0 = _inspect(cur)
    stories: Dict[str, tuple] = {}
    for it in insp0["spreads"][0]["items"]:
        lab = cur_labels.get(it["id"])
        if it.get("story") is not None and lab and eng.norm_label(lab) in wanted and lab not in stories:
            stories[lab] = (it["story"], wanted[eng.norm_label(lab)])
    for lab, (sid, txt) in stories.items():
        cmds += [("story.setText", {"story": sid, "text": txt}), ("story.get", {"story": sid})]
    out_png.unlink(missing_ok=True)
    cmds += [("document.inspect", {})]
    res, _ = eng._run_cli(cur, cmds, ["--page", "0", "--scale", str(scale), "--export", str(out_png)])
    gets = [r for r in res if isinstance(r, dict) and "oversetChars" in r]
    for (lab, (sid, txt)), g in zip(stories.items(), gets):
        n = int(g.get("oversetChars") or 0)
        if n > 0:
            fitted = max(0, len(txt) - n)
            over.append({"label": lab, "lines": lm.lines_over(n, fitted, int(g.get("lines") or 0)), "chars": n})
    final = next((r for r in res if isinstance(r, dict) and "spreads" in r), insp0)
    if not out_png.is_file():
        raise eng.DesignCraftError("DesignCraft no generó la imagen de la página")

    # 3) geometría resultante (de lo que dice el documento, no de lo que se pidió)
    cur_labels = eng._designcraft_labels(cur)
    frames_out = []
    new_by_id = {v: k for k, v in ids.items()}
    for it in final["spreads"][0]["items"]:
        ref = new_by_id.get(it["id"]) or str(it["id"])
        mf = model.frames.get(ref)
        b = it["bounds"]
        frames_out.append({
            "ref": ref, "id": it["id"], "label": cur_labels.get(it["id"]) or (mf or {}).get("label", ""), "kind": it.get("kind", ""),
            "rect": [b[0] - ox, b[1] - oy, b[2] - ox, b[3] - oy], "ad": bool(mf and mf["ad"]),
            "file": (mf or {}).get("file"), "review": ref in model.reviews,
        })
    ads_out = []
    live_ads = {f["file"]: f for f in model._live(True).values() if f.get("file")}
    for name, info in ctx["ads"].items():
        f = live_ads.get(name)
        ads_out.append({
            "file": name, "label": info["label"], "kind": info["kind"], "w": info["w"], "h": info["h"],
            "placed": f is not None, "ref": f["ref"] if f else None, "cols": model.cols.get(name),
            "proposal": lm.propose_size(info["w"], info["h"], geo),
        })
    return {
        "geo": geo_out(geo, model.side),
        "frames": frames_out,
        "ads": ads_out,
        "reviews": list(model.reviews.values()),
        "notes": list(model.notes.values()) + model.slot_warnings,
        "overset": over,
        "warnings": warns,
    }


def geo_out(geo: lm.PageGeo, side: str) -> dict:
    return {
        "width": geo.width, "height": geo.height, "area": geo.area, "gutter": geo.gutter, "grid": geo.grid, "gridOrigin": geo.grid_origin,
        "columns": [list(c) for c in lm.commercial_columns(geo)], "edges": lm.column_edges(geo), "outer": side,
    }

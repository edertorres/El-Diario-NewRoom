"""Cálculo puro del modo maquetador (sin CLI): columnas comerciales, propuesta de tamaño de un aviso, posición, apilado,
ajuste a columnas y retícula y acortado de los marcos que tapa un aviso.

Todo se expresa en puntos y con rectángulos [x0, y0, x1, y1] en coordenadas de página (origen arriba a la izquierda).
`utils/layoutMath.ts` repite el ajuste (snap) para el arrastre en pantalla; los dos se prueban con los mismos casos.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Sequence, Tuple

Rect = List[float]


def _rnd(x: float) -> int:
    """Redondeo "mitad hacia arriba" (igual que Math.round de JS; round() de Python redondea la mitad al par)."""
    return math.floor(x + 0.5)

GRID = 12.0              # retícula horizontal (línea base) en pt
COMMERCIAL_COLS = 6      # columnas comerciales de la página
MIN_LINES = 3            # un marco acortado a menos de 3 líneas se deja para revisión
SCALE_TOL = 0.05         # diferencia de tamaño que ya se avisa (±5 %)
SNAP_TOL = 8.0           # pt: hasta dónde un borde vertical "se pega" a una columna
EPS = 1.0                # pt: solapes menores no cuentan
MIN_SIZE = GRID


@dataclass
class PageGeo:
    width: float
    height: float
    left: float
    right: float
    top: float
    bottom: float
    gutter: float
    grid: float = GRID
    grid_origin: float = 36.0
    #: columnas de diseño de la página (x0, x1), si la plantilla las define
    design_cols: List[Tuple[float, float]] = field(default_factory=list)

    @property
    def area(self) -> Rect:
        """Área útil: dentro de los márgenes."""
        return [self.left, self.top, self.width - self.right, self.height - self.bottom]


def geo_from_inspect(page: dict, baseline: Optional[dict] = None) -> PageGeo:
    """`PageGeo` desde la página de `document.inspect` (bounds, margins, gutter, columnRects) y, si se conoce, la retícula."""
    b = page["bounds"]
    m = page.get("margins") or {}
    left, right = float(m.get("inside", 0.0)), float(m.get("outside", 0.0))
    # medianil: el del documento; si falta, el de las columnas; si no, 12 pt
    gutter = float(page.get("gutter") or 0.0) or 12.0
    cols = [(float(r[0]) - b[0], float(r[2]) - b[0]) for r in page.get("columnRects") or []]
    bl = baseline or {}
    return PageGeo(
        width=float(b[2] - b[0]), height=float(b[3] - b[1]), left=left, right=right,
        top=float(m.get("top", 0.0)), bottom=float(m.get("bottom", 0.0)), gutter=gutter,
        grid=float(bl.get("increment") or GRID), grid_origin=float(bl.get("start") if bl.get("start") is not None else 36.0),
        design_cols=cols,
    )


# --------------------------------------------------------------------------- #
# Columnas comerciales
# --------------------------------------------------------------------------- #
def column_width(geo: PageGeo, n: int = COMMERCIAL_COLS) -> float:
    x0, _, x1, _ = geo.area
    return (x1 - x0 - (n - 1) * geo.gutter) / n


def commercial_columns(geo: PageGeo, n: int = COMMERCIAL_COLS) -> List[Tuple[float, float]]:
    cw = column_width(geo, n)
    x0 = geo.area[0]
    return [(x0 + i * (cw + geo.gutter), x0 + i * (cw + geo.gutter) + cw) for i in range(n)]


def span_width(k: int, geo: PageGeo, n: int = COMMERCIAL_COLS) -> float:
    """Ancho de un aviso de `k` columnas comerciales (k anchos más k-1 medianiles)."""
    return k * column_width(geo, n) + (k - 1) * geo.gutter


def columns_for_width(width_pt: float, geo: PageGeo, n: int = COMMERCIAL_COLS) -> int:
    """Número de columnas comerciales (1..n) cuyo ancho se acerca más al ancho físico dado."""
    cw = column_width(geo, n)
    return max(1, min(n, _rnd((width_pt + geo.gutter) / (cw + geo.gutter))))


def column_edges(geo: PageGeo, n: int = COMMERCIAL_COLS) -> List[float]:
    """Bordes verticales a los que se ajusta un marco: columnas comerciales, columnas de diseño y márgenes."""
    edges = {round(v, 3) for c in commercial_columns(geo, n) for v in c}
    edges |= {round(v, 3) for c in geo.design_cols for v in c}
    edges |= {round(geo.area[0], 3), round(geo.area[2], 3)}
    return sorted(edges)


# --------------------------------------------------------------------------- #
# Retícula y ajuste
# --------------------------------------------------------------------------- #
def snap_grid(v: float, geo: PageGeo, direction: str = "nearest") -> float:
    """Valor `v` llevado a la retícula horizontal (`nearest`, `floor` o `ceil`)."""
    g, o = geo.grid, geo.grid_origin
    q = (v - o) / g
    q = math.floor(q + 1e-9) if direction == "floor" else math.ceil(q - 1e-9) if direction == "ceil" else _rnd(q)
    return o + q * g


def _nearest(v: float, candidates: Sequence[float], tol: float) -> Optional[float]:
    best = min(candidates, key=lambda c: abs(c - v), default=None)
    return best if best is not None and abs(best - v) <= tol else None


def snap_rect(rect: Rect, geo: PageGeo, mode: str = "move", edges: Optional[Sequence[float]] = None,
              tol: float = SNAP_TOL, which: Optional[Sequence[str]] = None) -> Rect:
    """Ajusta un rectángulo recién soltado: bordes verticales a las columnas, horizontales a la retícula.

    `move`: el rectángulo se desplaza entero (conserva su tamaño) con el desvío más pequeño que pegue uno de sus bordes.
    `resize`: cada borde en `which` (por defecto los cuatro; 'l','t','r','b') se ajusta por separado.
    """
    edges = list(edges) if edges is not None else column_edges(geo)
    x0, y0, x1, y1 = [float(v) for v in rect]
    if mode == "move":
        dx = [c - v for v in (x0, x1) if (c := _nearest(v, edges, tol)) is not None]
        dxs = min(dx, key=abs) if dx else 0.0
        dy = [snap_grid(v, geo) - v for v in (y0, y1)]
        dys = min(dy, key=abs)
        return [x0 + dxs, y0 + dys, x1 + dxs, y1 + dys]
    which = set(which or ("l", "t", "r", "b"))
    if "l" in which:
        c = _nearest(x0, edges, tol)
        x0 = x0 if c is None else c
    if "r" in which:
        c = _nearest(x1, edges, tol)
        x1 = x1 if c is None else c
    if "t" in which:
        y0 = snap_grid(y0, geo)
    if "b" in which:
        y1 = snap_grid(y1, geo)
    if x1 - x0 < MIN_SIZE:
        x1 = x0 + MIN_SIZE
    if y1 - y0 < MIN_SIZE:
        y1 = y0 + MIN_SIZE
    return [x0, y0, x1, y1]


# --------------------------------------------------------------------------- #
# Propuesta de tamaño y posición de un aviso
# --------------------------------------------------------------------------- #
def outer_side(page_number: int) -> str:
    """Lado exterior de la página: derecha en las impares, izquierda en las pares."""
    return "right" if page_number % 2 == 1 else "left"


def propose_size(w_pt: float, h_pt: float, geo: PageGeo, cols: Optional[int] = None, n: int = COMMERCIAL_COLS) -> dict:
    """Tamaño con el que se coloca un aviso de `w_pt` x `h_pt` (su medida física).

    El ancho es el de las columnas comerciales más cercanas (`cols` lo fuerza); el alto es proporcional y se redondea a la
    retícula. `scale` es el factor aplicado al aviso y `note` explica la diferencia cuando pasa de ±5 %.
    """
    if w_pt <= 0 or h_pt <= 0:
        raise ValueError("El aviso no tiene tamaño")
    k = max(1, min(n, int(cols))) if cols else columns_for_width(w_pt, geo, n)
    width = span_width(k, geo, n)
    scale = width / w_pt
    height = max(geo.grid, _rnd(h_pt * scale / geo.grid) * geo.grid)
    max_h = geo.area[3] - geo.area[1]
    if height > max_h:  # nunca más alto que el área útil
        height = math.floor(max_h / geo.grid) * geo.grid
    note = None
    if abs(scale - 1) > SCALE_TOL:
        pct = _rnd(abs(1 - scale) * 100)
        note = f"el aviso se {'reduce' if scale < 1 else 'amplía'} un {pct} %"
    return {"cols": k, "width": width, "height": height, "scale": scale, "note": note}


def _hit(a: Rect, b: Rect, pad: float = 0.0) -> bool:
    return a[0] < b[2] + pad - EPS and a[2] > b[0] - pad + EPS and a[1] < b[3] + pad - EPS and a[3] > b[1] - pad + EPS


def find_slot(width: float, height: float, taken: Sequence[Rect], geo: PageGeo, side: str) -> Tuple[Rect, bool]:
    """Rectángulo del siguiente aviso: al pie del área útil y pegado al lado exterior; los siguientes se apilan hacia el interior
    en la misma franja y, si no caben, encima de ella. Devuelve (rect, cabe)."""
    ax0, ay0, ax1, ay1 = geo.area
    g = geo.gutter
    bottom = ay1
    for _ in range(40):
        top = bottom - height
        if top < ay0 - EPS:
            break
        x = ax1 - width if side == "right" else ax0
        for _ in range(len(taken) + 1):
            rect = [x, top, x + width, bottom]
            hit = next((t for t in taken if _hit(rect, list(t), g)), None)
            if hit is None:
                if rect[0] >= ax0 - EPS and rect[2] <= ax1 + EPS:
                    return rect, True
                break
            x = hit[0] - g - width if side == "right" else hit[2] + g
            if x < ax0 - EPS or x + width > ax1 + EPS:
                break
        # la franja está llena: se sube por encima del aviso más alto que choca
        blockers = [t for t in taken if t[1] < bottom - EPS and t[3] > top + EPS]
        if not blockers:
            break
        bottom = min(t[1] for t in blockers) - g
    x = ax1 - width if side == "right" else ax0
    return [x, ay1 - height, x + width, ay1], False


# --------------------------------------------------------------------------- #
# Acortar lo que tapa un aviso
# --------------------------------------------------------------------------- #
SHORTEN_KINDS = {"<text frame>", "<image>"}
REVIEW_KINDS = {"<group>"}


def shorten_overlaps(frames: Dict[str, dict], ad_rect: Rect, geo: PageGeo, leading: Optional[float] = None,
                     skip: Sequence[str] = ()) -> Tuple[Dict[str, Rect], List[dict]]:
    """Cada marco de texto o foto que se solapa con el aviso se acorta por abajo hasta el borde superior del aviso menos el
    medianil, en la retícula. Si queda con menos de MIN_LINES líneas (o se tapa entero) no se toca y sale en `reviews`.

    `frames`: {ref: {rect, kind, label}}. Devuelve ({ref: nuevo rect}, [{ref, label, reason}]).
    """
    lead = leading or geo.grid
    limit = ad_rect[1] - geo.gutter
    page = [0.0, 0.0, geo.width, geo.height]
    changes: Dict[str, Rect] = {}
    reviews: List[dict] = []
    for ref, f in frames.items():
        kind = f.get("kind")
        if ref in skip or f.get("ad") or (kind not in SHORTEN_KINDS and kind not in REVIEW_KINDS):
            continue
        r = f["rect"]
        if not _hit(r, page):
            continue  # en la mesa de trabajo, fuera de la página
        if min(r[2], ad_rect[2]) - max(r[0], ad_rect[0]) <= EPS:
            continue  # no comparte ancho con el aviso
        if r[3] <= limit + EPS or r[1] >= ad_rect[3] - EPS:
            continue  # ya está por encima del aviso (con su medianil) o por debajo de él
        label = f.get("label") or f"marco {ref}"
        if kind in REVIEW_KINDS:
            reviews.append({"ref": ref, "label": label, "reason": f"el aviso tapa {label}"})
            continue
        new_bottom = snap_grid(limit, geo, "floor")
        if new_bottom - r[1] < MIN_LINES * lead:
            reviews.append({"ref": ref, "label": label, "reason": f"el aviso tapa {label}"})
            continue
        if new_bottom < r[3] - EPS:
            changes[ref] = [r[0], r[1], r[2], new_bottom]
    return changes, reviews


# --------------------------------------------------------------------------- #
# Texto de los redactores que ya no cabe
# --------------------------------------------------------------------------- #
def lines_over(overset_chars: int, fitted_chars: int, fitted_lines: int) -> int:
    """Líneas que sobran: los caracteres desbordados entre los que caben por línea (media del texto que sí cabe)."""
    if overset_chars <= 0:
        return 0
    if fitted_chars <= 0 or fitted_lines <= 0:
        return 1
    return max(1, math.ceil(overset_chars / (fitted_chars / fitted_lines)))

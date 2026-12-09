/**
 * Modo maquetador: matemática del arrastre (lógica pura, sin DOM ni red).
 *
 * El servidor (`preview-service/layout_math.py`) decide dónde se coloca un aviso y qué marcos se acortan; aquí solo vive lo que
 * hace falta al arrastrar en pantalla: el ajuste de lo que se suelta a las columnas y a la retícula (los mismos casos que
 * `tests/fixtures/layout_snap_cases.json` prueban en Python), los tiradores, la conversión de puntos a porcentajes y el historial
 * de operaciones (deshacer/rehacer). Todo en puntos y con rectángulos [x0, y0, x1, y1] en coordenadas de página.
 */

export type Rect = [number, number, number, number];
export type Side = 'l' | 't' | 'r' | 'b';
export type Handle = 'move' | 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

/** Retícula horizontal (línea base): `grid` pt de paso desde `gridOrigin`. */
export interface GridGeo { grid: number; gridOrigin: number }

export const SNAP_TOL = 8;
export const MIN_SIZE = 12;

const rnd = (x: number) => Math.floor(x + 0.5); // mitad hacia arriba, igual que layout_math._rnd

/** `v` llevado a la retícula (`nearest`, `floor` o `ceil`). */
export const snapGrid = (v: number, geo: GridGeo, dir: 'nearest' | 'floor' | 'ceil' = 'nearest'): number => {
    const q = (v - geo.gridOrigin) / geo.grid;
    const n = dir === 'floor' ? Math.floor(q + 1e-9) : dir === 'ceil' ? Math.ceil(q - 1e-9) : rnd(q);
    return geo.gridOrigin + n * geo.grid;
};

/** El borde más cercano a `v` (hasta `tol` pt); null si ninguno. */
export const nearestEdge = (v: number, edges: readonly number[], tol = SNAP_TOL): number | null => {
    let best: number | null = null;
    for (const e of edges) if (best === null || Math.abs(e - v) < Math.abs(best - v)) best = e;
    return best !== null && Math.abs(best - v) <= tol ? best : null;
};

export interface SnapOptions {
    /** Bordes verticales a los que se pega (columnas comerciales y de diseño, márgenes). */
    edges: readonly number[];
    tol?: number;
    /** `resize`: qué bordes se ajustan (por defecto los cuatro). */
    which?: readonly Side[];
}

/**
 * Ajusta un rectángulo recién soltado: bordes verticales a las columnas y horizontales a la retícula.
 * `move` conserva el tamaño y usa el desvío más pequeño que pegue un borde; `resize` ajusta cada borde por separado.
 */
export const snapRect = (rect: Rect, geo: GridGeo, mode: 'move' | 'resize', opts: SnapOptions): Rect => {
    const tol = opts.tol ?? SNAP_TOL;
    let [x0, y0, x1, y1] = rect;
    if (mode === 'move') {
        let dx = 0, found = false;
        for (const v of [x0, x1]) {
            const c = nearestEdge(v, opts.edges, tol);
            if (c !== null && (!found || Math.abs(c - v) < Math.abs(dx))) { dx = c - v; found = true; }
        }
        const dys = [y0, y1].map(v => snapGrid(v, geo) - v);
        const dy = Math.abs(dys[1]) < Math.abs(dys[0]) ? dys[1] : dys[0];
        return [x0 + dx, y0 + dy, x1 + dx, y1 + dy];
    }
    const which = new Set<Side>(opts.which ?? ['l', 't', 'r', 'b']);
    if (which.has('l')) x0 = nearestEdge(x0, opts.edges, tol) ?? x0;
    if (which.has('r')) x1 = nearestEdge(x1, opts.edges, tol) ?? x1;
    if (which.has('t')) y0 = snapGrid(y0, geo);
    if (which.has('b')) y1 = snapGrid(y1, geo);
    if (x1 - x0 < MIN_SIZE) x1 = x0 + MIN_SIZE;
    if (y1 - y0 < MIN_SIZE) y1 = y0 + MIN_SIZE;
    return [x0, y0, x1, y1];
};

// --------------------------------------------------------------------------- //
// Arrastre
// --------------------------------------------------------------------------- //
/** Lados que mueve cada tirador (`move` los mueve todos como un desplazamiento). */
export const handleSides = (h: Handle): Side[] =>
    h === 'move' ? ['l', 't', 'r', 'b'] : ([...h] as string[]).map(c => ({ n: 't', s: 'b', e: 'r', w: 'l' } as Record<string, Side>)[c]);

/** Rectángulo en bruto (sin ajustar) tras arrastrar `dx`, `dy` pt desde `start` con el tirador `handle`. Nunca se invierte. */
export const dragRect = (start: Rect, handle: Handle, dx: number, dy: number): Rect => {
    if (handle === 'move') return [start[0] + dx, start[1] + dy, start[2] + dx, start[3] + dy];
    let [x0, y0, x1, y1] = start;
    const s = handleSides(handle);
    if (s.includes('l')) x0 = Math.min(x0 + dx, x1 - MIN_SIZE);
    if (s.includes('r')) x1 = Math.max(x1 + dx, x0 + MIN_SIZE);
    if (s.includes('t')) y0 = Math.min(y0 + dy, y1 - MIN_SIZE);
    if (s.includes('b')) y1 = Math.max(y1 + dy, y0 + MIN_SIZE);
    return [x0, y0, x1, y1];
};

export interface DragResult { rect: Rect; snap: boolean; which?: Side[] }

/** Resultado de un arrastre: ajustado a columnas y retícula, o tal cual con Alt (`alt`). */
export const dragResult = (start: Rect, handle: Handle, dx: number, dy: number, geo: GridGeo, edges: readonly number[], alt = false): DragResult => {
    const raw = dragRect(start, handle, dx, dy);
    if (alt) return { rect: raw, snap: false };
    if (handle === 'move') return { rect: snapRect(raw, geo, 'move', { edges }), snap: true };
    const which = handleSides(handle);
    return { rect: snapRect(raw, geo, 'resize', { edges, which }), snap: true, which };
};

// --------------------------------------------------------------------------- //
// Puntos -> pantalla
// --------------------------------------------------------------------------- //
/** Posición y tamaño en % del lienzo (para `position: absolute` independiente del zoom). */
export const rectToPercent = (r: Rect, page: { width: number; height: number }) => ({
    left: `${(r[0] / page.width) * 100}%`, top: `${(r[1] / page.height) * 100}%`,
    width: `${((r[2] - r[0]) / page.width) * 100}%`, height: `${((r[3] - r[1]) / page.height) * 100}%`,
});

/** Puntos de página que equivalen a `px` píxeles de pantalla cuando el lienzo mide `canvasPx` de ancho. */
export const pxToPt = (px: number, canvasPx: number, pageWidthPt: number): number => (px * pageWidthPt) / Math.max(1, canvasPx);

// --------------------------------------------------------------------------- //
// Operaciones e historial (deshacer / rehacer)
// --------------------------------------------------------------------------- //
export type LayoutOp =
    | { op: 'placeAd'; file: string; cols?: number }
    | { op: 'move' | 'resize'; ref: string; rect: Rect; snap?: boolean; which?: Side[] }
    | { op: 'removeAd'; ref: string }
    | { op: 'autoArrange' };

/** Lo hecho en la sesión (la lista completa que se manda al servidor) y lo deshecho (para rehacer). */
export interface OpHistory { ops: LayoutOp[]; undone: LayoutOp[] }
export const emptyHistory = (): OpHistory => ({ ops: [], undone: [] });
export const pushOp = (h: OpHistory, op: LayoutOp): OpHistory => ({ ops: [...h.ops, op], undone: [] });
export const canUndo = (h: OpHistory): boolean => h.ops.length > 0;
export const canRedo = (h: OpHistory): boolean => h.undone.length > 0;
export const undoOp = (h: OpHistory): OpHistory => (h.ops.length ? { ops: h.ops.slice(0, -1), undone: [...h.undone, h.ops[h.ops.length - 1]] } : h);
export const redoOp = (h: OpHistory): OpHistory => (h.undone.length ? { ops: [...h.ops, h.undone[h.undone.length - 1]], undone: h.undone.slice(0, -1) } : h);

/**
 * Varios `move`/`resize` seguidos sobre el mismo marco (un arrastre con retoques) valen como uno solo al deshacer:
 * el último sustituye al anterior si no hay otra operación entre medias.
 */
export const pushMerged = (h: OpHistory, op: LayoutOp): OpHistory => {
    const last = h.ops[h.ops.length - 1];
    if (last && (op.op === 'move' || op.op === 'resize') && (last.op === 'move' || last.op === 'resize') && last.ref === op.ref && last.op === op.op) {
        return { ops: [...h.ops.slice(0, -1), op], undone: [] };
    }
    return pushOp(h, op);
};

/** "Revisar: el aviso tapa TEXTO2" para cada marco que el aviso tapa y no se pudo acortar. */
export const reviewLabel = (r: { reason: string }): string => `Revisar: ${r.reason}`;

/** "TEXTO1: sobran 4 líneas" (una línea: "sobra 1 línea"). */
export const oversetLabel = (o: { label: string; lines: number }): string => `${o.label}: ${o.lines === 1 ? 'sobra 1 línea' : `sobran ${o.lines} líneas`}`;

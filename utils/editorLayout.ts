/**
 * Lógica pura de la disposición de "Escribir en la página": qué marcos van a la galera (cuerpo) o se editan en la
 * página con zoom (cortos), la división de la galera, el zoom al marco y la posición de la barra flotante.
 */
import { normalizeTag } from './tagUtils';
import { isLeyendaLabel } from './pageEditor';

export type FrameMode = 'body' | 'short';

/**
 * Los marcos de cuerpo (notas multicolumna o enlazadas: su historia es de cuerpo según `isBodyStory`) se editan en la
 * galera; todo lo demás (títulos, antetítulos, sumarios, leyendas, créditos, fechas...) en la propia página con zoom.
 * `bodyLabels`: etiquetas normalizadas de las historias de cuerpo.
 */
export const frameMode = (label: string, bodyLabels: Set<string>): FrameMode =>
    !isLeyendaLabel(label) && bodyLabels.has(normalizeTag(label)) ? 'body' : 'short';

// --------------------------------------------------------------------------- //
// Galera: división arrastrable
// --------------------------------------------------------------------------- //

export const GALLEY_MIN_TEXT_PX = 320;
export const GALLEY_MIN_PAGE_PX = 300;
export const GALLEY_STEP = 0.03;

/** Limita la proporción del texto para que ningún lado quede por debajo de su mínimo (si no caben ambos, reparte a partes iguales). */
export const clampSplit = (ratio: number, totalPx: number, minText = GALLEY_MIN_TEXT_PX, minPage = GALLEY_MIN_PAGE_PX): number => {
    if (!(totalPx > 0) || !Number.isFinite(ratio)) return 0.4;
    if (minText + minPage >= totalPx) return minText / (minText + minPage);
    return Math.min(1 - minPage / totalPx, Math.max(minText / totalPx, ratio));
};

// --------------------------------------------------------------------------- //
// Zoom al marco (marcos cortos)
// --------------------------------------------------------------------------- //

/** Tamaño de letra efectivo buscado dentro del marco al hacer zoom. */
export const ZOOM_TARGET_FONT_PX = 16;
/** El textarea del marco usa `escala * FONT_PER_SCALE` px (escala = px del lienzo / pt de la página), entre 11 y 18. */
export const FONT_PER_SCALE = 9;
export const MIN_FONT_PX = 11;
export const MAX_FONT_PX = 18;
export const MAX_FRAME_ZOOM = 6;

export const fontPxForScale = (scale: number): number => Math.min(MAX_FONT_PX, Math.max(MIN_FONT_PX, scale * FONT_PER_SCALE));

export interface ZoomInput {
    /** Tamaño del marco en pt de la página. */
    frameW: number; frameH: number; pageW: number;
    /** Ancho interior del área de scroll (sin relleno) y alto visible, en px. */
    innerW: number; viewportW: number; viewportH: number;
    currentZoom: number;
}

/**
 * Zoom (factor sobre el ancho del área; ver `width: zoom*100%` del lienzo) con el que el marco se ve grande y legible:
 * el pedido para que la letra mida ~16 px, sin pasar de lo que cabe en pantalla (si el marco es grande ya se ve bien,
 * no se aleja) y sin alejar nunca respecto del zoom actual.
 */
export const zoomForFrame = (i: ZoomInput, maxZoom = MAX_FRAME_ZOOM): number => {
    const base = Math.min(i.innerW, i.pageW * 2); // px del lienzo con zoom = 1
    if (!(base > 0) || !(i.frameW > 0) || !(i.frameH > 0)) return i.currentZoom;
    const toZoom = (scale: number) => (scale * i.pageW) / base;
    const wantScale = ZOOM_TARGET_FONT_PX / FONT_PER_SCALE;
    const fitScale = Math.min(Math.max(1, i.viewportW - 48) / i.frameW, Math.max(1, i.viewportH - 120) / i.frameH);
    const z = toZoom(Math.min(wantScale, fitScale));
    return Math.min(maxZoom, Math.max(1, i.currentZoom, +z.toFixed(2)));
};

/** Scroll (px) que deja el centro del marco en el centro del área visible; el marco se da en px dentro del contenido scrolleable. */
export const scrollToCenter = (frame: { x: number; y: number; w: number; h: number }, viewportW: number, viewportH: number, contentW: number, contentH: number): { left: number; top: number } => ({
    left: Math.round(Math.max(0, Math.min(contentW - viewportW, frame.x + frame.w / 2 - viewportW / 2))),
    top: Math.round(Math.max(0, Math.min(contentH - viewportH, frame.y + frame.h / 2 - viewportH / 2))),
});

// --------------------------------------------------------------------------- //
// Barra flotante anclada al marco
// --------------------------------------------------------------------------- //

export interface Rect { x: number; y: number; w: number; h: number }
export interface BarPlacement { left: number; top: number; side: 'above' | 'below'; visible: boolean }

/**
 * Posición de la barra respecto del marco (todo en px del mismo contenedor `bounds`): arriba si cabe, si no abajo, sin tapar
 * el marco; si no cabe en ninguno se pega al borde del contenedor (sobre el marco). Alineada a su izquierda y sin salirse
 * por los lados. `visible` es false si el marco está fuera del contenedor.
 */
export const placeFloatingBar = (frame: Rect, bar: { w: number; h: number }, bounds: { w: number; h: number }, gap = 6): BarPlacement => {
    const visible = frame.x < bounds.w && frame.x + frame.w > 0 && frame.y < bounds.h && frame.y + frame.h > 0;
    const maxLeft = Math.max(0, bounds.w - bar.w - 4);
    const left = Math.round(Math.min(maxLeft, Math.max(4, frame.x)));
    const aboveTop = frame.y - bar.h - gap;
    const belowTop = frame.y + frame.h + gap;
    if (aboveTop >= 2) return { left, top: Math.round(aboveTop), side: 'above', visible };
    if (belowTop + bar.h <= bounds.h - 2) return { left, top: Math.round(belowTop), side: 'below', visible };
    // No cabe fuera del marco: el lado con más espacio, pegado al borde
    const spaceAbove = frame.y, spaceBelow = bounds.h - (frame.y + frame.h);
    return spaceAbove >= spaceBelow
        ? { left, top: 2, side: 'above', visible }
        : { left, top: Math.max(2, Math.round(bounds.h - bar.h - 2)), side: 'below', visible };
};

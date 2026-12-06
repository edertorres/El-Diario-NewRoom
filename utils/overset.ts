/**
 * Texto desbordado: traslada el punto de corte que mide DesignCraft (índice en CARACTERES del texto compuesto del
 * marco) al texto que escribe el redactor, para resaltar desde ahí lo que no cabe.
 *
 * El texto compuesto difiere del escrito: la inyección quita `**`, `=`/`\` iniciales y `@@`, puede cambiar el último
 * espacio por NBSP, y la plantilla aporta caracteres fijos (viñetas, marcadores de objetos anclados). No se replican
 * esas reglas: se alinea el texto compuesto con el texto visible del redactor (visibleTextMap, que ya aplica el
 * marcado) ignorando espacios en blanco (NBSP, U+2028, saltos) y mayúsculas. Si no se puede alinear con seguridad
 * devuelve null y la UI se limita al contador.
 */
import type { FrameAnalysis } from '../types';
import { visibleTextMap } from './textMarkup';

const LOOKAHEAD = 4;
const MAX_SKIP = 6;
const MIN_MATCH_RATIO = 0.9;
/** Caracteres del texto del redactor que pueden quedar sin pareja siempre (p. ej. `@@` y los que lo rodean). */
const MIN_UNMATCHED = 8;

const isWs = (c: string) => /\s/u.test(c);

/**
 * Índice (unidades UTF-16) en `source` del primer carácter que no cabe, o null si no se puede mapear.
 * `cutChars`: índice en caracteres (puntos de código) del texto compuesto donde deja de caber.
 */
export const mapOversetIndex = (source: string, leyenda: boolean, composed: string, cutChars: number): number | null => {
    if (!source || !composed || !(cutChars >= 0)) return null;
    const vm = visibleTextMap(source, leyenda);
    const V: string[] = [];
    const vSrc: number[] = [];
    for (let i = 0; i < vm.text.length;) {
        const cp = vm.text.codePointAt(i)!;
        const ch = String.fromCodePoint(cp);
        if (!isWs(ch)) { V.push(ch.toLowerCase()); vSrc.push(vm.map[i]); }
        i += ch.length;
    }
    const C: string[] = [];
    const cIdx: number[] = []; // índice en puntos de código del texto compuesto
    let k = 0;
    for (const ch of composed) { if (!isWs(ch)) { C.push(ch.toLowerCase()); cIdx.push(k); } k++; }
    const n = C.length, m = V.length;
    if (!n || !m) return null;

    const same = (i: number, j: number) => {
        const L = Math.min(LOOKAHEAD, n - i, m - j);
        for (let t = 0; t < L; t++) if (C[i + t] !== V[j + t]) return false;
        return L > 0;
    };
    const match = new Int32Array(n).fill(-1);
    let matched = 0, i = 0, j = 0, inSync = false;
    while (i < n && j < m) {
        // en sincronía basta con que coincida el carácter; tras un desajuste se exige que coincidan los siguientes
        if (C[i] === V[j] && (inSync || same(i, j))) { match[i++] = j++; matched++; inSync = true; continue; }
        inSync = false;
        let found = false;
        for (let d = 1; d <= MAX_SKIP * 2 && !found; d++) {
            for (let a = 0; a <= d && !found; a++) {
                const b = d - a;
                if (a > MAX_SKIP || b > MAX_SKIP || i + a >= n || j + b >= m) continue;
                if (C[i + a] === V[j + b] && same(i + a, j + b)) { i += a; j += b; found = true; inSync = true; }
            }
        }
        if (!found) { i++; j++; } // sustitución puntual (comillas tipográficas, etc.)
    }
    if (m - matched > Math.max(MIN_UNMATCHED, m * (1 - MIN_MATCH_RATIO)) || n - matched > n * 0.15 + 10) return null;
    const first = cIdx.findIndex(c => c >= cutChars);
    if (first < 0) return null;
    for (let q = first; q < n; q++) if (match[q] >= 0) return vSrc[match[q]];
    return null;
};

/**
 * Traslada un índice de `from` (texto del último render) a `to` (texto actual) con el prefijo y el sufijo comunes.
 * Dentro de la zona editada el resultado es una aproximación (se ajusta a la zona).
 */
export const shiftIndex = (from: string, to: string, idx: number): number => {
    if (from === to) return idx;
    const max = Math.min(from.length, to.length);
    let p = 0;
    while (p < max && from[p] === to[p]) p++;
    let s = 0;
    while (s < max - p && from[from.length - 1 - s] === to[to.length - 1 - s]) s++;
    if (idx <= p) return idx;
    if (idx >= from.length - s) return Math.max(0, idx + (to.length - from.length));
    return Math.min(to.length - s, idx);
};

export interface OversetView {
    chars: number;
    words: number;
    /** Índice en el texto actual donde empieza lo que no cabe; null si no se pudo mapear (solo contador). */
    from: number | null;
    /** El texto cambió desde el último render: el resaltado es aproximado. */
    approx: boolean;
}

const cache = new Map<string, { source: string; composed: string; cut: number; leyenda: boolean; idx: number | null }>();

/** Desbordado del marco respecto al texto actual (`text`) y al usado en el último render (`rendered`); null si cabe. */
export const oversetView = (
    f: Pick<FrameAnalysis, 'label' | 'oversetChars' | 'oversetWords' | 'oversetAt' | 'composedText'>,
    text: string,
    rendered: string | undefined,
    leyenda: boolean,
): OversetView | null => {
    if (!(f.oversetChars > 0)) return null;
    const base = { chars: f.oversetChars, words: f.oversetWords ?? 0 };
    if (rendered == null || f.oversetAt == null || !f.composedText) return { ...base, from: null, approx: false };
    let hit = cache.get(f.label);
    if (!hit || hit.source !== rendered || hit.composed !== f.composedText || hit.cut !== f.oversetAt || hit.leyenda !== leyenda) {
        hit = { source: rendered, composed: f.composedText, cut: f.oversetAt, leyenda, idx: mapOversetIndex(rendered, leyenda, f.composedText, f.oversetAt) };
        cache.set(f.label, hit);
    }
    if (hit.idx == null) return { ...base, from: null, approx: false };
    const approx = rendered.trim() !== (text ?? '').trim();
    return { ...base, from: Math.min(text.length, shiftIndex(rendered, text, hit.idx)), approx };
};

/** Tooltip del marcador "+" de texto desbordado. */
export const oversetTitle = (v: Pick<OversetView, 'chars' | 'words' | 'approx'>): string =>
    `Texto desbordado: ${v.chars.toLocaleString('es-CO')} caracteres${v.words ? ` / ~${v.words.toLocaleString('es-CO')} palabras` : ''}${v.approx ? ' (aproximado: el texto cambió desde el último render)' : ''}`;

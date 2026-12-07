/**
 * Sintaxis de marcado del texto de los marcos (una sola implementación para la vista, el conteo y la exportación IDML).
 *
 *   **texto**        NEGRITA (en cualquier marco, varias veces por párrafo). Los `**` se emparejan de izquierda a
 *                    derecha (1.º con 2.º, 3.º con 4.º...); los espacios pegados a los `**` se mueven fuera de la
 *                    negrita. Un `**` sin pareja se deja como texto y el editor lo resalta como advertencia.
 *   =Titular         INTERTÍTULO explícito: línea que empieza por "=". El "=" no se imprime ni se cuenta.
 *   \Frase corta.    "NO es intertítulo": el "\" inicial no se imprime y anula la regla automática (y el "=").
 *   (automático)     La regla sale SOLO del estilo GREP del estilo de párrafo de cuerpo de la historia (p. ej.
 *                    `^.{1,40}$` -> estilo de carácter X; ver detectIntertitleRule). Toda línea que cumple la expresión
 *                    es intertítulo. Sin GREP de ese tipo no hay intertítulos automáticos (solo los "=").
 *   @@               (solo LEYENDA) separa el crédito de la foto; no cambia.
 *
 * El intertítulo se inyecta con el estilo de PÁRRAFO que se llame igual que el estilo de carácter del GREP; si no
 * existe, la línea queda en el párrafo de cuerpo y el GREP la formatea solo (lo decide el motor IDML).
 * En LEYENDA no hay "=", "\" ni intertítulos: solo negrita y "@@".
 */

import { findTableBlocks, tableVisibleLines, type TableBlock } from './tables';

/** Salto de línea forzado (U+2028); ver pageEditor.LINE_SEP. */
const LS = '\u2028';
/** Espacio de no separación. */
export const NBSP = '\u00A0';

export const INTERTITLE_PREFIX = '=';
export const ESCAPE_PREFIX = '\\';

// --------------------------------------------------------------------------- //
// Negrita
// --------------------------------------------------------------------------- //
export interface Run {
    text: string;
    bold: boolean;
    /** El tramo se escribe con `NoBreak="true"` (IDML): DesignCraft/InDesign no lo parten con guion (ver `protectLastWord`). */
    noBreak?: boolean;
}

interface BoldScan {
    /** Parejas de `**` (posición del abridor y del cierre) con contenido no vacío. */
    pairs: Array<{ open: number; close: number }>;
    /** Posiciones de `**` sin pareja (el último si hay un número impar) o de una pareja vacía/solo espacios. */
    unpaired: number[];
}

/** Empareja los `**` de la línea de izquierda a derecha. */
const scanBold = (line: string): BoldScan => {
    const marks: number[] = [];
    for (let i = line.indexOf('**'); i >= 0; i = line.indexOf('**', i + 2)) marks.push(i);
    const pairs: BoldScan['pairs'] = [];
    const unpaired: number[] = [];
    for (let k = 0; k < marks.length; k += 2) {
        if (k + 1 >= marks.length) { unpaired.push(marks[k]); break; }
        const open = marks[k], close = marks[k + 1];
        if (line.slice(open + 2, close).trim()) pairs.push({ open, close });
        // pareja vacía (`****`, `** **`): se deja como texto, sin advertencia (p. ej. el `****` que inserta el botón)
    }
    return { pairs, unpaired };
};

/** Posiciones (índice en la línea) de los `**` sin pareja, para resaltarlos como advertencia. */
export const findUnpairedBold = (line: string): number[] => scanBold(line).unpaired;

/** `**` sin pareja de un texto de varias líneas: [{ lineIndex, offset }] (offset dentro de la línea). */
export const unpairedBoldInText = (text: string): Array<{ lineIndex: number; offset: number; line: string }> => {
    const out: Array<{ lineIndex: number; offset: number; line: string }> = [];
    (text ?? '').split(/\r?\n/).forEach((line, lineIndex) => {
        for (const offset of findUnpairedBold(line)) out.push({ lineIndex, offset, line });
    });
    return out;
};

const pushRun = (runs: Run[], text: string, bold: boolean) => {
    if (!text) return;
    const last = runs[runs.length - 1];
    if (last && last.bold === bold) last.text += text; else runs.push({ text, bold });
};

/** Tramos de una línea: el texto entre `**` va en negrita (sin espacios en los bordes) y los marcadores desaparecen. */
export const splitBold = (line: string): Run[] => {
    const { pairs } = scanBold(line);
    const runs: Run[] = [];
    let last = 0;
    for (const { open, close } of pairs) {
        pushRun(runs, line.slice(last, open), false);
        const inner = line.slice(open + 2, close);
        const lead = inner.length - inner.trimStart().length;
        const body = inner.trim();
        pushRun(runs, inner.slice(0, lead), false);
        pushRun(runs, body, true);
        pushRun(runs, inner.slice(lead + body.length), false);
        last = close + 2;
    }
    pushRun(runs, line.slice(last), false);
    return runs.length ? runs : [{ text: line, bold: false }];
};

const plain = (runs: Run[]): string => runs.map(r => r.text).join('');

// --------------------------------------------------------------------------- //
// Regla de intertítulos automáticos (según el GREP del estilo de cuerpo de la plantilla)
// --------------------------------------------------------------------------- //
/** Último segmento del `Self` de un estilo ("CharacterStyle/INTERTITULO" -> "INTERTITULO"). */
export const styleLastName = (s: string): string => {
    let d = s;
    try { d = decodeURIComponent(s); } catch { /* se deja tal cual */ }
    return (d.split(/[:/]/).pop() ?? '').trim();
};

const norm = (s: string | null | undefined): string =>
    (s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toUpperCase();

export interface StyleRecord {
    type?: string;
    name?: string;
    self?: string;
    grep?: Array<{ charStyle: string; expr: string }>;
}

export interface IntertitleRule {
    /** Expresión GREP del estilo de párrafo de cuerpo (la que decide qué líneas son intertítulo). */
    expr: string;
    /** Nombre del estilo de carácter que aplica el GREP (y del estilo de párrafo al que pasan las líneas). */
    charStyle: string;
    /** Longitud máxima si la expresión es del tipo `^.{a,N}$` (solo informativo para el panel); null si no. */
    max: number | null;
}

/**
 * Regla de intertítulos de una historia: sale SOLO del estilo GREP del estilo de párrafo de cuerpo (`bodyStyle`, el
 * `Self` del estilo dominante en la historia). Se toma el primer GREP que abarca la línea entera (`^...$`) y es una
 * expresión válida; si no hay, null (no hay intertítulos automáticos).
 */
export const detectIntertitleRule = (styles: Record<string, StyleRecord>, bodyStyle: string | null | undefined): IntertitleRule | null => {
    if (!bodyStyle) return null;
    const all = Object.values(styles ?? {});
    const key = norm(styleLastName(bodyStyle));
    const body = styles?.[bodyStyle]
        ?? all.find(s => s?.type === 'paragraph' && (s.self === bodyStyle || norm(styleLastName(s.self ?? '')) === key || norm(s.name) === key));
    for (const g of body?.grep ?? []) {
        const expr = (g.expr ?? '').trim();
        if (!/^\^/.test(expr) || !/(^|[^\\])\$$/.test(expr)) continue;
        if (!compileIntertitleExpr(expr)) continue;
        const m = /^\^\.\{\s*\d*\s*,\s*(\d+)\s*\}\$$/.exec(expr);
        const max = m ? parseInt(m[1], 10) : NaN;
        return { expr, charStyle: styleLastName(g.charStyle), max: Number.isFinite(max) && max > 0 ? max : null };
    }
    return null;
};

const exprCache = new Map<string, RegExp | null>();
/** Expresión GREP -> RegExp de JavaScript (sin banderas globales); null si no se puede interpretar. */
export const compileIntertitleExpr = (expr: string): RegExp | null => {
    if (exprCache.has(expr)) return exprCache.get(expr)!;
    let re: RegExp | null = null;
    for (const flags of ['u', '']) {
        try { re = new RegExp(expr, flags); break; } catch { re = null; }
    }
    exprCache.set(expr, re);
    return re;
};

/** ¿La línea (texto visible, sin marcadores) cumple el GREP de la plantilla? */
export const matchesIntertitleRule = (visible: string, rule: IntertitleRule | null | undefined): boolean => {
    if (!rule) return false;
    const t = visible.trim();
    if (!t) return false;
    return !!compileIntertitleExpr(rule.expr)?.test(t);
};

// --------------------------------------------------------------------------- //
// Análisis del texto
// --------------------------------------------------------------------------- //
export type LineKind = 'body' | 'intertitle' | 'table';

export interface MarkupLine {
    kind: LineKind;
    /** Índice de la línea en `text.split(/\r?\n/)` (para alternar prefijos). */
    lineIndex: number;
    /** Texto visible (sin marcadores). */
    text: string;
    /** Tramos con negrita (solo en cuerpo; un intertítulo es un único tramo normal). */
    runs: Run[];
    /** `explicit` = "="; `auto` = cumple el GREP de la plantilla; `body` = cuerpo. */
    source: 'body' | 'explicit' | 'auto';
    escaped: boolean;
    /** Solo `kind: 'table'`: el bloque `[tabla]…[/tabla]` (las líneas del bloque no generan más líneas). `text` es '' y `runs` vacío. */
    table?: TableBlock;
}

export interface MarkupOptions {
    /** Marco de leyenda: solo negrita y "@@" (sin "=", "\" ni intertítulos). */
    leyenda?: boolean;
    /** Regla de intertítulos automáticos de la plantilla (null/undefined = sin regla). */
    rule?: IntertitleRule | null;
}

/** Párrafos del texto ya interpretados (se descartan las líneas vacías). */
export const parseMarkup = (text: string, opts: MarkupOptions = {}): MarkupLine[] => {
    const lines = (text ?? '').split(/\r?\n/);
    const out: MarkupLine[] = [];
    const blocks = new Map<number, TableBlock>();
    if (!opts.leyenda) for (const b of findTableBlocks(text ?? '')) blocks.set(b.first, b);
    let skipTo = -1;
    lines.forEach((raw, idx) => {
        if (idx <= skipTo) return;
        const block = blocks.get(idx);
        if (block) {
            skipTo = block.last;
            out.push({ kind: 'table', lineIndex: idx, text: '', runs: [], source: 'body', escaped: false, table: block });
            return;
        }
        const line = raw.trim();
        if (!line) return;
        if (opts.leyenda) {
            const runs = splitBold(line);
            out.push({ kind: 'body', lineIndex: idx, text: plain(runs), runs, source: 'body', escaped: false });
            return;
        }
        if (line.startsWith(ESCAPE_PREFIX)) {
            const rest = line.slice(1).trim();
            if (!rest) return;
            const runs = splitBold(rest);
            out.push({ kind: 'body', lineIndex: idx, text: plain(runs), runs, source: 'body', escaped: true });
            return;
        }
        if (line.startsWith(INTERTITLE_PREFIX)) {
            const rest = plain(splitBold(line.slice(1).trim())).trim();
            if (!rest) return;
            out.push({ kind: 'intertitle', lineIndex: idx, text: rest, runs: [{ text: rest, bold: false }], source: 'explicit', escaped: false });
            return;
        }
        const runs = splitBold(line);
        const visible = plain(runs);
        if (matchesIntertitleRule(visible, opts.rule)) {
            out.push({ kind: 'intertitle', lineIndex: idx, text: visible.trim(), runs: [{ text: visible.trim(), bold: false }], source: 'auto', escaped: false });
            return;
        }
        out.push({ kind: 'body', lineIndex: idx, text: visible, runs, source: 'body', escaped: false });
    });
    return out;
};

/** Intertítulos detectados automáticamente (para listarlos en el panel con la opción de desmarcar). */
export const detectAutoIntertitles = (text: string, rule: IntertitleRule | null | undefined): MarkupLine[] =>
    rule ? parseMarkup(text, { rule }).filter(l => l.source === 'auto') : [];

/** Texto visible con, para cada carácter (unidad UTF-16), su posición en el texto original del redactor. */
export interface VisibleMap {
    text: string;
    /** `map[i]` = índice en el texto original del carácter visible `i` (los saltos "\n" apuntan al salto original). */
    map: number[];
}

/** Trozo del original: `s` es `src.slice(from, from + s.length)` (cada carácter conserva su posición). */
const emitBold = (src: string, from: number, to: number, out: { chars: string[]; map: number[] }) => {
    // Mismos `**` que splitBold (parejas con contenido); quitar sus marcadores deja el texto visible tal cual.
    const piece = src.slice(from, to);
    const drop = new Set<number>();
    for (const { open, close } of scanBold(piece).pairs) { drop.add(open); drop.add(open + 1); drop.add(close); drop.add(close + 1); }
    for (let i = 0; i < piece.length; i++) if (!drop.has(i)) { out.chars.push(piece[i]); out.map.push(from + i); }
};

/**
 * Texto tal como queda en el marco (sin marcadores: negrita, "=", "\"; líneas vacías conservadas) y el mapa de
 * cada carácter visible a su posición en el texto del redactor. Es la única implementación de estas reglas:
 * `visibleText` sale de aquí. Sirve para contar caracteres/palabras y para trasladar un punto de corte del texto
 * compuesto al texto original; no depende de la regla automática (el intertítulo automático no cambia el texto).
 * En leyenda no se tocan "=" ni "\".
 */
export const visibleTextMap = (text: string, leyenda = false): VisibleMap => {
    const src = text ?? '';
    const out = { chars: [] as string[], map: [] as number[] };
    const re = /\r?\n/g;
    let from = 0;
    let first = true;
    const lineSpans: Array<[number, number]> = []; // [inicio, fin] de cada línea (sin el salto)
    for (let m = re.exec(src); m; m = re.exec(src)) { lineSpans.push([from, m.index]); from = m.index + m[0].length; }
    lineSpans.push([from, src.length]);
    // bloques de tabla: en el texto compuesto son el marcador U+E009 (tabla real) o líneas con tabuladores, más título y notas
    const blocks = new Map<number, TableBlock>();
    if (!leyenda) for (const b of findTableBlocks(src)) blocks.set(b.first, b);
    let skipTo = -1;
    for (let k = 0; k < lineSpans.length; k++) {
        if (k <= skipTo) continue;
        const [a, b] = lineSpans[k];
        if (!first) { out.chars.push('\n'); out.map.push(Math.max(0, a - 1)); }
        first = false;
        const block = blocks.get(k);
        if (block) {
            skipTo = block.last;
            tableVisibleLines(block).forEach((vl, i) => {
                if (i) { out.chars.push('\n'); out.map.push(lineSpans[vl.srcLine]?.[0] ?? a); }
                const at = lineSpans[vl.srcLine]?.[0] ?? a;
                for (const ch of vl.text) { out.chars.push(ch); out.map.push(at); }
            });
            continue;
        }
        const raw = src.slice(a, b);
        const line = raw.trim();
        if (!line) { for (let i = 0; i < raw.length; i++) { out.chars.push(raw[i]); out.map.push(a + i); } continue; }
        const lead = raw.length - raw.trimStart().length;
        if (leyenda) { emitBold(src, a, b, out); continue; }
        if (line.startsWith(ESCAPE_PREFIX) || line.startsWith(INTERTITLE_PREFIX)) {
            const restRaw = line.slice(1);
            const restLead = restRaw.length - restRaw.trimStart().length;
            const rs = a + lead + 1 + restLead;
            const re2 = rs + restRaw.trim().length;
            if (line.startsWith(INTERTITLE_PREFIX)) {
                const tmp = { chars: [] as string[], map: [] as number[] };
                emitBold(src, rs, re2, tmp);
                let s0 = 0, e0 = tmp.chars.length; // el intertítulo se recorta tras quitar los marcadores
                while (s0 < e0 && /\s/.test(tmp.chars[s0])) s0++;
                while (e0 > s0 && /\s/.test(tmp.chars[e0 - 1])) e0--;
                out.chars.push(...tmp.chars.slice(s0, e0)); out.map.push(...tmp.map.slice(s0, e0));
            } else emitBold(src, rs, re2, out);
            continue;
        }
        emitBold(src, a, b, out);
    }
    return { text: out.chars.join(''), map: out.map };
};

/** Texto tal como queda en el marco (ver visibleTextMap). */
export const visibleText = (text: string, leyenda = false): string => visibleTextMap(text, leyenda).text;

// --------------------------------------------------------------------------- //
// Evitar líneas cortas (runts)
// --------------------------------------------------------------------------- //
export const RUNT_MAX_LAST_WORD = 7;
export const RUNT_MAX_COMBINED = 18;
export const RUNT_MIN_WORDS = 4;

/** Marcos que no son de cuerpo (títulos, leyendas, créditos...): no se les aplica el espacio de no separación. */
const NON_BODY_LABEL = /^(TITULO|ANTETITULO|ANTE|SUBTITULO|LEYENDA|CREDITO|CHIMENEA|FOLIO|FECHA|SUMARIO|PIE|BALA|SOBRANTES|TITULAR)/;
const NON_BODY_STYLE = /^(TITULO|ANTETITULO|CHIMENEA|FOLIO|FECHA|SUMARIO|PIE DE FOTO|CREDITO|INTERTITULO|BALA|TITULAR)/;

export const isRuntBodyStory = (label: string | null | undefined, paragraphStyle: string | null | undefined): boolean => {
    const l = norm(label);
    if (NON_BODY_LABEL.test(l)) return false;
    if (paragraphStyle && NON_BODY_STYLE.test(norm(styleLastName(paragraphStyle)))) return false;
    return true;
};

export interface RuntOptions { maxLast?: number; maxCombined?: number; minWords?: number }

/**
 * Une las dos últimas palabras del párrafo con un espacio de no separación (U+00A0) para que la última línea no
 * quede con una sola palabra corta. Condiciones: más de `minWords - 1` palabras, última palabra ≤ `maxLast`
 * caracteres, penúltima + última ≤ `maxCombined`, separadas por un único espacio, y sin salto forzado (U+2028) en el
 * párrafo. Devuelve los mismos tramos con el espacio sustituido (la negrita se conserva).
 */
export const avoidRunt = (runs: Run[], o: RuntOptions = {}): Run[] => {
    const maxLast = o.maxLast ?? RUNT_MAX_LAST_WORD;
    const maxCombined = o.maxCombined ?? RUNT_MAX_COMBINED;
    const minWords = o.minWords ?? RUNT_MIN_WORDS;
    const full = plain(runs);
    if (full.includes(LS)) return runs;
    const trimmedEnd = full.replace(/\s+$/, '');
    const words = trimmedEnd.split(/\s+/).filter(Boolean);
    if (words.length < minWords) return runs;
    const last = words[words.length - 1];
    const prev = words[words.length - 2];
    const count = (s: string) => { let n = 0; for (const _ of s) n++; return n; };
    if (count(last) > maxLast || count(prev) + 1 + count(last) > maxCombined) return runs;
    const sepAt = trimmedEnd.length - last.length - 1;
    if (trimmedEnd[sepAt] !== ' ' || /\s/.test(trimmedEnd[sepAt - 1] ?? 'x')) return runs;
    // sustituir el carácter en el tramo que lo contiene
    let acc = 0;
    return runs.map(r => {
        const start = acc; acc += r.text.length;
        if (sepAt < start || sepAt >= acc) return r;
        const i = sepAt - start;
        return { ...r, text: r.text.slice(0, i) + NBSP + r.text.slice(i + 1) };
    });
};

/** Palabras de al menos este largo (con puntuación) llevan `NoBreak` al final del párrafo: solo las de 6 o más letras se hifenan (el defecto de InDesign es "más largas de 5"). */
export const NOBREAK_MIN_CHARS = 6;

/**
 * Impide partir con guion la ÚLTIMA palabra del párrafo ("pintores-/co."): la deja sola en un tramo (`CharacterStyleRange`)
 * con `NoBreak="true"`. Medido con DesignCraft: respeta `NoBreak` (la palabra pasa entera a la línea siguiente), mientras que
 * `Hyphenation="false"` en el tramo y U+2060 (WORD JOINER) no tienen efecto. Los tramos (y la negrita) se conservan: solo se
 * parte el tramo que contiene el inicio de la palabra. Sin palabra suficientemente larga (o párrafo de una sola palabra)
 * devuelve los mismos tramos.
 */
export const protectLastWord = (runs: Run[]): Run[] => {
    const full = plain(runs);
    const m = /(\S+)\s*$/.exec(full);
    if (!m || m.index === 0 || m[1].length < NOBREAK_MIN_CHARS || /^\s*$/.test(full.slice(0, m.index))) return runs;
    const start = m.index;
    const out: Run[] = [];
    let acc = 0;
    for (const r of runs) {
        const a = acc, b = acc + r.text.length;
        acc = b;
        if (b <= start) { out.push(r); continue; }
        if (a >= start) { out.push({ ...r, noBreak: true }); continue; }
        out.push({ ...r, text: r.text.slice(0, start - a) });
        out.push({ ...r, text: r.text.slice(start - a), noBreak: true });
    }
    return out;
};

// --------------------------------------------------------------------------- //
// Ediciones del editor (botones del panel)
// --------------------------------------------------------------------------- //
export interface MarkupEdit { text: string; selStart: number; selEnd: number }

const lineBounds = (text: string, pos: number): [number, number] => {
    const p = Math.max(0, Math.min(pos, text.length));
    const from = text.lastIndexOf('\n', p - 1) + 1;
    const nl = text.indexOf('\n', p);
    return [from, nl < 0 ? text.length : nl];
};

/** Cambia el prefijo (`=` o `\`) de una línea: lo añade, lo quita si ya estaba, o sustituye el otro. */
const togglePrefixAt = (text: string, from: number, to: number, prefix: string, other: string, caret: number): MarkupEdit => {
    const line = text.slice(from, to);
    const lead = line.length - line.trimStart().length;
    const body = line.slice(lead);
    let next: string;
    if (body.startsWith(prefix)) next = body.slice(1).replace(/^\s+/, '');
    else if (body.startsWith(other)) next = prefix + body.slice(1);
    else {
        next = prefix + body;
    }
    const out = text.slice(0, from + lead) + next + text.slice(to);
    const delta = next.length - body.length;
    const c = Math.max(from + lead, caret + delta);
    return { text: out, selStart: c, selEnd: c };
};

/** Alterna el "=" inicial (intertítulo explícito) en la línea del cursor. */
export const toggleIntertitleLine = (text: string, caret: number): MarkupEdit => {
    const [from, to] = lineBounds(text, caret);
    return togglePrefixAt(text, from, to, INTERTITLE_PREFIX, ESCAPE_PREFIX, caret);
};

/** Alterna el "\" inicial ("no es intertítulo") en la línea del cursor. */
export const toggleNotIntertitleLine = (text: string, caret: number): MarkupEdit => {
    const [from, to] = lineBounds(text, caret);
    return togglePrefixAt(text, from, to, ESCAPE_PREFIX, INTERTITLE_PREFIX, caret);
};

/** Igual que toggleNotIntertitleLine pero por índice de línea (lista "Intertítulos detectados"). */
export const toggleNotIntertitleAtLine = (text: string, lineIndex: number): string => {
    const lines = text.split('\n');
    if (lineIndex < 0 || lineIndex >= lines.length) return text;
    let from = 0;
    for (let i = 0; i < lineIndex; i++) from += lines[i].length + 1;
    return toggleNotIntertitleLine(text, from).text;
};

/**
 * Envuelve la selección en `**…**`; si ya está en negrita (los `**` rodean la selección o están dentro de ella) los
 * quita. Sin selección: la palabra bajo el cursor, o `****` con el cursor en medio si no hay palabra.
 */
export const toggleBold = (text: string, selStart: number, selEnd: number): MarkupEdit => {
    let a = Math.max(0, Math.min(selStart, selEnd, text.length));
    let b = Math.max(0, Math.min(Math.max(selStart, selEnd), text.length));
    if (a === b) {
        const isW = (c: string | undefined) => !!c && /[\p{L}\p{N}_]/u.test(c);
        if (!isW(text[a]) && !isW(text[a - 1])) {
            return { text: text.slice(0, a) + '****' + text.slice(a), selStart: a + 2, selEnd: a + 2 };
        }
        while (a > 0 && isW(text[a - 1])) a--;
        while (b < text.length && isW(text[b])) b++;
    }
    while (a < b && /\s/.test(text[a])) a++;
    while (b > a && /\s/.test(text[b - 1])) b--;
    const sel = text.slice(a, b);
    if (text.slice(a - 2, a) === '**' && text.slice(b, b + 2) === '**') { // asteriscos fuera de la selección
        return { text: text.slice(0, a - 2) + sel + text.slice(b + 2), selStart: a - 2, selEnd: b - 2 };
    }
    const inner = /^\*\*(?!\s)([^*]+?)(?<!\s)\*\*$/.exec(sel);
    if (inner) return { text: text.slice(0, a) + inner[1] + text.slice(b), selStart: a, selEnd: a + inner[1].length };
    const clean = sel.replace(/\*/g, '');
    return { text: text.slice(0, a) + '**' + clean + '**' + text.slice(b), selStart: a, selEnd: a + clean.length + 4 };
};

// --------------------------------------------------------------------------- //
// Utilidades de tramos
// --------------------------------------------------------------------------- //
/** Parte los tramos en el offset `at` (del texto plano), saltando `skip` caracteres (p. ej. el "@@"). */
export const splitRuns = (runs: Run[], at: number, skip: number): [Run[], Run[]] => {
    const before: Run[] = [], after: Run[] = [];
    let acc = 0;
    for (const r of runs) {
        const start = acc, end = acc + r.text.length; acc = end;
        if (end <= at) { before.push(r); continue; }
        if (start >= at + skip) { after.push(r); continue; }
        if (start < at) before.push({ ...r, text: r.text.slice(0, at - start) });
        if (end > at + skip) after.push({ ...r, text: r.text.slice(at + skip - start) });
    }
    return [before, after];
};

/** Quita los espacios del principio/fin del conjunto de tramos y descarta los vacíos. */
export const trimRuns = (runs: Run[], ends: 'start' | 'end' | 'both' = 'both'): Run[] => {
    const out = runs.map(r => ({ ...r }));
    if (ends !== 'end') for (const r of out) { r.text = r.text.replace(/^\s+/, ''); if (r.text) break; }
    if (ends !== 'start') for (let i = out.length - 1; i >= 0; i--) { out[i].text = out[i].text.replace(/\s+$/, ''); if (out[i].text) break; }
    return out.filter(r => r.text);
};

export const runsText = plain;

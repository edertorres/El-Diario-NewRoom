/**
 * Ajustar (escalón A): microajuste tipográfico calculado por el backend (`POST /copyfit`, sin IA): tracking uniforme en el
 * cuerpo de la nota con retoque por párrafo, escala horizontal 98-102 % y reglas de "líneas juntas" más laxas solo en el
 * párrafo que causa un hueco. Los escalones B (intertítulo) y C (IA a medida) viven en `utils/fitSteps.ts`.
 *
 * El ajuste es {índice de ParagraphStyleRange de primer nivel -> tracking absoluto} (más `scale` y `keep`) y vale para UN texto concreto:
 * va con el hash del texto de la historia y se descarta solo cuando ese texto cambia (ver `fitMatches`). Se escribe
 * en el XML de la historia (render del editor y exportación IDML) con `applyTrackingToXml`, que replica a
 * `preview-service/copyfit.py::apply_tracking` (mismo criterio de índices: los ParagraphStyleRange anidados, de
 * objetos anclados, no cuentan).
 */

import { findTableBlocks } from './tables';
import { getAvoidRunts } from './typography';
import type { FrameBreak } from '../types';

export interface StoryFit {
    /** Hash del texto (de la historia) para el que se calculó. */
    hash: string;
    /** {índice de ParagraphStyleRange: tracking absoluto en milésimas de em}. */
    tracking: Record<number, number>;
    /** {índice: escala horizontal en %} (98-102) de los párrafos de cuerpo. */
    scale?: Record<number, number>;
    /** {índice: [líneas juntas, primeras líneas, últimas líneas]}: reglas de separación relajadas en ese párrafo. */
    keep?: Record<number, [boolean, number, number]>;
    /** Delta de tracking uniforme aplicado al cuerpo (para medir variantes del texto con la misma receta). */
    uniform?: number;
    /** "Evitar viudas" activo cuando se calculó (cambiarlo cambia la composición: el ajuste queda obsoleto). */
    runts?: boolean;
    /** Revisión del marcado de "evitar viudas" con la que se calculó (`FIT_REV`); sin ella, un ajuste con viudas evitadas es obsoleto. */
    rev?: number;
    /** Resumen del resultado del backend (para mostrarlo tras recargar el panel). */
    message?: string;
    /** {índice de párrafo candidato: hash de su texto} cuando se calculó: permite aplicar el ajuste a un texto editado solo en los párrafos que no cambiaron (utils/staleFit.ts). Ausente en ajustes antiguos. */
    paras?: Record<number, string>;
    /** {estilo de párrafo: tracking del estilo sin ajuste} de los párrafos de cuerpo: base sobre la que se suma el tracking uniforme en párrafos nuevos o editados. */
    styleBase?: Record<string, number>;
}

/**
 * Forma canónica del texto para calcular el hash del ajuste: es la MISMA que ve el borrador del editor y la exportación
 * (`parseBatchText` recorta y el bloque `##ETIQUETA` escapa `##` como `# #`): CRLF -> LF, sin espacios ni líneas en blanco
 * al inicio y al final, y `# #` al inicio de línea deshecho a `##`.
 */
export const normalizeStoryText = (text: string): string =>
    (text ?? '').replace(/\r\n?/g, '\n').trim().replace(/(^|\n)# #/g, '$1##');

/** Hash corto y estable del texto (sobre `normalizeStoryText`: el mismo contenido da siempre el mismo hash). */
export const textHash = (text: string): string => {
    const t = normalizeStoryText(text);
    let h1 = 5381, h2 = 52711;
    for (let i = 0; i < t.length; i++) {
        const c = t.charCodeAt(i);
        h1 = ((h1 << 5) + h1 + c) | 0;
        h2 = ((h2 << 5) + h2) ^ c;
        h2 |= 0;
    }
    return `${t.length.toString(36)}-${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}`;
};

/**
 * Revisión de lo que "evitar viudas" escribe en el XML (NBSP entre las dos últimas palabras + `NoBreak` en la última, ver
 * utils/textMarkup.protectLastWord). Si cambia el XML generado, los ajustes guardados con "evitar viudas" activo (calculados con
 * otra composición) quedan obsoletos y se reajustan al exportar; los guardados con ello desactivado no cambian de XML y valen.
 */
export const FIT_REV = 2;

/** Huella tipográfica que se guarda con cada ajuste (la comprueba `fitMatches`). */
export const fitStamp = (): Pick<StoryFit, 'runts' | 'rev'> => ({ runts: getAvoidRunts(), rev: FIT_REV });

/** El ajuste sigue valiendo para este texto (y para el ajuste de "evitar viudas" con el que se calculó). */
export const fitMatches = (fit: StoryFit | undefined | null, text: string): fit is StoryFit =>
    !!fit && fit.hash === textHash(text) && (fit.runts === undefined || fit.runts === getAvoidRunts())
    && (fit.runts !== true || fit.rev === FIT_REV)
    && (Object.keys(fit.tracking ?? {}).length > 0 || Object.keys(fit.scale ?? {}).length > 0 || Object.keys(fit.keep ?? {}).length > 0);

/**
 * Historias que tuvieron ajuste y ya no casa con su texto final (cambió el texto o "evitar viudas"): hay que reajustarlas antes
 * de exportar. `texts` = {etiqueta normalizada: texto}; las vacías o ausentes no cuentan (nada que ajustar).
 */
export const staleFitLabels = (fits: Record<string, StoryFit>, texts: Record<string, string>): string[] =>
    Object.keys(fits).filter(k => {
        const t = texts[k];
        return t !== undefined && normalizeStoryText(t) !== '' && !fitMatches(fits[k], t);
    });

const PSR_TAG = /<(\/?)ParagraphStyleRange\b([^>]*?)(\/?)>/g;
const CSR_TAG = /<CharacterStyleRange\b([^>]*?)(\/?)>/g;

/** Rangos [inicio, fin) de los ParagraphStyleRange de primer nivel del XML, en orden (el índice es la posición). */
export const paragraphSpans = (xml: string): Array<[number, number]> => {
    const out: Array<[number, number]> = [];
    let depth = 0, start = 0;
    PSR_TAG.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = PSR_TAG.exec(xml)) !== null) {
        const [all, closing, , selfClose] = m;
        if (closing) {
            depth--;
            if (depth === 0) out.push([start, m.index + all.length]);
        } else if (selfClose) {
            if (depth === 0) out.push([m.index, m.index + all.length]);
        } else {
            if (depth === 0) start = m.index;
            depth++;
        }
    }
    return out;
};

const num = (v: number) => String(Math.round(v * 1000) / 1000);
const stripAttrs = (attrs: string, names: string[]) => names.reduce((a, n) => a.replace(new RegExp(`\\s${n}="[^"]*"`, 'g'), ''), attrs);

/**
 * Escribe el ajuste en los párrafos indicados: `Tracking` y `HorizontalScale` en cada CharacterStyleRange y, con `keep`,
 * `KeepLinesTogether`/`KeepFirstLines`/`KeepLastLines` en el ParagraphStyleRange. Sin ajustes devuelve el XML intacto.
 * Replica a `copyfit.py::apply_fit`.
 */
export const applyFitToXml = (xml: string, fit: Pick<StoryFit, 'tracking' | 'scale' | 'keep'>): string => {
    const tracking = fit.tracking ?? {}, scale = fit.scale ?? {}, keep = fit.keep ?? {};
    if (Object.keys(tracking).length + Object.keys(scale).length + Object.keys(keep).length === 0) return xml;
    const spans = paragraphSpans(xml);
    let out = '';
    let pos = 0;
    spans.forEach(([a, b], i) => {
        const hasT = Number.isFinite(tracking[i]), hasS = Number.isFinite(scale[i]), hasK = Array.isArray(keep[i]);
        if (!hasT && !hasS && !hasK) return;
        let seg = xml.slice(a, b);
        if (hasT || hasS) {
            const names = [...(hasT ? ['Tracking'] : []), ...(hasS ? ['HorizontalScale'] : [])];
            const add = `${hasT ? ` Tracking="${num(tracking[i])}"` : ''}${hasS ? ` HorizontalScale="${num(scale[i])}"` : ''}`;
            seg = seg.replace(CSR_TAG, (_m, attrs: string, close: string) => `<CharacterStyleRange${stripAttrs(attrs, names)}${add}${close}>`);
        }
        if (hasK) {
            const [together, first, last] = keep[i];
            const add = ` KeepLinesTogether="${together ? 'true' : 'false'}" KeepFirstLines="${Math.round(first)}" KeepLastLines="${Math.round(last)}"`;
            seg = seg.replace(/<ParagraphStyleRange\b([^>]*?)(\/?)>/, (_m, attrs: string, close: string) =>
                `<ParagraphStyleRange${stripAttrs(attrs, ['KeepLinesTogether', 'KeepFirstLines', 'KeepLastLines'])}${add}${close}>`);
        }
        out += xml.slice(pos, a) + seg;
        pos = b;
    });
    return out + xml.slice(pos);
};

/** Escribe `Tracking` en cada CharacterStyleRange de los párrafos indicados. Sin ajustes devuelve el XML intacto. */
export const applyTrackingToXml = (xml: string, tracking: Record<number, number>): string => applyFitToXml(xml, { tracking });

/** Respuesta de `POST /copyfit` por historia. */
export interface CopyfitMetrics {
    holes: number; overset: number; overLines: number; lines: number; emptyLast: number;
    /** Caracteres por línea y relleno (0-1) de la última línea del render. */
    cpl?: number; lastFill?: number;
    /** Líneas que necesita el texto (compuestas + lo que sobra - lo libre al pie): comparable entre variantes del texto. */
    need?: number;
    /** Viudas, huérfanas y sílabas sueltas del render (ver `FrameBreak`). Ausentes en backends antiguos. */
    widows?: number; orphans?: number; syll?: number;
    breaks?: FrameBreak[];
}
export interface CopyfitResult {
    path: string;
    /** ok: ya estaba ajustado; fitted: ajustado; cut: mejora pero sobra texto; short: mejora pero falta texto; none: sin cambio posible. */
    status: 'ok' | 'fitted' | 'cut' | 'short' | 'none' | 'skip';
    applied: boolean;
    tracking: Record<string, number>;
    scale?: Record<string, number>;
    keep?: Record<string, [boolean, number, number]>;
    /** Delta de tracking uniforme aplicado al cuerpo de la nota. */
    uniform?: number;
    /** {índice: tracking efectivo SIN ajuste} de los párrafos de cuerpo ajustables. */
    base?: Record<string, number>;
    before?: CopyfitMetrics;
    after?: CopyfitMetrics;
    changed?: number;
    evals?: number;
    seconds?: number;
    message: string;
}

/** Texto de resultado para el panel; `ok` pinta en verde (ajustado) o en ámbar (no se pudo / hay que cortar). */
/** Ajuste del resultado del backend, en el formato que guarda el DraftStore (claves numéricas). */
export const fitFromResult = (r: Pick<CopyfitResult, 'tracking' | 'scale' | 'keep' | 'uniform'>): Pick<StoryFit, 'tracking' | 'scale' | 'keep' | 'uniform'> => {
    const nums = <T,>(o?: Record<string, T>): Record<number, T> => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [Number(k), v])) as Record<number, T>;
    const fit: Pick<StoryFit, 'tracking' | 'scale' | 'keep' | 'uniform'> = { tracking: nums(r.tracking) };
    if (r.scale && Object.keys(r.scale).length) fit.scale = nums(r.scale);
    if (r.keep && Object.keys(r.keep).length) fit.keep = nums(r.keep);
    if (r.uniform) fit.uniform = r.uniform;
    return fit;
};

/** Receta de tipografía de un ajuste ({tracking uniforme, escala}) para medir otra versión del texto con ella (`recipe` de /copyfit). */
export const recipeOf = (fit: Pick<StoryFit, 'scale' | 'uniform'> | null | undefined): { uniform: number; scale?: number } => {
    const sc = Object.values(fit?.scale ?? {})[0];
    return { uniform: fit?.uniform ?? 0, ...(sc ? { scale: sc } : {}) };
};

export const describeFit = (r: CopyfitResult): { ok: boolean; text: string } => ({
    ok: r.status === 'fitted' || r.status === 'ok',
    text: r.message
        .replace(/hay que cortar( texto)?\.?$/, 'corta texto o usa Reescribir con IA.')
        .replace(/añade texto\.?$/, 'añade texto o usa Reescribir con IA.'),
});

// --------------------------------------------------------------------------- //
// Cuándo ofrecer "Ajustar" en un marco (botón junto a la etiqueta y en el panel)
// --------------------------------------------------------------------------- //

/** Mínimo de caracteres de un párrafo para ser candidato (igual que `MIN_CHARS` de copyfit.py). */
export const FIT_MIN_CHARS = 60;
/** Estilos de párrafo que nunca son cuerpo: títulos, leyendas, créditos, folios... */
const NON_BODY_STYLE = /t[ií]tulo|titular|sumario|cintillo|antet[ií]tulo|bajada|leyenda|cr[eé]dito|folio|pie|footer|header|fecha|sello|firma/i;

const _unesc = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** Estilo de párrafo dominante (por peso de texto) del XML de una historia, o '' si no hay texto. Mismo criterio que `copyfit.candidates`. */
export const dominantParagraphStyle = (xml: string): string => {
    const weight = new Map<string, number>();
    for (const [a, b] of paragraphSpans(xml)) {
        const body = xml.slice(a, b);
        if (body.includes('<Table ')) continue; // el párrafo de una tabla no es cuerpo ni pesa en el estilo dominante
        const style = _unesc(/AppliedParagraphStyle="([^"]*)"/.exec(body.slice(0, body.indexOf('>') + 1))?.[1] ?? '');
        let len = 0;
        for (const m of body.matchAll(/<Content>([\s\S]*?)<\/Content>/g)) len += _unesc(m[1]).length;
        weight.set(style, (weight.get(style) ?? 0) + len);
    }
    let best = '', w = -1;
    for (const [k, v] of weight) if (v > w) { best = k; w = v; }
    return best;
};

/** La historia es de cuerpo (su estilo dominante no es de título, leyenda, crédito o folio): solo esas se ajustan. */
export const isBodyStory = (originalXml: string | undefined | null, label = ''): boolean => {
    if (!originalXml) return false;
    if (NON_BODY_STYLE.test(label.replace(/[\d_\s]+$/, ''))) return false;
    const st = dominantParagraphStyle(originalXml);
    return !!st && !NON_BODY_STYLE.test(st.replace(/^ParagraphStyle\//, ''));
};

/** El texto tiene algún párrafo candidato (cuerpo con texto suficiente, sin objetos anclados). */
export const hasFitParagraphs = (text: string): boolean => {
    const lines = (text ?? '').split(/\r?\n/);
    const inTable = new Set<number>();
    for (const b of findTableBlocks(text ?? '')) for (let i = b.first; i <= b.last; i++) inTable.add(i);
    return lines.some((p, i) => !inTable.has(i) && p.trim().length >= FIT_MIN_CHARS && !p.includes('\uFFFC'));
};

export interface FitButtonInput {
    /** Estado del contador del marco (utils/pageEditor.classifyCount): over = sobra, short = falta (< fillThreshold). */
    state: 'empty' | 'short' | 'fit' | 'over' | 'unknown';
    /** El marco tiene huecos al pie de columna (avisos de `gaps`). */
    hasGaps: boolean;
    /** El marco tiene viudas, huérfanas o sílabas sueltas medidas con el texto actual (avisos de `breaks`). */
    hasBreaks?: boolean;
    /** Marco de texto de cuerpo (`isBodyStory`) con párrafos candidatos (`hasFitParagraphs`). */
    eligible: boolean;
    /** Ya hay un ajuste vigente para el texto actual. */
    hasFit: boolean;
    /** Líneas libres al pie de la última columna aunque el contador diga "cabe" (medida del render): el ajuste ±10 llega ahí. */
    emptyLast?: number | null;
    /** Ajuste desactualizado (se muestra "≈ ajuste anterior"): el botón se muestra aunque la nota parezca cuadrar. */
    stale?: boolean;
    /** Ya se calculó para el texto actual (sea cual sea el resultado). */
    done: boolean;
    busy?: boolean;
}

/** Se muestra el botón "Ajustar" del marco: lo necesita (sobra, falta, huecos o líneas sueltas) y aún no está ajustado. */
export const shouldShowFit = (i: FitButtonInput): boolean =>
    i.eligible && !i.hasFit && i.state !== 'empty' && (!!i.busy || (!i.done && (!!i.stale || i.state === 'over' || i.state === 'short' || i.hasGaps || !!i.hasBreaks || (i.emptyLast ?? 0) >= 1)));


// --------------------------------------------------------------------------- //
// Cuadrar columnas: cuántas palabras faltan o sobran (indicador del marco)
// --------------------------------------------------------------------------- //

/** Se avisa de "palabras" solo si lo que falta o sobra son pocas líneas. */
export const BALANCE_MAX_LINES = 3;

export interface BalanceInput {
    /** Texto del redactor ahora y en el último render (para saber si la medida es aproximada y corregirla por lo editado). */
    text: string;
    renderedText?: string;
    /** Medidas del render (FrameAnalysis): líneas libres al pie de la última columna, caracteres sobrantes, caracteres por línea y relleno de la última línea. */
    emptyLast?: number | null;
    oversetChars?: number | null;
    cpl?: number | null;
    lastFill?: number | null;
    /** Caracteres y palabras del texto en el render (media de caracteres por palabra). */
    chars: number;
    words: number;
}

export interface BalanceHint {
    kind: 'short' | 'over';
    /** Palabras (aprox.) que faltan o sobran para cuadrar, y líneas equivalentes. */
    words: number;
    lines: number;
    /** El texto cambió desde el render: la cifra es aproximada (≈). */
    approx: boolean;
    label: string;
    title: string;
}

const visibleChars = (t: string) => Array.from((t ?? '').replace(/[\n\u2028*=\\]|@@/g, '').trim()).length;

/**
 * Pocas palabras para cuadrar las columnas de un marco de cuerpo: si al render le sobran o le faltan 1-3 líneas se calcula
 * cuántas palabras (con la media de caracteres por palabra del texto y los caracteres por línea medidos). Sin medidas del
 * render o con más de 3 líneas de diferencia devuelve null (entonces mandan el contador y los avisos de siempre).
 */
export const balanceHint = (i: BalanceInput): BalanceHint | null => {
    const cpl = i.cpl ?? 0;
    if (!(cpl > 0) || !(i.chars > 0) || !(i.words > 0)) return null;
    const over = i.oversetChars ?? 0;
    let d: number; // + faltan caracteres para llegar al pie; - sobran
    if (over > 0) d = -over;
    else if ((i.emptyLast ?? 0) >= 1) d = ((i.emptyLast! - 0.5) + (1 - (i.lastFill ?? 0.5))) * cpl;
    else return null;
    const approx = i.renderedText != null && i.text.replace(/\s+$/, '') !== i.renderedText.replace(/\s+$/, '');
    if (approx) d -= visibleChars(i.text) - visibleChars(i.renderedText!); // lo escrito desde el render ya añade o quita texto
    if (Math.abs(d) < cpl * 0.15) return null; // ya cuadra
    const lines = Math.abs(d) / cpl;
    if (lines > BALANCE_MAX_LINES + 0.5) return null;
    const cpw = Math.max(3, i.chars / i.words);
    const words = Math.max(1, Math.round(Math.abs(d) / cpw));
    const kind = d > 0 ? 'short' : 'over';
    const w = words === 1 ? 'palabra' : 'palabras';
    const label = `${approx ? '≈ ' : ''}${kind === 'short' ? 'faltan' : 'sobran'} ~${words} ${w}${kind === 'short' ? ' para cuadrar' : ''}`;
    const n = Math.max(1, Math.round(lines));
    const title = kind === 'short'
        ? `Para que las columnas queden cuadradas y el texto llegue al pie faltan ~${words} ${w} (~${n} ${n === 1 ? 'línea' : 'líneas'}). Calculado con ${Math.round(cpl)} caracteres por línea del render y ${cpw.toFixed(1)} caracteres por palabra.${approx ? ' Aproximado: el texto cambió desde el último render.' : ''} «Ajustar» lo intenta primero con tracking y escala.`
        : `Sobran ~${words} ${w} (~${n} ${n === 1 ? 'línea' : 'líneas'}) y el texto desborda el marco. Calculado con ${Math.round(cpl)} caracteres por línea del render y ${cpw.toFixed(1)} caracteres por palabra.${approx ? ' Aproximado: el texto cambió desde el último render.' : ''} «Ajustar» lo intenta primero con tracking y escala.`;
    return { kind, words, lines: Math.round(lines * 10) / 10, approx, label, title };
};

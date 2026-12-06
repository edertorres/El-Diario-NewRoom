/**
 * Ajustar: microajuste de tracking por párrafo calculado por el backend (`POST /copyfit`, sin IA).
 *
 * El ajuste es {índice de ParagraphStyleRange de primer nivel -> tracking absoluto} y vale para UN texto concreto:
 * va con el hash del texto de la historia y se descarta solo cuando ese texto cambia (ver `fitMatches`). Se escribe
 * en el XML de la historia (render del editor y exportación IDML) con `applyTrackingToXml`, que replica a
 * `preview-service/copyfit.py::apply_tracking` (mismo criterio de índices: los ParagraphStyleRange anidados, de
 * objetos anclados, no cuentan).
 */

export interface StoryFit {
    /** Hash del texto (de la historia) para el que se calculó. */
    hash: string;
    /** {índice de ParagraphStyleRange: tracking absoluto en milésimas de em}. */
    tracking: Record<number, number>;
    /** Resumen del resultado del backend (para mostrarlo tras recargar el panel). */
    message?: string;
}

/** Hash corto y estable del texto (ignora los saltos/espacios finales: el sondeo y la inyección los descartan). */
export const textHash = (text: string): string => {
    const t = (text ?? '').replace(/\s+$/, '');
    let h1 = 5381, h2 = 52711;
    for (let i = 0; i < t.length; i++) {
        const c = t.charCodeAt(i);
        h1 = ((h1 << 5) + h1 + c) | 0;
        h2 = ((h2 << 5) + h2) ^ c;
        h2 |= 0;
    }
    return `${t.length.toString(36)}-${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}`;
};

/** El ajuste sigue valiendo para este texto. */
export const fitMatches = (fit: StoryFit | undefined | null, text: string): fit is StoryFit =>
    !!fit && fit.hash === textHash(text) && Object.keys(fit.tracking).length > 0;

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

/** Escribe `Tracking` en cada CharacterStyleRange de los párrafos indicados. Sin ajustes devuelve el XML intacto. */
export const applyTrackingToXml = (xml: string, tracking: Record<number, number>): string => {
    const idxs = Object.keys(tracking).map(Number);
    if (idxs.length === 0) return xml;
    const spans = paragraphSpans(xml);
    let out = '';
    let pos = 0;
    spans.forEach(([a, b], i) => {
        if (!(i in tracking) || !Number.isFinite(tracking[i])) return;
        const val = String(Math.round(tracking[i] * 1000) / 1000);
        out += xml.slice(pos, a) + xml.slice(a, b).replace(CSR_TAG, (_m, attrs: string, close: string) =>
            `<CharacterStyleRange${attrs.replace(/\sTracking="[^"]*"/g, '')} Tracking="${val}"${close}>`);
        pos = b;
    });
    return out + xml.slice(pos);
};

/** Respuesta de `POST /copyfit` por historia. */
export interface CopyfitMetrics { holes: number; overset: number; overLines: number; lines: number; emptyLast: number }
export interface CopyfitResult {
    path: string;
    /** ok: ya estaba ajustado; fitted: ajustado; cut: mejora pero sobra texto; short: mejora pero falta texto; none: sin cambio posible. */
    status: 'ok' | 'fitted' | 'cut' | 'short' | 'none' | 'skip';
    applied: boolean;
    tracking: Record<string, number>;
    before?: CopyfitMetrics;
    after?: CopyfitMetrics;
    changed?: number;
    evals?: number;
    seconds?: number;
    message: string;
}

/** Texto de resultado para el panel; `ok` pinta en verde (ajustado) o en ámbar (no se pudo / hay que cortar). */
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
export const hasFitParagraphs = (text: string): boolean =>
    (text ?? '').split(/\r?\n/).some(p => p.trim().length >= FIT_MIN_CHARS && !p.includes('\uFFFC'));

export interface FitButtonInput {
    /** Estado del contador del marco (utils/pageEditor.classifyCount): over = sobra, short = falta (< fillThreshold). */
    state: 'empty' | 'short' | 'fit' | 'over' | 'unknown';
    /** El marco tiene huecos al pie de columna (avisos de `gaps`). */
    hasGaps: boolean;
    /** Marco de texto de cuerpo (`isBodyStory`) con párrafos candidatos (`hasFitParagraphs`). */
    eligible: boolean;
    /** Ya hay un ajuste vigente para el texto actual. */
    hasFit: boolean;
    /** Líneas libres al pie de la última columna aunque el contador diga "cabe" (medida del render): el ajuste ±10 llega ahí. */
    emptyLast?: number | null;
    /** Ya se calculó para el texto actual (sea cual sea el resultado). */
    done: boolean;
    busy?: boolean;
}

/** Se muestra el botón "Ajustar" del marco: lo necesita (sobra, falta o huecos) y aún no está ajustado. */
export const shouldShowFit = (i: FitButtonInput): boolean =>
    i.eligible && !i.hasFit && i.state !== 'empty' && (!!i.busy || (!i.done && (i.state === 'over' || i.state === 'short' || i.hasGaps || (i.emptyLast ?? 0) >= 1)));

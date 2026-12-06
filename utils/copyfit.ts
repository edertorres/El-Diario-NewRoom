/**
 * Cuadrar: microajuste de tracking por párrafo calculado por el backend (`POST /copyfit`, sin IA).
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
    status: 'ok' | 'fitted' | 'cut' | 'none' | 'skip';
    applied: boolean;
    tracking: Record<string, number>;
    before?: CopyfitMetrics;
    after?: CopyfitMetrics;
    changed?: number;
    evals?: number;
    seconds?: number;
    message: string;
}

/** Texto de resultado para el panel; `ok` pinta en verde (cuadrado) o en ámbar (no se pudo / hay que cortar). */
export const describeFit = (r: CopyfitResult): { ok: boolean; text: string } => ({
    ok: r.status === 'fitted' || r.status === 'ok',
    text: r.message.replace(/hay que cortar( texto)?\.?$/, 'corta texto o usa Ajustar a la medida.'),
});

/**
 * Ajuste obsoleto como punto de partida. Un ajuste de "Ajustar" vale para UN texto (hash). Mientras el redactor escribe, el
 * ajuste deja de casar; en vez de volver a la tipografía original se aplica el último ajuste al texto nuevo:
 *   - tracking uniforme y escala horizontal: en todos los párrafos de cuerpo (también los nuevos o editados);
 *   - retoques por párrafo (tracking propio y "líneas juntas"): solo en los párrafos que no cambiaron, identificados por el
 *     HASH DE SU TEXTO (no por índice: insertar un párrafo desplaza los índices).
 * Los ajustes guardados sin hash por párrafo (versiones anteriores, localStorage) aplican solo uniforme + escala.
 * Es una aproximación ("≈ ajuste anterior"): solo "Ajustar" (a demanda, o desde el aviso al exportar) lo recalcula para el texto exacto.
 */
import { dominantParagraphStyle, paragraphSpans, textHash, FIT_MIN_CHARS, type CopyfitResult, type StoryFit } from './copyfit';

const unesc = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

export interface ParaFact {
    index: number;
    hash: string;
    style: string;
    /** Párrafo de cuerpo ajustable (mismo criterio que `copyfit.py::candidates`). */
    candidate: boolean;
    /** Tracking propio común a todos sus CharacterStyleRange (null si no tiene). */
    own: number | null;
}

/** Datos de cada ParagraphStyleRange de primer nivel del XML: hash del texto, estilo y si es candidato a ajuste. */
export const paragraphFacts = (xml: string): ParaFact[] => {
    const dominant = dominantParagraphStyle(xml);
    return paragraphSpans(xml).map(([a, b], index) => {
        const body = xml.slice(a, b);
        const head = body.slice(0, body.indexOf('>') + 1);
        const style = unesc(/AppliedParagraphStyle="([^"]*)"/.exec(head)?.[1] ?? '');
        let text = '';
        for (const m of body.matchAll(/<Content>([\s\S]*?)<\/Content>/g)) text += unesc(m[1]);
        const tr = new Set<string>();
        for (const m of body.matchAll(/<CharacterStyleRange\b([^>]*?)\/?>/g)) {
            const t = /\sTracking="([^"]*)"/.exec(m[1]);
            tr.add(t ? t[1] : '');
        }
        const withOwn = [...tr].filter(x => x !== '');
        const mixed = tr.size > 1;
        const candidate = style === dominant && !body.includes('<Table ') && text.trim().length >= FIT_MIN_CHARS && !text.includes('￼') && !text.includes('\x08') && !mixed;
        const own = withOwn.length === 1 && !mixed ? Number(withOwn[0]) : null;
        return { index, hash: textHash(text), style, candidate, own: Number.isFinite(own as number) ? own : null };
    });
};

/** Lo que se guarda con un ajuste nuevo para poder reutilizarlo con texto editado: hash de cada párrafo candidato y tracking base por estilo. */
export const fitParaMeta = (baseXml: string, result: Pick<CopyfitResult, 'base'>): Pick<StoryFit, 'paras' | 'styleBase'> => {
    const paras: Record<number, string> = {};
    const styleBase: Record<string, number> = {};
    for (const f of paragraphFacts(baseXml)) {
        if (!f.candidate) continue;
        paras[f.index] = f.hash;
        const b = result.base?.[String(f.index)];
        if (b !== undefined && Number.isFinite(b) && !(f.style in styleBase)) styleBase[f.style] = b;
    }
    return { paras, ...(Object.keys(styleBase).length ? { styleBase } : {}) };
};

const mode = (vals: number[]): number | undefined => {
    const c = new Map<number, number>();
    for (const v of vals) c.set(v, (c.get(v) ?? 0) + 1);
    let best: number | undefined, n = 0;
    for (const [v, k] of c) if (k > n) { best = v; n = k; }
    return best;
};

/** El ajuste tiene algo que aplicar. */
export const fitHasEffect = (fit: StoryFit | null | undefined): fit is StoryFit =>
    !!fit && (Object.keys(fit.tracking ?? {}).length > 0 || Object.keys(fit.scale ?? {}).length > 0 || Object.keys(fit.keep ?? {}).length > 0);

/**
 * Ajuste (índices del XML nuevo) que se obtiene de aplicar el `fit` obsoleto al `xml` actual de la historia. Los párrafos cuyo
 * hash de texto coincide con uno del ajuste conservan sus retoques; los nuevos o editados reciben solo tracking uniforme y escala.
 */
export const adaptStaleFit = (fit: StoryFit, xml: string): Pick<StoryFit, 'tracking' | 'scale' | 'keep'> => {
    const facts = paragraphFacts(xml);
    const uniform = fit.uniform ?? 0;
    const oldTr = fit.tracking ?? {}, oldSc = fit.scale ?? {}, oldKeep = fit.keep ?? {};
    const scaleAll = Object.values(oldSc)[0];
    const hasParas = !!fit.paras && Object.keys(fit.paras).length > 0;
    // índices del ajuste antiguo por hash (en orden): un hash repetido consume sus índices de uno en uno
    const pool = new Map<string, number[]>();
    if (hasParas) {
        for (const [i, h] of Object.entries(fit.paras!).sort((x, y) => Number(x[0]) - Number(y[0]))) {
            const l = pool.get(h) ?? [];
            l.push(Number(i));
            pool.set(h, l);
        }
    }
    // sin tracking base conocido (ajustes antiguos): el valor más frecuente menos el uniforme
    const fallbackBase = (() => {
        const m = mode(Object.values(oldTr).filter(Number.isFinite));
        return m === undefined ? undefined : m - uniform;
    })();
    const tracking: Record<number, number> = {}, scale: Record<number, number> = {}, keep: Record<number, [boolean, number, number]> = {};
    for (const f of facts) {
        if (!f.candidate) continue;
        const prev = hasParas ? pool.get(f.hash)?.shift() : undefined;
        if (prev !== undefined) {
            if (Number.isFinite(oldTr[prev])) tracking[f.index] = oldTr[prev];
            if (Number.isFinite(oldSc[prev])) scale[f.index] = oldSc[prev];
            else if (scaleAll !== undefined) scale[f.index] = scaleAll;
            if (Array.isArray(oldKeep[prev])) keep[f.index] = oldKeep[prev];
            continue;
        }
        if (uniform) {
            const base = f.own ?? fit.styleBase?.[f.style] ?? fallbackBase;
            if (base !== undefined) tracking[f.index] = base + uniform;
        }
        if (scaleAll !== undefined) scale[f.index] = scaleAll;
    }
    return { tracking, ...(Object.keys(scale).length ? { scale } : {}), ...(Object.keys(keep).length ? { keep } : {}) };
};

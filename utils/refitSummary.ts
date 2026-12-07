/** Aviso previo a la exportación y resumen del reajuste "Ajustar ahora y exportar" (lógica pura; el servicio está en services/refit.ts). */
import { staleFitLabels, type StoryFit } from './copyfit';
import { normalizeTag } from './tagUtils';

/** Etiquetas (como las escribió la plantilla) de las notas cuyo ajuste ya no casa con su texto final: las que se avisan antes de exportar. */
export const staleNoteLabels = (fits: Record<string, StoryFit>, stories: Array<{ scriptLabel?: string; content?: string }>): string[] => {
    const texts: Record<string, string> = {}, labelOf: Record<string, string> = {};
    for (const s of stories) {
        if (!s.scriptLabel) continue;
        const k = normalizeTag(s.scriptLabel);
        texts[k] = s.content ?? '';
        labelOf[k] = s.scriptLabel;
    }
    return staleFitLabels(fits, texts).map(k => labelOf[k]);
};

/** Línea del aviso para una nota. */
export const describeStaleNote = (label: string): string => `${label} tiene un ajuste desactualizado`;


export interface RefitOutcome {
    label: string;
    /** fitted/ok: cuadra; cut: sobra texto; short: falta texto; none: no se pudo ajustar. */
    status: 'fitted' | 'ok' | 'cut' | 'short' | 'none' | 'skip' | 'failed';
    message: string;
}

export interface RefitSummary {
    /** Una entrada por nota reajustada (vacío si ningún ajuste estaba desactualizado). */
    outcomes: RefitOutcome[];
    /** Error del backend: no se reajustó nada y la exportación sigue con el ajuste anterior aproximado. */
    error?: string;
}

/** Las que quedaron sin cuadrar (para avisar tras exportar). */
export const refitProblems = (s: RefitSummary): RefitOutcome[] => s.outcomes.filter(o => o.status !== 'fitted' && o.status !== 'ok');

/** Texto del resumen tras exportar, o null si no hubo nada que reajustar. */
export const describeRefit = (s: RefitSummary): string | null => {
    if (s.error) return `No se pudieron reajustar las notas con ajuste desactualizado (${s.error}); se exportaron con el ajuste anterior como aproximación.`;
    if (s.outcomes.length === 0) return null;
    const ok = s.outcomes.filter(o => o.status === 'fitted' || o.status === 'ok').map(o => o.label);
    const bad = refitProblems(s);
    const parts = [`Ajustadas antes de exportar: ${s.outcomes.map(o => o.label).join(', ')}.`];
    if (ok.length && bad.length) parts.push(`Cuadran: ${ok.join(', ')}.`);
    for (const o of bad) parts.push(`${o.label}: ${o.status === 'cut' ? 'sobra texto' : o.status === 'short' ? 'falta texto' : 'sin ajuste posible'}${o.message ? ` (${o.message})` : ''}.`);
    return parts.join(' ');
};


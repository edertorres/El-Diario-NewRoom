import type { IDMLStory } from '../types';
import { analyzeIdml, copyfitStories } from './previewApi';
import { describeFit, fitFromResult, fitStamp, staleFitLabels, textHash, type StoryFit } from '../utils/copyfit';
import { fitParaMeta } from '../utils/staleFit';
import { normalizeTag } from '../utils/tagUtils';
import type { RefitOutcome, RefitSummary } from '../utils/refitSummary';
export { describeRefit, refitProblems } from '../utils/refitSummary';
export type { RefitOutcome, RefitSummary } from '../utils/refitSummary';

/** Lo que `refitStaleFits` necesita del motor IDML (así se puede probar con uno simulado). */
export interface RefitEngine {
    getCopyfits(): Record<string, StoryFit>;
    setCopyfits(fits: Record<string, StoryFit>): void;
    buildStoryXmls(texts: Record<string, string>, opts?: { withFit?: boolean }): Record<string, string>;
    generatePreviewBlob(stories: IDMLStory[], imageUpdates?: Array<{ tag: string, file: File }>): Promise<{ blob: Blob, images: Array<{ name: string, file: Blob }> }>;
}

/**
 * "Ajustar ahora y exportar": las notas con "Ajustar" cuyo ajuste ya no casa con su texto final (se editó o cambió "evitar viudas") se
 * reajustan con el escalón A (tipografía, sin IA). Hace un análisis nuevo del IDML con los textos finales para obtener el
 * `job_id` que necesita `/copyfit`. Guarda los ajustes nuevos en el motor (que los persiste). Nunca lanza: si el backend falla
 * devuelve `error` y la exportación sigue (el ajuste anterior se exporta como aproximación).
 */
export const refitStaleFits = async (
    engine: RefitEngine,
    stories: IDMLStory[],
    imageUpdates: Array<{ tag: string, file: File }> = [],
    onProgress?: (msg: string) => void,
): Promise<RefitSummary> => {
    const texts: Record<string, string> = {};
    const labelOf: Record<string, string> = {};
    for (const s of stories) {
        if (!s.scriptLabel) continue;
        const k = normalizeTag(s.scriptLabel);
        texts[k] = s.content ?? '';
        labelOf[k] = s.scriptLabel;
    }
    const fits = engine.getCopyfits();
    const stale = staleFitLabels(fits, texts);
    if (stale.length === 0) return { outcomes: [] };
    try {
        onProgress?.(`Reajustando ${stale.map(k => labelOf[k]).join(', ')}…`);
        const { blob, images } = await engine.generatePreviewBlob(stories, imageUpdates);
        const analysis = await analyzeIdml(blob, images, 'page', 0.9, undefined, { pdf: false, marks: false, pages: [0], scale: 1, format: 'webp' });
        const base: Record<string, string> = {};
        const pathOf: Record<string, string> = {};
        for (const k of stale) {
            const one = engine.buildStoryXmls({ [k]: texts[k] }, { withFit: false });
            const p = Object.keys(one)[0];
            if (p) { pathOf[k] = p; base[p] = one[p]; }
        }
        const res = Object.keys(base).length ? await copyfitStories(analysis.jobId, base, Object.values(pathOf)) : {};
        const next = { ...fits };
        const outcomes: RefitOutcome[] = [];
        for (const k of stale) {
            const r = pathOf[k] ? res[pathOf[k]] : undefined;
            if (!r) { delete next[k]; outcomes.push({ label: labelOf[k], status: 'failed', message: 'no se pudo ajustar' }); continue; }
            if (r.applied) next[k] = { hash: textHash(texts[k]), ...fitFromResult(r), ...fitParaMeta(base[pathOf[k]], r), ...fitStamp(), message: r.message };
            else delete next[k];
            outcomes.push({ label: labelOf[k], status: r.status, message: describeFit(r).text });
        }
        engine.setCopyfits(next);
        return { outcomes };
    } catch (err: any) {
        return { outcomes: [], error: err?.status === 410 ? 'el análisis expiró' : (err?.message || 'error desconocido') };
    }
};

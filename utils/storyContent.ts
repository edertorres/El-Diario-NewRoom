/**
 * Contenido de las historias: Monaco (texto de carga rápida, `batchText`) es la ÚNICA fuente de verdad.
 *
 * - El contenido de cada marco etiquetado es solo lo que haya en su bloque `##ETIQUETA`; sin bloque (o vacío) el
 *   marco queda en blanco en la página, en "Ver", en el análisis de capacidad y en la exportación IDML.
 * - El texto de ejemplo de la plantilla NO se usa como contenido: las historias crudas (`stories`) lo conservan
 *   intacto (su `content` original) y solo sirve de guía gris (placeholder) para el editor.
 * - Excepciones: FOLIO/FECHA (los rellena la función Folio) conservan su XML de plantilla salvo que haya bloque
 *   explícito; SOBRANTES se reconstruye con las etiquetas huérfanas como siempre.
 */
import type { IDMLStory } from '../types';
import { normalizeTag, parseBatchText } from './tagUtils';
import { folioLabelSet, isFolioStoryXml } from './folio';
import { countText, hasForcedBreakParagraph, isLeyendaLabel, LINE_SEP } from './pageEditor';

export interface DeriveResult {
    stories: IDMLStory[];
    /** Etiquetas del texto de carga rápida que no existen en la plantilla (van a SOBRANTES). */
    orphans: string[];
    /** Etiquetas (normalizadas) con bloque en el texto de carga rápida. */
    detected: string[];
}

/** Historias efectivas (las que se previsualizan y se exportan) a partir de las crudas de la plantilla y de Monaco. */
export const deriveStoriesDetailed = (batchText: string, stories: IDMLStory[]): DeriveResult => {
    const parsed = parseBatchText(batchText ?? '');
    const available = new Set(stories.map(s => normalizeTag(s.scriptLabel)).filter(Boolean));
    const detected = Object.keys(parsed);
    const orphans = detected.filter(l => !available.has(l) && l !== 'SOBRANTES');

    // SOBRANTES se reconstruye siempre: bloque explícito + huérfanos
    let sobrantes = parsed['SOBRANTES'] ? `##SOBRANTES\n${parsed['SOBRANTES']}` : '';
    for (const tag of orphans) sobrantes += (sobrantes ? '\n\n' : '') + `##${tag}\n${parsed[tag]}`;

    const out = stories.map(story => {
        const label = normalizeTag(story.scriptLabel);
        if (!label) return story; // sin etiqueta: se conserva el original
        if (label === 'SOBRANTES') return { ...story, content: sobrantes, isModified: true };
        // Folio: sin bloque explícito se deja el texto de la plantilla (el Folio lo rellena al generar)
        if (isFolioStoryXml(story.originalXml) && !(label in parsed)) return story;
        return { ...story, content: parsed[label] ?? '', isModified: true };
    });
    return { stories: out, orphans, detected };
};

export const deriveStories = (batchText: string, stories: IDMLStory[]): IDMLStory[] => deriveStoriesDetailed(batchText, stories).stories;

/**
 * Marcos de texto editables que quedarían vacíos en la salida: etiquetados, no SOBRANTES, no del Folio y sin texto.
 * Una etiqueta no se repite. Recibe las historias EFECTIVAS (ver deriveStories).
 */
export const listEmptyFrames = (effective: IDMLStory[]): string[] => {
    const folio = folioLabelSet(effective);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const s of effective) {
        const key = normalizeTag(s.scriptLabel);
        if (!key || key === 'SOBRANTES' || folio.has(key) || seen.has(key)) continue;
        seen.add(key);
        if (countText(s.content ?? '', isLeyendaLabel(key)).chars === 0) out.push(key);
    }
    return out;
};

/** Texto del aviso al exportar con marcos vacíos. */
export const emptyFramesMessage = (labels: string[]): string =>
    `Hay ${labels.length} ${labels.length === 1 ? 'marco vacío' : 'marcos vacíos'}: ${labels.join(', ')}. ¿Exportar igualmente?`;

/**
 * Texto de ejemplo de la plantilla por etiqueta normalizada (placeholder gris del editor). No es contenido: nunca se
 * renderiza, ni se envía al backend, ni se exporta ni se cuenta. En una leyenda `@@` pasa a un espacio.
 */
export const templatePlaceholders = (stories: IDMLStory[]): Record<string, string> => {
    const folio = folioLabelSet(stories);
    const out: Record<string, string> = {};
    for (const s of stories) {
        const key = normalizeTag(s.scriptLabel);
        if (!key || key === 'SOBRANTES' || folio.has(key) || key in out) continue;
        let t = (s.content ?? '').trim();
        if (isLeyendaLabel(key)) t = t.replace(/\s*@@\s*/g, ' ');
        out[key] = t.replace(/\n{2,}/g, '\n').replace(new RegExp(LINE_SEP, 'g'), '\n');
    }
    return out;
};

/**
 * Etiquetas (normalizadas) de marcos cuya plantilla es UN solo párrafo con salto forzado (p. ej. CREDITO
 * PERIODISTA: "Nombre ↵ Medio"): ahí Intro inserta un salto forzado, no un párrafo nuevo.
 */
export const forcedBreakLabels = (stories: IDMLStory[]): Set<string> => {
    const out = new Set<string>();
    for (const s of stories) {
        const key = normalizeTag(s.scriptLabel);
        if (key && hasForcedBreakParagraph(s.content)) out.add(key);
    }
    return out;
};

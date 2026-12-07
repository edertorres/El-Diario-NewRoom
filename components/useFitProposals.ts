/**
 * Propuestas de "Ajustar" tras el escalón A (tipografía): escalón B (intertítulo) y escalón C (IA a medida exacta).
 *
 * Tras Ajustar, si aún sobra o falta texto se calcula lo que falta (`deficitOf`) y se ofrece, UNA propuesta cada vez y siempre
 * como PROPUESTA (nada se aplica solo): primero el intertítulo (añadir si falta, quitar si sobra) y, si se rechaza o no
 * existe, cambios por párrafo con la IA. Cada propuesta se mide con DesignCraft (/copyfit sobre el texto con el cambio:
 * líneas que gana o pierde) y se previsualiza con un render de la página con el cambio, antes de aceptar.
 * Aceptar = una edición normal del texto (la galera la hace deshacible con Ctrl+Z) y volver a ajustar con el escalón A.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AnalysisResult, FrameAnalysis } from '../types';
import { assetUrl, copyfitStories, previewTexts } from '../services/previewApi';
import { generateText, hasAiKey, type AiConfig } from '../services/gemini';
import { applyFitToXml, fitFromResult, recipeOf, textHash, type CopyfitMetrics } from '../utils/copyfit';
import {
    applyChanges, buildCutsPrompt, buildIntertitlePrompt, chooseIntertitleSpot, chooseIntertitleToRemove, cleanIntertitle, deficitMessage, proposalDeficit,
    fitsAfter, insertIntertitle, linesDelta, parseAiChanges, placeholderTitle, removeLine, splitValidChanges,
    type AiChange, type AiMode, type Deficit, type IntertitleCandidate, type IntertitleSpot,
} from '../utils/fitSteps';
import type { IntertitleRule } from '../utils/textMarkup';
import type { DraftStore } from '../utils/pageEditor';
import { normalizeTag } from '../utils/tagUtils';

export type ProposalKind = 'inter-add' | 'inter-remove' | 'ai' | 'manual';

export interface ChangeRow { change: AiChange; state: 'pending' | 'accepted' | 'rejected' }

export interface Proposal {
    /** Texto (hash) para el que se calculó: si el redactor lo cambia, la propuesta ya no vale. */
    hash: string;
    deficit: Deficit;
    kind: ProposalKind;
    busy: boolean;
    /** Fase en curso (texto para el indicador de progreso). */
    phase?: string;
    error?: string;
    /** "Faltan ~2 líneas: ¿añadir un intertítulo?" */
    message: string;
    // --- B ---
    spot?: IntertitleSpot;
    target?: IntertitleCandidate;
    title?: string;
    /** Sin IA (o la IA falló): el redactor escribe el texto del intertítulo. */
    needsTitle?: boolean;
    maxTitle?: number;
    /** Párrafo que encabeza (añadir) o texto del intertítulo que se quitaría. */
    context?: string;
    // --- medida y previsualización ---
    /** Líneas que gana (+) o pierde (−) el texto con el cambio, y si con él cuadra. */
    delta?: number;
    fits?: boolean;
    after?: CopyfitMetrics;
    previewUrl?: string;
    /** Recorte de la página (pt) alrededor del marco de la nota, para ampliar la previsualización. */
    crop?: { x0: number; y0: number; x1: number; y1: number; pageW: number; pageH: number };
    // --- C ---
    mode?: AiMode;
    rows?: ChangeRow[];
    dropped?: number;
}

export interface FitProposalDeps {
    store: DraftStore;
    getTexts: () => Record<string, string>;
    getBuild: () => ((texts: Record<string, string>, opts?: { withFit?: boolean }) => Record<string, string>) | undefined;
    getAnalysis: () => AnalysisResult;
    getFrame: (label: string) => FrameAnalysis | undefined;
    getRule: (key: string) => IntertitleRule | null;
    getAi: () => AiConfig | undefined;
    /** Edición normal del texto de una nota (en la galera se hace deshacible con Ctrl+Z). */
    setText: (label: string, text: string) => void;
    refresh: () => Promise<void>;
    refit: (label: string) => Promise<void>;
    payload: (texts: Record<string, string>) => Promise<{ blob: Blob; images: Array<{ name: string; file: Blob }> }>;
    pageIndex: () => number;
}

const MIN_TITLE_MAX = 12;
const snippet = (t: string, n = 90) => { const a = Array.from(t.trim()); return a.length > n ? a.slice(0, n).join('') + '…' : t.trim(); };

export const useFitProposals = (deps: FitProposalDeps) => {
    const d = useRef(deps);
    d.current = deps;
    const [proposals, setProposals] = useState<Record<string, Proposal>>({});
    const live = useRef<Record<string, Proposal>>({});
    const run = useRef<Record<string, number>>({});   // para descartar respuestas de peticiones superadas
    const selfEdit = useRef(false);

    const put = useCallback((key: string, p: Proposal | null) => {
        if (p) live.current = { ...live.current, [key]: p };
        else { const { [key]: _x, ...rest } = live.current; live.current = rest; }
        setProposals(live.current);
    }, []);
    const patch = useCallback((key: string, id: number, fn: (p: Proposal) => Partial<Proposal>) => {
        const cur = live.current[key];
        if (!cur || run.current[key] !== id) return;
        put(key, { ...cur, ...fn(cur) });
    }, [put]);

    // Si el redactor escribe, la propuesta (calculada sobre otro texto) deja de valer
    useEffect(() => d.current.store.subscribeAll(() => {
        if (selfEdit.current) return;
        const s = d.current.store;
        let changed = false;
        const next = { ...live.current };
        for (const [k, p] of Object.entries(next)) {
            if (p.busy) continue;
            if (p.hash !== textHash(s.get(k))) { delete next[k]; run.current[k] = (run.current[k] ?? 0) + 1; changed = true; }
        }
        if (changed) { live.current = next; setProposals(next); }
    }), []);

    const edit = useCallback((label: string, text: string) => {
        selfEdit.current = true;
        try { d.current.setText(label, text); } finally { selfEdit.current = false; }
    }, []);

    /** Mide el texto con el cambio (Ajustar sobre la variante) y renderiza la página con él. */
    const measure = useCallback(async (label: string, variantText: string): Promise<{ after: CopyfitMetrics; previewUrl?: string; crop?: Proposal['crop'] }> => {
        const dd = d.current;
        const build = dd.getBuild();
        if (!build) throw new Error('No se puede medir en este modo.');
        const texts = { ...dd.getTexts(), [label]: variantText };
        const base = build(texts, { withFit: false });
        const path = Object.keys(build({ [label]: variantText }, { withFit: false }))[0];
        if (!path) throw new Error('No se encontró la historia de la nota.');
        const analysis = dd.getAnalysis();
        // Se mide con la MISMA receta de tipografía del ajuste vigente (sin buscar otra): así las líneas ganadas o perdidas son del cambio
        const res = (await copyfitStories(analysis.jobId, base, [path], { recipe: recipeOf(dd.store.getFit(normalizeTag(label))) }))[path];
        if (!res) throw new Error('El backend no devolvió la medida.');
        const metrics = res.after ?? res.before;
        if (!metrics) throw new Error('El backend no devolvió la medida.');
        let previewUrl: string | undefined;
        let crop: Proposal['crop'];
        try {
            const stories = { ...build(texts), [path]: res.applied ? applyFitToXml(base[path], fitFromResult(res)) : base[path] };
            const page = dd.getFrame(label)?.page ?? dd.pageIndex();
            const render = { pdf: false, marks: false, pages: [page], scale: 1.1, format: 'webp' as const };
            const out = await previewTexts(analysis.jobId, texts, () => dd.payload(texts), { render, stories });
            const pg = out.pages.find(p => p.index === page) ?? out.pages[0];
            const rel = pg?.pngClean || pg?.png;
            if (rel) previewUrl = assetUrl(rel);
            const rects = (dd.getFrame(label)?.rects ?? []).filter(r => r.page === page);
            if (pg && rects.length) {
                const pad = 14;
                crop = {
                    x0: Math.max(0, Math.min(...rects.map(r => r.bounds[0])) - pad), y0: Math.max(0, Math.min(...rects.map(r => r.bounds[1])) - pad),
                    x1: Math.min(pg.width, Math.max(...rects.map(r => r.bounds[2])) + pad), y1: Math.min(pg.height, Math.max(...rects.map(r => r.bounds[3])) + pad),
                    pageW: pg.width, pageH: pg.height,
                };
            }
        } catch { /* la previsualización es accesoria: la medida ya está */ }
        return { after: metrics, previewUrl, crop };
    }, []);

    const stepInter = useCallback(async (key: string, label: string, id: number, deficit: Deficit, text: string, cur: CopyfitMetrics): Promise<boolean> => {
        const dd = d.current;
        const rule = dd.getRule(key);
        const columns = dd.getFrame(label)?.columns ?? 1;
        const base: Proposal = { hash: textHash(text), deficit, kind: deficit.kind === 'short' ? 'inter-add' : 'inter-remove', busy: true, message: deficitMessage(deficit, 'inter') };
        if (deficit.kind === 'short') {
            const spot = chooseIntertitleSpot(text, rule, columns);
            if (!spot) return false;
            const max = Math.max(MIN_TITLE_MAX, rule?.max ?? 40);
            put(key, { ...base, spot, maxTitle: max, context: snippet(spot.nextText), phase: hasAiKey() ? 'Escribiendo el intertítulo con la IA…' : 'Midiendo con DesignCraft…' });
            let title = '', needsTitle = !hasAiKey(), error: string | undefined;
            if (hasAiKey()) {
                try {
                    title = cleanIntertitle(await generateText(buildIntertitlePrompt({ paragraph: spot.nextText, max, tone: dd.getAi()?.tone, glossary: dd.getAi()?.glossary })), max);
                    if (!title) needsTitle = true;
                } catch (e: any) { needsTitle = true; error = `La IA no pudo escribir el intertítulo (${String(e?.message || 'error').slice(0, 90)}): escríbelo tú.`; }
            }
            if (run.current[key] !== id) return true;
            patch(key, id, () => ({ title, needsTitle, error, phase: 'Midiendo con DesignCraft…' }));
            try {
                const m = await measure(label, insertIntertitle(text, spot.afterLine, title || placeholderTitle(max)));
                patch(key, id, () => ({ busy: false, phase: undefined, after: m.after, previewUrl: m.previewUrl, crop: m.crop, delta: linesDelta(cur, m.after), fits: fitsAfter(m.after) }));
            } catch (e: any) { patch(key, id, () => ({ busy: false, phase: undefined, error: e?.message || 'No se pudo medir la propuesta.' })); }
            return true;
        }
        const target = chooseIntertitleToRemove(text, rule, columns);
        if (!target) return false;
        put(key, { ...base, target, context: snippet(target.text), phase: 'Midiendo con DesignCraft…' });
        try {
            const m = await measure(label, removeLine(text, target.lineIndex));
            patch(key, id, () => ({ busy: false, phase: undefined, after: m.after, previewUrl: m.previewUrl, crop: m.crop, delta: linesDelta(cur, m.after), fits: fitsAfter(m.after) }));
        } catch (e: any) { patch(key, id, () => ({ busy: false, phase: undefined, error: e?.message || 'No se pudo medir la propuesta.' })); }
        return true;
    }, [measure, patch, put]);

    const stepAi = useCallback(async (key: string, label: string, id: number, deficit: Deficit, text: string, cur: CopyfitMetrics) => {
        const dd = d.current;
        const mode: AiMode = deficit.kind === 'short' ? 'add' : 'cut';
        const base: Proposal = { hash: textHash(text), deficit, kind: 'ai', mode, busy: true, message: deficitMessage(deficit, 'ai'), phase: 'Pidiendo cambios a la IA…' };
        put(key, base);
        try {
            const raw = await generateText(buildCutsPrompt({ text, mode, chars: deficit.chars, lines: deficit.lines, rule: dd.getRule(key), tone: dd.getAi()?.tone, glossary: dd.getAi()?.glossary }));
            if (run.current[key] !== id) return;
            const { valid, dropped } = splitValidChanges(text, parseAiChanges(raw), mode);
            if (valid.length === 0) {
                patch(key, id, () => ({ busy: false, phase: undefined, dropped: dropped.length, rows: [], error: 'La IA no propuso cambios aplicables. Pulsa «Ajustar» para reintentarlo o edita el texto a mano.' }));
                return;
            }
            const rows: ChangeRow[] = valid.map(change => ({ change, state: 'pending' }));
            patch(key, id, () => ({ rows, dropped: dropped.length, phase: 'Midiendo con DesignCraft…' }));
            try {
                const m = await measure(label, applyChanges(text, valid).text);
                patch(key, id, () => ({ busy: false, phase: undefined, after: m.after, previewUrl: m.previewUrl, crop: m.crop, delta: linesDelta(cur, m.after), fits: fitsAfter(m.after) }));
            } catch (e: any) { patch(key, id, () => ({ busy: false, phase: undefined, error: e?.message || 'No se pudo medir la propuesta.' })); }
        } catch (e: any) {
            patch(key, id, () => ({ busy: false, phase: undefined, error: e?.message || 'Error al consultar la IA' }));
        }
    }, [measure, patch, put]);

    /** Siguiente escalón desde `from` (0 = intertítulo, 1 = IA, 2 = nota manual). */
    const advance = useCallback(async (key: string, label: string, from: number, deficit: Deficit, cur: CopyfitMetrics) => {
        const id = (run.current[key] = (run.current[key] ?? 0) + 1);
        const text = d.current.store.get(key);
        if (from <= 0 && await stepInter(key, label, id, deficit, text, cur)) return;
        if (run.current[key] !== id) return;
        if (from <= 1 && hasAiKey()) { await stepAi(key, label, id, deficit, text, cur); return; }
        put(key, { hash: textHash(text), deficit, kind: 'manual', busy: false, message: deficitMessage(deficit, 'manual', hasAiKey()) });
    }, [put, stepAi, stepInter]);

    // Lo que se necesita para rechazar y pasar al siguiente escalón
    const ctxRef = useRef<Record<string, { label: string; cur: CopyfitMetrics }>>({});

    /** Tras Ajustar: si aún falta o sobra texto, propone el siguiente escalón. `metrics` = medida final del Ajustar. */
    const begin = useCallback((label: string, key: string, metrics: CopyfitMetrics | undefined, before?: CopyfitMetrics) => {
        const deficit = proposalDeficit(before, metrics);
        if (!deficit || !metrics) { run.current[key] = (run.current[key] ?? 0) + 1; put(key, null); return; }
        ctxRef.current[key] = { label, cur: metrics };
        void advance(key, label, 0, deficit, metrics);
    }, [advance, put]);

    const clear = useCallback((key: string) => { run.current[key] = (run.current[key] ?? 0) + 1; put(key, null); }, [put]);

    const finishAccept = useCallback(async (label: string) => {
        await d.current.refresh();
        await d.current.refit(label);
    }, []);

    const accept = useCallback(async (key: string, label: string) => {
        const p = live.current[key];
        if (!p || p.busy) return;
        const text = d.current.store.get(key);
        if (p.hash !== textHash(text)) { clear(key); return; }
        let next: string;
        if (p.kind === 'inter-add' && p.spot) {
            const title = (p.title ?? '').trim();
            if (!title) { put(key, { ...p, error: 'Escribe el texto del intertítulo antes de aceptar.' }); return; }
            next = insertIntertitle(text, p.spot.afterLine, title);
        } else if (p.kind === 'inter-remove' && p.target) next = removeLine(text, p.target.lineIndex);
        else return;
        clear(key);
        edit(label, next);
        await finishAccept(label);
    }, [clear, edit, finishAccept, put]);

    /** Rechazar: se pasa al siguiente escalón (IA) o a la nota manual. */
    const reject = useCallback((key: string, label: string) => {
        const p = live.current[key];
        const c = ctxRef.current[key];
        if (!p || !c) { clear(key); return; }
        void advance(key, c.label || label, p.kind === 'ai' || p.kind === 'manual' ? 2 : 1, p.deficit, c.cur);
    }, [advance, clear]);

    /** Cambia el texto del intertítulo y vuelve a medir. */
    const setTitle = useCallback((key: string, title: string) => {
        const p = live.current[key];
        if (p) put(key, { ...p, title });
    }, [put]);
    const remeasure = useCallback(async (key: string, label: string) => {
        const p = live.current[key];
        const c = ctxRef.current[key];
        if (!p || !c || p.kind !== 'inter-add' || !p.spot) return;
        const id = (run.current[key] = (run.current[key] ?? 0) + 1);
        const text = d.current.store.get(key);
        put(key, { ...p, busy: true, phase: 'Midiendo con DesignCraft…', error: undefined });
        try {
            const m = await measure(label, insertIntertitle(text, p.spot.afterLine, (p.title ?? '').trim() || placeholderTitle(p.maxTitle)));
            patch(key, id, () => ({ busy: false, phase: undefined, after: m.after, previewUrl: m.previewUrl, crop: m.crop, delta: linesDelta(c.cur, m.after), fits: fitsAfter(m.after) }));
        } catch (e: any) { patch(key, id, () => ({ busy: false, phase: undefined, error: e?.message || 'No se pudo medir la propuesta.' })); }
    }, [measure, patch, put]);

    /** C: acepta o rechaza cambios concretos; con todos decididos y alguno aceptado se vuelve a ajustar. */
    const decide = useCallback(async (key: string, label: string, which: number[] | 'all', accept: boolean) => {
        const p = live.current[key];
        if (!p || p.kind !== 'ai' || !p.rows || p.busy) return;
        const idxs = which === 'all' ? p.rows.map((r, i) => (r.state === 'pending' ? i : -1)).filter(i => i >= 0) : which;
        let text = d.current.store.get(key);
        const rows = p.rows.map(r => ({ ...r }));
        let errors = 0;
        if (accept) {
            for (const i of idxs) {
                const r = applyChanges(text, [rows[i].change]);
                if (r.applied) { text = r.text; rows[i].state = 'accepted'; } else errors++;
            }
        } else for (const i of idxs) rows[i].state = 'rejected';
        const left = rows.some(r => r.state === 'pending');
        const anyAccepted = rows.some(r => r.state === 'accepted');
        const nextP: Proposal = { ...p, rows, hash: textHash(text), error: errors ? 'Algún cambio ya no aplicaba (el texto cambió).' : p.error };
        if (accept && text !== d.current.store.get(key)) { put(key, nextP); edit(label, text); put(key, { ...nextP, hash: textHash(d.current.store.get(key)) }); } else put(key, nextP);
        if (!left) {
            if (anyAccepted) { clear(key); await finishAccept(label); }
            else put(key, { ...nextP, kind: 'manual', message: deficitMessage(p.deficit, 'manual', true) });
        }
    }, [clear, edit, finishAccept, put]);

    return { proposals, begin, clear, accept, reject, setTitle, remeasure, decide };
};

export type FitProposalApi = ReturnType<typeof useFitProposals>;

import React, { useEffect, useRef, useState } from 'react';
import { X, Sparkles, Loader2, Check, RotateCcw, Undo2, AlertCircle, AlignJustify } from 'lucide-react';
import type { AiConfig } from '../services/gemini';
import { generateText, hasAiKey } from '../services/gemini';
import {
    CountState, CountStatus, PpiLevel, buildAdjustPrompt, cleanAiText, insertCredit, isLeyendaLabel, planAdjust, validateProposal, toDisplayText, fromDisplayText, type TextEdit,
} from '../utils/pageEditor';
import { oversetTitle, type OversetView } from '../utils/overset';
import type { BalanceHint } from '../utils/copyfit';
import { detectAutoIntertitles, unpairedBoldInText, type IntertitleRule, toggleBold, toggleIntertitleLine, toggleNotIntertitleLine, toggleNotIntertitleAtLine } from '../utils/textMarkup';

const fmt = (n: number) => n.toLocaleString('es-CO');

const BAR: Record<CountState, string> = { empty: 'bg-gray-300', short: 'bg-amber-500', fit: 'bg-green-600', over: 'bg-red-600', unknown: 'bg-gray-400' };
export const PPI_STYLE: Record<PpiLevel, string> = { good: 'bg-green-600 text-white', warn: 'bg-amber-500 text-gray-900', low: 'bg-red-600 text-white' };


export interface FitState {
    busy: boolean;
    /** Hay un ajuste vigente para el texto actual. */
    hasFit: boolean;
    /** Ajuste obsoleto aplicado como aproximación ("≈ ajuste anterior"): el texto cambió desde Ajustar. */
    approx?: boolean;
    /** El ajuste está desactualizado o la nota no cuadra: el botón Ajustar se destaca. */
    needs?: boolean;
    canRun: boolean;
    /** Resultado de la última pulsación y si fue bueno (verde) o no (ámbar). */
    message?: string;
    ok?: boolean;
    /** Propuesta del escalón siguiente (intertítulo / IA), ya pintada, para el panel inferior de la galera. */
    proposal?: React.ReactNode;
    /** Resumen de una línea de esa propuesta (junto al botón). */
    proposalSummary?: string;
    onFit: () => void;
    onUndo: () => void;
}

/**
 * Botones de marcado: usan la sintaxis que entiende la inyección (utils/textMarkup): `**negrita**`, `=Intertítulo`,
 * `\No es intertítulo` y, en LEYENDA, `texto @@ crédito`. Operan sobre el textarea indicado (selección o línea del
 * cursor) y devuelven el texto nuevo por `onChange`.
 * `intertitleButton`: muestra "Intertítulo" (en la barra flotante solo si aplica: hay regla o varias líneas).
 */
export const MarkupButtons: React.FC<{
    label: string; text: string; intertitleRule: IntertitleRule | null; getTextarea: () => HTMLTextAreaElement | null; onChange: (text: string) => void;
    intertitleButton?: boolean; small?: boolean;
}> = ({ label, text, intertitleRule, getTextarea, onChange, intertitleButton = true, small }) => {
    const leyenda = isLeyendaLabel(label);
    const apply = (edit: (t: string, a: number, b: number) => TextEdit) => {
        const ta = getTextarea();
        // El textarea muestra los saltos forzados como "↵" + salto: la selección está en esas coordenadas
        const shown = toDisplayText(text);
        const r = edit(shown, ta?.selectionStart ?? shown.length, ta?.selectionEnd ?? shown.length);
        if (r.text !== shown) onChange(fromDisplayText(r.text));
        requestAnimationFrame(() => { ta?.focus(); ta?.setSelectionRange(r.selStart, r.selEnd); });
    };
    const btn = `${small ? 'px-2 py-1' : 'px-2.5 py-1.5'} rounded-lg text-xs font-bold bg-white border border-gray-300 text-gray-700 hover:bg-gray-50 focus-visible:ring-2 focus-visible:ring-indigo-600`;
    // Mantiene la selección del textarea al pulsar (mousedown no le quita el foco)
    const keep = (e: React.MouseEvent) => e.preventDefault();
    return (
        <div className="flex flex-wrap items-center gap-1.5" data-testid="markup-bar">
            <button type="button" className={btn} onMouseDown={keep} onClick={() => apply(toggleBold)}
                title="Pone la selección (o la palabra del cursor) en negrita: **texto**">Negrita</button>
            {!leyenda && intertitleButton && (
                <button type="button" className={btn} onMouseDown={keep} onClick={() => apply((t, a) => toggleIntertitleLine(t, a))}
                    title="Alterna el intertítulo de la línea del cursor: =Texto">Intertítulo</button>
            )}
            {!leyenda && intertitleRule != null && (
                <button type="button" className={btn} onMouseDown={keep} onClick={() => apply((t, a) => toggleNotIntertitleLine(t, a))}
                    title="La línea corta del cursor NO es intertítulo: \Texto">No es intertítulo</button>
            )}
            {leyenda && (
                <button type="button" className={btn} onMouseDown={keep} onClick={() => apply((t, a, b) => insertCredit(t, a, b))}
                    title="Separa el crédito de la foto: texto @@ crédito">Crédito de foto</button>
            )}
        </div>
    );
};

/** `**` sin pareja: se imprimen como texto. `compact`: una sola línea (barra flotante). */
export const UnpairedBold: React.FC<{ text: string; compact?: boolean }> = ({ text, compact }) => {
    const unpaired = unpairedBoldInText(text);
    if (unpaired.length === 0) return null;
    if (compact) {
        return (
            <span data-testid="unpaired-bold" role="note" title="Cierra la negrita con otro ** (si no, se imprimen como texto)"
                className="px-1.5 py-1 rounded-md bg-amber-100 border border-amber-300 text-[11px] font-bold text-amber-900 whitespace-nowrap">
                ** sin pareja ({unpaired.length})
            </span>
        );
    }
    return (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-2 space-y-0.5" data-testid="unpaired-bold" role="note">
            <div className="text-[10px] font-bold uppercase tracking-wider text-amber-900">
                ** sin pareja ({unpaired.length}): se imprimen como texto. Cierra la negrita con otro **
            </div>
            {unpaired.slice(0, 5).map(u => (
                <p key={`${u.lineIndex}:${u.offset}`} className="text-xs text-amber-900 truncate" title={u.line}>
                    Línea {u.lineIndex + 1}: «…<mark className="bg-amber-300 rounded px-0.5">**</mark>{u.line.slice(u.offset + 2, u.offset + 32)}»
                </p>
            ))}
        </div>
    );
};

/** Ayuda de la sintaxis, avisos de `**` sin pareja e intertítulos automáticos detectados (galera). */
export const MarkupNotes: React.FC<{
    label: string; text: string; intertitleRule: IntertitleRule | null; onChange: (text: string) => void;
}> = ({ label, text, intertitleRule, onChange }) => {
    const leyenda = isLeyendaLabel(label);
    const detected = leyenda ? [] : detectAutoIntertitles(text, intertitleRule);
    return (
        <div className="space-y-1" data-testid="markup-notes">
            <p className="text-[11px] text-gray-500" data-testid="markup-hint">
                Negrita: <code>**texto**</code>. {!leyenda && <>Intertítulo: <code>=Texto</code>. </>}
                {!leyenda && intertitleRule != null && <>Línea que no lo es: <code>\Texto</code>. </>}
                {leyenda && <>Crédito de foto: <code>texto @@ Foto: Autor</code>.</>}
            </p>
            <UnpairedBold text={text} />
            {detected.length > 0 && (
                <div className="rounded-lg border border-green-200 bg-green-50/60 p-2 space-y-1" data-testid="auto-intertitles">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-green-800">Intertítulos detectados ({detected.length}) · líneas que cumplen el GREP de la plantilla{intertitleRule?.max ? ` (hasta ${intertitleRule.max} caracteres)` : ''}</div>
                    <ul className="space-y-1">
                        {detected.map(d => (
                            <li key={d.lineIndex} className="flex items-center justify-between gap-2 text-xs text-gray-800">
                                <span className="truncate font-bold" title={d.text}>{d.text}</span>
                                <button type="button" className="shrink-0 px-2 py-0.5 rounded-md text-[11px] font-bold bg-white border border-gray-300 text-gray-700 hover:bg-gray-50"
                                    onClick={() => onChange(toggleNotIntertitleAtLine(text, d.lineIndex))}>No es intertítulo</button>
                            </li>
                        ))}
                    </ul>
                </div>
            )}
        </div>
    );
};

/** Aviso del texto desbordado (el resaltado rojo del cuadro de texto marca desde dónde no cabe). */
export const OversetNote: React.FC<{ overset: OversetView }> = ({ overset }) => (
    <div className="rounded-lg border border-red-300 bg-red-50 px-2.5 py-1.5 text-xs text-red-800" data-testid="overset-note" role="note">
        <span className="font-bold">{oversetTitle(overset)}.</span>{' '}
        {overset.from != null ? 'Lo resaltado en rojo es lo que no cabe en el marco.' : 'No se pudo señalar el punto de corte en este texto.'}
    </div>
);

/** Aviso de pocas palabras para cuadrar las columnas (ámbar: faltan; rojo: sobran), con el cálculo en el tooltip. */
export const BalanceBadge: React.FC<{ hint: BalanceHint; className?: string }> = ({ hint, className = '' }) => (
    <span data-testid="balance-hint" data-balance-kind={hint.kind} title={hint.title}
        className={`px-1.5 py-0.5 rounded font-bold whitespace-nowrap ${hint.kind === 'short' ? 'bg-amber-300 text-gray-900' : 'bg-red-700 text-white'} ${hint.approx ? 'italic opacity-90' : ''} ${className}`}>{hint.label}</span>
);

export const Meter: React.FC<{ status: CountStatus; threshold: number; compact?: boolean; dense?: boolean; hint?: BalanceHint | null }> = ({ status: st, threshold, compact, dense, hint }) => {
    const pct = st.fillPct != null ? Math.min(100, st.fillPct) : 0;
    const msg = st.state === 'over'
        ? (st.overChars > 0 ? `sobran ${fmt(st.overChars)} car` : `sobran ${fmt(st.overWords)} pal`)
        : st.state === 'short' && st.capacityChars != null
            ? `faltan ${fmt(Math.max(0, Math.ceil(st.capacityChars * threshold) - st.chars))} car`
            : st.state === 'fit' ? 'cabe' : st.state === 'empty' ? 'vacío' : 'sin medir';
    if (dense) {
        // Una línea para la barra flotante: car/pal y lo que sobra o falta, en color
        return (
            <span className="flex items-center gap-1.5 text-[11px] font-bold text-gray-600 whitespace-nowrap" data-testid="meter" title={`${fmt(st.words)} pal${st.capacityWords != null ? ` / ${fmt(st.capacityWords)}` : ''}`}>
                <span>{st.estimated && '≈ '}{fmt(st.chars)}{st.capacityChars != null ? `/${fmt(st.capacityChars)}` : ''} car · {fmt(st.words)}{st.capacityWords != null ? `/${fmt(st.capacityWords)}` : ''} pal</span>
                <span className={st.state === 'over' ? 'text-red-600' : st.state === 'short' ? 'text-amber-600' : st.state === 'fit' ? 'text-green-700' : 'text-gray-400'}>{msg}</span>
                {hint && <BalanceBadge hint={hint} className="text-[11px]" />}
            </span>
        );
    }
    return (
        <div className="space-y-1" data-testid="meter">
            {!compact && (
                <div className="h-2 rounded-full bg-gray-200 overflow-hidden" role="progressbar" aria-label="Llenado del marco"
                    aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
                    <div className={`h-full ${BAR[st.state]} transition-all`} style={{ width: `${pct}%` }} />
                </div>
            )}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs font-bold text-gray-600">
                <span>{st.estimated && '≈ '}{st.fillPct != null ? `${st.fillPct}%` : '—'}</span>
                <span>{fmt(st.chars)}{st.capacityChars != null ? ` / ${fmt(st.capacityChars)}` : ''} car</span>
                <span>{fmt(st.words)}{st.capacityWords != null ? ` / ${fmt(st.capacityWords)}` : ''} pal</span>
                <span className={st.state === 'over' ? 'text-red-600' : st.state === 'short' ? 'text-amber-600' : st.state === 'fit' ? 'text-green-700' : 'text-gray-400'}>{msg}</span>
                {hint && <BalanceBadge hint={hint} className="text-xs" />}
            </div>
        </div>
    );
};

type Proposal = { text: string; issues: string[]; ok: boolean; status: CountStatus };

export const FitBox: React.FC<{ fit: FitState; inline?: boolean }> = ({ fit, inline }) => (
    <div className={inline ? 'flex flex-wrap items-center gap-x-3 gap-y-1' : 'space-y-2 rounded-xl border border-gray-200 bg-gray-50/70 p-3'} data-testid="fit-box">
        <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={fit.onFit} disabled={fit.busy || !fit.canRun} data-testid="fit-run"
                className={`px-3 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 text-white disabled:opacity-40 transition-all active:scale-95 ${fit.needs ? 'bg-indigo-600 hover:bg-indigo-700 ring-2 ring-amber-400' : 'bg-gray-800 hover:bg-gray-900'}`}
                data-needs={fit.needs ? '1' : undefined}
                title="Ajusta sin cambiar el texto ni el cuerpo de letra: primero tracking uniforme en toda la nota (±0,01 em) y retoque por párrafo, luego escala horizontal 98-102 % y reglas de líneas juntas más laxas donde hay un hueco. Si aún falta o sobra texto propone un intertítulo y, después, cambios con IA">
                {fit.busy ? <Loader2 size={14} className="animate-spin" /> : <AlignJustify size={14} />} Ajustar
            </button>
            {(fit.hasFit || fit.approx) && (
                <button type="button" onClick={fit.onUndo} disabled={fit.busy} data-testid="fit-undo"
                    className="px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1 bg-white border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-40">
                    <Undo2 size={13} /> Deshacer ajuste
                </button>
            )}
        </div>
        {fit.busy && <p className="text-xs text-gray-700 font-bold flex items-center gap-1.5" role="status"><Loader2 size={12} className="animate-spin" /> Probando tracking, escala y líneas juntas…</p>}
        {!fit.busy && fit.message && (
            <p className={`text-xs font-bold ${fit.ok ? 'text-green-700' : 'text-amber-800'}`} role="status" data-testid="fit-message">{fit.message}</p>
        )}
        {!fit.busy && fit.proposalSummary && <p className="text-xs font-black text-indigo-800" data-testid="fit-next-step">{fit.proposalSummary}</p>}
        {!fit.hasFit && fit.approx && (
            <p className="text-xs font-bold text-amber-800" role="status" data-testid="fit-approx-note">
                {fit.busy ? '≈ ajuste anterior: ajustando…' : '≈ ajuste anterior: el texto cambió desde Ajustar; pulsa Ajustar para recalcularlo.'}
            </p>
        )}
        {!fit.busy && !fit.message && fit.hasFit && <p className="text-xs font-bold text-green-700" role="status">Ajuste aplicado al texto actual.</p>}
    </div>
);

export const AiAdjust: React.FC<{
    label: string; text: string; status: CountStatus; fillThreshold: number; aiConfig?: AiConfig;
    onApply: (text: string) => void;
}> = ({ label, text, status, fillThreshold, aiConfig, onApply }) => {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [proposal, setProposal] = useState<Proposal | null>(null);
    const [undo, setUndo] = useState<string | null>(null);
    const runId = useRef(0);
    const plan = planAdjust(text, status.capacityChars, status.capacityWords, fillThreshold);

    // Un texto distinto invalida la propuesta anterior (se calculó sobre otro texto)
    const baseRef = useRef(text);
    useEffect(() => {
        if (baseRef.current !== text && proposal && !busy) { setProposal(null); }
        baseRef.current = text;
    }, [text]); // eslint-disable-line react-hooks/exhaustive-deps
    useEffect(() => () => { runId.current++; }, []);

    const run = async () => {
        if (plan.action !== 'shorten' && plan.action !== 'lengthen') return;
        if (!hasAiKey()) { setError('No hay clave de IA configurada (VITE_DEEPSEEK_API_KEY o GEMINI_API_KEY en .env).'); return; }
        const id = ++runId.current;
        const original = text;
        setBusy(true); setError(null); setProposal(null);
        try {
            const prompt = buildAdjustPrompt({
                text: original, label, action: plan.action, target: plan.target!, capacityChars: status.capacityChars!,
                capacityWords: status.capacityWords, tone: aiConfig?.tone, glossary: aiConfig?.glossary,
            });
            const out = cleanAiText(await generateText(prompt));
            if (id !== runId.current) return;
            const check = validateProposal(out, original, status.capacityChars, status.capacityWords, fillThreshold);
            setProposal({ text: out, issues: check.issues, ok: check.ok, status: check.status });
        } catch (e: any) {
            if (id === runId.current) setError(e?.message || 'Error al consultar la IA');
        } finally {
            if (id === runId.current) setBusy(false);
        }
    };

    const accept = () => {
        if (!proposal) return;
        setUndo(text);
        onApply(proposal.text);
        setProposal(null);
    };

    const verb = plan.action === 'shorten' ? 'Acortar' : plan.action === 'lengthen' ? 'Alargar' : 'Ajustar';
    const canRun = (plan.action === 'shorten' || plan.action === 'lengthen') && !busy;

    return (
        <div className="space-y-2 rounded-xl border border-indigo-100 bg-indigo-50/50 p-3">
            <div className="flex items-center justify-between gap-2">
                <button type="button" onClick={run} disabled={!canRun}
                    className="px-3 py-2 rounded-lg text-xs font-bold flex items-center gap-1.5 bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-40 transition-all active:scale-95"
                    title={plan.action === 'shorten' || plan.action === 'lengthen' ? `Reescribir con IA: ${verb.toLowerCase()} el texto a ~${plan.target} caracteres` : plan.message}>
                    {busy ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />} Reescribir con IA
                </button>
                <span className="text-[11px] text-gray-500 text-right">
                    {plan.action === 'shorten' || plan.action === 'lengthen' ? `${verb} a ~${fmt(plan.target!)} car` : ''}
                </span>
            </div>
            {(plan.action === 'ok' || plan.action === 'unknown' || plan.action === 'too-short') && !proposal && !busy && (
                <p className="text-xs text-gray-600" role="note">{plan.message}</p>
            )}
            {busy && <p className="text-xs text-indigo-700 font-bold flex items-center gap-1.5" role="status"><Loader2 size={12} className="animate-spin" /> Consultando a la IA…</p>}
            {error && (
                <p className="text-xs text-red-700 font-bold flex items-start gap-1.5" role="alert"><AlertCircle size={13} className="shrink-0 mt-0.5" /> {error}</p>
            )}
            {proposal && (
                <div className="space-y-2" data-testid="proposal">
                    <div className="grid grid-cols-1 gap-2">
                        <div>
                            <div className="text-[10px] font-bold uppercase tracking-wider text-gray-400 mb-0.5">Actual · {fmt(status.chars)} car</div>
                            <div className="text-xs text-gray-600 bg-white/70 border border-gray-200 rounded-lg p-2 max-h-28 overflow-auto whitespace-pre-wrap">{text}</div>
                        </div>
                        <div>
                            <div className="text-[10px] font-bold uppercase tracking-wider text-indigo-600 mb-0.5">Propuesta · {fmt(proposal.status.chars)}{status.capacityChars != null ? ` / ${fmt(status.capacityChars)}` : ''} car · {fmt(proposal.status.words)} pal</div>
                            <div className={`text-sm text-gray-900 bg-white border-2 rounded-lg p-2 max-h-40 overflow-auto whitespace-pre-wrap ${proposal.status.state === 'over' ? 'border-red-400' : 'border-indigo-300'}`}>{proposal.text}</div>
                        </div>
                    </div>
                    <Meter status={proposal.status} threshold={fillThreshold} compact />
                    {proposal.issues.map((m, i) => <p key={i} className={`text-xs font-bold ${proposal.ok ? 'text-amber-700' : 'text-red-700'}`} role="note">{m}</p>)}
                    <div className="flex gap-2">
                        <button type="button" onClick={accept} disabled={!proposal.text.trim()}
                            className="px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1 bg-green-600 text-white hover:bg-green-700 disabled:opacity-40">
                            <Check size={13} /> Aceptar
                        </button>
                        <button type="button" onClick={() => setProposal(null)}
                            className="px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1 bg-white border border-gray-300 text-gray-700 hover:bg-gray-50">
                            <X size={13} /> Descartar
                        </button>
                        <button type="button" onClick={run} disabled={busy}
                            className="px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1 bg-white border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-40">
                            <RotateCcw size={13} /> Reintentar
                        </button>
                    </div>
                </div>
            )}
            {undo != null && !proposal && (
                <button type="button" onClick={() => { onApply(undo); setUndo(null); }}
                    className="px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1 bg-white border border-gray-300 text-gray-700 hover:bg-gray-50">
                    <Undo2 size={13} /> Deshacer (volver al texto anterior)
                </button>
            )}
        </div>
    );
};

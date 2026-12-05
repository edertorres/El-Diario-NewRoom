import React, { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, X, Sparkles, Loader2, Check, RotateCcw, Undo2, ImagePlus, Replace, AlertCircle } from 'lucide-react';
import type { UploadedImage } from '../types';
import type { AiConfig } from '../services/gemini';
import { generateText, hasAiKey } from '../services/gemini';
import {
    CountState, CountStatus, PanelItem, PhotoCaption, PpiLevel, buildAdjustPrompt, classifyPpi, cleanAiText, planAdjust, validateProposal,
} from '../utils/pageEditor';

const fmt = (n: number) => n.toLocaleString('es-CO');

const BAR: Record<CountState, string> = { short: 'bg-amber-500', fit: 'bg-green-600', over: 'bg-red-600', unknown: 'bg-gray-400' };
const PPI_STYLE: Record<PpiLevel, string> = { good: 'bg-green-600 text-white', warn: 'bg-amber-500 text-gray-900', low: 'bg-red-600 text-white' };

export interface PanelCaption extends PhotoCaption {
    text: string;
    status: CountStatus;
    onChange: (text: string) => void;
}

interface FramePanelProps {
    item: PanelItem;
    index: number;
    total: number;
    onPrev?: () => void;
    onNext?: () => void;
    onClose: () => void;
    /** Texto (marcos de texto): mismo borrador que el marco de la página. */
    text: string;
    onTextChange: (text: string) => void;
    status: CountStatus;
    fillThreshold: number;
    aiConfig?: AiConfig;
    /** Fotos */
    photo?: UploadedImage;
    ppi?: number | null;
    pxSize?: { w: number; h: number } | null;
    onPickPhoto?: () => void;
    onDropFile?: (files: FileList | File[] | null | undefined) => void;
    onRemovePhoto?: () => void;
    captions?: PanelCaption[];
    /** Estilo de hoja inferior en pantallas estrechas. */
    narrow: boolean;
    width: number;
    onResizeStart?: (e: React.PointerEvent) => void;
}

const Meter: React.FC<{ status: CountStatus; threshold: number; compact?: boolean }> = ({ status: st, threshold, compact }) => {
    const pct = st.fillPct != null ? Math.min(100, st.fillPct) : 0;
    const msg = st.state === 'over'
        ? (st.overChars > 0 ? `sobran ${fmt(st.overChars)} car` : `sobran ${fmt(st.overWords)} pal`)
        : st.state === 'short' && st.capacityChars != null
            ? `faltan ${fmt(Math.max(0, Math.ceil(st.capacityChars * threshold) - st.chars))} car`
            : st.state === 'fit' ? 'cabe' : 'sin medir';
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
            </div>
        </div>
    );
};

type Proposal = { text: string; issues: string[]; ok: boolean; status: CountStatus };

const AiAdjust: React.FC<{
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
                    title={plan.action === 'shorten' || plan.action === 'lengthen' ? `${verb} el texto a ~${plan.target} caracteres con IA` : plan.message}>
                    {busy ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />} Ajustar a la medida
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

export const FramePanel: React.FC<FramePanelProps> = ({
    item, index, total, onPrev, onNext, onClose, text, onTextChange, status, fillThreshold, aiConfig,
    photo, ppi, pxSize, onPickPhoto, onDropFile, onRemovePhoto, captions = [], narrow, width, onResizeStart,
}) => {
    const taRef = useRef<HTMLTextAreaElement>(null);
    const rootRef = useRef<HTMLElement>(null);
    const [drag, setDrag] = useState(false);

    // Foco al abrir / al cambiar de marco
    useEffect(() => {
        if (item.kind === 'text') taRef.current?.focus();
        else rootRef.current?.focus();
    }, [item.kind, item.label]);

    const onKey = (e: React.KeyboardEvent) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); return; }
        // Tab / Shift+Tab conservan su función normal (moverse por los controles del panel);
        // entre marcos se navega solo con Alt+↓/↑ y los botones ◀ ▶
        const next = e.altKey && e.key === 'ArrowDown';
        const prev = e.altKey && e.key === 'ArrowUp';
        if (next && onNext) { e.preventDefault(); onNext(); }
        else if (prev && onPrev) { e.preventDefault(); onPrev(); }
    };

    const style: React.CSSProperties = narrow ? {} : { width };
    return (
        <aside
            ref={rootRef}
            tabIndex={-1}
            role="complementary"
            aria-label={`Edición del marco ${item.label}`}
            onKeyDown={onKey}
            style={style}
            className={`bg-white flex flex-col min-h-0 shadow-2xl outline-none border-gray-200
                ${narrow ? 'fixed inset-x-0 bottom-0 top-14 z-[60] rounded-t-2xl border-t' : 'relative shrink-0 border-l'}`}
        >
            {!narrow && onResizeStart && (
                <div onPointerDown={onResizeStart} role="separator" aria-orientation="vertical" aria-label="Cambiar el ancho del panel"
                    className="absolute -left-1 top-0 bottom-0 w-2 cursor-col-resize hover:bg-indigo-200/60 z-10" />
            )}
            <header className="flex items-center gap-2 px-4 py-3 border-b border-gray-200 shrink-0">
                <div className="min-w-0 flex-1">
                    <div className="text-[10px] font-bold uppercase tracking-widest text-gray-400">{item.kind === 'photo' ? 'Foto' : 'Texto'}</div>
                    <h3 className="text-base font-black text-gray-900 truncate" title={item.label}>{item.label}</h3>
                </div>
                <div className="flex items-center gap-1">
                    <button type="button" onClick={onPrev} disabled={!onPrev} title="Marco anterior (Alt+↑)" aria-label="Marco anterior"
                        className="p-1.5 rounded-lg text-gray-600 hover:bg-gray-100 disabled:opacity-30"><ChevronLeft size={16} /></button>
                    <span className="text-xs font-bold text-gray-700 min-w-[44px] text-center" aria-live="polite">{index + 1} / {total}</span>
                    <button type="button" onClick={onNext} disabled={!onNext} title="Marco siguiente (Alt+↓)" aria-label="Marco siguiente"
                        className="p-1.5 rounded-lg text-gray-600 hover:bg-gray-100 disabled:opacity-30"><ChevronRight size={16} /></button>
                    <button type="button" onClick={onClose} title="Cerrar panel (Esc)" aria-label="Cerrar panel"
                        className="p-1.5 rounded-lg text-gray-500 hover:bg-gray-100 ml-1"><X size={16} /></button>
                </div>
            </header>

            <div className="flex-1 overflow-y-auto p-4 space-y-4">
                {item.kind === 'text' ? (
                    <>
                        <textarea
                            ref={taRef}
                            value={text}
                            onChange={e => onTextChange(e.target.value)}
                            spellCheck
                            lang="es"
                            aria-label={`Texto de ${item.label} (panel)`}
                            className="w-full min-h-[200px] h-64 resize-y p-3 rounded-xl border-2 border-gray-200 focus:border-indigo-500 outline-none font-sans text-gray-900 leading-relaxed"
                            style={{ fontSize: 16 }}
                        />
                        <Meter status={status} threshold={fillThreshold} />
                        <AiAdjust key={item.label} label={item.label} text={text} status={status} fillThreshold={fillThreshold} aiConfig={aiConfig} onApply={onTextChange} />
                    </>
                ) : (
                    <>
                        <div
                            onDragOver={e => { if (Array.from(e.dataTransfer.types).includes('Files')) { e.preventDefault(); setDrag(true); } }}
                            onDragLeave={() => setDrag(false)}
                            onDrop={e => { e.preventDefault(); setDrag(false); onDropFile?.(e.dataTransfer.files); }}
                            className={`rounded-xl border-2 border-dashed flex items-center justify-center min-h-[220px] overflow-hidden bg-gray-50 ${drag ? 'border-indigo-600 bg-indigo-50' : 'border-gray-300'}`}
                        >
                            {photo?.preview ? (
                                <img src={photo.preview} alt={`Foto de ${item.label}: ${photo.file.name}`} className="max-w-full max-h-[50vh] object-contain" />
                            ) : photo ? (
                                <span className="text-sm text-gray-600 font-bold p-4">{photo.file.name}</span>
                            ) : (
                                <button type="button" onClick={onPickPhoto} className="flex flex-col items-center gap-2 text-indigo-700 font-bold text-sm p-6">
                                    <ImagePlus size={28} /> Suelta una imagen aquí o elige una
                                </button>
                            )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                            {photo && (
                                <>
                                    <button type="button" onClick={onPickPhoto} className="px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1 bg-white border border-gray-300 text-indigo-700 hover:bg-gray-50"><Replace size={13} /> Cambiar</button>
                                    <button type="button" onClick={onRemovePhoto} className="px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1 bg-white border border-gray-300 text-red-600 hover:bg-gray-50"><X size={13} /> Quitar</button>
                                </>
                            )}
                            {photo && ppi != null && (
                                <span className={`px-2 py-1 rounded text-[11px] leading-none font-bold ${PPI_STYLE[classifyPpi(ppi)]}`}
                                    title={pxSize ? `${pxSize.w}×${pxSize.h} px` : undefined}>{Math.round(ppi)} ppp</span>
                            )}
                            {photo && <span className="text-xs text-gray-500 truncate" title={photo.file.name}>{photo.file.name}</span>}
                        </div>
                        {captions.map(c => (
                            <div key={c.label} className="space-y-1.5" data-testid={`caption-${c.label}`}>
                                <label className="text-[11px] font-bold uppercase tracking-wider text-gray-500" htmlFor={`cap-${c.label}`}>
                                    {c.role === 'leyenda' ? 'Leyenda' : 'Crédito'} · {c.label}
                                </label>
                                <textarea id={`cap-${c.label}`} value={c.text} onChange={e => c.onChange(e.target.value)} spellCheck lang="es"
                                    aria-label={`Texto de ${c.label}`} rows={3}
                                    className="w-full resize-y p-2.5 rounded-xl border-2 border-gray-200 focus:border-indigo-500 outline-none text-gray-900" style={{ fontSize: 16 }} />
                                <Meter status={c.status} threshold={fillThreshold} compact />
                            </div>
                        ))}
                    </>
                )}
            </div>
        </aside>
    );
};

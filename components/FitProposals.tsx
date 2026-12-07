import React from 'react';
import { Check, Loader2, Sparkles, X, AlertCircle, ListPlus, ListMinus } from 'lucide-react';
import type { Proposal } from './useFitProposals';
import { diffSpan } from '../utils/fitSteps';

export interface FitProposalHandlers {
    onAccept: () => void;
    onReject: () => void;
    onTitle: (title: string) => void;
    onRemeasure: () => void;
    onDecide: (which: number[] | 'all', accept: boolean) => void;
}

const lines = (n: number) => `${Math.abs(n)} ${Math.abs(n) === 1 ? 'línea' : 'líneas'}`;

/** Resultado medido de la propuesta: "Ocupa 2 líneas más: cuadra" / "Ocupa 2 líneas menos: aún sobran". */
const Outcome: React.FC<{ p: Proposal }> = ({ p }) => {
    if (p.delta == null || !p.after) return null;
    const move = p.delta === 0 ? 'No cambia las líneas' : p.delta > 0 ? `El texto ocupa ${lines(p.delta)} más` : `El texto ocupa ${lines(p.delta)} menos`;
    const rest = p.fits ? 'cuadra' : p.after.overset > 0 ? `aún sobran ~${Math.max(1, p.after.overLines)} ${p.after.overLines === 1 ? 'línea' : 'líneas'}` : p.after.emptyLast > 0 ? `aún faltan ~${p.after.emptyLast} ${p.after.emptyLast === 1 ? 'línea' : 'líneas'}` : 'sin huecos';
    return <p className={`text-xs font-bold ${p.fits ? 'text-green-700' : 'text-amber-800'}`} data-testid="proposal-outcome">{move} (medido con DesignCraft): {rest}.</p>;
};

const Preview: React.FC<{ p: Proposal; compact?: boolean }> = ({ p, compact }) => {
    if (!p.previewUrl) return null;
    const c = p.crop;
    const cw = c ? c.x1 - c.x0 : 0, ch = c ? c.y1 - c.y0 : 0;
    return (
        <figure className="space-y-0.5" data-testid="proposal-preview">
            {c && cw > 0 && ch > 0 ? (
                // la nota ampliada: la página renderizada recortada alrededor de sus marcos
                <div className="relative w-full overflow-hidden rounded-lg border border-gray-300 bg-white mx-auto" style={{ paddingBottom: `${Math.min(ch / cw * 100, compact ? 90 : 160)}%` }}>
                    <img src={p.previewUrl} alt="Previsualización de la nota con el cambio propuesto" className="absolute max-w-none select-none"
                        style={{ width: `${c.pageW / cw * 100}%`, left: `${-c.x0 / cw * 100}%`, top: `${-c.y0 / Math.min(ch, cw * (compact ? 0.9 : 1.6)) * 100}%` }} draggable={false} />
                </div>
            ) : (
                <img src={p.previewUrl} alt="Previsualización de la página con el cambio propuesto" className={`rounded-lg border border-gray-300 bg-white object-contain w-full ${compact ? 'max-h-40' : 'max-h-96'}`} />
            )}
            <figcaption className="text-[10px] font-bold uppercase tracking-wider text-gray-400">Previsualización con el cambio</figcaption>
        </figure>
    );
};

const Diff: React.FC<{ original: string; proposed: string }> = ({ original, proposed }) => {
    const d = diffSpan(original, proposed);
    return (
        <span className="text-xs text-gray-800 leading-relaxed" data-testid="change-diff">
            <span className="text-gray-400">…{d.prefix.slice(-40)}</span>
            {d.del && <del className="bg-red-100 text-red-800 decoration-red-500" data-testid="diff-del">{d.del}</del>}
            {d.add && <ins className="bg-green-100 text-green-800 no-underline font-bold" data-testid="diff-add">{d.add}</ins>}
            <span className="text-gray-400">{d.suffix.slice(0, 40)}…</span>
        </span>
    );
};

/**
 * Propuesta del escalón siguiente de "Ajustar" (B: intertítulo; C: IA a medida): mensaje, medida con DesignCraft,
 * previsualización y aceptar/rechazar. `compact`: versión para espacios pequeños (previsualización más baja, sin ayudas).
 */
export const FitProposals: React.FC<{ p: Proposal; h: FitProposalHandlers; compact?: boolean }> = ({ p, h, compact }) => {
    const isInter = p.kind === 'inter-add' || p.kind === 'inter-remove';
    return (
        <div className="rounded-xl border border-indigo-200 bg-indigo-50/50 p-3 space-y-2" data-testid="fit-proposal" data-proposal-kind={p.kind} role="group" aria-label="Propuesta de Ajustar">
            <p className="text-xs font-black text-indigo-900 flex items-start gap-1.5" data-testid="proposal-message">
                {p.kind === 'ai' ? <Sparkles size={13} className="shrink-0 mt-0.5" /> : p.kind === 'inter-remove' ? <ListMinus size={13} className="shrink-0 mt-0.5" /> : <ListPlus size={13} className="shrink-0 mt-0.5" />}
                <span>{p.message}</span>
            </p>
            {p.busy && <p className="text-xs text-indigo-700 font-bold flex items-center gap-1.5" role="status"><Loader2 size={12} className="animate-spin" /> {p.phase || 'Calculando…'}</p>}
            {p.error && <p className="text-xs text-amber-800 font-bold flex items-start gap-1.5" role="alert"><AlertCircle size={13} className="shrink-0 mt-0.5" /> {p.error}</p>}

            {isInter && (
                <div className="space-y-2">
                    {p.kind === 'inter-add' && (
                        <>
                            <p className="text-xs text-gray-700">Se añadiría un intertítulo antes de: <span className="italic">«{p.context}»</span></p>
                            <div className="flex flex-wrap items-center gap-2">
                                <label className="sr-only" htmlFor="inter-title">Texto del intertítulo</label>
                                <input id="inter-title" data-testid="proposal-title" value={p.title ?? ''} maxLength={p.maxTitle} disabled={p.busy}
                                    onChange={e => h.onTitle(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); h.onRemeasure(); } }}
                                    placeholder={p.needsTitle ? 'Escribe el intertítulo' : undefined}
                                    className={`flex-1 min-w-[180px] rounded-lg border bg-white px-2 py-1 text-xs font-bold text-gray-900 outline-none focus:border-indigo-500 ${p.needsTitle && !(p.title ?? '').trim() ? 'border-amber-400' : 'border-gray-300'}`} />
                                <button type="button" onClick={h.onRemeasure} disabled={p.busy} data-testid="proposal-remeasure"
                                    className="px-2 py-1 rounded-lg text-[11px] font-bold bg-white border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-40">Actualizar previsualización</button>
                            </div>
                            <p className="text-[11px] text-gray-500">{p.needsTitle ? 'Sin texto de la IA: escríbelo tú. ' : 'Texto propuesto por la IA, puedes cambiarlo. '}Hasta {p.maxTitle} caracteres (regla de la plantilla). Se inserta como <code>=Intertítulo</code>.</p>
                        </>
                    )}
                    {p.kind === 'inter-remove' && <p className="text-xs text-gray-700">Se quitaría el intertítulo: <span className="font-bold">«{p.context}»</span> (el más cercano a otro o de la columna con más intertítulos).</p>}
                    <Outcome p={p} />
                </div>
            )}

            {p.kind === 'ai' && p.rows && p.rows.length > 0 && (
                <div className="space-y-2">
                    <ul className="space-y-1.5" data-testid="ai-changes">
                        {p.rows.map((r, i) => (
                            <li key={i} data-state={r.state} className={`rounded-lg border bg-white p-2 flex items-start gap-2 ${r.state === 'accepted' ? 'border-green-300' : r.state === 'rejected' ? 'border-gray-200 opacity-60' : 'border-gray-200'}`}>
                                <div className="flex-1 min-w-0 space-y-0.5">
                                    <div className="text-[10px] font-bold uppercase tracking-wider text-gray-400">Línea {r.change.paragraph + 1} · {Array.from(r.change.proposed).length - Array.from(r.change.original).length > 0 ? '+' : ''}{Array.from(r.change.proposed).length - Array.from(r.change.original).length} car</div>
                                    <Diff original={r.change.original} proposed={r.change.proposed} />
                                </div>
                                {r.state === 'pending' ? (
                                    <div className="flex gap-1 shrink-0">
                                        <button type="button" onClick={() => h.onDecide([i], true)} disabled={p.busy} data-testid="change-accept" aria-label="Aceptar este cambio"
                                            className="p-1 rounded-md bg-green-600 text-white hover:bg-green-700 disabled:opacity-40"><Check size={13} /></button>
                                        <button type="button" onClick={() => h.onDecide([i], false)} disabled={p.busy} data-testid="change-reject" aria-label="Rechazar este cambio"
                                            className="p-1 rounded-md bg-white border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-40"><X size={13} /></button>
                                    </div>
                                ) : <span className={`text-[11px] font-bold shrink-0 ${r.state === 'accepted' ? 'text-green-700' : 'text-gray-500'}`}>{r.state === 'accepted' ? 'Aceptado' : 'Rechazado'}</span>}
                            </li>
                        ))}
                    </ul>
                    {p.rows.some(r => r.state === 'pending') && (
                        <div className="flex flex-wrap gap-2">
                            <button type="button" onClick={() => h.onDecide('all', true)} disabled={p.busy} data-testid="changes-accept-all"
                                className="px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1 bg-green-600 text-white hover:bg-green-700 disabled:opacity-40"><Check size={13} /> Aceptar todos</button>
                            <button type="button" onClick={() => h.onDecide('all', false)} disabled={p.busy} data-testid="changes-reject-all"
                                className="px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1 bg-white border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-40"><X size={13} /> Rechazar todos</button>
                        </div>
                    )}
                    <Outcome p={p} />
                    {!!p.dropped && <p className="text-[11px] text-gray-500">{p.dropped} {p.dropped === 1 ? 'cambio descartado' : 'cambios descartados'} por no ser aplicables (tramo inexistente, marcado roto o cifras nuevas).</p>}
                </div>
            )}

            {isInter && (
                <div className="flex flex-wrap gap-2">
                    <button type="button" onClick={h.onAccept} disabled={p.busy || (p.kind === 'inter-add' && !(p.title ?? '').trim())} data-testid="proposal-accept"
                        className="px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1 bg-green-600 text-white hover:bg-green-700 disabled:opacity-40"><Check size={13} /> {p.kind === 'inter-add' ? 'Añadir intertítulo' : 'Quitar intertítulo'}</button>
                    <button type="button" onClick={h.onReject} disabled={p.busy} data-testid="proposal-reject"
                        className="px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1 bg-white border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-40"><X size={13} /> Rechazar</button>
                </div>
            )}
            <Preview p={p} compact={compact} />
        </div>
    );
};

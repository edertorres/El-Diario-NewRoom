import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft, Grid3x3, Loader2, Redo2, Save, Undo2, Wand2, X, ZoomIn, ZoomOut, Trash2 } from 'lucide-react';
import { assetUrl } from '../services/previewApi';
import type { LayoutAd, LayoutFrame, LayoutResult, LayoutSession } from '../services/layoutApi';
import {
    canRedo, canUndo, dragResult, emptyHistory, oversetLabel, pushMerged, pushOp, pxToPt, rectToPercent, redoOp, reviewLabel, undoOp,
    type Handle, type LayoutOp, type OpHistory, type Rect, type Side,
} from '../utils/layoutMath';

interface Props {
    session: LayoutSession;
    /** "07. ES NOTICIA · lunes 7 de diciembre". */
    title: string;
    /** Nombre de la plantilla de partida (de la carpeta o de la galería). */
    baseName: string;
    /** Avisos de la carpeta que no se pudieron descargar. */
    adsFailed?: string[];
    /** Sube el .designcraft a la carpeta de la página y actualiza el registro; lanza si falla. */
    onSave: (blob: Blob, placed: string[]) => Promise<void>;
    onExit: () => void;
}

const DEBOUNCE_MS = 350;
const CM = 2.54 / 72;
const cm = (pt: number) => (pt * CM).toLocaleString('es-CO', { maximumFractionDigits: 1 });
const HANDLES: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
const HANDLE_POS: Record<string, React.CSSProperties> = {
    nw: { left: 0, top: 0, cursor: 'nwse-resize' }, n: { left: '50%', top: 0, cursor: 'ns-resize' }, ne: { left: '100%', top: 0, cursor: 'nesw-resize' },
    e: { left: '100%', top: '50%', cursor: 'ew-resize' }, se: { left: '100%', top: '100%', cursor: 'nwse-resize' }, s: { left: '50%', top: '100%', cursor: 'ns-resize' },
    sw: { left: 0, top: '100%', cursor: 'nesw-resize' }, w: { left: 0, top: '50%', cursor: 'ew-resize' },
};
/** Lo que se dibuja y se arrastra: marcos de texto, fotos, grupos y avisos (las líneas no). */
const isBox = (f: LayoutFrame) => f.kind !== '<line>';
const area = (r: Rect) => (r[2] - r[0]) * (r[3] - r[1]);
const frameName = (f: LayoutFrame) => f.label || `marco ${f.id}`;

const LayoutEditor: React.FC<Props> = ({ session, title, baseName, adsFailed = [], onSave, onExit }) => {
    const [history, setHistory] = useState<OpHistory>(emptyHistory);
    const [result, setResult] = useState<LayoutResult | null>(null);
    const [thumbs, setThumbs] = useState<Record<string, string>>({});
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [selected, setSelected] = useState<string | null>(null);
    const [guides, setGuides] = useState(true);
    const [zoom, setZoom] = useState(1);
    const [saving, setSaving] = useState(false);
    const [confirmSave, setConfirmSave] = useState(false);
    // Posiciones de lo recién soltado mientras llega el render del servidor
    const [overrides, setOverrides] = useState<Record<string, Rect>>({});
    const [drag, setDrag] = useState<{ ref: string; handle: Handle; start: Rect; live: Rect; alt: boolean } | null>(null);
    const canvasRef = useRef<HTMLDivElement>(null);
    const seq = useRef(0);
    const abortRef = useRef<AbortController | null>(null);
    const firstRun = useRef(true);

    // 1. abrir la sesión: render de la plantilla tal como está
    useEffect(() => {
        let alive = true;
        const ctl = new AbortController();
        setLoading(true);
        session.open(ctl.signal).then(r => {
            if (!alive) return;
            setResult(r);
            setThumbs(r.thumbs ?? {});
        }).catch(e => { if (alive && e?.name !== 'AbortError') setError(`No se pudo abrir la maquetación: ${e?.message ?? 'error'}`); })
            .finally(() => { if (alive) setLoading(false); });
        return () => { alive = false; ctl.abort(); };
    }, [session]);

    // 2. cada cambio de la lista de operaciones se reproduce en el servidor (en diferido, y solo cuenta el último)
    useEffect(() => {
        if (firstRun.current) { firstRun.current = false; return; }
        const id = ++seq.current;
        setBusy(true);
        const timer = window.setTimeout(async () => {
            abortRef.current?.abort();
            const ctl = new AbortController();
            abortRef.current = ctl;
            try {
                const r = await session.apply(history.ops, ctl.signal);
                if (id !== seq.current) return;
                setResult(r);
                setOverrides({});
                setError(null);
                setBusy(false);
            } catch (e: any) {
                if (e?.name === 'AbortError' || id !== seq.current) return;
                setBusy(false);
                setOverrides({});
                // la operación que falló se descarta: la vista vuelve a lo último que el servidor aceptó
                setHistory(h => h.ops.length ? { ops: h.ops.slice(0, -1), undone: h.undone } : h);
                setError(e?.message ?? 'No se pudo aplicar el cambio');
            }
        }, DEBOUNCE_MS);
        return () => window.clearTimeout(timer);
    }, [history.ops, session]);

    useEffect(() => () => abortRef.current?.abort(), []);

    const commit = useCallback((op: LayoutOp, merge = false) => {
        setError(null);
        setHistory(h => (merge ? pushMerged(h, op) : pushOp(h, op)));
    }, []);
    const undo = useCallback(() => setHistory(h => undoOp(h)), []);
    const redo = useCallback(() => setHistory(h => redoOp(h)), []);

    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            const t = e.target as HTMLElement | null;
            if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
            else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
            else if (e.key === 'Escape') setSelected(null);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [undo, redo]);

    const geo = result?.geo;
    const frames = useMemo(() => (result?.frames ?? []).filter(isBox).sort((a, b) => area(b.rect) - area(a.rect)), [result]);
    const rectOf = (f: LayoutFrame): Rect => (drag && drag.ref === f.ref ? drag.live : overrides[f.ref] ?? f.rect);

    // --- arrastre ---------------------------------------------------------------------------------------------------
    const startDrag = (e: React.PointerEvent, f: LayoutFrame, handle: Handle) => {
        if (e.button !== 0 || !geo) return;
        e.stopPropagation();
        e.preventDefault();
        (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
        setSelected(f.ref);
        const start = rectOf(f);
        const from = { x: e.clientX, y: e.clientY };
        const box = canvasRef.current!.getBoundingClientRect();
        const toPt = (px: number) => pxToPt(px, box.width, geo.width);
        let live = start;
        let alt = e.altKey;
        let moved = false;
        const compute = (ev: PointerEvent | React.PointerEvent) => {
            alt = ev.altKey;
            return dragResult(start, handle, toPt(ev.clientX - from.x), toPt(ev.clientY - from.y), geo, geo.edges, alt);
        };
        const onMove = (ev: PointerEvent) => {
            if (!moved && Math.hypot(ev.clientX - from.x, ev.clientY - from.y) < 3) return;
            moved = true;
            live = compute(ev).rect;
            setDrag({ ref: f.ref, handle, start, live, alt });
        };
        const onUp = (ev: PointerEvent) => {
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onUp);
            setDrag(null);
            if (!moved) return;
            const r = compute(ev);
            if (r.rect.every((v, i) => Math.abs(v - start[i]) < 0.01)) return;
            setOverrides(o => ({ ...o, [f.ref]: r.rect }));
            commit({ op: handle === 'move' ? 'move' : 'resize', ref: f.ref, rect: r.rect, ...(r.snap ? {} : { snap: false }), ...(r.which ? { which: r.which as Side[] } : {}) }, true);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
    };

    // --- guardar ----------------------------------------------------------------------------------------------------
    const doSave = async () => {
        setConfirmSave(false);
        setSaving(true);
        setError(null);
        try {
            const { blob, ads } = await session.exportDesigncraft(history.ops);
            // la cabecera del servidor manda; si un proxy la quitara, valen los avisos colocados que muestra la pantalla
            await onSave(blob, ads.length ? ads : (result?.ads ?? []).filter(a => a.placed).map(a => a.file));
        } catch (e: any) {
            setError(`No se pudo guardar la maquetación: ${e?.message ?? 'error'}`);
            setSaving(false);
        }
    };
    const requestSave = () => { if ((result?.reviews.length ?? 0) > 0) setConfirmSave(true); else void doSave(); };

    const pending = busy || saving;
    const reviews = result?.reviews ?? [];
    const selectedFrame = frames.find(f => f.ref === selected) ?? null;
    const placedAds = (result?.ads ?? []).filter(a => a.placed);

    return (
        <div className="bg-white rounded-xl border border-gray-200 shadow-sm" data-testid="layout-editor">
            {/* Barra */}
            <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 border-b border-gray-200 bg-gray-50 rounded-t-xl">
                <button onClick={onExit} disabled={saving} data-testid="layout-exit" className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold text-gray-700 hover:bg-gray-200 disabled:opacity-40">
                    <ArrowLeft size={15} /> Salir
                </button>
                <div className="min-w-0">
                    <div className="font-bold text-gray-900 truncate">Maquetar · {title}</div>
                    <div className="text-xs text-gray-500 truncate">Base: {baseName}</div>
                </div>
                <div className="flex-1" />
                {pending && <span className="flex items-center gap-1 text-xs text-gray-500" data-testid="layout-busy"><Loader2 className="animate-spin" size={13} />{saving ? 'Guardando…' : 'Actualizando vista…'}</span>}
                <button onClick={undo} disabled={!canUndo(history) || saving} title="Deshacer (Ctrl+Z)" data-testid="layout-undo" className="p-2 rounded-lg hover:bg-gray-200 disabled:opacity-30"><Undo2 size={16} /></button>
                <button onClick={redo} disabled={!canRedo(history) || saving} title="Rehacer (Ctrl+Y)" data-testid="layout-redo" className="p-2 rounded-lg hover:bg-gray-200 disabled:opacity-30"><Redo2 size={16} /></button>
                <button onClick={() => commit({ op: 'autoArrange' })} disabled={!result || saving || history.ops.length === 0} title="Vuelve a la propuesta de la app: avisos al pie, del lado exterior, y marcos acortados"
                    data-testid="layout-auto" className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold text-indigo-700 hover:bg-indigo-50 disabled:opacity-40">
                    <Wand2 size={15} /> Recolocar automático
                </button>
                <button onClick={() => setGuides(g => !g)} data-testid="layout-guides" className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold ${guides ? 'bg-sky-50 text-sky-700' : 'text-gray-500 hover:bg-gray-200'}`}>
                    <Grid3x3 size={15} /> Guías
                </button>
                <div className="flex items-center gap-1">
                    <button onClick={() => setZoom(z => Math.max(0.5, +(z - 0.1).toFixed(1)))} className="p-1.5 rounded-lg hover:bg-gray-200" title="Alejar"><ZoomOut size={15} /></button>
                    <span className="text-xs font-bold text-gray-600 w-10 text-center">{Math.round(zoom * 100)}%</span>
                    <button onClick={() => setZoom(z => Math.min(1.6, +(z + 0.1).toFixed(1)))} className="p-1.5 rounded-lg hover:bg-gray-200" title="Acercar"><ZoomIn size={15} /></button>
                </div>
                <button onClick={requestSave} disabled={!result || saving || loading} data-testid="layout-save"
                    className="flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-sm font-bold bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-40">
                    <Save size={15} /> Guardar maquetación
                </button>
            </div>

            {error && <div className="mx-4 mt-3 bg-red-50 text-red-700 text-sm p-2 rounded-lg flex items-center gap-2" data-testid="layout-error"><AlertTriangle size={14} className="shrink-0" /><span className="flex-1">{error}</span><button onClick={() => setError(null)}><X size={14} /></button></div>}
            {adsFailed.length > 0 && <div className="mx-4 mt-3 bg-amber-50 text-amber-800 text-sm p-2 rounded-lg">No se pudieron descargar: {adsFailed.join(', ')}.</div>}
            {confirmSave && (
                <div className="mx-4 mt-3 bg-amber-50 border border-amber-300 text-amber-900 text-sm p-3 rounded-lg" data-testid="layout-confirm">
                    <strong>Quedan {reviews.length} marcos por revisar</strong> ({reviews.map(r => r.label).join(', ')}). Los redactores recibirán la página así.
                    <div className="mt-2 flex gap-2">
                        <button onClick={() => void doSave()} data-testid="layout-confirm-yes" className="px-3 py-1 rounded-lg bg-amber-600 text-white font-semibold">Guardar igualmente</button>
                        <button onClick={() => setConfirmSave(false)} data-testid="layout-confirm-no" className="px-3 py-1 rounded-lg bg-white border border-amber-300 font-semibold">Seguir revisando</button>
                    </div>
                </div>
            )}

            <div className="flex flex-col lg:flex-row gap-4 p-4">
                {/* Página */}
                <div className="flex-1 min-w-0 overflow-auto bg-gray-100 rounded-lg p-4 max-h-[calc(100vh-170px)]" data-testid="layout-stage">
                    {loading || !result || !geo ? (
                        <div className="flex items-center justify-center gap-2 text-sm text-gray-500 py-24"><Loader2 className="animate-spin" size={18} /> Abriendo la plantilla…</div>
                    ) : (
                        <div ref={canvasRef} className="relative mx-auto bg-white shadow-lg select-none touch-none" data-testid="layout-canvas"
                            style={{ width: `calc(min(100%, (100vh - 250px) * ${geo.width / geo.height}) * ${zoom})`, aspectRatio: `${geo.width} / ${geo.height}` }}
                            onPointerDown={() => setSelected(null)}>
                            <img src={assetUrl(result.page.png)} alt="Página" draggable={false} className="absolute inset-0 w-full h-full pointer-events-none" data-testid="layout-render" />
                            {guides && (
                                <svg className="absolute inset-0 w-full h-full pointer-events-none" viewBox={`0 0 ${geo.width} ${geo.height}`} preserveAspectRatio="none" data-testid="layout-guides-svg">
                                    {geo.columns.map(([x0, x1], i) => <rect key={i} x={x0} y={geo.area[1]} width={x1 - x0} height={geo.area[3] - geo.area[1]} fill="rgba(14,165,233,0.07)" stroke="rgba(14,165,233,0.45)" strokeWidth={0.6} />)}
                                    {Array.from({ length: Math.floor((geo.height - geo.gridOrigin) / geo.grid) + 1 }, (_, k) => geo.gridOrigin + k * geo.grid).filter(y => y >= geo.area[1] && y <= geo.area[3]).map(y =>
                                        <line key={y} x1={geo.area[0]} x2={geo.area[2]} y1={y} y2={y} stroke="rgba(244,63,94,0.22)" strokeWidth={0.4} />)}
                                </svg>
                            )}
                            {frames.map(f => {
                                const r = rectOf(f);
                                const sel = selected === f.ref;
                                const rev = reviews.some(x => x.ref === f.ref);
                                return (
                                    <div key={f.ref} data-testid={`frame-${f.ref}`} data-label={f.label} data-rect={r.map(v => v.toFixed(1)).join(',')}
                                        onPointerDown={e => startDrag(e, f, 'move')}
                                        className={`absolute box-border cursor-move ${f.ad ? 'border-2 border-amber-500' : 'border border-indigo-400/50 hover:border-indigo-500 hover:bg-indigo-400/10'} ${rev ? '!border-2 !border-dashed !border-red-500 bg-red-500/10' : ''} ${sel ? '!border-2 !border-indigo-600 bg-indigo-500/10 z-20' : ''}`}
                                        style={{ ...rectToPercent(r, geo), zIndex: sel ? 20 : f.ad ? 10 : 1 }}>
                                        {(sel || f.ad || rev) && <span className={`absolute left-0 -top-4 text-[10px] leading-4 font-bold px-1 rounded-t whitespace-nowrap ${rev ? 'bg-red-600 text-white' : f.ad ? 'bg-amber-500 text-white' : 'bg-indigo-600 text-white'}`}>{frameName(f)}</span>}
                                        {sel && HANDLES.map(h => (
                                            <span key={h} data-testid={`handle-${h}`} onPointerDown={e => startDrag(e, f, h)}
                                                className="absolute w-3 h-3 -ml-1.5 -mt-1.5 bg-white border-2 border-indigo-600 rounded-sm" style={HANDLE_POS[h]} />
                                        ))}
                                    </div>
                                );
                            })}
                            {drag && (
                                <div className="absolute -top-0 left-0 bg-gray-900/80 text-white text-[11px] font-mono px-2 py-0.5 rounded pointer-events-none z-30" data-testid="layout-drag-info">
                                    {cm(drag.live[2] - drag.live[0])} × {cm(drag.live[3] - drag.live[1])} cm{drag.alt ? ' · sin ajuste' : ''}
                                </div>
                            )}
                        </div>
                    )}
                </div>

                {/* Panel */}
                <aside className="lg:w-[340px] shrink-0 space-y-4 text-sm" data-testid="layout-panel">
                    <section>
                        <h3 className="font-bold text-gray-900 mb-2">Avisos de la carpeta</h3>
                        {!result ? null : result.ads.length === 0 ? (
                            <p className="text-gray-500 text-xs">La carpeta no tiene archivos AVISO… (PDF, JPG o PNG).</p>
                        ) : (
                            <ul className="space-y-2">
                                {result.ads.map(a => <AdRow key={a.file} ad={a} thumb={thumbs[a.file]} busy={pending}
                                    onPlace={cols => commit({ op: 'placeAd', file: a.file, ...(cols ? { cols } : {}) })}
                                    onRemove={() => { if (a.ref) { commit({ op: 'removeAd', ref: a.ref }); if (selected === a.ref) setSelected(null); } }}
                                    onSelect={() => a.ref && setSelected(a.ref)} selected={!!a.ref && selected === a.ref} />)}
                            </ul>
                        )}
                    </section>

                    {(result?.notes.length ?? 0) > 0 && (
                        <section className="bg-amber-50 border border-amber-200 rounded-lg p-2 text-amber-900 text-xs" data-testid="layout-notes">
                            {result!.notes.map((n, i) => <div key={i}>{n}</div>)}
                        </section>
                    )}

                    <section data-testid="layout-reviews">
                        <h3 className="font-bold text-gray-900 mb-1">Por revisar {reviews.length > 0 && <span className="text-red-600">({reviews.length})</span>}</h3>
                        {reviews.length === 0 ? <p className="text-xs text-gray-500">Nada tapado: todo lo que el aviso tocaba se acortó solo.</p> : (
                            <ul className="space-y-1">
                                {reviews.map(r => (
                                    <li key={r.ref}>
                                        <button onClick={() => setSelected(r.ref)} className="w-full text-left text-xs bg-red-50 border border-red-200 text-red-800 rounded px-2 py-1 hover:bg-red-100">{reviewLabel(r)}</button>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </section>

                    <section data-testid="layout-overset">
                        <h3 className="font-bold text-gray-900 mb-1">Texto de los redactores</h3>
                        {(result?.overset.length ?? 0) === 0
                            ? <p className="text-xs text-gray-500">Todo lo que ya escribieron cabe.</p>
                            : <ul className="space-y-1">{result!.overset.map(o => <li key={o.label} className="text-xs bg-orange-50 border border-orange-200 text-orange-900 rounded px-2 py-1">{oversetLabel(o)}</li>)}</ul>}
                    </section>

                    {selectedFrame && geo && (
                        <section className="text-xs text-gray-600 border-t border-gray-200 pt-2" data-testid="layout-selected">
                            <div className="font-bold text-gray-900">{frameName(selectedFrame)}{selectedFrame.ad ? ' (aviso)' : ''}</div>
                            <div>{cm(rectOf(selectedFrame)[2] - rectOf(selectedFrame)[0])} × {cm(rectOf(selectedFrame)[3] - rectOf(selectedFrame)[1])} cm</div>
                            <div className="text-gray-400 mt-1">Arrastra para mover; los tiradores cambian el tamaño. Alt desactiva el ajuste a columnas y retícula.</div>
                        </section>
                    )}
                    {placedAds.length === 0 && <p className="text-[11px] text-gray-400">Pulsa «Colocar» en un aviso: se encaja en columnas, queda al pie del lado exterior y lo que tapa se acorta.</p>}
                </aside>
            </div>
        </div>
    );
};

const AdRow: React.FC<{
    ad: LayoutAd; thumb?: string; busy: boolean; selected: boolean;
    onPlace: (cols?: number) => void; onRemove: () => void; onSelect: () => void;
}> = ({ ad, thumb, busy, selected, onPlace, onRemove, onSelect }) => (
    <li data-testid={`ad-${ad.file}`} className={`flex gap-2 p-2 rounded-lg border ${selected ? 'border-indigo-500 bg-indigo-50' : 'border-gray-200 bg-white'}`}>
        <div className="w-14 h-16 shrink-0 bg-gray-100 rounded flex items-center justify-center overflow-hidden cursor-pointer" onClick={onSelect}>
            {thumb ? <img src={assetUrl(thumb)} alt="" className="max-w-full max-h-full object-contain" /> : <span className="text-[10px] text-gray-400">{ad.kind === 'pdf' ? 'PDF' : 'IMG'}</span>}
        </div>
        <div className="min-w-0 flex-1">
            <div className="font-semibold text-gray-900 truncate" title={ad.file}>{ad.file}</div>
            <div className="text-[11px] text-gray-500">Original {cm(ad.w)} × {cm(ad.h)} cm</div>
            <div className="text-[11px] text-indigo-700" data-testid="ad-proposal">Propuesta: {ad.proposal.cols} col × {cm(ad.proposal.height)} cm</div>
            {ad.placed ? (
                <div className="mt-1 flex items-center gap-2">
                    <span className="text-[11px] font-bold text-emerald-700">Colocado{ad.cols ? ` · ${ad.cols} col` : ''}</span>
                    {ad.cols != null && (
                        <select value={ad.cols} disabled={busy} onChange={e => onPlace(+e.target.value)} aria-label="Columnas" data-testid="ad-cols" className="text-[11px] border border-gray-300 rounded px-1 py-0.5">
                            {[1, 2, 3, 4, 5, 6].map(n => <option key={n} value={n}>{n} col</option>)}
                        </select>
                    )}
                    <button onClick={onRemove} disabled={busy} title="Quitar aviso" data-testid="ad-remove" className="ml-auto p-1 rounded hover:bg-red-50 text-red-600 disabled:opacity-40"><Trash2 size={14} /></button>
                </div>
            ) : (
                <button onClick={() => onPlace()} disabled={busy} data-testid="ad-place" className="mt-1 px-3 py-1 rounded-lg bg-indigo-600 text-white text-xs font-bold hover:bg-indigo-700 disabled:opacity-40">Colocar</button>
            )}
        </div>
    </li>
);

export default LayoutEditor;

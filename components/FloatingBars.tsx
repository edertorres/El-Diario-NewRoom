import React, { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Camera, ImagePlus, Lock, Replace, Sparkles, X, CornerDownRight } from 'lucide-react';
import type { AiConfig } from '../services/gemini';
import { hasAiKey } from '../services/gemini';
import { CountStatus, PpiLevel, classifyPpi } from '../utils/pageEditor';
import { oversetTitle, type OversetView } from '../utils/overset';
import type { IntertitleRule } from '../utils/textMarkup';
import { BarPlacement, placeFloatingBar } from '../utils/editorLayout';
import { AiAdjust, MarkupButtons, Meter, PPI_STYLE, UnpairedBold } from './FrameControls';

/**
 * Barra flotante compacta anclada a un marco de la página (`data-box-key`). Se posiciona respecto del contenedor
 * (relative, overflow oculto): arriba del marco si cabe, si no abajo, y sigue al marco al hacer scroll, zoom o cambiar de tamaño.
 */
export const AnchoredBar: React.FC<{
    anchorKey: string;
    containerRef: React.RefObject<HTMLElement | null>;
    /** Cambia cuando el marco puede haberse movido (zoom, página, ancho). */
    remeasureKey: string;
    ariaLabel: string;
    onEscape?: () => void;
    children: (place: BarPlacement & { containerH: number; barH: number }) => React.ReactNode;
}> = ({ anchorKey, containerRef, remeasureKey, ariaLabel, onEscape, children }) => {
    const barRef = useRef<HTMLDivElement>(null);
    const [place, setPlace] = useState<(BarPlacement & { containerH: number; barH: number }) | null>(null);

    const measure = useCallback(() => {
        const c = containerRef.current, bar = barRef.current;
        const box = c?.querySelector<HTMLElement>(`[data-box-key="${anchorKey}"]`);
        if (!c || !bar || !box) { setPlace(null); return; }
        const cr = c.getBoundingClientRect(), br = box.getBoundingClientRect();
        const p = placeFloatingBar({ x: br.left - cr.left, y: br.top - cr.top, w: br.width, h: br.height }, { w: bar.offsetWidth, h: bar.offsetHeight }, { w: cr.width, h: cr.height });
        const next = { ...p, containerH: cr.height, barH: bar.offsetHeight };
        setPlace(cur => (cur && cur.left === next.left && cur.top === next.top && cur.side === next.side && cur.visible === next.visible && cur.containerH === next.containerH && cur.barH === next.barH ? cur : next));
    }, [anchorKey, containerRef]);

    useLayoutEffect(() => { measure(); });
    useLayoutEffect(() => {
        const c = containerRef.current;
        if (!c) return;
        c.addEventListener('scroll', measure, true);
        window.addEventListener('resize', measure);
        let ro: ResizeObserver | undefined;
        if (typeof ResizeObserver !== 'undefined') {
            ro = new ResizeObserver(measure);
            ro.observe(c);
            if (barRef.current) ro.observe(barRef.current);
            const box = c.querySelector(`[data-box-key="${anchorKey}"]`);
            if (box) ro.observe(box);
        }
        return () => { c.removeEventListener('scroll', measure, true); window.removeEventListener('resize', measure); ro?.disconnect(); };
    }, [anchorKey, containerRef, measure, remeasureKey]);

    return (
        <div ref={barRef} role="toolbar" aria-label={ariaLabel} data-floating-bar data-testid="floating-bar" data-side={place?.side}
            onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onEscape?.(); } }}
            style={{ left: place?.left ?? 0, top: place?.top ?? 0, visibility: place && place.visible ? 'visible' : 'hidden' }}
            className="absolute z-50 flex flex-wrap items-center gap-x-2 gap-y-1 max-w-[min(94%,720px)] px-2 py-1.5 rounded-xl bg-white/95 backdrop-blur border border-gray-300 shadow-xl">
            {children(place ?? { left: 0, top: 0, side: 'below', visible: false, containerH: 0, barH: 0 })}
        </div>
    );
};

const sep = <span className="h-4 w-px bg-gray-200" aria-hidden="true" />;

/** Barra de un marco corto (título, antetítulo, sumario, leyenda, crédito...): marcado, IA, contador y aviso de desbordado. */
export const TextBar: React.FC<{
    label: string; text: string; status: CountStatus; overset?: OversetView | null; fillThreshold: number; aiConfig?: AiConfig;
    intertitleRule: IntertitleRule | null; onChange: (text: string) => void; getTextarea: () => HTMLTextAreaElement | null;
    place: BarPlacement & { containerH: number; barH: number };
    /** Otra persona tiene la nota: solo lectura (los botones que cambian el texto se desactivan). */
    lockedBy?: string | null;
}> = ({ label, text, status, overset, fillThreshold, aiConfig, intertitleRule, onChange, getTextarea, place, lockedBy }) => {
    const [aiOpen, setAiOpen] = useState(false);
    const aiBtn = useRef<HTMLButtonElement>(null);
    const key = hasAiKey();
    // "Intertítulo" solo aplica si la historia tiene regla de intertítulos o el marco tiene varias líneas
    const interOk = intertitleRule != null || text.includes('\n');
    // El panel de la IA se abre hacia el lado contrario del marco, dentro del espacio disponible
    const room = place.side === 'above' ? place.top - 8 : place.containerH - (place.top + place.barH) - 8;
    return (
        <>
            {lockedBy && (
                <span data-testid="bar-locked" role="status" className="flex items-center gap-1 px-1.5 py-1 rounded-md bg-amber-100 border border-amber-300 text-[11px] font-black text-amber-900 whitespace-nowrap">
                    <Lock size={12} /> En uso por {lockedBy}
                </span>
            )}
            <fieldset disabled={!!lockedBy} className="contents">
            <MarkupButtons label={label} text={text} intertitleRule={intertitleRule} getTextarea={getTextarea} onChange={onChange} small intertitleButton={interOk} />
            <UnpairedBold text={text} compact />
            {key && (
                <button ref={aiBtn} type="button" onClick={() => setAiOpen(v => !v)} aria-expanded={aiOpen} data-testid="bar-ai-toggle"
                    title="Reescribir con IA: acorta o alarga el texto para que cuadre con el marco"
                    className={`px-2 py-1 rounded-lg text-xs font-bold flex items-center gap-1 border focus-visible:ring-2 focus-visible:ring-indigo-600 ${aiOpen ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-indigo-700 border-indigo-300 hover:bg-indigo-50'}`}>
                    <Sparkles size={13} /> IA
                </button>
            )}
            </fieldset>
            {sep}
            <Meter status={status} threshold={fillThreshold} dense />
            {overset && (
                <span data-testid="bar-overset" role="note" title={oversetTitle(overset)}
                    className="px-1.5 py-1 rounded-md bg-red-100 border border-red-300 text-[11px] font-bold text-red-800 whitespace-nowrap">
                    Desbordado · {oversetTitle(overset)}
                </span>
            )}
            {aiOpen && key && (
                <div className="basis-full" style={{ position: 'absolute', left: 0, width: 'min(420px, 100vw)', ...(place.side === 'above' ? { bottom: '100%', marginBottom: 6 } : { top: '100%', marginTop: 6 }), maxHeight: Math.max(160, room) }}
                    onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setAiOpen(false); aiBtn.current?.focus(); } }}>
                    <div className="bg-white rounded-xl border border-gray-300 shadow-xl overflow-y-auto" style={{ maxHeight: Math.max(160, room) }}>
                        <AiAdjust key={label} label={label} text={text} status={status} fillThreshold={fillThreshold} aiConfig={aiConfig} onApply={onChange} />
                    </div>
                </div>
            )}
        </>
    );
};

export interface BarCaption { label: string; role: 'leyenda' | 'credito' }

/** Barra de un marco de foto: Elegir/Cambiar/Quitar, ppp y enlaces a su leyenda y crédito (se editan con zoom en la página). */
export const PhotoBar: React.FC<{
    label: string; fileName?: string; ppi: number | null; pxSize?: { w: number; h: number } | null; captions: BarCaption[];
    onPick: () => void; onRemove: () => void; onGoCaption: (label: string) => void;
}> = ({ label, fileName, ppi, pxSize, captions, onPick, onRemove, onGoCaption }) => {
    const has = !!fileName;
    const btn = 'px-2 py-1 rounded-lg text-xs font-bold flex items-center gap-1 border bg-white hover:bg-gray-50 focus-visible:ring-2 focus-visible:ring-indigo-600';
    return (
        <>
            <span className="flex items-center gap-1 text-xs font-black text-indigo-700"><ImagePlus size={13} /> {label}</span>
            <button type="button" onClick={onPick} data-testid="bar-photo-pick" className={`${btn} border-indigo-300 text-indigo-700`}
                aria-label={has ? `Cambiar la foto de ${label}` : `Elegir foto para ${label}`}>
                {has ? <Replace size={13} /> : <Camera size={13} />} {has ? 'Cambiar foto' : 'Elegir foto'}
            </button>
            {has && (
                <button type="button" onClick={onRemove} data-testid="bar-photo-remove" className={`${btn} border-gray-300 text-red-600`} aria-label={`Quitar la foto de ${label}`}>
                    <X size={13} /> Quitar
                </button>
            )}
            {has && ppi != null && (
                <span className={`px-1.5 py-1 rounded text-[11px] leading-none font-bold ${PPI_STYLE[classifyPpi(ppi) as PpiLevel]}`} data-testid="bar-ppi"
                    title={pxSize ? `${pxSize.w}×${pxSize.h} px` : undefined}>{Math.round(ppi)} ppp</span>
            )}
            {has && <span className="text-[11px] text-gray-500 max-w-[160px] truncate" title={fileName}>{fileName}</span>}
            {!has && <span className="text-[11px] text-gray-500">o suelta una imagen sobre el marco</span>}
            {captions.length > 0 && sep}
            {captions.map(c => (
                <button key={c.label} type="button" onClick={() => onGoCaption(c.label)} data-testid={`bar-caption-${c.label}`} className={`${btn} border-gray-300 text-gray-700`}
                    title={`Editar ${c.role === 'leyenda' ? 'la leyenda' : 'el crédito'} de esta foto (${c.label})`}>
                    <CornerDownRight size={12} /> {c.role === 'leyenda' ? 'Leyenda' : 'Crédito'} · {c.label}
                </button>
            ))}
        </>
    );
};

import React, { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut, Eye, EyeOff } from 'lucide-react';
import { AnalysisResult, FrameAnalysis, FrameStatus } from '../types';
import { assetUrl } from '../services/previewApi';
import { normalizeTag } from '../utils/tagUtils';

export interface CurrentCount {
    chars: number;
    words: number;
}

interface PageCanvasProps {
    analysis: AnalysisResult;
    showMarks?: boolean;
    onToggleMarks?: (v: boolean) => void;
    /** Recuentos actuales (por etiqueta normalizada) que sustituyen a los del backend, p. ej. en vivo desde el editor. */
    currentCounts?: Record<string, CurrentCount>;
    fillThreshold?: number;
    className?: string;
    /** Salta a la página del frame con esa etiqueta y lo resalta unos segundos (nonce distinto = nuevo salto). */
    focus?: { label: string; nonce: number } | null;
}

const HIGHLIGHT_MS = 3500;

const fmt = (n: number) => n.toLocaleString('es-CO');

/** Aplica los recuentos actuales (si existen) a un frame del análisis. */
export const resolveFrame = (
    f: FrameAnalysis,
    currentCounts: Record<string, CurrentCount> | undefined,
    fillThreshold = 0.9
): FrameAnalysis => {
    const cur = currentCounts?.[normalizeTag(f.label)];
    if (!cur) return f;
    const capC = f.capacityChars;
    const capW = f.capacityWords;
    const overC = capC != null ? Math.max(0, cur.chars - capC) : 0;
    const overW = capW != null ? Math.max(0, cur.words - capW) : 0;
    const fillPct = capC ? Math.round((cur.chars / capC) * 1000) / 10 : null;
    let status: FrameStatus = 'ok';
    if (cur.chars === 0) status = 'empty';
    else if (overC > 0) status = 'overflow';
    else if (fillPct != null && fillPct < fillThreshold * 100) status = 'underfill';
    return { ...f, chars: cur.chars, words: cur.words, oversetChars: overC, oversetWords: overW, fillPct, status };
};

export const formatBadge = (f: FrameAnalysis): string => {
    const c = f.capacityChars != null ? `${fmt(f.chars)}/${fmt(f.capacityChars)}` : fmt(f.chars);
    const w = f.capacityWords != null ? `${fmt(f.words)}/${fmt(f.capacityWords)}` : fmt(f.words);
    return `${c} car · ${w} pal`;
};

export const formatTooltip = (f: FrameAnalysis): string => {
    const lines = [`${f.label}`, formatBadge(f)];
    if (f.fillPct != null) lines.push(`Llenado: ${f.fillPct.toLocaleString('es-CO', { maximumFractionDigits: 1 })} %`);
    if (f.status === 'overflow') lines.push(`+${fmt(f.oversetChars)} car desbordados${f.oversetWords ? ` (+${fmt(f.oversetWords)} pal)` : ''}`);
    if (f.status === 'underfill' && f.capacityChars != null) lines.push(`Faltan ${fmt(Math.max(0, f.capacityChars - f.chars))} car`);
    if (f.status === 'empty') lines.push('Sin texto');
    if (f.page == null) lines.push('Fuera de página');
    return lines.join('\n');
};

export const PageCanvas: React.FC<PageCanvasProps> = ({
    analysis, showMarks, onToggleMarks, currentCounts, fillThreshold = 0.9, className = '', focus
}) => {
    const [pageIdx, setPageIdx] = useState(0);
    const [zoom, setZoom] = useState(1);
    const [internalMarks, setInternalMarks] = useState(true);
    const marks = showMarks ?? internalMarks;
    const setMarks = onToggleMarks ?? setInternalMarks;

    const pages = analysis.pages;
    const safeIdx = Math.min(pageIdx, Math.max(0, pages.length - 1));
    const page = pages[safeIdx];

    const [highlight, setHighlight] = useState<string | null>(null);

    const frames = useMemo(
        () => analysis.frames.map(f => resolveFrame(f, currentCounts, fillThreshold)),
        [analysis.frames, currentCounts, fillThreshold]
    );

    // Salto desde el panel de problemas: va a la página del frame y lo resalta unos segundos
    useEffect(() => {
        if (!focus) return;
        const target = analysis.frames.find(f => normalizeTag(f.label) === normalizeTag(focus.label));
        const pg = target?.rects?.find(r => r.page != null)?.page ?? target?.page;
        if (pg != null) setPageIdx(pg);
        setHighlight(focus.label);
        const t = setTimeout(() => setHighlight(null), HIGHLIGHT_MS);
        return () => clearTimeout(t);
    }, [focus?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps

    if (!page) {
        return <div className="p-8 text-center text-gray-400 text-sm font-bold uppercase tracking-widest">Sin páginas para mostrar</div>;
    }

    // Un rect por cada tramo de la historia que cae en esta página
    const overlays = frames.flatMap(f => {
        const rects = f.rects && f.rects.length > 0
            ? f.rects
            : (f.bounds ? [{ frameId: f.frameIds[0], page: f.page, bounds: f.bounds }] : []);
        return rects
            .filter(r => r.page === page.index)
            .map((r, i) => ({ f, r, key: `${f.label}-${r.frameId}-${i}` }));
    });

    return (
        <div className={`flex flex-col min-h-0 ${className}`}>
            {/* Barra de controles */}
            <div className="flex items-center justify-between gap-3 px-4 py-2 bg-white border-b border-gray-200 shrink-0">
                <div className="flex items-center gap-1">
                    <button
                        onClick={() => setPageIdx(Math.max(0, safeIdx - 1))}
                        disabled={safeIdx === 0}
                        className="p-1.5 rounded-lg text-gray-600 hover:bg-gray-100 disabled:opacity-30"
                        title="Página anterior"
                    ><ChevronLeft size={16} /></button>
                    <span className="text-xs font-bold text-gray-700 min-w-[80px] text-center">Pág. {safeIdx + 1} / {pages.length}</span>
                    <button
                        onClick={() => setPageIdx(Math.min(pages.length - 1, safeIdx + 1))}
                        disabled={safeIdx >= pages.length - 1}
                        className="p-1.5 rounded-lg text-gray-600 hover:bg-gray-100 disabled:opacity-30"
                        title="Página siguiente"
                    ><ChevronRight size={16} /></button>
                </div>
                <div className="flex items-center gap-2">
                    <button
                        onClick={() => setMarks(!marks)}
                        className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-all ${marks ? 'bg-indigo-50 text-indigo-600' : 'text-gray-400 hover:text-gray-600'}`}
                    >
                        {marks ? <Eye size={14} /> : <EyeOff size={14} />} Marcas
                    </button>
                    <div className="flex items-center gap-1">
                        <button onClick={() => setZoom(z => Math.max(0.4, +(z - 0.2).toFixed(1)))} className="p-1.5 rounded-lg text-gray-600 hover:bg-gray-100" title="Alejar"><ZoomOut size={16} /></button>
                        <button onClick={() => setZoom(1)} className="text-xs font-bold text-gray-600 w-12 text-center hover:text-indigo-600" title="Restablecer zoom">{Math.round(zoom * 100)}%</button>
                        <button onClick={() => setZoom(z => Math.min(3, +(z + 0.2).toFixed(1)))} className="p-1.5 rounded-lg text-gray-600 hover:bg-gray-100" title="Acercar"><ZoomIn size={16} /></button>
                    </div>
                </div>
            </div>

            {/* Lienzo */}
            <div className="flex-1 overflow-auto bg-gray-100 p-6">
                <div
                    className="relative mx-auto bg-white shadow-xl"
                    style={{ width: `${zoom * 100}%`, maxWidth: `${page.pxWidth * zoom}px`, aspectRatio: `${page.width} / ${page.height}` }}
                >
                    <img
                        src={assetUrl(marks ? page.png : (page.pngClean ?? page.png))}
                        alt={`Página ${page.index + 1}`}
                        className="absolute inset-0 w-full h-full select-none"
                        draggable={false}
                    />
                    {/* Capa transparente: solo tooltip, clic y resaltado (las marcas visibles van dibujadas en el PNG) */}
                    {overlays.map(({ f, r, key }) => {
                        const [x0, y0, x1, y1] = r.bounds;
                        const lit = highlight != null && normalizeTag(highlight) === normalizeTag(f.label);
                        return (
                            <div
                                key={key}
                                title={formatTooltip(f)}
                                onClick={() => setHighlight(f.label)}
                                className={`absolute cursor-help transition-colors hover:outline hover:outline-2 hover:outline-indigo-400/70 ${lit ? 'outline outline-4 outline-indigo-500 bg-indigo-500/20 animate-pulse z-10' : ''}`}
                                style={{
                                    left: `${(x0 / page.width) * 100}%`,
                                    top: `${(y0 / page.height) * 100}%`,
                                    width: `${((x1 - x0) / page.width) * 100}%`,
                                    height: `${((y1 - y0) / page.height) * 100}%`,
                                }}
                            />
                        );
                    })}
                </div>
            </div>
        </div>
    );
};

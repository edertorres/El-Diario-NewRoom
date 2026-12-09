import React, { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { IntertitleRule } from '../utils/textMarkup';
import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut, Eye, EyeOff, RefreshCw, Loader2, AlertCircle, CornerDownRight, ImagePlus, Replace, X, Maximize2, Minimize2, Camera, Crosshair, AlignJustify, Columns2, Lock } from 'lucide-react';
import { AnalysisResult, FrameAnalysis, IDMLStory, UploadedImage } from '../types';
import { assetUrl, previewTexts, analyzeIdml, copyfitStories } from '../services/previewApi';
import { fitParaMeta } from '../utils/staleFit';
import { balanceHint, describeFit, fitFromResult, hasFitParagraphs, isBodyStory, shouldShowFit, textHash, type BalanceHint, type StoryFit } from '../utils/copyfit';
import { useFitProposals, type FitProposalApi, type Proposal } from './useFitProposals';
import { FitProposals } from './FitProposals';
import { getImageInfo } from '../utils/imageFit';
import { normalizeTag } from '../utils/tagUtils';
import { folioLabelSet } from '../utils/folio';
import { handleLineBreakKey, handleTablePaste, replaceTextUndoable } from '../utils/domText';
import type { AiConfig } from '../services/gemini';
import { GalleyEditor, type GalleyOption } from './GalleyEditor';
import { AnchoredBar, PhotoBar, TextBar } from './FloatingBars';
import { BalanceBadge, PPI_STYLE, type FitState } from './FrameControls';
import { OversetTextarea } from './OversetTextarea';
import { SaveIndicator } from './SaveIndicator';
import type { PageSync } from '../services/pageSync';
import { oversetView, oversetTitle } from '../utils/overset';
import { getShowOverlays, setShowOverlays, getGalleySplit, setGalleySplit } from '../utils/typography';
import { frameMode, clampSplit, zoomForFrame, scrollToCenter, fontPxForScale, GALLEY_STEP, MAX_FRAME_ZOOM } from '../utils/editorLayout';
import {
    REFRESH_DEBOUNCE_MS, RefreshCoordinator, classifyCount, isLeyendaLabel, isEditableFrame, isEditableLabel, sanitizePlainText, textsDiffer, textsForFrames,
    CountState, PpiLevel, effectivePpi, classifyPpi, withRenderOverset, imageForLabel, imagesSignature, isImageRendered, isEstimated, toDisplayText, fromDisplayText,
    PanelItemKind, buildReadingOrder, indexOfItem, stepItem, pairPhotoCaptions,
    PageBox, LastPick, boxKey, boxesAt, photoBoxAt, cycleSelect, describeItem, CYCLE_TOLERANCE_PX,
    DraftStore, Debouncer, DebouncedSync, PageImgRec, mergePageImages, pickScale, pageNeedsRender, gapLabel, breakLabel, breakTitle, mergeGaps, tableOversetLabel,
} from '../utils/pageEditor';

/** Lo que el padre puede pedir al editor (p. ej. antes de cerrar, exportar o cambiar de modo). */
export interface PageEditorHandle {
    /** Entrega ya al padre el texto escrito que aún no se propagó (y descarta el refresco pendiente). */
    flush: () => void;
}

interface PageEditorProps {
    analysis: AnalysisResult;
    /** Historias efectivas (las que se inyectarán); sirven de texto inicial de cada marco. */
    stories: IDMLStory[];
    /** Textos con los que se renderizó `analysis` ({etiqueta: texto}); sirve para saber qué falta por refrescar. */
    renderedTexts: Record<string, string>;
    /**
     * Lo escrito se propaga al padre con debounce (~300 ms), al cambiar de marco, al refrescar, al cerrar y con `flush()`:
     * recibe {etiqueta: texto} de todo lo pendiente. El padre actualiza las historias (isModified) y el texto por lote.
     */
    onTextsChange: (updates: Record<string, string>) => void;
    /** IDML actual (con los textos de las historias) para el re-análisis completo si el job del backend expiró; `texts` pisa los de las historias. */
    buildPayload: (texts?: Record<string, string>) => Promise<{ blob: Blob, images: Array<{ name: string, file: Blob }> }>;
    /** XML de cada historia con el texto dado ({ruta: xml}, misma lógica que la exportación): lo que se envía al backend para renderizar con los estilos reales. */
    buildStories?: (texts: Record<string, string>, opts?: { withFit?: boolean }) => Record<string, string>;
    /** Ajustes de "Ajustar" vigentes al abrir el editor (por etiqueta normalizada); se descartan solos si el texto cambió. */
    initialFits?: Record<string, StoryFit>;
    /** Cambian los ajustes de "Ajustar" (alta, deshacer o descarte por edición): el padre los guarda para la exportación. */
    onFitsChange?: (fits: Record<string, StoryFit>) => void;
    /** Nuevo análisis del backend con los textos y las imágenes (firma) enviados. */
    onAnalysis: (result: AnalysisResult, texts: Record<string, string>, imagesSig: string) => void;
    /** Texto de ejemplo de la plantilla por etiqueta normalizada: guía gris de los marcos vacíos (nunca es contenido ni se envía). */
    placeholders?: Record<string, string>;
    /** Etiquetas (normalizadas) de marcos de un único párrafo con salto forzado: Intro inserta U+2028. */
    forcedBreakLabels?: Set<string>;
    /** Pide seleccionar el marco de texto con esa etiqueta (`nonce` distingue peticiones repetidas). */
    focusRequest?: { label: string; nonce: number } | null;
    /** Fotos asignadas (mismo estado que la pestaña IMÁGENES): la de un marco es la que tiene su etiqueta como customName. */
    images?: UploadedImage[];
    /** Firma de las imágenes con las que se renderizó `analysis`. */
    renderedImagesSig?: string;
    onAssignImage?: (label: string, file: File) => void;
    onRemoveImage?: (label: string) => void;
    /** Tono y reglas de IA del proyecto (los mismos de StoryMapper) para "Reescribir con IA". */
    aiConfig?: AiConfig;
    fillThreshold?: number;
    /** Pantalla completa del editor (la gestiona el contenedor con la Fullscreen API): la barra de herramientas se compacta. */
    fullscreen?: boolean;
    onToggleFullscreen?: () => void;
    /** Página compartida en el servidor: bloqueos por nota ("En uso por …"), textos ajenos que llegan y bloqueo de la nota que se edita. */
    collab?: PageSync;
    className?: string;
}

interface RectView { frame: FrameAnalysis; page: number; bounds: [number, number, number, number]; primary: boolean; /** Último tramo de la historia (donde termina el texto que cabe: ahí va el marcador de desbordado). */ last: boolean; key: string }

const STATE_STYLE: Record<CountState, { border: string; pill: string }> = {
    empty: { border: 'border-gray-400', pill: 'bg-gray-500 text-white' },
    short: { border: 'border-amber-500', pill: 'bg-amber-500 text-gray-900' },
    fit: { border: 'border-green-600', pill: 'bg-green-600 text-white' },
    over: { border: 'border-red-600', pill: 'bg-red-600 text-white' },
    unknown: { border: 'border-gray-400', pill: 'bg-gray-500 text-white' },
};

const fmt = (n: number) => n.toLocaleString('es-CO');
/** Borradores indexados por etiqueta normalizada. */
const toDrafts = (frames: Array<Pick<FrameAnalysis, 'label'>>, stories: IDMLStory[]): Record<string, string> =>
    Object.fromEntries(Object.entries(textsForFrames(frames, stories)).map(([k, v]) => [normalizeTag(k), v]));

const cardStyleFor = (bounds: [number, number, number, number], pageW: number, pageH: number): React.CSSProperties => {
    const [x0, y0, x1, y1] = bounds;
    return {
        left: `${(x0 / pageW) * 100}%`,
        top: `${(y0 / pageH) * 100}%`,
        width: `${((x1 - x0) / pageW) * 100}%`,
        height: `${((y1 - y0) / pageH) * 100}%`,
    };
};

const renderedTextOf = (renderedTexts: Record<string, string>, label: string): string | undefined =>
    renderedTexts[label] ?? renderedTexts[normalizeTag(label)];

/** Pocas palabras para cuadrar las columnas de un marco de cuerpo, a partir de la medida del último render (≈ si el texto cambió). */
const frameBalanceHint = (f: FrameAnalysis, text: string, renderedText: string | undefined): BalanceHint | null =>
    isLeyendaLabel(f.label) ? null : balanceHint({ text, renderedText, emptyLast: f.emptyLast, oversetChars: f.oversetChars, cpl: f.cpl, lastFill: f.lastFill, chars: f.chars, words: f.words });

/** Texto actual de un marco (borrador): solo el componente que lo usa se repinta al escribir. */
const useDraft = (store: DraftStore, label: string): string => {
    const key = normalizeTag(label);
    return useSyncExternalStore(
        useCallback((fn: () => void) => store.subscribe(key, fn), [store, key]),
        () => store.get(key),
    );
};

/** Quién tiene la nota bloqueada (null: libre o mía): solo ese marco se repinta al cambiar. */
const useLock = (store: DraftStore, label: string): string | null => {
    const key = normalizeTag(label);
    return useSyncExternalStore(
        useCallback((fn: () => void) => store.subscribe(key, fn), [store, key]),
        () => store.lockedBy(key),
    );
};

/** Insignia "En uso por Ana" de un marco o de la galera. */
const LockBadge: React.FC<{ who: string; className?: string }> = ({ who, className = '' }) => (
    <span data-testid="lock-badge" data-ov role="status"
        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500 text-white text-[10px] leading-none font-black shadow whitespace-nowrap ${className}`}>
        <Lock size={10} /> En uso por {who}
    </span>
);

/** Manejadores estables (con identidad fija) que comparten los marcos memoizados. */
interface BoxHandlers {
    onChange: (label: string, raw: string) => void;
    /** Ctrl+Intro / doble clic: abre la galera de la nota (cuerpo) o lleva el foco a la barra flotante (marco corto, foto). */
    openGalley: (kind: PanelItemKind, label: string) => void;
    selectItem: (kind: PanelItemKind, label: string, focus?: boolean, scroll?: boolean) => void;
    shouldCycleFromEditor: (e: React.MouseEvent) => boolean;
    pickAt: (e: React.MouseEvent) => void;
    skipNextClick: () => void;
    deselect: () => void;
    setHover: (key: string | null) => void;
    clearHover: (key: string) => void;
    pickPhoto: (label: string) => void;
    removePhoto: (label: string) => void;
    /** "Ajustar" el marco (tracking por párrafo en el backend). */
    fitFrame: (label: string) => void;
}

// --------------------------------------------------------------------------- //
// Marcos de la página (memoizados: escribir en uno no repinta los demás)
// --------------------------------------------------------------------------- //

const PhotoBox = memo<{
    r: { label: string; frameId: number; bounds: [number, number, number, number] };
    pageW: number; pageH: number;
    photo?: UploadedImage; px?: { w: number; h: number } | null; renderedImagesSig: string;
    dropping: boolean; hover: boolean; isSel: boolean; active: boolean;
}>(({ r, pageW, pageH, photo, px, renderedImagesSig, dropping, hover, isSel, active }) => {
    const rendered = photo ? isImageRendered(renderedImagesSig, photo) : false;
    const [x0, y0, x1, y1] = r.bounds;
    const ppi = px ? effectivePpi(px.w, px.h, x1 - x0, y1 - y0) : null;
    return (
        <div
            style={cardStyleFor(r.bounds, pageW, pageH)}
            data-frame-box
            data-box-key={`photo:${normalizeTag(r.label)}`}
            data-hl={hover || isSel || dropping ? '' : undefined}
            className={`absolute z-[5] pointer-events-none overflow-hidden border-2 border-dashed transition-colors
                ${active ? 'ring-4 ring-indigo-500 ring-offset-1' : ''}
                ${isSel ? 'outline outline-2 outline-indigo-600' : ''}
                ${dropping ? 'border-indigo-600 bg-indigo-500/30' : hover ? 'border-indigo-500 bg-indigo-500/10' : photo ? 'border-indigo-400/70' : 'border-indigo-300/80'}`}
        >
            {photo?.preview && !rendered && (
                <img src={photo.preview} alt="" draggable={false} className="absolute inset-0 w-full h-full object-cover" />
            )}
            {!photo && (
                <span data-ov className="absolute left-1 bottom-1 flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/85 text-[10px] font-bold text-indigo-700">
                    <ImagePlus size={11} /> suelta o elige foto
                </span>
            )}
            {photo && ppi != null && (
                <span
                    data-ov
                    className={`absolute left-1 bottom-1 px-1.5 py-0.5 rounded text-[10px] leading-none font-bold shadow ${PPI_STYLE[classifyPpi(ppi)]}`}
                    title={`Resolución efectiva con relleno proporcional: ${Math.round(ppi)} ppp (${px!.w}×${px!.h} px)`}
                >
                    {Math.round(ppi)} ppp
                </span>
            )}
        </div>
    );
});

const PhotoTop = memo<{
    r: { label: string; frameId: number; bounds: [number, number, number, number] };
    pageW: number; pageH: number; photo?: UploadedImage; isSel: boolean; h: BoxHandlers;
}>(({ r, pageW, pageH, photo, isSel, h }) => (
    <div style={cardStyleFor(r.bounds, pageW, pageH)} data-ov data-hl={isSel ? '' : undefined} className="absolute z-40 pointer-events-none">
        <div className="absolute left-1 top-1 flex flex-wrap gap-1 max-w-[calc(100%-2rem)]">
            <button type="button" data-focus-key={`photo:${normalizeTag(r.label)}`}
                onClick={() => h.selectItem('photo', r.label)}
                onKeyDown={e => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); h.selectItem('photo', r.label); h.openGalley('photo', r.label); }
                }}
                aria-label={photo ? `Foto de ${r.label}: ${photo.file.name}` : `Marco de foto ${r.label}`}
                title={`${r.label}${photo ? ` · ${photo.file.name}` : ''} · selecciona el marco de foto`}
                className={`pointer-events-auto flex items-center gap-1 px-1.5 py-1 rounded bg-white/90 text-[10px] leading-none font-bold text-indigo-700 shadow hover:bg-white focus-visible:ring-2 focus-visible:ring-indigo-600 ${isSel ? 'ring-2 ring-indigo-600' : ''}`}>
                <ImagePlus size={11} /> {r.label}
            </button>
            {/* Con el marco seleccionado, Elegir/Cambiar/Quitar están en su barra flotante */}
            {!isSel && (
                <button type="button" onClick={() => h.pickPhoto(r.label)}
                    aria-label={photo ? `Cambiar foto de ${r.label}` : `Elegir foto para ${r.label}`}
                    title={photo ? 'Cambiar la foto' : 'Elegir una foto (o suéltala en cualquier punto de este marco)'}
                    className="pointer-events-auto flex items-center gap-1 px-1.5 py-1 rounded bg-indigo-600 text-[10px] leading-none font-bold text-white shadow hover:bg-indigo-700">
                    {photo ? <Replace size={11} /> : <Camera size={11} />} {photo ? 'Cambiar' : 'Elegir foto'}
                </button>
            )}
        </div>
    </div>
));

const ContinuationBox = memo<{ r: RectView; pageW: number; pageH: number; targetPage: number | null; hover: boolean; isSel: boolean }>(
    ({ r, pageW, pageH, targetPage, hover, isSel }) => (
        <div
            style={cardStyleFor(r.bounds, pageW, pageH)}
            data-frame-box
            data-box-key={`text:${normalizeTag(r.frame.label)}:cont`}
            data-hl={hover || isSel ? '' : undefined}
            className={`absolute z-10 pointer-events-none border border-dashed flex items-center justify-center text-[10px] font-bold text-gray-600
                ${hover || isSel ? 'border-indigo-500 bg-indigo-500/10' : 'border-gray-400 bg-gray-400/10'}`}
        >
            <CornerDownRight data-ov size={12} className="mr-1" />
            <span data-ov title={`Continuación de ${r.frame.label}: se edita en la página ${targetPage != null ? targetPage + 1 : '?'}`}>{r.frame.label} · pág. {targetPage != null ? targetPage + 1 : '?'}</span>
        </div>
    ),
);

const TextBox = memo<{
    r: RectView; store: DraftStore; pageW: number; pageH: number; renderedText?: string; fillThreshold: number; fontPx: number;
    /** `inGalley`: la nota se escribe en la galera; en la página queda resaltada y se ve la página real (no hay textarea encima). */
    hover: boolean; isSel: boolean; inGalley: boolean; h: BoxHandlers; placeholder?: string; forcedBreak: boolean;
    /** Marco de cuerpo (TEXTOGENERAL...): muestra cuántas palabras faltan o sobran para cuadrar las columnas. */
    bodyOk: boolean;
}>(({ r, store, pageW, pageH, renderedText, fillThreshold, fontPx, hover, isSel, inGalley, h, placeholder, forcedBreak, bodyOk }) => {
    const f = r.frame;
    const key = `text:${normalizeTag(f.label)}`;
    const text = useDraft(store, f.label);
    const lockedBy = useLock(store, f.label);
    const st = withRenderOverset(classifyCount(text, f.capacityChars, f.capacityWords, fillThreshold, isEstimated(text, renderedText), isLeyendaLabel(f.label)), f);
    const ov = useMemo(() => oversetView(f, text, renderedText, isLeyendaLabel(f.label)), [f, text, renderedText]);
    const style2 = STATE_STYLE[st.state];
    const dirty = st.estimated;
    const hint = useMemo(() => bodyOk ? frameBalanceHint(f, text, renderedText) : null, [bodyOk, f, text, renderedText]);
    const capTitle = st.estimated
        ? 'Estimado: la capacidad es la medida con el texto del último render; se afina al actualizar la vista'
        : 'Capacidad medida con el texto actual de este marco (cambia con sus saltos de párrafo y su longitud de palabra)';
    return (
        <div
            data-frame-box
            data-box-key={key}
            data-hl={hover || isSel ? '' : undefined}
            style={cardStyleFor(r.bounds, pageW, pageH)}
            className={`absolute pointer-events-none border ${isSel ? 'z-20 border-2 border-solid shadow-lg' : 'z-10 border-dashed'} ${style2.border}
                ${hover && !isSel ? 'bg-indigo-500/10 outline outline-2 outline-indigo-400' : ''}
                ${inGalley ? 'ring-4 ring-indigo-500 ring-offset-1 border-2 border-solid' : ''}`}
        >
            {lockedBy && <LockBadge who={lockedBy} className="absolute left-0 -top-3.5 z-30" />}
            {isSel && !inGalley ? (
                <OversetTextarea
                    readOnly={!!lockedBy}
                    text={text}
                    highlightFrom={ov?.from}
                    approx={ov?.approx}
                    wrapperClassName="w-full h-full bg-white/90"
                    sharedClassName="p-1 leading-snug font-sans"
                    onChange={e => h.onChange(f.label, fromDisplayText(e.target.value))}
                    placeholder={placeholder}
                    spellCheck
                    lang="es"
                    aria-label={`Texto de ${f.label}${lockedBy ? ` (en uso por ${lockedBy}, solo lectura)` : ''}`}
                    title={`${f.label} · Esc deselecciona · Mayús+Intro: salto de línea dentro del párrafo (↵) · Ctrl+clic (o repetir el clic) elige el marco de debajo · doble clic o Ctrl+Intro: galera (notas) o barra de herramientas (marcos cortos) · F6: barra de herramientas`}
                    data-edit-key={key}
                    onDoubleClick={() => h.openGalley('text', f.label)}
                    onMouseDown={e => { if (h.shouldCycleFromEditor(e)) { e.preventDefault(); h.skipNextClick(); h.pickAt(e); } }}
                    onPaste={handleTablePaste}
                    onKeyDown={e => {
                        if (handleLineBreakKey(e, forcedBreak)) return;
                        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); h.openGalley('text', f.label); }
                        else if (e.key === 'Escape') {
                            e.preventDefault();
                            h.deselect();
                            requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-focus-key="${key}"]`)?.focus());
                        }
                    }}
                    className="pointer-events-auto h-full resize-none outline-none overflow-auto text-gray-900 caret-gray-900 placeholder:text-gray-400 placeholder:italic"
                    style={{ fontSize: `${fontPx}px` }}
                />
            ) : dirty && text && !inGalley ? (
                <div className="w-full h-full p-1 leading-snug font-sans overflow-hidden whitespace-pre-wrap bg-amber-50/80 text-gray-900" style={{ fontSize: `${fontPx}px` }}>{toDisplayText(text)}</div>
            ) : !text && placeholder ? (
                // Guía de la plantilla: gris claro e itálica; no es contenido (no está en la imagen ni se envía ni se cuenta)
                <div data-testid="frame-placeholder" data-ov className="w-full h-full p-1 leading-snug font-sans overflow-hidden whitespace-pre-wrap bg-white/70 text-gray-400 italic select-none" style={{ fontSize: `${fontPx}px` }}>{placeholder}</div>
            ) : null}
            <button
                type="button"
                data-ov
                data-focus-key={key}
                onFocus={() => h.setHover(key)}
                onBlur={() => h.clearHover(key)}
                onKeyDown={e => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); h.selectItem('text', f.label); h.openGalley('text', f.label); }
                    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); h.selectItem('text', f.label); }
                }}
                title={st.estimated ? capTitle : undefined}
                className={`pointer-events-none absolute right-0 top-full mt-0.5 px-1.5 py-0.5 rounded text-[10px] leading-none font-bold whitespace-nowrap shadow outline-none focus-visible:ring-2 focus-visible:ring-indigo-600 focus-visible:ring-offset-1 ${style2.pill} ${st.estimated ? 'opacity-70 italic' : ''}`}
            >
                <span className="sr-only">Marco de texto. Intro para editar, Ctrl+Intro para abrir la galera o la barra de herramientas. </span>
                <span title={capTitle}>
                    {st.estimated && '≈ '}{f.label} · {fmt(st.chars)}{st.capacityChars != null ? `/${fmt(st.capacityChars)}` : ''} car
                    {st.capacityWords != null ? ` · ${fmt(st.words)}/${fmt(st.capacityWords)} pal` : ` · ${fmt(st.words)} pal`}
                    {st.state === 'over' && (st.overChars > 0 ? ` · sobra ${fmt(st.overChars)}` : ` · sobran ${fmt(st.overWords)} pal`)}
                    {st.state === 'short' && st.capacityChars != null && ` · faltan ${fmt(Math.max(0, Math.ceil(st.capacityChars * fillThreshold) - st.chars))}`}
                    {st.state === 'fit' && ' · cabe'}
                    {st.state === 'empty' && ' · vacío'}
                </span>
                {hint && <BalanceBadge hint={hint} className="ml-1 text-[10px] leading-none" />}
                {bodyOk && st.state !== 'empty' && f.breaks?.map(b => (
                    <span key={`${b.kind}:${b.column}:${b.text}`} data-testid="break-note" title={breakTitle(b)}
                        className="ml-1 px-1 py-0.5 rounded bg-amber-300 text-gray-900">{breakLabel(b, st.estimated)}</span>
                ))}
                {!!f.tableOverset && (
                    <span data-testid="table-overset-note" title="La tabla del texto no cabe entera en el marco: acórtala, quita filas o amplía el espacio"
                        className="ml-1 px-1 py-0.5 rounded bg-red-600 text-white">{tableOversetLabel(f.tableOverset)}</span>
                )}
                {f.gaps?.map(g => (
                    <span key={`${g.frameId}:${g.column}`} data-testid="gap-note" title="Hueco al pie de la columna: las reglas de separación (conservar con siguiente, líneas juntas...) dejaron espacio sin usar mientras la historia sigue en la columna siguiente"
                        className="ml-1 px-1 py-0.5 rounded bg-amber-300 text-gray-900">{gapLabel(g)}</span>
                ))}
            </button>
        </div>
    );
});

/** Marcador rojo "+" (como el puerto de salida con texto desbordado de InDesign) en la esquina inferior derecha del último marco de la historia. */
const OversetMark = memo<{ r: RectView; store: DraftStore; pageW: number; pageH: number; renderedText?: string; h: BoxHandlers }>(
    ({ r, store, pageW, pageH, renderedText, h }) => {
        const f = r.frame;
        const text = useDraft(store, f.label);
        const ov = useMemo(() => oversetView(f, text, renderedText, isLeyendaLabel(f.label)), [f, text, renderedText]);
        if (!ov) return null;
        const title = oversetTitle(ov);
        return (
            <div style={cardStyleFor(r.bounds, pageW, pageH)} data-ov className="absolute z-40 pointer-events-none">
                <button type="button" data-testid="overset-mark" data-overset-label={f.label}
                    onClick={() => h.selectItem('text', f.label)}
                    onMouseDown={e => e.preventDefault()}
                    aria-label={`${f.label}: ${title}. Pulsa para abrir el marco`} title={title}
                    className={`pointer-events-auto absolute right-0 bottom-0 translate-x-1/3 translate-y-1/3 w-[18px] h-[18px] flex items-center justify-center rounded-[3px] border-2 border-red-600 bg-white text-red-600 text-[15px] leading-none font-black shadow hover:bg-red-600 hover:text-white focus-visible:ring-2 focus-visible:ring-red-600 focus-visible:ring-offset-1 ${ov.approx ? 'opacity-60' : ''}`}>
                    <span aria-hidden="true" className="-mt-px">+</span>
                </button>
            </div>
        );
    },
);

/** Marco de cuerpo seleccionado fuera de la galera (se cerró): botón para volver a abrirla. */
const TextTop = memo<{ r: RectView; pageW: number; pageH: number; h: BoxHandlers }>(({ r, pageW, pageH, h }) => (
    <div style={cardStyleFor(r.bounds, pageW, pageH)} className="absolute z-40 pointer-events-none">
        <button type="button" data-testid="open-galley" onClick={() => h.openGalley('text', r.frame.label)} onMouseDown={e => e.preventDefault()}
            aria-label={`Abrir la galera de ${r.frame.label}`} title="Abrir la galera (pantalla dividida)"
            className="pointer-events-auto absolute right-1 top-1 flex items-center gap-1 px-1.5 py-1 rounded bg-white/90 text-[10px] leading-none font-bold text-indigo-700 shadow hover:bg-white">
            <Columns2 size={12} /> Galera
        </button>
    </div>
));

/** Resultado/progreso de "Ajustar" por marco. `hash` = texto para el que se calculó (si el texto cambia, el resultado ya no aplica). */
interface FitUi { busy?: boolean; message?: string; ok?: boolean; hash?: string }

/** Ancho de la etiqueta (pill) del marco: el botón "Ajustar" se coloca a su izquierda. */
const usePillWidth = (key: string): number => {
    const [w, setW] = useState(0);
    useLayoutEffect(() => {
        const el = document.querySelector<HTMLElement>(`[data-focus-key="${key}"]`);
        if (!el) return;
        const upd = () => setW(el.offsetWidth);
        upd();
        if (typeof ResizeObserver === 'undefined') return;
        const ro = new ResizeObserver(upd);
        ro.observe(el);
        return () => ro.disconnect();
    }, [key]);
    return w;
};

const FitButton: React.FC<{ r: RectView; pageW: number; pageH: number; ui: FitUi | undefined; isSel: boolean; h: BoxHandlers; stale?: boolean }> = ({ r, pageW, pageH, ui, isSel, h, stale }) => {
    const label = r.frame.label;
    const pillW = usePillWidth(`text:${normalizeTag(label)}`);
    const busy = !!ui?.busy;
    return (
        <div style={cardStyleFor(r.bounds, pageW, pageH)} className="absolute z-40 pointer-events-none">
            {/* Con "Etiquetas" apagado se oculta como el resto de indicadores, salvo en el marco seleccionado (sin data-ov) */}
            <button type="button" data-ov={isSel ? undefined : ''} data-testid="fit-frame" data-fit-label={label}
                onClick={() => h.fitFrame(label)} onMouseDown={e => e.preventDefault()} disabled={busy}
                aria-label={`Ajustar ${label}`}
                title="Ajustar: microajusta el tracking de unos pocos párrafos (±10, sin IA) para quitar huecos, recuperar líneas si sobra texto o llegar al pie si falta"
                style={{ right: pillW + 4 }}
                className={`pointer-events-auto absolute top-full mt-0.5 flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] leading-none font-bold whitespace-nowrap shadow border disabled:opacity-70 focus-visible:ring-2 focus-visible:ring-indigo-600 ${stale ? 'bg-indigo-600 border-indigo-800 text-white ring-2 ring-amber-400 hover:bg-indigo-700' : 'bg-white border-indigo-300 text-indigo-700 hover:bg-indigo-50'}`}
                data-stale={stale ? '1' : undefined}>
                {busy ? <Loader2 size={10} className="animate-spin" /> : <AlignJustify size={10} />} {busy ? 'Ajustando…' : 'Ajustar'}
            </button>
        </div>
    );
};

/** "≈ ajuste anterior": la nota se editó después de Ajustar y se muestra con el último ajuste como aproximación (pulsa Ajustar para recalcularlo). */
const ApproxChip: React.FC<{ r: RectView; pageW: number; pageH: number; isSel: boolean; offset: number; busy: boolean }> = ({ r, pageW, pageH, isSel, offset, busy }) => {
    const pillW = usePillWidth(`text:${normalizeTag(r.frame.label)}`);
    return (
        <div style={cardStyleFor(r.bounds, pageW, pageH)} className="absolute z-40 pointer-events-none">
            <span data-ov={isSel ? undefined : ''} data-testid="fit-approx" data-fit-label={r.frame.label}
                title="El texto cambió desde «Ajustar»: se muestra con el último ajuste de tipografía como aproximación y se reajusta solo en unos segundos (o al exportar)."
                style={{ right: pillW + 4 + offset }}
                className="absolute top-full mt-0.5 flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] leading-none font-bold whitespace-nowrap shadow bg-amber-100 border border-amber-400 text-amber-900">
                {busy ? <Loader2 size={10} className="animate-spin" /> : null} ≈ ajuste anterior
            </span>
        </div>
    );
};

/** Versión compacta de la propuesta del escalón siguiente de Ajustar, bajo la etiqueta del marco: abre la galera, donde está la propuesta con previsualización. */
const ProposalChip = memo<{ r: RectView; pageW: number; pageH: number; proposal: Proposal; isSel: boolean; h: BoxHandlers }>(({ r, pageW, pageH, proposal, isSel, h }) => (
    <div style={cardStyleFor(r.bounds, pageW, pageH)} className="absolute z-40 pointer-events-none">
        <button type="button" data-ov={isSel ? undefined : ''} data-testid="fit-proposal-chip" data-fit-label={r.frame.label}
            onClick={() => { h.selectItem('text', r.frame.label); h.openGalley('text', r.frame.label); }} onMouseDown={e => e.preventDefault()}
            title={`${proposal.message} Abre la galera para ver la propuesta con previsualización.`}
            className="pointer-events-auto absolute right-0 top-full mt-[22px] flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] leading-none font-bold whitespace-nowrap shadow bg-indigo-600 text-white hover:bg-indigo-700 focus-visible:ring-2 focus-visible:ring-indigo-600">
            {proposal.busy ? <Loader2 size={10} className="animate-spin" /> : <AlignJustify size={10} />} {proposal.message}
        </button>
    </div>
));

/** Botón "Ajustar" del marco, junto a su etiqueta: solo si el marco es de cuerpo y lo necesita (sobra texto, falta texto o huecos) y no está ya ajustado. Se suscribe a su propio texto: escribir en otro marco no lo repinta. */
const FitTop = memo<{ r: RectView; store: DraftStore; pageW: number; pageH: number; fillThreshold: number; bodyOk: boolean; renderedText?: string; ui: FitUi | undefined; isSel: boolean; h: BoxHandlers }>(
    ({ r, store, pageW, pageH, fillThreshold, bodyOk, renderedText, ui, isSel, h }) => {
        const f = r.frame;
        const text = useDraft(store, f.label);
        const hasFit = useSyncExternalStore(store.subscribeAll, () => !!store.getFit(normalizeTag(f.label)));
        const approx = useSyncExternalStore(store.subscribeAll, () => !!store.getStaleFit(normalizeTag(f.label)));
        const st = classifyCount(text, f.capacityChars, f.capacityWords, fillThreshold, false, isLeyendaLabel(f.label));
        const show = shouldShowFit({
            state: st.state, hasGaps: !!f.gaps?.length,
            stale: approx,
            hasBreaks: !!f.breaks?.length && !isEstimated(text, renderedText), // como emptyLast: la medida es del último render
            emptyLast: isEstimated(text, renderedText) ? 0 : f.emptyLast, // la medida es del último render: si el texto cambió, no vale
            eligible: bodyOk && hasFitParagraphs(text), hasFit,
            done: !!ui?.hash && !ui.busy && ui.hash === textHash(text), busy: ui?.busy,
        });
        if (!show && !approx) return null;
        return <>
            {show && <FitButton r={r} pageW={pageW} pageH={pageH} ui={ui} isSel={isSel} h={h} stale={approx} />}
            {approx && <ApproxChip r={r} pageW={pageW} pageH={pageH} isSel={isSel} offset={show ? 76 : 0} busy={!!ui?.busy} />}
        </>;
    },
);

/** Con "Etiquetas" apagado la página queda limpia: solo el marco en hover/seleccionado (data-hl) conserva contorno y botones. Se oculta con opacidad (siguen siendo enfocables con teclado). */
const OVERLAYS_OFF_CSS = `
[data-overlays="off"] [data-ov]:not([data-hl]):not(:focus-within):not(:focus-visible) { opacity: 0 !important; }
[data-overlays="off"] [data-ov]:not([data-hl]), [data-overlays="off"] [data-ov]:not([data-hl]) * { pointer-events: none !important; }
[data-overlays="off"] [data-frame-box]:not([data-hl]) { border-color: transparent !important; background-color: transparent !important; box-shadow: none !important; }
`;

const PageImage = memo<{ src: string; alt: string; stale: boolean }>(({ src, alt, stale }) => (
    <img
        src={src}
        alt={alt}
        className={`absolute inset-0 w-full h-full select-none transition-opacity ${stale ? 'opacity-60' : ''}`}
        draggable={false}
    />
));

// --------------------------------------------------------------------------- //
// Barra de estado (se suscribe a los borradores: el editor no se repinta al teclear)
// --------------------------------------------------------------------------- //

const RefreshControls: React.FC<{
    store: DraftStore; computePending: () => boolean; refreshing: boolean; error: string | null; pageStale: boolean; onRefresh: () => void;
    renderedTexts: Record<string, string>; renderedImagesSig: string; imagesSig: string;
}> = ({ store, computePending, refreshing, error, pageStale, onRefresh }) => {
    const pending = useSyncExternalStore(store.subscribeAll, computePending);
    const statusText = refreshing ? 'Actualizando vista…' : pending ? 'Cambios sin renderizar' : pageStale ? 'Página desactualizada' : 'Vista al día';
    return (
        <>
            <span className={`flex items-center gap-1.5 text-xs font-bold ${error ? 'text-red-600' : pending || pageStale ? 'text-amber-600' : 'text-gray-400'}`} role="status">
                {refreshing && <Loader2 size={13} className="animate-spin" />}
                {error ? <><AlertCircle size={13} /> {error}</> : statusText}
            </span>
            <button onClick={onRefresh} disabled={refreshing && !pending}
                className="px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50 transition-all active:scale-95"
                title="Volver a renderizar la página con los textos actuales">
                <RefreshCw size={13} className={refreshing ? 'animate-spin' : ''} /> Actualizar vista
            </button>
        </>
    );
};

// --------------------------------------------------------------------------- //
// Galera y barras flotantes (leen el borrador por sí mismas)
// --------------------------------------------------------------------------- //

const statusFor = (text: string, f: FrameAnalysis, renderedTexts: Record<string, string>, fillThreshold: number) =>
    withRenderOverset(classifyCount(text, f.capacityChars, f.capacityWords, fillThreshold, isEstimated(text, renderedTextOf(renderedTexts, f.label)), isLeyendaLabel(f.label)), f);

interface FitControl {
    ui: FitUi | undefined;
    /** Historia de cuerpo (estilo dominante no es título, leyenda, crédito ni folio). */
    bodyOk: boolean;
    onFit: (label: string) => void;
    onUndo: (label: string) => void;
    /** Propuesta del escalón siguiente (intertítulo / IA) y sus acciones. */
    proposal?: Proposal;
    api?: FitProposalApi;
}

interface FrameTextProps {
    frame: FrameAnalysis; store: DraftStore; renderedTexts: Record<string, string>; fillThreshold: number; aiConfig?: AiConfig;
    onChange: (label: string, raw: string) => void; intertitleRule?: IntertitleRule | null;
}

const GalleyHost: React.FC<FrameTextProps & {
    options: GalleyOption[]; onSelectLabel: (label: string) => void; onClose: () => void; placeholder?: string; forcedBreak?: boolean;
    fitCtl?: FitControl; style?: React.CSSProperties; className?: string;
}> = ({ frame, store, renderedTexts, fillThreshold, aiConfig, onChange, intertitleRule, options, onSelectLabel, onClose, placeholder, forcedBreak, fitCtl, style, className }) => {
    const text = useDraft(store, frame.label);
    const lockedBy = useLock(store, frame.label);
    useSyncExternalStore(store.subscribeAll, () => store.version); // el ajuste se descarta al editar
    const hasFit = !!store.getFit(normalizeTag(frame.label));
    const approx = !!store.getStaleFit(normalizeTag(frame.label));
    const key = normalizeTag(frame.label);
    const { proposal, api } = fitCtl ?? {};
    const proposalNode = proposal && api && !fitCtl?.ui?.busy ? (
        <FitProposals p={proposal} h={{
            onAccept: () => { void api.accept(key, frame.label); }, onReject: () => api.reject(key, frame.label),
            onTitle: t => api.setTitle(key, t), onRemeasure: () => { void api.remeasure(key, frame.label); },
            onDecide: (w, a) => { void api.decide(key, frame.label, w, a); },
        }} />
    ) : undefined;
    const hint = useMemo(() => fitCtl?.bodyOk ? frameBalanceHint(frame, text, renderedTextOf(renderedTexts, frame.label)) : null, [fitCtl?.bodyOk, frame, text, renderedTexts]);
    const fit: FitState | undefined = fitCtl && fitCtl.bodyOk && !isLeyendaLabel(frame.label)
        ? { busy: !!fitCtl.ui?.busy, hasFit, approx, needs: approx || !!hint, message: fitCtl.ui?.message, ok: fitCtl.ui?.ok, canRun: hasFitParagraphs(text),
            proposal: proposalNode, proposalSummary: proposal && !fitCtl?.ui?.busy ? proposal.message : undefined,
            onFit: () => fitCtl.onFit(frame.label), onUndo: () => fitCtl.onUndo(frame.label) }
        : undefined;
    return <GalleyEditor label={frame.label} options={options} onSelectLabel={onSelectLabel} onClose={onClose}
        text={text} onTextChange={t => onChange(frame.label, t)} placeholder={placeholder} forcedBreak={forcedBreak} lockedBy={lockedBy}
        status={statusFor(text, frame, renderedTexts, fillThreshold)} overset={oversetView(frame, text, renderedTextOf(renderedTexts, frame.label), isLeyendaLabel(frame.label))}
        fillThreshold={fillThreshold} aiConfig={aiConfig} intertitleRule={intertitleRule} gaps={frame.gaps} tableOverset={frame.tableOverset} breaks={fitCtl?.bodyOk && !isLeyendaLabel(frame.label) ? frame.breaks ?? undefined : undefined} breaksApprox={isEstimated(text, renderedTextOf(renderedTexts, frame.label))} fit={fit} balanceHint={hint} style={style} className={className} />;
};

const TextBarHost: React.FC<FrameTextProps & { place: React.ComponentProps<typeof TextBar>['place'] }> = ({ frame, store, renderedTexts, fillThreshold, aiConfig, onChange, intertitleRule, place }) => {
    const text = useDraft(store, frame.label);
    const lockedBy = useLock(store, frame.label);
    const key = `text:${normalizeTag(frame.label)}`;
    return <TextBar label={frame.label} text={text} lockedBy={lockedBy} status={statusFor(text, frame, renderedTexts, fillThreshold)}
        overset={oversetView(frame, text, renderedTextOf(renderedTexts, frame.label), isLeyendaLabel(frame.label))}
        fillThreshold={fillThreshold} aiConfig={aiConfig} intertitleRule={intertitleRule ?? null} place={place}
        onChange={t => onChange(frame.label, t)} getTextarea={() => document.querySelector<HTMLTextAreaElement>(`textarea[data-edit-key="${key}"]`)} />;
};

// --------------------------------------------------------------------------- //
// Editor
// --------------------------------------------------------------------------- //

export const PageEditor = forwardRef<PageEditorHandle, PageEditorProps>(function PageEditor({
    analysis, stories, renderedTexts, onTextsChange, buildPayload, buildStories, initialFits, onFitsChange, onAnalysis, placeholders, forcedBreakLabels, focusRequest, images = [], renderedImagesSig = '',
    onAssignImage, onRemoveImage, aiConfig, fillThreshold = 0.9, fullscreen = false, onToggleFullscreen, collab, className = '',
}, ref) {
    const [pageIdx, setPageIdx] = useState(0);
    const [zoom, setZoom] = useState(1);
    const [overlays, setOverlays] = useState(getShowOverlays);
    const toggleOverlays = useCallback(() => setOverlays(v => { setShowOverlays(!v); return !v; }), []);
    const [refreshing, setRefreshing] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [canvasWidth, setCanvasWidth] = useState(0);
    const canvasRef = useRef<HTMLDivElement>(null);
    /** Zona de la página (scroll) y su contenedor, donde se anclan las barras flotantes. */
    const scrollerRef = useRef<HTMLDivElement>(null);
    const areaRef = useRef<HTMLDivElement>(null);
    const rowRef = useRef<HTMLDivElement>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const pickLabel = useRef<string | null>(null);
    // Selección tipo InDesign: en reposo los marcos son contornos; un clic selecciona y solo el seleccionado se edita
    const [selected, setSelected] = useState<{ kind: PanelItemKind; label: string } | null>(null);
    const [hoverKey, setHoverKey] = useState<string | null>(null);
    const [dropKey, setDropKey] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const lastPick = useRef<LastPick | null>(null);
    /** Marco al que apunta un doble clic (el que el usuario veía seleccionado antes del primer clic del par). */
    const dblTarget = useRef<string | null>(null);
    const focusOnSelect = useRef(false);
    /** Solo las selecciones por teclado / "Ir a marco" hacen scroll; con un clic la página no debe moverse bajo el cursor. */
    const scrollOnSelect = useRef(false);
    /** Tras un clic que ya eligió desde el editor (mousedown), el `click` posterior sobre la capa no vuelve a ciclar. */
    const skipClickUntil = useRef(0);
    // Píxeles de cada foto asignada (por archivo) para calcular los ppp efectivos
    const dimsAsked = useRef(new Set<File>());
    const [dims, setDims] = useState<Map<File, { w: number; h: number } | null>>(() => new Map());
    const coord = useRef(new RefreshCoordinator()).current;

    // Galera (pantalla dividida) de la nota de cuerpo en edición; null: cerrada
    const [galleyLabel, setGalleyLabel] = useState<string | null>(null);
    const [split, setSplit] = useState(getGalleySplit);
    const [rowW, setRowW] = useState(0);
    const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.matchMedia ? !window.matchMedia('(min-width: 1024px)').matches : false);
    useEffect(() => {
        if (typeof window === 'undefined' || !window.matchMedia) return;
        const mq = window.matchMedia('(min-width: 1024px)');
        const on = () => setNarrow(!mq.matches);
        on();
        mq.addEventListener('change', on);
        return () => mq.removeEventListener('change', on);
    }, []);
    useEffect(() => {
        const el = rowRef.current;
        if (!el) return;
        const update = () => setRowW(Math.round(el.getBoundingClientRect().width));
        update();
        if (typeof ResizeObserver === 'undefined') return;
        const ro = new ResizeObserver(update);
        ro.observe(el);
        return () => ro.disconnect();
    }, []);

    // FOLIO/FECHA los rellena la función Folio (no el editor): no se editan ni se cuentan como vacíos
    const folioLabels = useMemo(() => folioLabelSet(stories), [stories]);
    /** Regla de intertítulos automáticos por etiqueta normalizada (sale del GREP de la plantilla; ver utils/textMarkup). */
    const interMax = useMemo(() => {
        const m = new Map<string, IntertitleRule>();
        for (const s of stories) { const k = normalizeTag(s.scriptLabel); if (k && s.intertitleRule && !m.has(k)) m.set(k, s.intertitleRule); }
        return m;
    }, [stories]);
    const editableFrames = useMemo(() => analysis.frames.filter(f => isEditableFrame(f) && !folioLabels.has(normalizeTag(f.label))), [analysis.frames, folioLabels]);
    const photoRects = useMemo(() => (onAssignImage ? (analysis.images ?? []) : []).filter(r => isEditableLabel(r.label)), [analysis.images, onAssignImage]);
    const order = useMemo(() => buildReadingOrder(editableFrames, photoRects), [editableFrames, photoRects]);

    // Borradores locales (fuera del estado de React): el usuario escribe aquí y se propaga hacia arriba con debounce
    const [store] = useState(() => new DraftStore(toDrafts(analysis.frames, stories), initialFits));
    const onFitsChangeRef = useRef(onFitsChange);
    onFitsChangeRef.current = onFitsChange;
    store.onFitsChange = fits => onFitsChangeRef.current?.(fits);
    useEffect(() => {
        // Etiquetas nuevas (p. ej. tras un re-análisis) toman el texto de las historias; las existentes no se pisan
        store.seedMissing(toDrafts(editableFrames, stories));
    }, [store, editableFrames, stories]);

    const framesRef = useRef(editableFrames);
    framesRef.current = editableFrames;
    const analysisRef = useRef(analysis);
    analysisRef.current = analysis;
    const payloadRef = useRef(buildPayload);
    payloadRef.current = buildPayload;
    const storiesXmlRef = useRef(buildStories);
    storiesXmlRef.current = buildStories;
    const onAnalysisRef = useRef(onAnalysis);
    onAnalysisRef.current = onAnalysis;
    const onTextsChangeRef = useRef(onTextsChange);
    onTextsChangeRef.current = onTextsChange;
    const imagesRef = useRef(images);
    imagesRef.current = images;
    const renderedSigRef = useRef(renderedImagesSig);
    renderedSigRef.current = renderedImagesSig;
    const renderedTextsRef = useRef(renderedTexts);
    renderedTextsRef.current = renderedTexts;
    const imagesSig = imagesSignature(images);

    // Propagación agrupada al padre (historias + texto por lote) y refresco con debounce
    const [sync] = useState(() => new DebouncedSync(updates => onTextsChangeRef.current(updates)));
    const refreshRef = useRef<() => void>(() => {});
    const dirtyRef = useRef<() => boolean>(() => false);
    const [refreshTimer] = useState(() => new Debouncer(() => { if (dirtyRef.current()) refreshRef.current(); }, REFRESH_DEBOUNCE_MS));

    useEffect(() => {
        for (const img of images) {
            if (dimsAsked.current.has(img.file)) continue;
            dimsAsked.current.add(img.file);
            getImageInfo(img.file).then(info => {
                setDims(prev => new Map(prev).set(img.file, info ? { w: info.width, h: info.height } : null));
            });
        }
    }, [images]);

    const currentTexts = useCallback((): Record<string, string> => {
        const out: Record<string, string> = {};
        for (const f of framesRef.current) out[f.label] = store.get(normalizeTag(f.label));
        return out;
    }, [store]);

    /** Hay cambios respecto a lo renderizado (textos o fotos). */
    const computePending = useCallback(
        () => textsDiffer(currentTexts(), renderedTextsRef.current) || imagesSignature(imagesRef.current) !== renderedSigRef.current,
        [currentTexts],
    );

    // Textos de la última petición lanzada (o de lo renderizado): con ellos se decide si hace falta otro refresco
    const lastReq = useRef(renderedTexts);
    useEffect(() => { lastReq.current = renderedTexts; }, [renderedTexts]);
    dirtyRef.current = () => textsDiffer(currentTexts(), lastReq.current);

    // Imagen de cada página: el refresco solo renderiza la visible; las demás quedan desactualizadas hasta que se navega a ellas
    const verRef = useRef(0);
    const renderedFitsSig = useRef(JSON.stringify(store.fitsSnapshot()));
    const imgsRef = useRef<Record<number, PageImgRec>>({});
    const seenAnalysis = useRef<AnalysisResult | null>(null);
    if (seenAnalysis.current !== analysis) {
        imgsRef.current = mergePageImages(imgsRef.current, analysis.pages, verRef.current);
        seenAnalysis.current = analysis;
    }

    const pages = analysis.pages;
    const safeIdx = Math.min(pageIdx, Math.max(0, pages.length - 1));
    const page = pages[safeIdx];
    const pageIndexRef = useRef(page?.index ?? 0);
    pageIndexRef.current = page?.index ?? 0;
    const wantedScale = page ? pickScale(canvasWidth, typeof window !== 'undefined' ? window.devicePixelRatio : 1, page.width) : 1.5;
    const scaleRef = useRef(wantedScale);
    scaleRef.current = wantedScale;

    const refresh = useCallback(async () => {
        refreshTimer.cancel();
        sync.flush(); // el padre recibe ya lo escrito (historias al día antes de cualquier payload)
        const { id, signal } = coord.begin();
        const sent = currentTexts();
        const sentSig = imagesSignature(imagesRef.current);
        const render = { pdf: false, marks: false, pages: [pageIndexRef.current], scale: scaleRef.current, format: 'webp' as const };
        lastReq.current = sent;
        setRefreshing(true);
        setError(null);
        try {
            let result: AnalysisResult;
            if (sentSig !== renderedSigRef.current) {
                // Fotos nuevas/cambiadas/quitadas: el IDML del job ya no sirve (sus enlaces cambian); análisis completo
                const { blob, images: files } = await payloadRef.current(sent);
                if (signal.aborted) return;
                result = await analyzeIdml(blob, files, 'page', 0.9, signal, render);
            } else {
                result = await previewTexts(analysisRef.current.jobId, sent, () => payloadRef.current(sent), { signal, render, stories: storiesXmlRef.current?.(sent) });
            }
            if (!coord.isCurrent(id)) return;
            const fitsSig = JSON.stringify(store.fitsSnapshot());
            if (textsDiffer(sent, renderedTextsRef.current) || sentSig !== renderedSigRef.current || fitsSig !== renderedFitsSig.current) verRef.current++;
            renderedFitsSig.current = fitsSig;
            onAnalysisRef.current({ ...result, frames: mergeGaps(analysisRef.current.frames, result.frames) }, sent, sentSig);
        } catch (err: any) {
            if (!coord.isCurrent(id) || err?.name === 'AbortError') return;
            lastReq.current = renderedTextsRef.current;
            setError(err?.message || 'No se pudo actualizar la vista');
        } finally {
            if (coord.isCurrent(id)) setRefreshing(false);
        }
    }, [coord, currentTexts, refreshTimer, store, sync]);
    refreshRef.current = refresh;

    /** Cambio de marco / cierre del panel: si hay texto sin renderizar se pide ya, sin esperar al debounce. */
    const refreshIfDirty = useCallback(() => { if (dirtyRef.current()) refreshRef.current(); }, []);

    // Foto asignada, cambiada o quitada: se renderiza en cuanto cambia (sin esperar al debounce de escritura)
    const requestedSig = useRef(renderedImagesSig);
    useEffect(() => {
        if (imagesSig === requestedSig.current) return;
        requestedSig.current = imagesSig;
        refresh();
    }, [imagesSig, refresh]);

    // Navegar a una página desactualizada (o más zoom) la renderiza en ese momento
    const autoKey = useRef('');
    useEffect(() => {
        if (!page) return;
        if (!pageNeedsRender(imgsRef.current[page.index], verRef.current, false, wantedScale)) return;
        const key = `${page.index}|${verRef.current}|${wantedScale}`;
        if (autoKey.current === key) return; // una sola vez por combinación: sin bucles si el backend no devuelve lo pedido
        autoKey.current = key;
        refreshRef.current();
    }, [analysis, page?.index, wantedScale]); // eslint-disable-line react-hooks/exhaustive-deps

    // Al salir del editor no se pierde texto: se entrega lo pendiente y se cancela lo que esté en vuelo
    useEffect(() => () => { refreshTimer.cancel(); sync.flush(); coord.cancel(); }, [coord, refreshTimer, sync]);
    useImperativeHandle(ref, () => ({ flush: () => { refreshTimer.cancel(); sync.flush(); } }), [refreshTimer, sync]);

    // Ancho real del lienzo (para escalar la tipografía del área de edición y elegir la escala del render)
    useEffect(() => {
        const el = canvasRef.current;
        if (!el) return;
        const update = () => setCanvasWidth(Math.round(el.getBoundingClientRect().width));
        update();
        if (typeof ResizeObserver === 'undefined') return;
        const ro = new ResizeObserver(update);
        ro.observe(el);
        return () => ro.disconnect();
    }, [zoom, pageIdx, analysis.jobId]);

    // El aviso (p. ej. "suelta la imagen sobre una foto") se apaga solo
    useEffect(() => {
        if (!notice) return;
        const t = setTimeout(() => setNotice(null), 5000);
        return () => clearTimeout(t);
    }, [notice]);

    // Selección hecha desde la página (clic, teclado, "Ir a marco"): foco al textarea o al marco de foto y scroll
    const selectedKey = selected ? `${selected.kind}:${normalizeTag(selected.label)}` : null;
    useEffect(() => {
        if (!selectedKey || !focusOnSelect.current) return;
        // Con la galera abierta en esta nota, el foco es del textarea de la galera (lo toma ella al abrirse)
        if (galleyLabel && selectedKey === `text:${normalizeTag(galleyLabel)}`) { focusOnSelect.current = false; scrollOnSelect.current = false; return; }
        const el = document.querySelector<HTMLElement>(`[data-edit-key="${selectedKey}"]`) ?? document.querySelector<HTMLElement>(`[data-focus-key="${selectedKey}"]`);
        if (!el) return; // el marco aún no está en la página actual: se reintenta al cambiar de página
        focusOnSelect.current = false;
        el.focus({ preventScroll: true });
        if (scrollOnSelect.current) document.querySelector(`[data-box-key="${selectedKey}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
        scrollOnSelect.current = false;
    }, [selectedKey, pageIdx]);

    // Al cambiar de marco seleccionado: lo escrito pasa al padre y, si hay cambios sin renderizar, se refresca de inmediato
    const prevSelectedKey = useRef(selectedKey);
    useEffect(() => {
        if (prevSelectedKey.current === selectedKey) return;
        prevSelectedKey.current = selectedKey;
        sync.flush();
        refreshIfDirty();
    }, [selectedKey, sync, refreshIfDirty]);

    // Por historia: el primer tramo que cae en una página es el editable; los demás solo remiten a él
    const allRects = useMemo<RectView[]>(() => editableFrames.flatMap(f => {
        const rects = f.rects && f.rects.length > 0
            ? f.rects
            : (f.bounds ? [{ frameId: f.frameIds[0], page: f.page, bounds: f.bounds }] : []);
        const primaryIdx = rects.findIndex(r => r.page != null && r.bounds);
        const lastIdx = rects.length - 1 - [...rects].reverse().findIndex(r => r.page != null && r.bounds);
        return rects.flatMap((r, i): RectView[] => (r.page != null && r.bounds)
            ? [{ frame: f, bounds: r.bounds, page: r.page, primary: i === primaryIdx, last: i === lastIdx, key: `${f.label}-${r.frameId}-${i}` }]
            : []);
    }), [editableFrames]);
    const onPage = useMemo(() => allRects.filter(r => r.page === page?.index), [allRects, page?.index]);
    /** Historias de cuerpo (estilo dominante no es título, leyenda, crédito ni folio) por etiqueta normalizada: solo esas se ajustan. */
    const bodyCache = useRef(new Map<string, { xml: string; ok: boolean }>());
    const bodyLabels = useMemo(() => {
        const out = new Set<string>();
        for (const st of stories) {
            const k = normalizeTag(st.scriptLabel);
            if (!k || !st.originalXml) continue;
            let c = bodyCache.current.get(st.name);
            if (!c || c.xml !== st.originalXml) { c = { xml: st.originalXml, ok: isBodyStory(st.originalXml, st.scriptLabel) }; bodyCache.current.set(st.name, c); }
            if (c.ok) out.add(k);
        }
        return out;
    }, [stories]);
    const imageRects = useMemo(() => photoRects.filter(r => r.page === page?.index), [photoRects, page?.index]);
    const primaryPageOf = useCallback((label: string): number | null =>
        allRects.find(r => r.frame.label === label && r.primary)?.page ?? null, [allRects]);

    // Marcos elegibles en esta página (texto y foto), en pt relativos a la página: solo cambian al cambiar de página/análisis
    const boxes = useMemo<PageBox[]>(() => [
        ...imageRects.map((r): PageBox => ({ kind: 'photo', label: r.label, bounds: r.bounds })),
        ...onPage.map((r): PageBox => ({ kind: 'text', label: r.frame.label, bounds: r.bounds, continuation: !r.primary })),
    ], [imageRects, onPage]);

    // Últimos valores para los manejadores estables de los marcos memoizados
    const latest = useRef({
        page, boxes, selectedKey, galleyLabel, bodyLabels, primaryPageOf, order, analysis, onAssignImage, onRemoveImage,
    });
    latest.current = { page, boxes, selectedKey, galleyLabel, bodyLabels, primaryPageOf, order, analysis, onAssignImage, onRemoveImage };

    const pointOf = useCallback((e: { clientX: number; clientY: number }) => {
        const rect = canvasRef.current?.getBoundingClientRect();
        const pg = latest.current.page;
        if (!rect || rect.width === 0 || !pg) return null;
        return { x: ((e.clientX - rect.left) / rect.width) * pg.width, y: ((e.clientY - rect.top) / rect.height) * pg.height };
    }, []);

    /** Pasa el foco a la barra flotante del marco seleccionado (F6, Ctrl+Intro en marcos cortos y fotos). */
    const focusBar = useCallback(() => {
        areaRef.current?.querySelector<HTMLElement>('[data-floating-bar] button, [data-floating-bar] select')?.focus();
    }, []);
    /** Selecciona un marco. Una nota de cuerpo abre su galera (o cambia la de la galera abierta); un marco corto la cierra y se edita con zoom en la página. */
    const selectItem = useCallback((kind: PanelItemKind, label: string, focus = true, scroll = true) => {
        const key = `${kind}:${normalizeTag(label)}`;
        const same = latest.current.selectedKey === key;
        setSelected({ kind, label });
        scrollOnSelect.current = scroll;
        focusOnSelect.current = focus;
        if (kind === 'text') {
            if (frameMode(label, latest.current.bodyLabels) === 'body') {
                // Volver a pulsar la nota que se acaba de cerrar no la reabre (se escribe en la página); otro marco sí
                if (!same || latest.current.galleyLabel != null) setGalleyLabel(label);
            } else setGalleyLabel(null);
        }
    }, []);
    const openGalley = useCallback((kind: PanelItemKind, label: string) => {
        if (kind === 'text' && frameMode(label, latest.current.bodyLabels) === 'body') {
            setSelected({ kind, label });
            setGalleyLabel(label);
        } else requestAnimationFrame(focusBar);
    }, [focusBar]);
    const chooseBox = useCallback((b: PageBox) => {
        if (b.continuation) {
            const target = latest.current.primaryPageOf(b.label);
            if (target != null) setPageIdx(target);
        }
        selectItem(b.kind, b.label, true, false);
    }, [selectItem]);
    /** Clic de selección por punto: menor área; repetir el clic en el mismo punto cicla al marco de debajo. */
    const pickAt = useCallback((e: { clientX: number; clientY: number; detail?: number; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean }) => {
        const pt = pointOf(e);
        if (!pt) return;
        const cands = boxesAt(latest.current.boxes, pt.x, pt.y);
        const mod = !!(e.ctrlKey || e.metaKey || e.altKey);
        // Segundo clic de un doble clic: no cicla (el doble clic abre la galera del marco ya seleccionado)
        if ((e.detail ?? 1) > 1 && !mod) return;
        const sk = latest.current.selectedKey;
        const last = lastPick.current && lastPick.current.key === sk ? lastPick.current : null;
        const repeated = !!last && Math.hypot(last.x - e.clientX, last.y - e.clientY) <= CYCLE_TOLERANCE_PX && cands.some(c => boxKey(c) === last.key);
        const picked = cycleSelect(cands, last, e.clientX, e.clientY);
        if (!picked) { lastPick.current = null; dblTarget.current = null; setSelected(null); return; }
        lastPick.current = { x: e.clientX, y: e.clientY, key: boxKey(picked) };
        dblTarget.current = repeated ? last!.key : boxKey(picked);
        chooseBox(picked);
    }, [pointOf, chooseBox]);
    /**
     * Clic dentro del marco que se edita: con Ctrl/Alt/⌘, o repitiendo el punto del clic que lo eligió
     * (hay marcos debajo), cicla al marco de debajo en vez de colocar el cursor. Otro punto = cursor normal.
     */
    const shouldCycleFromEditor = useCallback((e: React.MouseEvent): boolean => {
        const pt = pointOf(e);
        if (!pt) return false;
        const cands = boxesAt(latest.current.boxes, pt.x, pt.y);
        if (cands.length < 2) return false;
        if (e.ctrlKey || e.metaKey || e.altKey) return true;
        const last = lastPick.current;
        return e.detail <= 1 && !!last && last.key === latest.current.selectedKey && Math.hypot(last.x - e.clientX, last.y - e.clientY) <= CYCLE_TOLERANCE_PX;
    }, [pointOf]);
    const onCaptureDoubleClick = (e: React.MouseEvent) => {
        const pt = pointOf(e);
        if (!pt) return;
        const cands = boxesAt(boxes, pt.x, pt.y);
        const target = cands.find(c => boxKey(c) === dblTarget.current) ?? cands[0];
        if (!target) return;
        selectItem(target.kind, target.label);
        openGalley(target.kind, target.label);
    };
    const onCaptureMove = (e: React.MouseEvent) => {
        const pt = pointOf(e);
        const top = pt ? boxesAt(boxes, pt.x, pt.y)[0] : undefined;
        const k = top ? boxKey(top) : null;
        setHoverKey(cur => (cur === k ? cur : k));
    };

    const takeFile = useCallback((label: string, files: FileList | File[] | null | undefined): boolean => {
        const file = Array.from(files ?? []).find(f => f.type.startsWith('image/'));
        if (!file) { setNotice('El archivo soltado no es una imagen.'); return false; }
        latest.current.onAssignImage?.(label, file);
        focusOnSelect.current = false;
        setSelected({ kind: 'photo', label });
        return true;
    }, []);
    const pickPhoto = useCallback((label: string) => {
        pickLabel.current = label;
        fileInputRef.current?.click();
    }, []);

    // Escribir: solo toca el borrador local y programa la propagación y el refresco (sin repintar el editor)
    const handleChange = useCallback((label: string, raw: string) => {
        const text = sanitizePlainText(raw);
        if (store.lockedBy(normalizeTag(label))) return; // otra persona la tiene: solo lectura
        if (!store.set(normalizeTag(label), text)) return;
        sync.schedule(label, text);
        refreshTimer.trigger();
    }, [store, sync, refreshTimer]);

    // Página compartida en el servidor: bloqueos ajenos (solo lectura), textos que llegan de otra persona y bloqueo de la nota activa
    useEffect(() => {
        if (!collab) return;
        const applyLocks = () => {
            const next: Record<string, string> = {};
            for (const [k, l] of Object.entries<{ name?: string | null; email: string }>(collab.getLocks())) next[k] = l.name || l.email;
            store.setLocks(next);
        };
        applyLocks();
        const offLocks = collab.subscribeLocks(applyLocks);
        const offRemote = collab.onRemote(items => {
            for (const it of items) { const k = normalizeTag(it.label); store.set(k, it.text); store.loadFit(k, it.fit as StoryFit | null); }
            refreshTimer.trigger();
        });
        return () => { offLocks(); offRemote(); store.setLocks({}); };
    }, [collab, store, refreshTimer]);
    const activeLockLabel = galleyLabel ?? (selected?.kind === 'text' ? selected.label : null);
    useEffect(() => { collab?.setActive(activeLockLabel); }, [collab, activeLockLabel]);
    useEffect(() => () => { collab?.setActive(null); }, [collab]);

    // Propuestas de los escalones B (intertítulo) y C (IA a medida) cuando Ajustar no basta
    const fitFramesRef = useRef<(labels: string[]) => Promise<void>>(async () => {});
    const setTextUndoable = useCallback((label: string, text: string) => {
        // En la galera la edición se hace con execCommand: Ctrl+Z la deshace como cualquier otra
        const ta = document.querySelector<HTMLTextAreaElement>(`textarea[data-galley-edit="${label.replace(/"/g, '\\"')}"]`);
        if (ta && replaceTextUndoable(ta, toDisplayText(text))) return;
        handleChange(label, text);
    }, [handleChange]);
    const fitProposals = useFitProposals({
        store,
        getTexts: currentTexts,
        getBuild: () => storiesXmlRef.current,
        getAnalysis: () => analysisRef.current,
        getFrame: label => analysisRef.current.frames.find(f => normalizeTag(f.label) === normalizeTag(label)),
        getRule: key => interMax.get(key) ?? null,
        getAi: () => aiConfig,
        setText: setTextUndoable,
        refresh: () => refreshRef.current() as unknown as Promise<void>,
        refit: async label => {
            // espera a que el refresco deje el análisis nuevo (el job de /copyfit sale de ahí)
            await new Promise(r => setTimeout(r, 60));
            await fitFramesRef.current([label]);
        },
        payload: texts => payloadRef.current(texts),
        pageIndex: () => pageIndexRef.current,
    });
    const beginProposalsRef = useRef(fitProposals.begin);
    beginProposalsRef.current = fitProposals.begin;

    // "Ajustar": escalón A (tipografía) calculado en el backend (sin IA); vale para el texto actual de cada historia
    const [fitUi, setFitUi] = useState<Record<string, FitUi>>({});
    const fitFrames = useCallback(async (labels: string[]) => {
        const build = storiesXmlRef.current;
        if (!build || labels.length === 0) return;
        sync.flush();
        const texts = currentTexts();
        const keys = labels.map(l => normalizeTag(l));
        const base = build(texts, { withFit: false });
        const pathOf: Record<string, string> = {};
        const labelOf: Record<string, string> = Object.fromEntries(labels.map((l, i) => [keys[i], l]));
        labels.forEach((l, i) => { const p = Object.keys(build({ [l]: texts[l] ?? '' }, { withFit: false }))[0]; if (p) pathOf[keys[i]] = p; });
        setFitUi(cur => ({ ...cur, ...Object.fromEntries(keys.map(k => [k, { busy: true }])) }));
                try {
            const res = await copyfitStories(analysisRef.current.jobId, base, Object.values(pathOf));
            let changed = false;
            const next: Record<string, FitUi> = {};
            for (const k of keys) {
                const r = pathOf[k] ? res[pathOf[k]] : undefined;
                if (!r) { next[k] = { message: 'No se pudo ajustar esta historia.', ok: false, hash: textHash(texts[labelOf[k]] ?? '') }; continue; }
                if (r.applied) {
                    const fit = fitFromResult(r);
                    store.setFit(k, fit.tracking, r.message, { scale: fit.scale, keep: fit.keep, uniform: fit.uniform, ...(base[pathOf[k]] ? fitParaMeta(base[pathOf[k]], r) : {}) });
                    changed = true;
                }
                const d = describeFit(r);
                next[k] = { message: d.text, ok: d.ok, hash: textHash(texts[labelOf[k]] ?? '') };
            }
            setFitUi(cur => ({ ...cur, ...Object.fromEntries(keys.map(k => [k, next[k]])) }));
            if (changed) await refreshRef.current(); // el render y la exportación llevan el tracking elegido
            // Si aún sobra o falta texto: siguiente escalón (intertítulo, luego IA) como propuesta. 

            for (const k of keys) {
                const r = pathOf[k] ? res[pathOf[k]] : undefined;
                if (r && r.status !== 'skip') beginProposalsRef.current(labelOf[k], k, r.applied ? r.after : r.before, r.before);
            }
        } catch (err: any) {
            const msg = err?.status === 410 ? 'El análisis expiró: pulsa «Actualizar vista» y vuelve a intentarlo.' : (err?.message || 'No se pudo ajustar');
            setFitUi(cur => ({ ...cur, ...Object.fromEntries(keys.map(k => [k, { message: msg, ok: false, hash: textHash(texts[labelOf[k]] ?? '') }])) }));
        }
    }, [currentTexts, store, sync]);
    fitFramesRef.current = fitFrames;
    const undoFit = useCallback((label: string) => {
        const k = normalizeTag(label);
        store.setFit(k, null);
        fitProposals.clear(k);
        setFitUi(cur => ({ ...cur, [k]: { message: 'Ajuste deshecho: el tracking vuelve al del estilo.', ok: true } }));
        refreshRef.current();
    }, [store, fitProposals.clear]);
    // Un texto que cambia invalida el resultado (y el ajuste, que descarta el DraftStore): el mensaje ya no aplica y el botón vuelve a poder mostrarse
    useEffect(() => store.subscribeAll(() => {
        setFitUi(cur => {
            const stale = Object.keys(cur).filter(k => cur[k].hash && !cur[k].busy && cur[k].hash !== textHash(store.get(k)));
            if (stale.length === 0) return cur;
            const n = { ...cur };
            for (const k of stale) delete n[k];
            return n;
        });
    }), [store]);

    const handlers = useMemo<BoxHandlers>(() => ({
        onChange: handleChange,
        openGalley,
        selectItem,
        shouldCycleFromEditor,
        pickAt,
        skipNextClick: () => { skipClickUntil.current = Date.now() + 500; },
        deselect: () => setSelected(null),
        setHover: key => setHoverKey(key),
        clearHover: key => setHoverKey(cur => (cur === key ? null : cur)),
        pickPhoto,
        removePhoto: label => latest.current.onRemoveImage?.(label),
        fitFrame: label => { fitFramesRef.current([label]); },
    }), [handleChange, openGalley, selectItem, shouldCycleFromEditor, pickAt, pickPhoto]);

    // Soltar una imagen en cualquier punto: va al marco de FOTO de menor área bajo el cursor, aunque haya texto encima
    const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes('Files');
    const onCanvasDragOver = (e: React.DragEvent) => {
        if (!hasFiles(e) || !onAssignImage) return;
        e.preventDefault();
        const pt = pointOf(e);
        const ph = pt ? photoBoxAt(boxes, pt.x, pt.y) : null;
        e.dataTransfer.dropEffect = ph ? 'copy' : 'none';
        const k = ph ? boxKey(ph) : null;
        setDropKey(cur => (cur === k ? cur : k));
    };
    const onCanvasDrop = (e: React.DragEvent) => {
        if (!hasFiles(e) || !onAssignImage) return;
        e.preventDefault();
        setDropKey(null);
        const pt = pointOf(e);
        const ph = pt ? photoBoxAt(boxes, pt.x, pt.y) : null;
        if (!ph) { setNotice('No hay un marco de foto bajo el cursor: suelta la imagen sobre una foto.'); return; }
        takeFile(ph.label, e.dataTransfer.files);
    };

    const goTo = (key: string) => {
        const item = order.find(i => `${i.kind}:${normalizeTag(i.label)}` === key);
        if (!item) return;
        const target = item.page != null ? analysis.pages.findIndex(p => p.index === item.page) : -1;
        if (target >= 0) setPageIdx(target);
        selectItem(item.kind, item.label);
        lastPick.current = null;
    };
    // Petición externa (p. ej. desde el aviso de marcos vacíos al exportar): seleccionar ese marco de texto
    const goToRef = useRef(goTo);
    goToRef.current = goTo;
    useEffect(() => {
        if (focusRequest) goToRef.current(`text:${normalizeTag(focusRequest.label)}`);
    }, [focusRequest?.nonce, order.length]); // eslint-disable-line react-hooks/exhaustive-deps
    const pageNumberOf = (pg: number | null) => {
        if (pg == null) return null;
        const i = analysis.pages.findIndex(p => p.index === pg);
        return i >= 0 ? i + 1 : null;
    };

    // ---- Galera (notas de cuerpo) ----
    const galleyFrame = useMemo(() => (galleyLabel ? editableFrames.find(f => normalizeTag(f.label) === normalizeTag(galleyLabel)) ?? null : null), [galleyLabel, editableFrames]);
    const galleyOptions = useMemo<GalleyOption[]>(() => editableFrames.filter(f => frameMode(f.label, bodyLabels) === 'body').map(f => {
        const pg = primaryPageOf(f.label);
        const n = pg != null ? analysis.pages.findIndex(p => p.index === pg) + 1 : 0;
        return { label: f.label, text: n > 0 ? `${f.label} · pág. ${n}` : f.label };
    }), [editableFrames, bodyLabels, primaryPageOf, analysis.pages]);
    const closeGalley = useCallback(() => {
        const cur = latest.current.galleyLabel;
        setGalleyLabel(null);
        if (!cur) return;
        sync.flush();
        refreshIfDirty(); // al cerrar la galera con cambios pendientes se renderiza ya
        // Foco al marco que se estaba editando (ya con su textarea en la página)
        requestAnimationFrame(() => {
            const k = `text:${normalizeTag(cur)}`;
            (document.querySelector<HTMLElement>(`[data-edit-key="${k}"]`) ?? document.querySelector<HTMLElement>(`[data-focus-key="${k}"]`))?.focus();
        });
    }, [sync, refreshIfDirty]);
    const selectLabel = useCallback((label: string) => goToRef.current(`text:${normalizeTag(label)}`), []);

    const effSplit = clampSplit(split, rowW);
    const startSplit = (e: React.PointerEvent) => {
        e.preventDefault();
        const row = rowRef.current;
        if (!row) return;
        const rect = row.getBoundingClientRect();
        let last = effSplit;
        const move = (ev: PointerEvent) => { last = clampSplit((ev.clientX - rect.left) / rect.width, rect.width); setSplit(last); };
        const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); setGalleySplit(last); };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
    };
    const onSplitKey = (e: React.KeyboardEvent) => {
        const d = e.key === 'ArrowLeft' ? -GALLEY_STEP : e.key === 'ArrowRight' ? GALLEY_STEP : 0;
        if (!d) return;
        e.preventDefault();
        const n = clampSplit(effSplit + d, rowW);
        setSplit(n);
        setGalleySplit(n);
    };

    // ---- Zoom al marco (marcos cortos): al seleccionar se acerca y se centra; al deseleccionar vuelve al zoom anterior ----
    const zoomRef = useRef(zoom);
    zoomRef.current = zoom;
    const zoomSaved = useRef<{ zoom: number; left: number; top: number } | null>(null);
    const scrollReq = useRef<{ center: string } | { to: { left: number; top: number } } | null>(null);
    const [scrollTick, setScrollTick] = useState(0);
    const selectedShort = selected?.kind === 'text' && frameMode(selected.label, bodyLabels) === 'short';
    const selectedTextRect = selected?.kind === 'text' ? onPage.find(r => r.primary && normalizeTag(r.frame.label) === normalizeTag(selected.label)) : undefined;
    useEffect(() => {
        const sc = scrollerRef.current;
        if (!sc || !page) return;
        if (selectedShort && selectedTextRect) {
            const [x0, y0, x1, y1] = selectedTextRect.bounds;
            if (!zoomSaved.current) zoomSaved.current = { zoom: zoomRef.current, left: sc.scrollLeft, top: sc.scrollTop };
            const z = zoomForFrame({ frameW: x1 - x0, frameH: y1 - y0, pageW: page.width, innerW: sc.clientWidth - 48, viewportW: sc.clientWidth, viewportH: sc.clientHeight, currentZoom: zoomSaved.current.zoom });
            setZoom(z);
            scrollReq.current = { center: selectedKey! };
            setScrollTick(t => t + 1);
        } else if (!selectedShort && zoomSaved.current) {
            const saved = zoomSaved.current;
            zoomSaved.current = null;
            setZoom(saved.zoom);
            scrollReq.current = { to: { left: saved.left, top: saved.top } };
            setScrollTick(t => t + 1);
        }
    }, [selectedKey, page?.index, !!selectedTextRect]); // eslint-disable-line react-hooks/exhaustive-deps
    useLayoutEffect(() => {
        const req = scrollReq.current, sc = scrollerRef.current;
        if (!req || !sc) return;
        scrollReq.current = null;
        if ('to' in req) { sc.scrollTo({ left: req.to.left, top: req.to.top, behavior: 'smooth' }); return; }
        const box = sc.querySelector<HTMLElement>(`[data-box-key="${req.center}"]`);
        if (!box) return;
        const sr = sc.getBoundingClientRect(), br = box.getBoundingClientRect();
        const t = scrollToCenter({ x: br.left - sr.left + sc.scrollLeft, y: br.top - sr.top + sc.scrollTop, w: br.width, h: br.height }, sc.clientWidth, sc.clientHeight, sc.scrollWidth, sc.scrollHeight);
        sc.scrollTo({ left: t.left, top: t.top, behavior: 'smooth' });
    }, [scrollTick]);

    /** Foco al marco seleccionado (textarea de la página o, en fotos, su etiqueta). */
    const focusSelected = useCallback(() => {
        const k = latest.current.selectedKey;
        if (!k) return;
        (document.querySelector<HTMLElement>(`[data-edit-key="${k}"]`) ?? document.querySelector<HTMLElement>(`[data-focus-key="${k}"]`))?.focus();
    }, []);

    // Teclado: F6 (barra flotante), Alt+↓/↑ (marco siguiente/anterior), Esc sin nada seleccionado sale de pantalla completa
    const onRootKeyDown = (e: React.KeyboardEvent) => {
        if (e.defaultPrevented) return;
        if (e.key === 'F6') { e.preventDefault(); focusBar(); return; }
        if (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            const cur = selected ? indexOfItem(order, selected.kind, selected.label) : -1;
            const n = stepItem(order, cur, e.key === 'ArrowDown' ? 1 : -1);
            if (n) { e.preventDefault(); goTo(`${n.kind}:${normalizeTag(n.label)}`); }
            return;
        }
        if (e.key === 'Escape' && fullscreen && !selected && !galleyLabel && onToggleFullscreen) { e.preventDefault(); onToggleFullscreen(); }
    };

    if (!page) {
        return <div className="p-8 text-center text-gray-400 text-sm font-bold uppercase tracking-widest">Sin páginas para mostrar</div>;
    }

    const scale = canvasWidth > 0 ? canvasWidth / page.width : 1;
    const fontPx = fontPxForScale(scale);

    const rec = imgsRef.current[page.index];
    const pageStale = !!rec && rec.ver < verRef.current;
    const imgPath = rec ? (rec.clean || rec.png) : '';
    const galleyKey = galleyFrame ? normalizeTag(galleyFrame.label) : null;
    const remeasureKey = `${zoom}|${safeIdx}|${canvasWidth}|${galleyKey ?? ''}`;

    // Barra flotante del marco seleccionado en esta página
    const barTextFrame = selectedShort && selectedTextRect ? selectedTextRect.frame : null;
    const barPhotoRect = selected?.kind === 'photo' ? imageRects.find(r => normalizeTag(r.label) === normalizeTag(selected.label)) : undefined;
    const renderBar = () => {
        if (barTextFrame) {
            const k = normalizeTag(barTextFrame.label);
            return (
                <AnchoredBar key={`text:${k}`} anchorKey={`text:${k}`} containerRef={areaRef} remeasureKey={remeasureKey} ariaLabel={`Herramientas de ${barTextFrame.label}`} onEscape={focusSelected}>
                    {place => <TextBarHost place={place} frame={barTextFrame} store={store} renderedTexts={renderedTexts} fillThreshold={fillThreshold} aiConfig={aiConfig}
                        onChange={handleChange} intertitleRule={interMax.get(k) ?? null} />}
                </AnchoredBar>
            );
        }
        if (barPhotoRect) {
            const photo = imageForLabel(images, barPhotoRect.label);
            const px = photo ? dims.get(photo.file) : null;
            const [x0, y0, x1, y1] = barPhotoRect.bounds;
            const ppi = px ? effectivePpi(px.w, px.h, x1 - x0, y1 - y0) : null;
            const captions = pairPhotoCaptions(barPhotoRect, editableFrames, photoRects).filter(c => editableFrames.some(x => normalizeTag(x.label) === normalizeTag(c.label)));
            const k = normalizeTag(barPhotoRect.label);
            return (
                <AnchoredBar key={`photo:${k}`} anchorKey={`photo:${k}`} containerRef={areaRef} remeasureKey={remeasureKey} ariaLabel={`Herramientas de la foto ${barPhotoRect.label}`} onEscape={focusSelected}>
                    {() => <PhotoBar label={barPhotoRect.label} fileName={photo?.file.name} ppi={ppi} pxSize={px} captions={captions.map(c => ({ label: c.label, role: c.role }))}
                        onPick={() => pickPhoto(barPhotoRect.label)} onRemove={() => onRemoveImage?.(barPhotoRect.label)} onGoCaption={l => goTo(`text:${normalizeTag(l)}`)} />}
                </AnchoredBar>
            );
        }
        return null;
    };

    return (
        <div className={`flex flex-col min-h-0 ${className}`} data-fullscreen={fullscreen ? 'on' : 'off'} data-testid="page-editor" onKeyDown={onRootKeyDown}>
            <div className={`flex items-center justify-between gap-3 px-4 bg-white border-b border-gray-200 shrink-0 ${fullscreen ? 'py-1 flex-nowrap overflow-x-auto' : 'py-2 flex-wrap'}`} data-testid="editor-toolbar">
                <div className="flex items-center gap-1">
                    <button onClick={() => setPageIdx(Math.max(0, safeIdx - 1))} disabled={safeIdx === 0}
                        className="p-1.5 rounded-lg text-gray-600 hover:bg-gray-100 disabled:opacity-30" title="Página anterior"><ChevronLeft size={16} /></button>
                    <span className="text-xs font-bold text-gray-700 min-w-[80px] text-center">Pág. {safeIdx + 1} / {pages.length}</span>
                    <button onClick={() => setPageIdx(Math.min(pages.length - 1, safeIdx + 1))} disabled={safeIdx >= pages.length - 1}
                        className="p-1.5 rounded-lg text-gray-600 hover:bg-gray-100 disabled:opacity-30" title="Página siguiente"><ChevronRight size={16} /></button>
                </div>

                {order.length > 0 && (
                    <label className="flex items-center gap-1.5 text-xs font-bold text-gray-600">
                        <Crosshair size={14} />
                        <select
                            aria-label="Ir a marco"
                            title="Seleccionar un marco (texto o foto) aunque otro lo tape; cambia de página y hace scroll"
                            value=""
                            onChange={e => goTo(e.target.value)}
                            className="max-w-[220px] rounded-lg border border-gray-300 bg-white px-2 py-1.5 text-xs font-bold text-gray-700 focus:border-indigo-500 outline-none"
                        >
                            <option value="">Ir a marco…</option>
                            {order.map(it => (
                                <option key={`${it.kind}:${normalizeTag(it.label)}`} value={`${it.kind}:${normalizeTag(it.label)}`}>
                                    {describeItem(it, pageNumberOf(it.page))}
                                </option>
                            ))}
                        </select>
                    </label>
                )}

                <div className="flex items-center gap-3">
                    {collab && <SaveIndicator sync={collab} actions />}
                    {notice && (
                        <span className="flex items-center gap-1.5 text-xs font-bold text-amber-700" role="alert"><AlertCircle size={13} /> {notice}</span>
                    )}
                    <RefreshControls store={store} computePending={computePending} refreshing={refreshing} error={error} pageStale={pageStale}
                        onRefresh={refresh} renderedTexts={renderedTexts} renderedImagesSig={renderedImagesSig} imagesSig={imagesSig} />
                    <button onClick={toggleOverlays} aria-pressed={overlays} data-testid="toggle-overlays"
                        className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-all ${overlays ? 'bg-indigo-50 text-indigo-600' : 'text-gray-400 hover:text-gray-600'}`}
                        title="Mostrar u ocultar etiquetas, bordes y avisos de los marcos">
                        {overlays ? <Eye size={14} /> : <EyeOff size={14} />} Etiquetas
                    </button>
                    <div className="flex items-center gap-1">
                        <button onClick={() => setZoom(z => Math.max(0.4, +(z - 0.2).toFixed(1)))} className="p-1.5 rounded-lg text-gray-600 hover:bg-gray-100" title="Alejar"><ZoomOut size={16} /></button>
                        <button onClick={() => setZoom(1)} className="text-xs font-bold text-gray-600 w-12 text-center hover:text-indigo-600" title="Ajustar al ancho">{Math.round(zoom * 100)}%</button>
                        <button onClick={() => setZoom(z => Math.min(MAX_FRAME_ZOOM, +(z + 0.2).toFixed(1)))} className="p-1.5 rounded-lg text-gray-600 hover:bg-gray-100" title="Acercar"><ZoomIn size={16} /></button>
                    </div>
                    {onToggleFullscreen && (
                        <button onClick={onToggleFullscreen} aria-pressed={fullscreen} data-testid="toggle-fullscreen"
                            className={`p-1.5 rounded-lg ${fullscreen ? 'bg-indigo-50 text-indigo-600' : 'text-gray-600 hover:bg-gray-100'}`}
                            title={fullscreen ? 'Salir de pantalla completa' : 'Pantalla completa: oculta las barras del navegador y la cabecera'}
                            aria-label={fullscreen ? 'Salir de pantalla completa' : 'Pantalla completa'}>
                            {fullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
                        </button>
                    )}
                </div>
            </div>

            <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={e => {
                    const label = pickLabel.current;
                    if (label) takeFile(label, e.target.files);
                    pickLabel.current = null;
                    e.target.value = '';
                }}
            />
            <div ref={rowRef} className={`flex flex-1 min-h-0 ${narrow ? 'flex-col' : ''}`}>
                {galleyFrame && (
                    <>
                        <GalleyHost frame={galleyFrame} store={store} renderedTexts={renderedTexts} fillThreshold={fillThreshold} aiConfig={aiConfig}
                            onChange={handleChange} intertitleRule={interMax.get(galleyKey!) ?? null} options={galleyOptions} onSelectLabel={selectLabel} onClose={closeGalley}
                            placeholder={placeholders?.[galleyKey!]} forcedBreak={!!forcedBreakLabels?.has(galleyKey!)}
                            fitCtl={buildStories ? { ui: fitUi[galleyKey!], bodyOk: bodyLabels.has(galleyKey!), onFit: l => fitFrames([l]), onUndo: undoFit, proposal: fitProposals.proposals[galleyKey!], api: fitProposals } : undefined}
                            style={narrow ? { height: '45%' } : { width: `${effSplit * 100}%` }} className="shrink-0" />
                        {!narrow && (
                            <div role="separator" aria-orientation="vertical" tabIndex={0} aria-label="Cambiar el reparto entre el texto y la página (flechas izquierda y derecha)"
                                aria-valuemin={10} aria-valuemax={90} aria-valuenow={Math.round(effSplit * 100)} data-testid="galley-divider"
                                onPointerDown={startSplit} onKeyDown={onSplitKey}
                                className="w-1.5 shrink-0 cursor-col-resize bg-gray-200 hover:bg-indigo-300 focus-visible:bg-indigo-400 outline-none touch-none" />
                        )}
                    </>
                )}
                <div ref={areaRef} className="relative flex-1 min-w-0 min-h-0 overflow-hidden" data-testid="page-area">
                    <div ref={scrollerRef} className="absolute inset-0 overflow-auto bg-gray-100 p-6 pb-12" data-testid="page-scroller"
                        onClick={e => { if (e.target === e.currentTarget) { lastPick.current = null; setSelected(null); } }}>
                <div
                    ref={canvasRef}
                    data-overlays={overlays ? 'on' : 'off'}
                    onDragOver={onCanvasDragOver}
                    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropKey(null); }}
                    onDrop={onCanvasDrop}
                    className="relative mx-auto bg-white shadow-xl"
                    style={{ width: `${zoom * 100}%`, maxWidth: `${page.width * 2 * zoom}px`, aspectRatio: `${page.width} / ${page.height}` }}
                >
                    <style>{OVERLAYS_OFF_CSS}</style>
                    {imgPath ? (
                        <PageImage src={assetUrl(imgPath)} alt={`Página ${page.index + 1}`} stale={pageStale} />
                    ) : (
                        <div className="absolute inset-0 flex items-center justify-center text-xs font-bold text-gray-400"><Loader2 size={20} className="animate-spin mr-2" /> Renderizando página…</div>
                    )}
                    {/* 1) Fotos: contorno, vista previa y estado (sin capturar eventos) */}
                    {onAssignImage && imageRects.map(r => {
                        const photo = imageForLabel(images, r.label);
                        const key = `photo:${normalizeTag(r.label)}`;
                        return (
                            <PhotoBox key={`img-${r.label}-${r.frameId}`} r={r} pageW={page.width} pageH={page.height}
                                photo={photo} px={photo ? dims.get(photo.file) : null} renderedImagesSig={renderedImagesSig}
                                dropping={dropKey === key} hover={hoverKey === key} isSel={selectedKey === key}
                                active={false} />
                        );
                    })}

                    {/* 2) Marcos de texto: contornos con su etiqueta; solo el seleccionado es un textarea */}
                    {onPage.map(r => {
                        const f = r.frame;
                        const key = `text:${normalizeTag(f.label)}`;
                        const hover = hoverKey === key;
                        const isSel = selectedKey === key;
                        if (!r.primary) {
                            return <ContinuationBox key={r.key} r={r} pageW={page.width} pageH={page.height} targetPage={primaryPageOf(f.label)} hover={hover} isSel={isSel} />;
                        }
                        return (
                            <TextBox key={r.key} r={r} store={store} pageW={page.width} pageH={page.height}
                                renderedText={renderedTextOf(renderedTexts, f.label)} fillThreshold={fillThreshold} fontPx={fontPx}
                                hover={hover} isSel={isSel} inGalley={galleyKey === normalizeTag(f.label)} h={handlers}
                                placeholder={placeholders?.[normalizeTag(f.label)]} forcedBreak={!!forcedBreakLabels?.has(normalizeTag(f.label))}
                                bodyOk={bodyLabels.has(normalizeTag(f.label))} />
                        );
                    })}

                    {/* 3) Capa única de captura: elige el marco bajo el punto (menor área; clic repetido cicla) y resalta el que se elegiría */}
                    <div
                        data-testid="capture-layer"
                        className={`absolute inset-0 z-[15] ${hoverKey ? 'cursor-pointer' : 'cursor-default'}`}
                        onClick={e => { if (Date.now() < skipClickUntil.current) return; pickAt(e); }}
                        onDoubleClick={onCaptureDoubleClick}
                        onMouseMove={onCaptureMove}
                        onMouseLeave={() => setHoverKey(null)}
                    />

                    {/* 4) Capa superior: botones de foto (📷) y de la galera; siempre por encima de cualquier texto, también el que se edita */}
                    {onAssignImage && imageRects.map(r => (
                        <PhotoTop key={`top-${r.label}-${r.frameId}`} r={r} pageW={page.width} pageH={page.height}
                            photo={imageForLabel(images, r.label)} isSel={selectedKey === `photo:${normalizeTag(r.label)}`} h={handlers} />
                    ))}
                    {onPage.filter(r => r.last).map(r => (
                        <OversetMark key={`ov-${r.key}`} r={r} store={store} pageW={page.width} pageH={page.height}
                            renderedText={renderedTextOf(renderedTexts, r.frame.label)} h={handlers} />
                    ))}
                    {buildStories && onPage.filter(r => r.primary).map(r => (
                        <FitTop key={`fit-${r.key}`} r={r} store={store} pageW={page.width} pageH={page.height} fillThreshold={fillThreshold}
                            bodyOk={bodyLabels.has(normalizeTag(r.frame.label))} renderedText={renderedTextOf(renderedTexts, r.frame.label)} ui={fitUi[normalizeTag(r.frame.label)]}
                            isSel={selectedKey === `text:${normalizeTag(r.frame.label)}`} h={handlers} />
                    ))}
                    {onPage.filter(r => r.primary && fitProposals.proposals[normalizeTag(r.frame.label)] && galleyKey !== normalizeTag(r.frame.label)).map(r => (
                        <ProposalChip key={`prop-${r.key}`} r={r} pageW={page.width} pageH={page.height} proposal={fitProposals.proposals[normalizeTag(r.frame.label)]}
                            isSel={selectedKey === `text:${normalizeTag(r.frame.label)}`} h={handlers} />
                    ))}
                    {selected?.kind === 'text' && !selectedShort && !galleyKey && onPage.filter(r => r.primary && normalizeTag(r.frame.label) === normalizeTag(selected.label)).map(r => (
                        <TextTop key={`top-${r.key}`} r={r} pageW={page.width} pageH={page.height} h={handlers} />
                    ))}
                </div>
                    </div>
                    {renderBar()}
                </div>
            </div>
        </div>
    );
});

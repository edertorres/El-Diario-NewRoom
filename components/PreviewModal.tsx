import React, { useState, useEffect, useRef, useCallback } from 'react';
import { X, Eye, Loader2, Download, AlertCircle, CheckCircle2, Maximize2, Minimize2, Image as ImageIcon, AlertTriangle, EyeOff, ArrowDownToLine, PenLine } from 'lucide-react';
import { IDMLStory, IDMLSpread, UploadedImage, AnalysisResult } from '../types';
import { idmlEngine } from '../services/idmlEngine';
import { analyzeIdml, previewTexts, requestPdf, fetchAsset } from '../services/previewApi';
import type { RenderOptions } from '../services/previewApi';
import { useFullscreen } from './useFullscreen';
import { PageCanvas } from './PageCanvas';
import { PageEditor } from './PageEditor';
import type { PageSync } from '../services/pageSync';
import type { PageEditorHandle } from './PageEditor';
import type { AiConfig } from '../services/gemini';
import { textsDiffer, textsForFrames, imagesSignature, applyStoryEdit } from '../utils/pageEditor';

interface PreviewModalProps {
    isOpen: boolean;
    onClose: () => void;
    stories: IDMLStory[];
    spreads: IDMLSpread[];
    imagesFolderId?: string;
    uploadedImages?: UploadedImage[];
    /** Modo con el que se abre: ver la previsualización o escribir directamente en los marcos de la página. */
    initialMode?: 'view' | 'write';
    /**
     * Edición desde "Escribir en la página": el editor entrega lo escrito agrupado ({etiqueta: texto}, con debounce y
     * siempre antes de cerrar/exportar); el padre lo guarda en las historias (isModified) y en el texto por lote.
     */
    onStoryTextsChange?: (updates: Record<string, string>) => void;
    /** Foto soltada/elegida sobre un marco de imagen: el padre la liga a la etiqueta (mismo estado que la pestaña IMÁGENES). */
    onAssignImage?: (label: string, file: File) => void;
    /** Quitar la foto de una etiqueta. */
    onRemoveImage?: (label: string) => void;
    /** Tono y reglas de IA del proyecto, para "Reescribir con IA" en el panel del marco. */
    aiConfig?: AiConfig;
    /** Texto de ejemplo de la plantilla por etiqueta normalizada: placeholder gris de los marcos vacíos (nunca es contenido). */
    placeholders?: Record<string, string>;
    /** Etiquetas (normalizadas) de marcos de un único párrafo con salto forzado: Intro inserta U+2028. */
    forcedBreakLabels?: Set<string>;
    /** Pide al editor seleccionar el marco de texto con esa etiqueta (el `nonce` distingue peticiones repetidas). */
    focusRequest?: { label: string; nonce: number } | null;
    /** Último render mostrado y los textos con los que se hizo (el padre lo usa para resaltar el texto desbordado en el editor de texto). */
    onRenderChange?: (render: { analysis: AnalysisResult; renderedTexts: Record<string, string> } | null) => void;
    /** Página compartida en el servidor (colaboración con bloqueo por nota). */
    collab?: PageSync;
}

const fmt = (n: number) => n.toLocaleString('es-CO');

/** Render ligero del editor: sin PDF ni marcas, solo la primera página y en WebP (el resto se pide al navegar). */
const EDITOR_FIRST_RENDER: RenderOptions = { pdf: false, marks: false, pages: [0], scale: 1.5, format: 'webp' };

export const PreviewModal: React.FC<PreviewModalProps> = ({ isOpen, onClose, stories, placeholders, forcedBreakLabels, focusRequest, uploadedImages = [], initialMode = 'view', onStoryTextsChange, onAssignImage, onRemoveImage, aiConfig, onRenderChange, collab }) => {
    const [showMarks, setShowMarks] = useState(true);
    const [includeImages, setIncludeImages] = useState(uploadedImages.length > 0);
    const [analysis, setAnalysis] = useState<AnalysisResult | null>(null);
    const [isLoading, setIsLoading] = useState(false);
    const [isDownloading, setIsDownloading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const rootRef = useRef<HTMLDivElement>(null);
    const fs = useFullscreen(rootRef);
    const isFullScreen = fs.active;
    const [focus, setFocus] = useState<{ label: string; nonce: number } | null>(null);
    const requestId = useRef(0);
    const [mode, setMode] = useState<'view' | 'write'>(initialMode);
    // Textos con los que se renderizó el análisis mostrado ({etiqueta: texto})
    const [renderedTexts, setRenderedTexts] = useState<Record<string, string>>({});
    // Firma de las imágenes con las que se renderizó el análisis mostrado
    const [renderedImagesSig, setRenderedImagesSig] = useState('');
    const onRenderChangeRef = useRef(onRenderChange);
    onRenderChangeRef.current = onRenderChange;
    useEffect(() => { onRenderChangeRef.current?.(analysis ? { analysis, renderedTexts } : null); }, [analysis, renderedTexts]);
    const storiesRef = useRef(stories);
    storiesRef.current = stories;
    const modeRef = useRef(mode);
    modeRef.current = mode;
    const wasOpen = useRef(false);
    const editorRef = useRef<PageEditorHandle>(null);
    /** Último análisis "al día" generado solo para exportar PDF (texto escrito sin renderizar en el editor). */
    const pdfJob = useRef<{ key: string; jobId: string } | null>(null);

    /** Lo escrito en el editor llega aquí agrupado: las historias vigentes se actualizan ya (síncrono) para exportar/regenerar sin esperar al render del padre. */
    const handleTextsChange = useCallback((updates: Record<string, string>) => {
        let next = storiesRef.current;
        for (const [label, text] of Object.entries(updates)) next = applyStoryEdit(next, label, text);
        storiesRef.current = next;
        onStoryTextsChange?.(updates);
    }, [onStoryTextsChange]);

    /** Entrega al padre lo que el editor aún tenga sin propagar (antes de cerrar, exportar o cambiar de modo). */
    const flushEditor = () => editorRef.current?.flush();
    const handleClose = () => { flushEditor(); fs.exit(); onClose(); };

    // Sincronizar includeImages cuando cambian las imágenes cargadas
    useEffect(() => {
        if (uploadedImages.length > 0) setIncludeImages(true);
    }, [uploadedImages.length]);

    useEffect(() => {
        if (isOpen) {
            const justOpened = !wasOpen.current;
            wasOpen.current = true;
            // En "Escribir en la página" las fotos nuevas las refresca el propio editor: no se vuelve a analizar aquí
            if (!justOpened && modeRef.current === 'write') return;
            if (justOpened) {
                setMode(initialMode);
                modeRef.current = initialMode;
            }
            generatePreview();
        } else {
            wasOpen.current = false;
            requestId.current++;
            setAnalysis(null);
            setError(null);
        }
    }, [isOpen, includeImages]);

    /** IDML actual (con los textos de las historias vigentes) y las imágenes a enviar al backend. */
    // En el editor de página las fotos asignadas siempre se envían (se ven en el resultado)
    const sendsImages = () => includeImages || modeRef.current === 'write';
    const currentImagesSig = () => imagesSignature(sendsImages() ? uploadedImages : []);

    /** `texts` ({etiqueta: texto}) pisa el contenido de las historias (borradores del editor aún no propagados). */
    const buildPayload = async (texts?: Record<string, string>) => {
        const imageUpdates = sendsImages()
            ? uploadedImages.map(img => ({ tag: img.customName, file: img.file }))
            : [];
        let current = storiesRef.current;
        if (texts) for (const [label, text] of Object.entries(texts)) current = applyStoryEdit(current, label, text);
        // Copia del zip: no muta el estado del motor
        return idmlEngine.generatePreviewBlob(current, imageUpdates);
    };

    const generatePreview = async () => {
        const myId = ++requestId.current;
        setIsLoading(true);
        setError(null);
        try {
            const sentSig = currentImagesSig();
            const { blob, images } = await buildPayload();
            const totalSize = blob.size + images.reduce((a, i) => a + i.file.size, 0);
            console.log(`[Preview] Enviando payload total: ${(totalSize / 1024 / 1024).toFixed(2)} MB`);
            // En el editor basta la primera página, sin PDF ni marcas (las demás se renderizan al navegar a ellas)
            const result = await analyzeIdml(blob, images, 'page', 0.9, undefined, modeRef.current === 'write' ? EDITOR_FIRST_RENDER : {});
            if (myId !== requestId.current) return;
            setAnalysis(result);
            setRenderedTexts(textsForFrames(result.frames, storiesRef.current));
            setRenderedImagesSig(sentSig);
        } catch (err: any) {
            if (myId !== requestId.current) return;
            console.error("Preview Error:", err);
            setError(err.message || 'Error desconocido al generar preview');
        } finally {
            if (myId === requestId.current) setIsLoading(false);
        }
    };

    const downloadPdf = async (clean = false) => {
        if (!analysis) return;
        setIsDownloading(true);
        try {
            flushEditor();
            let jobId = analysis.jobId;
            let path = clean ? (analysis.pdfClean ?? null) : analysis.pdf;
            // El PDF sale del análisis mostrado: si hay texto o fotos sin renderizar, se genera antes un análisis al día
            if (modeRef.current === 'write') {
                const texts = textsForFrames(analysis.frames, storiesRef.current);
                const sig = currentImagesSig();
                if (textsDiffer(texts, renderedTexts) || sig !== renderedImagesSig) {
                    // Misma versión que la última descarga: se reutiliza su análisis (p. ej. PDF con y sin marcas seguidos)
                    const key = JSON.stringify([jobId, sig, texts]);
                    if (pdfJob.current?.key === key) {
                        jobId = pdfJob.current.jobId;
                    } else {
                        let fresh;
                        if (sig === renderedImagesSig) {
                            fresh = await previewTexts(jobId, texts, () => buildPayload(texts), { render: EDITOR_FIRST_RENDER, stories: idmlEngine.buildStoryXmls(texts) });
                        } else {
                            const { blob, images } = await buildPayload(texts);
                            fresh = await analyzeIdml(blob, images, 'page', 0.9, undefined, EDITOR_FIRST_RENDER);
                        }
                        jobId = fresh.jobId;
                        pdfJob.current = { key, jobId };
                    }
                    path = null;
                }
            }
            // Los refrescos del editor no exportan PDF: se genera ahora, bajo demanda
            if (!path) path = await requestPdf(jobId, clean);
            const blob = await fetchAsset(path);
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = clean ? 'preview_prensa_limpio.pdf' : 'preview_prensa.pdf';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (err: any) {
            setError(err.message || 'No se pudo descargar el PDF');
        } finally {
            setIsDownloading(false);
        }
    };

    const switchMode = (next: 'view' | 'write') => {
        if (next === mode) return;
        flushEditor(); // el texto escrito pasa a las historias antes de salir del editor
        setMode(next);
        modeRef.current = next;
        // Al volver a la vista normal se regenera completo (todas las páginas, con marcas y PDF) si el análisis
        // viene del editor (parcial) o hay texto escrito sin renderizar
        if (next === 'view' && analysis && (
            analysis.pages.some(p => !p.png)
            || textsDiffer(textsForFrames(analysis.frames, storiesRef.current), renderedTexts)
            || currentImagesSig() !== renderedImagesSig
        )) generatePreview();
    };

    if (!isOpen) return null;

    // En pantalla completa del editor, la cabecera y el pie de la ventana ceden su sitio a la barra fina del editor
    const hideChrome = isFullScreen && mode === 'write' && !!analysis && !error && !!onStoryTextsChange;
    const overflowFrames = analysis?.frames.filter(f => f.status === 'overflow') ?? [];
    const underfillFrames = analysis?.frames.filter(f => f.status === 'underfill') ?? [];
    const jumpTo = (label: string) => setFocus({ label, nonce: Date.now() });
    const pageLabel = (p: number | null) => (p == null ? 'fuera de página' : `pág ${p + 1}`);

    return (
        <div ref={rootRef} data-fullscreen={isFullScreen ? 'on' : 'off'} className={`fixed inset-0 z-[110] flex items-center justify-center bg-black/70 animate-in fade-in duration-200 ${isFullScreen ? 'p-0' : 'p-4'}`}>
            <div className={`bg-white shadow-2xl flex flex-col overflow-hidden border border-gray-200 transition-all duration-300 ${isFullScreen ? 'w-full h-full rounded-none' : 'w-[90vw] h-[90vh] rounded-2xl'}`}>

                {/* Header (en pantalla completa del editor lo reemplaza la barra fina del propio editor) */}
                {!hideChrome && <div className="px-6 py-4 border-b bg-gray-50 flex items-center justify-between shrink-0">
                    <div className="flex items-center gap-4">
                        <div className="bg-indigo-600 p-2 rounded-lg text-white">
                            <Eye size={20} />
                        </div>
                        <div>
                            <h2 className="text-lg font-bold text-gray-900">Previsualización de página</h2>
                            <p className="text-xs text-gray-500 font-medium lowercase tracking-tight">
                                Render real del IDML con desbordes y faltantes marcados
                            </p>
                        </div>
                    </div>

                    <div className="flex items-center gap-3">
                        {onStoryTextsChange && (
                            <div className="flex bg-white rounded-xl border border-gray-200 p-1 shadow-inner">
                                <button
                                    onClick={() => switchMode('view')}
                                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 ${mode === 'view' ? 'bg-indigo-50 text-indigo-600' : 'text-gray-400 hover:text-gray-600'}`}
                                >
                                    <Eye size={14} /> Ver
                                </button>
                                <button
                                    onClick={() => switchMode('write')}
                                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 ${mode === 'write' ? 'bg-indigo-50 text-indigo-600' : 'text-gray-400 hover:text-gray-600'}`}
                                    title="Escribir directamente en los marcos de la página"
                                >
                                    <PenLine size={14} /> Escribir en la página
                                </button>
                            </div>
                        )}
                        {mode === 'view' && <div className="flex bg-white rounded-xl border border-gray-200 p-1 shadow-inner">
                            <button
                                onClick={() => setShowMarks(!showMarks)}
                                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 ${showMarks ? 'bg-red-50 text-red-600' : 'text-gray-400 hover:text-gray-600'}`}
                            >
                                {showMarks ? <CheckCircle2 size={14} /> : <EyeOff size={14} />} Marcas
                            </button>
                            <button
                                onClick={() => setIncludeImages(!includeImages)}
                                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 ${includeImages ? 'bg-indigo-50 text-indigo-600' : 'text-gray-400 hover:text-gray-600'}`}
                            >
                                {includeImages ? <CheckCircle2 size={14} /> : <ImageIcon size={14} />} Imágenes
                            </button>
                        </div>}

                        <div className="h-6 w-px bg-gray-200 mx-1"></div>

                        <button
                            onClick={fs.toggle}
                            aria-pressed={isFullScreen}
                            className="p-2 hover:bg-gray-200 rounded-lg text-gray-600 transition-colors"
                            title={isFullScreen ? 'Salir de pantalla completa' : 'Pantalla completa'}
                            aria-label={isFullScreen ? 'Salir de pantalla completa' : 'Pantalla completa'}
                        >
                            {isFullScreen ? <Minimize2 size={20} /> : <Maximize2 size={20} />}
                        </button>

                        <button
                            onClick={handleClose}
                            className="p-2 hover:bg-red-50 hover:text-red-600 rounded-lg text-gray-400 transition-colors"
                        >
                            <X size={24} />
                        </button>
                    </div>
                </div>}

                {/* Content */}
                <div className="flex-1 bg-gray-100 relative overflow-hidden flex flex-col">
                    {isLoading && (
                        <div className="absolute inset-0 z-10 bg-white/80 backdrop-blur-sm flex flex-col items-center justify-center p-8 text-center">
                            <Loader2 className="animate-spin text-indigo-600 mb-4" size={48} />
                            <h3 className="text-xl font-bold text-gray-900">Generando previsualización...</h3>
                            <p className="text-gray-500 text-sm mt-2 max-w-xs">Renderizando páginas y midiendo el texto de cada frame.</p>
                        </div>
                    )}

                    {error && !isLoading && (
                        <div className="m-auto bg-white p-8 rounded-2xl shadow-xl max-w-md w-full border border-red-100 text-center animate-in zoom-in duration-300">
                            <div className="bg-red-100 w-16 h-16 rounded-full flex items-center justify-center text-red-600 mx-auto mb-6">
                                <AlertCircle size={32} />
                            </div>
                            <h3 className="text-xl font-bold text-gray-900 mb-2">Error de Generación</h3>
                            <p className="text-red-600 text-sm font-medium mb-6 leading-relaxed">{error}</p>
                            <button
                                onClick={generatePreview}
                                className="w-full py-3 bg-indigo-600 text-white rounded-xl font-bold shadow-lg hover:bg-indigo-700 transition-all active:scale-95"
                            >
                                Reintentar
                            </button>
                        </div>
                    )}

                    {analysis && !error && mode === 'view' && (
                        <PageCanvas analysis={analysis} showMarks={showMarks} onToggleMarks={setShowMarks} focus={focus} className="flex-1" />
                    )}

                    {analysis && !error && mode === 'write' && onStoryTextsChange && (
                        <PageEditor
                            ref={editorRef}
                            analysis={analysis}
                            stories={stories}
                            renderedTexts={renderedTexts}
                            onTextsChange={handleTextsChange}
                            buildPayload={buildPayload}
                            buildStories={idmlEngine.buildStoryXmls.bind(idmlEngine)}
                            initialFits={idmlEngine.getCopyfits()}
                            onFitsChange={fits => idmlEngine.setCopyfits(fits)}
                            collab={collab}
                            placeholders={placeholders}
                            forcedBreakLabels={forcedBreakLabels}
                            focusRequest={focusRequest}
                            images={uploadedImages}
                            renderedImagesSig={renderedImagesSig}
                            onAssignImage={onAssignImage}
                            onRemoveImage={onRemoveImage}
                            aiConfig={aiConfig}
                            onAnalysis={(result, texts, imagesSig) => { setAnalysis(result); setRenderedTexts(texts); setRenderedImagesSig(imagesSig); }}
                            fullscreen={isFullScreen}
                            onToggleFullscreen={fs.toggle}
                            className="flex-1"
                        />
                    )}

                    {!analysis && !isLoading && !error && (
                        <div className="m-auto text-center text-gray-400">
                            <Eye size={64} className="mx-auto mb-4 opacity-20" />
                            <p className="font-bold uppercase tracking-widest text-sm">Esperando generación...</p>
                        </div>
                    )}
                </div>

                {/* Panel resumen de desbordes y faltantes */}
                {analysis && mode === 'view' && (overflowFrames.length > 0 || underfillFrames.length > 0) && (
                    <div className="border-t border-gray-200 shrink-0 max-h-40 overflow-y-auto">
                        {overflowFrames.length > 0 && (
                            <div className="px-5 py-3 bg-red-50 border-b border-red-100">
                                <div className="flex items-start gap-3">
                                    <div className="bg-red-100 p-1.5 rounded-lg text-red-600 mt-0.5"><AlertTriangle size={16} /></div>
                                    <div className="flex-1 min-w-0">
                                        <h4 className="text-sm font-bold text-red-800 mb-1">
                                            {overflowFrames.length} {overflowFrames.length === 1 ? 'frame con desborde' : 'frames con desborde'} de texto
                                        </h4>
                                        <div className="flex flex-wrap gap-2">
                                            {overflowFrames.map((f, i) => (
                                                <button key={i} type="button" onClick={() => jumpTo(f.label)} title="Ir al frame en la página" className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-red-100 border border-red-200 rounded-lg text-xs font-bold text-red-700 hover:bg-red-200 cursor-pointer">
                                                    <span className="font-black">{f.label}</span>
                                                    <span className="text-red-400">·</span>
                                                    <span>{pageLabel(f.page)}</span>
                                                    <span className="text-red-400">·</span>
                                                    <span>+{fmt(f.oversetChars)} car</span>
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        )}
                        {underfillFrames.length > 0 && (
                            <div className="px-5 py-3 bg-amber-50">
                                <div className="flex items-start gap-3">
                                    <div className="bg-amber-100 p-1.5 rounded-lg text-amber-600 mt-0.5"><ArrowDownToLine size={16} /></div>
                                    <div className="flex-1 min-w-0">
                                        <h4 className="text-sm font-bold text-amber-800 mb-1">
                                            {underfillFrames.length} {underfillFrames.length === 1 ? 'frame con texto de menos' : 'frames con texto de menos'}
                                        </h4>
                                        <div className="flex flex-wrap gap-2">
                                            {underfillFrames.map((f, i) => (
                                                <button key={i} type="button" onClick={() => jumpTo(f.label)} title="Ir al frame en la página" className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-amber-100 border border-amber-200 rounded-lg text-xs font-bold text-amber-700 hover:bg-amber-200 cursor-pointer">
                                                    <span className="font-black">{f.label}</span>
                                                    <span className="text-amber-400">·</span>
                                                    <span>{pageLabel(f.page)}</span>
                                                    <span className="text-amber-400">·</span>
                                                    <span>−{fmt(Math.max(0, (f.capacityChars ?? f.chars) - f.chars))} car</span>
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        )}
                    </div>
                )}

                {/* Footer */}
                {!hideChrome && <div className="px-6 py-4 border-t bg-gray-50 shrink-0 flex justify-between items-center">
                    <div className="flex items-center gap-3 text-xs text-gray-500 font-medium">
                        <div className="flex items-center gap-1.5"><div className="w-3 h-3 bg-red-500 rounded-sm"></div><span>Desborde</span></div>
                        <div className="flex items-center gap-1.5 ml-3"><div className="w-3 h-3 bg-amber-500 rounded-sm"></div><span>Falta texto</span></div>
                        <div className="flex items-center gap-1.5 ml-3"><div className="w-3 h-3 bg-green-500 rounded-sm"></div><span>Correcto</span></div>
                        <div className="flex items-center gap-1.5 ml-3"><div className="w-3 h-3 bg-gray-400 rounded-sm"></div><span>Vacío</span></div>
                    </div>

                    <div className="flex items-center gap-3">
                        {analysis && (
                            <>
                                <button
                                    onClick={() => downloadPdf(true)}
                                    disabled={isDownloading}
                                    className="flex items-center gap-2 px-4 py-2 border border-indigo-200 text-indigo-700 bg-white rounded-xl font-bold text-sm hover:bg-indigo-50 transition-all active:scale-95 disabled:opacity-60"
                                    title="PDF sin marcas de desborde ni faltante"
                                >
                                    <Download size={16} /> PDF limpio
                                </button>
                                <button
                                    onClick={() => downloadPdf(false)}
                                    disabled={isDownloading}
                                    className="flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white rounded-xl font-bold text-sm shadow-md hover:bg-indigo-700 transition-all active:scale-95 disabled:opacity-60"
                                    title="PDF con las marcas de desborde y faltante"
                                >
                                    {isDownloading ? <Loader2 className="animate-spin" size={16} /> : <Download size={16} />} Descargar PDF
                                </button>
                            </>
                        )}
                        <button
                            onClick={handleClose}
                            className="px-6 py-2 border border-gray-300 text-gray-700 rounded-xl font-bold text-sm hover:bg-gray-50 transition-all"
                        >
                            Cerrar
                        </button>
                    </div>
                </div>}
            </div>
        </div>
    );
};

import React, { useState, useEffect, useRef } from 'react';
import { X, Eye, Loader2, Download, AlertCircle, CheckCircle2, Maximize2, Image as ImageIcon, AlertTriangle, EyeOff, ArrowDownToLine } from 'lucide-react';
import { IDMLStory, IDMLSpread, UploadedImage, AnalysisResult } from '../types';
import { idmlEngine } from '../services/idmlEngine';
import { analyzeIdml, fetchAsset } from '../services/previewApi';
import { PageCanvas } from './PageCanvas';

interface PreviewModalProps {
    isOpen: boolean;
    onClose: () => void;
    stories: IDMLStory[];
    spreads: IDMLSpread[];
    imagesFolderId?: string;
    uploadedImages?: UploadedImage[];
}

const fmt = (n: number) => n.toLocaleString('es-CO');

export const PreviewModal: React.FC<PreviewModalProps> = ({ isOpen, onClose, stories, uploadedImages = [] }) => {
    const [showMarks, setShowMarks] = useState(true);
    const [includeImages, setIncludeImages] = useState(uploadedImages.length > 0);
    const [analysis, setAnalysis] = useState<AnalysisResult | null>(null);
    const [isLoading, setIsLoading] = useState(false);
    const [isDownloading, setIsDownloading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [isFullScreen, setIsFullScreen] = useState(false);
    const [focus, setFocus] = useState<{ label: string; nonce: number } | null>(null);
    const requestId = useRef(0);

    // Sincronizar includeImages cuando cambian las imágenes cargadas
    useEffect(() => {
        if (uploadedImages.length > 0) setIncludeImages(true);
    }, [uploadedImages.length]);

    useEffect(() => {
        if (isOpen) {
            generatePreview();
        } else {
            requestId.current++;
            setAnalysis(null);
            setError(null);
        }
    }, [isOpen, includeImages]);

    const generatePreview = async () => {
        const myId = ++requestId.current;
        setIsLoading(true);
        setError(null);
        try {
            const imageUpdates = includeImages
                ? uploadedImages.map(img => ({ tag: img.customName, file: img.file }))
                : [];
            // Copia del zip: no muta el estado del motor
            const { blob, images } = await idmlEngine.generatePreviewBlob(stories, imageUpdates);
            const totalSize = blob.size + images.reduce((a, i) => a + i.file.size, 0);
            console.log(`[Preview] Enviando payload total: ${(totalSize / 1024 / 1024).toFixed(2)} MB`);
            const result = await analyzeIdml(blob, images, 'page');
            if (myId !== requestId.current) return;
            setAnalysis(result);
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
            const blob = await fetchAsset(clean ? (analysis.pdfClean ?? analysis.pdf) : analysis.pdf);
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

    if (!isOpen) return null;

    const overflowFrames = analysis?.frames.filter(f => f.status === 'overflow') ?? [];
    const underfillFrames = analysis?.frames.filter(f => f.status === 'underfill') ?? [];
    const jumpTo = (label: string) => setFocus({ label, nonce: Date.now() });
    const pageLabel = (p: number | null) => (p == null ? 'fuera de página' : `pág ${p + 1}`);

    return (
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 animate-in fade-in duration-200">
            <div className={`bg-white rounded-2xl shadow-2xl flex flex-col overflow-hidden border border-gray-200 transition-all duration-300 ${isFullScreen ? 'w-full h-full' : 'w-[90vw] h-[90vh]'}`}>

                {/* Header */}
                <div className="px-6 py-4 border-b bg-gray-50 flex items-center justify-between shrink-0">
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
                        <div className="flex bg-white rounded-xl border border-gray-200 p-1 shadow-inner">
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
                        </div>

                        <div className="h-6 w-px bg-gray-200 mx-1"></div>

                        <button
                            onClick={() => setIsFullScreen(!isFullScreen)}
                            className="p-2 hover:bg-gray-200 rounded-lg text-gray-600 transition-colors"
                            title="Alternar pantalla completa"
                        >
                            <Maximize2 size={20} />
                        </button>

                        <button
                            onClick={onClose}
                            className="p-2 hover:bg-red-50 hover:text-red-600 rounded-lg text-gray-400 transition-colors"
                        >
                            <X size={24} />
                        </button>
                    </div>
                </div>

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

                    {analysis && !error && (
                        <PageCanvas analysis={analysis} showMarks={showMarks} onToggleMarks={setShowMarks} focus={focus} className="flex-1" />
                    )}

                    {!analysis && !isLoading && !error && (
                        <div className="m-auto text-center text-gray-400">
                            <Eye size={64} className="mx-auto mb-4 opacity-20" />
                            <p className="font-bold uppercase tracking-widest text-sm">Esperando generación...</p>
                        </div>
                    )}
                </div>

                {/* Panel resumen de desbordes y faltantes */}
                {analysis && (overflowFrames.length > 0 || underfillFrames.length > 0) && (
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
                <div className="px-6 py-4 border-t bg-gray-50 shrink-0 flex justify-between items-center">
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
                            onClick={onClose}
                            className="px-6 py-2 border border-gray-300 text-gray-700 rounded-xl font-bold text-sm hover:bg-gray-50 transition-all"
                        >
                            Cerrar
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
};

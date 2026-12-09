
import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { IDMLStory, IDMLSpread, ImageFrame, UploadedImage, AnalysisResult, FrameAnalysis } from '../types';
import { idmlEngine, imageLinkName } from '../services/idmlEngine';
import { refitStaleFits, describeRefit } from '../services/refit';
import { staleNoteLabels, describeStaleNote } from '../utils/refitSummary';
import { rewriteContent, smartTrim, AiConfig } from '../services/gemini';
import { uploadFile } from '../services/driveApi';
import { getDriveConfig, getAppConfig } from '../services/driveService';
import { googleAuth } from '../services/googleAuth';
import { nextcloudAuth } from '../services/nextcloudAuth';
import { getAvoidRunts, setAvoidRunts } from '../utils/typography';
import { storageManager } from '../services/storage/StorageManager';
import DestinationFolderSelector from './DestinationFolderSelector';
import FolioFields from './FolioFields';
import { FolioForm, emptyFolioForm, folioFormToValues, formatSpanishDate, folioLabelSet } from '../utils/folio';
import { MonacoEditor } from './MonacoEditor';
import { WordCountIndicator } from './WordCountIndicator';
import { PreviewModal } from './PreviewModal';
import { PageCanvas, CurrentCount } from './PageCanvas';
import { analyzeIdml, convertIdmlToDesigncraft } from '../services/previewApi';
import type { PageSync } from '../services/pageSync';
import { pagesApi } from '../services/pagesApi';
import LogViewer from './LogViewer';
import { logService } from '../services/logService';
import { normalizeTag, parseBatchText, duplicateBatchLabels } from '../utils/tagUtils';
import { upsertBatchBlock, assignImage, unassignImage, countText, isEditableLabel, isLeyendaLabel, toDisplayText, fromDisplayText } from '../utils/pageEditor';
import { oversetView } from '../utils/overset';
import { handleLineBreakKey } from '../utils/domText';
import { deriveStories, deriveStoriesDetailed, listEmptyFrames, emptyFramesMessage, templatePlaceholders, forcedBreakLabels } from '../utils/storyContent';
import { getLimit } from '../utils/storyLimits';
import {
  Sparkles,
  Download,
  CheckCircle,
  Edit3,
  Tag,
  AlertTriangle,
  Loader2,
  Search,
  ClipboardList,
  Zap,
  ArrowRightLeft,
  XCircle,
  AlertCircle,
  Image as ImageIcon,
  Type,
  Upload,
  RefreshCw,
  Eye,
  EyeOff,
  Settings2,
  Scissors,
  Wand2,
  Ghost,
  FileX2,
  Maximize2,
  PenLine,
  Minimize2,
  Cloud,
  GripVertical,
  ArrowLeft,
  X
} from 'lucide-react';

interface Props {
  stories: IDMLStory[];
  setStories: React.Dispatch<React.SetStateAction<IDMLStory[]>>;
  spreads: IDMLSpread[];
  imagesFolderId?: string;
  batchText: string;
  setBatchText: (text: string) => void;
  templateName?: string;
  templateCategory?: string;
  onResetTemplate?: () => void;
  /** Abrir directamente "Escribir en la página" al montar (tras cargar una plantilla), si tiene marcos editables. */
  autoOpenWrite?: boolean;
  /** Página abierta desde una carpeta de la edición: folio rellenado y exportación directa a esa carpeta con sufijo `_final`. */
  /** La página vive en el servidor: textos, ajustes y fotos se guardan solos y se comparten (bloqueo por nota). */
  pageSync?: PageSync | null;
  /** Fotos de la página que ya están en el servidor (se descargaron al abrir). */
  initialImages?: UploadedImage[];
  pageContext?: { key: string; folderId: string; folderPath: string; folio: FolioForm; names: { idml: string; designcraft: string } } | null;
  /** Etiquetas de las fotos asignadas (para informar de las que quedan sin marco al actualizar la maquetación). */
  onPhotoLabels?: (labels: string[]) => void;
}

// Ordenamiento natural: FOTO1, FOTO2, FOTO10 en lugar de FOTO1, FOTO10, FOTO2
const naturalSort = (a: string, b: string): number => {
  const normalize = (str: string) => str.toLowerCase().replace(/\s+/g, '');
  const aNorm = normalize(a);
  const bNorm = normalize(b);

  // Comparar parte por parte (texto y números)
  const regex = /(\d+|\D+)/g;
  const aParts = aNorm.match(regex) || [];
  const bParts = bNorm.match(regex) || [];

  for (let i = 0; i < Math.max(aParts.length, bParts.length); i++) {
    const aPart = aParts[i] || '';
    const bPart = bParts[i] || '';

    const aNum = parseInt(aPart, 10);
    const bNum = parseInt(bPart, 10);

    if (!isNaN(aNum) && !isNaN(bNum)) {
      // Comparar números
      if (aNum !== bNum) return aNum - bNum;
    } else {
      // Comparar texto
      if (aPart !== bPart) return aPart < bPart ? -1 : 1;
    }
  }

  return 0;
};

const StoryMapper: React.FC<Props> = ({ stories, setStories, spreads, imagesFolderId, batchText, setBatchText, templateName, templateCategory, onResetTemplate, autoOpenWrite, pageContext, onPhotoLabels, pageSync, initialImages }) => {
  const [selectedStoryId, setSelectedStoryId] = useState<string | null>(null);
  const [editedContent, setEditedContent] = useState<string>("");
  const [isProcessing, setIsProcessing] = useState(false);
  const [aiPrompt, setAiPrompt] = useState("");
  const [modifiedStories, setModifiedStories] = useState<Set<string>>(new Set());
  const [modifiedImages, setModifiedImages] = useState<Set<string>>(new Set());
  const [searchTerm, setSearchTerm] = useState("");
  const [showUntagged, setShowUntagged] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<'text' | 'images'>('text');
  const [activeTab, setActiveTab] = useState<'editor' | 'batch' | 'template'>('batch');
  const [batchLog, setBatchLog] = useState<{ success: number, total: number, sobrantes: number } | null>(null);
  const [invalidTags, setInvalidTags] = useState<string[]>([]);
  const [showOrphanAlert, setShowOrphanAlert] = useState(false);
  const [lastBatchLabels, setLastBatchLabels] = useState<Set<string>>(new Set());
  const [isFullScreen, setIsFullScreen] = useState(false);
  const [showDestinationSelector, setShowDestinationSelector] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  // Aviso previo a exportar a Drive/Nextcloud: notas con el ajuste desactualizado y la decisión del usuario
  const [staleExport, setStaleExport] = useState<{ labels: string[]; resolve: (c: 'fit' | 'asis' | 'cancel') => void } | null>(null);
  const [uploadSuccess, setUploadSuccess] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [lastDestinationFolderPath, setLastDestinationFolderPath] = useState<string | null>(null);
  const [useRelativeLinks, setUseRelativeLinks] = useState<boolean>(true);
  // Folio (fecha/sección/nº página) a escribir en el IDML final; vacío = el de la plantilla
  const [folio, setFolio] = useState<FolioForm>(emptyFolioForm);
  const [templateFolio, setTemplateFolio] = useState<{ date: string; section: string; page: string } | null>(null);
  const [showFolioModal, setShowFolioModal] = useState(false);
  useEffect(() => {
    let alive = true;
    idmlEngine.getTemplateFolio().then(t => {
      if (!alive) return;
      setTemplateFolio(t ? { date: t.date ? formatSpanishDate(t.date) : '', section: t.section ?? '', page: t.pageNumber != null ? String(t.pageNumber) : '' } : null);
    }).catch(() => { if (alive) setTemplateFolio(null); });
    return () => { alive = false; };
  }, [templateName, stories.length]);
  // Página de una carpeta de edición: fecha, sección y nº de página salen de los nombres de carpeta
  useEffect(() => { if (pageContext) setFolio(pageContext.folio); }, [pageContext?.key]); // eslint-disable-line react-hooks/exhaustive-deps
  // El motor aplica el folio en todos los blobs (preview, descarga y subida)
  useEffect(() => { idmlEngine.setFolio(folioFormToValues(folio)); }, [folio]);

  const imageInputRef = useRef<HTMLInputElement>(null);
  const [currentImageTag, setCurrentImageTag] = useState<string | null>(null);
  const [isPreviewModalOpen, setIsPreviewModalOpen] = useState(false);
  const [previewMode, setPreviewMode] = useState<'view' | 'write'>('view');
  // Aviso previo a exportar con marcos vacíos (resuelve true = exportar igualmente) y petición de ir a un marco del editor
  const [emptyPrompt, setEmptyPrompt] = useState<{ labels: string[]; resolve: (ok: boolean) => void } | null>(null);
  const [focusRequest, setFocusRequest] = useState<{ label: string; nonce: number } | null>(null);
  // Monaco (batchText) es la ÚNICA fuente de verdad del contenido: todo lo que se escribe fuera de Monaco (marcos de la
  // página, panel lateral, editor individual, IA) crea o actualiza su bloque ##ETIQUETA en él, aunque esté vacío. Las
  // historias crudas (`stories`) conservan el texto de la plantilla, que solo sirve de placeholder gris. Usa refs:
  // los editores pueden llamar con un cierre (closure) ya viejo.
  const batchTextRef = useRef(batchText);
  batchTextRef.current = batchText;
  const storiesRef = useRef(stories);
  storiesRef.current = stories;
  const writeBlocks = useCallback((updates: Record<string, string>) => {
    const entries = Object.entries(updates);
    if (entries.length === 0) return;
    const next = entries.reduce((acc, [label, text]) => upsertBatchBlock(acc, label, text), batchTextRef.current);
    if (next !== batchTextRef.current) {
      batchTextRef.current = next;
      setBatchText(next);
    }
    const ids = entries.flatMap(([label]) => storiesRef.current.filter(s => normalizeTag(s.scriptLabel) === normalizeTag(label)).map(s => s.id));
    if (ids.length) setModifiedStories(prev => (ids.every(id => prev.has(id)) ? prev : new Set([...prev, ...ids])));
  }, [setBatchText]);
  const handlePageTextsChange = writeBlocks;

  // ── Página en el servidor (PageSync) ────────────────────────────────────────
  // Lo escrito (en la página, en Monaco, por inyección...) acaba en `batchText`: cada nota cambiada se guarda sola.
  // Una etiqueta que desaparece del texto no se borra en el servidor (podría ser un renombrado a medias).
  useEffect(() => {
    if (!pageSync) return;
    for (const [label, text] of Object.entries(parseBatchText(batchText))) pageSync.setText(label, text);
  }, [pageSync, batchText]);
  // Textos y ajustes que llegan de otra persona
  useEffect(() => {
    if (!pageSync) return;
    return pageSync.onRemote(items => {
      writeBlocks(Object.fromEntries(items.map(i => [i.label, i.text])));
      const fits: Record<string, any> = idmlEngine.getCopyfits();
      let changed = false;
      for (const it of items) {
        if (it.fit) { fits[it.label] = it.fit; changed = true; } else if (it.label in fits) { delete fits[it.label]; changed = true; }
      }
      if (changed) idmlEngine.setCopyfits(fits, { silent: true });
    });
  }, [pageSync, writeBlocks]);
  // "Ajustar": los ajustes vigentes viajan con la nota
  useEffect(() => {
    if (!pageSync) return;
    idmlEngine.setFitsObserver(fits => pageSync.syncFits(fits as any));
    return () => idmlEngine.setFitsObserver(null);
  }, [pageSync]);

  // Estados para imágenes independientes
  const [uploadedImages, setUploadedImages] = useState<UploadedImage[]>(() => initialImages ?? []);
  useEffect(() => { onPhotoLabels?.(uploadedImages.map(i => i.customName)); }, [uploadedImages]); // eslint-disable-line react-hooks/exhaustive-deps
  // Fotos de la página: se suben al servidor al asignarlas y se quitan al quitarlas
  useEffect(() => {
    if (!pageSync) return;
    void pageSync.syncImages(new Map(uploadedImages.map(i => [normalizeTag(i.customName), i.file] as [string, File])));
  }, [pageSync, uploadedImages]);
  // Fotos que otra persona subió o quitó
  useEffect(() => {
    if (!pageSync) return;
    return pageSync.onImages(({ changed, removed }) => {
      for (const r of changed) {
        void pagesApi.downloadImage(pageSync.key, r.label).then(blob => {
          const file = new File([blob], r.filename, { type: r.mime || blob.type });
          pageSync.adoptImage(r.label, file, r.sha256);
          setUploadedImages(prev => {
            const old = prev.find(i => normalizeTag(i.customName) === r.label);
            if (old?.preview) URL.revokeObjectURL(old.preview);
            return [...prev.filter(i => normalizeTag(i.customName) !== r.label), { file, customName: r.label, id: `srv-${r.sha256.slice(0, 12)}-${r.label}`, preview: URL.createObjectURL(file) }];
          });
        }).catch(() => pageSync.forgetImage(r.label));
      }
      if (removed.length) setUploadedImages(prev => prev.filter(i => !removed.includes(normalizeTag(i.customName))));
    });
  }, [pageSync]);
  const [isDragging, setIsDragging] = useState(false);
  const [uploadingImagesProgress, setUploadingImagesProgress] = useState<{ current: number, total: number } | null>(null);
  const [draggedImageId, setDraggedImageId] = useState<string | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const imagesInputRef = useRef<HTMLInputElement>(null);

  // Estado para el modal de progreso unificado
  interface UploadProgressItem {
    name: string;
    status: 'uploading' | 'success' | 'error';
    error?: string;
  }
  interface UploadProgressState {
    isVisible: boolean;
    status: 'uploading' | 'success' | 'error';
    idmlFile: UploadProgressItem | null;
    /** .designcraft que se sube junto al IDML (mismo nombre base). */
    designcraftFile?: UploadProgressItem | null;
    images: UploadProgressItem[];
    folderPath: string | null;
    error?: string;
    /** Fase actual (p. ej. "Reajustando TEXTO1…") y avisos (ajuste previo a exportar, conversión). */
    phase?: string;
    notes?: string[];
  }
  const [uploadProgress, setUploadProgress] = useState<UploadProgressState>({
    isVisible: false,
    status: 'uploading',
    idmlFile: null,
    images: [],
    folderPath: null
  });

  const [showLogs, setShowLogs] = useState(false);

  const [showAiSettings, setShowAiSettings] = useState(false);
  const [avoidRunts, setAvoidRuntsState] = useState<boolean>(() => getAvoidRunts());
  const [aiConfig, setAiConfig] = useState<AiConfig>({
    tone: "Profesional, conciso y directo",
    glossary: ""
  });

  // Mismo conteo que el backend y el editor de página (caracteres Unicode, no unidades UTF-16)
  const countWords = (text: string) => countText(text).words;
  const countChars = (text: string) => countText(text).chars;

  // ── Pestaña Plantilla: render + capacidad real (backend DesignCraft) ──────
  const [templateAnalysis, setTemplateAnalysis] = useState<AnalysisResult | null>(null);
  const [templateLoading, setTemplateLoading] = useState(false);
  const [templateError, setTemplateError] = useState<string | null>(null);
  const [verifiedAnalysis, setVerifiedAnalysis] = useState<{ result: AnalysisResult, text: string } | null>(null);
  const [verifyLoading, setVerifyLoading] = useState(false);
  // Último render de la vista previa ("Escribir en la página"): sirve para resaltar el texto desbordado en el editor de texto
  const [liveRender, setLiveRender] = useState<{ analysis: AnalysisResult; renderedTexts: Record<string, string> } | null>(null);
  const [templateMarks, setTemplateMarks] = useState(true);
  const templateRunId = useRef(0);
  // Plantilla cuyo análisis está en curso: evita lanzar el mismo /analyze dos veces (p. ej. StrictMode en dev)
  const templateInFlight = useRef<string | null>(null);

  const runTemplateAnalysis = async (force = true) => {
    const original = idmlEngine.getOriginalBlob();
    if (!original) return;
    const runKey = `${original.size}:${stories.length}:${stories[0]?.id ?? ''}`;
    if (!force && templateInFlight.current === runKey) return;
    templateInFlight.current = runKey;
    const myId = ++templateRunId.current;
    setTemplateLoading(true);
    setTemplateError(null);
    setVerifiedAnalysis(null);
    setLiveRender(null);
    try {
      const result = await analyzeIdml(original, [], 'template');
      if (myId !== templateRunId.current) return;
      setTemplateAnalysis(result);
      // Guardar la capacidad real en las historias (casando por etiqueta)
      const capByLabel = new Map<string, { chars: number | null, words: number | null }>();
      result.frames.forEach(f => {
        const key = normalizeTag(f.label);
        if (key && !capByLabel.has(key)) capByLabel.set(key, { chars: f.capacityChars, words: f.capacityWords });
      });
      setStories(prev => prev.map(st => {
        const cap = capByLabel.get(normalizeTag(st.scriptLabel));
        if (!cap) return st;
        return {
          ...st,
          capacityChars: cap.chars ?? undefined,
          capacityWords: cap.words ?? undefined,
        };
      }));
    } catch (err: any) {
      if (myId !== templateRunId.current) return;
      // Sin backend: se sigue con initialCharCount
      console.warn('[Plantilla] No se pudo analizar la plantilla, se usa initialCharCount:', err);
      setTemplateError(err?.message || 'No se pudo analizar la plantilla');
    } finally {
      if (myId === templateRunId.current) setTemplateLoading(false);
      if (templateInFlight.current === runKey) templateInFlight.current = null;
    }
  };

  const handleVerifyWithText = async () => {
    setVerifyLoading(true);
    setTemplateError(null);
    try {
      const injected = previewStories;
      const { blob } = await idmlEngine.generatePreviewBlob(injected, []);
      const result = await analyzeIdml(blob, [], 'page');
      setVerifiedAnalysis({ result, text: batchText });
    } catch (err: any) {
      setTemplateError(err?.message || 'No se pudo verificar con tu texto');
    } finally {
      setVerifyLoading(false);
    }
  };
  const getParentFolderName = (path?: string | null): string => {
    if (!path) return "";
    const parts = path.split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : "";
  };
  const formatDateDDMMYYYY = (d: Date) => {
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    return `${dd}-${mm}-${yyyy}`;
  };
  const buildIdmlFileName = (opts: { folderPath?: string | null; baseFileName?: string }): string => {
    const parent = getParentFolderName(opts.folderPath);
    const base = opts.baseFileName ? opts.baseFileName.replace(/\.idml$/i, '') : '';
    const fallback = parent || base || 'document';
    const dateStr = formatDateDDMMYYYY(new Date());
    return `${fallback}_${dateStr}.idml`;
  };
  // Utilidad: obtener mapa de words usados por bloque ##TAG en batchText
  const getBatchCharCounts = () => {
    const regex = /##([A-Za-z0-9_]+)\s*\n([\s\S]*?)(?=\n##|$)/g;
    const counts: Record<string, number> = {};
    let match;
    while ((match = regex.exec(batchText)) !== null) {
      const tag = match[1].trim().toUpperCase();
      const content = match[2] || '';
      counts[tag] = countChars(content);
    }
    return counts;
  };

  const getBatchLimits = () => {
    const limits: Record<string, number> = {};
    stories.forEach((s) => {
      if (s.scriptLabel) {
        const key = normalizeTag(s.scriptLabel);
        limits[key] = getLimit(s);
      }
    });
    return limits;
  };

  const batchCharCounts = getBatchCharCounts();
  // Texto desbordado por etiqueta (del último render de la vista previa o de "Verificar con tu texto")
  const batchOverset = useMemo(() => {
    const parsed = parseBatchText(batchText);
    let src: { frames: FrameAnalysis[]; rendered: (label: string) => string | undefined } | null = null;
    if (verifiedAnalysis && verifiedAnalysis.text === batchText) {
      const texts = parsed;
      src = { frames: verifiedAnalysis.result.frames, rendered: l => texts[normalizeTag(l)] };
    } else if (liveRender) {
      const rt = liveRender.renderedTexts;
      src = { frames: liveRender.analysis.frames, rendered: l => rt[l] ?? rt[normalizeTag(l)] };
    }
    if (!src) return undefined;
    const out: Record<string, { from: number | null; approx: boolean; chars: number; words: number }> = {};
    for (const f of src.frames) {
      const key = normalizeTag(f.label);
      const v = oversetView(f, parsed[key] ?? '', src.rendered(f.label), isLeyendaLabel(f.label));
      if (v) out[key] = v;
    }
    return Object.keys(out).length ? out : undefined;
  }, [batchText, verifiedAnalysis, liveRender]);
  const batchLimits = getBatchLimits();

  // Conteos actuales en vivo (mismas reglas que countChars/countWords) para la pestaña Plantilla
  const templateLiveCounts = useMemo(() => {
    const counts: Record<string, CurrentCount> = {};
    if (!batchText.trim()) return counts;
    templateAnalysis?.frames.forEach(f => { counts[normalizeTag(f.label)] = { chars: 0, words: 0 }; });
    const regex = /##([A-Za-z0-9_]+)\s*\n([\s\S]*?)(?=\n##|$)/g;
    let m;
    while ((m = regex.exec(batchText)) !== null) {
      const content = m[2] || '';
      counts[m[1].trim().toUpperCase()] = countText(content);
    }
    return counts;
  }, [batchText, templateAnalysis]);


  // Historias efectivas (lo que se previsualiza y se exporta): derivadas SIEMPRE de Monaco; un marco etiquetado sin
  // bloque ##ETIQUETA (o con el bloque vacío) queda en blanco. Se recalculan solo si cambian Monaco o la plantilla.
  const previewStories = useMemo(() => deriveStories(batchText, stories), [batchText, stories]);
  const previewStoriesRef = useRef(previewStories);
  previewStoriesRef.current = previewStories;
  /** Antes de cualquier salida final (descarga IDML, subida a Drive/Nextcloud): si hay marcos editables vacíos pide confirmación. */
  // Exporta a una carpeta de Drive/Nextcloud (IDML, .designcraft y fotos). `names` fija los nombres (flujo por carpeta de página: `_final`).
  const runDriveExport = async (folderId: string, folderPath: string, folioForm: FolioForm, names?: { idml: string; designcraft: string }) => {
        setShowDestinationSelector(false);
        setFolio(folioForm);
        idmlEngine.setFolio(folioFormToValues(folioForm));

        // Página en el servidor: lo propio se guarda y se trae lo ajeno; se exporta todo lo de la página, no solo lo de este navegador
        if (pageSync) {
          const stop = (error: string) => setUploadProgress({ isVisible: true, status: 'error', idmlFile: null, images: [], folderPath: folderPath || null, error });
          await pageSync.flush();
          const incoming = await pageSync.poll();
          if (pageSync.getConflicts().length > 0) { stop('Hay notas con un choque de versión sin resolver. Resuélvelo en la barra de la página y vuelve a enviar.'); return; }
          if (pageSync.hasPending) { stop('Hay cambios que aún no se guardaron en el servidor (¿sin conexión?). Vuelve a intentarlo cuando aparezca "Guardado".'); return; }
          if (incoming > 0) { stop('Llegaron cambios de otra persona mientras enviabas. Revísalos en la página y vuelve a enviar.'); return; }
        }

        // Notas con "Ajustar" desactualizado (texto editado después): se avisa; el redactor decide
        let doRefit = false;
        const staleLabels = staleNoteLabels(idmlEngine.getCopyfits(), previewStories);
        if (staleLabels.length > 0) {
          const choice = await new Promise<'fit' | 'asis' | 'cancel'>(resolve => setStaleExport({ labels: staleLabels, resolve }));
          setStaleExport(null);
          if (choice === 'cancel') return;
          doRefit = choice === 'fit';
        }
        setIsUploading(true);
        setUploadSuccess(null);

        try {
          // Contenido = solo lo que hay en Monaco (marcos sin bloque salen en blanco)
          const storiesToUse = previewStories;

          // Guardar carpeta destino para futuros nombres
          setLastDestinationFolderPath(folderPath || null);

          // Preparar nombre del archivo IDML
          const originalFileName = stories[0]?.name?.split('/').pop() || 'document.idml';
          const baseFileName = originalFileName.replace(/\.xml$/i, '.idml');
          const finalFileName = names?.idml ?? buildIdmlFileName({ folderPath, baseFileName });
          const designcraftFileName = names?.designcraft ?? finalFileName.replace(/\.idml$/i, '') + '.designcraft';
          const imageUpdates = uploadedImages.map(img => ({ tag: img.customName, file: img.file }));
          const addNote = (n: string) => setUploadProgress(prev => ({ ...prev, notes: [...(prev.notes ?? []), n] }));

          // Inicializar modal de progreso con el nombre del archivo
          setUploadProgress({
            isVisible: true,
            status: 'uploading',
            idmlFile: { name: finalFileName, status: 'uploading' },
            designcraftFile: { name: designcraftFileName, status: 'uploading' },
            images: [],
            notes: [],
            folderPath: folderPath || null
          });

          // "Ajustar ahora y exportar": escalón A (sin IA) para las notas con ajuste desactualizado.
          // "Exportar así": se exporta con el ajuste anterior aproximado, igual que se ve en el editor.
          if (doRefit) {
            const refit = await refitStaleFits(idmlEngine, storiesToUse, imageUpdates,
              msg => setUploadProgress(prev => ({ ...prev, phase: msg })));
            setUploadProgress(prev => ({ ...prev, phase: undefined }));
            const refitNote = describeRefit(refit);
            if (refitNote) addNote(refitNote);
          } else if (staleLabels.length > 0) {
            addNote(`Exportadas con el ajuste anterior como aproximación: ${staleLabels.join(', ')}.`);
          }

          // Sincronizar imágenes del sidebar al motor IDML
          if (uploadedImages.length > 0) {
            await idmlEngine.bulkUpdateImages(imageUpdates);
          }

          // Configurar relinkeo automático relativo
          // Usamos "." porque las imágenes se suben a la misma carpeta que el IDML
          idmlEngine.setAutomaticRelink(useRelativeLinks, ".");

          // Generar blob con stories que tienen el contenido inyectado
          const blob = await idmlEngine.generateBlob(storiesToUse);

          await uploadFile(blob, finalFileName, folderId);

          // Actualizar estado de éxito del IDML
          setUploadProgress(prev => ({
            ...prev,
            idmlFile: prev.idmlFile ? { ...prev.idmlFile, status: 'success' } : null
          }));

          // .designcraft con el mismo contenido y ajustes; si falla, el IDML ya está subido
          try {
            setUploadProgress(prev => ({ ...prev, phase: 'Generando .designcraft…' }));
            // con vínculos relativos las fotos están junto al IDML y se incrustan en el .designcraft
            const dcImages = useRelativeLinks ? uploadedImages.map(img => ({ name: imageLinkName(img.customName, img.file), file: img.file as Blob })) : [];
            const { designcraft, warnings } = await convertIdmlToDesigncraft(new File([blob], finalFileName), dcImages);
            await uploadFile(designcraft, designcraftFileName, folderId);
            setUploadProgress(prev => ({ ...prev, designcraftFile: prev.designcraftFile ? { ...prev.designcraftFile, status: 'success' } : null }));
            if (warnings.length) addNote(`.designcraft: ${warnings.join('; ')}`);
          } catch (dcError: any) {
            console.error('Error generando/subiendo .designcraft:', dcError);
            const msg = `IDML subido; no se pudo generar el .designcraft: ${dcError.message}`;
            setUploadProgress(prev => ({ ...prev, designcraftFile: prev.designcraftFile ? { ...prev.designcraftFile, status: 'error', error: msg } : null }));
          }
          setUploadProgress(prev => ({ ...prev, phase: undefined }));

          // Subir imágenes si hay alguna
          if (uploadedImages.length > 0) {
            try {
              await uploadImagesToStorage(folderId);
            } catch (imageError: any) {
              console.error('Error subiendo imágenes:', imageError);
              // El estado de error ya se actualizó en uploadImagesToStorage
            }
          }

          // Actualizar estado final del modal después de todo
          setUploadProgress(prev => {
            const hasErrors = prev.images.some(img => img.status === 'error') ||
              (prev.idmlFile?.status === 'error') || (prev.designcraftFile?.status === 'error');
            return {
              ...prev,
              status: hasErrors ? 'error' : 'success'
            };
          });

          // Registrar log localmente (SQLite)
          try {
            let userEmail = 'Usuario desconocido';
            const activeProviderId = storageManager.activeProvider.id;

            if (activeProviderId === 'nextcloud') {
              const ncState = nextcloudAuth.getState();
              userEmail = ncState.user?.email || ncState.user?.displayName || ncState.user?.id || 'Usuario Nextcloud';
            } else {
              // Obtener usuario Google - intentar desde el estado primero
              let user = googleAuth.getUser();

              // Si no hay usuario, intentar obtenerlo directamente de la API si tenemos token
              if (!user || !user.email) {
                const accessToken = googleAuth.getAccessToken();
                if (accessToken) {
                  try {
                    const userInfoResponse = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
                      headers: { 'Authorization': `Bearer ${accessToken}` }
                    });

                    if (userInfoResponse.ok) {
                      const userData = await userInfoResponse.json();
                      user = {
                        email: userData.email || '',
                        name: userData.name || '',
                        picture: userData.picture || ''
                      };
                    }
                  } catch (error) {
                    console.error('[Log] Error obteniendo usuario:', error);
                  }
                }
              }
              userEmail = user?.email || 'Usuario desconocido';
            }
            const nombrePlantilla = templateName || 'Carga manual';
            const categoriaPlantilla = templateCategory || 'Sin categoría';
            const carpetaDestino = folderPath || 'Carpeta no especificada';

            console.log('[Log] Registrando operación local...', { userEmail, nombrePlantilla, carpetaDestino });

            await logService.appendLog({
              user_email: userEmail,
              template: nombrePlantilla,
              category: categoriaPlantilla,
              destination: carpetaDestino
            });

            console.log('[Log] Log registrado con éxito en SQLite');
          } catch (logError: any) {
            // No interrumpir el flujo si falla el log
            console.error('[Log] Error al registrar log en SQLite:', logError);
          }

          // Página en el servidor: queda marcada como enviada (las fotos son de la página y se quedan)
          if (pageSync) {
            try { await pageSync.markSent(); } catch (sentError: any) { console.error('[Páginas] No se pudo marcar como enviada:', sentError); }
          } else {
            // Limpiar imágenes después de subir exitosamente
            uploadedImages.forEach(img => {
              if (img.preview) {
                URL.revokeObjectURL(img.preview);
              }
            });
            setUploadedImages([]);
          }
        } catch (error: any) {
          console.error('Error al guardar en Drive:', error);

          // Actualizar estado de error en el modal
          setUploadProgress(prev => ({
            ...prev,
            status: 'error',
            error: error.message,
            idmlFile: prev.idmlFile ? { ...prev.idmlFile, status: 'error', error: error.message } : null,
            designcraftFile: prev.designcraftFile ? { ...prev.designcraftFile, status: 'error', error: 'No se generó: falló la subida del IDML' } : null
          }));
        } finally {
          setIsUploading(false);
          setUploadingImagesProgress(null);
        }
  };

  const confirmEmptyFrames = (): Promise<boolean> => {
    const labels = listEmptyFrames(previewStoriesRef.current);
    if (labels.length === 0) return Promise.resolve(true);
    return new Promise<boolean>(resolve => setEmptyPrompt({ labels, resolve }));
  };
  const answerEmptyPrompt = (ok: boolean, goTo?: string) => {
    emptyPrompt?.resolve(ok);
    setEmptyPrompt(null);
    if (goTo) {
      setFocusRequest({ label: goTo, nonce: Date.now() });
      setPreviewMode('write');
      setIsPreviewModalOpen(true);
    }
  };
  // Texto de ejemplo de la plantilla por etiqueta (placeholder gris; nunca es contenido) y marcos con salto forzado
  const placeholders = useMemo(() => templatePlaceholders(stories), [stories]);
  const forcedBreaks = useMemo(() => forcedBreakLabels(stories), [stories]);
  const folioLabels = useMemo(() => folioLabelSet(stories), [stories]);

  const storiesWithOverflow = useMemo(() =>
    previewStories.filter(s => s.scriptLabel && countChars(s.content) > getLimit(s)),
    [previewStories]
  );

  const imageFramesByTag = useMemo(() => {
    const map = new Map<string, ImageFrame[]>();
    spreads.forEach(spread => {
      spread.imageFrames.forEach(frame => {
        if (frame.scriptLabel) {
          const list = map.get(frame.scriptLabel) || [];
          list.push(frame);
          map.set(frame.scriptLabel, list);
        }
      });
    });
    return map;
  }, [spreads]);

  const imageTags = useMemo(() => Array.from(imageFramesByTag.keys()).sort(), [imageFramesByTag]);

  // Lista ordenada de todos los imageFrames con sus tags (para asignación de nombres)
  const imageFramesOrdered = useMemo(() => {
    const frames: Array<{ scriptLabel: string }> = [];
    spreads.forEach(spread => {
      spread.imageFrames.forEach(frame => {
        if (frame.scriptLabel) {
          frames.push({ scriptLabel: frame.scriptLabel });
        }
      });
    });
    // Ordenar de forma natural (FOTO1, FOTO2, FOTO10 en lugar de FOTO1, FOTO10, FOTO2)
    return frames.sort((a, b) => naturalSort(a.scriptLabel, b.scriptLabel));
  }, [spreads]);

  // Etiquetas disponibles para autocompletado (normalizadas)
  const availableTags = useMemo(() => {
    const tags = new Set<string>();
    stories.forEach(s => {
      const label = normalizeTag(s.scriptLabel);
      if (label) tags.add(label);
    });
    imageTags.forEach(tag => {
      const normalized = normalizeTag(tag);
      if (normalized) tags.add(normalized);
    });
    return Array.from(tags).sort();
  }, [stories, imageTags]);

  const selectedStory = useMemo(() =>
    previewStories.find(s => s.id === selectedStoryId),
    [previewStories, selectedStoryId]
  );

  // CodeMirror eliminado - ahora usamos SimpleEditor que maneja todo internamente

  useEffect(() => {
    if (stories.length > 0 && !selectedStoryId) {
      setSelectedStoryId(stories[0].id);
      setEditedContent(previewStoriesRef.current[0]?.content ?? "");
    }
  }, [stories]);

  // Analizar la plantilla original al cargarla (capacidad real por frame)
  useEffect(() => {
    if (stories.length > 0) {
      setTemplateAnalysis(null);
      runTemplateAnalysis(false);
    }
  }, [stories.length]);

  // Plantilla recién cargada: se abre directamente "Escribir en la página" (una sola vez, y solo si hay marcos editables)
  const autoOpened = useRef(false);
  useEffect(() => {
    if (!autoOpenWrite || autoOpened.current || stories.length === 0) return;
    autoOpened.current = true;
    if (!stories.some(s => isEditableLabel(s.scriptLabel))) return;
    setPreviewMode('write');
    setIsPreviewModalOpen(true);
  }, [autoOpenWrite, stories]);

  // Auto-aplicar batchText cuando cambian las stories (ej: al cargar nueva plantilla)
  useEffect(() => {
    if (batchText.trim() && stories.length > 0) {
      // Solo auto-aplicar si las stories parecen "frescas" (ninguna marcada como isModified)
      const isFresh = !stories.some(s => s.isModified);
      if (isFresh) {
        console.log("[StoryMapper] Auto-aplicando batchText a nueva plantilla...");
        handleBatchInject();
      }
    }
  }, [stories.length]); // Disparar cuando cambia el número de historias (nueva carga)

  // Limpiar previews de imágenes al desmontar
  useEffect(() => {
    return () => {
      uploadedImages.forEach(img => {
        if (img.preview) {
          URL.revokeObjectURL(img.preview);
        }
      });
    };
  }, [uploadedImages]);

  // Funciones de autocompletado manual eliminadas - ahora manejadas por SimpleEditor
  // Eliminadas: updateAutocompletePosition, insertAutocompleteTag, handleAutocompleteKeyDown, highlightedBatchText, handleBatchScroll

  // Editor individual: escribe en el bloque ##ETIQUETA de Monaco (las historias sin etiqueta no tienen bloque: solo lectura)
  const writeStoryText = (story: IDMLStory | undefined, text: string) => {
    if (!story || !isEditableLabel(story.scriptLabel)) return;
    writeBlocks({ [story.scriptLabel as string]: text });
  };

  const handleEditorChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const newVal = fromDisplayText(e.target.value);
    setEditedContent(newVal);
    writeStoryText(selectedStory, newVal);
  };
  // Mayús+Intro (o Intro en marcos de un solo párrafo con salto forzado, como CREDITO) inserta U+2028 en vez de un párrafo nuevo
  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    handleLineBreakKey(e, forcedBreaks.has(normalizeTag(selectedStory?.scriptLabel)));
  };

  // Si Monaco cambia el texto del marco seleccionado desde fuera, el editor individual lo refleja (sin pisar lo que se teclea:
  // la comparación ignora espacios en los extremos, que el reparto por etiquetas recorta)
  useEffect(() => {
    if (selectedStory && selectedStory.content.trim() !== editedContent.trim()) setEditedContent(selectedStory.content);
  }, [selectedStory?.content]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleAiRewrite = async () => {
    if (!selectedStoryId) return;
    const story = previewStories.find(s => s.id === selectedStoryId);
    setIsProcessing(true);
    const newText = await rewriteContent(editedContent, story?.scriptLabel || "", aiPrompt || "Mejora la redacción.", aiConfig, 'deepseek', getLimit(story) || undefined);
    setEditedContent(newText);
    writeStoryText(story, newText);
    setIsProcessing(false);
  };

  const handleAutoTrimAll = async () => {
    if (storiesWithOverflow.length === 0) return;
    setIsProcessing(true);
    const updates: Record<string, string> = {};
    for (const story of storiesWithOverflow) {
      // Usar el límite de caracteres original para el recorte inteligente
      if (isEditableLabel(story.scriptLabel)) updates[story.scriptLabel as string] = await smartTrim(story.content, getLimit(story) || 100, aiConfig);
    }
    writeBlocks(updates);
    const current = selectedStoryId ? storiesWithOverflow.find(s => s.id === selectedStoryId) : undefined;
    if (current && updates[current.scriptLabel as string] != null) setEditedContent(updates[current.scriptLabel as string]);
    setIsProcessing(false);
  };

  // "Validar Documento": no toca el contenido (siempre se deriva de Monaco); solo informa de etiquetas huérfanas y del
  // resultado del reparto por etiquetas
  const handleBatchInject = async () => {
    if (!batchText.trim()) return;
    setShowOrphanAlert(false);
    const { stories: derived, orphans, detected } = deriveStoriesDetailed(batchText, stories);
    const available = new Set(stories.map(s => normalizeTag(s.scriptLabel)).filter(Boolean));
    setInvalidTags(orphans);
    setLastBatchLabels(new Set(detected));
    if (orphans.length > 0) setShowOrphanAlert(true);
    const matched = derived.filter(s => s.scriptLabel && normalizeTag(s.scriptLabel) !== 'SOBRANTES' && s.content.trim());
    setModifiedStories(prev => new Set([...prev, ...derived.filter(s => s.scriptLabel && s.isModified).map(s => s.id)]));
    setBatchLog({
      success: matched.length + (available.has('SOBRANTES') && derived.some(s => normalizeTag(s.scriptLabel) === 'SOBRANTES' && s.content) ? 1 : 0),
      total: detected.length,
      sobrantes: orphans.length
    });
    setIsFullScreen(false); // Salir de full screen al actualizar para ver resultados
  };

  const handleImageClick = (tag: string) => {
    setCurrentImageTag(tag);
    imageInputRef.current?.click();
  };

  const handleImageFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file && currentImageTag) {
      setIsProcessing(true);
      await idmlEngine.updateImage(currentImageTag, file);
      setModifiedImages(prev => new Set(prev).add(currentImageTag));
      setIsProcessing(false);
      setCurrentImageTag(null);
      if (imageInputRef.current) imageInputRef.current.value = "";
    }
  };

  // Funciones auxiliares para imágenes independientes
  const getFileExtension = (filename: string): string => {
    const lastDot = filename.lastIndexOf('.');
    return lastDot > 0 ? filename.substring(lastDot) : '';
  };

  const sanitizeFileName = (name: string): string => {
    // Eliminar caracteres inválidos para nombres de archivo en Drive
    return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').trim();
  };

  const tagToFileName = (tag: string): string => {
    const normalized = normalizeTag(tag);
    return sanitizeFileName(normalized);
  };

  const processImageFiles = (files: FileList | File[]) => {
    const imageFiles = Array.from(files).filter(file => file.type.startsWith('image/'));

    // Contar cuántas veces aparece cada scriptLabel (normalizado) para agregar sufijos cuando hay duplicados
    const labelCounts = new Map<string, number>();
    imageFramesOrdered.forEach(frame => {
      const normalized = normalizeTag(frame.scriptLabel);
      if (normalized) {
        labelCounts.set(normalized, (labelCounts.get(normalized) || 0) + 1);
      }
    });

    // Rastrear cuántas veces hemos usado cada scriptLabel (normalizado)
    const labelUsage = new Map<string, number>();

    // Usar uploadedImages.length como offset para asignar etiquetas en orden secuencial
    const startIndex = uploadedImages.length;

    const newImages: UploadedImage[] = imageFiles.map((file, index) => {
      const id = `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
      const preview = URL.createObjectURL(file);

      // Preasignar nombre basado en frame disponible (cada frame individual tiene su imagen)
      let customName: string;
      const frameIndex = startIndex + index;
      if (imageFramesOrdered.length > 0 && frameIndex < imageFramesOrdered.length) {
        // Hay frame disponible para esta imagen
        const frame = imageFramesOrdered[frameIndex];
        const normalizedLabel = normalizeTag(frame.scriptLabel);
        const baseName = tagToFileName(frame.scriptLabel);

        // Si hay múltiples frames con el mismo scriptLabel (normalizado), agregar sufijo numérico
        const count = labelCounts.get(normalizedLabel) || 1;
        if (count > 1) {
          const usage = (labelUsage.get(normalizedLabel) || 0) + 1;
          labelUsage.set(normalizedLabel, usage);
          customName = usage === 1 ? baseName : `${baseName}_${usage}`;
        } else {
          // Tags únicos (caso normal): usar directamente el scriptLabel del frame
          customName = baseName;
        }
      } else {
        // Más imágenes que frames o no hay frames, conservar nombre original
        const extension = getFileExtension(file.name);
        const baseName = file.name.replace(extension, '');
        customName = sanitizeFileName(baseName);
      }

      return {
        file,
        customName,
        id,
        preview
      };
    });

    setUploadedImages(prev => [...prev, ...newImages]);
  };

  const handleImageDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);

    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      processImageFiles(e.dataTransfer.files);
    }
  };

  const handleImageDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  };

  const handleImageDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleImageSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      processImageFiles(e.target.files);
    }
    // Reset input para permitir seleccionar el mismo archivo nuevamente
    if (imagesInputRef.current) {
      imagesInputRef.current.value = '';
    }
  };

  const handleImageNameChange = (id: string, newName: string) => {
    const sanitized = sanitizeFileName(newName);
    setUploadedImages(prev =>
      prev.map(img => img.id === id ? { ...img, customName: sanitized } : img)
    );
  };

  const removeImage = (id: string) => {
    setUploadedImages(prev => {
      const image = prev.find(img => img.id === id);
      if (image?.preview) {
        URL.revokeObjectURL(image.preview);
      }
      return prev.filter(img => img.id !== id);
    });
  };

  // Foto asignada desde "Escribir en la página": mismo estado que la pestaña IMÁGENES (customName = etiqueta del marco)
  const assignPhotoToLabel = (label: string, file: File) => {
    if (!file.type.startsWith('image/')) return;
    const item: UploadedImage = {
      file,
      customName: tagToFileName(label),
      id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      preview: URL.createObjectURL(file),
    };
    setUploadedImages(prev => {
      const { next, replaced } = assignImage(prev, item);
      if (replaced?.preview) URL.revokeObjectURL(replaced.preview);
      return next;
    });
  };

  const unassignPhotoFromLabel = (label: string) => {
    setUploadedImages(prev => {
      const { next, removed } = unassignImage(prev, label);
      if (removed?.preview) URL.revokeObjectURL(removed.preview);
      return next;
    });
  };

  // Reasignar etiquetas basándose en el nuevo orden de las imágenes
  const reassignImageTags = (reorderedImages: UploadedImage[]): UploadedImage[] => {
    // Contar cuántas veces aparece cada scriptLabel (normalizado) para agregar sufijos cuando hay duplicados
    const labelCounts = new Map<string, number>();
    imageFramesOrdered.forEach(frame => {
      const normalized = normalizeTag(frame.scriptLabel);
      if (normalized) {
        labelCounts.set(normalized, (labelCounts.get(normalized) || 0) + 1);
      }
    });

    // Rastrear cuántas veces hemos usado cada scriptLabel (normalizado)
    const labelUsage = new Map<string, number>();

    return reorderedImages.map((img, index) => {
      let customName: string;
      if (imageFramesOrdered.length > 0 && index < imageFramesOrdered.length) {
        // Hay frame disponible para esta imagen
        const frame = imageFramesOrdered[index];
        const normalizedLabel = normalizeTag(frame.scriptLabel);
        const baseName = tagToFileName(frame.scriptLabel);

        // Si hay múltiples frames con el mismo scriptLabel (normalizado), agregar sufijo numérico
        const count = labelCounts.get(normalizedLabel) || 1;
        if (count > 1) {
          const usage = (labelUsage.get(normalizedLabel) || 0) + 1;
          labelUsage.set(normalizedLabel, usage);
          customName = usage === 1 ? baseName : `${baseName}_${usage}`;
        } else {
          // Tags únicos (caso normal): usar directamente el scriptLabel del frame
          customName = baseName;
        }
      } else {
        // Más imágenes que frames o no hay frames, conservar nombre original
        const extension = getFileExtension(img.file.name);
        const baseName = img.file.name.replace(extension, '');
        customName = sanitizeFileName(baseName);
      }

      return {
        ...img,
        customName
      };
    });
  };

  // Reordenar imágenes mediante drag & drop
  const handleImageReorder = (draggedId: string, targetIndex: number) => {
    setUploadedImages(prev => {
      const currentIndex = prev.findIndex(img => img.id === draggedId);
      if (currentIndex === -1 || currentIndex === targetIndex) return prev;

      // Crear nuevo array reordenado
      const newImages = [...prev];
      const [draggedItem] = newImages.splice(currentIndex, 1);

      // Ajustar el índice de inserción: si movemos hacia abajo, debemos restar 1
      // porque el elemento ya fue eliminado del array
      const insertIndex = currentIndex < targetIndex ? targetIndex - 1 : targetIndex;
      newImages.splice(insertIndex, 0, draggedItem);

      // Reasignar etiquetas basándose en el nuevo orden
      return reassignImageTags(newImages);
    });
  };

  const uploadImagesToStorage = async (folderId: string): Promise<void> => {
    if (uploadedImages.length === 0) return;

    setUploadingImagesProgress({ current: 0, total: uploadedImages.length });

    // Inicializar estado de imágenes en el modal
    const imageItems: UploadProgressItem[] = uploadedImages.map(img => ({
      name: `${img.customName}.jpg`,
      status: 'uploading'
    }));
    setUploadProgress(prev => ({
      ...prev,
      images: imageItems
    }));

    const errors: string[] = [];

    for (let i = 0; i < uploadedImages.length; i++) {
      const img = uploadedImages[i];
      try {
        // Siempre usar extensión .jpg para garantizar coherencia con el IDML
        const fileName = `${img.customName}.jpg`;
        await uploadFile(img.file, fileName, folderId);
        setUploadingImagesProgress({ current: i + 1, total: uploadedImages.length });

        // Actualizar estado de éxito en el modal
        setUploadProgress(prev => ({
          ...prev,
          images: prev.images.map((item, idx) =>
            idx === i ? { ...item, status: 'success' as const } : item
          )
        }));
      } catch (error: any) {
        console.error(`Error subiendo imagen ${img.customName}:`, error);
        errors.push(`${img.customName}: ${error.message}`);

        // Actualizar estado de error en el modal
        setUploadProgress(prev => ({
          ...prev,
          images: prev.images.map((item, idx) =>
            idx === i ? { ...item, status: 'error' as const, error: error.message } : item
          )
        }));
      }
    }

    setUploadingImagesProgress(null);

    if (errors.length > 0) {
      throw new Error(`Errores al subir algunas imágenes:\n${errors.join('\n')}`);
    }
  };

  const filteredStories = previewStories.filter(s => {
    const matchesSearch = (s.scriptLabel?.toLowerCase().includes(searchTerm.toLowerCase())) ||
      (s.content.toLowerCase().includes(searchTerm.toLowerCase()));
    const isTagged = !!s.scriptLabel;
    return matchesSearch && (showUntagged || isTagged);
  });

  // Funciones de estilo de conteo de palabras eliminadas - ahora usamos WordCountIndicator

  return (
    <div className={`flex gap-4 relative ${isFullScreen ? 'h-screen' : 'h-[calc(100vh-140px)]'} overflow-hidden`}>

      {/* Aviso Flotante de Etiquetas Huérfanas */}
      {showOrphanAlert && (
        <div className="absolute top-20 left-1/2 -translate-x-1/2 z-[80] w-[500px] animate-in slide-in-from-top duration-300">
          <div className="bg-orange-600 text-white p-4 rounded-2xl shadow-2xl flex items-start gap-4 border border-orange-400">
            <div className="bg-white/20 p-2 rounded-xl">
              <Ghost size={20} className="text-white" />
            </div>
            <div className="flex-1">
              <h4 className="text-[11px] font-black uppercase tracking-widest mb-1">Aviso de Etiquetas Huérfanas</h4>
              <p className="text-[10px] font-bold opacity-90 leading-tight uppercase">
                Detectamos {invalidTags.length} etiquetas que no existen en el IDML. Su contenido se ha movido automáticamente al bloque <span className="underline decoration-white/50 underline-offset-2">SOBRANTES</span>.
              </p>
            </div>
            <button onClick={() => setShowOrphanAlert(false)} className="hover:bg-white/10 p-1.5 rounded-lg transition-colors">
              <XCircle size={18} />
            </button>
          </div>
        </div>
      )}

      {/* Modal de Configuración IA */}
      {showAiSettings && (
        <div className="fixed inset-0 bg-black/40 backdrop-blur-sm z-[100] flex items-center justify-center p-6 animate-in fade-in">
          <div className="bg-white rounded-3xl w-full max-w-lg shadow-2xl border border-gray-100 overflow-hidden scale-in">
            <div className="bg-indigo-600 p-6 text-white flex justify-between items-center">
              <div className="flex items-center gap-3">
                <Settings2 size={24} />
                <div>
                  <h2 className="text-lg font-black uppercase tracking-widest leading-none">Reglas Globales</h2>
                  <p className="text-[10px] opacity-70 mt-1 uppercase font-bold">Configura cómo trabaja el Asistente IA</p>
                </div>
              </div>
              <button onClick={() => setShowAiSettings(false)} className="hover:bg-white/20 p-2 rounded-full transition-colors">
                <XCircle size={20} />
              </button>
            </div>
            <div className="p-8 space-y-6">
              <div>
                <label className="block text-[10px] font-black text-indigo-700 uppercase tracking-widest mb-2">Tono de Voz</label>
                <input type="text" className="w-full px-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:border-indigo-500 outline-none text-sm font-medium" value={aiConfig.tone} onChange={(e) => setAiConfig(prev => ({ ...prev, tone: e.target.value }))} />
              </div>
              <div>
                <label className="block text-[10px] font-black text-indigo-700 uppercase tracking-widest mb-2">Glosario y Reglas</label>
                <textarea className="w-full px-4 py-3 bg-gray-50 border border-gray-200 rounded-xl focus:border-indigo-500 outline-none text-sm h-32 resize-none" value={aiConfig.glossary} onChange={(e) => setAiConfig(prev => ({ ...prev, glossary: e.target.value }))} />
              </div>
              <label className="flex items-start gap-3 cursor-pointer select-none" data-testid="avoid-runts">
                <input type="checkbox" className="mt-1 w-4 h-4 accent-indigo-600" checked={avoidRunts} onChange={(e) => { setAvoidRunts(e.target.checked); setAvoidRuntsState(e.target.checked); }} />
                <span>
                  <span className="block text-[10px] font-black text-indigo-700 uppercase tracking-widest">Evitar líneas cortas al final de párrafo</span>
                  <span className="block text-xs text-gray-500 mt-0.5">Une las dos últimas palabras de los párrafos de cuerpo con un espacio de no separación para que la última línea no quede con una sola palabra corta. No cambia el conteo.</span>
                </span>
              </label>
              <button onClick={() => setShowAiSettings(false)} className="w-full py-4 bg-indigo-600 text-white rounded-2xl font-black text-xs uppercase tracking-widest shadow-xl hover:bg-indigo-700 transition-all">Guardar Configuración</button>
            </div>
          </div>
        </div>
      )}

      {/* Sidebar - Se oculta en full screen */}
      {!isFullScreen && (
        <div className="w-80 bg-white rounded-xl border border-gray-200 shadow-sm flex flex-col overflow-hidden shrink-0 animate-in slide-in-from-left duration-300">
          <div className="bg-gray-50 border-b">
            <div className="flex p-1">
              <button onClick={() => setSidebarTab('text')} className={`flex-1 py-2 text-[10px] font-black uppercase tracking-wider rounded-lg transition-all flex items-center justify-center gap-2 ${sidebarTab === 'text' ? 'bg-white shadow-sm text-indigo-700' : 'text-gray-400 hover:text-gray-600'}`}>
                <Type size={14} /> Textos
              </button>
              <button onClick={() => setSidebarTab('images')} className={`flex-1 py-2 text-[10px] font-black uppercase tracking-wider rounded-lg transition-all flex items-center justify-center gap-2 ${sidebarTab === 'images' ? 'bg-white shadow-sm text-indigo-700' : 'text-gray-400 hover:text-gray-600'}`}>
                <ImageIcon size={14} /> Imágenes
              </button>
            </div>
            <div className="px-3 pb-3 pt-2 space-y-2">
              <div className="relative">
                <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                <input type="text" placeholder="Filtrar..." className="w-full pl-9 pr-4 py-1.5 bg-white border border-gray-200 rounded-lg text-xs outline-none focus:border-indigo-500 transition-colors" value={searchTerm} onChange={(e) => setSearchTerm(e.target.value)} />
              </div>
              {sidebarTab === 'text' && (
                <button onClick={() => setShowUntagged(!showUntagged)} className={`w-full flex items-center justify-between px-3 py-1.5 rounded-lg border text-[10px] font-bold transition-all ${showUntagged ? 'bg-indigo-50 border-indigo-200 text-indigo-700' : 'bg-white border-gray-200 text-gray-500 hover:bg-gray-50'}`}>
                  <div className="flex items-center gap-2">{showUntagged ? <Eye size={12} /> : <EyeOff size={12} />} {showUntagged ? "MOSTRANDO SIN ETIQUETA" : "OCULTANDO SIN ETIQUETA"}</div>
                  <div className={`w-6 h-3 rounded-full relative transition-colors ${showUntagged ? 'bg-indigo-600' : 'bg-gray-200'}`}><div className={`absolute top-0.5 w-2 h-2 rounded-full bg-white transition-all ${showUntagged ? 'right-0.5' : 'left-0.5'}`} /></div>
                </button>
              )}
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-2 space-y-1.5 bg-gray-50/50">
            <input type="file" ref={imageInputRef} onChange={handleImageFileChange} className="hidden" accept="image/*,.pdf" />
            {sidebarTab === 'text' ? (
              <>
                {filteredStories.map(story => {
                  const currentCharCount = countChars(story.content);
                  const originalCharCount = getLimit(story);
                  const normalizedStoryLabel = normalizeTag(story.scriptLabel);
                  const isMissingFromBatch = batchLog && story.scriptLabel && !lastBatchLabels.has(normalizedStoryLabel) && normalizedStoryLabel !== "SOBRANTES" && !folioLabels.has(normalizedStoryLabel);
                  const statusColor = currentCharCount > originalCharCount ? 'text-red-600' : currentCharCount < originalCharCount ? 'text-amber-600' : 'text-green-600';

                  return (
                    <button
                      key={story.id}
                      onClick={() => { setSelectedStoryId(story.id); setEditedContent(story.content); setActiveTab('editor'); }}
                      className={`w-full text-left p-3 rounded-xl border transition-all relative group
                          ${selectedStoryId === story.id && activeTab === 'editor'
                          ? 'bg-white border-indigo-400 ring-2 ring-indigo-50 shadow-md translate-x-1'
                          : isMissingFromBatch
                            ? 'bg-red-50 border-red-300 shadow-sm'
                            : 'bg-white border-gray-100 hover:border-indigo-200 shadow-sm'
                        }`}
                    >
                      <div className="flex justify-between items-start mb-1">
                        <div className="flex-1 min-w-0">
                          <span className={`inline-block text-[9px] font-black uppercase tracking-widest px-2 py-0.5 rounded-md border 
                                ${isMissingFromBatch
                              ? 'bg-red-600 text-white border-red-700'
                              : story.scriptLabel
                                ? 'bg-indigo-600 text-white border-indigo-600 shadow-sm'
                                : 'bg-gray-100 text-gray-400 border-gray-200'
                            }`}>
                            {story.scriptLabel || "SIN ETIQUETA"}
                          </span>
                          <div className={`mt-1 flex items-center gap-2 text-[8px] font-bold ${statusColor}`}>
                            <span>{currentCharCount} / {originalCharCount} caracteres</span>
                            {currentCharCount > originalCharCount && <AlertTriangle size={10} className="animate-pulse" />}
                          </div>
                          {isMissingFromBatch && (
                            <div className="mt-1 flex items-center gap-1 text-[7px] text-red-700 font-black uppercase tracking-wider bg-red-200/40 px-1.5 py-0.5 rounded inline-flex animate-pulse">
                              <FileX2 size={8} /> SIN CONTENIDO EN CARGA RÁPIDA
                            </div>
                          )}
                        </div>
                        {modifiedStories.has(story.id) && <CheckCircle size={12} className="text-green-600 shrink-0" />}
                        {isMissingFromBatch && !modifiedStories.has(story.id) && <AlertCircle size={12} className="text-red-600 shrink-0" />}
                      </div>
                    </button>
                  );
                })}

                {invalidTags.length > 0 && (
                  <div className="mt-4 pt-4 border-t border-gray-200 border-dashed">
                    <div className="px-2 mb-2 flex items-center gap-2 text-[10px] font-black text-orange-600 uppercase tracking-widest">
                      <Ghost size={14} className="animate-bounce" /> ETIQUETAS NO ENCONTRADAS EN IDML
                    </div>
                    {invalidTags.map(tag => (
                      <div key={tag} className="p-3 bg-orange-50 border-2 border-orange-200 border-dashed rounded-xl mb-1.5 transition-all hover:scale-[1.02]">
                        <span className="inline-block text-[10px] font-black uppercase tracking-widest px-2 py-0.5 rounded-md bg-orange-600 text-white border-orange-600 shadow-lg">{tag}</span>
                        <p className="text-[9px] text-orange-700 font-black mt-2 uppercase italic leading-tight">ESTA ETIQUETA ESTÁ EN TU TEXTO PERO NO EN EL IDML.</p>
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <div className="space-y-4">
                {/* Área de drag & drop */}
                <div
                  onDrop={handleImageDrop}
                  onDragOver={handleImageDragOver}
                  onDragLeave={handleImageDragLeave}
                  onClick={() => imagesInputRef.current?.click()}
                  className={`border-2 border-dashed rounded-xl p-6 text-center cursor-pointer transition-all ${isDragging
                    ? 'border-indigo-600 bg-indigo-50'
                    : 'border-gray-300 hover:border-indigo-400 hover:bg-gray-50'
                    }`}
                >
                  <input
                    ref={imagesInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    onChange={handleImageSelect}
                    className="hidden"
                  />
                  <ImageIcon size={32} className={`mx-auto mb-2 ${isDragging ? 'text-indigo-600' : 'text-gray-400'}`} />
                  <p className="text-xs font-semibold text-gray-700 mb-1">
                    Arrastra imágenes aquí o haz clic para seleccionar
                  </p>
                  <p className="text-[10px] text-gray-500">
                    Puedes seleccionar múltiples imágenes
                  </p>
                </div>

                {/* Lista de imágenes cargadas */}
                {uploadedImages.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-[10px] font-black text-indigo-700 uppercase tracking-widest px-2">
                      Imágenes cargadas ({uploadedImages.length})
                    </div>
                    {uploadedImages.map((img, index) => {
                      const extension = getFileExtension(img.file.name);
                      const isDragged = draggedImageId === img.id;
                      const isDragOver = dragOverIndex === index;
                      return (
                        <div
                          key={img.id}
                          draggable
                          onDragStart={(e) => {
                            setDraggedImageId(img.id);
                            e.dataTransfer.effectAllowed = 'move';
                          }}
                          onDragOver={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            e.dataTransfer.dropEffect = 'move';
                            setDragOverIndex(index);
                          }}
                          onDragLeave={(e) => {
                            e.preventDefault();
                            // Solo limpiar si realmente salimos del elemento (no solo de un hijo)
                            if (e.currentTarget === e.target) {
                              setDragOverIndex(null);
                            }
                          }}
                          onDrop={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            if (draggedImageId && draggedImageId !== img.id) {
                              handleImageReorder(draggedImageId, index);
                            }
                            setDraggedImageId(null);
                            setDragOverIndex(null);
                          }}
                          onDragEnd={() => {
                            setDraggedImageId(null);
                            setDragOverIndex(null);
                          }}
                          className={`bg-white border rounded-lg p-3 flex items-start gap-3 transition-all cursor-move ${isDragged ? 'opacity-50 border-indigo-400' :
                            isDragOver ? 'border-indigo-500 border-2 shadow-md' :
                              'border-gray-200 hover:border-gray-300'
                            }`}
                        >
                          {/* Handle de arrastre */}
                          <div className="flex items-center justify-center text-gray-400 hover:text-gray-600 shrink-0 cursor-grab active:cursor-grabbing">
                            <GripVertical size={16} />
                          </div>

                          {/* Preview */}
                          {img.preview && (
                            <img
                              src={img.preview}
                              alt={img.customName}
                              className="w-16 h-16 object-cover rounded border border-gray-200 shrink-0"
                            />
                          )}

                          {/* Nombre editable */}
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 mb-1">
                              <input
                                type="text"
                                value={img.customName}
                                onChange={(e) => handleImageNameChange(img.id, e.target.value)}
                                className="flex-1 px-2 py-1 text-xs border border-gray-300 rounded focus:ring-2 focus:ring-indigo-500 focus:border-transparent"
                                placeholder="Nombre de la imagen"
                                onDragStart={(e) => e.stopPropagation()}
                              />
                              <span className="text-xs text-gray-500 font-medium shrink-0">
                                {extension}
                              </span>
                            </div>
                            <div className="text-[9px] text-gray-500">
                              {(img.file.size / 1024).toFixed(1)} KB
                            </div>
                          </div>

                          {/* Botón eliminar */}
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              removeImage(img.id);
                            }}
                            className="p-1 hover:bg-red-50 rounded transition-colors shrink-0"
                            title="Eliminar imagen"
                            onDragStart={(e) => e.stopPropagation()}
                          >
                            <XCircle size={16} className="text-red-500" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Area Central con Editor Resaltado Optimizado */}
      <div className={`flex-1 bg-white border border-gray-200 shadow-sm flex flex-col overflow-hidden transition-all duration-300
        ${isFullScreen ? 'fixed inset-0 z-[70] h-screen w-screen rounded-none' : 'rounded-xl'}
      `}>
        {/* Toolbar superior */}
        <div className="flex border-b border-gray-200 bg-gray-50/50 shrink-0">
          {!isFullScreen ? (
            <>
              <button onClick={() => setActiveTab('batch')} className={`flex-1 py-4 flex items-center justify-center gap-2 font-black text-xs uppercase tracking-widest transition-all border-b-2 ${activeTab === 'batch' ? 'bg-white border-indigo-600 text-indigo-700' : 'text-gray-400 border-transparent hover:text-gray-600'}`}><ClipboardList size={16} /> Carga Rápida (##)</button>
              <button onClick={() => setActiveTab('editor')} className={`flex-1 py-4 flex items-center justify-center gap-2 font-black text-xs uppercase tracking-widest transition-all border-b-2 ${activeTab === 'editor' ? 'bg-white border-indigo-600 text-indigo-700' : 'text-gray-400 border-transparent hover:text-gray-600'}`}><Edit3 size={16} /> Editor Individual</button>
              <button onClick={() => setActiveTab('template')} className={`flex-1 py-4 flex items-center justify-center gap-2 font-black text-xs uppercase tracking-widest transition-all border-b-2 ${activeTab === 'template' ? 'bg-white border-indigo-600 text-indigo-700' : 'text-gray-400 border-transparent hover:text-gray-600'}`}><Eye size={16} /> Plantilla</button>
              <button onClick={() => setShowAiSettings(true)} className="px-6 border-l border-gray-200 hover:bg-white transition-all text-indigo-600 flex items-center gap-2 text-[10px] font-black uppercase tracking-widest"><Settings2 size={16} /> Reglas IA</button>
            </>
          ) : (
            <div className="flex-1 flex items-center justify-between px-8 py-4">
              <div className="flex items-center gap-4">
                <div className="bg-indigo-600 text-white p-2 rounded-xl shadow-lg"><Zap size={18} /></div>
                <div>
                  <h2 className="text-xs font-black uppercase tracking-widest text-indigo-900">Modo Zen: Edición Masiva</h2>
                  <p className="text-[10px] font-bold text-indigo-600 uppercase opacity-70">Enfócate solo en el contenido</p>
                </div>
              </div>
              <div className="flex items-center gap-3">
                <button onClick={handleBatchInject} disabled={isProcessing || !batchText.trim()} className="bg-indigo-600 text-white px-6 py-2.5 rounded-xl font-black text-[10px] tracking-widest hover:bg-indigo-700 shadow-lg flex items-center gap-2 uppercase transition-all">
                  {isProcessing ? <Loader2 className="animate-spin" size={14} /> : <CheckCircle size={14} />} Inyectar y Salir
                </button>
                <button onClick={() => setIsFullScreen(false)} className="bg-white text-gray-700 px-6 py-2.5 rounded-xl font-black text-[10px] tracking-widest border border-gray-200 hover:bg-gray-50 shadow-sm flex items-center gap-2 uppercase transition-all">
                  <Minimize2 size={14} /> Salir del Modo Zen
                </button>
              </div>
            </div>
          )}
        </div>

        {activeTab === 'batch' ? (
          <div className="flex-1 flex flex-col bg-white overflow-hidden p-0 relative">
            {!isFullScreen && (
              <div className="bg-indigo-50/50 border-b border-indigo-100 px-6 py-3 flex items-center justify-between shrink-0">
                <div className="flex items-center gap-2">
                  {/* storiesWithOverflow.length > 0 && (
                    <button
                      onClick={handleAutoTrimAll}
                      disabled={isProcessing}
                      className="flex items-center gap-2 px-4 py-2 bg-red-100 text-red-700 rounded-lg font-medium text-xs hover:bg-red-200 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <Scissors size={14} /> Recortar {storiesWithOverflow.length} desbordamientos
                    </button>
                  ) */}
                  <button
                    onClick={() => setIsFullScreen(true)}
                    className="flex items-center gap-2 px-4 py-2 bg-gray-100 text-gray-700 rounded-lg font-medium text-xs hover:bg-gray-200 transition-colors"
                  >
                    <Maximize2 size={14} /> Pantalla Completa
                  </button>
                  <button
                    onClick={() => {
                      if (window.confirm("¿Seguro que quieres borrar todo el texto de Carga Rápida?")) {
                        setBatchText("");
                      }
                    }}
                    className="flex items-center gap-2 px-4 py-2 bg-gray-100 text-gray-500 rounded-lg font-medium text-xs hover:bg-red-50 hover:text-red-600 transition-colors"
                    title="Reiniciar todo el texto"
                  >
                    <RefreshCw size={14} /> Reiniciar Texto
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  {onResetTemplate && (
                    <button
                      onClick={onResetTemplate}
                      className="flex items-center gap-2 px-4 py-2 bg-gray-100 text-gray-700 rounded-lg font-medium text-xs hover:bg-gray-200 transition-colors"
                      title="Volver a seleccionar plantilla"
                    >
                      <ArrowLeft size={14} /> Cambiar Plantilla
                    </button>
                  )}
                  <button
                    onClick={() => { setPreviewMode('view'); setIsPreviewModalOpen(true); }}
                    disabled={isProcessing}
                    className="flex items-center gap-2 px-4 py-2 bg-white text-indigo-600 rounded-lg font-semibold text-xs border border-indigo-200 hover:bg-indigo-50 transition-colors disabled:opacity-50"
                  >
                    <Eye size={14} /> Ver preview del resultado
                  </button>
                  <button
                    onClick={() => { setPreviewMode('write'); setIsPreviewModalOpen(true); }}
                    disabled={isProcessing}
                    className="flex items-center gap-2 px-4 py-2 bg-white text-indigo-600 rounded-lg font-semibold text-xs border border-indigo-200 hover:bg-indigo-50 transition-colors disabled:opacity-50"
                    title="Escribir directamente en los marcos de la página"
                  >
                    <PenLine size={14} /> Escribir en la página
                  </button>
                  <button
                    onClick={() => setShowFolioModal(true)}
                    className="flex items-center gap-2 px-4 py-2 bg-white text-slate-700 rounded-lg font-semibold text-xs border border-slate-200 hover:bg-slate-50 transition-colors"
                    title="Fecha, sección y número de página del folio"
                  >
                    Folio{folioFormToValues(folio) ? ' ✓' : ''}
                  </button>
                  <button
                    onClick={handleBatchInject}
                    disabled={isProcessing || !batchText.trim()}
                    className="flex items-center gap-2 px-4 py-2 bg-blue-100 text-blue-700 rounded-lg font-medium text-xs hover:bg-blue-200 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {isProcessing ? <Loader2 className="animate-spin" size={14} /> : <Wand2 size={14} />} Validar Documento
                  </button>
                  {storageManager.activeProvider.isAuthenticated() && (
                    <button
                      onClick={async () => {
                        if (!(await confirmEmptyFrames())) return;
                        // con la página abierta desde una carpeta se sube directo a ella (sin pedir destino), con sufijo _final
                        if (pageContext) await runDriveExport(pageContext.folderId, pageContext.folderPath, folio, pageContext.names);
                        else setShowDestinationSelector(true);
                      }}
                      disabled={isUploading}
                      className="flex items-center gap-2 px-4 py-2 bg-purple-100 text-purple-700 rounded-lg font-medium text-xs hover:bg-purple-200 transition-colors disabled:opacity-50 disabled:cursor-not-allowed relative"
                    >
                      {storageManager.activeProvider.id === 'nextcloud' ? (
                        <>
                          {isUploading ? <Loader2 className="animate-spin" size={14} /> : <Cloud size={14} />} Enviar a Nextcloud
                        </>
                      ) : (
                        <>
                          {isUploading ? <Loader2 className="animate-spin" size={14} /> : <Upload size={14} />} {pageContext ? 'Enviar a diagramación' : 'Enviar a Drive'}
                        </>
                      )}
                      {uploadedImages.length > 0 && (
                        <span className="absolute -top-1 -right-1 bg-green-500 text-white text-[10px] font-medium rounded-full w-4 h-4 flex items-center justify-center">
                          {uploadedImages.length}
                        </span>
                      )}
                    </button>
                  )}
                  <button
                    onClick={() => setShowLogs(true)}
                    className="flex items-center gap-2 px-4 py-2 bg-amber-50 text-amber-700 rounded-lg font-medium text-xs hover:bg-amber-100 border border-amber-200 transition-colors"
                    title="Ver historial de operaciones"
                  >
                    <ClipboardList size={14} /> Historial
                  </button>
                  <button
                    onClick={async () => {
                      try {
                        if (!(await confirmEmptyFrames())) return;
                        setIsProcessing(true);

                        // Contenido = solo lo que hay en Monaco (marcos sin bloque salen en blanco)
                        const storiesToUse = previewStories;

                        // Sincronizar imágenes del sidebar al motor IDML
                        if (uploadedImages.length > 0) {
                          const imageUpdates = uploadedImages.map(img => ({
                            tag: img.customName,
                            file: img.file
                          }));
                          await idmlEngine.bulkUpdateImages(imageUpdates);
                        }

                        // Configurar relinkeo automático relativo
                        const destFolderName = lastDestinationFolderPath?.split('/').pop() || undefined;
                        idmlEngine.setAutomaticRelink(useRelativeLinks, destFolderName);

                        // Generar blob con stories que tienen el contenido inyectado
                        const blob = await idmlEngine.generateBlob(storiesToUse);
                        const originalFileName = stories[0]?.name?.split('/').pop() || 'document.idml';
                        const baseFileName = originalFileName.replace(/\.xml$/i, '.idml');
                        const finalFileName = buildIdmlFileName({ folderPath: lastDestinationFolderPath, baseFileName });

                        // Descargar el archivo
                        const url = URL.createObjectURL(blob);
                        const link = document.createElement("a");
                        link.href = url;
                        link.download = finalFileName;
                        link.style.display = "none";
                        document.body.appendChild(link);
                        link.click();

                        // Limpiar después de un breve delay
                        setTimeout(() => {
                          if (link.parentNode) {
                            link.parentNode.removeChild(link);
                          }
                          URL.revokeObjectURL(url);
                        }, 100);
                      } catch (error: any) {
                        console.error('Error al exportar IDML:', error);
                        alert(`Error al exportar IDML: ${error.message || 'Error desconocido'}`);
                      } finally {
                        setIsProcessing(false);
                      }
                    }}
                    disabled={isProcessing}
                    className="flex items-center gap-2 px-4 py-2 bg-slate-100 text-slate-700 rounded-lg font-medium text-xs hover:bg-slate-200 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {isProcessing ? <Loader2 className="animate-spin" size={14} /> : <Download size={14} />} Exportar IDML
                  </button>
                </div>
              </div>
            )}

            {/* Configuración de Relinkeo Automático */}
            {!isFullScreen && (
              <div className="bg-white border-b border-gray-200 px-6 py-3 flex flex-col gap-2 shrink-0">
                <div className="flex items-center gap-2 text-[10px] font-black text-indigo-700 uppercase tracking-widest">
                  <ArrowRightLeft size={14} /> Gestión de Enlaces (Automático)
                </div>
                <div className="flex items-center gap-3">
                  <label className="flex items-center gap-2 cursor-pointer group">
                    <div className="relative">
                      <input
                        type="checkbox"
                        className="sr-only peer"
                        checked={useRelativeLinks}
                        onChange={(e) => setUseRelativeLinks(e.target.checked)}
                      />
                      <div className="w-8 h-4 bg-gray-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-3 after:w-3 after:transition-all peer-checked:bg-indigo-600"></div>
                    </div>
                    <span className="text-xs font-bold text-gray-700 select-none group-hover:text-indigo-600 transition-colors">
                      Parchado automático de rutas relativas
                    </span>
                  </label>
                  <span className="text-[10px] text-gray-400 font-medium italic">
                    (Recomendado: asegura que InDesign encuentre las fotos en la carpeta final)
                  </span>
                </div>
              </div>
            )}

            <div className="flex-1 flex flex-col relative overflow-hidden bg-white">
              {(() => {
                const dups = duplicateBatchLabels(batchText);
                return dups.length > 0 ? (
                  <div className="px-3 py-1.5 text-xs bg-amber-50 border-b border-amber-200 text-amber-900" data-testid="dup-labels">
                    Etiqueta repetida: {dups.map(d => `##${d}`).join(', ')}. Solo vale el primer bloque de cada una.
                  </div>
                ) : null;
              })()}
              {/* Editor Monaco - implementación con resaltado y autocompletado */}
              <MonacoEditor
                value={batchText}
                onChange={setBatchText}
                stories={stories}
                forcedBreakLabels={forcedBreaks}
                folioLabels={folioLabels}
                availableTags={availableTags}
                imageTags={imageTags}
                placeholder="Escribe aquí usando ##ETIQUETA para cada sección..."
                isFullScreen={isFullScreen}
                className="flex-1"
                overset={batchOverset}
                inlineCharCounts={{
                  counts: batchCharCounts,
                  limits: batchLimits,
                }}
              />
            </div>
          </div>
        ) : activeTab === 'template' ? (
          <div className="flex-1 flex flex-col bg-white overflow-hidden relative">
            <div className="bg-indigo-50/50 border-b border-indigo-100 px-6 py-3 flex items-center justify-between shrink-0 gap-4">
              <p className="text-[11px] font-bold text-indigo-700">
                {verifiedAnalysis && verifiedAnalysis.text === batchText
                  ? 'Verificado con tu texto: desborde y llenado exactos del render.'
                  : batchText.trim()
                    ? 'Conteos en vivo de tu texto frente a la capacidad real de cada frame.'
                    : 'Plantilla original: caracteres y palabras del relleno frente a la capacidad.'}
              </p>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => runTemplateAnalysis()}
                  disabled={templateLoading}
                  className="px-3 py-2 border border-gray-200 bg-white text-gray-600 rounded-xl font-black text-[10px] tracking-widest uppercase hover:bg-gray-50 disabled:opacity-50 flex items-center gap-2"
                >
                  <RefreshCw size={12} className={templateLoading ? 'animate-spin' : ''} /> Reanalizar
                </button>
                <button
                  onClick={handleVerifyWithText}
                  disabled={verifyLoading || templateLoading || !batchText.trim()}
                  className="bg-indigo-600 text-white px-4 py-2 rounded-xl font-black text-[10px] tracking-widest uppercase hover:bg-indigo-700 shadow-md disabled:opacity-50 flex items-center gap-2"
                >
                  {verifyLoading ? <Loader2 className="animate-spin" size={12} /> : <CheckCircle size={12} />} Verificar con mi texto
                </button>
              </div>
            </div>
            {templateError && (
              <div className="px-6 py-2 bg-red-50 border-b border-red-100 text-xs font-bold text-red-700 flex items-center gap-2 shrink-0">
                <AlertCircle size={14} /> {templateError}. Se usan los conteos originales de la plantilla.
              </div>
            )}
            {templateLoading && !templateAnalysis ? (
              <div className="flex-1 flex flex-col items-center justify-center text-gray-400">
                <Loader2 className="animate-spin text-indigo-600 mb-3" size={36} />
                <p className="font-bold uppercase tracking-widest text-xs">Renderizando plantilla...</p>
              </div>
            ) : (verifiedAnalysis && verifiedAnalysis.text === batchText) || templateAnalysis ? (
              <PageCanvas
                className="flex-1"
                analysis={(verifiedAnalysis && verifiedAnalysis.text === batchText) ? verifiedAnalysis.result : templateAnalysis!}
                currentCounts={(verifiedAnalysis && verifiedAnalysis.text === batchText) ? undefined : templateLiveCounts}
                showMarks={templateMarks}
                onToggleMarks={setTemplateMarks}
              />
            ) : (
              <div className="flex-1 flex items-center justify-center text-gray-400 p-12 text-center font-bold uppercase tracking-widest text-xs">
                {templateError ? 'Vista de plantilla no disponible' : 'Sin vista de plantilla'}
              </div>
            )}
          </div>
        ) : (
          selectedStory ? (
            <>
              <div className="p-4 border-b bg-white flex justify-between items-center shrink-0 shadow-sm z-10">
                <div className="flex items-center gap-3"><div className="bg-indigo-600 p-2.5 rounded-xl text-white shadow-lg"><Tag size={18} /></div><div><h3 className="text-base font-bold text-gray-900">{selectedStory.scriptLabel || "Elemento"}</h3><div className="flex items-center gap-1.5 text-[10px] text-green-600 font-black uppercase mt-1"><RefreshCw size={10} className="animate-spin-slow" /> Sincronizado</div></div></div>
                <div className="flex items-center gap-4">
                  <WordCountIndicator
                    current={countChars(editedContent)}
                    original={getLimit(selectedStory)}
                    showPercentage={true}
                  />
                </div>
              </div>
              <textarea className="flex-1 p-12 text-xl text-gray-800 leading-relaxed outline-none resize-none font-serif bg-white placeholder:text-gray-300 placeholder:italic" value={toDisplayText(editedContent)} onChange={handleEditorChange} onKeyDown={handleEditorKeyDown}
                placeholder={placeholders[normalizeTag(selectedStory.scriptLabel)] ? `${placeholders[normalizeTag(selectedStory.scriptLabel)]}` : undefined} disabled={!isEditableLabel(selectedStory.scriptLabel)} title="Mayús+Intro: salto de línea dentro del párrafo (↵)" />
              <div className="p-4 bg-indigo-50 border-t border-indigo-100 shrink-0"><div className="max-w-4xl mx-auto flex gap-3">
                <input type="text" value={aiPrompt} onChange={(e) => setAiPrompt(e.target.value)} placeholder="Instrucciones IA..." className="flex-1 px-4 py-2.5 rounded-xl border-2 border-indigo-100 focus:border-indigo-500 outline-none text-xs bg-white shadow-inner font-medium" />
                <button onClick={handleAiRewrite} disabled={isProcessing} className="bg-indigo-600 text-white px-6 py-2.5 rounded-xl font-black text-xs flex items-center gap-2 hover:bg-indigo-700 shadow-md">{isProcessing ? <Loader2 className="animate-spin" size={16} /> : <Sparkles size={16} />} Asistente IA</button>
              </div></div>
            </>
          ) : (
            <div className="flex-1 flex items-center justify-center text-gray-400 p-12 text-center bg-gray-50/30 font-bold uppercase tracking-widest">Selecciona una historia del sidebar</div>
          )
        )}
      </div>

      {showFolioModal && (
        <div className="fixed inset-0 bg-black/40 backdrop-blur-sm z-[100] flex items-center justify-center p-6">
          <div className="w-full max-w-2xl bg-white rounded-xl shadow-lg p-6">
            <FolioFields value={folio} onChange={setFolio} template={templateFolio} />
            <p className="mt-2 text-[11px] text-gray-500">Se aplica al preview, a la descarga y a la subida. Al elegir carpetas de destino se prellena desde sus nombres.</p>
            <div className="flex justify-end gap-2 mt-4">
              <button onClick={() => setFolio(emptyFolioForm)} className="px-4 py-2 text-xs border border-gray-300 rounded-lg hover:bg-gray-50">Usar la de la plantilla</button>
              <button onClick={() => setShowFolioModal(false)} className="px-4 py-2 text-xs bg-indigo-600 text-white rounded-lg hover:bg-indigo-700">Listo</button>
            </div>
          </div>
        </div>
      )}

      {/* Aviso: notas con el ajuste desactualizado antes de exportar */}
      {staleExport && (
        <div className="fixed inset-0 bg-black/40 backdrop-blur-sm z-[110] flex items-center justify-center p-6" data-testid="stale-export-dialog" role="dialog" aria-modal="true">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-3">
            <h3 className="text-base font-black text-gray-900">Hay notas con el ajuste desactualizado</h3>
            <ul className="text-sm text-gray-800 list-disc pl-5 space-y-0.5" data-testid="stale-export-list">
              {staleExport.labels.map(l => <li key={l}>{describeStaleNote(l)}</li>)}
            </ul>
            <p className="text-xs text-gray-600">Editaste el texto después de pulsar Ajustar. Puedes ajustarlas ahora (tipografía, sin IA) o exportar con el ajuste anterior como aproximación, igual que lo ves en el editor.</p>
            <div className="flex flex-wrap justify-end gap-2 pt-1">
              <button onClick={() => staleExport.resolve('cancel')} data-testid="stale-export-cancel" className="px-4 py-2 text-xs border border-gray-300 rounded-lg hover:bg-gray-50">Cancelar</button>
              <button onClick={() => staleExport.resolve('asis')} data-testid="stale-export-asis" className="px-4 py-2 text-xs border border-indigo-300 text-indigo-700 rounded-lg hover:bg-indigo-50">Exportar así</button>
              <button onClick={() => staleExport.resolve('fit')} data-testid="stale-export-fit" className="px-4 py-2 text-xs bg-indigo-600 text-white rounded-lg hover:bg-indigo-700">Ajustar ahora y exportar</button>
            </div>
          </div>
        </div>
      )}

      {/* Modal de selección de destino */}
      {showDestinationSelector && (
        <div className="fixed inset-0 bg-black/40 backdrop-blur-sm z-[100] flex items-center justify-center p-6">
          <div className="w-full max-w-4xl">
            <DestinationFolderSelector
              destinationRootFolderId={(storageManager.activeProvider.id === 'nextcloud'
                ? (getAppConfig().nextcloud?.destinationRootPath || getAppConfig().nextcloud?.destinationRootFolderId)
                : getAppConfig().google?.destinationRootFolderId) || ''}
              templateFolio={templateFolio}
              onSelect={(folderId, folderPath, folioForm) => runDriveExport(folderId, folderPath, folioForm)}
              onCancel={() => setShowDestinationSelector(false)}
            />
          </div>
        </div>
      )}

      {/* Modal unificado de progreso de subida */}
      {uploadProgress.isVisible && (
        <div className="fixed inset-0 z-[120] bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-2xl max-w-2xl w-full max-h-[90vh] overflow-hidden flex flex-col">
            {/* Header */}
            <div className={`px-6 py-4 flex items-center justify-between ${uploadProgress.status === 'uploading' ? 'bg-indigo-600' :
              uploadProgress.status === 'success' ? 'bg-green-600' :
                'bg-red-600'
              } text-white`}>
              <div className="flex items-center gap-3">
                {uploadProgress.status === 'uploading' && <Loader2 className="animate-spin" size={24} />}
                {uploadProgress.status === 'success' && <CheckCircle size={24} />}
                {uploadProgress.status === 'error' && <AlertCircle size={24} />}
                <h2 className="text-xl font-bold">
                  {uploadProgress.status === 'uploading' && `Subiendo a ${storageManager.activeProvider.name}...`}
                  {uploadProgress.status === 'success' && 'Subida completada'}
                  {uploadProgress.status === 'error' && 'Error en la subida'}
                </h2>
              </div>
              <button
                onClick={() => setUploadProgress(prev => ({ ...prev, isVisible: false }))}
                className="p-2 hover:bg-white/20 rounded-lg transition-colors"
                disabled={uploadProgress.status === 'uploading'}
              >
                <X size={20} />
              </button>
            </div>

            {/* Contenido */}
            <div className="flex-1 overflow-y-auto p-6 space-y-6">
              {/* Información de carpeta destino */}
              {uploadProgress.folderPath && (
                <div className="bg-gray-50 rounded-lg p-4">
                  <div className="text-sm text-gray-600 mb-1">Carpeta de destino:</div>
                  <div className="font-medium text-gray-900">{uploadProgress.folderPath}</div>
                </div>
              )}

              {/* Progreso del archivo IDML */}
              {uploadProgress.idmlFile && (
                <div className="space-y-2">
                  <h3 className="font-semibold text-gray-900 flex items-center gap-2">
                    <Type size={18} className="text-indigo-600" />
                    Archivo IDML
                  </h3>
                  <div className={`border rounded-lg p-4 flex items-center justify-between ${uploadProgress.idmlFile.status === 'uploading' ? 'border-indigo-300 bg-indigo-50' :
                    uploadProgress.idmlFile.status === 'success' ? 'border-green-300 bg-green-50' :
                      'border-red-300 bg-red-50'
                    }`}>
                    <div className="flex-1">
                      <div className="font-medium text-gray-900">{uploadProgress.idmlFile.name}</div>
                      {uploadProgress.idmlFile.error && (
                        <div className="text-sm text-red-600 mt-1">{uploadProgress.idmlFile.error}</div>
                      )}
                    </div>
                    <div className="ml-4">
                      {uploadProgress.idmlFile.status === 'uploading' && (
                        <Loader2 className="animate-spin text-indigo-600" size={20} />
                      )}
                      {uploadProgress.idmlFile.status === 'success' && (
                        <CheckCircle className="text-green-600" size={20} />
                      )}
                      {uploadProgress.idmlFile.status === 'error' && (
                        <XCircle className="text-red-600" size={20} />
                      )}
                    </div>
                  </div>
                </div>
              )}

              {uploadProgress.phase && (
                <div className="text-sm text-indigo-700 flex items-center gap-2"><Loader2 className="animate-spin" size={16} />{uploadProgress.phase}</div>
              )}

              {/* Progreso del .designcraft (se sube siempre junto al IDML) */}
              {uploadProgress.designcraftFile && (
                <div className="space-y-2">
                  <h3 className="font-semibold text-gray-900 flex items-center gap-2">
                    <Type size={18} className="text-indigo-600" />
                    Archivo DesignCraft
                  </h3>
                  <div className={`border rounded-lg p-4 flex items-center justify-between ${uploadProgress.designcraftFile.status === 'uploading' ? 'border-indigo-300 bg-indigo-50' :
                    uploadProgress.designcraftFile.status === 'success' ? 'border-green-300 bg-green-50' :
                      'border-red-300 bg-red-50'
                    }`}>
                    <div className="flex-1">
                      <div className="font-medium text-gray-900">{uploadProgress.designcraftFile.name}</div>
                      {uploadProgress.designcraftFile.error && (
                        <div className="text-sm text-red-600 mt-1">{uploadProgress.designcraftFile.error}</div>
                      )}
                    </div>
                    <div className="ml-4">
                      {uploadProgress.designcraftFile.status === 'uploading' && <Loader2 className="animate-spin text-indigo-600" size={20} />}
                      {uploadProgress.designcraftFile.status === 'success' && <CheckCircle className="text-green-600" size={20} />}
                      {uploadProgress.designcraftFile.status === 'error' && <XCircle className="text-red-600" size={20} />}
                    </div>
                  </div>
                </div>
              )}

              {/* Avisos: reajustes automáticos y conversión */}
              {(uploadProgress.notes ?? []).length > 0 && (
                <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 space-y-1" data-testid="upload-notes">
                  {uploadProgress.notes!.map((n, i) => <div key={i} className="text-sm text-amber-900">{n}</div>)}
                </div>
              )}

              {/* Progreso de imágenes */}
              {uploadProgress.images.length > 0 && (
                <div className="space-y-2">
                  <h3 className="font-semibold text-gray-900 flex items-center gap-2">
                    <ImageIcon size={18} className="text-indigo-600" />
                    Imágenes ({uploadProgress.images.filter(img => img.status === 'success').length} / {uploadProgress.images.length})
                  </h3>
                  <div className="space-y-2 max-h-64 overflow-y-auto">
                    {uploadProgress.images.map((img, idx) => (
                      <div
                        key={idx}
                        className={`border rounded-lg p-3 flex items-center justify-between ${img.status === 'uploading' ? 'border-indigo-300 bg-indigo-50' :
                          img.status === 'success' ? 'border-green-300 bg-green-50' :
                            'border-red-300 bg-red-50'
                          }`}
                      >
                        <div className="flex-1 min-w-0">
                          <div className="font-medium text-gray-900 truncate">{img.name}</div>
                          {img.error && (
                            <div className="text-sm text-red-600 mt-1">{img.error}</div>
                          )}
                        </div>
                        <div className="ml-4 shrink-0">
                          {img.status === 'uploading' && (
                            <Loader2 className="animate-spin text-indigo-600" size={18} />
                          )}
                          {img.status === 'success' && (
                            <CheckCircle className="text-green-600" size={18} />
                          )}
                          {img.status === 'error' && (
                            <XCircle className="text-red-600" size={18} />
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Mensaje de error general */}
              {uploadProgress.status === 'error' && uploadProgress.error && (
                <div className="bg-red-50 border border-red-200 rounded-lg p-4">
                  <div className="text-sm font-medium text-red-900 mb-1">Error:</div>
                  <div className="text-sm text-red-700">{uploadProgress.error}</div>
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="px-6 py-4 bg-gray-50 border-t flex justify-end">
              <button
                onClick={() => setUploadProgress(prev => ({ ...prev, isVisible: false }))}
                disabled={uploadProgress.status === 'uploading'}
                className={`px-6 py-2 rounded-lg font-medium transition-colors ${uploadProgress.status === 'uploading'
                  ? 'bg-gray-300 text-gray-500 cursor-not-allowed'
                  : 'bg-indigo-600 text-white hover:bg-indigo-700'
                  }`}
              >
                {uploadProgress.status === 'uploading' ? 'Subiendo...' : 'Cerrar'}
              </button>
            </div>
          </div>
        </div>
      )}

      <style>{`
        @keyframes pulse-subtle { 0%, 100% { transform: scale(1); } 50% { transform: scale(1.02); } }
        .animate-pulse-subtle { animation: pulse-subtle 2s ease-in-out infinite; }
        .animate-spin-slow { animation: spin 3s linear infinite; }
        @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
        textarea::-webkit-scrollbar { width: 8px; }
        textarea::-webkit-scrollbar-track { background: transparent; }
        textarea::-webkit-scrollbar-thumb { background: #e5e7eb; border-radius: 4px; }
        .scale-in { animation: scaleIn 0.2s ease-out; }
        @keyframes scaleIn { from { transform: scale(0.95); opacity: 0; } to { transform: scale(1); opacity: 1; } }
      `}</style>
      {emptyPrompt && (
        <div className="fixed inset-0 bg-black/40 backdrop-blur-sm z-[130] flex items-center justify-center p-6" role="alertdialog" aria-label="Marcos vacíos" data-testid="empty-frames-dialog">
          <div className="w-full max-w-lg bg-white rounded-2xl shadow-2xl border border-gray-100 p-6">
            <div className="flex items-start gap-3">
              <div className="bg-amber-100 text-amber-700 p-2 rounded-xl"><AlertTriangle size={20} /></div>
              <div className="flex-1">
                <h3 className="text-sm font-black uppercase tracking-widest text-gray-900">Marcos vacíos</h3>
                <p className="mt-2 text-sm font-medium text-gray-700">{emptyFramesMessage(emptyPrompt.labels)}</p>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {emptyPrompt.labels.map(l => (
                    <button key={l} type="button" onClick={() => answerEmptyPrompt(false, l)}
                      title="Cancelar y abrir este marco en 'Escribir en la página'"
                      className="px-2 py-1 rounded-md text-[10px] font-black uppercase tracking-wider bg-gray-100 text-gray-700 border border-gray-300 hover:bg-indigo-50 hover:border-indigo-300 hover:text-indigo-700">
                      {l} · ir al marco
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <div className="flex justify-end gap-2 mt-6">
              <button type="button" onClick={() => answerEmptyPrompt(false)} className="px-4 py-2 text-xs font-bold border border-gray-300 rounded-lg hover:bg-gray-50">Cancelar</button>
              <button type="button" onClick={() => answerEmptyPrompt(true)} className="px-4 py-2 text-xs font-bold bg-indigo-600 text-white rounded-lg hover:bg-indigo-700">Exportar igualmente</button>
            </div>
          </div>
        </div>
      )}
      <PreviewModal
        isOpen={isPreviewModalOpen}
        onClose={() => setIsPreviewModalOpen(false)}
        stories={previewStories}
        spreads={spreads}
        imagesFolderId={imagesFolderId}
        uploadedImages={uploadedImages}
        initialMode={previewMode}
        onStoryTextsChange={handlePageTextsChange}
        placeholders={placeholders}
        forcedBreakLabels={forcedBreaks}
        focusRequest={focusRequest}
        collab={pageSync ?? undefined}
        onAssignImage={assignPhotoToLabel}
        onRemoveImage={unassignPhotoFromLabel}
        aiConfig={aiConfig}
        onRenderChange={r => { if (r) setLiveRender(r); }}
      />
      {showLogs && <LogViewer onClose={() => setShowLogs(false)} />}
    </div>
  );
};

export default StoryMapper;

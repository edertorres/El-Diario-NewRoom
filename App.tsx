
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { AppMode, IDMLStory, IDMLSpread, DriveConfig } from './types';
import StoryMapper from './components/StoryMapper';
import GoogleAuthButton from './components/GoogleAuthButton';
import TemplateGallery, { TemplateOrigin } from './components/TemplateGallery';
import EditionPicker from './components/EditionPicker';
import PageFolderBar from './components/PageFolderBar';
import { UserManual } from './components/UserManual';
import { NextcloudAuthModal } from './components/NextcloudAuthModal';
import { idmlEngine } from './services/idmlEngine';
import { convertDesigncraft, convertIdmlToDesigncraft } from './services/previewApi';
import { getAppConfig, getEditionsRoot, getExcludedSections } from './services/driveService';
import { parseBatchText } from './utils/tagUtils';
import { listFilesInFolder, downloadFile, uploadFile } from './services/driveApi';
import {
  PageContext, PageFolder, EditionFolder, pageDraftKey, pageFitsKey, pickTemplateFile, detectNewerTemplate, pageTemplateFileName,
  pageExportNames, folioFromPage, loadPageText, savePageText, diffLayouts, markFitsStale, type LayoutDiff,
} from './utils/editionFlow';
import { googleAuth } from './services/googleAuth';
import { nextcloudAuth } from './services/nextcloudAuth';
import { storageManager } from './services/storage/StorageManager';
import NextcloudAuthButton from './components/NextcloudAuthButton';
import { Layout, Upload, AlertTriangle, FileType, Cloud, BookOpen, Settings } from 'lucide-react';

const PAGE_CHECK_MS = 3 * 60 * 1000;
const App = () => {
  const [mode, setMode] = useState<AppMode>(AppMode.UPLOAD);
  const [stories, setStories] = useState<IDMLStory[]>([]);
  const [spreads, setSpreads] = useState<IDMLSpread[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isConverting, setIsConverting] = useState(false);
  const [convertWarnings, setConvertWarnings] = useState<string[]>([]);
  const [convertWarningsTitle, setConvertWarningsTitle] = useState('Avisos de la conversión DesignCraft → IDML:');
  const [isExporting, setIsExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [appConfig, setAppConfig] = useState<ReturnType<typeof getAppConfig>>(getAppConfig());
  const [showTemplateGallery, setShowTemplateGallery] = useState(false);
  const [showUserManual, setShowUserManual] = useState(false);
  const [showNextcloudAuth, setShowNextcloudAuth] = useState(false);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [imagesFolderId, setImagesFolderId] = useState<string | undefined>();
  const [storageMode, setStorageMode] = useState<'google' | 'nextcloud'>(
    storageManager.activeProvider.id === 'nextcloud' ? 'nextcloud' : 'google'
  );
  const [batchText, setBatchText] = useState<string>(() => {
    return localStorage.getItem('idml_batch_text') || "";
  });
  const [templateName, setTemplateName] = useState<string>("");
  const [templateCategory, setTemplateCategory] = useState<string>("");
  // Tras cargar una plantilla (local, Drive, Nextcloud, .designcraft) el mapeador abre directo "Escribir en la página"
  const [autoOpenWrite, setAutoOpenWrite] = useState(false);

  // --- Flujo por carpeta de página de la edición ---
  const [pageCtx, setPageCtx] = useState<PageContext | null>(null);
  // Página elegida que aún no tiene plantilla en su carpeta: se muestra la galería para elegir una
  const [pendingPage, setPendingPage] = useState<PageContext | null>(null);
  const [pageOrigin, setPageOrigin] = useState<TemplateOrigin | null>(null);
  const [updateCandidate, setUpdateCandidate] = useState<{ id: string; name: string; modifiedTime?: string } | null>(null);
  const [pageChecking, setPageChecking] = useState(false);
  const [pageUpdating, setPageUpdating] = useState(false);
  const [pageSavingCopy, setPageSavingCopy] = useState(false);
  const [pageMessage, setPageMessage] = useState<string | null>(null);
  const [layoutReport, setLayoutReport] = useState<(LayoutDiff & { file: string }) | null>(null);
  const photoLabelsRef = useRef<string[]>([]);
  const spreadsRef = useRef<IDMLSpread[]>([]);
  spreadsRef.current = spreads;
  const pageCtxRef = useRef<PageContext | null>(null);
  pageCtxRef.current = pageCtx;
  const checkBusy = useRef(false);
  const lastCheckAt = useRef(0);

  // Persistir batchText: el borrador de la página abierta desde carpeta es propio (no se mezcla con el global ni con otras páginas)
  useEffect(() => {
    if (pageCtx) savePageText(pageCtx.key, batchText);
    else localStorage.setItem('idml_batch_text', batchText);
  }, [batchText, pageCtx?.key]);

  // Sincronizar storageManager con la selección del usuario
  useEffect(() => {
    storageManager.setActiveProvider(storageMode === 'google' ? 'google-drive' : 'nextcloud');
  }, [storageMode]);

  // Verificar autenticación y configuración
  useEffect(() => {
    const config = getAppConfig();
    setAppConfig(config);
    if (config.storageMode !== 'both') {
      setStorageMode(config.storageMode as any);
    }

    // Manejar callback de OAuth2 de Nextcloud
    const urlParams = new URLSearchParams(window.location.search);
    const code = urlParams.get('code');
    if (code && !nextcloudAuth.getState().isAuthenticated) {
      nextcloudAuth.handleCallback(code).then(() => {
        // Limpiar la URL sin recargar
        window.history.replaceState({}, document.title, window.location.pathname);
        setStorageMode('nextcloud');
      }).catch(err => {
        console.error('[App] Error en callback de Nextcloud:', err);
      });
    }
  }, []);

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const lowerName = file.name.toLowerCase();
    const isDesigncraft = lowerName.endsWith('.designcraft');
    if (!isDesigncraft && !lowerName.endsWith('.idml')) {
      setError("Por favor selecciona un archivo .idml o .designcraft válido");
      return;
    }

    setIsLoading(true);
    setIsConverting(isDesigncraft);
    setError(null);
    setConvertWarnings([]);
    leavePageFlow();

    try {
      let source: File = file;
      if (isDesigncraft) {
        const { idml, warnings } = await convertDesigncraft(file);
        source = new File([idml], file.name.replace(/\.designcraft$/i, '') + '.idml', {
          type: 'application/vnd.adobe.indesign-idml-package',
        });
        setConvertWarningsTitle('Avisos de la conversión DesignCraft → IDML:');
        setConvertWarnings(warnings);
      }
      const result = await idmlEngine.loadFile(source);
      setStories(result.stories);
      setSpreads(result.spreads);
      setAutoOpenWrite(true);
      setMode(AppMode.MAPPING);
    } catch (err) {
      setError(isDesigncraft
        ? `Error al convertir la plantilla DesignCraft: ${err instanceof Error ? err.message : 'archivo no válido'}`
        : "Error al analizar el archivo IDML. Asegúrate de que sea un archivo válido (.idml o .designcraft).");
    } finally {
      setIsLoading(false);
      setIsConverting(false);
    }
  };

  const handleExportDesigncraft = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.idml')) {
      setError('Por favor selecciona un archivo .idml válido');
      return;
    }
    setError(null);
    setConvertWarnings([]);
    setIsExporting(true);
    try {
      const { designcraft, warnings } = await convertIdmlToDesigncraft(file);
      const url = URL.createObjectURL(designcraft);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.name.replace(/\.idml$/i, '') + '.designcraft';
      a.click();
      URL.revokeObjectURL(url);
      setConvertWarningsTitle('Avisos de la conversión IDML → DesignCraft:');
      setConvertWarnings(warnings);
    } catch (err) {
      setError(`Error al convertir a DesignCraft: ${err instanceof Error ? err.message : 'archivo no válido'}`);
    } finally {
      setIsExporting(false);
    }
  };

  const handleUseMock = () => {
    leavePageFlow();
    const mock = idmlEngine.loadMock();
    setStories(mock.stories);
    setSpreads(mock.spreads);
    setAutoOpenWrite(false);
    setMode(AppMode.MAPPING);
  };

  const handleLoadFromStorage = () => {
    leavePageFlow();
    // Refrescar configuración para captar cambios de localStorage
    const freshConfig = getAppConfig();
    setAppConfig(freshConfig);

    const activeConfig = storageMode === 'google' ? freshConfig.google : freshConfig.nextcloud;
    if (!activeConfig) {
      setError(`La configuración de ${storageMode === 'google' ? 'Google Drive' : 'Nextcloud'} no está completa.`);
      return;
    }
    setShowTemplateGallery(true);
  };

  // Salir del flujo por carpeta (carga local, galería normal, demo): vuelve el borrador global y los ajustes por plantilla
  const leavePageFlow = () => {
    if (!pageCtxRef.current && !pendingPage) return;
    setPageCtx(null);
    setPendingPage(null);
    setPageOrigin(null);
    setUpdateCandidate(null);
    setLayoutReport(null);
    setPageMessage(null);
    idmlEngine.setFitsScope(null);
    setBatchText(localStorage.getItem('idml_batch_text') || '');
  };

  const sourceOf = (f: { id: string; name: string; modifiedTime?: string }) => ({ id: f.id, name: f.name, modifiedTime: f.modifiedTime });

  /** Descarga el .designcraft de Drive y lo convierte a IDML por el camino de siempre (/convert). */
  const loadDesigncraftFile = async (fileId: string, name: string) => {
    const blob = await downloadFile(fileId);
    const { idml, warnings } = await convertDesigncraft(new File([blob], name));
    setConvertWarningsTitle('Avisos de la conversión DesignCraft → IDML:');
    setConvertWarnings(warnings);
    const file = new File([idml], name.replace(/\.designcraft$/i, '') + '.idml', { type: 'application/vnd.adobe.indesign-idml-package' });
    return idmlEngine.loadFile(file);
  };

  const handleOpenPage = async (page: PageFolder, edition: EditionFolder) => {
    setError(null);
    setConvertWarnings([]);
    setIsLoading(true);
    setIsConverting(true);
    try {
      const key = pageDraftKey(edition.iso, page.number);
      const base: PageContext = {
        editionId: edition.id, editionName: edition.name, iso: edition.iso, pageFolderId: page.id, pageFolderName: page.name,
        number: page.number, section: page.section, key, source: null,
      };
      idmlEngine.setFitsScope(pageFitsKey(key));
      const files = await listFilesInFolder(page.id);
      const pick = pickTemplateFile(files);
      setUpdateCandidate(null);
      setLayoutReport(null);
      setPageOrigin(null);
      if (!pick) {
        // sin maquetación en la carpeta: se elige plantilla en la galería y se ofrece guardar la copia
        setPendingPage(base);
        setPageMessage(null);
        setShowTemplateGallery(true);
        return;
      }
      const result = await loadDesigncraftFile(pick.file.id, pick.file.name);
      setStories(result.stories);
      setSpreads(result.spreads);
      setTemplateName(pick.file.name.replace(/\.designcraft$/i, ''));
      setTemplateCategory(edition.name);
      setImagesFolderId(page.id);
      setBatchText(loadPageText(key));
      setPageCtx({ ...base, source: sourceOf(pick.file) });
      setPageMessage(pick.others.length
        ? `Había ${pick.others.length + 1} maquetaciones en la carpeta; se abrió la más reciente (${pick.file.name}). Las otras: ${pick.others.map(f => f.name).join(', ')}.`
        : null);
      setAutoOpenWrite(true);
      setMode(AppMode.MAPPING);
    } catch (err) {
      idmlEngine.setFitsScope(null);
      setError(`No se pudo abrir la página: ${err instanceof Error ? err.message : 'error desconocido'}`);
    } finally {
      setIsLoading(false);
      setIsConverting(false);
    }
  };

  /** Busca en la carpeta una maquetación más nueva. `manual` = botón "Revisar maquetación" (informa también cuando no hay cambios o falla). */
  const checkPageUpdate = useCallback(async (manual: boolean) => {
    const ctx = pageCtxRef.current;
    if (!ctx || checkBusy.current) return;
    checkBusy.current = true;
    lastCheckAt.current = Date.now();
    if (manual) { setPageChecking(true); setPageMessage(null); }
    try {
      const files = await listFilesInFolder(ctx.pageFolderId);
      const cand = ctx.source ? detectNewerTemplate(ctx.source, files) : pickTemplateFile(files)?.file ?? null;
      if (pageCtxRef.current?.key !== ctx.key) return;
      setUpdateCandidate(cand ? sourceOf(cand) : null);
      if (manual && !cand) setPageMessage(`Sin cambios: la maquetación de la carpeta es la que tienes abierta (${new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' })}).`);
    } catch (err) {
      if (manual) setPageMessage(`No se pudo revisar la carpeta: ${err instanceof Error ? err.message : 'error de red'}`);
    } finally {
      checkBusy.current = false;
      if (manual) setPageChecking(false);
    }
  }, []);

  // Revisión automática: al volver el foco a la pestaña y cada pocos minutos
  useEffect(() => {
    if (!pageCtx) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastCheckAt.current > 15000) void checkPageUpdate(false);
    };
    const onFocus = () => { if (Date.now() - lastCheckAt.current > 15000) void checkPageUpdate(false); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    const timer = window.setInterval(() => void checkPageUpdate(false), PAGE_CHECK_MS);
    return () => { window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onVisible); window.clearInterval(timer); };
  }, [pageCtx?.key, checkPageUpdate]);

  const handleUpdateLayout = async () => {
    const ctx = pageCtxRef.current;
    const cand = updateCandidate;
    if (!ctx || !cand) return;
    setPageUpdating(true);
    setError(null);
    try {
      // tamaños de los marcos de la maquetación actual, por etiqueta, para informar de lo que cambia
      const sizes = (sp: IDMLSpread[]) => sp.flatMap(x => x.frames).filter(f => f.scriptLabel)
        .map(f => ({ label: f.scriptLabel as string, width: f.width ?? 0, height: f.height ?? 0 }));
      const oldSizes = sizes(spreadsRef.current);
      const fitLabels = Object.keys(idmlEngine.getCopyfits());
      idmlEngine.setFitsScope(pageFitsKey(ctx.key));
      const result = await loadDesigncraftFile(cand.id, cand.name);
      const diff = diffLayouts(oldSizes, sizes(result.spreads), Object.entries(parseBatchText(batchText)).filter(([, t]) => t.trim()).map(([k]) => k), photoLabelsRef.current, fitLabels);
      // los ajustes de marcos cambiados quedan obsoletos (flujo actual: aproximados en pantalla y reajuste al exportar)
      idmlEngine.setCopyfits(markFitsStale(idmlEngine.getCopyfits(), diff.staleFits));
      setStories(result.stories);
      setSpreads(result.spreads);
      setPageCtx({ ...ctx, source: sourceOf(cand) });
      setUpdateCandidate(null);
      setLayoutReport({ ...diff, file: cand.name });
      setPageMessage(null);
    } catch (err) {
      setError(`No se pudo actualizar la maquetación: ${err instanceof Error ? err.message : 'error desconocido'}`);
    } finally {
      setPageUpdating(false);
    }
  };

  const handleSavePageCopy = async () => {
    const ctx = pageCtxRef.current;
    if (!ctx || !pageOrigin) return;
    setPageSavingCopy(true);
    setPageMessage(null);
    try {
      // si mientras tanto apareció una maquetación en la carpeta, no se pisa
      const files = await listFilesInFolder(ctx.pageFolderId);
      const existing = pickTemplateFile(files);
      if (existing) {
        setUpdateCandidate(sourceOf(existing.file));
        setPageMessage('La carpeta ya tiene una maquetación (no se guardó tu copia para no pisarla). Pulsa "Actualizar maquetación" para usarla.');
        return;
      }
      let dc: Blob;
      if (pageOrigin.designcraftFileId) dc = await downloadFile(pageOrigin.designcraftFileId);
      else {
        const idml = await downloadFile(pageOrigin.idmlFileId);
        dc = (await convertIdmlToDesigncraft(new File([idml], `${pageOrigin.name}.idml`))).designcraft;
      }
      const name = pageTemplateFileName(ctx.number, ctx.section);
      const saved = await uploadFile(dc, name, ctx.pageFolderId);
      setPageCtx({ ...ctx, source: { id: saved.id, name: saved.name || name, modifiedTime: saved.modifiedTime ?? new Date().toISOString() } });
      setPageOrigin(null);
      setPageMessage(`Copia guardada en la carpeta de la página: ${name}. El maquetador puede abrirla y ajustarla.`);
    } catch (err) {
      setPageMessage(`No se pudo guardar la copia: ${err instanceof Error ? err.message : 'error desconocido'}`);
    } finally {
      setPageSavingCopy(false);
    }
  };

  const handleTemplateSelected = (selectedStories: IDMLStory[], selectedSpreads: IDMLSpread[], selectedTemplateName: string, selectedCategoryName: string, folderId?: string, origin?: TemplateOrigin) => {
    setStories(selectedStories);
    setSpreads(selectedSpreads);
    setShowTemplateGallery(false);
    if (pendingPage) {
      // plantilla elegida para una página sin maquetación: borrador propio de la página y copia pendiente de guardar
      setTemplateName(selectedTemplateName);
      setTemplateCategory(pendingPage.editionName);
      setImagesFolderId(pendingPage.pageFolderId);
      setBatchText(loadPageText(pendingPage.key));
      setPageCtx(pendingPage);
      setPageOrigin(origin ?? null);
      setPendingPage(null);
      setPageMessage('Plantilla de la galería: guarda una copia en la carpeta de la página para que el maquetador la ajuste.');
      setAutoOpenWrite(true);
      setMode(AppMode.MAPPING);
      return;
    }
    setTemplateName(selectedTemplateName);
    setTemplateCategory(selectedCategoryName);
    setImagesFolderId(folderId);
    setAutoOpenWrite(true);
    setMode(AppMode.MAPPING);
  };

  return (
    <div className="min-h-screen bg-gray-50 text-gray-900 font-sans">
      <header className="bg-white border-b border-gray-200 sticky top-0 z-10">
        <div className="max-w-[98%] mx-auto px-6 h-16 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="bg-indigo-600 p-2 rounded-lg">
              <Layout className="text-white" size={20} />
            </div>
            <h1 className="text-xl font-bold bg-clip-text text-transparent bg-gradient-to-r from-indigo-600 to-purple-600">
              IDML Injector Pro
            </h1>
          </div>
          <div className="flex items-center gap-6">
            {appConfig.storageMode === 'both' && (
              <div className="flex items-center bg-gray-100 rounded-lg p-1">
                <button
                  onClick={() => setStorageMode('google')}
                  className={`px-3 py-1.5 rounded-md text-xs font-bold transition-all ${storageMode === 'google' ? 'bg-white text-indigo-600 shadow-sm' : 'text-gray-500 hover:text-gray-700'
                    }`}
                >
                  Google Drive
                </button>
                <button
                  onClick={() => setStorageMode('nextcloud')}
                  className={`px-3 py-1.5 rounded-md text-xs font-bold transition-all ${storageMode === 'nextcloud' ? 'bg-white text-indigo-600 shadow-sm' : 'text-gray-500 hover:text-gray-700'
                    }`}
                >
                  Nextcloud
                </button>
              </div>
            )}
            <div className="flex items-center gap-4 text-sm font-medium text-gray-500">
              <button
                onClick={() => setShowUserManual(true)}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-50 text-indigo-600 rounded-lg hover:bg-indigo-100 transition-all font-bold"
              >
                <BookOpen size={16} />
                Manual de Usuario
              </button>
              <div className="h-4 w-px bg-gray-200 mx-2" />
              <button
                onClick={() => setMode(AppMode.UPLOAD)}
                className={`transition-colors hover:text-indigo-600 ${mode === AppMode.UPLOAD ? "text-indigo-600 font-bold" : ""}`}
              >
                1. Cargar
              </button>
              <span className="text-gray-300">/</span>
              <span className={mode === AppMode.MAPPING ? "text-indigo-600 font-bold" : "opacity-50 cursor-not-allowed"}>
                2. Mapear e Inyectar
              </span>
            </div>
            <div className="border-l border-gray-200 pl-6">
              {storageMode === 'google' ? (
                <GoogleAuthButton onAuthChange={setIsAuthenticated} />
              ) : (
                <NextcloudAuthButton onAuthChange={(auth) => {
                  if (auth) setError(null);
                }} />
              )}
            </div>
          </div>
        </div>
      </header>

      <main className="max-w-[98%] mx-auto px-4 py-6">
        {convertWarnings.length > 0 && (
          <div className="mb-4 bg-amber-50 text-amber-800 p-3 rounded-lg flex items-start gap-2 text-sm">
            <AlertTriangle size={16} className="mt-0.5 shrink-0" />
            <div className="flex-1">
              <strong>{convertWarningsTitle}</strong>
              <ul className="list-disc ml-5">
                {convertWarnings.map((w, i) => <li key={i}>{w}</li>)}
              </ul>
            </div>
            <button onClick={() => setConvertWarnings([])} className="text-amber-600 hover:text-amber-900">×</button>
          </div>
        )}
        {mode === AppMode.UPLOAD && (
          <>
            {showTemplateGallery && (storageMode === 'google' ? appConfig.google : appConfig.nextcloud) ? (
              <TemplateGallery
                templatesFolderId={storageMode === 'google'
                  ? appConfig.google!.templatesFolderId
                  : (appConfig.nextcloud?.templatesPath || appConfig.nextcloud?.templatesFolderId || '')}
                onTemplateSelect={handleTemplateSelected}
                context={pendingPage ? `Esta página (${pendingPage.pageFolderName}, ${pendingPage.editionName}) aún no tiene maquetación en su carpeta: elige una plantilla y luego guarda una copia en la carpeta.` : undefined}
                onCancel={() => {
                  setShowTemplateGallery(false);
                  if (pendingPage) { setPendingPage(null); idmlEngine.setFitsScope(null); }
                }}
              />
            ) : (
              (() => {
              const showPicker = storageMode === 'google' && isAuthenticated && !!getEditionsRoot();
              return (
              <div className="max-w-2xl mx-auto">
                <div className={`bg-white rounded-2xl shadow-xl border border-gray-200 text-center relative overflow-hidden ${showPicker ? 'px-12 pb-12 pt-4' : 'p-12'}`}>
                  <div className="absolute inset-x-0 -top-24 flex justify-center pointer-events-none">
                    <div className="h-96 w-96 bg-gradient-to-b from-indigo-50 to-transparent rounded-full blur-3xl opacity-85" />
                  </div>
                  <div className={`mx-auto flex items-center justify-center ${showPicker ? 'mb-2' : 'mb-8'}`}>
                    <img
                      src="https://www.eldiario.com.co/wp-content/uploads/2025/04/9ff2a92a-26b4-43fb-8f87-351e8959920c-removebg-preview-e1743786500729.png"
                      alt="Logo IDML Injector"
                      className="object-contain drop-shadow-xl"
                      style={{ width: '500px', height: 'auto', maxWidth: '100%' }}
                    />
                  </div>
                  {!showPicker && (
                    <>
                      <div className="mx-auto h-16 w-16 bg-indigo-50 rounded-full flex items-center justify-center mb-5 shadow-sm">
                        <Upload className="text-indigo-600" size={28} />
                      </div>
                      <h2 className="text-2xl font-bold text-gray-900 mb-2">Carga tu Plantilla IDML</h2>
                      <p className="text-gray-600 mb-8">
                        Analizaremos los estilos e historias existentes para preparar la inyección de texto.
                      </p>
                    </>
                  )}
                  {error && (
                    <div className="mb-6 bg-red-50 text-red-600 p-3 rounded-lg flex items-center justify-center gap-2">
                      <AlertTriangle size={16} />
                      {error}
                    </div>
                  )}
                  <details className={`text-left group ${showPicker ? 'mb-8' : ''}`} open data-testid="other-ways">
                    <summary className="cursor-pointer select-none text-sm font-semibold text-gray-600 hover:text-gray-900 text-center list-none mb-4">
                      Abrir plantilla <span className="text-gray-400 group-open:hidden">▾</span><span className="text-gray-400 hidden group-open:inline">▴</span>
                    </summary>
                  <div className="space-y-4">
                    <button
                      onClick={() => {
                        if (storageMode === 'google') {
                          if (!isAuthenticated) {
                            setError('Por favor, inicia sesión con Google primero usando el botón en la esquina superior derecha.');
                            return;
                          }
                          if (!appConfig.google) {
                            setError('Las carpetas de Google Drive no están configuradas.');
                            return;
                          }
                        } else {
                          // Validación para Nextcloud
                          if (!storageManager.activeProvider.isAuthenticated()) {
                            setShowNextcloudAuth(true);
                            return;
                          }
                        }
                        handleLoadFromStorage();
                      }}
                      disabled={isLoading}
                      className="w-full bg-indigo-600 hover:bg-indigo-700 disabled:bg-gray-100 disabled:text-gray-400 disabled:cursor-not-allowed text-white font-semibold py-4 px-6 rounded-lg transition-all shadow-md flex items-center justify-center gap-2"
                    >
                      <Cloud size={20} />
                      {storageMode === 'google'
                        ? (!isAuthenticated ? 'Inicia sesión para cargar desde Google Drive' : 'Cargar desde Google Drive')
                        : 'Cargar desde Nextcloud'
                      }
                    </button>
                    <div className="relative group">
                      <input
                        type="file"
                        accept=".idml,.designcraft"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (file) {
                            setTemplateName(file.name.replace(/\.(idml|designcraft)$/i, ''));
                            setTemplateCategory('Carga local');
                          }
                          handleFileUpload(e);
                        }}
                        className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
                        disabled={isLoading}
                      />
                      <button className="w-full bg-white hover:bg-gray-50 text-indigo-600 font-semibold py-4 px-6 rounded-lg transition-all shadow-sm border-2 border-indigo-200 hover:border-indigo-300 flex items-center justify-center gap-2">
                        {isConverting ? "Convirtiendo plantilla DesignCraft..." : isLoading ? "Analizando Estructura IDML..." : "Seleccionar plantilla (.idml o .designcraft)"}
                      </button>
                    </div>
                  </div>
                  <div className="mt-6 relative">
                    <input
                      type="file"
                      accept=".idml"
                      onChange={handleExportDesigncraft}
                      className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
                      disabled={isExporting}
                    />
                    <button className="w-full bg-white hover:bg-gray-50 text-gray-600 font-medium py-3 px-6 rounded-lg transition-all border border-gray-200 flex items-center justify-center gap-2 text-sm">
                      <FileType size={16} />
                      {isExporting ? "Convirtiendo..." : "Plantilla para DesignCraft (.designcraft): convertir un IDML"}
                    </button>
                  </div>
                  <div className="mt-8 pt-6 border-t border-gray-100">
                    <button
                      onClick={handleUseMock}
                      className="text-indigo-600 hover:text-indigo-800 font-medium text-sm flex items-center justify-center gap-2 mx-auto"
                    >
                      <FileType size={16} />
                      Probar con Estructura IDML Demo
                    </button>
                  </div>
                  </details>
                  {showPicker && (
                    <EditionPicker
                      rootFolderId={getEditionsRoot()!}
                      excluded={getExcludedSections()}
                      onOpen={handleOpenPage}
                      busy={isLoading}
                    />
                  )}
                </div>
              </div>
              );
              })()
            )}
          </>
        )}

        {mode === AppMode.MAPPING && pageCtx && (
          <PageFolderBar
            ctx={pageCtx}
            candidate={updateCandidate}
            checking={pageChecking}
            updating={pageUpdating}
            savingCopy={pageSavingCopy}
            canSaveCopy={!pageCtx.source && !!pageOrigin}
            message={pageMessage}
            report={layoutReport}
            onCheck={() => void checkPageUpdate(true)}
            onUpdate={handleUpdateLayout}
            onSaveCopy={handleSavePageCopy}
            onDismissReport={() => setLayoutReport(null)}
          />
        )}
        {mode === AppMode.MAPPING && (
          <StoryMapper
            key={pageCtx ? `page:${pageCtx.key}` : (templateName || 'local-upload')}
            pageContext={pageCtx ? {
              key: pageCtx.key, folderId: pageCtx.pageFolderId, folderPath: `${pageCtx.editionName} > ${pageCtx.pageFolderName}`,
              folio: folioFromPage(pageCtx.iso, pageCtx), names: pageExportNames(pageCtx.number, pageCtx.section),
            } : null}
            onPhotoLabels={labels => { photoLabelsRef.current = labels; }}
            stories={stories}
            setStories={setStories}
            spreads={spreads}
            imagesFolderId={imagesFolderId}
            batchText={batchText}
            setBatchText={setBatchText}
            templateName={templateName}
            templateCategory={templateCategory}
            onResetTemplate={() => setMode(AppMode.UPLOAD)}
            autoOpenWrite={autoOpenWrite}
          />
        )}
      </main>

      <UserManual
        isOpen={showUserManual}
        onClose={() => setShowUserManual(false)}
      />

      <NextcloudAuthModal
        isOpen={showNextcloudAuth}
        onClose={() => setShowNextcloudAuth(false)}
        onConfigured={() => handleLoadFromStorage()}
      />
    </div>
  );
};

export default App;


import React, { useState, useEffect, useRef, useCallback } from 'react';
import { AppMode, IDMLStory, IDMLSpread, DriveConfig, UploadedImage } from './types';
import StoryMapper from './components/StoryMapper';
import GoogleAuthButton from './components/GoogleAuthButton';
import TemplateGallery, { TemplateOrigin } from './components/TemplateGallery';
import EditionPicker from './components/EditionPicker';
import PageFolderBar from './components/PageFolderBar';
import { UserManual } from './components/UserManual';
import { NextcloudAuthModal } from './components/NextcloudAuthModal';
import { idmlEngine } from './services/idmlEngine';
import LayoutEditor from './components/LayoutEditor';
import { convertDesigncraft, convertIdmlToDesigncraft } from './services/previewApi';
import { LayoutSession, loadFolderAds } from './services/layoutApi';
import { getAppConfig, getEditionsRoot, getExcludedSections } from './services/driveService';
import { parseBatchText } from './utils/tagUtils';
import { listFilesInFolder, downloadFile, uploadFile, deleteFile } from './services/driveApi';
import {
  PageContext, PageFolder, EditionFolder, pageDraftKey, pageFitsKey, pickTemplateFile, detectNewerTemplate,
  pageExportNames, folioFromPage, loadPageText, savePageText, diffLayouts, markFitsStale, pageTemplateFileName, type LayoutDiff,
} from './utils/editionFlow';
import { loadFits } from './utils/fitStore';
import { PageSync, ApiError, batchFromStories, planMigration, type PageRecord, type TemplateSource } from './services/pageSync';
import { pagesApi, ACCESS_CHANGED_EVENT, type Me } from './services/pagesApi';
import AccessGate from './components/AccessGate';
import UsersAdmin from './components/UsersAdmin';
import { usersApi } from './services/usersApi';
import { googleAuth } from './services/googleAuth';
import { nextcloudAuth } from './services/nextcloudAuth';
import { storageManager } from './services/storage/StorageManager';
import NextcloudAuthButton from './components/NextcloudAuthButton';
import { Layout, Upload, AlertTriangle, FileType, Cloud, BookOpen, Settings, Users } from 'lucide-react';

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
  // Página elegida que aún no tiene plantilla (ni en el registro del servidor ni en su carpeta): la primera persona la elige en la galería
  const [pendingPage, setPendingPage] = useState<PageContext | null>(null);
  const pendingRemote = useRef<PageRecord | null>(null);
  // La página vive en el servidor: guardado automático, bloqueos por nota y fotos compartidas
  const [pageSync, setPageSync] = useState<PageSync | null>(null);
  const pageSyncRef = useRef<PageSync | null>(null);
  const [pageImages, setPageImages] = useState<UploadedImage[]>([]);
  const [updateCandidate, setUpdateCandidate] = useState<{ id: string; name: string; modifiedTime?: string } | null>(null);
  const [pageChecking, setPageChecking] = useState(false);
  const [pageUpdating, setPageUpdating] = useState(false);
  const [pageMessage, setPageMessage] = useState<string | null>(null);
  const [layoutReport, setLayoutReport] = useState<(LayoutDiff & { file: string }) | null>(null);
  // --- Roles y estado de la cuenta, según el servidor (`/me`): maquetador y admin incluyen al redactor ---
  const [me, setMe] = useState<Me | null>(null);
  const [showUsers, setShowUsers] = useState(false);
  const [pendingUsers, setPendingUsers] = useState(0);
  const isMaquetador = !!me?.roles.includes('maquetador');
  const isAdmin = !!me?.roles.includes('admin');
  // Sesión de Google sin acceso (pendiente o desactivado): solo se ve la pantalla de espera
  const noAccess = storageMode === 'google' && isAuthenticated && !!me && me.status !== 'activo';
  const [layoutCtx, setLayoutCtx] = useState<{
    page: PageFolder; edition: EditionFolder; session: LayoutSession; baseName: string; adsFailed: string[];
  } | null>(null);
  // Página sin plantilla a la que el maquetador va a poner base desde la galería
  const [layoutPick, setLayoutPick] = useState<{ page: PageFolder; edition: EditionFolder } | null>(null);
  const [layoutNotice, setLayoutNotice] = useState<string | null>(null);
  const [pickerKey, setPickerKey] = useState(0);
  const photoLabelsRef = useRef<string[]>([]);
  const spreadsRef = useRef<IDMLSpread[]>([]);
  spreadsRef.current = spreads;
  const pageCtxRef = useRef<PageContext | null>(null);
  pageCtxRef.current = pageCtx;
  const checkBusy = useRef(false);
  const lastCheckAt = useRef(0);

  // Persistir batchText: la página abierta desde carpeta vive en el servidor (PageSync); solo el borrador suelto va a localStorage
  useEffect(() => {
    if (!pageCtx) localStorage.setItem('idml_batch_text', batchText);
  }, [batchText, pageCtx?.key]);

  // Al cerrar la app la página suelta sus bloqueos y guarda lo pendiente
  useEffect(() => () => { pageSyncRef.current?.dispose(); }, []);

  // Rol y estado de la sesión: al iniciar sesión, al pulsar «Volver a comprobar» y cuando el servidor corta el acceso a mitad de uso
  const refreshMe = useCallback(async () => {
    try { setMe(await pagesApi.me()); } catch { setMe(null); }
  }, []);
  useEffect(() => {
    if (!isAuthenticated) { setMe(null); setShowUsers(false); return; }
    void refreshMe();
    const onChanged = () => { void refreshMe(); };
    window.addEventListener(ACCESS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(ACCESS_CHANGED_EVENT, onChanged);
  }, [isAuthenticated, refreshMe]);
  // Contador de pendientes junto al botón «Usuarios» (solo admin)
  useEffect(() => {
    if (!isAdmin) { setPendingUsers(0); return; }
    let alive = true;
    const load = () => usersApi.list('pendiente').then(r => { if (alive) setPendingUsers(r.users.length); }).catch(() => { /* el contador es opcional */ });
    void load();
    const t = window.setInterval(() => { if (document.visibilityState !== 'hidden') void load(); }, 60000);
    return () => { alive = false; window.clearInterval(t); };
  }, [isAdmin]);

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
    pageSyncRef.current?.dispose();
    pageSyncRef.current = null;
    setPageSync(null);
    setPageImages([]);
    pendingRemote.current = null;
    setPageCtx(null);
    setPendingPage(null);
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

  const apiMsg = (e: unknown): string =>
    e instanceof ApiError ? (e.network ? 'no hay conexión con el servidor de la app' : e.message) : e instanceof Error ? e.message : 'error desconocido';

  /** Abre una plantilla guardada en el registro de la página: la de la carpeta (por id) o la que se eligió de la galería. */
  const loadRegisteredTemplate = async (src: TemplateSource) => {
    if (src.kind === 'carpeta') return loadDesigncraftFile(src.id, src.name);
    if (src.idmlFileId) {
      const blob = await downloadFile(src.idmlFileId);
      return idmlEngine.loadFile(new File([blob], `${src.name}.idml`, { type: 'application/vnd.adobe.indesign-idml-package' }));
    }
    return loadDesigncraftFile(src.designcraftFileId!, `${src.name}.designcraft`);
  };

  /**
   * Termina de abrir una página: conecta con el servidor (textos, ajustes y fotos de todos), recupera lo que quedó sin guardar en
   * este equipo, sube el borrador local una sola vez si el servidor no tenía nada y entra al editor.
   */
  const finishOpenPage = async (a: {
    ctx: PageContext; remote: PageRecord; result: { stories: IDMLStory[]; spreads: IDMLSpread[] }; templateName: string; category: string;
    candidate: { id: string; name: string; modifiedTime?: string } | null; message: string | null;
  }) => {
    const { ctx, remote } = a;
    const me = googleAuth.getUser()?.email ?? '';
    pageSyncRef.current?.dispose();
    const sync = new PageSync({ key: ctx.key, api: pagesApi, me }, remote);
    const queued = sync.adoptQueue();
    const mig = planMigration(remote, loadPageText(ctx.key), loadFits(pageFitsKey(ctx.key)));
    // ajustes: los del servidor (o, al migrar, los locales que ya cargó el motor)
    if (!mig) idmlEngine.setCopyfits(Object.fromEntries(Object.entries(remote.stories).filter(([, st]) => st.fit).map(([k, st]) => [k, st.fit as any])), { silent: true });
    // fotos del servidor
    const imgs: UploadedImage[] = [];
    await Promise.all(remote.images.map(async r => {
      try {
        const blob = await pagesApi.downloadImage(ctx.key, r.label);
        const file = new File([blob], r.filename, { type: r.mime || blob.type });
        sync.adoptImage(r.label, file, r.sha256);
        imgs.push({ file, customName: r.label, id: `srv-${r.sha256.slice(0, 12)}-${r.label}`, preview: URL.createObjectURL(file) });
      } catch { sync.forgetImage(r.label); } // se reintenta en el siguiente sondeo
    }));
    imgs.sort((x, y) => x.customName.localeCompare(y.customName));
    setStories(a.result.stories);
    setSpreads(a.result.spreads);
    setTemplateName(a.templateName);
    setTemplateCategory(a.category);
    setImagesFolderId(ctx.pageFolderId);
    setBatchText(batchFromStories(remote.stories, { ...(mig?.texts ?? {}), ...queued }));
    setPageImages(imgs);
    if (mig) {
      for (const [label, text] of Object.entries(mig.texts)) sync.setText(label, text);
      for (const [label, fit] of Object.entries(mig.fits)) sync.setFit(label, fit);
      void sync.flush().then(() => { if (!sync.hasPending) savePageText(ctx.key, ''); });
    }
    pageSyncRef.current = sync;
    setPageSync(sync);
    sync.start();
    setPageCtx(ctx);
    setUpdateCandidate(a.candidate);
    setPageMessage(mig ? 'Tu borrador de este equipo se subió al servidor: desde ahora la página queda guardada para todos.' : a.message);
    setAutoOpenWrite(true);
    setMode(AppMode.MAPPING);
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
      // 1. el registro de la página en el servidor (textos, fotos, plantilla elegida)
      let remote: PageRecord;
      try { remote = await pagesApi.getPage(key); }
      catch (e) { throw new Error(`no se pudo leer la página del servidor (${apiMsg(e)})`); }
      idmlEngine.setFitsScope(pageFitsKey(key));
      // 2. la plantilla: la registrada; si no hay, la que dejó el maquetador en la carpeta; si no, la elige la primera persona en la galería
      const files = await listFilesInFolder(page.id);
      const pick = pickTemplateFile(files);
      setLayoutReport(null);
      const src = remote.exists ? remote.template_source ?? null : null;
      const meta = { edition_folder_id: edition.id, page_folder_id: page.id };
      if (src?.kind === 'galeria') {
        const result = await loadRegisteredTemplate(src);
        await finishOpenPage({ ctx: base, remote, result, templateName: src.name, category: src.category ?? edition.name, candidate: pick ? sourceOf(pick.file) : null, message: null });
        return;
      }
      let chosen: { id: string; name: string; modifiedTime?: string } | null = null;
      let result: Awaited<ReturnType<typeof loadDesigncraftFile>> | null = null;
      if (src?.kind === 'carpeta') {
        try { result = await loadRegisteredTemplate(src); chosen = { id: src.id, name: src.name, modifiedTime: src.modifiedTime }; } catch { result = null; }
      }
      if (!result && pick) {
        result = await loadDesigncraftFile(pick.file.id, pick.file.name);
        chosen = sourceOf(pick.file);
        remote = await pagesApi.putPage(key, { ...meta, template_source: { kind: 'carpeta', id: chosen.id, name: chosen.name, modifiedTime: chosen.modifiedTime }, con_aviso: true });
      }
      if (!result || !chosen) {
        // sin plantilla registrada ni en la carpeta: la primera persona elige en la galería y su elección queda guardada
        pendingRemote.current = remote;
        setPendingPage(base);
        setPageMessage(null);
        setShowTemplateGallery(true);
        return;
      }
      if (remote.page_folder_id !== page.id) void pagesApi.putPage(key, meta).catch(() => {});
      const newer = detectNewerTemplate(chosen, files);
      await finishOpenPage({
        ctx: { ...base, source: chosen }, remote, result, templateName: chosen.name.replace(/\.designcraft$/i, ''), category: edition.name,
        candidate: newer ? sourceOf(newer) : null, message: null,
      });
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
      // todos los que abran la página después usan esta versión
      void pagesApi.putPage(ctx.key, { template_source: { kind: 'carpeta', id: cand.id, name: cand.name, modifiedTime: cand.modifiedTime }, con_aviso: true }).catch(() => {});
      setLayoutReport({ ...diff, file: cand.name });
      setPageMessage(null);
    } catch (err) {
      setError(`No se pudo actualizar la maquetación: ${err instanceof Error ? err.message : 'error desconocido'}`);
    } finally {
      setPageUpdating(false);
    }
  };

  // --- Modo maquetador ---------------------------------------------------------------------------------------------
  /** El .designcraft base de una página: el registrado, el de la carpeta o (por id de Drive) el elegido de la galería. */
  const layoutBaseBlob = async (src: { kind: 'carpeta'; id: string; name: string } | { kind: 'galeria'; name: string; idmlFileId?: string; designcraftFileId?: string }): Promise<Blob> => {
    if (src.kind === 'carpeta') return downloadFile(src.id);
    if (src.designcraftFileId) return downloadFile(src.designcraftFileId);
    if (src.idmlFileId) {
      const idml = await downloadFile(src.idmlFileId);
      return (await convertIdmlToDesigncraft(new File([idml], `${src.name}.idml`))).designcraft;
    }
    throw new Error('la plantilla de la galería no tiene archivo');
  };

  const startLayout = async (page: PageFolder, edition: EditionFolder, base?: { blob: Blob; name: string }) => {
    setError(null);
    setLayoutNotice(null);
    setIsLoading(true);
    try {
      let chosen = base ?? null;
      if (!chosen) {
        const key = pageDraftKey(edition.iso, page.number);
        const remote = await pagesApi.getPage(key).catch(() => null);
        const files = await listFilesInFolder(page.id);
        const src = remote?.exists ? remote.template_source ?? null : null;
        if (src) { try { chosen = { blob: await layoutBaseBlob(src), name: src.name.replace(/\.designcraft$/i, '') }; } catch { chosen = null; } }
        if (!chosen) {
          const pick = pickTemplateFile(files);
          if (pick) chosen = { blob: await downloadFile(pick.file.id), name: pick.file.name.replace(/\.designcraft$/i, '') };
        }
        if (!chosen) { setLayoutPick({ page, edition }); setShowTemplateGallery(true); return; }
      }
      const { ads, failed } = await loadFolderAds(page.id);
      const session = new LayoutSession(chosen.blob, ads, pageDraftKey(edition.iso, page.number));
      setLayoutCtx({ page, edition, session, baseName: chosen.name, adsFailed: failed });
      setMode(AppMode.LAYOUT);
    } catch (err) {
      setError(`No se pudo abrir el modo maquetador: ${apiMsg(err)}`);
    } finally {
      setIsLoading(false);
    }
  };

  /** Guarda la maquetación: sube `NN_SECCION.designcraft` a la carpeta (sustituye al anterior) y actualiza el registro de la página. */
  const saveLayout = async (blob: Blob, placed: string[]) => {
    const lc = layoutCtx;
    if (!lc) return;
    const name = pageTemplateFileName(lc.page.number, lc.page.section);
    const uploaded = await uploadFile(blob, name, lc.page.id);
    try {
      const old = (await listFilesInFolder(lc.page.id)).filter((f: any) => f.name === name && f.id !== uploaded.id);
      await Promise.all(old.map((f: any) => deleteFile(f.id).catch(() => {})));
    } catch { /* la nueva es la más reciente: es la que se abre aunque quede una copia */ }
    await pagesApi.putPage(pageDraftKey(lc.edition.iso, lc.page.number), {
      edition_folder_id: lc.edition.id, page_folder_id: lc.page.id,
      template_source: { kind: 'carpeta', id: uploaded.id, name, modifiedTime: uploaded.modifiedTime },
      con_aviso: true, avisos: placed,
    });
    setLayoutCtx(null);
    setPickerKey(k => k + 1);
    setMode(AppMode.UPLOAD);
    setLayoutNotice(`Maquetación guardada: ${name} en la carpeta ${lc.page.name}${placed.length ? ` (${placed.length} ${placed.length === 1 ? 'aviso' : 'avisos'})` : ''}. Los redactores la reciben con «Actualizar maquetación».`);
  };

  const exitLayout = () => { setLayoutCtx(null); setMode(AppMode.UPLOAD); };

  const handleTemplateSelected = (selectedStories: IDMLStory[], selectedSpreads: IDMLSpread[], selectedTemplateName: string, selectedCategoryName: string, folderId?: string, origin?: TemplateOrigin) => {
    setShowTemplateGallery(false);
    if (layoutPick) {
      // base elegida de la galería para maquetar una página sin plantilla: se usa el archivo de la galería (no se registra hasta guardar)
      const lp = layoutPick;
      setLayoutPick(null);
      if (!origin) { setError('No se pudo identificar el archivo de la plantilla elegida.'); return; }
      void (async () => {
        try {
          const blob = await layoutBaseBlob({ kind: 'galeria', name: origin.name, idmlFileId: origin.idmlFileId, designcraftFileId: origin.designcraftFileId });
          await startLayout(lp.page, lp.edition, { blob, name: origin.name });
        } catch (err) { setError(`No se pudo abrir la plantilla elegida: ${apiMsg(err)}`); }
      })();
      return;
    }
    setStories(selectedStories);
    setSpreads(selectedSpreads);
    if (pendingPage) {
      // plantilla elegida por la primera persona que abre la página: queda registrada y las siguientes no vuelven a elegir
      const ctx = pendingPage;
      setPendingPage(null);
      setIsLoading(true);
      void (async () => {
        try {
          const source: TemplateSource | null = origin
            ? { kind: 'galeria', name: origin.name, idmlFileId: origin.idmlFileId, designcraftFileId: origin.designcraftFileId, category: selectedCategoryName }
            : null;
          const remote = await pagesApi.putPage(ctx.key, {
            edition_folder_id: ctx.editionId, page_folder_id: ctx.pageFolderId, ...(source ? { template_source: source } : {}), con_aviso: false,
          });
          await finishOpenPage({ ctx, remote, result: { stories: selectedStories, spreads: selectedSpreads }, templateName: selectedTemplateName, category: ctx.editionName, candidate: null, message: null });
        } catch (err) {
          idmlEngine.setFitsScope(null);
          setError(`No se pudo abrir la página: ${apiMsg(err)}`);
        } finally {
          setIsLoading(false);
        }
      })();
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
            <div className="border-l border-gray-200 pl-6 flex items-center gap-3">
              {isAdmin && storageMode === 'google' && (
                <button
                  onClick={() => setShowUsers(v => !v)}
                  data-testid="open-users"
                  className={`relative flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-bold transition-all ${showUsers ? 'bg-indigo-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`}
                >
                  <Users size={16} /> Usuarios
                  {pendingUsers > 0 && <span data-testid="pending-badge" className="ml-1 min-w-5 h-5 px-1.5 rounded-full bg-amber-500 text-white text-xs flex items-center justify-center">{pendingUsers}</span>}
                </button>
              )}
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
        {noAccess && me && <AccessGate me={me} onRecheck={refreshMe} />}
        {!noAccess && isAdmin && showUsers && me && (
          <UsersAdmin selfEmail={me.email} onClose={() => setShowUsers(false)} onPending={setPendingUsers} />
        )}
        {!noAccess && !(isAdmin && showUsers) && (<>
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
        {mode === AppMode.UPLOAD && layoutNotice && (
          <div className="max-w-2xl mx-auto mb-4 bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm p-3 rounded-lg flex items-start gap-2" data-testid="layout-notice">
            <span className="flex-1">{layoutNotice}</span>
            <button onClick={() => setLayoutNotice(null)} className="text-emerald-600 hover:text-emerald-900">×</button>
          </div>
        )}
        {mode === AppMode.LAYOUT && layoutCtx && (
          <LayoutEditor
            session={layoutCtx.session}
            title={`${layoutCtx.page.name} · ${layoutCtx.edition.name}`}
            baseName={layoutCtx.baseName}
            adsFailed={layoutCtx.adsFailed}
            onSave={saveLayout}
            onExit={exitLayout}
          />
        )}
        {mode === AppMode.UPLOAD && (
          <>
            {showTemplateGallery && (storageMode === 'google' ? appConfig.google : appConfig.nextcloud) ? (
              <TemplateGallery
                templatesFolderId={storageMode === 'google'
                  ? appConfig.google!.templatesFolderId
                  : (appConfig.nextcloud?.templatesPath || appConfig.nextcloud?.templatesFolderId || '')}
                onTemplateSelect={handleTemplateSelected}
                context={layoutPick ? `Maquetar ${layoutPick.page.name} (${layoutPick.edition.name}): esta página aún no tiene plantilla; elige la base sobre la que colocar los avisos.` : pendingPage ? `Esta página (${pendingPage.pageFolderName}, ${pendingPage.editionName}) aún no tiene plantilla: elige una; quedará registrada para quien abra la página después.` : undefined}
                onCancel={() => {
                  setShowTemplateGallery(false);
                  if (pendingPage) { setPendingPage(null); idmlEngine.setFitsScope(null); }
                  setLayoutPick(null);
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
                      key={pickerKey}
                      rootFolderId={getEditionsRoot()!}
                      excluded={getExcludedSections()}
                      onOpen={handleOpenPage}
                      onLayout={isMaquetador ? (p, e) => void startLayout(p, e) : undefined}
                      mySections={me?.sections}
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
            sync={pageSync}
            galleryName={pageCtx.source ? null : templateName}
            message={pageMessage}
            report={layoutReport}
            onCheck={() => void checkPageUpdate(true)}
            onUpdate={handleUpdateLayout}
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
            pageSync={pageCtx ? pageSync : null}
            initialImages={pageImages}
            stories={stories}
            setStories={setStories}
            spreads={spreads}
            imagesFolderId={imagesFolderId}
            batchText={batchText}
            setBatchText={setBatchText}
            templateName={templateName}
            templateCategory={templateCategory}
            onResetTemplate={() => { if (pageCtx) leavePageFlow(); setMode(AppMode.UPLOAD); }}
            autoOpenWrite={autoOpenWrite}
          />
        )}
        </>)}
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

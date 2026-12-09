import React, { useEffect, useMemo, useState } from 'react';
import { Loader2, CalendarDays, FileText, AlertCircle, ChevronLeft, ChevronRight, Folder, Ban, LayoutTemplate } from 'lucide-react';
import { listFolders, listFilesInFolder, getFolderInfo } from '../services/driveApi';
import { pagesApi, type PageSummary } from '../services/pagesApi';
import { ApiError } from '../services/pageSync';
import {
  defaultEdition, listEditions, listPageEntries, mapLimit, monthGrid, shiftMonth, pageDraftKey, pageHasAviso, pageStateFromSummary, parseEditionFolderName,
  adFiles, pendingAds, pendingAdsText, prioritizeBySections, inUserSections,
  type EditionFolder, type PageEntry, type PageFolder, type PageState,
} from '../utils/editionFlow';
import { formatSpanishDate, isoToDate } from '../utils/folio';

interface Props {
  /** Carpeta que contiene las carpetas de edición (`JUEVES_2026-12-03`). */
  rootFolderId: string;
  /** Secciones que no se hacen con la app. */
  excluded: string[];
  onOpen: (page: PageFolder, edition: EditionFolder) => void;
  /** Solo para un maquetador (rol del servidor): abre el modo maquetador de la página. Sin esto no hay botón «Maquetar». */
  onLayout?: (page: PageFolder, edition: EditionFolder) => void;
  /** Secciones del usuario (asignadas por el admin): sus páginas salen primero y resaltadas; las demás siguen ahí. */
  mySections?: string[];
  busy?: boolean;
}

/** Cuántas carpetas de página se leen a la vez al cargar los estados. */
const STATUS_CONCURRENCY = 4;
const WEEKDAYS = ['L', 'M', 'X', 'J', 'V', 'S', 'D'];
const MONTH_NAMES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

const todayISO = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const editionLabel = (e: EditionFolder): string => {
  const d = isoToDate(e.iso);
  return d ? formatSpanishDate(d) : e.name;
};
const ymOf = (iso: string) => ({ y: +iso.slice(0, 4), m: +iso.slice(5, 7) });
const fmtTime = (t?: number | string): string => {
  const d = t == null ? null : new Date(typeof t === 'number' ? t * 1000 : t);
  return d && !isNaN(d.getTime()) ? d.toLocaleString('es', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
};

/** Cada 15 s se vuelve a leer el estado de las páginas (quién está editando, qué se envió). */
const SUMMARY_POLL_MS = 15000;

const Chip: React.FC<{ tone: string; testid?: string; children: React.ReactNode }> = ({ tone, testid, children }) => (
  <span data-testid={testid} className={`text-xs font-semibold border rounded-full px-2 py-0.5 ${tone}`}>{children}</span>
);

/** Estado de la página: del servidor (sin empezar, en edición, enviada, cambios sin enviar) más "con aviso" si el maquetador dejó plantilla. */
const StatusBadge: React.FC<{ state: PageState | 'cargando' | 'desconocido'; aviso: boolean | 'cargando' }> = ({ state, aviso }) => (
  <span className="flex items-center gap-1.5">
    {aviso === true && <Chip testid="badge-aviso" tone="text-fuchsia-700 bg-fuchsia-50 border-fuchsia-200">con aviso</Chip>}
    {state === 'cargando' ? <span className="text-xs text-gray-400 flex items-center gap-1"><Loader2 className="animate-spin" size={12} /> …</span>
      : state === 'desconocido' ? <Chip tone="text-amber-700 bg-amber-50 border-amber-200">estado desconocido</Chip>
      : state.kind === 'en-edicion' ? <Chip testid="badge-en-edicion" tone="text-amber-800 bg-amber-50 border-amber-300">en edición · {state.who.join(', ')}</Chip>
      : state.kind === 'enviada' ? <Chip testid="badge-enviada" tone="text-indigo-700 bg-indigo-50 border-indigo-200">enviada · {fmtTime(state.sentAt)}</Chip>
      : state.kind === 'sin-enviar' ? <Chip testid="badge-sin-enviar" tone="text-emerald-700 bg-emerald-50 border-emerald-200">{state.sentAt != null ? 'cambios sin enviar' : 'con texto · sin enviar'}</Chip>
      : <Chip testid="badge-sin-empezar" tone="text-gray-500 bg-gray-100 border-gray-200">sin empezar</Chip>}
  </span>
);

/** Paso "Elige la edición y la página": calendario de ediciones y planillo de páginas con su estado. */
const EditionPicker: React.FC<Props> = ({ rootFolderId, excluded, onOpen, onLayout, mySections, busy }) => {
  const [rootName, setRootName] = useState('');
  const [rootFolders, setRootFolders] = useState<Array<{ id: string; name: string }>>([]);
  const [editions, setEditions] = useState<EditionFolder[]>([]);
  const [edition, setEdition] = useState<EditionFolder | null>(null);
  const [month, setMonth] = useState(() => ymOf(todayISO()));
  const [pages, setPages] = useState<PageEntry[]>([]);
  // "con aviso" por carpeta de página (el maquetador dejó una plantilla): se lee de Drive; undefined = aún cargando
  const [avisos, setAvisos] = useState<Record<string, boolean | undefined>>({});
  // archivos AVISO… (PDF, JPG, PNG) de cada carpeta de página: se comparan con los que el registro da por colocados
  const [adNames, setAdNames] = useState<Record<string, string[]>>({});
  // estado de las páginas según el servidor, por clave `AAAA-MM-DD|NN`; null = servidor sin responder
  const [summary, setSummary] = useState<Record<string, PageSummary> | null | undefined>(undefined);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [loadingRoot, setLoadingRoot] = useState(true);
  const [loadingPages, setLoadingPages] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoadingRoot(true);
    setError(null);
    setEdition(null);
    getFolderInfo(rootFolderId).then(f => { if (alive) setRootName(f.name); }).catch(() => { if (alive) setRootName(''); });
    listFolders(rootFolderId).then(folders => {
      if (!alive) return;
      const eds = listEditions(folders);
      setRootFolders(folders);
      setEditions(eds);
      const def = defaultEdition(eds, todayISO());
      setEdition(def);
      if (def) setMonth(ymOf(def.iso));
    }).catch(err => { if (alive) setError(`No se pudieron leer las ediciones: ${err.message}`); })
      .finally(() => { if (alive) setLoadingRoot(false); });
    return () => { alive = false; };
  }, [rootFolderId]);

  const editionId = edition?.id ?? '';
  // `excluded` suele llegar como array nuevo en cada render: se compara por contenido para no releer Drive
  const excludedKey = excluded.join('\u0001');
  useEffect(() => {
    if (!editionId) { setPages([]); setAvisos({}); setAdNames({}); return; }
    let alive = true;
    setLoadingPages(true);
    setError(null);
    setPages([]);
    setAvisos({});
    setAdNames({});
    (async () => {
      const entries = listPageEntries(await listFolders(editionId), excludedKey ? excludedKey.split('\u0001') : []);
      if (!alive) return;
      setPages(entries);
      setLoadingPages(false);
      const openable = entries.filter(p => !p.excluded);
      await mapLimit(openable, STATUS_CONCURRENCY, async p => {
        let aviso: boolean | undefined;
        let ads: string[] = [];
        try { const files = await listFilesInFolder(p.id); aviso = pageHasAviso(null, files); ads = adFiles(files).map(f => f.name); } catch { aviso = undefined; }
        if (alive) { setAvisos(prev => ({ ...prev, [p.id]: aviso ?? false })); setAdNames(prev => ({ ...prev, [p.id]: ads })); }
      });
    })().catch(err => { if (alive) setError(`No se pudieron leer las páginas: ${err.message}`); })
      .finally(() => { if (alive) setLoadingPages(false); });
    return () => { alive = false; };
  }, [editionId, excludedKey]);

  // Estado de la edición en el servidor: al elegirla y cada pocos segundos
  const editionIso = edition?.iso ?? '';
  useEffect(() => {
    if (!editionIso) { setSummary(undefined); return; }
    let alive = true;
    setSummary(undefined);
    setSummaryError(null);
    const load = async () => {
      try {
        const r = await pagesApi.summary(editionIso);
        if (alive) { setSummary(Object.fromEntries(r.pages.map(p => [p.key, p]))); setSummaryError(null); }
      } catch (e) {
        if (!alive) return;
        setSummary(prev => prev ?? null);
        setSummaryError(e instanceof ApiError && (e.status === 401 || e.status === 403) ? e.message : 'No se pudo leer el estado de las páginas del servidor.');
      }
    };
    void load();
    const t = window.setInterval(() => { if (document.visibilityState !== 'hidden') void load(); }, SUMMARY_POLL_MS);
    return () => { alive = false; window.clearInterval(t); };
  }, [editionIso]);

  const byIso = useMemo(() => {
    const m = new Map<string, EditionFolder>();
    for (const e of editions) if (!m.has(e.iso)) m.set(e.iso, e);
    return m;
  }, [editions]);
  const today = todayISO();
  const cells = useMemo(() => monthGrid(month.y, month.m), [month]);
  const next = defaultEdition(editions, today);

  const selectEdition = (e: EditionFolder) => { setEdition(e); setMonth(ymOf(e.iso)); };
  // sin ediciones reconocidas: se entra a cualquier subcarpeta como si fuera una edición (fecha = la del nombre, o la de hoy)
  const enterFolder = (f: { id: string; name: string }) => setEdition({ id: f.id, name: f.name, iso: parseEditionFolderName(f.name) ?? today });

  return (
    <div className="text-left border border-indigo-200 bg-indigo-50/60 rounded-xl p-4 mb-5" data-testid="edition-picker">
      <div className="flex items-center gap-2 mb-1">
        <CalendarDays size={18} className="text-indigo-600" />
        <h3 className="font-bold text-gray-900">Elige la edición y la página</h3>
      </div>
      {rootName && <p className="text-xs text-gray-500 mb-3" data-testid="edition-root">Carpeta: <strong>{rootName}</strong></p>}
      {error && (
        <div className="mb-3 bg-red-50 text-red-600 text-sm p-2 rounded-lg flex items-center gap-2"><AlertCircle size={14} />{error}</div>
      )}
      {summaryError && (
        <div className="mb-3 bg-amber-50 text-amber-800 text-sm p-2 rounded-lg flex items-center gap-2" data-testid="summary-error"><AlertCircle size={14} />{summaryError}</div>
      )}
      {loadingRoot ? (
        <div className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="animate-spin" size={16} /> Buscando ediciones…</div>
      ) : (
        <>
          {editions.length === 0 ? (
            <div data-testid="edition-fallback">
              <p className="text-sm text-gray-600 mb-2">
                No se reconoció ninguna carpeta de edición (nombre con fecha, como <code>MARTES_2026-12-08</code>). Elige una carpeta para abrirla como edición:
              </p>
              {rootFolders.length === 0 ? (
                <p className="text-sm text-gray-500">La carpeta no tiene subcarpetas.</p>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mb-3">
                  {rootFolders.map(f => (
                    <button
                      key={f.id}
                      data-testid="edition-folder"
                      onClick={() => enterFolder(f)}
                      disabled={busy}
                      className={`flex items-center gap-2 px-3 py-2 rounded-lg border text-left text-sm transition-colors disabled:opacity-50 ${edition?.id === f.id ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white border-gray-200 hover:border-indigo-400 hover:bg-indigo-50 text-gray-800'}`}
                    >
                      <Folder size={16} className="shrink-0" /><span className="truncate">{f.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="bg-white border border-gray-200 rounded-lg p-3 mb-3" data-testid="edition-calendar">
              <div className="flex items-center justify-between mb-2">
                <button aria-label="Mes anterior" onClick={() => setMonth(m => shiftMonth(m, -1))} className="p-1 rounded hover:bg-gray-100"><ChevronLeft size={18} /></button>
                <span className="font-bold text-gray-800 capitalize" data-testid="calendar-title">{MONTH_NAMES[month.m - 1]} {month.y}</span>
                <button aria-label="Mes siguiente" onClick={() => setMonth(m => shiftMonth(m, 1))} className="p-1 rounded hover:bg-gray-100"><ChevronRight size={18} /></button>
              </div>
              <div className="grid grid-cols-7 gap-1 text-center text-xs">
                {WEEKDAYS.map(w => <div key={w} className="font-bold text-gray-400 py-1">{w}</div>)}
                {cells.map((iso, i) => {
                  if (!iso) return <div key={i} />;
                  const e = byIso.get(iso);
                  const sel = !!e && edition?.id === e.id;
                  return (
                    <button
                      key={iso}
                      data-testid={`day-${iso}`}
                      disabled={!e || busy}
                      onClick={() => e && selectEdition(e)}
                      title={e ? e.name : undefined}
                      className={`py-1.5 rounded-md tabular-nums ${sel ? 'bg-indigo-600 text-white font-bold' : e ? 'bg-indigo-100 text-indigo-800 font-bold hover:bg-indigo-200' : 'text-gray-300 cursor-not-allowed'} ${iso === today && !sel ? 'ring-1 ring-indigo-400' : ''}`}
                    >
                      {+iso.slice(8)}
                    </button>
                  );
                })}
              </div>
              <div className="flex items-center justify-between mt-2">
                <span className="text-sm text-gray-600" data-testid="edition-selected">{edition ? editionLabel(edition) : 'Elige un día resaltado'}</span>
                <button
                  data-testid="next-edition"
                  onClick={() => next && selectEdition(next)}
                  disabled={!next || busy}
                  className="text-sm font-semibold text-indigo-700 hover:text-indigo-900 disabled:opacity-40"
                >
                  Próxima edición
                </button>
              </div>
            </div>
          )}
          {edition && (
            loadingPages ? (
              <div className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="animate-spin" size={16} /> Cargando páginas…</div>
            ) : pages.length === 0 ? (
              <p className="text-sm text-gray-500">La carpeta «{edition.name}» no tiene páginas (carpetas con nombre «NN. SECCIÓN»).</p>
            ) : (
              <div className="grid grid-cols-1 gap-2" data-testid="edition-pages">
                {prioritizeBySections(pages, mySections).map(p => p.excluded ? (
                  <div key={p.id} data-testid={`page-${p.number}`} aria-disabled="true"
                    className="flex items-center gap-3 px-3 py-2 rounded-lg bg-gray-100 border border-gray-200 text-gray-400 cursor-not-allowed">
                    <Ban size={16} className="shrink-0" />
                    <span className="font-black tabular-nums w-7">{String(p.number).padStart(2, '0')}</span>
                    <span className="text-sm font-medium truncate flex-1">{p.section}</span>
                    <span className="text-xs italic shrink-0">fuera de la app</span>
                  </div>
                ) : (
                  <div key={p.id} className="flex items-stretch gap-2" data-testid={`row-${p.number}`} data-mine={inUserSections(p, mySections) ? 'true' : undefined}>
                    <button
                      data-testid={`page-${p.number}`}
                      onClick={() => onOpen(p, edition)}
                      disabled={busy}
                      className={`flex-1 min-w-0 flex items-center gap-3 px-3 py-2 rounded-lg border text-left transition-colors disabled:opacity-50 ${inUserSections(p, mySections) ? 'bg-indigo-50 border-indigo-400 ring-1 ring-indigo-300' : 'bg-white border-gray-200 hover:border-indigo-400 hover:bg-indigo-50'}`}
                    >
                      <FileText size={16} className="text-indigo-500 shrink-0" />
                      <span className="font-black text-indigo-700 tabular-nums w-7">{String(p.number).padStart(2, '0')}</span>
                      <span className="text-sm font-medium text-gray-800 truncate flex-1">{p.section}</span>
                      {inUserSections(p, mySections) && <Chip testid={`badge-mia-${p.number}`} tone="text-indigo-700 bg-white border-indigo-300">tu sección</Chip>}
                      <span className="shrink-0">
                        <StatusBadge
                          state={summary === undefined ? 'cargando' : summary === null ? 'desconocido' : pageStateFromSummary(summary?.[pageDraftKey(edition.iso, p.number)])}
                          aviso={avisos[p.id] === undefined ? (summary?.[pageDraftKey(edition.iso, p.number)]?.con_aviso ? true : 'cargando') : pageHasAviso(summary?.[pageDraftKey(edition.iso, p.number)], null) || avisos[p.id]!}
                        />
                      </span>
                    </button>
                    {onLayout && (() => {
                      const left = summary === undefined || summary === null ? 0 : pendingAds((adNames[p.id] ?? []).map(name => ({ id: name, name })), summary?.[pageDraftKey(edition.iso, p.number)]?.avisos).length;
                      return (
                        <div className="shrink-0 flex items-center gap-2">
                          {left > 0 && <Chip testid={`avisos-pendientes-${p.number}`} tone="text-orange-700 bg-orange-50 border-orange-300">{pendingAdsText(left)}</Chip>}
                          <button
                            data-testid={`layout-${p.number}`}
                            onClick={() => onLayout(p, edition)}
                            disabled={busy}
                            title="Colocar avisos y mover marcos de esta página"
                            className="flex items-center gap-1.5 px-3 rounded-lg bg-fuchsia-600 hover:bg-fuchsia-700 text-white text-sm font-semibold disabled:opacity-50"
                          >
                            <LayoutTemplate size={15} /> Maquetar
                          </button>
                        </div>
                      );
                    })()}
                  </div>
                ))}
              </div>
            )
          )}
        </>
      )}
    </div>
  );
};

export default EditionPicker;

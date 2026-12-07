import React, { useEffect, useState } from 'react';
import { Loader2, CalendarDays, FileText, AlertCircle } from 'lucide-react';
import { listFolders } from '../services/driveApi';
import { defaultEdition, listEditions, listPages, type EditionFolder, type PageFolder } from '../utils/editionFlow';
import { formatSpanishDate, isoToDate } from '../utils/folio';

interface Props {
  /** Carpeta que contiene las carpetas de edición (`JUEVES_2026_12_03`). */
  rootFolderId: string;
  /** Secciones que no se hacen con la app. */
  excluded: string[];
  onOpen: (page: PageFolder, edition: EditionFolder) => void;
  busy?: boolean;
}

const todayISO = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const editionLabel = (e: EditionFolder): string => {
  const d = isoToDate(e.iso);
  return d ? formatSpanishDate(d) : e.name;
};

/** Paso "Abrir página de la edición": fecha (por defecto la próxima edición) y páginas de esa fecha. */
const EditionPicker: React.FC<Props> = ({ rootFolderId, excluded, onOpen, busy }) => {
  const [editions, setEditions] = useState<EditionFolder[]>([]);
  const [editionId, setEditionId] = useState('');
  const [pages, setPages] = useState<PageFolder[]>([]);
  const [loadingEditions, setLoadingEditions] = useState(true);
  const [loadingPages, setLoadingPages] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoadingEditions(true);
    setError(null);
    listFolders(rootFolderId).then(folders => {
      if (!alive) return;
      const eds = listEditions(folders);
      setEditions(eds);
      setEditionId(defaultEdition(eds, todayISO())?.id ?? '');
    }).catch(err => { if (alive) setError(`No se pudieron leer las ediciones: ${err.message}`); })
      .finally(() => { if (alive) setLoadingEditions(false); });
    return () => { alive = false; };
  }, [rootFolderId]);

  useEffect(() => {
    if (!editionId) { setPages([]); return; }
    let alive = true;
    setLoadingPages(true);
    setError(null);
    listFolders(editionId).then(folders => { if (alive) setPages(listPages(folders, excluded)); })
      .catch(err => { if (alive) setError(`No se pudieron leer las páginas: ${err.message}`); })
      .finally(() => { if (alive) setLoadingPages(false); });
    return () => { alive = false; };
  }, [editionId, excluded]);

  const edition = editions.find(e => e.id === editionId);

  return (
    <div className="text-left border border-indigo-200 bg-indigo-50/60 rounded-xl p-4 mb-5" data-testid="edition-picker">
      <div className="flex items-center gap-2 mb-3">
        <CalendarDays size={18} className="text-indigo-600" />
        <h3 className="font-bold text-gray-900">Abrir página de la edición</h3>
      </div>
      {error && (
        <div className="mb-3 bg-red-50 text-red-600 text-sm p-2 rounded-lg flex items-center gap-2"><AlertCircle size={14} />{error}</div>
      )}
      {loadingEditions ? (
        <div className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="animate-spin" size={16} /> Buscando ediciones…</div>
      ) : editions.length === 0 ? (
        <p className="text-sm text-gray-500">No hay carpetas de edición (formato <code>JUEVES_2026_12_03</code>) en la carpeta configurada.</p>
      ) : (
        <>
          <label className="block text-xs font-bold text-gray-500 uppercase tracking-wide mb-1" htmlFor="edition-select">Edición</label>
          <select
            id="edition-select"
            aria-label="Edición"
            value={editionId}
            onChange={e => setEditionId(e.target.value)}
            disabled={busy}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm mb-3 bg-white"
          >
            {editions.map(e => <option key={e.id} value={e.id}>{editionLabel(e)}</option>)}
          </select>
          {loadingPages ? (
            <div className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="animate-spin" size={16} /> Cargando páginas…</div>
          ) : pages.length === 0 ? (
            <p className="text-sm text-gray-500">Esta edición no tiene páginas para la app.</p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2" data-testid="edition-pages">
              {pages.map(p => (
                <button
                  key={p.id}
                  data-testid={`page-${p.number}`}
                  onClick={() => edition && onOpen(p, edition)}
                  disabled={busy}
                  className="flex items-center gap-3 px-3 py-2 rounded-lg bg-white border border-gray-200 hover:border-indigo-400 hover:bg-indigo-50 text-left transition-colors disabled:opacity-50"
                >
                  <FileText size={16} className="text-indigo-500 shrink-0" />
                  <span className="font-black text-indigo-700 tabular-nums w-7">{String(p.number).padStart(2, '0')}</span>
                  <span className="text-sm font-medium text-gray-800 truncate">{p.section}</span>
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
};

export default EditionPicker;

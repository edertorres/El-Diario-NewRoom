import React, { useSyncExternalStore } from 'react';
import { RefreshCw, Loader2, FolderOpen, Download, AlertTriangle, X, CheckCircle } from 'lucide-react';
import type { LayoutDiff, PageContext } from '../utils/editionFlow';
import type { PageSync } from '../services/pageSync';
import { SaveIndicator } from './SaveIndicator';

interface Props {
  ctx: PageContext;
  /** Hay una maquetación más nueva (o, si la página aún no tiene, una recién aparecida) en la carpeta. */
  candidate: { name: string; modifiedTime?: string } | null;
  checking: boolean;
  updating: boolean;
  /** La página en el servidor (guardado automático y choques de versión). */
  sync: PageSync | null;
  /** Nombre de la plantilla de la galería cuando la página no usa una de la carpeta. */
  galleryName: string | null;
  message: string | null;
  report: (LayoutDiff & { file: string }) | null;
  onCheck: () => void;
  onUpdate: () => void;
  onDismissReport: () => void;
}

const fmt = (iso?: string): string => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? new Date(t).toLocaleString('es-CO', { dateStyle: 'short', timeStyle: 'short' }) : '';
};

/** Barra de la página abierta desde una carpeta: origen de la maquetación, revisión de versiones nuevas y guardado de la copia. */
/** Choques de versión: se conserva el texto propio y se ofrece elegir. */
const Conflicts: React.FC<{ sync: PageSync }> = ({ sync }) => {
  useSyncExternalStore(sync.subscribeStatus, sync.getSnapshot);
  const list = sync.getConflicts();
  if (list.length === 0) return null;
  return (
    <div className="space-y-2" data-testid="page-conflicts">
      {list.map(c => (
        <div key={c.label} className="bg-red-50 border border-red-300 text-red-900 rounded-xl px-4 py-2.5 flex flex-wrap items-center gap-3" data-testid={`conflict-${c.label}`}>
          <AlertTriangle size={16} className="shrink-0" />
          <span className="text-sm flex-1 min-w-[16rem]">
            <strong>{c.label}</strong>: {c.theirs.updated_by_name || c.theirs.updated_by || 'otra persona'} guardó esta nota mientras la editabas. Tu texto se conserva en pantalla.
          </span>
          <button onClick={() => sync.resolveConflict(c.label, 'mine')} data-testid={`conflict-mine-${c.label}`}
            className="px-3 py-1.5 text-xs font-bold bg-red-600 text-white rounded-lg hover:bg-red-700">Quedarme con el mío</button>
          <button onClick={() => sync.resolveConflict(c.label, 'theirs')} data-testid={`conflict-theirs-${c.label}`}
            className="px-3 py-1.5 text-xs font-bold bg-white border border-red-300 text-red-800 rounded-lg hover:bg-red-100">Usar el suyo</button>
        </div>
      ))}
    </div>
  );
};

const PageFolderBar: React.FC<Props> = ({ ctx, candidate, checking, updating, sync, galleryName, message, report, onCheck, onUpdate, onDismissReport }) => (
  <div className="mb-4 space-y-2" data-testid="page-bar">
    <div className="bg-white border border-indigo-200 rounded-xl px-4 py-2.5 flex flex-wrap items-center gap-x-4 gap-y-2">
      <div className="flex items-center gap-2 min-w-0">
        <FolderOpen size={16} className="text-indigo-600 shrink-0" />
        <span className="font-black text-indigo-700" data-testid="page-bar-title">{ctx.pageFolderName}</span>
        <span className="text-xs text-gray-500" data-testid="page-bar-edition">{ctx.editionName}</span>
      </div>
      <div className="text-xs text-gray-600 flex-1 min-w-0 truncate" data-testid="page-bar-source">
        {ctx.source
          ? <>Maquetación: <strong>{ctx.source.name}</strong>{ctx.source.modifiedTime ? ` (${fmt(ctx.source.modifiedTime)})` : ''}</>
          : galleryName ? <>Plantilla: <strong>{galleryName}</strong> (galería)</> : 'Esta página no tiene maquetación en la carpeta.'}
      </div>
      {sync && <SaveIndicator sync={sync} />}
      <button onClick={onCheck} disabled={checking || updating} data-testid="page-check"
        className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 disabled:opacity-50">
        {checking ? <Loader2 className="animate-spin" size={14} /> : <RefreshCw size={14} />}
        Revisar maquetación
      </button>
    </div>

    {message && <div className="text-xs text-gray-600 px-2" data-testid="page-bar-message">{message}</div>}
    {sync && <Conflicts sync={sync} />}

    {candidate && (
      <div className="bg-amber-50 border border-amber-300 text-amber-900 rounded-xl px-4 py-2.5 flex flex-wrap items-center gap-3" data-testid="page-update-offer">
        <AlertTriangle size={16} className="shrink-0" />
        <span className="text-sm flex-1">
          Hay una maquetación {ctx.source ? 'más nueva' : 'en la carpeta'}: <strong>{candidate.name}</strong>{candidate.modifiedTime ? ` (${fmt(candidate.modifiedTime)})` : ''}.
          {' '}Tu texto y tus fotos se conservan por etiqueta.
        </span>
        <button onClick={onUpdate} disabled={updating} data-testid="page-update"
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold bg-amber-600 text-white rounded-lg hover:bg-amber-700 disabled:opacity-50">
          {updating ? <Loader2 className="animate-spin" size={14} /> : <Download size={14} />}
          Actualizar maquetación
        </button>
      </div>
    )}

    {report && (
      <div className="bg-green-50 border border-green-300 text-green-900 rounded-xl px-4 py-3 text-sm" data-testid="page-update-report">
        <div className="flex items-start gap-2">
          <CheckCircle size={16} className="mt-0.5 shrink-0" />
          <div className="flex-1 space-y-1">
            <div className="font-bold">Maquetación actualizada ({report.file}). Tu texto y tus fotos se conservaron por etiqueta.</div>
            {report.vanished.length > 0 && (
              <div data-testid="report-vanished" className="text-amber-800">
                Etiquetas que ya no existen en la maquetación: <strong>{report.vanished.join(', ')}</strong>. Su texto sigue en el editor de texto (no se perdió) pero no sale en la página; muévelo a otra etiqueta o bórralo.
              </div>
            )}
            {report.resized.length > 0 && (
              <div data-testid="report-resized">
                Marcos que cambiaron de tamaño: {report.resized.map(r => `${r.label} (${r.from[0]}×${r.from[1]} → ${r.to[0]}×${r.to[1]} pt)`).join('; ')}. Su ajuste quedó obsoleto: vuelve a pulsar Ajustar si hace falta.
              </div>
            )}
            {report.added.length > 0 && <div data-testid="report-added">Marcos nuevos en la maquetación: {report.added.join(', ')}.</div>}
            {report.orphanPhotos.length > 0 && <div className="text-amber-800" data-testid="report-photos">Fotos sin marco en la nueva maquetación: {report.orphanPhotos.join(', ')}.</div>}
            {report.vanished.length + report.resized.length + report.added.length + report.orphanPhotos.length === 0 && <div>No cambió ningún marco con etiqueta.</div>}
          </div>
          <button onClick={onDismissReport} className="p-1 hover:bg-green-100 rounded" aria-label="Cerrar informe"><X size={14} /></button>
        </div>
      </div>
    )}
  </div>
);

export default PageFolderBar;

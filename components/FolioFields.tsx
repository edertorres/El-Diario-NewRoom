import React from 'react';
import { AlertCircle } from 'lucide-react';
import { FolioForm, formatSpanishDate, isoToDate } from '../utils/folio';

interface Props {
  value: FolioForm;
  onChange: (v: FolioForm) => void;
  /** Valores de la plantilla, mostrados como referencia/placeholder. */
  template?: { date: string; section: string; page: string } | null;
  /** Avisos visibles (p.ej. no se pudo leer la fecha de la carpeta). */
  warnings?: string[];
}

const FolioFields: React.FC<Props> = ({ value, onChange, template, warnings = [] }) => {
  const set = (k: keyof FolioForm) => (e: React.ChangeEvent<HTMLInputElement>) => onChange({ ...value, [k]: e.target.value });
  const d = isoToDate(value.date);
  const input = 'w-full px-3 py-2 rounded-lg border border-gray-300 text-sm focus:border-indigo-500 outline-none';
  return (
    <div className="border border-indigo-100 bg-indigo-50/40 rounded-lg p-4">
      <div className="font-semibold text-gray-700 mb-3 text-sm">Folio (fecha, sección y número de página)</div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <label className="text-xs text-gray-600">
          Fecha
          <input type="date" value={value.date} onChange={set('date')} className={input} />
          <span className="block mt-1 text-[11px] text-gray-500">
            {d ? formatSpanishDate(d) : template?.date ? `Plantilla: ${template.date}` : 'Sin cambios'}
          </span>
        </label>
        <label className="text-xs text-gray-600">
          Sección
          <input type="text" value={value.section} onChange={set('section')} placeholder={template?.section || ''} className={input} />
        </label>
        <label className="text-xs text-gray-600">
          Nº de página
          <input type="number" min={1} value={value.page} onChange={set('page')} placeholder={template?.page || ''} className={input} />
        </label>
      </div>
      <p className="mt-2 text-[11px] text-gray-500">Los campos vacíos conservan el valor de la plantilla.</p>
      {warnings.map(w => (
        <div key={w} className="mt-2 flex items-start gap-2 text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-3 py-2">
          <AlertCircle size={14} className="mt-0.5 shrink-0" /><span>{w}</span>
        </div>
      ))}
    </div>
  );
};

export default FolioFields;

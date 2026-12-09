import React, { useSyncExternalStore } from 'react';
import { Check, CloudOff, Loader2, AlertTriangle } from 'lucide-react';
import { saveStatusText, type PageSync } from '../services/pageSync';

/** Estado del guardado automático de la página: "Guardado ✓", "Guardando…", "Sin conexión: se guardará al volver". */
export const SaveIndicator: React.FC<{ sync: PageSync; className?: string; /** Muestra los botones para resolver un choque de versión (en el editor, donde la barra de la página queda tapada). */ actions?: boolean }> = ({ sync, className = '', actions = false }) => {
    const snap = useSyncExternalStore(sync.subscribeStatus, sync.getSnapshot);
    const text = saveStatusText(snap);
    const tone = snap.status === 'saved' ? 'text-emerald-700' : snap.status === 'pending' || snap.status === 'saving' ? 'text-gray-500' : snap.status === 'offline' ? 'text-amber-700' : 'text-red-600';
    const conflicts = actions && snap.status === 'conflict' ? sync.getConflicts() : [];
    return (
        <span className="inline-flex items-center gap-2">
        <span data-testid="save-status" data-status={snap.status} role="status" aria-live="polite" title={text}
            className={`inline-flex items-center gap-1.5 text-xs font-bold whitespace-nowrap ${tone} ${className}`}>
            {snap.status === 'saved' ? <Check size={13} /> : snap.status === 'pending' || snap.status === 'saving' ? <Loader2 size={13} className="animate-spin" />
                : snap.status === 'offline' ? <CloudOff size={13} /> : <AlertTriangle size={13} />}
            {text}
        </span>
        {conflicts.map(c => (
            <span key={c.label} className="inline-flex items-center gap-1" title={`${c.theirs.updated_by_name || c.theirs.updated_by || 'Otra persona'} guardó ${c.label} mientras la editabas`}>
                <button type="button" onClick={() => sync.resolveConflict(c.label, 'mine')} data-testid={`toolbar-conflict-mine-${c.label}`}
                    className="px-2 py-1 text-[11px] font-bold bg-red-600 text-white rounded-md hover:bg-red-700">Quedarme con el mío</button>
                <button type="button" onClick={() => sync.resolveConflict(c.label, 'theirs')} data-testid={`toolbar-conflict-theirs-${c.label}`}
                    className="px-2 py-1 text-[11px] font-bold bg-white border border-red-300 text-red-800 rounded-md hover:bg-red-50">Usar el suyo</button>
            </span>
        ))}
        </span>
    );
};

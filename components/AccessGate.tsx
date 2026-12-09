import React, { useState } from 'react';
import { Clock, Ban, Loader2, RefreshCw } from 'lucide-react';
import type { Me } from '../services/pagesApi';

interface Props {
  me: Me;
  /** Vuelve a leer /me; devuelve cuando termina. */
  onRecheck: () => Promise<void>;
}

/** Pantalla para quien entró con Google pero aún no tiene acceso: pendiente de aprobación o desactivado. */
const AccessGate: React.FC<Props> = ({ me, onRecheck }) => {
  const [busy, setBusy] = useState(false);
  const disabled = me.status === 'desactivado';
  const recheck = async () => { setBusy(true); try { await onRecheck(); } finally { setBusy(false); } };
  return (
    <div className="max-w-md mx-auto mt-16 bg-white rounded-2xl shadow-xl border border-gray-200 p-10 text-center" data-testid="access-gate" data-status={me.status}>
      <div className={`mx-auto h-16 w-16 rounded-full flex items-center justify-center mb-5 ${disabled ? 'bg-red-50' : 'bg-amber-50'}`}>
        {disabled ? <Ban className="text-red-600" size={28} /> : <Clock className="text-amber-600" size={28} />}
      </div>
      <h2 className="text-xl font-bold text-gray-900 mb-2" data-testid="access-gate-title">
        {disabled ? 'Tu acceso está desactivado' : 'Tu acceso está pendiente de aprobación'}
      </h2>
      <p className="text-sm text-gray-600 mb-1">Sesión iniciada como</p>
      <p className="font-semibold text-gray-900 mb-4" data-testid="access-gate-email">{me.email}</p>
      <p className="text-sm text-gray-500 mb-6">
        {disabled ? 'Un administrador desactivó tu cuenta. Si crees que es un error, habla con él.' : 'Un administrador debe aprobar tu cuenta antes de que puedas usar la app. Cuando lo haga, pulsa el botón.'}
      </p>
      <button
        onClick={() => void recheck()}
        disabled={busy}
        data-testid="access-recheck"
        className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold disabled:opacity-60"
      >
        {busy ? <Loader2 className="animate-spin" size={16} /> : <RefreshCw size={16} />} Volver a comprobar
      </button>
    </div>
  );
};

export default AccessGate;

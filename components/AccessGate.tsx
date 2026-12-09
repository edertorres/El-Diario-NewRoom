import React, { useState } from 'react';
import { Clock, Ban, Loader2, RefreshCw, UserX, LogOut } from 'lucide-react';
import type { Me } from '../services/pagesApi';
import { googleAuth } from '../services/googleAuth';

interface Props {
  me: Me;
  /** Vuelve a leer /me; devuelve cuando termina. */
  onRecheck: () => Promise<void>;
}

/** Pantalla para quien entró con Google pero no tiene acceso: no registrado, pendiente de aprobación (altas antiguas) o desactivado. */
const AccessGate: React.FC<Props> = ({ me, onRecheck }) => {
  const [busy, setBusy] = useState(false);
  const disabled = me.status === 'desactivado';
  const notRegistered = me.status === 'no_registrado';
  const recheck = async () => { setBusy(true); try { await onRecheck(); } finally { setBusy(false); } };
  const switchAccount = () => { googleAuth.signOut(); googleAuth.signIn(); };
  const admins = me.admins ?? [];
  const title = notRegistered ? 'No tienes acceso a la redacción' : disabled ? 'Tu acceso está desactivado' : 'Tu acceso está pendiente de aprobación';
  return (
    <div className="max-w-md mx-auto mt-16 bg-white rounded-2xl shadow-xl border border-gray-200 p-10 text-center" data-testid="access-gate" data-status={me.status}>
      <div className={`mx-auto h-16 w-16 rounded-full flex items-center justify-center mb-5 ${disabled || notRegistered ? 'bg-red-50' : 'bg-amber-50'}`}>
        {disabled ? <Ban className="text-red-600" size={28} /> : notRegistered ? <UserX className="text-red-600" size={28} /> : <Clock className="text-amber-600" size={28} />}
      </div>
      <h2 className="text-xl font-bold text-gray-900 mb-2" data-testid="access-gate-title">{title}</h2>
      <p className="text-sm text-gray-600 mb-1">Sesión iniciada como</p>
      <p className="font-semibold text-gray-900 mb-4" data-testid="access-gate-email">{me.email}</p>
      <p className="text-sm text-gray-500 mb-4">
        {notRegistered ? 'Pide al administrador que te dé de alta con este correo. Cuando lo haga, pulsa el botón.'
          : disabled ? 'Un administrador desactivó tu cuenta. Si crees que es un error, habla con él.'
          : 'Un administrador debe aprobar tu cuenta antes de que puedas usar la app. Cuando lo haga, pulsa el botón.'}
      </p>
      {notRegistered && (
        <div className="mb-6 text-sm" data-testid="access-gate-admins">
          {admins.length > 0 ? (
            <>
              <p className="text-gray-600 mb-1">Administradores a quienes pedirlo:</p>
              <ul className="space-y-0.5">
                {admins.map(a => <li key={a}><a href={`mailto:${a}`} className="font-semibold text-indigo-700 hover:underline" data-testid="access-gate-admin">{a}</a></li>)}
              </ul>
            </>
          ) : <p className="text-gray-500">Habla con quien administre la app.</p>}
        </div>
      )}
      <div className="flex flex-col items-center gap-2">
        <button
          onClick={() => void recheck()}
          disabled={busy}
          data-testid="access-recheck"
          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-semibold disabled:opacity-60"
        >
          {busy ? <Loader2 className="animate-spin" size={16} /> : <RefreshCw size={16} />} Volver a comprobar
        </button>
        {notRegistered && (
          <button onClick={switchAccount} data-testid="access-switch"
            className="inline-flex items-center gap-2 px-5 py-2 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50 text-sm font-semibold">
            <LogOut size={14} /> Cerrar sesión / Entrar con otra cuenta
          </button>
        )}
      </div>
    </div>
  );
};

export default AccessGate;

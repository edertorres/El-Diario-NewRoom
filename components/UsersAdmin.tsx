import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Users, Loader2, AlertCircle, ArrowLeft, User as UserIcon, History, UserPlus } from 'lucide-react';
import { usersApi, type AddUsersResult, type AppUser, type AuditEntry } from '../services/usersApi';
import type { UserRole, UserStatus } from '../services/pagesApi';

interface Props {
  /** Correo de quien administra (no puede quitarse el rol ni desactivarse). */
  selfEmail: string;
  onClose: () => void;
  /** Avisa del número de pendientes cada vez que se recarga la lista (contador de la cabecera). */
  onPending?: (n: number) => void;
}

type Tab = UserStatus | 'registro';
const ROLES: UserRole[] = ['redactor', 'maquetador', 'admin'];
const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'pendiente', label: 'Pendientes' }, { id: 'activo', label: 'Activos' }, { id: 'desactivado', label: 'Desactivados' }, { id: 'registro', label: 'Registro de cambios' },
];

const fmt = (t: number | null | undefined): string =>
  t ? new Date(t * 1000).toLocaleString('es', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'nunca';

const sectionsToText = (s: string[]) => s.join(', ');
const textToSections = (t: string) => t.split(',').map(x => x.trim()).filter(Boolean);
/** Correos pegados por línea, coma, punto y coma o espacio. */
const textToEmails = (t: string) => t.split(/[\s,;]+/).map(x => x.trim()).filter(Boolean);

const AddUsers: React.FC<{ onDone: () => Promise<void>; onClose: () => void }> = ({ onDone, onClose }) => {
  const [text, setText] = useState('');
  const [role, setRole] = useState<UserRole>('redactor');
  const [sections, setSections] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AddUsersResult | null>(null);
  const count = textToEmails(text).length;
  const submit = async () => {
    setBusy(true); setError(null);
    try {
      setResult(await usersApi.add(textToEmails(text), role, textToSections(sections)));
      await onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo dar de alta');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="bg-white border border-indigo-200 rounded-lg p-4 mb-4 space-y-3" data-testid="add-users">
      <h3 className="font-bold text-gray-900 text-sm">Añadir usuarios</h3>
      {result ? (
        <div className="space-y-1 text-sm" data-testid="add-users-result">
          <p className="text-emerald-700" data-testid="add-created">Creados ({result.created.length}){result.created.length > 0 && `: ${result.created.map(u => u.email).join(', ')}`}</p>
          <p className="text-gray-600" data-testid="add-existing">Ya existían ({result.existing.length}){result.existing.length > 0 && `: ${result.existing.join(', ')}`}</p>
          <p className={result.invalid.length > 0 ? 'text-red-600' : 'text-gray-600'} data-testid="add-invalid">Inválidos ({result.invalid.length}){result.invalid.length > 0 && `: ${result.invalid.join(', ')}`}</p>
          <div className="flex gap-2 pt-2">
            <button onClick={() => { setResult(null); setText(result.invalid.join('\n')); }} data-testid="add-more" className="px-3 py-1.5 rounded-md border border-gray-300 text-gray-700 text-xs font-semibold hover:bg-gray-50">Añadir más</button>
            <button onClick={onClose} data-testid="add-close" className="px-3 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold">Cerrar</button>
          </div>
        </div>
      ) : (
        <>
          <textarea value={text} onChange={e => setText(e.target.value)} rows={4} data-testid="add-emails" aria-label="Correos a añadir"
            placeholder="Pega los correos, uno por línea o separados por coma o punto y coma"
            className="w-full text-sm border border-gray-200 rounded-md px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-indigo-400" />
          <div className="flex flex-wrap items-center gap-3">
            <label className="text-xs text-gray-600 flex items-center gap-2">Rol
              <select value={role} onChange={e => setRole(e.target.value as UserRole)} data-testid="add-role" className="text-sm border border-gray-200 rounded-md px-2 py-1 capitalize">
                {ROLES.map(r => <option key={r} value={r}>{r}</option>)}
              </select>
            </label>
            <input value={sections} onChange={e => setSections(e.target.value)} data-testid="add-sections" aria-label="Secciones (opcional)" placeholder="Secciones (opcional): Deportes, Política"
              className="flex-1 min-w-48 text-xs border border-gray-200 rounded-md px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-indigo-400" />
          </div>
          {error && <div className="bg-red-50 text-red-600 text-xs p-2 rounded-md" data-testid="add-error">{error}</div>}
          <div className="flex gap-2">
            <button disabled={busy || count === 0} onClick={() => void submit()} data-testid="add-confirm"
              className="px-3 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold disabled:opacity-50 flex items-center gap-1.5">
              {busy && <Loader2 className="animate-spin" size={12} />} Añadir{count > 0 ? ` (${count})` : ''}
            </button>
            <button onClick={onClose} data-testid="add-cancel" className="px-3 py-1.5 rounded-md border border-gray-300 text-gray-700 text-xs font-semibold hover:bg-gray-50">Cancelar</button>
          </div>
        </>
      )}
    </div>
  );
};

const SectionsInput: React.FC<{ user: AppUser; disabled: boolean; onSave: (s: string[]) => void }> = ({ user, disabled, onSave }) => {
  const [text, setText] = useState(sectionsToText(user.sections));
  useEffect(() => setText(sectionsToText(user.sections)), [user.sections]);
  const commit = () => {
    const next = textToSections(text);
    if (sectionsToText(next) !== sectionsToText(user.sections)) onSave(next);
  };
  return (
    <input
      value={text}
      disabled={disabled}
      onChange={e => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
      placeholder="Secciones (opcional): Deportes, Política"
      aria-label={`Secciones de ${user.email}`}
      data-testid={`sections-${user.email}`}
      className="w-full text-xs border border-gray-200 rounded-md px-2 py-1 focus:outline-none focus:ring-1 focus:ring-indigo-400 disabled:bg-gray-50"
    />
  );
};

/** Pantalla "Usuarios" (solo admin): dar de alta, quitar a quien no ha entrado, aprobar los pendientes antiguos, cambiar rol, desactivar o reactivar, secciones y registro de cambios. */
const UsersAdmin: React.FC<Props> = ({ selfEmail, onClose, onPending }) => {
  const [users, setUsers] = useState<AppUser[]>([]);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [tab, setTab] = useState<Tab>('pendiente');
  const [loading, setLoading] = useState(true);
  const [busyEmail, setBusyEmail] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    try {
      const [list, log] = await Promise.all([usersApi.list(), usersApi.audit()]);
      setUsers(list.users);
      setAudit(log);
      onPending?.(list.users.filter(u => u.status === 'pendiente').length);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo leer la lista de usuarios');
    } finally {
      setLoading(false);
    }
  }, [onPending]);
  useEffect(() => { void load(); }, [load]);

  const counts = useMemo(() => {
    const c: Record<UserStatus, number> = { pendiente: 0, activo: 0, desactivado: 0 };
    for (const u of users) c[u.status]++;
    return c;
  }, [users]);

  const change = async (u: AppUser, body: { role?: UserRole; status?: UserStatus; sections?: string[] }) => {
    setBusyEmail(u.email);
    try {
      await usersApi.patch(u.email, body);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo guardar el cambio');
    } finally {
      setBusyEmail(null);
    }
  };

  const remove = async (u: AppUser) => {
    if (!window.confirm(`¿Quitar a ${u.email}? Nunca ha entrado; se borra de la lista.`)) return;
    setBusyEmail(u.email);
    try {
      await usersApi.remove(u.email);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo quitar al usuario');
    } finally {
      setBusyEmail(null);
    }
  };

  const shown = tab === 'registro' ? [] : users.filter(u => u.status === tab);
  const nameOf = (email: string) => users.find(u => u.email === email)?.name ?? email;

  return (
    <div className="max-w-5xl mx-auto" data-testid="users-admin">
      <div className="flex items-center gap-3 mb-4">
        <button onClick={onClose} data-testid="users-close" className="flex items-center gap-1.5 text-sm font-semibold text-indigo-700 hover:text-indigo-900">
          <ArrowLeft size={16} /> Volver
        </button>
        <h2 className="text-xl font-bold text-gray-900 flex items-center gap-2"><Users size={20} className="text-indigo-600" /> Usuarios</h2>
        <button onClick={() => setAdding(a => !a)} data-testid="users-add" className="ml-auto flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold">
          <UserPlus size={15} /> Añadir usuarios
        </button>
      </div>
      {adding && <AddUsers onDone={load} onClose={() => setAdding(false)} />}
      {error && <div className="mb-3 bg-red-50 text-red-600 text-sm p-2 rounded-lg flex items-center gap-2" data-testid="users-error"><AlertCircle size={14} />{error}</div>}
      <div className="flex gap-1 border-b border-gray-200 mb-4" role="tablist">
        {TABS.map(t => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            data-testid={`users-tab-${t.id}`}
            onClick={() => setTab(t.id)}
            className={`px-4 py-2 text-sm font-semibold border-b-2 -mb-px flex items-center gap-2 ${tab === t.id ? 'border-indigo-600 text-indigo-700' : 'border-transparent text-gray-500 hover:text-gray-800'}`}
          >
            {t.id === 'registro' && <History size={14} />}
            {t.label}
            {t.id !== 'registro' && (
              <span data-testid={`users-count-${t.id}`} className={`text-xs rounded-full px-2 py-0.5 ${t.id === 'pendiente' && counts.pendiente > 0 ? 'bg-amber-500 text-white' : 'bg-gray-100 text-gray-600'}`}>{counts[t.id]}</span>
            )}
          </button>
        ))}
      </div>
      {loading ? (
        <div className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="animate-spin" size={16} /> Cargando usuarios…</div>
      ) : tab === 'registro' ? (
        audit.length === 0 ? <p className="text-sm text-gray-500">Aún no hay cambios.</p> : (
          <table className="w-full text-sm bg-white border border-gray-200 rounded-lg overflow-hidden" data-testid="users-audit">
            <thead className="bg-gray-50 text-left text-xs text-gray-500 uppercase">
              <tr><th className="px-3 py-2">Cuándo</th><th className="px-3 py-2">Quién</th><th className="px-3 py-2">A quién</th><th className="px-3 py-2">Cambio</th></tr>
            </thead>
            <tbody>
              {audit.map(a => (
                <tr key={a.id} className="border-t border-gray-100">
                  <td className="px-3 py-1.5 text-gray-500 whitespace-nowrap">{fmt(a.at)}</td>
                  <td className="px-3 py-1.5">{a.actor === 'sistema' ? 'sistema' : nameOf(a.actor)}</td>
                  <td className="px-3 py-1.5">{nameOf(a.target)}</td>
                  <td className="px-3 py-1.5"><strong>{a.field}</strong>: {a.old ? <span className="text-gray-500">{a.old}</span> : <em className="text-gray-400">vacío</em>} → {a.new || <em className="text-gray-400">vacío</em>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )
      ) : shown.length === 0 ? (
        <p className="text-sm text-gray-500" data-testid="users-empty">{tab === 'pendiente' ? 'No hay solicitudes pendientes.' : 'No hay usuarios en esta lista.'}</p>
      ) : (
        <div className="space-y-2" data-testid={`users-list-${tab}`}>
          {shown.map(u => {
            const self = u.email === selfEmail;
            const busy = busyEmail === u.email;
            return (
              <div key={u.email} className="bg-white border border-gray-200 rounded-lg p-3 flex flex-col gap-2" data-testid={`user-${u.email}`}>
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-full bg-indigo-100 flex items-center justify-center shrink-0 overflow-hidden">
                    {u.picture ? <img src={u.picture} alt="" className="w-9 h-9 rounded-full" referrerPolicy="no-referrer" /> : <UserIcon size={16} className="text-indigo-600" />}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold text-gray-900 truncate">{u.name}{self && <span className="ml-2 text-xs text-gray-400">(tú)</span>}</div>
                    <div className="text-xs text-gray-500 truncate">{u.email}</div>
                  </div>
                  <div className="text-xs text-gray-500 text-right shrink-0">
                    <div data-testid={`last-access-${u.email}`}>{u.last_access ? `Último acceso: ${fmt(u.last_access)}` : 'aún no ha entrado'}</div>
                    {u.approved_by && <div>Aprobado por {u.approved_by === 'sistema' ? 'sistema' : nameOf(u.approved_by)}</div>}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {u.status === 'pendiente' && (
                      <>
                        <span className="text-xs text-gray-500">Aprobar como</span>
                        {ROLES.map(r => (
                          <button key={r} disabled={busy} onClick={() => void change(u, { status: 'activo', role: r })} data-testid={`approve-${r}-${u.email}`}
                            className="px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold disabled:opacity-50 capitalize">{r}</button>
                        ))}
                      </>
                    )}
                    {u.status === 'activo' && (
                      <>
                        <select value={u.role} disabled={busy || self} onChange={e => void change(u, { role: e.target.value as UserRole })} aria-label={`Rol de ${u.email}`} data-testid={`role-${u.email}`}
                          className="text-sm border border-gray-200 rounded-md px-2 py-1 capitalize disabled:bg-gray-50">
                          {ROLES.map(r => <option key={r} value={r}>{r}</option>)}
                        </select>
                        <button disabled={busy || self} onClick={() => void change(u, { status: 'desactivado' })} data-testid={`disable-${u.email}`}
                          title={self ? 'No puedes desactivarte a ti mismo' : undefined}
                          className="px-2.5 py-1 rounded-md border border-red-200 text-red-600 hover:bg-red-50 text-xs font-semibold disabled:opacity-40">Desactivar</button>
                      </>
                    )}
                    {u.status === 'desactivado' && (
                      <button disabled={busy} onClick={() => void change(u, { status: 'activo' })} data-testid={`reactivate-${u.email}`}
                        className="px-2.5 py-1 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold disabled:opacity-50">Reactivar como {u.role}</button>
                    )}
                    {!u.last_access && (
                      <button disabled={busy || self} onClick={() => void remove(u)} data-testid={`remove-${u.email}`} title="Nunca ha entrado: se puede quitar (por ejemplo, un correo mal escrito)"
                        className="px-2.5 py-1 rounded-md border border-gray-300 text-gray-700 hover:bg-gray-50 text-xs font-semibold disabled:opacity-40">Quitar</button>
                    )}
                    {busy && <Loader2 className="animate-spin text-gray-400" size={14} />}
                  </div>
                </div>
                <SectionsInput user={u} disabled={busy} onSave={s => void change(u, { sections: s })} />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default UsersAdmin;

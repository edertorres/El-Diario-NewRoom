/** Cliente HTTP de las páginas en el servidor (`preview-service/pages_store.py`), con el token de Google de la sesión. */
import { getApiUrl } from './previewApi';
import { googleAuth } from './googleAuth';
import {
    ApiError, type PageChanges, type PageMetaPut, type PageRecord, type PagesApi, type RemoteImage, type RemoteLock, type RemoteStory,
} from './pageSync';

const enc = encodeURIComponent;

/** Se dispara cuando el servidor responde 403 por cuenta pendiente, desactivada o no registrada. */
export const ACCESS_CHANGED_EVENT = 'idml-access-changed';

export async function request(method: string, path: string, opts: { json?: unknown; form?: FormData; keepalive?: boolean } = {}): Promise<Response> {
    const token = googleAuth.getAccessToken();
    if (!token) throw new ApiError('Inicia sesión con Google para usar las páginas del servidor.', 401, { message: 'Sin sesión de Google' });
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    let body: BodyInit | undefined;
    if (opts.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.json); }
    else if (opts.form) body = opts.form;
    let resp: Response;
    try {
        resp = await fetch(`${getApiUrl()}${path}`, { method, headers, body, keepalive: opts.keepalive });
    } catch {
        throw new ApiError('Sin conexión con el servidor', 0);
    }
    if (!resp.ok) {
        let detail: any;
        try { detail = (await resp.json())?.detail; } catch { /* sin cuerpo JSON */ }
        if (resp.status === 403 && (detail?.code === 'account_pending' || detail?.code === 'account_disabled' || detail?.code === 'account_not_registered') && typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent(ACCESS_CHANGED_EVENT)); // la sesión perdió el acceso a mitad de uso: la app vuelve a leer /me
        }
        const msg = typeof detail === 'string' ? detail : detail?.message ?? `Error ${resp.status} del servidor`;
        throw new ApiError(msg, resp.status, typeof detail === 'string' ? { message: detail } : detail);
    }
    return resp;
}

const page = (key: string) => `/pages/${enc(key)}`;

export const pagesApi: PagesApi & {
    summary(iso: string): Promise<EditionSummary>;
    me(): Promise<Me>;
} = {
    async getPage(key) { return (await request('GET', page(key))).json() as Promise<PageRecord>; },
    async putPage(key, meta: PageMetaPut) { return (await request('PUT', page(key), { json: meta })).json() as Promise<PageRecord>; },
    async putStory(key, label, body) { return (await request('PUT', `${page(key)}/stories/${enc(label)}`, { json: body })).json() as Promise<RemoteStory>; },
    async lock(key, label) { return (await request('POST', `${page(key)}/locks/${enc(label)}`)).json() as Promise<RemoteLock>; },
    async unlock(key, label, keepalive) { await request('DELETE', `${page(key)}/locks/${enc(label)}`, { keepalive }); },
    async changes(key, since) { return (await request('GET', `${page(key)}/changes?since=${since}`)).json() as Promise<PageChanges>; },
    async uploadImage(key, label, file) {
        const form = new FormData();
        form.append('file', file, file.name);
        return (await request('POST', `${page(key)}/images/${enc(label)}`, { form })).json() as Promise<RemoteImage>;
    },
    async downloadImage(key, label) { return (await request('GET', `${page(key)}/images/${enc(label)}`)).blob(); },
    async deleteImage(key, label) { await request('DELETE', `${page(key)}/images/${enc(label)}`); },
    async markSent(key) { return (await request('POST', `${page(key)}/sent`)).json() as Promise<PageRecord>; },
    async summary(iso) { return (await request('GET', `/editions/${enc(iso)}/summary`)).json() as Promise<EditionSummary>; },
    async me() { return (await request('GET', '/me')).json() as Promise<Me>; },
};

export type UserRole = 'redactor' | 'maquetador' | 'admin';
export type UserStatus = 'pendiente' | 'activo' | 'desactivado';
/** Lo que ve `/me`: además de los estados guardados, `no_registrado` (entró con Google sin que un admin lo diera de alta; no existe en la tabla). */
export type AccessStatus = UserStatus | 'no_registrado';

/** Quién es y qué puede hacer, según el servidor. `roles` incluye los inferiores (admin = redactor + maquetador + admin) y va vacío si la cuenta no está activa. */
export interface Me { email: string; name: string; picture?: string | null; role: UserRole; status: AccessStatus; roles: UserRole[]; sections: string[];
    /** Solo con `no_registrado`: correos de los administradores activos, a quien pedir el alta. */
    admins?: string[] }

export interface PageSummary {
    key: string;
    number: string;
    has_content: boolean;
    /** Nombres de quienes tienen una nota bloqueada o escribieron hace poco. */
    editing: string[];
    sent_at: number | null;
    sent_by: string | null;
    /** Hay cambios posteriores al último envío (o nunca se envió y hay contenido). */
    unsent: boolean;
    con_aviso: boolean;
    /** Avisos colocados por el maquetador (nombres de archivo). */
    avisos: string[];
    updated_at: number | null;
    updated_by: string | null;
    template_source: 'carpeta' | 'galeria' | null;
}
export interface EditionSummary { iso: string; pages: PageSummary[]; server_time: number }

/**
 * Cliente del modo maquetador (`preview-service`: /layout/open, /layout/{job}/apply, /layout/{job}/export; solo MAQUETADOR_EMAILS).
 *
 * Una sesión guarda la plantilla y los avisos en memoria: el servidor reproduce desde ahí la lista COMPLETA de operaciones en cada
 * cambio (deshacer = mandar la lista sin la última) y, si su job expiró (410), la sesión vuelve a abrirlo sola con lo que tiene.
 */
import { getApiUrl } from './previewApi';
import { googleAuth } from './googleAuth';
import { listFilesInFolder, downloadFile } from './driveApi';
import { ApiError } from './pageSync';
import { adFiles } from '../utils/editionFlow';
import type { LayoutOp, Rect } from '../utils/layoutMath';

export interface LayoutGeo {
    width: number; height: number;
    /** Área útil [x0, y0, x1, y1] (dentro de los márgenes). */
    area: Rect;
    gutter: number; grid: number; gridOrigin: number;
    /** Columnas comerciales [x0, x1]. */
    columns: Array<[number, number]>;
    /** Bordes verticales a los que se ajusta un marco. */
    edges: number[];
    /** Lado exterior de la página: derecha en las impares, izquierda en las pares. */
    outer: 'left' | 'right';
}
export interface LayoutFrame {
    /** Número de marco (plantilla) o `ad:<archivo>` (aviso nuevo). */
    ref: string;
    id: number;
    label: string;
    kind: string;
    rect: Rect;
    ad: boolean;
    file?: string | null;
    /** El aviso lo tapa y no se pudo acortar: lo decide el maquetador. */
    review: boolean;
}
export interface AdProposal { cols: number; width: number; height: number; scale: number; note: string | null }
export interface LayoutAd {
    file: string; label: string; kind: 'pdf' | 'image';
    /** Medida física original en pt. */
    w: number; h: number;
    placed: boolean; ref: string | null; cols: number | null;
    proposal: AdProposal;
}
export interface LayoutReview { ref: string; label: string; reason: string }
export interface LayoutOverset { label: string; lines: number; chars: number }
export interface LayoutResult {
    jobId: string;
    rev: number;
    page: { png: string; pxWidth: number; pxHeight: number; width: number; height: number };
    geo: LayoutGeo;
    frames: LayoutFrame[];
    ads: LayoutAd[];
    reviews: LayoutReview[];
    /** Diferencias de tamaño del aviso ("el aviso se reduce un 8 %") y avisos que no caben en su franja. */
    notes: string[];
    overset: LayoutOverset[];
    warnings: string[];
    thumbs?: Record<string, string>;
}

const token = (): string => {
    const t = googleAuth.getAccessToken();
    if (!t) throw new ApiError('Inicia sesión con Google para usar el modo maquetador.', 401, { message: 'Sin sesión de Google' });
    return t;
};

async function post(path: string, form: FormData, signal?: AbortSignal): Promise<Response> {
    let resp: Response;
    try {
        resp = await fetch(`${getApiUrl()}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token()}` }, body: form, signal });
    } catch (e) {
        if ((e as Error)?.name === 'AbortError') throw e;
        throw new ApiError('Sin conexión con el servidor', 0);
    }
    if (!resp.ok) {
        let detail: any;
        try { detail = (await resp.json())?.detail; } catch { /* sin cuerpo JSON */ }
        const msg = typeof detail === 'string' ? detail : detail?.message ?? `Error ${resp.status} del servidor`;
        throw new ApiError(msg, resp.status, typeof detail === 'string' ? { message: detail } : detail);
    }
    return resp;
}

export interface AdBlob { name: string; blob: Blob }

export class LayoutSession {
    private jobId = '';
    constructor(
        private readonly template: Blob,
        private readonly ads: AdBlob[],
        private readonly pageKey: string,
        private readonly scale = 1.5,
    ) {}

    /** Abre la sesión en el servidor. Devuelve el render y la geometría de la plantilla tal como está. */
    async open(signal?: AbortSignal): Promise<LayoutResult> {
        const form = new FormData();
        form.append('template', this.template, 'plantilla.designcraft');
        for (const a of this.ads) form.append('ads', a.blob, a.name);
        form.append('page_key', this.pageKey);
        form.append('scale', String(this.scale));
        const r = (await (await post('/layout/open', form, signal)).json()) as LayoutResult;
        this.jobId = r.jobId;
        return r;
    }

    /** Aplica la lista completa de operaciones. Si la sesión expiró en el servidor la reabre y repite. */
    async apply(ops: LayoutOp[], signal?: AbortSignal): Promise<LayoutResult> {
        if (!this.jobId) await this.open(signal);
        const send = async () => {
            const form = new FormData();
            form.append('ops', JSON.stringify(ops));
            form.append('scale', String(this.scale));
            return (await (await post(`/layout/${this.jobId}/apply`, form, signal)).json()) as LayoutResult;
        };
        try {
            return await send();
        } catch (e) {
            if (e instanceof ApiError && e.status === 410) { await this.open(signal); return send(); }
            throw e;
        }
    }

    /** El .designcraft con las operaciones aplicadas (avisos incrustados) y los nombres de los avisos colocados. */
    async exportDesigncraft(ops: LayoutOp[]): Promise<{ blob: Blob; ads: string[] }> {
        const send = async () => {
            const form = new FormData();
            form.append('ops', JSON.stringify(ops));
            return post(`/layout/${this.jobId}/export`, form);
        };
        if (!this.jobId) await this.open();
        let resp: Response;
        try {
            resp = await send();
        } catch (e) {
            if (e instanceof ApiError && e.status === 410) { await this.open(); resp = await send(); } else throw e;
        }
        let ads: string[] = [];
        try { ads = JSON.parse(resp.headers.get('X-Layout-Ads') || '[]'); } catch { /* sin cabecera */ }
        return { blob: await resp.blob(), ads };
    }
}

/** Descarga de Drive los avisos (`AVISO…pdf|jpg|png`) de la carpeta de la página. */
export const loadFolderAds = async (pageFolderId: string): Promise<{ ads: AdBlob[]; failed: string[] }> => {
    const files = adFiles(await listFilesInFolder(pageFolderId));
    const ads: AdBlob[] = [];
    const failed: string[] = [];
    await Promise.all(files.map(async f => {
        try { ads.push({ name: f.name, blob: await downloadFile(f.id) }); } catch { failed.push(f.name); }
    }));
    ads.sort((a, b) => a.name.localeCompare(b.name, 'es'));
    return { ads, failed: failed.sort() };
};

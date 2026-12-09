/**
 * La página vive en el servidor: guardado automático por nota, bloqueo al enfocar, sondeo de cambios, cola sin conexión y fotos.
 *
 * Esta clase no toca la red ni el DOM directamente (usa un `PagesApi` inyectable), así que se prueba con `npx tsx` contra un
 * servidor falso (tests/pageSync.test.ts). El cliente HTTP real está en `services/pagesApi.ts`.
 *
 * Reglas:
 *  - cada nota (etiqueta normalizada) tiene `version`; un guardado manda `base_version`. 409 = alguien más guardó: se conserva
 *    el texto propio, se guarda el ajeno y se ofrece elegir (`resolveConflict`). 423 = nota bloqueada por otra persona.
 *  - el bloqueo se toma al enfocar la nota (`setActive`), se renueva con un latido y se suelta al salir.
 *  - el sondeo (`changes?since=`) trae lo nuevo; no pisa una nota con texto propio pendiente ni una que tengo bloqueada.
 *  - sin red: lo pendiente queda en una cola en localStorage y se reintenta al volver.
 */
import { normalizeTag, parseBatchText } from '../utils/tagUtils';

// --------------------------------------------------------------------------- //
// Tipos de la API
// --------------------------------------------------------------------------- //
export type FitJson = Record<string, any>;

export interface RemoteStory {
    label: string;
    text: string;
    fit: FitJson | null;
    version: number;
    updated_by?: string | null;
    updated_by_name?: string | null;
    updated_at?: number;
}
export interface RemoteLock { label: string; email: string; name?: string | null; expires_at?: number }
export interface RemoteImage { label: string; filename: string; sha256: string; mime?: string | null; size?: number }
export type TemplateSource =
    | { kind: 'carpeta'; id: string; name: string; modifiedTime?: string }
    | { kind: 'galeria'; name: string; idmlFileId: string; designcraftFileId?: string; category?: string };

export interface PageRecord {
    exists: boolean;
    key: string;
    /** Quién es quien consulta, según el servidor (el correo de la sesión de Google validada). */
    me?: string;
    edition_folder_id?: string | null;
    page_folder_id?: string | null;
    template_source?: TemplateSource | null;
    con_aviso?: boolean;
    /** Nombres de archivo de los avisos que el maquetador ya colocó en la plantilla. */
    avisos?: string[];
    sent_at?: number | null;
    sent_by?: string | null;
    stories: Record<string, RemoteStory>;
    locks: RemoteLock[];
    images: RemoteImage[];
    seq: number;
}
export interface PageChanges {
    seq: number;
    me?: string;
    stories: RemoteStory[];
    locks: RemoteLock[];
    images: RemoteImage[];
    sent_at?: number | null;
    sent_by?: string | null;
}
export interface PageMetaPut {
    edition_folder_id?: string | null;
    page_folder_id?: string | null;
    template_source?: TemplateSource | null;
    con_aviso?: boolean;
    /** Solo lo acepta el servidor de un maquetador. */
    avisos?: string[];
}

/** Error de la API: `status` 0 = sin conexión; `detail` es el cuerpo `detail` del servidor (409 trae `current`, 423 trae `owner`). */
export class ApiError extends Error {
    constructor(message: string, readonly status: number, readonly detail?: any) {
        super(message);
        this.name = 'ApiError';
    }
    get network(): boolean { return this.status === 0; }
}

export interface PagesApi {
    getPage(key: string): Promise<PageRecord>;
    putPage(key: string, meta: PageMetaPut): Promise<PageRecord>;
    putStory(key: string, label: string, body: { base_version: number; text?: string; fit?: FitJson | null }): Promise<RemoteStory>;
    lock(key: string, label: string): Promise<RemoteLock>;
    unlock(key: string, label: string, keepalive?: boolean): Promise<void>;
    changes(key: string, since: number): Promise<PageChanges>;
    uploadImage(key: string, label: string, file: File): Promise<RemoteImage>;
    downloadImage(key: string, label: string): Promise<Blob>;
    deleteImage(key: string, label: string): Promise<void>;
    markSent(key: string): Promise<PageRecord>;
}

// --------------------------------------------------------------------------- //
// Estado visible
// --------------------------------------------------------------------------- //
export type SaveStatus = 'saved' | 'pending' | 'saving' | 'offline' | 'error' | 'conflict';
export interface SyncSnapshot {
    status: SaveStatus;
    /** Notas con cambios aún no guardados. */
    pending: number;
    message: string | null;
    /** Notas con choque de versión por resolver. */
    conflicts: string[];
}
export interface Conflict { label: string; mine: { text?: string; fit?: FitJson | null }; theirs: RemoteStory }
export interface RemoteItem { label: string; text: string; fit: FitJson | null }
export interface RemoteImageChange { changed: RemoteImage[]; removed: string[] }

/** Texto del indicador de guardado. */
export const saveStatusText = (s: SyncSnapshot): string => {
    switch (s.status) {
        case 'saved': return 'Guardado ✓';
        case 'pending': case 'saving': return 'Guardando…';
        case 'offline': return 'Sin conexión: se guardará al volver';
        case 'conflict': return `Conflicto en ${s.conflicts.join(', ')}`;
        default: return s.message ? `No se pudo guardar: ${s.message}` : 'No se pudo guardar';
    }
};

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const defaultStore = (): Store | undefined => { try { return globalThis.localStorage; } catch { return undefined; } };
const QUEUE_PREFIX = 'idml_pagesync_queue:';

type Pending = { text?: string; fit?: FitJson | null };
type Timer = ReturnType<typeof setTimeout>;
const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export interface SyncOptions {
    key: string;
    api: PagesApi;
    /** Correo de quien edita (en minúsculas): sus propios bloqueos no cuentan como "en uso por otro". */
    me: string;
    storage?: Store;
    saveDelayMs?: number;
    pollMs?: number;
    heartbeatMs?: number;
    /** Espera antes de soltar una nota al salir de ella. */
    releaseGraceMs?: number;
    /** Sin actividad (teclas o cambio de nota) durante este tiempo se deja de renovar el bloqueo, para no dejar una nota tomada por una pestaña olvidada. */
    idleMs?: number;
    /** Solo se sondea con la pestaña visible. */
    isVisible?: () => boolean;
}

export const SAVE_DELAY_MS = 1500;
export const POLL_MS = 4000;
export const HEARTBEAT_MS = 30000;
export const IDLE_MS = 10 * 60 * 1000;

export class PageSync {
    readonly key: string;
    private api: PagesApi;
    private me: string;
    private store: Store | undefined;
    private saveDelay: number;
    private pollMs: number;
    private heartbeatMs: number;
    private releaseGrace: number;
    private idleMs: number;
    private lastActivity = Date.now();
    private isVisible: () => boolean;

    /** Último estado conocido del servidor por nota. */
    private base = new Map<string, { text: string; fit: FitJson | null; version: number }>();
    private dirty = new Map<string, Pending>();
    private timers = new Map<string, Timer>();
    private chains = new Map<string, Promise<void>>();
    private conflicts = new Map<string, Conflict>();
    /** Notas con cambios que chocaron con un bloqueo ajeno (423): se reintentan cuando se libera. */
    private blocked = new Set<string>();
    private remoteLocks = new Map<string, RemoteLock>();
    private seq = 0;
    private active: string | null = null;
    private held = new Set<string>();
    private offline = false;
    private errorMsg: string | null = null;
    private inflightCount = 0;
    private pollTimer: Timer | null = null;
    private heartbeatTimer: Timer | null = null;
    private polling = false;
    private disposed = false;
    private onPageHide = () => { this.releaseAll(true); };
    private onVisible = () => { if (this.isVisible()) void this.poll(); };

    // imágenes: lo que el servidor tiene (sha) y el archivo local que lo originó
    private imgKnown = new Map<string, { sha?: string; file?: File }>();
    private imgPending = new Set<string>();
    private imgDesired: Map<string, File> | null = null;
    private imgChain: Promise<void> = Promise.resolve();

    private snap: SyncSnapshot = { status: 'saved', pending: 0, message: null, conflicts: [] };
    private statusSubs = new Set<() => void>();
    private lockSubs = new Set<() => void>();
    private remoteSubs = new Set<(items: RemoteItem[]) => void>();
    private imageSubs = new Set<(c: RemoteImageChange) => void>();
    private locksSnap: Record<string, RemoteLock> = {};

    constructor(opts: SyncOptions, page?: PageRecord) {
        this.key = opts.key;
        this.api = opts.api;
        this.me = opts.me.toLowerCase();
        this.store = opts.storage ?? defaultStore();
        this.saveDelay = opts.saveDelayMs ?? SAVE_DELAY_MS;
        this.pollMs = opts.pollMs ?? POLL_MS;
        this.heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
        this.releaseGrace = opts.releaseGraceMs ?? 600;
        this.idleMs = opts.idleMs ?? IDLE_MS;
        this.isVisible = opts.isVisible ?? (() => typeof document === 'undefined' || document.visibilityState !== 'hidden');
        if (page) this.ingestPage(page);
    }

    /** Carga el registro completo del servidor (al abrir). */
    private ingestPage(page: PageRecord): void {
        this.base.clear();
        for (const [label, s] of Object.entries(page.stories ?? {})) this.base.set(normalizeTag(label), { text: s.text, fit: s.fit ?? null, version: s.version });
        this.seq = page.seq ?? 0;
        if (page.me) this.me = page.me.toLowerCase();
        this.imgKnown.clear();
        for (const i of page.images ?? []) this.imgKnown.set(normalizeTag(i.label), { sha: i.sha256 });
        this.applyLocks(page.locks ?? [], false);
    }

    // ── suscripciones ───────────────────────────────────────────────────────
    subscribeStatus = (fn: () => void): (() => void) => { this.statusSubs.add(fn); return () => { this.statusSubs.delete(fn); }; };
    subscribeLocks = (fn: () => void): (() => void) => { this.lockSubs.add(fn); return () => { this.lockSubs.delete(fn); }; };
    /** Notas que cambiaron en el servidor (de otra persona): el editor las pone en su borrador. */
    onRemote(fn: (items: RemoteItem[]) => void): () => void { this.remoteSubs.add(fn); return () => { this.remoteSubs.delete(fn); }; }
    onImages(fn: (c: RemoteImageChange) => void): () => void { this.imageSubs.add(fn); return () => { this.imageSubs.delete(fn); }; }
    getSnapshot = (): SyncSnapshot => this.snap;
    /** Notas bloqueadas por OTRA persona, por etiqueta normalizada (referencia estable hasta que cambian). */
    getLocks = (): Record<string, RemoteLock> => this.locksSnap;
    /** Última versión conocida del servidor para la nota (null si aún no existe). */
    known(label: string): { text: string; fit: FitJson | null; version: number } | null { return this.base.get(normalizeTag(label)) ?? null; }

    private refreshSnapshot(): void {
        const conflicts = [...this.conflicts.keys()];
        const pending = [...this.dirty.keys()].filter(k => !this.conflicts.has(k)).length;
        let status: SaveStatus;
        if (conflicts.length) status = 'conflict';
        else if (this.offline) status = 'offline';
        else if (this.inflightCount > 0) status = 'saving';
        else if (pending > 0) status = this.errorMsg ? 'error' : 'pending';
        else status = this.errorMsg ? 'error' : 'saved';
        const s = this.snap;
        if (s.status === status && s.pending === pending && s.message === this.errorMsg && s.conflicts.length === conflicts.length && s.conflicts.every((c, i) => c === conflicts[i])) return;
        this.snap = { status, pending, message: this.errorMsg, conflicts };
        this.statusSubs.forEach(fn => fn());
    }

    // ── cola local (sin conexión / recarga con cambios sin guardar) ─────────
    private persist(): void {
        if (!this.store) return;
        try {
            const entries = Object.fromEntries([...this.dirty.entries()].filter(([, v]) => v.text !== undefined || v.fit !== undefined));
            if (Object.keys(entries).length) this.store.setItem(QUEUE_PREFIX + this.key, JSON.stringify(entries));
            else this.store.removeItem(QUEUE_PREFIX + this.key);
        } catch { /* almacenamiento lleno o bloqueado: lo pendiente sigue en memoria */ }
    }

    /**
     * Recupera lo que quedó sin guardar en una sesión anterior (cierre o corte de red) y lo vuelve a poner en cola.
     * Devuelve los textos recuperados que difieren del servidor, para que el editor los muestre.
     */
    adoptQueue(): Record<string, string> {
        const out: Record<string, string> = {};
        if (!this.store) return out;
        let raw: Record<string, Pending> = {};
        try { raw = JSON.parse(this.store.getItem(QUEUE_PREFIX + this.key) ?? '{}') ?? {}; } catch { raw = {}; }
        for (const [label, p] of Object.entries(raw)) {
            if (p && typeof p.text === 'string') { this.setText(label, p.text); if (this.dirty.get(normalizeTag(label))?.text !== undefined) out[normalizeTag(label)] = p.text; }
            if (p && p.fit !== undefined) this.setFit(label, p.fit);
        }
        return out;
    }

    // ── cambios locales ─────────────────────────────────────────────────────
    private touchDirty(k: string, mut: (d: Pending) => void): void {
        const d: Pending = { ...(this.dirty.get(k) ?? {}) };
        mut(d);
        if (d.text === undefined && d.fit === undefined) this.dirty.delete(k); else this.dirty.set(k, d);
        this.persist();
    }

    /** Texto nuevo de la nota (lo llama el editor en cada cambio): se guarda solo tras `saveDelayMs` sin teclear. */
    setText(label: string, text: string): void {
        const k = normalizeTag(label);
        if (!k || this.disposed) return;
        this.noteActivity();
        const conflict = this.conflicts.get(k);
        if (conflict) { conflict.mine = { ...conflict.mine, text }; return; }
        const b = this.base.get(k);
        const same = text === (b ? b.text : '');
        const cur = this.dirty.get(k)?.text ?? (b ? b.text : '');
        if (text === cur) return;
        this.touchDirty(k, d => { if (same) delete d.text; else d.text = text; });
        this.schedule(k);
        this.refreshSnapshot();
    }

    /** Ajuste ("Ajustar") nuevo de la nota; null lo quita. */
    setFit(label: string, fit: FitJson | null): void {
        const k = normalizeTag(label);
        if (!k || this.disposed) return;
        const conflict = this.conflicts.get(k);
        if (conflict) { conflict.mine = { ...conflict.mine, fit }; return; }
        const b = this.base.get(k);
        const cur = this.dirty.get(k)?.fit !== undefined ? this.dirty.get(k)!.fit : (b ? b.fit : null);
        if (sameJson(fit, cur)) return;
        const same = sameJson(fit, b ? b.fit : null);
        this.touchDirty(k, d => { if (same) delete d.fit; else d.fit = fit; });
        this.schedule(k);
        this.refreshSnapshot();
    }

    /** Pasa el conjunto de ajustes vigentes: guarda solo los que cambiaron (alta, cambio o baja). */
    syncFits(all: Record<string, FitJson>): void {
        const seen = new Set<string>();
        for (const [label, fit] of Object.entries(all)) { const k = normalizeTag(label); seen.add(k); this.setFit(k, fit); }
        for (const [k, b] of this.base) if (!seen.has(k) && b.fit) this.setFit(k, null);
        for (const [k, d] of this.dirty) if (!seen.has(k) && d.fit) this.setFit(k, null);
    }

    private schedule(k: string): void {
        const t = this.timers.get(k);
        if (t) clearTimeout(t);
        this.timers.set(k, setTimeout(() => { this.timers.delete(k); void this.save(k); }, this.saveDelay));
    }

    private save(k: string): Promise<void> {
        const prev = this.chains.get(k) ?? Promise.resolve();
        const p = prev.then(() => this.doSave(k));
        this.chains.set(k, p);
        void p.then(() => { if (this.chains.get(k) === p) this.chains.delete(k); });
        return p;
    }

    private async doSave(k: string): Promise<void> {
        const d = this.dirty.get(k);
        if (!d || this.conflicts.has(k)) return;
        const sent: Pending = { ...d };
        const b = this.base.get(k);
        const body: { base_version: number; text?: string; fit?: FitJson | null } = { base_version: b?.version ?? 0 };
        if (sent.text !== undefined) body.text = sent.text;
        if (sent.fit !== undefined) body.fit = sent.fit;
        this.inflightCount++;
        this.refreshSnapshot();
        try {
            const story = await this.api.putStory(this.key, k, body);
            this.base.set(k, { text: story.text, fit: story.fit ?? null, version: story.version });
            this.offline = false;
            this.errorMsg = null;
            this.blocked.delete(k);
            // lo que se escribió mientras viajaba la petición sigue pendiente
            const now = this.dirty.get(k);
            if (now) {
                this.touchDirty(k, x => {
                    if (sent.text !== undefined && x.text === sent.text) delete x.text;
                    if (sent.fit !== undefined && sameJson(x.fit, sent.fit)) delete x.fit;
                });
                if (this.dirty.has(k)) this.schedule(k);
            }
        } catch (e) {
            this.onSaveError(k, sent, e);
        } finally {
            this.inflightCount--;
            this.refreshSnapshot();
        }
    }

    private onSaveError(k: string, sent: Pending, e: unknown): void {
        if (!(e instanceof ApiError)) { this.errorMsg = (e as Error)?.message ?? 'error desconocido'; return; }
        if (e.network) { this.offline = true; return; }
        if (e.status === 409) {
            const cur = e.detail?.current as RemoteStory | null | undefined;
            if (!cur) { this.base.delete(k); this.schedule(k); return; } // la nota no existe aún: se reintenta como nueva
            const sameText = sent.text === undefined || sent.text === cur.text;
            const sameFit = sent.fit === undefined || sameJson(sent.fit, cur.fit);
            this.base.set(k, { text: cur.text, fit: cur.fit ?? null, version: cur.version });
            if (sameText && sameFit) { this.dirty.delete(k); this.persist(); return; } // alguien guardó lo mismo
            if (sent.text === undefined) { // solo ajuste: el texto cambió, el ajuste ya no vale
                this.dirty.delete(k); this.persist();
                this.emitRemote([{ label: k, text: cur.text, fit: cur.fit ?? null }]);
                return;
            }
            this.conflicts.set(k, { label: k, mine: sent, theirs: cur });
            return;
        }
        if (e.status === 423) {
            const owner = e.detail?.owner as { email: string; name?: string } | undefined;
            if (owner) this.setRemoteLock({ label: k, email: owner.email, name: owner.name });
            if (sent.text === undefined) { this.dirty.delete(k); this.persist(); } // ajuste sin texto: se recalcula luego
            else this.blocked.add(k);
            return;
        }
        this.errorMsg = typeof e.detail?.message === 'string' ? e.detail.message : e.message;
    }

    /** Guarda ya todo lo pendiente (antes de exportar, cambiar de nota o cerrar). */
    async flush(): Promise<void> {
        for (let round = 0; round < 3; round++) {
            const labels = [...this.dirty.keys()].filter(k => !this.conflicts.has(k) && !this.blocked.has(k));
            if (!labels.length) break;
            for (const k of labels) { const t = this.timers.get(k); if (t) { clearTimeout(t); this.timers.delete(k); } }
            await Promise.all(labels.map(k => this.save(k)));
            if (this.offline) break;
        }
        await Promise.all([...this.chains.values()]);
    }

    /** ¿Hay algo sin guardar (sin contar los conflictos)? */
    get hasPending(): boolean { return [...this.dirty.keys()].some(k => !this.conflicts.has(k)); }

    // ── conflictos ──────────────────────────────────────────────────────────
    getConflicts(): Conflict[] { return [...this.conflicts.values()]; }
    /** "Quedarme con el mío" (se guarda sobre la versión del servidor) o "Usar el suyo" (el editor recibe el texto ajeno). */
    resolveConflict(label: string, choice: 'mine' | 'theirs'): void {
        const k = normalizeTag(label);
        const c = this.conflicts.get(k);
        if (!c) return;
        this.conflicts.delete(k);
        if (choice === 'mine') {
            const b = this.base.get(k)!;
            this.dirty.set(k, { ...c.mine });
            if (c.mine.text === b.text) delete this.dirty.get(k)!.text;
            this.persist();
            if (this.dirty.has(k)) this.schedule(k);
        } else {
            this.dirty.delete(k);
            this.persist();
            this.emitRemote([{ label: k, text: c.theirs.text, fit: c.theirs.fit ?? null }]);
        }
        this.refreshSnapshot();
    }

    // ── bloqueos ────────────────────────────────────────────────────────────
    private applyLocks(locks: RemoteLock[], notify = true): void {
        const next = new Map<string, RemoteLock>();
        for (const l of locks) if (l.email.toLowerCase() !== this.me) next.set(normalizeTag(l.label), l);
        const same = next.size === this.remoteLocks.size && [...next].every(([k, l]) => this.remoteLocks.get(k)?.email === l.email);
        this.remoteLocks = next;
        if (!same) { this.locksSnap = Object.fromEntries(next); if (notify) this.lockSubs.forEach(fn => fn()); }
    }

    private setRemoteLock(l: RemoteLock): void {
        const next = [...this.remoteLocks.values(), l].filter((x, i, arr) => arr.findIndex(y => normalizeTag(y.label) === normalizeTag(x.label)) === i);
        this.applyLocks(next);
    }

    /** La nota que el usuario tiene seleccionada o abierta en la galera (null: ninguna). Toma su bloqueo y suelta el anterior. */
    setActive(label: string | null): void {
        const k = label ? normalizeTag(label) : null;
        if (k === this.active || this.disposed) return;
        this.lastActivity = Date.now();
        const prev = this.active;
        this.active = k;
        if (prev) {
            this.held.delete(prev);
            void this.releaseWhenSaved(prev);
        }
        if (k) { this.held.add(k); void this.acquire(k); }
        this.armHeartbeat();
    }

    /** Suelta la nota al salir de ella, pero solo cuando lo escrito ya viajó (el editor entrega el último texto con un pequeño retraso). */
    private async releaseWhenSaved(k: string): Promise<void> {
        await new Promise(r => setTimeout(r, this.releaseGrace));
        for (let i = 0; i < 20 && this.active !== k && !this.disposed; i++) {
            const t = this.timers.get(k);
            if (t) { clearTimeout(t); this.timers.delete(k); }
            if (this.dirty.has(k) && !this.conflicts.has(k) && !this.blocked.has(k) && !this.offline) await this.save(k);
            if (!this.dirty.has(k) || this.conflicts.has(k) || this.blocked.has(k) || this.offline) break;
        }
        if (this.active !== k && !this.disposed) await this.api.unlock(this.key, k).catch(() => {});
    }

    /** Teclas en la nota activa: si el bloqueo se había soltado por inactividad, se vuelve a tomar. */
    private noteActivity(): void {
        this.lastActivity = Date.now();
        if (this.active && !this.held.has(this.active) && !this.remoteLocks.has(this.active)) { this.held.add(this.active); void this.acquire(this.active); }
    }

    private async acquire(k: string): Promise<void> {
        try {
            await this.api.lock(this.key, k);
            if (this.active !== k) { void this.api.unlock(this.key, k).catch(() => {}); return; }
            if (this.remoteLocks.has(k)) { const m = [...this.remoteLocks.values()].filter(l => normalizeTag(l.label) !== k); this.applyLocks(m); }
        } catch (e) {
            if (e instanceof ApiError && e.status === 423) {
                this.held.delete(k);
                const owner = e.detail?.owner as { email: string; name?: string } | undefined;
                if (owner) this.setRemoteLock({ label: k, email: owner.email, name: owner.name });
            } else if (e instanceof ApiError && e.network) { this.offline = true; this.refreshSnapshot(); }
        }
    }

    private armHeartbeat(): void {
        if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer as any); this.heartbeatTimer = null; }
        if (!this.active || this.disposed) return;
        this.heartbeatTimer = setInterval(() => {
            const k = this.active;
            if (!k) return;
            // pestaña oculta o sin actividad: no se renueva y el bloqueo vence solo (o se suelta ya si fue por inactividad)
            if (!this.isVisible()) return;
            if (Date.now() - this.lastActivity > this.idleMs) { if (this.held.delete(k)) void this.api.unlock(this.key, k).catch(() => {}); return; }
            void this.acquire(k);
        }, this.heartbeatMs) as any;
    }

    private releaseAll(keepalive = false): void {
        const labels = new Set([...this.held, ...(this.active ? [this.active] : [])]);
        for (const k of labels) void this.api.unlock(this.key, k, keepalive).catch(() => {});
        this.held.clear();
    }

    // ── sondeo ──────────────────────────────────────────────────────────────
    start(): void {
        if (this.disposed || this.pollTimer) return;
        this.pollTimer = setInterval(() => { if (this.isVisible()) void this.poll(); }, this.pollMs) as any;
        if (typeof window !== 'undefined') window.addEventListener('pagehide', this.onPageHide);
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisible);
        this.armHeartbeat();
    }

    private emitRemote(items: RemoteItem[]): void { if (items.length) this.remoteSubs.forEach(fn => fn(items)); }

    /** Una vuelta de sondeo. Devuelve cuántas notas ajenas se aplicaron. */
    async poll(): Promise<number> {
        if (this.polling || this.disposed) return 0;
        this.polling = true;
        try {
            const ch = await this.api.changes(this.key, this.seq);
            if (ch.me) this.me = ch.me.toLowerCase();
            const wasOffline = this.offline;
            this.offline = false;
            this.errorMsg = null; // si lo pendiente sigue fallando, el reintento lo vuelve a poner
            const items: RemoteItem[] = [];
            for (const s of ch.stories) {
                const k = normalizeTag(s.label);
                const b = this.base.get(k);
                if (b && s.version <= b.version) continue;
                if (this.dirty.has(k) || this.conflicts.has(k) || this.held.has(k)) continue; // lo mío manda; si choca, lo dirá el 409
                this.base.set(k, { text: s.text, fit: s.fit ?? null, version: s.version });
                items.push({ label: k, text: s.text, fit: s.fit ?? null });
            }
            this.seq = Math.max(this.seq, ch.seq);
            this.applyLocks(ch.locks ?? []);
            // un bloqueo propio que venció: se vuelve a tomar
            if (this.active && this.held.has(this.active) && !(ch.locks ?? []).some(l => normalizeTag(l.label) === this.active && l.email.toLowerCase() === this.me) && !this.remoteLocks.has(this.active)) void this.acquire(this.active);
            this.pollImages(ch.images ?? []);
            this.emitRemote(items);
            // reintentos: lo que quedó pendiente por falta de red o por un bloqueo que ya se liberó
            for (const k of [...this.blocked]) if (!this.remoteLocks.has(k)) { this.blocked.delete(k); this.schedule(k); }
            if (wasOffline) { for (const k of this.dirty.keys()) if (!this.conflicts.has(k)) this.schedule(k); if (this.imgDesired) void this.syncImages(this.imgDesired); }
            else if (this.errorMsg === null) for (const k of this.dirty.keys()) if (!this.timers.has(k) && !this.chains.has(k) && !this.conflicts.has(k) && !this.blocked.has(k)) this.schedule(k);
            this.refreshSnapshot();
            return items.length;
        } catch (e) {
            if (e instanceof ApiError && e.network) this.offline = true;
            else if (e instanceof ApiError && (e.status === 401 || e.status === 403)) this.errorMsg = typeof e.detail?.message === 'string' ? e.detail.message : e.detail ?? e.message;
            this.refreshSnapshot();
            return 0;
        } finally {
            this.polling = false;
        }
    }

    /** Guarda lo propio y trae lo ajeno ya; devuelve cuántas notas ajenas llegaron. */
    async refresh(): Promise<number> {
        await this.flush();
        return this.poll();
    }

    // ── fotos ───────────────────────────────────────────────────────────────
    /** Pasa el conjunto de fotos actual ({etiqueta: archivo}): sube las nuevas o cambiadas y borra las quitadas. */
    syncImages(desired: Map<string, File>): Promise<void> {
        const want = new Map<string, File>();
        for (const [label, f] of desired) { const k = normalizeTag(label); if (k) want.set(k, f); }
        this.imgDesired = want;
        this.imgChain = this.imgChain.then(() => this.runImages());
        return this.imgChain;
    }

    private async runImages(): Promise<void> {
        const want = this.imgDesired;
        if (!want || this.disposed) return;
        const ups = [...want].filter(([k, f]) => this.imgKnown.get(k)?.file !== f);
        const dels = [...this.imgKnown].filter(([k, v]) => !want.has(k) && v.file !== undefined).map(([k]) => k);
        for (const [k, f] of ups) {
            this.imgPending.add(k);
            this.inflightCount++; this.refreshSnapshot();
            try {
                const r = await this.api.uploadImage(this.key, k, f);
                this.imgKnown.set(k, { sha: r.sha256, file: f });
                this.offline = false;
            } catch (e) {
                if (e instanceof ApiError && e.network) this.offline = true;
                else this.errorMsg = e instanceof ApiError && typeof e.detail?.message === 'string' ? e.detail.message : (e as Error).message;
            } finally { this.imgPending.delete(k); this.inflightCount--; this.refreshSnapshot(); }
        }
        for (const k of dels) {
            this.imgPending.add(k);
            try { await this.api.deleteImage(this.key, k); this.imgKnown.delete(k); this.offline = false; }
            catch (e) { if (e instanceof ApiError && e.network) this.offline = true; }
            finally { this.imgPending.delete(k); this.refreshSnapshot(); }
        }
    }

    /** El editor ya tiene el archivo de una foto del servidor (descargada): queda registrada como sincronizada. */
    adoptImage(label: string, file: File, sha?: string): void {
        const k = normalizeTag(label);
        this.imgKnown.set(k, { sha: sha ?? this.imgKnown.get(k)?.sha, file });
    }
    /** Falló la descarga de una foto ajena: se volverá a ofrecer en el siguiente sondeo. */
    forgetImage(label: string): void { this.imgKnown.delete(normalizeTag(label)); }

    private pollImages(remote: RemoteImage[]): void {
        const changed: RemoteImage[] = [];
        const present = new Set<string>();
        for (const r of remote) {
            const k = normalizeTag(r.label);
            present.add(k);
            if (this.imgPending.has(k)) continue;
            if (this.imgKnown.get(k)?.sha !== r.sha256) { this.imgKnown.set(k, { sha: r.sha256 }); changed.push({ ...r, label: k }); }
        }
        const removed: string[] = [];
        for (const k of [...this.imgKnown.keys()]) if (!present.has(k) && !this.imgPending.has(k)) { this.imgKnown.delete(k); removed.push(k); }
        if (changed.length || removed.length) this.imageSubs.forEach(fn => fn({ changed, removed }));
    }

    // ── página ──────────────────────────────────────────────────────────────
    /** Marca la página como enviada a diagramación (guarda antes lo pendiente). */
    async markSent(): Promise<PageRecord> {
        await this.flush();
        return this.api.markSent(this.key);
    }

    /** Cierra la sesión de la página: guarda lo pendiente (sin esperar), suelta los bloqueos y detiene el sondeo. */
    dispose(): void {
        if (this.disposed) return;
        void this.flush();
        this.disposed = true;
        if (this.pollTimer) clearInterval(this.pollTimer as any);
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer as any);
        this.pollTimer = this.heartbeatTimer = null;
        for (const t of this.timers.values()) clearTimeout(t);
        this.timers.clear();
        if (typeof window !== 'undefined') window.removeEventListener('pagehide', this.onPageHide);
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisible);
        // el último guardado va antes de soltar: se espera a lo que ya viaja
        const labels = new Set([...this.held, ...(this.active ? [this.active] : [])]);
        this.held.clear();
        const key = this.key;
        void Promise.all([...this.chains.values()]).finally(() => labels.forEach(k => void this.api.unlock(key, k).catch(() => {})));
    }
}

// --------------------------------------------------------------------------- //
// Migración desde localStorage
// --------------------------------------------------------------------------- //
/**
 * Si el servidor aún no tiene notas de la página y hay un borrador local (texto por lote y/o ajustes), devuelve lo que hay que
 * subir una sola vez; null si no hace falta migrar.
 */
export const planMigration = (
    page: Pick<PageRecord, 'stories'>, localBatchText: string, localFits: Record<string, FitJson> = {},
): { texts: Record<string, string>; fits: Record<string, FitJson> } | null => {
    if (Object.keys(page.stories ?? {}).length > 0) return null;
    const texts: Record<string, string> = {};
    for (const [label, text] of Object.entries(parseBatchText(localBatchText ?? ''))) if (text.trim()) texts[normalizeTag(label)] = text;
    const fits: Record<string, FitJson> = {};
    for (const [label, fit] of Object.entries(localFits ?? {})) if (fit && typeof fit === 'object') fits[normalizeTag(label)] = fit;
    return Object.keys(texts).length || Object.keys(fits).length ? { texts, fits } : null;
};

/** Texto por lote (`##ETIQUETA` + texto) a partir de las notas del servidor, en orden de etiqueta; solo las que tienen texto. */
export const batchFromStories = (stories: Record<string, { text: string }>, extra: Record<string, string> = {}): string => {
    const merged: Record<string, string> = {};
    for (const [label, s] of Object.entries(stories)) if (s.text.trim()) merged[normalizeTag(label)] = s.text;
    for (const [label, t] of Object.entries(extra)) merged[normalizeTag(label)] = t;
    return Object.keys(merged).sort().map(k => `##${k}\n${merged[k].replace(/(^|\n)##/g, '$1# #')}`).join('\n\n');
};

/**
 * Flujo de edición por carpeta de página (lógica pura, sin red ni DOM).
 *
 * Estructura en la unidad compartida:  <raíz de ediciones> / JUEVES_2026-12-03 / 07. ES NOTICIA / 07_ES_NOTICIA.designcraft
 *   - carpeta de edición: `<DÍA>_<AAAA>-<MM>-<DD>` (o con `_`, `.`, `/`; también `<DÍA>_<DD>-<MM>-<AAAA>`); solo cuenta la fecha del final (el día, con o sin tilde, se ignora).
 *   - carpeta de página: `NN. SECCIÓN` (tolera `07.ESNOTICIA`); NN es el folio (par/impar).
 *   - algunas páginas no se hacen con la app (crucigrama, clasificados, portada falsa paga): lista configurable de exclusiones.
 *   - la plantilla de la página es el `.designcraft` que NO termina en `_final` (las exportaciones sí); si hay varios, el más reciente.
 *
 * Modo maquetador (solo los correos de MAQUETADOR_EMAILS en el servidor): coloca los avisos `AVISO…` de la carpeta y mueve o acorta
 * marcos, y escribe en esa misma carpeta el `.designcraft` de la plantilla. `pickTemplateFile` y `detectNewerTemplate` distinguen
 * plantilla de exportación, de modo que lo que guarda el maquetador llega al redactor como "versión más nueva".
 */
import { dateToISO, parseEditionDate, type FolioForm } from './folio';
import { normalizeTag } from './tagUtils';

// --------------------------------------------------------------------------- //
// Nombres de carpeta
// --------------------------------------------------------------------------- //
/** Quita tildes, pasa a mayúsculas y colapsa espacios ("Por  paga" -> "POR PAGA"). */
export const normName = (s: string): string =>
    s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toUpperCase();
/** Igual pero sin ningún espacio ni signo (compara "ES NOTICIA" con "ESNOTICIA"). */
const squash = (s: string): string => normName(s).replace(/[^A-Z0-9Ñ]/g, '');

export interface EditionFolder { id: string; name: string; iso: string }
export interface PageFolder { id: string; name: string; number: number; section: string }

/**
 * Fecha (ISO AAAA-MM-DD) de una carpeta de edición: `MARTES_2026-12-08`, `JUEVES_2026_12_03`, `LUNES_07-12-2026`.
 * Usa el mismo lector flexible que la exportación (`parseEditionDate`), pero la fecha debe ir al final del nombre; null si no hay
 * fecha o no existe (mes 13, 30 de febrero). Carpetas como "Plantillas" o "PAUTAS" no son ediciones.
 */
export const parseEditionFolderName = (name: string): string | null => {
    const s = name.trim();
    if (!/\d[-_./]\d{1,2}[-_./]\d{1,4}$/.test(s)) return null;
    return dateToISO(parseEditionDate(s)) || null;
};

/** Número y sección de una carpeta de página `NN. SECCIÓN` / `07.ESNOTICIA`; null si no empieza por número y punto. */
export const parsePageFolderName = (name: string): { number: number; section: string } | null => {
    const m = /^\s*(\d{1,3})\s*\.\s*(.*?)\s*$/.exec(name);
    if (!m) return null;
    const number = parseInt(m[1], 10);
    return number > 0 ? { number, section: m[2] } : null;
};

/** Secciones que no se hacen con la app (por defecto; configurable con VITE_EDITION_EXCLUDED_SECTIONS, separadas por comas). */
export const DEFAULT_EXCLUDED_SECTIONS = ['CRUCIGRAMA', 'CLASIFICADOS', 'POR PAGA'];

export const parseExcludedList = (raw: string | undefined | null): string[] => {
    const list = (raw ?? '').split(',').map(s => s.trim()).filter(Boolean);
    return list.length ? list : DEFAULT_EXCLUDED_SECTIONS;
};

/** ¿La sección (o el nombre completo de la carpeta) está excluida? Se normalizan mayúsculas, tildes, espacios y signos. */
export const isExcludedSection = (nameOrSection: string, excluded: string[] = DEFAULT_EXCLUDED_SECTIONS): boolean => {
    const parsed = parsePageFolderName(nameOrSection);
    const candidates = [squash(nameOrSection), ...(parsed ? [squash(parsed.section)] : [])];
    return excluded.some(e => { const x = squash(e); return x !== '' && candidates.includes(x); });
};

/** Ediciones válidas (nombre con fecha), de la más reciente a la más antigua. */
export const listEditions = (folders: Array<{ id: string; name: string }>): EditionFolder[] =>
    folders.flatMap(f => { const iso = parseEditionFolderName(f.name); return iso ? [{ id: f.id, name: f.name, iso }] : []; })
        .sort((a, b) => (a.iso < b.iso ? 1 : a.iso > b.iso ? -1 : a.name.localeCompare(b.name)));

/** Edición por defecto: la próxima (fecha >= hoy, la más cercana); si ya pasaron todas, la más reciente. `today` = AAAA-MM-DD. */
export const defaultEdition = (editions: EditionFolder[], today: string): EditionFolder | null => {
    if (!editions.length) return null;
    const upcoming = editions.filter(e => e.iso >= today).sort((a, b) => (a.iso < b.iso ? -1 : 1));
    return upcoming[0] ?? [...editions].sort((a, b) => (a.iso < b.iso ? 1 : -1))[0];
};

/** Páginas de una edición (con número), sin las excluidas, por número. */
export const listPages = (folders: Array<{ id: string; name: string }>, excluded: string[] = DEFAULT_EXCLUDED_SECTIONS): PageFolder[] =>
    folders.flatMap(f => {
        const p = parsePageFolderName(f.name);
        return p && !isExcludedSection(f.name, excluded) ? [{ id: f.id, name: f.name, number: p.number, section: p.section }] : [];
    }).sort((a, b) => a.number - b.number || a.name.localeCompare(b.name));

/** Páginas de una edición con número, incluidas las excluidas (marcadas), por número: para mostrar el planillo completo. */
export interface PageEntry extends PageFolder { excluded: boolean }
export const listPageEntries = (folders: Array<{ id: string; name: string }>, excluded: string[] = DEFAULT_EXCLUDED_SECTIONS): PageEntry[] =>
    folders.flatMap(f => {
        const p = parsePageFolderName(f.name);
        return p ? [{ id: f.id, name: f.name, number: p.number, section: p.section, excluded: isExcludedSection(f.name, excluded) }] : [];
    }).sort((a, b) => a.number - b.number || a.name.localeCompare(b.name));

/** ¿La página pertenece a alguna de las secciones del usuario? (compara sin tildes, mayúsculas ni signos: "Es noticia" = "07. ES NOTICIA"). */
export const inUserSections = (p: { name: string; section: string }, sections: string[] | undefined | null): boolean => {
    const mine = (sections ?? []).map(squash).filter(Boolean);
    return mine.length > 0 && [squash(p.name), squash(p.section)].some(c => mine.includes(c));
};

/** Con secciones asignadas, sus páginas pasan primero (cada grupo conserva su orden); sin secciones, el orden no cambia. Nunca se oculta ninguna. */
export const prioritizeBySections = <T extends { name: string; section: string }>(pages: T[], sections: string[] | undefined | null): T[] =>
    !sections || sections.length === 0 ? pages : [...pages.filter(p => inUserSections(p, sections)), ...pages.filter(p => !inUserSections(p, sections))];

/** Ejecuta `fn` sobre cada elemento con como mucho `limit` llamadas a la vez; conserva el orden y nunca rechaza (cada resultado es ok/error). */
export const mapLimit = async <T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<Array<{ ok: true; value: R } | { ok: false; error: unknown }>> => {
    const out: Array<{ ok: true; value: R } | { ok: false; error: unknown }> = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            try { out[i] = { ok: true, value: await fn(items[i]) }; } catch (error) { out[i] = { ok: false, error }; }
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
    return out;
};

// --------------------------------------------------------------------------- //
// Calendario mensual
// --------------------------------------------------------------------------- //
/** Casillas de un mes (semana de lunes a domingo): `null` = hueco; si no, la fecha ISO. `month` = 1..12. */
export const monthGrid = (year: number, month: number): Array<string | null> => {
    const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay(); // 0 = domingo
    const lead = (first + 6) % 7;
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const cells: Array<string | null> = Array(lead).fill(null);
    for (let d = 1; d <= days; d++) cells.push(`${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`);
    while (cells.length % 7) cells.push(null);
    return cells;
};
/** Mes anterior/siguiente (`delta` ±1) de `{y, m}`. */
export const shiftMonth = (ym: { y: number; m: number }, delta: number): { y: number; m: number } => {
    const t = ym.y * 12 + (ym.m - 1) + delta;
    return { y: Math.floor(t / 12), m: (t % 12 + 12) % 12 + 1 };
};

// --------------------------------------------------------------------------- //
// Archivos de la carpeta de página
// --------------------------------------------------------------------------- //
export interface DriveFileLike { id: string; name: string; modifiedTime?: string }

const stem = (name: string) => name.replace(/\.[^.]+$/, '');
export const isFinalName = (name: string): boolean => /_final$/i.test(stem(name));
const time = (f: DriveFileLike): number => { const t = f.modifiedTime ? Date.parse(f.modifiedTime) : NaN; return Number.isFinite(t) ? t : -Infinity; };

/** Los `.designcraft` de la carpeta que son plantilla (no terminan en `_final`), del más reciente al más antiguo. */
export const templateCandidates = <T extends DriveFileLike>(files: T[]): T[] =>
    files.filter(f => /\.designcraft$/i.test(f.name) && !isFinalName(f.name))
        .sort((a, b) => time(b) - time(a) || a.name.localeCompare(b.name));

/** La plantilla a abrir (la más reciente) y cuántas otras había (para avisar). */
export const pickTemplateFile = <T extends DriveFileLike>(files: T[]): { file: T; others: T[] } | null => {
    const c = templateCandidates(files);
    return c.length ? { file: c[0], others: c.slice(1) } : null;
};

/** Estado de una página según su carpeta: sin plantilla, lista para escribir (hay .designcraft que no es `_final`) o exportada (hay `_final`). */
export type PageStatus =
    | { kind: 'sin-plantilla' }
    | { kind: 'lista' }
    | { kind: 'exportada'; modifiedTime?: string };
export const pageStatusFromFiles = (files: DriveFileLike[]): PageStatus => {
    const finals = files.filter(f => /\.designcraft$/i.test(f.name) && isFinalName(f.name)).sort((a, b) => time(b) - time(a));
    if (finals.length) return { kind: 'exportada', modifiedTime: finals[0].modifiedTime };
    return pickTemplateFile(files) ? { kind: 'lista' } : { kind: 'sin-plantilla' };
};

// --------------------------------------------------------------------------- //
// Estado de una página en el planillo (registro del servidor + carpeta de Drive)
// --------------------------------------------------------------------------- //
/** Lo que el servidor sabe de una página (`GET /editions/{iso}/summary`). */
export interface PageSummaryLike { has_content: boolean; editing: string[]; sent_at: number | null; unsent: boolean; con_aviso: boolean; avisos?: string[] }

export type PageState =
    | { kind: 'sin-empezar' }
    | { kind: 'en-edicion'; who: string[] }
    | { kind: 'enviada'; sentAt: number }
    | { kind: 'sin-enviar'; sentAt?: number };

/** Sin registro (o vacío) = sin empezar; alguien con una nota abierta = en edición; luego enviada o con cambios sin enviar. */
export const pageStateFromSummary = (s: PageSummaryLike | null | undefined): PageState => {
    if (!s) return { kind: 'sin-empezar' };
    if (s.editing.length > 0) return { kind: 'en-edicion', who: s.editing };
    if (!s.has_content && s.sent_at == null) return { kind: 'sin-empezar' };
    if (s.sent_at != null && !s.unsent) return { kind: 'enviada', sentAt: s.sent_at };
    return { kind: 'sin-enviar', sentAt: s.sent_at ?? undefined };
};

/** "Con aviso": el maquetador dejó una plantilla en la carpeta de la página (o el registro ya la usa como plantilla de carpeta). */
export const pageHasAviso = (s: Pick<PageSummaryLike, 'con_aviso'> | null | undefined, files: DriveFileLike[] | null | undefined): boolean =>
    !!s?.con_aviso || (!!files && pickTemplateFile(files) !== null);

// --------------------------------------------------------------------------- //
// Avisos de la carpeta de la página (los coloca el maquetador)
// --------------------------------------------------------------------------- //
/** Un aviso es un PDF, JPG o PNG cuyo nombre empieza por AVISO (`AVISO_FERRETERIA.pdf`, `aviso 3 col.jpg`). */
export const isAdFile = (name: string): boolean => /^AVISO.*\.(pdf|jpe?g|png)$/i.test(name.trim());

/** Los avisos de la carpeta, por nombre. */
export const adFiles = <T extends DriveFileLike>(files: T[] | null | undefined): T[] =>
    (files ?? []).filter(f => isAdFile(f.name)).sort((a, b) => a.name.localeCompare(b.name, 'es'));

/** Avisos de la carpeta que el registro de la página aún no da por colocados (se comparan por nombre de archivo, sin mayúsculas). */
export const pendingAds = <T extends DriveFileLike>(files: T[] | null | undefined, placed: readonly string[] | null | undefined): T[] => {
    const done = new Set((placed ?? []).map(n => n.trim().toLowerCase()));
    return adFiles(files).filter(f => !done.has(f.name.trim().toLowerCase()));
};

/** "3 avisos por colocar" / "1 aviso por colocar"; vacío si no hay. */
export const pendingAdsText = (n: number): string => (n <= 0 ? '' : n === 1 ? '1 aviso por colocar' : `${n} avisos por colocar`);

/** ¿Apareció una plantilla más nueva que la que se está usando? Devuelve la candidata o null. */
export const detectNewerTemplate = <T extends DriveFileLike>(current: DriveFileLike, files: T[]): T | null => {
    const pick = pickTemplateFile(files);
    if (!pick) return null;
    const c = pick.file;
    if (c.id === current.id && c.modifiedTime === current.modifiedTime) return null;
    if (c.modifiedTime && current.modifiedTime) return time(c) > time(current) ? c : null;
    return c.id !== current.id ? c : null;
};

// --------------------------------------------------------------------------- //
// Nombres de exportación y claves de borrador
// --------------------------------------------------------------------------- //
/** `07_ES_NOTICIA`: número con dos cifras, sección en mayúsculas con espacios como `_`, sin caracteres no válidos en nombres de archivo. */
export const pageBaseName = (number: number, section: string): string => {
    const sec = section.trim().replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, '_').toUpperCase();
    return `${String(number).padStart(2, '0')}${sec ? '_' + sec : ''}`;
};
export const pageTemplateFileName = (number: number, section: string): string => `${pageBaseName(number, section)}.designcraft`;
export const pageExportNames = (number: number, section: string): { idml: string; designcraft: string } => {
    const b = pageBaseName(number, section);
    return { idml: `${b}_final.idml`, designcraft: `${b}_final.designcraft` };
};

/** Clave del borrador de una página: fecha + número (`2026-12-03|07`). Distinta para cada página y edición. */
export const pageDraftKey = (iso: string, number: number): string => `${iso}|${String(number).padStart(2, '0')}`;
/** Clave de los ajustes ("Ajustar") de la página en `utils/fitStore`. */
export const pageFitsKey = (draftKey: string): string => `page:${draftKey}`;

/** Folio (fecha, sección, nº de página) que se rellena solo desde la carpeta. */
export const folioFromPage = (iso: string, page: { number: number; section: string }): FolioForm =>
    ({ date: iso, section: page.section, page: String(page.number) });

// --------------------------------------------------------------------------- //
// Borradores por página (localStorage inyectable)
// --------------------------------------------------------------------------- //
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const defaultStore = (): Store | undefined => { try { return globalThis.localStorage; } catch { return undefined; } };
const TEXT_PREFIX = 'idml_page_text:';
const TEXT_INDEX = 'idml_page_text_index';
export const MAX_PAGE_DRAFTS = 60;

const readIndex = (st: Store): string[] => {
    try { const v = JSON.parse(st.getItem(TEXT_INDEX) ?? '[]'); return Array.isArray(v) ? v.filter(x => typeof x === 'string') : []; } catch { return []; }
};
export const loadPageText = (key: string, st: Store | undefined = defaultStore()): string => {
    if (!st || !key) return '';
    try { return st.getItem(TEXT_PREFIX + key) ?? ''; } catch { return ''; }
};
export const savePageText = (key: string, text: string, st: Store | undefined = defaultStore()): void => {
    if (!st || !key) return;
    try {
        const rest = readIndex(st).filter(x => x !== key);
        if (!text) { st.removeItem(TEXT_PREFIX + key); st.setItem(TEXT_INDEX, JSON.stringify(rest)); return; }
        st.setItem(TEXT_PREFIX + key, text);
        const order = [...rest, key];
        for (const old of order.splice(0, Math.max(0, order.length - MAX_PAGE_DRAFTS))) st.removeItem(TEXT_PREFIX + old);
        st.setItem(TEXT_INDEX, JSON.stringify(order));
    } catch { /* sin almacenamiento o lleno: el texto sigue en memoria */ }
};

// --------------------------------------------------------------------------- //
// Actualizar maquetación: qué cambió entre la plantilla vieja y la nueva
// --------------------------------------------------------------------------- //
export interface FrameSize { label: string; width: number; height: number }

export interface LayoutDiff {
    /** Etiquetas con texto escrito que la plantilla nueva ya no tiene (el texto se conserva en Monaco). */
    vanished: string[];
    /** Etiquetas de marcos que la plantilla anterior no tenía. */
    added: string[];
    /** Marcos (por etiqueta) cuyo tamaño cambió más de `tol` pt. */
    resized: Array<{ label: string; from: [number, number]; to: [number, number] }>;
    /** Fotos asignadas a etiquetas que ya no existen. */
    orphanPhotos: string[];
    /** Etiquetas cuyos ajustes pasan a obsoletos (marco redimensionado). */
    staleFits: string[];
}

/**
 * Compara la plantilla anterior y la nueva por etiqueta. El texto (Monaco) y las fotos se conservan por etiqueta tal cual; esto solo
 * informa de lo que cambia. Una etiqueta con varios marcos (hilos) usa el primero.
 */
export const diffLayouts = (
    oldFrames: FrameSize[], newFrames: FrameSize[], textLabels: string[], photoLabels: string[], fitLabels: string[] = [], tol = 0.5,
): LayoutDiff => {
    const byLabel = (fr: FrameSize[]) => { const m = new Map<string, FrameSize>(); for (const f of fr) { const k = normalizeTag(f.label); if (k && !m.has(k)) m.set(k, f); } return m; };
    const o = byLabel(oldFrames), n = byLabel(newFrames);
    const text = new Set(textLabels.map(normalizeTag));
    const display = new Map<string, string>(); textLabels.forEach(l => display.set(normalizeTag(l), l));
    const vanished = [...text].filter(k => !n.has(k)).map(k => display.get(k) ?? k);
    const added = [...n.keys()].filter(k => !o.has(k)).map(k => n.get(k)!.label);
    const resized: LayoutDiff['resized'] = [];
    for (const [k, nf] of n) {
        const of = o.get(k);
        if (of && (Math.abs(of.width - nf.width) > tol || Math.abs(of.height - nf.height) > tol)) {
            resized.push({ label: nf.label, from: [Math.round(of.width * 10) / 10, Math.round(of.height * 10) / 10], to: [Math.round(nf.width * 10) / 10, Math.round(nf.height * 10) / 10] });
        }
    }
    const orphanPhotos = photoLabels.filter(l => !n.has(normalizeTag(l)));
    const resizedKeys = new Set(resized.map(r => normalizeTag(r.label)));
    const staleFits = fitLabels.filter(l => resizedKeys.has(normalizeTag(l)) || !n.has(normalizeTag(l)));
    return { vanished, added, resized, orphanPhotos, staleFits };
};

/** Marca como obsoletos (hash que no casa con ningún texto) los ajustes de las etiquetas dadas; el resto se conserva tal cual. */
export const markFitsStale = <F extends { hash: string }>(fits: Record<string, F>, labels: string[]): Record<string, F> => {
    const stale = new Set(labels.map(normalizeTag));
    const out: Record<string, F> = {};
    for (const [k, f] of Object.entries(fits)) out[k] = stale.has(normalizeTag(k)) ? { ...f, hash: `obsoleto:${f.hash}` } : f;
    return out;
};

// --------------------------------------------------------------------------- //
// Página abierta desde una carpeta
// --------------------------------------------------------------------------- //
export interface PageContext {
    editionId: string;
    editionName: string;
    iso: string;
    pageFolderId: string;
    pageFolderName: string;
    number: number;
    section: string;
    /** `pageDraftKey`: separa texto, ajustes y fotos de cada página. */
    key: string;
    /** Plantilla de la carpeta en uso (null mientras la copia de la galería no se ha guardado). */
    source: { id: string; name: string; modifiedTime?: string } | null;
}

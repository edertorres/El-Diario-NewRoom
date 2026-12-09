import type { FrameAnalysis, FrameBreak, FrameGap, IDMLStory, PageRender } from '../types';
import { normalizeTag } from './tagUtils';
import { folioLabelSet } from './folio';
import { visibleText } from './textMarkup';
import { fitMatches, fitStamp, textHash, type StoryFit } from './copyfit';
import { fitHasEffect } from './staleFit';

/** Espera (ms) tras la última tecla antes de pedir al backend un re-render. */
export const REFRESH_DEBOUNCE_MS = 800;

/** Espera (ms) tras la última tecla antes de propagar lo escrito a las historias y al texto por lote. */
export const SYNC_DEBOUNCE_MS = 300;

/** `empty`: marco sin texto (en gris; al exportar se avisa). */
export type CountState = 'empty' | 'short' | 'fit' | 'over' | 'unknown';

export interface TextCount {
    chars: number;
    words: number;
}

export interface CountStatus extends TextCount {
    state: CountState;
    capacityChars: number | null;
    capacityWords: number | null;
    /** Caracteres de más sobre la capacidad (0 si cabe). */
    overChars: number;
    /** Palabras de más sobre la capacidad de palabras (0 si cabe o no se conoce). */
    overWords: number;
    fillPct: number | null;
    /**
     * True si el texto cambió desde el último render: la capacidad medida sigue siendo la del texto
     * anterior (el flujo real depende de las palabras y los saltos de línea), así que el estado es aproximado.
     */
    estimated: boolean;
}

/** La etiqueta es de una leyenda (la única donde `@@` separa el crédito de foto). */
export const isLeyendaLabel = (label: string | null | undefined): boolean => normalizeTag(label).startsWith('LEYENDA');

/**
 * Texto tal como queda en el marco tras la inyección: sin la sintaxis de marcado, que no ocupa espacio
 * (`**negrita**`, `=intertítulo`, `\no-intertítulo`; ver utils/textMarkup). En una leyenda `texto @@ crédito` pierde el
 * `@@` y los espacios que lo rodean (la inyección recorta cada parte). Mismas reglas que IDMLEngine.getUpdatedStoryXml.
 */
export const editableText = (text: string, leyenda = false): string => {
    let t = visibleText(text ?? '', leyenda);
    if (leyenda) {
        t = t.split(/\r?\n/).map(line => {
            const at = line.indexOf('@@');
            return at < 0 ? line : line.slice(0, at).trimEnd() + line.slice(at + 2).trim();
        }).join('\n');
    }
    return t;
};

/**
 * Una tabla real no cuenta ni caracteres ni palabras (cada una ocupa su espacio en el marco, ya descontado de la capacidad
 * medida); una tabla con tabuladores cuenta como el texto que es (sus filas con tabuladores). Título y fuente cuentan.
 * Mismo criterio que el backend (designcraft_engine._fit_capacity): se recorta el texto y se cuentan
 * CARACTERES Unicode (puntos de código: un emoji o una letra con tilde cuentan 1, no los 2 de
 * `String.length` ni los bytes UTF-8); los saltos de línea cuentan como un carácter y las palabras
 * son tramos separados por espacios en blanco.
 */
export const countText = (text: string, leyenda = false): TextCount => {
    // una tabla real (bloque `[tabla]`) es en la historia un marcador de objeto (U+E009): no es texto corrido, no cuenta (como el backend)
    const t = editableText(text, leyenda).replace(/\uE009/g, '').normalize('NFC').trim();
    let chars = 0;
    for (const _ of t) chars++;
    return { chars, words: t.split(/\s+/).filter(Boolean).length };
};

/**
 * Estado de un marco según su capacidad medida: vacío (sin texto), faltan (por debajo del umbral de llenado),
 * cabe, o sobra (más caracteres O más palabras que la capacidad). Sin capacidad conocida: 'unknown'.
 * `estimated` marca que el texto cambió desde el último render (la cifra es aproximada).
 * El conteo excluye la sintaxis de marcado (`**`, `=`, `\` y, con `leyenda`, `@@`); ver editableText.
 */
export const classifyCount = (
    text: string,
    capacityChars: number | null | undefined,
    capacityWords: number | null | undefined,
    fillThreshold = 0.9,
    estimated = false,
    leyenda = false
): CountStatus => {
    const { chars, words } = countText(text, leyenda);
    const capC = capacityChars ?? null;
    const capW = capacityWords ?? null;
    const base = { chars, words, capacityChars: capC, capacityWords: capW, estimated };
    if (chars === 0) return { ...base, state: 'empty', overChars: 0, overWords: 0, fillPct: capC ? 0 : null };
    if (!capC) return { ...base, state: 'unknown', overChars: 0, overWords: 0, fillPct: null };
    const fillPct = Math.round((chars / capC) * 1000) / 10;
    const overChars = Math.max(0, chars - capC);
    const overWords = capW ? Math.max(0, words - capW) : 0;
    if (overChars > 0 || overWords > 0) return { ...base, state: 'over', overChars, overWords, fillPct };
    if (chars < capC * fillThreshold) return { ...base, state: 'short', overChars: 0, overWords: 0, fillPct };
    return { ...base, state: 'fit', overChars: 0, overWords: 0, fillPct };
};

/**
 * El render manda: si el último render (el texto no cambió desde entonces) dice que SOBRA texto (`oversetChars` > 0) el
 * marco está desbordado aunque la capacidad medida diga lo contrario (p. ej. tras Ajustar, que cambia el tracking: la
 * capacidad y el desbordado salen de mediciones distintas). Fija el estado 'over' con las cifras reales del render.
 */
export const withRenderOverset = (
    st: CountStatus,
    f: { oversetChars?: number; oversetWords?: number } | undefined,
): CountStatus => {
    const oc = f?.oversetChars ?? 0;
    if (st.estimated || !(oc > 0) || st.state === 'empty') return st;
    return { ...st, state: 'over', overChars: oc, overWords: f?.oversetWords ?? 0 };
};

export interface TextEdit { text: string; selStart: number; selEnd: number }

/** Inserta el separador de crédito de foto ` @@ ` (solo LEYENDA) en el cursor; si la línea ya lo tiene, solo mueve el cursor tras él. */
export const insertCredit = (text: string, selStart: number, selEnd: number = selStart): TextEdit => {
    const a = Math.max(0, Math.min(selStart, text.length));
    const b = Math.max(a, Math.min(selEnd, text.length));
    const ls = text.lastIndexOf('\n', a - 1) + 1;
    const nl = text.indexOf('\n', a);
    const line = text.slice(ls, nl < 0 ? text.length : nl);
    const at = line.indexOf('@@');
    if (at >= 0) {
        let p = ls + at + 2;
        if (text[p] === ' ') p++;
        return { text, selStart: p, selEnd: p };
    }
    const before = text.slice(0, a).replace(/[ \t]+$/, '');
    const after = text.slice(b).replace(/^[ \t]+/, '');
    const ins = before === '' || before.endsWith('\n') ? '@@ ' : ' @@ ';
    const pos = before.length + ins.length;
    return { text: before + ins + after, selStart: pos, selEnd: pos };
};

/** El texto difiere (sin espacios en los extremos) del último renderizado: el contador es solo una estimación. */
export const isEstimated = (text: string | undefined, renderedText: string | undefined): boolean =>
    (text ?? '').trim() !== (renderedText ?? '').trim();

/**
 * Salto de línea forzado (U+2028, Mayús+Intro en InDesign): rompe la línea SIN cerrar el párrafo. Se conserva
 * de punta a punta (borrador, bloque ##ETIQUETA, inyección): dentro de un párrafo los estilos GREP que distinguen
 * primera y segunda línea (p. ej. CREDITO PERIODISTA: nombre / medio) siguen aplicando, y su raya sale una vez.
 * Cuenta como 1 carácter, igual que en el backend (_fit_capacity: len() de caracteres Unicode).
 */
export const LINE_SEP = '\u2028';

/** Texto plano: sin retornos de carro, separadores de párrafo Unicode ni caracteres de control. El salto forzado (U+2028) se respeta. */
export const sanitizePlainText = (text: string): string =>
    (text ?? '')
        .replace(/\r\n?/g, '\n')
        .replace(/\u2029/g, '\n')
        .replace(/\t/g, ' ')
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '');

/** Marca visible del salto forzado en los campos de texto (que no pintan U+2028): "↵" al final de la línea. */
export const BREAK_MARK = '\u21B5';

/**
 * Texto del borrador -> texto del `<textarea>`: cada U+2028 se muestra como "↵" + salto de línea real, de modo que
 * el periodista ve la línea cortada y la diferencia con un salto de párrafo (sin "↵"). Inversa: fromDisplayText.
 */
export const toDisplayText = (text: string): string => (text ?? '').replace(/\u2028/g, BREAK_MARK + '\n');

/** Texto del `<textarea>` -> borrador: "↵" + salto = U+2028; un "↵" suelto (se borró su salto) se descarta. */
export const fromDisplayText = (display: string): string =>
    (display ?? '').replace(new RegExp(BREAK_MARK + '\\n', 'g'), LINE_SEP).replace(new RegExp(BREAK_MARK, 'g'), '');

/**
 * Salto de línea al pulsar Intro / Mayús+Intro en un campo de texto, sobre el texto MOSTRADO (con "↵"). Mayús+Intro
 * siempre inserta salto forzado; Intro, solo si `forcedByDefault` (marco cuya plantilla es un único párrafo con
 * salto forzado, como CREDITO PERIODISTA). Devuelve null si Intro debe quedar como salto de párrafo normal.
 */
export const insertLineBreak = (display: string, selStart: number, selEnd: number, opts: { shift: boolean; forcedByDefault: boolean }): TextEdit | null => {
    if (!opts.shift && !opts.forcedByDefault) return null;
    const a = Math.max(0, Math.min(selStart, selEnd, display.length));
    const b = Math.max(0, Math.min(Math.max(selStart, selEnd), display.length));
    const ins = BREAK_MARK + '\n';
    return { text: display.slice(0, a) + ins + display.slice(b), selStart: a + ins.length, selEnd: a + ins.length };
};

/** El texto (plano, párrafos separados por \n) es un único párrafo que contiene un salto forzado (plantilla tipo CREDITO PERIODISTA). */
export const hasForcedBreakParagraph = (content: string | null | undefined): boolean => {
    const t = (content ?? '').trim();
    return t.includes(LINE_SEP) && !/\n/.test(t);
};

/** Un marco es editable si tiene etiqueta y no es SOBRANTES. */
export const isEditableLabel = (label: string | null | undefined): boolean => {
    const n = normalizeTag(label);
    return n !== '' && n !== 'SOBRANTES';
};

export const isEditableFrame = (f: Pick<FrameAnalysis, 'label'>): boolean => isEditableLabel(f.label);

/** Mapa {etiqueta del frame: texto actual} para los marcos editables del análisis (según las historias). */
export const textsForFrames = (frames: Array<Pick<FrameAnalysis, 'label'>>, stories: IDMLStory[]): Record<string, string> => {
    const folio = folioLabelSet(stories); // FOLIO/FECHA los rellena la función Folio, no el editor
    const byTag = new Map<string, string>();
    for (const s of stories) {
        const k = normalizeTag(s.scriptLabel);
        if (k && !byTag.has(k)) byTag.set(k, s.content ?? '');
    }
    const out: Record<string, string> = {};
    for (const f of frames) {
        if (!isEditableFrame(f) || folio.has(normalizeTag(f.label))) continue;
        out[f.label] = byTag.get(normalizeTag(f.label)) ?? '';
    }
    return out;
};

/** True si algún texto difiere entre los dos mapas (por etiqueta normalizada; se ignoran espacios en los extremos, como el backend). */
export const textsDiffer = (a: Record<string, string>, b: Record<string, string>): boolean => {
    const na = new Map(Object.entries(a).map(([k, v]) => [normalizeTag(k), v.trim()]));
    const nb = new Map(Object.entries(b).map(([k, v]) => [normalizeTag(k), v.trim()]));
    if (na.size !== nb.size) return true;
    for (const [k, v] of na) if (nb.get(k) !== v) return true;
    return false;
};

/** Devuelve las historias con el texto de `label` sustituido y marcadas isModified. Si no cambia nada, la misma referencia. */
export const applyStoryEdit = (stories: IDMLStory[], label: string, text: string): IDMLStory[] => {
    const key = normalizeTag(label);
    if (!isEditableLabel(label)) return stories;
    let changed = false;
    const next = stories.map(s => {
        if (normalizeTag(s.scriptLabel) !== key) return s;
        if (s.content === text && s.isModified) return s;
        changed = true;
        return { ...s, content: text, isModified: true };
    });
    return changed ? next : stories;
};

/**
 * Sustituye (o añade al final) el bloque `##ETIQUETA` del texto de inyección por lote, de modo que
 * lo escrito en la página no lo pise la inyección. Mantiene el resto del texto intacto.
 */
export const upsertBatchBlock = (batchText: string, label: string, text: string): string => {
    const key = normalizeTag(label);
    // una línea ## inicial rompería el reparto por etiquetas (solo tras \n: con /m, U+2028 también contaría como inicio de línea)
    const body = text.replace(/(^|\n)##/g, '$1# #');
    const re = /##([^\n]+)\n([\s\S]*?)(?=\n##|$)/g;
    let m: RegExpExecArray | null;
    batchText = batchText.replace(/\r\n?/g, '\n');
    while ((m = re.exec(batchText)) !== null) {
        if (normalizeTag(m[1]) !== key) continue;
        const start = m.index + m[0].indexOf('\n') + 1;
        return batchText.slice(0, start) + body + batchText.slice(m.index + m[0].length);
    }
    const sep = batchText.trim() === '' ? '' : (batchText.endsWith('\n\n') ? '' : batchText.endsWith('\n') ? '\n' : '\n\n');
    return `${batchText}${sep}##${label}\n${body}`;
};

/**
 * Borradores del editor fuera del estado de React: escribir solo repinta el marco (o panel) que se edita
 * en vez de todo el editor. Los componentes se suscriben por etiqueta normalizada.
 */
export class DraftStore {
    private map: Record<string, string>;
    private subs = new Map<string, Set<() => void>>();
    private all = new Set<() => void>();
    private ver = 0;

    /** Ajustes de "Ajustar" por etiqueta: valen para el texto con el hash guardado y se descartan solos si cambia. */
    private fits: Record<string, StoryFit> = {};
    /** Se llama (con la copia de todos los ajustes vigentes) cada vez que cambian: altas, bajas y descartes por edición. */
    onFitsChange?: (fits: Record<string, StoryFit>) => void;

    constructor(initial: Record<string, string> = {}, initialFits: Record<string, StoryFit> = {}) {
        this.map = { ...initial };
        // los ajustes que ya no casan con el texto se conservan (obsoletos: no se aplican) para reajustarlos al exportar
        for (const [k, f] of Object.entries(initialFits)) this.fits[k] = f;
    }

    /** Ajuste vigente de la historia (null si no hay o el texto ya no es aquel para el que se calculó). */
    getFit(key: string): StoryFit | null { return fitMatches(this.fits[key], this.map[key] ?? '') ? this.fits[key] : null; }
    /** Último ajuste cuando ya no casa con el texto (se está escribiendo): se aplica como aproximación ("≈ ajuste anterior") y se reajusta solo. null si no hay o está vigente. */
    getStaleFit(key: string): StoryFit | null {
        const f = this.fits[key];
        return fitHasEffect(f) && (this.map[key] ?? '').trim() !== '' && !fitMatches(f, this.map[key] ?? '') ? f : null;
    }
    fitsSnapshot(): Record<string, StoryFit> { return { ...this.fits }; }
    /** Guarda (o quita con null) el ajuste de la historia para su texto ACTUAL. */
    setFit(key: string, tracking: Record<number, number> | null, message?: string, extra: Pick<StoryFit, 'scale' | 'keep' | 'uniform' | 'paras' | 'styleBase'> = {}): void {
        const has = (tracking && Object.keys(tracking).length > 0) || Object.keys(extra.scale ?? {}).length > 0 || Object.keys(extra.keep ?? {}).length > 0;
        if (has) this.fits[key] = { hash: textHash(this.map[key] ?? ''), tracking: tracking ?? {}, ...(extra.scale ? { scale: extra.scale } : {}), ...(extra.keep ? { keep: extra.keep } : {}), ...(extra.uniform ? { uniform: extra.uniform } : {}), ...(extra.paras ? { paras: extra.paras } : {}), ...(extra.styleBase ? { styleBase: extra.styleBase } : {}), ...fitStamp(), message };
        else if (key in this.fits) delete this.fits[key];
        else return;
        this.ver++;
        this.subs.get(key)?.forEach(fn => fn());
        this.all.forEach(fn => fn());
        this.onFitsChange?.(this.fitsSnapshot());
    }

    /** Notas que otra persona tiene bloqueadas (por clave normalizada): solo lectura aquí. */
    private locks: Record<string, string> = {};
    /** Quién tiene la nota (nombre o correo); null si está libre o es mía. */
    lockedBy(key: string): string | null { return this.locks[key] ?? null; }
    /** Reemplaza los bloqueos ajenos vigentes ({clave normalizada: nombre}); avisa solo a las notas que cambiaron. */
    setLocks(next: Record<string, string>): void {
        const changed = new Set<string>();
        for (const k of new Set([...Object.keys(this.locks), ...Object.keys(next)])) if (this.locks[k] !== next[k]) changed.add(k);
        if (changed.size === 0) return;
        this.locks = { ...next };
        this.ver++;
        for (const k of changed) this.subs.get(k)?.forEach(fn => fn());
        this.all.forEach(fn => fn());
    }
    /** Pone (o quita con null) el ajuste que viene del servidor junto con el texto de otra persona; no se vuelve a guardar. */
    loadFit(key: string, fit: StoryFit | null): void {
        if (fit) this.fits[key] = fit; else if (key in this.fits) delete this.fits[key]; else return;
        this.ver++;
        this.subs.get(key)?.forEach(fn => fn());
        this.all.forEach(fn => fn());
    }

    get(key: string): string { return this.map[key] ?? ''; }
    has(key: string): boolean { return key in this.map; }
    /** Copia {clave: texto} de todos los borradores. */
    snapshot(): Record<string, string> { return { ...this.map }; }
    /** Cambia con cada modificación (para suscribirse al conjunto). */
    get version(): number { return this.ver; }

    /** Guarda un borrador y avisa a sus suscriptores. Devuelve false si no cambió. */
    set(key: string, text: string): boolean {
        if (this.map[key] === text) return false;
        this.map[key] = text;
        // un ajuste que ya no casa queda obsoleto (getFit lo oculta y la exportación no lo aplica), no se borra: si el texto
        // vuelve a ser el mismo vuelve a valer, y al exportar se reajusta solo
        this.ver++;
        this.subs.get(key)?.forEach(fn => fn());
        this.all.forEach(fn => fn());
        return true;
    }

    /** Añade solo las claves que aún no existen (no pisa lo escrito). Devuelve cuántas añadió. */
    seedMissing(entries: Record<string, string>): number {
        let n = 0;
        for (const [k, v] of Object.entries(entries)) if (!(k in this.map)) { this.set(k, v); n++; }
        return n;
    }

    subscribe = (key: string, fn: () => void): (() => void) => {
        let set = this.subs.get(key);
        if (!set) this.subs.set(key, (set = new Set()));
        set.add(fn);
        return () => { set!.delete(fn); };
    };

    subscribeAll = (fn: () => void): (() => void) => {
        this.all.add(fn);
        return () => { this.all.delete(fn); };
    };
}

/** Temporizador con debounce: `trigger` reinicia la espera; `flush` ejecuta ya lo pendiente; `cancel` lo descarta. */
export class Debouncer {
    private t: ReturnType<typeof setTimeout> | null = null;
    constructor(private fn: () => void, private ms: number) {}

    get pending(): boolean { return this.t != null; }

    trigger(): void {
        if (this.t != null) clearTimeout(this.t);
        this.t = setTimeout(() => { this.t = null; this.fn(); }, this.ms);
    }

    /** Si había algo pendiente, lo ejecuta ya y devuelve true. */
    flush(): boolean {
        if (this.t == null) return false;
        clearTimeout(this.t);
        this.t = null;
        this.fn();
        return true;
    }

    cancel(): void {
        if (this.t != null) clearTimeout(this.t);
        this.t = null;
    }
}

/**
 * Propaga lo escrito al estado del padre (historias y texto por lote) agrupado: con debounce tras la última
 * tecla y, sin esperar, en `flush` (cambio de marco, cierre, exportar, refrescar). Nunca pierde texto:
 * lo pendiente se entrega entero (último texto por etiqueta) en una sola llamada.
 */
export class DebouncedSync {
    private queue = new Map<string, { label: string; text: string }>();
    private timer: Debouncer;

    constructor(private onFlush: (updates: Record<string, string>) => void, ms: number = SYNC_DEBOUNCE_MS) {
        this.timer = new Debouncer(() => this.deliver(), ms);
    }

    get pending(): boolean { return this.queue.size > 0; }

    schedule(label: string, text: string): void {
        this.queue.set(normalizeTag(label), { label, text });
        this.timer.trigger();
    }

    /** Entrega ya lo pendiente. Devuelve true si había algo. */
    flush(): boolean {
        this.timer.cancel();
        return this.deliver();
    }

    cancel(): void {
        this.timer.cancel();
        this.queue.clear();
    }

    private deliver(): boolean {
        if (this.queue.size === 0) return false;
        const updates: Record<string, string> = {};
        for (const { label, text } of this.queue.values()) updates[label] = text;
        this.queue.clear();
        this.onFlush(updates);
        return true;
    }
}

// --------------------------------------------------------------------------- //
// Imágenes de página (el refresco solo renderiza la visible)
// --------------------------------------------------------------------------- //

/** Imagen conocida de una página: con marcas (`png`), sin ellas (`clean`), versión de contenido y escala con que se renderizó. */
export interface PageImgRec { png: string; clean: string; ver: number; scale: number }

/**
 * Incorpora las páginas renderizadas de un análisis (las no renderizadas conservan su imagen anterior, que
 * queda desactualizada si su `ver` es menor). `ver` es la versión de contenido (textos/fotos) del análisis.
 */
export const mergePageImages = (prev: Record<number, PageImgRec>, pages: PageRender[], ver: number): Record<number, PageImgRec> => {
    const next = { ...prev };
    for (const p of pages) {
        if (!p.png && !p.pngClean) continue;
        const old = prev[p.index];
        if (p.rendered === false) {
            // Imagen heredada de un render anterior (sigue siendo de su versión, o de una desconocida = desactualizada)
            next[p.index] = { png: p.png, clean: p.pngClean ?? '', ver: old ? old.ver : -1, scale: old ? old.scale : (p.scale ?? 2) };
            continue;
        }
        const same = !!old && old.ver === ver;
        next[p.index] = { png: p.png || (same ? old.png : ''), clean: p.pngClean || (same ? old.clean : ''), ver, scale: p.scale ?? 2 };
    }
    return next;
};

/** Escala de render acorde al ancho mostrado: ancho en px físicos / ancho de página en pt, entre 1 y 2, en pasos de 0,25. */
export const pickScale = (cssWidth: number, dpr: number, pageWidthPt: number): number => {
    if (!(cssWidth > 0) || !(pageWidthPt > 0)) return 1.5;
    const raw = (cssWidth * Math.max(1, dpr || 1)) / pageWidthPt;
    return Math.min(2, Math.max(1, Math.round(raw * 4) / 4));
};

/** La página hay que (re)renderizarla: no hay imagen, es de una versión anterior, falta la capa de marcas o su resolución se quedó corta. */
export const pageNeedsRender = (rec: PageImgRec | undefined, ver: number, marks: boolean, wantedScale: number): boolean => {
    if (!rec) return true;
    if (rec.ver < ver) return true;
    if (marks ? !rec.png : !rec.clean) return true;
    return rec.scale < wantedScale * 0.75;
};

/**
 * Coordina peticiones de refresco: solo la última es válida; empezar una nueva aborta la anterior.
 */
export class RefreshCoordinator {
    private seq = 0;
    private ctrl: AbortController | null = null;

    begin(): { id: number; signal: AbortSignal } {
        this.ctrl?.abort();
        this.ctrl = new AbortController();
        return { id: ++this.seq, signal: this.ctrl.signal };
    }

    isCurrent(id: number): boolean {
        return id === this.seq;
    }

    cancel(): void {
        this.ctrl?.abort();
        this.ctrl = null;
        this.seq++;
    }
}


// --------------------------------------------------------------------------- //
// Fotos
// --------------------------------------------------------------------------- //

/** ppp efectivos mínimos para considerar buena una foto (verde) o aceptable (ámbar); por debajo, roja. */
export const PPI_GOOD = 200;
export const PPI_WARN = 150;

export type PpiLevel = 'good' | 'warn' | 'low';

/**
 * ppp efectivos de una imagen en un marco con relleno proporcional (cubre el marco, centrada):
 * escala = max(marcoAncho/imgAncho, marcoAlto/imgAlto) pt por píxel; ppp = 72 / escala,
 * es decir, el lado limitante es el que menos píxeles aporta por pulgada del marco.
 * Marco en puntos (1 pt = 1/72 in). Devuelve null si algún dato no es válido.
 */
export const effectivePpi = (imgPxW: number, imgPxH: number, frameWPt: number, frameHPt: number): number | null => {
    if (!(imgPxW > 0 && imgPxH > 0 && frameWPt > 0 && frameHPt > 0)) return null;
    return 72 * Math.min(imgPxW / frameWPt, imgPxH / frameHPt);
};

export const classifyPpi = (ppi: number, good = PPI_GOOD, warn = PPI_WARN): PpiLevel =>
    ppi >= good ? 'good' : ppi >= warn ? 'warn' : 'low';

/** Imagen cargada que corresponde a una etiqueta de marco (customName normalizado = etiqueta normalizada). */
export const imageForLabel = <T extends { customName: string }>(images: T[], label: string): T | undefined => {
    const key = normalizeTag(label);
    return key ? images.find(i => normalizeTag(i.customName) === key) : undefined;
};

type SigImage = { customName: string; file: { name: string; size: number; lastModified?: number } };

/** Firma de una imagen asignada (etiqueta + archivo). */
export const imageEntrySignature = (i: SigImage): string =>
    `${normalizeTag(i.customName)}|${i.file.name}|${i.file.size}|${i.file.lastModified ?? 0}`;

/** Firma de las imágenes que se envían al backend; cambia al asignar, cambiar o quitar una foto. */
export const imagesSignature = (images: SigImage[]): string =>
    images.map(imageEntrySignature).sort().join(';');

/** True si esa imagen ya forma parte de lo renderizado (firma del último render). */
export const isImageRendered = (renderedSig: string, image: SigImage): boolean =>
    renderedSig.split(';').includes(imageEntrySignature(image));

/**
 * Lista de imágenes tras asignar `item` a su etiqueta: sustituye la que ya tuviera esa etiqueta
 * (misma posición) o se añade al final. Devuelve también la sustituida (para liberar su miniatura).
 */
export const assignImage = <T extends { customName: string }>(images: T[], item: T): { next: T[]; replaced?: T } => {
    const key = normalizeTag(item.customName);
    const idx = images.findIndex(i => normalizeTag(i.customName) === key);
    if (idx < 0) return { next: [...images, item] };
    const next = images.slice();
    next[idx] = item;
    return { next, replaced: images[idx] };
};

/** Lista de imágenes sin la de la etiqueta (desasignar). Devuelve la quitada, si había. */
export const unassignImage = <T extends { customName: string }>(images: T[], label: string): { next: T[]; removed?: T } => {
    const key = normalizeTag(label);
    const removed = images.find(i => normalizeTag(i.customName) === key);
    return removed ? { next: images.filter(i => i !== removed), removed } : { next: images };
};


// --------------------------------------------------------------------------- //
// Panel lateral de edición: orden de lectura, leyendas de foto y ajuste con IA
// --------------------------------------------------------------------------- //

export type PanelItemKind = 'text' | 'photo';

export interface PanelItem {
    kind: PanelItemKind;
    label: string;
    page: number | null;
    /** Esquina superior izquierda del marco (pt, relativa a la página) para ordenar. */
    x: number;
    y: number;
}

type FrameForOrder = Pick<FrameAnalysis, 'label' | 'page' | 'bounds'> & { rects?: FrameAnalysis['rects'] };
type PhotoRectLike = { label: string; page: number | null; bounds: [number, number, number, number] };

/** Primer tramo del marco que cae en una página (el editable en la página). */
const primaryRectOf = (f: FrameForOrder): { page: number | null; bounds: [number, number, number, number] } | null => {
    const r = (f.rects ?? []).find(x => x.page != null && x.bounds);
    if (r) return { page: r.page, bounds: r.bounds };
    return f.bounds ? { page: f.page, bounds: f.bounds } : null;
};

/**
 * Orden de lectura del panel: por página y posición (arriba→abajo, izquierda→derecha). Incluye solo
 * los marcos de texto editables y las fotos etiquetadas; los marcos sin posición van al final
 * (en el orden del análisis). Una etiqueta no se repite.
 */
export const buildReadingOrder = (frames: FrameForOrder[], photos: PhotoRectLike[] = []): PanelItem[] => {
    const items: Array<PanelItem & { seq: number }> = [];
    const seen = new Set<string>();
    let seq = 0;
    const push = (kind: PanelItemKind, label: string, page: number | null, bounds: [number, number, number, number] | null) => {
        const key = `${kind}:${normalizeTag(label)}`;
        if (!isEditableLabel(label) || seen.has(key)) return;
        seen.add(key);
        items.push({ kind, label, page: bounds ? page : null, x: bounds?.[0] ?? 0, y: bounds?.[1] ?? 0, seq: seq++ });
    };
    for (const f of frames) {
        if (!isEditableFrame(f)) continue;
        const r = primaryRectOf(f);
        push('text', f.label, r?.page ?? null, r?.bounds ?? null);
    }
    for (const p of photos) push('photo', p.label, p.page, p.bounds);
    const cmp = (a: typeof items[number], b: typeof items[number]) => {
        if ((a.page == null) !== (b.page == null)) return a.page == null ? 1 : -1;
        if (a.page !== b.page) return (a.page as number) - (b.page as number);
        if (a.page == null) return a.seq - b.seq;
        return a.y - b.y || a.x - b.x || a.seq - b.seq;
    };
    return items.sort(cmp).map(({ seq: _s, ...rest }) => rest);
};

/** Índice del elemento con esa etiqueta y tipo (-1 si no está). */
export const indexOfItem = (items: PanelItem[], kind: PanelItemKind, label: string): number =>
    items.findIndex(i => i.kind === kind && normalizeTag(i.label) === normalizeTag(label));

/** Elemento vecino (delta ±1) sin dar la vuelta: null en los extremos. */
export const stepItem = (items: PanelItem[], index: number, delta: number): PanelItem | null =>
    items[index + delta] ?? null;

export type CaptionRole = 'leyenda' | 'credito';
export interface PhotoCaption { label: string; role: CaptionRole; reason: 'number' | 'proximity' }

const CAPTION_RE = /^(LEYENDA|PIE|PIEDEFOTO|CREDITO|CREDITOS|CREDITOFOTO|FUENTE)(\d*)$/;
const PHOTO_RE = /^(FOTO|IMAGEN|IMG|FOTOGRAFIA)(\d*)$/;

/** Rol y número de una etiqueta de leyenda/crédito (LEYENDA1, CREDITO2…), o null si no lo es. */
export const parseCaptionLabel = (label: string): { role: CaptionRole; num: string } | null => {
    const m = CAPTION_RE.exec(normalizeTag(label));
    if (!m) return null;
    return { role: m[1].startsWith('LEYENDA') || m[1].startsWith('PIE') ? 'leyenda' : 'credito', num: m[2] };
};

/** Número de una etiqueta de foto (FOTO1 → '1'; FOTO → ''), o null si no parece de foto. */
export const parsePhotoLabel = (label: string): string | null => {
    const m = PHOTO_RE.exec(normalizeTag(label));
    return m ? m[2] : null;
};

/** Distancia máxima (pt) entre el borde de la foto y su leyenda para emparejar por cercanía. */
export const CAPTION_MAX_GAP_PT = 48;

type Bounds = [number, number, number, number];
const overlap1d = (a0: number, a1: number, b0: number, b1: number) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

/** Distancia entre la foto y un texto si este queda debajo o al costado (con solape suficiente); null si no. */
const adjacency = (photo: Bounds, text: Bounds): number | null => {
    const [px0, py0, px1, py1] = photo;
    const [tx0, ty0, tx1, ty1] = text;
    const vOverlap = overlap1d(px0, px1, tx0, tx1);
    const hOverlap = overlap1d(py0, py1, ty0, ty1);
    const below = ty0 - py1;
    if (below >= -4 && below <= CAPTION_MAX_GAP_PT && vOverlap >= 0.3 * Math.min(px1 - px0, tx1 - tx0)) return Math.max(0, below);
    const right = tx0 - px1;
    const left = px0 - tx1;
    const side = Math.min(Math.abs(right) <= CAPTION_MAX_GAP_PT && right >= -4 ? right : Infinity, Math.abs(left) <= CAPTION_MAX_GAP_PT && left >= -4 ? left : Infinity);
    if (side !== Infinity && hOverlap >= 0.3 * Math.min(py1 - py0, ty1 - ty0)) return Math.max(0, side) + 1; // por debajo en preferencia
    return null;
};

/**
 * Leyenda/crédito de una foto. 1) Por número de etiqueta (FOTO1 ↔ LEYENDA1/CREDITO1). 2) Si la foto
 * no tiene pareja numerada: el texto etiquetado LEYENDA/CREDITO más cercano, debajo o al costado en la
 * misma página, solo si es el único candidato claro (sin empate ni etiqueta con otro número, ni más
 * cerca de otra foto). Sin emparejamiento fiable: lista vacía.
 */
export const pairPhotoCaptions = (
    photo: PhotoRectLike,
    texts: FrameForOrder[],
    allPhotos: PhotoRectLike[] = [photo]
): PhotoCaption[] => {
    const photoNum = parsePhotoLabel(photo.label);
    const out: PhotoCaption[] = [];
    const caps = texts
        .filter(isEditableFrame)
        .map(f => ({ f, info: parseCaptionLabel(f.label) }))
        .filter((c): c is { f: FrameForOrder; info: { role: CaptionRole; num: string } } => c.info != null);
    if (photoNum != null && photoNum !== '') {
        for (const role of ['leyenda', 'credito'] as CaptionRole[]) {
            const hit = caps.find(c => c.info.role === role && c.info.num === photoNum);
            if (hit) out.push({ label: hit.f.label, role, reason: 'number' });
        }
    }
    for (const role of ['leyenda', 'credito'] as CaptionRole[]) {
        if (out.some(o => o.role === role)) continue;
        // Los marcos con número solo se emparejan por número; aquí quedan los sin número o con el de esta foto
        const cands = caps
            .filter(c => c.info.role === role && (c.info.num === '' || c.info.num === (photoNum ?? '')))
            .flatMap(c => {
                const r = primaryRectOf(c.f);
                if (!r || r.page == null || r.page !== photo.page) return [];
                const d = adjacency(photo.bounds, r.bounds);
                if (d == null) return [];
                // Si otra foto de la página está más cerca del texto, es de ella
                const closerOther = allPhotos.some(o => o !== photo && o.page === photo.page && (adjacency(o.bounds, r.bounds) ?? Infinity) < d);
                return closerOther ? [] : [{ label: c.f.label, d }];
            })
            .sort((a, b) => a.d - b.d);
        if (cands.length === 0) continue;
        if (cands.length > 1 && cands[1].d - cands[0].d < 8) continue; // empate: no es fiable
        out.push({ label: cands[0].label, role, reason: 'proximity' });
    }
    return out;
};

/** Porcentaje de llenado ideal al que apunta el ajuste con IA (sin pasar de la capacidad). */
export const IDEAL_FILL = 0.95;
/** Por debajo de estos caracteres/palabras no se alarga con IA: no hay base para desarrollar sin inventar. */
export const MIN_CHARS_TO_LENGTHEN = 40;
export const MIN_WORDS_TO_LENGTHEN = 8;
/** Factor máximo de alargado: pedir más que esto obliga a inventar. */
export const MAX_LENGTHEN_FACTOR = 3;

/** Caracteres objetivo = capacidad × llenado ideal (redondeo abajo), nunca por encima de la capacidad. */
export const targetChars = (capacityChars: number | null | undefined, ideal = IDEAL_FILL): number | null => {
    if (!capacityChars || capacityChars <= 0) return null;
    return Math.max(1, Math.min(capacityChars, Math.floor(capacityChars * ideal)));
};

export type AdjustAction = 'shorten' | 'lengthen' | 'ok' | 'unknown' | 'too-short';
export interface AdjustPlan {
    action: AdjustAction;
    target: number | null;
    message?: string;
}

/** Qué hacer con el texto de un marco: acortar (sobra), alargar (falta), nada (cabe), o avisar (sin medida / muy corto). */
export const planAdjust = (
    text: string,
    capacityChars: number | null | undefined,
    capacityWords: number | null | undefined,
    fillThreshold = 0.9,
    ideal = IDEAL_FILL
): AdjustPlan => {
    const st = classifyCount(text, capacityChars, capacityWords, fillThreshold);
    const target = targetChars(capacityChars, ideal);
    if (st.state === 'unknown' || target == null) return { action: 'unknown', target: null, message: 'Este marco no tiene capacidad medida todavía: actualiza la vista para ajustarlo.' };
    if (st.state === 'fit') return { action: 'ok', target, message: 'El texto ya cabe en el marco.' };
    if (st.state === 'over') return { action: 'shorten', target };
    if (st.chars < MIN_CHARS_TO_LENGTHEN || st.words < MIN_WORDS_TO_LENGTHEN || target / Math.max(1, st.chars) > MAX_LENGTHEN_FACTOR) {
        return { action: 'too-short', target, message: 'El texto es demasiado corto para alargarlo sin inventar datos: escribe más contenido y vuelve a intentarlo.' };
    }
    return { action: 'lengthen', target };
};

export interface AdjustPromptInput {
    text: string;
    label: string;
    action: 'shorten' | 'lengthen';
    target: number;
    capacityChars: number;
    capacityWords?: number | null;
    tone?: string;
    glossary?: string;
}

/** Prompt para ajustar el texto a la medida del marco (acortar o alargar sin inventar). */
export const buildAdjustPrompt = (p: AdjustPromptInput): string => {
    const cur = countText(p.text).chars;
    const lines = [
        'Eres un editor de textos para publicaciones impresas (InDesign). Ajusta el texto de un marco a su medida.',
        '',
        `Marco: ${p.label || 'sin etiqueta'}`,
        `Tono de voz: ${p.tone?.trim() || 'Profesional y preciso'}`,
        `Glosario/Reglas: ${p.glossary?.trim() || 'Ninguna'}`,
        '',
        `Texto actual (${cur} caracteres):`,
        '<<<',
        p.text.trim(),
        '>>>',
        '',
        'TAREA:',
        p.action === 'shorten'
            ? `- Acorta el texto a unos ${p.target} caracteres (el texto actual tiene ${cur}, la capacidad del marco es ${p.capacityChars}). Suprime lo accesorio y condensa la redacción.`
            : `- Alarga el texto a unos ${p.target} caracteres (el texto actual tiene ${cur}, la capacidad del marco es ${p.capacityChars}). Desarrolla SOLO lo que el texto ya dice, con más detalle de redacción y conectores. NO inventes datos, cifras, nombres, citas ni hechos nuevos; si no puedes llegar al objetivo sin inventar, quédate lo más cerca posible.`,
        `- NUNCA superes ${p.capacityChars} caracteres${p.capacityWords ? ` ni ${p.capacityWords} palabras` : ''}.`,
        '- Conserva el sentido, los datos, los nombres propios y las cifras exactos.',
        '- Escribe en español.',
        '- Devuelve texto plano, sin markdown, sin comillas envolventes, sin explicaciones ni encabezados.',
        '- Conserva tal cual el marcado del texto: **negrita**, las líneas que empiezan por "=" (intertítulo) o por "\\" (no es intertítulo) y "@@" (crédito); no añadas otro.',
        '- Mantén los mismos saltos de párrafo (el mismo número de párrafos separados por línea en blanco o salto de línea).',
        '',
        'Devuelve ÚNICAMENTE el texto resultante.',
    ];
    return lines.join('\n');
};

/** Limpia la respuesta de la IA: sin vallas de código, comillas envolventes ni prefijos tipo "Texto:". */
export const cleanAiText = (raw: string): string => {
    let t = sanitizePlainText(raw ?? '').trim();
    const fence = /^```[a-zA-Z]*\n([\s\S]*?)\n?```$/.exec(t);
    if (fence) t = fence[1].trim();
    t = t.replace(/^(?:texto(?: (?:resultante|ajustado|final))?|resultado)\s*:\s*/i, '');
    const pairs: Array<[string, string]> = [['"', '"'], ['“', '”'], ['«', '»']];
    for (const [a, b] of pairs) {
        if (t.length > 1 && t.startsWith(a) && t.endsWith(b) && !t.slice(1, -1).includes(a)) { t = t.slice(1, -1).trim(); break; }
    }
    return t;
};

const paragraphCount = (t: string) => t.trim().split(/\n+/).filter(s => s.trim()).length;

export interface ProposalCheck {
    /** La propuesta es utilizable (no vacía, distinta y cabe en el marco). */
    ok: boolean;
    status: CountStatus;
    /** Mensaje para el usuario cuando no es del todo válida o hay advertencias. */
    issues: string[];
}

/** Valida una propuesta de la IA con la misma estimación local que el contador del marco. */
export const validateProposal = (
    proposal: string,
    original: string,
    capacityChars: number | null | undefined,
    capacityWords: number | null | undefined,
    fillThreshold = 0.9
): ProposalCheck => {
    const status = classifyCount(proposal, capacityChars, capacityWords, fillThreshold, true);
    const issues: string[] = [];
    let ok = true;
    if (!proposal.trim()) { ok = false; issues.push('La IA devolvió un texto vacío.'); }
    else if (proposal.trim() === (original ?? '').trim()) { ok = false; issues.push('La propuesta es idéntica al texto actual.'); }
    if (status.state === 'over') {
        ok = false;
        issues.push(status.overChars > 0 ? `No cabe: sobran ${status.overChars} caracteres.` : `No cabe: sobran ${status.overWords} palabras.`);
    } else if (status.state === 'short' && capacityChars) {
        issues.push(`Cabe, pero queda corto (${status.chars}/${capacityChars} caracteres).`);
    }
    if (proposal.trim() && paragraphCount(proposal) !== paragraphCount(original ?? '')) {
        issues.push('El número de párrafos cambió respecto al original.');
    }
    return { ok, status, issues };
};


// --------------------------------------------------------------------------- //
// Selección por punto (estilo InDesign): qué marco se elige al hacer clic en la página
// --------------------------------------------------------------------------- //

export type Bounds4 = [number, number, number, number];

/** Marco que se puede elegir en la página (texto o foto); `bounds` en pt relativos a la página. */
export interface PageBox {
    kind: PanelItemKind;
    label: string;
    bounds: Bounds4;
    /** Tramo de continuación de un texto encadenado (se edita en otra página). */
    continuation?: boolean;
}

export const boxKey = (b: Pick<PageBox, 'kind' | 'label'>): string => `${b.kind}:${normalizeTag(b.label)}`;

export const boxArea = (b: Pick<PageBox, 'bounds'>): number =>
    Math.max(0, b.bounds[2] - b.bounds[0]) * Math.max(0, b.bounds[3] - b.bounds[1]);

export const boxContains = (b: Pick<PageBox, 'bounds'>, x: number, y: number): boolean =>
    x >= b.bounds[0] && x <= b.bounds[2] && y >= b.bounds[1] && y <= b.bounds[3];

/**
 * Marcos que contienen el punto, del de menor área al de mayor (el más específico primero; a igual
 * área se respeta el orden de entrada). Una misma clave (kind+etiqueta) no se repite.
 */
export const boxesAt = (boxes: PageBox[], x: number, y: number): PageBox[] => {
    const seen = new Set<string>();
    return boxes
        .map((b, i) => ({ b, i }))
        .filter(({ b }) => boxContains(b, x, y))
        .sort((p, q) => boxArea(p.b) - boxArea(q.b) || p.i - q.i)
        .map(({ b }) => b)
        .filter(b => { const k = boxKey(b); if (seen.has(k)) return false; seen.add(k); return true; });
};

/** Marco de FOTO de menor área bajo el punto (para soltar una imagen aunque haya texto encima). */
export const photoBoxAt = (boxes: PageBox[], x: number, y: number): PageBox | null =>
    boxesAt(boxes.filter(b => b.kind === 'photo'), x, y)[0] ?? null;

/** Último clic de selección: posición (px de pantalla) y clave del marco que eligió. */
export interface LastPick { x: number; y: number; key: string }

/** Tolerancia (px de pantalla) para considerar "el mismo punto" en clics repetidos. */
export const CYCLE_TOLERANCE_PX = 4;

/**
 * Marco elegido por un clic en (x, y) (px de pantalla): el de menor área; si el clic repite el
 * punto del anterior (dentro de la tolerancia) y ese marco sigue entre los candidatos, el
 * siguiente de la lista (cíclico), como Ctrl+clic en InDesign.
 */
export const cycleSelect = (
    candidates: PageBox[],
    last: LastPick | null,
    x: number,
    y: number,
    tol = CYCLE_TOLERANCE_PX
): PageBox | null => {
    if (candidates.length === 0) return null;
    if (last && Math.hypot(last.x - x, last.y - y) <= tol) {
        const i = candidates.findIndex(c => boxKey(c) === last.key);
        if (i >= 0) return candidates[(i + 1) % candidates.length];
    }
    return candidates[0];
};

/** Texto de una opción del selector "Ir a marco…": «TITULO1 · texto · pág. 2». */
export const describeItem = (item: PanelItem, pageNumber: number | null): string =>
    `${item.label} · ${item.kind === 'photo' ? 'foto' : 'texto'}${pageNumber != null ? ` · pág. ${pageNumber}` : ''}`;


// --------------------------------------------------------------------------- //
// Huecos al pie de columna (los calcula el backend con el PDF del render)
// --------------------------------------------------------------------------- //
/** "Columna 2: hueco de 3 líneas" */
export const gapLabel = (g: Pick<FrameGap, 'column' | 'lines'>): string =>
    `Columna ${g.column}: hueco de ${g.lines} ${g.lines === 1 ? 'línea' : 'líneas'}`;

/** "3 filas de la tabla no caben" (aviso de la etiqueta del marco y de la galera). */
export const tableOversetLabel = (n: number): string => `${n} ${n === 1 ? 'fila de la tabla no cabe' : 'filas de la tabla no caben'}`;

/** "viuda en col. 1", "huérfana en col. 3", "sílaba suelta al final" (con "≈ " si el texto cambió desde el render). */
export const breakLabel = (b: Pick<FrameBreak, 'kind' | 'column'>, approx = false): string =>
    `${approx ? '≈ ' : ''}${b.kind === 'widow' ? `viuda en col. ${b.column}` : b.kind === 'orphan' ? `huérfana en col. ${b.column}` : 'sílaba suelta al final'}`;

/** Explicación de una línea suelta (tooltip y panel de la galera). */
export const breakTitle = (b: Pick<FrameBreak, 'kind' | 'column' | 'text'>): string => {
    const t = b.text.trim();
    if (b.kind === 'widow') return `Viuda: la última línea de un párrafo («${t}») queda sola arriba de la columna ${b.column}. «Ajustar» intenta recuperarla con tracking.`;
    if (b.kind === 'orphan') return `Huérfana: la primera línea de un párrafo («${t}») queda sola al pie de la columna ${b.column}. «Ajustar» intenta empujar el párrafo con tracking.`;
    return `Sílaba suelta: el párrafo acaba con una línea muy corta («${t}»). «Ajustar» intenta absorberla con tracking.`;
};

/**
 * Conserva los huecos de las páginas que el último refresco no analizó: el backend solo mide las páginas
 * renderizadas (`gapPages`) y devuelve `gaps` únicamente para ellas. Un marco sin `gaps` hereda los anteriores; con
 * `gaps`, los huecos de marcos situados en páginas no analizadas se mantienen y los demás se sustituyen.
 */
export const mergeGaps = <T extends Pick<FrameAnalysis, 'label' | 'rects'> & { gaps?: FrameGap[]; gapPages?: number[]; emptyLast?: number | null; cpl?: number | null; lastFill?: number | null; breaks?: FrameBreak[] | null }>(prev: T[] | undefined, next: T[]): T[] => {
    if (!prev?.length) return next;
    const byLabel = new Map(prev.map(f => [normalizeTag(f.label), f]));
    return next.map(f => {
        const old = byLabel.get(normalizeTag(f.label))?.gaps ?? [];
        const prevEmpty = byLabel.get(normalizeTag(f.label))?.emptyLast;
        if (f.emptyLast == null && prevEmpty != null) {
            const o = byLabel.get(normalizeTag(f.label))!;
            f = { ...f, emptyLast: prevEmpty, cpl: f.cpl ?? o.cpl, lastFill: f.lastFill ?? o.lastFill }; // página no medida: se conserva
        }
        if (f.breaks == null) { const ob = byLabel.get(normalizeTag(f.label))?.breaks; if (ob) f = { ...f, breaks: ob }; } // página no medida: se conserva
        if (!f.gaps) return old.length ? { ...f, gaps: old } : f;
        const analyzed = new Set(f.gapPages ?? []);
        const pageOf = new Map(f.rects.map(r => [r.frameId, r.page]));
        const kept = old.filter(g => { const pg = pageOf.get(g.frameId); return pg != null && !analyzed.has(pg); });
        return { ...f, gaps: [...kept, ...f.gaps].sort((a, b) => a.column - b.column) };
    });
};

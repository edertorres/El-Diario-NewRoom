/**
 * Tablas del texto de los marcos (lógica pura: sin React ni IDML).
 *
 * Sintaxis del bloque (una tabla por bloque, dentro del texto de un marco de cuerpo):
 *
 *   [tabla]                       también `[tabla real]` o `[tabla tabuladores]` / `[tabla tabuladores puntos]`
 *   # Título opcional             línea que empieza por "# " (sale sobre la tabla)
 *   Municipio | Votos | %         una fila por línea, celdas separadas por " | " (un "|" literal: `\|`)
 *   --- | ---: | ---:             línea separadora: las filas anteriores son el ENCABEZADO; `---:` alinea a la
 *                                 derecha (cifras), `:---:` centra, `---` a la izquierda
 *   Pereira | 120.345 | 45,2 %
 *   Total | << | 100              `<<` = celda combinada con la de la izquierda; `^^` = con la de arriba
 *   Fuente: Registraduría         líneas SIN barra después de las filas = fuente / nota (cursiva pequeña)
 *   [/tabla]
 *
 * Tipo: `[tabla]` decide solo (tabla real si hay encabezado, celdas combinadas o 4 o más columnas; texto con
 * tabuladores si son 2 o 3 columnas sin encabezado ni combinadas). `[tabla real]` y `[tabla tabuladores]` lo fuerzan.
 *
 * Pegado: `clipboardTableToBlock` convierte el portapapeles (text/html de Excel, LibreOffice, Google Sheets o la web;
 * o TSV en text/plain) en este bloque, normalizando las cifras al formato colombiano.
 */

/** Carácter con el que DesignCraft cuenta una tabla dentro del texto de la historia (U+E009, 3 bytes UTF-8). */
export const TABLE_MARK = '';
const NBSP = ' ';

export type TableMode = 'auto' | 'real' | 'tabs';
export type CellAlign = 'l' | 'r' | 'c';

export interface TableModel {
    /** Celdas de la rejilla rectangular; `<<` y `^^` marcan las cubiertas por una combinación. */
    rows: string[][];
    /** Filas de encabezado (las anteriores a la línea separadora). */
    header: number;
    /** Alineación de cada columna. */
    align: CellAlign[];
    caption: string;
    notes: string[];
    /** Tipo pedido en la apertura (`[tabla real]`...); `auto` = decide `resolveMode`. */
    mode: TableMode;
    /** Relleno punteado antes de la última columna (solo tabuladores). */
    dots: boolean;
    /** Había línea separadora en el bloque. */
    hasSeparator: boolean;
    /** Línea (0-based, relativa al texto) de cada fila / del título / de cada nota: para trasladar posiciones. */
    srcRows: number[];
    srcCaption: number;
    srcNotes: number[];
}

export interface TableBlock {
    /** Líneas [first, last] del bloque (la de apertura y la de cierre incluidas), 0-based. */
    first: number;
    last: number;
    model: TableModel;
}

// --------------------------------------------------------------------------- //
// Bloque -> modelo
// --------------------------------------------------------------------------- //
const OPEN_RE = /^\s*\[tabla((?:\s+[^\]\s]+)*)\s*\]\s*$/i;
const CLOSE_RE = /^\s*\[\/tabla\]\s*$/i;
const SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const TAG_LINE = /^##\S/;

/** Líneas de un texto (sin romper por U+2028, que es un salto forzado dentro del párrafo). */
const splitLines = (text: string): string[] => (text ?? '').split(/\r?\n/);

/** Divide una fila por las barras sin escapar. Con barras en los bordes (`| a | b |`) se descartan; si no, los vacíos se conservan. */
export const splitCells = (line: string): string[] => {
    const t = line.trim();
    const parts: string[] = [];
    let cur = '';
    for (let i = 0; i < t.length; i++) {
        const ch = t[i];
        if (ch === '\\' && t[i + 1] === '|') { cur += '|'; i++; }
        else if (ch === '|') { parts.push(cur); cur = ''; }
        else cur += ch;
    }
    parts.push(cur);
    const cells = parts.map(c => c.trim());
    if (t.startsWith('|') && cells.length > 1) { cells.shift(); if (t.endsWith('|') && !t.endsWith('\\|')) cells.pop(); }
    return cells;
};

const hasPipe = (line: string): boolean => /(^|[^\\])\|/.test(line);

/** Parsea las líneas de DENTRO del bloque. `open` es la línea de apertura (para el tipo) y `firstLine` el índice de la primera línea de contenido. */
export const parseTableLines = (open: string, lines: string[], firstLine = 0): TableModel => {
    const opts = (OPEN_RE.exec(open)?.[1] ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const mode: TableMode = opts.some(o => /^(real|tabla)$/.test(o)) ? 'real' : opts.some(o => /^(tab|tabs|tabulador|tabuladores)$/.test(o)) ? 'tabs' : 'auto';
    const dots = opts.some(o => /^(puntos|punteado|dots)$/.test(o));
    let caption = '', srcCaption = -1;
    const rows: string[][] = [], srcRows: number[] = [];
    const notes: string[] = [], srcNotes: number[] = [];
    let header = 0, hasSeparator = false;
    let align: CellAlign[] = [];
    lines.forEach((raw, k) => {
        const l = raw.trim();
        if (!l) return;
        const ln = firstLine + k;
        if (/^#\s/.test(l) && !caption && !rows.length) { caption = l.slice(2).trim(); srcCaption = ln; return; }
        if (SEP_RE.test(l) && hasPipe(l) && !hasSeparator) {
            hasSeparator = true;
            header = rows.length;
            align = splitCells(l).map(c => (c.startsWith(':') && c.endsWith(':') ? 'c' : c.endsWith(':') ? 'r' : 'l'));
            return;
        }
        if (!hasPipe(l)) { notes.push(l); srcNotes.push(ln); return; }
        if (notes.length) return; // las filas con barra tras una nota no forman parte de la tabla
        rows.push(splitCells(l)); srcRows.push(ln);
    });
    const nc = Math.max(0, ...rows.map(r => r.length));
    const sq = rows.map(r => r.concat(Array(nc - r.length).fill('')));
    if (!hasSeparator) {
        // sin línea separadora: las columnas de cifras (la mayoría de las celdas del cuerpo lo son) van a la derecha
        for (let c = 0; c < nc; c++) {
            const body = sq.map(r => r[c]).filter(t => t !== '' && t !== '<<' && t !== '^^');
            align.push(body.length >= 1 && body.filter(isNumericCell).length / body.length >= 0.6 ? 'r' : 'l');
        }
    }
    while (align.length < nc) align.push('l');
    return { rows: sq, header: Math.min(header, Math.max(0, sq.length - 1)), align: align.slice(0, nc), caption, notes, mode, dots, hasSeparator, srcRows, srcCaption, srcNotes };
};

/** Bloques `[tabla]…[/tabla]` del texto. Un bloque sin cierre (antes de la siguiente `##ETIQUETA` o del fin) no cuenta. */
export const findTableBlocks = (text: string): TableBlock[] => {
    const lines = splitLines(text);
    const out: TableBlock[] = [];
    for (let i = 0; i < lines.length; i++) {
        if (!OPEN_RE.test(lines[i])) continue;
        let j = i + 1;
        while (j < lines.length && !CLOSE_RE.test(lines[j]) && !TAG_LINE.test(lines[j]) && !OPEN_RE.test(lines[j])) j++;
        if (j >= lines.length || !CLOSE_RE.test(lines[j])) continue;
        const model = parseTableLines(lines[i], lines.slice(i + 1, j), i + 1);
        if (model.rows.length && model.rows[0].length >= 2) out.push({ first: i, last: j, model });
        else continue;
        i = j;
    }
    return out;
};

/** ¿Alguna celda está combinada? */
export const hasMerges = (m: TableModel): boolean => m.rows.some(r => r.some(c => c === '<<' || c === '^^'));

/** Tipo efectivo: tabla real con encabezado, celdas combinadas o 4+ columnas; si no, tabuladores. */
export const resolveMode = (m: TableModel): 'real' | 'tabs' => {
    if (m.mode === 'real') return 'real';
    if (m.mode === 'tabs') return 'tabs';
    const nc = m.rows[0]?.length ?? 0;
    return m.header > 0 || hasMerges(m) || nc >= 4 ? 'real' : 'tabs';
};

/** Una celda ancla de la rejilla (con sus combinaciones) o cubierta. */
export interface GridCell { r: number; c: number; rs: number; cs: number; text: string }

/** Celdas ancla con sus extensiones (las cubiertas por `<<`/`^^` no aparecen). */
export const gridCells = (m: TableModel): GridCell[] => {
    const nr = m.rows.length, nc = m.rows[0]?.length ?? 0;
    const out: GridCell[] = [];
    for (let r = 0; r < nr; r++) {
        for (let c = 0; c < nc; c++) {
            const t = m.rows[r][c];
            if (t === '<<' || t === '^^') continue;
            let cs = 1, rs = 1;
            while (c + cs < nc && m.rows[r][c + cs] === '<<') cs++;
            while (r + rs < nr && m.rows[r + rs][c] === '^^') rs++;
            out.push({ r, c, rs, cs, text: t });
        }
    }
    return out;
};

// --------------------------------------------------------------------------- //
// Modelo -> bloque
// --------------------------------------------------------------------------- //
const esc = (s: string): string => s.replace(/\|/g, '\\|');

export const serializeTable = (m: TableModel): string => {
    const tag = m.mode === 'real' ? '[tabla real]' : m.mode === 'tabs' ? `[tabla tabuladores${m.dots ? ' puntos' : ''}]` : '[tabla]';
    const sep = m.align.map(a => (a === 'r' ? '---:' : a === 'c' ? ':---:' : '---')).join(' | ');
    const out = [tag];
    if (m.caption) out.push(`# ${m.caption}`);
    if (m.hasSeparator && m.header === 0) out.push(sep);
    m.rows.forEach((r, i) => {
        out.push(r.map(esc).join(' | ').trimEnd());
        if (m.hasSeparator && m.header > 0 && i === m.header - 1) out.push(sep);
    });
    out.push(...m.notes, '[/tabla]');
    return out.join('\n');
};

/** Sustituye el bloque `block` del texto por el modelo editado. */
export const replaceTableBlock = (text: string, block: TableBlock, model: TableModel): string => {
    const lines = splitLines(text);
    lines.splice(block.first, block.last - block.first + 1, ...serializeTable(model).split('\n'));
    return lines.join('\n');
};

// --------------------------------------------------------------------------- //
// Líneas visibles (lo que DesignCraft compone) para el contador y el mapa de desborde
// --------------------------------------------------------------------------- //
export interface VisibleLine { text: string; srcLine: number }

/** Párrafos que produce el bloque en la historia: título, la tabla (marcador U+E009) o una línea por fila con tabuladores, y notas. */
export const tableVisibleLines = (block: TableBlock): VisibleLine[] => {
    const m = block.model;
    const out: VisibleLine[] = [];
    if (m.caption) out.push({ text: m.caption, srcLine: m.srcCaption });
    if (resolveMode(m) === 'real') out.push({ text: TABLE_MARK, srcLine: block.first });
    else m.rows.forEach((r, i) => out.push({ text: tabRowText(r, i >= m.header), srcLine: m.srcRows[i] }));
    m.notes.forEach((n, i) => out.push({ text: n, srcLine: m.srcNotes[i] }));
    return out;
};

/** Texto de una fila en modo tabuladores. */
export const tabRowText = (row: string[], normalize = false): string =>
    row.map(c => (c === '<<' || c === '^^' ? '' : normalize ? normalizeNumber(c) : c)).join('\t');

// --------------------------------------------------------------------------- //
// Cifras: formato colombiano
// --------------------------------------------------------------------------- //
const group3 = (digits: string): string => digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.');

interface Core { int: string; frac: string; grouped: boolean }

const sameNum = (a: number, b: number): boolean => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

/**
 * Lee la parte numérica de una celda. `raw` es el valor crudo del portapapeles (ya escalado a lo que se ve: un 0,452 de
 * un porcentaje llega como 45,2) y desempata si el único separador es de miles o decimal. null si no es una cifra válida.
 */
const parseCore = (core: string, raw?: number): Core | null => {
    let s = core.replace(/[   ]/g, ' ').trim();
    let grouped = false;
    if (/\s/.test(s)) {
        if (!/^\d{1,3}( \d{3})+([.,]\d+)?$/.test(s)) return null;
        s = s.replace(/ /g, '');
        grouped = true;
    }
    s = s.replace(/'/g, '');
    if (!/^\d[\d.,]*$/.test(s) || /[.,]$/.test(s)) return null;
    const nd = (s.match(/\./g) ?? []).length, nc = (s.match(/,/g) ?? []).length;
    const last = Math.max(s.lastIndexOf('.'), s.lastIndexOf(','));
    const digits = (x: string) => x.replace(/[.,]/g, '');
    const groupedOk = (x: string, sep: string) => new RegExp(`^\\d{1,3}(\\${sep}\\d{3})+$`).test(x);
    if (nd && nc) {
        const dec = s[last], thou = dec === ',' ? '.' : ',';
        const ip = s.slice(0, last);
        if (!groupedOk(ip, thou)) return null;
        return { int: digits(ip), frac: s.slice(last + 1), grouped: true };
    }
    if (nd + nc === 0) return { int: s, frac: '', grouped };
    const sep = nd ? '.' : ',';
    if (nd + nc > 1) {
        if (!groupedOk(s, sep)) return null;
        return { int: digits(s), frac: '', grouped: true };
    }
    // un solo separador: ¿miles o decimal?
    const ip = s.slice(0, last), fp = s.slice(last + 1);
    const asThousands = (): Core => ({ int: ip + fp, frac: '', grouped: true });
    const asDecimal = (): Core => ({ int: ip, frac: fp, grouped });
    const thousandsShape = fp.length === 3 && ip.length <= 3 && !ip.startsWith('0');
    if (raw !== undefined && Number.isFinite(raw)) {
        if (sameNum(Number(ip + fp), raw) && thousandsShape) return asThousands();
        if (sameNum(Number(`${ip}.${fp}`), raw)) return asDecimal();
        if (sameNum(Number(ip + fp), raw)) return asThousands();
    }
    return thousandsShape ? asThousands() : asDecimal();
};

const NUM_CELL = /^([(+\-−–]*)\s*([$€£]?)\s*([\d][\d.,'\s   ]*)\s*(%|[$€£])?\s*(\)?)$/;

/** ¿La celda es solo una cifra (con signo, moneda, % o paréntesis)? */
export const isNumericCell = (s: string): boolean => {
    const t = (s ?? '').trim();
    return !!t && NUM_CELL.test(t) && parseCore(NUM_CELL.exec(t)![3]) !== null;
};

/**
 * Cifra al formato colombiano: miles con punto y decimales con coma (`120.345`, `45,2`), con espacio duro entre la
 * cifra y el `%` o la moneda. Un número entero de 4 cifras sin separador (un año, un código) no se agrupa; con 5 o más
 * sí. Si la celda no es una cifra se devuelve igual. `raw` es el valor crudo del portapapeles, si lo hay.
 */
export const normalizeNumber = (text: string, raw?: number): string => {
    const t = (text ?? '').trim();
    const m = NUM_CELL.exec(t);
    if (!m) return text;
    const [, sign, cur, core, suffix, close] = m;
    const scaled = raw !== undefined && suffix === '%' ? raw * 100 : raw;
    const p = parseCore(core, scaled);
    if (!p) return text;
    const int = p.int.length >= 5 || (p.grouped && p.int.length >= 4) ? group3(p.int) : p.int;
    const num = p.frac ? `${int},${p.frac}` : int;
    return `${sign}${cur ? cur + NBSP : ''}${num}${suffix ? (suffix === '%' ? NBSP : '') + suffix : ''}${close}`;
};

// --------------------------------------------------------------------------- //
// Portapapeles -> bloque
// --------------------------------------------------------------------------- //
interface ClipCell { r: number; c: number; cs: number; rs: number; text: string; th: boolean; bold: boolean; align: string; raw?: number }
interface ClipGrid {
    origin: 'excel' | 'sheets' | 'libreoffice' | 'web' | 'tsv';
    caption: string;
    nr: number;
    nc: number;
    grid: Array<Array<ClipCell | undefined>>;
    thead: boolean;
}

const clean = (s: string): string => s.replace(/[   ]/g, ' ').replace(/[ \t\r\n]+/g, ' ').trim();

const parseRaw = (td: Element): number | undefined => {
    const attr = td.getAttribute('x:num') ?? td.getAttribute('sdval');
    if (attr != null && attr !== '') { const v = Number(attr); if (Number.isFinite(v)) return v; }
    const ds = td.getAttribute('data-sheets-value');
    if (ds) { const m = /"1"\s*:\s*3\s*,\s*"3"\s*:\s*(-?[\d.eE+-]+)/.exec(ds); if (m) { const v = Number(m[1]); if (Number.isFinite(v)) return v; } }
    return undefined;
};

const isHidden = (el: Element): boolean => /display\s*:\s*none/i.test(el.getAttribute('style') ?? '') || el.hasAttribute('hidden');

const boldClassesOf = (doc: Document): Set<string> => {
    const out = new Set<string>();
    const css = Array.from(doc.querySelectorAll('style')).map(s => s.textContent ?? '').join('\n');
    for (const m of css.matchAll(/\.([\w-]+)\s*\{([^}]*)\}/g)) if (/font-weight\s*:\s*(bold|[6-9]00)/i.test(m[2])) out.add(m[1]);
    return out;
};

const cellText = (td: Element): string => {
    const c = td.cloneNode(true) as Element;
    c.querySelectorAll('br').forEach(b => b.replaceWith(' '));
    c.querySelectorAll('sup.reference, style, script, [hidden], [style*="display:none"], [style*="display: none"]').forEach(e => e.remove());
    return clean(c.textContent ?? '');
};

const gridFromHtml = (html: string): ClipGrid | null => {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const tables = Array.from(doc.querySelectorAll('table')).filter(t => !t.parentElement?.closest('table'));
    if (!tables.length) return null;
    const table = tables.sort((a, b) => b.querySelectorAll('td,th').length - a.querySelectorAll('td,th').length)[0];
    const origin: ClipGrid['origin'] = /google-sheets-html-origin/i.test(html) ? 'sheets'
        : /ProgId[^>]*Excel|urn:schemas-microsoft-com:office:excel/i.test(html) ? 'excel'
        : /generator"?\s+content="?LibreOffice/i.test(html) || /\ssdval=/.test(html) ? 'libreoffice' : 'web';
    const boldCls = boldClassesOf(doc);
    const cap = table.querySelector('caption');
    const trs = Array.from(table.querySelectorAll('tr')).filter(tr => tr.closest('table') === table && !isHidden(tr) && tr.getAttribute('height') !== '0');
    const grid: ClipGrid['grid'] = [];
    trs.forEach((tr, r) => {
        grid[r] = grid[r] ?? [];
        let c = 0;
        Array.from(tr.children).filter(x => /^(td|th)$/i.test(x.tagName) && !isHidden(x)).forEach(td => {
            while (grid[r][c]) c++;
            const cs = Math.max(1, parseInt(td.getAttribute('colspan') ?? '1', 10) || 1);
            const rs = Math.max(1, parseInt(td.getAttribute('rowspan') ?? '1', 10) || 1);
            const style = td.getAttribute('style') ?? '';
            const align = (td.getAttribute('align') ?? /text-align\s*:\s*(\w+)/i.exec(style)?.[1] ?? '').toLowerCase();
            const bold = !!td.querySelector('b,strong') || /font-weight\s*:\s*(bold|[6-9]00)/i.test(style) || td.className.split(/\s+/).some(k => boldCls.has(k));
            const cell: ClipCell = { r, c, cs, rs, text: cellText(td), th: td.tagName.toUpperCase() === 'TH', bold, align, raw: parseRaw(td) };
            for (let i = 0; i < rs; i++) for (let j = 0; j < cs; j++) { grid[r + i] = grid[r + i] ?? []; grid[r + i][c + j] = cell; }
            c += cs;
        });
    });
    const nr = grid.length;
    const nc = Math.max(0, ...grid.map(g => g.length));
    if (nr < 1 || nc < 1) return null;
    return { origin, caption: cap ? clean(cap.textContent ?? '') : '', nr, nc, grid, thead: !!table.querySelector('thead') };
};

/** TSV (con comillas de Excel/Sheets para celdas con saltos de línea) -> rejilla; null si no parece una tabla. */
const gridFromTsv = (text: string): ClipGrid | null => {
    const rows: string[][] = [];
    let row: string[] = [], cur = '', q = false;
    const t = text.replace(/\r\n?/g, '\n');
    for (let i = 0; i < t.length; i++) {
        const ch = t[i];
        if (q) { if (ch === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
        else if (ch === '"' && cur === '') q = true;
        else if (ch === '\t') { row.push(cur); cur = ''; }
        else if (ch === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
        else cur += ch;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    while (rows.length && rows[rows.length - 1].every(x => x === '')) rows.pop();
    if (rows.length < 2 || rows.filter(r => r.length > 1).length < Math.ceil(rows.length / 2)) return null;
    const nc = Math.max(...rows.map(r => r.length));
    const grid = rows.map((r, ri) => Array.from({ length: nc }, (_, c): ClipCell => ({ r: ri, c, cs: 1, rs: 1, text: clean(r[c] ?? ''), th: false, bold: false, align: '' })));
    return { origin: 'tsv', caption: '', nr: rows.length, nc, grid, thead: false };
};

const NOTE_RE = /^(fuente|fuentes|nota|notas|source)\s*[:.]/i;

/** Rejilla del portapapeles -> modelo de tabla (cabecera, alineaciones, título y fuente detectados; filas/columnas vacías fuera). */
const gridToModel = (g: ClipGrid): TableModel | null => {
    // matriz de celdas (ancla repetida en las cubiertas) sin filas ni columnas totalmente vacías
    let grid = g.grid.map(r => Array.from({ length: g.nc }, (_, c) => r[c]));
    grid = grid.filter(r => r.some(x => x && x.text !== ''));
    if (!grid.length) return null;
    const keep: number[] = [];
    for (let c = 0; c < g.nc; c++) if (grid.some(r => r[c] && r[c]!.text !== '')) keep.push(c);
    if (keep.length < 2) return null;
    grid = grid.map(r => keep.map(c => r[c]));
    const nc = keep.length;
    const spansAll = (r: Array<ClipCell | undefined>) => new Set(r.filter(Boolean)).size === 1 && r[0] !== undefined && r.every(x => x === r[0]);
    const onlyFirst = (r: Array<ClipCell | undefined>) => (r[0]?.text ?? '') !== '' && r.slice(1).every(x => !x || x === r[0] || x.text === '');
    // título: primera fila de una sola celda a todo el ancho (o el <caption>)
    let caption = g.caption;
    if (!caption && grid.length > 2 && (spansAll(grid[0]) || onlyFirst(grid[0])) && !NOTE_RE.test(grid[0][0]?.text ?? '') && !isNumericCell(grid[0][0]?.text ?? '')) {
        caption = grid[0][0]!.text;
        grid = grid.slice(1);
    }
    // fuente / notas: últimas filas de una sola celda a todo el ancho o que empiezan por "Fuente:"
    const notes: string[] = [];
    while (grid.length > 2 && (spansAll(grid[grid.length - 1]) || (NOTE_RE.test(grid[grid.length - 1][0]?.text ?? '') && onlyFirst(grid[grid.length - 1])))) {
        notes.unshift(grid[grid.length - 1][0]!.text);
        grid = grid.slice(0, -1);
    }
    const nr = grid.length;
    // columnas numéricas
    const numeric = (x?: ClipCell) => !!x && x.text !== '' && (x.raw !== undefined || isNumericCell(x.text));
    const colNum: boolean[] = [];
    for (let c = 0; c < nc; c++) {
        const body = grid.map(r => r[c]).filter((x): x is ClipCell => !!x && x.text !== '' && !x.th && x.cs === 1);
        colNum[c] = body.length > 1 && body.filter(numeric).length / body.length >= 0.6;
    }
    // encabezado
    let header = 0;
    const allTh = (r: Array<ClipCell | undefined>) => r.every(x => !x || x.th);
    if (g.thead || grid.some(allTh)) { while (header < nr - 1 && allTh(grid[header])) header++; }
    else {
        while (header < Math.min(2, nr - 1)) {
            const txt = grid[header].filter((x): x is ClipCell => !!x && x.text !== '');
            if (txt.length && txt.every(x => !numeric(x))) header++; else break;
        }
        const firstBold = grid[0].every(x => !x || x.text === '' || x.bold);
        const bodyHasNums = grid.slice(header).some(r => r.some((x, c) => colNum[c] && numeric(x)));
        if (header === 0 && firstBold && nr > 1) header = 1;
        else if (header > 0 && !bodyHasNums) header = firstBold ? 1 : 0;
    }
    // cuerpo a texto normalizado
    const seen = new Map<ClipCell, [number, number]>();
    const rows: string[][] = [];
    for (let r = 0; r < nr; r++) {
        const row: string[] = [];
        for (let c = 0; c < nc; c++) {
            const x = grid[r][c];
            if (!x) { row.push(''); continue; }
            const at = seen.get(x);
            if (!at) { seen.set(x, [r, c]); row.push(r >= header && numeric(x) ? normalizeNumber(x.text, x.raw) : x.text); }
            else row.push(at[0] < r && at[1] === c ? '^^' : at[0] === r ? '<<' : '^^');
        }
        rows.push(row);
    }
    // combinadas que solo se extienden hacia abajo y a la derecha a la vez: la fila de la ancla manda `<<`, las de abajo `^^`
    const align: CellAlign[] = Array.from({ length: nc }, (_, c) => {
        if (colNum[c]) return 'r';
        const body = grid.slice(header).map(r => r[c]).filter((x): x is ClipCell => !!x && x.text !== '');
        return body.length >= 1 && body.every(x => x.align === 'right') ? 'r' : 'l';
    });
    return { rows, header, align, caption, notes, mode: 'auto', dots: false, hasSeparator: header > 0 || align.includes('r'), srcRows: [], srcCaption: -1, srcNotes: [] };
};

export interface ClipboardLike { html?: string; text?: string }

/** Tabla del portapapeles (text/html con `<table>` o TSV en text/plain) como bloque `[tabla]…[/tabla]`; null si no hay tabla. */
export const clipboardTableToBlock = (cb: ClipboardLike): string | null => {
    const html = cb.html ?? '', text = cb.text ?? '';
    let g = html && /<table/i.test(html) ? gridFromHtml(html) : null;
    if (!g && text && text.includes('\t')) g = gridFromTsv(text);
    if (!g) return null;
    const model = g ? gridToModel(g) : null;
    if (!model || model.rows.length < 2) return null;
    // el separador solo se escribe si hay encabezado o columnas a la derecha
    return serializeTable(model);
};

/** Bloque con los saltos de línea que necesita para quedar en líneas propias, según lo que hay antes y después del punto de inserción. */
export const blockInsertion = (before: string, after: string, block: string): string => {
    const pre = before === '' || before.endsWith('\n') ? '' : '\n';
    const post = after === '' || after.startsWith('\n') ? '' : '\n';
    return `${pre}${block}${post}`;
};

/** Tabla del portapapeles de un evento de pegado (`clipboardData`), como bloque; null si no trae tabla (el pegado sigue normal). */
export const blockFromClipboardData = (cd: { getData(type: string): string } | null | undefined): string | null => {
    if (!cd) return null;
    try { return clipboardTableToBlock({ html: cd.getData('text/html'), text: cd.getData('text/plain') }); } catch { return null; }
};

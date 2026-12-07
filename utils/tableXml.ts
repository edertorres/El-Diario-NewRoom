/**
 * XML IDML de las tablas del texto (cadenas, sin DOM): estilos por defecto, detección de los estilos "TABLA…" de la
 * plantilla y los `ParagraphStyleRange` que se insertan en la historia (ver utils/tables.ts para la sintaxis del bloque).
 *
 * Estilos de la plantilla (por nombre, sin mayúsculas ni tildes; el primero que cumple gana):
 *   estilo de TABLA ........ TableStyle "TABLA…"
 *   estilos de celda ....... CellStyle "TABLA ENCABEZADO" / "TABLA CUERPO" / "TABLA NUM" (o "…ENC", "…CABECERA", "…CIFRA")
 *   estilos de párrafo ..... "TABLA" (el párrafo que contiene la tabla), "TABLA ENCABEZADO", "TABLA CUERPO", "TABLA NUM",
 *                            "TABLA FUENTE" (o "…NOTA"), "TABLA TITULO", "TABLA TABS" (texto con tabuladores)
 * Lo que la plantilla no trae se inyecta (una sola vez) en Resources/Styles.xml con un diseño por defecto sobrio, derivado de la
 * plantilla: fuente y cuerpo de su texto, fuente y color de su intertítulo. Cada celda lleva su estilo de párrafo explícito.
 */
import { splitBold } from './textMarkup';
import { gridCells, resolveMode, tabRowText, type CellAlign, type TableModel } from './tables';

const xmlEsc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const norm = (s: string): string => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toUpperCase();
const PLAYFAIR = 'Playfair Display';
const num = (v: number): string => String(Math.round(v * 100) / 100);

export type ParaRole = 'container' | 'title' | 'header' | 'body' | 'num' | 'source' | 'tabs';
export type CellRole = 'header' | 'body' | 'num';

export interface TableStyleSetup {
    /** `Self` del estilo de párrafo de cada rol (de la plantilla o por defecto). */
    paragraph: Record<ParaRole, string>;
    cell: Record<CellRole, string>;
    table: string;
    /** Fragmentos XML de los estilos que faltan en la plantilla (vacío si la plantilla trae todos). */
    inject: { paragraph: string[]; cell: string[]; table: string[] };
    /** Alto de una fila en pt (interlineado de la tabla + insets) y tamaño de la letra del cuerpo: para el ancho de columnas. */
    rowHeight: number;
    pointSize: number;
    inset: number;
    /** Retícula (pt) y color del filete superior (para los filetes sueltos y el aire del bloque). */
    grid: number;
    accent: string;
    /** Hay estilos "TABLA…" propios de la plantilla (se usan los suyos). */
    fromTemplate: boolean;
}

const roleOfParagraph = (n: string): ParaRole | null => {
    if (!n.startsWith('TABLA')) return null;
    if (n === 'TABLA') return 'container';
    if (/ENC|CABEC|HEAD/.test(n)) return 'header';
    if (/NUM|CIFRA|DATO/.test(n)) return 'num';
    if (/TAB(S|ULAD)/.test(n)) return 'tabs';
    if (/FUENTE|NOTA|PIE/.test(n)) return 'source';
    if (/TITULO|TITLE|CAPTION/.test(n)) return 'title';
    if (/CUERPO|BODY|TEXTO|CELDA/.test(n)) return 'body';
    return null;
};
const roleOfCell = (n: string): CellRole | null => {
    if (!n.startsWith('TABLA')) return null;
    if (/ENC|CABEC|HEAD/.test(n)) return 'header';
    if (/NUM|CIFRA|DATO/.test(n)) return 'num';
    if (/CUERPO|BODY|TEXTO|CELDA/.test(n) || n === 'TABLA') return 'body';
    return null;
};

const elements = (xml: string, tag: string): Array<{ attrs: string; body: string; self: string; name: string }> => {
    const out: Array<{ attrs: string; body: string; self: string; name: string }> = [];
    const re = new RegExp(`<${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}>)`, 'g');
    for (let m = re.exec(xml); m; m = re.exec(xml)) {
        const attrs = m[1], body = m[2] ?? '';
        const self = /\sSelf="([^"]*)"/.exec(attrs)?.[1] ?? '';
        const name = /\sName="([^"]*)"/.exec(attrs)?.[1] ?? '';
        out.push({ attrs, body, self, name });
    }
    return out;
};
const unesc = (s: string): string => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const attrOf = (el: { attrs: string; body: string }, name: string): string | undefined => {
    const a = new RegExp(`\\s${name}="([^"]*)"`).exec(el.attrs)?.[1];
    if (a !== undefined) return unesc(a);
    const p = new RegExp(`<${name}\\b[^>]*>([^<]*)</${name}>`).exec(el.body)?.[1];
    return p !== undefined ? unesc(p.trim()) : undefined;
};

/**
 * Lee de Styles.xml los estilos "TABLA…" y los datos de diseño (fuente y cuerpo del texto, fuente y color del intertítulo)
 * y devuelve qué estilo usa cada rol y qué fragmentos faltan por inyectar. `bodyStyle` es el estilo de párrafo de cuerpo de la historia.
 */
export const detectTableStyles = (stylesXml: string, bodyStyle?: string | null): TableStyleSetup => {
    const pStyles = elements(stylesXml, 'ParagraphStyle');
    const cStyles = elements(stylesXml, 'CellStyle');
    const tStyles = elements(stylesXml, 'TableStyle');
    const paragraph: Partial<Record<ParaRole, string>> = {};
    for (const s of pStyles) { const r = roleOfParagraph(norm(unesc(s.name))); if (r && !paragraph[r]) paragraph[r] = unesc(s.self); }
    const cell: Partial<Record<CellRole, string>> = {};
    for (const s of cStyles) { const r = roleOfCell(norm(unesc(s.name))); if (r && !cell[r]) cell[r] = unesc(s.self); }
    const table = tStyles.find(s => norm(unesc(s.name)).startsWith('TABLA'));
    const fromTemplate = Object.keys(paragraph).length + Object.keys(cell).length > 0 || !!table;

    // datos de diseño de la plantilla
    const last = (s: string) => norm(unesc(s).split(/[:/]/).pop() ?? '');
    const body = (bodyStyle ? pStyles.find(s => unesc(s.self) === bodyStyle || last(s.self) === last(bodyStyle)) : undefined)
        ?? pStyles.find(s => /^(TEXTOGENERAL|TEXTO GENERAL|CUERPO|TEXTO)$/.test(norm(unesc(s.name))));
    const inter = pStyles.find(s => norm(unesc(s.name)) === 'INTERTITULO');
    const bodyFont = body ? attrOf(body, 'AppliedFont') : undefined;
    const bodyPt = body ? parseFloat(attrOf(body, 'PointSize') ?? '') : NaN;
    const bodyLeadRaw = body ? attrOf(body, 'Leading') : undefined;
    const bodyLeading = bodyLeadRaw && /^[\d.]+$/.test(bodyLeadRaw) ? parseFloat(bodyLeadRaw) : (Number.isFinite(bodyPt) ? bodyPt * 1.2 : 11.4);
    const headFont = (inter ? attrOf(inter, 'AppliedFont') : undefined) ?? bodyFont;
    const accentRaw = inter ? attrOf(inter, 'FillColor') : undefined;
    const accent = accentRaw && /^Color\//.test(accentRaw) && !/Black|Paper|Registration|None/i.test(accentRaw) ? accentRaw : 'Color/Black';

    // diseño por defecto: Playfair Display (la de la casa) salvo que la plantilla traiga estilos "TABLA…" propios (entonces lo que falte
    // se deriva de su fuente). Retícula: `grid` (interlineado del texto, 12 pt) manda: cada fila, el título y la fuente miden una línea
    // y el aire antes/después del bloque es una línea (se aplica como sobrescritura en los párrafos extremos, ver tableParagraphsXml).
    const grid = Number.isFinite(bodyLeading) && bodyLeading > 0 ? Math.round(bodyLeading * 100) / 100 : 12;
    const pt = 8, lead = 9.5;
    const inset = Math.max(0.75, Math.round(((grid - lead) / 2) * 100) / 100);
    const rowHeight = Math.round((lead + inset * 2) * 100) / 100;
    const fam = fromTemplate ? bodyFont : PLAYFAIR;
    const famHead = fromTemplate ? headFont : PLAYFAIR;
    const fontProp = (f?: string) => (f ? `<AppliedFont type="string">${xmlEsc(f)}</AppliedFont>` : '');
    const pdef = (name: string, attrs: string, font?: string, extra = ''): string =>
        `<ParagraphStyle Self="ParagraphStyle/${xmlEsc(name)}" Name="${xmlEsc(name)}" Imported="false" ${attrs}><Properties><BasedOn type="string">$ID/[No paragraph style]</BasedOn>${fontProp(font)}${extra}</Properties></ParagraphStyle>`;
    const common = (before = 0, after = 0) => `FirstLineIndent="0" LeftIndent="0" RightIndent="0" SpaceBefore="${before}" SpaceAfter="${after}" Hyphenation="false" KeepLinesTogether="true" Tracking="0" Capitalization="Normal" OTFFigureStyle="${fromTemplate ? 'Default' : 'TabularLining'}"`;
    const leadingOf = (v: number) => `<Leading type="unit">${v}</Leading>`;
    const srcLead = Math.round(grid * 0.75 * 100) / 100;
    const defs: Record<ParaRole, { name: string; xml: string }> = {
        container: { name: 'TABLA', xml: pdef('TABLA', `${common()} Justification="LeftAlign" PointSize="${pt}" FontStyle="Regular"`, fam, leadingOf(lead)) },
        title: { name: 'TABLA TITULO', xml: pdef('TABLA TITULO', `${common()} Justification="LeftAlign" PointSize="9" FontStyle="Black" KeepWithNext="1"`, famHead, leadingOf(grid)) },
        header: { name: 'TABLA ENCABEZADO', xml: pdef('TABLA ENCABEZADO', `${common()} Justification="LeftAlign" PointSize="7.5" FontStyle="Bold"`, famHead, leadingOf(lead)) },
        body: { name: 'TABLA CUERPO', xml: pdef('TABLA CUERPO', `${common()} Justification="LeftAlign" PointSize="${pt}" FontStyle="Regular"`, fam, leadingOf(lead)) },
        num: { name: 'TABLA NUM', xml: pdef('TABLA NUM', `${common()} Justification="RightAlign" PointSize="${pt}" FontStyle="Regular"`, fam, leadingOf(lead)) },
        source: { name: 'TABLA FUENTE', xml: pdef('TABLA FUENTE', `${common(Math.round((grid - srcLead) * 100) / 100, 0)} Justification="LeftAlign" PointSize="7" FontStyle="Italic"`, fam, leadingOf(srcLead)) },
        tabs: { name: 'TABLA TABS', xml: pdef('TABLA TABS', `${common()} Justification="LeftAlign" PointSize="${pt}" FontStyle="Regular"`, fam, leadingOf(grid)) },
    };
    const injectP: string[] = [];
    const finalP = {} as Record<ParaRole, string>;
    (Object.keys(defs) as ParaRole[]).forEach(r => {
        if (paragraph[r]) finalP[r] = paragraph[r]!;
        else { finalP[r] = `ParagraphStyle/${defs[r].name}`; injectP.push(defs[r].xml); }
    });

    const stroke = (side: string, w: number, color = 'Color/Black', tint = 100) =>
        `${side}EdgeStrokeWeight="${w}" ${side}EdgeStrokeColor="${color}" ${side}EdgeStrokeTint="${tint}" ${side}EdgeStrokeType="StrokeStyle/$ID/Solid"`;
    const none = (side: string) => `${side}EdgeStrokeWeight="0"`;
    const cellBase = `TopInset="${inset}" BottomInset="${inset}" LeftInset="2.5" RightInset="2.5" VerticalJustification="CenterAlign"`;
    const cdef = (name: string, para: string, edges: string) =>
        `<CellStyle Self="CellStyle/${name}" Name="${name}" AppliedParagraphStyle="${xmlEsc(para)}" ${cellBase} ${none('Left')} ${none('Right')} ${edges}><Properties><BasedOn type="string">$ID/[None]</BasedOn></Properties></CellStyle>`;
    const hair = `${none('Top')} ${stroke('Bottom', 0.25, 'Color/Black', 40)}`;
    const cellDefs: Record<CellRole, { name: string; xml: string }> = {
        header: { name: 'TABLA ENCABEZADO', xml: cdef('TABLA ENCABEZADO', finalP.header, `${stroke('Top', 1, accent)} ${stroke('Bottom', 0.75)}`) },
        body: { name: 'TABLA CUERPO', xml: cdef('TABLA CUERPO', finalP.body, hair) },
        num: { name: 'TABLA NUM', xml: cdef('TABLA NUM', finalP.num, hair) },
    };
    const injectC: string[] = [];
    const finalC = {} as Record<CellRole, string>;
    (Object.keys(cellDefs) as CellRole[]).forEach(r => {
        if (cell[r]) finalC[r] = cell[r]!;
        else { finalC[r] = `CellStyle/${cellDefs[r].name}`; injectC.push(cellDefs[r].xml); }
    });
    const injectT: string[] = [];
    let tableSelf = table ? unesc(table.self) : 'TableStyle/TABLA';
    if (!table) {
        injectT.push(`<TableStyle Self="TableStyle/TABLA" Name="TABLA" HeaderRegionCellStyle="${finalC.header}" BodyRegionCellStyle="${finalC.body}" FooterRegionCellStyle="CellStyle/$ID/[None]" LeftColumnRegionCellStyle="CellStyle/$ID/[None]" RightColumnRegionCellStyle="CellStyle/$ID/[None]" HeaderRegionSameAsBodyRegion="false" FooterRegionSameAsBodyRegion="true" LeftColumnRegionSameAsBodyRegion="true" RightColumnRegionSameAsBodyRegion="true" ${stroke('Top', 1, accent)} ${stroke('Bottom', 0.5)} LeftBorderStrokeWeight="0" RightBorderStrokeWeight="0" SpaceBefore="0" SpaceAfter="0"><Properties><BasedOn type="string">$ID/[No table style]</BasedOn></Properties></TableStyle>`
            .replace(/(Top|Bottom)EdgeStroke/g, '$1BorderStroke'));
        tableSelf = 'TableStyle/TABLA';
    }
    return { paragraph: finalP, cell: finalC, table: tableSelf, inject: { paragraph: injectP, cell: injectC, table: injectT }, rowHeight, pointSize: pt, inset, fromTemplate, grid, accent: accent };
};

/** ¿Hay algo que inyectar? */
export const needsInjection = (s: TableStyleSetup): boolean => s.inject.paragraph.length + s.inject.cell.length + s.inject.table.length > 0;

/** Inserta los estilos que faltan en Styles.xml (sin duplicar: los `Self` ya presentes se saltan). */
export const injectTableStyles = (stylesXml: string, s: TableStyleSetup): string => {
    const put = (xml: string, close: string, items: string[]): string => {
        const fresh = items.filter(i => { const self = /Self="([^"]*)"/.exec(i)?.[1]; return !self || !xml.includes(`Self="${self}"`); });
        if (!fresh.length) return xml;
        const at = xml.lastIndexOf(close);
        return at < 0 ? xml : xml.slice(0, at) + fresh.join('') + xml.slice(at);
    };
    let out = put(stylesXml, '</RootParagraphStyleGroup>', s.inject.paragraph);
    out = put(out, '</RootCellStyleGroup>', s.inject.cell);
    out = put(out, '</RootTableStyleGroup>', s.inject.table);
    return out;
};

// --------------------------------------------------------------------------- //
// Anchos
// --------------------------------------------------------------------------- //
/** Ancho aproximado (pt) de un texto (la métrica real la pone DesignCraft al componer; aquí solo hace falta un reparto razonable). */
export const textWidth = (s: string, size: number, bold = false): number => {
    let w = 0;
    for (const ch of s) {
        if (/[il.,;:'|!Ijtf]/.test(ch)) w += 0.3;
        else if (/\s/.test(ch)) w += 0.26;
        else if (/[mwMW]/.test(ch)) w += 0.85;
        else if (/[A-ZÁÉÍÓÚÑ]/.test(ch)) w += 0.64;
        else if (/\d/.test(ch)) w += 0.6;
        else w += 0.5;
    }
    return w * size * (bold ? 1.06 : 1);
};

const plainText = (t: string): string => splitBold(t).map(r => r.text).join('');

/**
 * Anchos de columna (pt) que suman `total`: cada una entre el ancho de su palabra más larga y el de su texto en una línea,
 * repartiendo lo que sobra en proporción a lo que cada columna puede crecer. Las celdas combinadas no deciden el ancho.
 */
export const columnWidths = (m: TableModel, total: number, size = 8, inset = 5): number[] => {
    const nc = m.rows[0]?.length ?? 0;
    const mx = Array(nc).fill(0), mn = Array(nc).fill(0);
    gridCells(m).forEach(({ r, c, cs, text }) => {
        if (cs > 1 || text === '') return;
        const bold = r < m.header;
        const t = plainText(text);
        mx[c] = Math.max(mx[c], textWidth(t, size, bold) * 1.05 + inset + 2);
        mn[c] = Math.max(mn[c], Math.max(0, ...t.split(/[ \t]+/).map(w => textWidth(w, size, bold) * 1.1)) + inset + 2);
    });
    for (let c = 0; c < nc; c++) { if (!mx[c]) mx[c] = 20; if (!mn[c]) mn[c] = 14; }
    const sMx = mx.reduce((a, b) => a + b, 0), sMn = mn.reduce((a, b) => a + b, 0);
    let w: number[];
    if (sMx <= total) w = mx.map(x => x * total / sMx);
    else if (sMn >= total) w = mn.map(x => x * total / sMn);
    else {
        const extra = total - sMn;
        const slack = mx.map((x, i) => x - mn[i]);
        const sl = slack.reduce((a, b) => a + b, 0) || 1;
        w = mn.map((x, i) => x + extra * slack[i] / sl);
    }
    const rounded = w.map(x => Math.round(x * 100) / 100);
    rounded[nc - 1] = Math.round((total - rounded.slice(0, -1).reduce((a, b) => a + b, 0)) * 100) / 100;
    return rounded;
};

// --------------------------------------------------------------------------- //
// XML
// --------------------------------------------------------------------------- //
const JUST: Record<CellAlign, string> = { l: 'LeftAlign', r: 'RightAlign', c: 'CenterAlign' };
const NOCS = 'CharacterStyle/$ID/[No character style]';

const runsXml = (text: string, extra = ''): string => {
    const runs = splitBold(text);
    return runs.map(r => `<CharacterStyleRange AppliedCharacterStyle="${NOCS}"${r.bold ? ' FontStyle="Bold"' : ''}${extra}><Content>${xmlEsc(r.text)}</Content></CharacterStyleRange>`).join('');
};

/** Un párrafo normal (título, fuente/nota) con estilo explícito. */
const paraXml = (style: string, text: string, justification?: string): string =>
    `<ParagraphStyleRange AppliedParagraphStyle="${xmlEsc(style)}"${justification ? ` Justification="${justification}"` : ''}>${runsXml(text).replace(/<\/CharacterStyleRange>$/, '<Br/></CharacterStyleRange>')}</ParagraphStyleRange>`;

export interface TableXmlOpts {
    setup: TableStyleSetup;
    /** Ancho (pt) de la columna del marco donde cae la tabla. */
    columnWidth: number;
    /** Prefijo único de los `Self` (historia + número de tabla). */
    id: string;
    /** El bloque anterior de la historia también es una tabla: no repetir el aire previo (ya lo trae el posterior de aquel). */
    afterTable?: boolean;
}

/** `Table` IDML (real). */
export const tableElementXml = (m: TableModel, o: TableXmlOpts): string => {
    const { setup } = o;
    const nr = m.rows.length, nc = m.rows[0].length;
    const widths = columnWidths(m, o.columnWidth, setup.pointSize, 5);
    const cells = gridCells(m);
    const out: string[] = [`<Table Self="${o.id}" HeaderRowCount="${m.header}" FooterRowCount="0" BodyRowCount="${nr - m.header}" ColumnCount="${nc}" AppliedTableStyle="${xmlEsc(setup.table)}" TableDirection="LeftToRightDirection">`];
    for (let r = 0; r < nr; r++) out.push(`<Row Self="${o.id}r${r}" Name="${r}" SingleRowHeight="${setup.rowHeight}" MinimumHeight="${setup.rowHeight}" AutoGrow="true"/>`);
    widths.forEach((w, c) => out.push(`<Column Self="${o.id}c${c}" Name="${c}" SingleColumnWidth="${w}"/>`));
    for (const { r, c, rs, cs, text } of cells) {
        const head = r < m.header;
        const numCol = m.align[c] === 'r' && !head;
        const cellStyle = head ? setup.cell.header : numCol ? setup.cell.num : setup.cell.body;
        const pStyle = head ? setup.paragraph.header : numCol ? setup.paragraph.num : setup.paragraph.body;
        const align: CellAlign = head && cs > 1 ? 'c' : m.align[c] ?? 'l';
        // filetes de los extremos (solo con el diseño por defecto): el de arriba, de color, y el de abajo; el motor no pinta los bordes de la
        // tabla, así que van en las celdas de la primera y la última fila
        const edge = setup.fromTemplate ? '' :
            (r === 0 && m.header === 0 ? ` TopEdgeStrokeWeight="1" TopEdgeStrokeColor="${xmlEsc(setup.accent)}" TopEdgeStrokeTint="100"` : '') +
            (r + rs - 1 === nr - 1 ? ' BottomEdgeStrokeWeight="0.5" BottomEdgeStrokeColor="Color/Black" BottomEdgeStrokeTint="100"' : '');
        out.push(`<Cell Self="${o.id}i${r}_${c}" Name="${c}:${r}" RowSpan="${rs}" ColumnSpan="${cs}" AppliedCellStyle="${xmlEsc(cellStyle)}" AppliedCellStylePriority="0"${edge}>` +
            `<ParagraphStyleRange AppliedParagraphStyle="${xmlEsc(pStyle)}" Justification="${JUST[align]}">${runsXml(text)}</ParagraphStyleRange></Cell>`);
    }
    out.push('</Table>');
    return out.join('');
};

/** Posiciones de tabulación (pt) y tipo de cada columna para el modo con tabuladores. */
export const tabStops = (m: TableModel, total: number, size = 8): Array<{ alignment: string; char: string; position: number; leader: string }> => {
    const widths = columnWidths(m, total, size, 6);
    const stops: Array<{ alignment: string; char: string; position: number; leader: string }> = [];
    let x = widths[0];
    for (let c = 1; c < widths.length; c++) {
        const right = x + widths[c];
        const col = m.rows.map(r => r[c]).filter(t => t && t !== '<<' && t !== '^^');
        const isNum = m.align[c] === 'r';
        if (isNum) {
            const decimals = col.filter(t => /,\d/.test(t));
            if (decimals.length) {
                const tail = Math.max(...decimals.map(t => textWidth(t.slice(t.indexOf(',')), size)));
                stops.push({ alignment: 'CharacterAlign', char: ',', position: Math.round((right - tail) * 100) / 100, leader: '' });
            } else stops.push({ alignment: 'RightAlign', char: '.', position: Math.round(right * 100) / 100, leader: '' });
        } else stops.push({ alignment: 'LeftAlign', char: '.', position: Math.round(x * 100) / 100, leader: '' });
        x = right;
    }
    return stops;
};

const tabListXml = (stops: ReturnType<typeof tabStops>, leaderLast: boolean): string =>
    `<Properties><TabList type="list">${stops.map((s, i) =>
        `<ListItem type="record"><Alignment type="enumeration">${s.alignment}</Alignment><AlignmentCharacter type="string">${s.char}</AlignmentCharacter><Leader type="string">${leaderLast && i === stops.length - 1 ? '. ' : s.leader}</Leader><Position type="unit">${s.position}</Position></ListItem>`).join('')}</TabList></Properties>`;

/**
 * Los `ParagraphStyleRange` que el bloque aporta a la historia, en orden: título, la tabla (en su propio párrafo, como
 * InDesign) o una línea con tabuladores por fila, y las notas de fuente.
 */
export const tableParagraphsXml = (m: TableModel, o: TableXmlOpts): string => {
    const { setup } = o;
    const out: string[] = [];
    if (m.caption) out.push(paraXml(setup.paragraph.title, m.caption));
    if (resolveMode(m) === 'real') {
        out.push(`<ParagraphStyleRange AppliedParagraphStyle="${xmlEsc(setup.paragraph.container)}"><CharacterStyleRange AppliedCharacterStyle="${NOCS}">${tableElementXml(m, o)}<Br/></CharacterStyleRange></ParagraphStyleRange>`);
    } else {
        const stops = tabStops(m, o.columnWidth, setup.pointSize);
        const props = tabListXml(stops, m.dots);
        m.rows.forEach((row, ri) => {
            const bold = ri < m.header;
            const csr = tabRowText(row, !bold).split('\t').map((p, i) =>
                (i ? `<CharacterStyleRange AppliedCharacterStyle="${NOCS}"><Content>\t</Content></CharacterStyleRange>` : '') + (p ? runsXml(bold ? `**${p}**` : p) : '')).join('');
            out.push(`<ParagraphStyleRange AppliedParagraphStyle="${xmlEsc(setup.paragraph.tabs)}">${props}${csr.replace(/<\/CharacterStyleRange>$/, '<Br/></CharacterStyleRange>')}</ParagraphStyleRange>`);
        });
    }
    m.notes.forEach(n => out.push(paraXml(setup.paragraph.source, n)));
    // aire del bloque: una línea de retícula antes del primer párrafo y después del último (con estilos propios de la plantilla, los suyos)
    if (!setup.fromTemplate && out.length) {
        const put = (i: number, attr: string) => { out[i] = out[i].replace(/(<ParagraphStyleRange AppliedParagraphStyle="[^"]*")/, `$1 ${attr}`); };
        if (!o.afterTable) put(0, `SpaceBefore="${setup.grid}"`);
        put(out.length - 1, `SpaceAfter="${setup.grid}"`);
    }
    return out.join('');
};


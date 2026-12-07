// Tablas en el IDML: estilos por defecto inyectados una sola vez, estilos "TABLA…" de la plantilla, <Table> con encabezado repetido, combinadas,
// estilo de párrafo por celda, tabuladores, y compatibilidad con ajustes (Ajustar), NoBreak (viudas) y la exportación.
// Ejecutar: npx tsx tests/tableXml.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import JSZip from 'jszip';

const dom = new JSDOM('<!doctype html><html></html>');
Object.assign(globalThis, { window: dom.window, document: dom.window.document, DOMParser: dom.window.DOMParser, XMLSerializer: dom.window.XMLSerializer, Element: dom.window.Element, Node: dom.window.Node });
(dom.window as any).JSZip = JSZip;
const mem = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };

const { detectTableStyles, needsInjection, injectTableStyles, columnWidths } = await import('../utils/tableXml.ts');
const { findTableBlocks } = await import('../utils/tables.ts');
const { IDMLEngine } = await import('../services/idmlEngine.ts');
const { paragraphFacts } = await import('../utils/staleFit.ts');
const { textHash } = await import('../utils/copyfit.ts');

const NB = ' ';
const buf = fs.readFileSync(new URL('../4.idml', import.meta.url));
const engine = new IDMLEngine();
const { stories } = await engine.loadFile({ name: '4.idml', arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) } as any);
const t1 = stories.find((x: any) => x.scriptLabel === 'TEXTO1')!;
const body = 'Un párrafo largo de relleno que no es corto ni parece un titular de ninguna clase en absoluto, sino todo lo contrario.';
const REAL = `[tabla]\n# Resultados\nMunicipio | Votos | %\n--- | ---: | ---:\nPereira | 120.345 | 45,2${NB}%\nTotal | << | 100\nFuente: X\n[/tabla]`;
const TABS = '[tabla]\nUno | 10\nDos | 2.000\n[/tabla]';
const text = `${body}\n${REAL}\n${TABS}\n${body}`;

// sin tablas: nada de estilos (Styles.xml se restituye) ni XML de tabla
const plain = engine.buildStoryXmls({ TEXTO1: `${body}\n${body}` });
assert.ok(!('Resources/Styles.xml' in plain) && !plain[t1.name].includes('<Table'));

const out = engine.buildStoryXmls({ TEXTO1: text });
const sx = out[t1.name], styles = out['Resources/Styles.xml'];
assert.ok(styles, 'con tablas viaja Resources/Styles.xml');
// estilos por defecto inyectados una sola vez cada uno
for (const self of ['ParagraphStyle/TABLA', 'ParagraphStyle/TABLA TITULO', 'ParagraphStyle/TABLA ENCABEZADO', 'ParagraphStyle/TABLA CUERPO', 'ParagraphStyle/TABLA NUM',
  'ParagraphStyle/TABLA FUENTE', 'ParagraphStyle/TABLA TABS', 'CellStyle/TABLA ENCABEZADO', 'CellStyle/TABLA CUERPO', 'CellStyle/TABLA NUM', 'TableStyle/TABLA']) {
  assert.equal(styles.split(`Self="${self}"`).length - 1, 1, `${self} una sola vez`);
}
assert.equal(engine.buildStoryXmls({ TEXTO1: text })['Resources/Styles.xml'], styles, 'idempotente: dos renders dan los mismos estilos (no se acumulan)');
// diseño por defecto: sin bordes verticales, filete inferior del encabezado 0,75 y finos grises en el cuerpo
assert.match(styles, /CellStyle\/TABLA ENCABEZADO"[^>]*BottomEdgeStrokeWeight="0.75"/);
assert.match(styles, /CellStyle\/TABLA CUERPO"[^>]*BottomEdgeStrokeWeight="0.25"/);
assert.match(styles, /CellStyle\/TABLA CUERPO"[^>]*LeftEdgeStrokeWeight="0"[^>]*RightEdgeStrokeWeight="0"/);
assert.match(styles, /ParagraphStyle\/TABLA NUM"[^>]*Justification="RightAlign"/);
assert.match(styles, /ParagraphStyle\/TABLA FUENTE"[^>]*FontStyle="Italic"/);

// Playfair Display (cuerpo Regular, encabezado Bold, título Black, fuente Italic), cifras de caja alta, aire en la retícula
const pstyle = (n: string) => new RegExp(`<ParagraphStyle Self="ParagraphStyle/${n}"[^>]*>[\\s\\S]*?</ParagraphStyle>`).exec(styles)![0];
for (const [n, fs_] of [['TABLA CUERPO', 'Regular'], ['TABLA NUM', 'Regular'], ['TABLA ENCABEZADO', 'Bold'], ['TABLA TITULO', 'Black'], ['TABLA FUENTE', 'Italic'], ['TABLA TABS', 'Regular']]) {
  assert.match(pstyle(n), new RegExp(`FontStyle="${fs_}"`), `${n} ${fs_}`);
  assert.match(pstyle(n), /<AppliedFont type="string">Playfair Display<\/AppliedFont>/, `${n} Playfair`);
  assert.match(pstyle(n), /OTFFigureStyle="TabularLining"/);
}
// el título y las filas miden una línea de retícula; el título no pega al párrafo anterior ni a la tabla (ni se deja un hueco entre ambos)
assert.match(pstyle('TABLA TITULO'), /SpaceBefore="0" SpaceAfter="0"[^>]*>.*<Leading type="unit">12<\/Leading>/);
assert.match(styles, /<TableStyle Self="TableStyle\/TABLA"[^>]*SpaceBefore="0" SpaceAfter="0"/);
assert.match(styles, /CellStyle\/TABLA ENCABEZADO"[^>]*TopEdgeStrokeWeight="1" TopEdgeStrokeColor="Color\/[^"]+"/, 'filete superior del encabezado en color');
assert.match(sx, /<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle\/TABLA TITULO" SpaceBefore="12"/, 'una línea de aire antes del bloque');
assert.match(sx, /<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle\/TABLA FUENTE" SpaceAfter="12"/, 'una línea de aire tras la fuente');
assert.ok(!/ParagraphStyle\/TABLA" SpaceBefore/.test(sx), 'con título, el aire va en el título y la tabla queda pegada a él');
assert.match(sx, /BottomEdgeStrokeWeight="0.5" BottomEdgeStrokeColor="Color\/Black"/, 'filete inferior de la tabla en las celdas de la última fila');
// sin título ni fuente: el aire va en el párrafo de la tabla
const bare = engine.buildStoryXmls({ TEXTO1: '[tabla]\nA | B\n--- | ---:\nx | 1\n[/tabla]' })[t1.name];
assert.match(bare, /AppliedParagraphStyle="ParagraphStyle\/TABLA" SpaceAfter="12" SpaceBefore="12"/);
assert.match(bare, /Justification="RightAlign"><CharacterStyleRange[^>]*><Content>1<\/Content>/, 'una sola fila de datos: columna numérica a la derecha');

// <Table>: encabezado, columnas, combinadas, estilo de párrafo y de celda explícitos
assert.equal((sx.match(/<Table /g) || []).length, 1, 'solo la tabla real; la de 2 columnas va con tabuladores');
assert.match(sx, /<Table [^>]*HeaderRowCount="1"[^>]*BodyRowCount="2"[^>]*ColumnCount="3"[^>]*AppliedTableStyle="TableStyle\/TABLA"/);
assert.equal((sx.match(/<Cell /g) || []).length, 8, '3 + 3 + 2 celdas (la combinada cubre dos)');
assert.match(sx, /<Cell [^>]*Name="0:2" RowSpan="1" ColumnSpan="2"/);
assert.ok(((sx.match(/<Cell /g) || []).length) === ((sx.match(/<Cell [^>]*AppliedCellStyle="CellStyle\/TABLA/g) || []).length), 'toda celda lleva su estilo de celda');
for (const cell of sx.match(/<Cell [\s\S]*?<\/Cell>/g)!) assert.match(cell, /<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle\/TABLA (ENCABEZADO|CUERPO|NUM)"/, 'estilo de párrafo explícito en cada celda');
assert.ok(sx.includes(`<Content>120.345</Content>`) && sx.includes(`<Content>45,2${NB}%</Content>`), 'cifras colombianas, espacio duro cifra-%');
assert.match(sx, /Justification="RightAlign"><CharacterStyleRange[^>]*><Content>120\.345/);
const widths = [...sx.matchAll(/SingleColumnWidth="([\d.]+)"/g)].map(m => Number(m[1]));
assert.equal(widths.length, 3);
assert.ok(Math.abs(widths.reduce((a, b) => a + b, 0) - (engine as any).columnWidthOf(t1)) < 0.1, 'las columnas suman el ancho de la columna del marco');
assert.ok(widths[0] > widths[2], 'la columna de texto es más ancha que la del %');
// título y fuente = párrafos propios; la tabla en su propio párrafo (estilo TABLA, con <Br/>)
assert.match(sx, /ParagraphStyle\/TABLA TITULO"[^>]*>(?:(?!<\/ParagraphStyleRange>)[\s\S])*Resultados/);
assert.match(sx, /<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle\/TABLA FUENTE"[^>]*>(?:(?!<\/ParagraphStyleRange>)[\s\S])*Fuente: X/);
// tabuladores: TabList derecha con decimal y sin <Table>
const tabParas = sx.match(/<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle\/TABLA TABS"[^>]*>[\s\S]*?<\/ParagraphStyleRange>/g)!;
assert.equal(tabParas.length, 2);
assert.match(tabParas[0], /<TabList type="list"><ListItem type="record"><Alignment type="enumeration">RightAlign<\/Alignment><AlignmentCharacter type="string">\.<\/AlignmentCharacter>/);
assert.match(tabParas[1], /<Content>2\.000<\/Content>/);
// forzar: tabuladores de 4 columnas / real de 2
assert.ok(!engine.buildStoryXmls({ TEXTO1: '[tabla tabuladores]\nA | B | C | D\n1 | 2 | 3 | 4\n[/tabla]' })[t1.name].includes('<Table '));
assert.ok(engine.buildStoryXmls({ TEXTO1: '[tabla real]\nA | B\n1 | 2\n[/tabla]' })[t1.name].includes('<Table '));
const dots = engine.buildStoryXmls({ TEXTO1: '[tabla tabuladores puntos]\nUno | 10\nDos | 2.000\n[/tabla]' })[t1.name];
assert.match(dots, /<Leader type="string">\. <\/Leader>/, 'relleno punteado');

// el XML es bien formado y no hay tablas dentro de tablas ni Content con marcas
const doc = new dom.window.DOMParser().parseFromString(sx, 'application/xml');
assert.equal(doc.getElementsByTagName('parsererror').length, 0);

// --- Ajustar y viudas: la tabla no es candidata ni cuenta en los índices ---
const facts = paragraphFacts(sx);
const cands = facts.filter(f => f.candidate);
assert.equal(cands.length, 2, 'solo los dos párrafos de cuerpo son candidatos (la tabla, su título, su fuente y los tabuladores no)');
engine.setCopyfits({ TEXTO1: { hash: textHash(text), tracking: { [cands[1].index]: -20 } } });
const fitted = engine.buildStoryXmls({ TEXTO1: text })[t1.name];
const tEnd = fitted.indexOf('</Table>');
assert.ok(fitted.includes('Tracking="-20"') && fitted.lastIndexOf('Tracking="-20"') > tEnd && fitted.indexOf('Tracking="-20"') > tEnd, 'el tracking solo toca el párrafo elegido (el último, tras la tabla)');
assert.equal((fitted.match(/<Table /g) || []).length, 1);
assert.ok(!/<Table [\s\S]*?Tracking="-20"[\s\S]*?<\/Table>/.test(fitted), 'ni una celda lleva tracking');
engine.setCopyfits({});
// «evitar viudas» (NoBreak en la última palabra): solo el cuerpo, nunca las celdas
engine.avoidRuntsOverride = true;
try {
  const nb = engine.buildStoryXmls({ TEXTO1: text })[t1.name];
  const tableXml = nb.slice(nb.indexOf('<Table '), nb.indexOf('</Table>'));
  assert.ok(!tableXml.includes('NoBreak'), 'sin NoBreak en las celdas');
  assert.equal((nb.match(/NoBreak="true"/g) || []).length, 2, 'los párrafos de cuerpo antes y después de la tabla lo conservan');
} finally { engine.avoidRuntsOverride = null; }

// --- exportación: mismo XML en el render y en el IDML exportado, con estilos ---
const exported = await engine.generateBlob(stories.map((x: any) => (x.id === t1.id ? { ...x, content: text, isModified: true } : x)));
const z = await JSZip.loadAsync(Buffer.from(await exported.arrayBuffer()));
const ex = await z.file(t1.name)!.async('string');
assert.equal(ex.slice(ex.indexOf('<ParagraphStyleRange')), out[t1.name].slice(out[t1.name].indexOf('<ParagraphStyleRange')), 'render = exportación');
const exStyles = await z.file('Resources/Styles.xml')!.async('string');
assert.equal(exStyles.split('Self="TableStyle/TABLA"').length - 1, 1);
const exp2 = await engine.generateBlob(stories.map((x: any) => (x.id === t1.id ? { ...x, content: body, isModified: true } : x)));
const z2 = await JSZip.loadAsync(Buffer.from(await exp2.arrayBuffer()));
assert.ok(!(await z2.file('Resources/Styles.xml')!.async('string')).includes('TableStyle/TABLA'), 'sin tablas se restituye el Styles.xml original');

// --- estilos "TABLA…" de la plantilla: se usan los suyos por nombre y solo se inyecta lo que falta ---
{
  const tpl = `<idPkg:Styles xmlns:idPkg="x"><RootParagraphStyleGroup>
    <ParagraphStyle Self="ParagraphStyle/Texto General" Name="Texto General"><Properties><AppliedFont type="string">Serif</AppliedFont></Properties></ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Mi Tabla Cuerpo" Name="TABLA CUERPO"/>
    <ParagraphStyle Self="ParagraphStyle/Mi Tabla Num" Name="Tabla Núm"/>
    <ParagraphStyle Self="ParagraphStyle/Mi Tabla Enc" Name="TABLA ENCABEZADO"/>
  </RootParagraphStyleGroup><RootCellStyleGroup><CellStyle Self="CellStyle/Celda" Name="TABLA CUERPO"/></RootCellStyleGroup>
  <RootTableStyleGroup><TableStyle Self="TableStyle/Mi" Name="TABLA PERIODICO"/></RootTableStyleGroup></idPkg:Styles>`;
  const s = detectTableStyles(tpl, 'ParagraphStyle/Texto General');
  assert.equal(s.paragraph.body, 'ParagraphStyle/Mi Tabla Cuerpo');
  assert.equal(s.paragraph.num, 'ParagraphStyle/Mi Tabla Num');
  assert.equal(s.paragraph.header, 'ParagraphStyle/Mi Tabla Enc');
  assert.equal(s.cell.body, 'CellStyle/Celda');
  assert.equal(s.table, 'TableStyle/Mi');
  assert.ok(s.fromTemplate);
  assert.equal(s.inject.table.length, 0, 'ya trae estilo de tabla');
  assert.ok(s.inject.paragraph.length === 4 && !s.inject.paragraph.join('').includes('TABLA CUERPO"'), 'solo se inyectan los párrafos que faltan');
  assert.ok(needsInjection(s));
  const merged = injectTableStyles(tpl, s);
  assert.equal(merged.split('Name="TABLA CUERPO"').length - 1, 2, 'los de la plantilla no se duplican (párrafo + celda)');
  assert.ok(!detectTableStyles('<Styles/>', null).fromTemplate);
}
// anchos de columna: según contenido, sumando el total
{
  const m = findTableBlocks('[tabla]\nMunicipio largo de verdad | 1 | 2\nB | 100.000.000 | 3\n[/tabla]')[0].model;
  const w = columnWidths(m, 150);
  assert.ok(Math.abs(w.reduce((a: number, b: number) => a + b, 0) - 150) < 0.1);
  assert.ok(w[0] > w[1] && w[1] > w[2]);
}
// el espacio duro cifra-% no parte la celda: el mínimo de la columna es el de "45,2 %" entero
{
  const m = findTableBlocks(`[tabla]\nA | %\n--- | ---:\nPereira | 45,2${NB}%\nBelén | 30,1${NB}%\n[/tabla]`)[0].model;
  const w = columnWidths(m, 60);
  assert.ok(w[1] >= 24, `columna del % de ${w[1]} pt: cabe "45,2 %" en una línea`);
}

// tabuladores: cifras crudas del bloque salen en formato colombiano (no el encabezado ni los textos)
{
  const x = engine.buildStoryXmls({ TEXTO1: `${body}\n[tabla tabuladores]\nAño | Votos\n--- | ---:\nPereira | 120345\nDosquebradas | 45,2%\nTotal | 1234567,5\n[/tabla]\n${body}` })[t1.name];
  assert.match(x, /<Content>120\.345<\/Content>/, 'miles con punto en tabuladores');
  assert.match(x, new RegExp(`<Content>45,2\u00a0%</Content>`), '% con espacio duro');
  assert.match(x, /<Content>1\.234\.567,5<\/Content>/);
  assert.ok(!/<Content>120345<\/Content>/.test(x));
}
// aire entre bloques consecutivos: una sola línea de retícula (el posterior del primero; el segundo no repite el anterior)
{
  const x = engine.buildStoryXmls({ TEXTO1: `${body}\n${REAL}\n${TABS}\n${body}` })[t1.name];
  assert.match(x, /TABLA FUENTE" SpaceAfter="12"/, 'el bloque anterior conserva su aire posterior');
  const second = x.slice(x.indexOf('Fuente: X'));
  assert.ok(!/ParagraphStyle\/TABLA TABS" SpaceBefore/.test(second), 'el segundo bloque no repite el aire previo');
  assert.match(second, /ParagraphStyle\/TABLA TABS"[^>]*SpaceAfter="12"/, 'y mantiene su aire posterior ante el texto normal');
  // tras texto normal sí lleva su aire previo
  const alone = engine.buildStoryXmls({ TEXTO1: `${body}\n${TABS}\n${body}` })[t1.name];
  assert.match(alone, /ParagraphStyle\/TABLA TABS" SpaceBefore="12"/, 'tras texto normal: una línea de aire');
}
console.log('tableXml.test.ts OK');

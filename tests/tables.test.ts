// Tablas: pegado (4 orígenes + TSV), cifras en formato colombiano, bloque, tipo (real/tabuladores), parseMarkup y contador.
// Ejecutar: npx tsx tests/tables.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html></html>');
Object.assign(globalThis, { DOMParser: dom.window.DOMParser });

const {
  clipboardTableToBlock, normalizeNumber, isNumericCell, findTableBlocks, resolveMode, parseTableLines, serializeTable, replaceTableBlock,
  blockInsertion, gridCells, splitCells, tableVisibleLines, TABLE_MARK,
} = await import('../utils/tables.ts');
const { parseMarkup, visibleText, visibleTextMap } = await import('../utils/textMarkup.ts');
const { countText } = await import('../utils/pageEditor.ts');
const { mapOversetIndex } = await import('../utils/overset.ts');
const { hasFitParagraphs } = await import('../utils/copyfit.ts');

const NB = ' ';
const fx = (n: string, ext: string) => fs.readFileSync(new URL(`./fixtures/tablas/${n}.${ext}`, import.meta.url), 'utf8');

// --- cifras: formato colombiano ---
assert.equal(normalizeNumber('120.345'), '120.345');              // un solo punto con 3 cifras: miles
assert.equal(normalizeNumber('120,345'), '120.345');              // en-US: miles
assert.equal(normalizeNumber('1,234,567.89'), '1.234.567,89');
assert.equal(normalizeNumber('1.234.567,89'), '1.234.567,89');
assert.equal(normalizeNumber('45.2%'), `45,2${NB}%`);              // decimal con punto -> coma, espacio duro antes del %
assert.equal(normalizeNumber('45,2 %'), `45,2${NB}%`);
assert.equal(normalizeNumber('45%'), `45${NB}%`);
assert.equal(normalizeNumber('120 345'), '120.345');               // miles con espacio
assert.equal(normalizeNumber('12345'), '12.345');
assert.equal(normalizeNumber('2023'), '2023');                     // años y códigos de 4 cifras sin separador: intactos
assert.equal(normalizeNumber('1.234'), '1.234');
assert.equal(normalizeNumber('0,452'), '0,452');
assert.equal(normalizeNumber('$ 1,500,000'), `$${NB}1.500.000`);
assert.equal(normalizeNumber('-5,5'), '-5,5');
assert.equal(normalizeNumber('(1.250)'), '(1.250)');
assert.equal(normalizeNumber('Pereira'), 'Pereira');
assert.equal(normalizeNumber('3 de mayo'), '3 de mayo');
// el valor crudo desempata: "1,234" con crudo 1.234 es decimal; con crudo 1234, miles
assert.equal(normalizeNumber('1,234', 1.234), '1,234');
assert.equal(normalizeNumber('1,234', 1234), '1.234');
assert.equal(normalizeNumber('1.234', 1.234), '1,234');
assert.equal(normalizeNumber('45,2%', 0.452), `45,2${NB}%`);     // el crudo de un porcentaje es la fracción
assert.ok(isNumericCell('45,2 %') && isNumericCell('$ 1.500') && !isNumericCell('Pereira') && !isNumericCell('12 de mayo'));

// --- las cuatro fuentes del portapapeles (+ TSV) dan la misma tabla ---
const EXPECT_ROWS = [
  'Pereira | 120.345 | 45,2 %', 'Dosquebradas | 80.100 | 30,1 %', 'Santa Rosa de Cabal | 25.002 | 9,4 %',
].map(r => r.replace(' %', `${NB}%`));
for (const origin of ['excel', 'sheets', 'lo']) {
  const b = clipboardTableToBlock({ html: fx(origin, 'html'), text: fx(origin, 'txt') })!;
  assert.ok(b, origin);
  const lines = b.split('\n');
  assert.equal(lines[0], '[tabla]', origin);
  assert.equal(lines[1], '# Resultados 2023', `${origin}: título (primera fila combinada a todo el ancho)`);
  assert.equal(lines[2], 'Municipio | Votos | %', origin);
  assert.equal(lines[3], '--- | ---: | ---:', `${origin}: encabezado + cifras a la derecha`);
  for (const r of EXPECT_ROWS) assert.ok(lines.includes(r), `${origin}: ${r}`);
  assert.equal(lines[lines.length - 1], '[/tabla]');
  assert.ok(!b.includes('120,345') && !b.includes('45.2'), `${origin}: sin formato de otra región`);
}
// Excel: fila oculta fuera, columna vacía fuera, "Fuente:" al final como nota
{
  const b = clipboardTableToBlock({ html: fx('excel', 'html'), text: '' })!;
  assert.ok(/\nFuente: Registraduría\n\[\/tabla\]$/.test(b), 'la fila "Fuente:" pasa a nota');
  assert.ok(b.includes('Dos líneas & "comillas" | 225.447 |'), 'salto de línea de la celda -> espacio; fórmula con cifra normalizada');
}
// web (Wikipedia): thead con 2 filas, rowspan/colspan, fila oculta fuera, referencias [1] fuera, <caption> como título, tfoot como fuente
{
  const b = clipboardTableToBlock({ html: fx('web', 'html'), text: fx('web', 'txt') })!;
  const L = b.split('\n');
  assert.equal(L[1], '# Resultados por municipio');
  assert.equal(L[2], 'Municipio | Elecciones 2023 | <<');
  assert.equal(L[3], '^^ | Votos | %');
  assert.equal(L[4], '--- | ---: | ---:');
  assert.ok(!b.includes('oculta') && !b.includes('[1]'));
  assert.ok(b.includes(`Pereira | 120.345 | 45,2${NB}%`));
  assert.ok(b.includes('Santa Rosa de Cabal | 25.002'), 'br -> espacio');
  assert.equal(L[L.length - 2], 'Fuente: Registraduría');
}
// TSV puro (text/plain de Excel)
{
  const b = clipboardTableToBlock({ text: fx('excel', 'txt') })!;
  assert.ok(b && b.includes('Municipio | Votos | %') && b.includes(`Pereira | 120.345 | 45,2${NB}%`));
  assert.ok(b.includes('Dos líneas & "comillas" | 225.447'), 'comillas de TSV con salto interno');
}
// texto normal: no es tabla (el pegado sigue igual)
assert.equal(clipboardTableToBlock({ html: '<p>Hola <b>mundo</b></p>', text: 'Hola mundo' }), null);
assert.equal(clipboardTableToBlock({ text: 'una línea\ncon otra línea\nsin tabuladores' }), null);
assert.equal(clipboardTableToBlock({ text: 'solo\tuna fila' }), null);
assert.equal(clipboardTableToBlock({ html: '<table><tr><td>solo una celda</td></tr></table>', text: 'solo una celda' }), null);

// --- inserción en líneas propias ---
assert.equal(blockInsertion('Texto', '', '[tabla]'), '\n[tabla]');
assert.equal(blockInsertion('Texto\n', '\nMás', '[tabla]'), '[tabla]');
assert.equal(blockInsertion('A', 'B', 'X'), '\nX\n');

// --- bloque -> modelo -> bloque ---
const BLOCK = [
  '[tabla]', '# Título', 'Municipio | Votos | %', '--- | ---: | ---:', 'Pereira | 120.345 | 45,2 %', 'Total | << | 100',
  'a \\| b | 5 |', 'Fuente: X', '[/tabla]',
].join('\n');
{
  const [blk] = findTableBlocks(BLOCK);
  const m = blk.model;
  assert.equal(m.caption, 'Título');
  assert.equal(m.header, 1);
  assert.deepEqual(m.align, ['l', 'r', 'r']);
  assert.deepEqual(m.rows[2], ['Total', '<<', '100']);
  assert.deepEqual(m.rows[3], ['a | b', '5', ''], 'barra escapada y celda vacía final');
  assert.deepEqual(m.notes, ['Fuente: X']);
  assert.deepEqual(gridCells(m).filter(c => c.cs > 1).map(c => [c.r, c.c, c.cs]), [[2, 0, 2]]);
  assert.equal(serializeTable(m), BLOCK);
  const full = `antes\n${BLOCK}\ndespués`;
  const [b2] = findTableBlocks(full);
  const edited = replaceTableBlock(full, b2, { ...b2.model, mode: 'real', header: 0, hasSeparator: false });
  assert.ok(edited.startsWith('antes\n[tabla real]\n') && edited.endsWith('\n[/tabla]\ndespués'));
  assert.ok(!edited.includes('---'));
}
assert.deepEqual(splitCells('| a | b |'), ['a', 'b']);
assert.deepEqual(splitCells('a | b |'), ['a', 'b', '']);
// sin cierre / de una columna: no es bloque
assert.equal(findTableBlocks('[tabla]\na | b\nsin cierre').length, 0);
assert.equal(findTableBlocks('[tabla]\nsolo\n[/tabla]').length, 0);
assert.equal(findTableBlocks('[tabla]\na | b\n##TEXTO2\n[/tabla]').length, 0, 'el bloque no cruza una ##ETIQUETA');

// --- tipo: real o tabuladores ---
const mode = (s: string) => resolveMode(findTableBlocks(s)[0].model);
assert.equal(mode('[tabla]\nA | B\nC | D\n[/tabla]'), 'tabs', '2 columnas sin formato: tabuladores');
assert.equal(mode('[tabla]\nA | B | C\nD | E | F\n[/tabla]'), 'tabs', '3 columnas sin formato: tabuladores');
assert.equal(mode('[tabla]\nA | B | C | D\nE | F | G | H\n[/tabla]'), 'real', '4 columnas: real');
assert.equal(mode('[tabla]\nA | B\n--- | ---:\nC | 1\n[/tabla]'), 'real', 'con encabezado: real');
assert.equal(mode('[tabla]\nA | B | C\nD | << | F\n[/tabla]'), 'real', 'con celdas combinadas: real');
assert.equal(mode('[tabla real]\nA | B\nC | D\n[/tabla]'), 'real', 'forzado real');
assert.equal(mode('[tabla tabuladores]\nA | B | C | D\nE | F | G | H\n[/tabla]'), 'tabs', 'forzado tabuladores');
assert.equal(findTableBlocks('[tabla tabuladores puntos]\nA | 1\nB | 2\n[/tabla]')[0].model.dots, true);
assert.equal(mode('[Tabla]\nA | B\nC | D\n[/TABLA]'), 'tabs', 'mayúsculas indiferentes');

// --- parseMarkup y contador: la tabla es un bloque ---
{
  const text = `Primer párrafo del cuerpo.\n${BLOCK}\nÚltimo párrafo.`;
  const p = parseMarkup(text);
  assert.deepEqual(p.map(l => l.kind), ['body', 'table', 'body']);
  assert.equal(p[1].lineIndex, 1);
  assert.equal(p[1].table!.model.rows.length, 4);
  // el contenido del bloque no se interpreta como intertítulo/negrita ni cuenta sus barras
  assert.equal(parseMarkup('[tabla]\n=Falso | **x**\nb | c\n[/tabla]').length, 1);
  // en leyenda no hay tablas
  assert.equal(parseMarkup(BLOCK, { leyenda: true }).every(l => l.kind === 'body'), true);
  // texto compuesto: tabla real = U+E009 en su párrafo; título y notas son párrafos
  assert.equal(visibleText(text), `Primer párrafo del cuerpo.\nTítulo\n${TABLE_MARK}\nFuente: X\nÚltimo párrafo.`);
  const noTitle = '[tabla]\nA | B | C | D\n1 | 2 | 3 | 4\n[/tabla]';
  assert.equal(visibleText(`x\n${noTitle}\ny`), `x\n${TABLE_MARK}\ny`);
  // contador: la tabla real no cuenta (ni sus barras ni el marcador); el título y la fuente sí (son texto)
  assert.deepEqual(countText(`x\n${noTitle}\ny`), countText('x\n\ny'));
  assert.equal(countText('hola\n' + noTitle).words, 1);
  // tabuladores: sus filas son texto y cuentan como tal
  const tabs = '[tabla]\nUno | 10\nDos | 20\n[/tabla]';
  assert.equal(visibleText(tabs), 'Uno\t10\nDos\t20');
  assert.equal(countText(tabs).words, 4);
  assert.ok(!hasFitParagraphs(`[tabla]\n${'palabra '.repeat(12)} | ${'x'.repeat(30)}\nb | c\n[/tabla]`), 'las líneas de la tabla no son párrafos ajustables');
  // el mapa del texto visible apunta a la línea del bloque (para el resaltado del desborde)
  const vm = visibleTextMap(`x\n${noTitle}\ny`);
  assert.equal(vm.map[vm.text.indexOf(TABLE_MARK)], 2, 'el marcador apunta a la línea de apertura');
  assert.equal(vm.text.length, vm.map.length);
  // el desborde se alinea con el texto compuesto de DesignCraft (que trae U+E009)
  const composed = `Primer párrafo del cuerpo.\nTítulo\n${TABLE_MARK}\nFuente: X\nÚltimo párrafo.\n`;
  const at = composed.indexOf('Último');
  const idx = mapOversetIndex(text, false, composed, [...composed.slice(0, at)].length);
  assert.equal(idx, text.indexOf('Último'), 'el corte de desborde cae en el párrafo posterior a la tabla');
}
// líneas visibles del bloque con la línea de origen
{
  const [blk] = findTableBlocks(`a\n${BLOCK}`);
  const v = tableVisibleLines(blk);
  assert.deepEqual(v.map(x => x.srcLine), [2, 1, 8], 'cada línea visible conoce su línea de origen');
  assert.equal(v[1].text, TABLE_MARK);
}
// una sola fila de datos: la columna numérica va a la derecha (sin y con línea separadora, y al pegar de una hoja)
{
  assert.deepEqual(parseTableLines('[tabla]', ['Pereira | 120.345']).align, ['l', 'r']);
  assert.deepEqual(parseTableLines('[tabla]', ['Municipio | Votos', '--- | ---:', 'Pereira | 120.345']).align, ['l', 'r']);
  const one = clipboardTableToBlock({ html: '<table><tr><th>Municipio</th><th>Votos</th></tr><tr><td>Pereira</td><td align="right">120.345</td></tr></table>' });
  assert.ok(one && /---:/.test(one), 'pegado de una fila de datos: separador con cifras a la derecha');
}
console.log('tables.test.ts OK');

// Monaco como única fuente de verdad, marcos vacíos y placeholders. Ejecutar: npx tsx tests/storyContent.test.ts
import assert from 'node:assert/strict';
import {
  deriveStories, deriveStoriesDetailed, listEmptyFrames, emptyFramesMessage, templatePlaceholders, forcedBreakLabels,
} from '../utils/storyContent.ts';

const xml = (style: string) => `<Story Self="u1"><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/${style}"><CharacterStyleRange><Content>x</Content></CharacterStyleRange></ParagraphStyleRange></Story>`;
const mk = (label: string | undefined, content: string, style = 'TEXTOGENERAL') => ({ id: `id-${label ?? 'sin'}`, name: `Stories/Story_${label}.xml`, content, originalXml: xml(style), scriptLabel: label, isModified: false });
const stories: any[] = [
  mk('TITULO1', 'Titular de ejemplo de la plantilla'),
  mk('TEXTO1', 'Párrafo uno de ejemplo.\n\nPárrafo dos de ejemplo.'),
  mk('LEYENDA1', 'Pie de ejemplo @@ Foto: Archivo'),
  mk('CREDITO', 'Victor Quinchía Periodista Diario del Otún', 'CREDITO PERIODISTA'),
  mk('FOLIO', '3 } local', 'FOLIO'),
  mk('FECHA', 'domingo 6 de abril de 2025 |', 'FECHA'),
  mk('SOBRANTES', 'relleno'),
  mk(undefined, 'texto suelto'),
];
const by = (list: any[], l: string) => list.find(s => s.scriptLabel === l);

// Monaco vacío: todo marco etiquetado queda en blanco (el texto de la plantilla NO es contenido)
const empty = deriveStories('', stories);
for (const l of ['TITULO1', 'TEXTO1', 'LEYENDA1', 'CREDITO', 'SOBRANTES']) {
  assert.equal(by(empty, l).content, '', l);
  assert.equal(by(empty, l).isModified, true, l);
}
assert.equal(empty.find(s => !s.scriptLabel).content, 'texto suelto');       // sin etiqueta: se conserva
// FOLIO/FECHA: sin bloque conservan la plantilla y no se marcan modificados (el Folio los rellena)
assert.equal(by(empty, 'FOLIO').content, '3 } local'); assert.equal(by(empty, 'FOLIO').isModified, false);
assert.equal(by(empty, 'FECHA').isModified, false);
// las historias crudas no se tocan (su texto sirve de placeholder)
assert.equal(by(stories, 'TITULO1').content, 'Titular de ejemplo de la plantilla');
assert.equal(by(stories, 'TITULO1').isModified, false);

// Con Monaco: solo lo que hay en su bloque; sin bloque -> en blanco; huérfanos -> SOBRANTES
const monaco = '##titulo1\nMi titular\n\n##CREDITO\nAna Diario\n##NOEXISTE\nperdido';
const r = deriveStoriesDetailed(monaco, stories);
assert.equal(by(r.stories, 'TITULO1').content, 'Mi titular');
assert.equal(by(r.stories, 'CREDITO').content, 'Ana Diario');  // el salto forzado viaja intacto
assert.equal(by(r.stories, 'TEXTO1').content, '');
assert.deepEqual(r.orphans, ['NOEXISTE']);
assert.equal(by(r.stories, 'SOBRANTES').content, '##NOEXISTE\nperdido');
assert.deepEqual(r.detected.sort(), ['CREDITO', 'NOEXISTE', 'TITULO1']);
// bloque explícito de FOLIO: se respeta
assert.equal(by(deriveStories('##FOLIO\n7 } cultura', stories), 'FOLIO').content, '7 } cultura');
assert.equal(by(deriveStories('##FOLIO\n7 } cultura', stories), 'FOLIO').isModified, true);
// un bloque con etiqueta vacía deja el marco en blanco
assert.equal(by(deriveStories('##TITULO1\n', stories), 'TITULO1').content, '');

// Marcos vacíos para el aviso de exportación (sin SOBRANTES ni Folio)
assert.deepEqual(listEmptyFrames(empty), ['TITULO1', 'TEXTO1', 'LEYENDA1', 'CREDITO']);
assert.deepEqual(listEmptyFrames(r.stories), ['TEXTO1', 'LEYENDA1']);
assert.deepEqual(listEmptyFrames(deriveStories('##TITULO1\nA\n##TEXTO1\nB\n##LEYENDA1\nC\n##CREDITO\nD', stories)), []);
assert.deepEqual(listEmptyFrames(deriveStories('##TITULO1\n   \n##TEXTO1\nB\n##LEYENDA1\n@@\n##CREDITO\nD', stories)), ['TITULO1', 'LEYENDA1']); // solo espacios / solo @@ = vacío
assert.equal(emptyFramesMessage(['A', 'B', 'C']), 'Hay 3 marcos vacíos: A, B, C. ¿Exportar igualmente?');
assert.equal(emptyFramesMessage(['A']), 'Hay 1 marco vacío: A. ¿Exportar igualmente?');

// Placeholders: texto de la plantilla por etiqueta normalizada; sin SOBRANTES ni Folio; leyenda sin "@@"
const ph = templatePlaceholders(stories);
assert.equal(ph.TITULO1, 'Titular de ejemplo de la plantilla');
assert.equal(ph.TEXTO1, 'Párrafo uno de ejemplo.\nPárrafo dos de ejemplo.');
assert.equal(ph.LEYENDA1, 'Pie de ejemplo Foto: Archivo');
assert.equal(ph.CREDITO, 'Victor Quinchía\nPeriodista Diario del Otún');
assert.ok(!('FOLIO' in ph) && !('FECHA' in ph) && !('SOBRANTES' in ph));

// Marcos de un único párrafo con salto forzado (CREDITO PERIODISTA)
assert.deepEqual([...forcedBreakLabels(stories)], ['CREDITO']);

console.log('storyContent OK');

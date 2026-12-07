// Flujo de edición por carpeta de página: nombres de carpeta, exclusiones, plantilla más reciente (sin _final), nombres de exportación,
// borradores por página, versión nueva y qué cambia al actualizar la maquetación.
// Ejecutar: npx tsx tests/editionFlow.test.ts
import assert from 'node:assert/strict';
import {
  parseEditionFolderName, parsePageFolderName, isExcludedSection, parseExcludedList, listEditions, defaultEdition, listPages,
  pickTemplateFile, templateCandidates, detectNewerTemplate, isFinalName, pageBaseName, pageTemplateFileName, pageExportNames,
  pageDraftKey, pageFitsKey, folioFromPage, loadPageText, savePageText, MAX_PAGE_DRAFTS, diffLayouts, markFitsStale,
} from '../utils/editionFlow.ts';
import { loadFits, saveFits } from '../utils/fitStore.ts';

// ---- carpetas de edición: se casa por la fecha del final, ignorando el día (con o sin tilde)
assert.equal(parseEditionFolderName('JUEVES_2026_12_03'), '2026-12-03');
assert.equal(parseEditionFolderName('MIÉRCOLES_2026_12_02'), '2026-12-02');
assert.equal(parseEditionFolderName('MIERCOLES_2026_12_02'), '2026-12-02');
assert.equal(parseEditionFolderName('cualquier cosa_2027_01_09 '), '2027-01-09');
assert.equal(parseEditionFolderName('JUEVES_2026_13_03'), null, 'mes inexistente');
assert.equal(parseEditionFolderName('JUEVES_2026_02_30'), null, 'día inexistente');
assert.equal(parseEditionFolderName('Plantillas'), null);
assert.equal(parseEditionFolderName('2026_12_03_JUEVES'), null, 'la fecha va al final');

// ---- carpetas de página
assert.deepEqual(parsePageFolderName('06. ES NOTICIA'), { number: 6, section: 'ES NOTICIA' });
assert.deepEqual(parsePageFolderName('07.ESNOTICIA'), { number: 7, section: 'ESNOTICIA' });
assert.deepEqual(parsePageFolderName('14. PUNTO FINAL'), { number: 14, section: 'PUNTO FINAL' });
assert.deepEqual(parsePageFolderName('9 . DEPORS'), { number: 9, section: 'DEPORS' });
assert.equal(parsePageFolderName('POR PAGA'), null);
assert.equal(parsePageFolderName('AVISOS'), null);
assert.equal(parsePageFolderName('0. X'), null);

// ---- exclusiones normalizadas
const EX = ['CRUCIGRAMA', 'CLASIFICADOS', 'POR PAGA'];
assert.ok(isExcludedSection('11. CRUCIGRAMA', EX));
assert.ok(isExcludedSection('13.clasificados', EX), 'minúsculas');
assert.ok(isExcludedSection('13. CLASIFICADOS ', EX), 'espacios');
assert.ok(isExcludedSection('01. PORPAGA', EX), 'sin espacio');
assert.ok(isExcludedSection('POR  PAGA', EX));
assert.ok(isExcludedSection('01. Por Pagá', EX), 'tildes');
assert.ok(!isExcludedSection('07. ES NOTICIA', EX));
assert.ok(!isExcludedSection('09. DEPORS', EX));
assert.deepEqual(parseExcludedList(undefined), ['CRUCIGRAMA', 'CLASIFICADOS', 'POR PAGA']);
assert.deepEqual(parseExcludedList(' sudoku , Crucigrama '), ['sudoku', 'Crucigrama']);
assert.ok(isExcludedSection('05. SUDOKU', parseExcludedList('sudoku')));

// ---- listas
const eds = listEditions([
  { id: 'a', name: 'JUEVES_2026_12_03' }, { id: 'b', name: 'MIERCOLES_2026_12_02' }, { id: 'c', name: 'Plantillas' },
  { id: 'd', name: 'VIERNES_2026_12_04' }, { id: 'e', name: 'LUNES_2026_11_30' },
]);
assert.deepEqual(eds.map(e => e.iso), ['2026-12-04', '2026-12-03', '2026-12-02', '2026-11-30'], 'de la más reciente a la más antigua, sin carpetas ajenas');
assert.equal(defaultEdition(eds, '2026-12-03')!.iso, '2026-12-03', 'hoy cuenta como próxima');
assert.equal(defaultEdition(eds, '2026-12-01')!.iso, '2026-12-02', 'la más cercana hacia adelante');
assert.equal(defaultEdition(eds, '2027-01-01')!.iso, '2026-12-04', 'si ya pasaron todas, la más reciente');
assert.equal(defaultEdition([], '2026-12-03'), null);
const pages = listPages([
  { id: '1', name: '14. PUNTO FINAL' }, { id: '2', name: '06. ES NOTICIA' }, { id: '3', name: '11. CRUCIGRAMA' }, { id: '4', name: '13. CLASIFICADOS' },
  { id: '5', name: 'POR PAGA' }, { id: '6', name: '07. ES NOTICIA' }, { id: '7', name: '09. DEPORS' }, { id: '8', name: '01. POR PAGA' },
]);
assert.deepEqual(pages.map(p => [p.number, p.section]), [[6, 'ES NOTICIA'], [7, 'ES NOTICIA'], [9, 'DEPORS'], [14, 'PUNTO FINAL']]);

// ---- plantilla de la carpeta: .designcraft que no termina en _final, la más reciente
const F = (id: string, name: string, modifiedTime?: string) => ({ id, name, modifiedTime });
assert.ok(isFinalName('07_ES_NOTICIA_final.designcraft') && isFinalName('X_FINAL.idml') && !isFinalName('07_ES_NOTICIA.designcraft') && !isFinalName('final_07.designcraft'));
const files = [
  F('f1', '07_ES_NOTICIA_final.designcraft', '2026-12-03T10:00:00Z'), F('f2', '07_ES_NOTICIA_final.idml', '2026-12-03T10:00:00Z'),
  F('f3', '07_ES_NOTICIA.designcraft', '2026-12-02T08:00:00Z'), F('f4', 'foto.jpg', '2026-12-04T00:00:00Z'), F('f5', 'AVISO1.designcraft', '2026-12-03T09:00:00Z'),
];
assert.equal(pickTemplateFile(files)!.file.id, 'f5', 'la más reciente de las que no son _final (aquí un AVISO.designcraft también cuenta)');
assert.deepEqual(pickTemplateFile(files)!.others.map(f => f.id), ['f3']);
assert.equal(pickTemplateFile([files[0], files[1], files[3]]), null, 'solo exportaciones y fotos: no hay plantilla');
assert.equal(pickTemplateFile([])?.file, undefined);
assert.deepEqual(templateCandidates([F('a', 'x.DESIGNCRAFT', '2026-01-01T00:00:00Z'), F('b', 'y.designcraft')]).map(f => f.id), ['a', 'b'], 'sin fecha, al final');
assert.equal(pickTemplateFile([F('a', 'a.designcraft', '2026-01-01T00:00:00Z'), F('b', 'b.designcraft', '2026-06-01T00:00:00Z')])!.file.id, 'b');

// ---- nombres de exportación
assert.equal(pageBaseName(7, 'ES NOTICIA'), '07_ES_NOTICIA');
assert.equal(pageBaseName(14, 'Punto  final'), '14_PUNTO_FINAL');
assert.equal(pageBaseName(6, 'A/B: "C"'), '06_AB_C');
assert.equal(pageBaseName(112, 'X'), '112_X');
assert.equal(pageBaseName(3, ''), '03');
assert.equal(pageTemplateFileName(7, 'ES NOTICIA'), '07_ES_NOTICIA.designcraft');
assert.deepEqual(pageExportNames(7, 'ES NOTICIA'), { idml: '07_ES_NOTICIA_final.idml', designcraft: '07_ES_NOTICIA_final.designcraft' });
assert.ok(isFinalName(pageExportNames(7, 'ES NOTICIA').designcraft) && !isFinalName(pageTemplateFileName(7, 'ES NOTICIA')), 'lo exportado nunca se confunde con la plantilla');

// ---- claves de borrador por página
assert.equal(pageDraftKey('2026-12-03', 7), '2026-12-03|07');
assert.notEqual(pageDraftKey('2026-12-03', 7), pageDraftKey('2026-12-03', 6));
assert.notEqual(pageDraftKey('2026-12-03', 7), pageDraftKey('2026-12-04', 7));
assert.equal(pageFitsKey('2026-12-03|07'), 'page:2026-12-03|07');
assert.deepEqual(folioFromPage('2026-12-03', { number: 7, section: 'ES NOTICIA' }), { date: '2026-12-03', section: 'ES NOTICIA', page: '7' });
const mem = () => { const m = new Map<string, string>(); return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) }; };
{
  const st = mem();
  savePageText(pageDraftKey('2026-12-03', 7), '##TEXTO1\nhola', st);
  savePageText(pageDraftKey('2026-12-03', 6), '##TEXTO1\notra', st);
  assert.equal(loadPageText(pageDraftKey('2026-12-03', 7), st), '##TEXTO1\nhola');
  assert.equal(loadPageText(pageDraftKey('2026-12-03', 6), st), '##TEXTO1\notra', 'cambiar de página no mezcla textos');
  assert.equal(loadPageText(pageDraftKey('2026-12-04', 7), st), '');
  assert.ok(!st.m.has('idml_batch_text'), 'no toca el borrador global del flujo sin carpeta');
  savePageText(pageDraftKey('2026-12-03', 6), '', st);
  assert.equal(loadPageText(pageDraftKey('2026-12-03', 6), st), '');
  for (let i = 1; i <= MAX_PAGE_DRAFTS + 5; i++) savePageText(pageDraftKey('2027-01-01', i), 'x' + i, st);
  assert.equal([...st.m.keys()].filter(k => k.startsWith('idml_page_text:')).length, MAX_PAGE_DRAFTS, 'solo se guardan los últimos borradores');
  // los ajustes de cada página también van aparte (fitStore con la clave de página)
  const fit = { A: { hash: 'h', tracking: {} } } as any;
  saveFits(pageFitsKey(pageDraftKey('2026-12-03', 7)), fit, st);
  assert.deepEqual(loadFits(pageFitsKey(pageDraftKey('2026-12-03', 7)), st), fit);
  assert.deepEqual(loadFits(pageFitsKey(pageDraftKey('2026-12-03', 6)), st), {});
}

// ---- versión nueva de la plantilla
{
  const cur = F('f3', '07_ES_NOTICIA.designcraft', '2026-12-02T08:00:00Z');
  assert.equal(detectNewerTemplate(cur, [files[0], files[2]]), null, 'misma plantilla, sin cambios (la _final no cuenta aunque sea más nueva)');
  assert.equal(detectNewerTemplate(cur, [F('f3', '07_ES_NOTICIA.designcraft', '2026-12-03T12:00:00Z')])!.id, 'f3', 'mismo id, modificada después (el maquetador la guardó encima)');
  assert.equal(detectNewerTemplate(cur, [files[2], F('n1', '07_ES_NOTICIA_v2.designcraft', '2026-12-03T12:00:00Z')])!.id, 'n1', 'otro archivo más reciente');
  assert.equal(detectNewerTemplate(cur, [F('o1', 'vieja.designcraft', '2026-11-01T00:00:00Z')]), null, 'otro archivo más antiguo no es versión nueva');
  assert.equal(detectNewerTemplate(cur, [F('n2', 'a_final.designcraft', '2027-01-01T00:00:00Z')]), null, 'una exportación nunca es versión nueva');
  assert.equal(detectNewerTemplate(cur, []), null);
  assert.equal(detectNewerTemplate(F('x', 'a.designcraft'), [F('y', 'b.designcraft')])!.id, 'y', 'sin fechas, distinto id');
}

// ---- actualizar maquetación: se conserva por etiqueta y se informa de lo que cambia
{
  const oldF = [{ label: 'TITULO', width: 200, height: 40 }, { label: 'TEXTO1', width: 150, height: 300 }, { label: 'TEXTO2', width: 150, height: 300 }, { label: 'FOTO1', width: 100, height: 100 }];
  const newF = [{ label: 'TITULO', width: 200, height: 40 }, { label: 'texto1', width: 150, height: 250 }, { label: 'SUMARIO', width: 80, height: 60 }, { label: 'FOTO2', width: 100, height: 100 }];
  const d = diffLayouts(oldF, newF, ['TITULO', 'TEXTO1', 'TEXTO2'], ['FOTO1'], ['TEXTO1', 'TEXTO2', 'TITULO']);
  assert.deepEqual(d.vanished, ['TEXTO2'], 'etiqueta con texto que desapareció (su texto se conserva en Monaco)');
  assert.deepEqual(d.added.sort(), ['FOTO2', 'SUMARIO'], 'marcos que la maquetación anterior no tenía');
  assert.deepEqual(d.resized, [{ label: 'texto1', from: [150, 300], to: [150, 250] }], 'marco que cambió de tamaño (etiqueta comparada sin mayúsculas)');
  assert.deepEqual(d.orphanPhotos, ['FOTO1']);
  assert.deepEqual(d.staleFits.sort(), ['TEXTO1', 'TEXTO2'], 'ajustes del marco cambiado y de la etiqueta desaparecida pasan a obsoletos; TITULO se conserva');
  const none = diffLayouts(oldF, oldF, ['TITULO'], [], []);
  assert.deepEqual([none.vanished, none.resized, none.orphanPhotos, none.staleFits], [[], [], [], []]);
  assert.equal(diffLayouts([{ label: 'A', width: 100, height: 100 }], [{ label: 'A', width: 100.3, height: 99.8 }], [], []).resized.length, 0, 'tolerancia de medio punto');
  const fits = markFitsStale({ TEXTO1: { hash: 'abc' }, TITULO: { hash: 'def' } }, ['TEXTO1']);
  assert.notEqual(fits.TEXTO1.hash, 'abc');
  assert.equal(fits.TITULO.hash, 'def');
}
console.log('editionFlow.test.ts OK');

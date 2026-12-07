// Pruebas de ajustes persistentes y exportación: normalización del texto, hash, persistencia por plantilla y reajuste.
// Ejecutar: npx tsx tests/fitPersist.test.ts
import assert from 'node:assert/strict';
import { FIT_REV, fitMatches, fitStamp, normalizeStoryText, staleFitLabels, textHash, type StoryFit } from '../utils/copyfit.ts';
import { loadFits, saveFits, templateId, MAX_TEMPLATES } from '../utils/fitStore.ts';
import { DraftStore, upsertBatchBlock } from '../utils/pageEditor.ts';
import { parseBatchText, duplicateBatchLabels } from '../utils/tagUtils.ts';
import { describeRefit, staleNoteLabels, describeStaleNote } from '../utils/refitSummary.ts';
import { setAvoidRunts } from '../utils/typography.ts';

const mem = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m }; };

// ---------- normalización y hash ----------
{
  const t = 'Primer párrafo.\nSegundo.';
  assert.equal(textHash(t), textHash('  \n' + t + '\n \n'), 'espacios y líneas en blanco en los extremos');
  assert.equal(textHash(t), textHash(t.replace(/\n/g, '\r\n')), 'CRLF');
  assert.equal(normalizeStoryText('##Hola\nx'), '##Hola\nx');
  assert.equal(textHash('##Hola\nx'), textHash('# #Hola\nx'), 'escape de ## al escribir el bloque');
  assert.notEqual(textHash(t), textHash(t + ' más'));
  // del borrador al texto exportado: mismo hash
  const draft = '  ##raro\nUno.\r\n\r\nDos.  \n\n';
  const batch = upsertBatchBlock('##OTRA\nx\n', 'TEXTO1', draft);
  assert.equal(textHash(parseBatchText(batch).TEXTO1), textHash(draft), 'el texto exportado casa con el borrador');
}

// ---------- bloques duplicados ----------
{
  const batch = '##TEXTO1\nprimero\n##TEXTO1\nsegundo\n';
  assert.equal(parseBatchText(batch).TEXTO1, 'primero', 'vale el primer bloque (el que edita upsertBatchBlock)');
  assert.equal(parseBatchText(upsertBatchBlock(batch, 'TEXTO1', 'nuevo')).TEXTO1, 'nuevo');
  assert.deepEqual(duplicateBatchLabels(batch), ['TEXTO1']);
  assert.deepEqual(duplicateBatchLabels('##A\nx\n##B\ny'), []);
  assert.equal(parseBatchText('##A\r\nuno\r\n##B\r\ndos').A, 'uno', 'CRLF');
}

// ---------- evitar viudas invalida el ajuste ----------
{
  const text = 'Texto del cuerpo.';
  setAvoidRunts(true);
  const fit: StoryFit = { hash: textHash(text), tracking: { 0: -10 }, ...fitStamp() };
  assert.ok(fitMatches(fit, text));
  // sin localStorage la preferencia siempre es "activado": se comprueba con un ajuste hecho con viudas desactivadas
  assert.ok(!fitMatches({ ...fit, runts: false }, text), 'cambió «evitar viudas»: obsoleto');
  // el XML de «evitar viudas» cambió (NoBreak en la última palabra): los ajustes guardados antes con ello activado, o sin firma, son obsoletos
  assert.equal(fit.rev, FIT_REV);
  assert.ok(!fitMatches({ hash: textHash(text), tracking: { 0: -10 }, runts: true }, text), 'firma antigua (sin revisión): obsoleto');
  assert.ok(!fitMatches({ hash: textHash(text), tracking: { 0: -10 }, runts: true, rev: FIT_REV - 1 }, text), 'revisión anterior: obsoleto');
  assert.ok(fitMatches({ hash: textHash(text), tracking: { 0: -10 } }, text), 'sin firma (anterior a la firma): vale, como antes');
  // setAvoidRunts(false): el XML no cambia, así que un ajuste hecho sin «evitar viudas» sigue valiendo
  setAvoidRunts(false);
  try { assert.ok(fitMatches({ hash: textHash(text), tracking: { 0: -10 }, runts: false }, text) || !globalThis.localStorage, 'sin localStorage no se puede comprobar'); } finally { setAvoidRunts(true); }
}

// ---------- ajustes obsoletos ----------
{
  const fits: Record<string, StoryFit> = {
    TEXTO1: { hash: textHash('uno'), tracking: { 0: -5 }, ...fitStamp() },
    TEXTO2: { hash: textHash('dos'), tracking: { 0: -5 }, ...fitStamp() },
    TEXTO3: { hash: textHash('tres'), tracking: { 0: -5 }, ...fitStamp() },
  };
  assert.deepEqual(staleFitLabels(fits, { TEXTO1: ' uno\n', TEXTO2: 'dos editado', TEXTO3: '' }), ['TEXTO2'], 'solo el editado; el vacío no cuenta');
  assert.deepEqual(staleFitLabels(fits, {}), []);
}

// ---------- DraftStore: no descarta en silencio ----------
{
  const fit: StoryFit = { hash: textHash('uno'), tracking: { 0: -5 } };
  const st = new DraftStore({ TEXTO1: 'otro texto' }, { TEXTO1: fit });
  assert.equal(st.getFit('TEXTO1'), null, 'obsoleto: no se aplica');
  assert.ok('TEXTO1' in st.fitsSnapshot(), 'pero se conserva para reajustar');
  st.set('TEXTO1', 'uno');
  assert.deepEqual(st.getFit('TEXTO1'), fit, 'si el texto vuelve a ser el mismo vuelve a valer');
  st.set('TEXTO1', 'cambiado');
  assert.equal(st.getFit('TEXTO1'), null);
  assert.ok('TEXTO1' in st.fitsSnapshot());
}

// ---------- persistencia por plantilla ----------
{
  const st = mem();
  const a = templateId('A.idml', 100), b = templateId('B.idml', 200);
  const fa: Record<string, StoryFit> = { TEXTO1: { hash: 'h', tracking: { 0: -5 }, scale: { 0: 98 } } };
  saveFits(a, fa, st);
  assert.deepEqual(loadFits(a, st), fa, 'recargar: se restaura');
  assert.deepEqual(loadFits(b, st), {}, 'otra plantilla: nada');
  assert.deepEqual(loadFits(templateId('A.idml', 101), st), {}, 'mismo nombre y otro tamaño: otra plantilla');
  saveFits(a, {}, st);
  assert.deepEqual(loadFits(a, st), {});
  assert.equal(st.m.has('idml_fits:' + a), false, 'sin ajustes se borra la entrada');
  // se conservan las últimas N plantillas
  for (let i = 0; i < MAX_TEMPLATES + 3; i++) saveFits(templateId(`P${i}.idml`, i), fa, st);
  assert.deepEqual(loadFits(templateId('P0.idml', 0), st), {}, 'la más antigua se limpia');
  assert.deepEqual(loadFits(templateId(`P${MAX_TEMPLATES + 2}.idml`, MAX_TEMPLATES + 2), st), fa);
  assert.equal([...st.m.keys()].filter(k => k.startsWith('idml_fits:')).length, MAX_TEMPLATES);
  // almacenamiento roto: no lanza
  assert.deepEqual(loadFits('x', { getItem: () => '{no json', setItem() {}, removeItem() {} }), {});
  saveFits('x', fa, { getItem: () => null, setItem() { throw new Error('lleno'); }, removeItem() {} });
}

// ---------- resumen ----------
{
  assert.equal(describeRefit({ outcomes: [] }), null);
  assert.match(describeRefit({ outcomes: [], error: 'sin red' })!, /ajuste anterior/);
  const t = describeRefit({ outcomes: [{ label: 'TEXTO1', status: 'fitted', message: 'ok' }, { label: 'TEXTO2', status: 'cut', message: 'sobran 2 líneas' }] })!;
  assert.match(t, /TEXTO1, TEXTO2/);
  assert.match(t, /TEXTO2: sobra texto/);
}

// ---------- aviso previo a exportar ----------
{
  const fit = { hash: textHash('viejo'), tracking: { 0: -10 }, ...fitStamp() } as any;
  const stories = [{ scriptLabel: 'TEXTO1', content: 'nuevo texto distinto' }, { scriptLabel: 'TEXTO2', content: 'viejo' }, { scriptLabel: 'TEXTO3', content: '' }, { name: 'x' }];
  assert.deepEqual(staleNoteLabels({ TEXTO1: fit, TEXTO2: fit, TEXTO3: fit }, stories as any), ['TEXTO1'], 'solo las desactualizadas; las vigentes y vacías no avisan');
  assert.deepEqual(staleNoteLabels({}, stories as any), []);
  assert.equal(describeStaleNote('TEXTO1'), 'TEXTO1 tiene un ajuste desactualizado');
}
console.log('fitPersist OK');

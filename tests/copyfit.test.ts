// Pruebas de "Ajustar" en el frontend: el tracking elegido por el backend se escribe en el XML de la historia (render del editor y
// exportación IDML) y se descarta solo cuando el texto de la historia cambia.
// Ejecutar: npx tsx tests/copyfit.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fitParaMeta } from '../utils/staleFit.ts';
import { JSDOM } from 'jsdom';
import JSZip from 'jszip';
import { applyTrackingToXml, describeFit, dominantParagraphStyle, fitMatches, hasFitParagraphs, isBodyStory, paragraphSpans, shouldShowFit, textHash } from '../utils/copyfit.ts';
import { DraftStore } from '../utils/pageEditor.ts';

const dom = new JSDOM('<!doctype html><html></html>');
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, DOMParser: dom.window.DOMParser,
  XMLSerializer: dom.window.XMLSerializer, Element: dom.window.Element, Node: dom.window.Node,
});
(dom.window as any).JSZip = JSZip;

// --- XML: índices de primer nivel, override existente, anidados fuera de la cuenta ---
{
  const xml = '<Story><ParagraphStyleRange AppliedParagraphStyle="A"><CharacterStyleRange Tracking="3" X="1"><Content>uno</Content></CharacterStyleRange>'
    + '<CharacterStyleRange/></ParagraphStyleRange>'
    + '<ParagraphStyleRange AppliedParagraphStyle="B"><CharacterStyleRange><Rectangle><ParagraphStyleRange><CharacterStyleRange><Content>anidado</Content></CharacterStyleRange></ParagraphStyleRange></Rectangle></CharacterStyleRange></ParagraphStyleRange>'
    + '<ParagraphStyleRange AppliedParagraphStyle="C"/>'
    + '<ParagraphStyleRange AppliedParagraphStyle="D"><CharacterStyleRange><Content>dos</Content></CharacterStyleRange></ParagraphStyleRange></Story>';
  assert.equal(paragraphSpans(xml).length, 4, 'el PSR anidado no cuenta; el vacío (autocerrado) sí');
  assert.equal(applyTrackingToXml(xml, {}), xml);
  const out = applyTrackingToXml(xml, { 0: -25, 3: 4.5 });
  assert.equal((out.match(/Tracking="-25"/g) || []).length, 2, 'todos los CSR del párrafo 0');
  assert.ok(!out.includes('Tracking="3"'), 'el override anterior se sustituye');
  assert.match(out, /<CharacterStyleRange Tracking="4.5"><Content>dos/);
  assert.ok(out.includes('X="1"'), 'conserva el resto de atributos');
  assert.equal(applyTrackingToXml(out, { 0: -25, 3: 4.5 }), out, 'idempotente');
  assert.ok(!out.slice(out.indexOf('anidado') - 60, out.indexOf('anidado')).includes('Tracking'), 'el párrafo 1 (con PSR anidado) no se toca');
}

// --- hash y vigencia ---
assert.equal(textHash('Hola\n\n'), textHash('Hola'), 'ignora los saltos finales');
assert.notEqual(textHash('Hola'), textHash('Hola.'));
assert.ok(fitMatches({ hash: textHash('a b'), tracking: { 0: -5 } }, 'a b'));
assert.ok(!fitMatches({ hash: textHash('a b'), tracking: { 0: -5 } }, 'a c'));
assert.ok(!fitMatches({ hash: textHash('a b'), tracking: {} }, 'a b'), 'sin ajustes no hay ajuste');
assert.equal(describeFit({ path: 'x', status: 'cut', applied: true, tracking: {}, message: 'Ajustado: 0 huecos, tracking en 1 párrafo. Aún sobran ~9 líneas: hay que cortar.' }).ok, false);
assert.match(describeFit({ path: 'x', status: 'cut', applied: true, tracking: {}, message: 'Ajustado: 0 huecos. Aún sobran ~9 líneas: hay que cortar.' }).text, /corta texto o usa Reescribir con IA/);

// --- Ajustar por defecto: el aviso de "faltan" se explica igual que el de "sobran" ---
assert.match(describeFit({ path: 'x', status: 'short', applied: true, tracking: {}, message: 'Ajustado: 0 huecos, tracking en 1 párrafo. Aún faltan ~3 líneas: añade texto.' }).text, /añade texto o usa Reescribir con IA/);
assert.equal(describeFit({ path: 'x', status: 'short', applied: true, tracking: {}, message: 'x' }).ok, false);

// --- Cuándo se muestra el botón "Ajustar" del marco ---
{
  const body = (style: string, t: string) => `<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/${style}"><CharacterStyleRange><Content>${t}</Content></CharacterStyleRange></ParagraphStyleRange>`;
  const long = 'Un párrafo de cuerpo con bastante texto para ser candidato, mucho más largo que sesenta caracteres.';
  const xmlBody = `<Story>${body('TEXTOGENERAL', long + long)}${body('INTERTITULO', 'Un título')}${body('TEXTOGENERAL', long)}</Story>`;
  assert.equal(dominantParagraphStyle(xmlBody), 'ParagraphStyle/TEXTOGENERAL');
  assert.ok(isBodyStory(xmlBody, 'TEXTO1'), 'cuerpo, también de una sola columna (no se mira el número de columnas)');
  assert.ok(!isBodyStory(`<Story>${body('TITULO', long)}</Story>`, 'TEXTO1'), 'estilo dominante de título');
  assert.ok(!isBodyStory(`<Story>${body('LEYENDA', long)}</Story>`, 'TEXTO1'), 'estilo de leyenda');
  assert.ok(!isBodyStory(`<Story>${body('CREDITO_FOTO', long)}</Story>`, 'TEXTO1'), 'estilo de crédito');
  assert.ok(!isBodyStory(xmlBody, 'LEYENDA2') && !isBodyStory(xmlBody, 'TITULO'), 'etiquetas de título/leyenda');
  assert.ok(!isBodyStory('', 'TEXTO1') && !isBodyStory(undefined, 'TEXTO1'));
  assert.ok(hasFitParagraphs(`Titular corto\n${long}`));
  assert.ok(!hasFitParagraphs('Titular corto\nOtro corto'), 'sin párrafos candidatos');
  assert.ok(!hasFitParagraphs(''));

  const base = { state: 'fit' as const, hasGaps: false, eligible: true, hasFit: false, done: false };
  assert.equal(shouldShowFit(base), false, 'cabe y no hay huecos: no hace falta');
  assert.equal(shouldShowFit({ ...base, state: 'over' }), true, 'sobra texto');
  assert.equal(shouldShowFit({ ...base, state: 'short' }), true, 'falta texto (< fillThreshold)');
  assert.equal(shouldShowFit({ ...base, hasGaps: true }), true, 'huecos al pie de columna');
  for (const state of ['empty', 'unknown'] as const) assert.equal(shouldShowFit({ ...base, state }), false, state);
  // el texto "cabe" pero deja 1-3 líneas libres al pie de la última columna: es donde el ajuste llega al pie
  assert.equal(shouldShowFit({ ...base, emptyLast: 2 }), true, 'vacío al pie de la última columna');
  assert.equal(shouldShowFit({ ...base, emptyLast: 0 }), false);
  assert.equal(shouldShowFit({ ...base, emptyLast: null }), false);
  assert.equal(shouldShowFit({ ...base, emptyLast: 2, hasFit: true }), false, 'ya ajustado');
  assert.equal(shouldShowFit({ ...base, emptyLast: 2, done: true }), false, 'ya se calculó para este texto');
  assert.equal(shouldShowFit({ ...base, state: 'empty', emptyLast: 3 }), false, 'texto vacío');
  assert.equal(shouldShowFit({ ...base, emptyLast: 2, eligible: false }), false, 'no es cuerpo');
  assert.equal(shouldShowFit({ ...base, state: 'over', eligible: false }), false, 'título, leyenda o sin párrafos candidatos');
  assert.equal(shouldShowFit({ ...base, state: 'over', hasFit: true }), false, 'ya ajustado');
  assert.equal(shouldShowFit({ ...base, state: 'over', done: true }), false, 'ya se calculó para este texto');
  assert.equal(shouldShowFit({ ...base, state: 'over', done: true, busy: true }), true, 'mientras calcula conserva su estado de progreso');
  // viudas, huérfanas y sílabas sueltas (breaks del render): el botón aparece aunque el texto cabe y no haya huecos
  assert.equal(shouldShowFit({ ...base, hasBreaks: true }), true, 'línea suelta');
  assert.equal(shouldShowFit({ ...base, hasBreaks: false }), false);
  assert.equal(shouldShowFit({ ...base, hasBreaks: true, hasFit: true }), false, 'ya ajustado');
  assert.equal(shouldShowFit({ ...base, hasBreaks: true, done: true }), false, 'ya se calculó para este texto');
  assert.equal(shouldShowFit({ ...base, hasBreaks: true, eligible: false }), false, 'no es cuerpo');
  assert.equal(shouldShowFit({ ...base, hasBreaks: true, state: 'empty' }), false, 'vacío');
}

// --- DraftStore: el ajuste se guarda junto al borrador y se descarta al cambiar el texto ---
{
  const store = new DraftStore({ TEXTO1: 'uno dos tres' });
  const seen: string[] = [];
  store.onFitsChange = f => seen.push(Object.keys(f).join(','));
  store.setFit('TEXTO1', { 1: -25 }, 'Ajustado: 0 huecos, tracking en 1 párrafo');
  assert.deepEqual(store.getFit('TEXTO1')?.tracking, { 1: -25 });
  store.set('TEXTO1', 'uno dos tres\n\n'); // solo saltos finales: sigue valiendo
  assert.ok(store.getFit('TEXTO1'));
  store.set('TEXTO1', 'uno dos tres cuatro');
  assert.equal(store.getFit('TEXTO1'), null, 'el texto cambió: ya no se aplica');
  assert.deepEqual(Object.keys(store.fitsSnapshot()), ['TEXTO1'], 'queda obsoleto (se reajusta al exportar), no se borra en silencio');
  assert.deepEqual(seen, ['TEXTO1'], 'se avisa del alta');
  store.setFit('TEXTO1', null); // deshacer quita también el obsoleto
  assert.deepEqual(store.fitsSnapshot(), {});
  store.setFit('TEXTO1', null); // sin ajuste: no avisa
  assert.deepEqual(seen, ['TEXTO1', '']);
  // el ajuste inicial solo se aplica si corresponde al texto actual (si no, queda obsoleto)
  const f = { hash: textHash('uno'), tracking: { 0: 5 } };
  assert.ok(new DraftStore({ A: 'uno' }, { A: f }).getFit('A'));
  assert.equal(new DraftStore({ A: 'otro' }, { A: f }).getFit('A'), null);
}

// --- motor: el tracking va en buildStoryXmls y en la exportación (generateBlob); cambiar el texto lo descarta ---
const main = async () => {
  const mem = new Map<string, string>(); // localStorage de prueba: los ajustes se guardan por plantilla
  (globalThis as any).localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
  const { IDMLEngine } = await import('../services/idmlEngine.ts');
  const buf = fs.readFileSync(new URL('../4.idml', import.meta.url));
  const file: any = { name: '4.idml', arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
  const engine = new IDMLEngine();
  const { stories } = await engine.loadFile(file);
  const t1 = stories.find((x: any) => x.scriptLabel === 'TEXTO1')!;
  const body = 'Un párrafo largo de relleno que no es corto ni parece un titular de ninguna clase en absoluto.';
  const text = `${body}\n${body}\n${body}`;
  const trackingOf = (xml: string) => [...xml.matchAll(/<ParagraphStyleRange[^>]*>(.*?)<\/ParagraphStyleRange>/gs)].map(m => (m[1].match(/Tracking="([^"]*)"/) || [])[1]);

  const base = engine.buildStoryXmls({ TEXTO1: text })[t1.name];
  assert.equal(base, engine.buildStoryXmls({ TEXTO1: text }, { withFit: false })[t1.name], 'sin ajuste todo igual');
  engine.setCopyfits({ TEXTO1: { hash: textHash(text), tracking: { 1: -25 } } });
  const fitted = engine.buildStoryXmls({ TEXTO1: text })[t1.name];
  assert.equal(applyTrackingToXml(base, { 1: -25 }), fitted);
  assert.equal(trackingOf(fitted)[1], '-25');
  assert.notEqual(trackingOf(fitted)[0], '-25');
  assert.equal(engine.buildStoryXmls({ TEXTO1: text }, { withFit: false })[t1.name], base, 'withFit:false da el XML base (el que se envía a /copyfit)');

  // exportación IDML
  const exported = async (content: string) => {
    const blob = await engine.generateBlob(stories.map((x: any) => (x.id === t1.id ? { ...x, content, isModified: true } : x)));
    const z = await JSZip.loadAsync(Buffer.from(await blob.arrayBuffer()));
    return z.file(t1.name)!.async('string');
  };
  assert.equal(trackingOf(await exported(text))[1], '-25', 'el IDML exportado lleva el tracking elegido');
  const edited = await exported(text + ' y más texto');
  assert.ok(!edited.includes('Tracking="-25"'), 'con el texto cambiado el ajuste se descarta (nunca se aplica a otro texto)');
  assert.deepEqual(Object.keys(engine.getCopyfits()), ['TEXTO1']);
  engine.setCopyfits({});
  assert.ok(!(await exported(text)).includes('Tracking="-25"'));
  // escala horizontal y líneas juntas (escalón A completo): también van en el render y en el IDML exportado
  engine.setCopyfits({ TEXTO1: { hash: textHash(text), tracking: { 1: -25 }, scale: { 1: 98 }, keep: { 1: [false, 1, 1] } } });
  const full = await exported(text);
  assert.match(full, /HorizontalScale="98"/);
  assert.match(full, /KeepLinesTogether="false" KeepFirstLines="1" KeepLastLines="1"/);
  assert.equal(engine.buildStoryXmls({ TEXTO1: text })[t1.name], full.replace(/^[\s\S]*?(?=<\?xml|<idPkg)/, '') || full, 'mismo XML en el render y en la exportación');
  // con el texto cambiado el ajuste anterior se aplica como aproximación: la escala siempre; las líneas juntas (retoque por párrafo) no,
  // porque este ajuste antiguo no trae hash por párrafo; y sin tracking uniforme tampoco se inventa tracking
  const approx = await exported(text + ' más');
  assert.match(approx, /HorizontalScale="98"/, 'cambiar el texto mantiene la escala del ajuste anterior (≈ ajuste anterior)');
  assert.ok(!approx.includes('KeepLinesTogether="false"'), 'sin identidad por párrafo no se aplican las líneas juntas a texto nuevo');
  assert.equal(engine.buildStoryXmls({ TEXTO1: text + ' más' })[t1.name], approx.replace(/^[\s\S]*?(?=<\?xml|<idPkg)/, '') || approx, 'render y exportación igual con ajuste obsoleto');
  // ajuste con receta completa (uniforme + hash por párrafo): el uniforme llega a un párrafo nuevo; el retoque solo a los que no cambiaron
  const baseXml = engine.buildStoryXmls({ TEXTO1: text }, { withFit: false })[t1.name];
  engine.setCopyfits({ TEXTO1: { hash: textHash(text), tracking: { 0: -25, 1: -30, 2: -25 }, uniform: -10, ...fitParaMeta(baseXml, { base: { 0: -15, 1: -15, 2: -15 } }) } });
  const grown = engine.buildStoryXmls({ TEXTO1: `${text}\n${body} Y un párrafo más que se añade al final de la nota.` })[t1.name];
  assert.deepEqual(trackingOf(grown).slice(0, 4), ['-25', '-30', '-25', '-25'], 'los 3 párrafos iguales consumen sus retoques en orden (el 2.º, -30); el nuevo lleva solo el uniforme');
  engine.setCopyfits({});
  // los ajustes son de la plantilla: volver a cargar la misma los restaura (persistencia); otra plantilla no los ve
  engine.setCopyfits({ TEXTO1: { hash: textHash(text), tracking: { 1: -25 } } });
  await engine.loadFile(file);
  assert.deepEqual(Object.keys(engine.getCopyfits()), ['TEXTO1'], 'misma plantilla: se restauran');
  await engine.loadFile({ ...file, name: 'otra.idml' });
  assert.deepEqual(engine.getCopyfits(), {}, 'otra plantilla: sin ajustes');
  await engine.loadFile(file);
  engine.setCopyfits({});
  await engine.loadFile(file);
  assert.deepEqual(engine.getCopyfits(), {}, 'sin ajustes no queda nada guardado');
  console.log('copyfit OK');
};
main().catch(e => { console.error(e); process.exit(1); });

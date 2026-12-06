// Pruebas de "Cuadrar" en el frontend: el tracking elegido por el backend se escribe en el XML de la historia (render del editor y
// exportación IDML) y se descarta solo cuando el texto de la historia cambia.
// Ejecutar: npx tsx tests/copyfit.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import JSZip from 'jszip';
import { applyTrackingToXml, describeFit, fitMatches, paragraphSpans, textHash } from '../utils/copyfit.ts';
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
assert.equal(describeFit({ path: 'x', status: 'cut', applied: true, tracking: {}, message: 'Cuadrado: 0 huecos, tracking en 1 párrafo. Aún sobran ~9 líneas: hay que cortar.' }).ok, false);
assert.match(describeFit({ path: 'x', status: 'cut', applied: true, tracking: {}, message: 'Cuadrado: 0 huecos. Aún sobran ~9 líneas: hay que cortar.' }).text, /corta texto o usa Ajustar a la medida/);

// --- DraftStore: el ajuste se guarda junto al borrador y se descarta al cambiar el texto ---
{
  const store = new DraftStore({ TEXTO1: 'uno dos tres' });
  const seen: string[] = [];
  store.onFitsChange = f => seen.push(Object.keys(f).join(','));
  store.setFit('TEXTO1', { 1: -25 }, 'Cuadrado: 0 huecos, tracking en 1 párrafo');
  assert.deepEqual(store.getFit('TEXTO1')?.tracking, { 1: -25 });
  store.set('TEXTO1', 'uno dos tres\n\n'); // solo saltos finales: sigue valiendo
  assert.ok(store.getFit('TEXTO1'));
  store.set('TEXTO1', 'uno dos tres cuatro');
  assert.equal(store.getFit('TEXTO1'), null, 'el texto cambió: se descarta');
  assert.deepEqual(store.fitsSnapshot(), {});
  assert.deepEqual(seen, ['TEXTO1', ''], 'se avisa del alta y del descarte');
  store.setFit('TEXTO1', null); // sin ajuste: no avisa
  assert.equal(seen.length, 2);
  // el ajuste inicial solo se acepta si corresponde al texto actual
  const f = { hash: textHash('uno'), tracking: { 0: 5 } };
  assert.ok(new DraftStore({ A: 'uno' }, { A: f }).getFit('A'));
  assert.equal(new DraftStore({ A: 'otro' }, { A: f }).getFit('A'), null);
}

// --- motor: el tracking va en buildStoryXmls y en la exportación (generateBlob); cambiar el texto lo descarta ---
const main = async () => {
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
  // cargar otra plantilla borra los ajustes
  engine.setCopyfits({ TEXTO1: { hash: textHash(text), tracking: { 1: -25 } } });
  await engine.loadFile(file);
  assert.deepEqual(engine.getCopyfits(), {});
  console.log('copyfit OK');
};
main().catch(e => { console.error(e); process.exit(1); });

// Marcos de texto vacíos sin ceñido (utils/textWrap + IDMLEngine.generateBlob). Ejecutar: npx tsx tests/emptyWrap.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import JSZip from 'jszip';
import { isEmptyText, unwrapEmptyFrames } from '../utils/textWrap.ts';

// ---------- lógica pura ----------
{
  const tf = (id: string, story: string, mode: string) =>
    `<TextFrame Self="${id}" ParentStory="${story}"><Properties/><TextWrapPreference Inverse="false" TextWrapSide="BothSides" TextWrapMode="${mode}"><Properties/></TextWrapPreference></TextFrame>`;
  const rect = `<Rectangle Self="r1"><TextWrapPreference TextWrapMode="BoundingBoxTextWrap"/></Rectangle>`;
  const xml = `<Spread>${tf('a', 'u1', 'BoundingBoxTextWrap')}${tf('b', 'u2', 'BoundingBoxTextWrap')}${tf('c', 'u1', 'Contour')}${tf('d', 'u3', 'None')}${rect}</Spread>`;
  const out = unwrapEmptyFrames(xml, new Set(['u1']));
  const mode = (x: string, id: string) => new RegExp(`<TextFrame Self="${id}"[\\s\\S]*?TextWrapMode="(\\w+)"`).exec(x)![1];
  assert.equal(mode(out, 'a'), 'None', 'marco vacío: sin ceñido');
  assert.equal(mode(out, 'c'), 'None', 'cualquier modo (contorno...) pasa a None');
  assert.equal(mode(out, 'b'), 'BoundingBoxTextWrap', 'marco con texto: intacto');
  assert.equal(mode(out, 'd'), 'None');
  assert.ok(out.includes(rect), 'las fotos (Rectangle) no se tocan');
  assert.equal(unwrapEmptyFrames(xml, new Set()), xml, 'sin vacíos: el mismo XML');
  assert.equal(unwrapEmptyFrames(xml, new Set(['u1'])), out, 'idempotente');
  assert.ok(isEmptyText('') && isEmptyText(undefined) && isEmptyText(' \n  ') && !isEmptyText(' a '));
}

// ---------- exportación con el motor (4.idml: CREDITO, TITULO2, SOBRANTES... traen ceñido de cuadro) ----------
const dom = new JSDOM('<!doctype html><html></html>');
Object.assign(globalThis, { window: dom.window, document: dom.window.document, DOMParser: dom.window.DOMParser, XMLSerializer: dom.window.XMLSerializer, Element: dom.window.Element, Node: dom.window.Node });
(dom.window as any).JSZip = JSZip;

const main = async () => {
  const { IDMLEngine } = await import('../services/idmlEngine.ts');
  const buf = fs.readFileSync(new URL('../4.idml', import.meta.url));
  const file: any = { name: '4.idml', arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
  const engine = new IDMLEngine();
  const { stories } = await engine.loadFile(file);
  const byLabel = (l: string) => stories.find((s: any) => s.scriptLabel === l)!;

  const wrapOf = async (blobStories: any[]) => {
    const blob = await engine.generateBlob(blobStories);
    const zip = await JSZip.loadAsync(Buffer.from(await blob.arrayBuffer()));
    const out: Record<string, string> = {};
    for (const [name, f] of Object.entries(zip.files)) {
      if (!name.startsWith('Spreads/') || !name.endsWith('.xml')) continue;
      const x = await (f as any).async('string');
      for (const m of x.matchAll(/<TextFrame\b([^>]*)>([\s\S]*?)<\/TextFrame>/g)) {
        const ps = /ParentStory="([^"]*)"/.exec(m[1])![1];
        out[ps] = /<TextWrapPreference\b[^>]*TextWrapMode="(\w+)"/.exec(m[2])?.[1] ?? '';
      }
    }
    return out;
  };
  const sid = (l: string) => byLabel(l).id;
  // la plantilla trae ceñido en CREDITO y TEXTO1 (ver spread)
  const orig = await wrapOf(stories.map((s: any) => ({ ...s, isModified: false })));
  // todo vacío: CREDITO (vacío) pierde el ceñido
  assert.equal(orig[sid('CREDITO')], 'None', 'sin texto del redactor, CREDITO queda sin ceñido');
  assert.equal(orig[sid('TEXTO1')], 'None', 'TEXTO1 vacío también');
  // con texto: conservan el de la plantilla
  const filled = stories.map((s: any) => ({ ...s, isModified: s.scriptLabel === 'CREDITO' || s.scriptLabel === 'TEXTO1', content: s.scriptLabel === 'CREDITO' ? 'Ana Pérez' : s.scriptLabel === 'TEXTO1' ? 'Un texto de cuerpo.' : '' }));
  const w2 = await wrapOf(filled);
  assert.equal(w2[sid('CREDITO')], 'BoundingBoxTextWrap', 'con texto: ceñido intacto');
  assert.equal(w2[sid('TEXTO1')], 'BoundingBoxTextWrap');
  assert.equal(w2[sid('TITULO2')], 'None', 'otro marco vacío: sin ceñido');
  // volver a generar con el marco vacío otra vez no deja el ceñido del anterior (se parte siempre del spread original)
  const w3 = await wrapOf(stories.map((s: any) => ({ ...s, isModified: false })));
  assert.equal(w3[sid('CREDITO')], 'None');
  // fotos: ningún Rectangle cambia
  const blob = await engine.generateBlob(stories.map((s: any) => ({ ...s, isModified: false })));
  const zip = await JSZip.loadAsync(Buffer.from(await blob.arrayBuffer()));
  const z0 = await JSZip.loadAsync(buf);
  for (const name of Object.keys(z0.files).filter(n => n.startsWith('Spreads/'))) {
    const a: string = await z0.files[name].async('string'), b: string = await zip.files[name].async('string');
    // (el reenlazado automático de imágenes, ajeno a esto, reescribe LinkResourceURI)
    const rects = (x: string) => (x.match(/<Rectangle\b[\s\S]*?<\/Rectangle>/g) || []).join('').replace(/LinkResourceURI="[^"]*"/g, '');
    assert.equal(rects(b), rects(a), 'las fotos no cambian');
  }
  console.log('emptyWrap OK');
};
main().catch(e => { console.error(e); process.exit(1); });

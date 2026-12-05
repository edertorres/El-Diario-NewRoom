// Prueba de encaje proporcional. Ejecutar: npx tsx tests/imageFit.test.ts
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { JSDOM } from 'jsdom';
import JSZip from 'jszip';
import { computeFillProportionally, boundsOfAnchors, readImageInfo } from '../utils/imageFit.ts';

// --- puro ---
const frame = boundsOfAnchors([[-690.26, -520.93], [-690.26, -267.6], [-168.69, -267.6], [-168.69, -520.93]])!;
const fit = computeFillProportionally(frame, { width: 2000, height: 500, dpiX: 72, dpiY: 72 })!;
const [a, b, c, d, tx, ty] = fit.itemTransform;
assert.equal(a, d); assert.equal(b, 0); assert.equal(c, 0);           // escala uniforme
const gw = fit.graphicBounds.right, gh = fit.graphicBounds.bottom;
assert.ok(a * gw >= frame.right - frame.left - 1e-6 && a * gh >= frame.bottom - frame.top - 1e-6); // cubre
assert.ok(Math.abs(tx + a * gw / 2 - (frame.left + frame.right) / 2) < 1e-6);                    // centrada
assert.ok(Math.abs(ty + a * gh / 2 - (frame.top + frame.bottom) / 2) < 1e-6);
const tall = computeFillProportionally(frame, { width: 500, height: 2000, dpiX: 144, dpiY: 144 })!;
assert.equal(tall.itemTransform[0], tall.itemTransform[3]);
assert.equal(tall.graphicBounds.right, 250);                           // 500px a 144 dpi = 250pt
assert.equal(computeFillProportionally({ left: 0, top: 0, right: 0, bottom: 5 }, { width: 1, height: 1, dpiX: 72, dpiY: 72 }), null);

// cabeceras
const png = fs.existsSync(process.argv[2] ?? '') ? fs.readFileSync(process.argv[2]) : null;
if (png) { const i = readImageInfo(png)!; assert.ok(i.width > 0 && i.height > 0); console.log('png/jpg info', i); }
console.log('puro OK', fit);

// --- integración con el motor sobre 4.idml ---
const dom = new JSDOM('<!doctype html><html></html>');
(globalThis as any).window = Object.assign(dom.window, { JSZip });
for (const k of ['DOMParser','XMLSerializer','Element','Node']) (globalThis as any)[k] = (dom.window as any)[k];
const { idmlEngine } = await import('../services/idmlEngine.ts');
const buf = fs.readFileSync(new URL('../4.idml', import.meta.url));
const file = new File([buf], '4.idml');
const { spreads } = await idmlEngine.loadFile(file);
const tag = spreads.flatMap((s: any) => s.imageFrames).find((f: any) => f.scriptLabel)?.scriptLabel;
assert.ok(tag, '4.idml sin marcos de imagen etiquetados');
const imgBytes = fs.readFileSync(process.argv[2]);
const out = await idmlEngine.generatePreviewBlob([], [{ tag, file: new File([imgBytes], 'foto.png') }]);
const z = await JSZip.loadAsync(await out.blob.arrayBuffer());
let found = 0;
for (const name of Object.keys(z.files).filter(n => n.startsWith('Spreads/Spread'))) {
  const xml = await z.file(name)!.async('string');
  const m = xml.match(/<Image [^>]*ItemTransform="([^"]+)"[^>]*>[\s\S]*?<GraphicBounds ([^/]*)\/>[\s\S]*?<\/Image>/g) ?? [];
  for (const blk of m) if (blk.includes('Links/')) { /* sólo enlazadas */ }
  if (xml.includes('FittingOnEmptyFrame="FillProportionally"')) {
    found++;
    const t = xml.match(/Self="u1bc"[^>]*ItemTransform="([^"]+)"/)![1].split(' ').map(Number);
    assert.ok(Math.abs(t[0] - t[3]) < 1e-9);
    console.log('IDML Image u1bc ItemTransform', t, xml.match(/<GraphicBounds[^>]*>/g));
  }
}
assert.ok(found > 0);
fs.writeFileSync(process.argv[3] ?? '/tmp/preview-fit.idml', Buffer.from(await out.blob.arrayBuffer()));
console.log('motor OK');

// Pruebas de folio. Ejecutar: npx tsx tests/folio.test.ts
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import JSZip from 'jszip';
import {
  parseEditionDate, parsePageFolder, formatSpanishDate, applyFolioToStoryXml, applyFolio, readFolio, folioFromFolderPath,
} from '../utils/folio.ts';

// --- fechas en nombres de carpeta ---
const D = { y: 2026, m: 12, d: 5 };
for (const n of ['2026-12-05', '05-12-2026', '05/12/2026', '05.12.2026', '5 de diciembre de 2026', '05 diciembre 2026',
  'Edición 2026-12-05', 'Edicion_2026_12_05', '20261205', 'Viernes 5 de Diciembre de 2026', '5 de diciembre del 2026'.replace('del', 'de')]) {
  assert.deepEqual(parseEditionDate(n), D, n);
}
assert.equal(parseEditionDate('Edición especial'), null);
assert.equal(parseEditionDate('2026-13-45'), null);
assert.equal(formatSpanishDate(D), 'sábado 5 de diciembre de 2026');
assert.equal(formatSpanishDate({ y: 2025, m: 4, d: 6 }), 'domingo 6 de abril de 2025');

// --- carpetas de página ---
assert.deepEqual(parsePageFolder('03 Local'), { section: 'Local', pageNumber: 3 });
assert.deepEqual(parsePageFolder('Pag 3 - Deportes'), { section: 'Deportes', pageNumber: 3 });
assert.deepEqual(parsePageFolder('03_Noticias'), { section: 'Noticias', pageNumber: 3 });
assert.deepEqual(parsePageFolder('Página 12: Economía'), { section: 'Economía', pageNumber: 12 });
assert.deepEqual(parsePageFolder('Local'), { section: 'Local', pageNumber: null });
assert.deepEqual(parsePageFolder('Deportes 7'), { section: 'Deportes', pageNumber: 7 });
assert.deepEqual(parsePageFolder('07'), { section: null, pageNumber: 7 });
const f = folioFromFolderPath('Edición 2026-12-05 > Pag 3 - Deportes', { pageNumber: 9 });
assert.deepEqual([f.date, f.section, f.pageNumber, f.warnings.length], [D, 'Deportes', 3, 0]);
assert.equal(folioFromFolderPath('Sábado > Local', { pageNumber: 9 }).warnings.length, 1);
assert.equal(folioFromFolderPath('2026-12-05 > Local', { pageNumber: 9 }).pageNumber, 9);

// --- variantes de folio (base.designcraft) ---
const wrap = (style: string, parts: Array<[string, string?]>) =>
  `<Story><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/${style}">` +
  parts.map(([t, a]) => `<CharacterStyleRange AppliedCharacterStyle="x"${a ? ' ' + a : ''}><Content>${t}</Content></CharacterStyleRange>`).join('') +
  `</ParagraphStyleRange></Story>`;
const vals = { date: D, section: 'Deportes', pageNumber: 3 };
const left = wrap('FOLIO', [['6'], [' '], ['}', 'FillColor="g"'], [' '], ['folio']]);
const lo = applyFolioToStoryXml(left, vals)!;
assert.deepEqual([...lo.matchAll(/<Content>([^<]*)</g)].map(m => m[1]), ['3', ' ', '}', ' ', 'deportes']);
const right = wrap('FOLIO', [['FOLIO'], [' '], ['{'], [' '], ['9']]);
assert.deepEqual([...applyFolioToStoryXml(right, vals)!.matchAll(/<Content>([^<]*)</g)].map(m => m[1]), ['DEPORTES', ' ', '{', ' ', '3']);
const fl = wrap('FECHA', [['LUNES 8', 'FontStyle="Bold"'], [' DE ENERO DE 2026 |']]);
const flo = applyFolioToStoryXml(fl, vals)!;
assert.deepEqual([...flo.matchAll(/<Content>([^<]*)</g)].map(m => m[1]), ['SÁBADO 5', ' DE DICIEMBRE DE 2026 |']);
assert.ok(flo.includes('FontStyle="Bold"'));
const fr = wrap('FECHA', [['| LUNES 8', 'FontStyle="Bold"'], [' DE ENERO DE 2026']]);
assert.deepEqual([...applyFolioToStoryXml(fr, vals)!.matchAll(/<Content>([^<]*)</g)].map(m => m[1]), ['| SÁBADO 5', ' DE DICIEMBRE DE 2026']);
// sin valores o story ajena: no cambia
assert.equal(applyFolioToStoryXml(left, {}), null);
assert.equal(applyFolioToStoryXml(wrap('Body', [['3 } local']]), vals), null);
// sólo sección
assert.deepEqual([...applyFolioToStoryXml(left, { section: 'Local' })!.matchAll(/<Content>([^<]*)</g)].map(m => m[1]), ['6', ' ', '}', ' ', 'local']);
console.log('puro OK');

// --- sobre 4.idml ---
const buf = fs.readFileSync(new URL('../4.idml', import.meta.url));
const zip = await JSZip.loadAsync(buf);
const before = await readFolio(zip);
assert.equal(before.pageNumber, 3); assert.equal(before.section, 'local');
assert.deepEqual(before.date, { y: 2025, m: 4, d: 6 });
const orig: Record<string, string> = {};
for (const n of Object.keys(zip.files)) if (!zip.files[n].dir) orig[n] = await zip.file(n)!.async('string');
const changed = await applyFolio(zip, vals);
assert.equal(changed, 2);
const after = await readFolio(zip);
assert.deepEqual([after.pageNumber, after.section, after.date], [3, 'deportes', D]);
for (const n of Object.keys(orig)) {
  const now = await zip.file(n)!.async('string');
  if (now === orig[n]) continue;
  if (/Spreads\/Spread_u104/.test(n)) {   // sólo la geometría de los marcos (ver prueba de ancho abajo)
    const geo = (x: string) => x.replace(/(Anchor|LeftDirection|RightDirection|TextColumnFixedWidth)="[^"]*"/g, '$1=""');
    assert.equal(geo(now), geo(orig[n]), `estructura ${n}`);
    continue;
  }
  assert.ok(/Story_u2ec|Story_u305/.test(n), `cambió ${n}`);
  // sólo cambia el texto de <Content>
  const noContent = (s: string) => s.replace(/<Content>[^<]*<\/Content>/g, '<Content/>');
  assert.equal(noContent(now), noContent(orig[n]), `estructura ${n}`);
}
const s305 = await zip.file('Stories/Story_u305.xml')!.async('string');
assert.ok(s305.includes('<Content>sábado 5 de diciembre de 2026 </Content>'));
assert.ok(s305.includes('BaselineShift="-1"') && s305.includes('Klavika'));
assert.ok((await zip.file('Stories/Story_u2ec.xml')!.async('string')).includes('<Content>3 } deportes</Content>'));
const out = process.argv[2] ?? '/tmp/claude-1000/s/225051372996/scratchpad/folio-out.idml';
fs.writeFileSync(out, await zip.generateAsync({ type: 'nodebuffer', mimeType: 'application/vnd.adobe.indesign-idml-package' }));
console.log('4.idml OK ->', out);

// --- a través del motor (generateBlob / preview) ---
import { JSDOM } from 'jsdom';
const dom = new JSDOM('<!doctype html><html></html>');
(globalThis as any).window = Object.assign(dom.window, { JSZip });
for (const k of ['DOMParser', 'XMLSerializer', 'Element', 'Node']) (globalThis as any)[k] = (dom.window as any)[k];
const { idmlEngine } = await import('../services/idmlEngine.ts');
await idmlEngine.loadFile(new File([buf], '4.idml'));
const tf = await idmlEngine.getTemplateFolio();
assert.equal(tf?.pageNumber, 3);
idmlEngine.setFolio(vals);
const pv = await idmlEngine.generatePreviewBlob([], []);
const pz = await JSZip.loadAsync(await pv.blob.arrayBuffer());
assert.ok((await pz.file('Stories/Story_u305.xml')!.async('string')).includes('sábado 5 de diciembre de 2026 '));
idmlEngine.setFolio(null);   // sin folio: la plantilla queda intacta (el motor no mutó su zip)
const pz2 = await JSZip.loadAsync(await (await idmlEngine.generateBlob([])).arrayBuffer());
assert.ok((await pz2.file('Stories/Story_u305.xml')!.async('string')).includes('domingo 6 de abril de 2025 '));
console.log('motor OK');

// --- ancho del marco: fecha/sección largas no deben desbordar (verificado con designcraft-cli) ---
import { spawnSync } from 'node:child_process';
const DC_BIN = process.env.DC_BIN ?? '/home/eder/.local/bin/designcraft-cli';
if (fs.existsSync(DC_BIN)) {
  const longVals = { date: { y: 2026, m: 9, d: 30 }, section: 'ENTRETENIMIENTO', pageNumber: 3 };
  const conv = process.argv[3] ?? '/tmp/claude-1000/s/225051372996/scratchpad/baseconv.idml';
  const py = spawnSync('python3', ['-c', 'import sys,designcraft_engine as e; e.convert_designcraft_to_idml(sys.argv[1], sys.argv[2])',
    'tests/fixtures/base.designcraft', conv], { cwd: new URL('../preview-service', import.meta.url), encoding: 'utf8', env: { ...process.env, DC_BIN } });
  assert.equal(py.status, 0, py.stderr);
  const frameBounds = (j: any) => { const r: Record<string, number[]> = {}; const w = (its: any[]) => its.forEach(i => { if (i.story != null) r[i.story] = i.bounds; w(i.children ?? []); }); j.spreads.forEach((s: any) => w(s.items)); return r; };
  const inspect = (f: string) => JSON.parse(spawnSync(DC_BIN, ['run', '--in', f, '--cmd', 'document.inspect'], { encoding: 'utf8', maxBuffer: 1 << 28 }).stdout);
  for (const [label, src] of [['4.idml', new URL('../4.idml', import.meta.url).pathname], ['base.designcraft', conv]] as const) {
    const z = await JSZip.loadAsync(fs.readFileSync(src));
    const file = `/tmp/claude-1000/s/225051372996/scratchpad/long-${label.replace(/\W/g, '_')}.idml`;
    fs.writeFileSync(file, await (async () => { await applyFolio(z, longVals); return z.generateAsync({ type: 'nodebuffer' }); })());
    const base = inspect(src), j = inspect(file);
    const bBounds = frameBounds(base), nBounds = frameBounds(j);
    const folioStories = j.stories.filter((s: any) => /septiembre|ENTRETENIMIENTO/i.test(s.preview));
    assert.ok(folioStories.length >= 2, `${label}: stories de folio no encontradas`);
    for (const s of folioStories) {
      assert.equal(s.overset, false, `${label}: story ${s.id} desborda: ${s.preview}`);
      assert.equal(s.lines, 1, `${label}: story ${s.id} en ${s.lines} líneas`);
      // nunca encoge; el borde alineado queda fijo (uno de los dos lados no se mueve)
      const [ob, nb] = [bBounds[s.id], nBounds[s.id]];
      assert.ok(nb[2] - nb[0] >= ob[2] - ob[0] - 1e-6, `${label}: el marco encogió`);
      assert.ok(Math.abs(nb[0] - ob[0]) < 1e-3 || Math.abs(nb[2] - ob[2]) < 1e-3, `${label}: no hay borde fijo`);
    }
    console.log(label, 'ancho OK ->', file);
  }
} else console.log('designcraft-cli no disponible: se omite la prueba de ancho');

// Pruebas del editor sobre la previsualización. Ejecutar: npx tsx tests/pageEditor.test.ts
import assert from 'node:assert/strict';
import {
  countText, classifyCount, sanitizePlainText, isEditableLabel, textsForFrames, textsDiffer,
  applyStoryEdit, upsertBatchBlock, RefreshCoordinator, isEstimated,
  editableText, isLeyendaLabel, insertCredit, gapLabel, breakLabel, breakTitle, mergeGaps, withRenderOverset,
  effectivePpi, classifyPpi, imageForLabel, imagesSignature, isImageRendered, assignImage, unassignImage, PPI_GOOD, PPI_WARN,
} from '../utils/pageEditor.ts';
import {
  buildReadingOrder, indexOfItem, stepItem, pairPhotoCaptions, parseCaptionLabel, parsePhotoLabel, targetChars, planAdjust,
  buildAdjustPrompt, cleanAiText, validateProposal,
  DraftStore, Debouncer, DebouncedSync, mergePageImages, pickScale, pageNeedsRender, REFRESH_DEBOUNCE_MS, SYNC_DEBOUNCE_MS,
  boxesAt, photoBoxAt, cycleSelect, boxKey, describeItem, boxArea, type PageBox,
} from '../utils/pageEditor.ts';
import { parseBatchText } from '../utils/tagUtils.ts';
import { textHash } from '../utils/copyfit.ts';

// --- contadores ---
assert.deepEqual(countText('  hola  mundo \n'), { chars: 11, words: 2 });
assert.deepEqual(countText(''), { chars: 0, words: 0 });
// criterio único con el backend: caracteres Unicode (no UTF-16 ni bytes); NFD y NFC cuentan igual
assert.deepEqual(countText('Canción, niñez y corazón'), { chars: 24, words: 4 });
assert.equal(countText('Canción'.normalize('NFD')).chars, 7);
assert.equal(countText('Hola 😀 mundo').chars, 12); // el emoji cuenta 1 (String.length daría 13)
assert.deepEqual(countText('uno\ndos\n\ntres'), { chars: 13, words: 3 }); // los saltos de línea cuentan 1
assert.deepEqual(countText('a\u00a0b\u2028c'), { chars: 5, words: 3 }); // NBSP y separador de línea separan palabras
assert.equal(classifyCount('x'.repeat(50), 100, 20).state, 'short');
assert.equal(classifyCount('x'.repeat(95), 100, 20).state, 'fit');
assert.equal(classifyCount('x'.repeat(100), 100, 20).state, 'fit');
const over = classifyCount('x'.repeat(130), 100, 20);
assert.equal(over.state, 'over'); assert.equal(over.overChars, 30); assert.equal(over.fillPct, 130);
assert.equal(classifyCount('abc', null, null).state, 'unknown');
assert.equal(classifyCount('', 100, 10).state, 'empty'); // marco sin texto: estado Vacío (gris)
assert.equal(classifyCount('  \n ', null, null).state, 'empty');
assert.equal(classifyCount('', 100, 10).fillPct, 0);

// palabras: si sobran palabras, 'over' aunque los caracteres quepan (caso ANTETITULO 14/12 pal)
const wordsOver = classifyCount('a '.repeat(14).trim(), 122, 12);
assert.equal(wordsOver.state, 'over'); assert.equal(wordsOver.overChars, 0); assert.equal(wordsOver.overWords, 2);
assert.equal(classifyCount('a '.repeat(12).trim(), 122, 12).state, 'short'); // 12/12 palabras no sobra
assert.equal(classifyCount('x'.repeat(130), 100, null).overWords, 0);
// estimado: solo marca, no cambia el estado
assert.equal(classifyCount('abc', 100, 10).estimated, false);
assert.equal(classifyCount('abc', 100, 10, 0.9, true).estimated, true);
assert.ok(!isEstimated(' hola ', 'hola')); assert.ok(isEstimated('hola!', 'hola')); assert.ok(isEstimated('x', undefined)); assert.ok(!isEstimated('', undefined));

// --- texto plano ---
assert.equal(sanitizePlainText('a\r\nb\rc\u2029d\te\u0000'), 'a\nb\nc\nd e');
// el salto de línea forzado (U+2028) se conserva: va dentro del párrafo (CREDITO PERIODISTA: nombre ↵ medio)
assert.equal(sanitizePlainText('Ana\u2028Diario'), 'Ana\u2028Diario');
assert.equal(countText('Ana\u2028Diario').chars, 10); // cuenta 1, como len() del backend
assert.equal(countText('Ana\u2028Diario').words, 2);
assert.equal(countText('\u2028 Ana\u2028').chars, 3); // en los extremos se recorta como un espacio (trim / str.strip)
assert.equal(editableText('Ana\u2028Diario'), 'Ana\u2028Diario');
assert.equal(editableText('a @@ b\u2028c', true), 'a' + 'b\u2028c');
assert.ok(isEditableLabel('TEXTO1')); assert.ok(!isEditableLabel('sobrantes')); assert.ok(!isEditableLabel(' '));

// --- historias ---
const mk = (label: string | undefined, content: string) => ({ id: label ?? 'x', name: 'n', content, originalXml: '', scriptLabel: label });
const stories = [mk('TEXTO1', 'uno'), mk('Titulo 2', 'dos'), mk('SOBRANTES', 's'), mk(undefined, 'libre')];
const frames = [{ label: 'texto1' }, { label: 'TITULO2' }, { label: 'SOBRANTES' }, { label: 'NOEXISTE' }];
assert.deepEqual(textsForFrames(frames, stories as any), { texto1: 'uno', TITULO2: 'dos', NOEXISTE: '' });
assert.ok(!textsDiffer({ A: '1' }, { a: '1' }));
assert.ok(textsDiffer({ A: '1' }, { A: '2' }));
assert.ok(textsDiffer({ A: '1' }, { A: '1', B: '' }));

const upd = applyStoryEdit(stories as any, 'titulo 2', 'nuevo');
assert.equal(upd[1].content, 'nuevo'); assert.equal(upd[1].isModified, true);
assert.equal(upd[0], stories[0]);                                   // el resto no se toca
assert.equal(applyStoryEdit(upd, 'TITULO2', 'nuevo'), upd);          // sin cambios: misma referencia
assert.equal(applyStoryEdit(stories as any, 'SOBRANTES', 'x'), stories); // SOBRANTES no se edita

// --- texto de inyección por lote ---
const batch = '##TEXTO1\nuno\n\n##TITULO2\ndos\n';
const b1 = upsertBatchBlock(batch, 'TITULO2', 'otro\nparrafo');
assert.deepEqual(parseBatchText(b1), { TEXTO1: 'uno', TITULO2: 'otro\nparrafo' });
const b2 = upsertBatchBlock(batch, 'texto1', '');
assert.deepEqual(parseBatchText(b2), { TEXTO1: '', TITULO2: 'dos' });
const b3 = upsertBatchBlock(batch, 'NUEVA', 'x');
assert.deepEqual(parseBatchText(b3), { TEXTO1: 'uno', TITULO2: 'dos', NUEVA: 'x' });
assert.deepEqual(parseBatchText(upsertBatchBlock('', 'A', 'hola')), { A: 'hola' });
assert.deepEqual(Object.keys(parseBatchText(upsertBatchBlock(batch, 'TEXTO1', 'a\n##B\nc'))), ['TEXTO1', 'TITULO2']); // no crea etiquetas falsas

// --- concurrencia ---
const rc = new RefreshCoordinator();
const r1 = rc.begin(); const r2 = rc.begin();
assert.ok(r1.signal.aborted); assert.ok(!r2.signal.aborted);
assert.ok(!rc.isCurrent(r1.id)); assert.ok(rc.isCurrent(r2.id));
rc.cancel(); assert.ok(r2.signal.aborted); assert.ok(!rc.isCurrent(r2.id));

// --- fotos: ppp efectivos con relleno proporcional ---
// marco 360x180 pt (5x2.5 in); imagen 1000x1000 px: cubre por ancho -> 1000px/5in = 200 ppp
assert.equal(effectivePpi(1000, 1000, 360, 180), 200);
// imagen apaisada 3000x1000 en marco 360x180: ancho 600 ppp, alto 1000px/2.5in = 400 -> limita el alto
assert.equal(effectivePpi(3000, 1000, 360, 180), 400);
// imagen vertical 500x2000 en el mismo marco: limita el ancho = 100 ppp
assert.equal(effectivePpi(500, 2000, 360, 180), 100);
assert.equal(effectivePpi(0, 10, 10, 10), null); assert.equal(effectivePpi(10, 10, 0, 10), null);
assert.equal(PPI_GOOD, 200); assert.equal(PPI_WARN, 150);
assert.equal(classifyPpi(200), 'good'); assert.equal(classifyPpi(199.9), 'warn');
assert.equal(classifyPpi(150), 'warn'); assert.equal(classifyPpi(149.9), 'low');
assert.equal(classifyPpi(120, 100, 50), 'good'); // umbrales configurables

// --- fotos: asignación por etiqueta ---
const img = (name: string, file = 'a.jpg', size = 1) => ({ customName: name, file: { name: file, size }, id: name + file });
const list = [img('FOTO1'), img('FOTO3')];
assert.equal(imageForLabel(list, 'foto 1')?.customName, 'FOTO1');
assert.equal(imageForLabel(list, 'FOTO2'), undefined);
const a1 = assignImage(list, img('FOTO2', 'b.jpg'));
assert.deepEqual(a1.next.map(i => i.customName), ['FOTO1', 'FOTO3', 'FOTO2']); assert.equal(a1.replaced, undefined);
const a2 = assignImage(list, img('foto1', 'c.jpg'));
assert.equal(a2.next.length, 2); assert.equal(a2.next[0].file.name, 'c.jpg'); assert.equal(a2.replaced, list[0]); // sustituye en su posición
const u1 = unassignImage(list, 'FOTO 3');
assert.deepEqual(u1.next.map(i => i.customName), ['FOTO1']); assert.equal(u1.removed, list[1]);
assert.equal(unassignImage(list, 'FOTO9').next, list);
const sig = imagesSignature(list);
assert.ok(isImageRendered(sig, list[0])); assert.ok(!isImageRendered(sig, img('FOTO1', 'otra.jpg')));
assert.notEqual(imagesSignature(a2.next), sig); assert.equal(imagesSignature([]), '');
assert.equal(imagesSignature([list[1], list[0]]), sig); // independiente del orden

{
// --- panel: orden de lectura ---
const fr = (label: string, page: number | null, b: [number, number, number, number] | null) =>
  ({ label, page, bounds: b, rects: b ? [{ frameId: 1, page, bounds: b }] : [] } as any);
const frames = [
  fr('TEXTO1', 1, [50, 300, 250, 500]), fr('TITULO1', 0, [50, 40, 400, 80]), fr('SOBRANTES', 0, [0, 0, 5, 5]),
  fr('LEYENDA1', 0, [50, 330, 250, 360]), fr('TEXTO2', 0, [50, 420, 250, 600]), fr('SINPOS', null, null), fr('', 0, [1, 1, 2, 2]),
];
const photos = [{ label: 'FOTO1', page: 0, bounds: [50, 100, 250, 320] as [number, number, number, number] }, { label: 'FOTO2', page: 1, bounds: [50, 40, 250, 200] as [number, number, number, number] }];
const order = buildReadingOrder(frames, photos);
assert.deepEqual(order.map(i => `${i.kind}:${i.label}`), ['text:TITULO1', 'photo:FOTO1', 'text:LEYENDA1', 'text:TEXTO2', 'photo:FOTO2', 'text:TEXTO1', 'text:SINPOS']);
assert.equal(indexOfItem(order, 'photo', 'foto 1'), 1);
assert.equal(indexOfItem(order, 'text', 'FOTO1'), -1);
assert.equal(stepItem(order, 0, -1), null);
assert.equal(stepItem(order, 0, 1)?.label, 'FOTO1');
assert.equal(stepItem(order, order.length - 1, 1), null);
assert.equal(buildReadingOrder([frames[0], frames[0]], []).length, 1); // sin duplicados

// --- panel: emparejamiento foto-leyenda ---
assert.deepEqual(parseCaptionLabel('LEYENDA 2'), { role: 'leyenda', num: '2' });
assert.deepEqual(parseCaptionLabel('credito'), { role: 'credito', num: '' });
assert.equal(parseCaptionLabel('TEXTO1'), null);
assert.equal(parsePhotoLabel('FOTO3'), '3'); assert.equal(parsePhotoLabel('TITULO'), null);
const pf = [photos[0], { label: 'FOTO2', page: 0, bounds: [300, 100, 500, 320] as [number, number, number, number] }];
const tx = [fr('LEYENDA1', 0, [50, 500, 250, 530]), fr('LEYENDA2', 0, [300, 330, 500, 360]), fr('CREDITO1', 3, [0, 0, 10, 10])];
// por número, aunque esté lejos o en otra página
assert.deepEqual(pairPhotoCaptions(pf[0], tx, pf).map(c => [c.label, c.role, c.reason]), [['LEYENDA1', 'leyenda', 'number'], ['CREDITO1', 'credito', 'number']]);
assert.deepEqual(pairPhotoCaptions(pf[1], tx, pf).map(c => c.label), ['LEYENDA2']);
// por cercanía: etiqueta sin número, debajo de la foto
const near = [fr('LEYENDA', 0, [50, 330, 250, 360])];
assert.deepEqual(pairPhotoCaptions(photos[0], near, [photos[0]]).map(c => [c.label, c.reason]), [['LEYENDA', 'proximity']]);
// lejos / otra página / con otro número: sin pareja
assert.deepEqual(pairPhotoCaptions(photos[0], [fr('LEYENDA', 0, [50, 700, 250, 730])], [photos[0]]), []);
assert.deepEqual(pairPhotoCaptions(photos[0], [fr('LEYENDA', 1, [50, 330, 250, 360])], [photos[0]]), []);
assert.deepEqual(pairPhotoCaptions({ ...photos[0], label: 'FOTO' }, [fr('LEYENDA7', 0, [50, 330, 250, 360])], [photos[0]]), []);
// dos fotos, una leyenda sin número bajo la segunda: no es de la primera
const twoP = [{ label: 'FOTO', page: 0, bounds: [50, 100, 250, 300] as [number, number, number, number] }, { label: 'IMAGEN', page: 0, bounds: [50, 310, 250, 500] as [number, number, number, number] }];
const cap = [fr('LEYENDA', 0, [50, 505, 250, 530])];
assert.deepEqual(pairPhotoCaptions(twoP[0], cap, twoP), []);
assert.deepEqual(pairPhotoCaptions(twoP[1], cap, twoP).map(c => c.label), ['LEYENDA']);
// dos candidatos igual de cerca: ambiguo
assert.deepEqual(pairPhotoCaptions(photos[0], [fr('LEYENDA', 0, [50, 330, 250, 360]), fr('CREDITO', 0, [50, 362, 250, 380])], [photos[0]]).map(c => c.label), ['LEYENDA', 'CREDITO']); // roles distintos no chocan
assert.equal(pairPhotoCaptions(photos[0], [fr('LEYENDA', 0, [50, 330, 250, 360]), fr('PIE', 0, [50, 330, 250, 360])], [photos[0]]).length, 0); // dos leyendas empatadas: ambiguo
assert.deepEqual(pairPhotoCaptions(photos[0], [fr('CREDITO', 0, [50, 330, 150, 345]), fr('CREDITOS', 0, [150, 330, 250, 345])], [photos[0]]).length, 0);

// --- panel: objetivo de caracteres ---
assert.equal(targetChars(200), 190); assert.equal(targetChars(10), 9); assert.equal(targetChars(1), 1);
assert.equal(targetChars(100, 1.5), 100); // nunca supera la capacidad
assert.equal(targetChars(null), null); assert.equal(targetChars(0), null);
const long = 'palabra '.repeat(40).trim(); // 319 car
assert.equal(planAdjust(long, 200, 30).action, 'shorten');
assert.equal(planAdjust(long, 200, 30).target, 190);
assert.equal(planAdjust('x '.repeat(95).trim(), 200, 100).action, 'ok'); // 189 car: cabe
assert.equal(planAdjust('uno dos tres cuatro cinco seis siete ocho nueve diez once doce', 150, 25).action, 'lengthen');
assert.equal(planAdjust('Texto breve', 500, 90).action, 'too-short');
assert.equal(planAdjust('uno dos tres cuatro cinco seis siete ocho nueve diez', 1000, 150).action, 'too-short'); // pediría x10
assert.equal(planAdjust(long, null, null).action, 'unknown');

// --- panel: prompt ---
const pr = buildAdjustPrompt({ text: long, label: 'TEXTO1', action: 'shorten', target: 190, capacityChars: 200, capacityWords: 30, tone: 'Formal', glossary: 'Usar "vivienda"' });
for (const frag of ['TEXTO1', '190 caracteres', 'NUNCA superes 200 caracteres ni 30 palabras', 'Formal', 'Usar "vivienda"', 'español', 'texto plano', 'saltos de párrafo', long]) assert.ok(pr.includes(frag), frag);
assert.ok(/Acorta/.test(pr) && !/Alarga/.test(pr));
const pl = buildAdjustPrompt({ text: 'abc', label: 'X', action: 'lengthen', target: 90, capacityChars: 100 });
assert.ok(/Alarga/.test(pl) && /NO inventes/.test(pl) && !/palabras\./.test(pl.split('NUNCA')[1].split('\n')[0]));
assert.ok(pl.includes('Ninguna') && pl.includes('Profesional'));

// --- panel: limpieza y validación de la propuesta ---
assert.equal(cleanAiText('```\nHola mundo\n```'), 'Hola mundo');
assert.equal(cleanAiText('"Hola mundo"'), 'Hola mundo');
assert.equal(cleanAiText('«Hola»'), 'Hola');
assert.equal(cleanAiText('Texto: Hola'), 'Hola');
assert.equal(cleanAiText('Dijo "hola" y "adiós"'), 'Dijo "hola" y "adiós"');
assert.equal(cleanAiText('a\r\nb'), 'a\nb');
const orig = 'x'.repeat(130);
const v1 = validateProposal('y'.repeat(95), orig, 100, 20);
assert.ok(v1.ok); assert.equal(v1.status.state, 'fit'); assert.deepEqual(v1.issues, []);
const v2 = validateProposal('y'.repeat(120), orig, 100, 20);
assert.ok(!v2.ok); assert.ok(v2.issues[0].includes('sobran 20'));
const v3 = validateProposal('y'.repeat(40), orig, 100, 20);
assert.ok(v3.ok); assert.equal(v3.status.state, 'short'); assert.ok(v3.issues[0].includes('corto'));
assert.ok(!validateProposal('', orig, 100, 20).ok);
assert.ok(!validateProposal(orig, orig, 200, 20).ok);
assert.ok(validateProposal('a\n\nb'.padEnd(95, 'z'), 'solo un párrafo', 100, 20).issues.some(i => i.includes('párrafos')));
assert.equal(validateProposal('z'.repeat(95), orig, 100, 20).status.estimated, true);

}

// --- selección por punto / ciclo ---
const title: PageBox = { kind: 'text', label: 'TITULO1', bounds: [10, 10, 110, 40] };      // 3000
const body: PageBox = { kind: 'text', label: 'TEXTO1', bounds: [0, 0, 200, 300] };         // 60000
const photoB: PageBox = { kind: 'photo', label: 'FOTO1', bounds: [0, 0, 200, 150] };       // 30000
const small: PageBox = { kind: 'text', label: 'LEYENDA1', bounds: [150, 120, 190, 140] };  // 800
const boxes = [body, photoB, title, small];
assert.deepEqual(boxesAt(boxes, 50, 20).map(boxKey), ['text:TITULO1', 'photo:FOTO1', 'text:TEXTO1']); // menor área primero
assert.deepEqual(boxesAt(boxes, 160, 130).map(b => b.label), ['LEYENDA1', 'FOTO1', 'TEXTO1']);
assert.deepEqual(boxesAt(boxes, 100, 250).map(b => b.label), ['TEXTO1']);
assert.deepEqual(boxesAt(boxes, 500, 500), []);
assert.equal(boxesAt(boxes, 200, 150).length, 2); // el borde cuenta como dentro
assert.equal(boxesAt([body, { ...body }], 5, 5).length, 1); // sin claves repetidas
assert.equal(boxArea(title), 3000);
// a igual área, orden de entrada
assert.deepEqual(boxesAt([{ ...title, label: 'B' }, { ...title, label: 'A' }], 20, 20).map(b => b.label), ['B', 'A']);
// foto bajo el cursor aunque haya texto más pequeño encima
assert.equal(photoBoxAt(boxes, 50, 20)?.label, 'FOTO1');
assert.equal(photoBoxAt(boxes, 100, 250), null);
const photoSmall: PageBox = { kind: 'photo', label: 'FOTO2', bounds: [20, 15, 60, 35] };
assert.equal(photoBoxAt([...boxes, photoSmall], 30, 20)?.label, 'FOTO2'); // la de menor área entre las de foto

// ciclo: clics repetidos en el mismo punto recorren los marcos de abajo y vuelven al primero
const c1 = boxesAt(boxes, 50, 20);
let pick = cycleSelect(c1, null, 300, 400);
assert.equal(pick?.label, 'TITULO1');
let last = { x: 300, y: 400, key: boxKey(pick!) };
pick = cycleSelect(c1, last, 302, 401); assert.equal(pick?.label, 'FOTO1');
last = { x: 302, y: 401, key: boxKey(pick!) };
pick = cycleSelect(c1, last, 302, 401); assert.equal(pick?.label, 'TEXTO1');
last = { x: 302, y: 401, key: boxKey(pick!) };
pick = cycleSelect(c1, last, 302, 401); assert.equal(pick?.label, 'TITULO1'); // vuelta
// otro punto (fuera de tolerancia) reinicia; clave que ya no está también
assert.equal(cycleSelect(c1, { x: 0, y: 0, key: 'photo:FOTO1' }, 50, 50)?.label, 'TITULO1');
assert.equal(cycleSelect(c1, { x: 10, y: 10, key: 'text:NADA' }, 10, 10)?.label, 'TITULO1');
assert.equal(cycleSelect([], null, 1, 1), null);
assert.equal(cycleSelect([title], { x: 1, y: 1, key: 'text:TITULO1' }, 1, 1)?.label, 'TITULO1'); // un solo candidato

assert.equal(describeItem({ kind: 'photo', label: 'FOTO1', page: 1, x: 0, y: 0 }, 2), 'FOTO1 · foto · pág. 2');
assert.equal(describeItem({ kind: 'text', label: 'TEXTO1', page: null, x: 0, y: 0 }, null), 'TEXTO1 · texto');


// --- rendimiento: borradores fuera de React, propagación con debounce y refresco por página ---
assert.equal(REFRESH_DEBOUNCE_MS, 800);
assert.ok(SYNC_DEBOUNCE_MS >= 200 && SYNC_DEBOUNCE_MS <= 500);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

{
  // DraftStore: avisa solo a los suscriptores de la clave que cambia
  const st = new DraftStore({ A: 'uno' });
  let a = 0, b = 0, all = 0;
  const ua = st.subscribe('A', () => a++); st.subscribe('B', () => b++); st.subscribeAll(() => all++);
  assert.equal(st.get('A'), 'uno'); assert.equal(st.get('NOPE'), '');
  assert.equal(st.set('A', 'dos'), true); assert.equal(st.set('A', 'dos'), false); // sin cambio no avisa
  assert.deepEqual([a, b, all], [1, 0, 1]);
  assert.equal(st.seedMissing({ A: 'pisa?', B: 'nuevo' }), 1); // no pisa lo escrito
  assert.equal(st.get('A'), 'dos'); assert.equal(st.get('B'), 'nuevo');
  ua(); st.set('A', 'tres'); assert.equal(a, 1); // baja de la suscripción
  assert.deepEqual(st.snapshot(), { A: 'tres', B: 'nuevo' });
  const v = st.version; st.set('B', 'x'); assert.ok(st.version > v);
}

{
  // Debouncer: solo se ejecuta tras la pausa; flush lo adelanta; cancel lo descarta
  let n = 0;
  const d = new Debouncer(() => n++, 30);
  d.trigger(); d.trigger(); d.trigger();
  assert.equal(n, 0); assert.equal(d.pending, true);
  await sleep(60); assert.equal(n, 1); assert.equal(d.pending, false);
  d.trigger(); assert.equal(d.flush(), true); assert.equal(n, 2); assert.equal(d.flush(), false); // ya ejecutado
  await sleep(50); assert.equal(n, 2);
  d.trigger(); d.cancel(); await sleep(50); assert.equal(n, 2);
}

{
  // DebouncedSync: agrupa por etiqueta (último texto), debounce y flush sin perder nada
  const calls: Array<Record<string, string>> = [];
  const sy = new DebouncedSync(u => calls.push(u), 30);
  sy.schedule('TEXTO 1', 'a'); sy.schedule('TEXTO1', 'ab'); sy.schedule('TITULO1', 'x');
  assert.equal(calls.length, 0); assert.equal(sy.pending, true);
  await sleep(60);
  assert.equal(calls.length, 1); assert.equal(Object.keys(calls[0]).length, 2); // TEXTO 1 y TEXTO1 son la misma etiqueta
  assert.equal(Object.values(calls[0]).includes('ab'), true); assert.equal(sy.pending, false);
  // flush: entrega ya lo escrito hace un instante (cambio de marco, cierre, exportar) y el temporizador no vuelve a entregarlo
  sy.schedule('TEXTO1', 'último'); assert.equal(sy.flush(), true);
  assert.deepEqual(calls[1], { TEXTO1: 'último' });
  await sleep(60); assert.equal(calls.length, 2);
  assert.equal(sy.flush(), false); // nada pendiente
  // escribir durante una entrega no pierde nada
  sy.schedule('A', '1'); sy.flush(); sy.schedule('A', '2'); sy.flush();
  assert.deepEqual(calls.slice(2), [{ A: '1' }, { A: '2' }]);
  // cancel descarta
  sy.schedule('A', '3'); sy.cancel(); await sleep(50); assert.equal(calls.length, 4);
}

{
  // Imágenes por página: solo la visible se renderiza; las demás quedan desactualizadas hasta navegar a ellas
  const pg = (index: number, png: string, pngClean: string, rendered = true, scale = 1.5): any => ({ index, width: 800, height: 1100, pxWidth: 1200, pxHeight: 1650, png, pngClean, rendered, scale });
  let imgs = mergePageImages({}, [pg(0, 'j0/p1.png', 'j0/p1-clean.png', true, 2), pg(1, 'j0/p2.png', 'j0/p2-clean.png', true, 2)], 0);
  assert.deepEqual(imgs[0], { png: 'j0/p1.png', clean: 'j0/p1-clean.png', ver: 0, scale: 2 });
  // el usuario edita: el refresco renderiza solo la pág. 1 (sin marcas); la 2 hereda su imagen anterior (desactualizada)
  imgs = mergePageImages(imgs, [pg(0, '', 'j1/p1-clean.webp'), pg(1, 'j1/p2.png', 'j1/p2-clean.png', false)], 1);
  assert.equal(imgs[0].ver, 1); assert.equal(imgs[0].png, ''); assert.equal(imgs[0].clean, 'j1/p1-clean.webp');
  assert.equal(imgs[1].ver, 0); assert.equal(imgs[1].clean, 'j1/p2-clean.png'); // sigue siendo la versión 0
  assert.equal(pageNeedsRender(imgs[0], 1, false, 1.5), false);
  assert.equal(pageNeedsRender(imgs[1], 1, false, 1.5), true); // al navegar a la 2 se pide su render
  assert.equal(pageNeedsRender(undefined, 0, false, 1.5), true);
  // Marcas: sin capa marcada hay que pedirla; con ella no
  assert.equal(pageNeedsRender(imgs[0], 1, true, 1.5), true);
  imgs = mergePageImages(imgs, [pg(0, 'j2/p1.webp', 'j2/p1-clean.webp')], 1);
  assert.equal(imgs[0].png, 'j2/p1.webp'); assert.equal(pageNeedsRender(imgs[0], 1, true, 1.5), false);
  // páginas no renderizadas y sin imagen previa: no se inventan
  assert.equal(mergePageImages({}, [pg(3, '', '', false)], 0)[3], undefined);
  // escala: se vuelve a renderizar solo si la resolución se quedó claramente corta (zoom)
  assert.equal(pageNeedsRender({ png: '', clean: 'c', ver: 1, scale: 1 }, 1, false, 2), true);
  assert.equal(pageNeedsRender({ png: '', clean: 'c', ver: 1, scale: 1.5 }, 1, false, 2), false);
}

// escala acorde al ancho mostrado: px físicos / pt de página, entre 1 y 2, en pasos de 0,25
assert.equal(pickScale(808, 1, 808), 1);
assert.equal(pickScale(500, 1, 808), 1); // nunca menos de 1
assert.equal(pickScale(1000, 1, 808), 1.25);
assert.equal(pickScale(1000, 2, 808), 2); // pantalla retina
assert.equal(pickScale(3000, 1, 808), 2); // tope 2
assert.equal(pickScale(0, 1, 808), 1.5); // sin medir: valor intermedio

// --- sintaxis de marcado: no ocupa espacio en el marco ---
assert.equal(editableText('Hola **Un título** fin'), 'Hola Un título fin');
assert.equal(editableText('a\n**Inter**\nb'), 'a\nInter\nb');
assert.equal(editableText('texto @@ Foto: X'), 'texto @@ Foto: X'); // fuera de LEYENDA `@@` es texto normal
assert.equal(editableText('texto @@ Foto: X', true), 'textoFoto: X'); // la inyección recorta ambas partes
assert.equal(editableText('uno @@ a\ndos @@ b', true), 'unoa\ndosb');
assert.equal(isLeyendaLabel(' leyenda 2'), true);
assert.equal(isLeyendaLabel('CHIMENEA'), false);
assert.equal(countText('**Hola**').chars, 4);
assert.equal(countText('ab @@ cd', true).chars, 4);
assert.equal(countText('ab @@ cd').chars, 8);
assert.equal(classifyCount('**' + 'x'.repeat(95) + '**', 100, 20).state, 'fit'); // 95 car, no 99
assert.equal(classifyCount('x'.repeat(50) + ' @@ ' + 'y'.repeat(51), 100, 20, 0.9, false, true).state, 'over'); // 101 car
assert.equal(classifyCount('x'.repeat(50) + ' @@ ' + 'y'.repeat(51), 150, 20, 0.9, false, false).state, 'short'); // 105 car

// --- botones del panel: Crédito de foto (Intertítulo/Negrita: tests/textMarkup.test.ts) ---
{
  const c = insertCredit('Texto de la leyenda', 19);
  assert.equal(c.text, 'Texto de la leyenda @@ '); assert.equal(c.selStart, c.text.length);
  assert.equal(insertCredit('Texto  ', 5).text, 'Texto @@ '); // sin espacios duplicados
  assert.equal(insertCredit('', 0).text, '@@ ');
  assert.equal(insertCredit('uno\ndos', 4).text, 'uno\n@@ dos');
  // ya hay crédito en la línea: no se duplica, el cursor va tras él
  const again = insertCredit('Texto @@ Foto: X', 3);
  assert.equal(again.text, 'Texto @@ Foto: X'); assert.equal(again.selStart, 9);
}

console.log('pageEditor OK');


// --- salto de línea forzado: visualización y teclas ---
import { LINE_SEP, BREAK_MARK, toDisplayText, fromDisplayText, insertLineBreak, hasForcedBreakParagraph } from '../utils/pageEditor.ts';
assert.equal(LINE_SEP, '\u2028');
assert.equal(toDisplayText('Ana\u2028Diario'), `Ana${BREAK_MARK}\nDiario`);
assert.equal(fromDisplayText(`Ana${BREAK_MARK}\nDiario`), 'Ana\u2028Diario');
assert.equal(fromDisplayText(toDisplayText('a\u2028b\nc\u2028')), 'a\u2028b\nc\u2028'); // ida y vuelta
assert.equal(fromDisplayText(`Ana${BREAK_MARK}Diario`), 'AnaDiario'); // "↵" suelto (se borró su salto): se descarta
assert.equal(fromDisplayText('uno\ndos'), 'uno\ndos'); // el párrafo normal no cambia
// Mayús+Intro siempre inserta salto forzado; Intro solo en marcos con salto forzado por defecto
assert.equal(insertLineBreak('Ana', 3, 3, { shift: false, forcedByDefault: false }), null);
assert.deepEqual(insertLineBreak('Ana', 3, 3, { shift: true, forcedByDefault: false }), { text: `Ana${BREAK_MARK}\n`, selStart: 5, selEnd: 5 });
assert.deepEqual(insertLineBreak('Ana Diario', 3, 4, { shift: false, forcedByDefault: true }), { text: `Ana${BREAK_MARK}\nDiario`, selStart: 5, selEnd: 5 });
assert.equal(fromDisplayText(insertLineBreak('Ana Diario', 3, 4, { shift: true, forcedByDefault: false })!.text), 'Ana\u2028Diario');
// plantilla de un único párrafo con salto forzado (CREDITO PERIODISTA) vs párrafos / sin salto
assert.ok(hasForcedBreakParagraph('Victor Quinchía\u2028Periodista Diario del Otún'));
assert.ok(!hasForcedBreakParagraph('uno\n\ndos\u2028tres'));
assert.ok(!hasForcedBreakParagraph('Sin salto'));
assert.ok(!hasForcedBreakParagraph(''));
// upsertBatchBlock: U+2028 viaja intacto en el bloque (y un "##" tras el salto no se confunde con etiqueta de línea)
{
  const b = upsertBatchBlock('', 'CREDITO', 'Ana\u2028Diario');
  assert.equal(b, '##CREDITO\nAna\u2028Diario');
  assert.equal(parseBatchText(b).CREDITO, 'Ana\u2028Diario');
  assert.equal(upsertBatchBlock(b, 'credito', 'Beto\u2028Otro'), '##CREDITO\nBeto\u2028Otro');
  assert.equal(upsertBatchBlock('', 'X', 'a\u2028##b'), '##X\na\u2028##b');
  assert.equal(upsertBatchBlock('', 'X', 'a\n##b'), '##X\na\n# #b');
}
// folio: los marcos FOLIO/FECHA no entran en los textos del editor
{
  const fol = (label: string, style: string) => ({ id: label, name: 'n', content: 'x', originalXml: `<Story><ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/${style}"/></Story>`, scriptLabel: label });
  const t = textsForFrames([{ label: 'FOLIO' }, { label: 'FECHA' }, { label: 'TITULO1' }], [fol('FOLIO', 'FOLIO'), fol('FECHA', 'FECHA'), fol('TITULO1', 'TITULO1')] as any);
  assert.deepEqual(t, { TITULO1: 'x' });
}
console.log('pageEditor (salto forzado / vacío) OK');

// --- viudas, huérfanas y sílabas sueltas ---
assert.equal(breakLabel({ kind: 'widow', column: 1 }), 'viuda en col. 1');
assert.equal(breakLabel({ kind: 'orphan', column: 3 }), 'huérfana en col. 3');
assert.equal(breakLabel({ kind: 'syllable', column: 2 }), 'sílaba suelta al final');
assert.equal(breakLabel({ kind: 'widow', column: 2 }, true), '≈ viuda en col. 2', '≈ si el texto cambió desde el render');
assert.equal(breakLabel({ kind: 'syllable', column: 2 }, true), '≈ sílaba suelta al final');
assert.match(breakTitle({ kind: 'widow', column: 4, text: ' co. ' }), /Viuda.*«co\.».*columna 4/);
assert.match(breakTitle({ kind: 'orphan', column: 1, text: 'Hola' }), /Huérfana.*columna 1/);
assert.match(breakTitle({ kind: 'syllable', column: 1, text: 'co.' }), /Sílaba suelta/);
{
  const fr = (breaks?: any): any => ({ label: 'TEXTO1', rects: [], breaks });
  const prev = [fr([{ kind: 'widow', column: 2, text: 'co.' }])];
  assert.deepEqual(mergeGaps(prev, [fr(undefined)])[0].breaks, [{ kind: 'widow', column: 2, text: 'co.' }], 'página no medida: conserva');
  assert.deepEqual(mergeGaps(prev, [fr(null)])[0].breaks, [{ kind: 'widow', column: 2, text: 'co.' }]);
  assert.deepEqual(mergeGaps(prev, [fr([])])[0].breaks, [], 'medido sin líneas sueltas: se sustituye');
}

// --- huecos al pie de columna ---
assert.equal(gapLabel({ column: 2, lines: 3 }), 'Columna 2: hueco de 3 líneas');
assert.equal(gapLabel({ column: 1, lines: 1 }), 'Columna 1: hueco de 1 línea');
{
  const fr = (label: string, rects: Array<[number, number]>, gaps?: any, gapPages?: number[]): any =>
    ({ label, rects: rects.map(([frameId, page]) => ({ frameId, page, bounds: [0, 0, 1, 1] })), gaps, gapPages });
  const prev = [fr('TEXTO1', [[1, 0], [2, 1]], [{ column: 1, lines: 4, frameId: 1 }, { column: 2, lines: 2, frameId: 2 }], [0, 1])];
  // refresco solo de la página 0: sustituye los huecos de la 0 y conserva los de la 1
  const next = [fr('TEXTO1', [[1, 0], [2, 1]], [], [0])];
  assert.deepEqual(mergeGaps(prev, next)[0].gaps, [{ column: 2, lines: 2, frameId: 2 }]);
  const next2 = [fr('TEXTO1', [[1, 0], [2, 1]], [{ column: 1, lines: 1, frameId: 1 }], [0])];
  assert.deepEqual(mergeGaps(prev, next2)[0].gaps, [{ column: 1, lines: 1, frameId: 1 }, { column: 2, lines: 2, frameId: 2 }]);
  // sin `gaps` en la respuesta (p. ej. /analyze): hereda los anteriores
  assert.deepEqual(mergeGaps(prev, [fr('texto1', [[1, 0], [2, 1]])])[0].gaps, prev[0].gaps);
  // sin análisis previo: tal cual
  assert.equal(mergeGaps(undefined, next), next);
}
console.log('gaps OK');

// --- etiquetas superpuestas: persistencia del flag (localStorage) ---
{
  const { getShowOverlays, setShowOverlays } = await import('../utils/typography.ts');
  const store: Record<string, string> = {};
  (globalThis as any).localStorage = { getItem: (k: string) => (k in store ? store[k] : null), setItem: (k: string, v: string) => { store[k] = v; } };
  assert.equal(getShowOverlays(), true); // primera vez: visibles
  setShowOverlays(false);
  assert.equal(store['idml_editor_overlays'], '0');
  assert.equal(getShowOverlays(), false);
  setShowOverlays(true);
  assert.equal(getShowOverlays(), true);
  delete (globalThis as any).localStorage;
  assert.equal(getShowOverlays(), true); // sin almacenamiento: visibles, sin lanzar
  assert.doesNotThrow(() => setShowOverlays(false));
}

// --- Tras Ajustar el desbordado lo manda el render (no la capacidad medida antes del tracking) ---
{
  const text = 'x'.repeat(120);
  // capacidad obsoleta (sin tracking): dice que cabe, pero el render dice que sobran 30
  const stale = classifyCount(text, 130, 20, 0.9, false);
  assert.equal(stale.state, 'fit');
  const fixed = withRenderOverset(stale, { oversetChars: 30, oversetWords: 5 });
  assert.deepEqual([fixed.state, fixed.overChars, fixed.overWords], ['over', 30, 5]);
  // 'sobra N' con las cifras reales del render aunque la capacidad dé otra
  const over = withRenderOverset(classifyCount(text, 80, 10, 0.9, false), { oversetChars: 25, oversetWords: 4 });
  assert.deepEqual([over.state, over.overChars], ['over', 25]);
  // sin desbordado en el render, o con el texto cambiado (estimado): no se toca
  assert.equal(withRenderOverset(stale, { oversetChars: 0 }), stale);
  const est = classifyCount(text, 130, 20, 0.9, true);
  assert.equal(withRenderOverset(est, { oversetChars: 30 }), est);
  assert.equal(withRenderOverset(classifyCount('', 130, 20, 0.9, false), { oversetChars: 30 }).state, 'empty');
  // emptyLast se conserva al fusionar si el render no midió esa página
  const rects = [{ frameId: 1, page: 0, bounds: [0, 0, 1, 1] }] as any;
  const m = mergeGaps([{ label: 'T', rects, emptyLast: 2 }] as any, [{ label: 'T', rects }] as any);
  assert.equal((m[0] as any).emptyLast, 2);
  const m2 = mergeGaps([{ label: 'T', rects, emptyLast: 2 }] as any, [{ label: 'T', rects, emptyLast: 0 }] as any);
  assert.equal((m2[0] as any).emptyLast, 0);
}

console.log('overlays OK');

// --- DraftStore: bloqueos ajenos (solo lectura) y ajustes que llegan del servidor ---
{
  const st = new DraftStore({ TEXTO1: 'a', TEXTO2: 'b' });
  let n1 = 0, n2 = 0, all = 0;
  st.subscribe('TEXTO1', () => n1++); st.subscribe('TEXTO2', () => n2++); st.subscribeAll(() => all++);
  assert.equal(st.lockedBy('TEXTO1'), null);
  st.setLocks({ TEXTO1: 'Ana' });
  assert.equal(st.lockedBy('TEXTO1'), 'Ana'); assert.equal(st.lockedBy('TEXTO2'), null);
  assert.deepEqual([n1, n2, all], [1, 0, 1], 'solo se avisa a la nota que cambió');
  st.setLocks({ TEXTO1: 'Ana' });
  assert.deepEqual([n1, n2, all], [1, 0, 1], 'mismo bloqueo: sin avisos');
  st.setLocks({ TEXTO2: 'Beto' });
  assert.deepEqual([n1, n2], [2, 1]); assert.equal(st.lockedBy('TEXTO1'), null);
  st.setLocks({});
  assert.equal(st.lockedBy('TEXTO2'), null);
  // ajuste remoto: se carga sin volver a guardarlo
  let saved = 0; st.onFitsChange = () => saved++;
  st.set('TEXTO1', 'texto nuevo');
  st.loadFit('TEXTO1', { hash: textHash('texto nuevo'), tracking: { 0: -5 } } as any);
  assert.ok(st.getFit('TEXTO1'), 'el ajuste remoto vale para su texto');
  assert.equal(saved, 0, 'loadFit no dispara onFitsChange');
  st.loadFit('TEXTO1', null);
  assert.equal(st.getFit('TEXTO1'), null);
  assert.equal(saved, 0);
}
console.log('DraftStore locks OK');

// Pruebas de Ajustar (escalones B y C y aviso de "palabras para cuadrar"): lógica pura.
// Ejecutar: npx tsx tests/fitSteps.test.ts
import assert from 'node:assert/strict';
import {
  applyChanges, buildCutsPrompt, buildIntertitlePrompt, changesDelta, chooseIntertitleSpot, chooseIntertitleToRemove, cleanIntertitle,
  deficitMessage, deficitOf, diffSpan, editableParagraphs, fitsAfter, insertIntertitle, linesDelta, listIntertitles, parseAiChanges,
  removeLine, splitValidChanges, validateChange,
} from '../utils/fitSteps.ts';
import { applyFitToXml, applyTrackingToXml, balanceHint, fitFromResult, fitMatches, recipeOf, textHash } from '../utils/copyfit.ts';
import { DraftStore } from '../utils/pageEditor.ts';

const para = (n: number, w = 'palabra') => Array.from({ length: n }, (_, i) => `${w}${i}`).join(' ') + '.';
const P = (i: number) => `Párrafo ${i}: ${para(30)}`;
const rule = { expr: '^.{1,40}$', charStyle: 'INTER', max: 40 };

// ---------- Escalón B: punto del intertítulo ----------
{
  const text = [P(1), P(2), P(3), P(4), P(5), P(6)].join('\n');
  const s = chooseIntertitleSpot(text, rule, 2)!;
  assert.ok(s, 'hay punto');
  assert.ok(s.afterLine >= 0 && s.afterLine < 5, 'nunca al final');
  assert.equal(s.nextLine, s.afterLine + 1);
  assert.ok(s.nextText.startsWith('Párrafo'), 'el párrafo siguiente es el que encabeza');
  // sin intertítulos y 2 columnas: hacia el centro del texto
  assert.ok(s.frac > 0.25 && s.frac < 0.75, `punto central (${s.frac})`);
  const out = insertIntertitle(text, s.afterLine, 'Un buen título');
  const lines = out.split('\n');
  assert.equal(lines[s.afterLine + 1], '=Un buen título');
  assert.equal(lines.length, 7);
  assert.equal(removeLine(out, s.afterLine + 1), text, 'quitar la línea deja el texto original');
}
{
  // lejos de los intertítulos existentes y, con dos columnas, en la que no tiene
  const text = [P(1), '=Primero', P(2), P(3), P(4), P(5), P(6), P(7)].join('\n');
  const s = chooseIntertitleSpot(text, rule, 2)!;
  const marks = listIntertitles(text, rule, 2);
  assert.equal(marks.length, 1);
  assert.ok(Math.abs(s.frac - marks[0].frac) > 0.3, 'lejos del existente');
  assert.notEqual(s.column, marks[0].column, 'en la columna sin intertítulo');
  assert.ok(s.afterLine !== 0 && s.afterLine !== 1, 'no pegado al intertítulo existente');
}
{
  // sin punto razonable: un solo párrafo, o párrafos cortos
  assert.equal(chooseIntertitleSpot(P(1), rule, 2), null);
  assert.equal(chooseIntertitleSpot('Uno corto\nOtro corto', rule, 1), null);
  // con intertítulo automático (GREP) delante, no se coloca pegado
  const t = [P(1), 'Línea corta que es título', P(2), P(3)].join('\n');
  const s = chooseIntertitleSpot(t, rule, 1)!;
  assert.equal(s.afterLine, 2, 'solo queda el hueco entre P2 y P3');
}
// ---------- Escalón B: qué intertítulo quitar ----------
{
  const t = [P(1), '=Uno', P(2), '=Dos', P(3), P(4), P(5), P(6), '=Tres', P(7)].join('\n');
  const c = chooseIntertitleToRemove(t, null, 2)!;
  assert.ok(['Uno', 'Dos'].includes(c.text), 'los más cercanos entre sí');
  assert.equal(chooseIntertitleToRemove(P(1), rule, 2), null, 'sin intertítulos');
  assert.equal(chooseIntertitleToRemove(['=Solo', P(1)].join('\n'), null, 1)!.text, 'Solo');
  const out = removeLine(t, c.lineIndex);
  assert.equal(out.split('\n').length, 9);
  assert.ok(!out.includes(`=${c.text}`));
}
// ---------- Texto del intertítulo con IA ----------
{
  assert.equal(cleanIntertitle('"Un oficio que sobrevive."', 40), 'Un oficio que sobrevive');
  assert.equal(cleanIntertitle('= Intertítulo: Las mulas del café\nOtra línea', 40), 'Las mulas del café');
  assert.equal(cleanIntertitle('```\n**Café de altura**\n```', 40), 'Café de altura');
  const long = cleanIntertitle('Una frase larguísima que no cabe en la longitud permitida por la regla', 30);
  assert.ok(long.length <= 30 && !long.endsWith(' '), long);
  assert.equal(cleanIntertitle('   ', 40), '');
  assert.match(buildIntertitlePrompt({ paragraph: 'Texto del párrafo', max: 40 }), /Máximo 40 caracteres/);
}
// ---------- Déficit, mensajes y líneas ganadas ----------
{
  assert.equal(deficitOf(null), null);
  assert.equal(deficitOf({ overset: 0, overLines: 0, emptyLast: 0 }), null);
  assert.deepEqual(deficitOf({ overset: 120, overLines: 4, emptyLast: 0, cpl: 34 }), { kind: 'over', lines: 4, chars: 120 });
  const s = deficitOf({ overset: 0, overLines: 0, emptyLast: 2, cpl: 30, lastFill: 1 })!;
  assert.equal(s.kind, 'short'); assert.equal(s.lines, 2); assert.equal(s.chars, 45);
  assert.equal(deficitMessage(s, 'inter'), 'Faltan ~2 líneas: ¿añadir un intertítulo?');
  assert.equal(deficitMessage({ kind: 'over', lines: 3, chars: 90 }, 'ai'), 'Sobran ~3 líneas: la IA propone recortes.');
  assert.equal(deficitMessage({ kind: 'over', lines: 1, chars: 30 }, 'manual', false), 'Sobran ~1 línea: corta texto (no hay clave de IA para proponer recortes).');
  const m = (o: any) => ({ holes: 0, overset: 0, overLines: 0, lines: 40, emptyLast: 0, ...o });
  assert.equal(linesDelta(m({ lines: 40, emptyLast: 2 }), m({ lines: 42, emptyLast: 0 })), 4 - 0 - 0, 'añadir un intertítulo con 2 líneas libres ocupa 2 líneas más');
  assert.equal(linesDelta(m({ lines: 38, overLines: 4 }), m({ lines: 40, overLines: 0 })), -2, 'quitar un intertítulo gana 2 líneas');
  assert.equal(linesDelta(m({ need: 50 }), m({ need: 47 })), -3);
  assert.ok(fitsAfter(m({})) && !fitsAfter(m({ emptyLast: 1 })) && !fitsAfter(m({ overset: 5 })) && !fitsAfter(m({ holes: 1 })));
}

// ---------- Escalón C: respuesta estructurada de la IA ----------
const TEXT = ['Primer párrafo con una frase prescindible, que se puede quitar sin perder nada. Y sigue.', '=Intertítulo', 'Segundo párrafo con **negrita importante** y más texto para poder condensar la redacción.'].join('\n');
{
  const raw = 'Claro, aquí tienes:\n```json\n{"changes":[{"paragraph":0,"original":", que se puede quitar sin perder nada","proposed":""},{"paragraph":"2","original":"y más texto para poder condensar la redacción","proposed":"y más texto"},{"paragraph":-1,"original":"x","proposed":"y"},{"foo":1}]}\n```\nEspero que sirva.';
  const ch = parseAiChanges(raw);
  assert.equal(ch.length, 2, 'descarta los mal formados');
  assert.deepEqual(ch[1], { paragraph: 2, original: 'y más texto para poder condensar la redacción', proposed: 'y más texto' });
  assert.deepEqual(parseAiChanges('[{"paragraph":0,"original":"a","proposed":"b"}]'), [{ paragraph: 0, original: 'a', proposed: 'b' }], 'un array también vale');
  assert.deepEqual(parseAiChanges('no hay json'), []);
  assert.deepEqual(parseAiChanges('{"changes":[{"paragraph":0,"original":"con \\"llaves\\" {x}","proposed":"p"}]}'), [{ paragraph: 0, original: 'con "llaves" {x}', proposed: 'p' }], 'cadenas con comillas y llaves');
}
{
  // validación: sentido, marcado, intertítulos y cifras
  const ok = { paragraph: 0, original: ', que se puede quitar sin perder nada', proposed: '' };
  assert.ok(validateChange(TEXT, ok, 'cut').ok);
  assert.ok(!validateChange(TEXT, ok, 'add').ok, 'en ampliación debe alargar');
  assert.ok(!validateChange(TEXT, { ...ok, original: 'no está' }, 'cut').ok, 'el tramo debe existir');
  assert.ok(!validateChange(TEXT, { paragraph: 1, original: 'Intertítulo', proposed: 'Otro' }, 'cut').ok, 'no toca intertítulos');
  assert.ok(!validateChange(TEXT, { paragraph: 9, original: 'x', proposed: '' }, 'cut').ok, 'párrafo inexistente');
  assert.ok(!validateChange(TEXT, { paragraph: 2, original: '**negrita importante** y', proposed: 'y' }, 'cut').ok, 'pierde la negrita');
  assert.ok(validateChange(TEXT, { paragraph: 2, original: '**negrita importante** y más', proposed: '**negrita** y' }, 'cut').ok, 'conserva el par de **');
  assert.ok(!validateChange(TEXT, { paragraph: 0, original: 'Y sigue.', proposed: 'Y\nsigue' }, 'cut').ok, 'sin saltos de línea');
  const add = (p: string) => validateChange(TEXT, { paragraph: 0, original: 'Y sigue.', proposed: p }, 'add');
  assert.ok(add('Y sigue con más contexto.').ok);
  assert.ok(!add('Y sigue con 2.500 hectáreas más.').ok, 'sin cifras inventadas');
  const { valid, dropped } = splitValidChanges(TEXT, [ok, { ...ok, original: 'no está' }], 'cut');
  assert.equal(valid.length, 1); assert.equal(dropped.length, 1);
  assert.ok(changesDelta(valid) < 0);
  // aplicar: respeta el marcado y las líneas que no cambian
  const r = applyChanges(TEXT, [ok, { paragraph: 2, original: '**negrita importante** y más', proposed: '**negrita** y' }]);
  assert.equal(r.applied, 2);
  const lines = r.text.split('\n');
  assert.equal(lines[0], 'Primer párrafo con una frase prescindible. Y sigue.'.replace('prescindible.', 'prescindible') .replace('prescindible', 'prescindible').replace('prescindible Y', 'prescindible. Y'));
  assert.equal(lines[1], '=Intertítulo');
  assert.equal(lines[2], 'Segundo párrafo con **negrita** y texto para poder condensar la redacción.');
  assert.equal(applyChanges(TEXT, [{ paragraph: 0, original: 'inexistente', proposed: 'x' }]).applied, 0);
  assert.equal(applyChanges(TEXT, []).text, TEXT);
  // salto forzado (U+2028) intacto
  const forced = 'Uno dos más texto de relleno suficiente para que sea un párrafo largo de prueba.';
  assert.ok(!validateChange(forced, { paragraph: 0, original: 'Uno dos', proposed: 'Uno dos' }, 'cut').ok);
  assert.ok(validateChange(forced, { paragraph: 0, original: ' de relleno suficiente', proposed: '' }, 'cut').ok);
}
{
  const d = diffSpan('hola mundo cruel', 'hola cruel');
  assert.deepEqual(d, { prefix: 'hola ', del: 'mundo ', add: '', suffix: 'cruel' });
  const pr = buildCutsPrompt({ text: TEXT, mode: 'cut', chars: 90, lines: 3, rule: null });
  assert.match(pr, /QUITAR unos 90 caracteres \(~3 líneas\)/);
  assert.match(pr, /\[0\] Primer párrafo/);
  assert.match(pr, /\[2\] Segundo párrafo/);
  assert.ok(!pr.includes('[1] =Intertítulo'), 'las líneas de intertítulo no se ofrecen');
  assert.match(buildCutsPrompt({ text: TEXT, mode: 'add', chars: 40, lines: 1 }), /AÑADIR unos 40 caracteres \(~1 línea\)[\s\S]*NO inventes datos/);
  assert.equal(editableParagraphs(TEXT).length, 2);
}

// ---------- Palabras para cuadrar (indicador del marco) ----------
{
  const base = { text: 'x', chars: 1000, words: 160, cpl: 36, lastFill: 1 };   // 6,25 car/palabra
  // faltan 2 líneas al pie, última línea llena: (2-0,5)*36 = 54 car ≈ 9 palabras
  const s = balanceHint({ ...base, emptyLast: 2 })!;
  assert.equal(s.kind, 'short'); assert.equal(s.words, 9); assert.equal(s.approx, false);
  assert.equal(s.label, 'faltan ~9 palabras para cuadrar');
  assert.match(s.title, /36 caracteres por línea/);
  // última línea a medias suma lo que falta para llenarla
  assert.ok(balanceHint({ ...base, emptyLast: 1, lastFill: 0.5 })!.words > balanceHint({ ...base, emptyLast: 1, lastFill: 1 })!.words);
  assert.equal(balanceHint({ ...base, emptyLast: 1 })!.label, 'faltan ~3 palabras para cuadrar');
  // sobra: caracteres sobrantes / car por palabra
  const o = balanceHint({ ...base, oversetChars: 25, emptyLast: 0 })!;
  assert.equal(o.kind, 'over'); assert.equal(o.words, 4); assert.equal(o.label, 'sobran ~4 palabras');
  assert.equal(balanceHint({ ...base, oversetChars: 6 })!.label, 'sobran ~1 palabra');
  // demasiado para "pocas palabras": se queda el contador de siempre
  assert.equal(balanceHint({ ...base, emptyLast: 6 }), null);
  assert.equal(balanceHint({ ...base, oversetChars: 400 }), null);
  // sin medida o ya cuadrado
  assert.equal(balanceHint({ ...base, emptyLast: 0, oversetChars: 0 }), null);
  assert.equal(balanceHint({ ...base, emptyLast: null }), null);
  assert.equal(balanceHint({ ...base, emptyLast: 2, cpl: null }), null);
  assert.equal(balanceHint({ ...base, emptyLast: 2, chars: 0 }), null);
  // el texto cambió desde el render: aproximado (≈) y descontando lo escrito
  const rendered = 'a'.repeat(100);
  const edited = balanceHint({ ...base, emptyLast: 2, text: 'a'.repeat(118), renderedText: rendered })!;   // +18 car ≈ 3 palabras menos
  assert.ok(edited.approx && edited.label.startsWith('≈ faltan ~6 palabras'), edited.label);
  assert.equal(balanceHint({ ...base, emptyLast: 2, text: rendered + '\n', renderedText: rendered })!.approx, false, 'saltos finales no cuentan');
  assert.equal(balanceHint({ ...base, emptyLast: 2, text: 'a'.repeat(155), renderedText: rendered }), null, 'lo escrito ya llena el hueco');
  const flipped = balanceHint({ ...base, emptyLast: 1, text: 'a'.repeat(140), renderedText: rendered })!;
  assert.equal(flipped.kind, 'over', 'lo escrito se pasó: ahora sobra');
}

// ---------- Ajuste completo: tracking, escala y líneas juntas en el XML y en el DraftStore ----------
{
  const xml = '<Story><ParagraphStyleRange AppliedParagraphStyle="A"><CharacterStyleRange Tracking="3" HorizontalScale="90"><Content>uno</Content></CharacterStyleRange></ParagraphStyleRange>'
    + '<ParagraphStyleRange AppliedParagraphStyle="B" KeepLinesTogether="true"><CharacterStyleRange><Content>dos</Content></CharacterStyleRange></ParagraphStyleRange></Story>';
  const out = applyFitToXml(xml, { tracking: { 0: -25 }, scale: { 0: 98, 1: 101 }, keep: { 1: [false, 1, 1] } });
  assert.match(out, /<CharacterStyleRange Tracking="-25" HorizontalScale="98"><Content>uno/);
  assert.match(out, /<CharacterStyleRange HorizontalScale="101"><Content>dos/);
  assert.match(out, /<ParagraphStyleRange AppliedParagraphStyle="B" KeepLinesTogether="false" KeepFirstLines="1" KeepLastLines="1">/);
  assert.equal(applyFitToXml(out, { tracking: { 0: -25 }, scale: { 0: 98, 1: 101 }, keep: { 1: [false, 1, 1] } }), out, 'idempotente');
  assert.equal(applyFitToXml(xml, { tracking: {} }), xml);
  assert.equal(applyTrackingToXml(xml, { 0: -5 }), applyFitToXml(xml, { tracking: { 0: -5 } }));
  assert.ok(!out.includes('Tracking="3"') && !out.includes('HorizontalScale="90"'), 'sustituye los atributos previos');

  const f = fitFromResult({ tracking: { '0': -25 }, scale: { '0': 98 }, keep: { '1': [false, 1, 1] } });
  assert.deepEqual(f, { tracking: { 0: -25 }, scale: { 0: 98 }, keep: { 1: [false, 1, 1] } });
  assert.deepEqual(fitFromResult({ tracking: { '2': -5 }, scale: {}, keep: {} }), { tracking: { 2: -5 } });
  assert.deepEqual(fitFromResult({ tracking: { '0': -25 }, scale: { '0': 99 }, uniform: -10 }), { tracking: { 0: -25 }, scale: { 0: 99 }, uniform: -10 });
  assert.deepEqual(recipeOf(fitFromResult({ tracking: { '0': -25 }, scale: { '0': 99 }, uniform: -10 })), { uniform: -10, scale: 99 }, 'receta para medir variantes');
  assert.deepEqual(recipeOf(null), { uniform: 0 });
  assert.ok(fitMatches({ hash: textHash('a'), tracking: {}, keep: { 1: [false, 1, 1] } }, 'a'), 'solo líneas juntas también es un ajuste');
  assert.ok(!fitMatches({ hash: textHash('a'), tracking: {}, scale: {} }, 'a'));

  const store = new DraftStore({ T: 'uno dos' });
  store.setFit('T', { 0: -25 }, 'Ajustado con tracking y escala: 0 huecos', { scale: { 0: 98 }, keep: { 1: [false, 1, 1] } });
  assert.deepEqual(store.getFit('T')?.scale, { 0: 98 });
  assert.deepEqual(store.getFit('T')?.keep, { 1: [false, 1, 1] });
  store.set('T', 'uno dos tres');
  assert.equal(store.getFit('T'), null, 'cambiar el texto descarta tracking, escala y líneas juntas');
  store.setFit('T', null, undefined, { scale: { 0: 99 } }); // solo escala
  assert.deepEqual(store.getFit('T')?.scale, { 0: 99 });
}
console.log('fitSteps: OK');

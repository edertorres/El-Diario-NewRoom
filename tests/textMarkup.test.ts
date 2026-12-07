// Pruebas de la sintaxis de marcado (negrita, intertítulos, escape, automáticos, runts). Ejecutar: npx tsx tests/textMarkup.test.ts
import assert from 'node:assert/strict';
import {
  splitBold, findUnpairedBold, unpairedBoldInText, parseMarkup, visibleText, detectAutoIntertitles, detectIntertitleRule, matchesIntertitleRule, avoidRunt, protectLastWord, isRuntBodyStory, NBSP,
  toggleBold, toggleIntertitleLine, toggleNotIntertitleLine, toggleNotIntertitleAtLine, splitRuns, trimRuns, runsText,
} from '../utils/textMarkup.ts';
import { countText, editableText } from '../utils/pageEditor.ts';

// --- negrita ---
assert.deepEqual(splitBold('a **b** c **d**'), [
  { text: 'a ', bold: false }, { text: 'b', bold: true }, { text: ' c ', bold: false }, { text: 'd', bold: true }]);
assert.deepEqual(splitBold('solo ** suelto'), [{ text: 'solo ** suelto', bold: false }]); // sin pareja
assert.deepEqual(findUnpairedBold('solo ** suelto'), [5]);
// espacios internos: se emparejan igual y los espacios de borde salen de la negrita
assert.deepEqual(splitBold('** a **'), [{ text: ' ', bold: false }, { text: 'a', bold: true }, { text: ' ', bold: false }]);
assert.deepEqual(splitBold('uno **dos** tres **cuatro ** cinco'), [
  { text: 'uno ', bold: false }, { text: 'dos', bold: true }, { text: ' tres ', bold: false },
  { text: 'cuatro', bold: true }, { text: '  cinco', bold: false }]);
assert.deepEqual(splitBold('a ** b ** c **d**').map(r => [r.text, r.bold]), [['a  ', false], ['b', true], ['  c ', false], ['d', true]]);
assert.equal(visibleText('uno **dos** tres **cuatro ** cinco'), 'uno dos tres cuatro  cinco');
assert.deepEqual(findUnpairedBold('uno **dos** tres **cuatro ** cinco'), []);
// dos negritas en un párrafo y un `**` impar al final
assert.deepEqual(splitBold('**a** y **b** y **c'), [{ text: 'a', bold: true }, { text: ' y ', bold: false }, { text: 'b', bold: true }, { text: ' y **c', bold: false }]);
assert.deepEqual(findUnpairedBold('**a** y **b** y **c'), [16]);
assert.deepEqual(unpairedBoldInText('ok **a**\nroto ** x\nbien').map(u => [u.lineIndex, u.offset]), [[1, 5]]);
assert.deepEqual(findUnpairedBold('****'), []); // pareja vacía (botón Negrita sin selección): texto literal sin aviso
assert.deepEqual(splitBold('x **a*b** y'), [{ text: 'x ', bold: false }, { text: 'a*b', bold: true }, { text: ' y', bold: false }]); // `*` interno permitido
assert.equal(visibleText('Hola **mundo** fin'), 'Hola mundo fin');

// --- conteo: sin marcadores ---
assert.equal(countText('Hola **mundo**').chars, 10);
assert.equal(countText('=Título corto').chars, 12);
assert.equal(countText('\\Frase corta.').chars, 12);
assert.equal(countText('**Titular**').chars, 7);
assert.equal(editableText('a\n=B\n\\c\n**d**'), 'a\nB\nc\nd');
assert.equal(countText('=x', true).chars, 2); // en leyenda "=" es texto

// --- intertítulo explícito, escape y compatibilidad ---
{
  const p = parseMarkup('Cuerpo uno.\n=Petro y la reforma\nCuerpo dos.');
  assert.deepEqual(p.map(l => [l.kind, l.text, l.source]), [['body', 'Cuerpo uno.', 'body'], ['intertitle', 'Petro y la reforma', 'explicit'], ['body', 'Cuerpo dos.', 'body']]);
  // ** dentro de una línea es negrita, no intertítulo
  const m = parseMarkup('a\nEsto es **importante** de verdad\nb');
  assert.equal(m[1].kind, 'body'); assert.equal(m[1].runs.filter(r => r.bold).length, 1);
  // "\" desactiva: la línea entera en negrita sigue siendo cuerpo
  const e = parseMarkup('a\n\\**Solo negrita**\nb');
  assert.equal(e[1].kind, 'body'); assert.equal(e[1].escaped, true); assert.deepEqual(e[1].runs, [{ text: 'Solo negrita', bold: true }]);
  // línea vacía tras el marcador: se descarta
  assert.equal(parseMarkup('a\n=\nb').length, 2);
  // leyenda: solo negrita y @@
  const ley = parseMarkup('=algo **x**', { leyenda: true });
  assert.equal(ley[0].kind, 'body'); assert.equal(ley[0].text, '=algo x');
}

// --- detección automática: solo por el GREP de la plantilla ---
{
  const rule40 = { expr: '^.{1,40}$', charStyle: 'INTERTITULO', max: 40 };
  const long = 'Un párrafo de relleno suficientemente largo para no ser intertítulo de ninguna manera.';
  const kinds = (txt: string, rule: any = rule40) => parseMarkup(txt, { rule }).map(l => l.kind);
  const t = `Primera frase larga del texto que no es corta para nada en absoluto, de verdad que no.\nEl sector rural pide ayuda\n${long}\nFin.`;
  assert.deepEqual(detectAutoIntertitles(t, rule40).map(l => [l.lineIndex, l.text]), [[1, 'El sector rural pide ayuda'], [3, 'Fin.']]);
  // sin heurísticas: primera/última línea, punto final y diálogo también cumplen el GREP
  assert.deepEqual(kinds(`Corta frase\n${long}`), ['intertitle', 'body']);
  assert.deepEqual(kinds(`${long}\nCorta frase`), ['body', 'intertitle']);
  assert.deepEqual(kinds(`${long}\nCorta frase.\n${long}`), ['body', 'intertitle', 'body']);
  assert.deepEqual(kinds(`${long}\n—¿Y ahora qué?\n${long}`), ['body', 'intertitle', 'body']);
  // escape y explícito
  assert.deepEqual(kinds(`${long}\n\\Corta frase\n${long}`), ['body', 'body', 'body']);
  assert.deepEqual(kinds(`${long}\n=${'x'.repeat(60)}\n${long}`), ['body', 'intertitle', 'body']); // "=" no depende de la regla
  assert.deepEqual(kinds(`${long}\n=Titular\n${long}`, null), ['body', 'intertitle', 'body']);
  // umbral del GREP (41 > 40) y el texto visible (sin **) es el que se evalúa
  assert.deepEqual(kinds(`${long}\n${'x'.repeat(41)}\n${long}`), ['body', 'body', 'body']);
  assert.deepEqual(kinds(`${long}\n${'x'.repeat(40)}\n${long}`), ['body', 'intertitle', 'body']);
  assert.deepEqual(kinds(`${long}\n${'x'.repeat(36)}**xxxx**\n${long}`), ['body', 'intertitle', 'body']);
  assert.deepEqual(kinds(`${long}\n\n\nCorta frase\n\n${long}`), ['body', 'intertitle', 'body']); // vacías no cuentan
  // sin regla: nada automático; leyenda: nunca
  assert.deepEqual(parseMarkup(`${long}\nCorta\n${long}`).map(l => l.kind), ['body', 'body', 'body']);
  assert.deepEqual(parseMarkup(`${long}\nCorta frase\n${long}`, { rule: rule40, leyenda: true }).map(l => l.kind), ['body', 'body', 'body']);
  // otra expresión: solo líneas en mayúsculas
  const caps = { expr: '^[A-ZÁÉÍÓÚÑ ]+$', charStyle: 'X', max: null };
  assert.deepEqual(kinds(`${long}\nUN TITULAR\nNo es titular\n${long}`, caps), ['body', 'intertitle', 'body', 'body']);
  assert.equal(matchesIntertitleRule('abc', null), false);
}

// --- regla según el GREP del estilo de cuerpo ---
{
  const styles: any = {
    'ParagraphStyle/TEXTOGENERAL': { type: 'paragraph', name: 'TEXTOGENERAL', self: 'ParagraphStyle/TEXTOGENERAL', grep: [{ charStyle: 'CharacterStyle/INTERTITULO', expr: '^.{1,40}$' }] },
    'ParagraphStyle/CUERPO': { type: 'paragraph', name: 'CUERPO', self: 'ParagraphStyle/CUERPO', grep: [{ charStyle: 'CharacterStyle/Destacado%20X', expr: '^.{1,55}$' }] },
    'ParagraphStyle/CUERPO2': { type: 'paragraph', name: 'CUERPO2', self: 'ParagraphStyle/CUERPO2', grep: [{ charStyle: 'CharacterStyle/A', expr: '^\\w+' }] }, // no abarca la línea
    'ParagraphStyle/CUERPO3': { type: 'paragraph', name: 'CUERPO3', self: 'ParagraphStyle/CUERPO3', grep: [{ charStyle: 'CharacterStyle/A', expr: '\\bfoo\\b' }, { charStyle: 'CharacterStyle/B', expr: '^[A-Z ]+$' }] },
    'ParagraphStyle/TEXTO PRINCIPAL': { type: 'paragraph', name: 'TEXTO PRINCIPAL', self: 'ParagraphStyle/TEXTO PRINCIPAL', grep: [] },
    'ParagraphStyle/ROTO': { type: 'paragraph', name: 'ROTO', self: 'ParagraphStyle/ROTO', grep: [{ charStyle: 'CharacterStyle/A', expr: '^(abc$' }] },
  };
  assert.deepEqual(detectIntertitleRule(styles, 'ParagraphStyle/TEXTOGENERAL'), { expr: '^.{1,40}$', charStyle: 'INTERTITULO', max: 40 });
  assert.deepEqual(detectIntertitleRule(styles, 'ParagraphStyle/CUERPO'), { expr: '^.{1,55}$', charStyle: 'Destacado X', max: 55 }); // cualquier nombre de estilo
  assert.equal(detectIntertitleRule(styles, 'ParagraphStyle/CUERPO2'), null);
  assert.deepEqual(detectIntertitleRule(styles, 'ParagraphStyle/CUERPO3'), { expr: '^[A-Z ]+$', charStyle: 'B', max: null });
  assert.equal(detectIntertitleRule(styles, 'ParagraphStyle/TEXTO PRINCIPAL'), null); // sin GREP no hay regla, aunque se llame "TEXTO PRINCIPAL"
  assert.equal(detectIntertitleRule(styles, 'ParagraphStyle/ROTO'), null); // expresión inválida
  assert.equal(detectIntertitleRule(styles, 'ParagraphStyle/NOEXISTE'), null);
  assert.equal(detectIntertitleRule(styles, ''), null);
}

// --- runts ---
{
  const w = (s: string) => avoidRunt([{ text: s, bold: false }]).map(r => r.text).join('');
  assert.equal(w('Uno dos tres cuatro cinco seis siete ocho en casa'), `Uno dos tres cuatro cinco seis siete ocho en${NBSP}casa`);
  assert.equal(w('Uno dos tres'), 'Uno dos tres'); // ≤ 3 palabras
  assert.equal(w('Uno dos tres cuatro'), `Uno dos tres${NBSP}cuatro`);
  assert.equal(w('Uno dos tres cuatrocientos'), 'Uno dos tres cuatrocientos'); // última > 7
  assert.equal(w('Uno dos extraordinariamente corto'), 'Uno dos extraordinariamente corto'); // 3 palabras
  assert.equal(w('Uno dos extraordinariamente tres'), 'Uno dos extraordinariamente tres'); // combinadas > 18
  assert.equal(w('Uno dos tres cuatro  cinco seis'), 'Uno dos tres cuatro  cinco seis'); // salto forzado
  assert.equal(w('Uno dos tres cuatro.  '), `Uno dos tres${NBSP}cuatro.  `); // espacios finales
  assert.equal(w('Uno dos tres  cuatro'), 'Uno dos tres  cuatro'); // doble espacio: no se toca
  assert.equal(w('hola'), 'hola');
  // negrita en el límite
  const r = avoidRunt([{ text: 'a b c d e ', bold: false }, { text: 'fin', bold: true }]);
  assert.deepEqual(r, [{ text: 'a b c d e' + NBSP, bold: false }, { text: 'fin', bold: true }]);
  const r2 = avoidRunt([{ text: 'a b c d ', bold: false }, { text: 'e fin', bold: true }]);
  assert.deepEqual(r2, [{ text: 'a b c d ', bold: false }, { text: 'e' + NBSP + 'fin', bold: true }]);
}
// --- última palabra sin cortes (NoBreak) ---
{
  const p = (runs: Array<{ text: string; bold: boolean }>) => protectLastWord(runs);
  assert.deepEqual(p([{ text: 'Uno dos tres pintoresco.', bold: false }]), [{ text: 'Uno dos tres ', bold: false }, { text: 'pintoresco.', bold: false, noBreak: true }]);
  assert.deepEqual(p([{ text: 'Uno dos pintoresco.  ', bold: false }]).map(r => r.text), ['Uno dos ', 'pintoresco.  '], 'los espacios finales van con la palabra');
  // con el runt evitado: "en\u00A0casa." -> la última palabra es "casa." (el NBSP no es separador de \S)
  const glued = avoidRunt([{ text: 'a b c d e de casa.', bold: false }]);
  assert.deepEqual(p(glued).map(r => [r.text, !!r.noBreak]), [[`a b c d e de${NBSP}casa.`, false]], 'última palabra corta: no se marca');
  const glued2 = avoidRunt([{ text: 'a b c d e de casita.', bold: false }]);
  assert.deepEqual(p(glued2).map(r => [r.text, !!r.noBreak]), [[`a b c d e de${NBSP}`, false], ['casita.', true]]);
  assert.deepEqual(p([{ text: 'Uno dos tres', bold: false }]), [{ text: 'Uno dos tres', bold: false }], 'palabra corta (<6): no se hifena, no se marca');
  assert.deepEqual(p([{ text: 'Uno dos casitas', bold: false }]).map(r => !!r.noBreak), [false, true], '6+ caracteres: se marca');
  assert.deepEqual(p([{ text: 'pintoresco.', bold: false }]), [{ text: 'pintoresco.', bold: false }], 'una sola palabra: no se marca');
  assert.deepEqual(p([{ text: '', bold: false }]), [{ text: '', bold: false }]);
  // negrita: solo se parte el tramo que contiene el inicio de la palabra; el resto del tramo conserva la negrita
  assert.deepEqual(p([{ text: 'uno dos ', bold: false }, { text: 'tres cuatros', bold: true }]),
    [{ text: 'uno dos ', bold: false }, { text: 'tres ', bold: true }, { text: 'cuatros', bold: true, noBreak: true }]);
  assert.deepEqual(p([{ text: 'uno dos pinto', bold: false }, { text: 'resco.', bold: true }]).map(r => [r.text, r.bold, !!r.noBreak]),
    [['uno dos ', false, false], ['pinto', false, true], ['resco.', true, true]], 'palabra a caballo entre dos tramos: ambos NoBreak');
  assert.equal(plainOf(p([{ text: 'uno dos tres pintoresco.', bold: false }])), 'uno dos tres pintoresco.', 'el texto no cambia');
}
function plainOf(runs: Array<{ text: string }>) { return runs.map(r => r.text).join(''); }
assert.equal(isRuntBodyStory('TEXTO1', 'ParagraphStyle/TEXTOGENERAL'), true);
assert.equal(isRuntBodyStory('TENGALO EN CUENTA', 'ParagraphStyle/TENGALO EN CUENTA'), true);
assert.equal(isRuntBodyStory('TITULO1', 'ParagraphStyle/TITULO1'), false);
assert.equal(isRuntBodyStory('LEYENDA1', 'ParagraphStyle/PIE DE FOTO'), false);
assert.equal(isRuntBodyStory('CREDITO PERIODISTA', ''), false);
assert.equal(isRuntBodyStory('TEXTO2', 'ParagraphStyle/INTERTITULO'), false);
// el conteo no cambia con el espacio de no separación
assert.equal(countText('uno dos tres cuatro').chars, countText(`uno dos tres${NBSP}cuatro`).chars);

// --- botones ---
{
  const t = 'Primera línea\nSegunda línea\nTercera';
  let r = toggleIntertitleLine(t, 16);
  assert.equal(r.text, 'Primera línea\n=Segunda línea\nTercera');
  assert.equal(toggleIntertitleLine(r.text, r.selStart).text, t); // alterna
  assert.equal(toggleNotIntertitleLine('a\nCorta frase\nb', 3).text, 'a\n\\Corta frase\nb');
  assert.equal(toggleNotIntertitleLine('a\n\\Corta frase\nb', 5).text, 'a\nCorta frase\nb');
  assert.equal(toggleNotIntertitleLine('a\n=Corta\nb', 3).text, 'a\n\\Corta\nb'); // "=" -> "\"
  assert.equal(toggleIntertitleLine('a\n\\Corta\nb', 3).text, 'a\n=Corta\nb'); // "\" -> "="
  assert.equal(toggleNotIntertitleAtLine('uno\nCorta frase\nx', 1), 'uno\n\\Corta frase\nx');
  // negrita
  assert.equal(toggleBold('Hola mundo cruel', 5, 10).text, 'Hola **mundo** cruel');
  assert.equal(toggleBold('Hola **mundo** cruel', 7, 12).text, 'Hola mundo cruel'); // quita
  assert.equal(toggleBold('Hola **mundo** cruel', 5, 14).text, 'Hola mundo cruel'); // selección con asteriscos
  assert.equal(toggleBold('Hola mundo', 7, 7).text, 'Hola **mundo**'); // palabra bajo el cursor
  const e = toggleBold('uno\n\ndos', 4, 4); assert.equal(e.text, 'uno\n****\ndos'); assert.equal(e.selStart, 6);
  assert.equal(toggleBold('a  mundo  b', 1, 10).text, 'a  **mundo**  b');
  assert.equal(toggleBold('a *b* c', 0, 7).text, '**a b c**');
}

// --- tramos ---
{
  const [a, b] = splitRuns([{ text: 'uno ', bold: false }, { text: 'dos @@ tres', bold: true }], 8, 2);
  assert.equal(runsText(a), 'uno dos '); assert.equal(runsText(b), ' tres');
  assert.equal(runsText(trimRuns(a, 'end')), 'uno dos');
}
console.log('textMarkup.test.ts OK');

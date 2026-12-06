// Pruebas del mapeo del punto de corte (texto compuesto -> texto del redactor). Ejecutar: npx tsx tests/overset.test.ts
import assert from 'node:assert/strict';
import { mapOversetIndex, shiftIndex, oversetView, oversetTitle } from '../utils/overset.ts';
import { visibleText, visibleTextMap } from '../utils/textMarkup.ts';

/** El corte está en el primer carácter de `marker` dentro del compuesto; devuelve el índice mapeado en el original. */
const cutAt = (source: string, composed: string, marker: string, leyenda = false) =>
  mapOversetIndex(source, leyenda, composed, Array.from(composed.slice(0, composed.indexOf(marker))).length);
const expectAt = (source: string, composed: string, marker: string, srcMarker: string, leyenda = false) =>
  assert.equal(cutAt(source, composed, marker, leyenda), source.indexOf(srcMarker), `${marker} en ${JSON.stringify(source)}`);

const LONG = 'Lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor ';

// --- visibleTextMap coincide con visibleText y apunta a la posición original ---
{
  const src = 'uno **dos** tres\n=Titular **x**\n\\Frase\r\n\n** a **fin';
  const vm = visibleTextMap(src);
  assert.equal(vm.text, visibleText(src));
  assert.equal(vm.map.length, vm.text.length);
  for (let i = 0; i < vm.text.length; i++) if (vm.text[i] !== '\n') assert.equal(src[vm.map[i]], vm.text[i], `char ${i}`);
  assert.equal(vm.text, 'uno dos tres\nTitular x\nFrase\n\n a fin');
}

// --- sin marcado: corte directo ---
{
  const src = LONG + 'palabrafinal uno dos tres';
  expectAt(src, src, 'palabrafinal', 'palabrafinal');
}

// --- negrita múltiple (varios pares en el mismo párrafo) ---
{
  const src = 'A **uno** b **dos** c **tres** d CORTE e **cuatro** f';
  const composed = 'A uno b dos c tres d CORTE e cuatro f';
  expectAt(src, composed, 'CORTE', 'CORTE');
  const src2 = 'A **uno** b **dos** c **tres** d e **CORTE cuatro** f';
  expectAt(src2, 'A uno b dos c tres d e CORTE cuatro f', 'CORTE', 'CORTE');
}

// --- intertítulo con = y escape \ ---
{
  const src = 'Primer párrafo del texto largo.\n=Un intertítulo claro\nSegundo párrafo con CORTE aquí.\n\\Frase corta.\nFin del texto.';
  const composed = 'Primer párrafo del texto largo.\rUn intertítulo claro\rSegundo párrafo con CORTE aquí.\rFrase corta.\rFin del texto.';
  expectAt(src, composed, 'CORTE', 'CORTE');
  expectAt(src, composed, 'Frase corta', 'Frase corta');
  expectAt(src, composed, 'Un intertítulo', 'Un intertítulo');
  expectAt(src, composed, 'Fin del', 'Fin del');
}

// --- @@ en LEYENDA ---
{
  const src = 'Texto de la leyenda con detalle @@ Crédito: Fulano de Tal';
  const composed = 'Texto de la leyenda con detalle\rCrédito: Fulano de Tal';
  expectAt(src, composed, 'Crédito', 'Crédito', true);
  expectAt(src, composed, 'leyenda con', 'leyenda con', true);
}

// --- NBSP del runt y U+2028 ---
{
  const src = 'Una frase bastante larga que termina con ultimas pal\nOtra línea CORTE final segunda línea forzada';
  const composed = 'Una frase bastante larga que termina con ultimas pal\rOtra línea CORTE final segunda línea forzada';
  expectAt(src, composed, 'CORTE', 'CORTE');
  expectAt(src, composed, 'segunda', 'segunda');
}

// --- viñeta fija de la plantilla y objeto anclado (caracteres que el redactor no escribe) ---
{
  const src = 'Primer punto de la lista\nSegundo punto con texto\nTercer punto CORTE aquí\nCuarto punto';
  const composed = 'n Primer punto de la lista\rn Segundo punto con texto\rn Tercer punto CORTE aquí\r￼n Cuarto punto';
  expectAt(src, composed, 'CORTE', 'CORTE');
  expectAt(src, composed, 'Cuarto', 'Cuarto');
  // corte justo en la viñeta del párrafo siguiente: se resalta desde su primera letra
  const idx = composed.indexOf('n Segundo');
  assert.equal(mapOversetIndex(src, false, composed, idx), src.indexOf('Segundo'));
}

// --- mayúsculas por estilo (el texto compuesto en MAYÚSCULAS) y letras con tilde/ñ (puntos de código) ---
{
  const src = 'Señor ÁÑO canción CORTE niño último';
  const composed = src.toUpperCase();
  expectAt(src, composed, 'CORTE', 'CORTE');
  // emoji (2 unidades UTF-16, 1 punto de código) antes del corte
  const src2 = '😀 hola 😀 mundo CORTE fin';
  assert.equal(mapOversetIndex(src2, false, src2, Array.from(src2.slice(0, src2.indexOf('CORTE'))).length), src2.indexOf('CORTE'));
}

// --- sin desbordado / sin mapa fiable ---
{
  assert.equal(oversetView({ label: 'T', oversetChars: 0, oversetWords: 0, oversetAt: null, composedText: 'x' }, 'x', 'x', false), null);
  // el compuesto no se parece al texto: no se mapea (solo contador)
  assert.equal(mapOversetIndex('texto uno dos tres cuatro cinco', false, 'completamente distinto aquí abajo', 5), null);
  assert.equal(mapOversetIndex('', false, 'abc', 1), null);
  const v = oversetView({ label: 'T2', oversetChars: 12, oversetWords: 2, oversetAt: null, composedText: undefined }, 'abc', 'abc', false)!;
  assert.deepEqual([v.chars, v.words, v.from], [12, 2, null]); // backend antiguo: solo contador
  // el corte cae en el espacio final: no hay nada que resaltar
  assert.equal(mapOversetIndex('hola mundo', false, 'hola mundo \r', 10), null);
}

// --- vista completa: aproximada cuando el texto cambió ---
{
  const rendered = LONG + 'CORTE resto del texto';
  const f = { label: 'TEXTO1', oversetChars: 20, oversetWords: 4, oversetAt: rendered.indexOf('CORTE'), composedText: rendered };
  const v0 = oversetView(f, rendered, rendered, false)!;
  assert.deepEqual([v0.from, v0.approx], [rendered.indexOf('CORTE'), false]);
  const edited = 'NUEVO ' + rendered; // se escribió antes del corte
  const v1 = oversetView(f, edited, rendered, false)!;
  assert.equal(v1.approx, true);
  assert.equal(v1.from, edited.indexOf('CORTE'));
  assert.equal(shiftIndex('abcdef', 'abcXYdef', 4), 6);
  assert.equal(shiftIndex('abcdef', 'abcXYdef', 1), 1);
  assert.match(oversetTitle(v0), /Texto desbordado: 20 caracteres \/ ~4 palabras/);
}
console.log('overset.test.ts OK');

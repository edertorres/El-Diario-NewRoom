// Pruebas de la disposición de "Escribir en la página". Ejecutar: npx tsx tests/editorLayout.test.ts
import assert from 'node:assert/strict';
import {
  frameMode, clampSplit, zoomForFrame, scrollToCenter, placeFloatingBar, fontPxForScale,
  ZOOM_TARGET_FONT_PX, FONT_PER_SCALE, MAX_FRAME_ZOOM, GALLEY_MIN_TEXT_PX, GALLEY_MIN_PAGE_PX,
} from '../utils/editorLayout.ts';
import { DEFAULT_GALLEY_SPLIT, parseGalleySplit, getGalleySplit, setGalleySplit } from '../utils/typography.ts';

// --- clasificación: cuerpo (galera) vs corto (zoom en la página) ---
const body = new Set(['TEXTO1', 'TEXTO2']);
assert.equal(frameMode('TEXTO1', body), 'body');
assert.equal(frameMode(' texto1 ', new Set(['TEXTO1'])), 'body'); // etiqueta normalizada
assert.equal(frameMode('TITULO1', body), 'short');
assert.equal(frameMode('ANTETITULO1', body), 'short');
assert.equal(frameMode('SUMARIO', body), 'short');
assert.equal(frameMode('CREDITO1', body), 'short');
assert.equal(frameMode('LEYENDA1', new Set(['LEYENDA1'])), 'short'); // una leyenda nunca va a la galera
assert.equal(frameMode('TEXTO3', body), 'short'); // sin historia de cuerpo conocida

// --- proporción de la galera: persistencia ---
assert.equal(parseGalleySplit(null), DEFAULT_GALLEY_SPLIT);
assert.equal(parseGalleySplit(''), DEFAULT_GALLEY_SPLIT);
assert.equal(parseGalleySplit('abc'), DEFAULT_GALLEY_SPLIT);
assert.equal(parseGalleySplit('0'), DEFAULT_GALLEY_SPLIT);
assert.equal(parseGalleySplit('1.5'), DEFAULT_GALLEY_SPLIT);
assert.equal(parseGalleySplit('0.55'), 0.55);
assert.equal(DEFAULT_GALLEY_SPLIT, 0.4);
{
  const store = new Map<string, string>();
  (globalThis as any).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
  assert.equal(getGalleySplit(), 0.4);
  setGalleySplit(0.5234567);
  assert.equal(getGalleySplit(), 0.523);
  store.set([...store.keys()][0], 'basura');
  assert.equal(getGalleySplit(), 0.4);
  (globalThis as any).localStorage = { getItem: () => { throw new Error('bloqueado'); }, setItem: () => { throw new Error('bloqueado'); } };
  assert.equal(getGalleySplit(), 0.4); // sin almacenamiento: valor por defecto, sin lanzar
  assert.doesNotThrow(() => setGalleySplit(0.6));
  delete (globalThis as any).localStorage;
}

// --- límites de la división ---
assert.equal(clampSplit(0.4, 1500), 0.4);
assert.equal(clampSplit(0.05, 1500), GALLEY_MIN_TEXT_PX / 1500); // mínimo del texto
assert.equal(clampSplit(0.99, 1500), 1 - GALLEY_MIN_PAGE_PX / 1500); // mínimo de la página
assert.equal(clampSplit(NaN, 1500), 0.4);
assert.equal(clampSplit(0.4, 0), 0.4);
{ // no caben ambos mínimos: reparto proporcional a los mínimos
  const r = clampSplit(0.9, 500);
  assert.ok(Math.abs(r - GALLEY_MIN_TEXT_PX / (GALLEY_MIN_TEXT_PX + GALLEY_MIN_PAGE_PX)) < 1e-9);
}

// --- zoom al marco ---
const base = { pageW: 600, innerW: 900, viewportW: 948, viewportH: 700, currentZoom: 1 };
{ // marco pequeño (título): la letra efectiva llega a ~16 px
  const z = zoomForFrame({ ...base, frameW: 200, frameH: 40 });
  const scale = (z * Math.min(base.innerW, base.pageW * 2)) / base.pageW;
  assert.ok(fontPxForScale(scale) >= ZOOM_TARGET_FONT_PX - 0.5, `letra ${fontPxForScale(scale)}`);
  assert.ok(z > 1 && z <= MAX_FRAME_ZOOM);
}
{ // marco que ya se ve legible: no aleja
  assert.equal(zoomForFrame({ ...base, frameW: 200, frameH: 40, currentZoom: 5 }), 5);
}
{ // marco grande: no se acerca más de lo que cabe en pantalla
  const z = zoomForFrame({ ...base, frameW: 400, frameH: 300 });
  const scale = (z * Math.min(base.innerW, base.pageW * 2)) / base.pageW;
  assert.ok(300 * scale <= base.viewportH && 400 * scale <= base.viewportW, 'cabe en pantalla');
  assert.ok(z >= 1);
}
assert.equal(zoomForFrame({ ...base, frameW: 590, frameH: 780 }), 1); // más grande que la pantalla: no se aleja ni se acerca
assert.equal(zoomForFrame({ ...base, frameW: 0, frameH: 0 }), 1); // marco degenerado: sin cambio
assert.ok(zoomForFrame({ ...base, frameW: 1, frameH: 1 }) <= MAX_FRAME_ZOOM);
assert.equal(fontPxForScale(0.5), 11);
assert.equal(fontPxForScale(5), 18);
assert.equal(fontPxForScale(ZOOM_TARGET_FONT_PX / FONT_PER_SCALE), ZOOM_TARGET_FONT_PX);

// --- centrar el marco ---
assert.deepEqual(scrollToCenter({ x: 1000, y: 800, w: 200, h: 100 }, 800, 600, 3000, 2000), { left: 700, top: 550 });
assert.deepEqual(scrollToCenter({ x: 0, y: 0, w: 50, h: 20 }, 800, 600, 3000, 2000), { left: 0, top: 0 }); // no pasa del borde
assert.deepEqual(scrollToCenter({ x: 2900, y: 1950, w: 50, h: 50 }, 800, 600, 3000, 2000), { left: 2200, top: 1400 });

// --- barra flotante ---
const bar = { w: 400, h: 36 }, area = { w: 1000, h: 700 };
{ // cabe arriba
  const p = placeFloatingBar({ x: 300, y: 200, w: 300, h: 100 }, bar, area);
  assert.equal(p.side, 'above'); assert.equal(p.top, 200 - 36 - 6); assert.equal(p.left, 300); assert.ok(p.visible);
  assert.ok(p.top + bar.h <= 200, 'no tapa el marco');
}
{ // sin sitio arriba: abajo
  const p = placeFloatingBar({ x: 300, y: 10, w: 300, h: 100 }, bar, area);
  assert.equal(p.side, 'below'); assert.equal(p.top, 116); assert.ok(p.top >= 10 + 100);
}
{ // marco que ocupa casi todo el alto: se pega al borde con más espacio
  const p = placeFloatingBar({ x: 10, y: 30, w: 900, h: 640 }, bar, area);
  assert.ok(p.top >= 0 && p.top + bar.h <= area.h);
}
{ // no se sale por la derecha ni por la izquierda
  assert.equal(placeFloatingBar({ x: 900, y: 300, w: 80, h: 40 }, bar, area).left, 1000 - 400 - 4);
  assert.equal(placeFloatingBar({ x: -50, y: 300, w: 200, h: 40 }, bar, area).left, 4);
}
{ // marco fuera del área visible: oculta
  assert.equal(placeFloatingBar({ x: 300, y: 900, w: 100, h: 40 }, bar, area).visible, false);
  assert.equal(placeFloatingBar({ x: 1100, y: 100, w: 100, h: 40 }, bar, area).visible, false);
}

console.log('editorLayout OK');

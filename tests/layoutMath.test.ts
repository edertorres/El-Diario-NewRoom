// Modo maquetador: ajuste a columnas y retícula, tiradores, Alt sin ajuste y deshacer/rehacer.
// Los casos de ajuste son los mismos que prueba preview-service/tests/test_layout_math.py. Ejecutar: npx tsx tests/layoutMath.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    snapRect, snapGrid, nearestEdge, dragRect, dragResult, handleSides, rectToPercent, pxToPt,
    emptyHistory, pushOp, pushMerged, undoOp, redoOp, canUndo, canRedo, oversetLabel, reviewLabel,
    type Rect, type LayoutOp, type Side,
} from '../utils/layoutMath.ts';
import { isAdFile, adFiles, pendingAds, pendingAdsText } from '../utils/editionFlow.ts';

const near = (a: number[], b: number[], tol = 0.011) => {
    assert.equal(a.length, b.length);
    a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) <= tol, `${JSON.stringify(a)} != ${JSON.stringify(b)}`));
};

// --- casos compartidos con Python ------------------------------------------------------------------------------------
const shared = JSON.parse(readFileSync(new URL('./fixtures/layout_snap_cases.json', import.meta.url), 'utf8'));
const geo = { grid: shared.geo.grid, gridOrigin: shared.geo.gridOrigin };
for (const c of shared.cases) {
    const got = snapRect(c.rect as Rect, geo, c.mode, { edges: shared.edges, tol: shared.tol, which: c.which as Side[] | undefined });
    near(got, c.expect);
}

// --- retícula --------------------------------------------------------------------------------------------------------
assert.equal(snapGrid(505, geo), 504);
assert.equal(snapGrid(510, geo), 516, 'la mitad sube (igual que Python)');
assert.equal(snapGrid(42, geo), 48);
assert.equal(snapGrid(505, geo, 'ceil'), 516);
assert.equal(snapGrid(515.9, geo, 'floor'), 504);
assert.equal(snapGrid(504, geo, 'floor'), 504);
assert.equal(snapGrid(504, geo, 'ceil'), 504);

// --- borde más cercano -----------------------------------------------------------------------------------------------
assert.equal(nearestEdge(300, shared.edges, 8), null);
assert.equal(nearestEdge(285, shared.edges, 8), 283.93);
assert.equal(nearestEdge(285, shared.edges, 1), null);

// --- tiradores y arrastre --------------------------------------------------------------------------------------------
assert.deepEqual(handleSides('se'), ['b', 'r']);
assert.deepEqual(handleSides('w'), ['l']);
assert.deepEqual(handleSides('move').sort(), ['b', 'l', 'r', 't']);
const R: Rect = [200, 480, 400, 600];
assert.deepEqual(dragRect(R, 'move', 10, -5), [210, 475, 410, 595]);
assert.deepEqual(dragRect(R, 'e', 30, 99), [200, 480, 430, 600], 'un lado no toca los otros');
assert.deepEqual(dragRect(R, 'nw', 15, 20), [215, 500, 400, 600]);
assert.deepEqual(dragRect(R, 'e', -500, 0), [200, 480, 212, 600], 'nunca se invierte ni baja del mínimo');
assert.deepEqual(dragRect(R, 's', 0, -500), [200, 480, 400, 492]);

// arrastre con ajuste: el borde derecho (396.86) y la retícula
let r = dragResult(R, 'e', -2.5, 11, geo, shared.edges);
assert.equal(r.snap, true); assert.deepEqual(r.which, ['r']);
near(r.rect, [200, 480, 396.86, 600], 0.011);
// mover: el marco entero se pega
r = dragResult([283, 503, 396, 623], 'move', 1.2, 0.7, geo, shared.edges);
near(r.rect, [283.93, 504, 396.93, 624]);
assert.ok(Math.abs(r.rect[2] - r.rect[0] - 113) < 0.02, 'conserva el tamaño');
// Alt: sin ajuste, tal cual
r = dragResult(R, 'e', -2.5, 11, geo, shared.edges, true);
assert.equal(r.snap, false); assert.equal(r.which, undefined);
assert.deepEqual(r.rect, [200, 480, 397.5, 600]);
r = dragResult(R, 'move', 1.3, 0.4, geo, shared.edges, true);
assert.deepEqual(r.rect, [201.3, 480.4, 401.3, 600.4]);

// --- conversión a pantalla -------------------------------------------------------------------------------------------
const pct = rectToPercent([100, 200, 300, 600], { width: 800, height: 1000 });
assert.deepEqual(pct, { left: '12.5%', top: '20%', width: '25%', height: '40%' });
assert.equal(pxToPt(400, 800, 808), 404);

// --- historial: deshacer / rehacer -----------------------------------------------------------------------------------
const place: LayoutOp = { op: 'placeAd', file: 'AVISO_A.pdf' };
const mv = (x: number): LayoutOp => ({ op: 'move', ref: '29', rect: [x, 0, x + 10, 10] });
let h = emptyHistory();
assert.equal(canUndo(h), false); assert.equal(canRedo(h), false);
assert.deepEqual(undoOp(h), h, 'deshacer sin nada no falla');
h = pushOp(h, place); h = pushOp(h, mv(1));
assert.equal(h.ops.length, 2); assert.equal(canUndo(h), true);
h = undoOp(h);
assert.deepEqual(h.ops, [place]); assert.deepEqual(h.undone, [mv(1)]); assert.equal(canRedo(h), true);
h = redoOp(h);
assert.deepEqual(h.ops, [place, mv(1)]); assert.equal(h.undone.length, 0);
h = undoOp(h); h = pushOp(h, mv(2));
assert.deepEqual(h.undone, [], 'una operación nueva borra lo que se podía rehacer');
assert.deepEqual(redoOp(h), h);
// retoques seguidos del mismo marco valen como uno
h = emptyHistory(); h = pushMerged(h, place); h = pushMerged(h, mv(1)); h = pushMerged(h, mv(2)); h = pushMerged(h, mv(3));
assert.deepEqual(h.ops, [place, mv(3)]);
h = pushMerged(h, { op: 'move', ref: '30', rect: [0, 0, 5, 5] });
assert.equal(h.ops.length, 3, 'otro marco: operación aparte');
h = pushMerged(h, { op: 'resize', ref: '30', rect: [0, 0, 6, 6] });
assert.equal(h.ops.length, 4, 'mover y redimensionar no se funden');

// --- textos de la pantalla -------------------------------------------------------------------------------------------
assert.equal(reviewLabel({ reason: 'el aviso tapa TEXTO2' }), 'Revisar: el aviso tapa TEXTO2');
assert.equal(oversetLabel({ label: 'TEXTO1', lines: 4 }), 'TEXTO1: sobran 4 líneas');
assert.equal(oversetLabel({ label: 'TEXTO1', lines: 1 }), 'TEXTO1: sobra 1 línea');

// --- avisos de la carpeta --------------------------------------------------------------------------------------------
for (const n of ['AVISO_FERRETERIA.pdf', 'aviso 3 col.JPG', 'AVISO1.png', 'Aviso.jpeg']) assert.equal(isAdFile(n), true, n);
for (const n of ['FOTO1.jpg', 'AVISO.designcraft', 'AVISOS', 'MI_AVISO.pdf', 'AVISO_X.pdf.txt', '07_ES_NOTICIA.designcraft']) assert.equal(isAdFile(n), false, n);
const F = (id: string, name: string) => ({ id, name, modifiedTime: '2026-12-07T10:00:00Z' });
const folder = [F('1', 'AVISO_X.jpg'), F('2', '07_ES_NOTICIA.designcraft'), F('3', 'AVISO_FERRETERIA.pdf'), F('4', 'foto.jpg')];
assert.deepEqual(adFiles(folder).map(f => f.name), ['AVISO_FERRETERIA.pdf', 'AVISO_X.jpg']);
assert.deepEqual(adFiles(null), []);
assert.deepEqual(pendingAds(folder, []).map(f => f.name), ['AVISO_FERRETERIA.pdf', 'AVISO_X.jpg']);
assert.deepEqual(pendingAds(folder, undefined).length, 2);
assert.deepEqual(pendingAds(folder, ['aviso_ferreteria.PDF']).map(f => f.name), ['AVISO_X.jpg'], 'se comparan por nombre de archivo, sin mayúsculas');
assert.deepEqual(pendingAds(folder, ['AVISO_X.jpg', 'AVISO_FERRETERIA.pdf']), []);
assert.deepEqual(pendingAds(folder, ['AVISO_VIEJO.pdf']).length, 2, 'un aviso registrado que ya no está en la carpeta no estorba');
assert.equal(pendingAdsText(0), ''); assert.equal(pendingAdsText(1), '1 aviso por colocar'); assert.equal(pendingAdsText(3), '3 avisos por colocar');

console.log('layoutMath.test.ts OK');

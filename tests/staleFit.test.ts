// Ajuste obsoleto como punto de partida, sin reajuste automático y "no proponer intertítulo si el problema era sobrante".
// Ejecutar: npx tsx tests/staleFit.test.ts
import assert from 'node:assert/strict';
import { applyFitToXml, fitMatches, shouldShowFit, fitStamp, paragraphSpans, textHash, type StoryFit } from '../utils/copyfit.ts';
import { adaptStaleFit, fitParaMeta, paragraphFacts } from '../utils/staleFit.ts';
import { DraftStore } from '../utils/pageEditor.ts';
import { proposalDeficit, deficitOf } from '../utils/fitSteps.ts';

const LONG = (n: number) => `Este es el párrafo número ${n} del cuerpo de la nota y tiene texto de sobra para ser candidato al ajuste tipográfico.`;
const psr = (style: string, text: string, tracking?: number) =>
  `<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/${style}"><CharacterStyleRange${tracking !== undefined ? ` Tracking="${tracking}"` : ''}><Content>${text}</Content></CharacterStyleRange></ParagraphStyleRange>`;
const story = (...p: string[]) => `<Story>${p.join('')}</Story>`;
const trackingsOf = (xml: string) => paragraphSpans(xml).map(([a, b]) => /Tracking="([^"]*)"/.exec(xml.slice(a, b))?.[1] ?? null);

// ---------- hechos por párrafo ----------
const base = story(psr('Cuerpo', LONG(1)), psr('Inter', 'Titulito'), psr('Cuerpo', LONG(2)), psr('Cuerpo', LONG(3)));
{
  const f = paragraphFacts(base);
  assert.deepEqual(f.map(x => x.candidate), [true, false, true, true], 'el intertítulo corto de otro estilo no es candidato');
  assert.equal(f[0].hash, textHash(LONG(1)));
  assert.equal(f[0].style, 'ParagraphStyle/Cuerpo');
}

// ---------- el ajuste guardado: uniforme -10 sobre base -15, retoque del párrafo 3 (-30) y keep en el 2 ----------
const fitBase: StoryFit = {
  hash: textHash('x'), tracking: { 0: -25, 2: -25, 3: -30 }, scale: { 0: 99, 2: 99, 3: 99 }, keep: { 2: [false, 2, 2] }, uniform: -10,
  ...fitParaMeta(base, { base: { 0: -15, 2: -15, 3: -15 } }),
};
assert.deepEqual(fitBase.paras, { 0: textHash(LONG(1)), 2: textHash(LONG(2)), 3: textHash(LONG(3)) });
assert.deepEqual(fitBase.styleBase, { 'ParagraphStyle/Cuerpo': -15 });

// texto sin cambios: todo igual
{
  const a = adaptStaleFit(fitBase, base);
  assert.deepEqual(a.tracking, { 0: -25, 2: -25, 3: -30 });
  assert.deepEqual(a.scale, { 0: 99, 2: 99, 3: 99 });
  assert.deepEqual(a.keep, { 2: [false, 2, 2] });
}
// se EDITA el párrafo 2 (mismo índice): uniforme+escala sí, retoque y keep no; el 3 conserva su retoque
{
  const edited = story(psr('Cuerpo', LONG(1)), psr('Inter', 'Titulito'), psr('Cuerpo', LONG(2) + ' Y una frase añadida.'), psr('Cuerpo', LONG(3)));
  const a = adaptStaleFit(fitBase, edited);
  assert.equal(a.tracking[2], -25, 'párrafo editado: base -15 + uniforme -10');
  assert.equal(a.tracking[3], -30, 'párrafo sin cambios: conserva su retoque');
  assert.equal(a.scale![2], 99, 'la escala siempre');
  assert.equal(a.keep, undefined, 'el keep era del párrafo editado: no se aplica');
}
// se INSERTA un párrafo al principio: los índices se desplazan y los retoques siguen a su texto (por hash, no por índice)
{
  const inserted = story(psr('Cuerpo', LONG(9)), psr('Cuerpo', LONG(1)), psr('Inter', 'Titulito'), psr('Cuerpo', LONG(2)), psr('Cuerpo', LONG(3)));
  const a = adaptStaleFit(fitBase, inserted);
  assert.deepEqual(a.tracking, { 0: -25, 1: -25, 3: -25, 4: -30 }, 'el nuevo (0) lleva solo el uniforme; el retoque de LONG(3) pasa del índice 3 al 4');
  assert.deepEqual(a.keep, { 3: [false, 2, 2] }, 'keep sigue al párrafo LONG(2)');
  assert.deepEqual(Object.keys(a.scale!).map(Number), [0, 1, 3, 4]);
}
// texto repetido: cada hash gasta un solo índice del ajuste
{
  const dup = story(psr('Cuerpo', LONG(3)), psr('Cuerpo', LONG(3)));
  const a = adaptStaleFit(fitBase, dup);
  assert.equal(a.tracking[0], -30, 'el primero toma el retoque'); assert.equal(a.tracking[1], -25, 'la copia, solo el uniforme');
}
// párrafo con tracking propio en el XML: la base es la suya
{
  const own = story(psr('Cuerpo', LONG(7), -5));
  assert.equal(adaptStaleFit(fitBase, own).tracking[0], -15, '-5 propio + uniforme -10');
}
// ajustes antiguos (sin hash por párrafo ni base por estilo): solo uniforme + escala, en todos los párrafos de cuerpo
{
  const old: StoryFit = { hash: 'viejo', tracking: { 0: -25, 2: -25, 3: -30 }, scale: { 0: 99, 2: 99, 3: 99 }, keep: { 2: [false, 2, 2] }, uniform: -10 };
  const a = adaptStaleFit(old, base);
  assert.deepEqual(a.tracking, { 0: -25, 2: -25, 3: -25 }, 'sin retoque por párrafo: el valor más frecuente (-25) = base -15 + uniforme -10');
  assert.deepEqual(a.scale, { 0: 99, 2: 99, 3: 99 });
  assert.equal(a.keep, undefined, 'sin identidad por párrafo no se aplica keep');
  // sin uniforme (ajuste antiguo solo de retoques): no se inventa tracking
  const noU: StoryFit = { hash: 'viejo', tracking: { 3: -30 } };
  assert.deepEqual(adaptStaleFit(noU, base).tracking, {});
}
// escala sola, sin tracking
{
  const sc: StoryFit = { hash: 'x', tracking: {}, scale: { 0: 101, 2: 101 } };
  const a = adaptStaleFit(sc, story(psr('Cuerpo', LONG(1)), psr('Cuerpo', LONG(5))));
  assert.deepEqual(a.scale, { 0: 101, 1: 101 }); assert.deepEqual(a.tracking, {});
}
// se escribe en el XML igual que un ajuste normal
{
  const edited = story(psr('Cuerpo', LONG(1) + ' más'), psr('Cuerpo', LONG(2)));
  const xml = applyFitToXml(edited, adaptStaleFit(fitBase, edited));
  assert.deepEqual(trackingsOf(xml), ['-25', '-25']);
  assert.match(xml, /HorizontalScale="99"/);
}

// ---------- DraftStore: ajuste vigente vs obsoleto ----------
{
  const st = new DraftStore({ T: 'uno dos' });
  st.setFit('T', { 0: -20 }, 'm', { uniform: -10 });
  assert.ok(st.getFit('T')); assert.equal(st.getStaleFit('T'), null, 'vigente: no es obsoleto');
  st.set('T', 'uno dos tres');
  assert.equal(st.getFit('T'), null, 'ya no casa'); assert.ok(st.getStaleFit('T'), 'pero se conserva como aproximación');
  st.set('T', '   ');
  assert.equal(st.getStaleFit('T'), null, 'texto vacío: nada que aproximar');
  st.set('T', 'uno dos');
  assert.ok(st.getFit('T'), 'si el texto vuelve a ser el mismo, el ajuste vuelve a valer');
  // ajuste restaurado de localStorage sin hash por párrafo
  const st2 = new DraftStore({ T: 'otro' }, { T: { hash: 'viejo', tracking: { 0: -20 }, uniform: -10, ...fitStamp() } });
  assert.ok(st2.getStaleFit('T'));
}

// ---------- no se propone intertítulo cuando el problema era sobrante ----------
{
  const m = (o: Partial<Record<string, number>>) => ({ holes: 0, overset: 0, overLines: 0, emptyLast: 0, cpl: 25, lastFill: 0.5, lines: 70, ...o }) as any;
  // sobraba texto (36 car.), tras Ajustar quedan líneas libres: no es "falta texto"
  assert.equal(proposalDeficit(m({ overset: 36, overLines: 2 }), m({ emptyLast: 1 })), null);
  assert.equal(proposalDeficit(m({ holes: 2 }), m({ emptyLast: 2 })), null, 'tampoco si el problema era un hueco');
  // si sigue sobrando, sí se propone (quitar intertítulo / IA)
  assert.equal(proposalDeficit(m({ overset: 90, overLines: 4 }), m({ overset: 30, overLines: 2 }))?.kind, 'over');
  // el problema de partida era "falta texto": sí se propone añadir
  assert.equal(proposalDeficit(m({ emptyLast: 3 }), m({ emptyLast: 3 }))?.kind, 'short');
  // sin `before` se comporta como deficitOf
  assert.deepEqual(proposalDeficit(undefined, m({ emptyLast: 1 })), deficitOf(m({ emptyLast: 1 })));
}
console.log('staleFit OK');

// ---------- el botón Ajustar se muestra con el ajuste desactualizado aunque la nota parezca cuadrar ----------
{
  const i = { state: 'fit' as const, hasGaps: false, eligible: true, hasFit: false, done: false };
  assert.equal(shouldShowFit(i), false, 'cuadra y sin ajuste previo: no hace falta');
  assert.equal(shouldShowFit({ ...i, stale: true }), true, 'ajuste desactualizado: visible');
  assert.equal(shouldShowFit({ ...i, stale: true, hasFit: true }), false);
  // sin llamadas al servidor: staleFit / PageEditor ya no importan nada de reajuste automático
  const { readFileSync } = await import('node:fs');
  for (const f of ['components/PageEditor.tsx', 'utils/typography.ts']) assert.doesNotMatch(readFileSync(new URL('../' + f, import.meta.url), 'utf8'), /AutoRefit|idml_auto_refit/, f);
}
console.log('staleFit OK');

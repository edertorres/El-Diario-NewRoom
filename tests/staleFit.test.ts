// Ajuste obsoleto como punto de partida, reajuste automático y "no proponer intertítulo si el problema era sobrante".
// Ejecutar: npx tsx tests/staleFit.test.ts
import assert from 'node:assert/strict';
import { applyFitToXml, fitMatches, fitStamp, paragraphSpans, textHash, type StoryFit } from '../utils/copyfit.ts';
import { adaptStaleFit, fitParaMeta, paragraphFacts } from '../utils/staleFit.ts';
import { AutoRefit } from '../utils/autoRefit.ts';
import { DraftStore } from '../utils/pageEditor.ts';
import { proposalDeficit, deficitOf } from '../utils/fitSteps.ts';
import { getAutoRefit, setAutoRefit } from '../utils/typography.ts';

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

// ---------- reajuste automático: disparo y cancelación (temporizador simulado) ----------
{
  let now = 0;
  const timers: Array<{ at: number; fn: () => void; id: number }> = [];
  let nextId = 1;
  const clock = {
    setTimer: (fn: () => void, ms: number) => { const t = { at: now + ms, fn, id: nextId++ }; timers.push(t); return t.id; },
    clearTimer: (h: unknown) => { const i = timers.findIndex(t => t.id === h); if (i >= 0) timers.splice(i, 1); },
    advance: (ms: number) => {
      const end = now + ms;
      for (;;) {
        const due = timers.filter(t => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.splice(timers.indexOf(due), 1); now = due.at; due.fn();
      }
      now = end;
    },
  };
  const state = { enabled: true, stale: new Set<string>(), text: {} as Record<string, string>, ready: true, busy: false };
  const runs: Array<{ key: string; sig: string; abort: () => boolean; resolve: () => void }> = [];
  const mk = () => new AutoRefit({
    delayMs: 4000, ...clock,
    enabled: () => state.enabled, isStale: k => state.stale.has(k), signature: k => state.text[k] ?? '',
    viewReady: () => state.ready, isBusy: () => state.busy,
    run: token => new Promise<void>(res => { runs.push({ key: token.key, sig: token.sig, abort: () => token.controller.signal.aborted, resolve: () => { state.stale.delete(token.key); res(); } }); }),
  });
  const flush = () => new Promise(r => setTimeout(r, 0));

  // no dispara hasta que pasan `delay` sin cambios; escribir de nuevo reinicia la espera
  let a = mk();
  state.stale.add('T1'); state.text.T1 = 'a';
  a.notify('T1');
  clock.advance(3000); assert.equal(runs.length, 0);
  state.text.T1 = 'ab'; a.notify('T1');
  clock.advance(3000); assert.equal(runs.length, 0, 'escribir reinició la espera');
  clock.advance(1000); assert.equal(runs.length, 1, 'a los 4 s sin cambios corre'); assert.equal(runs[0].sig, 'ab');
  // no en paralelo para la misma nota
  a.notify('T1'); a.ensure('T1'); clock.advance(10000); assert.equal(runs.length, 1, 'no lanza otro mientras corre');
  // si el redactor escribe mientras corre, se cancela
  state.text.T1 = 'abc'; a.notify('T1');
  assert.equal(runs[0].abort(), true, 'cancelado al escribir');
  runs[0].resolve(); state.stale.add('T1'); await flush();
  clock.advance(4000); assert.equal(runs.length, 2, 'tras cancelar se reprograma para el texto nuevo'); assert.equal(runs[1].sig, 'abc');
  runs[1].resolve(); await flush();
  clock.advance(60000); assert.equal(runs.length, 2, 'ya vigente: no corre más');
  a.dispose();

  // esperas: vista sin actualizar / Ajustar manual en curso
  runs.length = 0; a = mk(); state.stale.add('T1'); state.text.T1 = 'x'; state.ready = false;
  a.notify('T1'); clock.advance(4000); assert.equal(runs.length, 0, 'la vista aún no se actualizó');
  state.ready = true; clock.advance(2000); assert.equal(runs.length, 1, 'cuando la vista está al día, corre');
  runs[0].resolve(); await flush(); a.dispose();
  runs.length = 0; a = mk(); state.stale.add('T1'); state.text.T1 = 'y'; state.busy = true;
  a.notify('T1'); clock.advance(5000); assert.equal(runs.length, 0, 'hay un Ajustar manual en curso');
  state.busy = false; clock.advance(2000); assert.equal(runs.length, 1); runs[0].resolve(); await flush(); a.dispose();

  // una sola a la vez en total (el backend ya serializa: no se le apilan peticiones); la otra espera
  runs.length = 0; a = mk(); state.stale.add('T1'); state.stale.add('T2'); state.text.T1 = 'p'; state.text.T2 = 'q';
  a.notify('T1'); a.notify('T2'); clock.advance(4000);
  assert.equal(runs.length, 1, 'solo una nota a la vez'); runs[0].resolve(); await flush(); clock.advance(4000);
  assert.equal(runs.length, 2); assert.notEqual(runs[0].key, runs[1].key); runs[1].resolve(); await flush(); a.dispose();

  // desactivado: nunca; y un texto ya intentado (no mejoró) no se repite
  runs.length = 0; a = mk(); state.enabled = false; state.stale.add('T1'); state.text.T1 = 'z';
  a.notify('T1'); clock.advance(60000); assert.equal(runs.length, 0, 'desactivado'); state.enabled = true;
  a.notify('T1'); clock.advance(4000); assert.equal(runs.length, 1);
  runs[0].resolve(); state.stale.add('T1'); await flush(); // terminó pero la nota sigue obsoleta (no hubo mejora)
  clock.advance(60000); assert.equal(runs.length, 1, 'mismo texto: no hay bucle de reintentos'); a.dispose();
}
// ajuste de activación: activado por defecto
{
  const mem = new Map<string, string>();
  (globalThis as any).localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
  assert.equal(getAutoRefit(), true); setAutoRefit(false); assert.equal(getAutoRefit(), false); setAutoRefit(true); assert.equal(getAutoRefit(), true);
  delete (globalThis as any).localStorage;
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

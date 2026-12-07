// Pruebas de la generación del XML de historias para el editor "Escribir en la página" (misma lógica que la exportación).
// Ejecutar: npx tsx tests/storyXml.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { countText } from '../utils/pageEditor.ts';
import JSZip from 'jszip';
import { detectIntertitleRule } from '../utils/textMarkup.ts';

const dom = new JSDOM('<!doctype html><html></html>');
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, DOMParser: dom.window.DOMParser,
  XMLSerializer: dom.window.XMLSerializer, Element: dom.window.Element, Node: dom.window.Node,
});
(dom.window as any).JSZip = JSZip;

const main = async () => {
  const { IDMLEngine } = await import('../services/idmlEngine.ts');
  const buf = fs.readFileSync(new URL('../4.idml', import.meta.url));
  const file: any = { name: '4.idml', arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
  const engine = new IDMLEngine();
  const { stories } = await engine.loadFile(file);

  // 4.idml no trae GREP: se le añade al estilo de cuerpo dominante de TEXTO1 (`^.{1,40}$` -> estilo de carácter INTERTITULO)
  const t1 = stories.find((x: any) => x.scriptLabel === 'TEXTO1')!;
  const styles = (engine as any).styles;
  const pSel = (engine as any).dominantParagraphStyle(t1.paragraphs);
  assert.ok(pSel, 'estilo de cuerpo dominante de TEXTO1');
  assert.equal(t1.intertitleRule, null, 'sin GREP en la plantilla no hay intertítulos automáticos (aunque exista el estilo INTERTITULO)');
  const origGrep = styles[pSel].grep;
  styles[pSel].grep = [{ charStyle: 'CharacterStyle/INTERTITULO', expr: '^.{1,40}$' }];
  styles['CharacterStyle/INTERTITULO'] = { type: 'character', name: 'INTERTITULO', self: 'CharacterStyle/INTERTITULO', attributes: { FontStyle: 'Black' } };
  t1.intertitleRule = detectIntertitleRule(styles, pSel);
  assert.deepEqual(t1.intertitleRule, { expr: '^.{1,40}$', charStyle: 'INTERTITULO', max: 40 });

  const big0 = 'Un párrafo largo de relleno que no es corto ni parece un titular de ninguna clase en absoluto.';
  const xmls = engine.buildStoryXmls({
    texto1: `${big0}\n=Un intertítulo\n${big0}`,
    LEYENDA1: 'Texto de la leyenda @@ Foto: Archivo',
    SOBRANTES: 'x',
    NOEXISTE: 'y',
  });
  const paths = Object.keys(xmls);
  const byLabel = (l: string) => stories.find((s: any) => s.scriptLabel === l)!;
  assert.deepEqual(paths.sort(), [byLabel('TEXTO1').name, byLabel('LEYENDA1').name, byLabel('SOBRANTES').name].sort());
  for (const p of paths) assert.match(p, /^Stories\/Story_[A-Za-z0-9]+\.xml$/);

  const texto = xmls[byLabel('TEXTO1').name];
  assert.match(texto, /AppliedParagraphStyle="ParagraphStyle\/INTERTITULO/);
  assert.ok(texto.includes('>Un intertítulo<') && !texto.includes('**'));

  const ley = xmls[byLabel('LEYENDA1').name];
  assert.match(ley, /CharacterStyle\/CREDITOLEYENDA/);
  assert.ok(ley.includes('>Foto: Archivo<') && !ley.includes('@@'));
  assert.match(ley, /ZapfDingbats/); // la viñeta se conserva

  // No muta el estado del motor: llamarlo dos veces da lo mismo y el original no cambia
  assert.deepEqual(engine.buildStoryXmls({ texto1: `${big0}\n=Un intertítulo\n${big0}` })[byLabel('TEXTO1').name], texto);
  assert.ok(!byLabel('TEXTO1').originalXml.includes('Un intertítulo'));
  // --- marcos en blanco: se conserva la estructura no textual (viñetas ZapfDingbats, estilo de párrafo) ---
  for (const label of ['SUMARIO', 'LEYENDA1']) {
    const orig = byLabel(label);
    assert.match(orig.originalXml, /ZapfDingbats/);
    const blank = engine.buildStoryXmls({ [label]: '' })[orig.name];
    assert.match(blank, /ZapfDingbats/, `${label}: la viñeta se conserva con el marco vacío`);
    assert.match(blank, /<Content\/>|<Content><\/Content>/, `${label}: sin texto`);
    assert.equal((blank.match(/<ParagraphStyleRange/g) || []).length, 1, `${label}: un solo párrafo vacío`);
    const style = orig.originalXml.match(/<ParagraphStyleRange[^>]*AppliedParagraphStyle="([^"]*)"/)![1];
    assert.ok(blank.includes(`AppliedParagraphStyle="${style}"`), `${label}: conserva el estilo de párrafo`);
  }

  // --- salto de línea forzado (U+2028): va DENTRO del mismo párrafo, no lo parte (CREDITO PERIODISTA) ---
  const forced = engine.buildStoryXmls({ TEXTO1: 'Ana Pérez\u2028Diario del Otún' })[t1.name];
  assert.equal((forced.match(/<ParagraphStyleRange/g) || []).length, 1, 'un solo párrafo');
  assert.ok(forced.includes('Ana Pérez\u2028Diario del Otún'), 'U+2028 dentro del mismo <Content>');
  const two = engine.buildStoryXmls({ TEXTO1: 'Ana Pérez\nDiario del Otún' })[t1.name];
  assert.equal((two.match(/<ParagraphStyleRange/g) || []).length, 2, 'Intro normal = párrafo nuevo');

  // --- sintaxis nueva: negrita, "=", "\\", intertítulos automáticos y runts ---
    const big = 'Un párrafo largo de relleno que no es corto ni parece un titular de ninguna clase en absoluto.';
  const mk = (txt: string, avoid = false) => { engine.avoidRuntsOverride = avoid; try { return engine.buildStoryXmls({ TEXTO1: txt })[t1.name]; } finally { engine.avoidRuntsOverride = null; } };
  const countInter = (x: string) => (x.match(/<ParagraphStyleRange[^>]*AppliedParagraphStyle="ParagraphStyle\/INTERTITULO"/g) || []).length;
  {
    const x = mk(`${big}\n=Petro y la reforma\nEl sector rural pide ayuda\n\\Frase corta\n${big} con **negrita** y más.\n${big}`);
    assert.equal(countInter(x), 2, '"=" explícito + una línea que cumple el GREP; la escapada no');
    assert.ok(x.includes('>Petro y la reforma<') && x.includes('>El sector rural pide ayuda<'));
    assert.ok(x.includes('>Frase corta<') && !x.includes('\\Frase') && !x.includes('=Petro'), 'marcadores no impresos');
    assert.match(x, /FontStyle="Bold"[^>]*>\s*(<Properties>.*?<\/Properties>)?\s*<Content>negrita<\/Content>/s, 'negrita como tramo con FontStyle Bold');
    assert.ok(!x.includes('**'));
    // sin primera/última excepción: todas las líneas que cumplen el GREP son intertítulo
    assert.equal(countInter(mk(`Titular corto\n${big}\nOtro corto`)), 2);
    // dos negritas en un párrafo (una con espacio interno): ambas en Bold, sin asteriscos
    const two = mk(`${big}\nUno **dos** tres **cuatro ** cinco y un texto más largo para que no sea corto del todo.\n${big}`);
    assert.ok(!two.includes('**'));
    assert.equal((two.match(/FontStyle="Bold"/g) || []).length, 2);
    assert.ok(two.includes('>dos<') && two.includes('>cuatro<'));
    // `**` impar: queda como texto
    assert.ok(mk(`${big}\nUna **negrita sin cierre y un texto más largo que sobrepasa el límite.\n${big}`).includes('**negrita'));
  }
  {
    // plantilla SIN estilo de párrafo con el nombre del estilo de carácter del GREP: la línea se queda en el cuerpo
    const saved = styles['CharacterStyle/INTERTITULO'].name;
    t1.intertitleRule = { ...t1.intertitleRule, charStyle: 'SIN_ESTILO_ASI' };
    try {
      assert.equal(countInter(mk(`${big}\n=Petro y la reforma\n${big}`)), 0);
      assert.ok(mk(`${big}\n=Petro y la reforma\n${big}`).includes('>Petro y la reforma<'));
    } finally { t1.intertitleRule = detectIntertitleRule(styles, pSel); }
    // sin regla: "=" tampoco tiene destino, pero el marcador no se imprime
    const ruleSaved = t1.intertitleRule; t1.intertitleRule = null;
    try { assert.equal(countInter(mk(`${big}\nCorta frase\n${big}`)), 0); } finally { t1.intertitleRule = ruleSaved; }
  }
  {
    const on = mk(`${big}\nUna frase de cuerpo bastante más larga que termina en casa.\n${big}`, true);
    assert.ok(on.includes('en\u00A0casa.'), 'runt: NBSP entre las dos últimas palabras');
    const off = mk(`${big}\nUna frase de cuerpo bastante más larga que termina en casa.\n${big}`, false);
    assert.ok(!off.includes('\u00A0'));
    // última palabra del párrafo con NoBreak (solo con «evitar viudas» activo y solo en cuerpo)
    const nb = (x: string) => (x.match(/<CharacterStyleRange[^>]*NoBreak="true"[^>]*>(?:(?!<\/CharacterStyleRange>)[\s\S])*?<Content>([^<]*)<\/Content>/g) || []).map(m => /<Content>([^<]*)<\/Content>/.exec(m)![1]);
    const withNb = mk(`${big}\nUna frase de cuerpo bastante más larga que termina en pintoresco.\n${big}`, true);
    assert.deepEqual(nb(withNb), ['absoluto.', 'pintoresco.', 'absoluto.'], 'la última palabra de cada párrafo de cuerpo, en su propio tramo con NoBreak');
    const withGlue = mk(`${big}\nUna frase de cuerpo bastante más larga que termina en casita.\n${big}`, true);
    assert.ok(withGlue.includes('en\u00A0') && nb(withGlue).includes('casita.'), 'el NBSP del runt sigue y la última palabra lleva NoBreak');
    assert.deepEqual(nb(off), [], 'sin «evitar viudas»: sin NoBreak');
    assert.deepEqual(nb(mk(`${big}\n=Petro y la reforma agraria\n${big}`, true)), ['absoluto.', 'absoluto.'], 'los intertítulos no llevan NoBreak');
    assert.deepEqual(nb(mk(`${big} con **negrita finalizada**`, true)), ['finalizada'], 'negrita: solo la palabra final, sigue en negrita');
    assert.ok(/FontStyle="Bold"[^>]*NoBreak="true"|NoBreak="true"[^>]*FontStyle="Bold"/.test(mk(`${big} con **negrita finalizada**`, true)));
    // los intertítulos y títulos no llevan NBSP
    assert.ok(!mk(`${big}\n=Petro y la reforma agraria\n${big}`, true).includes('reforma\u00A0agraria'));
    // el texto (sin NBSP) cuenta igual
    assert.equal(countText('uno dos tres cuatro').words, countText('uno dos tres\u00A0cuatro').words);
  }

  // --- GREP de la plantilla (`^.{1,40}$` -> INTERTITULO): la línea escapada con "\\" se neutraliza (formato local de cuerpo) ---
  {
    styles['CharacterStyle/INTERTITULO'].attributes = { FontStyle: 'Black', Capitalization: 'AllCaps', FillColor: 'Color/Verde', Tracking: '15', AppliedFont: 'Ruda', Leading: '14' };
    {
      const x = engine.buildStoryXmls({ TEXTO1: `${big}\n\\Frase corta\n${big}` })[t1.name];
      const csrs = x.split('<CharacterStyleRange').slice(1);
      const of = (t: string) => csrs.find(c => c.includes(`>${t}<`))!;
      assert.match(of('Frase corta'), /FontStyle="Roman"/, 'toma el FontStyle del estilo de párrafo, no el del GREP');
      assert.match(of('Frase corta'), /Capitalization="Normal"/);
      assert.match(of('Frase corta'), /<Leading type="(unit|enumeration)">[^<]+<\/Leading>/);
      assert.match(of('Frase corta'), /<AppliedFont type="string">[^<]+<\/AppliedFont>/);
      assert.ok(!/FontStyle=/.test(csrs.find(c => c.includes('>Un párrafo largo'))!.split('<Content>')[0]), 'los párrafos largos no se tocan');
      // con negrita, la negrita manda sobre la neutralización
      const b = engine.buildStoryXmls({ TEXTO1: `${big}\n\\Solo **clave**\n${big}` })[t1.name];
      assert.match(b.split('<CharacterStyleRange').find(c => c.includes('>clave<'))!, /FontStyle="Bold"/);
      // un intertítulo real no se neutraliza
      const i = engine.buildStoryXmls({ TEXTO1: `${big}\n=Titular real\n${big}` })[t1.name];
      assert.ok(!/FontStyle="Roman"/.test(i.split('<CharacterStyleRange').find(c => c.includes('>Titular real<'))!));
    }
    styles[pSel].grep = origGrep; delete styles['CharacterStyle/INTERTITULO'];
  }

  // --- generateBlob: FOLIO/FECHA etiquetados sin texto explícito conservan el XML de la plantilla ---
  const folioStory = (engine as any).stories.get(t1.name) ?? Array.from((engine as any).stories.values()).find((x: any) => x.scriptLabel === 'TEXTO1');
  const savedXml = folioStory.originalXml;
  folioStory.originalXml = savedXml.replace(/AppliedParagraphStyle="ParagraphStyle\/[^"]*"/, 'AppliedParagraphStyle="ParagraphStyle/FOLIO"');
  const blob1 = await engine.generateBlob(stories.map((x: any) => ({ ...x, isModified: false })));
  const z1 = await JSZip.loadAsync(Buffer.from(await blob1.arrayBuffer()));
  assert.equal(await z1.file(t1.name)!.async('string'), folioStory.originalXml, 'FOLIO sin texto explícito: XML de la plantilla');
  const blob2 = await engine.generateBlob(stories.map((x: any) => (x.id === t1.id ? { ...x, content: '9 } cultura', isModified: true } : { ...x, isModified: false })));
  const z2 = await JSZip.loadAsync(Buffer.from(await blob2.arrayBuffer()));
  assert.ok((await z2.file(t1.name)!.async('string')).includes('9 } cultura'), 'con bloque explícito se usa su texto');
  // el resto de marcos etiquetados sin texto salen en blanco
  assert.ok(!(await z1.file(byLabel('TITULO1')?.name ?? byLabel('LEYENDA1').name)!.async('string')).includes('Foto: Archivo'));
  folioStory.originalXml = savedXml;
  console.log('storyXml OK');
};
main().catch(e => { console.error(e); process.exit(1); });

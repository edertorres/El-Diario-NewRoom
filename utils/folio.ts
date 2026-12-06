// Folio (fecha + sección + nº de página) de la plantilla IDML.
// Funciones puras: parseo de nombres de carpeta, formateo de fecha en español y edición
// del texto de las stories con ParagraphStyle FOLIO / FECHA sin tocar estilos ni atributos.

export interface FolioDate { y: number; m: number; d: number }
export interface FolioValues {
  date?: FolioDate | null;      // null/undefined = dejar la de la plantilla
  section?: string | null;
  pageNumber?: number | null;
}

export const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
export const WEEKDAYS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

const strip = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const MONTH_KEYS = MONTHS.map(strip).concat(['setiembre']);
const monthIndex = (name: string): number => {
  const k = strip(name);
  if (k === 'setiembre') return 8;
  return MONTH_KEYS.findIndex(m => m === k);
};

export const isValidDate = (y: number, m: number, d: number): boolean => {
  if (!(y >= 1900 && y <= 2200 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

const mk = (y: number, m: number, d: number): FolioDate | null => (isValidDate(y, m, d) ? { y, m, d } : null);

/** Extrae una fecha de un nombre de carpeta ("2026-12-05", "05/12/2026", "5 de diciembre de 2026", "Edición 2026-12-05"...). */
export function parseEditionDate(name: string | null | undefined): FolioDate | null {
  if (!name) return null;
  const s = name.trim();
  let m: RegExpMatchArray | null;
  // YYYY-MM-DD (separadores - _ . /)
  if ((m = s.match(/(?<!\d)(\d{4})[-_./](\d{1,2})[-_./](\d{1,2})(?!\d)/))) {
    const r = mk(+m[1], +m[2], +m[3]); if (r) return r;
  }
  // DD-MM-YYYY
  if ((m = s.match(/(?<!\d)(\d{1,2})[-_./](\d{1,2})[-_./](\d{4})(?!\d)/))) {
    const r = mk(+m[3], +m[2], +m[1]); if (r) return r;
  }
  // "5 de diciembre de 2026", "05 diciembre 2026", "5-dic-2026" no (sólo nombre completo)
  const monthRe = `(${MONTHS.map(strip).join('|')}|setiembre)`;
  const re = new RegExp(`(?<!\\d)(\\d{1,2})(?:\\s*(?:º|°|o))?[\\s_.-]+(?:de[\\s_.-]+)?${monthRe}[\\s_.,-]+(?:de[\\s_.-]+)?(\\d{4})(?!\\d)`, 'i');
  const stripped = strip(s);
  if ((m = stripped.match(re))) {
    const r = mk(+m[3], monthIndex(m[2]) + 1, +m[1]); if (r) return r;
  }
  // YYYYMMDD compacto
  if ((m = s.match(/(?<!\d)(\d{4})(\d{2})(\d{2})(?!\d)/))) {
    const r = mk(+m[1], +m[2], +m[3]); if (r) return r;
  }
  return null;
}

/** Nombre de carpeta de página -> sección limpia y nº de página si lo trae. */
export function parsePageFolder(name: string | null | undefined): { section: string | null; pageNumber: number | null } {
  if (!name) return { section: null, pageNumber: null };
  let s = name.replace(/_/g, ' ').trim();
  let pageNumber: number | null = null;
  const sepTail = '[\\s\\-–—:.)\\]]*';
  let m = s.match(new RegExp(`^(?:p[aá]g(?:ina)?\\.?|page|p)\\s*\\.?\\s*0*(\\d+)${sepTail}`, 'i'));
  if (!m) m = s.match(new RegExp(`^[\\[(]?0*(\\d+)${sepTail}`));
  if (m) {
    pageNumber = parseInt(m[1], 10);
    s = s.slice(m[0].length);
  } else {
    const t = s.match(/[\s\-–—:.(]+(?:p[aá]g(?:ina)?\.?\s*)?0*(\d{1,3})\)?$/i);
    if (t && t.index! > 0) { pageNumber = parseInt(t[1], 10); s = s.slice(0, t.index); }
  }
  s = s.replace(/^[\s\-–—:.)\]]+|[\s\-–—:.(\[]+$/g, '').replace(/\s+/g, ' ');
  if (!s || /^\d+$/.test(s) || parseEditionDate(s)) s = '';
  return { section: s || null, pageNumber: pageNumber != null && pageNumber > 0 ? pageNumber : null };
}

/** "viernes 5 de diciembre de 2026" */
export function formatSpanishDate(d: FolioDate): string {
  const wd = WEEKDAYS[new Date(Date.UTC(d.y, d.m - 1, d.d)).getUTCDay()];
  return `${wd} ${d.d} de ${MONTHS[d.m - 1]} de ${d.y}`;
}

export const dateToISO = (d: FolioDate | null | undefined): string =>
  d ? `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}` : '';
export const isoToDate = (iso: string): FolioDate | null => {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? mk(+m[1], +m[2], +m[3]) : null;
};

/** Conserva mayúsculas/minúsculas del texto original. */
export function matchCase(original: string, text: string): string {
  const letters = original.replace(/[^\p{L}]/gu, '');
  if (!letters) return text;
  if (letters === letters.toUpperCase() && letters.length > 1) return text.toUpperCase();
  if (letters === letters.toLowerCase()) return text.toLowerCase();
  const first = letters[0];
  if (first === first.toUpperCase() && letters.slice(1) === letters.slice(1).toLowerCase()) {
    return text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();
  }
  return text;
}

// ---------------- edición de texto ----------------
type Span = { start: number; end: number; text: string };

const DATE_RE = new RegExp(
  `(lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)\\s+(\\d{1,2})\\s+de\\s+(${MONTHS.map(strip).join('|')}|setiembre)\\s+de\\s+(\\d{4})`, 'i');

/** Localiza la fecha "<día> <d> de <mes> de <aaaa>" en el texto de una story FECHA. */
export function findDateSpan(text: string): { start: number; end: number; date: FolioDate | null } | null {
  const m = DATE_RE.exec(text);
  if (!m) return null;
  return { start: m.index, end: m.index + m[0].length, date: mk(+m[4], monthIndex(m[3]) + 1, +m[2]) };
}

const SEP = '[}{|]';
/** Localiza número y sección dentro del texto de folio ("3 } local", "FOLIO { 9"). */
export function findFolioSpans(text: string): { num: { start: number; end: number }; sec: { start: number; end: number } } | null {
  const tryRe = (re: RegExp, numIdx: number, secIdx: number) => {
    const m = re.exec(text);
    if (!m) return null;
    // offsets calculados a partir de los grupos anteriores (consecutivos, sin huecos)
    let pos = 0; const starts: number[] = [];
    for (let i = 1; i < m.length; i++) { starts[i] = pos; pos += (m[i] ?? '').length; }
    const sp = (i: number) => ({ start: starts[i], end: starts[i] + m[i].length });
    return { num: sp(numIdx), sec: sp(secIdx) };
  };
  // grupos consecutivos y sin huecos: 1=pre 2=num/sec 3=sep 4=sec/num 5=post
  return tryRe(new RegExp(`^(\\s*)(\\d+)(\\s*${SEP}\\s*)(\\S.*?)(\\s*)$`, 's'), 2, 4)
    ?? tryRe(new RegExp(`^(\\s*)(\\S.*?)(\\s*${SEP}\\s*)(\\d+)(\\s*)$`, 's'), 4, 2)
    ?? tryRe(/^(\s*)(\d+)(\s+)(\p{L}.*?)(\s*)$/su, 2, 4)
    ?? tryRe(/^(\s*)(\p{L}.*?)(\s+)(\d+)(\s*)$/su, 4, 2);
}

/** Aplica reemplazos (offsets sobre el texto concatenado) repartidos entre varios <Content>. */
export function applySpans(parts: string[], spans: Span[]): string[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const out: string[] = [];
  let a = 0;
  for (const part of parts) {
    const b = a + part.length;
    let res = '';
    let cur = a;
    for (const sp of sorted) {
      if (sp.end <= a || sp.start >= b) continue;
      const s = Math.max(sp.start, a), e = Math.min(sp.end, b);
      res += part.slice(cur - a, s - a);
      if (sp.start >= a) res += sp.text;   // el texto nuevo va en el primer <Content> afectado
      cur = e;
    }
    res += part.slice(cur - a);
    out.push(res);
    a = b;
  }
  return out;
}

const decodeXml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const encodeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const CONTENT_RE = /<Content>([^<]*)<\/Content>/g;
export const styleKind = (xml: string): 'FOLIO' | 'FECHA' | null => {
  const m = xml.match(/AppliedParagraphStyle="([^"]*)"/g);
  if (!m) return null;
  for (const a of m) {
    const last = a.slice(a.indexOf('"') + 1, -1).split(/[/]|%3a|:/i).pop()!.trim().toUpperCase();
    if (last === 'FOLIO' || last === 'FECHA') return last;
  }
  return null;
};

/** True si la historia (XML) es de folio/fecha: la rellena la función Folio, no el texto del usuario. */
export const isFolioStoryXml = (xml: string | undefined | null): boolean => !!xml && styleKind(xml) !== null;

/** Etiquetas (normalizadas) de las historias que rellena el Folio (estilo de párrafo FOLIO o FECHA). */
export const folioLabelSet = (stories: Array<{ scriptLabel?: string; originalXml?: string }>): Set<string> => {
  const out = new Set<string>();
  for (const s of stories) {
    const k = (s.scriptLabel ?? '').trim().replace(/\s+/g, '').toUpperCase();
    if (k && isFolioStoryXml(s.originalXml)) out.add(k);
  }
  return out;
};

const contentsOf = (xml: string): string[] => Array.from(xml.matchAll(CONTENT_RE), m => decodeXml(m[1]));

/** Edita una story (XML) FOLIO/FECHA. Devuelve el XML nuevo o null si no es de folio / no hay cambios. */
export function applyFolioToStoryXml(xml: string, v: FolioValues): string | null {
  const kind = styleKind(xml);
  if (!kind) return null;
  const parts = contentsOf(xml);
  const full = parts.join('');
  const spans: Span[] = [];
  if (kind === 'FECHA' && v.date) {
    const f = findDateSpan(full);
    if (f) {
      // token a token, para respetar los rangos de carácter (p.ej. "LUNES 8" en negrita) y el caso original
      const oldTokens = Array.from(full.slice(f.start, f.end).matchAll(/\S+/g));
      const newTokens = formatSpanishDate(v.date).split(' ');
      oldTokens.forEach((t, i) => {
        const start = f.start + t.index!;
        spans.push({ start, end: start + t[0].length, text: matchCase(t[0], newTokens[i]) });
      });
    }
  } else if (kind === 'FOLIO') {
    const f = findFolioSpans(full);
    if (f) {
      if (v.pageNumber != null) spans.push({ ...f.num, text: String(v.pageNumber) });
      if (v.section) spans.push({ ...f.sec, text: matchCase(full.slice(f.sec.start, f.sec.end), v.section) });
    }
  }
  if (!spans.length) return null;
  const next = applySpans(parts, spans);
  let i = 0;
  const out = xml.replace(CONTENT_RE, () => `<Content>${encodeXml(next[i++])}</Content>`);
  return out === xml ? null : out;
}

// ---------------- ancho del marco ----------------
// El texto nuevo puede ser más largo que el de la plantilla; si el TextFrame no crece, la story desborda
// y se pierde texto impreso. Sin métricas de fuente en el frontend (la fuente puede ni estar instalada),
// se estima: ancho nuevo = ancho útil viejo × (ancho relativo del texto nuevo / viejo) × margen. Como el
// ancho útil viejo es una cota superior del texto viejo, la estimación sólo peca de generosa. Nunca encoge.
const GROW_MARGIN = 1.08;
const NARROW = new Set([...' |!.,:;\'il1I']);
/** Ancho relativo aproximado de un texto (unidades arbitrarias: sólo importa el cociente). */
export function textWidthUnits(text: string): number {
  let w = 0;
  for (const ch of text) w += ch === ' ' ? 0.28 : NARROW.has(ch) ? 0.32 : /\d/.test(ch) ? 0.56 : /[{}]/.test(ch) ? 0.45 : 0.68;
  return w;
}

/** Alineación efectiva de la story: override en el ParagraphStyleRange o, si no, el estilo (y sus BasedOn). */
export function storyAlignment(storyXml: string, stylesXml: string): 'left' | 'right' | 'center' {
  const norm = (j: string | undefined) => (j && /Right/i.test(j) ? 'right' : j && /Center/i.test(j) ? 'center' : j && /Left|Justify/i.test(j) ? 'left' : null);
  const range = storyXml.match(/<ParagraphStyleRange\b[^>]*>/);
  const ov = range && norm(range[0].match(/\bJustification="([^"]*)"/)?.[1]);
  if (ov) return ov;
  let name = range?.[0].match(/AppliedParagraphStyle="([^"]*)"/)?.[1];
  for (let guard = 0; name && guard < 8; guard++) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = stylesXml.match(new RegExp(`<ParagraphStyle\\b[^>]*\\bSelf="${esc}"[^>]*>([\\s\\S]*?)</ParagraphStyle>`));
    if (!m) break;
    const j = norm(m[0].match(/^<ParagraphStyle\b[^>]*\bJustification="([^"]*)"/)?.[1]);
    if (j) return j;
    name = m[1].match(/<BasedOn[^>]*>([^<]*)</)?.[1];
  }
  return 'left';
}

/**
 * Ensancha el TextFrame de una story (en el XML de un spread) por el lado contrario a su alineación:
 * el borde alineado queda fijo. Sólo mueve los puntos del lado que crece. Devuelve el XML nuevo o null.
 */
export function growFrameInSpreadXml(spreadXml: string, storyId: string, factor: number, align: 'left' | 'right' | 'center'): string | null {
  if (!(factor > 1)) return null;
  const tag = new RegExp(`<TextFrame\\b[^>]*\\bParentStory="${storyId}"[^>]*>`).exec(spreadXml);
  if (!tag) return null;
  if (!/PreviousTextFrame="n"/.test(tag[0]) || !/NextTextFrame="n"/.test(tag[0])) return null;   // marco encadenado: no tocar
  const t = tag[0].match(/ItemTransform="([-\d.eE+]+) ([-\d.eE+]+) ([-\d.eE+]+) ([-\d.eE+]+) ([-\d.eE+]+) ([-\d.eE+]+)"/);
  const a = t ? +t[1] : 1;
  if (t && (Math.abs(+t[2]) > 1e-9 || Math.abs(+t[3]) > 1e-9 || !a)) return null;   // rotado/sesgado: no tocar
  const end = spreadXml.indexOf('</TextFrame>', tag.index);
  const bodyStart = tag.index + tag[0].length;
  let body = spreadXml.slice(bodyStart, end < 0 ? undefined : end);
  const arr = /<PathPointArray>[\s\S]*?<\/PathPointArray>/.exec(body);
  if (!arr) return null;
  const pts = Array.from(arr[0].matchAll(/Anchor="([-\d.eE+]+) ([-\d.eE+]+)"/g), m => +m[1]);
  if (pts.length < 2) return null;
  const minX = Math.min(...pts), maxX = Math.max(...pts);
  const width = maxX - minX;
  const insets = Array.from(body.matchAll(/<InsetSpacing\b[\s\S]*?<\/InsetSpacing>/g))[0]?.[0].match(/<ListItem[^>]*>([^<]*)</g)?.map(x => parseFloat(x.replace(/<[^>]*>/, ''))) ?? [];
  const inset = (insets[1] || 0) + (insets[3] || 0);
  const useful = Math.max(width - inset, 0);
  const delta = useful * factor * GROW_MARGIN + inset - width;
  if (!(delta > 0.01)) return null;
  // en coordenadas locales; con escala negativa en X el lado "derecho" local es el izquierdo del papel
  const rightSide = a > 0;
  // desplazamiento por borde: derecha fija -> crece el izquierdo; izquierda fija -> el derecho; centrado -> ambos
  const edges: Array<[number, number]> = align === 'center'
    ? [[minX, -delta / 2], [maxX, delta / 2]]
    : (align === 'right') === rightSide ? [[minX, -delta]] : [[maxX, delta]];
  const moved = arr[0].replace(/(Anchor|LeftDirection|RightDirection)="([-\d.eE+]+) ([-\d.eE+]+)"/g, (all, k, x, y) => {
    const e = edges.find(([ex]) => Math.abs(+x - ex) < 1e-6);
    return e ? `${k}="${+x + e[1]} ${y}"` : all;
  });
  body = body.replace(arr[0], () => moved)
    .replace(/(TextColumnFixedWidth=")([-\d.eE+]+)(")/, (_m, p1, w, p3) => `${p1}${+w + delta}${p3}`);
  return spreadXml.slice(0, bodyStart) + body + (end < 0 ? '' : spreadXml.slice(end));
}

/** Lee los valores actuales del folio en una lista de XML de stories. */
export function readFolioFromXmls(xmls: string[]): { date: FolioDate | null; section: string | null; pageNumber: number | null; found: boolean } {
  const res = { date: null as FolioDate | null, section: null as string | null, pageNumber: null as number | null, found: false };
  for (const xml of xmls) {
    const kind = styleKind(xml);
    if (!kind) continue;
    const full = contentsOf(xml).join('');
    if (kind === 'FECHA' && !res.date) {
      const f = findDateSpan(full);
      if (f) { res.date = f.date; res.found = true; }
    } else if (kind === 'FOLIO' && res.pageNumber == null) {
      const f = findFolioSpans(full);
      if (f) {
        res.pageNumber = parseInt(full.slice(f.num.start, f.num.end), 10);
        res.section = full.slice(f.sec.start, f.sec.end).trim() || null;
        res.found = true;
      }
    }
  }
  return res;
}

const storyNames = (zip: any): string[] => Object.keys(zip.files).filter(n => /(^|\/)Stories\/[^/]+\.xml$/i.test(n));

/** Aplica el folio sobre un zip JSZip (muta el zip). Devuelve cuántas stories cambió. */
export async function applyFolio(zip: any, v: FolioValues): Promise<number> {
  if (!v.date && !v.section && v.pageNumber == null) return 0;
  let n = 0;
  const grow: Array<{ id: string; factor: number; align: 'left' | 'right' | 'center' }> = [];
  const stylesFile = zip.file(/(^|\/)Resources\/Styles\.xml$/i)[0];
  const styles: string = stylesFile ? await stylesFile.async('string') : '';
  for (const name of storyNames(zip)) {
    const xml: string = await zip.file(name).async('string');
    if (!/ParagraphStyle\//.test(xml) || !/FOLIO|FECHA/i.test(xml)) continue;
    const out = applyFolioToStoryXml(xml, v);
    if (!out) continue;
    zip.file(name, out); n++;
    const id = xml.match(/<Story\b[^>]*\bSelf="([^"]*)"/)?.[1];
    const factor = textWidthUnits(contentsOf(out).join('')) / (textWidthUnits(contentsOf(xml).join('')) || 1);
    if (id && factor > 1) grow.push({ id, factor, align: storyAlignment(xml, styles) });
  }
  // el marco debe seguir cabiendo el texto nuevo (sólo crece, por el lado contrario a la alineación)
  if (grow.length) {
    for (const sp of Object.keys(zip.files).filter(f => /(^|\/)(Master)?Spreads\/[^/]+\.xml$/i.test(f))) {
      let xml: string = await zip.file(sp).async('string');
      let dirty = false;
      for (const g of grow) {
        const r = growFrameInSpreadXml(xml, g.id, g.factor, g.align);
        if (r) { xml = r; dirty = true; }
      }
      if (dirty) zip.file(sp, xml);
    }
  }
  return n;
}

export async function readFolio(zip: any) {
  const xmls: string[] = [];
  for (const name of storyNames(zip)) {
    const xml: string = await zip.file(name).async('string');
    if (/FOLIO|FECHA/i.test(xml)) xmls.push(xml);
  }
  return readFolioFromXmls(xmls);
}

/** Folio sugerido a partir de la ruta "Edición > Página" elegida al subir. */
export function folioFromFolderPath(folderPath: string | null | undefined, templateFolio?: { pageNumber: number | null }) {
  const parts = (folderPath || '').split(/\s>\s/).map(s => s.trim()).filter(Boolean);
  const edition = parts.length >= 2 ? parts[0] : (parts.length === 1 ? parts[0] : '');
  const page = parts.length >= 2 ? parts[parts.length - 1] : '';
  const date = parseEditionDate(edition);
  const p = parsePageFolder(page);
  return {
    date, section: p.section,
    pageNumber: p.pageNumber ?? templateFolio?.pageNumber ?? null,
    warnings: [
      ...(date ? [] : [`No se pudo leer la fecha de la carpeta de edición "${edition}"; se mantiene la de la plantilla.`]),
      ...(p.section ? [] : [`No se pudo leer la sección de la carpeta de página "${page}"; se mantiene la de la plantilla.`]),
    ],
  };
}

/** Estado editable del folio en la UI (cadenas vacías = conservar lo de la plantilla). */
export interface FolioForm { date: string; section: string; page: string }
export const emptyFolioForm: FolioForm = { date: '', section: '', page: '' };

export function folioFormToValues(f: FolioForm | null | undefined): FolioValues | null {
  if (!f) return null;
  const date = isoToDate(f.date);
  const section = f.section.trim() || null;
  const n = parseInt(f.page, 10);
  const pageNumber = Number.isFinite(n) && n > 0 ? n : null;
  return date || section || pageNumber != null ? { date, section, pageNumber } : null;
}

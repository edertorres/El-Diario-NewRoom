/**
 * Ajustar, escalones B y C (lógica pura; la interfaz está en components/FitProposals.tsx y components/PageEditor.tsx).
 *
 *  - Escalón B: un intertítulo como recurso (cada uno cuesta ~2 líneas). Si aún FALTA texto se propone AÑADIR uno (punto
 *    entre párrafos, lejos de otros y de los extremos, preferible en una columna que no tenga; el texto lo escribe la IA a
 *    partir del párrafo siguiente o el redactor); si aún SOBRA se propone QUITAR el menos necesario.
 *  - Escalón C: la IA propone cambios párrafo a párrafo (recortar o ampliar una frase) con la medida exacta de lo que
 *    sobra o falta; se devuelven cambios estructurados (párrafo, original, propuesto) que el redactor acepta o rechaza uno
 *    a uno. Respeta el marcado: `**negrita**`, `=intertítulo`, `\no-intertítulo`, `@@` crédito y U+2028.
 *
 * Todo son PROPUESTAS sobre el texto del redactor: nunca se aplican solas.
 */
import { parseMarkup, type IntertitleRule } from './textMarkup';
import type { CopyfitMetrics } from './copyfit';

/** Párrafo de cuerpo mínimo para colocar un intertítulo tras él / delante de él. */
export const MIN_PARA_FOR_INTERTITLE = 80;

const lineList = (text: string) => (text ?? '').split(/\r?\n/);

// --------------------------------------------------------------------------- //
// Qué hace falta tras el escalón A
// --------------------------------------------------------------------------- //

export interface Deficit {
    kind: 'short' | 'over';
    /** Líneas (redondeadas, ≥ 1) que faltan o sobran. */
    lines: number;
    /** Caracteres (aprox.) que faltan o sobran. */
    chars: number;
}

/** Lo que aún falta o sobra tras Ajustar, con la medida del render (null si cuadra). `holes` sin sobrante ni vacío no es déficit de texto. */
export const deficitOf = (m: Pick<CopyfitMetrics, 'overset' | 'overLines' | 'emptyLast' | 'cpl' | 'lastFill'> | undefined | null): Deficit | null => {
    if (!m) return null;
    const cpl = m.cpl && m.cpl > 0 ? m.cpl : 35;
    if (m.overset > 0) return { kind: 'over', lines: Math.max(1, m.overLines || Math.ceil(m.overset / cpl)), chars: m.overset };
    if (m.emptyLast > 0) {
        const chars = Math.round(((m.emptyLast - 0.5) + (1 - (m.lastFill ?? 0.5))) * cpl);
        return { kind: 'short', lines: m.emptyLast, chars: Math.max(1, chars) };
    }
    return null;
};

/**
 * Déficit que justifica proponer el escalón B/C tras Ajustar. Si el problema de partida era SOBRANTE o HUECO (`before`) y tras el
 * escalón A ya no sobra texto, las líneas libres que queden al pie son aire de más, no "falta de texto": no se propone añadir un
 * intertítulo ni ampliar con IA (el mensaje del backend ya lo cuenta en neutro). Sin `before` se comporta como `deficitOf`.
 */
export const proposalDeficit = (
    before: Pick<CopyfitMetrics, 'overset' | 'holes'> | undefined | null,
    after: Pick<CopyfitMetrics, 'overset' | 'overLines' | 'emptyLast' | 'cpl' | 'lastFill'> | undefined | null,
): Deficit | null => {
    const d = deficitOf(after);
    if (d && d.kind === 'short' && before && (before.overset > 0 || before.holes > 0)) return null;
    return d;
};

/** "Faltan ~2 líneas: ¿añadir un intertítulo?" / "Sobran ~3 líneas: la IA propone recortes". */
export const deficitMessage = (d: Deficit, step: 'inter' | 'ai' | 'manual', hasAi = true): string => {
    const n = `~${d.lines} ${d.lines === 1 ? 'línea' : 'líneas'}`;
    if (d.kind === 'short') {
        return step === 'inter' ? `Faltan ${n}: ¿añadir un intertítulo?`
            : step === 'ai' ? `Faltan ${n}: la IA propone ampliaciones.`
                : `Faltan ${n}: añade texto (no hay clave de IA para proponerlo).`;
    }
    return step === 'inter' ? `Sobran ${n}: ¿quitar un intertítulo?`
        : step === 'ai' ? `Sobran ${n}: la IA propone recortes.`
            : `Sobran ${n}: corta texto${hasAi ? '' : ' (no hay clave de IA para proponer recortes)'}.`;
};

/** Líneas que necesita el texto (`need` del backend, o calculado con las métricas). */
export const needOf = (m: CopyfitMetrics): number => m.need ?? (m.lines + m.overLines - m.emptyLast);

/** Líneas que gana (+) o pierde (−) el texto con la variante respecto al actual (ambos tras Ajustar). */
export const linesDelta = (current: CopyfitMetrics, variant: CopyfitMetrics): number => needOf(variant) - needOf(current);

/** ¿Tras el cambio cuadra? (ni huecos, ni sobrante, ni vacío al pie). */
export const fitsAfter = (m: CopyfitMetrics): boolean => m.holes === 0 && m.overset === 0 && m.emptyLast === 0;

// --------------------------------------------------------------------------- //
// Escalón B: intertítulos
// --------------------------------------------------------------------------- //

export interface IntertitleSpot {
    /** Índice (en `text.split(/\r?\n/)`) de la línea tras la que se inserta el intertítulo. */
    afterLine: number;
    /** Línea del párrafo siguiente (el que el intertítulo encabeza) y su texto visible. */
    nextLine: number;
    nextText: string;
    /** Posición relativa (0-1) en el texto y columna (0-based) aproximada. */
    frac: number;
    column: number;
}

interface Para { kind: 'body' | 'intertitle' | 'table'; lineIndex: number; text: string; start: number; end: number }

/** Párrafos del texto con su posición acumulada (en caracteres visibles), para estimar la columna a la que caen. */
const paragraphsOf = (text: string, rule?: IntertitleRule | null): { paras: Para[]; total: number } => {
    const paras: Para[] = [];
    let acc = 0;
    for (const l of parseMarkup(text, { rule })) {
        const len = Array.from(l.text).length + 1;
        paras.push({ kind: l.kind, lineIndex: l.lineIndex, text: l.text, start: acc, end: acc + len });
        acc += len;
    }
    return { paras, total: Math.max(1, acc) };
};

const colOf = (frac: number, columns: number) => Math.max(0, Math.min(columns - 1, Math.floor(frac * columns)));

/**
 * Mejor punto para AÑADIR un intertítulo: entre dos párrafos de cuerpo (nunca al inicio ni al final ni pegado a otro
 * intertítulo), lo más lejos posible de los intertítulos existentes y, si es posible, en una columna que aún no tenga.
 * `columns`: columnas totales de la historia (para repartir). null si no hay un punto razonable.
 */
export const chooseIntertitleSpot = (text: string, rule: IntertitleRule | null | undefined, columns = 1): IntertitleSpot | null => {
    const { paras, total } = paragraphsOf(text, rule);
    const cols = Math.max(1, Math.floor(columns || 1));
    const marks = paras.filter(p => p.kind === 'intertitle').map(p => (p.start + p.end) / 2 / total);
    const used = new Set(marks.map(f => colOf(f, cols)));
    let best: { spot: IntertitleSpot; score: number } | null = null;
    for (let k = 0; k + 1 < paras.length; k++) {
        const a = paras[k], b = paras[k + 1];
        if (a.kind !== 'body' || b.kind !== 'body' || b.text.length < MIN_PARA_FOR_INTERTITLE) continue;
        const frac = a.end / total;
        const dist = marks.length ? Math.min(...marks.map(m => Math.abs(m - frac))) : 0.5;
        const column = colOf(frac, cols);
        // punto alejado de los intertítulos (hasta 0,5), en una columna libre (+0,2) y hacia el centro de su columna (el intertítulo no queda pegado al pie)
        const within = (frac * cols) - Math.floor(frac * cols);
        const score = Math.min(dist, 0.5) + (used.has(column) ? 0 : 0.2) - 0.1 * Math.abs(within - 0.5) - 0.05 * Math.abs(frac - 0.5);
        if (!best || score > best.score) best = { score, spot: { afterLine: a.lineIndex, nextLine: b.lineIndex, nextText: b.text, frac, column } };
    }
    return best?.spot ?? null;
};

/** Inserta `=Título` tras la línea `afterLine`. */
export const insertIntertitle = (text: string, afterLine: number, title: string): string => {
    const lines = lineList(text);
    lines.splice(Math.min(lines.length, afterLine + 1), 0, `=${title.trim()}`);
    return lines.join('\n');
};

export interface IntertitleCandidate { lineIndex: number; text: string; frac: number; column: number }

/** Intertítulos del texto (explícitos con "=" y automáticos por el GREP de la plantilla). */
export const listIntertitles = (text: string, rule: IntertitleRule | null | undefined, columns = 1): IntertitleCandidate[] => {
    const { paras, total } = paragraphsOf(text, rule);
    return paras.filter(p => p.kind === 'intertitle').map(p => {
        const frac = (p.start + p.end) / 2 / total;
        return { lineIndex: p.lineIndex, text: p.text, frac, column: colOf(frac, Math.max(1, Math.floor(columns || 1))) };
    });
};

/**
 * Intertítulo menos necesario para QUITAR: el más cercano a otro intertítulo y, a igualdad, el de la columna con más
 * intertítulos. Con uno solo se propone ese. null si no hay ninguno.
 */
export const chooseIntertitleToRemove = (text: string, rule: IntertitleRule | null | undefined, columns = 1): IntertitleCandidate | null => {
    const list = listIntertitles(text, rule, columns);
    if (list.length === 0) return null;
    const perCol = new Map<number, number>();
    for (const c of list) perCol.set(c.column, (perCol.get(c.column) ?? 0) + 1);
    let best: { c: IntertitleCandidate; score: number } | null = null;
    for (const c of list) {
        const dist = list.length > 1 ? Math.min(...list.filter(o => o !== c).map(o => Math.abs(o.frac - c.frac))) : 1;
        const score = -dist + 0.05 * (perCol.get(c.column) ?? 0);
        if (!best || score > best.score) best = { c, score };
    }
    return best!.c;
};

/** Quita la línea (con su salto). */
export const removeLine = (text: string, lineIndex: number): string => {
    const lines = lineList(text);
    if (lineIndex < 0 || lineIndex >= lines.length) return text;
    lines.splice(lineIndex, 1);
    return lines.join('\n');
};

export interface InterPromptInput { paragraph: string; max: number; tone?: string; glossary?: string }

/** Prompt para el texto de un intertítulo a partir del párrafo que encabeza. */
export const buildIntertitlePrompt = (p: InterPromptInput): string => [
    'Eres un editor de prensa. Escribe UN intertítulo para el párrafo siguiente.',
    '',
    `Tono de voz: ${p.tone?.trim() || 'Profesional y preciso'}`,
    `Glosario/Reglas: ${p.glossary?.trim() || 'Ninguna'}`,
    '',
    'Párrafo:',
    '<<<',
    p.paragraph.trim(),
    '>>>',
    '',
    `- Máximo ${p.max} caracteres (cuenta espacios). Mejor entre ${Math.max(8, Math.round(p.max * 0.4))} y ${Math.round(p.max * 0.85)}.`,
    '- Resume la idea del párrafo con las palabras del propio texto; no inventes datos.',
    '- Sin punto final, sin comillas, sin markdown, sin prefijos como "=" ni "Intertítulo:".',
    '- En español. Devuelve ÚNICAMENTE el intertítulo.',
].join('\n');

/** Limpia la respuesta de la IA a un intertítulo válido (una línea, sin marcas y no más larga que `max`; '' si no sirve). */
export const cleanIntertitle = (raw: string, max: number): string => {
    let t = (raw ?? '').split(/\r?\n/).map(s => s.trim()).find(s => s && !s.startsWith('```')) ?? '';
    t = t.replace(/^[=\\#\-*\s]+/, '').replace(/^(?:intert[ií]tulo|t[ií]tulo)\s*:\s*/i, '').replace(/\*\*/g, '');
    t = t.replace(/^["“«'‘]+|["”»'’]+$/g, '').replace(/[.:;,\s]+$/, '').trim();
    if (Array.from(t).length > max) {
        const cut = Array.from(t).slice(0, max).join('');
        const sp = cut.lastIndexOf(' ');
        t = (sp > max * 0.5 ? cut.slice(0, sp) : cut).replace(/[.:;,\s]+$/, '').trim();
    }
    return t;
};

/** Texto de relleno para previsualizar el intertítulo cuando no hay IA (el redactor lo escribe después). */
export const placeholderTitle = (max: number | null | undefined): string => {
    const t = 'Título del intertítulo';
    return max && max < t.length ? t.slice(0, Math.max(3, max)) : t;
};

// --------------------------------------------------------------------------- //
// Escalón C: cambios por párrafo con IA
// --------------------------------------------------------------------------- //

export interface AiChange {
    /** Índice de línea (0-based, en `text.split(/\r?\n/)`) del párrafo. */
    paragraph: number;
    /** Frase o tramo EXACTO del párrafo que se cambia. */
    original: string;
    proposed: string;
}

export type AiMode = 'cut' | 'add';

export interface CutsPromptInput {
    text: string;
    mode: AiMode;
    /** Caracteres que hay que quitar (cut) o añadir (add), aprox., y líneas equivalentes. */
    chars: number;
    lines: number;
    rule?: IntertitleRule | null;
    tone?: string;
    glossary?: string;
}

/** Líneas del texto que son párrafos de cuerpo editables por la IA (con su índice de línea). */
export const editableParagraphs = (text: string, rule?: IntertitleRule | null): Array<{ line: number; text: string }> =>
    parseMarkup(text, { rule }).filter(l => l.kind === 'body' && !l.escaped && Array.from(l.text).length >= 40).map(l => ({ line: l.lineIndex, text: lineList(text)[l.lineIndex].trim() }));

/** Prompt de "a medida exacta": cambios estructurados párrafo a párrafo. */
export const buildCutsPrompt = (p: CutsPromptInput): string => {
    const paras = editableParagraphs(p.text, p.rule);
    const n = `${p.chars} caracteres (~${p.lines} ${p.lines === 1 ? 'línea' : 'líneas'})`;
    return [
        'Eres un editor de textos para publicaciones impresas. Ajusta el texto a la medida EXACTA del marco con cambios pequeños.',
        '',
        `Tono de voz: ${p.tone?.trim() || 'Profesional y preciso'}`,
        `Glosario/Reglas: ${p.glossary?.trim() || 'Ninguna'}`,
        '',
        p.mode === 'cut'
            ? `Hay que QUITAR unos ${n} del texto. Propón recortes: elimina frases prescindibles o condensa la redacción de una frase.`
            : `Hay que AÑADIR unos ${n} al texto. Propón ampliaciones: una frase de contexto o un matiz de redacción con lo que el texto YA dice.`,
        p.mode === 'add' ? '- NO inventes datos, cifras, nombres, citas ni hechos nuevos: solo reformula o amplía con lo ya dicho.' : '- Conserva el sentido, los datos, los nombres propios y las cifras.',
        '- Haz pocos cambios (los mínimos que sumen la medida), repartidos en párrafos distintos si es posible.',
        '- "original" debe ser un tramo EXACTO (copiado carácter a carácter) de UNA línea; "proposed" lo sustituye en esa línea.',
        '- Conserva el marcado: **negrita** (mismos pares), "@@", y el carácter de salto de línea forzado si aparece. No añadas "=" ni "\\".',
        '- Escribe en español. No cambies las líneas de intertítulo.',
        '',
        'Líneas del texto (formato [número de línea] texto):',
        '<<<',
        ...paras.map(x => `[${x.line}] ${x.text}`),
        '>>>',
        '',
        'Devuelve ÚNICAMENTE un JSON, sin explicaciones ni markdown:',
        '{"changes":[{"paragraph":<número de línea>,"original":"<tramo exacto>","proposed":"<tramo nuevo>"}]}',
    ].join('\n');
};

/** Primer objeto/array JSON equilibrado del texto (tolera vallas de código y texto alrededor). */
const firstJson = (raw: string): unknown => {
    const t = (raw ?? '').replace(/```(?:json)?/gi, '');
    for (let i = 0; i < t.length; i++) {
        const open = t[i];
        if (open !== '{' && open !== '[') continue;
        const close = open === '{' ? '}' : ']';
        let depth = 0, inStr = false, esc = false;
        for (let j = i; j < t.length; j++) {
            const c = t[j];
            if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
            if (c === '"') inStr = true;
            else if (c === open) depth++;
            else if (c === close && --depth === 0) {
                try { return JSON.parse(t.slice(i, j + 1)); } catch { break; }
            }
        }
    }
    return null;
};

/** Cambios de la respuesta de la IA: `{changes:[...]}` o un array. Descarta los que no tienen la forma esperada. */
export const parseAiChanges = (raw: string): AiChange[] => {
    const j: any = firstJson(raw);
    const arr: any[] = Array.isArray(j) ? j : Array.isArray(j?.changes) ? j.changes : [];
    const out: AiChange[] = [];
    for (const c of arr) {
        const para = typeof c?.paragraph === 'string' ? parseInt(c.paragraph.replace(/\D/g, ''), 10) : c?.paragraph;
        if (!Number.isInteger(para) || para < 0 || typeof c?.original !== 'string' || typeof c?.proposed !== 'string' || !c.original.trim()) continue;
        out.push({ paragraph: para, original: c.original, proposed: c.proposed });
    }
    return out;
};

const count = (s: string, sub: string) => s.split(sub).length - 1;
const numbers = (s: string) => new Set(s.match(/\d+(?:[.,]\d+)*/g) ?? []);

/**
 * ¿Se puede aplicar el cambio sin romper el texto? El tramo original existe en su línea; el cambio va en el sentido pedido (más
 * corto / más largo); no toca intertítulos ni pierde el marcado (`**`, `@@`, U+2028); no mete saltos de línea; y en ampliaciones
 * no aparecen cifras que el texto no tenga (sin inventar datos).
 */
export const validateChange = (text: string, c: AiChange, mode: AiMode): { ok: boolean; reason?: string } => {
    const lines = lineList(text);
    const line = lines[c.paragraph];
    if (line == null) return { ok: false, reason: 'El párrafo no existe.' };
    const t = line.trim();
    if (t.startsWith('=') || t.startsWith('\\')) return { ok: false, reason: 'Es un intertítulo o una línea marcada: no se toca.' };
    if (!line.includes(c.original)) return { ok: false, reason: 'El tramo original no está en el párrafo.' };
    if (c.original === c.proposed) return { ok: false, reason: 'No cambia nada.' };
    if (/[\r\n]/.test(c.proposed)) return { ok: false, reason: 'No puede contener saltos de línea.' };
    for (const mk of ['**', '@@', '\u2028']) if (count(c.original, mk) !== count(c.proposed, mk)) return { ok: false, reason: `Cambia el marcado (${mk === '\u2028' ? 'salto de línea forzado' : mk}).` };
    if (/^[=\\]/.test(c.proposed.trim()) && line.indexOf(c.original) === 0) return { ok: false, reason: 'Añade marcado de intertítulo.' };
    const a = Array.from(c.original).length, b = Array.from(c.proposed).length;
    if (mode === 'cut' && b >= a) return { ok: false, reason: 'No recorta.' };
    if (mode === 'add' && b <= a) return { ok: false, reason: 'No amplía.' };
    if (mode === 'add') {
        const known = numbers(text);
        for (const n of numbers(c.proposed)) if (!known.has(n)) return { ok: false, reason: `Introduce una cifra nueva (${n}).` };
    }
    return { ok: true };
};

/** Cambios válidos y descartados (con motivo). */
export const splitValidChanges = (text: string, changes: AiChange[], mode: AiMode): { valid: AiChange[]; dropped: Array<{ change: AiChange; reason: string }> } => {
    const valid: AiChange[] = [], dropped: Array<{ change: AiChange; reason: string }> = [];
    for (const c of changes) {
        const v = validateChange(text, c, mode);
        if (v.ok) valid.push(c); else dropped.push({ change: c, reason: v.reason ?? '' });
    }
    return { valid, dropped };
};

/** Aplica los cambios al texto (sustituye la primera aparición del tramo original en su línea). Devuelve el texto y cuántos se aplicaron. */
export const applyChanges = (text: string, changes: AiChange[]): { text: string; applied: number } => {
    const lines = lineList(text);
    let applied = 0;
    for (const c of changes) {
        const line = lines[c.paragraph];
        if (line == null) continue;
        const at = line.indexOf(c.original);
        if (at < 0) continue;
        lines[c.paragraph] = line.slice(0, at) + c.proposed + line.slice(at + c.original.length);
        applied++;
    }
    return { text: lines.join('\n'), applied };
};

/** Diferencia de caracteres de los cambios (− recortan, + amplían). */
export const changesDelta = (changes: AiChange[]): number =>
    changes.reduce((s, c) => s + Array.from(c.proposed).length - Array.from(c.original).length, 0);

/** Diff mínimo entre el tramo original y el propuesto: prefijo y sufijo comunes, y lo que cambia en medio. */
export const diffSpan = (a: string, b: string): { prefix: string; del: string; add: string; suffix: string } => {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    let j = 0;
    while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
    return { prefix: a.slice(0, i), del: a.slice(i, a.length - j), add: b.slice(i, b.length - j), suffix: a.slice(a.length - j) };
};

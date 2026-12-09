import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, Lock, Sparkles, X } from 'lucide-react';
import type { AiConfig } from '../services/gemini';
import { CountStatus, breakLabel, breakTitle, fromDisplayText, gapLabel, tableOversetLabel } from '../utils/pageEditor';
import type { FrameBreak } from '../types';
import { handleLineBreakKey, handleTablePaste } from '../utils/domText';
import type { OversetView } from '../utils/overset';
import type { IntertitleRule } from '../utils/textMarkup';
import type { BalanceHint } from '../utils/copyfit';
import { OversetTextarea } from './OversetTextarea';
import { TableGrid } from './TableGrid';
import { AiAdjust, FitBox, FitState, MarkupButtons, MarkupNotes, Meter, OversetNote } from './FrameControls';

export interface GalleyOption { label: string; /** Texto del selector: "TEXTO1 · pág. 2". */ text: string }

interface GalleyProps {
    label: string;
    options: GalleyOption[];
    onSelectLabel: (label: string) => void;
    onClose: () => void;
    text: string;
    onTextChange: (text: string) => void;
    /** Texto de ejemplo de la plantilla (gris, solo con el marco vacío; nunca es contenido). */
    placeholder?: string;
    /** Marco de un solo párrafo con salto forzado: Intro inserta U+2028. */
    forcedBreak?: boolean;
    status: CountStatus;
    overset?: OversetView | null;
    fillThreshold: number;
    aiConfig?: AiConfig;
    intertitleRule?: IntertitleRule | null;
    gaps?: Array<{ column: number; lines: number; frameId: number }>;
    /** Filas de la tabla del texto que no caben en el marco (último render); 0/undefined = caben. */
    tableOverset?: number;
    /** Viudas, huérfanas y sílabas sueltas del último render (solo notas de cuerpo). */
    breaks?: FrameBreak[];
    /** El texto cambió desde ese render: las líneas sueltas son aproximadas (≈). */
    breaksApprox?: boolean;
    /** "Ajustar" (tracking por párrafo): solo en historias de cuerpo. */
    fit?: FitState;
    /** Pocas palabras para cuadrar las columnas (junto al contador). */
    balanceHint?: BalanceHint | null;
    /** Otra persona tiene la nota ("En uso por Ana"): solo lectura. */
    lockedBy?: string | null;
    style?: React.CSSProperties;
    className?: string;
}

/**
 * Galera de una nota de cuerpo (pantalla dividida): editor de texto grande en una sola columna, con la cabecera de
 * herramientas (nota, marcado, Ajustar, IA) y los avisos (desborde, huecos, contador). La página real queda al lado.
 */
export const GalleyEditor: React.FC<GalleyProps> = ({
    label, options, onSelectLabel, onClose, text, onTextChange, placeholder, forcedBreak, status, overset, fillThreshold, aiConfig,
    intertitleRule = null, gaps, breaks, tableOverset, breaksApprox = false, fit, balanceHint, lockedBy = null, style, className = '',
}) => {
    const taRef = useRef<HTMLTextAreaElement>(null);
    const rootRef = useRef<HTMLElement>(null);
    const [aiOpen, setAiOpen] = useState(false);

    // Foco al abrir la galera / al cambiar de nota
    useEffect(() => { taRef.current?.focus({ preventScroll: true }); }, [label]);

    const idx = options.findIndex(o => o.label === label);
    const step = (d: number) => { const n = options[idx + d]; if (n) onSelectLabel(n.label); };
    const onKey = (e: React.KeyboardEvent) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); return; }
        if (e.altKey && e.key === 'ArrowDown') { e.preventDefault(); step(1); }
        else if (e.altKey && e.key === 'ArrowUp') { e.preventDefault(); step(-1); }
    };

    return (
        <section ref={rootRef} role="region" aria-label={`Galera de ${label}`} data-testid="galley" onKeyDown={onKey} style={style}
            className={`flex flex-col min-h-0 min-w-0 bg-white outline-none ${className}`}>
            <header className="shrink-0 border-b border-gray-200 px-3 py-2 space-y-1.5">
                <div className="flex items-start gap-2">
                  <div className="flex flex-1 min-w-0 flex-wrap items-center gap-2">
                    <label className="relative flex items-center">
                        <span className="sr-only">Nota de la galera</span>
                        <select aria-label="Nota de la galera" value={label} onChange={e => onSelectLabel(e.target.value)} data-testid="galley-select"
                            className="appearance-none rounded-lg border border-gray-300 bg-white pl-2.5 pr-7 py-1.5 text-sm font-black text-gray-900 focus:border-indigo-500 outline-none">
                            {options.map(o => <option key={o.label} value={o.label}>{o.text}</option>)}
                        </select>
                        <ChevronDown size={14} className="pointer-events-none absolute right-2 text-gray-500" />
                    </label>
                    {lockedBy && (
                        <span data-testid="lock-badge" role="status" className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-amber-500 text-white text-xs font-black">
                            <Lock size={12} /> En uso por {lockedBy}
                        </span>
                    )}
                    <MarkupButtons label={label} text={text} intertitleRule={intertitleRule} onChange={onTextChange} small
                        getTextarea={() => taRef.current} />
                    <button type="button" onClick={() => setAiOpen(v => !v)} aria-expanded={aiOpen} disabled={!!lockedBy} data-testid="galley-ai-toggle"
                        className={`px-2 py-1 rounded-lg text-xs font-bold flex items-center gap-1 border ${aiOpen ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-indigo-700 border-indigo-300 hover:bg-indigo-50'}`}
                        title="Reescribir con IA: acorta o alarga el texto para que cuadre con el marco">
                        <Sparkles size={13} /> Reescribir con IA
                    </button>
                  </div>
                    <button type="button" onClick={onClose} title="Cerrar la galera y volver a la página completa (Esc)" aria-label="Cerrar la galera" data-testid="galley-close"
                        className="shrink-0 p-1.5 rounded-lg text-gray-500 hover:bg-gray-100 focus-visible:ring-2 focus-visible:ring-indigo-600"><X size={16} /></button>
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                    {fit && <FitBox fit={fit} inline />}
                    <div className="min-w-0"><Meter status={status} threshold={fillThreshold} compact hint={balanceHint} /></div>
                </div>
            </header>

            <div className="flex-1 min-h-0 overflow-hidden px-4 pt-3">
                <OversetTextarea
                    ref={taRef}
                    text={text}
                    highlightFrom={overset?.from}
                    approx={overset?.approx}
                    wrapperClassName="h-full max-w-[70ch] mx-auto rounded-xl bg-white"
                    sharedClassName="p-4 rounded-xl border-2 font-sans leading-relaxed"
                    readOnly={!!lockedBy}
                    onChange={e => onTextChange(fromDisplayText(e.target.value))}
                    onKeyDown={e => handleLineBreakKey(e, !!forcedBreak)}
                    onPaste={handleTablePaste}
                    placeholder={placeholder}
                    spellCheck
                    lang="es"
                    aria-label={`Texto de ${label} (galera)`}
                    data-galley-edit={label}
                    className="h-full resize-none overflow-auto border-gray-200 focus:border-indigo-500 outline-none text-gray-900 placeholder:text-gray-300 placeholder:italic"
                    style={{ fontSize: 17 }}
                />
            </div>

            <div className="shrink-0 max-h-[42%] overflow-y-auto px-4 py-2 space-y-2">
                <div className="max-w-[70ch] mx-auto space-y-2">
                    {fit?.proposal}
                    {overset && <OversetNote overset={overset} />}
                    <p className="text-[11px] text-gray-500" data-testid="linebreak-hint">
                        {forcedBreak
                            ? <>Intro inserta un salto de línea dentro del párrafo (<span className="font-bold">↵</span>): nombre y medio van en el mismo párrafo.</>
                            : <>Mayús+Intro: salto de línea dentro del párrafo (<span className="font-bold">↵</span>); Intro crea un párrafo nuevo.</>}
                        {placeholder && !text.trim() && ' El texto gris es solo una guía de la plantilla: no se exporta.'}
                    </p>
                    <TableGrid text={text} onChange={onTextChange} />
                    {tableOverset != null && tableOverset > 0 && (
                        <div className="rounded-lg border border-red-300 bg-red-50 p-2" data-testid="panel-table-overset" role="note">
                            <p className="text-xs font-bold text-red-800">{tableOversetLabel(tableOverset)}</p>
                            <p className="text-[11px] text-red-700">La tabla no cabe entera en el marco: acórtala, quita filas o amplía el espacio.</p>
                        </div>
                    )}
                    <MarkupNotes label={label} text={text} intertitleRule={intertitleRule} onChange={onTextChange} />
                    {gaps && gaps.length > 0 && (
                        <div className="rounded-lg border border-amber-300 bg-amber-50 p-2 space-y-0.5" data-testid="panel-gaps" role="note">
                            {gaps.map(g => <p key={`${g.frameId}:${g.column}`} className="text-xs font-bold text-amber-900">{gapLabel(g)}</p>)}
                            <p className="text-[11px] text-amber-800">Las reglas de separación del estilo (conservar con siguiente, líneas juntas...) dejan espacio sin usar al pie de la columna mientras el texto sigue en la siguiente.</p>
                        </div>
                    )}
                    {breaks && breaks.length > 0 && text.trim() !== '' && (
                        <div className="rounded-lg border border-amber-300 bg-amber-50 p-2 space-y-0.5" data-testid="panel-breaks" role="note">
                            {breaks.map(b => <p key={`${b.kind}:${b.column}:${b.text}`} className="text-xs font-bold text-amber-900" title={breakTitle(b)}>{breakLabel(b, breaksApprox)}</p>)}
                            <p className="text-[11px] text-amber-800">Línea suelta de un párrafo (viuda, huérfana o sílaba al final). «Ajustar» intenta resolverla con tracking sin dejar huecos nuevos.</p>
                        </div>
                    )}
                    {aiOpen && <AiAdjust key={label} label={label} text={text} status={status} fillThreshold={fillThreshold} aiConfig={aiConfig} onApply={onTextChange} />}
                </div>
            </div>
        </section>
    );
};

import React, { forwardRef, memo, useCallback, useLayoutEffect, useRef } from 'react';
import { toDisplayText } from '../utils/pageEditor';

/** Fondo del texto que no cabe (rojo claro, como el rojo del marcador "+"). */
export const OVERSET_BG = 'rgba(252, 165, 165, 0.55)';

/** Posición en el texto que ve el textarea (los saltos forzados U+2028 se muestran como "↵" + salto). */
export const displayIndex = (text: string, idx: number): number => toDisplayText(text.slice(0, idx)).length;

interface Props extends Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, 'className' | 'value'> {
    /** Texto del redactor (se muestra con toDisplayText). */
    text: string;
    /** Índice en `text` desde donde se resalta lo que no cabe (hasta el final); null/undefined: sin resaltado. */
    highlightFrom?: number | null;
    /** El resaltado es aproximado (el texto cambió desde el último render): se atenúa. */
    approx?: boolean;
    /** Clases de tipografía, relleno y borde: se aplican por igual al textarea y a la capa espejo. */
    sharedClassName: string;
    /** Clases solo del textarea (colores del borde, foco...). */
    className?: string;
    wrapperClassName?: string;
    style?: React.CSSProperties;
}

/**
 * Textarea con resaltado de rango: una capa espejo (mismo tipo de letra, relleno, borde y ajuste de línea) detrás del
 * textarea transparente pinta el fondo rojo claro del texto desbordado; su scroll sigue al del textarea. La
 * estructura del DOM es fija (la capa solo aparece o desaparece), así que el textarea no se remonta ni pierde el foco.
 */
export const OversetTextarea = memo(forwardRef<HTMLTextAreaElement, Props>(({
    text, highlightFrom, approx, sharedClassName, className = '', wrapperClassName = '', style, onScroll, ...rest
}, ref) => {
    const mirror = useRef<HTMLDivElement>(null);
    const ta = useRef<HTMLTextAreaElement | null>(null);
    const setRefs = useCallback((el: HTMLTextAreaElement | null) => {
        ta.current = el;
        if (typeof ref === 'function') ref(el); else if (ref) (ref as React.MutableRefObject<HTMLTextAreaElement | null>).current = el;
    }, [ref]);
    const display = toDisplayText(text);
    const hasMark = highlightFrom != null && highlightFrom >= 0 && highlightFrom < text.length;
    const at = hasMark ? displayIndex(text, highlightFrom!) : 0;
    const syncScroll = () => { if (mirror.current && ta.current) { mirror.current.scrollTop = ta.current.scrollTop; mirror.current.scrollLeft = ta.current.scrollLeft; } };
    useLayoutEffect(syncScroll, [display, hasMark, at]);
    return (
        <div className={`relative ${wrapperClassName}`}>
            {hasMark && (
                <div ref={mirror} aria-hidden="true" data-testid="overset-mirror"
                    className={`absolute inset-0 pointer-events-none overflow-auto whitespace-pre-wrap break-words text-transparent border-transparent ${sharedClassName}`}
                    style={style}>
                    {display.slice(0, at)}
                    <mark data-testid="overset-highlight" className="text-transparent rounded-sm" style={{ background: OVERSET_BG, opacity: approx ? 0.55 : 1 }}>{display.slice(at)}</mark>
                    {display.endsWith('\n') ? ' ' : ''}
                </div>
            )}
            <textarea ref={setRefs} value={display} {...rest}
                onScroll={e => { syncScroll(); onScroll?.(e); }}
                className={`relative block w-full bg-transparent ${sharedClassName} ${className}`} style={style} />
        </div>
    );
}));

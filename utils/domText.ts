import { BREAK_MARK } from './pageEditor';

/**
 * Inserta texto en el cursor de un `<textarea>` como si lo tecleara el usuario (conserva el historial de deshacer y
 * dispara `input`, de modo que el `onChange` de React recibe el valor nuevo con el cursor ya colocado tras lo insertado).
 */
export const insertTextAtCursor = (ta: HTMLTextAreaElement, text: string): void => {
    ta.focus();
    // execCommand es la única vía que respeta Ctrl+Z; si el navegador no la admite se edita el valor a mano
    if (typeof document.execCommand === 'function' && document.execCommand('insertText', false, text)) return;
    const a = ta.selectionStart ?? ta.value.length;
    const b = ta.selectionEnd ?? a;
    ta.setRangeText(text, a, b, 'end');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
};

/**
 * `onKeyDown` de un `<textarea>` de texto con salto forzado: Mayús+Intro (o Intro a secas si `forcedByDefault`, marcos de
 * un solo párrafo con salto forzado como CREDITO) inserta "↵" + salto de línea, que el borrador guarda como U+2028 (ver
 * toDisplayText/fromDisplayText). Devuelve true si gestionó la tecla.
 */
export const handleLineBreakKey = (e: { key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey: boolean; preventDefault: () => void; currentTarget: HTMLTextAreaElement }, forcedByDefault: boolean): boolean => {
    if (e.key !== 'Enter' || e.ctrlKey || e.metaKey || e.altKey) return false;
    if (!e.shiftKey && !forcedByDefault) return false;
    e.preventDefault();
    insertTextAtCursor(e.currentTarget, BREAK_MARK + '\n');
    return true;
};

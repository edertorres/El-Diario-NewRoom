import type React from 'react';
import { BREAK_MARK } from './pageEditor';
import { blockFromClipboardData, blockInsertion } from './tables';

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
 * Sustituye el valor completo de un `<textarea>` por `next` como si lo hubiera escrito el usuario: solo se reemplaza el tramo
 * que cambia (prefijo y sufijo comunes quedan intactos) con `execCommand`, de modo que Ctrl+Z lo deshace y se dispara
 * `input` (el `onChange` de React recibe el valor nuevo). Devuelve false si el navegador no lo permite (el llamador debe
 * entonces fijar el texto por otra vía).
 */
export const replaceTextUndoable = (ta: HTMLTextAreaElement, next: string): boolean => {
    const old = ta.value;
    if (old === next) return true;
    let i = 0;
    while (i < old.length && i < next.length && old[i] === next[i]) i++;
    let j = 0;
    while (j < old.length - i && j < next.length - i && old[old.length - 1 - j] === next[next.length - 1 - j]) j++;
    if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(i, old.length - j);
    const ins = next.slice(i, next.length - j);
    const ok = ins ? document.execCommand('insertText', false, ins) : document.execCommand('delete');
    return ok && ta.value === next;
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

/**
 * `onPaste` de los textarea de texto de marco: si el portapapeles trae una tabla (Excel, LibreOffice, Google Sheets, web: text/html con
 * `<table>`; o varias líneas con tabuladores), la inserta como bloque `[tabla]…[/tabla]` en líneas propias, con las cifras en formato
 * colombiano (ver utils/tables.ts). Cualquier otro pegado sigue igual. Devuelve true si convirtió una tabla.
 */
export const handleTablePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>): boolean => {
    const block = blockFromClipboardData(e.clipboardData);
    if (!block) return false;
    e.preventDefault();
    const ta = e.currentTarget;
    const a = ta.selectionStart ?? ta.value.length, b = ta.selectionEnd ?? a;
    insertTextAtCursor(ta, blockInsertion(ta.value.slice(0, a), ta.value.slice(b), block));
    return true;
};

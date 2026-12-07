/**
 * Ajustes tipográficos de la inyección (persistentes en localStorage; sin él, valores por defecto).
 * `avoidRunts`: une las dos últimas palabras de los párrafos de cuerpo con un espacio de no separación para evitar
 * una última línea con una sola palabra corta (ver utils/textMarkup.avoidRunt). Activado por defecto.
 */
const KEY_RUNTS = 'idml_avoid_runts';

export const getAvoidRunts = (): boolean => {
    try { return globalThis.localStorage?.getItem(KEY_RUNTS) !== '0'; } catch { return true; }
};

export const setAvoidRunts = (on: boolean): void => {
    try { globalThis.localStorage?.setItem(KEY_RUNTS, on ? '1' : '0'); } catch { /* sin almacenamiento */ }
};

/** Etiquetas, bordes y avisos superpuestos del editor "Escribir en la página": visibles por defecto; se recuerda la última elección. */
const KEY_OVERLAYS = 'idml_editor_overlays';

export const getShowOverlays = (): boolean => {
    try { return globalThis.localStorage?.getItem(KEY_OVERLAYS) !== '0'; } catch { return true; }
};

export const setShowOverlays = (on: boolean): void => {
    try { globalThis.localStorage?.setItem(KEY_OVERLAYS, on ? '1' : '0'); } catch { /* sin almacenamiento */ }
};

/** Proporción del ancho que ocupa el texto en la galera ("Escribir en la página", notas de cuerpo); se recuerda la última. */
const KEY_GALLEY_SPLIT = 'idml_editor_galley_split';
export const DEFAULT_GALLEY_SPLIT = 0.4;

export const parseGalleySplit = (raw: string | null | undefined): number => {
    const n = raw == null || raw === '' ? NaN : Number(raw);
    return Number.isFinite(n) && n > 0 && n < 1 ? n : DEFAULT_GALLEY_SPLIT;
};

export const getGalleySplit = (): number => {
    try { return parseGalleySplit(globalThis.localStorage?.getItem(KEY_GALLEY_SPLIT)); } catch { return DEFAULT_GALLEY_SPLIT; }
};

export const setGalleySplit = (ratio: number): void => {
    try { globalThis.localStorage?.setItem(KEY_GALLEY_SPLIT, String(Math.round(ratio * 1000) / 1000)); } catch { /* sin almacenamiento */ }
};

/**
 * Reajuste automático en segundo plano de las notas con ajuste obsoleto (ver utils/autoRefit.ts): activado por defecto; se
 * puede apagar si molesta (localStorage `idml_auto_refit` = '0').
 */
const KEY_AUTO_REFIT = 'idml_auto_refit';

export const getAutoRefit = (): boolean => {
    try { return globalThis.localStorage?.getItem(KEY_AUTO_REFIT) !== '0'; } catch { return true; }
};

export const setAutoRefit = (on: boolean): void => {
    try { globalThis.localStorage?.setItem(KEY_AUTO_REFIT, on ? '1' : '0'); } catch { /* sin almacenamiento */ }
};

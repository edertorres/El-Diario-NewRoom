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

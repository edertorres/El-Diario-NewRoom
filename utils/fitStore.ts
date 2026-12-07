import type { StoryFit } from './copyfit';

/**
 * Persistencia de los ajustes de "Ajustar" por plantilla (localStorage), para que sobrevivan a recargar la página:
 * `idml_fits:<id de plantilla>` = {etiqueta: ajuste con hash}. Se guardan las últimas MAX_TEMPLATES plantillas o páginas (con carpeta, la clave es `page:<fecha>|<nº>`).
 * El id de plantilla es nombre + tamaño del IDML (`templateId`). Un ajuste restaurado cuyo texto ya no coincide queda
 * obsoleto (no se aplica) y se reajusta al exportar.
 */
const PREFIX = 'idml_fits:';
const INDEX = 'idml_fits_index';
export const MAX_TEMPLATES = 40;

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const defaultStore = (): Store | undefined => { try { return globalThis.localStorage; } catch { return undefined; } };

export const templateId = (name: string, size: number): string => `${name}|${size}`;

const readIndex = (st: Store): string[] => {
    try { const v = JSON.parse(st.getItem(INDEX) ?? '[]'); return Array.isArray(v) ? v.filter(x => typeof x === 'string') : []; } catch { return []; }
};

export const loadFits = (id: string, st: Store | undefined = defaultStore()): Record<string, StoryFit> => {
    if (!st || !id) return {};
    try {
        const v = JSON.parse(st.getItem(PREFIX + id) ?? '{}');
        return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch { return {}; }
};

export const saveFits = (id: string, fits: Record<string, StoryFit>, st: Store | undefined = defaultStore()): void => {
    if (!st || !id) return;
    try {
        const rest = readIndex(st).filter(x => x !== id);
        if (Object.keys(fits).length === 0) {
            st.removeItem(PREFIX + id);
            st.setItem(INDEX, JSON.stringify(rest));
            return;
        }
        st.setItem(PREFIX + id, JSON.stringify(fits));
        const order = [...rest, id];
        for (const old of order.splice(0, Math.max(0, order.length - MAX_TEMPLATES))) st.removeItem(PREFIX + old);
        st.setItem(INDEX, JSON.stringify(order));
    } catch { /* sin almacenamiento o lleno: los ajustes siguen en memoria */ }
};

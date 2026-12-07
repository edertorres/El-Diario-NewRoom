/** Resumen del reajuste automático previo a la exportación (lógica pura; el servicio está en services/refit.ts). */

export interface RefitOutcome {
    label: string;
    /** fitted/ok: cuadra; cut: sobra texto; short: falta texto; none: no se pudo ajustar. */
    status: 'fitted' | 'ok' | 'cut' | 'short' | 'none' | 'skip' | 'failed';
    message: string;
}

export interface RefitSummary {
    /** Una entrada por nota reajustada (vacío si ningún ajuste estaba obsoleto). */
    outcomes: RefitOutcome[];
    /** Error del backend: no se reajustó nada y la exportación sigue sin el ajuste obsoleto. */
    error?: string;
}

/** Las que quedaron sin cuadrar (para avisar tras exportar). */
export const refitProblems = (s: RefitSummary): RefitOutcome[] => s.outcomes.filter(o => o.status !== 'fitted' && o.status !== 'ok');

/** Texto del resumen tras exportar, o null si no hubo nada que reajustar. */
export const describeRefit = (s: RefitSummary): string | null => {
    if (s.error) return `No se pudieron reajustar las notas con ajuste obsoleto (${s.error}); se exportaron sin ese ajuste.`;
    if (s.outcomes.length === 0) return null;
    const ok = s.outcomes.filter(o => o.status === 'fitted' || o.status === 'ok').map(o => o.label);
    const bad = refitProblems(s);
    const parts = [`Reajustadas automáticamente: ${s.outcomes.map(o => o.label).join(', ')}.`];
    if (ok.length && bad.length) parts.push(`Cuadran: ${ok.join(', ')}.`);
    for (const o of bad) parts.push(`${o.label}: ${o.status === 'cut' ? 'sobra texto' : o.status === 'short' ? 'falta texto' : 'sin ajuste posible'}${o.message ? ` (${o.message})` : ''}.`);
    return parts.join(' ');
};


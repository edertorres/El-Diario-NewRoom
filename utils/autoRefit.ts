/**
 * Reajuste automático en segundo plano (lógica pura; el cableado está en components/PageEditor.tsx).
 *
 * Una nota con ajuste obsoleto (el redactor escribió después de "Ajustar") sigue mostrando el ajuste anterior como aproximación.
 * Cuando lleva `delayMs` sin cambios y la vista ya se actualizó, se ejecuta el escalón A (tipografía, sin IA) para su texto
 * exacto, partiendo de ese ajuste. Reglas:
 *   - se cancela (y su resultado se descarta) si el redactor vuelve a escribir en esa nota mientras corre;
 *   - nunca dos a la vez para la misma nota ni en total (el backend ya serializa con su semáforo: no se le apilan peticiones);
 *   - cada texto se reajusta una sola vez (aunque no mejore o falle): no hay bucles de reintento;
 *   - se puede desactivar (`utils/typography.getAutoRefit`).
 * Las propuestas del escalón B (intertítulo) y C (IA) NO se lanzan solas: siguen siendo manuales.
 */

export const AUTO_REFIT_DELAY_MS = 4000;

export interface AutoRefitToken {
    key: string;
    /** Firma del texto con el que arrancó (si cambia, el resultado ya no vale). */
    sig: string;
    controller: AbortController;
}

export interface AutoRefitDeps {
    delayMs?: number;
    enabled(): boolean;
    /** La nota tiene un ajuste obsoleto (que no casa con su texto actual). */
    isStale(key: string): boolean;
    /** Firma del texto actual de la nota (p. ej. su hash). */
    signature(key: string): string;
    /** La vista ya refleja el texto actual (no hay cambios sin renderizar ni un refresco en curso). */
    viewReady(key: string): boolean;
    /** Hay un "Ajustar" manual en curso para esta nota. */
    isBusy(key: string): boolean;
    /** Ejecuta el escalón A para la nota. Debe respetar `token.controller.signal` y descartar el resultado si la firma cambió. */
    run(token: AutoRefitToken): Promise<void>;
    setTimer?(fn: () => void, ms: number): unknown;
    clearTimer?(h: unknown): void;
}

export class AutoRefit {
    private timers = new Map<string, unknown>();
    private running: AutoRefitToken | null = null;
    /** Último texto ya reajustado (o intentado) por nota: no se repite hasta que el texto cambie. */
    private tried = new Map<string, string>();
    private disposed = false;
    private delay: number;
    private setT: (fn: () => void, ms: number) => unknown;
    private clearT: (h: unknown) => void;

    constructor(private deps: AutoRefitDeps) {
        this.delay = deps.delayMs ?? AUTO_REFIT_DELAY_MS;
        this.setT = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
        this.clearT = deps.clearTimer ?? (h => clearTimeout(h as ReturnType<typeof setTimeout>));
    }

    /** Alguien tocó la nota (texto, ajuste o render): se reinicia la espera y, si había un reajuste en curso con otro texto, se cancela. */
    notify(key: string): void {
        if (this.disposed) return;
        const t = this.timers.get(key);
        if (t !== undefined) { this.clearT(t); this.timers.delete(key); }
        if (this.running && this.running.key === key && this.running.sig !== this.deps.signature(key)) this.running.controller.abort();
        if (this.eligible(key)) this.timers.set(key, this.setT(() => this.fire(key), this.delay));
    }

    /** Programa la espera si la nota la necesita y aún no hay una (no reinicia la que haya): para cuando cambia el estado de la vista. */
    ensure(key: string): void {
        if (this.disposed || this.timers.has(key) || (this.running && this.running.key === key)) return;
        if (this.eligible(key)) this.timers.set(key, this.setT(() => this.fire(key), this.delay));
    }

    /** Hay un reajuste automático en curso (de esa nota o de cualquiera). */
    isRunning(key?: string): boolean { return !!this.running && (key === undefined || this.running.key === key); }
    /** Hay una espera programada para la nota. */
    isScheduled(key: string): boolean { return this.timers.has(key); }

    dispose(): void {
        this.disposed = true;
        for (const t of this.timers.values()) this.clearT(t);
        this.timers.clear();
        this.running?.controller.abort();
    }

    private eligible(key: string): boolean {
        return this.deps.enabled() && this.deps.isStale(key) && this.tried.get(key) !== this.deps.signature(key);
    }

    private fire(key: string): void {
        this.timers.delete(key);
        if (this.disposed || !this.eligible(key)) return;
        // aún no toca: la vista se está actualizando, hay un Ajustar manual o hay otro reajuste en marcha -> se vuelve a intentar luego
        if (this.running || this.deps.isBusy(key) || !this.deps.viewReady(key)) {
            this.timers.set(key, this.setT(() => this.fire(key), Math.max(500, Math.round(this.delay / 2))));
            return;
        }
        const token: AutoRefitToken = { key, sig: this.deps.signature(key), controller: new AbortController() };
        this.running = token;
        this.tried.set(key, token.sig);
        this.deps.run(token).catch(() => { /* el error ya se muestra donde corresponde; no se reintenta con el mismo texto */ }).finally(() => {
            if (this.running === token) this.running = null;
            // pudo cambiar el texto mientras corría (se descartó): se vuelve a programar
            this.notify(key);
        });
    }
}

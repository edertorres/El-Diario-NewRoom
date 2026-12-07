import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Pantalla completa real (Fullscreen API) sobre un elemento: así todo lo que contiene (editor, barras, diálogos propios)
 * queda dentro. Si el navegador no la ofrece o la rechaza, `active` sigue indicando "pantalla completa" para que el
 * componente maximice su disposición (fallback sin API); `native` dice si es la del navegador.
 * En pantalla completa el navegador consume Esc para salir; con Keyboard Lock (donde existe) Esc llega a la página
 * (deseleccionar, volver del zoom) y la salida es con el botón o manteniendo Esc.
 */
export const useFullscreen = (rootRef: React.RefObject<HTMLElement | null>) => {
    const [active, setActive] = useState(false);
    const [native, setNative] = useState(false);
    const nativeRef = useRef(false);

    const unlock = () => { try { (navigator as any).keyboard?.unlock?.(); } catch { /* sin Keyboard Lock */ } };

    const exit = useCallback(() => {
        setActive(false);
        if (nativeRef.current) {
            nativeRef.current = false;
            setNative(false);
            unlock();
            if (typeof document !== 'undefined' && document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
        }
    }, []);

    const enter = useCallback(async () => {
        setActive(true);
        const el = rootRef.current;
        if (!el || typeof el.requestFullscreen !== 'function') return; // fallback: solo la disposición maximizada
        try {
            await el.requestFullscreen();
            nativeRef.current = true;
            setNative(true);
            try { await (navigator as any).keyboard?.lock?.(['Escape']); } catch { /* sin Keyboard Lock: Esc sale de pantalla completa */ }
        } catch { /* rechazada (p. ej. sin gesto del usuario): queda el fallback */ }
    }, [rootRef]);

    const toggle = useCallback(() => { if (active) exit(); else void enter(); }, [active, enter, exit]);

    // El navegador salió de pantalla completa (Esc, F11, otro elemento...): se sincroniza el estado
    useEffect(() => {
        const onChange = () => {
            if (nativeRef.current && document.fullscreenElement !== rootRef.current) {
                nativeRef.current = false;
                setNative(false);
                setActive(false);
                unlock();
            }
        };
        document.addEventListener('fullscreenchange', onChange);
        return () => {
            document.removeEventListener('fullscreenchange', onChange);
            if (nativeRef.current) { nativeRef.current = false; unlock(); if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {}); }
        };
    }, [rootRef]);

    return { active, native, enter, exit, toggle };
};

// Pruebas de la distinción error de red / error HTTP. Ejecutar: npx tsx tests/networkError.test.ts
import assert from 'node:assert/strict';

(globalThis as any).window = { location: { origin: 'https://redaccion.rreditores.com' } };
const { fetchWithNetworkError, isNetworkError, authServerMessage } = await import('../services/networkError.ts');

// fetch rechazado (servidor caído / CORS) -> NetworkError con la URL en el mensaje
(globalThis as any).fetch = async () => { throw new TypeError('Failed to fetch'); };
await assert.rejects(
  () => fetchWithNetworkError('https://api-redaccion.rreditores.com/auth/google/token', {}, authServerMessage),
  (e: any) => isNetworkError(e) && e.message.includes('servidor de autenticación') &&
    e.message.includes('https://api-redaccion.rreditores.com') && !e.message.includes('VITE_DRIVE'),
);

// URL relativa (proxy de Vite) se resuelve contra el origen
await assert.rejects(
  () => fetchWithNetworkError('/api-preview/auth/google/token', {}, authServerMessage),
  (e: any) => e.target === 'https://redaccion.rreditores.com',
);

// Una respuesta HTTP (aunque sea 4xx/5xx) no es error de red
(globalThis as any).fetch = async () => new Response('{}', { status: 500 });
const r = await fetchWithNetworkError('https://x.test/a', {}, authServerMessage);
assert.equal(r.status, 500);

// Errores que no son de red se propagan intactos
(globalThis as any).fetch = async () => { throw new Error('abortado'); };
await assert.rejects(() => fetchWithNetworkError('https://x.test/a', {}, authServerMessage), (e: any) => !isNetworkError(e) && e.message === 'abortado');

console.log('networkError.test OK');

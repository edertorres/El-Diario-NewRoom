/**
 * Distingue un fallo de red (fetch rechazado antes de recibir respuesta: servidor caído,
 * CORS, DNS, contenido mixto, bloqueador, sin conexión) de un error HTTP con respuesta.
 */
export class NetworkError extends Error {
  readonly isNetworkError = true;
  constructor(message: string, readonly target: string) {
    super(message);
    this.name = 'NetworkError';
  }
}

export const isNetworkError = (err: unknown): err is NetworkError =>
  err instanceof NetworkError || (err as any)?.isNetworkError === true;

/** El TypeError que lanza fetch() cuando no hay respuesta (varía según navegador). */
const looksLikeFetchFailure = (err: unknown): boolean =>
  err instanceof TypeError || /failed to fetch|networkerror|load failed|network request failed/i.test(String((err as any)?.message ?? ''));

const hostOf = (url: string): string => {
  try {
    return new URL(url, window.location.origin).origin;
  } catch {
    return url;
  }
};

/** fetch que convierte un fallo de red en un NetworkError con un mensaje accionable. */
export const fetchWithNetworkError = async (
  url: string,
  init: RequestInit | undefined,
  describe: (target: string) => string,
): Promise<Response> => {
  try {
    return await fetch(url, init);
  } catch (err) {
    if (looksLikeFetchFailure(err)) {
      const target = hostOf(url);
      throw new NetworkError(describe(target), target);
    }
    throw err;
  }
};

export const authServerMessage = (target: string): string =>
  `No se pudo conectar con el servidor de autenticación (${target}). ` +
  'Comprueba que el backend esté en marcha, que este origen esté permitido por CORS y tu conexión.';

export const googleApiMessage = (target: string): string =>
  `No se pudo conectar con Google Drive (${target}). ` +
  'Comprueba tu conexión y que ninguna extensión o bloqueador del navegador bloquee googleapis.com.';

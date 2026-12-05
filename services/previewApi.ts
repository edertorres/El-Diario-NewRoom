import { AnalysisResult } from '../types';
import { storageManager } from './storage/StorageManager';

/** Resuelve la URL base del servicio de preview. */
export const getApiUrl = (): string => {
  const envUrl = import.meta.env.VITE_PREVIEW_API_URL;
  // Si la variable de entorno tiene una URL absoluta, usarla
  if (envUrl && envUrl.startsWith('http')) return envUrl;
  // Si estamos en local, usar el proxy de Vite
  if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
    return '/api-preview';
  }
  // En producción por defecto, ir directo al subdominio de la API (Bypass Nginx)
  return 'https://api-redaccion.rreditores.com';
};

/** Convierte una ruta relativa devuelta por el API (assets/<job>/x.png) en URL absoluta. */
export const assetUrl = (relativePath: string): string =>
  `${getApiUrl()}/${relativePath.replace(/^\/+/, '')}`;

export const getAuthHeaders = (): Record<string, string> => ({
  'Authorization': storageManager.activeProvider.getAuthHeader() || '',
});

/** Descarga un asset (PNG/PDF) con autenticación y devuelve un Blob. */
export const fetchAsset = async (relativePath: string): Promise<Blob> => {
  const resp = await fetch(assetUrl(relativePath), { headers: getAuthHeaders() });
  if (!resp.ok) throw new Error(`No se pudo descargar ${relativePath} (${resp.status})`);
  return resp.blob();
};

/**
 * Renderiza el IDML con DesignCraft y mide la capacidad de cada frame etiquetado.
 * images: archivos con el nombre exacto con el que están enlazados en el IDML.
 */
export const analyzeIdml = async (
  idml: Blob,
  images: Array<{ name: string, file: Blob }> = [],
  mode: 'page' | 'template' = 'page',
  fillThreshold = 0.9
): Promise<AnalysisResult> => {
  const formData = new FormData();
  formData.append('file', idml, 'preview.idml');
  formData.append('mode', mode);
  formData.append('fill_threshold', String(fillThreshold));
  images.forEach(img => formData.append('images', img.file, img.name));

  const resp = await fetch(`${getApiUrl()}/analyze`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: formData,
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ detail: 'Error al analizar el IDML' }));
    throw new Error(err.detail || 'Error al analizar el IDML');
  }
  return resp.json();
};

/**
 * Convierte una plantilla .designcraft en IDML (conserva los ScriptLabel).
 * Devuelve el IDML como Blob y los avisos de conversión (pérdidas, etiquetas...).
 */
export const convertDesigncraft = async (
  file: Blob & { name?: string }
): Promise<{ idml: Blob, warnings: string[] }> => {
  const formData = new FormData();
  formData.append('file', file, file.name || 'plantilla.designcraft');

  const resp = await fetch(`${getApiUrl()}/convert`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: formData,
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ detail: 'Error al convertir la plantilla DesignCraft' }));
    throw new Error(err.detail || 'Error al convertir la plantilla DesignCraft');
  }
  let warnings: string[] = [];
  try {
    warnings = JSON.parse(resp.headers.get('X-Convert-Warnings') || '[]');
  } catch { /* header ausente o inválido */ }
  return { idml: await resp.blob(), warnings };
};

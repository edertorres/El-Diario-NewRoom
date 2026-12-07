import { AnalysisResult } from '../types';
import { storageManager } from './storage/StorageManager';
import type { CopyfitResult } from '../utils/copyfit';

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

/** Opciones de render (por defecto el backend lo hace todo: todas las páginas, PNG a escala 2, marcas y PDF). */
export interface RenderOptions {
  /** Exportar el PDF en este análisis (false: se pide luego con requestPdf). */
  pdf?: boolean;
  /** Dibujar la capa de marcas (false: solo `pngClean`). */
  marks?: boolean;
  /** Páginas a renderizar (0-based); las demás vienen con rendered=false. */
  pages?: number[];
  /** Escala del render, 1-2 (px por pt). */
  scale?: number;
  format?: 'png' | 'webp';
}

const appendRenderOptions = (formData: FormData, o: RenderOptions = {}) => {
  if (o.pdf === false) formData.append('pdf', 'false');
  if (o.marks === false) formData.append('marks', 'false');
  if (o.pages && o.pages.length > 0) formData.append('pages', o.pages.join(','));
  if (o.scale != null) formData.append('scale', String(o.scale));
  if (o.format) formData.append('format', o.format);
};

/**
 * Renderiza el IDML con DesignCraft y mide la capacidad de cada frame etiquetado.
 * images: archivos con el nombre exacto con el que están enlazados en el IDML.
 */
export const analyzeIdml = async (
  idml: Blob,
  images: Array<{ name: string, file: Blob }> = [],
  mode: 'page' | 'template' = 'page',
  fillThreshold = 0.9,
  signal?: AbortSignal,
  render: RenderOptions = {}
): Promise<AnalysisResult> => {
  const formData = new FormData();
  formData.append('file', idml, 'preview.idml');
  formData.append('mode', mode);
  formData.append('fill_threshold', String(fillThreshold));
  appendRenderOptions(formData, render);
  images.forEach(img => formData.append('images', img.file, img.name));

  const resp = await fetch(`${getApiUrl()}/analyze`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: formData,
    signal,
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ detail: 'Error al analizar el IDML' }));
    throw new Error(err.detail || 'Error al analizar el IDML');
  }
  return resp.json();
};

/**
 * Re-analiza con los textos actuales ({etiqueta: texto}) reutilizando en el backend el análisis previo
 * (`jobId`), sin volver a subir el IDML. `stories` ({ruta: xml}, de idmlEngine.buildStoryXmls) hace que el render use
 * exactamente los estilos de la exportación; sin él, el backend solo sustituye el texto plano. Si el job expiró (410/404) o el backend no tiene el endpoint
 * (404/405), usa `fallback` para obtener el IDML actual (ya con los textos) y lo analiza completo.
 */
export const previewTexts = async (
  jobId: string,
  texts: Record<string, string>,
  fallback: () => Promise<{ blob: Blob, images: Array<{ name: string, file: Blob }> }>,
  opts: { mode?: 'page' | 'template', fillThreshold?: number, signal?: AbortSignal, render?: RenderOptions, stories?: Record<string, string> } = {}
): Promise<AnalysisResult> => {
  const { mode = 'page', fillThreshold = 0.9, signal, render = {}, stories } = opts;
  const formData = new FormData();
  formData.append('job_id', jobId);
  formData.append('texts', JSON.stringify(texts));
  // XML de cada historia con la lógica de inyección de la exportación ({ruta: xml}): el backend lo sustituye en el IDML
  if (stories && Object.keys(stories).length > 0) formData.append('stories', JSON.stringify(stories));
  formData.append('mode', mode);
  formData.append('fill_threshold', String(fillThreshold));
  appendRenderOptions(formData, render);

  const resp = await fetch(`${getApiUrl()}/preview-texts`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: formData,
    signal,
  });
  if (resp.ok) return resp.json();
  if ([404, 405, 410].includes(resp.status)) {
    const { blob, images } = await fallback();
    if (signal?.aborted) throw new DOMException('Abortado', 'AbortError');
    return analyzeIdml(blob, images, mode, fillThreshold, signal, render);
  }
  const err = await resp.json().catch(() => ({ detail: 'Error al actualizar la vista' }));
  throw new Error(err.detail || 'Error al actualizar la vista');
};

/**
 * "Ajustar": pide al backend el microajuste de tracking por párrafo (sin IA) de las historias `targets` (rutas de
 * `stories`, que debe ser el XML BASE, sin ajustes previos). Devuelve {ruta: resultado}; si el análisis expiró lanza
 * un error con `status` 410.
 */
export const copyfitStories = async (
  jobId: string,
  stories: Record<string, string>,
  targets: string[],
  opts: { maxDelta?: number, signal?: AbortSignal, recipe?: { uniform: number, scale?: number } } = {}
): Promise<Record<string, CopyfitResult>> => {
  const formData = new FormData();
  formData.append('job_id', jobId);
  formData.append('stories', JSON.stringify(stories));
  formData.append('targets', JSON.stringify(targets));
  if (opts.maxDelta != null) formData.append('max_delta', String(opts.maxDelta));
  // `recipe`: no busca, solo mide los textos con la tipografía de un ajuste ya elegido (para comparar variantes del texto)
  if (opts.recipe) formData.append('recipe', JSON.stringify(opts.recipe));
  const resp = await fetch(`${getApiUrl()}/copyfit`, { method: 'POST', headers: getAuthHeaders(), body: formData, signal: opts.signal });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ detail: 'No se pudo ajustar' }));
    throw Object.assign(new Error(err.detail || 'No se pudo ajustar'), { status: resp.status });
  }
  return (await resp.json()).results;
};

/**
 * Genera bajo demanda el PDF de un análisis (los refrescos del editor no lo exportan).
 * Devuelve la ruta relativa del PDF (para fetchAsset). `clean`: sin marcas.
 */
export const requestPdf = async (jobId: string, clean: boolean): Promise<string> => {
  const formData = new FormData();
  formData.append('job_id', jobId);
  formData.append('clean', clean ? 'true' : 'false');
  const resp = await fetch(`${getApiUrl()}/pdf`, { method: 'POST', headers: getAuthHeaders(), body: formData });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ detail: 'No se pudo generar el PDF' }));
    throw new Error(err.detail || 'No se pudo generar el PDF');
  }
  return (await resp.json()).pdf;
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

/**
 * Convierte un IDML en plantilla .designcraft conservando las etiquetas de script.
 * Devuelve el .designcraft como Blob y los avisos (etiquetas no conservadas...).
 */
export const convertIdmlToDesigncraft = async (
  file: Blob & { name?: string },
  // Fotos que el IDML enlaza por nombre relativo (`file:NOMBRE.jpg`): se incrustan en el .designcraft
  images: Array<{ name: string, file: Blob }> = []
): Promise<{ designcraft: Blob, warnings: string[] }> => {
  const formData = new FormData();
  formData.append('file', file, file.name || 'plantilla.idml');
  for (const img of images) formData.append('images', img.file, img.name);

  const resp = await fetch(`${getApiUrl()}/convert-idml`, {
    method: 'POST',
    headers: getAuthHeaders(),
    body: formData,
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ detail: 'Error al convertir el IDML a DesignCraft' }));
    throw new Error(err.detail || 'Error al convertir el IDML a DesignCraft');
  }
  let warnings: string[] = [];
  try {
    warnings = JSON.parse(resp.headers.get('X-Convert-Warnings') || '[]');
  } catch { /* header ausente o inválido */ }
  return { designcraft: await resp.blob(), warnings };
};

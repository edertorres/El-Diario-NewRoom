
export interface IDMLCharacterRange {
  appliedStyle: string;
  content: string;
  attributes?: Record<string, string>;
  originalNode?: Element;  // Nodo XML original para preservar estructura completa (bullets, etc)
}

export interface IDMLParagraph {
  appliedStyle: string;
  characterRanges: IDMLCharacterRange[];
  overrides?: Record<string, string>;
}

export interface IDMLPage {
  id: string;
  offsetX: number;
  offsetY: number;
}

export interface IDMLStory {
  id: string;
  name: string;
  content: string;
  originalXml: string;
  isModified?: boolean;
  initialWordCount?: number;
  initialCharCount?: number;
  capacityChars?: number;   // Capacidad real medida por el backend (caracteres)
  capacityWords?: number;   // Capacidad real medida por el backend (palabras)
  scriptLabel?: string;
  paragraphs?: IDMLParagraph[];
  /** Regla de intertítulos automáticos: sale del GREP del estilo de párrafo de cuerpo (ver utils/textMarkup.detectIntertitleRule); null = sin regla. */
  intertitleRule?: import('./utils/textMarkup').IntertitleRule | null;
}

export interface IDMLFrame {
  id: string;
  bounds: [number, number, number, number];
  scriptLabel?: string;
  matrix?: number[];
  rotation?: number;
  fillColor?: string;
  strokeColor?: string;
  strokeWeight?: number;
  width?: number;
  height?: number;
  scaleX?: number;
  scaleY?: number;
  pageId?: string;
  path?: { x: number, y: number }[];
  styles?: Record<string, string>;
  attributes?: Record<string, string>;
}

export interface TextFrame extends IDMLFrame {
  storyId: string;
  columnCount?: number;
  columnGutter?: number;
}

export interface ImageFrame extends IDMLFrame {
  currentLinkUri?: string;
  parentSpreadId: string;
  fileName?: string;
  isModified?: boolean;
}

export interface GenericFrame extends IDMLFrame {
  contentType: 'rectangle' | 'oval' | 'polygon' | 'graphicline';
}

export interface IDMLSpread {
  id: string;
  name: string;
  frames: TextFrame[];
  imageFrames: ImageFrame[];
  genericFrames: GenericFrame[];
  pages: IDMLPage[];
  width?: number;
  height?: number;
  type?: 'spread' | 'master';
  originalXml: string;
  /** El último IDML generado le quitó el ceñido a marcos vacíos (utils/textWrap): el siguiente restaura el original si ya no lo están. */
  wrapStripped?: boolean;
}

export enum AppMode {
  UPLOAD = 'UPLOAD',
  MAPPING = 'MAPPING',
  /** Modo maquetador: colocar avisos y mover marcos de una página (solo correos autorizados). */
  LAYOUT = 'LAYOUT'
}

export interface DriveFolder {
  id: string;
  name: string;
}

export interface Template {
  id: string;
  name: string;
  category: string;
  /** Archivo IDML de la plantilla ('' si en Drive solo hay .designcraft). */
  idmlFileId: string;
  /** Archivo .designcraft de la plantilla, si lo hay (se abre con /convert y se copia tal cual a la carpeta de la página). */
  designcraftFileId?: string;
  previewFileId: string;
  previewUrl?: string;
  previewType?: 'image' | 'pdf';
}

export interface UploadedImage {
  file: File;
  customName: string;
  id: string;
  preview?: string;
}

export interface DriveConfig {
  templatesFolderId: string;
  destinationRootFolderId: string;
  /** Raíz con las carpetas de edición (`JUEVES_2026_12_03/…`); por defecto la de destino. */
  editionsRootFolderId: string;
}

export interface NextcloudConfig {
  url: string;
  clientId?: string;
  clientSecret?: string;
  templatesFolderId: string;
  templatesPath?: string;
  destinationRootFolderId: string;
  destinationRootPath?: string;
}

export interface AppConfig {
  storageMode: 'google' | 'nextcloud' | 'both';
  google?: DriveConfig;
  nextcloud?: NextcloudConfig;
}

declare global {
  interface Window {
    JSZip: any;
  }
}

// ── Análisis de preview (backend /analyze) ──────────────────────────────────
export type FrameStatus = 'ok' | 'overflow' | 'underfill' | 'empty';

export interface FrameRect {
  frameId: number;
  page: number | null;
  bounds: [number, number, number, number]; // pt relativos a la página
}

export interface FrameAnalysis {
  label: string;
  storyId: number;
  frameIds: number[];
  /** Columnas de todos los marcos de la historia ("Ajustar" solo aplica con 2 o más). Ausente en backends antiguos. */
  columns?: number;
  page: number | null;
  bounds: [number, number, number, number] | null;
  rects: FrameRect[];
  chars: number;
  words: number;
  capacityChars: number | null;
  capacityWords: number | null;
  oversetChars: number;
  oversetWords: number;
  /** Texto compuesto por DesignCraft (lo que hay en el marco tras la inyección). Ausente en backends antiguos. */
  composedText?: string;
  /** Índice en CARACTERES de `composedText` donde deja de caber el texto; null/ausente si cabe o no se conoce. */
  oversetAt?: number | null;
  fillPct: number | null;
  status: FrameStatus;
  /** Huecos al pie de columna por reglas de separación (calculados por el backend con el PDF del render). */
  gaps?: FrameGap[];
  /** Páginas (0-based) cuyo PDF se midió en el último análisis. */
  gapPages?: number[];
  /** Líneas libres al pie de la última columna de la historia (el texto cabe pero no llega al pie); null si no se midió. */
  emptyLast?: number | null;
  /** Caracteres por línea y relleno (0-1) de la última línea del último render (para calcular palabras para cuadrar). */
  cpl?: number | null;
  lastFill?: number | null;
  /** Viudas, huérfanas y sílabas sueltas del último render (solo notas de cuerpo); null/ausente si no se midió. */
  breaks?: FrameBreak[] | null;
  /** Texto con tabla(s) real(es): filas totales y filas que no caben en el marco (rowBounds nulo en DesignCraft); ausente sin tablas. */
  tableRows?: number;
  tableOverset?: number;
}

/** Línea suelta de una nota de cuerpo, medida por el backend con el PDF del render. */
export interface FrameBreak {
  /** widow: última línea de un párrafo sola arriba de una columna; orphan: primera línea sola al pie; syllable: última línea de ≤3 caracteres o resto tras guion. */
  kind: 'widow' | 'orphan' | 'syllable';
  /** Columna (1-based) de la historia donde está la línea suelta. */
  column: number;
  /** Texto de esa línea. */
  text: string;
}

export interface FrameGap {
  /** Columna (1-based) de la historia, contando las de todos sus marcos en orden. */
  column: number;
  /** Líneas de texto que caben en el hueco. */
  lines: number;
  frameId: number;
}

export interface PageRender {
  index: number;
  width: number;
  height: number;
  pxWidth: number;
  pxHeight: number;
  png: string; // ruta relativa a la base del API (con marcas dibujadas)
  pngClean?: string; // misma página sin marcas
  /** false si el refresco no renderizó esta página (png/pngClean vacíos; se renderiza al navegar a ella). */
  rendered?: boolean;
  /** Escala (px por pt) con la que se renderizó. */
  scale?: number;
}

/** Marco de imagen etiquetado en una página (bounds en pt, relativos a la página). */
export interface ImageFrameRect {
  label: string;
  frameId: number;
  page: number;
  bounds: [number, number, number, number];
}

export interface AnalysisResult {
  jobId: string;
  pages: PageRender[];
  frames: FrameAnalysis[];
  /** Marcos de imagen etiquetados (ausente en backends antiguos). */
  images?: ImageFrameRect[];
  /** PDF con marcas; null si no se exportó en este análisis (se pide bajo demanda con requestPdf). */
  pdf: string | null;
  /** PDF sin marcas (ausente en backends antiguos). */
  pdfClean?: string | null;
  warnings: string[];
}

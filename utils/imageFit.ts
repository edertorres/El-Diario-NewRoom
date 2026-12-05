/**
 * Encaje de imágenes en marcos IDML: "rellenar proporcionalmente" (la imagen cubre el marco,
 * centrada, recorta lo que sobra) con escala uniforme, para que la foto nunca se deforme.
 * Funciones puras (sin DOM) para poder probarlas con node.
 */

export interface ImageInfo { width: number; height: number; dpiX: number; dpiY: number; }
export interface Box { left: number; top: number; right: number; bottom: number; }
export interface FitResult {
  /** a b c d tx ty (ItemTransform del <Image>, en coordenadas internas del marco) */
  itemTransform: [number, number, number, number, number, number];
  /** GraphicBounds del <Image> (puntos a 72 ppi * 72/dpi) */
  graphicBounds: Box;
  scale: number;
}

/** Lee ancho/alto (px) y DPI de cabeceras PNG o JPEG. Devuelve null si no los reconoce. */
export function readImageInfo(buf: ArrayBuffer | Uint8Array): ImageInfo | null {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  // PNG
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    const width = dv.getUint32(16), height = dv.getUint32(20);
    let dpiX = 72, dpiY = 72;
    let o = 8;
    while (o + 8 <= b.length) {
      const len = dv.getUint32(o);
      const type = String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]);
      if (type === 'pHYs' && b[o + 16] === 1) {
        dpiX = dv.getUint32(o + 8) * 0.0254; dpiY = dv.getUint32(o + 12) * 0.0254;
        break;
      }
      if (type === 'IDAT') break;
      o += 12 + len;
    }
    return { width, height, dpiX: dpiX || 72, dpiY: dpiY || 72 };
  }
  // JPEG
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let dpiX = 72, dpiY = 72;
    let o = 2;
    while (o + 4 <= b.length) {
      if (b[o] !== 0xff) { o++; continue; }
      const m = b[o + 1];
      if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01 || m === 0xff) { o += (m === 0xff ? 1 : 2); continue; }
      const len = dv.getUint16(o + 2);
      if (m === 0xe0 && len >= 16 && b[o + 4] === 0x4a && b[o + 5] === 0x46) { // JFIF
        const unit = b[o + 11], xd = dv.getUint16(o + 12), yd = dv.getUint16(o + 14);
        if (unit === 1 && xd && yd) { dpiX = xd; dpiY = yd; }
        else if (unit === 2 && xd && yd) { dpiX = xd * 2.54; dpiY = yd * 2.54; }
      }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) { // SOFn
        return { height: dv.getUint16(o + 5), width: dv.getUint16(o + 7), dpiX, dpiY };
      }
      o += 2 + len;
    }
  }
  return null;
}

/** Lee el tamaño de una imagen (cabeceras y, si no, decodificando en el navegador). */
export async function getImageInfo(file: Blob): Promise<ImageInfo | null> {
  try {
    const info = readImageInfo(await file.arrayBuffer());
    if (info && info.width > 0 && info.height > 0) return info;
  } catch { /* cae al decodificador */ }
  try {
    if (typeof createImageBitmap === 'function') {
      const bmp = await createImageBitmap(file);
      const r = { width: bmp.width, height: bmp.height, dpiX: 72, dpiY: 72 };
      bmp.close?.();
      return r;
    }
  } catch { /* sin información */ }
  return null;
}

/** Caja envolvente de los anclajes del marco (en sus coordenadas internas, ya sin ItemTransform). */
export function boundsOfAnchors(points: Array<[number, number]>): Box | null {
  if (!points.length) return null;
  const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
}

/**
 * Escala uniforme que cubre el marco y centra la imagen. El <Image> vive dentro del sistema de
 * coordenadas del marco, así que la rotación/sesgo del marco se respeta sola.
 */
export function computeFillProportionally(frame: Box, img: ImageInfo): FitResult | null {
  const gw = img.width * 72 / (img.dpiX || 72);
  const gh = img.height * 72 / (img.dpiY || 72);
  const fw = frame.right - frame.left, fh = frame.bottom - frame.top;
  if (!(gw > 0 && gh > 0 && fw > 0 && fh > 0)) return null;
  const s = Math.max(fw / gw, fh / gh);
  const cx = (frame.left + frame.right) / 2, cy = (frame.top + frame.bottom) / 2;
  return {
    itemTransform: [s, 0, 0, s, cx - s * gw / 2, cy - s * gh / 2],
    graphicBounds: { left: 0, top: 0, right: gw, bottom: gh },
    scale: s,
  };
}

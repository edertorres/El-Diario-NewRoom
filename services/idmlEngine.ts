import { getImageInfo, boundsOfAnchors, computeFillProportionally, ImageInfo } from '../utils/imageFit';
import { applyFolio, readFolio, isFolioStoryXml, FolioValues } from '../utils/folio';
import { parseMarkup, detectIntertitleRule, matchesIntertitleRule, styleLastName, avoidRunt, protectLastWord, isRuntBodyStory, splitRuns, trimRuns, runsText, type Run } from '../utils/textMarkup';
import { getAvoidRunts } from '../utils/typography';
import { unwrapEmptyFrames, isEmptyText } from '../utils/textWrap';
import { applyFitToXml, fitMatches, type StoryFit } from '../utils/copyfit';
import { adaptStaleFit } from '../utils/staleFit';
import { loadFits, saveFits, templateId } from '../utils/fitStore';
import { findTableBlocks } from '../utils/tables';
import { detectTableStyles, injectTableStyles, needsInjection, tableParagraphsXml, type TableStyleSetup } from '../utils/tableXml';
import { IDMLSpread, IDMLStory, TextFrame, ImageFrame, IDMLParagraph, IDMLCharacterRange, IDMLPage, GenericFrame } from '../types';

const parser = typeof DOMParser !== 'undefined' ? new DOMParser() : null;
const serializer = typeof XMLSerializer !== 'undefined' ? new XMLSerializer() : null;

const normalizeId = (id: string | null): string => {
  if (!id) return "";
  let clean = id.split('/').pop() || id;
  clean = clean.replace(/\.xml$/i, '');
  clean = clean.replace(/^Story_/i, '');
  return clean;
};

// Función para normalizar tags (igual que en el editor)
const normalizeTag = (tag: string | null | undefined): string => {
  if (!tag) return '';
  // Eliminar espacios al inicio y final, eliminar todos los espacios internos, convertir a mayúsculas
  return tag.trim().replace(/\s+/g, '').toUpperCase();
};

/** Nombre con que el IDML enlaza la foto de una etiqueta (`file:NOMBRE.ext`); el mismo que usan `bulkUpdateImages` y `generatePreviewBlob`. */
export const imageLinkName = (tag: string, file: { name: string }): string =>
  `${tag.trim().replace(/[^a-zA-Z0-9_]/g, '_').toUpperCase()}.${file.name.includes('.') ? file.name.split('.').pop() : 'jpg'}`;

export class IDMLEngine {
  private zip: any = null;
  private stories: Map<string, IDMLStory> = new Map();
  private spreads: Map<string, IDMLSpread> = new Map();
  private originalFileName: string = "document.idml";
  private originalBuffer: ArrayBuffer | null = null;
  public styles: any = {};
  /** Resources/Styles.xml tal como vino en la plantilla (las tablas inyectan sus estilos sobre una copia; ver tableStylesXml). */
  private stylesXml = '';
  private tableSetup: TableStyleSetup | null = null;
  public fonts: any[] = [];
  public swatches: any[] = [];
  public pageSettings: { width: number, height: number, zeroPoint?: { x: number, y: number } } = { width: 595.275590551181, height: 841.889763779528, zeroPoint: { x: 0, y: 0 } };
  public automaticRelink: { enabled: boolean, destinationFolder?: string } = { enabled: true };
  /** Folio (fecha/sección/nº página) a escribir en el IDML generado; null = el de la plantilla. */
  private folio: FolioValues | null = null;
  private _parser: any = parser;
  private _serializer: any = serializer;

  private getParser() {
    if (this._parser) return this._parser;
    if (typeof DOMParser !== 'undefined') {
      this._parser = new DOMParser();
      return this._parser;
    }
    throw new Error("DOMParser not available");
  }

  private getSerializer() {
    if (this._serializer) return this._serializer;
    if (typeof XMLSerializer !== 'undefined') {
      this._serializer = new XMLSerializer();
      return this._serializer;
    }
    throw new Error("XMLSerializer not available");
  }


  // --- UTILIDADES MATRICIALES ---
  private multiplyMatrices(m1: number[], m2: number[]): number[] {
    return [
      m1[0] * m2[0] + m1[2] * m2[1],
      m1[1] * m2[0] + m1[3] * m2[1],
      m1[0] * m2[2] + m1[2] * m2[3],
      m1[1] * m2[2] + m1[3] * m2[3],
      m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
      m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
    ];
  }

  private applyMatrix(matrix: number[], x: number, y: number) {
    return {
      x: matrix[0] * x + matrix[2] * y + matrix[4],
      y: matrix[1] * x + matrix[3] * y + matrix[5]
    };
  }

  private getGlobalMatrix(element: Element): number[] {
    let matrix = [1, 0, 0, 1, 0, 0];
    const selfTransform = element.getAttribute('ItemTransform');
    if (selfTransform) {
      matrix = selfTransform.split(' ').map(Number);
    }

    let current = element.parentElement;
    const visited = new Set();

    while (current && !visited.has(current)) {
      visited.add(current);
      const transform = current.getAttribute('ItemTransform');
      if (transform) {
        const parentMatrix = transform.split(' ').map(Number);
        matrix = this.multiplyMatrices(parentMatrix, matrix);
      }

      const localName = this.getLocalName(current);
      if (['spread', 'document', 'idpkg:spread'].includes(localName)) {
        break;
      }
      current = current.parentElement;
    }
    return matrix;
  }

  async loadFile(file: File): Promise<{ stories: IDMLStory[]; spreads: IDMLSpread[] }> {
    if ((window as any).JSZip === undefined) throw new Error("JSZip no cargado");
    this.originalFileName = file.name;

    try {
      this.zip = new (window as any).JSZip();
      const buffer = await file.arrayBuffer();
      this.originalBuffer = buffer.slice(0);
      const zipContent = await this.zip.loadAsync(buffer);

      this.stories.clear();
      this.spreads.clear();
      this.styles = {};
      this.stylesXml = '';
      this.tableSetup = null;
      // los ajustes de "Ajustar" son de cada plantilla: se restauran los guardados para esta (mismo nombre y tamaño)
      this.fitsKey = this.fitsScope ?? templateId(file.name, buffer.byteLength);
      this.fits = loadFits(this.fitsKey);
      this.fonts = [];
      this.swatches = [];

      const storyFiles: any[] = [];
      const spreadFiles: any[] = [];

      zipContent.forEach((relativePath: string, zipEntry: any) => {
        const lowerPath = relativePath.toLowerCase();
        if (lowerPath.includes("stories/") && lowerPath.endsWith(".xml")) storyFiles.push(zipEntry);
        if ((lowerPath.includes("spreads/") || lowerPath.includes("masterspreads/")) && lowerPath.endsWith(".xml")) spreadFiles.push(zipEntry);
      });

      for (const entry of spreadFiles) {
        const xmlContent = await entry.async("string");
        const spread = this.parseSpreadXML(entry.name, xmlContent, entry.name.includes("master") ? 'master' : 'spread');
        if (spread) this.spreads.set(spread.id, spread);
      }

      const processedStories: IDMLStory[] = [];
      for (const entry of storyFiles) {
        const xmlContent = await entry.async("string");
        const story = this.parseStoryXML(entry.name, xmlContent);
        if (story) {
          const normStoryId = normalizeId(story.id);
          for (const spread of Array.from(this.spreads.values())) {
            const frame = spread.frames.find(f => normalizeId(f.storyId) === normStoryId);
            if (frame && frame.scriptLabel) {
              story.scriptLabel = frame.scriptLabel;
              break;
            }
          }
          this.stories.set(normStoryId, story);
          processedStories.push(story);
        }
      }

      await this.extractMetadata(zipContent);
      for (const st of processedStories) {
        st.intertitleRule = detectIntertitleRule(this.styles, this.dominantParagraphStyle(st.paragraphs));
      }

      return {
        stories: processedStories.sort((a, b) => (a.scriptLabel ? -1 : 1)),
        spreads: Array.from(this.spreads.values())
      };
    } catch (e) {
      console.error("Error IDML Engine:", e);
      throw e;
    }
  }

  private async extractMetadata(zip: any) {
    // 1. Estilos
    const stylesEntry = zip.file("Resources/Styles.xml");
    if (stylesEntry) {
      const xml = await stylesEntry.async("string");
      this.stylesXml = xml;
      const doc = this.getParser().parseFromString(xml, "application/xml");

      const extractStyleAttrs = (elem: Element) => {
        const attrs: Record<string, string> = {};
        for (let i = 0; i < elem.attributes.length; i++) {
          const attr = elem.attributes[i] as Attr;
          attrs[attr.name] = attr.value;
        }
        // También buscar en <Properties>
        const props = (elem.getElementsByTagName("Properties")[0]) as Element | undefined;
        if (props) {
          for (let i = 0; i < props.children.length; i++) {
            const child = props.children[i] as Element;
            if (child.textContent) attrs[child.tagName] = child.textContent;
          }
        }
        return attrs;
      };

      const pStyles = doc.getElementsByTagName("ParagraphStyle");
      for (let i = 0; i < pStyles.length; i++) {
        const style = pStyles[i];
        const name = style.getAttribute("Name");
        const self = style.getAttribute("Self");
        if (self) {
          this.styles[self] = {
            type: 'paragraph',
            name: name || self,
            self: self,
            attributes: extractStyleAttrs(style),
            grep: Array.from(style.getElementsByTagName("ListItem")).map((li: Element) => ({
              charStyle: li.getElementsByTagName("AppliedCharacterStyle")[0]?.textContent || '',
              expr: li.getElementsByTagName("GrepExpression")[0]?.textContent || ''
            })).filter(g => g.charStyle && g.expr)
          };
          if (name) this.styles[name] = this.styles[self];
        }
      }
      const cStyles = doc.getElementsByTagName("CharacterStyle");
      for (let i = 0; i < cStyles.length; i++) {
        const style = cStyles[i];
        const name = style.getAttribute("Name");
        const self = style.getAttribute("Self");
        if (self) {
          this.styles[self] = {
            type: 'character',
            name: name || self,
            self: self,
            attributes: extractStyleAttrs(style)
          };
          if (name) this.styles[name] = this.styles[self];
        }
      }
    }

    // 2. Gráficos (Colores, Tintas, Gradientes)
    const graphicEntry = zip.file("Resources/Graphic.xml");
    if (graphicEntry) {
      const xml = await graphicEntry.async("string");
      const doc = this.getParser().parseFromString(xml, "application/xml");

      // Colores
      const colors = doc.getElementsByTagName("Color");
      for (let i = 0; i < colors.length; i++) {
        const c = colors[i] as Element;
        const self = c.getAttribute("Self");
        if (self) {
          this.swatches[self] = {
            type: 'color',
            space: c.getAttribute("Space"),
            values: c.getAttribute("ColorValue")?.split(' ').map(Number) || []
          };
        }
      }

      // Tintas
      const tints = doc.getElementsByTagName("Tint");
      for (let i = 0; i < tints.length; i++) {
        const t = tints[i] as Element;
        const self = t.getAttribute("Self");
        if (self) {
          this.swatches[self] = {
            type: 'tint',
            baseColor: t.getAttribute("BaseColor"),
            value: parseFloat(t.getAttribute("TintValue") || "100")
          };
        }
      }
    }

    // 3. Preferencias (Tamaño de página y ZeroPoint)
    const prefEntry = zip.file("Resources/Preferences.xml");
    const designmapEntry = zip.file("designmap.xml");

    let zeroPoint = { x: 0, y: 0 };
    if (designmapEntry) {
      const xml = await designmapEntry.async("string");
      const doc = this.getParser().parseFromString(xml, "application/xml");
      const docElem = doc.getElementsByTagName("Document")[0] as Element | undefined;
      if (docElem) {
        const zeroPointAttr = doc.documentElement.getAttribute("ZeroPoint");
        if (zeroPointAttr) {
          const parts = zeroPointAttr.split(' ').map(Number);
          zeroPoint = { x: parts[0] || 0, y: parts[1] || 0 };
        }
      }
    }

    if (prefEntry) {
      const xml = await prefEntry.async("string");
      const doc = this.getParser().parseFromString(xml, "application/xml");
      const docPref = doc.getElementsByTagName("DocumentPreference")[0];
      if (docPref) {
        const w = parseFloat(docPref.getAttribute("PageWidth") || "595.28");
        const h = parseFloat(docPref.getAttribute("PageHeight") || "841.89");
        this.pageSettings = { width: w, height: h, zeroPoint };
      }
    }

    // 4. Fuentes
    const fontsEntry = zip.file("Resources/Fonts.xml");
    if (fontsEntry) {
      const xml = await fontsEntry.async("string");
      const doc = this.getParser().parseFromString(xml, "application/xml");
      const fontElems = doc.getElementsByTagName("Font");
      for (let i = 0; i < fontElems.length; i++) {
        const fElem = fontElems[i] as Element;
        this.fonts.push({
          name: fElem.getAttribute("Name"),
          postScript: fElem.getAttribute("PostScriptName")
        });
      }
    }
  }

  private getLocalName(node: Node): string {
    return (node instanceof Element ? (node.localName || node.tagName.split(':').pop() || "") : "").toLowerCase();
  }

  private extractFileNameFromURI(uri: string): string {
    if (!uri) return "";
    const cleanUri = uri.startsWith("file:") ? uri.substring(5) : uri;
    let decodedUri = cleanUri;
    try {
      decodedUri = decodeURIComponent(cleanUri);
    } catch (e) {
      console.warn(`[IDML Engine] No se pudo decodificar la URI: ${cleanUri}`, e);
    }
    const parts = decodedUri.split(/[/\\]/);
    const fileName = parts.pop() || "";
    return fileName.trim();
  }

  private findScriptLabel(node: Element): string | undefined {
    const labelAttrs = ["Label", "label", "ScriptLabel", "Name"];
    for (const attr of labelAttrs) {
      const val = node.getAttribute(attr);
      if (val && val.trim() && !val.startsWith("$ID/") && !val.startsWith("u") && isNaN(Number(val))) return val.trim();
    }
    const descendants = node.getElementsByTagName("*");
    for (let i = 0; i < descendants.length; i++) {
      const el = descendants[i];
      const name = this.getLocalName(el);
      if (name === "keyvaluepair") {
        const key = (el.getAttribute("Key") || el.getAttribute("key") || "").toLowerCase();
        if (key === "label") {
          const val = el.getAttribute("Value") || el.getAttribute("value");
          if (val && val.trim()) return val.trim();
        }
      }
      if (name === "label" && el.textContent?.trim()) return el.textContent.trim();
    }
    return undefined;
  }

  private parseSpreadXML(filename: string, xmlString: string, type: 'spread' | 'master'): IDMLSpread | null {
    try {
      const doc = this.getParser().parseFromString(xmlString, "application/xml");
      const frames: TextFrame[] = [];
      const imageFrames: ImageFrame[] = [];
      const genericFrames: GenericFrame[] = [];
      const allElements = doc.getElementsByTagName("*");

      const pages: IDMLPage[] = [];
      const pageElements = doc.getElementsByTagName('Page');
      for (let i = 0; i < pageElements.length; i++) {
        const pElem = pageElements[i];
        const transform = pElem.getAttribute('ItemTransform');
        if (transform) {
          const matrix = transform.split(' ').map(Number);
          pages.push({
            id: pElem.getAttribute('Self') || `page_${i}`,
            offsetX: matrix[4],
            offsetY: matrix[5]
          });
        }
      }

      for (let i = 0; i < allElements.length; i++) {
        const node = allElements[i] as Element;
        const localName = this.getLocalName(node);

        if (localName === 'textframe') {
          const parentStory = node.getAttribute("ParentStory");
          if (parentStory) {
            const geometry = this.extractGeometry(node, pages);
            const styles = this.extractStyles(node);

            let colCount = 1;
            let colGutter = 12;
            const tfPref = node.getElementsByTagName("TextFramePreference")[0];
            if (tfPref) {
              colCount = parseInt(tfPref.getAttribute("TextColumnCount") || "1");
              colGutter = parseFloat(tfPref.getAttribute("TextColumnGutter") || "12");
            }

            frames.push({
              id: node.getAttribute("Self") || `tf_${i}`,
              storyId: normalizeId(parentStory),
              bounds: geometry.bounds,
              pageId: geometry.pageId,
              matrix: geometry.matrix,
              rotation: geometry.rotation,
              scriptLabel: this.findScriptLabel(node),
              columnCount: colCount,
              columnGutter: colGutter,
              fillColor: styles.fillColor,
              strokeColor: styles.strokeColor,
              strokeWeight: styles.strokeWeight,
              width: geometry.width,
              height: geometry.height,
              scaleX: geometry.scaleX,
              scaleY: geometry.scaleY,
              styles: styles,
              attributes: this.extractAttributesFromElement(node)
            });
          }
        }

        if (['rectangle', 'oval', 'polygon', 'graphicline'].includes(localName)) {
          const label = this.findScriptLabel(node);
          const geometry = this.extractGeometry(node, pages);
          const styles = this.extractStyles(node);

          const imageContent = Array.from(node.getElementsByTagName("*")).find(n =>
            ['image', 'pdf', 'eps', 'importedpage'].includes(this.getLocalName(n))
          );

          // Un aviso que colocó el maquetador (etiqueta AVISO_…) es publicidad ya puesta, no una foto que los redactores rellenen
          if (imageContent && !/^AVISO_/i.test(label || '')) {
            const linkNode = Array.from(imageContent.getElementsByTagName("*")).find(n => this.getLocalName(n) === 'link');
            const uri = linkNode ? (linkNode as Element).getAttribute("LinkResourceURI") || "" : "";
            imageFrames.push({
              id: node.getAttribute("Self") || `img_${i}`,
              scriptLabel: label || "",
              currentLinkUri: uri,
              parentSpreadId: filename,
              fileName: uri.split('/').pop() || "",
              bounds: geometry.bounds,
              matrix: geometry.matrix,
              rotation: geometry.rotation,
              fillColor: styles.fillColor,
              strokeColor: styles.strokeColor,
              strokeWeight: styles.strokeWeight,
              width: geometry.width,
              height: geometry.height,
              scaleX: geometry.scaleX,
              scaleY: geometry.scaleY,
              path: geometry.path,
              pageId: geometry.pageId,
              styles: styles,
              attributes: this.extractAttributesFromElement(node)
            });
          } else {
            genericFrames.push({
              id: node.getAttribute("Self") || `gen_${i}`,
              contentType: localName as any,
              scriptLabel: label,
              bounds: geometry.bounds,
              matrix: geometry.matrix,
              rotation: geometry.rotation,
              fillColor: styles.fillColor,
              strokeColor: styles.strokeColor,
              strokeWeight: styles.strokeWeight,
              width: geometry.width,
              height: geometry.height,
              scaleX: geometry.scaleX,
              scaleY: geometry.scaleY,
              path: geometry.path,
              pageId: geometry.pageId,
              styles: styles,
              attributes: this.extractAttributesFromElement(node)
            });
          }
        }
      }
      return { id: filename, name: filename, frames, imageFrames, genericFrames, pages, type, originalXml: xmlString };
    } catch (e) {
      console.error("Error parsing spread:", filename, e);
      return null;
    }
  }

  private extractGeometry(node: Element, pages: IDMLPage[] = []) {
    const globalMatrix = this.getGlobalMatrix(node);
    let x = 0, y = 0, width = 100, height = 100, rotation = 0;
    const path: { x: number, y: number }[] = [];

    const pg = node.getElementsByTagName('PathGeometry')[0];
    if (pg) {
      const points: { x: number, y: number }[] = [];
      const paths = pg.getElementsByTagName('GeometryPathType');
      for (let i = 0; i < paths.length; i++) {
        const pts = Array.from(paths[i].getElementsByTagName('PathPointType'))
          .map(p => p.getAttribute('Anchor')?.split(' ').map(Number) || [0, 0]);
        pts.forEach(p => {
          path.push({ x: p[0], y: p[1] });
          points.push(this.applyMatrix(globalMatrix, p[0], p[1]));
        });
      }
      if (points.length > 0) {
        const xs = points.map(p => p.x);
        const ys = points.map(p => p.y);
        x = Math.min(...xs);
        y = Math.min(...ys);
        width = Math.max(...xs) - x;
        height = Math.max(...ys) - y;
      }
    } else {
      const boundsStr = node.getAttribute('GeometricBounds');
      if (boundsStr) {
        const b = boundsStr.split(' ').map(Number); // [y0, x0, y1, x1]
        const corners = [
          this.applyMatrix(globalMatrix, b[1], b[0]),
          this.applyMatrix(globalMatrix, b[3], b[0]),
          this.applyMatrix(globalMatrix, b[1], b[2]),
          this.applyMatrix(globalMatrix, b[3], b[2])
        ];
        const xs = corners.map(p => p.x);
        const ys = corners.map(p => p.y);
        x = Math.min(...xs);
        y = Math.min(...ys);
        width = Math.max(...xs) - x;
        height = Math.max(...ys) - y;
      }
    }

    const centerX = x + (width / 2);
    let closestPage: IDMLPage = pages[0] || { id: 'default', offsetX: 0, offsetY: 0 };
    if (pages.length > 1) {
      let minDistance = Infinity;
      const pageUnitWidth = this.pageSettings.width;
      pages.forEach(p => {
        const pageCenterX = p.offsetX + (pageUnitWidth / 2);
        const dist = Math.abs(centerX - pageCenterX);
        if (dist < minDistance) {
          minDistance = dist;
          closestPage = p;
        }
      });
    }

    x = x - closestPage.offsetX;
    y = y - closestPage.offsetY;

    rotation = -Math.atan2(globalMatrix[1], globalMatrix[0]) * (180 / Math.PI);
    if (rotation < 0) rotation += 360;

    const scaleX = Math.sqrt(globalMatrix[0] * globalMatrix[0] + globalMatrix[1] * globalMatrix[1]);
    const scaleY = Math.sqrt(globalMatrix[2] * globalMatrix[2] + globalMatrix[3] * globalMatrix[3]);

    return {
      bounds: [y, x, y + height, x + width] as [number, number, number, number],
      matrix: globalMatrix,
      rotation,
      width,
      height,
      scaleX,
      scaleY,
      pageId: closestPage.id,
      path: path.length > 0 ? path : undefined
    };
  }

  private extractStyles(node: Element) {
    const styles: any = {};
    const attrNames = [
      'FillColor', 'StrokeColor', 'StrokeWeight', 'Opacity',
      'FontStyle', 'PointSize', 'Justification', 'Tracking',
      'KerningMethod', 'Leading', 'Hyphenation', 'LeftIndent',
      'RightIndent', 'FirstLineIndent', 'SpaceBefore', 'SpaceAfter'
    ];
    for (const attr of attrNames) {
      const val = node.getAttribute(attr);
      if (val) {
        const key = attr === 'PointSize' ? 'fontSize' : attr.charAt(0).toLowerCase() + attr.slice(1);
        styles[key] = val;
      }
    }

    const props = node.getElementsByTagName("Properties")[0];
    if (props) {
      const propMap: Record<string, string> = {
        'FillColor': 'fillColor',
        'StrokeColor': 'strokeColor',
        'StrokeWeight': 'strokeWeight',
        'Leading': 'leading',
        'Tracking': 'tracking',
        'PointSize': 'fontSize'
      };
      for (const [idmlProp, styleKey] of Object.entries(propMap)) {
        const pElem = props.getElementsByTagName(idmlProp)[0];
        if (pElem && pElem.textContent) {
          styles[styleKey] = pElem.textContent;
        }
      }
    }
    return styles;
  }

  private extractAttributesFromElement(element: Element): Record<string, string> {
    const attributes: Record<string, string> = {};
    const attrs = element.attributes;

    for (let i = 0; i < attrs.length; i++) {
      const attr = attrs[i];
      if (!['Self', 'ItemTransform', 'GeometricBounds'].includes(attr.name)) {
        attributes[attr.name] = attr.value;
      }
    }

    return attributes;
  }

  private parseStoryXML(filename: string, xmlString: string): IDMLStory | null {
    try {
      const doc = this.getParser().parseFromString(xmlString, "application/xml");
      const storyNodes = Array.from(doc.getElementsByTagName("*")).filter(n => this.getLocalName(n) === "story");
      const storyNode = storyNodes[0] as Element | undefined;
      if (!storyNode) return null;

      const selfId = storyNode.getAttribute("Self") || storyNode.getAttribute("self");
      const paragraphs: IDMLParagraph[] = [];
      const paragraphRangeElems = Array.from(doc.getElementsByTagName("ParagraphStyleRange"));

      for (const paraRange of paragraphRangeElems as Element[]) {
        const appliedStyle = paraRange.getAttribute("AppliedParagraphStyle") || "";
        const overrides: Record<string, string> = {};
        const attrNames = [
          'LeftIndent', 'RightIndent', 'FirstLineIndent', 'LastLineIndent',
          'SpaceBefore', 'SpaceAfter', 'Leading', 'PointSize', 'Justification',
          'AlignToBaseline', 'AppliedFont'
        ];

        for (const attr of attrNames) {
          const val = (paraRange as Element).getAttribute(attr);
          if (val) overrides[attr] = val;
        }

        const props = paraRange.getElementsByTagName('Properties')[0];
        if (props) {
          attrNames.forEach(attr => {
            const pElem = props.getElementsByTagName(attr)[0] as Element | undefined;
            if (pElem && pElem.textContent) overrides[attr] = pElem.textContent;
          });
        }

        const charRanges = this.extractCharacterRangesFromParagraph(paraRange);
        let currentParaContent: IDMLCharacterRange[] = [];

        for (const cr of charRanges) {
          if (cr.content.includes('\r')) {
            const parts = cr.content.split('\r');
            for (let i = 0; i < parts.length; i++) {
              if (parts[i].length > 0) {
                currentParaContent.push({ ...cr, content: parts[i] });
              }
              if (i < parts.length - 1) {
                paragraphs.push({
                  appliedStyle,
                  overrides: { ...overrides },
                  characterRanges: [...currentParaContent]
                });
                currentParaContent = [];
              }
            }
          } else {
            currentParaContent.push(cr);
          }
        }
        if (currentParaContent.length > 0) {
          paragraphs.push({
            appliedStyle,
            overrides: { ...overrides },
            characterRanges: currentParaContent
          });
        }
      }

      const storyScriptLabel = this.findScriptLabel(storyNode as Element);
      const isLeyendaStory = storyScriptLabel && storyScriptLabel.toUpperCase().startsWith('LEYENDA');

      let fullText = "";
      paragraphs.forEach((p, idx) => {
        p.characterRanges.forEach(cr => {
          if (isLeyendaStory) {
            const font = cr.attributes?.['AppliedFont'] || '';
            if (font.toLowerCase().includes('zapfdingbats')) return;
            if (cr.appliedStyle && cr.appliedStyle.includes('CREDITOLEYENDA')) {
              fullText += '@@' + cr.content;
              return;
            }
          }
          fullText += cr.content;
        });
        if (idx < paragraphs.length - 1) fullText += "\n\n";
      });

      return {
        id: normalizeId(selfId || filename),
        name: filename,
        content: fullText.trim(),
        originalXml: xmlString,
        isModified: false,
        initialWordCount: fullText.trim().split(/\s+/).filter(w => w.length > 0).length,
        initialCharCount: fullText.trim().length,
        scriptLabel: this.findScriptLabel(storyNode as Element),
        paragraphs
      };
    } catch (e) {
      console.error("Error parsing story:", filename, e);
      return null;
    }
  }

  private extractCharacterRangesFromParagraph(paraRange: Element): IDMLCharacterRange[] {
    const charRanges: IDMLCharacterRange[] = [];
    const characterStyleRanges = Array.from(paraRange.getElementsByTagName('CharacterStyleRange'));

    for (const charRange of characterStyleRanges as Element[]) {
      const appliedStyle = charRange.getAttribute('AppliedCharacterStyle') || "";
      let combinedContent = '';
      const children = charRange.childNodes;
      for (let j = 0; j < children.length; j++) {
        const child = children[j];
        if (this.getLocalName(child) === 'content') {
          combinedContent += child.textContent || '';
        } else if (this.getLocalName(child) === 'br') {
          combinedContent += '\r';
        }
      }

      if (combinedContent.length > 0) {
        charRanges.push({
          appliedStyle,
          content: combinedContent,
          attributes: this.extractCharacterRangeAttributes(charRange),
          originalNode: charRange
        });
      }
    }
    return charRanges;
  }

  private extractCharacterRangeAttributes(charRange: Element): Record<string, string> {
    const attrs: Record<string, string> = {};
    const attrNames = [
      'FillColor', 'StrokeColor', 'FontStyle', 'PointSize', 'Tracking',
      'KerningMethod', 'HorizontalScale', 'VerticalScale', 'BaselineShift',
      'Capitalization', 'Ligatures', 'Underline', 'StrikeThru', 'AppliedFont'
    ];

    for (const attrName of attrNames) {
      const value = charRange.getAttribute(attrName);
      if (value) attrs[attrName] = value;
    }

    const props = charRange.getElementsByTagName('Properties')[0];
    if (props) {
      attrNames.forEach(attr => {
        const pElem = props.getElementsByTagName(attr)[0];
        if (pElem && pElem.textContent) attrs[attr] = pElem.textContent;
      });
    }
    return attrs;
  }

  private isBulletParagraph(charRanges: IDMLCharacterRange[]): boolean {
    if (charRanges.length < 3) return false;
    const firstRange = charRanges[0];

    // Si el primer rango contiene un objeto anclado, no lo tratamos como bala de texto
    // para evitar duplicidad, ya que los objetos anclados se manejan globalmente.
    if (firstRange.content.includes('\uFFFC')) return false;

    const font = firstRange.attributes?.['AppliedFont'] || '';
    if (font.toLowerCase().includes('zapfdingbats')) return true;
    if (firstRange.appliedStyle && firstRange.appliedStyle.toLowerCase().includes('bala')) return true;
    if (firstRange.content.length > 0 && firstRange.content.length < 5 && charRanges.length >= 2) {
      const secondRange = charRanges[1];
      if (secondRange.content.trim().length === 0 && secondRange.content.length < 10) return true;
    }
    return false;
  }

  /** Tramo de cuerpo de un párrafo: el de texto más largo que no sea de símbolos ni lleve objetos anclados (null si no hay). */
  private pickBodyRange(pRange: Element): Element | null {
    let best: Element | null = null;
    let bestLen = 0;
    for (const csr of Array.from(pRange.getElementsByTagName('CharacterStyleRange')) as Element[]) {
      const kids = Array.from(csr.childNodes).filter(n => n.nodeType === 1) as Element[];
      if (kids.some(k => !['properties', 'content', 'br'].includes(this.getLocalName(k)))) continue; // objeto anclado
      const font = csr.getAttribute('AppliedFont') || csr.getElementsByTagName('AppliedFont')[0]?.textContent || '';
      if (font.toLowerCase().includes('zapfdingbats')) continue;
      const text = kids.filter(k => this.getLocalName(k) === 'content').map(k => k.textContent || '').join('').trim();
      if (text.length > bestLen) { best = csr; bestLen = text.length; }
    }
    return best;
  }

  /** Interruptor de "evitar líneas cortas" (por defecto el ajuste guardado; los tests pueden forzarlo). */
  public avoidRuntsOverride: boolean | null = null;

  /** Estilo de párrafo de cuerpo de una historia: el que domina en el texto (más caracteres), no un nombre fijo. */
  private dominantParagraphStyle(paragraphs: IDMLParagraph[] | undefined): string | null {
    const weight = new Map<string, number>();
    for (const p of paragraphs ?? []) {
      if (!p.appliedStyle) continue;
      const n = p.characterRanges.reduce((a, r) => a + (r.content?.replace(/\s+/g, '').length ?? 0), 0);
      weight.set(p.appliedStyle, (weight.get(p.appliedStyle) ?? 0) + n);
    }
    let best: string | null = null, bestN = -1;
    for (const [k, n] of weight) if (n > bestN) { best = k; bestN = n; }
    return best;
  }

  /**
   * Pone un tramo en negrita con `FontStyle` local en la variante negrita de la fuente del tramo (la familia la sigue
   * dando el estilo de párrafo): "Bold", o "Bold Italic" si el tramo/estilo es cursiva; si ya es Bold/Black/Heavy no
   * se toca. DesignCraft resuelve FontStyle contra las fuentes instaladas de la familia (Heuristica, Playfair
   * Display, Source Sans 3... traen Bold). No depende de nombres de estilo de carácter.
   */
  private applyBold(range: Element, pRange: Element | null): void {
    let fs = range.getAttribute('FontStyle') || '';
    if (!fs && pRange) {
      const ps: any = this.styles[pRange.getAttribute('AppliedParagraphStyle') || ''];
      fs = ps?.attributes?.FontStyle || '';
    }
    if (/bold|black|heavy/i.test(fs)) return;
    range.setAttribute('FontStyle', /italic|oblique/i.test(fs) ? 'Bold Italic' : 'Bold');
  }

  /** Atributos efectivos de un estilo de párrafo siguiendo BasedOn (el propio gana). */
  private paragraphStyleAttrs(self: string): Record<string, string> {
    const chain: Array<Record<string, string>> = [];
    let cur: any = this.styles[self];
    for (let i = 0; cur && i < 6; i++) {
      chain.push(cur.attributes || {});
      const base = (cur.attributes || {}).BasedOn;
      cur = base && base !== self && this.styles[base] && this.styles[base].type === 'paragraph' ? this.styles[base] : null;
    }
    return Object.assign({}, ...chain.reverse());
  }

  /**
   * Anula localmente en un tramo el formato del estilo de carácter que el GREP del estilo de párrafo de cuerpo aplica
   * a las líneas que cumplen la regla de intertítulo (p. ej. `^.{1,40}$` -> X): el tramo recibe como formato local el
   * valor que tiene el estilo de párrafo (o el valor por defecto) para cada atributo que el estilo de carácter cambia,
   * de modo que una línea que NO es intertítulo (escapada con "\\") se ve como cuerpo. El formato local gana sobre el
   * GREP (verificado en DesignCraft).
   */
  private neutralizeGrepStyles(doc: Document, range: Element, paragraphStyle: string, visible: string): void {
    const ps: any = this.styles[paragraphStyle];
    // solo los GREP de línea entera que alcanzan a este párrafo
    const greps: Array<{ charStyle: string; expr: string }> = ((ps?.grep || []) as Array<{ charStyle: string; expr: string }>).filter(g =>
      matchesIntertitleRule(visible, { expr: g.expr.trim(), charStyle: g.charStyle, max: null }) && /^\^/.test(g.expr.trim()));
    if (!greps.length) return;
    const pAttrs = this.paragraphStyleAttrs(paragraphStyle);
    const defaults: Record<string, string> = {
      FontStyle: 'Regular', Capitalization: 'Normal', FillColor: 'Color/Black', FillTint: '100', Tracking: '0',
      Underline: 'false', StrikeThru: 'false', Position: 'Normal', BaselineShift: '0', HorizontalScale: '100', VerticalScale: '100',
      KerningValue: '0', Skew: '0', OTFFigureStyle: 'Default', Ligatures: 'true',
    };
    const attrKeys = Object.keys(defaults).concat(['PointSize']);
    let props = range.getElementsByTagName('Properties')[0] as Element | undefined;
    const setProp = (name: string, type: string, value: string) => {
      if (!props) { props = doc.createElement('Properties'); range.insertBefore(props, range.firstChild); }
      Array.from(props.getElementsByTagName(name)).forEach(e => props!.removeChild(e));
      const el = doc.createElement(name);
      el.setAttribute('type', type);
      el.textContent = value;
      props.appendChild(el);
    };
    for (const g of greps) {
      const cs: any = this.styles[g.charStyle] || Object.values(this.styles).find((x: any) => x?.type === 'character' && x.self === g.charStyle);
      const ca: Record<string, string> = cs?.attributes || {};
      for (const k of attrKeys) {
        if (!(k in ca)) continue;
        if (range.hasAttribute(k)) continue; // formato local previo del cuerpo: se respeta
        const v = pAttrs[k] ?? defaults[k];
        if (v != null) range.setAttribute(k, v);
      }
      if (ca.AppliedFont) setProp('AppliedFont', 'string', pAttrs.AppliedFont || (ps?.attributes?.AppliedFont) || 'Minion Pro');
      if (ca.Leading) {
        const l = pAttrs.Leading;
        if (l && l !== 'Auto') setProp('Leading', 'unit', l); else setProp('Leading', 'enumeration', 'Auto');
      }
    }
  }

  /** Un CharacterStyleRange por tramo (negrita o no): `makeBase` da un rango vacío con el formato local del cuerpo. */
  private makeRunRanges(doc: Document, runs: Run[], makeBase: () => Element, pRange: Element | null): Element[] {
    const list = runs.length ? runs : [{ text: '', bold: false }];
    return list.map((r, i) => {
      const range = makeBase();
      const content = doc.createElement("Content");
      content.textContent = r.text;
      range.appendChild(content);
      if (r.bold) this.applyBold(range, pRange);
      if (r.noBreak) range.setAttribute("NoBreak", "true");
      if (i === list.length - 1) range.appendChild(doc.createElement("Br"));
      return range;
    });
  }

  private createParagraphRange(
    doc: Document,
    text: string | Run[],
    bulletTemplate: { ranges: IDMLCharacterRange[], paragraphStyle: string } | null,
    basePTemplate: Element | null,
    charTemplate?: Element | null,
    overrideStyle?: string
  ): Element {
    const runs: Run[] = typeof text === 'string' ? [{ text: text || "", bold: false }] : text;
    const pRange = basePTemplate ? basePTemplate.cloneNode(false) as Element : doc.createElement("ParagraphStyleRange");

    if (overrideStyle) {
      pRange.setAttribute("AppliedParagraphStyle", overrideStyle);
    } else if (bulletTemplate) {
      pRange.setAttribute("AppliedParagraphStyle", bulletTemplate.paragraphStyle);
    }

    if (bulletTemplate) {
      for (let i = 0; i < Math.min(2, bulletTemplate.ranges.length); i++) {
        const charRange = bulletTemplate.ranges[i];
        if (charRange.originalNode) {
          const importedRange = doc.importNode(charRange.originalNode, true) as Element;
          pRange.appendChild(importedRange);
        }
      }

      const makeBase = (): Element => {
        let textRange: Element;
        if (bulletTemplate.ranges.length >= 3 && bulletTemplate.ranges[2].originalNode) {
          textRange = doc.importNode(bulletTemplate.ranges[2].originalNode, true) as Element;
          const children = Array.from(textRange.childNodes);
          for (const child of children) {
            const name = this.getLocalName(child);
            if (name === 'content' || name === 'br') {
              textRange.removeChild(child);
            }
          }
        } else {
          textRange = doc.createElement("CharacterStyleRange");
          textRange.setAttribute("AppliedCharacterStyle", "CharacterStyle/$ID/[No character style]");
        }
        return textRange;
      };
      for (const r of this.makeRunRanges(doc, runs, makeBase, pRange)) pRange.appendChild(r);
    } else {
      const makeBase = (): Element => {
        let textRange: Element;
        if (charTemplate) {
          textRange = charTemplate.cloneNode(false) as Element;
          const templateProps = charTemplate.getElementsByTagName('Properties')[0];
          if (templateProps) {
            textRange.appendChild(doc.importNode(templateProps, true));
          }
        } else {
          textRange = doc.createElement("CharacterStyleRange");
          textRange.setAttribute("AppliedCharacterStyle", "CharacterStyle/$ID/[No character style]");
        }
        return textRange;
      };
      for (const r of this.makeRunRanges(doc, runs, makeBase, pRange)) pRange.appendChild(r);
    }
    return pRange;
  }

  /** Párrafo vacío (solo Br) que conserva el estilo de párrafo y, si la plantilla los trae, los caracteres de viñeta (ZapfDingbats). */
  private createBlankParagraph(doc: Document, basePTemplate: Element | null, bulletNodes: Element[] = [], charTemplate: Element | null = null): Element {
    const pRange = basePTemplate ? basePTemplate.cloneNode(false) as Element : doc.createElement("ParagraphStyleRange");
    for (const b of bulletNodes) pRange.appendChild(doc.importNode(b, true));
    let cRange: Element;
    if (charTemplate) {
      cRange = charTemplate.cloneNode(false) as Element;
      const templateProps = charTemplate.getElementsByTagName('Properties')[0];
      if (templateProps) cRange.appendChild(doc.importNode(templateProps, true));
    } else {
      cRange = doc.createElement("CharacterStyleRange");
      cRange.setAttribute("AppliedCharacterStyle", "CharacterStyle/$ID/[No character style]");
    }
    const content = doc.createElement("Content");
    content.textContent = ""; // Párrafo vacío solo con Br
    cRange.appendChild(content);

    const br = doc.createElement("Br");
    cRange.appendChild(br);

    pRange.appendChild(cRange);
    return pRange;
  }

  /** Estilo de párrafo de la plantilla con ese nombre (sin tildes ni mayúsculas) o null si no existe. */
  private findParagraphStyle(styleName: string): string | null {
    const normalize = (s: string) => s ? s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toUpperCase() : "";
    const target = normalize(styleName);
    if (!target) return null;
    for (const style of Object.values(this.styles) as any[]) {
      if (style?.type !== 'paragraph') continue;
      if (normalize(style.name || '') === target || normalize(styleLastName(style.self || '')) === target) return style.self;
    }
    return null;
  }

  private resolveParagraphStyle(styleName: string): string {
    const normalize = (s: string) => s ? s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toUpperCase() : "";
    const target = normalize(styleName);

    for (const [key, style] of Object.entries(this.styles)) {
      if ((style as any).type === 'paragraph') {
        const name = (style as any).name || "";
        const self = (style as any).self || "";
        if (normalize(name) === target) return self;
        const decodedSelf = decodeURIComponent(self);
        const parts = decodedSelf.split(/[:/]/);
        const lastName = parts.pop();
        if (normalize(lastName) === target) return self;
      }
    }
    return `ParagraphStyle/${styleName}`;
  }

  /** Ajustes de "Ajustar" por etiqueta normalizada; valen solo mientras el texto de la historia sea aquel para el que se calcularon. */
  private fits: Record<string, StoryFit> = {};
  private fitsKey = '';
  /** Clave de los ajustes que se impone a la siguiente `loadFile` (borrador de una página de edición); null = la de la plantilla (nombre + tamaño). */
  private fitsScope: string | null = null;
  setFitsScope(key: string | null) { this.fitsScope = key; }
  /** Observador de los cambios de ajustes (los guarda en el servidor cuando la página vive allí). `silent` los aplica sin avisarle (ajustes que vienen del servidor). */
  private fitsObserver: ((fits: Record<string, StoryFit>) => void) | null = null;
  setFitsObserver(fn: ((fits: Record<string, StoryFit>) => void) | null) { this.fitsObserver = fn; }
  setCopyfits(fits: Record<string, StoryFit>, opts: { silent?: boolean } = {}): void {
    this.fits = { ...fits };
    saveFits(this.fitsKey, this.fits);
    if (!opts.silent) this.fitsObserver?.({ ...this.fits });
  }
  getCopyfits(): Record<string, StoryFit> { return { ...this.fits }; }

  /** Estilo de párrafo de cuerpo del documento (el de la historia TEXTO… más larga), para derivar el diseño por defecto de las tablas. */
  private documentBodyStyle(): string | null {
    let best: string | null = null, bestN = -1;
    for (const st of this.stories.values()) {
      if (!/^TEXTO/.test((st.scriptLabel ?? '').toUpperCase())) continue;
      const n = st.paragraphs?.length ?? 0;
      const d = this.dominantParagraphStyle(st.paragraphs);
      if (d && n > bestN) { best = d; bestN = n; }
    }
    return best;
  }

  /** Estilos de tabla del documento: los "TABLA…" de la plantilla o los por defecto (una sola vez por plantilla). */
  private getTableSetup(): TableStyleSetup {
    if (!this.tableSetup) this.tableSetup = detectTableStyles(this.stylesXml, this.documentBodyStyle());
    return this.tableSetup;
  }

  /** Ancho (pt) de una columna del marco de la historia (el primero que la contiene). */
  private columnWidthOf(story: IDMLStory): number {
    for (const sp of this.spreads.values()) {
      const f = sp.frames.find(fr => normalizeId(fr.storyId) === normalizeId(story.id));
      if (!f) continue;
      const cols = Math.max(1, f.columnCount ?? 1);
      const w = (f.width ?? Math.abs((f.bounds?.[3] ?? 0) - (f.bounds?.[1] ?? 0))) || 0;
      const cw = (w - (cols - 1) * (f.columnGutter ?? 12)) / cols;
      if (cw >= 40) return Math.round(cw * 100) / 100;
    }
    return 150;
  }

  /** ¿Alguno de los textos lleva un bloque `[tabla]`? */
  private textsHaveTables(texts: Iterable<string>): boolean {
    for (const t of texts) if (t && t.includes('[tabla') && findTableBlocks(t).length > 0) return true;
    return false;
  }

  /** Styles.xml con los estilos de tabla que faltan en la plantilla (o el original si no hay ninguna tabla). */
  private tableStylesXml(withTables: boolean): string {
    if (!this.stylesXml) return '';
    const setup = this.getTableSetup();
    return withTables && needsInjection(setup) ? injectTableStyles(this.stylesXml, setup) : this.stylesXml;
  }

  /** XML de la historia con el texto dado y, si hay un ajuste de tracking vigente para ese texto, con él aplicado. */
  private getUpdatedStoryXml(story: IDMLStory, newText: string, withFit = true): string {
    const xml = this.buildStoryXml(story, newText);
    const fit = withFit ? this.fits[normalizeTag(story.scriptLabel)] : undefined;
    if (!fit) return xml;
    if (fitMatches(fit, newText)) return applyFitToXml(xml, fit);
    // el ajuste es de un texto anterior: se aplica como punto de partida (uniforme + escala; retoques solo en los párrafos sin cambios)
    return newText.trim() === '' ? xml : applyFitToXml(xml, adaptStaleFit(fit, xml));
  }

  private buildStoryXml(story: IDMLStory, newText: string): string {
    const doc = this.getParser().parseFromString(story.originalXml, "application/xml");
    const storyNode = (Array.from(doc.getElementsByTagName("*")) as Element[]).find(n => {
      const localName = this.getLocalName(n);
      return localName === "story" && n.hasAttribute("Self");
    });
    if (!storyNode) return this.getSerializer().serializeToString(doc);

    const anchoredObjects: Element[] = [];
    const allOriginalCSR = Array.from(storyNode.getElementsByTagName('CharacterStyleRange'));
    allOriginalCSR.forEach(csr => {
      let containsObject = false;
      const children = Array.from(csr.childNodes);

      // Check if this CSR has an anchored object
      for (const child of children) {
        if (child.nodeType === 1) {
          const lName = this.getLocalName(child);
          if (!['properties', 'content', 'br'].includes(lName)) {
            containsObject = true;
            break;
          }
        }
      }

      if (containsObject) {
        // Clone the whole CSR to preserve all its attributes (Tracking, font, size, etc.)
        const newCsr = csr.cloneNode(false) as Element;
        let objectMarkerFound = false;

        children.forEach(child => {
          if (child.nodeType === 1) {
            const lName = this.getLocalName(child);
            if (!['properties', 'content', 'br'].includes(lName)) {
              // It's the anchored object itself (Rectangle, Group, etc.)
              newCsr.appendChild(child.cloneNode(true));
            } else if (lName === 'properties') {
              // Preserve properties
              newCsr.appendChild(child.cloneNode(true));
            } else if (lName === 'content') {
              // Preserve ONLY special markers, not actual line text
              const text = child.textContent || '';
              let preserved = '';
              for (let i = 0; i < text.length; i++) {
                const code = text.charCodeAt(i);
                // 0xFFFC (Object Replacement), 8 (Anchored record)
                if (code === 0xFFFC || code === 8) {
                  preserved += text[i];
                  objectMarkerFound = true;
                }
              }
              if (preserved.length > 0) {
                const clonedContent = child.cloneNode(false) as Element;
                clonedContent.textContent = preserved;
                newCsr.appendChild(clonedContent);
              }
            }
          }
        });

        // Ensure at least one marker exists if we found an object
        if (!objectMarkerFound) {
          const c = doc.createElement("Content");
          c.textContent = "\uFFFC";
          newCsr.appendChild(c);
        }

        // --- LAYOUT RESET TO REMOVE INVISIBLE SPACES ---
        // We clear attributes that affect spacing between the marker and the next character
        const attributesToRemove = ['Tracking', 'KerningValue', 'KerningMethod', 'BaselineShift', 'HorizontalScale'];
        attributesToRemove.forEach(attr => newCsr.removeAttribute(attr));

        // Force a very small point size for the marker to minimize its width
        newCsr.setAttribute('PointSize', '0.1');

        const props = newCsr.getElementsByTagName('Properties')[0];
        if (props) {
          const tagsToRemove = ['Tracking', 'KerningValue', 'KerningMethod', 'BaselineShift', 'HorizontalScale', 'PointSize'];
          tagsToRemove.forEach(tagName => {
            const el = props.getElementsByTagName(tagName)[0];
            if (el) props.removeChild(el);
          });
        }

        anchoredObjects.push(newCsr);
      }
    });

    const firstPRange = storyNode.getElementsByTagName("ParagraphStyleRange")[0] as Element | null;
    const cloneRangeWithProperties = (source: Element | null): Element | null => {
      if (!source) return null;
      const clone = doc.createElement(source.tagName);
      for (let i = 0; i < source.attributes.length; i++) {
        const attr = source.attributes[i];
        clone.setAttribute(attr.name, attr.value);
      }
      const props = source.getElementsByTagName("Properties")[0];
      if (props) {
        clone.appendChild(props.cloneNode(true));
      }
      return clone;
    };

    const basePTemplate = cloneRangeWithProperties(firstPRange);
    const isLeyenda = story.scriptLabel && story.scriptLabel.toUpperCase().startsWith('LEYENDA');

    let firstCharTemplate: Element | null = null;
    let creditoLeyendaTemplate: Element | null = null;
    let leyendaBulletNode: Element | null = null;
    let bulletTemplate: { ranges: IDMLCharacterRange[], paragraphStyle: string } | null = null;

    if (isLeyenda && firstPRange) {
      const allCSR = firstPRange.getElementsByTagName('CharacterStyleRange');
      for (let i = 0; i < allCSR.length; i++) {
        const csr = allCSR[i] as Element;
        const style = csr.getAttribute('AppliedCharacterStyle') || '';
        if (style.includes('CREDITOLEYENDA')) {
          creditoLeyendaTemplate = cloneRangeWithProperties(csr);
          continue;
        }
        const fontAttr = csr.getAttribute('AppliedFont') || '';
        const propsEl = csr.getElementsByTagName('Properties')[0];
        const appliedFontEl = propsEl?.getElementsByTagName('AppliedFont')[0];
        const fontFromProps = appliedFontEl?.textContent || '';
        const font = fontAttr || fontFromProps;
        const contentEl = csr.getElementsByTagName('Content')[0];
        const contentText = contentEl?.textContent || '';
        if (font.toLowerCase().includes('zapfdingbats') && contentText.trim().length <= 3) {
          leyendaBulletNode = csr;
          continue;
        }
        if (!firstCharTemplate) {
          firstCharTemplate = cloneRangeWithProperties(csr);
        }
      }
    } else {
      const hasBullets = story.paragraphs && story.paragraphs.length > 0 &&
        this.isBulletParagraph(story.paragraphs[0].characterRanges);
      bulletTemplate = hasBullets ? {
        ranges: story.paragraphs[0].characterRanges,
        paragraphStyle: story.paragraphs[0].appliedStyle
      } : null;
      // Formato local del cuerpo (p. ej. PointSize="25" de un titular): sin él el texto cae al tamaño del estilo de párrafo
      if (!bulletTemplate && firstPRange) firstCharTemplate = cloneRangeWithProperties(this.pickBodyRange(firstPRange));
    }

    const children = Array.from(storyNode.childNodes);
    for (const child of children) {
      const name = this.getLocalName(child);
      if (name !== 'properties') {
        storyNode.removeChild(child);
      }
    }

    if (newText.trim().length === 0) {
      // Marco en blanco: se conserva la estructura no textual (estilo de párrafo, viñetas de símbolos, objetos anclados)
      // y el formato del cuerpo, para que el texto que se escriba después (y el sondeo de capacidad del backend, que
      // hereda el estilo del último tramo) use el estilo real y no el de una viñeta o un tabulador.
      const bulletNodes: Element[] = [];
      let blankChar: Element | null = firstCharTemplate;
      if (isLeyenda) {
        if (leyendaBulletNode) bulletNodes.push(leyendaBulletNode);
      } else if (bulletTemplate) {
        const [symbol, spacing, body] = bulletTemplate.ranges;
        if (symbol?.originalNode) bulletNodes.push(symbol.originalNode);
        if (body?.originalNode) {
          blankChar = cloneRangeWithProperties(body.originalNode);
          // el espaciador (tabulador) toma el formato del cuerpo: el relleno se inserta tras él
          if (spacing?.originalNode && blankChar) {
            const sp = blankChar.cloneNode(true) as Element;
            const c = doc.createElement("Content");
            c.textContent = spacing.content.replace(/\r/g, '');
            sp.appendChild(c);
            bulletNodes.push(sp);
          }
        } else if (spacing?.originalNode) bulletNodes.push(spacing.originalNode);
      }
      storyNode.appendChild(this.createBlankParagraph(doc, basePTemplate, bulletNodes, blankChar));
      if (anchoredObjects.length > 0) {
        const firstP = storyNode.getElementsByTagName("ParagraphStyleRange")[0];
        if (firstP) {
          anchoredObjects.reverse().forEach(ao => {
            firstP.insertBefore(ao, firstP.firstChild);
          });
        }
      }
      return this.getSerializer().serializeToString(doc);
    }

    // Sintaxis de marcado (negrita, intertítulos "=", "\\", automáticos): utils/textMarkup, la misma que usa el editor
    const rule = isLeyenda ? null : (story.intertitleRule ?? null);
    // Estilo de párrafo de los intertítulos: el que se llama igual que el estilo de carácter del GREP; si no existe,
    // las líneas se quedan en el párrafo de cuerpo (el GREP las formatea solo).
    const intertitleStyle = rule ? this.findParagraphStyle(rule.charStyle) : null;
    const bodyStyle = this.dominantParagraphStyle(story.paragraphs) || (basePTemplate?.getAttribute('AppliedParagraphStyle') ?? '');
    const paras = parseMarkup(newText, { leyenda: !!isLeyenda, rule });
    const runtsOn = !isLeyenda && (this.avoidRuntsOverride ?? getAvoidRunts())
      && isRuntBodyStory(story.scriptLabel, story.paragraphs?.[0]?.appliedStyle);
    let tableSeq = 0;
    let prevTable = false;
    for (const para of paras) {
      const afterTable = prevTable;
      prevTable = para.kind === 'table';
      if (para.kind === 'table' && para.table) {
        // Tabla: sus párrafos (título, la <Table> en el suyo, fuente) o filas con tabuladores; los índices de párrafo
        // de Ajustar no la tocan (no es candidata: estilo propio y contiene <Table>, ver copyfit.paragraphFacts)
        const id = `tb${normalizeId(story.id).replace(/[^A-Za-z0-9]/g, '')}_${++tableSeq}`;
        const xml = tableParagraphsXml(para.table.model, { setup: this.getTableSetup(), columnWidth: this.columnWidthOf(story), id, afterTable });
        const frag = this.getParser().parseFromString(`<r>${xml}</r>`, 'application/xml');
        for (const n of Array.from(frag.documentElement.childNodes)) storyNode.appendChild(doc.importNode(n, true));
        continue;
      }
      if (para.kind === 'intertitle' && intertitleStyle) {
        const pRange = this.createParagraphRange(doc, para.text, null, basePTemplate, null, intertitleStyle);
        storyNode.appendChild(pRange);
      } else if (isLeyenda) {
        let mRuns = para.runs;
        let cText = '';
        const full = runsText(para.runs);
        const atIdx = full.indexOf('@@');
        if (atIdx >= 0) {
          const [before, after] = splitRuns(para.runs, atIdx, 2);
          mRuns = trimRuns(before, 'end');
          cText = runsText(after).trim();
        }
        const pRange = basePTemplate ? basePTemplate.cloneNode(false) as Element : doc.createElement("ParagraphStyleRange");
        if (leyendaBulletNode) {
          const bulletClone = doc.importNode(leyendaBulletNode, true) as Element;
          pRange.appendChild(bulletClone);
        }
        if (runsText(mRuns).length > 0) {
          const makeBase = (): Element => {
            let textRange: Element;
            if (firstCharTemplate) {
              textRange = firstCharTemplate.cloneNode(false) as Element;
              const templateProps = firstCharTemplate.getElementsByTagName('Properties')[0];
              if (templateProps) textRange.appendChild(doc.importNode(templateProps, true));
            } else {
              textRange = doc.createElement("CharacterStyleRange");
              textRange.setAttribute("AppliedCharacterStyle", "CharacterStyle/$ID/[No character style]");
            }
            return textRange;
          };
          // Con crédito, el Br de cada parte cierra su tramo (como antes): solo el último tramo de texto lo lleva
          for (const r of this.makeRunRanges(doc, mRuns, makeBase, pRange)) pRange.appendChild(r);
        }
        if (cText.length > 0) {
          let creditRange: Element;
          if (creditoLeyendaTemplate) {
            creditRange = creditoLeyendaTemplate.cloneNode(false) as Element;
            const templateProps = creditoLeyendaTemplate.getElementsByTagName('Properties')[0];
            if (templateProps) creditRange.appendChild(doc.importNode(templateProps, true));
          } else {
            creditRange = doc.createElement("CharacterStyleRange");
            creditRange.setAttribute("AppliedCharacterStyle", "CharacterStyle/CREDITOLEYENDA");
          }
          const content = doc.createElement("Content");
          content.textContent = cText;
          const br = doc.createElement("Br");
          creditRange.appendChild(content);
          creditRange.appendChild(br);
          pRange.appendChild(creditRange);
        }
        storyNode.appendChild(pRange);
      } else {
        const runs = runtsOn ? protectLastWord(avoidRunt(para.runs)) : para.runs;
        const pRange = this.createParagraphRange(doc, runs, bulletTemplate, basePTemplate, firstCharTemplate);
        // Línea que cumple el GREP pero NO es intertítulo (escapada con "\\"): se anula localmente el formato del GREP
        if (rule && para.escaped && !bulletTemplate && basePTemplate) {
          const pStyle = bodyStyle || basePTemplate.getAttribute('AppliedParagraphStyle') || '';
          for (const csr of Array.from(pRange.getElementsByTagName('CharacterStyleRange')) as Element[]) {
            this.neutralizeGrepStyles(doc, csr, pStyle, runsText(runs));
          }
        }
        storyNode.appendChild(pRange);
      }
    }

    if (anchoredObjects.length > 0) {
      const firstP = storyNode.getElementsByTagName("ParagraphStyleRange")[0];
      if (firstP) {
        // Invertimos el orden para insertarlos al principio conservando el orden original
        [...anchoredObjects].reverse().forEach(ao => {
          firstP.insertBefore(ao, firstP.firstChild);
        });
      } else {
        const pRange = basePTemplate ? basePTemplate.cloneNode(false) as Element : doc.createElement("ParagraphStyleRange");
        anchoredObjects.forEach(ao => pRange.appendChild(ao));
        storyNode.appendChild(pRange);
      }
    }

    return this.getSerializer().serializeToString(doc);
  }

  /**
   * Tras reemplazar la imagen de un marco: recalcula ItemTransform/GraphicBounds del <Image> para
   * "rellenar proporcionalmente" (escala uniforme, cubre el marco, centrada) y marca el marco con
   * FrameFittingOption AutoFit. Así la foto nunca se deforma, aunque el template trajera otro recorte.
   */
  private applyFillProportionally(rect: Element, imageNode: Element | undefined, info: ImageInfo | null): void {
    if (!imageNode || !info) return;
    const anchors: Array<[number, number]> = [];
    for (const n of Array.from(rect.getElementsByTagName("PathPointType"))) {
      if (imageNode.contains(n)) continue;
      const [x, y] = (n.getAttribute("Anchor") || "").split(/\s+/).map(Number);
      if (Number.isFinite(x) && Number.isFinite(y)) anchors.push([x, y]);
    }
    const frame = boundsOfAnchors(anchors);
    const fit = frame ? computeFillProportionally(frame, info) : null;
    if (!fit) return;
    imageNode.setAttribute("ItemTransform", fit.itemTransform.map(v => +v.toFixed(6)).join(" "));
    imageNode.setAttribute("ActualPpi", `${+info.dpiX.toFixed(2)} ${+info.dpiY.toFixed(2)}`);
    imageNode.setAttribute("EffectivePpi", `${+(info.dpiX / fit.scale).toFixed(2)} ${+(info.dpiY / fit.scale).toFixed(2)}`);
    const gb = Array.from(imageNode.getElementsByTagName("GraphicBounds"))[0];
    if (gb) {
      gb.setAttribute("Left", "0"); gb.setAttribute("Top", "0");
      gb.setAttribute("Right", String(+fit.graphicBounds.right.toFixed(4)));
      gb.setAttribute("Bottom", String(+fit.graphicBounds.bottom.toFixed(4)));
    }
    let ff = Array.from(rect.children).find(c => this.getLocalName(c) === 'framefittingoption') as Element | undefined;
    if (!ff) {
      ff = rect.ownerDocument.createElement("FrameFittingOption");
      imageNode.parentNode?.insertBefore(ff, imageNode);
    }
    for (const a of ["LeftCrop", "TopCrop", "RightCrop", "BottomCrop"]) ff.removeAttribute(a);
    ff.setAttribute("AutoFit", "true");
    ff.setAttribute("FittingOnEmptyFrame", "FillProportionally");
    ff.setAttribute("FittingAlignment", "CenterAnchor");
  }

  async updateImage(imageTag: string, file: File): Promise<void> {
    if (!this.zip) return;
    for (const spread of this.spreads.values()) {
      const frame = spread.imageFrames.find(f => f.scriptLabel === imageTag);
      if (!frame) continue;
      const linkPath = `Links/${file.name}`;
      const fileData = await file.arrayBuffer();
      this.zip.file(linkPath, fileData);
      const doc = (this.getParser() as DOMParser).parseFromString(spread.originalXml, "application/xml");
      const allRects = Array.from(doc.getElementsByTagName("*")).filter(n => ['rectangle', 'oval', 'polygon'].includes(this.getLocalName(n as Node)));
      for (const rect of allRects) {
        if (this.findScriptLabel(rect as Element) === imageTag) {
          const imageNode = Array.from((rect as Element).getElementsByTagName("*")).find(n => ['image', 'pdf', 'eps', 'importedpage'].includes(this.getLocalName(n as Node)));
          const linkNode = imageNode ? Array.from((imageNode as Element).getElementsByTagName("*")).find(n => ['link', 'Link'].includes(this.getLocalName(n as Node))) : null;
          if (linkNode) {
            const destFolder = this.automaticRelink.destinationFolder || "Links";
            const relativeBase = destFolder === "." || destFolder === "" ? "file:" : `file:${destFolder}/`;
            (linkNode as Element).setAttribute("LinkResourceURI", `${relativeBase}${file.name}`);
            this.applyFillProportionally(rect as Element, imageNode as Element, await getImageInfo(file));
          }
        }
      }
      const newXml = this.getSerializer().serializeToString(doc);
      spread.originalXml = newXml;
      this.zip.file(spread.id, newXml);
    }
  }

  async bulkUpdateImages(imageUpdates: Array<{ tag: string, file: File }>): Promise<void> {
    if (!this.zip || imageUpdates.length === 0) return;
    console.log(`[IDML Engine] Bulk update started for ${imageUpdates.length} images`);
    const infoByName = new Map<string, ImageInfo | null>();
    const imageData = await Promise.all(imageUpdates.map(async u => {
      const extension = u.file.name.includes('.') ? u.file.name.split('.').pop() : 'jpg';
      const safeTagName = u.tag.trim().replace(/[^a-zA-Z0-9_]/g, '_').toUpperCase();
      const name = `${safeTagName}.${extension}`;
      infoByName.set(name, await getImageInfo(u.file));
      return {
        tag: u.tag,
        name,
        data: await u.file.arrayBuffer()
      };
    }));
    for (const img of imageData) {
      this.zip.file(`Links/${img.name}`, img.data);
    }
    const updateMap = new Map<string, string>();
    for (const img of imageData) {
      updateMap.set(normalizeTag(img.tag), img.name);
    }
    for (const spread of this.spreads.values()) {
      if (!spread || !spread.imageFrames) continue;
      const hasUpdates = spread.imageFrames.some(f => f.scriptLabel && updateMap.has(normalizeTag(f.scriptLabel)));
      if (!hasUpdates) continue;
      const doc = (this.getParser() as DOMParser).parseFromString(spread.originalXml, "application/xml");
      const allRects = Array.from(doc.getElementsByTagName("*")).filter(n => ['rectangle', 'oval', 'polygon'].includes(this.getLocalName(n as Node)));
      let modified = false;
      for (const rect of allRects) {
        const tag = this.findScriptLabel(rect as Element);
        const normTag = tag ? normalizeTag(tag) : null;
        if (normTag && updateMap.has(normTag)) {
          const fileName = updateMap.get(normTag)!;
          const imageNode = Array.from((rect as Element).getElementsByTagName("*")).find(n => ['image', 'pdf', 'eps', 'importedpage'].includes(this.getLocalName(n as Node)));
          const linkNode = imageNode ? Array.from((imageNode as Element).getElementsByTagName("*")).find(n => ['link', 'Link'].includes(this.getLocalName(n as Node))) : null;
          if (linkNode) {
            const destFolder = this.automaticRelink.destinationFolder || "Links";
            const relativeBase = destFolder === "." || destFolder === "" ? "file:" : `file:${destFolder}/`;
            (linkNode as Element).setAttribute("LinkResourceURI", `${relativeBase}${fileName}`);
            this.applyFillProportionally(rect as Element, imageNode as Element, infoByName.get(fileName) ?? null);
            modified = true;
          }
        }
      }
      if (modified) {
        const newXml = this.getSerializer().serializeToString(doc);
        spread.originalXml = newXml;
        this.zip.file(spread.id, newXml);
      }
    }
    console.log(`[IDML Engine] Bulk update finished`);
  }

  setAutomaticRelink(enabled: boolean, destinationFolder?: string) {
    this.automaticRelink = { enabled, destinationFolder };
  }

  setFolio(folio: FolioValues | null) {
    this.folio = folio && (folio.date || folio.section || folio.pageNumber != null) ? folio : null;
  }

  /** Folio que trae la plantilla cargada (fecha, sección y nº de página), si lo tiene. */
  async getTemplateFolio() {
    if (!this.zip) return null;
    const r = await readFolio(this.zip);
    return r.found ? r : null;
  }

  async generateBlob(currentStories: IDMLStory[]): Promise<Blob> {
    if (!this.zip) throw new Error("No hay archivo IDML cargado");
    const updatesMap = new Map<string, IDMLStory>();
    for (const story of currentStories) {
      updatesMap.set(normalizeId(story.id), story);
    }
    let anyTables = false;
    const emptyStories = new Set<string>();   // historias etiquetadas que quedan sin texto: sus marcos pierden el ceñido (ver utils/textWrap)
    for (const originalStory of Array.from(this.stories.values())) {
      if (!originalStory.scriptLabel) continue;
      const update = updatesMap.get(normalizeId(originalStory.id));
      // FOLIO/FECHA los rellena la función Folio (applyFolio, más abajo): sin texto explícito se dejan como en la plantilla
      if (!(update && update.isModified) && isFolioStoryXml(originalStory.originalXml)) {
        this.zip.file(originalStory.name, originalStory.originalXml);
        continue;
      }
      const newContent = (update && update.isModified) ? (update.content || "") : "";
      const updatedXml = this.getUpdatedStoryXml(originalStory, newContent);
      this.zip.file(originalStory.name, updatedXml);
      if (isEmptyText(newContent)) emptyStories.add(normalizeId(originalStory.id));
      if (!anyTables && this.textsHaveTables([newContent])) anyTables = true;
    }
    // estilos de las tablas (los que la plantilla no trae); sin tablas se restituye el Styles.xml original
    if (this.stylesXml) this.zip.file('Resources/Styles.xml', this.tableStylesXml(anyTables));
    if (this.automaticRelink.enabled) {
      const destFolder = this.automaticRelink.destinationFolder || ".";
      const relativeBase = destFolder === "." || destFolder === "" ? "file:" : `file:${destFolder}/`;
      for (const spread of this.spreads.values()) {
        const doc = (this.getParser() as DOMParser).parseFromString(spread.originalXml, "application/xml");
        const links = Array.from(doc.getElementsByTagName("Link"));
        let modified = false;
        for (const link of links) {
          const uri = (link as Element).getAttribute("LinkResourceURI");
          if (uri) {
            const fileName = this.extractFileNameFromURI(uri);
            if (fileName) {
              (link as Element).setAttribute("LinkResourceURI", `${relativeBase}${fileName}`);
              modified = true;
            }
          }
        }
        if (modified) {
          const newXml = this.getSerializer().serializeToString(doc);
          spread.originalXml = newXml;
          this.zip.file(spread.id, newXml);
        }
      }
    }
    // Siempre desde el original del spread (un marco que se rellena después recupera su ceñido)
    for (const spread of this.spreads.values()) {
      if (emptyStories.size === 0 && !spread.wrapStripped) continue;
      const patched = unwrapEmptyFrames(spread.originalXml, emptyStories);
      if (patched !== spread.originalXml || spread.wrapStripped) this.zip.file(spread.id, patched);
      spread.wrapStripped = patched !== spread.originalXml;
    }
    const blob: Blob = await this.zip.generateAsync({ type: "blob" });
    if (!this.folio) return blob;
    // El folio se escribe sobre una copia: this.zip conserva el de la plantilla
    const copy = await new (window as any).JSZip().loadAsync(await blob.arrayBuffer());
    if (await applyFolio(copy, this.folio) === 0) return blob;
    return await copy.generateAsync({ type: "blob" });
  }

  /**
   * XML de cada historia etiquetada con el texto recibido ({etiqueta: texto}), generado con la MISMA lógica
   * de inyección que la exportación (intertítulos `=`/automáticos, negrita `**`, crédito `@@`, viñetas, objetos anclados).
   * Devuelve {ruta dentro del IDML: xml}. No muta el estado del motor. El editor "Escribir en la página" lo
   * envía al backend para que renderice exactamente lo que se exportará. Incluye el tracking de "Ajustar" vigente
   * (`withFit: false` da el XML base, el que se envía a /copyfit para calcularlo).
   */
  buildStoryXmls(texts: Record<string, string>, opts: { withFit?: boolean } = {}): Record<string, string> {
    const byTag = new Map<string, string>();
    for (const [label, text] of Object.entries(texts)) byTag.set(normalizeTag(label), text ?? "");
    const out: Record<string, string> = {};
    for (const story of this.stories.values()) {
      if (!story.scriptLabel) continue;
      const text = byTag.get(normalizeTag(story.scriptLabel));
      if (text === undefined) continue;
      out[story.name] = this.getUpdatedStoryXml(story, text, opts.withFit !== false);
    }
    // con tablas, el render necesita también los estilos que la plantilla no trae (Resources/Styles.xml, tras las historias)
    if (this.stylesXml && this.textsHaveTables(byTag.values()) && needsInjection(this.getTableSetup())) out['Resources/Styles.xml'] = this.tableStylesXml(true);
    return out;
  }

  /** IDML tal como se cargó (sin textos inyectados). */
  getOriginalBlob(): Blob | null {
    return this.originalBuffer ? new Blob([this.originalBuffer], { type: 'application/octet-stream' }) : null;
  }

  /**
   * Genera un IDML para previsualizar con imágenes enlazadas SIN mutar el estado del motor:
   * las imágenes y el reenlazado se aplican sobre una copia del zip.
   * Devuelve el blob y los archivos de imagen con el nombre con que quedan enlazados.
   */
  async generatePreviewBlob(
    currentStories: IDMLStory[],
    imageUpdates: Array<{ tag: string, file: File }> = []
  ): Promise<{ blob: Blob, images: Array<{ name: string, file: File }> }> {
    const baseBlob = await this.generateBlob(currentStories);
    if (imageUpdates.length === 0) return { blob: baseBlob, images: [] };

    const copy = await new (window as any).JSZip().loadAsync(await baseBlob.arrayBuffer());
    const images = imageUpdates.map(u => {
      const extension = u.file.name.includes('.') ? u.file.name.split('.').pop() : 'jpg';
      const safeTagName = u.tag.trim().replace(/[^a-zA-Z0-9_]/g, '_').toUpperCase();
      return { tag: u.tag, name: `${safeTagName}.${extension}`, file: u.file };
    });
    const updateMap = new Map<string, string>();
    for (const img of images) updateMap.set(normalizeTag(img.tag), img.name);
    const infoByName = new Map<string, ImageInfo | null>();
    for (const img of images) infoByName.set(img.name, await getImageInfo(img.file));

    for (const spread of this.spreads.values()) {
      if (!spread || !spread.imageFrames) continue;
      if (!spread.imageFrames.some(f => f.scriptLabel && updateMap.has(normalizeTag(f.scriptLabel)))) continue;
      const doc = (this.getParser() as DOMParser).parseFromString(spread.originalXml, "application/xml");
      const allRects = Array.from(doc.getElementsByTagName("*")).filter(n => ['rectangle', 'oval', 'polygon'].includes(this.getLocalName(n as Node)));
      let modified = false;
      for (const rect of allRects) {
        const tag = this.findScriptLabel(rect as Element);
        const fileName = tag ? updateMap.get(normalizeTag(tag)) : undefined;
        if (!fileName) continue;
        const imageNode = Array.from((rect as Element).getElementsByTagName("*")).find(n => ['image', 'pdf', 'eps', 'importedpage'].includes(this.getLocalName(n as Node)));
        const linkNode = imageNode ? Array.from((imageNode as Element).getElementsByTagName("*")).find(n => ['link', 'Link'].includes(this.getLocalName(n as Node))) : null;
        if (linkNode) {
          (linkNode as Element).setAttribute("LinkResourceURI", `file:Links/${fileName}`);
          this.applyFillProportionally(rect as Element, imageNode as Element, infoByName.get(fileName) ?? null);
          modified = true;
        }
      }
      if (modified) copy.file(spread.id, this.getSerializer().serializeToString(doc));
    }
    const blob = await copy.generateAsync({ type: "blob" });
    return { blob, images: images.map(i => ({ name: i.name, file: i.file })) };
  }

  async generateDownload(currentStories: IDMLStory[], customFileName?: string): Promise<void> {
    let url: string | null = null;
    let link: HTMLAnchorElement | null = null;
    try {
      const blob = await this.generateBlob(currentStories);
      url = URL.createObjectURL(blob);
      link = document.createElement("a");
      link.href = url;
      link.download = (customFileName && customFileName.trim()) ? customFileName.trim() : this.originalFileName.replace(".idml", "_updated.idml");
      link.style.display = "none";
      document.body.appendChild(link);
      link.click();
      setTimeout(() => {
        if (link && link.parentNode) link.parentNode.removeChild(link);
        if (url) URL.revokeObjectURL(url);
      }, 100);
    } catch (error) {
      if (link && link.parentNode) link.parentNode.removeChild(link);
      if (url) URL.revokeObjectURL(url);
      console.error("Error en generateDownload:", error);
      throw error;
    }
  }

  loadMock(): { stories: IDMLStory[]; spreads: IDMLSpread[] } {
    const mockStory: IDMLStory = {
      id: "mock1",
      name: "Stories/Story_u123.xml",
      content: "Bienvenido al Informe Anual.",
      originalXml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="18.0"><Story Self="u123"><ParagraphStyleRange><CharacterStyleRange><Content>Bienvenido al Informe Anual.</Content></CharacterStyleRange></ParagraphStyleRange></Story></idPkg:Story>`,
      initialWordCount: 4,
      initialCharCount: 22,
      scriptLabel: "INTRO_TEXT"
    };
    const mockSobrantes: IDMLStory = {
      id: "mockSobrantes",
      name: "Stories/Story_u999.xml",
      content: "",
      originalXml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="18.0"><Story Self="u999"><ParagraphStyleRange><CharacterStyleRange><Content></Content></CharacterStyleRange></ParagraphStyleRange></Story></idPkg:Story>`,
      initialWordCount: 0,
      initialCharCount: 0,
      scriptLabel: "SOBRANTES"
    };
    const mockSpread: IDMLSpread = {
      id: "Spreads/Spread_u456.xml",
      name: "Spreads/Spread_u456.xml",
      frames: [
        { id: "f1", storyId: "mock1", bounds: [0, 0, 0, 0], scriptLabel: "INTRO_TEXT", pageId: "p1" },
        { id: "f2", storyId: "mockSobrantes", bounds: [0, 0, 0, 0], scriptLabel: "SOBRANTES", pageId: "p1" }
      ],
      imageFrames: [], genericFrames: [], pages: [{ id: "p1", offsetX: 0, offsetY: 0 }],
      originalXml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Spread Self="u456"><TextFrame Self="tf1" ParentStory="u123"><Properties><Label><KeyValuePair Key="label" Value="INTRO_TEXT"/></Label></Properties></TextFrame><TextFrame Self="tf2" ParentStory="u999"><Properties><Label><KeyValuePair Key="label" Value="SOBRANTES"/></Label></Properties></TextFrame></Spread>`
    };
    this.stories.set("mock1", mockStory);
    this.stories.set("mockSobrantes", mockSobrantes);
    this.spreads.set("Spreads/Spread_u456.xml", mockSpread);
    return { stories: [mockStory, mockSobrantes], spreads: [mockSpread] };
  }

  exportToJSON(currentStories: IDMLStory[]) {
    return {
      metadata: { originalFileName: this.originalFileName, pageSettings: this.pageSettings, fonts: this.fonts, swatches: this.swatches, styles: this.styles },
      stories: currentStories.map(s => ({
        id: s.id, scriptLabel: s.scriptLabel,
        paragraphs: s.paragraphs?.map(p => ({
          appliedStyle: p.appliedStyle, overrides: p.overrides,
          characterRanges: p.characterRanges.map(cr => ({ content: cr.content, appliedStyle: cr.appliedStyle, attributes: cr.attributes }))
        }))
      })),
      spreads: Array.from(this.spreads.values()).map(spread => ({
        id: spread.id, type: spread.type, pages: spread.pages,
        frames: spread.frames.map(f => ({ id: f.id, storyId: f.storyId, bounds: f.bounds, pageId: f.pageId, scriptLabel: f.scriptLabel, columnCount: f.columnCount, columnGutter: f.columnGutter, styles: f.styles })),
        imageFrames: spread.imageFrames.map(f => ({ id: f.id, scriptLabel: f.scriptLabel, fileName: f.fileName, bounds: f.bounds, pageId: f.pageId, styles: f.styles })),
        genericFrames: spread.genericFrames.map(f => ({ id: f.id, contentType: f.contentType, scriptLabel: f.scriptLabel, bounds: f.bounds, pageId: f.pageId, styles: f.styles }))
      }))
    };
  }
}

export const idmlEngine = new IDMLEngine();

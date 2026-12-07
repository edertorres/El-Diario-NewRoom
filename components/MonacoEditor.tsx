import React, { useEffect, useRef, useState, useMemo } from 'react';
import * as monaco from 'monaco-editor';
import 'monaco-editor/min/vs/editor/editor.main.css';
import { normalizeTag } from '../utils/tagUtils';
import { getLimit } from '../utils/storyLimits';
import { IDMLStory } from '../types';
import { LINE_SEP } from '../utils/pageEditor';
import { findUnpairedBold } from '../utils/textMarkup';
import { blockFromClipboardData, blockInsertion, findTableBlocks, resolveMode, splitCells } from '../utils/tables';

interface MonacoEditorProps {
  value: string;
  onChange: (value: string) => void;
  stories: IDMLStory[];
  /** Etiquetas (normalizadas) cuyo marco es un único párrafo con salto forzado (CREDITO): ahí Intro inserta U+2028. */
  forcedBreakLabels?: Set<string>;
  /** Etiquetas (normalizadas) que rellena la función Folio (FOLIO/FECHA): no se piden en el editor. */
  folioLabels?: Set<string>;
  availableTags: string[];
  imageTags?: string[];
  placeholder?: string;
  className?: string;
  isFullScreen?: boolean;
  inlineCharCounts?: {
    counts: Record<string, number>;
    limits: Record<string, number>;
  };
  /**
   * Texto desbordado por etiqueta normalizada: `from` es el índice dentro del texto del bloque (sin espacios en los
   * extremos) desde donde no cabe; null = no se pudo señalar (solo el aviso del bloque). `approx`: el texto cambió
   * desde el último render.
   */
  overset?: Record<string, { from: number | null; approx: boolean; chars: number; words: number }>;
}

type ColorGroup = { bg: string; border: string; text: string; id: number };

const getColorGroup = (() => {
  const colorGroups: Map<string, number> = new Map();
  const colors = [
    { bg: 'rgba(99, 102, 241, 0.1)', border: 'rgba(99, 102, 241, 0.2)', text: '#4f46e5' }, // Indigo
    { bg: 'rgba(34, 197, 94, 0.1)', border: 'rgba(34, 197, 94, 0.2)', text: '#22c55e' }, // Green
    { bg: 'rgba(249, 115, 22, 0.1)', border: 'rgba(249, 115, 22, 0.2)', text: '#f97316' }, // Orange
    { bg: 'rgba(168, 85, 247, 0.1)', border: 'rgba(168, 85, 247, 0.2)', text: '#a855f7' }, // Purple
    { bg: 'rgba(236, 72, 153, 0.1)', border: 'rgba(236, 72, 153, 0.2)', text: '#ec4899' }, // Pink
    { bg: 'rgba(59, 130, 246, 0.1)', border: 'rgba(59, 130, 246, 0.2)', text: '#3b82f6' }, // Blue
    { bg: 'rgba(234, 179, 8, 0.1)', border: 'rgba(234, 179, 8, 0.2)', text: '#eab308' }, // Yellow
    { bg: 'rgba(14, 165, 233, 0.1)', border: 'rgba(14, 165, 233, 0.2)', text: '#0ea5e9' } // Sky
  ];

  return (tagName: string): ColorGroup => {
    const normalized = tagName.toUpperCase().trim();
    let groupId = -1;
    for (const [existing, id] of colorGroups.entries()) {
      const minLen = Math.min(normalized.length, existing.length);
      if (minLen >= 3) {
        const prefA = normalized.substring(0, Math.min(4, minLen));
        const prefB = existing.substring(0, Math.min(4, minLen));
        if (prefA === prefB || normalized.includes(existing.substring(0, 3)) || existing.includes(normalized.substring(0, 3))) {
          groupId = id;
          break;
        }
      }
    }
    if (groupId === -1) {
      groupId = colorGroups.size % colors.length;
      colorGroups.set(normalized, groupId);
    }
    const chosen = colors[groupId];
    return { ...chosen, id: groupId };
  };
})();

export const MonacoEditor: React.FC<MonacoEditorProps> = ({
  value,
  onChange,
  stories,
  forcedBreakLabels,
  folioLabels,
  availableTags,
  imageTags = [],
  placeholder = 'Escribe aquí usando ##ETIQUETA para cada sección...',
  className = '',
  isFullScreen = false,
  inlineCharCounts,
  overset
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  // Colección de decoraciones: se actualiza con .set() (ids propios, sin acumular las anteriores) y siempre FUERA del
  // ciclo de cambio del modelo (ver scheduleDecorations); deltaDecorations dentro de onDidChangeModelContent es la
  // causa de "Invoking deltaDecorations recursively could lead to leaking decorations" y de las anotaciones duplicadas
  const decorationsRef = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  const decoTickRef = useRef(false);
  const forcedBreakRef = useRef<Set<string> | undefined>(forcedBreakLabels);
  forcedBreakRef.current = forcedBreakLabels;
  const folioRef = useRef<Set<string> | undefined>(folioLabels);
  folioRef.current = folioLabels;
  const storiesRef = useRef<IDMLStory[]>(stories);
  const availableTagsRef = useRef<string[]>(availableTags);
  const imageTagsRef = useRef<string[]>(imageTags);
  const onChangeRef = useRef(onChange);
  const inlineCharCountsRef = useRef<typeof inlineCharCounts>(inlineCharCounts);
  const oversetRef = useRef<typeof overset>(overset);
  oversetRef.current = overset;
  const [missingInEditor, setMissingInEditor] = useState<string[]>([]);
  const internalValueRef = useRef<string>(value);
  const emittedQueueRef = useRef<string[]>([value]);

  useEffect(() => {
    storiesRef.current = stories;
  }, [stories]);

  useEffect(() => {
    availableTagsRef.current = availableTags;
  }, [availableTags]);

  useEffect(() => {
    imageTagsRef.current = imageTags;
  }, [imageTags]);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    inlineCharCountsRef.current = inlineCharCounts;
    scheduleDecorations();
  }, [inlineCharCounts]);

  // Reaplicar decoraciones si cambian historias, tags o valor externo
  useEffect(() => {
    scheduleDecorations();
  }, [stories, availableTags, imageTags, value, isFullScreen, overset]);

  /** Pide recalcular las decoraciones una sola vez por tick y fuera de cualquier callback del modelo. */
  const scheduleDecorations = () => {
    if (decoTickRef.current) return;
    decoTickRef.current = true;
    queueMicrotask(() => {
      decoTickRef.current = false;
      updateDecorations();
    });
  };

  const countChars = (text: string) => text.trim().length;

  const updateDecorations = () => {
    const editor = editorRef.current;
    if (!editor) return;
    const model = editor.getModel();
    if (!model) return;

    const text = model.getValue();
    const normalizedAvailable = availableTagsRef.current.map(normalizeTag);
    const idmlTags = storiesRef.current
      .map((s) => normalizeTag(s.scriptLabel))
      .filter(Boolean);
    const decorations: monaco.editor.IModelDeltaDecoration[] = [];
    const regex = /##([A-Za-z0-9_]+)[ \t]*/g;
    let match: RegExpExecArray | null;

    const matches: Array<{ start: number; end: number; tagName: string }> = [];
    while ((match = regex.exec(text)) !== null) {
      matches.push({
        start: match.index,
        end: match.index + match[0].length,
        tagName: normalizeTag(match[1])
      });
    }

    const countsMap = inlineCharCountsRef.current?.counts || {};
    const limitsMap = inlineCharCountsRef.current?.limits || {};

    for (let i = 0; i < matches.length; i++) {
      const { start, end, tagName } = matches[i];
      const nextStart = matches[i + 1]?.start ?? text.length;
      const blockText = text.substring(end, nextStart);
      const usedChars = countsMap[tagName] ?? countChars(blockText);

      const story = storiesRef.current.find((s) => normalizeTag(s.scriptLabel) === tagName);
      const limit = limitsMap[tagName] ?? getLimit(story);
      const diff = usedChars - limit;

      const startPos = model.getPositionAt(start);
      const endPos = model.getPositionAt(end);
      const isValid = normalizedAvailable.includes(tagName) || normalizedAvailable.length === 0;
      const inIdml = idmlTags.includes(tagName);

      let diffText = "";
      if (limit > 0) {
        if (diff > 0) diffText = `(+${diff} sobrantes)`;
        else if (diff < 0) diffText = `(${diff} faltan)`;
        else diffText = `(Exacto)`;
      }

      const badgeText = limit > 0
        ? ` ${limit}  →  ${usedChars} ${diffText} ${inIdml ? '✓' : '!'} `
        : ` —  →  ${usedChars} ${inIdml ? '✓' : '!'} `;
      const tooltip =
        limit > 0
          ? `Caracteres esperados: ${limit}, escritos: ${usedChars}, diferencia: ${diff}`
          : `Caracteres escritos: ${usedChars}`;

      const statusClass =
        !inIdml ? 'monaco-badge-miss' :
          limit === 0 ? 'monaco-badge-warn' :
            usedChars > limit ? 'monaco-badge-over' :
              usedChars < limit ? 'monaco-badge-warn' : 'monaco-badge-ok';

      if (isValid) {
        const colorGroup = getColorGroup(tagName);
        decorations.push({
          range: new monaco.Range(startPos.lineNumber, startPos.column, endPos.lineNumber, endPos.column),
          options: {
            inlineClassName: `monaco-tag monaco-tag-color-${colorGroup.id}`,
            after: {
              content: badgeText,
              inlineClassName: `monaco-tag-badge ${statusClass}`,
              inlineClassNameAffectsLetterSpacing: true
            },
            hoverMessage: { value: tooltip }
          }
        });
      } else {
        decorations.push({
          range: new monaco.Range(startPos.lineNumber, startPos.column, endPos.lineNumber, endPos.column),
          options: {
            inlineClassName: 'monaco-tag-invalid',
            after: {
              content: badgeText,
              inlineClassName: `monaco-tag-badge monaco-badge-over`,
              inlineClassNameAffectsLetterSpacing: true
            },
            hoverMessage: { value: tooltip }
          }
        });
      }
    }

    // Texto desbordado: fondo rojo claro desde el punto de corte hasta el final del bloque + marca en el margen
    const oversetMap = oversetRef.current;
    if (oversetMap) {
      for (let i = 0; i < matches.length; i++) {
        const ov = oversetMap[matches[i].tagName];
        if (!ov || ov.from == null) continue;
        const nextStart = matches[i + 1]?.start ?? text.length;
        const block = text.substring(matches[i].end, nextStart);
        const lead = block.length - block.trimStart().length;
        const trimmedLen = block.trim().length;
        if (ov.from >= trimmedLen) continue;
        const a = model.getPositionAt(matches[i].end + lead + ov.from);
        const b = model.getPositionAt(matches[i].end + lead + trimmedLen);
        const tip = `Texto desbordado: ${ov.chars.toLocaleString('es-CO')} caracteres${ov.words ? ` / ~${ov.words.toLocaleString('es-CO')} palabras` : ''}. Lo resaltado no cabe en el marco${ov.approx ? ' (aproximado: el texto cambió desde el último render)' : ''}.`;
        decorations.push({
          range: new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column),
          options: {
            inlineClassName: ov.approx ? 'monaco-overset monaco-overset-approx' : 'monaco-overset',
            linesDecorationsClassName: ov.approx ? 'monaco-overset-gutter monaco-overset-approx' : 'monaco-overset-gutter',
            hoverMessage: { value: tip }
          }
        });
      }
    }

    // Salto de línea forzado (U+2028): Monaco lo pinta como un carácter de reemplazo; se muestra como "↵" gris
    const lsRe = new RegExp(LINE_SEP, 'g');
    let ls: RegExpExecArray | null;
    while ((ls = lsRe.exec(text)) !== null) {
      const a = model.getPositionAt(ls.index);
      const b = model.getPositionAt(ls.index + 1);
      decorations.push({
        range: new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column),
        options: {
          inlineClassName: 'monaco-linesep',
          after: { content: '↵', inlineClassName: 'monaco-linesep-mark' },
          hoverMessage: { value: 'Salto de línea dentro del párrafo (Mayús+Intro). No crea un párrafo nuevo.' }
        }
      });
    }

    // `**` sin pareja: se imprimirían como texto; se resaltan como advertencia
    const lineCount = model.getLineCount();
    for (let ln = 1; ln <= lineCount; ln++) {
      const lineText = model.getLineContent(ln);
      if (!lineText.includes('**')) continue;
      for (const off of findUnpairedBold(lineText)) {
        decorations.push({
          range: new monaco.Range(ln, off + 1, ln, off + 3),
          options: {
            inlineClassName: 'monaco-bold-unpaired',
            hoverMessage: { value: '`**` sin pareja: se imprimirá como texto. Cierra la negrita con otro `**` o bórralo.' }
          }
        });
      }
    }

    // Tablas `[tabla]…[/tabla]`: bloque con fondo, barras y celdas combinadas resaltadas, filas con otro número de celdas y aperturas sin cierre
    const textLines = text.split(/\r?\n/);
    const closed = new Set<number>();
    for (const tb of findTableBlocks(text)) {
      const nc = tb.model.rows[0].length;
      const kind = resolveMode(tb.model) === 'real' ? 'tabla real' : 'texto con tabuladores';
      for (let ln = tb.first; ln <= tb.last; ln++) {
        closed.add(ln);
        const lineText = textLines[ln] ?? '';
        const isEdge = ln === tb.first || ln === tb.last;
        decorations.push({
          range: new monaco.Range(ln + 1, 1, ln + 1, Math.max(2, lineText.length + 1)),
          options: {
            isWholeLine: true,
            className: isEdge ? 'monaco-table-edge' : 'monaco-table-line',
            ...(ln === tb.first ? { hoverMessage: { value: `Tabla (${kind}, ${tb.model.rows.length} filas × ${nc} columnas${tb.model.header ? `, ${tb.model.header} de encabezado` : ''}). Se muestra como cuadrícula en la galera.` } } : {}),
          }
        });
        if (isEdge) continue;
        const re = /(?<!\\)\|/g;
        for (let m = re.exec(lineText); m; m = re.exec(lineText)) {
          decorations.push({ range: new monaco.Range(ln + 1, m.index + 1, ln + 1, m.index + 2), options: { inlineClassName: 'monaco-table-sep' } });
        }
        const mre = /(?<=^|\s|\|)(<<|\^\^)(?=\s|\||$)/g;
        for (let m = mre.exec(lineText); m; m = mre.exec(lineText)) {
          decorations.push({ range: new monaco.Range(ln + 1, m.index + 1, ln + 1, m.index + 3), options: { inlineClassName: 'monaco-table-merge', hoverMessage: { value: m[1] === '<<' ? 'Celda combinada con la de la izquierda.' : 'Celda combinada con la de arriba.' } } });
        }
        if (tb.model.srcRows.includes(ln) && splitCells(lineText).length !== nc) {
          decorations.push({ range: new monaco.Range(ln + 1, 1, ln + 1, Math.max(2, lineText.length + 1)), options: { inlineClassName: 'monaco-table-bad', hoverMessage: { value: `Esta fila tiene ${splitCells(lineText).length} celdas y la tabla ${nc}: las que faltan se rellenan con celdas vacías.` } } });
        }
      }
    }
    for (let ln = 0; ln < textLines.length; ln++) {
      if (/^\s*\[tabla(\s+[^\]\s]+)*\s*\]\s*$/i.test(textLines[ln]) && !closed.has(ln)) {
        decorations.push({ range: new monaco.Range(ln + 1, 1, ln + 1, textLines[ln].length + 1), options: { inlineClassName: 'monaco-table-bad', hoverMessage: { value: 'Tabla sin cierre o con menos de dos columnas: añade `[/tabla]` o se imprimirá como texto.' } } });
      }
    }

    if (!decorationsRef.current) decorationsRef.current = editor.createDecorationsCollection();
    decorationsRef.current.set(decorations);

    // Etiquetas presentes en IDML pero no en editor
    const editorTags = matches.map((m) => m.tagName);
    const missing = idmlTags.filter((t) => !editorTags.includes(t) && !folioRef.current?.has(t));
    setMissingInEditor(prev => (prev.length === missing.length && prev.every((t, i) => t === missing[i]) ? prev : missing));
  };

  useEffect(() => {
    if (!containerRef.current) return;
    const editor = monaco.editor.create(containerRef.current, {
      value,
      language: 'plaintext',
      theme: 'vs',
      automaticLayout: true,
      fontFamily: 'monospace',
      fontSize: isFullScreen ? 18 : 16,
      lineHeight: 26,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      padding: { top: isFullScreen ? 32 : 24, bottom: isFullScreen ? 32 : 24 },
      wordWrap: 'on',
      renderLineHighlight: 'line',
      guides: { indentation: false },
      cursorBlinking: 'blink',
      quickSuggestions: false,
      contextmenu: false,
      // U+2028 es un salto forzado legítimo del texto (no un terminador de línea del documento): sin avisos ni resaltado
      unusualLineTerminators: 'off',
      unicodeHighlight: { invisibleCharacters: false, ambiguousCharacters: false, nonBasicASCII: false }
    });

    editorRef.current = editor;

    const disposables: monaco.IDisposable[] = [];

    // Pegar una tabla (Excel, LibreOffice, Google Sheets, web: text/html con <table>; o TSV) la convierte en un bloque
    // `[tabla]…[/tabla]` en líneas propias, con las cifras en formato colombiano. En captura, antes que el pegado de Monaco;
    // cualquier otro pegado sigue igual.
    const onPasteTable = (ev: ClipboardEvent) => {
      const block = blockFromClipboardData(ev.clipboardData);
      const model = editor.getModel();
      const sel = editor.getSelection();
      if (!block || !model || !sel) return;
      ev.preventDefault();
      ev.stopPropagation();
      const before = model.getValueInRange(new monaco.Range(1, 1, sel.startLineNumber, sel.startColumn));
      const after = model.getValueInRange(new monaco.Range(sel.endLineNumber, sel.endColumn, model.getLineCount(), model.getLineMaxColumn(model.getLineCount())));
      editor.executeEdits('paste-table', [{ range: sel, text: blockInsertion(before, after, block), forceMoveMarkers: true }]);
      editor.focus();
    };
    const editorDom = editor.getDomNode();
    editorDom?.addEventListener('paste', onPasteTable, true);
    disposables.push({ dispose: () => editorDom?.removeEventListener('paste', onPasteTable, true) });

    // Placeholder emulation
    editor.onDidChangeModelContent(() => {
      const newValue = editor.getValue();
      internalValueRef.current = newValue; // Guardamos el valor interno asincrónico
      emittedQueueRef.current.push(newValue);
      if (emittedQueueRef.current.length > 50) {
        emittedQueueRef.current.shift();
      }
      if (newValue !== value) {
        onChangeRef.current(newValue);
      }
      scheduleDecorations();
    });

    // Decorations on initial render
    scheduleDecorations();

    // Salto de línea forzado: Mayús+Intro siempre; Intro a secas dentro del bloque de un marco de un solo párrafo con salto
    // forzado (CREDITO). La línea ##ETIQUETA misma y el autocompletado abierto conservan el Intro normal.
    const insertLineSep = () => {
      const sels = editor.getSelections() ?? [];
      editor.executeEdits('line-sep', sels.map(range => ({ range, text: LINE_SEP, forceMoveMarkers: true })));
    };
    const blockTagAt = (lineNumber: number): { tag: string; onTagLine: boolean } | null => {
      const model = editor.getModel();
      if (!model) return null;
      for (let l = lineNumber; l >= 1; l--) {
        const m = /^##([^\s]+)/.exec(model.getLineContent(l));
        if (m) return { tag: normalizeTag(m[1]), onTagLine: l === lineNumber };
      }
      return null;
    };
    disposables.push(editor.onKeyDown((e) => {
      if (e.keyCode !== monaco.KeyCode.Enter || e.ctrlKey || e.altKey || e.metaKey) return;
      if (editor.getDomNode()?.querySelector('.suggest-widget.visible')) return;
      const pos = editor.getPosition();
      const block = pos ? blockTagAt(pos.lineNumber) : null;
      let forced = !!block && !block.onTagLine && !!forcedBreakRef.current?.has(block.tag);
      if (forced && pos) {
        // Un segundo Intro justo tras un salto forzado (o en una línea vacía) sale del marco: salto normal, para poder
        // separar bloques con una línea en blanco y escribir la siguiente ##ETIQUETA
        const before = editor.getModel()!.getLineContent(pos.lineNumber).slice(0, pos.column - 1);
        if (before.trim() === '' || before.endsWith(LINE_SEP)) forced = false;
      }
      if (!e.shiftKey && !forced) return;
      if (e.shiftKey && block?.onTagLine) return;
      e.preventDefault();
      e.stopPropagation();
      insertLineSep();
    }));

    // Atajo Ctrl/Cmd + B para envolver con **...**
    const boldCommand = editor.addCommand(
      monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyB,
      () => {
        const model = editor.getModel();
        if (!model) return;
        const selections = editor.getSelections();
        if (!selections || selections.length === 0) return;

        const edits: monaco.editor.IIdentifiedSingleEditOperation[] = [];

        selections.forEach((sel) => {
          const selText = model.getValueInRange(sel);
          if (selText && selText.length > 0) {
            // Envolver selección existente
            edits.push({
              range: sel,
              text: `**${selText}**`,
              forceMoveMarkers: true
            });
          } else {
            // Sin selección: insertar **** y colocar cursor en medio
            const insertPos = sel.getStartPosition();
            edits.push({
              range: new monaco.Range(insertPos.lineNumber, insertPos.column, insertPos.lineNumber, insertPos.column),
              text: `****`,
              forceMoveMarkers: true
            });
          }
        });

        editor.executeEdits('bold-toggle', edits);

        // Ajustar cursores cuando no había selección
        const newSelections = editor.getSelections()?.map((sel) => {
          const selText = model.getValueInRange(sel);
          if (selText && selText.length > 0) {
            // Dejamos selección tal cual (ya envuelta)
            return sel;
          } else {
            // Colocar cursor entre los dos asteriscos centrales
            const pos = sel.getStartPosition();
            return new monaco.Selection(pos.lineNumber, pos.column + 2, pos.lineNumber, pos.column + 2);
          }
        });
        if (newSelections) {
          editor.setSelections(newSelections);
        }
      }
    );

    // addCommand no expone removeCommand en la API pública; no-op en cleanup
    disposables.push({ dispose: () => { } } as monaco.IDisposable);

    // Autocompletado
    const completionProvider = monaco.languages.registerCompletionItemProvider('plaintext', {
      triggerCharacters: ['#'],
      provideCompletionItems: (model, position) => {
        const textUntilPosition = model.getValueInRange({
          startLineNumber: 1,
          startColumn: 1,
          endLineNumber: position.lineNumber,
          endColumn: position.column
        });

        const cursorOffset = model.getOffsetAt(position);
        const before = textUntilPosition.substring(0, cursorOffset);
        const lastHash = before.lastIndexOf('##');
        if (lastHash === -1 || cursorOffset - lastHash > 50) return { suggestions: [] };

        const queryRaw = before.substring(lastHash + 2);
        const query = normalizeTag(queryRaw);
        const available = availableTagsRef.current;
        const images = imageTagsRef.current;

        const matches = available.filter((tag) => {
          const n = normalizeTag(tag);
          return query ? n.includes(query) : true;
        });

        const replaceRange = new monaco.Range(
          model.getPositionAt(lastHash + 2).lineNumber,
          model.getPositionAt(lastHash + 2).column,
          position.lineNumber,
          position.column
        );

        const suggestions = matches.slice(0, 30).map((tag) => {
          const isImage = images.includes(tag);
          // No incluir ## en insertText porque replaceRange ya incluye desde después de ##
          const insertText = `${normalizeTag(tag)}\n`;
          return {
            label: tag,
            kind: monaco.languages.CompletionItemKind.Property,
            insertText,
            range: replaceRange,
            detail: isImage ? 'Imagen' : 'Texto',
            sortText: isImage ? `1_${tag}` : `0_${tag}`
          } as monaco.languages.CompletionItem;
        });

        return { suggestions };
      }
    });
    disposables.push(completionProvider);

    // Focus inicial
    setTimeout(() => editor.focus(), 100);

    return () => {
      disposables.forEach((d) => d.dispose());
      decorationsRef.current?.clear();
      editor.dispose();
      decorationsRef.current = null;
      editorRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleInsertTag = (tag: string) => {
    const editor = editorRef.current;
    if (!editor) return;

    const position = editor.getPosition();
    const model = editor.getModel();

    if (!position || !model) {
      // Si no hay posición conocida, insertamos al final
      const lineCount = model ? model.getLineCount() : 1;
      const lastLineLength = model ? model.getLineMaxColumn(lineCount) : 1;
      editor.executeEdits('insert-missing-tag', [{
        range: new monaco.Range(lineCount, lastLineLength, lineCount, lastLineLength),
        text: `\n##${tag}\n`,
        forceMoveMarkers: true,
      }]);
      editor.setPosition({ lineNumber: lineCount + 2, column: 1 });
      editor.focus();
      return;
    }

    const currentLineContent = model.getLineContent(position.lineNumber);
    const isLineEmpty = currentLineContent.trim() === '';

    let textToInsert = `##${tag}\n`;

    // Si no estamos al principio de una línea no vacía, agregamos salto de línea antes
    if (position.column > 1 && !isLineEmpty) {
      textToInsert = `\n\n##${tag}\n`;
    } else if (position.column === 1 && !isLineEmpty) {
      textToInsert = `##${tag}\n\n`;
    }

    editor.executeEdits('insert-missing-tag', [
      {
        range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column),
        text: textToInsert,
        forceMoveMarkers: true,
      }
    ]);

    editor.focus();
  };

  // Actualizar valor externo
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;

    const current = editor.getValue();
    const normalizedValue = value.replace(/\r\n/g, '\n');

    // Comprobamos si el valor que nos envía React está en nuestra cola de emisiones recientes.
    // Esto significa que es un "eco" de algo que acabamos de escribir, retrasado por los ciclos de React.
    const queueIndex = emittedQueueRef.current.findIndex(v => v.replace(/\r\n/g, '\n') === normalizedValue);

    if (queueIndex !== -1) {
      // Es un eco. Eliminamos este y los anteriores de la cola.
      emittedQueueRef.current.splice(0, queueIndex + 1);
      return;
    }

    const normalizedCurrent = current.replace(/\r\n/g, '\n');

    if (normalizedValue !== normalizedCurrent) {
      // Si el valor nuevo no estaba en la cola de emisiones recientes, 
      // y es diferente a lo que hay en el editor, es un cambio genuino forzado desde afuera 
      // (por ejemplo, inyección de AI, botón de reiniciar, cambio de tab).
      emittedQueueRef.current = []; // Limpiamos la cola porque el cambio externo invalida todo
      const model = editor.getModel();
      if (model) {
        // Guardar la vista y posiciones del cursor
        const viewState = editor.saveViewState();

        internalValueRef.current = value; // Actualizamos el ref interno ya que forzaremos el cambio
        const fullRange = model.getFullModelRange();
        editor.executeEdits('external-update', [
          {
            range: fullRange,
            text: value,
            forceMoveMarkers: true
          }
        ]);

        // Restaurar estado del cursor y scroll
        if (viewState) {
          editor.restoreViewState(viewState);
        }

        scheduleDecorations();
      }
    }
  }, [value]);

  // Reaplicar decoraciones al cambiar tags o fullscreen
  useEffect(() => {
    scheduleDecorations();
    const editor = editorRef.current;
    if (editor) {
      editor.updateOptions({
        fontSize: isFullScreen ? 18 : 16,
        padding: { top: isFullScreen ? 32 : 24, bottom: isFullScreen ? 32 : 24 }
      });
    }
  }, [availableTags, imageTags, isFullScreen]);

  return (
    <div className={`codemirror-editor-container ${className}`} style={{ height: '100%', width: '100%', position: 'relative' }}>
      {missingInEditor.length > 0 && (
        <div className="monaco-missing-panel">
          <div className="monaco-missing-title">Etiquetas en IDML no presentes en el editor:</div>
          <div className="monaco-missing-list">
            {missingInEditor.map((tag) => (
              <span
                key={tag}
                className="monaco-missing-chip"
                onClick={() => handleInsertTag(tag)}
                title="Haz clic para insertar esta etiqueta en la posición del cursor"
              >
                ##{tag}
              </span>
            ))}
          </div>
        </div>
      )}
      <div ref={containerRef} style={{ height: '100%', width: '100%' }} data-placeholder={placeholder} />
      <div className="monaco-linesep-hint" data-testid="monaco-linesep-hint">**negrita** (Ctrl+B) · =Intertítulo · \No es intertítulo · Mayús+Intro: salto de línea dentro del párrafo (↵)</div>
    </div>
  );
};

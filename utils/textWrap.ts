/**
 * Marcos de texto VACÍOS sin ceñido de texto (`TextWrapMode="None"`).
 *
 * Un marco etiquetado que se queda sin texto del redactor (sumario, leyenda, chimenea...) no tiene nada que proteger, pero si la
 * plantilla le puso ceñido, éste sigue empujando el texto de los demás marcos que se le acercan y deja un blanco sin
 * explicación (de él solo se ve la viñeta del estilo, p. ej. la barrita verde ▌). Al generar el IDML (render y exportación) se
 * les quita el ceñido. No toca marcos con texto ni fotos (Rectangle/Oval/Polygon). Replica a
 * `preview-service/designcraft_engine.py::unwrap_empty_frames`.
 */

const TEXT_FRAME = /<TextFrame\b([^>]*[^/>])>([\s\S]*?)<\/TextFrame>/g;   // (no self-closing: no arrastraría el elemento siguiente)
const PARENT_STORY = /\bParentStory="([^"]*)"/;
const WRAP_MODE = /(<TextWrapPreference\b[^>]*?\bTextWrapMode=")(?!None")[^"]*(")/;

/** `spreadXml` con `TextWrapMode="None"` en los marcos de texto cuya historia (`ParentStory`) está en `emptyStories`. */
export const unwrapEmptyFrames = (spreadXml: string, emptyStories: ReadonlySet<string>): string => {
    if (emptyStories.size === 0) return spreadXml;
    return spreadXml.replace(TEXT_FRAME, (all, attrs: string, body: string) => {
        const ps = PARENT_STORY.exec(attrs);
        if (!ps || !emptyStories.has(ps[1])) return all;
        return `<TextFrame${attrs}>${body.replace(WRAP_MODE, '$1None$2')}</TextFrame>`;
    });
};

/** El texto del redactor no tiene nada visible: el marco está vacío. */
export const isEmptyText = (text: string | null | undefined): boolean => (text ?? '').replace(/[\s\u2028\u2029\uFEFF]/g, '') === '';

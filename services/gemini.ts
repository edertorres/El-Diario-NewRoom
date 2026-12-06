
import { GoogleGenAI } from "@google/genai";

export interface AiConfig {
  tone: string;
  glossary: string;
}

export type AiProvider = 'gemini' | 'deepseek';

// Función helper para llamar a DeepSeek API
const callDeepSeek = async (prompt: string): Promise<string> => {
  const apiKey = process.env.DEEPSEEK_API_KEY || import.meta.env.VITE_DEEPSEEK_API_KEY;
  if (!apiKey) {
    throw new Error('DeepSeek API key no configurada');
  }

  const response = await fetch('https://api.deepseek.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'deepseek-chat',
      messages: [
        {
          role: 'user',
          content: prompt,
        },
      ],
      stream: false,
    }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ error: { message: response.statusText } }));
    throw new Error(error.error?.message || `DeepSeek API error: ${response.statusText}`);
  }

  const data = await response.json();
  return data.choices?.[0]?.message?.content?.trim() || '';
};

export const rewriteContent = async (
  text: string,
  label: string,
  instructions: string,
  config?: AiConfig,
  provider: AiProvider = 'deepseek',
  targetChars?: number // capacidad real del frame (getLimit); si falta, se usa la longitud del texto
): Promise<string> => {
  const prompt = `
    Eres un experto editor de contenidos para documentos de InDesign.
    
    CONTEXTO GLOBAL DEL PROYECTO:
    - Tono de voz: ${config?.tone || "Profesional y preciso"}
    - Glosario/Reglas: ${config?.glossary || "Ninguna"}

    ELEMENTO ACTUAL:
    - Texto Original: "${text}"
    - Etiqueta de Script (Ubicación): ${label || "Sin etiqueta"}
    
    INSTRUCCIONES ESPECÍFICAS: ${instructions}
    
    RESTRICCIÓN CRÍTICA: Mantén una extensión de caracteres similar al original (${targetChars && targetChars > 0 ? targetChars : text.length} caracteres aprox) para evitar desbordamientos del marco.
    CONSERVA TAL CUAL el marcado del texto original: **negrita**, las líneas que empiezan por "=" (intertítulo) o "\\" (no es intertítulo) y "@@" (crédito de foto). No añadas otro marcado.
    Devuelve ÚNICAMENTE el texto reescrito final.
  `;

  // Intentar con el proveedor seleccionado, si falla intentar con el otro
  if (provider === 'deepseek') {
    try {
      return await callDeepSeek(prompt);
    } catch (error) {
      console.error("DeepSeek rewrite failed, trying Gemini:", error);
      // Fallback a Gemini
      provider = 'gemini';
    }
  }

  if (provider === 'gemini') {
    const apiKey = process.env.API_KEY || process.env.GEMINI_API_KEY;
    if (!apiKey) {
      console.error("No API key available for Gemini");
      return text;
    }

    try {
      const ai = new GoogleGenAI({ apiKey });
      const response = await ai.models.generateContent({
        model: 'gemini-3-flash-preview',
        contents: prompt,
      });
      return response.text?.trim() || text;
    } catch (error) {
      console.error("Gemini rewrite failed:", error);
      return text;
    }
  }

  return text;
};

export const smartTrim = async (
  text: string,
  maxChars: number,
  config?: AiConfig,
  provider: AiProvider = 'deepseek'
): Promise<string> => {
  const prompt = `
    El siguiente texto para un documento de InDesign es demasiado largo y se desborda del marco.
    
    Texto: "${text}"
    Límite máximo permitido: ${maxChars} caracteres.
    Tono a mantener: ${config?.tone || "Profesional"}
    
    TAREA: Reduce la longitud del texto para que tenga exactamente o menos de ${maxChars} caracteres, manteniendo el mensaje esencial y el tono.
    Devuelve ÚNICAMENTE el texto recortado.
  `;

  // Intentar con el proveedor seleccionado, si falla intentar con el otro
  if (provider === 'deepseek') {
    try {
      return await callDeepSeek(prompt);
    } catch (error) {
      console.error("DeepSeek smartTrim failed, trying Gemini:", error);
      // Fallback a Gemini
      provider = 'gemini';
    }
  }

  if (provider === 'gemini') {
    const apiKey = process.env.API_KEY || process.env.GEMINI_API_KEY;
    if (!apiKey) {
      console.error("No API key available for Gemini");
      return text;
    }

    try {
      const ai = new GoogleGenAI({ apiKey });
      const response = await ai.models.generateContent({
        model: 'gemini-3-flash-preview',
        contents: prompt,
      });
      return response.text?.trim() || text;
    } catch (error) {
      console.error("Gemini smartTrim failed:", error);
      return text;
    }
  }

  return text;
};

// --- Utilidades para el editor de página: errores visibles (no devuelven el texto original en silencio) ---

const deepseekKey = (): string | undefined => process.env.DEEPSEEK_API_KEY || import.meta.env.VITE_DEEPSEEK_API_KEY || undefined;
const geminiKey = (): string | undefined => process.env.API_KEY || process.env.GEMINI_API_KEY || undefined;

/** True si hay alguna clave de IA configurada (DeepSeek o Gemini). */
export const hasAiKey = (): boolean => !!(deepseekKey() || geminiKey());

/**
 * Genera texto con la IA configurada (DeepSeek primero y Gemini como alternativa). A diferencia de
 * rewriteContent, lanza un Error con el motivo si no hay clave o fallan los proveedores.
 */
const errText = (e: unknown): string => {
  const m = (e as any)?.message ?? String(e);
  try { return JSON.parse(m)?.error?.message || m; } catch { return m; }
};

export const generateText = async (prompt: string): Promise<string> => {
  if (!hasAiKey()) {
    throw new Error('No hay clave de IA configurada (VITE_DEEPSEEK_API_KEY o GEMINI_API_KEY en .env).');
  }
  const errors: string[] = [];
  if (deepseekKey()) {
    try {
      const out = await callDeepSeek(prompt);
      if (out) return out;
      errors.push('DeepSeek: respuesta vacía');
    } catch (e) { errors.push(`DeepSeek: ${errText(e)}`); }
  }
  const key = geminiKey();
  if (key) {
    try {
      const ai = new GoogleGenAI({ apiKey: key });
      const response = await ai.models.generateContent({ model: 'gemini-3-flash-preview', contents: prompt });
      const out = response.text?.trim();
      if (out) return out;
      errors.push('Gemini: respuesta vacía');
    } catch (e) { errors.push(`Gemini: ${errText(e)}`); }
  }
  throw new Error(`No se pudo obtener respuesta de la IA: ${errors.join(' · ') || 'error desconocido'}`);
};

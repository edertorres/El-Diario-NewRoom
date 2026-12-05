import { IDMLStory } from '../types';

/** Límite de caracteres de una historia: capacidad real medida por el backend, o el texto de relleno original. */
export const getLimit = (story?: Pick<IDMLStory, 'capacityChars' | 'initialCharCount'> | null): number =>
  story?.capacityChars ?? story?.initialCharCount ?? 0;

/** Límite de palabras: capacidad real, o el recuento de palabras original. */
export const getWordLimit = (story?: Pick<IDMLStory, 'capacityWords' | 'initialWordCount'> | null): number =>
  story?.capacityWords ?? story?.initialWordCount ?? 0;

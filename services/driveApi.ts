/**
 * Servicio unificado para interactuar con el almacenamiento (Google Drive o Nextcloud)
 * Actúa como un bridge hacia el StorageManager
 */

import { storageManager } from './storage/StorageManager';
import { Template, DriveFolder } from '../types';
import { StorageFile } from './storage/types';
import { isNetworkError } from './networkError';

export const listFolders = async (folderId: string): Promise<DriveFolder[]> => {
  const folders = await storageManager.listFolders(folderId);
  return folders.map(f => ({ id: f.id, name: f.name }));
};

export const listFilesInFolder = async (folderId: string): Promise<any[]> => {
  return storageManager.listFiles(folderId);
};

export const findFilesByName = async (folderId: string, fileName: string): Promise<any[]> => {
  return storageManager.findFilesByName(folderId, fileName);
};

export const listTemplatesInFolder = async (folderId: string): Promise<Template[]> => {
  const allFiles = await storageManager.listFiles(folderId);

  // Plantillas: .idml y/o .designcraft con el mismo nombre forman una sola entrada
  const idmlFiles = allFiles.filter((file: StorageFile) => /\.idml$/i.test(file.name));
  const dcFiles = allFiles.filter((file: StorageFile) => /\.designcraft$/i.test(file.name) && !/_final\.designcraft$/i.test(file.name));
  const dcByBase = new Map<string, StorageFile>(dcFiles.map(f => [f.name.replace(/\.designcraft$/i, '').toLowerCase(), f]));
  const idmlBases = new Set(idmlFiles.map(f => f.name.replace(/\.idml$/i, '').toLowerCase()));
  // entradas: cada .idml y los .designcraft sin .idml hermano
  const entries: Array<{ file: StorageFile; baseName: string; idmlId: string; dcId?: string }> = [
    ...idmlFiles.map(f => {
      const baseName = f.name.replace(/\.idml$/i, '');
      return { file: f, baseName, idmlId: f.id, dcId: dcByBase.get(baseName.toLowerCase())?.id };
    }),
    ...dcFiles.filter(f => !idmlBases.has(f.name.replace(/\.designcraft$/i, '').toLowerCase()))
      .map(f => ({ file: f, baseName: f.name.replace(/\.designcraft$/i, ''), idmlId: '', dcId: f.id })),
  ];

  // Filtrar archivos de imagen (JPG, PNG, WebP)
  const imageFiles = allFiles.filter((file: StorageFile) => {
    const fileName = file.name.toLowerCase();
    const mime = file.mimeType.toLowerCase();
    return (
      (fileName.endsWith('.jpg') ||
        fileName.endsWith('.jpeg') ||
        fileName.endsWith('.png') ||
        fileName.endsWith('.webp')) &&
      mime.startsWith('image/')
    );
  });

  // Filtrar archivos PDF
  const pdfFiles = allFiles.filter((file: StorageFile) => {
    const fileName = file.name.toLowerCase();
    const mime = file.mimeType.toLowerCase();
    return (
      fileName.endsWith('.pdf') &&
      mime === 'application/pdf'
    );
  });

  const templates: Template[] = [];

  for (const { file: idmlFile, baseName, idmlId, dcId } of entries) {
    let previewFile: StorageFile | undefined;
    let previewType: 'image' | 'pdf' | undefined;

    previewFile = imageFiles.find((file: StorageFile) => {
      const fileName = file.name.toLowerCase();
      const baseNameLower = baseName.toLowerCase();
      return (
        fileName === `${baseNameLower}.webp` ||
        fileName === `${baseNameLower}.jpg` ||
        fileName === `${baseNameLower}.jpeg` ||
        fileName === `${baseNameLower}.png`
      );
    });

    if (previewFile) {
      previewType = 'image';
    } else {
      previewFile = pdfFiles.find((file: StorageFile) => {
        const fileName = file.name.toLowerCase();
        const baseNameLower = baseName.toLowerCase();
        return fileName === `${baseNameLower}.pdf`;
      });
      if (previewFile) {
        previewType = 'pdf';
      }
    }

    if (previewFile && previewType) {
      templates.push({
        id: `${idmlFile.id}_${previewFile.id}`,
        name: baseName,
        category: 'Sin categoría',
        idmlFileId: idmlId,
        designcraftFileId: dcId,
        previewFileId: previewFile.id,
        previewType: previewType,
      });
    } else {
      templates.push({
        id: idmlFile.id,
        name: baseName,
        category: 'Sin categoría',
        idmlFileId: idmlId,
        designcraftFileId: dcId,
        previewFileId: idmlFile.id,
        previewType: undefined,
      });
    }
  }

  return templates;
};

export const downloadFile = async (fileId: string): Promise<Blob> => {
  return storageManager.downloadFile(fileId);
};

export const deleteFile = async (fileId: string): Promise<void> => {
  return storageManager.deleteFile(fileId);
};

export const getTemplatePreview = async (
  fileId: string,
  previewType?: 'image' | 'pdf'
): Promise<string> => {
  if (previewType === 'image') {
    const blob = await storageManager.downloadFile(fileId);
    return URL.createObjectURL(blob);
  } else if (previewType === 'pdf') {
    const blob = await storageManager.downloadFile(fileId);
    const arrayBuffer = await blob.arrayBuffer();

    let pdfjsLib = (window as any).pdfjsLib;
    if (!pdfjsLib) {
      const pdfjsModule = await import('https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.4.168/pdf.min.mjs');
      pdfjsLib = pdfjsModule;
      (window as any).pdfjsLib = pdfjsLib;
    }

    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    const page = await pdf.getPage(1);
    const viewport = page.getViewport({ scale: 0.5 });

    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('No se pudo obtener contexto del canvas');

    canvas.height = viewport.height;
    canvas.width = viewport.width;

    await page.render({ canvasContext: context, viewport }).promise;

    return new Promise((resolve) => {
      canvas.toBlob((blob) => {
        if (blob) {
          resolve(URL.createObjectURL(blob));
        } else {
          throw new Error('Error al convertir canvas a blob');
        }
      }, 'image/png');
    });
  } else {
    throw new Error('Tipo de preview no especificado o no soportado.');
  }
};

export const uploadFile = async (blob: Blob, fileName: string, folderId: string): Promise<any> => {
  return storageManager.uploadFile(blob, fileName, folderId);
};

export const listDestinationFolders = async (rootFolderId: string): Promise<DriveFolder[]> => {
  return listFolders(rootFolderId);
};

export const listPageFolders = async (edicionFolderId: string): Promise<DriveFolder[]> => {
  return listFolders(edicionFolderId);
};

export const getFolderInfo = async (folderId: string): Promise<DriveFolder> => {
  const f = await storageManager.activeProvider.getFolderInfo(folderId);
  return { id: f.id, name: f.name };
};

export const validateFolderAccess = async (folderId: string): Promise<{ success: boolean; error?: string; network?: boolean }> => {
  try {
    await getFolderInfo(folderId);
    return { success: true };
  } catch (err: any) {
    console.error(`Error de acceso a carpeta (${folderId}):`, err);
    return { success: false, error: err.message, network: isNetworkError(err) };
  }
};

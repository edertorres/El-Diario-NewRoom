
import { googleAuth } from '../googleAuth';
import { fetchWithNetworkError, googleApiMessage } from '../networkError';
import { StorageFile, StorageFolder, StorageProvider } from './types';

export class GoogleDriveProvider implements StorageProvider {
  id = 'google-drive';
  name = 'Google Drive';

  private getAccessToken(): string {
    const token = googleAuth.getAccessToken();
    if (!token) {
      throw new Error('No hay token de acceso a Google. Por favor inicia sesión.');
    }
    return token;
  }

  getAuthHeader(): string | null {
    const token = googleAuth.getAccessToken();
    return token ? `Bearer ${token}` : null;
  }

  isAuthenticated(): boolean {
    return !!googleAuth.getAccessToken();
  }

  private async request(url: string, options: RequestInit = {}): Promise<any> {
    const token = this.getAccessToken();
    const response = await fetchWithNetworkError(url, {
      ...options,
      headers: {
        ...options.headers,
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    }, googleApiMessage);

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: { message: response.statusText } }));
      throw new Error(error.error?.message || `Error Google Drive: ${response.status} ${response.statusText}`);
    }

    return response.json();
  }

  /** Todas las páginas de resultados de un listado (la raíz de ediciones supera fácilmente los 100 resultados por defecto). */
  private async listAll(query: string, fields: string): Promise<any[]> {
    const out: any[] = [];
    let token = '';
    do {
      const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(query)}&fields=nextPageToken,files(${fields})&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true&corpora=allDrives${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`;
      const data = await this.request(url);
      out.push(...(data.files ?? []));
      token = data.nextPageToken ?? '';
    } while (token);
    return out;
  }

  async listFolders(parentFolderId: string): Promise<StorageFolder[]> {
    const query = `'${parentFolderId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`;
    const files = await this.listAll(query, 'id,name');
    return files.map((f: any) => ({
      id: f.id,
      name: f.name,
      parentId: parentFolderId
    }));
  }

  async getFolderInfo(folderId: string): Promise<StorageFolder> {
    const url = `https://www.googleapis.com/drive/v3/files/${folderId}?fields=id,name,trashed&supportsAllDrives=true`;
    const f = await this.request(url);
    return {
      id: f.id,
      name: f.name
    };
  }

  async listFiles(folderId: string): Promise<StorageFile[]> {
    const query = `'${folderId}' in parents and trashed=false`;
    const files = await this.listAll(query, 'id,name,mimeType,modifiedTime,thumbnailLink,webContentLink');
    return files.map((f: any) => ({
      id: f.id,
      name: f.name,
      mimeType: f.mimeType,
      modifiedTime: f.modifiedTime,
      thumbnailUrl: f.thumbnailLink,
      downloadUrl: f.webContentLink
    }));
  }

  async downloadFile(fileId: string): Promise<Blob> {
    const token = this.getAccessToken();
    const response = await fetch(
      `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`,
      {
        headers: {
          'Authorization': `Bearer ${token}`,
        },
      }
    );

    if (!response.ok) {
      throw new Error(`Error al descargar de Drive: ${response.statusText}`);
    }

    return response.blob();
  }

  async findFilesByName(folderId: string, fileName: string): Promise<StorageFile[]> {
    const query = `'${folderId}' in parents and name='${fileName.replace(/'/g, "\\'")}' and trashed=false`;
    const files = await this.listAll(query, 'id,name,mimeType,modifiedTime');
    return files.map((f: any) => ({
      id: f.id,
      name: f.name,
      mimeType: f.mimeType,
      modifiedTime: f.modifiedTime
    }));
  }

  async deleteFile(fileId: string): Promise<void> {
    const token = this.getAccessToken();
    const response = await fetch(
      `https://www.googleapis.com/drive/v3/files/${fileId}?supportsAllDrives=true`,
      {
        method: 'DELETE',
        headers: {
          'Authorization': `Bearer ${token}`,
        },
      }
    );

    if (response.status !== 204 && response.status !== 404 && !response.ok) {
      throw new Error(`Error al eliminar en Drive: ${response.statusText}`);
    }
  }

  async uploadFile(blob: Blob, fileName: string, folderId: string): Promise<StorageFile> {
    const token = this.getAccessToken();
    
    // Simplificación: Para este refactor inicial, solo implementamos la creación.
    // La lógica de sobreescritura (find + update) se puede mover al StorageManager 
    // o mantenerse aquí si es específica de Drive.
    
    const metadata = {
      name: fileName,
      parents: [folderId],
    };

    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append('file', blob);

    const response = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,mimeType,modifiedTime',
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
        },
        body: form,
      }
    );

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: { message: response.statusText } }));
      throw new Error(error.error?.message || `Error al subir a Drive: ${response.statusText}`);
    }

    const data = await response.json();
    return {
      id: data.id,
      name: data.name,
      mimeType: data.mimeType,
      modifiedTime: data.modifiedTime
    };
  }
}

const provider_id = 'google-drive';
export const googleDriveProvider = new GoogleDriveProvider();

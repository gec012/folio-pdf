import { MAX_RECENT_PDFS } from "./pdfErrors";

export const WEB_RECENT_PREFIX = "web:";
export const MAX_WEB_STORED_PDF_BYTES = 50 * 1024 * 1024;

const PDF_HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
const DB_NAME = "folio-pdf-recents";
const STORE_NAME = "pdfs";
const DB_VERSION = 1;

export type WebPdfInfo = {
  fileName: string;
  sizeBytes: number;
  sha256: string;
};

export type StoredWebPdf = {
  id: string;
  fileName: string;
  bytes: Uint8Array;
  updatedAt: number;
};

export function isWebRecentPath(path: string): boolean {
  return path.startsWith(WEB_RECENT_PREFIX);
}

export function makeWebRecentPath(sha256: string): string {
  return `${WEB_RECENT_PREFIX}${sha256}`;
}

export async function readBlobAsUint8Array(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }

  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(new Uint8Array(reader.result));
      } else {
        reject(new Error("No se pudo leer el archivo PDF."));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error("No se pudo leer el archivo PDF."));
    reader.readAsArrayBuffer(blob);
  });
}

function fallbackHashHex(bytes: Uint8Array): string {
  const lanes = new Uint32Array([
    0x811c9dc5, 0x9e3779b1, 0x85ebca6b, 0xc2b2ae35,
    0x27d4eb2f, 0x165667b1, 0xd6e8feb8, 0x4cf5ad43,
  ]);

  for (let i = 0; i < bytes.byteLength; i += 1) {
    const value = bytes[i];
    const lane = i & 7;
    lanes[lane] = Math.imul(lanes[lane] ^ value, 0x01000193) >>> 0;
    lanes[(lane + 1) & 7] =
      (Math.imul(lanes[(lane + 1) & 7], 31) + value + (i & 0xff)) >>> 0;
  }

  return Array.from(lanes, (lane) => lane.toString(16).padStart(8, "0")).join("");
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === "function") {
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await subtle.digest("SHA-256", copy.buffer);
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
        "",
      );
    } catch {
      // Fall back below if crypto.subtle rejects
    }
  }

  return fallbackHashHex(bytes);
}

export async function inspectWebPdfBytes(fileName: string, bytes: Uint8Array): Promise<WebPdfInfo> {
  if (bytes.byteLength < PDF_HEADER.length) {
    throw new Error("El archivo PDF está vacío o dañado.");
  }

  for (let i = 0; i < PDF_HEADER.length; i += 1) {
    if (bytes[i] !== PDF_HEADER[i]) {
      throw new Error("El archivo seleccionado no es un PDF");
    }
  }

  return {
    fileName: fileName.trim() || "documento.pdf",
    sizeBytes: bytes.byteLength,
    sha256: await computeSha256Hex(bytes),
  };
}

function openRecentsDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "id" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveWebRecentPdf(
  entry: StoredWebPdf,
  maxEntries: number = MAX_RECENT_PDFS,
): Promise<void> {
  if (entry.bytes.byteLength > MAX_WEB_STORED_PDF_BYTES) {
    return;
  }

  const db = await openRecentsDb();
  if (!db) return;

  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const copy = new Uint8Array(entry.bytes.byteLength);
      copy.set(entry.bytes);
      store.put({
        id: entry.id,
        fileName: entry.fileName,
        bytes: copy,
        updatedAt: entry.updatedAt,
      });

      const getAllReq = store.getAll();
      getAllReq.onsuccess = () => {
        const records = (getAllReq.result as StoredWebPdf[]) ?? [];
        if (records.length > maxEntries) {
          records.sort((a, b) => b.updatedAt - a.updatedAt);
          for (const stale of records.slice(maxEntries)) {
            store.delete(stale.id);
          }
        }
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // Ignore storage quota or transaction errors
  } finally {
    db.close();
  }
}

export async function loadWebRecentPdf(
  id: string,
): Promise<{ id: string; fileName: string; bytes: Uint8Array } | null> {
  const db = await openRecentsDb();
  if (!db) return null;

  try {
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(id);
      request.onsuccess = () => {
        const record = request.result as StoredWebPdf | undefined;
        if (!record || !record.bytes) {
          resolve(null);
          return;
        }
        const bytes = record.bytes instanceof Uint8Array ? record.bytes : new Uint8Array(record.bytes);
        resolve({ id: record.id, fileName: record.fileName, bytes });
      };
      request.onerror = () => resolve(null);
    });
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export async function deleteWebRecentPdf(id: string): Promise<void> {
  const db = await openRecentsDb();
  if (!db) return;

  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // Ignore storage errors
  } finally {
    db.close();
  }
}

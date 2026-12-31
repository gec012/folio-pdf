export const RECENT_PDFS_STORAGE_KEY = "pdf-reader-recent-files";
export const MAX_RECENT_PDFS = 8;

export type RecentPdf = {
  fileName: string;
  path: string;
  lastOpened: number;
};

const MISSING_FILE_PATTERNS = [
  "os error 2",
  "enoent",
  "no such file",
  "cannot find the file",
  "cannot find the path",
  "no puede encontrar el archivo",
  "no puede encontrar la ruta",
  "no existe o fue movido",
  "not found",
  "notfound",
];

const CORRUPTED_PDF_PATTERNS = [
  "invalid pdf",
  "corrupt",
  "bad xref",
  "failed to fill whole buffer",
  "unexpected end",
  "está vacío o dañado",
  "no es un pdf",
  "no tiene páginas",
];

function extractErrorMessage(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  if (typeof reason === "object" && reason !== null && "message" in reason && typeof reason.message === "string") {
    return reason.message;
  }
  return String(reason);
}

export function isMissingFileError(reason: unknown): boolean {
  const normalized = extractErrorMessage(reason).toLowerCase();
  return MISSING_FILE_PATTERNS.some((pattern) => normalized.includes(pattern));
}

export function isCorruptedPdfError(reason: unknown): boolean {
  if (
    typeof reason === "object" &&
    reason !== null &&
    "name" in reason &&
    (reason.name === "InvalidPDFException" || reason.name === "FormatError")
  ) {
    return true;
  }
  const normalized = extractErrorMessage(reason).toLowerCase();
  return CORRUPTED_PDF_PATTERNS.some((pattern) => normalized.includes(pattern));
}

export function getBaseFileName(path?: string): string {
  if (!path) return "";
  const segments = path.split(/[/\\]/).filter(Boolean);
  return segments[segments.length - 1] ?? "";
}

export function pickDroppedPdfPath(paths: readonly string[]): string | null {
  for (const path of paths) {
    if (typeof path === "string" && /\.pdf$/i.test(path.trim())) {
      return path;
    }
  }
  return null;
}

export function formatOpenPdfError(
  reason: unknown,
  options?: { path?: string; fileName?: string },
): { message: string; isMissingFile: boolean; isCorrupted: boolean } {
  const rawMessage = extractErrorMessage(reason);
  const name = options?.fileName || getBaseFileName(options?.path);

  if (isMissingFileError(reason)) {
    return {
      isMissingFile: true,
      isCorrupted: false,
      message: name
        ? `No se encontró el archivo "${name}". Es posible que haya sido movido o eliminado.`
        : "No se encontró el archivo PDF. Es posible que haya sido movido o eliminado.",
    };
  }

  const isPasswordError =
    (typeof reason === "object" &&
      reason !== null &&
      "name" in reason &&
      reason.name === "PasswordException") ||
    rawMessage.toLowerCase().includes("incorrect password");

  if (isPasswordError) {
    return {
      isMissingFile: false,
      isCorrupted: false,
      message: "La contraseña del PDF es incorrecta.",
    };
  }

  if (isCorruptedPdfError(reason)) {
    return {
      isMissingFile: false,
      isCorrupted: true,
      message: name
        ? `El archivo "${name}" está dañado o no es un PDF válido.`
        : "El archivo está dañado o no es un PDF válido.",
    };
  }

  return {
    isMissingFile: false,
    isCorrupted: false,
    message: rawMessage,
  };
}

export function loadRecentPdfs(
  storage: Pick<Storage, "getItem">,
): { recents: RecentPdf[]; error: string | null } {
  try {
    const savedRecents = storage.getItem(RECENT_PDFS_STORAGE_KEY);
    if (!savedRecents) {
      return { recents: [], error: null };
    }
    const parsed: unknown = JSON.parse(savedRecents);
    if (!Array.isArray(parsed)) {
      throw new Error("El historial de documentos recientes tiene un formato inválido.");
    }
    const validRecents = parsed.filter(
      (item): item is RecentPdf =>
        typeof item === "object" &&
        item !== null &&
        "fileName" in item &&
        typeof item.fileName === "string" &&
        "path" in item &&
        typeof item.path === "string" &&
        "lastOpened" in item &&
        typeof item.lastOpened === "number",
    );
    return { recents: validRecents.slice(0, MAX_RECENT_PDFS), error: null };
  } catch (reason) {
    return {
      recents: [],
      error:
        reason instanceof Error
          ? `No se pudieron cargar los documentos recientes: ${reason.message}`
          : String(reason),
    };
  }
}

export function upsertRecentPdf(recents: RecentPdf[], entry: RecentPdf): RecentPdf[] {
  return [entry, ...recents.filter((recent) => recent.path !== entry.path)].slice(
    0,
    MAX_RECENT_PDFS,
  );
}

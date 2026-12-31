import { clampPageNumber } from "./pdfVirtualization";

export const READING_POSITIONS_STORAGE_KEY = "pdf-reader-reading-positions";
export const MAX_SAVED_POSITIONS = 50;

export type ReadingPosition = {
  page: number;
  updatedAt: number;
};

export type ReadingPositionMap = Record<string, ReadingPosition>;

export function loadReadingPositions(
  storage: Pick<Storage, "getItem">,
): ReadingPositionMap {
  try {
    const raw = storage.getItem(READING_POSITIONS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }

    const valid: ReadingPositionMap = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (
        typeof value === "object" &&
        value !== null &&
        "page" in value &&
        typeof value.page === "number" &&
        Number.isFinite(value.page) &&
        value.page >= 1 &&
        "updatedAt" in value &&
        typeof value.updatedAt === "number" &&
        Number.isFinite(value.updatedAt)
      ) {
        valid[key] = {
          page: Math.trunc(value.page),
          updatedAt: value.updatedAt,
        };
      }
    }
    return valid;
  } catch {
    return {};
  }
}

export function getSavedPage(
  storage: Pick<Storage, "getItem">,
  sha256: string,
  pageCount: number,
): number {
  const positions = loadReadingPositions(storage);
  const entry = positions[sha256];
  if (!entry) return 1;
  return clampPageNumber(entry.page, pageCount);
}

export function saveReadingPage(
  storage: Pick<Storage, "getItem" | "setItem">,
  sha256: string,
  page: number,
  now?: number,
): void {
  if (!sha256 || !Number.isFinite(page) || page < 1) return;

  const positions = loadReadingPositions(storage);
  positions[sha256] = {
    page: Math.max(1, Math.trunc(page)),
    updatedAt: now ?? Date.now(),
  };

  const entries = Object.entries(positions);
  let trimmed: ReadingPositionMap = positions;
  if (entries.length > MAX_SAVED_POSITIONS) {
    entries.sort((left, right) => right[1].updatedAt - left[1].updatedAt);
    trimmed = Object.fromEntries(entries.slice(0, MAX_SAVED_POSITIONS));
  }

  try {
    storage.setItem(READING_POSITIONS_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota errors
  }
}

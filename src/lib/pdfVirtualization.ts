export type PageSize = {
  width: number;
  height: number;
};

export type PageRotation = 0 | 90 | 180 | 270;

export function normalizeRotation(degrees: number): PageRotation {
  if (!Number.isFinite(degrees)) {
    return 0;
  }
  const normalized = ((Math.trunc(degrees) % 360) + 360) % 360;
  return ((Math.round(normalized / 90) * 90) % 360) as PageRotation;
}

export const DEFAULT_PAGE_SIZE: PageSize = { width: 612, height: 792 };
export const PAGE_RENDER_BUFFER = 2;
export const LARGE_JUMP_THRESHOLD = 5;

export function clampPageNumber(page: number, pageCount: number): number {
  if (pageCount <= 0 || !Number.isFinite(page)) {
    return 1;
  }
  return Math.min(pageCount, Math.max(1, Math.trunc(page)));
}

export function getPagesToRender(options: {
  currentPage: number;
  pageCount: number;
  intersectingPages: Iterable<number>;
  buffer?: number;
}): Set<number> {
  const { currentPage, pageCount, intersectingPages, buffer = PAGE_RENDER_BUFFER } = options;
  const result = new Set<number>();
  if (pageCount <= 0) {
    return result;
  }

  const safeCurrent = clampPageNumber(currentPage, pageCount);
  const start = Math.max(1, safeCurrent - buffer);
  const end = Math.min(pageCount, safeCurrent + buffer);
  for (let page = start; page <= end; page += 1) {
    result.add(page);
  }

  for (const page of intersectingPages) {
    if (!Number.isInteger(page) || page < 1 || page > pageCount) {
      continue;
    }
    result.add(page);
    if (page - 1 >= 1) {
      result.add(page - 1);
    }
    if (page + 1 <= pageCount) {
      result.add(page + 1);
    }
  }

  return result;
}

export function pickMostVisiblePage(ratios: ReadonlyMap<number, number>): number | null {
  let bestPage: number | null = null;
  let bestRatio = 0;

  for (const [pageNumber, ratio] of ratios.entries()) {
    if (ratio <= 0) continue;
    if (ratio > bestRatio || (ratio === bestRatio && (bestPage === null || pageNumber < bestPage))) {
      bestRatio = ratio;
      bestPage = pageNumber;
    }
  }

  return bestPage;
}

export function getScaledPageSize(
  pageNumber: number,
  scale: number,
  pageSizes: ReadonlyMap<number, PageSize>,
  fallbackSize: PageSize,
  userRotation: PageRotation = 0,
): PageSize {
  const base = pageSizes.get(pageNumber) ?? fallbackSize;
  const swapped = userRotation === 90 || userRotation === 270;
  const width = swapped ? base.height : base.width;
  const height = swapped ? base.width : base.height;
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

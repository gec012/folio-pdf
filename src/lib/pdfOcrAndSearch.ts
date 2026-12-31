import { OPS, type PDFPageProxy } from "pdfjs-dist";
import { normalizeRotation, type PageRotation } from "./pdfVirtualization";

export type HighlightBox = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type SearchMatch = {
  pageNumber: number;
  preview: string;
  itemIndexes: number[];
  boxes: HighlightBox[];
  rotation?: PageRotation;
};

export type TextSegment = {
  text: string;
  index: number;
  box?: HighlightBox;
};

export type OcrPage = {
  segments: TextSegment[];
  rotation: PageRotation;
};

export type PageOcrInspection = {
  needsOcr: boolean;
  hasNativeText: boolean;
  hasImages: boolean;
  imageCoverage: number;
  nativeCharCount: number;
};

export const MIXED_PAGE_LOW_TEXT_THRESHOLD = 80;
export const MIXED_PAGE_IMAGE_COVERAGE_THRESHOLD = 0.2;

const IMAGE_OPS = new Set<number>([
  OPS.paintImageXObject,
  OPS.paintInlineImageXObject,
  OPS.paintImageMaskXObject,
  OPS.paintImageXObjectRepeat,
  OPS.paintInlineImageXObjectGroup,
  OPS.paintImageMaskXObjectGroup,
  OPS.paintImageMaskXObjectRepeat,
]);

function isTransformMatrix(value: unknown): value is readonly number[] {
  return (
    Array.isArray(value) &&
    value.length === 6 &&
    value.every((entry) => typeof entry === "number" && Number.isFinite(entry))
  );
}

export function multiplyTransform(m1: readonly number[], m2: readonly number[]): number[] {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

export function analyzeOperatorListImages(
  operatorList: { fnArray: number[]; argsArray: unknown[] } | null | undefined,
  pageArea: number,
): { hasImages: boolean; imageCoverage: number } {
  if (!operatorList || !Array.isArray(operatorList.fnArray)) {
    return { hasImages: false, imageCoverage: 0 };
  }

  let ctm: number[] = [1, 0, 0, 1, 0, 0];
  const stack: number[][] = [];
  let hasImages = false;
  let totalImageArea = 0;

  for (let i = 0; i < operatorList.fnArray.length; i += 1) {
    const fn = operatorList.fnArray[i];
    const args = operatorList.argsArray[i];

    if (fn === OPS.save) {
      stack.push([...ctm]);
    } else if (fn === OPS.restore) {
      const previous = stack.pop();
      if (previous) {
        ctm = previous;
      }
    } else if (fn === OPS.transform) {
      if (isTransformMatrix(args)) {
        ctm = multiplyTransform(ctm, args);
      }
    } else if (fn === OPS.paintFormXObjectBegin) {
      stack.push([...ctm]);
      if (Array.isArray(args) && isTransformMatrix(args[0])) {
        ctm = multiplyTransform(ctm, args[0]);
      }
    } else if (fn === OPS.paintFormXObjectEnd) {
      const previous = stack.pop();
      if (previous) {
        ctm = previous;
      }
    } else if (IMAGE_OPS.has(fn)) {
      hasImages = true;
      totalImageArea += Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]);
    }
  }

  return {
    hasImages,
    imageCoverage: pageArea > 0 ? Math.min(1, totalImageArea / pageArea) : 0,
  };
}

export function shouldRecognizePage(
  nativeCharCount: number,
  hasImages: boolean,
  imageCoverage: number,
): boolean {
  if (nativeCharCount === 0) return true;
  if (hasImages && nativeCharCount < MIXED_PAGE_LOW_TEXT_THRESHOLD) return true;
  if (hasImages && imageCoverage >= MIXED_PAGE_IMAGE_COVERAGE_THRESHOLD) return true;
  return false;
}

export function countNativeTextChars(items: readonly unknown[]): number {
  let count = 0;
  for (const item of items) {
    if (typeof item === "object" && item !== null && "str" in item && typeof item.str === "string") {
      count += item.str.replace(/\s+/g, "").length;
    }
  }
  return count;
}

export function extractNativeTextSegments(items: readonly unknown[]): TextSegment[] {
  let textItemIndex = 0;
  const segments: TextSegment[] = [];

  for (const item of items) {
    if (typeof item !== "object" || item === null || !("str" in item) || typeof item.str !== "string") {
      continue;
    }
    const index = textItemIndex;
    textItemIndex += 1;
    if (item.str.trim()) {
      segments.push({ text: item.str, index });
    }
  }

  return segments;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export function rotateHighlightBox(box: HighlightBox, deltaDegrees: number): HighlightBox {
  const delta = normalizeRotation(deltaDegrees);
  switch (delta) {
    case 90:
      return {
        left: clamp01(1 - (box.top + box.height)),
        top: clamp01(box.left),
        width: box.height,
        height: box.width,
      };
    case 180:
      return {
        left: clamp01(1 - (box.left + box.width)),
        top: clamp01(1 - (box.top + box.height)),
        width: box.width,
        height: box.height,
      };
    case 270:
      return {
        left: clamp01(box.top),
        top: clamp01(1 - (box.left + box.width)),
        width: box.height,
        height: box.width,
      };
    default:
      return { ...box };
  }
}

export function rotateSegments(
  segments: TextSegment[],
  fromRotation: PageRotation,
  toRotation: PageRotation,
): TextSegment[] {
  const delta = normalizeRotation(toRotation - fromRotation);
  if (delta === 0) {
    return segments;
  }
  return segments.map((segment) =>
    segment.box
      ? {
          ...segment,
          box: rotateHighlightBox(segment.box, delta),
        }
      : segment,
  );
}

export function extractNativeTextBoxes(
  items: readonly unknown[],
  viewport: { width: number; height: number; transform: readonly number[]; scale?: number },
): HighlightBox[] {
  if (viewport.width <= 0 || viewport.height <= 0) {
    return [];
  }

  const boxes: HighlightBox[] = [];
  const viewportScale =
    viewport.scale ?? (Math.hypot(viewport.transform[0], viewport.transform[1]) || 1);

  for (const item of items) {
    if (
      typeof item !== "object" ||
      item === null ||
      !("str" in item) ||
      typeof item.str !== "string" ||
      item.str.trim().length === 0 ||
      !("transform" in item) ||
      !isTransformMatrix(item.transform)
    ) {
      continue;
    }

    const tx = multiplyTransform(viewport.transform, item.transform);
    const itemHeight = "height" in item && typeof item.height === "number" ? item.height : 0;
    const itemWidth = "width" in item && typeof item.width === "number" ? item.width : 0;

    const scaleX = Math.hypot(tx[0], tx[1]) || 1;
    const ux = tx[0] / scaleX;
    const uy = tx[1] / scaleX;

    const ascentLen = Math.hypot(tx[2], tx[3]);
    const fontHeight = ascentLen || Math.abs(itemHeight * viewportScale) || 12;
    const ax = ascentLen > 0 ? tx[2] : 0;
    const ay = ascentLen > 0 ? tx[3] : -fontHeight;

    const rawWidth =
      Math.abs(itemWidth * viewportScale) ||
      Math.max(fontHeight * 0.5, item.str.length * fontHeight * 0.45);
    const bx = ux * rawWidth;
    const by = uy * rawWidth;

    const p0x = tx[4] - 0.25 * ax;
    const p0y = tx[5] - 0.25 * ay;
    const p1x = p0x + bx;
    const p1y = p0y + by;
    const p2x = tx[4] + ax;
    const p2y = tx[5] + ay;
    const p3x = p2x + bx;
    const p3y = p2y + by;

    const minX = Math.min(p0x, p1x, p2x, p3x);
    const maxX = Math.max(p0x, p1x, p2x, p3x);
    const minY = Math.min(p0y, p1y, p2y, p3y);
    const maxY = Math.max(p0y, p1y, p2y, p3y);

    const left = clamp01(minX / viewport.width);
    const top = clamp01(minY / viewport.height);
    const right = clamp01(maxX / viewport.width);
    const bottom = clamp01(maxY / viewport.height);

    if (right > left && bottom > top) {
      boxes.push({
        left,
        top,
        width: right - left,
        height: bottom - top,
      });
    }
  }

  return boxes;
}

export function filterOverlappingOcrSegments(
  ocrSegments: TextSegment[],
  nativeBoxes: readonly HighlightBox[],
): TextSegment[] {
  if (nativeBoxes.length === 0) {
    return ocrSegments;
  }

  const pad = 0.005;

  return ocrSegments.filter((segment) => {
    const box = segment.box;
    if (!box) return true;

    const boxRight = box.left + box.width;
    const boxBottom = box.top + box.height;
    const boxArea = box.width * box.height;
    const centerX = box.left + box.width / 2;
    const centerY = box.top + box.height / 2;

    for (const nativeBox of nativeBoxes) {
      const nLeft = nativeBox.left - pad;
      const nTop = nativeBox.top - pad;
      const nRight = nativeBox.left + nativeBox.width + pad;
      const nBottom = nativeBox.top + nativeBox.height + pad;

      if (centerX >= nLeft && centerX <= nRight && centerY >= nTop && centerY <= nBottom) {
        return false;
      }

      if (boxArea > 0) {
        const intersectWidth = Math.min(boxRight, nRight) - Math.max(box.left, nLeft);
        const intersectHeight = Math.min(boxBottom, nBottom) - Math.max(box.top, nTop);
        if (intersectWidth > 0 && intersectHeight > 0) {
          const intersectionArea = intersectWidth * intersectHeight;
          if (intersectionArea / boxArea > 0.5) {
            return false;
          }
        }
      }
    }

    return true;
  });
}

export async function inspectPageForOcr(page: PDFPageProxy): Promise<PageOcrInspection> {
  const textContent = await page.getTextContent();
  const nativeCharCount = countNativeTextChars(textContent.items);

  if (nativeCharCount === 0) {
    return {
      needsOcr: true,
      hasNativeText: false,
      hasImages: true,
      imageCoverage: 1,
      nativeCharCount: 0,
    };
  }

  const baseViewport = page.getViewport({ scale: 1 });
  const pageArea = baseViewport.width * baseViewport.height;
  let operatorList: { fnArray: number[]; argsArray: unknown[] } | null = null;

  if (typeof page.getOperatorList === "function") {
    try {
      operatorList = await page.getOperatorList();
    } catch {
      operatorList = null;
    }
  }

  const { hasImages, imageCoverage } = analyzeOperatorListImages(operatorList, pageArea);

  return {
    needsOcr: shouldRecognizePage(nativeCharCount, hasImages, imageCoverage),
    hasNativeText: true,
    hasImages,
    imageCoverage,
    nativeCharCount,
  };
}

export function normalizeSearchText(value: string): string {
  return value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLocaleLowerCase();
}

function normalizeWithIndexMap(text: string): { normalized: string; indexMap: number[] } {
  let normalized = "";
  const indexMap: number[] = [];

  for (let i = 0; i < text.length; i += 1) {
    const folded = normalizeSearchText(text[i]);
    for (let j = 0; j < folded.length; j += 1) {
      normalized += folded[j];
      indexMap.push(i);
    }
  }

  return { normalized, indexMap };
}

export function findMatches(
  pageNumber: number,
  segments: TextSegment[],
  query: string,
): SearchMatch[] {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery || segments.length === 0) {
    return [];
  }

  const parts: Array<{ start: number; end: number; segment: TextSegment }> = [];
  let text = "";

  segments.forEach((segment, index) => {
    if (index > 0) text += " ";
    const start = text.length;
    text += segment.text;
    parts.push({ start, end: text.length, segment });
  });

  const { normalized: normalizedText, indexMap } = normalizeWithIndexMap(text);
  const matches: SearchMatch[] = [];
  let position = normalizedText.indexOf(normalizedQuery);

  while (position !== -1) {
    const normEnd = position + normalizedQuery.length;
    const origStart = indexMap[position];
    let origEnd = indexMap[normEnd - 1] + 1;
    while (origEnd < text.length && /\p{Diacritic}/u.test(text[origEnd])) {
      origEnd += 1;
    }

    const matchedSegments = parts.filter((part) => part.start < origEnd && part.end > origStart);
    const previewStart = Math.max(0, origStart - 35);
    const previewEnd = Math.min(text.length, origEnd + 70);
    const preview = `${previewStart > 0 ? "..." : ""}${text.slice(previewStart, previewEnd)}${previewEnd < text.length ? "..." : ""}`;

    matches.push({
      pageNumber,
      preview,
      itemIndexes: matchedSegments.map((part) => part.segment.index),
      boxes: matchedSegments.flatMap((part) => (part.segment.box ? [part.segment.box] : [])),
    });
    position = normalizedText.indexOf(normalizedQuery, normEnd);
  }

  return matches;
}

export function searchPageSegments(
  pageNumber: number,
  nativeSegments: TextSegment[],
  ocrSegments: TextSegment[],
  query: string,
  ocrRotation?: PageRotation,
): SearchMatch[] {
  const nativeMatches = findMatches(pageNumber, nativeSegments, query);
  const rotation = ocrRotation ?? 0;
  const ocrMatches = findMatches(pageNumber, ocrSegments, query).map((match) => ({
    ...match,
    rotation,
  }));
  return [...nativeMatches, ...ocrMatches];
}

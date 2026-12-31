import type { PDFDocumentProxy } from "pdfjs-dist";

type PdfPageRef = Parameters<PDFDocumentProxy["getPageIndex"]>[0];

export type PdfOutlineNode = {
  id: string;
  title: string;
  pageNumber: number | null;
  items: PdfOutlineNode[];
};

export async function resolveOutlineDestination(
  pdf: PDFDocumentProxy,
  dest: unknown,
): Promise<number | null> {
  if (dest === null || dest === undefined) {
    return null;
  }

  try {
    let explicitDest: unknown = dest;
    if (typeof dest === "string") {
      if (typeof pdf.getDestination !== "function") {
        return null;
      }
      explicitDest = await pdf.getDestination(dest);
    }

    if (!Array.isArray(explicitDest) || explicitDest.length === 0) {
      return null;
    }

    const pageRef = explicitDest[0];
    if (typeof pageRef === "number") {
      if (Number.isInteger(pageRef) && pageRef >= 0 && pageRef < pdf.numPages) {
        return pageRef + 1;
      }
      return null;
    }

    if (typeof pageRef === "object" && pageRef !== null && typeof pdf.getPageIndex === "function") {
      const index = await pdf.getPageIndex(pageRef as PdfPageRef);
      if (Number.isInteger(index) && index >= 0 && index < pdf.numPages) {
        return index + 1;
      }
    }

    return null;
  } catch {
    return null;
  }
}

async function buildOutlineNodes(
  pdf: PDFDocumentProxy,
  rawItems: readonly { title?: string; dest?: unknown; items?: unknown[] }[],
  prefix: string,
): Promise<PdfOutlineNode[]> {
  const nodes: PdfOutlineNode[] = [];

  for (let index = 0; index < rawItems.length; index += 1) {
    const raw = rawItems[index];
    const id = prefix ? `${prefix}-${index}` : String(index);
    const pageNumber = await resolveOutlineDestination(pdf, raw.dest);
    const childItems =
      Array.isArray(raw.items) && raw.items.length > 0
        ? await buildOutlineNodes(
            pdf,
            raw.items as { title?: string; dest?: unknown; items?: unknown[] }[],
            id,
          )
        : [];

    nodes.push({
      id,
      title: raw.title?.trim() || "Sin título",
      pageNumber,
      items: childItems,
    });
  }

  return nodes;
}

export async function loadPdfOutline(pdf: PDFDocumentProxy): Promise<PdfOutlineNode[]> {
  if (typeof pdf.getOutline !== "function") {
    return [];
  }

  const rawOutline = await pdf.getOutline();
  if (!Array.isArray(rawOutline) || rawOutline.length === 0) {
    return [];
  }

  return buildOutlineNodes(pdf, rawOutline, "");
}

import { OPS } from "pdfjs-dist";
import { describe, expect, it } from "vitest";
import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  formatOpenPdfError,
  isCorruptedPdfError,
  isMissingFileError,
  loadRecentPdfs,
  MAX_RECENT_PDFS,
  pickDroppedPdfPath,
  RECENT_PDFS_STORAGE_KEY,
  upsertRecentPdf,
} from "../pdfErrors";
import { loadPdfOutline, resolveOutlineDestination } from "../pdfOutline";
import { loadTheme, saveTheme, THEME_STORAGE_KEY } from "../pdfTheme";
import { inspectWebPdfBytes, isWebRecentPath, makeWebRecentPath } from "../webPdfStore";
import {
  analyzeOperatorListImages,
  countNativeTextChars,
  extractNativeTextBoxes,
  extractNativeTextSegments,
  filterOverlappingOcrSegments,
  findMatches,
  normalizeSearchText,
  rotateHighlightBox,
  searchPageSegments,
  shouldRecognizePage,
  type TextSegment,
} from "../pdfOcrAndSearch";
import {
  getSavedPage,
  loadReadingPositions,
  MAX_SAVED_POSITIONS,
  READING_POSITIONS_STORAGE_KEY,
  saveReadingPage,
} from "../pdfReadingPosition";
import {
  clampPageNumber,
  DEFAULT_PAGE_SIZE,
  getPagesToRender,
  getScaledPageSize,
  normalizeRotation,
  pickMostVisiblePage,
} from "../pdfVirtualization";

describe("pdfVirtualization", () => {
  it("clamps page numbers safely including invalid values", () => {
    expect(clampPageNumber(0, 10)).toBe(1);
    expect(clampPageNumber(-5, 10)).toBe(1);
    expect(clampPageNumber(15, 10)).toBe(10);
    expect(clampPageNumber(4.9, 10)).toBe(4);
    expect(clampPageNumber(Number.NaN, 10)).toBe(1);
    expect(clampPageNumber(3, 0)).toBe(1);
  });

  it("windows pages around current page for a 200-page PDF", () => {
    const startWindow = getPagesToRender({
      currentPage: 1,
      pageCount: 200,
      intersectingPages: [],
    });
    expect([...startWindow].sort((a, b) => a - b)).toEqual([1, 2, 3]);

    const midWindow = getPagesToRender({
      currentPage: 100,
      pageCount: 200,
      intersectingPages: [104],
    });
    expect([...midWindow].sort((a, b) => a - b)).toEqual([98, 99, 100, 101, 102, 103, 104, 105]);
    expect(midWindow.has(1)).toBe(false);
    expect(midWindow.has(200)).toBe(false);

    const emptyWindow = getPagesToRender({
      currentPage: 1,
      pageCount: 0,
      intersectingPages: [1, 2],
    });
    expect(emptyWindow.size).toBe(0);
  });

  it("picks the most visible page with lower page tie-break", () => {
    expect(pickMostVisiblePage(new Map())).toBeNull();
    expect(
      pickMostVisiblePage(
        new Map([
          [3, 0],
          [5, 0],
        ]),
      ),
    ).toBeNull();
    expect(
      pickMostVisiblePage(
        new Map([
          [2, 0.4],
          [4, 0.7],
          [3, 0.7],
        ]),
      ),
    ).toBe(3);
  });

  it("computes scaled page sizes with fallback", () => {
    const pageSizes = new Map([[2, { width: 800, height: 600 }]]);
    expect(getScaledPageSize(1, 1.5, pageSizes, DEFAULT_PAGE_SIZE)).toEqual({
      width: 918,
      height: 1188,
    });
    expect(getScaledPageSize(2, 0.5, pageSizes, DEFAULT_PAGE_SIZE)).toEqual({
      width: 400,
      height: 300,
    });
    expect(getScaledPageSize(2, 0.5, pageSizes, DEFAULT_PAGE_SIZE, 90)).toEqual({
      width: 300,
      height: 400,
    });
    expect(getScaledPageSize(2, 0.5, pageSizes, DEFAULT_PAGE_SIZE, 270)).toEqual({
      width: 300,
      height: 400,
    });
    expect(getScaledPageSize(2, 0.5, pageSizes, DEFAULT_PAGE_SIZE, 180)).toEqual({
      width: 400,
      height: 300,
    });
  });

  it("normalizes rotation angles safely", () => {
    expect(normalizeRotation(0)).toBe(0);
    expect(normalizeRotation(90)).toBe(90);
    expect(normalizeRotation(-90)).toBe(270);
    expect(normalizeRotation(360)).toBe(0);
    expect(normalizeRotation(450)).toBe(90);
    expect(normalizeRotation(Number.NaN)).toBe(0);
  });
});

describe("pdfOcrAndSearch", () => {
  const pageArea = 600 * 800;

  it("detects image coverage across save/restore/transform and form XObjects", () => {
    const operatorList = {
      fnArray: [
        OPS.save,
        OPS.transform,
        OPS.paintImageXObject,
        OPS.restore,
        OPS.paintFormXObjectBegin,
        OPS.paintInlineImageXObject,
        OPS.paintFormXObjectEnd,
      ],
      argsArray: [
        [],
        [300, 0, 0, 400, 0, 0],
        ["img1"],
        [],
        [[300, 0, 0, 400, 300, 400]],
        [{}],
        [],
      ],
    };

    const result = analyzeOperatorListImages(operatorList, pageArea);
    expect(result.hasImages).toBe(true);
    expect(result.imageCoverage).toBeCloseTo(0.5, 4);
  });

  it("classifies pure scanned, pure text, logo, and mixed pages accurately", () => {
    expect(shouldRecognizePage(0, false, 0)).toBe(true); // pure scanned
    expect(shouldRecognizePage(500, false, 0)).toBe(false); // pure text
    expect(shouldRecognizePage(500, true, 0.03)).toBe(false); // text page with small logo
    expect(shouldRecognizePage(12, true, 0.05)).toBe(true); // sparse header/page-number + image
    expect(shouldRecognizePage(500, true, 0.45)).toBe(true); // substantial text + large scanned image
  });

  it("counts native text chars and extracts indexed segments", () => {
    const items = [
      { str: "Hola " },
      { hasEOL: true },
      { str: "   " },
      { str: "mundo" },
    ];
    expect(countNativeTextChars(items)).toBe(9);
    expect(extractNativeTextSegments(items)).toEqual([
      { text: "Hola ", index: 0 },
      { text: "mundo", index: 2 },
    ]);
  });

  it("extracts normalized native text boxes and filters overlapping OCR words", () => {
    const viewport = {
      width: 600,
      height: 800,
      transform: [1, 0, 0, -1, 0, 800],
      scale: 1,
    };
    const nativeItems = [
      {
        str: "Cabecera",
        transform: [12, 0, 0, 12, 60, 740],
        width: 120,
        height: 12,
      },
    ];
    const nativeBoxes = extractNativeTextBoxes(nativeItems, viewport);
    expect(nativeBoxes).toHaveLength(1);
    expect(nativeBoxes[0].left).toBeCloseTo(0.1, 2);
    expect(nativeBoxes[0].top).toBeCloseTo(0.06, 2);

    const ocrSegments: TextSegment[] = [
      {
        text: "Cabecera",
        index: 0,
        box: { left: 0.11, top: 0.06, width: 0.18, height: 0.02 },
      },
      {
        text: "Escaneado",
        index: 1,
        box: { left: 0.2, top: 0.5, width: 0.25, height: 0.03 },
      },
    ];

    const filtered = filterOverlappingOcrSegments(ocrSegments, nativeBoxes);
    expect(filtered.map((segment) => segment.text)).toEqual(["Escaneado"]);
  });

  it("extracts native text boxes on 90, 180, and 270 degree rotated viewports and filters OCR overlap", () => {
    // Original page 600x800; item sits near top-left (x=60..180, y=740..752 in PDF user space)
    const item = {
      str: "Cabecera",
      transform: [12, 0, 0, 12, 60, 740],
      width: 120,
      height: 12,
    };

    // 90 deg CW: viewport 800x600, transform [0, 1, 1, 0, 0, 0]
    const vp90 = { width: 800, height: 600, transform: [0, 1, 1, 0, 0, 0], scale: 1 };
    const boxes90 = extractNativeTextBoxes([item], vp90);
    expect(boxes90).toHaveLength(1);
    expect(boxes90[0].left).toBeCloseTo(737 / 800, 2);
    expect(boxes90[0].top).toBeCloseTo(60 / 600, 2);
    expect(boxes90[0].width).toBeCloseTo(15 / 800, 2);
    expect(boxes90[0].height).toBeCloseTo(120 / 600, 2);

    const ocr90: TextSegment[] = [
      { text: "Cabecera", index: 0, box: { ...boxes90[0] } },
      { text: "Otro", index: 1, box: { left: 0.2, top: 0.5, width: 0.1, height: 0.05 } },
    ];
    expect(filterOverlappingOcrSegments(ocr90, boxes90).map((s) => s.text)).toEqual(["Otro"]);

    // 180 deg: viewport 600x800, transform [-1, 0, 0, 1, 600, 0]
    const vp180 = { width: 600, height: 800, transform: [-1, 0, 0, 1, 600, 0], scale: 1 };
    const boxes180 = extractNativeTextBoxes([item], vp180);
    expect(boxes180).toHaveLength(1);
    expect(boxes180[0].left).toBeCloseTo(420 / 600, 2);
    expect(boxes180[0].top).toBeCloseTo(737 / 800, 2);
    expect(boxes180[0].width).toBeCloseTo(120 / 600, 2);
    expect(boxes180[0].height).toBeCloseTo(15 / 800, 2);

    // 270 deg CW: viewport 800x600, transform [0, -1, -1, 0, 800, 600]
    const vp270 = { width: 800, height: 600, transform: [0, -1, -1, 0, 800, 600], scale: 1 };
    const boxes270 = extractNativeTextBoxes([item], vp270);
    expect(boxes270).toHaveLength(1);
    expect(boxes270[0].left).toBeCloseTo(48 / 800, 2);
    expect(boxes270[0].top).toBeCloseTo(420 / 600, 2);
    expect(boxes270[0].width).toBeCloseTo(15 / 800, 2);
    expect(boxes270[0].height).toBeCloseTo(120 / 600, 2);
  });

  it("rotates highlight boxes across 90, 180, 270 and round-trips after 4x90", () => {
    const box = { left: 0.1, top: 0.2, width: 0.3, height: 0.1 };
    const r90 = rotateHighlightBox(box, 90);
    expect(r90.left).toBeCloseTo(0.7, 5);
    expect(r90.top).toBeCloseTo(0.1, 5);
    expect(r90.width).toBeCloseTo(0.1, 5);
    expect(r90.height).toBeCloseTo(0.3, 5);

    const r180 = rotateHighlightBox(box, 180);
    expect(r180.left).toBeCloseTo(0.6, 5);
    expect(r180.top).toBeCloseTo(0.7, 5);
    expect(r180.width).toBeCloseTo(0.3, 5);
    expect(r180.height).toBeCloseTo(0.1, 5);

    const r270 = rotateHighlightBox(box, 270);
    expect(r270.left).toBeCloseTo(0.2, 5);
    expect(r270.top).toBeCloseTo(0.6, 5);
    expect(r270.width).toBeCloseTo(0.1, 5);
    expect(r270.height).toBeCloseTo(0.3, 5);

    const roundTrip = [90, 90, 90, 90].reduce((acc, deg) => rotateHighlightBox(acc, deg), box);
    expect(roundTrip.left).toBeCloseTo(box.left, 5);
    expect(roundTrip.top).toBeCloseTo(box.top, 5);
    expect(roundTrip.width).toBeCloseTo(box.width, 5);
    expect(roundTrip.height).toBeCloseTo(box.height, 5);
  });

  it("searches both native and OCR segments on a mixed page", () => {
    const nativeSegments: TextSegment[] = [{ text: "Contrato digital", index: 0 }];
    const ocrSegments: TextSegment[] = [
      {
        text: "Cláusula digital firmada",
        index: 0,
        box: { left: 0.2, top: 0.5, width: 0.4, height: 0.03 },
      },
    ];

    const matches = searchPageSegments(2, nativeSegments, ocrSegments, "digital");
    expect(matches).toHaveLength(2);
    expect(matches[0].pageNumber).toBe(2);
    expect(matches[0].itemIndexes).toEqual([0]);
    expect(matches[0].boxes).toEqual([]);
    expect(matches[1].pageNumber).toBe(2);
    expect(matches[1].boxes).toHaveLength(1);
  });

  it("matches search queries ignoring accents and decomposed diacritics", () => {
    expect(normalizeSearchText("INFORMACIÓN")).toBe("informacion");
    expect(normalizeSearchText("Pa\u0301gina")).toBe("pagina");

    const segments: TextSegment[] = [
      { text: "Página", index: 0 },
      { text: "con", index: 1 },
      { text: "número", index: 2 },
      { text: "y", index: 3 },
      { text: "INFORMACIÓN", index: 4 },
      { text: "en", index: 5 },
      { text: "Pa\u0301gina", index: 6 },
    ];

    const pageMatches = findMatches(1, segments, "pagina");
    expect(pageMatches).toHaveLength(2);
    expect(pageMatches[0].itemIndexes).toEqual([0]);
    expect(pageMatches[0].preview).toContain("Página");
    expect(pageMatches[1].itemIndexes).toEqual([6]);
    expect(pageMatches[1].preview).toContain("Pa\u0301gina");

    const numMatches = findMatches(1, segments, "numero");
    expect(numMatches).toHaveLength(1);
    expect(numMatches[0].itemIndexes).toEqual([2]);
    expect(numMatches[0].preview).toContain("número");

    const infoMatches = findMatches(1, segments, "informacion");
    expect(infoMatches).toHaveLength(1);
    expect(infoMatches[0].itemIndexes).toEqual([4]);
  });
});

describe("pdfReadingPosition", () => {
  function createMemoryStorage() {
    const map = new Map<string, string>();
    return {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
      raw: map,
    };
  }

  it("saves and restores reading position by sha256 and clamps to page count", () => {
    const storage = createMemoryStorage();
    expect(getSavedPage(storage, "abc", 10)).toBe(1);

    saveReadingPage(storage, "abc", 7, 1000);
    expect(getSavedPage(storage, "abc", 10)).toBe(7);
    expect(getSavedPage(storage, "abc", 4)).toBe(4);
  });

  it("ignores corrupted reading position storage", () => {
    const storage = createMemoryStorage();
    storage.raw.set(READING_POSITIONS_STORAGE_KEY, "{invalid-json");
    expect(loadReadingPositions(storage)).toEqual({});

    storage.raw.set(
      READING_POSITIONS_STORAGE_KEY,
      JSON.stringify({ bad: { page: 0, updatedAt: 10 }, good: { page: 3.9, updatedAt: 20 } }),
    );
    expect(loadReadingPositions(storage)).toEqual({
      good: { page: 3, updatedAt: 20 },
    });
  });

  it("trims saved positions to MAX_SAVED_POSITIONS keeping newest", () => {
    const storage = createMemoryStorage();
    for (let i = 1; i <= MAX_SAVED_POSITIONS + 5; i += 1) {
      saveReadingPage(storage, `hash-${i}`, i, i * 10);
    }
    const loaded = loadReadingPositions(storage);
    expect(Object.keys(loaded)).toHaveLength(MAX_SAVED_POSITIONS);
    expect(loaded["hash-1"]).toBeUndefined();
    expect(loaded["hash-5"]).toBeUndefined();
    expect(loaded[`hash-${MAX_SAVED_POSITIONS + 5}`]?.page).toBe(MAX_SAVED_POSITIONS + 5);
  });
});

describe("pickDroppedPdfPath", () => {
  it("picks the first PDF path case-insensitively", () => {
    expect(pickDroppedPdfPath([])).toBeNull();
    expect(pickDroppedPdfPath(["a.txt", "b.png"])).toBeNull();
    expect(pickDroppedPdfPath(["notas.txt", "C:\\docs\\MANUAL.PDF", "otro.pdf"])).toBe(
      "C:\\docs\\MANUAL.PDF",
    );
  });
});

describe("pdfOutline", () => {
  it("resolves numeric, ref, named, and broken destinations", async () => {
    const refObj = { num: 5, gen: 0 };
    const pdf = {
      numPages: 10,
      getDestination: async (name: string) =>
        name === "cap2" ? [refObj, { name: "XYZ" }] : null,
      getPageIndex: async (ref: unknown) => {
        if (ref === refObj) return 3;
        throw new Error("bad ref");
      },
      getOutline: async () => [
        {
          title: "Capítulo 1",
          dest: [0],
          items: [
            { title: "Sección 1.1", dest: "cap2", items: [] },
          ],
        },
        {
          title: "Sin destino",
          dest: null,
          items: [],
        },
      ],
    } as unknown as PDFDocumentProxy;

    expect(await resolveOutlineDestination(pdf, [2])).toBe(3);
    expect(await resolveOutlineDestination(pdf, [99])).toBeNull();
    expect(await resolveOutlineDestination(pdf, "cap2")).toBe(4);
    expect(await resolveOutlineDestination(pdf, "inexistente")).toBeNull();
    expect(await resolveOutlineDestination(pdf, [{ num: 99, gen: 0 }])).toBeNull();

    const outline = await loadPdfOutline(pdf);
    expect(outline).toEqual([
      {
        id: "0",
        title: "Capítulo 1",
        pageNumber: 1,
        items: [
          {
            id: "0-0",
            title: "Sección 1.1",
            pageNumber: 4,
            items: [],
          },
        ],
      },
      {
        id: "1",
        title: "Sin destino",
        pageNumber: null,
        items: [],
      },
    ]);

    expect(await loadPdfOutline({ numPages: 1 } as unknown as PDFDocumentProxy)).toEqual([]);
  });
});

describe("pdfTheme", () => {
  it("loads stored theme, falls back to system preference, and saves", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };

    expect(loadTheme(storage, false)).toBe("light");
    expect(loadTheme(storage, true)).toBe("dark");

    saveTheme(storage, "dark");
    expect(map.get(THEME_STORAGE_KEY)).toBe("dark");
    expect(loadTheme(storage, false)).toBe("dark");

    map.set(THEME_STORAGE_KEY, "invalid");
    expect(loadTheme(storage, true)).toBe("dark");
  });
});

describe("webPdfStore", () => {
  it("validates web PDF headers and generates deterministic recent ids", async () => {
    const valid = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
    const info = await inspectWebPdfBytes("apunte.pdf", valid);
    expect(info.fileName).toBe("apunte.pdf");
    expect(info.sizeBytes).toBe(valid.byteLength);
    expect(info.sha256).toMatch(/^[0-9a-f]{64}$/);

    const recentPath = makeWebRecentPath(info.sha256);
    expect(isWebRecentPath(recentPath)).toBe(true);
    expect(isWebRecentPath("C:\\docs\\a.pdf")).toBe(false);

    await expect(inspectWebPdfBytes("vacio.pdf", new Uint8Array([]))).rejects.toThrow(
      "El archivo PDF está vacío o dañado.",
    );
    await expect(inspectWebPdfBytes("corto.pdf", new Uint8Array([0x25, 0x50]))).rejects.toThrow(
      "El archivo PDF está vacío o dañado.",
    );
    await expect(
      inspectWebPdfBytes("texto.pdf", new TextEncoder().encode("hola mundo")),
    ).rejects.toThrow("El archivo seleccionado no es un PDF");
  });
});

describe("pdfErrors", () => {
  it("detects missing file errors across OS and custom backend messages", () => {
    expect(isMissingFileError(new Error("No such file or directory (os error 2)"))).toBe(true);
    expect(isMissingFileError("ENOENT: missing")).toBe(true);
    expect(isMissingFileError("El archivo PDF no existe o fue movido.")).toBe(true);
    expect(isMissingFileError("The system cannot find the path specified.")).toBe(true);
    expect(isMissingFileError(new Error("Formato corrupto"))).toBe(false);
  });

  it("formats missing file and password errors cleanly", () => {
    expect(
      formatOpenPdfError("El archivo PDF no existe o fue movido.", {
        path: "C:\\docs\\informe.pdf",
      }),
    ).toEqual({
      isMissingFile: true,
      isCorrupted: false,
      message: 'No se encontró el archivo "informe.pdf". Es posible que haya sido movido o eliminado.',
    });

    expect(
      formatOpenPdfError(Object.assign(new Error("Incorrect Password"), { name: "PasswordException" })),
    ).toEqual({
      isMissingFile: false,
      isCorrupted: false,
      message: "La contraseña del PDF es incorrecta.",
    });

    expect(formatOpenPdfError(new Error("Fallo inesperado"))).toEqual({
      isMissingFile: false,
      isCorrupted: false,
      message: "Fallo inesperado",
    });
  });

  it("detects and formats corrupted, empty, non-PDF, and zero-page errors", () => {
    expect(
      isCorruptedPdfError(Object.assign(new Error("Invalid PDF structure"), { name: "InvalidPDFException" })),
    ).toBe(true);
    expect(isCorruptedPdfError("El archivo PDF está vacío o dañado.")).toBe(true);
    expect(isCorruptedPdfError("El archivo seleccionado no es un PDF")).toBe(true);
    expect(isCorruptedPdfError("El archivo PDF no tiene páginas válidas.")).toBe(true);
    expect(isCorruptedPdfError("Permiso denegado")).toBe(false);

    expect(
      formatOpenPdfError(Object.assign(new Error("Invalid PDF structure"), { name: "InvalidPDFException" }), {
        path: "C:\\docs\\roto.pdf",
      }),
    ).toEqual({
      isMissingFile: false,
      isCorrupted: true,
      message: 'El archivo "roto.pdf" está dañado o no es un PDF válido.',
    });

    expect(
      formatOpenPdfError("El archivo PDF está vacío o dañado.", { fileName: "vacio.pdf" }),
    ).toEqual({
      isMissingFile: false,
      isCorrupted: true,
      message: 'El archivo "vacio.pdf" está dañado o no es un PDF válido.',
    });

    expect(
      formatOpenPdfError("El archivo PDF no tiene páginas válidas.", { fileName: "cero.pdf" }),
    ).toEqual({
      isMissingFile: false,
      isCorrupted: true,
      message: 'El archivo "cero.pdf" está dañado o no es un PDF válido.',
    });
  });

  it("loads and upserts recent PDFs with max limit and deduplication", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
    };

    store.set(RECENT_PDFS_STORAGE_KEY, "not-json");
    const broken = loadRecentPdfs(storage);
    expect(broken.recents).toEqual([]);
    expect(broken.error).toContain("No se pudieron cargar los documentos recientes");

    store.set(
      RECENT_PDFS_STORAGE_KEY,
      JSON.stringify([
        { fileName: "a.pdf", path: "/a.pdf", lastOpened: 1 },
        { invalid: true },
      ]),
    );
    const valid = loadRecentPdfs(storage);
    expect(valid.error).toBeNull();
    expect(valid.recents).toEqual([{ fileName: "a.pdf", path: "/a.pdf", lastOpened: 1 }]);

    const existing = Array.from({ length: MAX_RECENT_PDFS }, (_, index) => ({
      fileName: `doc-${index}.pdf`,
      path: `/doc-${index}.pdf`,
      lastOpened: index,
    }));
    const updated = upsertRecentPdf(existing, {
      fileName: "doc-5.pdf",
      path: "/doc-5.pdf",
      lastOpened: 99,
    });
    expect(updated).toHaveLength(MAX_RECENT_PDFS);
    expect(updated[0]).toEqual({ fileName: "doc-5.pdf", path: "/doc-5.pdf", lastOpened: 99 });
    expect(updated.filter((item) => item.path === "/doc-5.pdf")).toHaveLength(1);
  });
});

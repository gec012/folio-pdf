import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { OPS, PasswordResponses } from "pdfjs-dist";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { RECENT_PDFS_STORAGE_KEY } from "../lib/pdfErrors";

const mockInvoke = vi.fn();
const mockIsTauri = vi.fn(() => true);
const mockGetInitialPdfPath = vi.fn();
const mockOpen = vi.fn();
const mockOpenPath = vi.fn();
const mockGetDocument = vi.fn();
const mockCreateWorker = vi.fn();
const mockWorkerRecognize = vi.fn();
const mockWorkerTerminate = vi.fn();
const mockDragDropUnlisten = vi.fn();
const webRecentMemory = new Map<string, { id: string; fileName: string; bytes: Uint8Array }>();
let dragDropHandler:
  | ((event: { payload: { type: string; paths?: string[] } }) => void)
  | null = null;

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, ...args: unknown[]) => {
    if (cmd === "get_initial_pdf_path") {
      return mockGetInitialPdfPath(...args);
    }
    return mockInvoke(cmd, ...args);
  },
  isTauri: () => mockIsTauri(),
}));

vi.mock("../lib/webPdfStore", async () => {
  const actual = await vi.importActual<typeof import("../lib/webPdfStore")>("../lib/webPdfStore");
  return {
    ...actual,
    saveWebRecentPdf: vi.fn(async (entry: { id: string; fileName: string; bytes: Uint8Array }) => {
      webRecentMemory.set(entry.id, {
        id: entry.id,
        fileName: entry.fileName,
        bytes: entry.bytes,
      });
    }),
    loadWebRecentPdf: vi.fn(async (id: string) => webRecentMemory.get(id) ?? null),
    deleteWebRecentPdf: vi.fn(async (id: string) => {
      webRecentMemory.delete(id);
    }),
  };
});

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (
      handler: (event: { payload: { type: string; paths?: string[] } }) => void,
    ) => {
      dragDropHandler = handler;
      return mockDragDropUnlisten;
    },
  }),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (...args: unknown[]) => mockOpen(...args),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openPath: (...args: unknown[]) => mockOpenPath(...args),
}));

vi.mock("tesseract.js", () => ({
  createWorker: (...args: unknown[]) => mockCreateWorker(...args),
}));

vi.mock("pdfjs-dist", async () => {
  const actual = await vi.importActual<typeof import("pdfjs-dist")>("pdfjs-dist");

  class MockTextLayer {
    textDivs: HTMLElement[] = [];
    private container: HTMLElement;
    private items: Array<{ str?: string }>;

    constructor(options: {
      textContentSource: { items: Array<{ str?: string }> };
      container: HTMLElement;
    }) {
      this.container = options.container;
      this.items = options.textContentSource?.items ?? [];
    }

    async render() {
      this.textDivs = this.items
        .filter((item) => typeof item.str === "string")
        .map((item) => {
          const span = document.createElement("span");
          span.textContent = item.str ?? "";
          this.container.appendChild(span);
          return span;
        });
    }

    cancel() {}
  }

  return {
    ...actual,
    getDocument: (...args: unknown[]) => mockGetDocument(...args),
    TextLayer: MockTextLayer,
  };
});

type MockPageConfig = {
  width?: number;
  height?: number;
  rotate?: number;
  renderError?: Error;
  items?: Array<{
    str: string;
    transform?: number[];
    width?: number;
    height?: number;
  }>;
  operatorList?: { fnArray: number[]; argsArray: unknown[] };
};

function createMockPdf(
  pages: MockPageConfig[],
  options?: { outline?: Array<{ title: string; dest: unknown; items?: unknown[] }> },
) {
  const getViewportCalls: Array<{ pageNumber: number; scale: number; rotation?: number }> = [];
  const getPage = vi.fn(async (pageNumber: number) => {
    const config = pages[pageNumber - 1] ?? {};
    const width = config.width ?? 600;
    const height = config.height ?? 800;
    const pageRotate = config.rotate ?? 0;
    return {
      pageNumber,
      rotate: pageRotate,
      userUnit: 1,
      getViewport: ({ scale, rotation }: { scale: number; rotation?: number }) => {
        getViewportCalls.push({ pageNumber, scale, rotation });
        const applied = (((rotation ?? pageRotate) % 360) + 360) % 360;
        const swapped = applied === 90 || applied === 270;
        const vpWidth = (swapped ? height : width) * scale;
        const vpHeight = (swapped ? width : height) * scale;
        return {
          width: vpWidth,
          height: vpHeight,
          scale,
          rotation: applied,
          transform: [scale, 0, 0, -scale, 0, vpHeight],
        };
      },
      render: () => ({
        promise: config.renderError ? Promise.reject(config.renderError) : Promise.resolve(),
        cancel: vi.fn(),
      }),
      getTextContent: async () => ({
        items: config.items ?? [],
      }),
      getOperatorList: async () =>
        config.operatorList ?? { fnArray: [], argsArray: [] },
    };
  });

  return {
    numPages: pages.length,
    getPage,
    getViewportCalls,
    getOutline: async () => options?.outline ?? [],
    destroy: vi.fn(async () => {}),
  };
}

class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  callback: IntersectionObserverCallback;
  options?: IntersectionObserverInit;
  elements = new Set<Element>();

  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.callback = callback;
    this.options = options;
    MockIntersectionObserver.instances.push(this);
  }

  observe(element: Element) {
    this.elements.add(element);
  }

  unobserve(element: Element) {
    this.elements.delete(element);
  }

  disconnect() {
    this.elements.clear();
  }

  takeRecords() {
    return [];
  }

  trigger(entries: Array<{ target: Element; isIntersecting: boolean; intersectionRatio: number }>) {
    this.callback(
      entries as unknown as IntersectionObserverEntry[],
      this as unknown as IntersectionObserver,
    );
  }
}

describe("App integration tests", () => {
  const scrollIntoViewMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mockInvoke.mockReset();
    mockIsTauri.mockReturnValue(true);
    webRecentMemory.clear();
    mockGetInitialPdfPath.mockReset();
    mockGetInitialPdfPath.mockResolvedValue(null);
    mockOpen.mockReset();
    mockOpenPath.mockReset();
    mockGetDocument.mockReset();
    mockCreateWorker.mockReset();
    mockWorkerRecognize.mockReset();
    mockWorkerTerminate.mockReset();
    mockDragDropUnlisten.mockReset();
    dragDropHandler = null;
    localStorage.clear();
    delete document.documentElement.dataset.theme;
    MockIntersectionObserver.instances = [];
    Element.prototype.scrollIntoView = scrollIntoViewMock;
    globalThis.IntersectionObserver =
      MockIntersectionObserver as unknown as typeof IntersectionObserver;

    mockWorkerTerminate.mockResolvedValue(undefined);
    mockCreateWorker.mockResolvedValue({
      recognize: mockWorkerRecognize,
      terminate: mockWorkerTerminate,
    });
  });

  it("opens a recent document using binary ArrayBuffer payload and updates recents order", async () => {
    const user = userEvent.setup();
    localStorage.setItem(
      RECENT_PDFS_STORAGE_KEY,
      JSON.stringify([
        { fileName: "viejo.pdf", path: "/docs/viejo.pdf", lastOpened: 1700000000000 },
        { fileName: "manual.pdf", path: "/docs/manual.pdf", lastOpened: 1690000000000 },
      ]),
    );

    const pdf = createMockPdf([{ items: [{ str: "Bienvenido" }] }]);
    mockInvoke.mockImplementation(async (cmd: string, args: { path: string }) => {
      if (cmd === "inspect_pdf") {
        return { fileName: "manual.pdf", sizeBytes: 123, sha256: "abc" };
      }
      if (cmd === "read_pdf") {
        expect(args.path).toBe("/docs/manual.pdf");
        return new Uint8Array([37, 80, 68, 70, 45]).buffer;
      }
      throw new Error(`Unexpected command: ${cmd}`);
    });
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(pdf),
      destroy: vi.fn(async () => {}),
      onPassword: null,
    });

    render(<App />);

    expect(screen.getByText("Documentos recientes")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^manual\.pdf/i }));

    await waitFor(() => {
      expect(screen.getByText("manual.pdf")).toBeInTheDocument();
    });
    expect(screen.getByText("/ 1")).toBeInTheDocument();

    const stored = JSON.parse(localStorage.getItem(RECENT_PDFS_STORAGE_KEY) ?? "[]") as Array<{
      fileName: string;
    }>;
    expect(stored[0].fileName).toBe("manual.pdf");
    expect(stored[1].fileName).toBe("viejo.pdf");
  });

  it("removes a recent document from UI and localStorage", async () => {
    const user = userEvent.setup();
    localStorage.setItem(
      RECENT_PDFS_STORAGE_KEY,
      JSON.stringify([
        { fileName: "borrar.pdf", path: "/docs/borrar.pdf", lastOpened: 1700000000000 },
      ]),
    );

    render(<App />);
    await user.click(
      screen.getByRole("button", { name: "Quitar borrar.pdf de los documentos recientes" }),
    );

    expect(screen.queryByText("borrar.pdf")).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(RECENT_PDFS_STORAGE_KEY) ?? "[]")).toEqual([]);
  });

  it("handles moved/deleted recent files while keeping recents visible and allowing removal", async () => {
    const user = userEvent.setup();
    localStorage.setItem(
      RECENT_PDFS_STORAGE_KEY,
      JSON.stringify([
        { fileName: "perdido.pdf", path: "/docs/perdido.pdf", lastOpened: 1700000000000 },
        { fileName: "sano.pdf", path: "/docs/sano.pdf", lastOpened: 1690000000000 },
      ]),
    );

    mockInvoke.mockRejectedValueOnce("El archivo PDF no existe o fue movido.");

    render(<App />);
    await user.click(screen.getByRole("button", { name: /^perdido\.pdf/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      'No se encontró el archivo "perdido.pdf". Es posible que haya sido movido o eliminado.',
    );
    expect(screen.getByText("Documentos recientes")).toBeInTheDocument();
    expect(screen.getByText("sano.pdf")).toBeInTheDocument();

    const removeInlineButton = alert.querySelector("button");
    expect(removeInlineButton).toHaveTextContent("Quitar de recientes");
    await user.click(removeInlineButton!);

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("perdido.pdf")).not.toBeInTheDocument();
    const stored = JSON.parse(localStorage.getItem(RECENT_PDFS_STORAGE_KEY) ?? "[]") as Array<{
      path: string;
    }>;
    expect(stored.map((item) => item.path)).toEqual(["/docs/sano.pdf"]);
  });

  it("supports navigation via buttons, page input, keyboard shortcuts, and thumbnails", async () => {
    const user = userEvent.setup();
    const pdf = createMockPdf(
      Array.from({ length: 10 }, (_, idx) => ({ items: [{ str: `Página ${idx + 1}` }] })),
    );
    mockOpen.mockResolvedValue("/docs/nav.pdf");
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "inspect_pdf") {
        return { fileName: "nav.pdf", sizeBytes: 100, sha256: "nav" };
      }
      return new Uint8Array([37, 80, 68, 70, 45]).buffer;
    });
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(pdf),
      destroy: vi.fn(async () => {}),
      onPassword: null,
    });

    render(<App />);
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    await screen.findByText("/ 10");

    const prevButton = screen.getByRole("button", { name: "Página anterior" });
    const nextButton = screen.getByRole("button", { name: "Página siguiente" });
    const pageInput = screen.getByLabelText("Ir a la página") as HTMLInputElement;

    expect(prevButton).toBeDisabled();
    expect(pageInput.value).toBe("1");

    await user.click(nextButton);
    expect(pageInput.value).toBe("2");
    expect(prevButton).toBeEnabled();

    await user.click(prevButton);
    expect(pageInput.value).toBe("1");

    // Enter jump & clamp
    fireEvent.change(pageInput, { target: { value: "99" } });
    fireEvent.keyDown(pageInput, { key: "Enter" });
    expect(pageInput.value).toBe("10");
    expect(nextButton).toBeDisabled();

    // Invalid/empty revert on blur
    fireEvent.change(pageInput, { target: { value: "" } });
    fireEvent.blur(pageInput);
    expect(pageInput.value).toBe("10");

    // Keyboard shortcuts
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(pageInput.value).toBe("9");
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(pageInput.value).toBe("10");
    fireEvent.keyDown(window, { key: "PageUp" });
    expect(pageInput.value).toBe("9");
    fireEvent.keyDown(window, { key: "PageDown" });
    expect(pageInput.value).toBe("10");

    fireEvent.keyDown(window, { key: "+", ctrlKey: true });
    expect(screen.getByText("125%")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "-", ctrlKey: true });
    expect(screen.getByText("100%")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    expect(screen.getByPlaceholderText("Buscar en el PDF")).toHaveFocus();

    // Thumbnails navigation
    await user.click(screen.getByRole("button", { name: "Miniaturas" }));
    await user.click(screen.getByRole("button", { name: "Ir a la página 4" }));
    expect(pageInput.value).toBe("4");
  });

  it("supports multi-page search, match cycling, no results, and clear", async () => {
    const user = userEvent.setup();
    const pdf = createMockPdf([
      { items: [{ str: "Inicio del informe" }] },
      { items: [{ str: "Datos clave de ventas" }] },
      { items: [{ str: "Resumen clave final" }] },
    ]);
    mockOpen.mockResolvedValue("/docs/search.pdf");
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "inspect_pdf") {
        return { fileName: "search.pdf", sizeBytes: 100, sha256: "search" };
      }
      return new Uint8Array([37, 80, 68, 70, 45]).buffer;
    });
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(pdf),
      destroy: vi.fn(async () => {}),
      onPassword: null,
    });

    render(<App />);
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    await screen.findByText("/ 3");

    const searchInput = screen.getByPlaceholderText("Buscar en el PDF");
    await user.type(searchInput, "clave");
    await user.click(screen.getByRole("button", { name: "Buscar en el PDF" }));

    expect(await screen.findByText("1/2")).toBeInTheDocument();
    expect(screen.getByText(/Página 2:.*Datos clave de ventas/)).toBeInTheDocument();
    expect((screen.getByLabelText("Ir a la página") as HTMLInputElement).value).toBe("2");

    await user.click(screen.getByRole("button", { name: "Coincidencia siguiente" }));
    expect(screen.getByText("2/2")).toBeInTheDocument();
    expect((screen.getByLabelText("Ir a la página") as HTMLInputElement).value).toBe("3");

    await user.click(screen.getByRole("button", { name: "Coincidencia siguiente" }));
    expect(screen.getByText("1/2")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Coincidencia anterior" }));
    expect(screen.getByText("2/2")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Borrar búsqueda" }));
    expect(screen.queryByText("2/2")).not.toBeInTheDocument();
    expect((searchInput as HTMLInputElement).value).toBe("");

    await user.type(searchInput, "inexistente");
    await user.click(screen.getByRole("button", { name: "Buscar en el PDF" }));
    expect(await screen.findByText("Sin resultados")).toBeInTheDocument();
  });

  it("virtualizes rendering for very large PDFs (250 pages)", async () => {
    const user = userEvent.setup();
    const pdf = createMockPdf(
      Array.from({ length: 250 }, (_, idx) => ({ items: [{ str: `Contenido ${idx + 1}` }] })),
    );
    mockOpen.mockResolvedValue("/docs/large.pdf");
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "inspect_pdf") {
        return { fileName: "large.pdf", sizeBytes: 500000, sha256: "large" };
      }
      return new Uint8Array([37, 80, 68, 70, 45]).buffer;
    });
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(pdf),
      destroy: vi.fn(async () => {}),
      onPassword: null,
    });

    const { container } = render(<App />);
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    await screen.findByText("/ 250");

    const renderedInitial = container.querySelectorAll('.pdf-page[data-rendered="true"]');
    expect(renderedInitial).toHaveLength(3);
    expect(container.querySelector('.pdf-page[data-page-number="1"]')).toHaveAttribute(
      "data-rendered",
      "true",
    );
    expect(container.querySelector('.pdf-page[data-page-number="200"]')).toHaveAttribute(
      "data-rendered",
      "false",
    );
    expect(pdf.getPage.mock.calls.map(([p]) => p)).not.toContain(200);

    // Jump to page 150 -> instant scroll and unload page 1
    scrollIntoViewMock.mockClear();
    const pageInput = screen.getByLabelText("Ir a la página");
    fireEvent.change(pageInput, { target: { value: "150" } });
    fireEvent.keyDown(pageInput, { key: "Enter" });

    await waitFor(() => {
      expect(container.querySelector('.pdf-page[data-page-number="150"]')).toHaveAttribute(
        "data-rendered",
        "true",
      );
    });
    expect(scrollIntoViewMock).toHaveBeenCalledWith({ behavior: "auto", block: "start" });
    expect(container.querySelector('.pdf-page[data-page-number="1"]')).toHaveAttribute(
      "data-rendered",
      "false",
    );
    expect(container.querySelector('.pdf-page[data-page-number="1"] canvas')).toBeNull();
    expect(container.querySelectorAll('.pdf-page[data-rendered="true"]')).toHaveLength(5);

    // IntersectionObserver renders pages near page 40
    const renderObserver = MockIntersectionObserver.instances.find(
      (instance) => instance.options?.rootMargin === "800px 0px",
    );
    expect(renderObserver).toBeDefined();
    const page40Anchor = container.querySelector('.pdf-page-anchor[data-page-number="40"]')!;
    act(() => {
      renderObserver!.trigger([
        { target: page40Anchor, isIntersecting: true, intersectionRatio: 0.5 },
      ]);
    });

    await waitFor(() => {
      expect(container.querySelector('.pdf-page[data-page-number="40"]')).toHaveAttribute(
        "data-rendered",
        "true",
      );
    });
  });

  it("recognizes scanned and mixed pages via OCR and searches both layers without duplicating native hits", async () => {
    const user = userEvent.setup();
    const pdf = createMockPdf([
      // Page 1: pure native text
      {
        items: [
          {
            str: "Este documento tiene texto nativo completo suficiente para no requerir reconocimiento óptico adicional alguno.",
            transform: [12, 0, 0, 12, 60, 700],
            width: 400,
            height: 12,
          },
        ],
      },
      // Page 2: mixed page (native header + large scanned image)
      {
        items: [
          {
            str: "Encabezado nativo",
            transform: [12, 0, 0, 12, 60, 740],
            width: 150,
            height: 12,
          },
        ],
        operatorList: {
          fnArray: [OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore],
          argsArray: [[], [550, 0, 0, 650, 25, 40], ["scan2"], []],
        },
      },
      // Page 3: pure scanned page (no native text)
      { items: [] },
    ]);

    mockWorkerRecognize
      .mockResolvedValueOnce({
        data: {
          blocks: [
            {
              paragraphs: [
                {
                  lines: [
                    {
                      words: [
                        // Overlaps "Encabezado nativo" at top (page size 600x800 at scale 2 => 1200x1600)
                        { text: "Encabezado", bbox: { x0: 125, y0: 98, x1: 260, y1: 122 } },
                        // Scanned body word
                        { text: "firmado", bbox: { x0: 240, y0: 780, x1: 420, y1: 820 } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        data: {
          blocks: [
            {
              paragraphs: [
                {
                  lines: [
                    {
                      words: [
                        { text: "anexo", bbox: { x0: 180, y0: 500, x1: 300, y1: 540 } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });

    mockOpen.mockResolvedValue("/docs/mixed.pdf");
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "inspect_pdf") {
        return { fileName: "mixed.pdf", sizeBytes: 1000, sha256: "mixed" };
      }
      return new Uint8Array([37, 80, 68, 70, 45]).buffer;
    });
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(pdf),
      destroy: vi.fn(async () => {}),
      onPassword: null,
    });

    const { container } = render(<App />);
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    await screen.findByText("/ 3");

    await user.click(screen.getByRole("button", { name: "Reconocer páginas" }));
    expect(await screen.findByText("Reconocimiento finalizado: 2 páginas.")).toBeInTheDocument();
    expect(mockWorkerRecognize).toHaveBeenCalledTimes(2);

    // Search OCR word on mixed page 2
    const searchInput = screen.getByPlaceholderText("Buscar en el PDF");
    await user.type(searchInput, "firmado");
    await user.click(screen.getByRole("button", { name: "Buscar en el PDF" }));
    expect(await screen.findByText("1/1")).toBeInTheDocument();
    expect(screen.getByText(/Página 2:.*firmado/)).toBeInTheDocument();
    expect(
      container.querySelector('.pdf-page[data-page-number="2"] .ocr-match-highlight'),
    ).not.toBeNull();

    // Search native header word on mixed page 2 -> should NOT duplicate overlapping OCR word
    await user.click(screen.getByRole("button", { name: "Borrar búsqueda" }));
    await user.type(searchInput, "Encabezado");
    await user.click(screen.getByRole("button", { name: "Buscar en el PDF" }));
    expect(await screen.findByText("1/1")).toBeInTheDocument();
    expect(screen.getByText(/Página 2:.*Encabezado nativo/)).toBeInTheDocument();
  });

  it("handles incorrect password retries and preserves open PDF when cancelled", async () => {
    const user = userEvent.setup();
    const initialPdf = createMockPdf([{ items: [{ str: "Documento abierto" }] }]);
    const protectedPdf = createMockPdf([{ items: [{ str: "Secreto" }] }]);

    let callCount = 0;
    const initialDestroy = vi.fn(async () => {});
    const protectedDestroy = vi.fn(async () => {});

    mockOpen
      .mockResolvedValueOnce("/docs/open.pdf")
      .mockResolvedValueOnce("/docs/secret.pdf")
      .mockResolvedValueOnce("/docs/secret2.pdf");

    mockInvoke.mockImplementation(async (cmd: string, args: { path: string }) => {
      if (cmd === "inspect_pdf") {
        const name = args.path.split("/").pop()!;
        return { fileName: name, sizeBytes: 100, sha256: name };
      }
      return new Uint8Array([37, 80, 68, 70, 45]).buffer;
    });

    mockGetDocument.mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return {
          promise: Promise.resolve(initialPdf),
          destroy: initialDestroy,
          onPassword: null,
        };
      }

      let resolvePromise!: (value: typeof protectedPdf) => void;
      const promise = new Promise<typeof protectedPdf>((resolve) => {
        resolvePromise = resolve;
      });
      const task = {
        promise,
        destroy: protectedDestroy,
        onPassword: null as null | ((update: (pw: string) => void, reason: number) => void),
      };

      queueMicrotask(() => {
        task.onPassword?.((password: string) => {
          if (password === "correcta") {
            resolvePromise(protectedPdf);
          } else {
            task.onPassword?.((retryPassword: string) => {
              if (retryPassword === "correcta") {
                resolvePromise(protectedPdf);
              }
            }, PasswordResponses.INCORRECT_PASSWORD);
          }
        }, PasswordResponses.NEED_PASSWORD);
      });

      return task;
    });

    render(<App />);

    // Open initial PDF
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    await screen.findByText("open.pdf");

    // Attempt protected PDF and cancel with Escape -> initial PDF stays open
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    expect(protectedDestroy).toHaveBeenCalledTimes(1);
    expect(initialDestroy).not.toHaveBeenCalled();
    expect(screen.getByText("open.pdf")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Open protected PDF again, try wrong password, then correct password
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    const retryDialog = await screen.findByRole("dialog");
    const pwInput = within(retryDialog).getByLabelText("Contraseña del PDF");
    await user.type(pwInput, "mala");
    await user.click(within(retryDialog).getByRole("button", { name: "Abrir PDF" }));

    expect(
      await within(retryDialog).findByText("La contraseña es incorrecta. Inténtalo de nuevo."),
    ).toBeInTheDocument();

    const retryInput = within(retryDialog).getByLabelText("Contraseña del PDF");
    await user.type(retryInput, "correcta");
    await user.click(within(retryDialog).getByRole("button", { name: "Abrir PDF" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    expect(await screen.findByText("secret2.pdf")).toBeInTheDocument();
  });

  it("handles corrupted PDFs safely while preserving an already open PDF", async () => {
    const user = userEvent.setup();
    const initialPdf = createMockPdf([{ items: [{ str: "Válido" }] }]);
    const initialDestroy = vi.fn(async () => {});
    const invalidError = Object.assign(new Error("Invalid PDF structure"), {
      name: "InvalidPDFException",
    });

    mockOpen
      .mockResolvedValueOnce("/docs/valido.pdf")
      .mockResolvedValueOnce("/docs/corrupto.pdf")
      .mockResolvedValueOnce("/docs/cero.pdf");

    mockInvoke.mockImplementation(async (cmd: string, args: { path: string }) => {
      if (cmd === "inspect_pdf") {
        const name = args.path.split("/").pop()!;
        return { fileName: name, sizeBytes: 100, sha256: name };
      }
      return new Uint8Array([37, 80, 68, 70, 45]).buffer;
    });

    let call = 0;
    mockGetDocument.mockImplementation(() => {
      call += 1;
      if (call === 1) {
        return {
          promise: Promise.resolve(initialPdf),
          destroy: initialDestroy,
          onPassword: null,
        };
      }
      if (call === 2) {
        return {
          promise: Promise.reject(invalidError),
          destroy: vi.fn(async () => {}),
          onPassword: null,
        };
      }
      return {
        promise: Promise.resolve(createMockPdf([])),
        destroy: vi.fn(async () => {}),
        onPassword: null,
      };
    });

    render(<App />);
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    await screen.findByText("valido.pdf");

    // Corrupted PDF preserves the already-open PDF
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      'El archivo "corrupto.pdf" está dañado o no es un PDF válido.',
    );
    expect(screen.getByText("valido.pdf")).toBeInTheDocument();
    expect(initialDestroy).not.toHaveBeenCalled();

    // 0-page PDF rejects cleanly
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      'El archivo "cero.pdf" está dañado o no es un PDF válido.',
    );
    expect(screen.getByText("valido.pdf")).toBeInTheDocument();
    expect(initialDestroy).not.toHaveBeenCalled();
  });

  it("shows localized per-page error when a single page fails to render", async () => {
    const user = userEvent.setup();
    const pdf = createMockPdf([
      { items: [{ str: "Página sana" }] },
      { items: [{ str: "Rota" }], renderError: new Error("Corrupt stream") },
    ]);

    mockOpen.mockResolvedValue("/docs/partial.pdf");
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "inspect_pdf") {
        return { fileName: "partial.pdf", sizeBytes: 100, sha256: "partial" };
      }
      return new Uint8Array([37, 80, 68, 70, 45]).buffer;
    });
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(pdf),
      destroy: vi.fn(async () => {}),
      onPassword: null,
    });

    const { container } = render(<App />);
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));

    expect(
      await screen.findByText("No se pudo renderizar la página 2."),
    ).toBeInTheDocument();
    expect(container.querySelector('.pdf-page[data-page-number="1"] canvas')).not.toBeNull();
    expect(container.querySelector('.pdf-page[data-page-number="2"] .pdf-page-error')).not.toBeNull();
  });

  it("supports intrinsic rotation, 90-degree user rotation, dimension swapping, and OCR box rotation", async () => {
    const user = userEvent.setup();
    const pdf = createMockPdf([
      {
        width: 600,
        height: 800,
        rotate: 90,
        items: [],
      },
    ]);

    mockWorkerRecognize.mockResolvedValueOnce({
      data: {
        blocks: [
          {
            paragraphs: [
              {
                lines: [
                  {
                    words: [
                      // At scale 2 and effective rotation 90 -> canvas 1600x1200
                      // left=0.1, top=0.2, width=0.2, height=0.1
                      { text: "rotado", bbox: { x0: 160, y0: 240, x1: 480, y1: 360 } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    });

    mockOpen.mockResolvedValue("/docs/rotated.pdf");
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "inspect_pdf") {
        return { fileName: "rotated.pdf", sizeBytes: 100, sha256: "rotated" };
      }
      return new Uint8Array([37, 80, 68, 70, 45]).buffer;
    });
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(pdf),
      destroy: vi.fn(async () => {}),
      onPassword: null,
    });

    const { container } = render(<App />);
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    await screen.findByText("/ 1");

    const pageContent = () =>
      container.querySelector('.pdf-page[data-page-number="1"] .pdf-page-content') as HTMLElement;

    await waitFor(() => {
      expect(pdf.getViewportCalls.some((call) => call.rotation === 90)).toBe(true);
    });
    // Intrinsically 90°-rotated 600x800 page displays as 800x600 at user rotation 0
    expect(pageContent().style.width).toBe("800px");
    expect(pageContent().style.height).toBe("600px");

    // Recognize page at user rotation 0 (effective rotation 90) and search "rotado"
    await user.click(screen.getByRole("button", { name: "Reconocer páginas" }));
    expect(await screen.findByText("Reconocimiento finalizado: 1 página.")).toBeInTheDocument();

    const searchInput = screen.getByPlaceholderText("Buscar en el PDF");
    await user.type(searchInput, "rotado");
    await user.click(screen.getByRole("button", { name: "Buscar en el PDF" }));
    expect(await screen.findByText("1/1")).toBeInTheDocument();

    const highlightBefore = container.querySelector(".ocr-match-highlight") as HTMLElement;
    expect(parseFloat(highlightBefore.style.left)).toBeCloseTo(10, 1);
    expect(parseFloat(highlightBefore.style.top)).toBeCloseTo(20, 1);

    // Rotate 90 degrees clockwise -> user rotation 90, effective rotation 180 (600x800)
    await user.click(screen.getByRole("button", { name: "Rotar páginas 90 grados" }));
    expect(screen.getByText("Rotar (90°)")).toBeInTheDocument();
    expect(pageContent().style.width).toBe("600px");
    expect(pageContent().style.height).toBe("800px");
    await waitFor(() => {
      expect(pdf.getViewportCalls.some((call) => call.rotation === 180)).toBe(true);
    });

    const highlightAfter = container.querySelector(".ocr-match-highlight") as HTMLElement;
    // Rotating (left=0.1, top=0.2, width=0.2, height=0.1) by +90 deg => (left=0.7, top=0.1, width=0.1, height=0.2)
    expect(parseFloat(highlightAfter.style.left)).toBeCloseTo(70, 1);
    expect(parseFloat(highlightAfter.style.top)).toBeCloseTo(10, 1);
    expect(parseFloat(highlightAfter.style.width)).toBeCloseTo(10, 1);
    expect(parseFloat(highlightAfter.style.height)).toBeCloseTo(20, 1);
  });

  it("matches search queries without accents across accented text", async () => {
    const user = userEvent.setup();
    const pdf = createMockPdf([
      { items: [{ str: "Primera Página del documento" }] },
      { items: [{ str: "Segunda página con información" }] },
    ]);
    mockOpen.mockResolvedValue("/docs/accents.pdf");
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "inspect_pdf") {
        return { fileName: "accents.pdf", sizeBytes: 100, sha256: "accents" };
      }
      return new Uint8Array([37, 80, 68, 70, 45]).buffer;
    });
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(pdf),
      destroy: vi.fn(async () => {}),
      onPassword: null,
    });

    render(<App />);
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    await screen.findByText("/ 2");

    const searchInput = screen.getByPlaceholderText("Buscar en el PDF");
    await user.type(searchInput, "pagina");
    await user.click(screen.getByRole("button", { name: "Buscar en el PDF" }));

    expect(await screen.findByText("1/2")).toBeInTheDocument();
    expect(screen.getByText(/Página 1:.*Primera Página del documento/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Coincidencia siguiente" }));
    expect(screen.getByText("2/2")).toBeInTheDocument();
    expect(screen.getByText(/Página 2:.*Segunda página/)).toBeInTheDocument();
  });

  it("remembers and restores the last read page per document", async () => {
    const user = userEvent.setup();
    const pdf = createMockPdf(
      Array.from({ length: 6 }, (_, idx) => ({ items: [{ str: `Pág ${idx + 1}` }] })),
    );
    mockOpen.mockResolvedValue("/docs/resume.pdf");
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "inspect_pdf") {
        return { fileName: "resume.pdf", sizeBytes: 100, sha256: "sha-resume-1" };
      }
      return new Uint8Array([37, 80, 68, 70, 45]).buffer;
    });
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(pdf),
      destroy: vi.fn(async () => {}),
      onPassword: null,
    });

    const first = render(<App />);
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    await screen.findByText("/ 6");

    const pageInput = screen.getByLabelText("Ir a la página") as HTMLInputElement;
    fireEvent.change(pageInput, { target: { value: "4" } });
    fireEvent.keyDown(pageInput, { key: "Enter" });
    expect(pageInput.value).toBe("4");

    first.unmount();

    scrollIntoViewMock.mockClear();
    render(<App />);
    await user.click(screen.getByRole("button", { name: /^resume\.pdf/i }));
    await screen.findByText("/ 6");

    expect((screen.getByLabelText("Ir a la página") as HTMLInputElement).value).toBe("4");
    expect(scrollIntoViewMock).toHaveBeenCalledWith({ behavior: "auto", block: "start" });
  });

  it("cancels in-progress OCR, terminates the worker, and keeps already recognized pages", async () => {
    const user = userEvent.setup();
    const pdf = createMockPdf([
      { items: [] },
      { items: [] },
    ]);

    let secondCallStarted!: () => void;
    const secondCallPromise = new Promise<void>((resolve) => {
      secondCallStarted = resolve;
    });

    mockWorkerRecognize
      .mockResolvedValueOnce({
        data: {
          blocks: [
            {
              paragraphs: [
                {
                  lines: [
                    {
                      words: [
                        { text: "hallazgo", bbox: { x0: 100, y0: 100, x1: 250, y1: 140 } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      })
      .mockImplementationOnce(
        () =>
          new Promise(() => {
            secondCallStarted();
          }),
      );

    mockOpen.mockResolvedValue("/docs/cancel-ocr.pdf");
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "inspect_pdf") {
        return { fileName: "cancel-ocr.pdf", sizeBytes: 100, sha256: "cancel-ocr" };
      }
      return new Uint8Array([37, 80, 68, 70, 45]).buffer;
    });
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(pdf),
      destroy: vi.fn(async () => {}),
      onPassword: null,
    });

    render(<App />);
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    await screen.findByText("/ 2");

    await user.click(screen.getByRole("button", { name: "Reconocer páginas" }));
    await secondCallPromise;

    const cancelButton = await screen.findByRole("button", { name: "Cancelar reconocimiento OCR" });
    await user.click(cancelButton);

    expect(mockWorkerTerminate).toHaveBeenCalledTimes(1);
    expect(
      await screen.findByText("Reconocimiento cancelado (1 página reconocida)."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Page 1 recognized text remains searchable
    const searchInput = screen.getByPlaceholderText("Buscar en el PDF");
    await user.type(searchInput, "hallazgo");
    await user.click(screen.getByRole("button", { name: "Buscar en el PDF" }));
    expect(await screen.findByText("1/1")).toBeInTheDocument();
    expect(screen.getByText(/Página 1:.*hallazgo/)).toBeInTheDocument();
  });

  it("prepares all pages for printing on a virtualized PDF and cleans up on afterprint", async () => {
    const user = userEvent.setup();
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});
    const pdf = createMockPdf(
      Array.from({ length: 12 }, (_, idx) => ({ items: [{ str: `Hoja ${idx + 1}` }] })),
    );

    mockOpen.mockResolvedValue("/docs/print-long.pdf");
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "inspect_pdf") {
        return { fileName: "print-long.pdf", sizeBytes: 100, sha256: "print-long" };
      }
      return new Uint8Array([37, 80, 68, 70, 45]).buffer;
    });
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(pdf),
      destroy: vi.fn(async () => {}),
      onPassword: null,
    });

    const { container } = render(<App />);
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    await screen.findByText("/ 12");

    // Only 3 pages rendered in virtualized main canvas area
    expect(container.querySelectorAll('.pdf-page[data-rendered="true"]')).toHaveLength(3);

    await user.click(screen.getByRole("button", { name: "Imprimir todas las páginas" }));

    await waitFor(() => {
      expect(printSpy).toHaveBeenCalledTimes(1);
    });
    expect(container.querySelector("main.pdf-reader")).toHaveClass("has-print-pages");
    expect(container.querySelectorAll(".print-pages canvas")).toHaveLength(12);

    act(() => {
      window.dispatchEvent(new Event("afterprint"));
    });
    expect(container.querySelector("main.pdf-reader")).not.toHaveClass("has-print-pages");
    expect(container.querySelectorAll(".print-pages canvas")).toHaveLength(0);
    printSpy.mockRestore();
  });

  it("handles Ctrl+P print preparation, Ctrl+wheel zoom, Ctrl+0 reset, and zoom reset button", async () => {
    const user = userEvent.setup();
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});
    const pdf = createMockPdf([{ items: [{ str: "P1" }] }, { items: [{ str: "P2" }] }]);

    mockOpen.mockResolvedValue("/docs/shortcuts.pdf");
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "inspect_pdf") {
        return { fileName: "shortcuts.pdf", sizeBytes: 100, sha256: "shortcuts" };
      }
      return new Uint8Array([37, 80, 68, 70, 45]).buffer;
    });
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(pdf),
      destroy: vi.fn(async () => {}),
      onPassword: null,
    });

    const { container } = render(<App />);
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    await screen.findByText("/ 2");

    // Ctrl + wheel zoom in/out
    const canvasArea = container.querySelector(".canvas-area")!;
    fireEvent.wheel(canvasArea, { ctrlKey: true, deltaY: -100 });
    expect(screen.getByText("110%")).toBeInTheDocument();
    fireEvent.wheel(canvasArea, { ctrlKey: true, deltaY: 100 });
    expect(screen.getByText("100%")).toBeInTheDocument();

    // Ctrl + 0 reset
    fireEvent.keyDown(window, { key: "+", ctrlKey: true });
    expect(screen.getByText("125%")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "0", ctrlKey: true });
    expect(screen.getByText("100%")).toBeInTheDocument();

    // Click zoom % button reset
    fireEvent.keyDown(window, { key: "+", ctrlKey: true });
    await user.click(screen.getByRole("button", { name: "Restablecer zoom al 100%" }));
    expect(screen.getByText("100%")).toBeInTheDocument();

    // Ctrl + P triggers full print preparation
    fireEvent.keyDown(window, { key: "p", ctrlKey: true });
    await waitFor(() => {
      expect(printSpy).toHaveBeenCalledTimes(1);
    });
    expect(container.querySelectorAll(".print-pages canvas")).toHaveLength(2);
    act(() => {
      window.dispatchEvent(new Event("afterprint"));
    });
    printSpy.mockRestore();
  });

  it("closes active PDF and returns to recent documents", async () => {
    const user = userEvent.setup();
    const pdf = createMockPdf([{ items: [{ str: "Abierto" }] }]);
    const destroySpy = vi.fn(async () => {});

    mockOpen.mockResolvedValue("/docs/cerrar.pdf");
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "inspect_pdf") {
        return { fileName: "cerrar.pdf", sizeBytes: 100, sha256: "cerrar" };
      }
      return new Uint8Array([37, 80, 68, 70, 45]).buffer;
    });
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(pdf),
      destroy: destroySpy,
      onPassword: null,
    });

    render(<App />);
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    await screen.findByText("cerrar.pdf");

    await user.click(screen.getByRole("button", { name: "Cerrar PDF" }));
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Documentos recientes")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^cerrar\.pdf/i })).toBeInTheDocument();
  });

  it("opens initial CLI PDF argument and handles Tauri drag-and-drop events", async () => {
    const cliPdf = createMockPdf([{ items: [{ str: "CLI" }] }]);
    const droppedPdf = createMockPdf([{ items: [{ str: "Drop" }] }]);

    mockGetInitialPdfPath.mockResolvedValueOnce("C:\\docs\\inicial.pdf");
    mockInvoke.mockImplementation(async (cmd: string, args: { path: string }) => {
      if (cmd === "inspect_pdf") {
        const fileName = args.path.split(/[/\\]/).pop()!;
        return { fileName, sizeBytes: 100, sha256: fileName };
      }
      return new Uint8Array([37, 80, 68, 70, 45]).buffer;
    });

    let call = 0;
    mockGetDocument.mockImplementation(() => {
      call += 1;
      return {
        promise: Promise.resolve(call === 1 ? cliPdf : droppedPdf),
        destroy: vi.fn(async () => {}),
        onPassword: null,
      };
    });

    render(<App />);
    expect(await screen.findByText("inicial.pdf")).toBeInTheDocument();

    // Drag enter shows overlay
    await waitFor(() => {
      expect(dragDropHandler).not.toBeNull();
    });
    act(() => {
      dragDropHandler?.({ payload: { type: "enter", paths: ["C:\\docs\\notas.txt"] } });
    });
    expect(screen.getByText("Suelta un archivo PDF para abrirlo")).toBeInTheDocument();

    // Drop non-PDF shows Spanish error
    act(() => {
      dragDropHandler?.({ payload: { type: "drop", paths: ["C:\\docs\\notas.txt"] } });
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Arrastra un archivo con extensión .pdf para abrirlo.",
    );

    // Drop valid PDF opens it
    act(() => {
      dragDropHandler?.({ payload: { type: "drop", paths: ["C:\\docs\\arrastrado.pdf"] } });
    });
    expect(await screen.findByText("arrastrado.pdf")).toBeInTheDocument();
  });

  it("renders table of contents outline, navigates chapters, and handles empty outline", async () => {
    const user = userEvent.setup();
    const pdfWithOutline = createMockPdf(
      Array.from({ length: 5 }, (_, idx) => ({ items: [{ str: `P${idx + 1}` }] })),
      {
        outline: [
          {
            title: "Introducción",
            dest: [0],
            items: [{ title: "Detalles", dest: [3], items: [] }],
          },
        ],
      },
    );
    const pdfEmptyOutline = createMockPdf([{ items: [{ str: "Solo" }] }], { outline: [] });

    mockOpen
      .mockResolvedValueOnce("/docs/libro.pdf")
      .mockResolvedValueOnce("/docs/simple.pdf");
    mockInvoke.mockImplementation(async (cmd: string, args: { path: string }) => {
      if (cmd === "inspect_pdf") {
        const fileName = args.path.split("/").pop()!;
        return { fileName, sizeBytes: 100, sha256: fileName };
      }
      return new Uint8Array([37, 80, 68, 70, 45]).buffer;
    });

    let call = 0;
    mockGetDocument.mockImplementation(() => {
      call += 1;
      return {
        promise: Promise.resolve(call === 1 ? pdfWithOutline : pdfEmptyOutline),
        destroy: vi.fn(async () => {}),
        onPassword: null,
      };
    });

    render(<App />);
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    await screen.findByText("libro.pdf");

    await user.click(screen.getByRole("button", { name: "Índice" }));
    expect(await screen.findByText("Introducción")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Detalles/ }));
    expect((screen.getByLabelText("Ir a la página") as HTMLInputElement).value).toBe("4");

    // Empty outline state
    await user.click(screen.getByRole("button", { name: "Abrir PDF" }));
    await screen.findByText("simple.pdf");
    await user.click(screen.getByRole("button", { name: "Índice" }));
    expect(await screen.findByText("Este documento no tiene índice.")).toBeInTheDocument();
  });

  it("toggles dark mode and persists theme in localStorage", async () => {
    const user = userEvent.setup();
    render(<App />);

    expect(document.documentElement.dataset.theme).toBe("light");
    const toggle = screen.getByRole("button", { name: "Cambiar a modo oscuro" });
    await user.click(toggle);

    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem("pdf-reader-theme")).toBe("dark");

    await user.click(screen.getByRole("button", { name: "Cambiar a modo claro" }));
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem("pdf-reader-theme")).toBe("light");
  });

  it("opens a PDF via file input in Web/PWA mode, stores it in web recents, and reopens it", async () => {
    const user = userEvent.setup();
    mockIsTauri.mockReturnValue(false);
    const pdf = createMockPdf([{ items: [{ str: "Contenido web" }] }]);
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(pdf),
      destroy: vi.fn(async () => {}),
      onPassword: null,
    });

    const { container } = render(<App />);
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).not.toBeNull();

    const pdfFile = new File(["%PDF-1.4\n%%EOF"], "movil.pdf", {
      type: "application/pdf",
    });
    fireEvent.change(fileInput, { target: { files: [pdfFile] } });

    expect(await screen.findByText("movil.pdf")).toBeInTheDocument();
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(mockGetInitialPdfPath).not.toHaveBeenCalled();

    // Close and reopen from web recents
    await user.click(screen.getByRole("button", { name: "Cerrar PDF" }));
    await user.click(screen.getByRole("button", { name: /^movil\.pdf/i }));
    expect(await screen.findByText("movil.pdf")).toBeInTheDocument();
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("handles HTML5 drag-and-drop in Web/PWA mode", async () => {
    mockIsTauri.mockReturnValue(false);
    const pdf = createMockPdf([{ items: [{ str: "Drop web" }] }]);
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(pdf),
      destroy: vi.fn(async () => {}),
      onPassword: null,
    });

    const { container } = render(<App />);
    const main = container.querySelector("main.pdf-reader")!;

    const txtFile = new File(["hola"], "notas.txt", { type: "text/plain" });
    fireEvent.dragOver(main);
    expect(screen.getByText("Suelta un archivo PDF para abrirlo")).toBeInTheDocument();
    fireEvent.drop(main, { dataTransfer: { files: [txtFile] } });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Arrastra un archivo con extensión .pdf para abrirlo.",
    );

    const pdfFile = new File(["%PDF-1.5\n%%EOF"], "arrastrado-web.pdf", {
      type: "application/pdf",
    });
    fireEvent.drop(main, { dataTransfer: { files: [pdfFile] } });
    expect(await screen.findByText("arrastrado-web.pdf")).toBeInTheDocument();
  });

  it("shows install button on beforeinstallprompt in PWA mode and triggers prompt", async () => {
    const user = userEvent.setup();
    mockIsTauri.mockReturnValue(false);
    const promptMock = vi.fn(async () => {});

    render(<App />);
    const installEvent = Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
      prompt: promptMock,
      userChoice: Promise.resolve({ outcome: "accepted" as const }),
    });
    act(() => {
      window.dispatchEvent(installEvent);
    });

    const installButton = await screen.findByRole("button", { name: "Instalar app" });
    await user.click(installButton);
    expect(promptMock).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Instalar app" })).not.toBeInTheDocument();
    });
  });

  it("supports two-finger pinch-to-zoom on touch screens", async () => {
    mockIsTauri.mockReturnValue(false);
    const pdf = createMockPdf([{ items: [{ str: "Táctil" }] }]);
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve(pdf),
      destroy: vi.fn(async () => {}),
      onPassword: null,
    });

    const { container } = render(<App />);
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const pdfFile = new File(["%PDF-1.4\n%%EOF"], "tactil.pdf", { type: "application/pdf" });
    fireEvent.change(fileInput, { target: { files: [pdfFile] } });
    await screen.findByText("/ 1");

    const canvasArea = container.querySelector(".canvas-area")!;
    fireEvent.touchStart(canvasArea, {
      touches: [
        { clientX: 0, clientY: 0 },
        { clientX: 100, clientY: 0 },
      ],
    });
    fireEvent.touchMove(canvasArea, {
      touches: [
        { clientX: 0, clientY: 0 },
        { clientX: 150, clientY: 0 },
      ],
    });
    expect(screen.getByText("150%")).toBeInTheDocument();

    fireEvent.touchEnd(canvasArea);
  });
});

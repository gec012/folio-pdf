import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { openPath } from "@tauri-apps/plugin-opener";
import {
  getDocument,
  GlobalWorkerOptions,
  PasswordResponses,
  RenderingCancelledException,
  TextLayer,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
} from "pdfjs-dist";
import { createWorker, type Worker as OcrWorker } from "tesseract.js";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import tesseractWorkerUrl from "tesseract.js/dist/worker.min.js?url";
import "pdfjs-dist/web/pdf_viewer.css";
import "./App.css";
import {
  formatOpenPdfError,
  loadRecentPdfs,
  pickDroppedPdfPath,
  RECENT_PDFS_STORAGE_KEY,
  upsertRecentPdf,
  type RecentPdf,
} from "./lib/pdfErrors";
import { loadPdfOutline, type PdfOutlineNode } from "./lib/pdfOutline";
import { loadTheme, saveTheme, type AppTheme } from "./lib/pdfTheme";
import {
  extractNativeTextBoxes,
  extractNativeTextSegments,
  filterOverlappingOcrSegments,
  inspectPageForOcr,
  rotateHighlightBox,
  rotateSegments,
  searchPageSegments,
  type OcrPage,
  type SearchMatch,
  type TextSegment,
} from "./lib/pdfOcrAndSearch";
import { getSavedPage, saveReadingPage } from "./lib/pdfReadingPosition";
import {
  deleteWebRecentPdf,
  inspectWebPdfBytes,
  isWebRecentPath,
  loadWebRecentPdf,
  makeWebRecentPath,
  readBlobAsUint8Array,
  saveWebRecentPdf,
} from "./lib/webPdfStore";
import {
  clampPageNumber,
  DEFAULT_PAGE_SIZE,
  getPagesToRender,
  getScaledPageSize,
  LARGE_JUMP_THRESHOLD,
  normalizeRotation,
  pickMostVisiblePage,
  type PageRotation,
  type PageSize,
} from "./lib/pdfVirtualization";

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

type PdfInfo = {
  fileName: string;
  sizeBytes: number;
  sha256: string;
};

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

type LaunchQueueWindow = Window & {
  launchQueue?: {
    setConsumer: (
      consumer: (launchParams: { files?: Array<{ getFile: () => Promise<File> }> }) => void,
    ) => void;
  };
};

type PdfPageProps = {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  rotation: PageRotation;
  shouldRender: boolean;
  estimatedSize: PageSize;
  matches: SearchMatch[];
  activeMatch: SearchMatch | null;
  onMeasurePage: (pageNumber: number, baseSize: PageSize) => void;
  onError: (message: string) => void;
};

type PdfThumbnailProps = {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  rotation: PageRotation;
  visible: boolean;
};

function toUint8Array(rawBytes: ArrayBuffer | Uint8Array | number[]): Uint8Array {
  return rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
}

function isRenderCancelledError(reason: unknown): boolean {
  return (
    reason instanceof RenderingCancelledException ||
    (typeof reason === "object" &&
      reason !== null &&
      "name" in reason &&
      reason.name === "RenderingCancelledException")
  );
}

function areSetsEqual(left: ReadonlySet<number>, right: ReadonlySet<number>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function PdfThumbnail({ pdf, pageNumber, rotation, visible }: PdfThumbnailProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [previewFailed, setPreviewFailed] = useState(false);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let renderTask: ReturnType<Awaited<ReturnType<PDFDocumentProxy["getPage"]>>["render"]> | undefined;

    async function renderThumbnail() {
      try {
        setPreviewFailed(false);
        const page = await pdf.getPage(pageNumber);
        if (cancelled) return;
        const effectiveRotation = normalizeRotation((page.rotate ?? 0) + rotation);
        const baseViewport = page.getViewport({ scale: 1, rotation: effectiveRotation });
        const thumbnailScale = Math.min(0.18, 110 / baseViewport.width);
        const viewport = page.getViewport({ scale: thumbnailScale, rotation: effectiveRotation });
        const canvas = canvasRef.current;
        const context = canvas?.getContext("2d");
        if (!canvas || !context || cancelled) return;

        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        renderTask = page.render({ canvas, canvasContext: context, viewport });
        await renderTask.promise;
      } catch (reason) {
        if (!cancelled && !isRenderCancelledError(reason)) {
          setPreviewFailed(true);
        }
      }
    }

    renderThumbnail();
    return () => {
      cancelled = true;
      renderTask?.cancel();
      const canvas = canvasRef.current;
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    };
  }, [pageNumber, pdf, rotation, visible]);

  return (
    <div className={`thumbnail-preview${previewFailed ? " failed" : ""}`}>
      {previewFailed ? (
        <span>Vista previa no disponible</span>
      ) : visible ? (
        <canvas ref={canvasRef} aria-hidden="true" />
      ) : null}
    </div>
  );
}

function PdfPage({
  pdf,
  pageNumber,
  scale,
  rotation,
  shouldRender,
  estimatedSize,
  matches,
  activeMatch,
  onMeasurePage,
  onError,
}: PdfPageProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const textDivsRef = useRef<HTMLElement[]>([]);
  const matchesRef = useRef(matches);
  const activeMatchRef = useRef(activeMatch);
  const [pageError, setPageError] = useState<string | null>(null);
  matchesRef.current = matches;
  activeMatchRef.current = activeMatch;

  const applyHighlights = useCallback(() => {
    const allIndexes = new Set(matchesRef.current.flatMap((match) => match.itemIndexes));
    const activeIndexes = new Set(activeMatchRef.current?.itemIndexes ?? []);

    textDivsRef.current.forEach((element, index) => {
      element.classList.toggle("pdf-match-highlight", allIndexes.has(index));
      element.classList.toggle("pdf-match-active", activeIndexes.has(index));
    });
  }, []);

  useEffect(() => {
    setPageError(null);
    if (!shouldRender) {
      textDivsRef.current = [];
      return;
    }

    let cancelled = false;
    let renderTask: ReturnType<Awaited<ReturnType<PDFDocumentProxy["getPage"]>>["render"]> | undefined;
    let textLayer: TextLayer | null = null;
    const canvasAtStart = canvasRef.current;

    async function renderPage() {
      try {
        const page = await pdf.getPage(pageNumber);
        if (cancelled) return;

        const baseViewport = page.getViewport({ scale: 1 });
        onMeasurePage(pageNumber, { width: baseViewport.width, height: baseViewport.height });

        const effectiveRotation = normalizeRotation((page.rotate ?? 0) + rotation);
        const viewport = page.getViewport({ scale, rotation: effectiveRotation });
        const canvas = canvasRef.current;
        const container = textLayerRef.current;
        const context = canvas?.getContext("2d");
        if (!canvas || !container || !context) {
          throw new Error("No se pudo preparar la página del PDF.");
        }

        const width = Math.floor(viewport.width);
        const height = Math.floor(viewport.height);
        canvas.width = width;
        canvas.height = height;
        canvas.style.width = `${width}px`;
        canvas.style.height = `${height}px`;
        container.style.width = `${width}px`;
        container.style.height = `${height}px`;
        container.style.setProperty("--total-scale-factor", `${viewport.scale * page.userUnit}`);
        container.replaceChildren();

        renderTask = page.render({ canvas, canvasContext: context, viewport });
        await renderTask.promise;
        if (cancelled) return;

        const textContent = await page.getTextContent();
        if (cancelled) return;
        textLayer = new TextLayer({ textContentSource: textContent, container, viewport });
        await textLayer.render();
        if (cancelled) return;

        textDivsRef.current = textLayer.textDivs;
        applyHighlights();
      } catch (reason) {
        if (!cancelled && !isRenderCancelledError(reason)) {
          setPageError(`No se pudo renderizar la página ${pageNumber}.`);
          onError(reason instanceof Error ? reason.message : String(reason));
        }
      }
    }

    renderPage();
    return () => {
      cancelled = true;
      renderTask?.cancel();
      textLayer?.cancel();
      textDivsRef.current = [];
      if (canvasAtStart) {
        canvasAtStart.width = 0;
        canvasAtStart.height = 0;
      }
    };
  }, [applyHighlights, onError, onMeasurePage, pageNumber, pdf, rotation, scale, shouldRender]);

  useEffect(() => {
    if (!shouldRender) return;
    applyHighlights();
  }, [activeMatch, applyHighlights, matches, shouldRender]);

  const allBoxes = matches.flatMap((match) => {
    const delta = normalizeRotation(rotation - (match.rotation ?? 0));
    return match.boxes.map((box) => rotateHighlightBox(box, delta));
  });
  const activeBoxes = activeMatch
    ? activeMatch.boxes.map((box) =>
        rotateHighlightBox(box, normalizeRotation(rotation - (activeMatch.rotation ?? 0))),
      )
    : [];
  const sizeStyle = {
    width: `${estimatedSize.width}px`,
    height: `${estimatedSize.height}px`,
  };

  return (
    <article
      className="pdf-page"
      data-page-number={pageNumber}
      data-rendered={shouldRender ? "true" : "false"}
    >
      {shouldRender ? (
        <div className="pdf-page-content" style={sizeStyle}>
          {pageError ? (
            <div className="pdf-page-error" role="alert">
              {pageError}
            </div>
          ) : (
            <>
              <canvas ref={canvasRef} />
              <div className="ocr-highlight-layer" aria-hidden="true">
                {allBoxes.map((box, index) => (
                  <span
                    className="ocr-match-highlight"
                    key={`all-${index}`}
                    style={{
                      left: `${box.left * 100}%`,
                      top: `${box.top * 100}%`,
                      width: `${box.width * 100}%`,
                      height: `${box.height * 100}%`,
                    }}
                  />
                ))}
                {activeBoxes.map((box, index) => (
                  <span
                    className="ocr-match-highlight active"
                    key={`active-${index}`}
                    style={{
                      left: `${box.left * 100}%`,
                      top: `${box.top * 100}%`,
                      width: `${box.width * 100}%`,
                      height: `${box.height * 100}%`,
                    }}
                  />
                ))}
              </div>
              <div className="textLayer" ref={textLayerRef} />
            </>
          )}
        </div>
      ) : (
        <div className="pdf-page-content pdf-page-placeholder" style={sizeStyle} />
      )}
      <div className="page-caption">{pageNumber}</div>
    </article>
  );
}

type OutlineListProps = {
  items: PdfOutlineNode[];
  currentPage: number;
  onSelectPage: (page: number) => void;
};

function OutlineList({ items, currentPage, onSelectPage }: OutlineListProps) {
  return (
    <ul className="outline-list">
      {items.map((item) => (
        <li key={item.id}>
          <button
            type="button"
            className={`outline-item${item.pageNumber === currentPage ? " selected" : ""}`}
            disabled={item.pageNumber === null}
            onClick={() => {
              if (item.pageNumber !== null) {
                onSelectPage(item.pageNumber);
              }
            }}
          >
            <span className="outline-title">{item.title}</span>
            {item.pageNumber !== null && (
              <span className="outline-page">{item.pageNumber}</span>
            )}
          </button>
          {item.items.length > 0 && (
            <OutlineList
              items={item.items}
              currentPage={currentPage}
              onSelectPage={onSelectPage}
            />
          )}
        </li>
      ))}
    </ul>
  );
}

function App() {
  const canvasContainerRef = useRef<HTMLElement>(null);
  const thumbnailListRef = useRef<HTMLDivElement>(null);
  const thumbnailElementsRef = useRef(new Map<number, HTMLButtonElement>());
  const pageElementsRef = useRef(new Map<number, HTMLElement>());
  const documentRef = useRef<PDFDocumentProxy | null>(null);
  const pdfPathRef = useRef<string | null>(null);
  const pdfBytesRef = useRef<Uint8Array | null>(null);
  const webFileInputRef = useRef<HTMLInputElement>(null);
  const loadingTaskRef = useRef<PDFDocumentLoadingTask | null>(null);
  const pendingLoadingTaskRef = useRef<PDFDocumentLoadingTask | null>(null);
  const passwordResolverRef = useRef<((password: string) => void) | null>(null);
  const passwordCancelledRef = useRef(false);
  const passwordInputRef = useRef<HTMLInputElement>(null);
  const readerRef = useRef<HTMLElement>(null);
  const printContainerRef = useRef<HTMLDivElement>(null);
  const printRequestIdRef = useRef(0);
  const pendingInitialScrollPageRef = useRef<number | null>(null);
  const ocrWorkerRef = useRef<OcrWorker | null>(null);
  const ocrPagesRef = useRef(new Map<number, OcrPage>());
  const ocrRunIdRef = useRef(0);
  const ocrCancelledRef = useRef(false);
  const ocrRecognizedCountRef = useRef(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchRequestIdRef = useRef(0);

  const [pdfInfo, setPdfInfo] = useState<PdfInfo | null>(null);
  const [recentPdfs, setRecentPdfs] = useState<RecentPdf[]>([]);
  const [recentsLoaded, setRecentsLoaded] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageInputValue, setPageInputValue] = useState("1");
  const [pageCount, setPageCount] = useState(0);
  const [scale, setScale] = useState(1);
  const [rotation, setRotation] = useState<PageRotation>(0);
  const [fitWidth, setFitWidth] = useState(false);
  const [defaultPageSize, setDefaultPageSize] = useState<PageSize>(DEFAULT_PAGE_SIZE);
  const [pageSizes, setPageSizes] = useState<Map<number, PageSize>>(() => new Map());
  const [intersectingRenderPages, setIntersectingRenderPages] = useState<Set<number>>(
    () => new Set(),
  );
  const [theme, setTheme] = useState<AppTheme>(() => loadTheme(localStorage));
  const [dragActive, setDragActive] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [thumbnailsOpen, setThumbnailsOpen] = useState(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [outlineItems, setOutlineItems] = useState<PdfOutlineNode[]>([]);
  const [visibleThumbnails, setVisibleThumbnails] = useState<Set<number>>(() => new Set());
  const openPdfPathRef = useRef<
    (path: string, options?: { fromRecent?: boolean; fileName?: string }) => Promise<void>
  >(async () => {});
  const openWebPdfFileRef = useRef<(file: File) => Promise<void>>(async () => {});
  const printPdfRef = useRef<() => Promise<void>>(async () => {});
  const scaleRef = useRef(1);
  scaleRef.current = scale;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [missingRecentPath, setMissingRecentPath] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchMatches, setSearchMatches] = useState<SearchMatch[]>([]);
  const [searchMatchIndex, setSearchMatchIndex] = useState(-1);
  const [searching, setSearching] = useState(false);
  const [ocrRunning, setOcrRunning] = useState(false);
  const [ocrProgress, setOcrProgress] = useState("");
  const [printing, setPrinting] = useState(false);
  const [printProgress, setPrintProgress] = useState("");
  const [notice, setNotice] = useState("");
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [passwordValue, setPasswordValue] = useState("");
  const [passwordIncorrect, setPasswordIncorrect] = useState(false);
  const [passwordSubmitting, setPasswordSubmitting] = useState(false);
  const [passwordAttempt, setPasswordAttempt] = useState(0);

  const activeMatch = searchMatches[searchMatchIndex] ?? null;

  const pagesToRender = useMemo(
    () =>
      getPagesToRender({
        currentPage,
        pageCount,
        intersectingPages: intersectingRenderPages,
      }),
    [currentPage, intersectingRenderPages, pageCount],
  );

  const matchesByPage = useMemo(() => {
    const map = new Map<number, SearchMatch[]>();
    for (const match of searchMatches) {
      const existing = map.get(match.pageNumber);
      if (existing) {
        existing.push(match);
      } else {
        map.set(match.pageNumber, [match]);
      }
    }
    return map;
  }, [searchMatches]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    saveTheme(localStorage, theme);
  }, [theme]);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    invoke<string | null>("get_initial_pdf_path")
      .then((initialPath) => {
        if (!cancelled && typeof initialPath === "string" && initialPath.trim()) {
          void openPdfPathRef.current(initialPath);
        }
      })
      .catch(() => {
        // Ignore when running outside Tauri or command unavailable
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (isTauri()) return;

    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as BeforeInstallPromptEvent);
    };
    const handleAppInstalled = () => {
      setInstallPrompt(null);
    };

    window.addEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
    window.addEventListener("appinstalled", handleAppInstalled);

    const launchQueue = (window as LaunchQueueWindow).launchQueue;
    if (launchQueue && typeof launchQueue.setConsumer === "function") {
      launchQueue.setConsumer((launchParams) => {
        const firstHandle = launchParams.files?.[0];
        if (!firstHandle) return;
        void firstHandle
          .getFile()
          .then((file) => openWebPdfFileRef.current(file))
          .catch((reason) => {
            setError(reason instanceof Error ? reason.message : String(reason));
          });
      });
    }

    return () => {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
      window.removeEventListener("appinstalled", handleAppInstalled);
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;

    getCurrentWebview()
      .onDragDropEvent((event) => {
        if (disposed) return;
        if (event.payload.type === "enter" || event.payload.type === "over") {
          setDragActive(true);
        } else if (event.payload.type === "leave") {
          setDragActive(false);
        } else if (event.payload.type === "drop") {
          setDragActive(false);
          const droppedPdf = pickDroppedPdfPath(event.payload.paths);
          if (droppedPdf) {
            void openPdfPathRef.current(droppedPdf);
          } else {
            setError("Arrastra un archivo con extensión .pdf para abrirlo.");
          }
        }
      })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {
        // Ignore when running outside Tauri webview
      });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    const container = canvasContainerRef.current;
    if (!container || pageCount === 0) return;

    const handleWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.deltaY === 0) return;
      event.preventDefault();
      const delta = event.deltaY < 0 ? 0.1 : -0.1;
      setFitWidth(false);
      setScale((value) => {
        const next = Math.round((value + delta) * 100) / 100;
        return Math.min(3, Math.max(0.5, next));
      });
    };

    let pinchStartDistance: number | null = null;
    let pinchStartScale = 1;

    const getTouchDistance = (touches: TouchList): number => {
      const dx = touches[0].clientX - touches[1].clientX;
      const dy = touches[0].clientY - touches[1].clientY;
      return Math.hypot(dx, dy);
    };

    const handleTouchStart = (event: TouchEvent) => {
      if (event.touches.length === 2) {
        pinchStartDistance = getTouchDistance(event.touches);
        pinchStartScale = scaleRef.current;
      }
    };

    const handleTouchMove = (event: TouchEvent) => {
      if (event.touches.length !== 2 || pinchStartDistance === null || pinchStartDistance <= 0) {
        return;
      }
      event.preventDefault();
      const currentDistance = getTouchDistance(event.touches);
      const nextScale = Math.round(
        Math.min(3, Math.max(0.5, pinchStartScale * (currentDistance / pinchStartDistance))) * 100,
      ) / 100;
      setFitWidth(false);
      setScale(nextScale);
    };

    const handleTouchEnd = () => {
      pinchStartDistance = null;
    };

    container.addEventListener("wheel", handleWheel, { passive: false });
    container.addEventListener("touchstart", handleTouchStart, { passive: true });
    container.addEventListener("touchmove", handleTouchMove, { passive: false });
    container.addEventListener("touchend", handleTouchEnd, { passive: true });
    container.addEventListener("touchcancel", handleTouchEnd, { passive: true });
    return () => {
      container.removeEventListener("wheel", handleWheel);
      container.removeEventListener("touchstart", handleTouchStart);
      container.removeEventListener("touchmove", handleTouchMove);
      container.removeEventListener("touchend", handleTouchEnd);
      container.removeEventListener("touchcancel", handleTouchEnd);
    };
  }, [pageCount, pdfInfo]);

  useEffect(() => {
    setPageInputValue(String(currentPage));
  }, [currentPage]);

  useEffect(() => {
    const { recents, error: loadError } = loadRecentPdfs(localStorage);
    setRecentPdfs(recents);
    if (loadError) {
      setError(loadError);
    }
    setRecentsLoaded(true);
  }, []);

  useEffect(() => {
    if (!recentsLoaded) return;
    try {
      localStorage.setItem(RECENT_PDFS_STORAGE_KEY, JSON.stringify(recentPdfs));
    } catch (reason) {
      setError(
        reason instanceof Error
          ? `No se pudieron guardar los documentos recientes: ${reason.message}`
          : String(reason),
      );
    }
  }, [recentPdfs, recentsLoaded]);

  const clearPrintPages = useCallback(() => {
    readerRef.current?.classList.remove("has-print-pages");
    const container = printContainerRef.current;
    if (!container) return;
    container.querySelectorAll("canvas").forEach((canvas) => {
      canvas.width = 0;
      canvas.height = 0;
    });
    container.replaceChildren();
  }, []);

  useEffect(() => {
    window.addEventListener("afterprint", clearPrintPages);
    return () => {
      window.removeEventListener("afterprint", clearPrintPages);
      clearPrintPages();
    };
  }, [clearPrintPages]);

  useEffect(() => {
    const targetPage = pendingInitialScrollPageRef.current;
    if (!pdfInfo || pageCount === 0 || targetPage === null) return;
    pendingInitialScrollPageRef.current = null;
    pageElementsRef.current.get(targetPage)?.scrollIntoView?.({
      behavior: "auto",
      block: "start",
    });
  }, [pageCount, pdfInfo]);

  useEffect(() => {
    if (!pdfInfo || currentPage < 1) return;
    saveReadingPage(localStorage, pdfInfo.sha256, currentPage);
  }, [currentPage, pdfInfo]);

  useEffect(() => {
    return () => {
      void pendingLoadingTaskRef.current?.destroy();
      void loadingTaskRef.current?.destroy();
      void ocrWorkerRef.current?.terminate();
    };
  }, []);

  useEffect(() => {
    if (passwordOpen) {
      passwordInputRef.current?.focus();
    }
  }, [passwordAttempt, passwordOpen]);

  useEffect(() => {
    const root = canvasContainerRef.current;
    if (!root || pageCount === 0 || typeof IntersectionObserver === "undefined") return;

    const visibilityRatios = new Map<number, number>();
    const currentObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const pageNumber = Number(
            (entry.target as HTMLElement).dataset.pageNumber ??
              entry.target.querySelector(".pdf-page")?.getAttribute("data-page-number"),
          );
          if (!pageNumber) continue;
          if (entry.isIntersecting) {
            visibilityRatios.set(pageNumber, entry.intersectionRatio);
          } else {
            visibilityRatios.delete(pageNumber);
          }
        }
        const mostVisible = pickMostVisiblePage(visibilityRatios);
        if (mostVisible !== null) {
          setCurrentPage(mostVisible);
        }
      },
      { root, threshold: [0, 0.1, 0.25, 0.5, 0.75] },
    );

    const visibleForRender = new Set<number>();
    const renderObserver = new IntersectionObserver(
      (entries) => {
        let changed = false;
        for (const entry of entries) {
          const pageNumber = Number(
            (entry.target as HTMLElement).dataset.pageNumber ??
              entry.target.querySelector(".pdf-page")?.getAttribute("data-page-number"),
          );
          if (!pageNumber) continue;
          if (entry.isIntersecting) {
            if (!visibleForRender.has(pageNumber)) {
              visibleForRender.add(pageNumber);
              changed = true;
            }
          } else if (visibleForRender.delete(pageNumber)) {
            changed = true;
          }
        }
        if (!changed) return;
        const snapshot = new Set(visibleForRender);
        setIntersectingRenderPages((previous) =>
          areSetsEqual(previous, snapshot) ? previous : snapshot,
        );
      },
      { root, rootMargin: "800px 0px", threshold: 0 },
    );

    pageElementsRef.current.forEach((element) => {
      currentObserver.observe(element);
      renderObserver.observe(element);
    });

    return () => {
      currentObserver.disconnect();
      renderObserver.disconnect();
    };
  }, [pageCount, pdfInfo]);

  useEffect(() => {
    const root = thumbnailListRef.current;
    if (!thumbnailsOpen || !root || typeof IntersectionObserver === "undefined") return;

    const observer = new IntersectionObserver(
      (entries) => {
        setVisibleThumbnails((previous) => {
          const next = new Set(previous);
          let changed = false;
          for (const entry of entries) {
            const pageNumber = Number((entry.target as HTMLElement).dataset.pageNumber);
            if (pageNumber <= 0) continue;
            if (entry.isIntersecting) {
              if (!next.has(pageNumber)) {
                next.add(pageNumber);
                changed = true;
              }
            } else if (next.delete(pageNumber)) {
              changed = true;
            }
          }
          return changed ? next : previous;
        });
      },
      { root, rootMargin: "160px" },
    );

    thumbnailElementsRef.current.forEach((element) => observer.observe(element));
    return () => observer.disconnect();
  }, [pageCount, pdfInfo, thumbnailsOpen]);

  useEffect(() => {
    if (!thumbnailsOpen) return;
    thumbnailListRef.current
      ?.querySelector(".thumbnail-item.selected")
      ?.scrollIntoView?.({ block: "nearest" });
  }, [currentPage, thumbnailsOpen]);

  useEffect(() => {
    const container = canvasContainerRef.current;
    const pdf = documentRef.current;
    if (!fitWidth || !container || !pdf || pageCount === 0) return;

    let cancelled = false;
    const updateScale = async () => {
      const page = await pdf.getPage(currentPage);
      if (cancelled) return;
      const effectiveRotation = normalizeRotation((page.rotate ?? 0) + rotation);
      const pageWidth = page.getViewport({ scale: 1, rotation: effectiveRotation }).width;
      const availableWidth = Math.max(240, container.clientWidth - 48);
      setScale(Math.min(3, Math.max(0.25, availableWidth / pageWidth)));
    };

    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            updateScale().catch((reason) => {
              setError(reason instanceof Error ? reason.message : String(reason));
            });
          })
        : null;
    observer?.observe(container);
    updateScale().catch((reason) => {
      setError(reason instanceof Error ? reason.message : String(reason));
    });

    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [currentPage, fitWidth, pageCount, pdfInfo, rotation]);

  const goToPage = useCallback(
    (nextPage: number) => {
      if (pageCount <= 0 || !Number.isFinite(nextPage)) return;
      const pageNumber = clampPageNumber(nextPage, pageCount);
      const behavior: ScrollBehavior =
        Math.abs(pageNumber - currentPage) > LARGE_JUMP_THRESHOLD ? "auto" : "smooth";
      setCurrentPage(pageNumber);
      setPageInputValue(String(pageNumber));
      pageElementsRef.current.get(pageNumber)?.scrollIntoView?.({ behavior, block: "start" });
    },
    [currentPage, pageCount],
  );

  const cancelPassword = useCallback(() => {
    passwordCancelledRef.current = true;
    passwordResolverRef.current = null;
    setPasswordOpen(false);
    setPasswordIncorrect(false);
    setPasswordSubmitting(false);
    setPasswordValue("");
    setLoading(false);
    const pending = pendingLoadingTaskRef.current;
    pendingLoadingTaskRef.current = null;
    void pending?.destroy();
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (passwordOpen && event.key === "Escape") {
        event.preventDefault();
        cancelPassword();
        return;
      }

      const target = event.target;
      const isTyping =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement;

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "p") {
        if (pageCount > 0 && !passwordOpen) {
          event.preventDefault();
          void printPdfRef.current();
        }
        return;
      }

      if (isTyping || pageCount === 0 || passwordOpen) return;

      if (event.key === "ArrowLeft" || event.key === "PageUp") {
        event.preventDefault();
        goToPage(currentPage - 1);
      } else if (event.key === "ArrowRight" || event.key === "PageDown") {
        event.preventDefault();
        goToPage(currentPage + 1);
      } else if ((event.ctrlKey || event.metaKey) && (event.key === "+" || event.key === "=")) {
        event.preventDefault();
        setManualScale((value) => Math.min(3, value + 0.25));
      } else if ((event.ctrlKey || event.metaKey) && event.key === "-") {
        event.preventDefault();
        setManualScale((value) => Math.max(0.5, value - 0.25));
      } else if ((event.ctrlKey || event.metaKey) && event.key === "0") {
        event.preventDefault();
        setManualScale(() => 1);
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [cancelPassword, currentPage, goToPage, pageCount, passwordOpen]);

  const handleMeasurePage = useCallback((pageNumber: number, baseSize: PageSize) => {
    setPageSizes((previous) => {
      const existing = previous.get(pageNumber);
      if (
        existing &&
        Math.abs(existing.width - baseSize.width) < 1 &&
        Math.abs(existing.height - baseSize.height) < 1
      ) {
        return previous;
      }
      const next = new Map(previous);
      next.set(pageNumber, baseSize);
      return next;
    });
  }, []);

  async function openPdfBytes(
    info: PdfInfo,
    pdfBytes: Uint8Array,
    path: string,
  ): Promise<boolean> {
    const loadingTask = getDocument({ data: pdfBytes.slice() });
    loadingTask.onPassword = (updatePassword: (password: string) => void, reason: number) => {
      passwordResolverRef.current = updatePassword;
      setPasswordSubmitting(false);
      setPasswordIncorrect(reason === PasswordResponses.INCORRECT_PASSWORD);
      setPasswordOpen(true);
      setPasswordAttempt((attempt) => attempt + 1);
    };
    pendingLoadingTaskRef.current = loadingTask;
    const pdf = await loadingTask.promise;

    if (pdf.numPages === 0) {
      pendingLoadingTaskRef.current = null;
      void loadingTask.destroy();
      throw new Error("El archivo PDF no tiene páginas válidas.");
    }

    const previousTask = loadingTaskRef.current;
    loadingTaskRef.current = loadingTask;
    pendingLoadingTaskRef.current = null;
    if (previousTask && previousTask !== loadingTask) {
      void previousTask.destroy();
    }

    let firstPageSize = DEFAULT_PAGE_SIZE;
    try {
      const firstPage = await pdf.getPage(1);
      const firstViewport = firstPage.getViewport({ scale: 1 });
      firstPageSize = { width: firstViewport.width, height: firstViewport.height };
    } catch {
      firstPageSize = DEFAULT_PAGE_SIZE;
    }

    const restoredPage = getSavedPage(localStorage, info.sha256, pdf.numPages);
    pendingInitialScrollPageRef.current = restoredPage > 1 ? restoredPage : null;

    const bytesCopy = new Uint8Array(pdfBytes.byteLength);
    bytesCopy.set(pdfBytes);

    ocrCancelledRef.current = true;
    ocrRunIdRef.current += 1;
    setOcrRunning(false);
    printRequestIdRef.current += 1;
    clearPrintPages();
    setPrinting(false);
    setPrintProgress("");

    const autoFitMobile =
      typeof window !== "undefined" && window.innerWidth > 0 && window.innerWidth <= 640;

    searchRequestIdRef.current += 1;
    documentRef.current = pdf;
    pdfPathRef.current = path;
    pdfBytesRef.current = bytesCopy;
    ocrPagesRef.current.clear();
    setPdfInfo(info);
    setDefaultPageSize(firstPageSize);
    setPageSizes(new Map([[1, firstPageSize]]));
    setIntersectingRenderPages(new Set());
    setPageCount(pdf.numPages);
    setCurrentPage(restoredPage);
    setPageInputValue(String(restoredPage));
    setScale(1);
    setRotation(0);
    setFitWidth(autoFitMobile);
    setThumbnailsOpen(false);
    setOutlineOpen(false);
    setOutlineItems([]);
    setVisibleThumbnails(new Set());
    void loadPdfOutline(pdf)
      .then((items) => {
        if (documentRef.current === pdf) {
          setOutlineItems(items);
        }
      })
      .catch(() => {
        // Ignore outline errors on malformed documents
      });
    setSearchQuery("");
    setSearchMatches([]);
    setSearchMatchIndex(-1);
    setSearching(false);
    setOcrProgress("");
    setNotice("");
    setPasswordOpen(false);
    setPasswordIncorrect(false);
    setPasswordSubmitting(false);
    setPasswordValue("");
    passwordResolverRef.current = null;
    setRecentPdfs((previous) =>
      upsertRecentPdf(previous, {
        fileName: info.fileName,
        path,
        lastOpened: Date.now(),
      }),
    );
    return true;
  }

  function resetOpenFailure(
    reason: unknown,
    path: string,
    options?: { fromRecent?: boolean; fileName?: string },
  ) {
    pendingLoadingTaskRef.current = null;
    passwordResolverRef.current = null;
    setPasswordOpen(false);
    setPasswordSubmitting(false);
    setPasswordIncorrect(false);
    setPasswordValue("");
    if (!passwordCancelledRef.current) {
      const formatted = formatOpenPdfError(reason, { path, fileName: options?.fileName });
      setError(formatted.message);
      setMissingRecentPath(formatted.isMissingFile && options?.fromRecent ? path : null);
    }
  }

  function prepareOpenAttempt() {
    setError("");
    setMissingRecentPath(null);
    setLoading(true);
    passwordCancelledRef.current = false;
    passwordResolverRef.current = null;
    setPasswordOpen(false);
    setPasswordIncorrect(false);
    setPasswordSubmitting(false);
    setPasswordValue("");

    if (pendingLoadingTaskRef.current) {
      const oldPending = pendingLoadingTaskRef.current;
      pendingLoadingTaskRef.current = null;
      void oldPending.destroy();
    }
  }

  async function openWebPdfFile(file: File) {
    let path = "";
    try {
      prepareOpenAttempt();
      const pdfBytes = await readBlobAsUint8Array(file);
      const info = await inspectWebPdfBytes(file.name, pdfBytes);
      path = makeWebRecentPath(info.sha256);
      await openPdfBytes(info, pdfBytes, path);
      void saveWebRecentPdf({
        id: path,
        fileName: info.fileName,
        bytes: pdfBytes,
        updatedAt: Date.now(),
      });
    } catch (reason) {
      resetOpenFailure(reason, path || file.name, { fileName: file.name });
    } finally {
      setLoading(false);
    }
  }

  async function openPdfPath(
    path: string,
    options?: { fromRecent?: boolean; fileName?: string },
  ) {
    try {
      prepareOpenAttempt();

      if (!isTauri() && isWebRecentPath(path)) {
        const stored = await loadWebRecentPdf(path);
        if (!stored) {
          throw new Error("El archivo PDF no existe o fue movido.");
        }
        const info = await inspectWebPdfBytes(stored.fileName, stored.bytes);
        await openPdfBytes(info, stored.bytes, path);
        return;
      }

      const info = await invoke<PdfInfo>("inspect_pdf", { path });
      const rawBytes = await invoke<ArrayBuffer | Uint8Array | number[]>("read_pdf", { path });
      const pdfBytes = toUint8Array(rawBytes);
      await openPdfBytes(info, pdfBytes, path);
    } catch (reason) {
      resetOpenFailure(reason, path, options);
    } finally {
      setLoading(false);
    }
  }

  async function selectPdf() {
    if (!isTauri()) {
      webFileInputRef.current?.click();
      return;
    }

    try {
      const selected = await open({
        multiple: false,
        directory: false,
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      if (!selected) return;
      const path = Array.isArray(selected) ? selected[0] : selected;
      await openPdfPath(path);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  function handleWebFileInputChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    void openWebPdfFile(file);
  }

  async function installPwa() {
    if (!installPrompt) return;
    try {
      await installPrompt.prompt();
      await installPrompt.userChoice;
    } catch {
      // Ignore cancelled prompt errors
    } finally {
      setInstallPrompt(null);
    }
  }

  function removeRecentPdf(path: string) {
    setRecentPdfs((previous) => previous.filter((recent) => recent.path !== path));
    if (isWebRecentPath(path)) {
      void deleteWebRecentPdf(path);
    }
    if (missingRecentPath === path) {
      setMissingRecentPath(null);
      setError("");
    }
  }

  function changePage(nextPage: number) {
    goToPage(nextPage);
  }

  function commitPageInput() {
    const trimmed = pageInputValue.trim();
    if (!trimmed) {
      setPageInputValue(String(currentPage));
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      setPageInputValue(String(currentPage));
      return;
    }
    goToPage(parsed);
  }

  function setManualScale(updateScale: (value: number) => number) {
    setFitWidth(false);
    setScale(updateScale);
  }

  async function runSearch(queryValue: string) {
    const query = queryValue.trim();
    const pdf = documentRef.current;
    const requestId = searchRequestIdRef.current + 1;
    searchRequestIdRef.current = requestId;

    if (!pdf || !query) {
      setSearchMatches([]);
      setSearchMatchIndex(-1);
      setSearching(false);
      return;
    }

    try {
      setSearching(true);
      setError("");
      const matches: SearchMatch[] = [];

      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
        if (searchRequestIdRef.current !== requestId || documentRef.current !== pdf) {
          return;
        }
        const page = await pdf.getPage(pageNumber);
        if (searchRequestIdRef.current !== requestId || documentRef.current !== pdf) {
          return;
        }
        const textContent = await page.getTextContent();
        if (searchRequestIdRef.current !== requestId || documentRef.current !== pdf) {
          return;
        }
        const nativeSegments = extractNativeTextSegments(textContent.items);
        const ocrPage = ocrPagesRef.current.get(pageNumber);
        const rotatedOcrSegments = ocrPage
          ? rotateSegments(ocrPage.segments, ocrPage.rotation, rotation)
          : [];
        matches.push(
          ...searchPageSegments(pageNumber, nativeSegments, rotatedOcrSegments, query, rotation),
        );
      }

      if (searchRequestIdRef.current !== requestId || documentRef.current !== pdf) {
        return;
      }

      setSearchMatches(matches);
      setSearchMatchIndex(matches.length > 0 ? 0 : -1);
      if (matches.length > 0) goToPage(matches[0].pageNumber);
    } catch (reason) {
      if (searchRequestIdRef.current === requestId) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (searchRequestIdRef.current === requestId) {
        setSearching(false);
      }
    }
  }

  async function searchPdf(event: FormEvent) {
    event.preventDefault();
    await runSearch(searchQuery);
  }

  function clearSearch() {
    searchRequestIdRef.current += 1;
    setSearching(false);
    setSearchQuery("");
    setSearchMatches([]);
    setSearchMatchIndex(-1);
    searchInputRef.current?.focus();
  }

  function changeSearchMatch(direction: 1 | -1) {
    if (searchMatches.length === 0) return;
    const nextIndex =
      (searchMatchIndex + direction + searchMatches.length) % searchMatches.length;
    setSearchMatchIndex(nextIndex);
    goToPage(searchMatches[nextIndex].pageNumber);
  }

  async function getOcrWorker() {
    if (ocrWorkerRef.current) return ocrWorkerRef.current;

    const worker = await createWorker(["spa", "eng"], 1, {
      workerPath: tesseractWorkerUrl,
      corePath: `${import.meta.env.BASE_URL}ocr/core/tesseract-core-lstm.wasm.js`,
      langPath: `${import.meta.env.BASE_URL}ocr/lang`,
      workerBlobURL: false,
      gzip: true,
    });
    ocrWorkerRef.current = worker;
    return worker;
  }

  const cancelOcr = useCallback(() => {
    ocrCancelledRef.current = true;
    ocrRunIdRef.current += 1;
    setOcrRunning(false);
    const recognizedCount = ocrRecognizedCountRef.current;
    setOcrProgress(
      recognizedCount > 0
        ? `Reconocimiento cancelado (${recognizedCount} ${recognizedCount === 1 ? "página reconocida" : "páginas reconocidas"}).`
        : "Reconocimiento cancelado.",
    );
    const worker = ocrWorkerRef.current;
    ocrWorkerRef.current = null;
    void worker?.terminate();
  }, []);

  async function recognizeScannedPages() {
    const pdf = documentRef.current;
    if (!pdf || ocrRunning) return;

    const runId = ocrRunIdRef.current + 1;
    ocrRunIdRef.current = runId;
    ocrCancelledRef.current = false;
    ocrRecognizedCountRef.current = 0;
    let recognizedCount = 0;

    const isCancelled = () =>
      ocrCancelledRef.current || ocrRunIdRef.current !== runId || documentRef.current !== pdf;

    const setCancelledMessage = () => {
      if (documentRef.current !== pdf) return;
      setOcrProgress(
        recognizedCount > 0
          ? `Reconocimiento cancelado (${recognizedCount} ${recognizedCount === 1 ? "página reconocida" : "páginas reconocidas"}).`
          : "Reconocimiento cancelado.",
      );
    };

    try {
      setError("");
      setOcrRunning(true);
      const pagesToRecognize: Array<{ pageNumber: number; hasNativeText: boolean }> = [];

      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
        if (isCancelled()) {
          if (ocrCancelledRef.current) setCancelledMessage();
          return;
        }
        if (ocrPagesRef.current.has(pageNumber)) continue;
        const page = await pdf.getPage(pageNumber);
        if (isCancelled()) {
          if (ocrCancelledRef.current) setCancelledMessage();
          return;
        }
        const inspection = await inspectPageForOcr(page);
        if (inspection.needsOcr) {
          pagesToRecognize.push({
            pageNumber,
            hasNativeText: inspection.hasNativeText,
          });
        }
      }

      if (isCancelled()) {
        if (ocrCancelledRef.current) setCancelledMessage();
        return;
      }

      if (pagesToRecognize.length === 0) {
        setOcrProgress(
          ocrPagesRef.current.size > 0
            ? "Todas las páginas escaneadas ya fueron reconocidas."
            : "No se encontraron páginas escaneadas.",
        );
        return;
      }

      const pageCountLabel =
        pagesToRecognize.length === 1 ? "1 página" : `${pagesToRecognize.length} páginas`;
      setOcrProgress(`Preparando el reconocimiento de ${pageCountLabel}...`);
      const worker = await getOcrWorker();
      if (isCancelled()) {
        if (ocrCancelledRef.current) setCancelledMessage();
        return;
      }

      const ocrRotation = rotation;
      for (const [index, target] of pagesToRecognize.entries()) {
        if (isCancelled()) {
          if (ocrCancelledRef.current) setCancelledMessage();
          return;
        }
        const { pageNumber, hasNativeText } = target;
        setOcrProgress(`Reconociendo página ${index + 1} de ${pagesToRecognize.length}...`);
        const page = await pdf.getPage(pageNumber);
        if (isCancelled()) {
          if (ocrCancelledRef.current) setCancelledMessage();
          return;
        }
        const effectiveRotation = normalizeRotation((page.rotate ?? 0) + ocrRotation);
        const viewport = page.getViewport({ scale: 2, rotation: effectiveRotation });
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const context = canvas.getContext("2d");
        if (!context) throw new Error("No se pudo preparar la página para el reconocimiento.");

        await page.render({ canvas, canvasContext: context, viewport }).promise;
        if (isCancelled()) {
          canvas.width = 0;
          canvas.height = 0;
          if (ocrCancelledRef.current) setCancelledMessage();
          return;
        }
        const result = await worker.recognize(canvas);
        if (isCancelled()) {
          canvas.width = 0;
          canvas.height = 0;
          if (ocrCancelledRef.current) setCancelledMessage();
          return;
        }
        const words =
          result.data.blocks?.flatMap((block) =>
            block.paragraphs.flatMap((paragraph) => paragraph.lines.flatMap((line) => line.words)),
          ) ?? [];
        const rawSegments: TextSegment[] = words
          .filter((word) => word.text.trim())
          .map((word, wordIndex) => ({
            text: word.text,
            index: wordIndex,
            box: {
              left: word.bbox.x0 / canvas.width,
              top: word.bbox.y0 / canvas.height,
              width: (word.bbox.x1 - word.bbox.x0) / canvas.width,
              height: (word.bbox.y1 - word.bbox.y0) / canvas.height,
            },
          }));

        let segments = rawSegments;
        if (hasNativeText) {
          const textContent = await page.getTextContent();
          if (isCancelled()) {
            canvas.width = 0;
            canvas.height = 0;
            if (ocrCancelledRef.current) setCancelledMessage();
            return;
          }
          const baseViewport = page.getViewport({ scale: 1, rotation: effectiveRotation });
          const nativeBoxes = extractNativeTextBoxes(textContent.items, baseViewport);
          segments = filterOverlappingOcrSegments(rawSegments, nativeBoxes);
        }

        ocrPagesRef.current.set(pageNumber, { segments, rotation: ocrRotation });
        recognizedCount += 1;
        ocrRecognizedCountRef.current = recognizedCount;
        canvas.width = 0;
        canvas.height = 0;
      }

      if (isCancelled()) {
        if (ocrCancelledRef.current) setCancelledMessage();
        return;
      }

      setOcrProgress(`Reconocimiento finalizado: ${pageCountLabel}.`);
      setOcrRunning(false);
      if (searchQuery.trim()) await runSearch(searchQuery);
    } catch (reason) {
      if (ocrCancelledRef.current || ocrRunIdRef.current !== runId) {
        if (ocrCancelledRef.current) setCancelledMessage();
        return;
      }
      if (documentRef.current === pdf) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (ocrRunIdRef.current === runId) {
        setOcrRunning(false);
      }
    }
  }

  async function printPdf() {
    const pdf = documentRef.current;
    if (!pdf || printing) return;

    const requestId = printRequestIdRef.current + 1;
    printRequestIdRef.current = requestId;

    try {
      setError("");
      setPrinting(true);
      setPrintProgress("Preparando impresión...");
      clearPrintPages();

      const container = printContainerRef.current;
      if (!container) return;

      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
        if (printRequestIdRef.current !== requestId || documentRef.current !== pdf) {
          clearPrintPages();
          return;
        }
        setPrintProgress(`Preparando impresión: página ${pageNumber} de ${pdf.numPages}...`);
        const page = await pdf.getPage(pageNumber);
        if (printRequestIdRef.current !== requestId || documentRef.current !== pdf) {
          clearPrintPages();
          return;
        }
        const effectiveRotation = normalizeRotation((page.rotate ?? 0) + rotation);
        const viewport = page.getViewport({ scale: 1.5, rotation: effectiveRotation });
        const wrapper = document.createElement("div");
        wrapper.className = "print-page";
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const context = canvas.getContext("2d");
        if (!context) {
          throw new Error(`No se pudo preparar la página ${pageNumber} para imprimir.`);
        }
        await page.render({ canvas, canvasContext: context, viewport }).promise;
        wrapper.appendChild(canvas);
        container.appendChild(wrapper);
      }

      if (printRequestIdRef.current !== requestId || documentRef.current !== pdf) {
        clearPrintPages();
        return;
      }

      readerRef.current?.classList.add("has-print-pages");
      setPrintProgress("");
      window.print();
    } catch (reason) {
      clearPrintPages();
      if (printRequestIdRef.current === requestId && documentRef.current === pdf) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (printRequestIdRef.current === requestId) {
        setPrinting(false);
        setPrintProgress("");
      }
    }
  }

  function submitPassword(event: FormEvent) {
    event.preventDefault();
    const resolvePassword = passwordResolverRef.current;
    if (!resolvePassword || !passwordValue) return;
    const submittedPassword = passwordValue;
    passwordResolverRef.current = null;
    setPasswordSubmitting(true);
    setPasswordValue("");
    resolvePassword(submittedPassword);
  }

  async function sharePdf() {
    const path = pdfPathRef.current;
    if (!path || !pdfInfo) return;

    try {
      let pdfBytes: Uint8Array;
      if (isTauri()) {
        const rawBytes = await invoke<ArrayBuffer | Uint8Array | number[]>("read_pdf", { path });
        pdfBytes = toUint8Array(rawBytes);
      } else {
        if (!pdfBytesRef.current) {
          throw new Error("No se encontraron los datos del PDF para compartir.");
        }
        pdfBytes = pdfBytesRef.current;
      }

      const blobBuffer = new ArrayBuffer(pdfBytes.byteLength);
      new Uint8Array(blobBuffer).set(pdfBytes);
      const blob = new Blob([blobBuffer], { type: "application/pdf" });
      const file = new File([blob], pdfInfo.fileName, {
        type: "application/pdf",
      });
      if (navigator.share && navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: pdfInfo.fileName });
        setNotice("PDF compartido.");
        return;
      }

      if (isTauri()) {
        await openPath(path);
        setNotice("Se abrió el PDF en la aplicación predeterminada para que puedas compartirlo.");
        return;
      }

      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = pdfInfo.fileName;
      link.click();
      URL.revokeObjectURL(objectUrl);
      setNotice("PDF descargado.");
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === "AbortError") return;
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  const closePdf = useCallback(() => {
    searchRequestIdRef.current += 1;
    ocrCancelledRef.current = true;
    ocrRunIdRef.current += 1;
    const worker = ocrWorkerRef.current;
    ocrWorkerRef.current = null;
    void worker?.terminate();

    printRequestIdRef.current += 1;
    clearPrintPages();

    const pending = pendingLoadingTaskRef.current;
    pendingLoadingTaskRef.current = null;
    void pending?.destroy();

    const active = loadingTaskRef.current;
    loadingTaskRef.current = null;
    void active?.destroy();

    pendingInitialScrollPageRef.current = null;
    documentRef.current = null;
    pdfPathRef.current = null;
    pdfBytesRef.current = null;
    ocrPagesRef.current.clear();

    setPdfInfo(null);
    setPageCount(0);
    setCurrentPage(1);
    setPageInputValue("1");
    setScale(1);
    setRotation(0);
    setFitWidth(false);
    setThumbnailsOpen(false);
    setOutlineOpen(false);
    setOutlineItems([]);
    setVisibleThumbnails(new Set());
    setIntersectingRenderPages(new Set());
    setSearchQuery("");
    setSearchMatches([]);
    setSearchMatchIndex(-1);
    setSearching(false);
    setOcrRunning(false);
    setOcrProgress("");
    setPrinting(false);
    setPrintProgress("");
    setNotice("");
    setError("");
    setMissingRecentPath(null);
  }, [clearPrintPages]);

  function handleWebDragOver(event: DragEvent<HTMLElement>) {
    if (isTauri()) return;
    event.preventDefault();
    setDragActive(true);
  }

  function handleWebDragLeave(event: DragEvent<HTMLElement>) {
    if (isTauri()) return;
    if (event.currentTarget === event.target) {
      setDragActive(false);
    }
  }

  function handleWebDrop(event: DragEvent<HTMLElement>) {
    if (isTauri()) return;
    event.preventDefault();
    setDragActive(false);
    const files = Array.from(event.dataTransfer.files);
    const pdfFile = files.find(
      (file) => /\.pdf$/i.test(file.name) || file.type === "application/pdf",
    );
    if (pdfFile) {
      void openWebPdfFile(pdfFile);
    } else {
      setError("Arrastra un archivo con extensión .pdf para abrirlo.");
    }
  }

  const handlePageError = useCallback((message: string) => setError(message), []);
  openPdfPathRef.current = openPdfPath;
  openWebPdfFileRef.current = openWebPdfFile;
  printPdfRef.current = printPdf;
  const activeDocument = documentRef.current;

  return (
    <main
      className="pdf-reader"
      ref={readerRef}
      onDragOver={handleWebDragOver}
      onDragLeave={handleWebDragLeave}
      onDrop={handleWebDrop}
    >
      <input
        ref={webFileInputRef}
        type="file"
        accept="application/pdf,.pdf"
        hidden
        aria-hidden="true"
        tabIndex={-1}
        onChange={handleWebFileInputChange}
      />
      <header className="toolbar">
        <button type="button" onClick={selectPdf} disabled={loading}>
          {loading ? "Cargando..." : "Abrir PDF"}
        </button>
        {pdfInfo && (
          <>
            <button
              type="button"
              aria-label="Cerrar PDF"
              title="Cerrar documento y volver a Recientes"
              onClick={closePdf}
            >
              Cerrar PDF
            </button>
            <button
              type="button"
              className={thumbnailsOpen ? "active-tool" : ""}
              aria-pressed={thumbnailsOpen}
              onClick={() => {
                setThumbnailsOpen((isOpen) => {
                  const next = !isOpen;
                  if (next) setOutlineOpen(false);
                  return next;
                });
              }}
              title="Mostrar u ocultar miniaturas"
            >
              Miniaturas
            </button>
            <button
              type="button"
              className={outlineOpen ? "active-tool" : ""}
              aria-pressed={outlineOpen}
              onClick={() => {
                setOutlineOpen((isOpen) => {
                  const next = !isOpen;
                  if (next) setThumbnailsOpen(false);
                  return next;
                });
              }}
              title="Mostrar u ocultar índice del documento"
            >
              Índice
            </button>
            <span className="file-name" title={pdfInfo.fileName}>
              {pdfInfo.fileName}
            </span>
          </>
        )}
        {pageCount > 0 && (
          <>
            <form className="search-controls" onSubmit={searchPdf}>
              <input
                ref={searchInputRef}
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="Buscar en el PDF"
                aria-label="Buscar en el PDF"
              />
              {(searchQuery || searchMatches.length > 0) && (
                <button
                  className="icon-button clear-search-button"
                  type="button"
                  aria-label="Borrar búsqueda"
                  title="Borrar búsqueda"
                  onClick={clearSearch}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="m6 6 12 12M18 6 6 18" />
                  </svg>
                </button>
              )}
              <button
                className="icon-button"
                type="submit"
                aria-label="Buscar en el PDF"
                title="Buscar en el PDF (Ctrl+F)"
                disabled={searching || ocrRunning || !searchQuery.trim()}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="11" cy="11" r="6.5" />
                  <path d="m16 16 4 4" />
                </svg>
              </button>
              {searchMatches.length > 0 && (
                <>
                  <button
                    className="icon-button"
                    type="button"
                    aria-label="Coincidencia anterior"
                    title="Coincidencia anterior"
                    onClick={() => changeSearchMatch(-1)}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="m15 18-6-6 6-6" />
                    </svg>
                  </button>
                  <span className="match-count">
                    {searchMatchIndex + 1}/{searchMatches.length}
                  </span>
                  <button
                    className="icon-button"
                    type="button"
                    aria-label="Coincidencia siguiente"
                    title="Coincidencia siguiente"
                    onClick={() => changeSearchMatch(1)}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="m9 18 6-6-6-6" />
                    </svg>
                  </button>
                </>
              )}
              {searchQuery.trim() && searchMatches.length === 0 && !searching && (
                <span className="no-results">Sin resultados</span>
              )}
            </form>
            <button
              className="ocr-button"
              type="button"
              onClick={recognizeScannedPages}
              disabled={searching || ocrRunning}
              title="Reconocer texto de páginas escaneadas en español e inglés, sin conexión"
            >
              {ocrRunning && ocrProgress.startsWith("Reconociendo")
                ? ocrProgress
                : "Reconocer páginas"}
            </button>
            {ocrRunning && (
              <button
                className="cancel-ocr-button"
                type="button"
                aria-label="Cancelar reconocimiento OCR"
                title="Cancelar reconocimiento OCR"
                onClick={cancelOcr}
              >
                Cancelar OCR
              </button>
            )}
            <button
              className="icon-button"
              type="button"
              aria-label="Compartir PDF"
              title="Compartir PDF"
              onClick={sharePdf}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="18" cy="5" r="2.5" />
                <circle cx="6" cy="12" r="2.5" />
                <circle cx="18" cy="19" r="2.5" />
                <path d="m8.2 10.8 7.6-4.6M8.2 13.2l7.6 4.6" />
              </svg>
            </button>
            <button
              className="icon-button"
              type="button"
              aria-label="Imprimir todas las páginas"
              title="Imprimir todas las páginas"
              onClick={printPdf}
              disabled={printing}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M7 8V3h10v5M7 17H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2" />
                <path d="M7 14h10v7H7zM18 11h.01" />
              </svg>
            </button>
            <div className="page-controls">
              <button
                className="icon-button"
                type="button"
                aria-label="Página anterior"
                title="Página anterior (←)"
                onClick={() => changePage(currentPage - 1)}
                disabled={currentPage === 1}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="m15 18-6-6 6-6" />
                </svg>
              </button>
              <label>
                <input
                  className="page-input"
                  aria-label="Ir a la página"
                  type="number"
                  min="1"
                  max={pageCount}
                  value={pageInputValue}
                  onChange={(event) => setPageInputValue(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      commitPageInput();
                    }
                  }}
                  onBlur={commitPageInput}
                />
                <span> / {pageCount}</span>
              </label>
              <button
                className="icon-button"
                type="button"
                aria-label="Página siguiente"
                title="Página siguiente (→)"
                onClick={() => changePage(currentPage + 1)}
                disabled={currentPage === pageCount}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="m9 18 6-6-6-6" />
                </svg>
              </button>
              <button
                type="button"
                title="Alejar (Ctrl+-)"
                aria-label="Alejar"
                onClick={() => setManualScale((value) => Math.max(0.5, value - 0.25))}
              >
                -
              </button>
              <button
                type="button"
                className="zoom-reset-button"
                title="Restablecer zoom al 100% (Ctrl+0)"
                aria-label="Restablecer zoom al 100%"
                onClick={() => setManualScale(() => 1)}
              >
                {Math.round(scale * 100)}%
              </button>
              <button
                type="button"
                title="Acercar (Ctrl++)"
                aria-label="Acercar"
                onClick={() => setManualScale((value) => Math.min(3, value + 0.25))}
              >
                +
              </button>
              <button
                type="button"
                className={fitWidth ? "active-tool" : ""}
                aria-pressed={fitWidth}
                title="Ajustar la página al ancho disponible"
                onClick={() => setFitWidth((enabled) => !enabled)}
              >
                Ajustar ancho
              </button>
              <button
                type="button"
                className={rotation !== 0 ? "active-tool" : ""}
                aria-label="Rotar páginas 90 grados"
                title="Rotar páginas 90°"
                onClick={() => setRotation((value) => normalizeRotation(value + 90))}
              >
                {rotation === 0 ? "Rotar" : `Rotar (${rotation}°)`}
              </button>
            </div>
          </>
        )}
        {installPrompt && (
          <button
            type="button"
            className="install-app-button"
            onClick={installPwa}
            title="Instalar Folio PDF en tu dispositivo"
          >
            Instalar app
          </button>
        )}
        <button
          type="button"
          className="theme-toggle"
          aria-pressed={theme === "dark"}
          aria-label={theme === "dark" ? "Cambiar a modo claro" : "Cambiar a modo oscuro"}
          title={theme === "dark" ? "Cambiar a modo claro" : "Cambiar a modo oscuro"}
          onClick={() => setTheme((current) => (current === "dark" ? "light" : "dark"))}
        >
          {theme === "dark" ? "Modo claro" : "Modo oscuro"}
        </button>
      </header>

      {error && (
        <div className="status error" role="alert">
          <span>{error}</span>
          {missingRecentPath && (
            <button
              className="status-action-button"
              type="button"
              onClick={() => removeRecentPdf(missingRecentPath)}
            >
              Quitar de recientes
            </button>
          )}
        </div>
      )}
      {notice && (
        <div className="status notice" role="status">
          {notice}
        </div>
      )}
      {loading && <div className="status">Cargando el PDF...</div>}
      {printProgress && (
        <div className="status print-status" role="status">
          {printProgress}
        </div>
      )}
      {ocrProgress && <div className="status ocr-status">{ocrProgress}</div>}
      {activeMatch && (
        <div className="search-preview">
          Página {activeMatch.pageNumber}: {activeMatch.preview}
        </div>
      )}
      {!pdfInfo && !loading && (
        <section className="empty-state">
          <img
            className="app-logo"
            src={`${import.meta.env.BASE_URL}logo.png`}
            alt="Logo de Folio PDF"
            width={72}
            height={72}
          />
          <h1>Folio PDF</h1>
          <p>Selecciona un archivo PDF para comenzar a leer.</p>
          {recentPdfs.length > 0 && (
            <div className="recent-documents">
              <h2>Documentos recientes</h2>
              <ul>
                {recentPdfs.map((recent) => (
                  <li key={recent.path}>
                    <button
                      className="recent-document"
                      type="button"
                      disabled={loading}
                      title={recent.path}
                      onClick={() =>
                        openPdfPath(recent.path, { fromRecent: true, fileName: recent.fileName })
                      }
                    >
                      <span className="recent-file-name">{recent.fileName}</span>
                      <span className="recent-date">
                        {new Date(recent.lastOpened).toLocaleDateString("es")}
                      </span>
                    </button>
                    <button
                      className="remove-recent"
                      type="button"
                      aria-label={`Quitar ${recent.fileName} de los documentos recientes`}
                      title="Quitar de recientes"
                      onClick={() => removeRecentPdf(recent.path)}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}
      {pdfInfo && activeDocument && (
        <div className="document-workspace">
          {outlineOpen && (
            <aside className="outline-sidebar" aria-label="Índice del documento">
              <h2>Índice</h2>
              {outlineItems.length > 0 ? (
                <OutlineList
                  items={outlineItems}
                  currentPage={currentPage}
                  onSelectPage={goToPage}
                />
              ) : (
                <p className="outline-empty">Este documento no tiene índice.</p>
              )}
            </aside>
          )}
          {thumbnailsOpen && (
            <aside className="thumbnail-sidebar" aria-label="Miniaturas de páginas">
              <div className="thumbnail-list" ref={thumbnailListRef}>
                {Array.from({ length: pageCount }, (_, index) => {
                  const pageNumber = index + 1;
                  return (
                    <button
                      className={`thumbnail-item${currentPage === pageNumber ? " selected" : ""}`}
                      key={`${pdfInfo.sha256}-thumbnail-${pageNumber}`}
                      data-page-number={pageNumber}
                      type="button"
                      aria-label={`Ir a la página ${pageNumber}`}
                      aria-current={currentPage === pageNumber ? "page" : undefined}
                      onClick={() => goToPage(pageNumber)}
                      ref={(element) => {
                        if (element) thumbnailElementsRef.current.set(pageNumber, element);
                        else thumbnailElementsRef.current.delete(pageNumber);
                      }}
                    >
                      <PdfThumbnail
                        pdf={activeDocument}
                        pageNumber={pageNumber}
                        rotation={rotation}
                        visible={visibleThumbnails.has(pageNumber) || pageNumber === currentPage}
                      />
                      <span>{pageNumber}</span>
                    </button>
                  );
                })}
              </div>
            </aside>
          )}
          <section className="canvas-area" aria-label="Páginas del PDF" ref={canvasContainerRef}>
            {Array.from({ length: pageCount }, (_, index) => {
              const pageNumber = index + 1;
              const pageMatches = matchesByPage.get(pageNumber) ?? [];
              const estimatedSize = getScaledPageSize(
                pageNumber,
                scale,
                pageSizes,
                defaultPageSize,
                rotation,
              );
              return (
                <div
                  className="pdf-page-anchor"
                  data-page-number={pageNumber}
                  key={`${pdfInfo.sha256}-${pageNumber}`}
                  ref={(element) => {
                    if (element) pageElementsRef.current.set(pageNumber, element);
                    else pageElementsRef.current.delete(pageNumber);
                  }}
                >
                  <PdfPage
                    pdf={activeDocument}
                    pageNumber={pageNumber}
                    scale={scale}
                    rotation={rotation}
                    shouldRender={pagesToRender.has(pageNumber)}
                    estimatedSize={estimatedSize}
                    matches={pageMatches}
                    activeMatch={activeMatch?.pageNumber === pageNumber ? activeMatch : null}
                    onMeasurePage={handleMeasurePage}
                    onError={handlePageError}
                  />
                </div>
              );
            })}
          </section>
        </div>
      )}

      {passwordOpen && (
        <div className="modal-backdrop">
          <form
            className="password-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="password-dialog-title"
            onSubmit={submitPassword}
          >
            <h2 id="password-dialog-title">Se necesita la contraseña</h2>
            <p
              className={passwordIncorrect ? "password-error" : undefined}
              role={passwordIncorrect ? "alert" : undefined}
            >
              {passwordIncorrect
                ? "La contraseña es incorrecta. Inténtalo de nuevo."
                : "Escribe la contraseña del PDF para abrir el documento."}
            </p>
            <input
              ref={passwordInputRef}
              autoFocus
              type="password"
              value={passwordValue}
              onChange={(event) => setPasswordValue(event.target.value)}
              aria-label="Contraseña del PDF"
              disabled={passwordSubmitting}
            />
            <div className="dialog-actions">
              <button type="button" onClick={cancelPassword}>
                Cancelar
              </button>
              <button type="submit" disabled={!passwordValue || passwordSubmitting}>
                {passwordSubmitting ? "Verificando..." : "Abrir PDF"}
              </button>
            </div>
          </form>
        </div>
      )}
      {dragActive && (
        <div className="drop-overlay" role="status" aria-live="polite">
          <div className="drop-overlay-card">Suelta un archivo PDF para abrirlo</div>
        </div>
      )}
      <div className="print-pages" ref={printContainerRef} aria-hidden="true" />
    </main>
  );
}

export default App;

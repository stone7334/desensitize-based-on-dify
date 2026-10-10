import type { Root } from 'react-dom/client'
import { createRoot } from 'react-dom/client'
import { PdfHighlighter, PdfLoader } from 'react-pdf-highlighter'
import 'react-pdf-highlighter/dist/style.css'

// react-pdf-highlighter@8.0.0-rc.0 remount-race guards (dev-only;
// production builds have no React StrictMode double mount).
//
// Both failure modes share one trigger: the library's async init() resumes
// from `await import(pdf_viewer.js)` inside an unmount window where
// containerNodeRef.current is momentarily null.
//
// 1. Duplicate pages (3 slides rendered as 6): StrictMode invokes
//    componentDidMount twice on the SAME instance, so two init() calls both
//    reach viewer.setDocument(identicalProxy). pdfjs's stale-callback guard
//    compares proxy identity, cannot tell the calls apart, and both page
//    creation loops append every page div. Fixed by single-flighting init
//    per instance + document proxy.
//
// 2. "Preview failed": init throws `new Error("!")` (PdfHighlighter.js)
//    BEFORE the viewer is ever constructed. While it stays undefined, every
//    highlights prop update runs componentDidUpdate -> renderHighlightLayers,
//    which dereferences this.viewer unconditionally and throws a synchronous
//    `Cannot read properties of undefined (reading 'getPageView')`; that
//    crosses PdfLoader's error boundary, whose error state never recovers
//    even when a later init succeeds. Fast Refresh rebuilds (and some dev
//    extensions) stack an extra unmount/remount on top of StrictMode, so a
//    single fixed retry is insufficient.
//
// Fixes, all confined to this adapter (the package in node_modules is
// untouched):
// - init is single-flighted AND self-healing: while the viewer has NOT been
//   created yet (the throw point precedes `new PDFViewer()`, so rerunning
//   init can never call setDocument twice), wait (bounded poll) until the
//   instance is mounted again with its reattached ref, then retry. Any
//   number of chained remount windows is covered. A genuinely unmounted
//   instance settles quietly instead of leaking an unhandled rejection; an
//   attempt superseded by another document yields to the newer one.
// - renderHighlightLayers() is a no-op until the viewer exists (the library
//   implementation crashes otherwise). Once init finishes, pdfjs
//   textlayerrendered/pagesinit events and later highlight prop updates
//   drive the normal render path.
// - componentDidMount/componentWillUnmount are wrapped only to maintain the
//   mounted flag for the wait loop; their original behaviour is preserved.
// - renderHighlightLayers() is rewritten (NOT delegated to the library's
//   original) to fix "createRoot() on a container that has already been
//   passed to createRoot() before" under React 18+. The library caches each
//   page's React root in `this.highlightRoots[pageNumber]` and only rebuilds
//   it when `container.isConnected` is false. That signal is racy: during
//   pdfjs page resets / buffer evictions / re-renders the textLayer div is
//   briefly detached and reattached, so `isConnected` can read false while
//   `findOrCreateContainerLayer` (querySelector) still returns the SAME div
//   — which already has a React root attached. Calling createRoot on it a
//   second time triggers the warning and leaks the first root.
//   Fix: treat the highlight-layer DOM node itself as the single source of
//   truth and stash the React root on it via a Symbol property. Whatever div
//   `findOrCreateHighlightLayer` returns, we either reuse the root already
//   attached to that div or createRoot exactly once. No `isConnected`
//   signal, no race, no duplicate createRoot.
// Standalone structural shape: renderHighlightLayers is `private` in the
// package's declarations, so intersecting with the prototype type collapses
// keyof to never. Only members touched by the patch are listed.
type PatchedPdfHighlighter = {
  init: () => Promise<void>
  componentDidMount: () => void
  componentWillUnmount: () => void
  renderHighlightLayers: () => void
  findOrCreateHighlightLayer: (page: number) => HTMLDivElement | null
  renderHighlightLayer: (root: Root, pageNumber: number) => void
  viewer?: unknown
  props: { pdfDocument?: unknown }
  containerNodeRef?: { current: HTMLDivElement | null }
  highlightRoots?: Record<number, { reactRoot: Root, container: HTMLDivElement }>
  __rphInitDoc?: unknown
  __rphInitPromise?: Promise<void>
  __rphInitPatched?: boolean
  __rphMounted?: boolean
}

// Stable, module-global cache key for the React root attached to each
// highlight-layer div. Symbol.for keeps it identical across module reloads
// (HMR) so a root created before a Fast Refresh is still retrievable after.
const HIGHLIGHT_ROOT_KEY = Symbol.for('rph.highlightRoot')

const REMOUNT_WAIT_TIMEOUT_MS = 5000
const REMOUNT_POLL_INTERVAL_MS = 50

function waitUntilMounted(instance: PatchedPdfHighlighter): Promise<boolean> {
  return new Promise((resolve) => {
    const isReady = () =>
      instance.__rphMounted === true && !!instance.containerNodeRef?.current
    if (isReady()) {
      resolve(true)
      return
    }
    const startedAt = Date.now()
    const timer = setInterval(() => {
      if (isReady()) {
        clearInterval(timer)
        resolve(true)
      }
      else if (Date.now() - startedAt >= REMOUNT_WAIT_TIMEOUT_MS) {
        clearInterval(timer)
        resolve(false)
      }
    }, REMOUNT_POLL_INTERVAL_MS)
  })
}

const pdfHighlighterProto = PdfHighlighter.prototype as unknown as PatchedPdfHighlighter
if (!pdfHighlighterProto.__rphInitPatched) {
  const originalInit = pdfHighlighterProto.init
  const originalComponentDidMount = pdfHighlighterProto.componentDidMount
  const originalComponentWillUnmount = pdfHighlighterProto.componentWillUnmount

  pdfHighlighterProto.componentDidMount = function patchedComponentDidMount(this: PatchedPdfHighlighter) {
    this.__rphMounted = true
    return originalComponentDidMount.call(this)
  }

  pdfHighlighterProto.componentWillUnmount = function patchedComponentWillUnmount(this: PatchedPdfHighlighter) {
    this.__rphMounted = false
    return originalComponentWillUnmount.call(this)
  }

  pdfHighlighterProto.renderHighlightLayers = function patchedRenderHighlightLayers(this: PatchedPdfHighlighter) {
    // init lost a remount race and is retrying; the viewer does not exist
    // yet. The library implementation dereferences this.viewer
    // unconditionally, and the resulting synchronous TypeError crosses
    // PdfLoader's error boundary (permanent "preview failed"). Highlight
    // layers are rendered as soon as init finishes (textlayerrendered /
    // pagesinit / the next highlights prop update).
    if (!this.viewer)
      return

    const pdfDocument = this.props?.pdfDocument as { numPages?: number } | undefined
    const numPages = pdfDocument?.numPages ?? 0
    for (let pageNumber = 1; pageNumber <= numPages; pageNumber++) {
      const layer = this.findOrCreateHighlightLayer(pageNumber)
      if (!layer)
        continue
      // Reuse the React root already attached to this exact DOM node. A new
      // div (e.g. after pdfjs rebuilt the textLayer) has no root yet, so we
      // create one — exactly once per div, never twice.
      let root = (layer as unknown as { [HIGHLIGHT_ROOT_KEY]?: Root })[HIGHLIGHT_ROOT_KEY]
      if (!root) {
        root = createRoot(layer)
        ;(layer as unknown as { [HIGHLIGHT_ROOT_KEY]?: Root })[HIGHLIGHT_ROOT_KEY] = root
      }
      this.renderHighlightLayer(root, pageNumber)
    }
  }

  pdfHighlighterProto.init = async function patchedInit(this: PatchedPdfHighlighter): Promise<void> {
    const doc = this.props?.pdfDocument
    if (this.__rphInitDoc !== doc || !this.__rphInitPromise) {
      this.__rphInitDoc = doc
      this.__rphInitPromise = (async () => {
        for (;;) {
          try {
            await originalInit.call(this)
            return
          }
          catch (error) {
            // A newer attempt for another document proxy superseded this
            // one — let it own the instance; settle without rejecting.
            if (this.__rphInitDoc !== doc)
              return
            // Failure AFTER viewer construction: preserve the library's
            // original behaviour. Rerunning would call setDocument twice.
            if (this.viewer)
              throw error
            // Viewer was never created (the library's null-ref "!" guard).
            // Wait out the unmount/remount window(s), then retry.
            const ready = await waitUntilMounted(this)
            if (!ready) {
              // Instance genuinely unmounted (page left): settle quietly so
              // the dead promise never rejects into the console.
              if (this.__rphMounted === false)
                return
              throw error
            }
            if (this.__rphInitDoc !== doc)
              return
            // ref reattached while still live — rerun init (creates the
            // viewer exactly once).
          }
        }
      })()
    }
    await this.__rphInitPromise
  }

  pdfHighlighterProto.__rphInitPatched = true
}

export {
  PdfHighlighter,
  PdfLoader,
}

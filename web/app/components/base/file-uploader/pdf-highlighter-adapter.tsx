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
// Standalone structural shape: renderHighlightLayers is `private` in the
// package's declarations, so intersecting with the prototype type collapses
// keyof to never. Only members touched by the patch are listed.
type PatchedPdfHighlighter = {
  init: () => Promise<void>
  componentDidMount: () => void
  componentWillUnmount: () => void
  renderHighlightLayers: () => void
  viewer?: unknown
  props: { pdfDocument?: unknown }
  containerNodeRef?: { current: HTMLDivElement | null }
  __rphInitDoc?: unknown
  __rphInitPromise?: Promise<void>
  __rphInitPatched?: boolean
  __rphMounted?: boolean
}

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
  const originalRenderHighlightLayers = pdfHighlighterProto.renderHighlightLayers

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
    return originalRenderHighlightLayers.call(this)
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

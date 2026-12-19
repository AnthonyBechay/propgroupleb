'use client'

/**
 * The pages of a PDF file, drawn to fit the column.
 *
 * Not an <iframe>: that jumps back to page one on every change, and phones show
 * only the first page of an embedded PDF.
 */

import { useEffect, useRef, useState } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'

async function openPdf(file: Blob): Promise<PDFDocumentProxy> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  if (!pdfjs.GlobalWorkerOptions.workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/legacy/build/pdf.worker.min.mjs', import.meta.url).toString()
  }
  return pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise
}

export function PdfPreview({ file, onPages }: { file: File; onPages?: (count: number) => void }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let live = true
    setFailed(false)
    openPdf(file)
      .then(doc => {
        if (!live) { void doc.destroy(); return }
        setPdf(doc)
        onPages?.(doc.numPages)
      })
      .catch(() => live && setFailed(true))
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file])

  // The previous document stays on screen until the next one has opened.
  useEffect(() => () => { void pdf?.destroy() }, [pdf])

  if (failed) {
    return <p className="p-6 text-center text-sm text-slate-500">The preview could not be drawn here. Download still gives you the PDF.</p>
  }
  if (!pdf) return null
  return (
    <div className="space-y-3">
      {Array.from({ length: pdf.numPages }, (_, i) => <PdfPage key={i} pdf={pdf} number={i + 1} />)}
    </div>
  )
}

/** One page. Drawn when it comes near the screen: a long document is a lot of pixels. */
function PdfPage({ pdf, number }: { pdf: PDFDocumentProxy; number: number }) {
  const box = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [near, setNear] = useState(number <= 2)

  useEffect(() => {
    const el = box.current
    if (!el || near) return
    const observer = new IntersectionObserver(([e]) => { if (e.isIntersecting) setNear(true) }, { rootMargin: '800px' })
    observer.observe(el)
    return () => observer.disconnect()
  }, [near])

  useEffect(() => {
    if (!near) return
    let live = true
    let task: { cancel: () => void; promise: Promise<void> } | null = null
    void (async () => {
      try {
        const page = await pdf.getPage(number)
        const target = canvas.current
        if (!live || !target || !box.current) return
        const scale = (box.current.clientWidth / page.getViewport({ scale: 1 }).width) * Math.min(window.devicePixelRatio || 1, 2)
        const viewport = page.getViewport({ scale })
        // Drawn aside and copied over, so an edit does not flash a white page.
        const next = document.createElement('canvas')
        next.width = Math.ceil(viewport.width)
        next.height = Math.ceil(viewport.height)
        task = page.render({ canvasContext: next.getContext('2d')!, viewport })
        await task.promise
        if (!live) return
        target.width = next.width
        target.height = next.height
        target.getContext('2d')?.drawImage(next, 0, 0)
      } catch { /* cancelled by a newer version of the document */ }
    })()
    return () => { live = false; task?.cancel() }
  }, [pdf, number, near])

  return (
    <div ref={box} className="aspect-[210/297] w-full overflow-hidden bg-white shadow-sm ring-1 ring-slate-200">
      <canvas ref={canvas} aria-label={`Page ${number}`} className="block h-full w-full" />
    </div>
  )
}

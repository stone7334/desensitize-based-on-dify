'use client'
import type { FC, ReactNode } from 'react'
import type { SensitiveEntity } from '@/models/datasets'
import { useEffect, useMemo, useRef } from 'react'
import { BboxEntitiesProvider } from '@/app/components/base/image-gallery/bbox-entities-context'
import { bboxToPolygon, getEntityColor, uuidOf } from '@/app/components/base/image-gallery/bbox-utils'

// ===========================================================================
// 图片 bbox 覆盖层：
//   不参与 Markdown renderer 的 customComponents，而是在普通 Markdown 输出
//   的图片 DOM 渲染完成后，用原生 DOM 操作把每张 <img> 包进一个 relative 容
//   器，再按 entity.image_bbox 的 0-1000 归一化坐标叠彩色矩形。
//
// 用法：
//   <BboxLayer entities={sensitive_entities}>
//     <Markdown content={...} />
//   </BboxLayer>
// ===========================================================================

type BboxMarkedImg = HTMLImageElement & { __bboxInjected?: boolean }

type Props = {
  entities?: SensitiveEntity[]
  children: ReactNode
  className?: string
}

export const BboxLayer: FC<Props> = ({ entities, children, className }) => {
  const wrapRef = useRef<HTMLDivElement>(null)

  // uuid -> 带 bbox 的 entities[]（不包含 image_bbox 的直接丢，画不了）
  const bboxByUuid = useMemo(() => {
    const map = new Map<string, { entity: SensitiveEntity, color: string, polygon: number[][] }[]>()
    for (const e of entities ?? []) {
      if (!e.image_url)
        continue
      const polygon = bboxToPolygon(e.image_bbox)
      if (!polygon)
        continue
      const key = uuidOf(e.image_url)
      const arr = map.get(key) ?? []
      arr.push({ entity: e, color: getEntityColor(e.entity_type), polygon })
      map.set(key, arr)
    }
    return map
  }, [entities])

  useEffect(() => {
    const root = wrapRef.current
    if (!root)
      return

    const imgs = Array.from(root.querySelectorAll<HTMLImageElement>('img'))
    let cancelled = false
    const resizeObservers: ResizeObserver[] = []
    const appliedLoadHandlers: Array<{
      img: HTMLImageElement
      handler: (ev: Event) => void
    }> = []

    const injectOne = (img: HTMLImageElement) => {
      if (cancelled)
        return
      const marked = img as BboxMarkedImg
      if (marked.__bboxInjected === true)
        return
      marked.__bboxInjected = true

      const src = img.currentSrc || img.src
      if (!src)
        return
      const imgUuid = uuidOf(src)
      const matches = bboxByUuid.get(imgUuid) ?? []
      if (matches.length === 0)
        return

      const parent = img.parentElement
      if (!parent)
        return

      // 构造 bbox-host 容器，把 <img> 包进去
      const host = document.createElement('div')
      host.dataset.bboxHost = 'y'
      host.style.position = 'relative'
      host.style.display = 'inline-block'
      host.style.maxWidth = '100%'
      host.style.overflow = 'visible'

      parent.insertBefore(host, img)
      host.appendChild(img)

      const apply = () => {
        if (cancelled)
          return
        if (!host.isConnected)
          return
        const w = img.clientWidth
        const h = img.clientHeight
        if (w < 5 || h < 5)
          return
        matches.forEach(({ entity, color, polygon }, i) => {
          // Use an SVG overlay with viewBox 0-1000 so polygon coordinates
          // map directly to the normalised bbox values.  This correctly
          // renders trapezoidal OCR quads (clip-path on a div can't draw
          // a stroked polygon outline — it only clips the element).
          const SVG_NS = 'http://www.w3.org/2000/svg'
          const svg = document.createElementNS(SVG_NS, 'svg')
          svg.setAttribute('class', `bbox bbox-${i}-${entity.entity_type}`)
          svg.style.position = 'absolute'
          svg.style.left = '0'
          svg.style.top = '0'
          svg.style.width = '100%'
          svg.style.height = '100%'
          svg.style.pointerEvents = 'none'
          svg.style.zIndex = '3'
          svg.setAttribute('viewBox', '0 0 1000 1000')
          svg.setAttribute('preserveAspectRatio', 'none')

          const poly = document.createElementNS(SVG_NS, 'polygon')
          const points = polygon.map(p => `${p[0]},${p[1]}`).join(' ')
          poly.setAttribute('points', points)
          poly.setAttribute('fill', `${color}22`)
          poly.setAttribute('stroke', color)
          poly.setAttribute('stroke-width', '3')
          poly.setAttribute('stroke-linejoin', 'round')
          poly.setAttribute('vector-effect', 'non-scaling-stroke')
          svg.appendChild(poly)

          const title = document.createElementNS(SVG_NS, 'title')
          title.textContent = `${entity.entity_type}${
            entity.prob != null ? ` · ${Math.round(entity.prob * 100)}%` : ''
          }`
          svg.appendChild(title)
          host.appendChild(svg)
        })
      }

      if (img.complete && img.naturalWidth > 0) {
        apply()
      }
      else {
        const handler = () => apply()
        img.addEventListener('load', handler, { once: true })
        appliedLoadHandlers.push({ img, handler })
      }

      // 响应式尺寸变化时重画 bbox
      try {
        const ro = new ResizeObserver(() => {
          host.querySelectorAll(':scope > .bbox').forEach(n => n.remove())
          apply()
        })
        ro.observe(img)
        resizeObservers.push(ro)
      }
      catch {
        // ignore
      }
    }

    imgs.forEach(injectOne)

    // MutationObserver：兜底 Markdown 内部异步渲染的 <img>
    let mo: MutationObserver | null = null
    try {
      mo = new MutationObserver(() => {
        if (cancelled)
          return
        root
          .querySelectorAll<HTMLImageElement>('img:not([data-bbox-touched])')
          .forEach((img) => {
            img.setAttribute('data-bbox-touched', '1')
            injectOne(img)
          })
      })
      mo.observe(root, { childList: true, subtree: true })
    }
    catch {
      // ignore
    }

    return () => {
      cancelled = true
      if (mo)
        mo.disconnect()
      resizeObservers.forEach(r => r.disconnect())
      appliedLoadHandlers.forEach(({ img, handler }) => {
        img.removeEventListener('load', handler)
      })

      // React StrictMode（Next.js App Router 默认开启）会让 effect 经历
      // 挂载 → cleanup → 再挂载。cleanup 会移除 load 监听和 ResizeObserver，
      // 但 <img> 上的 __bboxInjected 标记若不重置，第二次挂载时 injectOne
      // 会被旧标记直接挡住 —— 图片加载完成时已无任何画框逻辑在等待，红框丢失。
      // 这里把注入的 host 拆掉、<img> 还原回原位置并清除标记，
      // 让下一次 effect 重新完整注入（注入与画框逻辑本身是幂等的）。
      root.querySelectorAll('[data-bbox-host="y"]').forEach((host) => {
        const parent = host.parentElement
        if (!parent)
          return
        Array.from(host.children).forEach((child) => {
          if (child instanceof HTMLImageElement)
            parent.insertBefore(child, host)
        })
        host.remove()
      })
      root.querySelectorAll('img').forEach((img) => {
        const marked = img as BboxMarkedImg
        delete marked.__bboxInjected
        img.removeAttribute('data-bbox-touched')
      })
    }
  }, [bboxByUuid])

  return (
    <BboxEntitiesProvider value={entities ?? null}>
      <div
        ref={wrapRef}
        data-bbox-layer="y"
        data-bbox-target-count={bboxByUuid.size}
        className={className}
        style={{ overflow: 'visible' }}
      >
        {children}
      </div>
    </BboxEntitiesProvider>
  )
}

export default BboxLayer

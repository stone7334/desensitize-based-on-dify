'use client'
import type { FC, ReactNode } from 'react'
import type { SensitiveEntity } from '@/models/datasets'
import { useEffect, useMemo, useRef } from 'react'
import { BboxEntitiesProvider } from '@/app/components/base/image-gallery/bbox-entities-context'
import {
  bboxToPolygon,
  getEntityColor,
  maskedImageUrl,
  pickMaskRects,
  useMaskMode,
  uuidOf,
} from '@/app/components/base/image-gallery/bbox-utils'

// ===========================================================================
// 图片 bbox 覆盖层：
//   不参与 Markdown renderer 的 customComponents，而是在普通 Markdown 输出
//   的图片 DOM 渲染完成后，用原生 DOM 操作把每张 <img> 包进一个 relative 容
//   器，再按 entity.image_bbox 的 0-1000 归一化坐标叠彩色矩形。
//
// 显示优先级（所见即所得）：
//   1. 烧录遮盖副本（后端 PIL 把遮盖画进像素，masked-image 接口）：有 bbox
//      实体的图片优先把 src 换成副本地址，整图即最终遮盖效果，不再叠加 SVG。
//   2. SVG overlay（下方的全部画框逻辑，保留作兜底）：副本加载失败（404 等）
//      时回退原图并叠加矢量遮盖；检测实体清空（清除检测结果）后还原原图。
//
// 遮盖方式（数据字典 imgmaskmode，与「图像检测模型设置」页共用同一配置，
// 经 bbox-utils 的 useMaskMode / pickMaskRects 共享，与大图预览口径一致）：
//   - highlight（默认）：彩色描边高亮框（现有逻辑，保持不变）
//   - blackout：纯黑方块遮盖 —— 优先按 entity.image_char_bboxes 逐字画黑块
//     （身份证号只遮最后 4 位，实验阶段规则），无逐字数据时回退整框填黑
//
// 用法：
//   <BboxLayer entities={sensitive_entities}>
//     <Markdown content={...} />
//   </BboxLayer>
// ===========================================================================

type BboxMarkedImg = HTMLImageElement & {
  __bboxInjected?: boolean
  __bboxOriginalSrc?: string
  __bboxMaskedActive?: boolean
  __bboxMaskedFailed?: boolean
  __bboxMaskedSeq?: number
}

type BboxMatch = {
  entity: SensitiveEntity
  color: string
  polygon: number[][]
  maskRects: [number, number, number, number][] | null
}

type Props = {
  entities?: SensitiveEntity[]
  children: ReactNode
  className?: string
}

export const BboxLayer: FC<Props> = ({ entities, children, className }) => {
  const wrapRef = useRef<HTMLDivElement>(null)
  // 遮盖方式：默认 highlight（与设置页字典读取失败/为空时的行为一致）
  const maskMode = useMaskMode()

  // uuid -> 带 bbox 的 entities[]（不包含 image_bbox 的直接丢，画不了）
  const bboxByUuid = useMemo(() => {
    const map = new Map<string, BboxMatch[]>()
    for (const e of entities ?? []) {
      if (!e.image_url)
        continue
      const polygon = bboxToPolygon(e.image_bbox)
      if (!polygon)
        continue
      const key = uuidOf(e.image_url)
      const arr = map.get(key) ?? []
      arr.push({ entity: e, color: getEntityColor(e.entity_type), polygon, maskRects: pickMaskRects(e) })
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

    // —— 优先级 2（兜底）：SVG overlay 注入（原有画框逻辑，保持不变）——
    // 烧录遮盖副本加载失败（404 等）时回退到本路径，在原图上叠加矢量遮盖。
    const applyOverlay = (img: HTMLImageElement, matches: BboxMatch[]) => {
      const parent = img.parentElement
      if (!parent)
        return

      // 构造 bbox-host 容器，把 <img> 包进去。
      //
      // 关键：host 的尺寸必须 **精确等于** <img> 的 clientWidth/clientHeight，
      // 否则 svg 覆盖层（viewBox="0 0 1000 1000" + preserveAspectRatio="none"）
      // 把归一化 bbox 坐标映射到一个宽高比与图片不一致的矩形上，底部偏移最明显。
      //
      // 为什么不直接用 inline-block + 内容推断？
      // 分段视图里 <img> 已经被 Markdown 组件包在一个 flex 容器里
      // （DIV.flex.flex-wrap），inline-block 放在 flex 容器中会变成 flex item，
      // 宽度被 flex 布局影响，不再由子元素尺寸决定。同时 inline-block 默认
      // line-height 还会在底部多出几像素的行高间隙。两者叠加导致 host 尺寸
      // 与 img 尺寸偏差几个像素，bbox 映射就歪了。
      //
      // 解决：在 apply() 里用 JS 把 host 的 width/height 强制设为 img 的精确像素值，
      // host 的 line-height 清零，img 显式设为 block 消除 inline 基线间距。
      const host = document.createElement('div')
      host.dataset.bboxHost = 'y'
      host.style.position = 'relative'
      host.style.display = 'inline-block'
      host.style.maxWidth = '100%'
      host.style.overflow = 'visible'
      host.style.lineHeight = '0'

      parent.insertBefore(host, img)
      host.appendChild(img)
      // 消除 inline 基线对 inline-block 容器高度的额外贡献
      img.style.display = 'block'

      const apply = () => {
        if (cancelled)
          return
        if (!host.isConnected)
          return
        // 用 getBoundingClientRect 拿到图片实际渲染尺寸（含 border），
        // 不能用 clientWidth/clientHeight —— 某些 Markdown 样式给 <img> 加了
        // 2px border，clientWidth 只算 content 区，导致 host/svg 比图片小一圈。
        const rect = img.getBoundingClientRect()
        const w = Math.round(rect.width)
        const h = Math.round(rect.height)
        if (w < 5 || h < 5)
          return
        // 强制 host 尺寸 = img 实际渲染尺寸，不受 flex 容器 / inline-block 行高影响
        host.style.width = `${w}px`
        host.style.height = `${h}px`
        matches.forEach(({ entity, color, polygon, maskRects }, i) => {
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

          if (maskMode === 'blackout') {
            // 「黑色方块遮盖」：逐字画纯黑方块（无描边）。
            // 无逐字数据（VL 引擎 / OCR 对齐失败）时回退整个 bbox 填黑，
            // 保证遮盖效果不丢失；bboxToPolygon 已过滤 VL 的整图大框。
            if (maskRects && maskRects.length > 0) {
              for (const [x1, y1, x2, y2] of maskRects) {
                const rect = document.createElementNS(SVG_NS, 'rect')
                rect.setAttribute('x', `${x1}`)
                rect.setAttribute('y', `${y1}`)
                rect.setAttribute('width', `${x2 - x1}`)
                rect.setAttribute('height', `${y2 - y1}`)
                rect.setAttribute('fill', '#000')
                svg.appendChild(rect)
              }
            }
            else {
              const poly = document.createElementNS(SVG_NS, 'polygon')
              const points = polygon.map(p => `${p[0]},${p[1]}`).join(' ')
              poly.setAttribute('points', points)
              poly.setAttribute('fill', '#000')
              svg.appendChild(poly)
            }
          }
          else {
            // 「文本框高亮标识」：现有高亮描边逻辑，保持不变。
            const poly = document.createElementNS(SVG_NS, 'polygon')
            const points = polygon.map(p => `${p[0]},${p[1]}`).join(' ')
            poly.setAttribute('points', points)
            poly.setAttribute('fill', `${color}22`)
            poly.setAttribute('stroke', color)
            poly.setAttribute('stroke-width', '3')
            poly.setAttribute('stroke-linejoin', 'round')
            poly.setAttribute('vector-effect', 'non-scaling-stroke')
            svg.appendChild(poly)
          }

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

      // 记录原始 src（file-preview 签名地址），供「还原原图」与重新探测使用。
      // 注意：探测成功后 img.src 会被切成 masked-image，那时再基于当前 src
      // 重新生成 masked URL 会匹配不到 file-preview 段，所以统一用原始 src。
      if (!marked.__bboxOriginalSrc)
        marked.__bboxOriginalSrc = src
      const originalSrc = marked.__bboxOriginalSrc

      if (matches.length === 0) {
        // 实体清空（清除检测结果后 refetch）：该图当前显示的若是烧录副本，
        // 还原为原图，让用户重新看到未遮盖的原始图片。
        if (marked.__bboxMaskedActive) {
          marked.__bboxMaskedActive = false
          img.src = originalSrc
        }
        return
      }

      // —— 优先级 1：烧录遮盖副本直显（所见即所得）——
      // 用一个「脱离 DOM 的探针 Image」预加载 masked 地址：只有探针确认加载
      // 成功（200 且是图片）才把【可见 img】的 src 切过去；探针失败（404 /
      // 签名失效 / 后端未重启）则完全不动可见 img 的 src（它始终是能正常显示
      // 的原图），改为走 SVG overlay 兜底。这样可见图片在任何情况下都不会
      // 出现裂图 / 空白。
      const maskedUrl = maskedImageUrl(originalSrc)
      if (maskedUrl && !marked.__bboxMaskedFailed) {
        const seq = (marked.__bboxMaskedSeq ?? 0) + 1
        marked.__bboxMaskedSeq = seq

        const probe = new Image()
        const onProbeLoad = () => {
          if (seq !== marked.__bboxMaskedSeq || cancelled)
            return
          probe.onload = null
          probe.onerror = null
          // 确认副本可用：切换可见 img 的 src（探针已缓存该图，切换即时显示）
          marked.__bboxMaskedActive = true
          img.src = maskedUrl
        }
        const onProbeError = () => {
          if (seq !== marked.__bboxMaskedSeq || cancelled)
            return
          probe.onload = null
          probe.onerror = null
          // 副本不可用：标记失败；若可见图当前是副本先还原原图，再叠加 SVG 遮盖兜底
          marked.__bboxMaskedFailed = true
          if (marked.__bboxMaskedActive) {
            marked.__bboxMaskedActive = false
            img.src = originalSrc
          }
          applyOverlay(img, matches)
        }
        probe.onload = onProbeLoad
        probe.onerror = onProbeError
        probe.src = maskedUrl
        return
      }

      applyOverlay(img, matches)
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
          if (child instanceof HTMLImageElement) {
            // 还原 img 的 display，避免污染原 Markdown 布局
            child.style.removeProperty('display')
            parent.insertBefore(child, host)
          }
        })
        host.remove()
      })
      root.querySelectorAll('img').forEach((img) => {
        const marked = img as BboxMarkedImg
        delete marked.__bboxInjected
        img.removeAttribute('data-bbox-touched')
        // 新一轮注入允许重新尝试烧录副本（比如上一轮 404 后重新检测出
        // 了实体、服务端已重烧副本；或遮盖方式切换需要按新模式重取）
        delete marked.__bboxMaskedFailed
      })
    }
  }, [bboxByUuid, maskMode])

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

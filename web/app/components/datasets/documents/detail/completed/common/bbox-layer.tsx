'use client'
import type { FC, ReactNode } from 'react'
import type { SensitiveEntity } from '@/models/datasets'
import { useEffect, useMemo, useRef } from 'react'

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

const ENTITY_COLORS: Record<string, string> = {
  人名: '#5b21b6',
  组织机构: '#15803d',
  地名: '#c2410c',
  手机号码: '#1d4ed8',
  身份证号: '#b91c1c',
  银行卡号: '#be185d',
  IP地址: '#0e7490',
  邮箱: '#4338ca',
  医疗健康: '#991b1b',
  密码: '#1f2937',
  验证码: '#7c2d12',
  令牌: '#374151',
  API密钥: '#581c87',
  其他: '#78350f',
}
const DEFAULT_COLOR = '#78350f'

function getColor(type: string): string {
  return ENTITY_COLORS[type] ?? DEFAULT_COLOR
}

function normaliseImageUrl(input: string): string {
  try {
    const u = new URL(
      input,
      typeof window !== 'undefined' ? window.location.origin : 'http://localhost',
    )
    return u.pathname
  }
  catch {
    return input.split('?')[0]
  }
}

function uuidOf(input: string): string {
  const m = /\/files\/([0-9a-fA-F-]{36})\//.exec(normaliseImageUrl(input))
  return m ? m[1] : normaliseImageUrl(input)
}

type Props = {
  entities?: SensitiveEntity[]
  children: ReactNode
  className?: string
}

export const BboxLayer: FC<Props> = ({ entities, children, className }) => {
  const wrapRef = useRef<HTMLDivElement>(null)

  // uuid -> 带 bbox 的 entities[]（不包含 image_bbox 的直接丢，画不了）
  const bboxByUuid = useMemo(() => {
    const map = new Map<string, { entity: SensitiveEntity, color: string }[]>()
    for (const e of entities ?? []) {
      if (!e.image_url)
        continue
      if (!Array.isArray(e.image_bbox) || e.image_bbox.length !== 4)
        continue
      const [x1, y1, x2, y2] = e.image_bbox as [number, number, number, number]
      // 整图兜底（后端过滤过，前端再保险一次）
      if (x1 <= 0 && y1 <= 0 && x2 >= 999 && y2 >= 999)
        continue
      // 反直觉尺寸丢弃
      if (x2 <= x1 || y2 <= y1)
        continue
      const key = uuidOf(e.image_url)
      const arr = map.get(key) ?? []
      arr.push({ entity: e, color: getColor(e.entity_type) })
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
        matches.forEach(({ entity, color }, i) => {
          const [x1, y1, x2, y2] = entity.image_bbox as [
            number,
            number,
            number,
            number,
          ]
          const left = `${(x1 / 1000) * 100}%`
          const top = `${(y1 / 1000) * 100}%`
          const width = `${((x2 - x1) / 1000) * 100}%`
          const height = `${((y2 - y1) / 1000) * 100}%`
          const box = document.createElement('div')
          box.className = `bbox bbox-${i}-${entity.entity_type}`
          box.style.position = 'absolute'
          box.style.left = left
          box.style.top = top
          box.style.width = width
          box.style.height = height
          box.style.border = `2px solid ${color}`
          box.style.backgroundColor = `${color}22`
          box.style.borderRadius = '3px'
          box.style.boxSizing = 'border-box'
          box.style.pointerEvents = 'none'
          box.style.zIndex = '3'
          box.title = `${entity.entity_type}${
            entity.prob != null ? ` · ${Math.round(entity.prob * 100)}%` : ''
          }`
          host.appendChild(box)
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
    <div
      ref={wrapRef}
      data-bbox-layer="y"
      data-bbox-target-count={bboxByUuid.size}
      className={className}
      style={{ overflow: 'visible' }}
    >
      {children}
    </div>
  )
}

export default BboxLayer

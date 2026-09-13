'use client'
import type { FC, ReactNode } from 'react'
import type { SensitiveEntity } from '@/models/datasets'
import { useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { BboxEntitiesProvider } from '@/app/components/base/image-gallery/bbox-entities-context'
import {
  bboxToPolygon,
  maskedImageUrl,
  uuidOf,
} from '@/app/components/base/image-gallery/bbox-utils'

// ===========================================================================
// 图片敏感信息遮盖层（所见即所得）：
//   不参与 Markdown renderer 的 customComponents，而是在普通 Markdown 输出
//   的图片 DOM 渲染完成后，用原生 DOM 操作把有敏感实体的 <img> 的 src
//   直接替换为后端烧录遮盖副本地址（masked-image）。
//
// 显示规则（严格隐私保护）：
//   1. 检测出敏感信息的图片（有有效 bbox 实体）：只显示遮盖图，原图绝不
//      显示。遮盖图加载失败时显示报错占位（含重试按钮），不回退原图。
//   2. 未检测出敏感信息的图片：正常显示原图。
//
// 防闪帧机制：
//   容器默认 `[&_img]:invisible`，所有图片渲染后先不可见（保留占位空间）。
//   effect 中对无实体图立即放行（visibility:visible），对有实体图设 src
//   为遮盖地址，onload 后放行。这样未遮盖原图一帧都不会绘制到屏幕上。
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
  __bboxErrorShown?: boolean
}

type Props = {
  entities?: SensitiveEntity[]
  children: ReactNode
  className?: string
}

export const BboxLayer: FC<Props> = ({ entities, children, className }) => {
  const wrapRef = useRef<HTMLDivElement>(null)
  const { t } = useTranslation()
  const errorText = t('operation.maskedImageLoadFailed', { ns: 'common' })
  const retryText = t('operation.retry', { ns: 'common' })

  // 需要遮盖的图片 uuid 集合（至少有一个带有效 bbox 的实体）
  const maskedUuids = useMemo(() => {
    const set = new Set<string>()
    for (const e of entities ?? []) {
      if (!e.image_url)
        continue
      if (bboxToPolygon(e.image_bbox) === null)
        continue
      set.add(uuidOf(e.image_url))
    }
    return set
  }, [entities])

  useEffect(() => {
    const root = wrapRef.current
    if (!root)
      return

    let cancelled = false
    const errorElements: HTMLDivElement[] = []

    // —— 报错占位：遮盖图加载失败时显示，不回退原图 ——
    const showErrorPlaceholder = (img: HTMLImageElement, originalSrc: string) => {
      const marked = img as BboxMarkedImg
      if (marked.__bboxErrorShown)
        return
      marked.__bboxErrorShown = true

      // 隐藏裂图
      img.style.visibility = 'hidden'

      const host = img.parentElement
      if (!host)
        return
      // 确保父容器可定位
      if (getComputedStyle(host).position === 'static')
        host.style.position = 'relative'

      const errDiv = document.createElement('div')
      errDiv.dataset.bboxError = 'y'
      errDiv.style.position = 'absolute'
      errDiv.style.inset = '0'
      errDiv.style.display = 'flex'
      errDiv.style.flexDirection = 'column'
      errDiv.style.alignItems = 'center'
      errDiv.style.justifyContent = 'center'
      errDiv.style.gap = '6px'
      errDiv.style.padding = '16px'
      errDiv.style.background = '#fff5f5'
      errDiv.style.border = '1px solid #fda29b'
      errDiv.style.borderRadius = '8px'
      errDiv.style.color = '#d92d20'
      errDiv.style.fontSize = '13px'
      errDiv.style.textAlign = 'center'

      const icon = document.createElement('span')
      icon.className = 'i-ri-error-warning-line'
      icon.style.fontSize = '24px'
      icon.style.color = '#f04438'
      errDiv.appendChild(icon)

      const text = document.createElement('span')
      text.textContent = errorText
      errDiv.appendChild(text)

      const retryBtn = document.createElement('button')
      retryBtn.type = 'button'
      retryBtn.textContent = retryText
      retryBtn.style.marginTop = '2px'
      retryBtn.style.padding = '4px 12px'
      retryBtn.style.border = '1px solid #d92d20'
      retryBtn.style.borderRadius = '6px'
      retryBtn.style.background = 'transparent'
      retryBtn.style.color = '#d92d20'
      retryBtn.style.cursor = 'pointer'
      retryBtn.style.fontSize = '13px'
      retryBtn.onclick = (e) => {
        e.preventDefault()
        e.stopPropagation()
        errDiv.remove()
        marked.__bboxErrorShown = false
        img.style.visibility = 'hidden'
        // 重新生成带新时间戳的遮盖地址
        const newUrl = maskedImageUrl(originalSrc)
        if (newUrl)
          img.src = newUrl
      }
      errDiv.appendChild(retryBtn)

      host.appendChild(errDiv)
      errorElements.push(errDiv)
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
      const needsMask = maskedUuids.has(imgUuid)

      // 记录原始 src（file-preview 签名地址），供还原原图与重新探测使用
      if (!marked.__bboxOriginalSrc)
        marked.__bboxOriginalSrc = src
      const originalSrc = marked.__bboxOriginalSrc

      if (!needsMask) {
        // 未检测出敏感信息：显示原图
        marked.__bboxMaskedActive = false
        img.style.visibility = 'visible'
        // 若之前显示的是遮盖副本（清除检测结果后 refetch），还原原图
        if (img.src !== originalSrc)
          img.src = originalSrc
        return
      }

      // 有敏感信息：需要打码。若当前已在显示打码图（src 含 masked-image），
      // 直接放行，不重新设 src —— 避免 refetch 时 effect 重运行导致不必要的
      // 重新请求与闪烁。
      const alreadyMasked = /\/masked-image/i.test(img.src)
      if (alreadyMasked) {
        marked.__bboxMaskedActive = true
        if (img.complete) {
          img.style.visibility = 'visible'
        }
        else {
          img.onload = () => {
            img.style.visibility = 'visible'
          }
        }
        return
      }

      // 有敏感信息：首帧直接设 src 为遮盖地址
      const maskedUrl = maskedImageUrl(originalSrc)
      if (!maskedUrl) {
        // 无法生成遮盖地址（非 file-preview 图）：报错，不显示原图
        img.style.visibility = 'hidden'
        showErrorPlaceholder(img, originalSrc)
        return
      }

      // 设好 load/error 回调后再切 src
      img.onload = () => {
        if (cancelled)
          return
        img.style.visibility = 'visible'
        marked.__bboxMaskedActive = true
      }
      img.onerror = () => {
        if (cancelled)
          return
        marked.__bboxMaskedActive = false
        showErrorPlaceholder(img, originalSrc)
      }

      img.src = maskedUrl
    }

    const imgs = Array.from(root.querySelectorAll<HTMLImageElement>('img'))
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
      errorElements.forEach(el => el.remove())
      root.querySelectorAll('[data-bbox-error="y"]').forEach(el => el.remove())
      root.querySelectorAll('img').forEach((img) => {
        const marked = img as BboxMarkedImg
        // 还原 visibility：移除 inline 样式，CSS `[&_img]:invisible` 接管
        img.style.visibility = ''
        img.onload = null
        img.onerror = null
        delete marked.__bboxInjected
        delete marked.__bboxErrorShown
        img.removeAttribute('data-bbox-touched')
        // 不还原 img.src：下一轮 effect 的 injectOne 会根据新的 needsMask 自行
        // 判断该显示打码图还是原图。提前还原成原图会让浏览器短暂绘制原图帧，
        // 造成"先打码后闪原图"的现象。
        delete marked.__bboxMaskedActive
      })
    }
  }, [maskedUuids, errorText, retryText])

  return (
    <BboxEntitiesProvider value={entities ?? null}>
      <div
        ref={wrapRef}
        data-bbox-layer="y"
        data-bbox-target-count={maskedUuids.size}
        className={`${className ?? ''} [&_img]:invisible`}
        style={{ overflow: 'visible' }}
      >
        {children}
      </div>
    </BboxEntitiesProvider>
  )
}

export default BboxLayer

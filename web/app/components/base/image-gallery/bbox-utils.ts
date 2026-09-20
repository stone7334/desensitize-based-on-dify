/**
 * 图片敏感实体 bbox 渲染的共享工具。
 *
 * 供三处使用，保证缩略图（BboxLayer）、大图预览（ImagePreview）、
 * 实体卡片文本（ImageEntityBlock）的坐标换算口径完全一致：
 *   - bboxToPolygon:  bbox → 四点多边形（0-1000 坐标系）
 *   - bboxToAABB:     bbox → 轴对齐两点（列表文本展示）
 *   - normaliseImageUrl / uuidOf: 图片 URL 归一化与 uuid 提取
 *   - maskedImageUrl: 烧录遮盖副本地址（「界面直显烧录图」所见即所得）
 *
 * 实体配色已不再由前端画框（遮盖由后端烧录进像素），高亮色表由后端
 * ``internal/image_mask/burn_in.py`` 维护。
 */
import type { SensitiveEntity } from '@/models/datasets'

/** URL 去掉 query/hash，只留 pathname（base64/相对路径原样返回）。 */
export function normaliseImageUrl(input: string): string {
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

/** 从 /files/{uuid}/file-preview 形式的 URL 提取 uuid；提取不到时返回归一化 pathname。 */
export function uuidOf(input: string): string {
  const m = /\/files\/([0-9a-fA-F-]{36})\//.exec(normaliseImageUrl(input))
  return m ? m[1] : normaliseImageUrl(input)
}

/**
 * 烧录遮盖副本（后端 PIL 直接把遮盖画进像素）的地址。
 *
 * 「界面直显烧录图（所见即所得）」用：有 bbox 实体的图片优先显示该地址，
 * 加载失败（404 = 无可用副本 / 签名失效 / 服务未就绪）时前端显示报错占位，
 * 不回退原图。
 *
 * 关键：markdown 里的 <img> 是直接请求 /files/<id>/file-preview?timestamp&nonce&sign
 * 这个「签名公开」地址（<img> 标签不带登录 Authorization 头，所以不能走 console
 * 登录接口）。这里在**原始 src 字符串上**只把路径末段 file-preview 替换成
 * masked-image，完整保留 origin（开发环境前端 :3000 / 后端 :5001 不同源时尤其
 * 重要——若改成相对路径会打到前端 dev server 上拿不到图）、路径前缀与签名 query
 * （timestamp/nonce/sign，后端签名内容与路径无关，同一套签名可直接验签）。
 * 非 file-preview 的 /files/ 图片（base64、外链、其他路径）返回 null，
 * 调用方应直接走原地址。
 *
 * 追加的 &t= 时间戳：同一 <img> 元素在遮盖方式切换 / 重新检测后会重新探测，
 * 服务端此时会按新配置重烧副本；不加时间戳浏览器认为 URL 未变化，不会重新请求。
 */
export function maskedImageUrl(input: string): string | null {
  // 仅处理 .../files/<uuid>/file-preview（绝对或相对 URL 均可）
  if (!/\/files\/[0-9a-f-]{36}\/file-preview/i.test(input))
    return null
  const replaced = input.replace(/\/file-preview/i, '/masked-image')
  const sep = replaced.includes('?') ? '&' : '?'
  return `${replaced}${sep}t=${Date.now()}`
}

/**
 * 收集"需要遮盖的图片" uuid 集合：至少有一个带有效 bbox 的实体的图。
 * BboxLayer（按 uuid 判定 needsMask）与 content 预处理（maskContentImages）
 * 共用，保证两边口径一致。
 */
export function collectMaskedUuids(entities?: SensitiveEntity[]): Set<string> {
  const set = new Set<string>()
  for (const e of entities ?? []) {
    if (!e.image_url)
      continue
    if (bboxToPolygon(e.image_bbox) === null)
      continue
    set.add(uuidOf(e.image_url))
  }
  return set
}

/**
 * 在 markdown content 字符串层面，把"有敏感实体的图片"的 file-preview 地址
 * 直接替换成 masked-image 地址（复用 maskedImageUrl 的替换规则）。
 *
 * 为什么必须在 content 层替换、不能只靠 BboxLayer 事后改 DOM：
 * 后端 get_sign_content 每次序列化都重新生成 nonce/timestamp/sign，列表
 * refetch（翻页/滚动）后 sign_content 字符串变化 → React 重渲染时会把 DOM
 * 的 img.src 写回新签名的原图地址，直接覆盖 BboxLayer 之前设置的打码地址；
 * 而 MutationObserver 不监听属性变化、effect 依赖（entities）也未变化，
 * 原图从此裸奔。在 content 层替换后，React 渲染出来的 src 天生就是打码
 * 地址，重渲染写回的也永远是打码地址，签名怎么刷新都不会闪原图。
 */
export function maskContentImages(content: string, maskedUuids: Set<string>): string {
  if (!content || maskedUuids.size === 0)
    return content
  // URL 尾部一直吃到 markdown 链接右括号/引号/空白/反斜杠转义为止，
  // 连同签名 query（?timestamp=...&nonce=...&sign=...）一起作为整体替换
  return content.replace(
    /\/files\/([0-9a-f-]{36})\/file-preview[^)"'\s\\]*/gi,
    (match, uuid: string) => {
      if (!maskedUuids.has(uuid))
        return match
      const replaced = match.replace(/\/file-preview/i, '/masked-image')
      const sep = replaced.includes('?') ? '&' : '?'
      return `${replaced}${sep}t=${Date.now()}`
    },
  )
}

/**
 * bbox 归一化为四点多边形 [[x,y], [x,y], [x,y], [x,y]]（0-1000 坐标系）。
 * 支持：
 *   - VL 模式:  [x1, y1, x2, y2]                     （轴对齐两点，展开为四点矩形）
 *   - OCR 模式: [[x1,y1], [x2,y2], [x3,y3], [x4,y4]] （四点梯形，原样返回）
 * 无法解析、退化框、整图框（VL 2B 返回证件级大框）一律返回 null。
 */
export function bboxToPolygon(bbox: SensitiveEntity['image_bbox']): number[][] | null {
  if (!Array.isArray(bbox))
    return null
  if (bbox.length === 4 && typeof (bbox[0] as unknown) === 'number') {
    const [x1, y1, x2, y2] = bbox as [number, number, number, number]
    if (x2 <= x1 || y2 <= y1)
      return null
    // 整图框：VL 小模型对证件所有字段只返回同一个证件级 bbox，画出来等于盖满整张图
    if (x1 <= 0 && y1 <= 0 && x2 >= 999 && y2 >= 999)
      return null
    return [[x1, y1], [x2, y1], [x2, y2], [x1, y2]]
  }
  if (bbox.length === 4 && Array.isArray(bbox[0])) {
    const pts = bbox as number[][]
    if (pts.some(p => !Array.isArray(p) || p.length !== 2))
      return null
    return pts
  }
  return null
}

/**
 * bbox 归一化为轴对齐 [x1, y1, x2, y2]（0-1000 坐标系），用于列表文本展示。
 * 无法解析时返回 null。
 */
export function bboxToAABB(bbox: SensitiveEntity['image_bbox']): [number, number, number, number] | null {
  if (!Array.isArray(bbox))
    return null
  if (bbox.length === 4 && typeof (bbox[0] as unknown) === 'number')
    return bbox as [number, number, number, number]
  if (bbox.length === 4 && Array.isArray(bbox[0])) {
    const pts = bbox as number[][]
    if (pts.some(p => !Array.isArray(p) || p.length !== 2))
      return null
    const xs = pts.map(p => p[0])
    const ys = pts.map(p => p[1])
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
  }
  return null
}

/**
 * 从 OCR 逐字符框（image_char_bboxes: [[x1,y1,x2,y2], ...]）计算并集 AABB。
 * 当 OCR 实体的 image_bbox 为 None（跨行/无法对齐行）时，用所有字符框的
 * 并集作为字段级高亮区域，避免回退到整段闪烁。
 */
export function charBboxesToAABB(charBboxes: SensitiveEntity['image_char_bboxes']): [number, number, number, number] | null {
  if (!Array.isArray(charBboxes) || charBboxes.length === 0)
    return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const box of charBboxes) {
    if (!Array.isArray(box) || box.length !== 4)
      continue
    const [x1, y1, x2, y2] = box as [number, number, number, number]
    if (x2 <= x1 || y2 <= y1)
      continue
    minX = Math.min(minX, x1)
    minY = Math.min(minY, y1)
    maxX = Math.max(maxX, x2)
    maxY = Math.max(maxY, y2)
  }
  if (minX === Infinity)
    return null
  return [minX, minY, maxX, maxY]
}

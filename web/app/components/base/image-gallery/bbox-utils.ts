/**
 * 图片敏感实体 bbox 渲染的共享工具。
 *
 * 供三处使用，保证缩略图（BboxLayer）、大图预览（ImagePreview）、
 * 实体卡片列表（EntityCard）的配色与坐标换算口径完全一致：
 *   - getEntityColor: 实体类型 → 框线/标签主色
 *   - bboxToPolygon:  bbox → 四点多边形（SVG polygon 渲染）
 *   - bboxToAABB:     bbox → 轴对齐两点（列表文本展示）
 *   - normaliseImageUrl / uuidOf: 图片 URL 归一化与 uuid 提取
 *   - maskedImageUrl: 烧录遮盖副本地址（「界面直显烧录图」所见即所得）
 */
import type { SensitiveEntity } from '@/models/datasets'
import { useEffect, useState } from 'react'
import { fetchCodeDictionary } from '@/service/knowledge/ner'

// 实体类型 → 主色（红框描边、大图框线、实体卡片标签文字共用同一色相）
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

export function getEntityColor(type: string): string {
  return ENTITY_COLORS[type] ?? DEFAULT_COLOR
}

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
 * 加载失败（404 = 无可用副本 / 签名失效 / 服务未就绪）时回退原图 + SVG overlay。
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

// ===========================================================================
// 「黑色方块遮盖」（imgmaskmode=blackout）共享逻辑：
//   useMaskMode  读取设置页「图片敏感信息遮盖方式」数据字典（全局配置，
//                与图像检测模型设置页共用同一接口），默认 highlight。
//   pickMaskRects 遮盖范围规则（实验阶段）：身份证号只遮最后 4 个字符，
//                其他类型遮全部命中字符；无逐字数据返回 null，调用方回退
//                整框填黑。缩略图（BboxLayer）与大图预览（ImagePreview）
//                共用，保证口径一致；后续自定义遮盖规则只改本函数。
// ===========================================================================

export type MaskMode = 'highlight' | 'blackout'

export function useMaskMode(): MaskMode {
  const [maskMode, setMaskMode] = useState<MaskMode>('highlight')
  useEffect(() => {
    let cancelled = false
    fetchCodeDictionary('imgmaskmode')
      .then((res) => {
        if (cancelled)
          return
        if (res?.entries?.[0]?.code_name === 'blackout')
          setMaskMode('blackout')
      })
      .catch(() => null)
    return () => {
      cancelled = true
    }
  }, [])
  return maskMode
}

export function pickMaskRects(entity: SensitiveEntity): [number, number, number, number][] | null {
  const chars = entity.image_char_bboxes
  if (chars && chars.length > 0) {
    if (entity.entity_type === '身份证号')
      return chars.slice(-4)
    return chars
  }
  return null
}

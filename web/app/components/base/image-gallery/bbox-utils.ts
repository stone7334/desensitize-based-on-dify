/**
 * 图片敏感实体 bbox 渲染的共享工具。
 *
 * 供三处使用，保证缩略图（BboxLayer）、大图预览（ImagePreview）、
 * 实体卡片列表（EntityCard）的配色与坐标换算口径完全一致：
 *   - getEntityColor: 实体类型 → 框线/标签主色
 *   - bboxToPolygon:  bbox → 四点多边形（SVG polygon 渲染）
 *   - bboxToAABB:     bbox → 轴对齐两点（列表文本展示）
 *   - normaliseImageUrl / uuidOf: 图片 URL 归一化与 uuid 提取
 */
import type { SensitiveEntity } from '@/models/datasets'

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

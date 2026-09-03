'use client'
import type { SensitiveEntity } from '@/models/datasets'
import { createContext, useContext } from 'react'

/**
 * 图片敏感实体 Context。
 *
 * 由业务层（文档详情的 BboxLayer）在渲染 Markdown 前通过 Provider 注入，
 * base 层的 ImageGallery 消费后传给 ImagePreview，在大图预览上叠加红框。
 *
 * Context 定义放在 base 层，避免 base/image-gallery 反向 import
 * datasets 业务模块（依赖方向必须是 business → base，不能反过来）。
 */
export const BboxEntitiesContext = createContext<SensitiveEntity[] | null>(null)

export const BboxEntitiesProvider = BboxEntitiesContext.Provider

export const useBboxEntities = () => useContext(BboxEntitiesContext)

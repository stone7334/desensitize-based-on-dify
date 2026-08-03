'use client'
import type { FC } from 'react'
import { cn } from '@langgenius/dify-ui/cn'
import useTheme from '@/hooks/use-theme'
import { basePath } from '@/utils/var'

export type LogoStyle = 'default' | 'monochromeWhite'

// logo 路径置空，隐藏 logo 显示；替换回原有路径即可恢复
export const logoPathMap: Record<LogoStyle, string> = {
  default: '', // 原值: '/logo/logo.svg'
  monochromeWhite: '', // 原值: '/logo/logo-monochrome-white.svg'
}

export type LogoSize = 'large' | 'medium' | 'small'

export const logoSizeMap: Record<LogoSize, string> = {
  large: 'w-16 h-7',
  medium: 'w-12 h-[22px]',
  small: 'w-9 h-4',
}

type DifyLogoProps = {
  style?: LogoStyle
  size?: LogoSize
  className?: string
  alt?: string
}

const DifyLogo: FC<DifyLogoProps> = ({
  style = 'default',
  size = 'medium',
  className,
  alt = 'Dify logo',
}) => {
  const { theme } = useTheme()
  const themedStyle = (theme === 'dark' && style === 'default') ? 'monochromeWhite' : style

  const src = logoPathMap[themedStyle]
  if (!src)
    return null

  return (
    <img
      src={`${basePath}${src}`}
      className={cn('block object-contain', logoSizeMap[size], className)}
      alt={alt}
    />
  )
}

export default DifyLogo

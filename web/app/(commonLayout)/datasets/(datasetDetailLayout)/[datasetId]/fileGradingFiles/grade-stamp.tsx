'use client'
import type { FC } from 'react'
import type { FileGrade } from '@/service/knowledge/file-grading'
import { useId } from 'react'

// Stamp ink colors follow the grade palette of the analysis page (slightly
// deepened so the stamp reads like real ink on white paper).
const GRADE_STAMP_COLORS: Record<FileGrade, string> = {
  'PL4': '#dc2626',
  'PL3-3': '#ea580c',
  'PL3-2': '#d97706',
  'PL3-1': '#2563eb',
  'PL2': '#16a34a',
  'PL1': '#6b7280',
}

type GradeStampProps = {
  grade: FileGrade
  /** Arc text around the ring, e.g. 敏感信息定级 · FILE GRADING · */
  arcText: string
  size?: number
  className?: string
}

/**
 * Circular grading seal: double outer ring, arc text via textPath, big grade
 * in the middle, tilted -8deg with a light distressed-ink texture.
 */
const GradeStamp: FC<GradeStampProps> = ({ grade, arcText, size = 168, className }) => {
  const stampId = useId().replace(/[^a-z0-9]/gi, '')
  const arcId = `grade-stamp-arc-${stampId}`
  const roughId = `grade-stamp-rough-${stampId}`
  const color = GRADE_STAMP_COLORS[grade]
  // PL3-3 / PL3-2 / PL3-1 are 5 chars — shrink the center text a bit.
  const gradeFontSize = grade.length > 3 ? 30 : 40

  return (
    <svg
      viewBox="0 0 200 200"
      width={size}
      height={size}
      className={className}
      style={{ transform: 'rotate(-8deg)' }}
      role="img"
      aria-label={grade}
    >
      <defs>
        <path
          id={arcId}
          d="M 100,100 m -66,0 a 66,66 0 1,1 132,0 a 66,66 0 1,1 -132,0"
          fill="none"
        />
        <filter id={roughId}>
          <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" result="noise" />
          <feDisplacementMap in="SourceGraphic" in2="noise" scale="2.2" />
        </filter>
      </defs>
      <g filter={`url(#${roughId})`} opacity="0.92">
        <circle cx="100" cy="100" r="92" fill="none" stroke={color} strokeWidth="4" />
        <circle cx="100" cy="100" r="82" fill="none" stroke={color} strokeWidth="1.5" />
        <text fill={color} fontSize="12.5" fontWeight="600" letterSpacing="3.5">
          <textPath href={`#${arcId}`} startOffset="0">
            {arcText}
          </textPath>
        </text>
        <text
          x="100"
          y="100"
          textAnchor="middle"
          dominantBaseline="central"
          fill={color}
          fontSize={gradeFontSize}
          fontWeight="800"
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
          letterSpacing="1"
        >
          {grade}
        </text>
        {/* inner ticks above/below the grade, like a real seal */}
        <line x1="56" y1="66" x2="144" y2="66" stroke={color} strokeWidth="1" opacity="0.6" />
        <line x1="56" y1="134" x2="144" y2="134" stroke={color} strokeWidth="1" opacity="0.6" />
      </g>
    </svg>
  )
}

export default GradeStamp

'use client'
import type { FC, ReactNode } from 'react'
import type { DirectoryEntry } from '@/service/knowledge/ner'
import { cn } from '@langgenius/dify-ui/cn'
import { Dialog, DialogContent, DialogTitle } from '@langgenius/dify-ui/dialog'
import { Input } from '@langgenius/dify-ui/input'
import { Radio } from '@langgenius/dify-ui/radio'
import { RadioGroup } from '@langgenius/dify-ui/radio-group'
import { Switch } from '@langgenius/dify-ui/switch'
import { Textarea } from '@langgenius/dify-ui/textarea'
import { useCallback, useEffect, useState } from 'react'
import { browseDirectories } from '@/service/knowledge/ner'

// 以下样式与设置页（dataset settings form）保持一致：分组标题在卡片外、卡片细边框、两列字段行
export const FieldRow: FC<{
  label: ReactNode
  hint?: ReactNode
  children: ReactNode
  className?: string
}> = ({ label, hint, children, className }) => (
  <div className={cn('flex gap-x-1 [&:not(:first-child)]:mt-4', className)}>
    <div className="w-[200px] shrink-0 pt-1 system-sm-regular text-text-secondary">{label}</div>
    <div className="min-w-0 grow">
      {children}
      {!!hint && <div className="mt-1 text-[11px] leading-4 text-text-tertiary">{hint}</div>}
    </div>
  </div>
)

export const EditorCard: FC<{
  title: ReactNode
  description?: ReactNode
  icon?: string
  children: ReactNode
}> = ({ title, description, icon = 'i-ri-settings-3-line', children }) => (
  <section>
    <div className="-ml-6 flex items-center gap-x-2 system-md-semibold leading-none text-text-secondary">
      <i className={cn(icon, 'size-4 shrink-0 text-text-secondary')} />
      {title}
    </div>
    {!!description && <div className="mt-1.5 text-xs leading-5 text-text-tertiary">{description}</div>}
    <div className="mt-2 rounded-xl border-[0.5px] border-divider-deep bg-components-panel-bg-blur px-4 pt-4 pb-3 shadow-xs">
      {children}
    </div>
  </section>
)

export const TextInput: FC<{
  value: string
  onChange: (value: string) => void
  placeholder?: string
  className?: string
  disabled?: boolean
  maxLength?: number
}> = ({ value, onChange, placeholder, className, disabled, maxLength }) => (
  <Input
    value={value}
    onChange={e => onChange(e.target.value)}
    placeholder={placeholder}
    className={className}
    disabled={disabled}
    maxLength={maxLength}
  />
)

export const NumberInput: FC<{
  value: number
  onChange: (value: number) => void
  min?: number
  max?: number
  step?: number
  suffix?: string
  disabled?: boolean
  className?: string
  errorText?: string
}> = ({ value, onChange, min, max, step = 1, suffix, disabled, className, errorText }) => {
  const [text, setText] = useState(String(value))
  const [prevValue, setPrevValue] = useState(value)
  if (value !== prevValue) {
    setPrevValue(value)
    if (text.trim() === '' || Number(text) !== value)
      setText(String(value))
  }

  const parsed = Number(text)
  const valid = text.trim() !== ''
    && Number.isFinite(parsed)
    && (min === undefined || parsed >= min)
    && (max === undefined || parsed <= max)

  const handleChange = (raw: string) => {
    setText(raw)
    const next = Number(raw)
    if (raw.trim() !== ''
      && Number.isFinite(next)
      && (min === undefined || next >= min)
      && (max === undefined || next <= max)) {
      onChange(next)
    }
  }

  const handleBlur = () => {
    if (valid || text.trim() === '')
      return
    const next = Number(text)
    if (!Number.isFinite(next))
      return
    const clamped = Math.min(max ?? next, Math.max(min ?? next, next))
    onChange(clamped)
    setText(String(clamped))
  }

  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-2">
        <Input
          type="number"
          className={cn('h-7 w-28 text-xs', className)}
          value={text}
          min={min}
          max={max}
          step={step}
          disabled={disabled}
          onChange={e => handleChange(e.target.value)}
          onBlur={handleBlur}
        />
        {!!suffix && <span className="text-[11px] text-text-tertiary">{suffix}</span>}
      </div>
      {!!errorText && !valid && (
        <p className="mt-1 text-[11px] text-text-destructive">{errorText}</p>
      )}
    </div>
  )
}

export const SwitchInput: FC<{
  checked: boolean
  onChange: (value: boolean) => void
  disabled?: boolean
  label?: ReactNode
}> = ({ checked, onChange, disabled, label }) => (
  <div className="flex items-center gap-2">
    <Switch checked={checked} onCheckedChange={onChange} disabled={disabled} />
    {label && <span className="text-xs leading-5 text-text-tertiary">{label}</span>}
  </div>
)

export const TextAreaInput: FC<{
  value: string
  onChange: (value: string) => void
  rows?: number
  placeholder?: string
  disabled?: boolean
  className?: string
  maxLength?: number
}> = ({ value, onChange, rows = 4, placeholder, disabled, className, maxLength }) => (
  <Textarea
    value={value}
    onValueChange={onChange}
    rows={rows}
    placeholder={placeholder}
    disabled={disabled}
    className={cn('w-full resize-y text-xs', className)}
    maxLength={maxLength}
  />
)

export type RadioOption = {
  value: string
  label: ReactNode
  description?: ReactNode
  disabled?: boolean
}

export const RadioRow: FC<{
  value: string
  onChange: (value: string) => void
  options: RadioOption[]
  disabled?: boolean
  className?: string
}> = ({ value, onChange, options, disabled, className }) => (
  <RadioGroup value={value} onValueChange={onChange} disabled={disabled} className={cn('flex w-full flex-col items-start gap-y-3', className)}>
    {options.map((option) => {
      const optionDisabled = disabled || option.disabled
      return (
        <label
          key={option.value}
          className={cn('flex w-full flex-col gap-0.5', optionDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer')}
        >
          <div className="flex items-center gap-1.5">
            <Radio value={option.value} disabled={optionDisabled} />
            <span className="text-sm">{option.label}</span>
          </div>
          {!!option.description && (
            <span className="pl-[22px] text-xs leading-5 break-all text-text-tertiary">{option.description}</span>
          )}
        </label>
      )
    })}
  </RadioGroup>
)

export const InlineSelect: FC<{
  value: string
  onChange: (value: string) => void
  options: { value: string, label: string }[]
  disabled?: boolean
  className?: string
}> = ({ value, onChange, options, disabled, className }) => (
  <select
    value={value}
    onChange={e => onChange(e.target.value)}
    disabled={disabled}
    className={cn(
      'h-8 w-[200px] rounded-md border border-divider-deep bg-components-input-bg-normal px-2 text-xs text-text-primary focus:border-components-input-border-active focus:outline-none disabled:cursor-not-allowed disabled:opacity-50',
      className,
    )}
  >
    {options.map(option => (
      <option key={option.value} value={option.value}>{option.label}</option>
    ))}
  </select>
)

export const NoticeBanner: FC<{ children: ReactNode, tone?: 'info' | 'warning' }> = ({ children, tone = 'info' }) => (
  <div
    className={cn(
      'rounded-lg border-[0.5px] px-3 py-2 text-xs leading-5',
      tone === 'warning'
        ? 'border-util-colors-orange-orange-500/30 bg-util-colors-orange-orange-500/10 text-util-colors-orange-orange-700'
        : 'border-divider-deep bg-components-panel-bg-blur text-text-tertiary',
    )}
  >
    {children}
  </div>
)

type DirPickerState = {
  current: string
  parent: string | null
  directories: DirectoryEntry[]
  loading: boolean
  error: string
}

// 照抄设置页的“模型目录输入 + 目录存在性提示 + “…”目录选择弹窗”交互，
// 供 RaNER 模型目录、OCR 模型目录、人像模型目录、音频模型根目录共用。
export const DirectoryField: FC<{
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  maxLength?: number
  restartHint?: ReactNode
  pickerTitle: string
  className?: string
}> = ({ value, onChange, disabled, maxLength = 500, restartHint, pickerTitle, className }) => {
  const [exists, setExists] = useState(true)
  const [dirPicker, setDirPicker] = useState<DirPickerState | null>(null)

  useEffect(() => {
    if (!value)
      return
    let cancelled = false
    const timer = setTimeout(() => {
      browseDirectories(value)
        .then(() => {
          if (!cancelled)
            setExists(true)
        })
        .catch(() => {
          if (!cancelled)
            setExists(false)
        })
    }, 300)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [value])

  const loadDirectories = useCallback((path: string) => {
    setDirPicker({ current: path, parent: null, directories: [], loading: true, error: '' })
    browseDirectories(path)
      .then(res => setDirPicker({ current: res.current, parent: res.parent, directories: res.directories, loading: false, error: '' }))
      .catch((e) => {
        setDirPicker(prev => prev
          ? { ...prev, loading: false, error: (e as Error).message || '读取目录失败' }
          : prev)
      })
  }, [])

  const openDirPicker = () => {
    setDirPicker({ current: value, parent: null, directories: [], loading: true, error: '' })
    browseDirectories(value || '')
      .then(res => setDirPicker({ current: res.current, parent: res.parent, directories: res.directories, loading: false, error: '' }))
      .catch(() => {
        // 配置的目录可能尚不存在，回退到磁盘列表
        browseDirectories('')
          .then(res => setDirPicker({ current: res.current, parent: res.parent, directories: res.directories, loading: false, error: '' }))
          .catch((e) => {
            setDirPicker(prev => prev
              ? { ...prev, loading: false, error: (e as Error).message || '读取目录失败' }
              : prev)
          })
      })
  }

  const handleChoose = () => {
    if (!dirPicker?.current)
      return
    onChange(dirPicker.current)
    setExists(true)
    setDirPicker(null)
  }

  return (
    <div className={cn('flex flex-col gap-1', className)}>
      <div className="flex items-center gap-2">
        <Input
          value={value}
          title={value}
          onChange={e => onChange(e.target.value)}
          disabled={disabled}
          maxLength={maxLength}
          className="grow font-mono text-xs"
        />
        {!!value && !exists && (
          <span className="shrink-0 text-xs text-text-warning">目录不存在</span>
        )}
        <button
          type="button"
          title="选择目录"
          disabled={disabled}
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            openDirPicker()
          }}
          className="h-8 w-8 shrink-0 rounded-md border-[0.5px] border-divider-deep bg-components-panel-bg text-sm text-text-secondary hover:bg-state-base-hover disabled:cursor-not-allowed disabled:opacity-50"
        >
          …
        </button>
      </div>
      {!!restartHint && <div className="text-xs leading-5 text-text-tertiary">{restartHint}</div>}

      <Dialog
        open={!!dirPicker}
        onOpenChange={(open) => {
          if (!open)
            setDirPicker(null)
        }}
      >
        <DialogContent className="relative w-[640px] rounded-xl border border-components-panel-border bg-components-panel-bg">
          <DialogTitle className="flex items-center justify-between border-b border-components-panel-border px-5 py-3 text-base font-semibold text-text-primary">
            <span>{pickerTitle}</span>
            <button
              type="button"
              onClick={() => setDirPicker(null)}
              className="flex h-6 w-6 items-center justify-center rounded-md text-text-tertiary hover:bg-state-base-hover hover:text-text-primary"
              aria-label="关闭"
            >
              <i className="i-ri-close-line size-4" />
            </button>
          </DialogTitle>
          <div className="px-5 py-4">
            <div className="flex items-center gap-x-2">
              <button
                type="button"
                disabled={!dirPicker?.parent}
                onClick={() => dirPicker && dirPicker.parent && loadDirectories(dirPicker.parent)}
                className="shrink-0 rounded-md border-[0.5px] border-divider-deep px-2 py-1 text-xs text-text-secondary hover:bg-state-base-hover disabled:cursor-not-allowed disabled:opacity-40"
              >
                上一级
              </button>
              <span
                className="truncate font-mono text-xs text-text-tertiary"
                title={dirPicker?.current || ''}
              >
                {dirPicker?.current || '选择磁盘'}
              </span>
            </div>
            <div className="mt-2 h-[320px] overflow-y-auto rounded-lg border border-divider-deep">
              {dirPicker?.loading && <div className="p-4 text-xs text-text-tertiary">加载中…</div>}
              {!dirPicker?.loading && dirPicker?.error && (
                <div className="p-4 text-xs text-text-warning">{dirPicker.error}</div>
              )}
              {!dirPicker?.loading && !dirPicker?.error && dirPicker?.directories.length === 0 && (
                <div className="p-4 text-xs text-text-tertiary">该目录下没有子目录</div>
              )}
              {!dirPicker?.loading && !dirPicker?.error && dirPicker?.directories.map(entry => (
                <button
                  key={entry.path}
                  type="button"
                  onClick={() => loadDirectories(entry.path)}
                  className="flex w-full items-center gap-x-2 border-b border-divider-subtle px-3 py-2 text-left text-xs text-text-secondary last:border-b-0 hover:bg-state-base-hover"
                >
                  <i className="i-ri-folder-line size-4 shrink-0 text-text-tertiary" />
                  <span className="truncate">{entry.name}</span>
                </button>
              ))}
            </div>
            <div className="mt-3 flex justify-end gap-x-2">
              <button
                type="button"
                onClick={() => setDirPicker(null)}
                className="rounded-md border-[0.5px] border-divider-deep px-3 py-1 text-xs text-text-secondary hover:bg-state-base-hover"
              >
                取消
              </button>
              <button
                type="button"
                disabled={!dirPicker?.current || dirPicker?.loading}
                onClick={handleChoose}
                className="rounded-md bg-primary-600 px-3 py-1 text-xs font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-gray-300"
              >
                选择当前目录
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

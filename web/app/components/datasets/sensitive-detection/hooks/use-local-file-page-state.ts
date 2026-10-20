import { useCallback, useEffect, useState } from 'react'

type PersistedState = {
  selectedPaths: string[]
  currentPath: string
  expandedFolders: string[]
}

function loadPersistedState(storageKey: string): Partial<PersistedState> {
  if (typeof window === 'undefined')
    return {}
  try {
    const raw = localStorage.getItem(storageKey)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null)
        return parsed as Partial<PersistedState>
    }
  }
  catch {}
  return {}
}

export function useLocalFilePageState(defaultRootPath = '', storageKey?: string, defaultLimit = 50) {
  const persisted = storageKey ? loadPersistedState(storageKey) : {}

  const [currentPath, setCurrentPath] = useState<string>(
    persisted.currentPath ?? defaultRootPath,
  )

  const [currPage, setCurrPage] = useState<number>(0) // 0-based
  const [limit, setLimit] = useState<number>(defaultLimit)

  const [selectedPaths, setSelectedPaths] = useState<string[]>(
    persisted.selectedPaths ?? [],
  )

  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(
    () => new Set(persisted.expandedFolders ?? []),
  )

  const [isDetecting, setIsDetecting] = useState<boolean>(false)

  useEffect(() => {
    if (!storageKey)
      return
    try {
      const state: PersistedState = {
        selectedPaths,
        currentPath,
        expandedFolders: Array.from(expandedFolders),
      }
      localStorage.setItem(storageKey, JSON.stringify(state))
    }
    catch {}
  }, [selectedPaths, currentPath, expandedFolders, storageKey])

  const updateCurrentPath = useCallback((nextPath: string) => {
    setCurrentPath((prev) => {
      if (prev === nextPath)
        return prev
      setCurrPage(0)
      return nextPath
    })
  }, [])

  const handlePageChange = useCallback((newPageZeroBased: number) => {
    setCurrPage(newPageZeroBased)
  }, [])

  const handleLimitChange = useCallback((newLimit: number) => {
    setLimit(newLimit)
    setCurrPage(0)
  }, [])

  const toggleFolderExpanded = useCallback((folderPath: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev)
      if (next.has(folderPath))
        next.delete(folderPath)
      else
        next.add(folderPath)
      return next
    })
  }, [])

  // The directory remembered in localStorage was renamed/moved on disk and
  // the browse endpoint now 404s on mount. Reset to the drive-root view and
  // drop selections/expansions pointing at the stale path so the page
  // recovers instead of staying stuck on the error.
  const resetInvalidLocalState = useCallback(() => {
    setCurrentPath('')
    setCurrPage(0)
    setSelectedPaths([])
    setExpandedFolders(new Set())
  }, [])

  return {
    currentPath,
    setCurrentPath: updateCurrentPath,
    currPage,
    limit,
    handlePageChange,
    handleLimitChange,
    selectedPaths,
    setSelectedPaths,
    expandedFolders,
    toggleFolderExpanded,
    resetInvalidLocalState,
    isDetecting,
    setIsDetecting,
  }
}

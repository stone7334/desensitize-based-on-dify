import { useCallback, useState } from 'react'

export function useLocalFilePageState(defaultRootPath = '') {
  const [currentPath, setCurrentPath] = useState<string>(defaultRootPath)

  const [currPage, setCurrPage] = useState<number>(0) // 0-based
  const [limit, setLimit] = useState<number>(10)

  const [selectedPaths, setSelectedPaths] = useState<string[]>([])

  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set())

  const [isDetecting, setIsDetecting] = useState<boolean>(false)

  const updateCurrentPath = useCallback((nextPath: string) => {
    setCurrentPath((prev) => {
      if (prev === nextPath)
        return prev
      setSelectedPaths([])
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
    isDetecting,
    setIsDetecting,
  }
}

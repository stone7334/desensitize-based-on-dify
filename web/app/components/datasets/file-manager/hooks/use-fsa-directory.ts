'use client'
import { useCallback, useState } from 'react'

/** Detect File System Access API support (Chrome 86+, Edge 86+). */
export function supportsFSADirectoryPicker(): boolean {
  if (typeof window === 'undefined')
    return false
  // showDirectoryPicker is also an HTTPS-only feature.
  return typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function'
}

/** One resolved entry from a local directory tree. */
export type DirectoryTreeEntry = {
  /** Relative path *under* the user-picked root.  [] means directly inside the root. */
  pathParts: string[]
  /**
   * Only set when ``kind === 'file'``.  The File object carries its own ``webkitRelativePath``
   *  which we patch here so downstream code that reads that attribute still works — the
   *  existing enqueue logic keys off it to determine which server folder to upload into.
   */
  file?: File
  kind: 'file' | 'directory'
}

type FSAEntry = {
  kind: 'file' | 'directory'
  name: string
  getFile: () => Promise<File>
  entries: () => AsyncIterable<[string, FSAEntry]>
}

/** Hard limits so a pathological tree (junction/symlink cycle) always terminates. */
const MAX_DEPTH = 48
const MAX_FILES = 20000

/** Recursively walk an FSA DirectoryHandle and produce every file + empty directory. */
async function walkFSADirectory(
  handle: unknown,
  ancestors: string[],
  rootName: string,
  filesCollector: File[],
  dirPathCollector: string[][],
  seenHandles: WeakSet<object>,
  seenFingerprints: Set<string>,
): Promise<void> {
  const dir = handle as FSAEntry
  // Identity-based guard: catches the same JS handle revisited (cheap case).
  if (seenHandles.has(dir as unknown as object))
    return
  seenHandles.add(dir as unknown as object)
  // Depth cap: a symlink cycle produces ever-deeper paths, so identity alone
  // is not enough — Chrome hands out fresh wrapper objects per traversal.
  if (ancestors.length > MAX_DEPTH)
    return
  if (filesCollector.length >= MAX_FILES)
    return

  const childPaths: string[][] = []

  for await (const [name, child] of dir.entries()) {
    if (filesCollector.length >= MAX_FILES)
      return
    if (child.kind === 'directory') {
      const subPath = [...ancestors, name]
      childPaths.push(subPath)
      await walkFSADirectory(
        child,
        subPath,
        rootName,
        filesCollector,
        dirPathCollector,
        seenHandles,
        seenFingerprints,
      )
    }
    else if (child.kind === 'file') {
      const file = await child.getFile()
      // Content fingerprint dedup: a Windows junction/symlink cycle reaches
      // the SAME physical file through many synthetic paths.  Name+size+mtime
      // is identical for every alias, so we keep the first and drop the rest.
      // This is what stops a single file from being collected ~500 times.
      const fingerprint = `${file.name}|${file.size}|${file.lastModified}`
      if (seenFingerprints.has(fingerprint))
        continue
      seenFingerprints.add(fingerprint)

      const fullPath = [rootName, ...ancestors, file.name].join('/')
      Object.defineProperty(file, 'webkitRelativePath', {
        value: fullPath,
        writable: true,
        configurable: true,
      })
      filesCollector.push(file)
    }
  }

  if (childPaths.length === 0) {
    dirPathCollector.push([rootName, ...ancestors])
  }
}

/**
 * Open a system directory picker (FSA) and return every file plus the set of
 * empty sub-directories.  Files get a synthesized ``webkitRelativePath`` so
 * they can be handed to the existing queue without further changes.
 *
 * Returns ``null`` if the user cancels the picker.
 */
export function useFSADirectory() {
  const [picking, setPicking] = useState(false)

  const pickDirectory = useCallback(async (): Promise<{ files: File[], emptyDirs: string[][] } | null> => {
    if (!supportsFSADirectoryPicker())
      return null
    setPicking(true)
    try {
      const handle: unknown = await (window as unknown as { showDirectoryPicker: () => Promise<unknown> }).showDirectoryPicker()
      // Duck-typed root directory handle
      const root = handle as FSAEntry
      const rootName = root.name ?? 'root'

      const files: File[] = []
      const emptyDirs: string[][] = []
      await walkFSADirectory(root, [], rootName, files, emptyDirs, new WeakSet(), new Set())

      return { files, emptyDirs }
    }
    catch (e: unknown) {
      if ((e as { name?: string })?.name === 'AbortError')
        return null
      throw e
    }
    finally {
      setPicking(false)
    }
  }, [])

  return { picking, pickDirectory, supported: supportsFSADirectoryPicker() }
}

'use client'
/**
 * Global upload pump — a module-level singleton that owns the upload queue.
 *
 * Design (replaces the old per-page use-upload-queue hook):
 *  • The 上传历史 page (backend session table) is the SINGLE source of truth
 *    for queue state — 排队中/上传中/暂停/失败/成功 all come from sessions.
 *  • This module only holds the in-memory File handles and drives the actual
 *    chunked uploads.  Because it lives at module scope it survives SPA route
 *    changes: users can leave the file-manager page mid-upload and come back.
 *  • Every file gets a session pre-created at submit time, so it shows up in
 *    上传历史 immediately as 排队中.
 *  • The pump re-syncs with the backend (resume) before sending chunks, so
 *    stale local entries self-heal instead of erroring.
 */
import type { NameConflictItem, NameConflictPolicy } from '@/service/knowledge/file-manager'
import { toast } from '@langgenius/dify-ui/toast'
import {
  checkNameConflicts,
  ensureFolderPath,
  failUpload,
  fetchAllowedExtensions,
  fetchUploadSessions,
  initUpload,
  mergeUpload,
  resumeUpload,
  uploadChunk,
} from '@/service/knowledge/file-manager'

const CHUNK_SIZE = 4 * 1024 * 1024 // 4 MB per chunk
/** A queued session (PENDING on the backend) with no in-memory File after this long is orphaned. */
const ORPHAN_TTL_MS = 5 * 60 * 1000
const INIT_CONCURRENCY = 8

type PoolEntry = {
  datasetId: string
  file: File
  folderId: string | null
  totalChunks: number
  fileHash: string
  paused: boolean
  /** Same-name handling chosen for this batch, applied at merge time. */
  conflictPolicy: NameConflictPolicy
}

// ---------------------------------------------------------------------------
// module state
// ---------------------------------------------------------------------------

const pool = new Map<string, PoolEntry>() // sessionId -> entry
let pumping = false
let currentSessionId: string | null = null
let abortController: AbortController | null = null
let submitting = false
let allowedExts: Set<string> | null = null
let allowedExtsDatasetId: string | null = null
// Current run progress (module-level so it survives page switches).
let runTotal = 0
let runDone = 0
const listeners = new Set<() => void>()

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function notify() {
  listeners.forEach((fn) => {
    try {
      fn()
    }
    catch {
      // listener errors must never break the pump
    }
  })
}

export function onPumpChange(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function isPumping(): boolean {
  return pumping
}

export function activeUploadCount(): number {
  return Array.from(pool.values()).filter(e => !e.paused).length
}

export type UploadProgress = {
  /** 1-based index of the file currently being uploaded. */
  current: number
  total: number
  fileName: string
}

let progressSnapshot: UploadProgress | null = null

/**
 * Progress snapshot for the header indicator (useSyncExternalStore source).
 * Module-level so switching back to the page restores the in-flight state;
 * the snapshot is cached so repeated reads stay referentially stable.
 */
export function getUploadProgress(): UploadProgress | null {
  if (!pumping || runTotal <= 0) {
    progressSnapshot = null
    return null
  }
  const sessionId = currentSessionId ?? nextQueuedSessionId()
  const next: UploadProgress = {
    current: Math.min(runDone + 1, runTotal),
    total: runTotal,
    fileName: sessionId ? pool.get(sessionId)?.file.name ?? '' : '',
  }
  if (
    !progressSnapshot
    || progressSnapshot.current !== next.current
    || progressSnapshot.total !== next.total
    || progressSnapshot.fileName !== next.fileName
  ) {
    progressSnapshot = next
  }
  return progressSnapshot
}

async function sha256(file: File): Promise<string> {
  const buf = await file.arrayBuffer()
  const hash = await crypto.subtle.digest('SHA-256', buf)
  return Array.from(new Uint8Array(hash))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')
}

function getExt(filename: string): string {
  const idx = filename.lastIndexOf('.')
  return idx >= 0 ? filename.slice(idx + 1).toLowerCase() : ''
}

/**
 * Same as getExt, but fixes browser-added double suffixes like `foo.js.下载`
 * or `bar.js.download` — the real extension is `.js` and the trailing tail
 * is just a download marker that Chrome/Edge stamp on renamed files.
 *
 * Only normalises `.js` for now (keep the rule tight so legitimate double
 * extensions elsewhere are untouched); extend the `if` list when another
 * suffix hits the same issue.
 */
function normalizeExt(filename: string): string {
  if (/\.js\./i.test(filename))
    return 'js'
  return getExt(filename)
}

/**
 * Extract the server-side folder path for a file uploaded via directory picker.
 * ``webkitRelativePath`` looks like ``"PickRoot/sub1/sub2/file.docx"`` — drop
 * only the trailing file-name segment, mirror the rest on the server.
 */
function extractSubFolderParts(file: File): string[] {
  const raw = (file as unknown as { webkitRelativePath?: string }).webkitRelativePath
  if (!raw)
    return []
  const parts = raw.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.length > 1 ? parts.slice(0, -1) : []
}

function pathKey(parts: string[]): string {
  return parts.join('/')
}

function fingerprintOf(file: File): string {
  return `${file.name}|${file.size}|${file.lastModified}`
}

// ---------------------------------------------------------------------------
// beforeunload guard — warn when closing/refreshing with uploads in flight
// ---------------------------------------------------------------------------

function updateBeforeunload() {
  // Refreshing loses the in-memory File objects; sessions would stall.
  // Warn (browser-native dialog) while the pool still has queued files.
  if (pool.size > 0) {
    window.addEventListener('beforeunload', beforeUnloadHandler)
  }
  else {
    window.removeEventListener('beforeunload', beforeUnloadHandler)
  }
}

function beforeUnloadHandler(e: BeforeUnloadEvent) {
  e.preventDefault()
  // Chrome requires returnValue to be set to show the dialog.
  e.returnValue = ''
}

// ---------------------------------------------------------------------------
// pump loop
// ---------------------------------------------------------------------------

async function kick() {
  if (pumping)
    return
  pumping = true
  if (runTotal === 0) {
    runDone = 0
    runTotal = Array.from(pool.values()).filter(e => !e.paused).length
  }
  notify()
  try {
    while (true) {
      const sessionId = nextQueuedSessionId()
      if (!sessionId)
        break
      const entry = pool.get(sessionId)
      if (!entry)
        break
      currentSessionId = sessionId
      notify()
      try {
        await uploadOne(sessionId, entry)
        runDone += 1
      }
      catch (e: unknown) {
        const msg = (e as Error)?.message || '上传失败'
        if (msg !== 'aborted') {
          // Mark FAILED on the backend so 上传历史 reflects it; drop the
          // pool entry (resume from history then requires re-picking the
          // file, matching the existing hash-verified resume flow).
          pool.delete(sessionId)
          runDone += 1
          failUpload(entry.datasetId, sessionId, msg).catch(() => {})
        }
        else {
          // 'aborted' entries stay in the pool with paused=true — the user
          // paused/canceled from 上传历史 and can resume later.
          runTotal = Math.max(runDone, runTotal - 1)
        }
      }
      finally {
        currentSessionId = null
      }
      notify()
    }
  }
  finally {
    pumping = false
    currentSessionId = null
    runTotal = 0
    runDone = 0
    notify()
    updateBeforeunload()
  }
}

function nextQueuedSessionId(): string | null {
  for (const [id, entry] of pool) {
    if (!entry.paused)
      return id
  }
  return null
}

async function uploadOne(sessionId: string, entry: PoolEntry): Promise<void> {
  const { datasetId, file, totalChunks } = entry

  // Sync with the backend BEFORE sending chunks.  The session may already be
  // finished (uploaded from another tab / earlier batch): resume flips
  // PAUSED/FAILED back to UPLOADING and returns chunks already on the server.
  let uploadedSet = new Set<number>([])
  try {
    const resumeRes = await resumeUpload(datasetId, sessionId)
    uploadedSet = new Set(resumeRes.uploaded_chunk_indexes)
  }
  catch (e: unknown) {
    const msg = (e as Error)?.message || ''
    if (msg.includes('已上传完成') || msg.includes('status=success')) {
      // Already on the server (merge is idempotent) — treat as done.
      pool.delete(sessionId)
      return
    }
    if (msg.includes('已取消')) {
      pool.delete(sessionId)
      return
    }
    throw e
  }

  abortController = new AbortController()

  for (let i = 0; i < totalChunks; i++) {
    if (abortController?.signal.aborted)
      throw new Error('aborted')
    if (uploadedSet.has(i))
      continue

    const start = i * CHUNK_SIZE
    const end = Math.min(start + CHUNK_SIZE, file.size)
    const chunk = file.slice(start, end)

    await uploadChunk(datasetId, {
      session_id: sessionId,
      chunk_index: i,
      chunk,
    })
    uploadedSet.add(i)
  }

  abortController = null
  try {
    await mergeUpload(datasetId, sessionId, entry.conflictPolicy)
  }
  catch (e: unknown) {
    const msg = (e as Error)?.message || ''
    // Merge response lost earlier but the backend finished — success.
    if (msg.includes('已上传完成') || msg.includes('status=success'))
      return
    throw e
  }
  pool.delete(sessionId)
}

// ---------------------------------------------------------------------------
// public operations (called from 上传历史 page)
// ---------------------------------------------------------------------------

/**
 * Pause a session.  If the pump is currently uploading it, abort the chunk
 * loop — the entry stays in the pool (paused) so resume can reuse the File
 * without asking the user to re-pick it.
 */
export function pausePumpedSession(sessionId: string): void {
  const entry = pool.get(sessionId)
  if (!entry)
    return
  const wasActive = !entry.paused
  entry.paused = true
  if (currentSessionId === sessionId)
    abortController?.abort()
  else if (wasActive)
    runTotal = Math.max(runDone, runTotal - 1)
  notify()
}

/**
 * Resume a paused/failed session.  ``file`` may be omitted when the pool
 * still holds the original File (pause case).  Callers that re-picked a file
 * must have verified its hash BEFORE calling this.
 */
export async function resumePumpedSession(
  datasetId: string,
  sessionId: string,
  file?: File,
): Promise<void> {
  const existing = pool.get(sessionId)
  const useFile = file ?? existing?.file
  if (!useFile)
    throw new Error('文件内容已丢失，请重新选择文件')

  // Flip the backend session PAUSED/FAILED -> UPLOADING.  Raises when the
  // session is already finished or canceled — surface that to the caller.
  await resumeUpload(datasetId, sessionId)

  pool.set(sessionId, {
    datasetId,
    file: useFile,
    folderId: existing?.folderId ?? null,
    totalChunks: existing?.totalChunks ?? Math.max(Math.ceil(useFile.size / CHUNK_SIZE), 1),
    fileHash: existing?.fileHash ?? await sha256(useFile),
    paused: false,
    conflictPolicy: existing?.conflictPolicy ?? 'rename',
  })
  if (pumping)
    runTotal += 1
  updateBeforeunload()
  notify()
  setTimeout(() => {
    kick().catch(() => {})
  }, 0)
}

/** Cancel — drop the pool entry entirely; the caller talks to the backend. */
export function cancelPumpedSession(sessionId: string): void {
  const entry = pool.get(sessionId)
  pool.delete(sessionId)
  if (currentSessionId === sessionId)
    abortController?.abort()
  else if (entry && !entry.paused)
    runTotal = Math.max(runDone, runTotal - 1)
  updateBeforeunload()
  notify()
}

/**
 * Finish a session whose chunks are already all on the server (e.g. the merge
 * step failed).  No local bytes are needed: flip FAILED -> UPLOADING and retry
 * the merge.  The target folder comes from the stored session, so the file
 * still lands where the user originally uploaded it.
 */
export async function retryMergePumpedSession(
  datasetId: string,
  sessionId: string,
  conflictPolicy: NameConflictPolicy = 'rename',
): Promise<void> {
  await resumeUpload(datasetId, sessionId)
  await mergeUpload(datasetId, sessionId, conflictPolicy)
}

export function hasPumpFile(sessionId: string): boolean {
  return pool.has(sessionId)
}

// ---------------------------------------------------------------------------
// submit — replaces the old enqueue()
// ---------------------------------------------------------------------------

export type SubmitResult = {
  picked: number
  queued: number
  skippedType: number
  /** Files dropped because the user chose 全部跳过 in the conflict dialog. */
  skippedConflict: number
}

/** What the user decided when same-name files were detected. */
export type ConflictDecision = NameConflictPolicy | 'skip'

export type SubmitOptions = {
  /**
   * Called once per batch when files already exist under the same name in
   * their target folder.  Resolve with 'overwrite' / 'rename' / 'skip'.
   * Omitted -> every conflict falls back to 'rename' (keep both copies).
   */
  resolveConflicts?: (conflicts: NameConflictItem[]) => Promise<ConflictDecision>
}

/**
 * Validate, de-duplicate, pre-create sessions and queue the files for upload.
 * Throws only on unexpected errors; per-file rejections (extension / gate /
 * size / quota) are recorded by the backend as FAILED sessions and surfaced
 * in 上传历史.
 */
export async function submitUploadFiles(
  datasetId: string,
  files: File[],
  folderId: string | null,
  extraEmptyDirs?: string[][],
  options?: SubmitOptions,
): Promise<SubmitResult> {
  const result: SubmitResult = { picked: files.length, queued: 0, skippedType: 0, skippedConflict: 0 }
  if (files.length === 0)
    return result
  if (submitting) {
    console.warn('[upload-pump] dropped concurrent submit call')
    return result
  }
  submitting = true
  try {
    // Step -1 — hard dedup by CONTENT FINGERPRINT.  Path-based keys fail when
    // the picker yields the same physical file under several ancestor paths
    // (Windows junctions / symlinks); every alias shares name+size+mtime.
    const dedupMap = new Map<string, File>()
    for (const f of files) {
      const key = fingerprintOf(f)
      if (!dedupMap.has(key))
        dedupMap.set(key, f)
    }
    const incoming = Array.from(dedupMap.values())

    // Step 0 — drop files whose extension is not enabled in 可处理文件类型.
    if (allowedExtsDatasetId !== datasetId) {
      try {
        const res = await fetchAllowedExtensions(datasetId)
        allowedExts = new Set(res.effective ?? res.allowed)
        allowedExtsDatasetId = datasetId
      }
      catch {
        // permissive on failure — the backend enforces the same rule
      }
    }
    let accepted = incoming
    if (allowedExts) {
      accepted = incoming.filter((f) => {
        const ext = normalizeExt(f.name)
        return ext !== '' && allowedExts!.has(ext)
      })
      result.skippedType = incoming.length - accepted.length
    }

    // Step 1 — collect every unique sub-folder path (files + explicit empty
    // dirs discovered by the FSA walk).
    const uniquePaths = new Map<string, string[]>()
    for (const file of accepted) {
      const parts = extractSubFolderParts(file)
      const key = pathKey(parts)
      if (!uniquePaths.has(key))
        uniquePaths.set(key, parts)
    }
    for (const parts of extraEmptyDirs ?? []) {
      const key = pathKey(parts)
      if (!uniquePaths.has(key))
        uniquePaths.set(key, parts)
    }

    // Step 2 — resolve sub-folder paths to server folder ids, shallowest
    // first so parents exist before children.
    const pathToFolderId = new Map<string, string | null>([['', folderId]])
    const nestedPaths = Array.from(uniquePaths.values())
      .filter(p => p.length > 0)
      .sort((a, b) => a.length - b.length)
    for (const parts of nestedPaths) {
      try {
        const res = await ensureFolderPath(datasetId, { parentId: folderId, pathParts: parts })
        pathToFolderId.set(pathKey(parts), res.id)
      }
      catch (err) {
        console.warn('[upload-pump] ensureFolderPath failed for', parts, err)
        pathToFolderId.set(pathKey(parts), folderId)
      }
    }

    // Step 3 — resolve each file's target folder: a directory upload mirrors
    // its relative sub-path under the currently selected folder.
    type Candidate = { file: File, folderId: string | null }
    let candidates: Candidate[] = accepted.map(file => ({
      file,
      folderId: pathToFolderId.get(pathKey(extractSubFolderParts(file))) ?? folderId,
    }))
    if (candidates.length === 0)
      return result

    // Step 3.5 — same-name check.  Folder ids are resolved by now, so the
    // batch can be checked in one request and the user asked once for the
    // whole batch instead of per file.
    let conflictPolicy: NameConflictPolicy = 'rename'
    if (options?.resolveConflicts) {
      try {
        const items = candidates.map(c => ({ folder_id: c.folderId, name: c.file.name }))
        const { conflicts } = await checkNameConflicts(datasetId, items)
        if (conflicts.length > 0) {
          const decision = await options.resolveConflicts(conflicts)
          if (decision === 'skip') {
            const keys = new Set(conflicts.map(c => `${c.folder_id ?? ''}::${c.name}`))
            const before = candidates.length
            candidates = candidates.filter(c => !keys.has(`${c.folderId ?? ''}::${c.file.name}`))
            result.skippedConflict = before - candidates.length
            if (candidates.length === 0)
              return result
          }
          else {
            conflictPolicy = decision
          }
        }
      }
      catch (err) {
        // Permissive on failure — the backend still applies the safe default.
        console.warn('[upload-pump] conflict check failed', err)
      }
    }

    // Step 4 — pre-create backend sessions (8 at a time) so 上传历史 shows
    // 排队中 rows immediately.  ``init`` is idempotent on ``file_hash``: a
    // file already queued (before or after a refresh) resumes the same
    // session, so no client-side cross-submit dedup is needed here.
    const sessionIds = new Set<string>()
    for (let i = 0; i < candidates.length; i += INIT_CONCURRENCY) {
      await Promise.all(candidates.slice(i, i + INIT_CONCURRENCY).map(async (candidate) => {
        try {
          const fileHash = await sha256(candidate.file)
          const totalChunks = Math.max(Math.ceil(candidate.file.size / CHUNK_SIZE), 1)
          const initRes = await initUpload(datasetId, {
            original_name: candidate.file.name,
            ext: normalizeExt(candidate.file.name) ?? '',
            size_bytes: candidate.file.size,
            file_hash: fileHash,
            total_chunks: totalChunks,
            folder_id: candidate.folderId,
          })
          if (sessionIds.has(initRes.session_id))
            return // same content already queued in this batch — one upload is enough
          sessionIds.add(initRes.session_id)
          if (initRes.session?.status === 'failed')
            return // rejected upload — recorded FAILED, visible in 上传历史
          pool.set(initRes.session_id, {
            datasetId,
            file: candidate.file,
            folderId: candidate.folderId,
            totalChunks,
            fileHash,
            paused: false,
            conflictPolicy,
          })
          result.queued += 1
        }
        catch (err) {
          console.warn('[upload-pump] init failed for', candidate.file.name, err)
        }
      }))
    }

    cleanupOrphans(datasetId)
    updateBeforeunload()
    if (result.queued > 0) {
      if (pumping) {
        runTotal += result.queued
      }
      else {
        runTotal = result.queued
        runDone = 0
      }
      notify()
      setTimeout(() => {
        kick().catch(() => {})
      }, 0)
    }
    console.warn('[upload-pump] picked=%d unique=%d queued=%d', result.picked, incoming.length, result.queued)
    return result
  }
  finally {
    submitting = false
  }
}

/**
 * Sessions stuck in PENDING with no in-memory File can never upload again
 * (refresh / tab close lost the bytes).  Mark them FAILED after a grace
 * period so 上传历史 doesn't show ghost 排队中 rows forever.
 */
async function cleanupOrphans(datasetId: string): Promise<void> {
  try {
    const res = await fetchUploadSessions(datasetId, { status: 'pending', limit: 200 })
    const now = Date.now()
    for (const session of res.sessions) {
      if (pool.has(session.id))
        continue
      const age = now - new Date(session.updated_at ?? session.created_at).getTime()
      if (age > ORPHAN_TTL_MS)
        failUpload(datasetId, session.id, '上传已中断，请重新上传').catch(() => {})
    }
  }
  catch {
    // best-effort
  }
}

/**
 * Toast helper for callers — the pump itself is UI-free, but the skip
 * messages are the same for every entry point.
 */
export function reportSubmitResult(t: (key: string, opts?: Record<string, unknown>) => string, result: SubmitResult): void {
  if (result.skippedType > 0)
    toast.warning(t('fileManager.uploadTypeSkipped', { ns: 'datasetDocuments', count: result.skippedType }))
  if (result.skippedConflict > 0)
    toast.warning(t('fileManager.uploadConflictSkipped', { ns: 'datasetDocuments', count: result.skippedConflict }))
}

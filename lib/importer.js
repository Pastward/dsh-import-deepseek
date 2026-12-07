/**
 * Import the official DeepSeek "导出我的数据" archive into DSH Session history.
 *
 * One exported conversation becomes one DSH Session whose event log carries the
 * complete transcript: user messages, assistant replies, thinking blocks, web
 * search/browse activity, images and generic files. Sessions are written through
 * the mounted persistence backend, so they survive restarts and show up in the
 * Session list like any other conversation.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile, readdir, stat, writeFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve, isAbsolute, dirname } from 'node:path'

import { openZip } from './zip.js'
import { readDeepSeekExport } from './export.js'
import { convertSession } from './convert.js'

export const IMPORT_DIRECTORY = 'deepseek-import'

/** Session log format generation written by this build (DSH 0.2.x). */
const SESSION_FORMAT_VERSION = 4

/**
 * Strict canonical-log validation, the same relationship check the storage
 * reader applies. Import must never write a log the App would refuse to open,
 * so a conversion that fails here is reported instead of persisted.
 *
 * A profile plugin cannot resolve `@deepseek-ai/*` by bare specifier, so the
 * validator is loaded from the running DSH installation next to `argv[1]`.
 * Without it the import still runs; conversion is validated by the reader.
 */
const SHIPPED_ROOT = (() => {
  const entry = (process.argv[1] ?? '').replaceAll('\\', '/')
  const marker = '/@deepseek-ai/dsh/'
  const index = entry.indexOf(marker)
  return index < 0 ? undefined : `${entry.slice(0, index)}/@deepseek-ai/`
})()

async function loadShippedValidator() {
  if (SHIPPED_ROOT === undefined) return undefined
  try {
    const url = new URL('dsh-session-format-v3-to-v4/lib/index.js', `file://${SHIPPED_ROOT}`)
    const module = await import(url.href)
    return typeof module.assertReleasedV4Relationships === 'function' ? module.assertReleasedV4Relationships : undefined
  } catch {
    return undefined
  }
}

const assertRelationships = await loadShippedValidator()

/** Validate one converted log with the storage reader's relationship rules. */
export function validateConverted(header, events) {
  if (assertRelationships === undefined) return
  assertRelationships({ header, events, inheritedEventCount: 0 }, new Set(events.map(event => event.type)))
}

/** Deterministic Session identity for one exported conversation. */
export function sessionIdFor(exportId) {
  const digest = createHash('sha256').update(`deepseek-export:${exportId}`).digest()
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function dshHomePath() {
  const home = process.env.DSH_HOME
  return home !== undefined && home !== '' ? home : join(homedir(), '.dsh')
}

/** Locate the newest official export archive when the caller names none. */
export async function findDefaultExport(startDirectory) {
  const roots = [startDirectory, join(dshHomePath(), '..', 'workspace'), process.cwd()]
  const found = []
  for (const root of new Set(roots)) {
    if (typeof root !== 'string' || root === '') continue
    const candidates = [root, join(root, 'ds-export')]
    for (const directory of candidates) {
      let names
      try {
        names = await readdir(directory)
      } catch {
        continue
      }
      for (const name of names) {
        if (!/^deepseek_data-.*\.zip$/iu.test(name)) continue
        const path = join(directory, name)
        try {
          const info = await stat(path)
          if (info.isFile()) found.push({ path, mtime: info.mtimeMs })
        } catch {
          // Ignore unreadable candidates.
        }
      }
    }
  }
  if (found.length === 0) return undefined
  found.sort((left, right) => right.mtime - left.mtime)
  return found[0].path
}

/** Filesystem access over an already-extracted export directory. */
async function directorySource(root) {
  const index = new Map()
  async function walk(directory, prefix) {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await walk(path, name)
      else index.set(name, path)
    }
  }
  await walk(root, '')
  return {
    names: [...index.keys()],
    has: name => index.has(name),
    read: name => {
      const path = index.get(name)
      if (path === undefined) throw new Error(`ZIP entry not found: ${name}`)
      return readFileSync(path)
    },
    text: name => {
      const path = index.get(name)
      if (path === undefined) throw new Error(`ZIP entry not found: ${name}`)
      return readFileSync(path, 'utf8')
    },
    async readEntry(name) {
      const path = index.get(name)
      if (path === undefined) return null
      return readFile(path)
    },
  }
}

/** Filesystem access over a ZIP archive held in memory. */
function archiveSource(buffer) {
  const zip = openZip(buffer)
  return {
    names: zip.names,
    has: name => zip.has(name),
    read: name => zip.read(name),
    text: name => zip.text(name),
    async readEntry(name) {
      return zip.has(name) ? zip.read(name) : null
    },
  }
}

/**
 * Make the Session list show the imported title immediately: the list reads
 * cold titles from the projection cache, which a session written directly
 * through persistence never populated. Cold-folding the complete log fills it.
 */
async function primeProjectionCache(cache, meta, events, warnings) {
  if (cache === undefined || cache === null) return false
  try {
    const cached = cache.cachedSnapshot(meta, ['title'])
    if (cached !== undefined && cached !== null && cached.values?.title !== undefined) return true
  } catch {
    // A cache read failure falls through to the cold fold.
  }
  try {
    cache.coldSnapshot(meta, 0, events)
    await new Promise(resolve => setTimeout(resolve, 150))
    return true
  } catch (error) {
    warnings.push(`标题缓存写入失败：${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

/** Prime the cached title of a conversation written by an earlier run. */
async function primeExistingSession(persistence, cache, sessionId, warnings) {
  if (cache === undefined || cache === null || persistence === undefined || persistence === null) return false
  let meta
  try {
    const stat = await persistence.stat(sessionId)
    meta = stat?.header
  } catch {
    return false
  }
  if (meta === undefined || meta === null) return false
  try {
    const cached = cache.cachedSnapshot(meta, ['title'])
    if (cached !== undefined && cached !== null && cached.values?.title !== undefined) return true
  } catch {
    // Fall through to the cold fold.
  }
  let handle
  try {
    handle = await persistence.open(sessionId, 'read')
    const { events } = await handle.read()
    return await primeProjectionCache(cache, meta, events, warnings)
  } catch (error) {
    warnings.push(`缓存补齐失败：${error instanceof Error ? error.message : String(error)}`)
    return false
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
  }
}

async function readState(statePath) {
  try {
    const raw = await readFile(statePath, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && typeof parsed.imports === 'object' && parsed.imports !== null) return parsed
  } catch {
    // Missing or corrupt state starts fresh.
  }
  return { version: 1, imports: {} }
}

async function writeState(statePath, state) {
  await mkdir(dirname(statePath), { recursive: true })
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

/**
 * Import an export into Session history.
 *
 * @param {object} options import options.
 * @param {object} [options.persistence] DSH session-persistence service.
 * @param {object} [options.attachments] DSH attachment service.
 * @param {string} options.path archive path or extracted directory.
 * @param {string} [options.cwd] working directory recorded on every imported Session.
 * @param {boolean} [options.dryRun]
 * @param {boolean} [options.includeImages]
 * @param {boolean} [options.includeFiles]
 * @param {boolean} [options.force] re-import already imported conversations.
 * @param {string} [options.only] import only conversations whose title or id contains this text.
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<object>} import report.
 */
export async function importDeepSeekExport(options) {
  const target = resolve(options.path)
  const info = await stat(target).catch(() => undefined)
  if (info === undefined) throw new Error(`找不到导出文件：${target}`)

  let source
  let exportRoot = target
  if (info.isDirectory()) {
    source = await directorySource(target)
    exportRoot = target
  } else {
    source = archiveSource(await readFile(target))
  }

  const parsed = readDeepSeekExport(source)
  if (parsed.sessions.length === 0) throw new Error('导出包里没有找到任何对话（chat_sessions/*.json）')

  const cwd = typeof options.cwd === 'string' && isAbsolute(options.cwd) ? options.cwd : process.cwd()
  const statePath = join(dshHomePath(), IMPORT_DIRECTORY, 'state.json')
  const state = await readState(statePath)
  const persistence = options.persistence
  const projectionCache = options.projectionCache
  const attachments = options.attachments
  const signal = options.signal
  const report = {
    exportPath: exportRoot,
    target: target,
    cwd,
    total: parsed.sessions.length,
    imported: [],
    reused: [],
    skipped: [],
    warnings: [],
    dryRun: options.dryRun === true,
  }

  for (const exported of parsed.sessions) {
    signal?.throwIfAborted()
    if (options.only !== undefined && options.only !== '') {
      const needle = options.only.toLowerCase()
      if (!exported.title.toLowerCase().includes(needle) && !exported.id.toLowerCase().includes(needle)) continue
    }
    let sessionId = sessionIdFor(exported.id)
    const remembered = state.imports[sessionId]
    if (remembered !== undefined && options.force === true) {
      // Persisted logs are append-only: a forced re-import becomes a new copy.
      sessionId = sessionIdFor(`${exported.id}:${Date.now()}:${report.imported.length}`)
    }
    if (remembered !== undefined && options.force !== true) {
      report.reused.push({ exportId: exported.id, sessionId, title: exported.title, messages: exported.messages.length })
      if (options.dryRun !== true) await primeExistingSession(persistence, projectionCache, sessionId, report.warnings)
      continue
    }

    const converted = await convertSession(exported, {
      includeImages: options.includeImages,
      includeFiles: options.includeFiles,
      readEntry: name => {
        try {
          return source.has(name) ? source.read(name) : null
        } catch {
          return null
        }
      },
      saveImage: attachments === undefined || attachments === null || options.dryRun === true
        ? undefined
        : async ({ data, mediaType, name }) => {
          const refs = await attachments.saveImages([{ data, mediaType, name }])
          return refs[0]
        },
      saveFile: attachments === undefined || attachments === null || options.dryRun === true
        ? undefined
        : ({ data, name }) => attachments.saveFile({ data, name }),
    })
    report.warnings.push(...converted.warnings)

    if (options.dryRun === true) {
      report.imported.push({
        exportId: exported.id,
        sessionId,
        title: exported.title,
        messages: converted.stats.userMessages + converted.stats.assistantMessages,
        images: converted.stats.images,
        files: converted.stats.files,
        events: converted.events.length,
        dryRun: true,
      })
      continue
    }
    if (persistence === undefined || persistence === null) throw new Error('当前配置没有启用会话持久化，无法写入历史会话')

    const header = {
      version: SESSION_FORMAT_VERSION,
      id: sessionId,
      createdAt: exported.createdAt,
      cwd,
      isSeeded: false,
    }
    try {
      validateConverted(header, converted.events)
    } catch (error) {
      report.failed = report.failed ?? []
      report.failed.push({ exportId: exported.id, title: exported.title, reason: error instanceof Error ? error.message : String(error) })
      continue
    }
    const handle = await persistence.create(header)
    try {
      await handle.append(converted.events)
      await handle.flush()
    } finally {
      await handle.close()
    }
    await primeProjectionCache(projectionCache, header, converted.events, report.warnings)
    state.imports[sessionId] = {
      exportId: exported.id,
      title: exported.title,
      messages: exported.messages.length,
      importedAt: new Date().toISOString(),
    }
    await writeState(statePath, state)
    report.imported.push({
      exportId: exported.id,
      sessionId,
      title: exported.title,
      messages: converted.stats.userMessages + converted.stats.assistantMessages,
      images: converted.stats.images,
      files: converted.stats.files,
      events: converted.events.length,
    })
  }

  return report
}

/** One-line human summary of an import report. */
export function formatReport(report) {
  const lines = []
  if (report.dryRun) lines.push(`预演：${report.total} 个对话，未写入。`)
  else if (report.imported.length > 0) lines.push(`已导入 ${report.imported.length} 个对话。`)
  else lines.push('没有新对话需要导入。')
  if (report.reused.length > 0) lines.push(`跳过已导入 ${report.reused.length} 个。`)
  for (const item of report.imported) {
    const attachments = item.images > 0 || item.files > 0 ? `，图片 ${item.images}，文件 ${item.files}` : ''
    lines.push(`· ${item.title}（${item.messages} 条${attachments}）`)
  }
  for (const item of report.failed ?? []) lines.push(`× ${item.title}：${item.reason}`)
  if (report.warnings.length > 0) lines.push(`提醒 ${report.warnings.length} 条：${report.warnings.slice(0, 3).join('；')}`)
  return lines.join('\n')
}

/**
 * Read the official DeepSeek chat export ("导出我的数据") into a neutral shape.
 *
 * Archive layout (export_format_version 3):
 *   manifest.json, user.json, chat_session_index.json,
 *   chat_sessions/<session-id>.json,
 *   chat_sessions/<session-id>_files/<file-id>_<name>
 */
import { openZip } from './zip.js'

function safeJson(zip, name, fallback) {
  if (!zip.has(name)) return fallback
  try {
    return JSON.parse(zip.text(name))
  } catch {
    return fallback
  }
}

function isoToMs(value, fallback) {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isFinite(ms) ? ms : fallback
}

/** Normalize one exported conversation. */
function normalizeSession(raw, now) {
  const messages = Array.isArray(raw.messages) ? raw.messages : []
  return {
    id: String(raw.id ?? ''),
    title: typeof raw.title === 'string' && raw.title.trim() !== '' ? raw.title.trim() : '未命名对话',
    pinned: raw.pinned === true,
    createdAt: isoToMs(raw.inserted_at, now),
    updatedAt: isoToMs(raw.updated_at, now),
    messages: messages.map(message => ({
      id: message.id,
      role: message.role === 'ASSISTANT' ? 'assistant' : 'user',
      insertedAt: isoToMs(message.inserted_at, now),
      status: message.status,
      fragments: Array.isArray(message.fragments) ? message.fragments : [],
    })),
  }
}

/**
 * Parse the archive.
 *
 * @param {ReturnType<typeof openZip>} zip opened archive.
 * @returns {{ formatVersion: number, sessions: Array<object>, exportPath: string }}
 */
export function readDeepSeekExport(zip) {
  const manifest = safeJson(zip, 'manifest.json', {})
  const now = Date.now()
  const index = safeJson(zip, 'chat_session_index.json', [])
  const seen = new Set()
  const sessions = []

  for (const entry of Array.isArray(index) ? index : []) {
    const id = typeof entry?.id === 'string' ? entry.id : undefined
    if (id === undefined || seen.has(id)) continue
    const path = `chat_sessions/${id}.json`
    if (!zip.has(path)) continue
    let raw
    try {
      raw = JSON.parse(zip.text(path))
    } catch {
      continue
    }
    seen.add(id)
    sessions.push(normalizeSession(raw, now))
  }

  // Files that exist in the archive but are missing from the index.
  for (const name of zip.names) {
    const match = /^chat_sessions\/([^/]+)\.json$/u.exec(name)
    if (match === null || seen.has(match[1])) continue
    try {
      const raw = JSON.parse(zip.text(name))
      seen.add(match[1])
      sessions.push(normalizeSession(raw, now))
    } catch {
      // Ignore unreadable conversation files; the caller reports the count it got.
    }
  }

  sessions.sort((left, right) => left.createdAt - right.createdAt)
  return {
    formatVersion: Number(manifest.export_format_version ?? 0),
    sessions,
  }
}

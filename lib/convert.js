/**
 * Translate one exported DeepSeek conversation into a canonical DSH Session
 * event log (format v4): one Turn per exported user message, one Step per
 * exported assistant message.
 */
import { randomUUID } from 'node:crypto'

const MAX_FRAGMENT_TEXT = 20000

function textOf(value) {
  return typeof value === 'string' ? value : ''
}

function mediaTypeFor(name) {
  const lower = name.toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  return 'application/octet-stream'
}

/** Merge adjacent blocks of the same projection type so the transcript stays compact. */
function mergeBlocks(blocks) {
  const merged = []
  for (const block of blocks) {
    const previous = merged.at(-1)
    if (previous !== undefined && previous.type === block.type && block.type !== 'image' && block.type !== 'file') {
      previous.text = `${previous.text}\n\n${block.text}`
      continue
    }
    merged.push({ ...block })
  }
  return merged
}

function renderSearch(fragment) {
  const lines = []
  const queries = Array.isArray(fragment.queries) ? fragment.queries : []
  if (queries.length > 0) lines.push(`【联网搜索】${queries.join('；')}`)
  else lines.push('【联网搜索】')
  for (const result of Array.isArray(fragment.results) ? fragment.results : []) {
    const title = textOf(result?.title)
    const url = textOf(result?.source_page_url ?? result?.url)
    const snippet = textOf(result?.snippet).slice(0, MAX_FRAGMENT_TEXT)
    lines.push(`- ${title}${url ? `\n  ${url}` : ''}${snippet ? `\n  ${snippet}` : ''}`)
  }
  return lines.join('\n')
}

function renderImageSearch(fragment) {
  const lines = ['【图片搜索】']
  for (const result of Array.isArray(fragment.results) ? fragment.results : []) {
    const title = textOf(result?.title)
    const url = textOf(result?.source_page_url ?? result?.url)
    lines.push(`- ${title}${url ? `\n  ${url}` : ''}`)
  }
  return lines.join('\n')
}

function renderOpenPage(fragment) {
  const lines = [`【浏览网页】${textOf(fragment.title)}`]
  const url = textOf(fragment.url)
  if (url) lines.push(url)
  const snippet = textOf(fragment.snippet).slice(0, MAX_FRAGMENT_TEXT)
  if (snippet) lines.push(snippet)
  return lines.join('\n')
}

/** Render one assistant fragment into projection blocks. */
function assistantFragmentBlocks(fragment) {
  const type = textOf(fragment?.type)
  switch (type) {
    case 'THINK':
      return [{ type: 'reasoning', text: textOf(fragment.content) }]
    case 'RESPONSE':
      return [{ type: 'text', text: textOf(fragment.content) }]
    case 'TOOL_SEARCH':
      return [{ type: 'reasoning', text: renderSearch(fragment) }]
    case 'TOOL_IMAGE_SEARCH':
      return [{ type: 'reasoning', text: renderImageSearch(fragment) }]
    case 'TOOL_OPEN':
      return [{ type: 'reasoning', text: renderOpenPage(fragment) }]
    case 'PARTIAL_FILE_READ':
    case 'CONTENT_RISK':
      return []
    default: {
      if (type === '') return []
      const detail = JSON.stringify(fragment).slice(0, MAX_FRAGMENT_TEXT)
      return [{ type: 'reasoning', text: `【${type}】${detail}` }]
    }
  }
}

/**
 * Convert one conversation into Session events.
 *
 * @param {object} session normalized exported conversation.
 * @param {object} options conversion options.
 * @param {(input: { data: Buffer, mediaType: string, name: string }) => Promise<object|null>} [options.saveImage]
 * @param {(input: { data: Buffer, name: string }) => Promise<object|null>} [options.saveFile]
 * @param {(name: string) => Buffer|null} [options.readEntry] archive reader for attachment bytes.
 * @param {boolean} [options.includeImages]
 * @param {boolean} [options.includeFiles]
 * @returns {Promise<{ events: object[], stats: object, warnings: string[] }>}
 */
export async function convertSession(session, options = {}) {
  const includeImages = options.includeImages !== false
  const includeFiles = options.includeFiles !== false
  const readEntry = options.readEntry ?? (() => null)
  const warnings = []
  const stats = { userMessages: 0, assistantMessages: 0, images: 0, files: 0, skippedFiles: 0 }
  const events = []
  let seq = 0
  const push = (type, time, data, surfaceOp) => {
    const event = { type, seq, time, data }
    if (surfaceOp !== undefined) event.surfaceOp = surfaceOp
    events.push(event)
    seq += 1
    return event
  }

  const createdAt = session.createdAt
  push('session/title', createdAt, { title: session.title, messageSeqs: [], source: { kind: 'user' } })

  async function attachmentBlocks(fragments, time) {
    const blocks = []
    for (const fragment of fragments) {
      if (textOf(fragment?.type) !== 'FILE') continue
      for (const file of Array.isArray(fragment.files) ? fragment.files : []) {
        const name = textOf(file?.file_name)
        const exportPath = typeof file?.export_path === 'string' ? file.export_path : null
        const isImage = file?.is_image === true
        if (exportPath === null) {
          stats.skippedFiles += 1
          blocks.push({ type: 'text', text: `[附件：${name}（导出包中未包含该文件）]` })
          continue
        }
        let data = null
        try {
          data = readEntry(exportPath)
        } catch {
          data = null
        }
        if (data === null) {
          stats.skippedFiles += 1
          blocks.push({ type: 'text', text: `[附件：${name}（无法从导出包读取）]` })
          continue
        }
        if (isImage && includeImages && options.saveImage !== undefined) {
          try {
            const ref = await options.saveImage({ data, mediaType: mediaTypeFor(name), name })
            if (ref !== null && ref !== undefined) {
              stats.images += 1
              blocks.push({ type: 'image', attachment: ref })
              continue
            }
          } catch (error) {
            warnings.push(`图片 ${name} 无法导入：${error instanceof Error ? error.message : String(error)}`)
          }
        } else if (!isImage && includeFiles && options.saveFile !== undefined) {
          try {
            const ref = await options.saveFile({ data, name })
            if (ref !== null && ref !== undefined) {
              stats.files += 1
              blocks.push({ type: 'file', attachment: ref })
              continue
            }
          } catch (error) {
            warnings.push(`文件 ${name} 无法导入：${error instanceof Error ? error.message : String(error)}`)
          }
        }
        stats.skippedFiles += 1
        blocks.push({ type: 'text', text: `[附件：${name}]` })
      }
    }
    return blocks
  }

  let turn = 0
  let current = null
  const turns = []
  for (const message of session.messages) {
    if (message.role === 'user') {
      turn += 1
      current = { turn, user: message, assistants: [] }
      turns.push(current)
      continue
    }
    if (current === null) {
      stats.assistantMessages += 1
      continue
    }
    current.assistants.push(message)
  }

  for (const item of turns) {
    const user = item.user
    const requests = user.fragments.filter(fragment => textOf(fragment?.type) === 'REQUEST')
    const userText = requests.map(fragment => textOf(fragment.content)).filter(text => text !== '').join('\n\n')
    const content = []
    if (userText !== '') content.push({ type: 'text', text: userText })
    content.push(...await attachmentBlocks(user.fragments, user.insertedAt))
    if (content.length === 0) {
      // Nothing a human wrote: keep the turn out of the transcript entirely.
      turn -= 1
      continue
    }
    stats.userMessages += 1
    push('turn/start', user.insertedAt, { turn: item.turn })
    push('user/message', user.insertedAt, {
      role: 'user',
      id: randomUUID(),
      content,
      source: { kind: 'user' },
    }, 'append')

    let step = 0
    let closed = false
    for (const assistant of item.assistants) {
      const blocks = mergeBlocks(assistant.fragments.flatMap(assistantFragmentBlocks).filter(block => textOf(block.text) !== '' || block.type !== 'text'))
      const visible = blocks.filter(block => block.type !== 'text' || block.text.trim() !== '')
      if (visible.length === 0) continue
      step += 1
      closed = true
      stats.assistantMessages += 1
      push('step/start', assistant.insertedAt, { turn: item.turn, step })
      push('assistant/message', assistant.insertedAt, {
        turn: item.turn,
        step,
        message: {
          role: 'assistant',
          id: randomUUID(),
          content: visible,
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
        },
        stream: [],
      }, 'append')
      push('step/end', assistant.insertedAt, { turn: item.turn, step })
    }
    const lastTime = item.assistants.at(-1)?.insertedAt ?? user.insertedAt
    push('turn/end', lastTime, { turn: item.turn, reason: { kind: closed ? 'completed' : 'interrupted' } })
  }

  return { events, stats, warnings }
}

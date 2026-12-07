/**
 * DeepSeek history import for DSH.
 *
 * `/import-deepseek [path]` and the `deepseek_import` tool turn an official
 * DeepSeek data export (the `deepseek_data-*.zip` from 设置 → 账号 → 导出数据)
 * into ordinary DSH Sessions with the complete transcript.
 */
import { findDefaultExport, formatReport, importDeepSeekExport } from './lib/importer.js'

/** Cordis plugin name. */
export const name = 'deepseek-import'

/** Services this plugin needs before it can activate. */
export const inject = ['commands', 'tools', 'sessionPersistence']

const IMPORT_TOOL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: {
      type: 'string',
      description: 'Absolute path to the export ZIP or an extracted export directory. Omit to use the newest deepseek_data-*.zip in the working directory.',
    },
    dry_run: {
      type: 'boolean',
      description: 'Only report what would be imported; write nothing.',
    },
    include_images: {
      type: 'boolean',
      description: 'Import attached images (default true). Set false for a text-only fast pass.',
    },
    only: {
      type: 'string',
      description: 'Import only conversations whose title or id contains this text.',
    },
    force: {
      type: 'boolean',
      description: 'Import a second copy of conversations that were imported before.',
    },
  },
}

const IMPORT_TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'imported', 'reused', 'sessions'],
  properties: {
    summary: { type: 'string', description: 'Human-readable import report.' },
    imported: { type: 'number', description: 'Conversations written by this run.' },
    reused: { type: 'number', description: 'Conversations skipped because they were already imported.' },
    sessions: {
      type: 'array',
      description: 'Imported DSH Session ids and titles.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['sessionId', 'title', 'messages', 'images'],
        properties: {
          sessionId: { type: 'string' },
          title: { type: 'string' },
          messages: { type: 'number' },
          images: { type: 'number' },
        },
      },
    },
  },
}

/**
 * Parse command arguments.
 * @param {string} raw raw slash-command input.
 */
function parseArguments(raw) {
  const tokens = raw.trim().split(/\s+/u).filter(token => token !== '')
  const options = { dryRun: false, includeImages: true, force: false, only: undefined, path: undefined }
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === '--dry-run' || token === '-n') {
      options.dryRun = true
      continue
    }
    if (token === '--no-images') {
      options.includeImages = false
      continue
    }
    if (token === '--force') {
      options.force = true
      continue
    }
    if (token === '--only') {
      options.only = tokens[index + 1]
      index += 1
      continue
    }
    if (token.startsWith('--only=')) {
      options.only = token.slice('--only='.length)
      continue
    }
    if (options.path === undefined) options.path = token
  }
  return options
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Directory the imported Sessions belong to: the invoking Session's working directory. */
async function workingDirectoryOf(ctx, agent, signal) {
  const header = agent?.session?.header
  try {
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory !== undefined && agent !== undefined) {
      return await workingDirectory.ensure(agent, signal)
    }
  } catch {
    // Fall back to the recorded Session directory below.
  }
  if (typeof header?.cwd === 'string' && header.cwd !== '') return header.cwd
  return process.cwd()
}

/**
 * Register the import command and tool.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context.
 */
export function apply(ctx) {
  async function run(path, options, signal, agent) {
    const cwd = await workingDirectoryOf(ctx, agent, signal)
    const resolved = path ?? await findDefaultExport(cwd)
    if (resolved === undefined) {
      throw new Error('没有找到 deepseek_data-*.zip。请把导出包放到工作目录，或在命令后面写出完整路径。')
    }
    return importDeepSeekExport({
      persistence: ctx.get('sessionPersistence'),
      projectionCache: ctx.get('sessionProjectionCache'),
      attachments: ctx.get('attachments'),
      path: resolved,
      cwd,
      dryRun: options.dryRun === true,
      includeImages: options.includeImages !== false,
      includeFiles: true,
      force: options.force === true,
      only: options.only,
      signal,
    })
  }

  ctx.effect(() => ctx.commands.register({
    definitionId: 'deepseek-import',
    name: 'import-deepseek',
    description: '把 DeepSeek 网页/App 导出的对话历史完整导入为 DSH 会话',
    input: { hint: '[导出包路径] [--dry-run] [--no-images] [--force] [--only 关键词]' },
    handler: async (invocation) => {
      const options = parseArguments(invocation.rawInput)
      try {
        const report = await run(options.path, options, invocation.signal, invocation.agent)
        const text = [
          formatReport(report),
          options.dryRun === true ? '' : '会话列表刷新后即可看到这些历史对话。',
        ].filter(line => line !== '').join('\n')
        return { kind: 'success', text }
      } catch (error) {
        return { kind: 'error', text: `导入失败：${errorText(error)}` }
      }
    },
  }), 'deepseek-import: command')

  ctx.effect(() => ctx.tools.register({
    name: 'deepseek_import',
    description: 'Import conversations from an official DeepSeek data export (deepseek_data-*.zip) into DSH Session history. Use when the user asks to import, restore, or migrate their DeepSeek/网页版/App chat history into DSH. Returns one line per imported conversation.',
    parameters: IMPORT_TOOL_SCHEMA,
    output: {
      schema: IMPORT_TOOL_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    async execute(args, exec) {
      const report = await run(args.path, {
        dryRun: args.dry_run === true,
        includeImages: args.include_images !== false,
        force: args.force === true,
        only: args.only,
      }, exec.signal, exec.agent)
      return {
        summary: formatReport(report),
        imported: report.imported.length,
        reused: report.reused.length,
        sessions: report.imported.map(item => ({
          sessionId: item.sessionId,
          title: item.title,
          messages: item.messages,
          images: item.images,
        })),
      }
    },
  }), 'deepseek-import: tool')
}

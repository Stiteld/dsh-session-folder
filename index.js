/**
 * Session Folder: one output folder per new session.
 *
 * The plugin tells the model to save every newly created file inside one
 * folder per session, named after the session title. The folder is created
 * lazily: nothing is written to disk until the session actually generates a
 * file (the file tools create the directory on first write), so sessions that
 * never produce files leave no empty folder behind. Because DSH derives the
 * title from the first user message (a deterministic fallback first, then an
 * optional LLM title), the planned folder name follows the latest title at
 * each safe boundary (before the next model step, or once the agent is idle);
 * an already-created folder is renamed with its files, a not-yet-created one
 * simply takes the new name for its future first write.
 * @module @local/session-folder
 */
import { rename, stat } from 'node:fs/promises'
import path from 'node:path'
import z from '@deepseek-ai/schemastery'

/** Cordis plugin name. */
export const name = 'session-folder'
/** Services the plugin reads; the plugin stays inactive until they exist. */
export const inject = ['systemPrompt', 'workingDirectory', 'sessions', 'agents']

/** User-tunable settings, editable through the profile patch row. */
export const Config = z.object({
  /** Optional subdirectory of the workspace that holds the session folders. Empty means the workspace root. */
  parentDir: z.string().default(''),
  /** Also create a dedicated folder for subagent sessions instead of sharing the parent session's folder. */
  applyToSubagents: z.boolean().default(false),
})

/** Prompt section name owned by this plugin. */
const SECTION = 'session-folder:policy'
/** Maximum folder-name length after sanitization. */
const MAX_NAME = 80
/** Windows reserved device names that cannot be folder names. */
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/**
 * Turn a session title into a safe folder name on Windows, macOS, and Linux.
 * @param {unknown} raw - title text.
 * @returns {string} sanitized name, or '' when nothing usable remains.
 */
function sanitizeTitle(raw) {
  if (typeof raw !== 'string') return ''
  let name = raw.normalize('NFC')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[-. ]+$/g, '')
    .slice(0, MAX_NAME)
    .replace(/[-. ]+$/g, '')
  if (name.length === 0) return ''
  if (RESERVED.test(name)) name = `-${name}`
  return name
}

/** Whether a path exists (any entry type). */
async function exists(target) {
  try { await stat(target); return true } catch { return false }
}

/** Whether a path is an existing directory. */
async function isDir(target) {
  try { return (await stat(target)).isDirectory() } catch { return false }
}

/**
 * Register the plugin.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {{ parentDir?: string, applyToSubagents?: boolean }} [config] - validated row config.
 */
export function apply(ctx, config = {}) {
  const parentDir = typeof config.parentDir === 'string' ? config.parentDir : ''
  const applyToSubagents = config.applyToSubagents === true
  /** Live per-session state; a derived cache, rebuilt from the filesystem on resume. */
  const states = new Map()

  const shortId = (id) => String(id).replace(/[^a-zA-Z0-9]/g, '').slice(-8) || 'session'

  /** Workspace root for one session, or undefined when tools run on a remote host. */
  function rootOf(session) {
    if (ctx.workingDirectory.host(session) !== undefined) return undefined
    const base = ctx.workingDirectory.get(session)
    return parentDir ? path.resolve(base, parentDir) : base
  }

  /** Pick a folder name that does not collide with an existing entry. */
  async function uniqueName(root, base, id8) {
    if (!(await exists(path.join(root, base)))) return base
    let candidate = `${base}-${id8}`
    let n = 2
    while (await exists(path.join(root, candidate))) {
      candidate = `${base}-${id8}-${n}`
      n += 1
    }
    return candidate
  }

  /** Apply the pending title at a safe boundary: rename an existing folder, or just replan the name. */
  async function applyPendingRename(state) {
    const desired = state.pendingTitle
    if (!desired || desired === state.dirName) { state.pendingTitle = undefined; return }
    const current = path.join(state.root, state.dirName)
    try {
      const name = await uniqueName(state.root, desired, state.id8)
      const target = path.join(state.root, name)
      if (target === current) { state.pendingTitle = undefined; return }
      if (await isDir(current)) {
        try {
          await rename(current, target)
        } catch (error) {
          // A vanished folder (user deleted it) leaves nothing to move.
          if (error?.code !== 'ENOENT') throw error
        }
      }
      // Whether moved or not created yet, the session now writes under the new name.
      state.dirName = name
      state.pendingTitle = undefined
      ctx.logger.info(`session-folder: session ${state.id} folder name set to "${name}"`)
    } catch (error) {
      // Keep the pending title so the next boundary retries the rename.
      ctx.logger.warn(`session-folder: rename failed for session ${state.id}: ${String(error)}`)
    }
  }

  /**
   * Plan or adopt the output folder for one agent's session. Nothing is
   * created on disk here: the first file write creates the folder.
   * Never throws: a filesystem failure must not fail session creation.
   */
  async function setup(agent, source) {
    try {
      const session = agent.session
      if (states.has(session.id)) return
      const origin = session.header.origin
      if (origin === 'side' || origin === 'rewind') return
      if (origin === 'subagent' && !applyToSubagents) return
      const root = rootOf(session)
      if (root === undefined) return
      const id8 = shortId(session.id)
      const title = ctx.get('sessionTitle')?.get(session)?.title
      const titled = sanitizeTitle(title)
      const provisional = `session-${id8}`
      // Adopt a folder an earlier lifecycle of this session already created.
      // A fresh session never adopts: a same-named folder belongs to someone else.
      let dirName
      if (source !== 'startup') {
        const candidates = []
        if (titled) candidates.push(titled, `${titled}-${id8}`)
        candidates.push(provisional)
        for (const candidate of candidates) {
          if (await isDir(path.join(root, candidate))) { dirName = candidate; break }
        }
      }
      if (dirName === undefined) dirName = await uniqueName(root, titled || provisional, id8)
      const state = { id: session.id, session, agent, root, id8, dirName, pendingTitle: undefined }
      states.set(session.id, state)
      ctx.logger.info(`session-folder: session ${session.id} plans folder "${dirName}" in ${root}`)
      // Align an adopted or planned name with the current session title.
      if (titled && titled !== dirName) {
        state.pendingTitle = titled
        if (agent.status === 'idle') void applyPendingRename(state)
      }
    } catch (error) {
      ctx.logger.warn(`session-folder: setup failed for session ${agent.id}: ${String(error)}`)
    }
  }

  ctx.on('agent/created', async ({ agent, source }) => {
    await setup(agent, source)
  })

  // Title events arrive after the first user message (fallback) and possibly
  // again when an LLM title or a user rename lands. Rename only at a safe
  // boundary: immediately while idle, otherwise before the next step assembles.
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'session/title') return
    const state = states.get(session.id)
    if (state === undefined) return
    const desired = sanitizeTitle(event.data.title)
    if (desired.length === 0 || desired === state.dirName) return
    state.pendingTitle = desired
    if (state.agent.status === 'idle') void applyPendingRename(state)
  })

  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const state = states.get(agent.id)
    if (state !== undefined && state.pendingTitle !== undefined) await applyPendingRename(state)
    return next()
  })

  // A single-step turn ends without another pre-step: rename once idle.
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle') return
    const state = states.get(agent.id)
    if (state !== undefined && state.pendingTitle !== undefined) void applyPendingRename(state)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    states.delete(agent.id)
  })

  ctx.effect(() => () => { states.clear() }, 'session-folder: clear live state')

  ctx.systemPrompt.section({
    name: SECTION,
    order: ctx.systemPrompt.getSectionOrder('TOOL_APPLY_PATCH') + 10,
    interpolate: false,
    retirement: 'The session output folder policy no longer applies.',
    text: (context) => {
      const agent = context.agent
      if (agent === undefined) return ''
      // Subagents share the root session's folder unless they own one.
      let session = agent.session
      let state
      for (let depth = 0; depth < 8 && session !== undefined; depth += 1) {
        state = states.get(session.id)
        if (state !== undefined) break
        const parentId = session.header.parentSession
        session = parentId === undefined ? undefined : ctx.sessions.get(parentId)
      }
      if (state === undefined) return ''
      const absolute = path.join(state.root, state.dirName)
      return [
        `Session output folder: ${JSON.stringify(absolute)}.`,
        `Save every file you newly create in this session inside the folder "${state.dirName}" under the working directory, for example "${state.dirName}/report.docx". This covers documents, spreadsheets, slides, images, code, archives, and every other generated artifact.`,
        'The folder is created automatically when you write the first file; do not create it in advance and do not create it when no file is produced. Leave existing files where they are; only newly created files go into this folder. When referencing or presenting a file you created, use its path inside this folder. If the user explicitly asks for a file at another location, follow the user.',
      ].join('\n')
    },
  })

  // Plugin reload over live agents: rebuild the derived state without new creation events.
  for (const agent of ctx.agents.list()) void setup(agent, 'resume')
}

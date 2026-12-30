/**
 * complete-delete — Host half.
 *
 * DSH 0.3.0-rc.4 has no public "delete a Session" capability: session logs are
 * append-only and are not removed by Archive. This plugin fills that gap for
 * the shipped JSONL session backend. Its one destructive operation is exposed
 * to the browser through a same-origin, owner-only HTTP route; ordinary model
 * tools deliberately cannot call it.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'

export const inject = [
  'agents',
  'sessionPersistence',
  'sessions',
  'storageDomain',
  'webServer',
  'workspaceRegistry',
]

export const ROUTE_DELETE = '/session-delete/delete'

const MAX_BODY_BYTES = 8192
const AGENT_LIFECYCLE_LABEL_PREFIX = 'agentLoop.lifecycle('

/** An expected delete failure with an HTTP status and a stable, translatable code. */
class SessionDeleteFailure extends Error {
  /**
   * @param {string} code - stable machine-readable reason.
   * @param {string} message - diagnostic detail (logged; the client localizes known codes).
   * @param {number} status - HTTP status for the route response.
   */
  constructor(code, message, status = 500) {
    super(message)
    this.name = 'SessionDeleteFailure'
    this.code = code
    this.status = status
  }
}

/**
 * Read a bounded UTF-8 request body.
 * @param {import('node:http').IncomingMessage} req - request with a JSON body.
 * @returns {Promise<string>} the complete body text.
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        tooLarge = true
        chunks.length = 0
        return
      }
      if (!tooLarge) chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) {
        reject(new SessionDeleteFailure('invalid_request', 'request body is too large', 413))
        return
      }
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', () => {
      reject(new SessionDeleteFailure('invalid_request', 'request body could not be read', 400))
    })
  })
}

/**
 * Write one JSON response. Error payloads never include filesystem paths.
 * @param {import('node:http').ServerResponse} res - response to finish.
 * @param {number} status - HTTP status.
 * @param {unknown} payload - JSON-serializable response body.
 */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

/**
 * Validate an untrusted id without prescribing the session-id format.
 * @param {unknown} value - raw JSON field.
 * @returns {string | undefined} a safe id, or undefined.
 */
function sessionIdOf(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return undefined
  if (/[\u0000-\u001f\u007f]/.test(value)) return undefined
  return value
}

/**
 * Find the live Agent lifecycle effect(s) for one Session.
 *
 * AgentRegistry only hands the owning caller an AgentHandle, and the API
 * Session Controller drops that handle after resuming a Session. The handle's
 * disposer is the same wrapper the Agent Loop registered as the labeled
 * `agentLoop.lifecycle(<id>)` effect on its owner fiber (the label is present
 * in every audited release from 0.2.3-alpha.4 through 0.3.0-rc.4). Locating
 * that wrapper lets us run the framework's real teardown (cancel + quiesce,
 * unregister, detach the Session, drain and close its write handle, unwind the
 * Agent scope) instead of faking a half-disposal. Only lifecycle effects for
 * the requested id are considered; a build that renames the owner prefix is
 * handled by the narrow `*.lifecycle(<id>)` fallback below.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {string} sessionId - target Session id.
 * @returns {Array<() => unknown>} matching lifecycle disposers.
 */
function findAgentLifecycleDisposers(ctx, sessionId) {
  const exactLabel = `${AGENT_LIFECYCLE_LABEL_PREFIX}${sessionId})`
  const compatibleSuffix = `.lifecycle(${sessionId})`
  const exact = []
  const compatible = []
  // `ctx.registry` is the shared plugin registry inherited from the root
  // context. (The root Context is stored under a symbol, not `.root`; reading
  // an unrelated `.root` service would silently inspect the wrong registry.)
  const registry = ctx.registry
  if (registry === undefined || typeof registry.values !== 'function') return exact
  for (const runtime of registry.values()) {
    const fibers = runtime?.fibers
    if (fibers === undefined) continue
    for (const fiber of fibers) {
      // Cordis exposes effect metadata through getEffects(); the disposer
      // wrappers themselves live in the fiber's private DisposableList.
      const disposables = fiber?._disposables
      if (disposables === undefined) continue
      for (const disposer of Array.from(disposables)) {
        if (typeof disposer !== 'function') continue
        for (const symbol of Object.getOwnPropertySymbols(disposer)) {
          let meta
          try { meta = disposer[symbol] } catch { continue }
          if (meta !== null && typeof meta === 'object') {
            if (meta.label === exactLabel) {
              exact.push(disposer)
              break
            }
            if (typeof meta.label === 'string' && meta.label.endsWith(compatibleSuffix)) {
              compatible.push(disposer)
              break
            }
          }
        }
      }
    }
  }
  // Prefer the known label. A renamed owner prefix is accepted only when no
  // exact match exists, so another plugin's same-id lifecycle is never
  // touched when the real Agent Loop effect is present.
  return exact.length > 0 ? exact : compatible
}

/**
 * Derive and check the session-owned directory before anything is destroyed.
 * The path comes from the persistence backend's own snapshot; the request only
 * supplies the id that selects it.
 * @param {{ location?: { kind: string, path: string } }} snapshot - persistence snapshot.
 * @param {string} sessionId - requested Session id.
 * @returns {Promise<string | undefined>} the directory to remove, if materialized.
 */
async function sessionDirectoryOf(snapshot, sessionId) {
  const location = snapshot.location
  if (location === undefined) return undefined
  if (location.kind !== 'jsonl') {
    throw new SessionDeleteFailure(
      'unsupported_backend',
      `session deletion supports the JSONL backend only (found "${String(location.kind)}")`,
      409,
    )
  }
  const dir = path.dirname(location.path)
  if (path.basename(dir) !== sessionId) {
    throw new SessionDeleteFailure(
      'delete_failed',
      `refusing to remove a directory that is not named after session "${sessionId}"`,
      500,
    )
  }
  let stat
  try {
    stat = await fs.lstat(dir)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new SessionDeleteFailure(
      'delete_failed',
      `session directory for "${sessionId}" is not a plain directory`,
      500,
    )
  }
  return dir
}

/**
 * Remove a projection-cache row through the open storage domain. The cache's
 * detach handler queues one final checkpoint; domain writes are serialized, so
 * a delete issued after teardown completes lands behind that write.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {string} sessionId - deleted Session id.
 * @returns {Promise<boolean>} whether a cached row was removed.
 */
async function removeProjectionCache(ctx, sessionId) {
  const domain = ctx.storageDomain.get('session_projcache')
  if (domain === undefined) return false
  return domain.table('sessions').delete(sessionId)
}

/**
 * Drop every Workspace accounting slot and registry-global archive/pin
 * reference. Unarchive/unpin are existence-free by contract, so they remain
 * valid cleanup after the log has gone.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {string} sessionId - deleted Session id.
 * @param {string[]} warnings - collected non-fatal cleanup failures.
 */
async function removeWorkspaceReferences(ctx, sessionId, warnings) {
  for (const workspace of ctx.workspaceRegistry.list()) {
    let holds = false
    try { holds = workspace.sessionIds.includes(sessionId) } catch { /* fall through */ }
    if (!holds) continue
    try {
      await workspace.detachSession(sessionId)
    } catch (error) {
      warnings.push(`workspace "${workspace.id}" detach failed: ${error?.message ?? String(error)}`)
    }
  }
  try {
    await ctx.workspaceRegistry.unpinSession(sessionId)
  } catch (error) {
    warnings.push(`unpin failed: ${error?.message ?? String(error)}`)
  }
  try {
    await ctx.workspaceRegistry.unarchiveSession(sessionId)
  } catch (error) {
    warnings.push(`unarchive failed: ${error?.message ?? String(error)}`)
  }
}

/**
 * Delete one persisted conversation. This is the single implementation behind
 * the browser action.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {string} sessionId - requested Session id.
 * @returns {Promise<{ ok: true, sessionId: string, wasLive: boolean, warnings: string[] }>} result.
 */
export async function deleteSession(ctx, sessionId) {
  const persistence = ctx.sessionPersistence
  let snapshot = await persistence.stat(sessionId)
  const liveSession = ctx.sessions.get(sessionId)
  const liveAgent = ctx.agents.get(sessionId)
  const wasLive = liveSession !== undefined || liveAgent !== undefined
  if (snapshot === undefined && !wasLive) {
    throw new SessionDeleteFailure('not_found', `session "${sessionId}" does not exist`, 404)
  }

  // Validate the destructive target BEFORE stopping any live work.
  const sessionDir = snapshot === undefined ? undefined : await sessionDirectoryOf(snapshot, sessionId)

  if (liveAgent !== undefined) {
    let disposers
    try {
      disposers = findAgentLifecycleDisposers(ctx, sessionId)
    } catch (error) {
      disposers = []
      ctx.logger?.warn?.(`session-delete: could not inspect Agent lifecycle effects: ${error?.message ?? String(error)}`)
    }
    if (disposers.length === 0) {
      throw new SessionDeleteFailure(
        'live_session_unsupported',
        `could not locate the Agent lifecycle effect for live session "${sessionId}"`,
        409,
      )
    }
    for (const dispose of disposers) await dispose()
  }

  // A live store entry without a registered Agent is unusual, but can be
  // detached through the store entry's own single-shot disposer.
  if (ctx.sessions.get(sessionId) !== undefined) {
    const entry = ctx.sessions.store?.get?.(sessionId)
    if (typeof entry?.detach !== 'function') {
      throw new SessionDeleteFailure(
        'live_session_unsupported',
        `could not detach live session "${sessionId}"`,
        409,
      )
    }
    entry.detach()
  }
  if (ctx.agents.get(sessionId) !== undefined || ctx.sessions.get(sessionId) !== undefined) {
    throw new SessionDeleteFailure('delete_failed', `session "${sessionId}" is still live after teardown`, 500)
  }

  // A teardown may have flushed or migrated the log. Re-check the same
  // backend-owned location before removing the whole Session directory.
  snapshot = await persistence.stat(sessionId)
  let removableDir = sessionDir
  if (snapshot !== undefined) {
    const currentDir = await sessionDirectoryOf(snapshot, sessionId)
    if (currentDir !== undefined) removableDir = currentDir
  }
  if (removableDir !== undefined) {
    await fs.rm(removableDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
    try {
      await fs.lstat(removableDir)
      throw new SessionDeleteFailure('delete_failed', `session directory for "${sessionId}" still exists`, 500)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }

  const warnings = []
  try {
    await removeProjectionCache(ctx, sessionId)
  } catch (error) {
    warnings.push(`projection cache cleanup failed: ${error?.message ?? String(error)}`)
  }
  await removeWorkspaceReferences(ctx, sessionId, warnings)

  // The log is the authority: never report success while persistence still
  // lists the target. This also catches a path that was not materialized.
  const remaining = await persistence.stat(sessionId)
  if (remaining !== undefined) {
    throw new SessionDeleteFailure('delete_failed', `session "${sessionId}" remains in session storage`, 500)
  }

  // Cold Sessions are not disposed by the Agent registry, so notify every
  // connected Client explicitly that this list row is gone. For a live target
  // Session Controller already emitted the same idempotent notification.
  try {
    ctx.emit('api-session/removed', sessionId)
  } catch (error) {
    warnings.push(`client notification failed: ${error?.message ?? String(error)}`)
  }
  for (const warning of warnings) ctx.logger?.warn?.(`session-delete: ${warning}`)
  ctx.logger?.info?.(`session-delete: deleted session "${sessionId}"${wasLive ? ' (live)' : ''}`)
  return { ok: true, sessionId, wasLive, warnings }
}

/**
 * Host plugin entry.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 */
export function apply(ctx) {
  const inFlight = new Set()

  /**
   * Serialize one same-id deletion without making a concurrent request wait
   * behind an unbounded operation.
   * @param {string} sessionId - validated id.
   */
  async function runDelete(sessionId) {
    if (inFlight.has(sessionId)) {
      throw new SessionDeleteFailure('conflict', `session "${sessionId}" is already being deleted`, 409)
    }
    inFlight.add(sessionId)
    try {
      return await deleteSession(ctx, sessionId)
    } finally {
      inFlight.delete(sessionId)
    }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    auth: 'required',
    path: ROUTE_DELETE,
    handler: async (req, res, peer) => {
      if (peer?.principal.kind !== 'owner') {
        sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'owner access required' } })
        return
      }
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST')
        sendJson(res, 405, { ok: false, error: { code: 'invalid_request', message: 'use POST' } })
        return
      }
      const essence = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
      if (essence !== 'application/json') {
        sendJson(res, 415, {
          ok: false,
          error: { code: 'invalid_request', message: 'content-type must be application/json' },
        })
        return
      }
      let raw
      try {
        raw = await readBody(req)
      } catch (error) {
        sendJson(res, error?.status ?? 400, {
          ok: false,
          error: { code: error?.code ?? 'invalid_request', message: error?.message ?? 'bad request' },
        })
        return
      }
      let body
      try {
        body = JSON.parse(raw)
      } catch {
        sendJson(res, 400, { ok: false, error: { code: 'invalid_request', message: 'body must be JSON' } })
        return
      }
      const sessionId = sessionIdOf(body?.sessionId)
      if (sessionId === undefined) {
        sendJson(res, 400, {
          ok: false,
          error: { code: 'invalid_request', message: 'body must contain a non-empty string "sessionId"' },
        })
        return
      }
      try {
        const result = await runDelete(sessionId)
        sendJson(res, 200, result)
      } catch (error) {
        if (error instanceof SessionDeleteFailure) {
          ctx.logger?.warn?.(`session-delete: refused "${sessionId}" (${error.code}): ${error.message}`)
          sendJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
          return
        }
        ctx.logger?.error?.(`session-delete: deleting "${sessionId}" failed: ${error?.stack ?? String(error)}`)
        sendJson(res, 500, { ok: false, error: { code: 'delete_failed', message: error?.message ?? String(error) } })
      }
    },
  }), `session-delete: POST ${ROUTE_DELETE}`)
}

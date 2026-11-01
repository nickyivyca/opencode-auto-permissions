import { denialContinuation, normalizeAskedEvent, normalizeRepliedEvent } from "./context.ts"
import type { PermissionRequest, RuntimeContext } from "./types.ts"
import { parseConfig } from "./config.ts"
import { writeDiagnostic } from "./diagnostics.ts"

// How long a denial's continuation waits for the session to go idle. Parallel
// tool calls keep it busy until they finish, which can take minutes.
const RESUME_WAIT_MS = 10 * 60_000
const RESUME_POLL_MS = 500

type Handler = (event: unknown) => void

export function createStableRuntime(
  injectedClient: unknown,
  options: Readonly<Record<string, unknown>>,
  directory: string,
  worktree?: string,
) {
  const client = compatibleClient(injectedClient)
  const listeners = new Map<string, Set<Handler>>()
  const sessions = new Map<string, { id: string; parentID?: string }>()
  const messages = new Map<string, unknown[]>()
  const pending = new Map<string, PermissionRequest>()
  const resumeControllers = new Set<AbortController>()

  const on = (type: string, handler: Handler) => {
    const handlers = listeners.get(type) ?? new Set<Handler>()
    handlers.add(handler)
    listeners.set(type, handlers)
    return () => handlers.delete(handler)
  }

  const dispatch = (type: string, event: unknown) => {
    for (const handler of listeners.get(type) ?? []) handler(event)
  }

  const syncMessages = async (sessionID: string) => {
    const result = unwrap(await client.session.messages({ path: { id: sessionID }, query: { directory, limit: 200 } }))
    messages.set(sessionID, Array.isArray(result) ? result : [])
  }

  const syncPermissions = async () => {
    const result = unwrap(await client.permission.list({ directory }))
    if (!Array.isArray(result)) return
    pending.clear()
    for (const value of result) {
      const request = normalizeAskedEvent({ type: "permission.asked", data: value })
      if (request) pending.set(request.id, request)
    }
  }

  const root = async (sessionID: string) => {
    const seen = new Set<string>()
    let current = sessionID
    while (!seen.has(current)) {
      seen.add(current)
      let session = sessions.get(current)
      if (!session) {
        const result = unwrap(await client.session.get({ path: { id: current }, query: { directory } }))
        if (!isRecord(result) || typeof result.id !== "string") return sessionID
        session = {
          id: result.id,
          ...(typeof result.parentID === "string" ? { parentID: result.parentID } : {}),
        }
        sessions.set(current, session)
      }
      if (!session.parentID) return current
      current = session.parentID
    }
    return sessionID
  }

  // A denial inside a subagent lands after OpenCode has already errored the
  // parent's task handle, so resuming it would run a session nobody awaits.
  // Unknown parentage resolves to false: this fails closed on purpose.
  const resumableSession = async (sessionID: string) => {
    await root(sessionID)
    const session = sessions.get(sessionID)
    return session !== undefined && session.parentID === undefined
  }

  const context: RuntimeContext = {
    options,
    client,
    data: {
      on,
      session: {
        root,
        get: (sessionID) => sessions.get(sessionID),
        message: {
          list: (sessionID) => messages.get(sessionID) ?? [],
          get: (sessionID, messageID) =>
            (messages.get(sessionID) ?? []).find((message) => messageIDOf(message) === messageID),
          sync: syncMessages,
        },
        permission: {
          list: (sessionID) => [...pending.values()].filter((request) => request.sessionID === sessionID),
          sync: async () => syncPermissions().catch(() => undefined),
        },
      },
      location: { default: () => ({ directory }) },
    },
    location: { directory, ...(worktree ? { worktree } : {}) },
    showToast(input) {
      if (typeof client.tui?.showToast !== "function") return
      void client.tui.showToast({ directory, ...input }).catch(() => undefined)
    },
    resumeAfterDenial(sessionID, reason, kind) {
      if (typeof client.session?.promptAsync !== "function") return
      const controller = new AbortController()
      resumeControllers.add(controller)
      const record = (event: "resumed" | "resume_failed", reasonCode?: string) => {
        writeDiagnostic(diagnosticsPath(options), {
          timestamp: new Date().toISOString(),
          event,
          sessionID,
          delivery: "resume",
          ...(reasonCode ? { reasonCode } : {}),
        })
      }
      void (async () => {
        // Subagent denials and unknown parentage are left alone (see resumableSession).
        if (!(await resumableSession(sessionID))) return
        await syncMessages(sessionID).catch(() => undefined)
        const before = latestUserMessageID(messages.get(sessionID) ?? [])
        const idle = await waitForIdle(client, sessionID, directory, controller.signal)
        if (controller.signal.aborted) return
        if (!idle) return record("resume_failed", "session_never_idle")
        // A human who wrote in the meantime has taken over; a continuation
        // now would answer a turn that has already moved on.
        await syncMessages(sessionID).catch(() => undefined)
        if (latestUserMessageID(messages.get(sessionID) ?? []) !== before) return record("resume_failed", "human_took_over")
        const routing = latestUserRouting(messages.get(sessionID) ?? [])
        unwrap(await client.session.promptAsync({
          path: { id: sessionID },
          query: { directory },
          body: {
            ...routing,
            parts: [{
              type: "text",
              text: denialContinuation(reason, kind),
            }],
          },
        }))
        record("resumed")
      })()
        .catch(() => record("resume_failed", "prompt_failed"))
        .finally(() => resumeControllers.delete(controller))
    },
  }

  return {
    context,
    async version(): Promise<string | undefined> {
      if (typeof client.global?.health !== "function") return undefined
      const result = unwrap(await client.global.health())
      return isRecord(result) && typeof result.version === "string" ? result.version : undefined
    },
    emit(event: unknown) {
      const asked = normalizeAskedEvent(event)
      if (asked?.protocol === "stable") {
        pending.set(asked.id, asked)
        dispatch("permission.asked", event)
        return
      }
      const replied = normalizeRepliedEvent(event)
      if (replied) {
        pending.delete(replied.requestID)
        dispatch("permission.replied", event)
      }
    },
    dispose() {
      listeners.clear()
      sessions.clear()
      messages.clear()
      pending.clear()
      for (const controller of resumeControllers) controller.abort()
      resumeControllers.clear()
    },
  }
}

function latestUserRouting(messages: unknown[]): {
  agent?: string
  model?: { providerID: string; modelID: string }
  variant?: string
} {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!isRecord(message)) continue
    const info = isRecord(message.info) ? message.info : message
    if (info.role !== "user") continue
    const agent = typeof info.agent === "string" ? info.agent : undefined
    const modelValue = isRecord(info.model) ? info.model : undefined
    const providerID = modelValue?.providerID
    const modelID = modelValue?.modelID ?? modelValue?.id
    const model = typeof providerID === "string" && typeof modelID === "string"
      ? { providerID, modelID }
      : undefined
    const variant = typeof modelValue?.variant === "string" ? modelValue.variant : undefined
    return {
      ...(agent ? { agent } : {}),
      ...(model ? { model } : {}),
      ...(variant ? { variant } : {}),
    }
  }
  return {}
}

async function waitForIdle(client: any, sessionID: string, directory: string, signal: AbortSignal): Promise<boolean> {
  if (typeof client.session?.status !== "function") {
    await delay(250, signal)
    return !signal.aborted
  }
  const deadline = Date.now() + RESUME_WAIT_MS
  while (!signal.aborted && Date.now() < deadline) {
    const statuses = unwrap(await client.session.status({ query: { directory } }))
    if (!isRecord(statuses) || !isRecord(statuses[sessionID]) || statuses[sessionID].type === "idle") return true
    await delay(RESUME_POLL_MS, signal)
  }
  return false
}

function latestUserMessageID(messages: unknown[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const info = (messages[index] as { info?: { id?: unknown; role?: unknown } } | undefined)?.info
    if (info?.role === "user" && typeof info.id === "string") return info.id
  }
}

function diagnosticsPath(options: Readonly<Record<string, unknown>>): string | undefined {
  try {
    return parseConfig(options).diagnosticsPath
  } catch {
    return undefined
  }
}

function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds)
    signal.addEventListener("abort", () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })
}

export function protocolForVersion(version: string | undefined): "stable" | "v2" | undefined {
  if (!version) return undefined
  if (version.startsWith("0.0.0-beta") || version.startsWith("0.0.0-next")) return "v2"
  const major = Number.parseInt(version.split(".", 1)[0] ?? "", 10)
  if (!Number.isFinite(major)) return undefined
  return major >= 2 ? "v2" : "stable"
}

function compatibleClient(value: any): any {
  if (isRecord(value)) return value
  throw new Error("OpenCode compatible authenticated client is unavailable")
}

function unwrap(result: any): unknown {
  if (result?.error) throw result.error
  let value = result?.data ?? result
  if (isRecord(value) && "data" in value) value = value.data
  return value
}

function messageIDOf(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.id === "string") return value.id
  return isRecord(value.info) && typeof value.info.id === "string" ? value.info.id : undefined
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

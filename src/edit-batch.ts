import { createHash } from "node:crypto"
import { posix } from "node:path"
import type { Decision } from "./types.ts"

/**
 * batchEdits: review a turn's edits to one file in one model call.
 *
 * OpenCode 2.x creates every tool call of an assistant message before it runs them, and an edit's
 * permission ask happens under that file's lock, so the asks for several edits to one file arrive one
 * after another. On the first ask, the plugin collects the other edit and write calls of the same
 * message that target the same file, have complete input, and have not run yet. One review decides
 * each of them. The current ask gets its own verdict; the other allow verdicts are held until their
 * asks arrive, and are used only for an ask whose call input is byte-for-byte what was reviewed.
 *
 * Every write still gets exactly one verdict from the reviewer model. A held verdict is never applied
 * to another call, and anything that might change the human's intent clears the holds first: a new
 * message in the session, an abort, any deny or ask verdict, a rejected ask, or the end of the turn.
 */

export const BATCH_TOOLS = new Set(["edit", "write"])

// Events that clear held verdicts. Subscribed only while batching is on.
export const BATCH_CLEAR_EVENTS = [
  "session.inbox.enqueued",
  "session.execution.interrupted",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.step.ended",
  "session.step.failed",
  "permission.replied",
] as const

// Prompt bounds: a group never grows past these, the current call always included.
const MAX_BATCH_CALLS = 10
const MAX_BATCH_INPUT_CHARS = 120_000
const MAX_HOLDS = 256
const MAX_MARKED = 4_096

export type ClearReason = "message" | "interrupted" | "turn_ended" | "step_ended" | "rejected" | "verdict" | "failure"

export interface BatchMember {
  callID: string
  tool: "edit" | "write"
  input: Record<string, unknown>
  // Normalised absolute path: the grouping key.
  path: string
  // SHA-256 of the canonical call input (sorted keys, normalised path): the hold key.
  hash: string
}

export interface BatchScan {
  current: BatchMember
  // The current call and the other calls that may join its group, in call order.
  group: BatchMember[]
}

export interface Held {
  decision: Decision
  // The request whose review decided this call.
  requestID: string
}

export interface EditBatcher {
  readonly holdMs: number
  /** The current call and its same-file group, or undefined when the call cannot be batched. */
  scan(sessionID: string, messageID: string, callID: string, message: unknown, directory: string | undefined): BatchScan | undefined
  /** A held verdict for exactly this call input, removed on use. Any stale entry for the call is dropped. */
  take(sessionID: string, messageID: string, member: BatchMember): Held | undefined
  /** A group review in progress that covers this call. */
  inflight(sessionID: string, messageID: string, callID: string): Promise<void> | undefined
  /**
   * Whether this call was already decided, or was part of a group, so it is never grouped again.
   * Marks outlive the turn (bounded, oldest dropped first): a decided call stays decided.
   */
  marked(sessionID: string, messageID: string, callID: string): boolean
  mark(sessionID: string, messageID: string, callIDs: string[]): void
  track(sessionID: string, messageID: string, callIDs: string[], run: Promise<void>): void
  /** Changes whenever the session's holds are cleared, so a review that started before holds nothing. */
  generation(sessionID: string): number
  hold(sessionID: string, messageID: string, member: BatchMember, held: Held, generation: number): boolean
  clearSession(sessionID: string, reason: ClearReason): number
  clearMessage(sessionID: string, messageID: string, reason: ClearReason): number
  handleEvent(event: unknown): void
  dispose(): void
}

export interface EditBatcherOptions {
  holdMs: number
  platform?: NodeJS.Platform
  now?: () => number
  onCleared?(sessionID: string, reason: ClearReason, count: number): void
}

interface HoldEntry extends Held {
  sessionID: string
  messageID: string
  hash: string
  at: number
}

export function createEditBatcher(options: EditBatcherOptions): EditBatcher {
  const windows = (options.platform ?? process.platform) === "win32"
  const now = options.now ?? Date.now
  const holds = new Map<string, HoldEntry>()
  const marks = new Set<string>()
  const running = new Map<string, Promise<void>>()
  const generations = new Map<string, number>()

  const bump = (sessionID: string) => {
    generations.set(sessionID, (generations.get(sessionID) ?? 0) + 1)
    while (generations.size > MAX_HOLDS) {
      const oldest = generations.keys().next().value
      if (oldest === undefined) break
      generations.delete(oldest)
    }
  }

  const clear = (sessionID: string, reason: ClearReason, matches: (entry: HoldEntry) => boolean) => {
    bump(sessionID)
    let count = 0
    for (const [key, entry] of holds) {
      if (entry.sessionID === sessionID && matches(entry)) {
        holds.delete(key)
        count++
      }
    }
    if (count > 0) options.onCleared?.(sessionID, reason, count)
    return count
  }

  const batcher: EditBatcher = {
    holdMs: options.holdMs,
    scan(sessionID, messageID, callID, message, directory) {
      const calls = toolCalls(message)
      const own = calls.find((call) => call.id === callID)
      const current = own ? member(own, directory, windows) : undefined
      if (!current) return undefined
      const group: BatchMember[] = []
      let chars = 0
      for (const call of calls) {
        const candidate = call.id === callID ? current : member(call, directory, windows)
        if (!candidate || candidate.path !== current.path) continue
        if (call.id !== callID && marks.has(markKey(sessionID, messageID, call.id))) continue
        const size = JSON.stringify(candidate.input).length
        if (call.id !== callID && (group.length >= MAX_BATCH_CALLS - 1 || chars + size > MAX_BATCH_INPUT_CHARS)) continue
        chars += size
        group.push(candidate)
      }
      return { current, group }
    },
    take(sessionID, messageID, candidate) {
      const key = markKey(sessionID, messageID, candidate.callID)
      const entry = holds.get(key)
      if (!entry) return undefined
      holds.delete(key)
      if (entry.hash !== candidate.hash || now() - entry.at > options.holdMs) return undefined
      return { decision: entry.decision, requestID: entry.requestID }
    },
    inflight(sessionID, messageID, callID) {
      return running.get(markKey(sessionID, messageID, callID))
    },
    marked(sessionID, messageID, callID) {
      return marks.has(markKey(sessionID, messageID, callID))
    },
    mark(sessionID, messageID, callIDs) {
      for (const callID of callIDs) {
        const key = markKey(sessionID, messageID, callID)
        marks.delete(key)
        marks.add(key)
      }
      while (marks.size > MAX_MARKED) {
        const oldest = marks.values().next().value
        if (oldest === undefined) break
        marks.delete(oldest)
      }
    },
    track(sessionID, messageID, callIDs, run) {
      const keys = callIDs.map((callID) => markKey(sessionID, messageID, callID))
      for (const key of keys) running.set(key, run)
      void run.finally(() => {
        for (const key of keys) if (running.get(key) === run) running.delete(key)
      }).catch(() => undefined)
    },
    generation(sessionID) {
      return generations.get(sessionID) ?? 0
    },
    hold(sessionID, messageID, candidate, held, generation) {
      if (held.decision.kind !== "allow" && held.decision.kind !== "allow_session") return false
      if ((generations.get(sessionID) ?? 0) !== generation) return false
      const key = markKey(sessionID, messageID, candidate.callID)
      holds.delete(key)
      holds.set(key, { ...held, sessionID, messageID, hash: candidate.hash, at: now() })
      while (holds.size > MAX_HOLDS) {
        const oldest = holds.keys().next().value
        if (oldest === undefined) break
        holds.delete(oldest)
      }
      return true
    },
    clearSession(sessionID, reason) {
      return clear(sessionID, reason, () => true)
    },
    clearMessage(sessionID, messageID, reason) {
      return clear(sessionID, reason, (entry) => entry.messageID === messageID)
    },
    handleEvent(event) {
      if (!isRecord(event) || typeof event.type !== "string") return
      const data = isRecord(event.data) ? event.data : isRecord(event.properties) ? event.properties : undefined
      const sessionID = typeof data?.sessionID === "string" ? data.sessionID : undefined
      if (!sessionID) return
      switch (event.type) {
        case "session.inbox.enqueued":
          // Any new input, typed by the human or not, may change what the turn should do.
          batcher.clearSession(sessionID, "message")
          return
        case "session.execution.interrupted":
          batcher.clearSession(sessionID, "interrupted")
          return
        case "session.execution.succeeded":
        case "session.execution.failed":
          batcher.clearSession(sessionID, "turn_ended")
          return
        case "session.step.ended":
        case "session.step.failed":
          if (typeof data?.assistantMessageID === "string") batcher.clearMessage(sessionID, data.assistantMessageID, "step_ended")
          else batcher.clearSession(sessionID, "step_ended")
          return
        case "permission.replied":
          if (data?.reply === "reject") batcher.clearSession(sessionID, "rejected")
          return
      }
    },
    dispose() {
      holds.clear()
      marks.clear()
      running.clear()
      generations.clear()
    },
  }
  return batcher
}

function markKey(sessionID: string, messageID: string, callID: string): string {
  return JSON.stringify([sessionID, messageID, callID])
}

interface ToolCall {
  id: string
  name: string
  status: string
  input: unknown
}

/** The tool calls of a 2.x assistant message, in call order. Other shapes yield none. */
function toolCalls(message: unknown): ToolCall[] {
  if (!isRecord(message) || message.type !== "assistant" || !Array.isArray(message.content)) return []
  return message.content.flatMap((item: unknown) => {
    if (!isRecord(item) || item.type !== "tool" || typeof item.id !== "string" || typeof item.name !== "string") return []
    if (!isRecord(item.state) || typeof item.state.status !== "string") return []
    return [{ id: item.id, name: item.name, status: item.state.status, input: item.state.input }]
  })
}

/**
 * A call that may be batched: an edit or write whose input is complete (status "running": the input
 * finished streaming and was parsed) and well-formed. A completed or failed call has run already; a
 * streaming call's input may still change.
 */
function member(call: ToolCall, directory: string | undefined, windows: boolean): BatchMember | undefined {
  if (!BATCH_TOOLS.has(call.name) || call.status !== "running" || !isRecord(call.input)) return undefined
  const input = call.input
  if (typeof input.path !== "string" || !input.path) return undefined
  if (call.name === "edit" && (typeof input.oldString !== "string" || typeof input.newString !== "string")) return undefined
  if (call.name === "write" && typeof input.content !== "string") return undefined
  const path = normaliseFilePath(input.path, directory, windows)
  if (!path) return undefined
  return { callID: call.id, tool: call.name as BatchMember["tool"], input, path, hash: callHash(call.name, input, path) }
}

/**
 * The file a call targets, as one comparable string: relative paths resolved against the session
 * directory, `.` and `..` resolved; on Windows, backslashes and case folded. Undefined for a path on
 * another machine (`env:/x`) or a relative path with no directory to resolve it against.
 */
export function normaliseFilePath(raw: string, directory: string | undefined, windows: boolean): string | undefined {
  if (/^[^/\\:]{2,}:/.test(raw)) return undefined
  const absolute = (value: string) => value.startsWith("/") || (windows && /^[A-Za-z]:\//.test(value))
  let value = windows ? raw.replaceAll("\\", "/") : raw
  if (!absolute(value)) {
    if (!directory) return undefined
    const base = windows ? directory.replaceAll("\\", "/") : directory
    if (!absolute(base)) return undefined
    value = `${base}/${value}`
  }
  let prefix = ""
  if (windows && /^[A-Za-z]:\//.test(value)) {
    prefix = value.slice(0, 2)
    value = value.slice(2)
  }
  let normalised = posix.normalize(value)
  if (normalised.length > 1 && normalised.endsWith("/")) normalised = normalised.slice(0, -1)
  const result = prefix + normalised
  return windows ? result.toLowerCase() : result
}

/** SHA-256 of the call's tool name and input, keys sorted, with the path in its normalised form. */
export function callHash(tool: string, input: Record<string, unknown>, path: string): string {
  return createHash("sha256").update(canonicalJson({ tool, input: { ...input, path } })).digest("hex")
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`
  if (isRecord(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

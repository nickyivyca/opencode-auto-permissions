import { Plugin as V2Plugin } from "@opencode-ai/plugin"
import { REVIEWER_AGENT_ID, reviewerSystemPrompt, SERVER_REVIEW_MARKER } from "./agent.ts"
import { parseConfig } from "./config.ts"
import { denialContinuation, sameLocation, SERVER_PLUGIN_ID } from "./context.ts"
import { describeError, writeDiagnostic } from "./diagnostics.ts"
import { evaluationBudgetMs, installEvaluateHook, type PermissionHookDomain } from "./evaluate.ts"
import { OpenCodeClientAdapter, REVIEWER_DIRECTORY } from "./opencode-client.ts"
import { createSettledLedger, evaluationKey, installEscalationHook } from "./reply-path.ts"
import { createDecider, installReviewer, type ReviewerOverrides } from "./reviewer.ts"
import { createStableRuntime, protocolForVersion } from "./stable.ts"
import type { PermissionRequest, RuntimeContext } from "./types.ts"
import { globalConfigDirectory } from "./instructions.ts"
import { createTrustedPaths, type TrustedPaths } from "./trusted-paths.ts"
import { BATCH_CLEAR_EVENTS, createEditBatcher, type EditBatcher } from "./edit-batch.ts"
import { toolOutputLookup, type ToolAfterEvent, type ToolOutputLookup } from "./own-tool-output.ts"

const REVIEWER_DESCRIPTION = "Hidden, no-tool permission reviewer used by OpenCode Auto Permissions."
const MAX_SESSION_CACHE = 256
const MAX_MESSAGE_CACHE = 32
const MAX_PERMISSION_CACHE = 64
const MAX_MESSAGES_PER_SESSION = 200

const v2Plugin = V2Plugin.define({
  id: SERVER_PLUGIN_ID,
  async setup(context) {
    const config = parseConfig(context.options)
    await context.agent.transform((draft) => {
      draft.update(REVIEWER_AGENT_ID, (agent) => {
        if (config.model) agent.model = config.model as unknown as typeof agent.model
        agent.system = reviewerSystemPrompt(config.ask, { readFiles: config.readFiles, writeReview: config.writeReview })
        agent.description = REVIEWER_DESCRIPTION
        agent.mode = "subagent"
        agent.hidden = true
        // Two, as on the 1.x path (see legacyPlugin). The 2.x reviewer runs through session.generate,
        // which has no step loop, so this only matters if a runtime routes it through the agent loop.
        agent.steps = 2
        agent.permissions = [{ action: "*", resource: "*", effect: "deny" }]
      })
    })
    if (config.runtime === "stable") return
    if (context.location?.directory === REVIEWER_DIRECTORY) return
    const capOutput = await installReviewerOutputCap(context, config.maxOutputTokens)
    let cleanup: (() => void) | undefined
    const canEvaluate = supportsEvaluateReview(context)
    const canReply = supportsServerV2Review(context)
    const trusted = trustedPathsFor(config)
    const batching = installEditBatching(context, config)
    const batch = batching?.batcher
    if (config.reviewPath !== "evaluate" && canReply) {
      cleanup = await installServerReplyReviewer(context, config, canEvaluate, trusted, batch)
    } else if (canEvaluate) {
      cleanup = await installServerEvaluateReviewer(context, config, trusted, batch)
    } else if (canReply) {
      cleanup = installServerV2Reviewer(context, config.diagnosticsPath, { ...trustedOverride(context, trusted), ...(batch ? { batch } : {}) })
    }
    if (!cleanup) {
      batching?.stop()
      capOutput?.()
      return
    }
    const stopReviewer = cleanup
    cleanup = () => {
      stopReviewer()
      batching?.stop()
      capOutput?.()
    }
    try {
      // Advertise that this location has an active server reviewer. The TUI
      // fallback checks this marker instead of assuming plugin presence means
      // the server installed a reviewer.
      await context.agent.transform((draft) => {
        draft.update(REVIEWER_AGENT_ID, (agent) => {
          agent.description = `${REVIEWER_DESCRIPTION} ${SERVER_REVIEW_MARKER}`
        })
      })
    } catch (error) {
      cleanup()
      throw error
    }
    return cleanup
  },
})

/**
 * OpenCode 2.x evaluates each permission through `ctx.permission.hook("evaluate")`
 * before anyone is asked. Reviewing there settles the request in every client
 * (TUI, web, desktop, `run`) without a reply race: `run` and other unattended
 * sessions reject a pending ask at once, so an event-driven reply arrives too late.
 */
function supportsEvaluateReview(context: unknown): boolean {
  const value = context as Record<string, any>
  return (
    typeof value?.permission?.hook === "function" &&
    typeof value?.session?.get === "function" &&
    typeof value?.session?.context === "function" &&
    typeof value?.session?.create === "function" &&
    typeof value?.session?.generate === "function" &&
    typeof value?.session?.remove === "function"
  )
}

/**
 * batchEdits: the held verdicts for this location, cleared by session events. Off without an event
 * stream: holds that nothing can clear would outlive a message the human typed mid-turn.
 */
function installEditBatching(
  context: any,
  config: ReturnType<typeof parseConfig>,
): { batcher: EditBatcher; stop(): void } | undefined {
  if (config.batchEdits === false || typeof context.event?.subscribe !== "function") return undefined
  const batcher = createEditBatcher({
    holdMs: config.batchHoldMs,
    onCleared(sessionID, clearReason, clearedCount) {
      writeDiagnostic(config.diagnosticsPath, {
        timestamp: new Date().toISOString(),
        event: "batch_cleared",
        sessionID,
        clearReason,
        clearedCount,
      })
    },
  })
  const abortController = new AbortController()
  const stream = context.event.subscribe({ types: [...BATCH_CLEAR_EVENTS], signal: abortController.signal }) as AsyncIterable<unknown>
  void (async () => {
    try {
      for await (const event of stream) {
        if (abortController.signal.aborted) break
        batcher.handleEvent(event)
      }
    } catch {
      // Subscription aborted or closed on plugin disposal.
    }
  })()
  return {
    batcher,
    stop() {
      abortController.abort("plugin disposed")
      batcher.dispose()
    },
  }
}

/** The trusted-folder lists, when the trustedPaths option is set. */
function trustedPathsFor(config: ReturnType<typeof parseConfig>): TrustedPaths | undefined {
  if (!config.trustedPaths) return undefined
  return createTrustedPaths({ rules: config.trustedPaths, globalConfigDir: globalConfigDirectory(undefined, undefined, config.globalConfigDir) })
}

function trustedOverride(context: any, trusted: TrustedPaths | undefined): Pick<ReviewerOverrides, "trusted"> {
  if (!trusted) return {}
  const projectID = typeof context.location?.project?.id === "string" ? context.location.project.id : undefined
  return { trusted: { paths: trusted, ...(projectID ? { projectID } : {}) } }
}

async function installServerEvaluateReviewer(
  context: any,
  config: ReturnType<typeof parseConfig>,
  trusted: TrustedPaths | undefined,
  batch: EditBatcher | undefined,
): Promise<() => void> {
  const runtime = createServerRuntime(context, config.diagnosticsPath)
  const decider = createDecider(runtime.context, config, new OpenCodeClientAdapter(context), batch ? { batch } : {})
  writeDiagnostic(config.diagnosticsPath, { timestamp: new Date().toISOString(), event: "plugin_started" })
  const outputs = await installOwnToolOutput(context, config, runtime.context)
  const registration = await installEvaluateHook(
    context.permission as PermissionHookDomain,
    decider,
    config,
    context.location,
    undefined,
    trusted,
    outputs?.lookup,
  )
  return () => {
    void disposeRegistration(registration)
    outputs?.dispose()
    decider.dispose()
    runtime.clear()
  }
}

/**
 * ownToolOutput: the lookup the evaluate hook settles own saved outputs with, and a tool `execute.after` hook
 * that records each completed shell call's output file. Undefined when the option is off.
 */
async function installOwnToolOutput(
  context: any,
  config: ReturnType<typeof parseConfig>,
  runtime: RuntimeContext,
): Promise<{ lookup: ToolOutputLookup; dispose(): void } | undefined> {
  if (!config.ownToolOutput) return undefined
  const projectID = typeof context.location?.project?.id === "string" ? context.location.project.id : undefined
  const lookup = toolOutputLookup(runtime, { dataDir: config.opencodeDataDir, projectID })
  const registration = typeof context.tool?.hook === "function"
    ? await context.tool.hook("execute.after", (event: ToolAfterEvent) => lookup.record(event))
    : undefined
  return { lookup, dispose: () => void disposeRegistration(registration) }
}

/**
 * reviewPath "reply" and "auto". A distribution may register an evaluate hook that runs after this
 * plugin's (internal "post" plugins activate after configured ones) and turns any allow back into
 * ask. Then only a reply to the published ask can approve the request. Either way the human answers
 * whatever the review does not settle.
 * - reply: the evaluate hook only raises reviewAllowed and outsidePaths requests to ask.
 * - auto: the evaluate hook reviews as on the evaluate path and records what it settled, so a
 *   published ask it allowed is answered "once" without a second review. A published ask it never
 *   reviewed (an allow raised by a later hook) is reviewed on the reply path.
 */
async function installServerReplyReviewer(
  context: any,
  config: ReturnType<typeof parseConfig>,
  canEvaluate: boolean,
  trusted: TrustedPaths | undefined,
  batch: EditBatcher | undefined,
): Promise<() => void> {
  const settled = config.reviewPath === "auto" && canEvaluate ? createSettledLedger() : undefined
  const stopReply = installServerV2Reviewer(context, config.diagnosticsPath, {
    humanFallback: { budgetMs: evaluationBudgetMs(config), ...(settled ? { settled } : {}) },
    ...trustedOverride(context, trusted),
    ...(batch ? { batch } : {}),
  })
  let stopEvaluate: (() => void) | undefined
  try {
    if (settled) {
      const runtime = createServerRuntime(context, config.diagnosticsPath)
      const decider = createDecider(runtime.context, config, new OpenCodeClientAdapter(context), batch ? { batch } : {})
      const outputs = await installOwnToolOutput(context, config, runtime.context)
      const registration = await installEvaluateHook(
        context.permission as PermissionHookDomain,
        decider,
        config,
        context.location,
        (event, effect, decision) => settled.record(evaluationKey(event), effect, decision),
        trusted,
        outputs?.lookup,
      )
      stopEvaluate = () => {
        void disposeRegistration(registration)
        outputs?.dispose()
        decider.dispose()
        runtime.clear()
        settled.clear()
      }
    } else if (typeof context.permission?.hook === "function") {
      const registration = await installEscalationHook(context.permission as PermissionHookDomain, config, context.location)
      stopEvaluate = () => void disposeRegistration(registration)
    }
  } catch (error) {
    stopReply()
    throw error
  }
  return () => {
    stopEvaluate?.()
    stopReply()
  }
}

/**
 * Applies maxOutputTokens to the reviewer's own 2.x requests. The reviewer runs
 * through session.generate under its own agent, so the cap reaches both model
 * attempts and no other agent.
 */
async function installReviewerOutputCap(context: any, cap: number | undefined): Promise<(() => void) | undefined> {
  if (cap === undefined || typeof context?.session?.hook !== "function") return undefined
  const registration = await context.session.hook("generate", (event: { agent?: string; options?: Record<string, unknown> }) => {
    if (event.agent !== REVIEWER_AGENT_ID || !event.options) return
    const current = event.options.maxTokens
    event.options.maxTokens = typeof current === "number" ? Math.min(current, cap) : cap
  })
  return () => void disposeRegistration(registration)
}

async function disposeRegistration(registration: unknown): Promise<void> {
  if (isRecord(registration) && typeof registration.dispose === "function") await registration.dispose()
}

function supportsServerV2Review(context: unknown): boolean {
  const value = context as Record<string, any>
  return (
    typeof value?.event?.subscribe === "function" &&
    typeof value?.permission?.list === "function" &&
    typeof value?.permission?.reply === "function" &&
    typeof value?.session?.get === "function" &&
    typeof value?.session?.context === "function" &&
    typeof value?.session?.create === "function" &&
    typeof value?.session?.generate === "function" &&
    typeof value?.session?.remove === "function"
  )
}

/** The plugin's runtime view of a 2.x server: bounded session, message and permission caches. */
function createServerRuntime(context: any, diagnosticsPath: string | undefined) {
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  const sessions = new Map<string, { id: string; parentID?: string; location?: { directory?: string; workspaceID?: string } }>()
  const messages = new Map<string, unknown[]>()
  const permissions = new Map<string, PermissionRequest[]>()

  const getSession = async (sessionID: string) => {
    const cached = sessions.get(sessionID)
    if (cached) return cached
    const fetched = unwrapServerData(await context.session.get({ sessionID }))
    if (!isRecord(fetched) || typeof fetched.id !== "string") return undefined
    const info = {
      id: fetched.id,
      ...(typeof fetched.parentID === "string" ? { parentID: fetched.parentID } : {}),
      ...(isRecord(fetched.location) ? { location: fetched.location } : {}),
    }
    setBounded(sessions, sessionID, info, MAX_SESSION_CACHE)
    return info
  }

  const root = async (sessionID: string): Promise<string> => {
    const seen = new Set<string>()
    let current = sessionID
    while (!seen.has(current)) {
      seen.add(current)
      const info = await getSession(current).catch(() => undefined)
      if (!info) return sessionID
      if (!info.parentID) return current
      current = info.parentID
    }
    return sessionID
  }

  const runtimeContext: RuntimeContext = {
    options: context.options,
    client: context,
    location: context.location,
    instructionLayout: "v2",
    data: {
      on(type, handler) {
        const set = listeners.get(type) ?? new Set<(event: unknown) => void>()
        set.add(handler)
        listeners.set(type, set)
        return () => set.delete(handler)
      },
      session: {
        root,
        get: (sessionID) => sessions.get(sessionID),
        message: {
          list: (sessionID) => messages.get(sessionID) ?? [],
          get: (sessionID, messageID) =>
            (messages.get(sessionID) ?? []).find((message) => isRecord(message) && message.id === messageID),
          sync: async (sessionID) => {
            const list = unwrapServerData(await context.session.context({ sessionID }))
            const bounded = Array.isArray(list) ? list.slice(-MAX_MESSAGES_PER_SESSION) : []
            setBounded(messages, sessionID, bounded, MAX_MESSAGE_CACHE)
          },
        },
        permission: {
          list: (sessionID) => permissions.get(sessionID),
          sync: async (sessionID) => {
            const list = unwrapServerData(await context.permission.list({ sessionID }))
            setBounded(permissions, sessionID, Array.isArray(list) ? list : [], MAX_PERMISSION_CACHE)
          },
        },
      },
      location: { default: () => context.location ?? {} },
    },
    resumeAfterDenial(sessionID, reason, kind) {
      if (typeof context.session?.prompt !== "function") return
      void (async () => {
        const info = await getSession(sessionID).catch(() => undefined)
        if (!info || info.parentID) {
          writeDiagnostic(diagnosticsPath, {
            timestamp: new Date().toISOString(),
            sessionID,
            event: "resume_failed",
            errorMessage: info
              ? "denial continuation skipped for a child session"
              : "denial continuation skipped for an unknown session",
          })
          return
        }
        const text = denialContinuation(reason, kind)
        try {
          await context.session.prompt({ sessionID, text, delivery: "steer" })
          writeDiagnostic(diagnosticsPath, {
            timestamp: new Date().toISOString(),
            sessionID,
            event: "resumed",
            delivery: "steer",
          })
          return
        } catch {
          // Fall back to an idle resume below.
        }
        try {
          await context.session.prompt({ sessionID, text, resume: true })
          writeDiagnostic(diagnosticsPath, {
            timestamp: new Date().toISOString(),
            sessionID,
            event: "resumed",
            delivery: "resume_fallback",
          })
        } catch (error) {
          writeDiagnostic(diagnosticsPath, {
            timestamp: new Date().toISOString(),
            sessionID,
            event: "resume_failed",
            errorMessage: describeError(error).message,
          })
        }
      })()
    },
  }

  return {
    context: runtimeContext,
    listeners,
    getSession,
    clear() {
      listeners.clear()
      sessions.clear()
      messages.clear()
      permissions.clear()
    },
  }
}

function installServerV2Reviewer(
  context: any,
  diagnosticsPath: string | undefined,
  overrides: Pick<ReviewerOverrides, "humanFallback" | "trusted" | "batch"> = {},
): () => void {
  const runtime = createServerRuntime(context, diagnosticsPath)
  const { listeners, getSession } = runtime
  const abortController = new AbortController()
  const stopReviewer = installReviewer(runtime.context, { ...overrides, protocols: ["v2"] })
  const stream = context.event.subscribe({
    types: ["permission.asked", "permission.replied"],
    signal: abortController.signal,
  }) as AsyncIterable<unknown>

  void (async () => {
    try {
      for await (const event of stream) {
        if (abortController.signal.aborted) break
        if (!isRecord(event) || typeof event.type !== "string") continue
        if (event.type === "permission.asked") {
          const eventLocation = isRecord(event.location) ? event.location : undefined
          const sessionID = isRecord(event.data) && typeof event.data.sessionID === "string"
            ? event.data.sessionID
            : undefined
          const resolvedLocation = eventLocation ?? (sessionID ? (await getSession(sessionID).catch(() => undefined))?.location : undefined)
          if (resolvedLocation && !sameLocation(resolvedLocation, context.location)) continue
          // Never answer the reviewer's own sessions (their agent denies every tool, so this is a backstop).
          if (resolvedLocation?.directory === REVIEWER_DIRECTORY) continue
        }
        for (const handler of listeners.get(event.type) ?? []) handler(event)
      }
    } catch {
      // Subscription aborted or closed on plugin disposal.
    }
  })()

  return () => {
    abortController.abort("plugin disposed")
    stopReviewer()
    runtime.clear()
  }
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (!map.has(key) && map.size >= limit) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

function unwrapServerData(result: unknown): unknown {
  let value = result
  for (let depth = 0; depth < 3 && isRecord(value) && "data" in value; depth++) {
    value = value.data
  }
  return value
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Structural types for the stable v1 server plugin API. The current plugin
 * package dropped the v1 declarations, so the shapes the stable runtime
 * validates and calls are kept locally.
 */
export interface LegacyPluginInput {
  readonly client: unknown
  readonly directory: string
  // The git root, or "/" outside git. Bounds the instruction-file walk.
  readonly worktree?: string
}

export interface LegacyPluginConfig {
  agent?: Record<string, Record<string, unknown>>
}

export interface LegacyChatMessageInput {
  sessionID: string
  agent?: string
  [key: string]: unknown
}

export interface LegacySystemTransformInput {
  sessionID?: string
  [key: string]: unknown
}

export interface LegacyChatParamsInput {
  sessionID?: string
  agent?: string
  [key: string]: unknown
}

export interface LegacyEventInput {
  event: unknown
  [key: string]: unknown
}

export interface LegacyPluginHooks {
  config?(value: LegacyPluginConfig, ...args: unknown[]): Promise<void> | void
  "chat.message"?(input: LegacyChatMessageInput, ...args: unknown[]): Promise<void> | void
  "experimental.chat.system.transform"?(
    input: LegacySystemTransformInput,
    output: { system: string[] },
    ...args: unknown[]
  ): Promise<void> | void
  "chat.params"?(
    input: LegacyChatParamsInput,
    output: { maxOutputTokens?: number; [key: string]: unknown },
    ...args: unknown[]
  ): Promise<void> | void
  event?(input: LegacyEventInput, ...args: unknown[]): Promise<void> | void
  dispose?(...args: unknown[]): Promise<void> | void
}

export type LegacyPlugin = (
  input: LegacyPluginInput,
  options?: Readonly<Record<string, unknown>>,
) => Promise<LegacyPluginHooks>

export interface PluginModule {
  id?: string
  setup?: unknown
  server: LegacyPlugin
}

const legacyPlugin: LegacyPlugin = async (input, options = {}) => {
  const config = parseConfig(options)
  const systemPrompt = reviewerSystemPrompt(config.ask)
  const reviewerSessions = new Map<string, ReturnType<typeof setTimeout>>()
  const stable = createStableRuntime(input.client, options, input.directory, input.worktree)
  let stopStableReviewer: (() => void) | undefined
  let detectedProtocol: "stable" | "v2" | undefined
  const ownsStable = async () => {
    if (config.runtime !== "auto") return config.runtime === "stable"
    if (detectedProtocol) return detectedProtocol === "stable"
    const detected = protocolForVersion(await stable.version())
    if (detected) detectedProtocol = detected
    return detected === "stable"
  }
  const startStableReviewer = async () => {
    if (!(await ownsStable())) return false
    stopStableReviewer ??= installReviewer(stable.context, { protocols: ["stable"] })
    return true
  }
  return {
    async config(value: LegacyPluginConfig) {
      value.agent ??= {}
      const reviewer = {
        ...(config.model ? { model: `${config.model.providerID}/${config.model.id}` } : {}),
        ...(config.model?.variant ? { variant: config.model.variant } : {}),
        prompt: systemPrompt,
        description: "Hidden, no-tool permission reviewer used by OpenCode Auto Permissions.",
        mode: "subagent",
        hidden: true,
        // Two, not one: OpenCode 1.x treats step >= steps as the last step and then appends an
        // assistant message "MAXIMUM STEPS REACHED ... Respond with text only ... Any attempt to use
        // tools is a critical violation", while the same request requires the StructuredOutput tool
        // (tool_choice "required"). With steps 1 every review got that contradiction. DeepSeek's API
        // enforces tool_choice, but Qwen3.8 on llama-server wrote text first in about a third of
        // reviews and once until its output cap. With 2, the first step is a normal one; every tool
        // but StructuredOutput is denied, and a text-only reply still ends the loop.
        steps: 2,
        // Keep the read tool present so OpenCode's free-tier provenance check
        // accepts reviewer requests; the wildcard permission below still denies
        // every real read.
        tools: { "*": false, read: true },
        permission: { "*": "deny" },
      }
      // The beta runtime accepts wildcard permission keys through its rest
      // schema, but the generated AgentConfig declaration omits that index.
      value.agent[REVIEWER_AGENT_ID] = reviewer
    },
    async "chat.message"(input: LegacyChatMessageInput) {
      if (input.agent !== REVIEWER_AGENT_ID) return
      clearTimeout(reviewerSessions.get(input.sessionID))
      const expiry = setTimeout(() => reviewerSessions.delete(input.sessionID), 60_000)
      expiry.unref()
      reviewerSessions.set(input.sessionID, expiry)
    },
    async "chat.params"(input: LegacyChatParamsInput, output: { maxOutputTokens?: number }) {
      // Only the reviewer agent's requests, so the primary model and the
      // fallback (the requesting session's model) are both held to the cap,
      // and no other agent's limit changes.
      if (input.agent !== REVIEWER_AGENT_ID || config.maxOutputTokens === undefined) return
      const current = output.maxOutputTokens
      output.maxOutputTokens = current === undefined ? config.maxOutputTokens : Math.min(current, config.maxOutputTokens)
    },
    async "experimental.chat.system.transform"(
      input: LegacySystemTransformInput,
      output: { system: string[] },
    ) {
      if (!input.sessionID || !reviewerSessions.has(input.sessionID)) return
      output.system.splice(0, output.system.length, systemPrompt)
    },
    async event(input: LegacyEventInput) {
      detectedProtocol ??= protocolForVersion(eventVersion(input.event))
      if (!(await startStableReviewer())) return
      stable.emit(input.event)
    },
    async dispose() {
      stopStableReviewer?.()
      stable.dispose()
      for (const expiry of reviewerSessions.values()) clearTimeout(expiry)
      reviewerSessions.clear()
    },
  }
}

function eventVersion(event: unknown): string | undefined {
  if (typeof event !== "object" || event === null) return undefined
  const payload = Reflect.get(event, "properties") ?? Reflect.get(event, "data")
  if (typeof payload !== "object" || payload === null) return undefined
  const info = Reflect.get(payload, "info")
  return typeof info === "object" && info !== null && typeof Reflect.get(info, "version") === "string"
    ? Reflect.get(info, "version")
    : undefined
}

const serverPlugin = {
  ...v2Plugin,
  server: legacyPlugin,
} as typeof v2Plugin & PluginModule

export { legacyPlugin }
export default serverPlugin

import { OpenCodeClientAdapter } from "./opencode-client.ts"
import { parseConfig, type Config } from "./config.ts"
import {
  collectReviewInput,
  isRequestPending,
  normalizeAskedEvent,
  normalizeRepliedEvent,
} from "./context.ts"
import {
  discoverInstructionPaths,
  discoverInstructionPathsV2,
  explicitInstructionPaths,
  readInstructionFiles,
  renderInstructions,
} from "./instructions.ts"
import { applyDeterministicPolicy } from "./policy.ts"
import { buildReviewPrompt } from "./prompt.ts"
import type {
  Decision,
  PermissionProtocol,
  PermissionRequest,
  ReviewInput,
  ReviewModel,
  ReviewTokens,
  ReviewUsage,
  ReviewerClient,
  RuntimeContext,
} from "./types.ts"
import { parseDecision } from "./verdict.ts"
import { describeError, failureCategory, writeDiagnostic } from "./diagnostics.ts"
import { writeUsage, type UsageRecord } from "./usage.ts"
import { requestKey, type SettledLedger } from "./reply-path.ts"
import { trustedPathSettlement } from "./evaluate.ts"
import type { TrustedPaths } from "./trusted-paths.ts"

export interface ReviewerOverrides {
  client?: ReviewerClient
  protocols?: PermissionProtocol[]
  onDecision?(request: PermissionRequest, decision: Decision, shadow: boolean): void
  onFailure?(request: PermissionRequest, error: unknown): void
  humanFallback?: HumanFallback
  // 2.x server: trusted folders for external_directory requests, and the plugin location's project.
  trusted?: { paths: TrustedPaths; projectID?: string }
}

/**
 * reviewPath "reply" and "auto": the published ask is the request, and the human answers whatever
 * the review does not settle. The reply is never "always", and a review that fails or runs past
 * budgetMs leaves the ask open instead of rejecting it.
 */
export interface HumanFallback {
  budgetMs: number
  // "auto" only: what the evaluate hook's own review settled for each request.
  settled?: SettledLedger
}

export type DecisionSource = "policy" | "model" | "session" | "evaluate" | "trusted_path"

export interface DecisionOutcome {
  decision: Decision
  source: DecisionSource
  input: ReviewInput
}

export interface Decider {
  /** Undefined when the signal aborted before a decision. Throws when no decision could be reached. */
  decide(request: PermissionRequest, signal: AbortSignal): Promise<DecisionOutcome | undefined>
  dispose(): void
}

/**
 * The review itself, shared by the event path (reply to a pending request) and
 * the V2 evaluate hook (settle the effect before anyone is asked): context,
 * instruction files, deterministic policy, reused session approvals, then the
 * model, with concurrent identical requests sharing one model review.
 */
export function createDecider(context: RuntimeContext, config: Config, client: ReviewerClient): Decider {
  const sharedReviews = new Map<string, Promise<Decision>>()
  const sessionApprovals = new Set<string>()
  const sharedReviewController = new AbortController()
  return {
    async decide(request, signal) {
      const input = await withInstructions(
        context,
        config,
        request,
        await collectReviewInput(context, request, config.userMessageCount),
      )
      if (signal.aborted) return undefined

      const policyDecision = applyDeterministicPolicy(input)
      const approvalKey = reusableApprovalKey(config, request, input)
      const cachedDecision = !policyDecision && approvalKey && sessionApprovals.has(approvalKey)
        ? {
            kind: "allow" as const,
            reasonCode: "session_approval_reused",
            reason: "Reuses an approved narrow pattern from this session.",
          }
        : undefined
      const reviewKey = concurrentReviewKey(request, input)
      let shared = sharedReviews.get(reviewKey)
      if (!policyDecision && !cachedDecision && !shared) {
        shared = modelDecision(context, client, config, request.id, input, sharedReviewController.signal)
        sharedReviews.set(reviewKey, shared)
        void shared.finally(() => {
          if (sharedReviews.get(reviewKey) === shared) sharedReviews.delete(reviewKey)
        }).catch(() => undefined)
      }
      const decision = policyDecision ?? cachedDecision ?? (await shared!)
      if (signal.aborted) return undefined

      if (approvalKey && (decision.kind === "allow" || decision.kind === "allow_session")) {
        sessionApprovals.add(approvalKey)
      }
      return { decision, source: decisionSource(policyDecision, cachedDecision), input }
    },
    dispose() {
      sharedReviewController.abort("plugin disposed")
      sharedReviews.clear()
      sessionApprovals.clear()
    },
  }
}

export function installReviewer(context: RuntimeContext, overrides: ReviewerOverrides = {}): () => void {
  const config = parseConfig(context.options)
  const client = overrides.client ?? new OpenCodeClientAdapter(context.client)
  const inFlight = new Map<string, AbortController>()
  const decider = createDecider(context, config, client)
  const configuredProtocols: PermissionProtocol[] = overrides.protocols ?? ["stable", "v2"]
  const protocols = new Set(configuredProtocols)
  writeDiagnostic(config.diagnosticsPath, {
    timestamp: new Date().toISOString(),
    event: "plugin_started",
  })
  void client.prewarm?.().catch(() => undefined)

  const offReplied = context.data.on("permission.v2.replied", (event) => {
    const reply = normalizeRepliedEvent(event)
    if (reply) cancelReview(config, inFlight, reply.requestID)
  })
  const offStableReplied = context.data.on("permission.replied", (event) => {
    const reply = normalizeRepliedEvent(event)
    if (reply) cancelReview(config, inFlight, reply.requestID)
  })

  const fallback = overrides.humanFallback
  const onAsked = (asked: PermissionRequest | null) => {
    if (!asked || !protocols.has(asked.protocol) || inFlight.has(asked.id)) return
    if (asked.required) {
      // A managed-policy ask: only a human answers it.
      writeSkipped(config, asked, "required")
      return
    }
    let prior: Pick<DecisionOutcome, "decision" | "source"> | undefined
    const settled = fallback?.settled?.lookup(requestKey(asked))
    if (settled !== undefined) {
      if (settled !== "allow") {
        writeSkipped(config, asked, "settled_by_evaluate")
        return
      }
      prior = {
        decision: {
          kind: "allow",
          reasonCode: "evaluate_review_reused",
          reason: "The evaluate hook's review allowed this request; a later permission hook raised it to ask.",
        },
        source: "evaluate",
      }
    }

    const controller = new AbortController()
    const startedAt = performance.now()
    writeReceived(config, asked)
    inFlight.set(asked.id, controller)
    const run = reviewAndReply(context, client, config, decider, asked, controller.signal, overrides, startedAt, prior)
    const budgeted = fallback ? withBudget(run, fallback.budgetMs, controller) : run
    void budgeted
      .catch(async (error) => {
        if (controller.signal.aborted && !isBudgetError(error)) return
        if (fallback) {
          leaveAfterFailure(context, config, asked, startedAt, error, overrides)
          return
        }
        await rejectAfterFailure(context, client, config, asked, startedAt, error, overrides)
      })
      .finally(() => {
        if (inFlight.get(asked.id) === controller) inFlight.delete(asked.id)
      })
  }

  const offAsked = context.data.on("permission.v2.asked", (event) => onAsked(normalizeAskedEvent(event)))
  const offStableAsked = context.data.on("permission.asked", (event) => {
    const normalized = normalizeAskedEvent(event)
    onAsked(normalized && configuredProtocols.length === 1
      ? { ...normalized, protocol: configuredProtocols[0]! }
      : normalized)
  })

  return () => {
    offAsked()
    offStableAsked()
    offReplied()
    offStableReplied()
    for (const controller of inFlight.values()) controller.abort("plugin disposed")
    decider.dispose()
    inFlight.clear()
  }
}

async function reviewAndReply(
  context: RuntimeContext,
  client: ReviewerClient,
  config: Config,
  decider: Decider,
  request: PermissionRequest,
  parentSignal: AbortSignal,
  overrides: ReviewerOverrides,
  startedAt: number,
  prior?: Pick<DecisionOutcome, "decision" | "source">,
): Promise<void> {
  const trusted = prior ? undefined : await trustedPathSettlement(
    { ...request, required: request.required === true },
    config,
    overrides.trusted?.paths,
    overrides.trusted?.projectID,
  )
  const outcome = prior
    ?? (trusted ? { decision: trusted.decision, source: "trusted_path" as const } : undefined)
    ?? await decider.decide(request, parentSignal)
  if (!outcome || parentSignal.aborted) return
  const { decision, source } = outcome
  const input = (outcome as Partial<DecisionOutcome>).input
  const extra = trusted ? { trustedPathMatches: trusted.matches } : undefined

  overrides.onDecision?.(request, decision, config.shadow)
  if (config.shadow) {
    writeDecision(config, request, startedAt, decision, source, undefined, undefined, extra)
    return
  }

  if (decision.kind === "ask") {
    // No reply, so OpenCode's own permission prompt stays open for the human.
    context.showToast?.({ title: "Needs your approval", message: decision.reason, variant: "info", duration: 8_000 })
    writeDecision(config, request, startedAt, decision, source, "manual", undefined, extra)
    return
  }

  if ((decision.kind === "allow" || decision.kind === "allow_session") && config.mode === "escalate-only") {
    // escalate-only never approves: the request stays open for the human.
    writeDecision(config, request, startedAt, decision, source, "manual", undefined, extra)
    return
  }

  const pending = await isRequestPending(context, request)
  if (!pending || parentSignal.aborted) return

  if (decision.kind === "allow" || decision.kind === "allow_session") {
    const reply = decision.kind === "allow_session" && !overrides.humanFallback && input
      && eligibleForSessionApproval(config, request, input)
      ? "always"
      : "once"
    const result = await client.reply({
      sessionID: request.sessionID,
      requestID: request.id,
      reply,
      protocol: request.protocol,
    })
    writeDecision(config, request, startedAt, decision, source, result, reply === "always" ? "session" : "once", extra)
    return
  }

  const result = await client.reply({
    sessionID: request.sessionID,
    requestID: request.id,
    reply: "reject",
    message: `Auto Permissions blocked this action: ${decision.reason}`,
    protocol: request.protocol,
  })
  context.showToast?.({ title: "Blocked", message: decision.reason, variant: "warning", duration: 4_000 })
  writeDecision(config, request, startedAt, decision, source, result, undefined, extra)
  if (result === "replied") context.resumeAfterDenial?.(request.sessionID, decision.reason, "denied")
}

async function rejectAfterFailure(
  context: RuntimeContext,
  client: ReviewerClient,
  config: Config,
  request: PermissionRequest,
  startedAt: number,
  error: unknown,
  overrides: ReviewerOverrides,
): Promise<void> {
  writeFailure(config, request, startedAt, error)
  overrides.onFailure?.(request, error)
  if (config.shadow || !(await isRequestPending(context, request))) return

  const category = failureCategory(error)
  const reason = category === "timeout"
    ? "Permission review timed out before a safety decision was made, so the action remains blocked. This was not a safety denial."
    : "Permission review could not complete, so the action remains blocked. This was not a safety denial."
  const result = await client.reply({
    sessionID: request.sessionID,
    requestID: request.id,
    reply: "reject",
    message: `Auto Permissions blocked this action: ${reason}`,
    protocol: request.protocol,
  })
  context.showToast?.({ title: "Blocked", message: reason, variant: "warning", duration: 4_000 })
  if (result === "replied") context.resumeAfterDenial?.(request.sessionID, reason, "review_failed")
}

const BUDGET_ERROR = "Permission review exceeded its budget"

function withBudget(run: Promise<void>, budgetMs: number, controller: AbortController): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const budget = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort("review budget exceeded")
      reject(new Error(BUDGET_ERROR))
    }, budgetMs)
  })
  return Promise.race([run, budget]).finally(() => clearTimeout(timer))
}

function isBudgetError(error: unknown): boolean {
  return error instanceof Error && error.message === BUDGET_ERROR
}

/** The human-fallback answer to a failed review: no reply, so OpenCode's own prompt stays open. */
function leaveAfterFailure(
  context: RuntimeContext,
  config: Config,
  request: PermissionRequest,
  startedAt: number,
  error: unknown,
  overrides: ReviewerOverrides,
): void {
  writeFailure(config, request, startedAt, error, "manual")
  overrides.onFailure?.(request, error)
  if (config.shadow) return
  context.showToast?.({
    title: "Needs your approval",
    message: "Permission review could not complete, so this request is left to you.",
    variant: "info",
    duration: 8_000,
  })
}

function eligibleForSessionApproval(
  config: Config,
  request: PermissionRequest,
  input: Awaited<ReturnType<typeof collectReviewInput>>,
): boolean {
  if (!config.sessionApprovals || request.always.length === 0) return false
  if (request.always.some((pattern) => isBroadPattern(pattern))) return false
  if ([...request.resources, ...request.always].some((value) => isSensitiveTarget(value))) return false
  if (["read", "glob", "grep", "list", "lsp"].includes(request.action)) return true
  if (request.action !== "shell" && request.action !== "bash") return false
  const command = typeof input.request.toolInput === "object" && input.request.toolInput !== null
    ? Reflect.get(input.request.toolInput, "command")
    : input.request.resources.join(" && ")
  if (typeof command !== "string") return false
  return !isSensitiveTarget(command)
    && !/\b(?:sudo|rm|rmdir|shred|git\s+(?:push|reset|clean|rebase)|npm\s+publish|pnpm\s+publish|yarn\s+npm\s+publish|deploy|terraform\s+apply|kubectl\s+(?:apply|delete)|curl\b[^\n|]*\|\s*(?:ba|z|k)?sh)\b/i.test(command)
}

function reusableApprovalKey(
  config: Config,
  request: PermissionRequest,
  input: Awaited<ReturnType<typeof collectReviewInput>>,
): string | undefined {
  if (!eligibleForSessionApproval(config, request, input)) return undefined
  return JSON.stringify([input.context.rootSessionID, request.action, request.always])
}

function concurrentReviewKey(
  request: PermissionRequest,
  input: Awaited<ReturnType<typeof collectReviewInput>>,
): string {
  return JSON.stringify([input.context.rootSessionID, request.action, request.resources, input.request.toolInput])
}

function decisionSource(
  policyDecision: Decision | null,
  cachedDecision: Decision | undefined,
): "policy" | "model" | "session" {
  return policyDecision ? "policy" : cachedDecision ? "session" : "model"
}

function isBroadPattern(pattern: string): boolean {
  const value = pattern.trim()
  return !value || value === "*" || value === "**" || /^[\\/]?(?:tmp|home|Users)[\\/][*?]+$/i.test(value)
    || /^[*?]/.test(value) || /\*\*/.test(value)
    || /^(?:git|npm|pnpm|yarn|bun|cargo|go|sudo|rm)\s+[*?]+$/i.test(value)
}

function isSensitiveTarget(value: string): boolean {
  return /(?:^|[\\/])(?:\.ssh|\.aws|\.gnupg|Keychains?|credentials?|tokens?)(?:[\\/]|$)|(?:^|[\\/])\.env(?:\.|$)/i.test(value)
}

function writeDecision(
  config: Config,
  request: PermissionRequest,
  startedAt: number,
  decision: Decision,
  source: DecisionSource,
  replyResult?: "replied" | "replied_with_reason" | "not_found" | "manual",
  approvalScope?: "once" | "session",
  extra?: { trustedPathMatches?: string[] },
): void {
  writeDiagnostic(config.diagnosticsPath, {
    ...extra,
    timestamp: new Date().toISOString(),
    requestID: request.id,
    sessionID: request.sessionID,
    protocol: request.protocol,
    action: request.action,
    resourceCount: request.resources.length,
    elapsedMs: Math.round(performance.now() - startedAt),
    event: "decision",
    source,
    decision: decision.kind,
    reasonCode: decision.reasonCode,
    reason: decision.reason,
    shadow: config.shadow,
    ...(replyResult ? { replyResult } : {}),
    ...(approvalScope ? { approvalScope } : {}),
  })
}

function writeFailure(
  config: Config,
  request: PermissionRequest,
  startedAt: number,
  error: unknown,
  replyResult?: "manual",
): void {
  const described = describeError(error)
  writeDiagnostic(config.diagnosticsPath, {
    timestamp: new Date().toISOString(),
    requestID: request.id,
    sessionID: request.sessionID,
    protocol: request.protocol,
    action: request.action,
    resourceCount: request.resources.length,
    elapsedMs: Math.round(performance.now() - startedAt),
    event: "failure",
    failureCategory: failureCategory(error),
    errorName: described.name,
    errorMessage: described.message,
    ...(described.tag ? { errorTag: described.tag } : {}),
    ...(described.code !== undefined ? { errorCode: described.code } : {}),
    ...(described.status !== undefined ? { errorStatus: described.status } : {}),
    ...(replyResult ? { replyResult } : {}),
  })
}

function writeSkipped(config: Config, request: PermissionRequest, skipReason: "required" | "settled_by_evaluate"): void {
  writeDiagnostic(config.diagnosticsPath, {
    timestamp: new Date().toISOString(),
    event: "request_skipped",
    requestID: request.id,
    sessionID: request.sessionID,
    protocol: request.protocol,
    action: request.action,
    resourceCount: request.resources.length,
    skipReason,
  })
}

function writeReceived(config: Config, request: PermissionRequest): void {
  writeDiagnostic(config.diagnosticsPath, {
    timestamp: new Date().toISOString(),
    event: "request_received",
    requestID: request.id,
    sessionID: request.sessionID,
    protocol: request.protocol,
    action: request.action,
    resourceCount: request.resources.length,
  })
}

function cancelReview(config: Config, inFlight: Map<string, AbortController>, requestID: string): void {
  const controller = inFlight.get(requestID)
  if (!controller || controller.signal.aborted) return
  writeDiagnostic(config.diagnosticsPath, {
    timestamp: new Date().toISOString(),
    event: "request_cancelled",
    requestID,
  })
  controller.abort("permission resolved")
}

/**
 * Adds the instruction files to the review input. Files are read on every
 * review, so an edit takes effect on the next one; an unchanged file still
 * yields an identical prompt prefix for provider caching.
 */
async function withInstructions(
  context: RuntimeContext,
  config: Config,
  request: PermissionRequest,
  input: ReviewInput,
): Promise<ReviewInput> {
  if (config.instructions === false) return input
  const directory = input.context.directory
  const environment = config.globalConfigDir ? { globalConfigDir: config.globalConfigDir } : {}
  const paths = config.instructions === true
    ? directory
      ? context.instructionLayout === "v2"
        ? await discoverInstructionPathsV2({
            directory,
            ...(context.location?.project?.directory ? { projectRoot: context.location.project.directory } : {}),
          }, environment)
        : await discoverInstructionPaths({
            directory,
            ...(context.location?.worktree ? { worktree: context.location.worktree } : {}),
          }, environment)
      : []
    : explicitInstructionPaths(config.instructions, directory)
  // Diagnostics never record paths, so a missing file is identified by its
  // position in the configured list.
  const files = await readInstructionFiles(paths, config.instructions === true ? undefined : (path) => {
    writeDiagnostic(config.diagnosticsPath, {
      timestamp: new Date().toISOString(),
      event: "instructions_missing",
      requestID: request.id,
      instructionIndex: paths.indexOf(path),
    })
  })
  if (files.length === 0) return input
  const rendered = renderInstructions(files, config.instructionsMaxChars)
  if (rendered.truncated) {
    writeDiagnostic(config.diagnosticsPath, {
      timestamp: new Date().toISOString(),
      event: "instructions_truncated",
      requestID: request.id,
      instructionChars: rendered.chars,
      maxChars: config.instructionsMaxChars,
    })
  }
  return { ...input, context: { ...input.context, instructions: rendered.text } }
}

async function modelDecision(
  context: RuntimeContext,
  client: ReviewerClient,
  config: Config,
  requestID: string,
  input: Awaited<ReturnType<typeof collectReviewInput>>,
  parentSignal: AbortSignal,
): Promise<Decision> {
  const inheritedModel = input.context.model
  const candidates: ReviewModel[] = []
  if (config.model) {
    candidates.push(config.model)
    if (inheritedModel && !sameModelId(inheritedModel, config.model)) {
      // Reviewer-only variants may not exist on the session's provider.
      candidates.push(inheritedModel)
    }
  } else if (inheritedModel) {
    candidates.push({ ...inheritedModel, ...(config.variant ? { variant: config.variant } : {}) })
  }
  if (candidates.length === 0) throw new Error("Auto Permissions could not determine the requesting session model")

  let lastError: unknown
  for (const [index, model] of candidates.entries()) {
    if (parentSignal.aborted) throw new DOMException("Review cancelled", "AbortError")
    const diagnostic = {
      sessionID: input.context.rootSessionID,
      providerID: model.providerID,
      modelID: model.id,
      ...(model.variant ? { variant: model.variant } : {}),
      attempt: index + 1,
      ...(input.context.instructions ? { instructionChars: input.context.instructions.length } : {}),
    }
    writeDiagnostic(config.diagnosticsPath, {
      ...diagnostic, timestamp: new Date().toISOString(), event: "model_attempt",
    })
    // Usage arrives when the reviewer session is deleted. After a timeout or
    // cancellation that is later than the outcome, so whichever comes second
    // writes the ledger line.
    let usage: ReviewUsage | undefined
    let outcome: UsageRecord["outcome"] | undefined
    const recordUsage = () => {
      if (!usage || !outcome) return
      writeUsage(config.usagePath, {
        ts: new Date().toISOString(), requestID, sessionID: diagnostic.sessionID, providerID: model.providerID,
        modelID: model.id, ...(model.variant ? { variant: model.variant } : {}), attempt: index + 1, outcome, ...usage,
      })
      usage = undefined
    }
    const onUsage = config.usagePath
      ? (reported: ReviewUsage) => {
          usage = reported
          recordUsage()
        }
      : undefined
    try {
      let tokens: ReviewTokens | undefined
      const decision = await singleModelDecision(client, config, input, parentSignal, model, (reported) => {
        tokens = reported
      }, onUsage)
      outcome = "decision"
      recordUsage()
      writeDiagnostic(config.diagnosticsPath, {
        ...diagnostic, timestamp: new Date().toISOString(), event: "model_decision", decision: decision.kind,
        ...(tokens ? { tokens } : {}),
      })
      return decision
    } catch (error) {
      outcome = parentSignal.aborted ? "cancelled" : "failure"
      recordUsage()
      // A cancelled review must not trigger a fallback review.
      if (parentSignal.aborted) throw error
      writeDiagnostic(config.diagnosticsPath, {
        ...diagnostic, timestamp: new Date().toISOString(), event: "model_failure",
        failureCategory: failureCategory(error), errorMessage: describeError(error).message,
      })
      lastError = error
    }
  }
  throw lastError
}

/**
 * Tries the dedicated reviewer model first and falls back to the requesting
 * session's model once when that model times out, errors, or returns an
 * invalid decision. A valid deny verdict is authoritative and never retried
 * on another model. Each attempt receives the full timeout budget so a slow
 * primary does not consume the fallback's window.
 */
async function singleModelDecision(
  client: ReviewerClient,
  config: Config,
  input: Awaited<ReturnType<typeof collectReviewInput>>,
  parentSignal: AbortSignal,
  model: ReviewModel,
  onTokens: (tokens: ReviewTokens) => void,
  onUsage: ((usage: ReviewUsage) => void) | undefined,
): Promise<Decision> {
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort("review timed out"), config.timeoutMs)
  const abort = () => timeout.abort(parentSignal.reason)
  parentSignal.addEventListener("abort", abort, { once: true })
  let rejectOnAbort!: () => void
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectOnAbort = () => reject(new DOMException("Review aborted", "AbortError"))
    timeout.signal.addEventListener("abort", rejectOnAbort, { once: true })
  })

  try {
    if (parentSignal.aborted) abort()
    let structured: unknown
    try {
      structured = await Promise.race([aborted, client.generate({
        prompt: buildReviewPrompt(input),
        model,
        parentSessionID: input.context.rootSessionID,
        ...(input.context.directory ? { location: { directory: input.context.directory } } : {}),
        signal: timeout.signal,
        onTokens,
        ...(onUsage ? { onUsage } : {}),
        ...(config.ask ? { ask: true } : {}),
      })])
    } catch (error) {
      if (timeout.signal.aborted && !parentSignal.aborted) throw new Error("Permission review timed out")
      throw error
    }
    const decision = parseDecision(structured, { ask: config.ask })
    if (!decision) throw new Error("Reviewer returned an invalid decision")
    return decision
  } finally {
    clearTimeout(timer)
    timeout.signal.removeEventListener("abort", rejectOnAbort)
    parentSignal.removeEventListener("abort", abort)
  }
}

function sameModelId(left: ReviewModel, right: ReviewModel): boolean {
  return left.providerID === right.providerID && left.id === right.id
}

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
import { buildBatchReviewPrompt, buildReadFollowUp, buildReviewPrompt } from "./prompt.ts"
import { findNamedFiles, pageBytes, readOffered, renderPages, type NamedFile, type NamedFileOptions } from "./named-files.ts"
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
import { parseBatchDecisions, parseDecision, parseDecisionOrRead } from "./verdict.ts"
import { describeError, failureCategory, writeDiagnostic } from "./diagnostics.ts"
import { writeUsage, type UsageRecord } from "./usage.ts"
import { requestKey, type SettledLedger } from "./reply-path.ts"
import { trustedPathSettlement } from "./evaluate.ts"
import type { TrustedPaths } from "./trusted-paths.ts"
import type { BatchMember, EditBatcher } from "./edit-batch.ts"

export interface ReviewerOverrides {
  client?: ReviewerClient
  protocols?: PermissionProtocol[]
  onDecision?(request: PermissionRequest, decision: Decision, shadow: boolean): void
  onFailure?(request: PermissionRequest, error: unknown): void
  humanFallback?: HumanFallback
  // 2.x server: trusted folders for external_directory requests, and the plugin location's project.
  trusted?: { paths: TrustedPaths; projectID?: string }
  // 2.x server, batchEdits on: the held verdicts shared by every decider of this plugin location.
  batch?: EditBatcher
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

export type DecisionSource = "policy" | "model" | "session" | "evaluate" | "trusted_path" | "own_tool_output" | "write_skip" | "batch"

export interface DecisionOutcome {
  decision: Decision
  source: DecisionSource
  input: ReviewInput
  // batchEdits: the request whose review decided this call (source "batch"), or the size of the group
  // this request's own review decided (source "model").
  batchRequestID?: string
  batchSize?: number
}

export interface DeciderOptions {
  batch?: EditBatcher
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
export function createDecider(
  context: RuntimeContext,
  config: Config,
  client: ReviewerClient,
  options: DeciderOptions = {},
): Decider {
  const sharedReviews = new Map<string, Promise<Decision>>()
  const sessionApprovals = new Set<string>()
  const sharedReviewController = new AbortController()
  const batch = config.batchEdits === "same-file" ? options.batch : undefined
  const decideOne = async (request: PermissionRequest, signal: AbortSignal): Promise<DecisionOutcome | undefined> => {
    const input = await withNamedFiles(context, config, await withInstructions(
      context,
      config,
      request,
      await collectReviewInput(context, request, config.userMessageCount),
    ))
    if (signal.aborted) return undefined

    const policyDecision = applyDeterministicPolicy(input)
    if (!policyDecision && batch) {
      const batched = await batchDecision(context, client, config, batch, request, input, signal, sharedReviewController.signal)
      if (batched === "aborted" || signal.aborted) return undefined
      if (batched) return { ...batched, input }
    }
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
  }
  return {
    async decide(request, signal) {
      if (!batch) return decideOne(request, signal)
      let outcome: DecisionOutcome | undefined
      try {
        outcome = await decideOne(request, signal)
      } catch (error) {
        // A failed review leaves the request to the human, who may answer it differently.
        batch.clearSession(request.sessionID, "failure")
        throw error
      }
      if (outcome && (outcome.decision.kind === "deny" || outcome.decision.kind === "ask")) {
        batch.clearSession(request.sessionID, "verdict")
      }
      // A call is decided once: it never joins a later group.
      if (request.action === "edit" && request.source?.type === "tool") {
        batch.mark(request.sessionID, request.source.messageID, [request.source.callID])
      }
      return outcome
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
  const decider = createDecider(context, config, client, overrides.batch ? { batch: overrides.batch } : {})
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
      const how = fallback?.settled?.decision(requestKey(asked))
      prior = {
        decision: how
          ? { ...how, reason: `${how.reason} Settled in the evaluate hook; a later permission hook raised it to ask.` }
          : {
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
  const batched = outcome as Partial<DecisionOutcome>
  const extra = trusted
    ? { trustedPathMatches: trusted.matches }
    : batched.batchRequestID || batched.batchSize
      ? {
          ...(batched.batchRequestID ? { batchRequestID: batched.batchRequestID } : {}),
          ...(batched.batchSize ? { batchSize: batched.batchSize } : {}),
        }
      : undefined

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
  extra?: { trustedPathMatches?: string[]; batchRequestID?: string; batchSize?: number },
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

/**
 * readFiles (2.x server only): the files a shell command names, or an edit's target file. Offered by
 * path and size; the reviewer may read some before deciding (see singleModelDecision).
 */
async function withNamedFiles(context: RuntimeContext, config: Config, input: ReviewInput): Promise<ReviewInput> {
  if (!config.readFiles || context.instructionLayout !== "v2") return input
  const { action, resources, toolInput } = input.request
  const tool = isRecord(toolInput) ? toolInput : {}
  let files: NamedFile[] = []
  if (action === "shell" || action === "bash") {
    const command = typeof tool.command === "string" ? tool.command : resources.join("\n")
    const cwd = typeof tool.workdir === "string" ? tool.workdir : input.context.directory
    files = await findNamedFiles(command, cwd, namedFileOptions(config))
  } else if (action === "edit") {
    const quoted = resources.map((path) => `'${path.replaceAll("'", "'\\''")}'`).join(" ")
    files = await findNamedFiles(quoted, input.context.directory, namedFileOptions(config))
  }
  return files.length ? { ...input, files } : input
}

function namedFileOptions(config: Config): NamedFileOptions {
  return { max: config.readFilesMax, secretPaths: config.secretPaths, windowsShell: config.windowsShell }
}

/** What one model review asks for and how its reply is read. */
interface ReviewSpec<T> {
  prompt: string
  parse(structured: unknown): T | null
  batch?: { size: number }
  // readFiles: the offered files. The first answer may then be a read request.
  files?: NamedFile[]
}

function singleReview(input: ReviewInput, config: Config): ReviewSpec<Decision> {
  return {
    prompt: buildReviewPrompt(input),
    parse: (structured) => parseDecision(structured, { ask: config.ask }),
    ...(input.files?.some((file) => !file.withheld) ? { files: input.files } : {}),
  }
}

function modelDecision(
  context: RuntimeContext,
  client: ReviewerClient,
  config: Config,
  requestID: string,
  input: Awaited<ReturnType<typeof collectReviewInput>>,
  parentSignal: AbortSignal,
): Promise<Decision> {
  return modelReview(context, client, config, requestID, input, parentSignal, singleReview(input, config))
}

async function modelReview<T>(
  context: RuntimeContext,
  client: ReviewerClient,
  config: Config,
  requestID: string,
  input: Awaited<ReturnType<typeof collectReviewInput>>,
  parentSignal: AbortSignal,
  spec: ReviewSpec<T>,
): Promise<T> {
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
      ...(spec.batch ? { batchSize: spec.batch.size } : {}),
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
          // A file-read review makes two requests in one attempt: the ledger line sums them.
          usage = usage ? addUsage(usage, reported) : reported
          recordUsage()
        }
      : undefined
    try {
      let tokens: ReviewTokens | undefined
      const decision = await singleModelDecision(client, config, input, parentSignal, model, (reported) => {
        tokens = reported
      }, onUsage, spec, requestID)
      outcome = "decision"
      recordUsage()
      writeDiagnostic(config.diagnosticsPath, {
        ...diagnostic, timestamp: new Date().toISOString(), event: "model_decision",
        ...(isDecision(decision) ? { decision: decision.kind } : {}),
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
async function singleModelDecision<T>(
  client: ReviewerClient,
  config: Config,
  input: Awaited<ReturnType<typeof collectReviewInput>>,
  parentSignal: AbortSignal,
  model: ReviewModel,
  onTokens: (tokens: ReviewTokens) => void,
  onUsage: ((usage: ReviewUsage) => void) | undefined,
  spec: ReviewSpec<T>,
  requestID?: string,
): Promise<T> {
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
    const ask = (prompt: string, read: boolean) => Promise.race([aborted, client.generate({
      prompt,
      model,
      parentSessionID: input.context.rootSessionID,
      ...(input.context.directory ? { location: { directory: input.context.directory } } : {}),
      signal: timeout.signal,
      onTokens,
      ...(onUsage ? { onUsage } : {}),
      ...(config.ask ? { ask: true } : {}),
      ...(spec.batch ? { batch: true } : {}),
      ...(read ? { read: true } : {}),
    })])
    let structured: unknown
    try {
      structured = await ask(spec.prompt, Boolean(spec.files))
      if (spec.files) {
        const readable = spec.files.filter((file) => !file.withheld).map((file) => file.path)
        const first = parseDecisionOrRead(structured, readable, { ask: config.ask })
        if (first?.kind === "read") {
          const pages = await readOffered(first.paths, spec.files)
          writeDiagnostic(config.diagnosticsPath, {
            timestamp: new Date().toISOString(),
            event: "files_read",
            ...(requestID ? { requestID } : {}),
            sessionID: input.context.rootSessionID,
            filesOffered: spec.files.length,
            filesWithheld: spec.files.length - readable.length,
            filesRead: pages.length,
            readBytes: pageBytes(pages),
          })
          structured = await ask(buildReadFollowUp(spec.prompt, first.paths, renderPages(pages)), false)
        }
      }
    } catch (error) {
      if (timeout.signal.aborted && !parentSignal.aborted) throw new Error("Permission review timed out")
      throw error
    }
    const decision = spec.parse(structured)
    if (!decision) throw new Error("Reviewer returned an invalid decision")
    return decision
  } finally {
    clearTimeout(timer)
    timeout.signal.removeEventListener("abort", rejectOnAbort)
    parentSignal.removeEventListener("abort", abort)
  }
}

function addUsage(left: ReviewUsage, right: ReviewUsage): ReviewUsage {
  const cost = left.cost === undefined && right.cost === undefined ? undefined : (left.cost ?? 0) + (right.cost ?? 0)
  return {
    turns: left.turns + right.turns,
    tokens: {
      input: left.tokens.input + right.tokens.input,
      output: left.tokens.output + right.tokens.output,
      reasoning: left.tokens.reasoning + right.tokens.reasoning,
      cache: { read: left.tokens.cache.read + right.tokens.cache.read, write: left.tokens.cache.write + right.tokens.cache.write },
    },
    ...(cost === undefined ? {} : { cost }),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isDecision(value: unknown): value is Decision {
  return typeof value === "object" && value !== null && typeof Reflect.get(value, "kind") === "string"
}

/**
 * batchEdits for one edit ask: a held verdict for exactly this call, or one review for the call and
 * the other edits to the same file in its message. Null means "review this request alone"; "aborted"
 * means the request's own review was cancelled, and nothing is held.
 */
async function batchDecision(
  context: RuntimeContext,
  client: ReviewerClient,
  config: Config,
  batch: EditBatcher,
  request: PermissionRequest,
  input: ReviewInput,
  signal: AbortSignal,
  sharedSignal: AbortSignal,
): Promise<Omit<DecisionOutcome, "input"> | "aborted" | null> {
  if (request.action !== "edit" || request.protocol !== "v2" || request.source?.type !== "tool") return null
  const { messageID, callID } = request.source
  const sessionID = request.sessionID
  const read = () => batch.scan(sessionID, messageID, callID, context.data.session.message.get(sessionID, messageID), input.context.directory)
  let scan = read()
  if (!scan) return null
  const heldOutcome = (member: BatchMember) => {
    const held = batch.take(sessionID, messageID, member)
    return held ? { decision: held.decision, source: "batch" as const, batchRequestID: held.requestID } : undefined
  }
  const held = heldOutcome(scan.current)
  if (held) return held
  const running = batch.inflight(sessionID, messageID, callID)
  if (running) {
    // Another ask's group review covers this call: wait for it instead of reviewing twice.
    await Promise.race([running, abortPromise(signal)]).catch(() => undefined)
    if (signal.aborted) return "aborted"
    await context.data.session.message.sync(sessionID)
    scan = read()
    return scan ? heldOutcome(scan.current) ?? null : null
  }
  if (batch.marked(sessionID, messageID, callID) || scan.group.length < 2) return null

  const group = scan.group
  const others = group.filter((member) => member.callID !== callID)
  const generation = batch.generation(sessionID)
  batch.mark(sessionID, messageID, group.map((member) => member.callID))
  let finish!: () => void
  batch.track(sessionID, messageID, others.map((member) => member.callID), new Promise<void>((resolve) => (finish = resolve)))
  try {
    const callIDs = group.map((member) => member.callID)
    const spec: ReviewSpec<Map<string, Decision>> = {
      prompt: buildBatchReviewPrompt(input, group.map((member) => ({ callID: member.callID, tool: member.tool, toolInput: member.input }))),
      parse: (structured) => parseBatchDecisions(structured, callIDs, { ask: config.ask }),
      batch: { size: group.length },
    }
    // Cancelled with the request (the human answered it), unlike a shared single review.
    const reviewSignal = AbortSignal.any([signal, sharedSignal])
    const verdicts = await modelReview(context, client, config, request.id, input, reviewSignal, spec)
    if (signal.aborted) return "aborted"
    const stopped = group.some((member) => {
      const kind = verdicts.get(member.callID)?.kind
      return kind === "deny" || kind === "ask"
    })
    let heldCount = 0
    if (!stopped) {
      for (const member of others) {
        const decision = verdicts.get(member.callID)
        if (decision && batch.hold(sessionID, messageID, member, { decision, requestID: request.id }, generation)) heldCount++
      }
    }
    writeDiagnostic(config.diagnosticsPath, {
      timestamp: new Date().toISOString(),
      event: "batch_review",
      requestID: request.id,
      sessionID,
      action: request.action,
      batchSize: group.length,
      batchVerdicts: verdicts.size,
      batchHeld: heldCount,
    })
    const own = verdicts.get(callID)
    return own ? { decision: own, source: "model", batchSize: group.length } : null
  } finally {
    finish()
  }
}

function abortPromise(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(new DOMException("Review aborted", "AbortError"))
    else signal.addEventListener("abort", () => reject(new DOMException("Review aborted", "AbortError")), { once: true })
  })
}

function sameModelId(left: ReviewModel, right: ReviewModel): boolean {
  return left.providerID === right.providerID && left.id === right.id
}

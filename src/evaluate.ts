import { randomUUID } from "node:crypto"
import { REVIEWER_AGENT_ID } from "./agent.ts"
import type { Config } from "./config.ts"
import { denialContinuation, normalizeAskedEvent } from "./context.ts"
import { describeError, failureCategory, writeDiagnostic } from "./diagnostics.ts"
import type { Decider, DecisionSource } from "./reviewer.ts"
import type { Decision, PermissionRequest } from "./types.ts"

export type PermissionEffect = "allow" | "ask" | "deny"

/** The mutable event OpenCode 2.x passes to `ctx.permission.hook("evaluate", ...)`. */
export interface PermissionEvaluation {
  readonly sessionID: string
  readonly agent?: string
  readonly action: string
  readonly resources: ReadonlyArray<string>
  readonly metadata?: Record<string, unknown>
  readonly source?: { type: "tool"; messageID: string; id: string }
  effect: PermissionEffect
  message?: string
}

export interface PermissionHookDomain {
  hook(name: "evaluate", callback: (event: PermissionEvaluation) => Promise<void> | void): Promise<unknown>
}

export type ReviewOutcome = { decision: Decision } | { failure: unknown }

/**
 * The effect after a review. In escalate-only mode the result is never less
 * strict than `before`; in may-allow mode an ask may also become allow.
 * A request OpenCode marked `required` (a managed-policy ask) never becomes
 * allow, in either mode. A failed review asks the human, so it never loosens
 * anything and an allow is escalated rather than waved through.
 */
export function settleEffect(
  before: PermissionEffect,
  outcome: ReviewOutcome,
  config: Pick<Config, "mode">,
  required: boolean,
): { effect: PermissionEffect; message?: string } {
  // OpenCode settles configured and managed-policy denies before any hook; never loosen one.
  if (before === "deny") return { effect: "deny" }
  if ("failure" in outcome) return { effect: "ask" }
  const { decision } = outcome
  switch (decision.kind) {
    case "deny":
      return { effect: "deny", message: denialContinuation(decision.reason, "denied") }
    case "ask":
      return { effect: "ask" }
    case "allow":
    case "allow_session":
      if (before === "ask" && config.mode === "may-allow" && !required) return { effect: "allow" }
      return { effect: before }
  }
}

/** Builds the plugin's request shape from an evaluation. The id is synthetic: the request has none yet. */
export function evaluationRequest(event: PermissionEvaluation): PermissionRequest | null {
  return normalizeAskedEvent({
    type: "permission.v2.asked",
    data: {
      id: `eval_${randomUUID()}`,
      sessionID: event.sessionID,
      action: event.action,
      resources: [...event.resources],
      save: [],
      ...(event.source ? { source: event.source } : {}),
    },
  })
}

/** Whether the hook reviews this evaluation at all. */
export function shouldReview(event: PermissionEvaluation, config: Pick<Config, "reviewAllowed">): boolean {
  if (event.agent === REVIEWER_AGENT_ID) return false
  if (event.effect === "ask") return true
  return event.effect === "allow" && config.reviewAllowed
}

/**
 * OpenCode awaits evaluate hooks and sets no timeout of its own, so the hook
 * bounds itself: two model attempts at `timeoutMs` each, plus time to collect
 * the context. Past that the review counts as failed and the human is asked.
 */
export function evaluationBudgetMs(config: Pick<Config, "timeoutMs">): number {
  return config.timeoutMs * 2 + 15_000
}

export function installEvaluateHook(
  permission: PermissionHookDomain,
  decider: Decider,
  config: Config,
): Promise<unknown> {
  return permission.hook("evaluate", async (event) => {
    if (!shouldReview(event, config)) return
    const request = evaluationRequest(event)
    if (!request) return
    const before = event.effect
    const required = event.metadata?.required === true
    const startedAt = performance.now()
    writeDiagnostic(config.diagnosticsPath, {
      timestamp: new Date().toISOString(),
      event: "request_received",
      requestID: request.id,
      sessionID: request.sessionID,
      protocol: "v2-evaluate" as const,
      action: request.action,
      resourceCount: request.resources.length,
      effectBefore: before,
    })

    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const budget = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort("evaluate budget exceeded")
        reject(new Error("Permission review timed out"))
      }, evaluationBudgetMs(config))
    })

    let outcome: ReviewOutcome
    let source: DecisionSource | undefined
    try {
      const result = await Promise.race([decider.decide(request, controller.signal), budget])
      if (!result) throw new Error("Permission review timed out")
      outcome = { decision: result.decision }
      source = result.source
    } catch (error) {
      outcome = { failure: error }
    } finally {
      clearTimeout(timer)
    }

    const settled = settleEffect(before, outcome, config, required)
    const common = {
      timestamp: new Date().toISOString(),
      requestID: request.id,
      sessionID: request.sessionID,
      protocol: "v2-evaluate" as const,
      action: request.action,
      resourceCount: request.resources.length,
      elapsedMs: Math.round(performance.now() - startedAt),
      mode: config.mode,
      effectBefore: before,
      effectAfter: config.shadow ? before : settled.effect,
      ...(required ? { required: true } : {}),
      shadow: config.shadow,
    }
    if ("failure" in outcome) {
      const described = describeError(outcome.failure)
      writeDiagnostic(config.diagnosticsPath, {
        ...common,
        event: "failure",
        failureCategory: failureCategory(outcome.failure),
        errorName: described.name,
        errorMessage: described.message,
      })
    } else {
      writeDiagnostic(config.diagnosticsPath, {
        ...common,
        event: "decision",
        ...(source ? { source } : {}),
        decision: outcome.decision.kind,
        reasonCode: outcome.decision.reasonCode,
        reason: outcome.decision.reason,
      })
    }
    if (config.shadow) return
    event.effect = settled.effect
    if (settled.message) event.message = settled.message
  })
}

import { randomUUID } from "node:crypto"
import { REVIEWER_AGENT_ID } from "./agent.ts"
import type { Config } from "./config.ts"
import { denialContinuation, normalizeAskedEvent } from "./context.ts"
import { describeError, failureCategory, writeDiagnostic } from "./diagnostics.ts"
import type { Decider, DecisionSource } from "./reviewer.ts"
import type { Decision, PermissionRequest } from "./types.ts"
import { inside, outsidePaths, wildcard } from "./paths.ts"
import { looksSecret } from "./named-files.ts"
import { globalConfigDirectory } from "./instructions.ts"
import { homedir } from "node:os"
import { basename, extname, isAbsolute, resolve } from "node:path"
import type { TrustedPaths } from "./trusted-paths.ts"
import { ownToolOutputSettlement, type ToolOutputLookup } from "./own-tool-output.ts"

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
      ...(event.metadata ? { metadata: event.metadata } : {}),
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

/** The session's folders, for outside-path routing: its location and project root. */
export interface EvaluateLocation {
  directory?: string
  project?: { id?: string; directory?: string }
}

export interface TrustedSettlement {
  decision: Decision
  matches: string[]
}

/**
 * trustedPaths: an external_directory request whose every folder lies inside an "allow" entry is
 * allowed without a model call. Never another action, never a `required` request, never in
 * escalate-only mode (it approves nothing there). Undefined means a normal review.
 */
export async function trustedPathSettlement(
  request: { id: string; sessionID: string; action: string; resources: ReadonlyArray<string>; required: boolean },
  config: Pick<Config, "mode" | "diagnosticsPath">,
  trusted: TrustedPaths | undefined,
  projectID: string | undefined,
): Promise<TrustedSettlement | undefined> {
  if (!trusted || request.action !== "external_directory" || request.required || config.mode !== "may-allow") {
    return undefined
  }
  const result = await trusted.check(request.resources, projectID)
  if (!result.trusted) {
    if (result.invalid) {
      writeDiagnostic(config.diagnosticsPath, {
        timestamp: new Date().toISOString(),
        event: "trusted_paths_invalid",
        requestID: request.id,
        sessionID: request.sessionID,
        trustedPathList: result.invalid,
      })
    }
    return undefined
  }
  return {
    decision: {
      kind: "allow",
      reasonCode: "trusted_path",
      reason: "Every folder in this request is inside a trusted path.",
    },
    matches: result.match.matches,
  }
}

/**
 * With `outsidePaths` set, an allowed shell command whose path arguments leave
 * the project and the allowed folders is escalated to ask and reviewed. Returns
 * how many such arguments there are; 0 when there is nothing to escalate.
 */
export function outsidePathCount(
  event: PermissionEvaluation,
  config: Pick<Config, "outsidePaths"> & Partial<Pick<Config, "windowsShell">>,
  location: EvaluateLocation | undefined,
): number {
  if (!config.outsidePaths || event.effect !== "allow") return 0
  if (event.action !== "shell" && event.action !== "bash") return 0
  const cwd = location?.directory
  if (!cwd) return 0
  const roots = [cwd, ...(location?.project?.directory ? [location.project.directory] : [])]
  return event.resources.reduce(
    (count, command) => count + outsidePaths(command, { roots, rules: config.outsidePaths!, ...(config.windowsShell ? { windowsShell: config.windowsShell } : {}) }, cwd).length,
    0,
  )
}

// Always reviewed under writeReview, whatever their extension: files agents read as instructions,
// folders agents load config from, and folders whose files tools run or load (.git hooks, editor tasks).
const INSTRUCTION_NAMES = new Set(["agents.md", "claude.md", "context.md", "skill.md"])
const AGENT_FOLDERS = [".opencode", ".claude", ".agents"]
const TOOL_FOLDERS = [".git", ".vscode", ".idea"]
// Text files that programs read as input: pip requirements and constraints, CMake.
const PROGRAM_TEXT = /^(?:(?:requirements|constraints)[^\\/]*\.txt|cmakelists\.txt)$/

type WriteReviewConfig = Pick<
  Config,
  "writeReview" | "writeReviewSkip" | "writeReviewAlways" | "instructions" | "globalConfigDir" | "agentFolders" | "secretPaths"
>

/**
 * writeReview: the files of an allowed write or edit that go to review. A file is skipped only when
 * its extension is in writeReviewSkip and it is not an instruction file, not in an agent folder
 * (.opencode, .claude, .agents, agentFolders, the global config directory) or a tool folder (.git,
 * .vscode, .idea), not a text file programs read (requirements*.txt, CMakeLists.txt), not a path that
 * may hold secrets, not an `instructions` entry, and not matched by writeReviewAlways. Paths are
 * resolved against the session's folder.
 */
export function writeReviewTargets(
  event: Pick<PermissionEvaluation, "action" | "effect" | "resources">,
  config: WriteReviewConfig,
  location: EvaluateLocation | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  if (!config.writeReview || event.effect !== "allow" || event.action !== "edit") return []
  const cwd = location?.directory
  const home = homedir()
  const globalDir = resolve(globalConfigDirectory(env, home, config.globalConfigDir))
  const explicit = Array.isArray(config.instructions)
    ? config.instructions.map((path) => resolve(cwd ?? home, path.startsWith("~/") ? `${home}${path.slice(1)}` : path))
    : []
  const skip = new Set(config.writeReviewSkip)
  const folders = new Set([...AGENT_FOLDERS, ...TOOL_FOLDERS, ...config.agentFolders].map((name) => name.toLowerCase()))
  return event.resources.filter((raw) => {
    const path = isAbsolute(raw) || !cwd ? resolve(raw) : resolve(cwd, raw)
    if (!skip.has(extname(path).toLowerCase())) return true
    const name = basename(path).toLowerCase()
    if (INSTRUCTION_NAMES.has(name) || PROGRAM_TEXT.test(name)) return true
    if (path.split(/[\\/]/).some((part) => folders.has(part.toLowerCase()))) return true
    if (inside(globalDir, path)) return true
    if (explicit.includes(path)) return true
    if (looksSecret(path, config.secretPaths)) return true
    return config.writeReviewAlways.some((pattern) => wildcard(pattern, path))
  })
}

/**
 * writeReview with a later hook (reviewPath "auto"): an allowed edit whose files are all skip-listed
 * and inside the session's project is settled in the evaluate hook with no model call, so the ask a
 * later hook publishes is answered from the ledger. Never in escalate-only or shadow mode, never for a
 * `required` request, never for a file writeReviewTargets keeps for review.
 */
export function writeSkipSettles(
  event: Pick<PermissionEvaluation, "agent" | "action" | "effect" | "resources" | "metadata">,
  config: WriteReviewConfig & Pick<Config, "mode" | "shadow">,
  location: EvaluateLocation | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (!config.writeReview || config.shadow || config.mode !== "may-allow") return false
  if (event.agent === REVIEWER_AGENT_ID || event.effect !== "allow" || event.action !== "edit") return false
  if (event.metadata?.required === true || event.resources.length === 0) return false
  const cwd = location?.directory
  if (!cwd || !isAbsolute(cwd)) return false
  if (writeReviewTargets(event, config, location, env).length > 0) return false
  const roots = [cwd, ...(location?.project?.directory ? [location.project.directory] : [])]
  return event.resources.every((raw) => {
    const path = isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw)
    return roots.some((root) => inside(root, path))
  })
}

export function installEvaluateHook(
  permission: PermissionHookDomain,
  decider: Decider,
  config: Config,
  location?: EvaluateLocation,
  onSettled?: (event: PermissionEvaluation, settled: PermissionEffect, decision?: Decision) => void,
  trusted?: TrustedPaths,
  toolOutputs?: ToolOutputLookup,
): Promise<unknown> {
  return permission.hook("evaluate", async (event) => {
    if (event.agent === REVIEWER_AGENT_ID) return
    const outside = outsidePathCount(event, config, location)
    const writes = outside === 0 ? writeReviewTargets(event, config, location).length : 0
    if (outside === 0 && writes === 0 && !shouldReview(event, config)) {
      // Only with a ledger (reviewPath "auto"): without a later hook the allow already stands, and a
      // line per skipped edit would crowd real decisions out of the capped debug log.
      if (onSettled && writeSkipSettles(event, config, location)) {
        const decision: Decision = {
          kind: "allow",
          reasonCode: "write_skip",
          reason: "Every file in this edit is a skip-listed type inside the project; writeReview does not review it.",
        }
        writeDiagnostic(config.diagnosticsPath, {
          timestamp: new Date().toISOString(),
          event: "decision",
          requestID: `eval_${randomUUID()}`,
          sessionID: event.sessionID,
          protocol: "v2-evaluate" as const,
          action: event.action,
          resourceCount: event.resources.length,
          elapsedMs: 0,
          mode: config.mode,
          effectBefore: event.effect,
          effectAfter: event.effect,
          shadow: config.shadow,
          source: "write_skip",
          decision: decision.kind,
          reasonCode: decision.reasonCode,
          reason: decision.reason,
        })
        onSettled(event, "allow", decision)
      }
      return
    }
    const request = evaluationRequest(event)
    if (!request) return
    const original = event.effect
    const trustedStart = performance.now()
    const settlement = await trustedPathSettlement(
      { ...request, required: event.metadata?.required === true },
      config,
      trusted,
      location?.project?.id,
    )
    const own = settlement || outside > 0 || writes > 0
      ? undefined
      : await ownToolOutputSettlement(event, config, toolOutputs, location?.directory).catch(() => undefined)
    if (settlement || own) {
      const decision = settlement?.decision ?? own!
      const effect: PermissionEffect = config.shadow ? original : "allow"
      writeDiagnostic(config.diagnosticsPath, {
        timestamp: new Date().toISOString(),
        event: "decision",
        requestID: request.id,
        sessionID: request.sessionID,
        protocol: "v2-evaluate" as const,
        action: request.action,
        resourceCount: request.resources.length,
        elapsedMs: Math.round(performance.now() - trustedStart),
        mode: config.mode,
        effectBefore: original,
        effectAfter: effect,
        shadow: config.shadow,
        source: settlement ? "trusted_path" : "own_tool_output",
        decision: decision.kind,
        reasonCode: decision.reasonCode,
        reason: decision.reason,
        ...(settlement ? { trustedPathMatches: settlement.matches } : {}),
      })
      onSettled?.(event, effect, decision)
      if (!config.shadow) event.effect = "allow"
      return
    }
    // An escalated request is reviewed as an ask: the verdict then settles it like any other ask.
    const before: PermissionEffect = outside > 0 || writes > 0 ? "ask" : original
    const escalation = outside > 0
      ? { escalatedBy: "outside_path" as const, outsidePathCount: outside }
      : writes > 0 ? { escalatedBy: "write_review" as const, writeReviewCount: writes } : {}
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
      effectBefore: original,
      ...escalation,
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
    let batch: { batchRequestID?: string; batchSize?: number } = {}
    try {
      const result = await Promise.race([decider.decide(request, controller.signal), budget])
      if (!result) throw new Error("Permission review timed out")
      outcome = { decision: result.decision }
      source = result.source
      batch = {
        ...(result.batchRequestID ? { batchRequestID: result.batchRequestID } : {}),
        ...(result.batchSize ? { batchSize: result.batchSize } : {}),
      }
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
      effectBefore: original,
      effectAfter: config.shadow ? original : settled.effect,
      ...escalation,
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
        ...batch,
        decision: outcome.decision.kind,
        reasonCode: outcome.decision.reasonCode,
        reason: outcome.decision.reason,
      })
    }
    onSettled?.(event, config.shadow ? original : settled.effect)
    if (config.shadow) return
    event.effect = settled.effect
    if (settled.message) event.message = settled.message
  })
}

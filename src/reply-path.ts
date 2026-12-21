import { REVIEWER_AGENT_ID } from "./agent.ts"
import type { Config } from "./config.ts"
import { outsidePathCount, writeReviewTargets, type EvaluateLocation, type PermissionEffect, type PermissionEvaluation, type PermissionHookDomain } from "./evaluate.ts"
import type { PermissionRequest } from "./types.ts"

const LEDGER_LIMIT = 512
const LEDGER_TTL_MS = 15 * 60_000

/**
 * What the evaluate hook's own review settled, per request, for reviewPath "auto". A published ask
 * whose request the hook already settled is not reviewed again: a settled allow that a later hook
 * raised to ask is answered "once", and a settled ask stays with the human.
 */
export interface SettledLedger {
  record(key: string, settled: PermissionEffect): void
  lookup(key: string): PermissionEffect | undefined
  clear(): void
}

export function createSettledLedger(now: () => number = Date.now): SettledLedger {
  const records = new Map<string, { settled: PermissionEffect; at: number }>()
  return {
    record(key, settled) {
      records.delete(key)
      records.set(key, { settled, at: now() })
      while (records.size > LEDGER_LIMIT) {
        const oldest = records.keys().next().value
        if (oldest === undefined) break
        records.delete(oldest)
      }
    },
    lookup(key) {
      const entry = records.get(key)
      if (!entry) return undefined
      if (now() - entry.at > LEDGER_TTL_MS) {
        records.delete(key)
        return undefined
      }
      return entry.settled
    },
    clear() {
      records.clear()
    },
  }
}

/** One request, as the evaluate hook and the published ask both describe it. */
export function evaluationKey(event: Pick<PermissionEvaluation, "sessionID" | "action" | "resources" | "source">): string {
  return JSON.stringify([event.sessionID, event.source?.messageID ?? null, event.source?.id ?? null, event.action, [...event.resources]])
}

export function requestKey(request: PermissionRequest): string {
  return evaluationKey({
    sessionID: request.sessionID,
    action: request.action,
    resources: request.resources,
    ...(request.source ? { source: { type: "tool", messageID: request.source.messageID, id: request.source.callID } } : {}),
  })
}

/**
 * reviewPath "reply": the evaluate hook reviews nothing. It only raises to ask what the evaluate path
 * would have reviewed although the rules allow it (reviewAllowed, outsidePaths, writeReview), so the reply path
 * sees it as a published ask.
 */
export function installEscalationHook(
  permission: PermissionHookDomain,
  config: Config,
  location?: EvaluateLocation,
): Promise<unknown> {
  return permission.hook("evaluate", (event) => {
    if (config.shadow || event.agent === REVIEWER_AGENT_ID || event.effect !== "allow") return
    if (
      config.reviewAllowed
      || outsidePathCount(event, config, location) > 0
      || writeReviewTargets(event, config, location).length > 0
    ) event.effect = "ask"
  })
}

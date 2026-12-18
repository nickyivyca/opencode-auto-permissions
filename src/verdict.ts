import type { Decision } from "./types.ts"

const DECISIONS = new Set(["allow", "allow_session", "deny"])
const KEYS = ["decision", "reason", "reasonCode"]
const REASON_CODE = /^[a-z][a-z0-9_]{0,63}$/
const MAX_REASON_LENGTH = 240

export function parseDecision(value: unknown, options: { ask?: boolean } = {}): Decision | null {
  if (!isRecord(value)) return null
  if (Object.keys(value).sort().join(",") !== KEYS.join(",")) return null

  const decision = value.decision
  const reasonCode = value.reasonCode
  const reason = value.reason
  if (typeof decision !== "string" || !(DECISIONS.has(decision) || (options.ask && decision === "ask"))) return null
  if (typeof reasonCode !== "string" || !REASON_CODE.test(reasonCode)) return null
  if (typeof reason !== "string" || !reason.trim()) return null
  // Verbose but otherwise valid decisions are usable: trimming keeps the
  // structured result inside the reason contract instead of failing the review
  // and blocking the action the reviewer intended to approve or deny.
  return { kind: decision as Decision["kind"], reasonCode, reason: reason.slice(0, MAX_REASON_LENGTH) }
}

const BATCH_KEYS = ["callID", "decision", "reason", "reasonCode"]

/**
 * A batch review's verdicts, one per call. A call whose verdict is missing, malformed, or given more
 * than once has no entry, so it gets a review of its own. Null when the reply is not a verdict list.
 */
export function parseBatchDecisions(
  value: unknown,
  callIDs: ReadonlyArray<string>,
  options: { ask?: boolean } = {},
): Map<string, Decision> | null {
  if (!isRecord(value) || Object.keys(value).join(",") !== "verdicts" || !Array.isArray(value.verdicts)) return null
  const wanted = new Set(callIDs)
  const decisions = new Map<string, Decision>()
  const rejected = new Set<string>()
  for (const item of value.verdicts) {
    if (!isRecord(item) || typeof item.callID !== "string" || !wanted.has(item.callID)) continue
    const callID = item.callID
    const decision = Object.keys(item).sort().join(",") === BATCH_KEYS.join(",")
      ? parseDecision({ decision: item.decision, reasonCode: item.reasonCode, reason: item.reason }, options)
      : null
    if (!decision || decisions.has(callID) || rejected.has(callID)) {
      decisions.delete(callID)
      rejected.add(callID)
      continue
    }
    decisions.set(callID, decision)
  }
  return decisions
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

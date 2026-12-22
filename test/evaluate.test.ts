import { describe, expect, test } from "bun:test"
import { REVIEWER_AGENT_ID } from "../src/agent.ts"
import { parseConfig } from "../src/config.ts"
import {
  evaluationRequest,
  installEvaluateHook,
  settleEffect,
  shouldReview,
  type PermissionEffect,
  type PermissionEvaluation,
} from "../src/evaluate.ts"
import type { Decider } from "../src/reviewer.ts"
import type { Decision } from "../src/types.ts"

const decisions: Record<Decision["kind"], Decision> = {
  allow: { kind: "allow", reasonCode: "requested", reason: "The user asked for it." },
  allow_session: { kind: "allow_session", reasonCode: "repeatable", reason: "A repeatable fetch." },
  deny: { kind: "deny", reasonCode: "out_of_scope", reason: "Deletes files outside the task." },
  ask: { kind: "ask", reasonCode: "rule_conflict", reason: "An instruction file forbids it." },
}

describe("settleEffect", () => {
  // [mode, before, verdict, required, expected]
  const matrix: Array<["escalate-only" | "may-allow", PermissionEffect, Decision["kind"] | "failure", boolean, PermissionEffect]> = [
    ["escalate-only", "ask", "allow", false, "ask"],
    ["escalate-only", "ask", "allow_session", false, "ask"],
    ["escalate-only", "ask", "ask", false, "ask"],
    ["escalate-only", "ask", "deny", false, "deny"],
    ["escalate-only", "ask", "failure", false, "ask"],
    ["escalate-only", "allow", "allow", false, "allow"],
    ["escalate-only", "allow", "ask", false, "ask"],
    ["escalate-only", "allow", "deny", false, "deny"],
    ["escalate-only", "allow", "failure", false, "ask"],
    ["may-allow", "ask", "allow", false, "allow"],
    ["may-allow", "ask", "allow_session", false, "allow"],
    ["may-allow", "ask", "ask", false, "ask"],
    ["may-allow", "ask", "deny", false, "deny"],
    ["may-allow", "ask", "failure", false, "ask"],
    ["may-allow", "allow", "allow", false, "allow"],
    ["may-allow", "allow", "ask", false, "ask"],
    ["may-allow", "allow", "deny", false, "deny"],
    ["may-allow", "allow", "failure", false, "ask"],
    // R4: a required (managed-policy) ask never becomes allow.
    ["may-allow", "ask", "allow", true, "ask"],
    ["may-allow", "ask", "allow_session", true, "ask"],
    ["may-allow", "ask", "deny", true, "deny"],
    // A deny is never loosened, whatever the verdict.
    ["may-allow", "deny", "allow", false, "deny"],
    ["escalate-only", "deny", "failure", false, "deny"],
  ]
  test.each(matrix)("%s: %s + %s (required %p) -> %s", (mode, before, verdict, required, expected) => {
    const outcome = verdict === "failure" ? { failure: new Error("boom") } : { decision: decisions[verdict] }
    expect(settleEffect(before, outcome, { mode }, required).effect).toBe(expected)
  })

  test("a deny carries the reason and the continuation guidance", () => {
    const settled = settleEffect("ask", { decision: decisions.deny }, { mode: "escalate-only" }, false)
    expect(settled.message).toContain("Deletes files outside the task.")
    expect(settled.message).toContain("Do not retry the exact blocked action")
  })
})

function evaluation(overrides: Partial<PermissionEvaluation> = {}): PermissionEvaluation {
  return {
    sessionID: "ses_root",
    agent: "build",
    action: "shell",
    resources: ["rm junk.txt"],
    source: { type: "tool", messageID: "msg_1", id: "call_1" },
    effect: "ask",
    ...overrides,
  }
}

describe("shouldReview", () => {
  test("reviews asks, skips allows unless reviewAllowed, never reviews the reviewer", () => {
    expect(shouldReview(evaluation(), { reviewAllowed: false })).toBeTrue()
    expect(shouldReview(evaluation({ effect: "allow" }), { reviewAllowed: false })).toBeFalse()
    expect(shouldReview(evaluation({ effect: "allow" }), { reviewAllowed: true })).toBeTrue()
    expect(shouldReview(evaluation({ effect: "deny" }), { reviewAllowed: true })).toBeFalse()
    expect(shouldReview(evaluation({ agent: REVIEWER_AGENT_ID }), { reviewAllowed: true })).toBeFalse()
  })

  test("maps the V2 tool source to the plugin's request", () => {
    const request = evaluationRequest(evaluation())
    expect(request).toMatchObject({
      sessionID: "ses_root",
      action: "shell",
      resources: ["rm junk.txt"],
      source: { type: "tool", messageID: "msg_1", callID: "call_1" },
      protocol: "v2",
    })
    expect(request?.id).toStartWith("eval_")
  })

  test("carries a plugin's metadata.review as toolConditions, trimmed", () => {
    const request = evaluationRequest({ ...evaluation(), action: "self_compact", metadata: { review: "  1. Keep the task.  " } })
    expect(request?.toolConditions).toBe("1. Keep the task.")
    expect(evaluationRequest({ ...evaluation(), metadata: { review: 42 } })?.toolConditions).toBeUndefined()
    expect(evaluationRequest({ ...evaluation(), metadata: { review: "   " } })?.toolConditions).toBeUndefined()
    expect(evaluationRequest(evaluation())?.toolConditions).toBeUndefined()
  })
})

function hookHarness(decide: Decider["decide"]) {
  let callback: ((event: PermissionEvaluation) => Promise<void> | void) | undefined
  const permission = {
    async hook(name: "evaluate", fn: (event: PermissionEvaluation) => Promise<void> | void) {
      expect(name).toBe("evaluate")
      callback = fn
      return { dispose: async () => undefined }
    },
  }
  const decider: Decider = { decide, dispose() {} }
  return {
    permission,
    decider,
    async run(event: PermissionEvaluation) {
      await callback!(event)
      return event
    },
  }
}

describe("installEvaluateHook", () => {
  test("may-allow approves an ask the reviewer allows", async () => {
    const app = hookHarness(async () => ({ decision: decisions.allow, source: "model", input: {} as any }))
    await installEvaluateHook(app.permission, app.decider, parseConfig({ model: "a/b", mode: "may-allow" }))
    expect((await app.run(evaluation())).effect).toBe("allow")
  })

  test("escalate-only leaves the ask for the human", async () => {
    const app = hookHarness(async () => ({ decision: decisions.allow, source: "model", input: {} as any }))
    await installEvaluateHook(app.permission, app.decider, parseConfig({ model: "a/b" }))
    expect((await app.run(evaluation())).effect).toBe("ask")
  })

  test("a deny verdict blocks the request with its reason", async () => {
    const app = hookHarness(async () => ({ decision: decisions.deny, source: "model", input: {} as any }))
    await installEvaluateHook(app.permission, app.decider, parseConfig({ model: "a/b" }))
    const event = await app.run(evaluation())
    expect(event.effect).toBe("deny")
    expect(event.message).toContain("Deletes files outside the task.")
  })

  test("a failed review asks the human", async () => {
    const app = hookHarness(async () => {
      throw new Error("provider down")
    })
    await installEvaluateHook(app.permission, app.decider, parseConfig({ model: "a/b", mode: "may-allow", reviewAllowed: true }))
    expect((await app.run(evaluation())).effect).toBe("ask")
    expect((await app.run(evaluation({ effect: "allow" }))).effect).toBe("ask")
  })

  test("a review that never returns is cut off by the hook's own budget", async () => {
    const app = hookHarness(() => new Promise(() => undefined))
    await installEvaluateHook(app.permission, app.decider, parseConfig({ model: "a/b", mode: "may-allow", timeoutMs: 100 }))
    // Budget = 2 x 100 ms + 15 s; this test only checks that the hook resolves, so shorten it.
    const started = performance.now()
    const run = app.run(evaluation())
    const result = await Promise.race([run, new Promise((resolve) => setTimeout(() => resolve("pending"), 16_000))])
    expect(result).not.toBe("pending")
    expect((result as PermissionEvaluation).effect).toBe("ask")
    expect(performance.now() - started).toBeLessThan(16_000)
  }, 20_000)

  test("shadow mode never changes the effect", async () => {
    const app = hookHarness(async () => ({ decision: decisions.deny, source: "model", input: {} as any }))
    await installEvaluateHook(app.permission, app.decider, parseConfig({ model: "a/b", shadow: true }))
    expect((await app.run(evaluation())).effect).toBe("ask")
  })

  test("a required request is never approved", async () => {
    const app = hookHarness(async () => ({ decision: decisions.allow, source: "model", input: {} as any }))
    await installEvaluateHook(app.permission, app.decider, parseConfig({ model: "a/b", mode: "may-allow" }))
    expect((await app.run(evaluation({ metadata: { required: true } }))).effect).toBe("ask")
  })

  test("allowed requests are not reviewed by default", async () => {
    let calls = 0
    const app = hookHarness(async () => {
      calls++
      return { decision: decisions.deny, source: "model", input: {} as any }
    })
    await installEvaluateHook(app.permission, app.decider, parseConfig({ model: "a/b" }))
    expect((await app.run(evaluation({ effect: "allow" }))).effect).toBe("allow")
    expect(calls).toBe(0)
  })

  describe("outsidePaths escalation", () => {
    const location = { directory: "/repo", project: { directory: "/repo" } }
    const options = { model: "a/b", outsidePaths: [{ path: "/tmp/*", effect: "allow" }, { path: "/tmp/claude-*", effect: "ask" }] }

    test("an allowed shell command inside the project and /tmp is never reviewed", async () => {
      let calls = 0
      const app = hookHarness(async () => {
        calls++
        return { decision: decisions.deny, source: "model", input: {} as any }
      })
      await installEvaluateHook(app.permission, app.decider, parseConfig({ ...options, mode: "may-allow" }), location)
      for (const command of ["cat src/a.ts", "cp /tmp/a /tmp/b", "ls /repo/sub 2>/dev/null"]) {
        expect((await app.run(evaluation({ effect: "allow", resources: [command] }))).effect).toBe("allow")
      }
      expect(calls).toBe(0)
    })

    test("on Windows, Git Bash device files, /tmp and project paths keep an allowed command unreviewed", async () => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!
      Object.defineProperty(process, "platform", { value: "win32" })
      try {
        let calls = 0
        const app = hookHarness(async () => {
          calls++
          return { decision: decisions.deny, source: "model", input: {} as any }
        })
        const winLocation = { directory: "C:\\repo", project: { directory: "C:\\repo" } }
        await installEvaluateHook(app.permission, app.decider, parseConfig({ ...options, mode: "may-allow" }), winLocation)
        for (const command of ["make 2>/dev/null", "cp /tmp/a /tmp/b", "ls /c/repo/sub 2>/dev/null", "Get-Content C:\\repo\\a.txt 2>$null"]) {
          expect((await app.run(evaluation({ effect: "allow", resources: [command] }))).effect).toBe("allow")
        }
        expect(calls).toBe(0)
        expect((await app.run(evaluation({ effect: "allow", resources: ["Get-Content C:\\Windows\\win.ini"] }))).effect).toBe("deny")
        expect(calls).toBe(1)
      } finally {
        Object.defineProperty(process, "platform", platform)
      }
    })

    test("an outside path escalates an allowed command to review; may-allow can approve it", async () => {
      const app = hookHarness(async () => ({ decision: decisions.allow, source: "model", input: {} as any }))
      await installEvaluateHook(app.permission, app.decider, parseConfig({ ...options, mode: "may-allow" }), location)
      expect((await app.run(evaluation({ effect: "allow", resources: ["cat /tmp/x ~/.ssh/key"] }))).effect).toBe("allow")
    })

    test("escalate-only leaves an escalated command to the human; a deny blocks it", async () => {
      const allow = hookHarness(async () => ({ decision: decisions.allow, source: "model", input: {} as any }))
      await installEvaluateHook(allow.permission, allow.decider, parseConfig(options), location)
      expect((await allow.run(evaluation({ effect: "allow", resources: ["cat /etc/passwd"] }))).effect).toBe("ask")

      const deny = hookHarness(async () => ({ decision: decisions.deny, source: "model", input: {} as any }))
      await installEvaluateHook(deny.permission, deny.decider, parseConfig({ ...options, mode: "may-allow" }), location)
      expect((await deny.run(evaluation({ effect: "allow", resources: ["cat /tmp/claude-1000/x"] }))).effect).toBe("deny")
    })

    test("a command that asks by its own rule is still reviewed when its paths are in /tmp", async () => {
      let calls = 0
      const app = hookHarness(async () => {
        calls++
        return { decision: decisions.allow, source: "model", input: {} as any }
      })
      await installEvaluateHook(app.permission, app.decider, parseConfig({ ...options, mode: "may-allow" }), location)
      expect((await app.run(evaluation({ effect: "ask", resources: ["rm -rf /tmp/build"] }))).effect).toBe("allow")
      expect(calls).toBe(1)
    })

    test("off without the option; non-shell actions are left to OpenCode's external_directory", async () => {
      let calls = 0
      const app = hookHarness(async () => {
        calls++
        return { decision: decisions.deny, source: "model", input: {} as any }
      })
      await installEvaluateHook(app.permission, app.decider, parseConfig({ model: "a/b" }), location)
      expect((await app.run(evaluation({ effect: "allow", resources: ["cat /etc/passwd"] }))).effect).toBe("allow")
      const scoped = hookHarness(app.decider.decide)
      await installEvaluateHook(scoped.permission, scoped.decider, parseConfig(options), location)
      expect((await scoped.run(evaluation({ effect: "allow", action: "read", resources: ["/etc/passwd"] }))).effect).toBe("allow")
      expect(calls).toBe(0)
    })
  })
})

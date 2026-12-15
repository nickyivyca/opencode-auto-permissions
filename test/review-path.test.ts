import { describe, expect, test } from "bun:test"
import server from "../src/server.ts"
import { createSettledLedger, evaluationKey, requestKey } from "../src/reply-path.ts"
import { ALLOW_SESSION, DENY, floorServer, settle } from "./floor-server.ts"

describe("reviewPath", () => {
  test("evaluate: a post hook's ask after our allow stays with the human", async () => {
    const app = floorServer({ model: "a/b", mode: "may-allow" })
    const cleanup = await server.setup(app.context)
    try {
      const result = await app.assert({ action: "shell", resources: ["echo hello"], effect: "allow" })
      expect(result.effect).toBe("ask")
      await settle()
      expect(app.subscribed()).toBeFalse()
      expect(app.replies).toHaveLength(0)
      expect(app.generated()).toBe(0)
    } finally {
      await cleanup?.()
    }
  })

  test("reply: approves the published ask once after a post hook raised allow to ask", async () => {
    const app = floorServer({ model: "a/b", mode: "may-allow", reviewPath: "reply" })
    const cleanup = await server.setup(app.context)
    try {
      const result = await app.assert({ action: "shell", resources: ["echo hello"], effect: "allow" })
      expect(result.effect).toBe("ask")
      await settle()
      expect(app.replies).toEqual([{ sessionID: "ses_root", requestID: result.id, decision: "once" }])
      expect(app.pending).toHaveLength(0)
      // The floor's exempt tools never reach the reply path.
      expect((await app.assert({ action: "read", resources: ["/repo-a/x"], effect: "allow" })).effect).toBe("allow")
    } finally {
      await cleanup?.()
    }
  })

  test("reply: rejects with the reason on deny", async () => {
    const app = floorServer({ model: "a/b", mode: "may-allow", reviewPath: "reply" }, () => DENY)
    const cleanup = await server.setup(app.context)
    try {
      const result = await app.assert({ action: "shell", resources: ["rm -rf src"], effect: "allow" })
      await settle()
      expect(app.replies).toHaveLength(1)
      expect(app.replies[0]).toMatchObject({ requestID: result.id, decision: "reject" })
      expect(String(app.replies[0]!.message)).toContain("Nobody asked for this.")
    } finally {
      await cleanup?.()
    }
  })

  test("reply: escalate-only never approves", async () => {
    const app = floorServer({ model: "a/b", reviewPath: "reply" })
    const cleanup = await server.setup(app.context)
    try {
      await app.assert({ action: "shell", resources: ["echo hello"], effect: "allow" })
      await settle()
      expect(app.generated()).toBe(1)
      expect(app.replies).toHaveLength(0)
    } finally {
      await cleanup?.()
    }
  })

  test("reply: never answers a required ask and never sends always", async () => {
    const app = floorServer({ model: "a/b", mode: "may-allow", reviewPath: "reply" }, () => ALLOW_SESSION)
    const cleanup = await server.setup(app.context)
    try {
      const required = await app.assert({ action: "shell", resources: ["echo hello"], effect: "ask", metadata: { required: true } })
      const narrow = await app.assert({ action: "shell", resources: ["echo hello"], effect: "ask", save: ["echo hello"] })
      await settle()
      expect(app.generated()).toBe(1)
      expect(app.replies).toEqual([{ sessionID: "ses_root", requestID: narrow.id, decision: "once" }])
      expect(app.pending.map((item) => item.id)).toEqual([required.id])
    } finally {
      await cleanup?.()
    }
  })

  test("reply: a failed or timed-out review leaves the ask to the human", async () => {
    const invalid = floorServer({ model: "a/b", mode: "may-allow", reviewPath: "reply" }, () => "not json")
    const cleanupInvalid = await server.setup(invalid.context)
    try {
      await invalid.assert({ action: "shell", resources: ["echo hello"], effect: "allow" })
      await settle()
      expect(invalid.replies).toHaveLength(0)
      expect(invalid.pending).toHaveLength(1)
    } finally {
      await cleanupInvalid?.()
    }

    const hung = floorServer({ model: "a/b", mode: "may-allow", reviewPath: "reply", timeoutMs: 100 }, () => new Promise<string>(() => {}))
    const cleanupHung = await server.setup(hung.context)
    try {
      await hung.assert({ action: "shell", resources: ["echo hello"], effect: "allow" })
      await settle(400)
      expect(hung.replies).toHaveLength(0)
      expect(hung.pending).toHaveLength(1)
    } finally {
      await cleanupHung?.()
    }
  })

  test("reply: reviewAllowed raises an allow to ask so the reply path reviews it, also without a floor", async () => {
    const app = floorServer({ model: "a/b", mode: "may-allow", reviewPath: "reply", reviewAllowed: true }, () => DENY)
    const cleanup = await server.setup(app.context)
    try {
      const result = await app.assert({ action: "read", resources: ["/repo-a/x"], effect: "allow" })
      expect(result.effect).toBe("ask")
      await settle()
      expect(app.replies[0]).toMatchObject({ requestID: result.id, decision: "reject" })
    } finally {
      await cleanup?.()
    }
  })

  test("auto: reuses the evaluate hook's allow, and reviews an allow it never saw on the reply path", async () => {
    const app = floorServer({ model: "a/b", mode: "may-allow", reviewPath: "auto" })
    const cleanup = await server.setup(app.context)
    try {
      // Configured ask: reviewed in the evaluate hook (allow), raised again by the floor, answered without a second review.
      const reviewed = await app.assert({ action: "shell", resources: ["echo one"], effect: "ask" })
      expect(reviewed.effect).toBe("ask")
      await settle()
      expect(app.generated()).toBe(1)
      expect(app.replies).toEqual([{ sessionID: "ses_root", requestID: reviewed.id, decision: "once" }])

      // Configured allow, reviewAllowed off: the evaluate hook skips it, so the reply path reviews the floor's ask.
      const raised = await app.assert({ action: "shell", resources: ["echo two"], effect: "allow" })
      await settle()
      expect(app.generated()).toBe(2)
      expect(app.replies.at(-1)).toEqual({ sessionID: "ses_root", requestID: raised.id, decision: "once" })
    } finally {
      await cleanup?.()
    }
  })

  test("auto: an ask the evaluate hook settled as ask stays with the human", async () => {
    const app = floorServer({ model: "a/b", reviewPath: "auto" })
    const cleanup = await server.setup(app.context)
    try {
      // escalate-only: the evaluate hook keeps the ask; the reply path must not review it again.
      await app.assert({ action: "shell", resources: ["echo one"], effect: "ask" })
      await settle()
      expect(app.generated()).toBe(1)
      expect(app.replies).toHaveLength(0)
    } finally {
      await cleanup?.()
    }
  })
})

describe("settled ledger", () => {
  test("matches the evaluate event to its published request, and expires", () => {
    let now = 0
    const ledger = createSettledLedger(() => now)
    const event = { sessionID: "s", action: "shell", resources: ["ls"], source: { type: "tool" as const, messageID: "m", id: "c" } }
    ledger.record(evaluationKey(event), "allow")
    const request = { id: "per_1", sessionID: "s", action: "shell", resources: ["ls"], always: [], source: { type: "tool" as const, messageID: "m", callID: "c" }, protocol: "v2" as const }
    expect(ledger.lookup(requestKey(request))).toBe("allow")
    expect(ledger.lookup(requestKey({ ...request, resources: ["ls -la"] }))).toBeUndefined()
    now = 16 * 60_000
    expect(ledger.lookup(requestKey(request))).toBeUndefined()
  })
})

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { flushDiagnostics } from "../src/diagnostics.ts"
import server from "../src/server.ts"
import { callHash, canonicalJson, createEditBatcher, normaliseFilePath } from "../src/edit-batch.ts"
import { parseBatchDecisions } from "../src/verdict.ts"
import { ALLOW, DENY, floorServer, settle } from "./floor-server.ts"

const USER = { id: "msg_1", type: "user", text: "Rename foo to bar in src/a.ts." }

function edit(id: string, path: string, oldString = `old ${id}`, newString = `new ${id}`, status = "running") {
  return { type: "tool", id, name: "edit", state: { status, input: { path, oldString, newString } }, time: { created: 0 } }
}

function write(id: string, path: string, content: string) {
  return { type: "tool", id, name: "write", state: { status: "running", input: { path, content } }, time: { created: 0 } }
}

function assistant(id: string, content: unknown[]) {
  return { id, type: "assistant", content }
}

type Verdict = "allow" | "deny" | "ask"

function verdicts(entries: Record<string, Verdict>): string {
  return JSON.stringify({
    verdicts: Object.entries(entries).map(([callID, decision]) => ({
      callID,
      decision,
      reasonCode: decision === "allow" ? "requested" : "not_requested",
      reason: decision === "allow" ? "The user asked for this." : "Nobody asked for this.",
    })),
  })
}

const isBatch = (prompt: string) => prompt.includes("Permission requests (JSON)")

let dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
  dirs = []
})

async function debugPath() {
  const dir = await mkdtemp(join(tmpdir(), "batch-test-"))
  dirs.push(dir)
  return join(dir, "decisions.jsonl")
}

async function records(path: string): Promise<Array<Record<string, any>>> {
  await settle(50)
  await flushDiagnostics()
  const text = await readFile(path, "utf8").catch(() => "")
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line))
}

/** Evaluate path, no floor: an ask the review allows comes back as allow. */
async function evaluateApp(
  messages: () => unknown[],
  generate: (input: { prompt: string }) => Promise<string> | string,
  options: Record<string, unknown> = {},
) {
  const debug = await debugPath()
  const app = floorServer({ model: "a/b", mode: "may-allow", debug, ...options }, generate, { floor: false, messages })
  const cleanup = await server.setup(app.context)
  const ask = (id: string, messageID = "msg_2", resource = "src/a.ts") =>
    app.assert({ action: "edit", resources: [resource], effect: "ask", source: { messageID, id } })
  return { app, cleanup, ask, debug }
}

describe("batchEdits", () => {
  test("three edits to one file: one model call; asks 2 and 3 answered from the hold", async () => {
    let messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/a.ts"), edit("call_3", "src/a.ts")])]
    const { app, cleanup, ask, debug } = await evaluateApp(
      () => messages,
      ({ prompt }) => (isBatch(prompt) ? verdicts({ call_1: "allow", call_2: "allow", call_3: "allow" }) : ALLOW),
    )
    try {
      expect((await ask("call_1")).effect).toBe("allow")
      // Call 1 runs; the others are still waiting.
      messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts", undefined, undefined, "completed"), edit("call_2", "src/a.ts"), edit("call_3", "src/a.ts")])]
      expect((await ask("call_2")).effect).toBe("allow")
      expect((await ask("call_3")).effect).toBe("allow")
      expect(app.generated()).toBe(1)
      expect(isBatch(app.prompts[0]!)).toBeTrue()
      expect(app.prompts[0]).toContain("consecutive edits to one file")
      const decisions = (await records(debug)).filter((record) => record.event === "decision")
      expect(decisions).toHaveLength(3)
      const first = decisions[0]!
      expect(first).toMatchObject({ source: "model", batchSize: 3, decision: "allow" })
      for (const later of decisions.slice(1)) {
        expect(later).toMatchObject({ source: "batch", batchRequestID: first.requestID, decision: "allow", effectAfter: "allow" })
      }
      const review = (await records(debug)).find((record) => record.event === "batch_review")
      expect(review).toMatchObject({ requestID: first.requestID, batchSize: 3, batchVerdicts: 3, batchHeld: 2 })
    } finally {
      await cleanup?.()
    }
  })

  test("the input of call 2 changes after the group review: call 2 gets a normal review", async () => {
    let messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/a.ts")])]
    const { app, cleanup, ask } = await evaluateApp(
      () => messages,
      ({ prompt }) => (isBatch(prompt) ? verdicts({ call_1: "allow", call_2: "allow" }) : ALLOW),
    )
    try {
      await ask("call_1")
      messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/a.ts", "old call_2", "something else")])]
      expect((await ask("call_2")).effect).toBe("allow")
      expect(app.generated()).toBe(2)
      expect(isBatch(app.prompts[1]!)).toBeFalse()
      expect(app.prompts[1]).toContain("something else")
    } finally {
      await cleanup?.()
    }
  })

  test("the group review denies call 2: call 1 gets its allow, nothing is held, 2 and 3 reviewed one by one", async () => {
    const messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/a.ts"), edit("call_3", "src/a.ts")])]
    const { app, cleanup, ask } = await evaluateApp(
      () => messages,
      ({ prompt }) => (isBatch(prompt) ? verdicts({ call_1: "allow", call_2: "deny", call_3: "allow" }) : ALLOW),
    )
    try {
      expect((await ask("call_1")).effect).toBe("allow")
      expect((await ask("call_2")).effect).toBe("allow")
      expect((await ask("call_3")).effect).toBe("allow")
      expect(app.generated()).toBe(3)
      expect(app.prompts.map(isBatch)).toEqual([true, false, false])
    } finally {
      await cleanup?.()
    }
  })

  test("a user message between ask 1 and ask 2 clears the hold", async () => {
    const messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/a.ts")])]
    const { app, cleanup, ask, debug } = await evaluateApp(
      () => messages,
      ({ prompt }) => (isBatch(prompt) ? verdicts({ call_1: "allow", call_2: "allow" }) : ALLOW),
    )
    try {
      await ask("call_1")
      app.emit({ type: "session.inbox.enqueued", data: { sessionID: "ses_root", id: "inb_1", item: { type: "user" } } })
      await settle(20)
      await ask("call_2")
      expect(app.generated()).toBe(2)
      expect(isBatch(app.prompts[1]!)).toBeFalse()
      expect((await records(debug)).find((record) => record.event === "batch_cleared")).toMatchObject({
        sessionID: "ses_root",
        clearReason: "message",
        clearedCount: 1,
      })
    } finally {
      await cleanup?.()
    }
  })

  test("an abort, the end of the step, a deny and a rejected ask each clear the holds", async () => {
    const cases: Array<[string, (app: ReturnType<typeof floorServer>) => Promise<unknown> | void]> = [
      ["interrupted", (app) => app.emit({ type: "session.execution.interrupted", data: { sessionID: "ses_root", reason: "user" } })],
      ["step ended", (app) => app.emit({ type: "session.step.ended", data: { sessionID: "ses_root", assistantMessageID: "msg_2" } })],
      ["turn ended", (app) => app.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_root" } })],
      ["rejected", (app) => app.emit({ type: "permission.replied", data: { sessionID: "ses_root", requestID: "per_x", reply: "reject" } })],
      ["deny verdict", (app) => app.assert({ action: "shell", resources: ["rm -rf /"], effect: "ask", source: null })],
    ]
    for (const [name, clear] of cases) {
      const messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/a.ts")])]
      const { app, cleanup, ask } = await evaluateApp(
        () => messages,
        ({ prompt }) => (isBatch(prompt) ? verdicts({ call_1: "allow", call_2: "allow" }) : prompt.includes("rm -rf") ? DENY : ALLOW),
      )
      try {
        await ask("call_1")
        await clear(app)
        await settle(20)
        await ask("call_2")
        const singles = app.prompts.filter((prompt) => !isBatch(prompt) && !prompt.includes("rm -rf"))
        expect({ name, singles: singles.length }).toEqual({ name, singles: 1 })
      } finally {
        await cleanup?.()
      }
    }
  })

  test("edits to two different files in one message are not grouped", async () => {
    const messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/b.ts")])]
    const { app, cleanup, ask } = await evaluateApp(() => messages, () => ALLOW)
    try {
      await ask("call_1")
      await ask("call_2", "msg_2", "src/b.ts")
      expect(app.generated()).toBe(2)
      expect(app.prompts.some(isBatch)).toBeFalse()
    } finally {
      await cleanup?.()
    }
  })

  test("edits in separate messages are not grouped", async () => {
    const messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts")]), assistant("msg_3", [edit("call_2", "src/a.ts")])]
    const { app, cleanup, ask } = await evaluateApp(() => messages, () => ALLOW)
    try {
      await ask("call_1", "msg_2")
      await ask("call_2", "msg_3")
      expect(app.generated()).toBe(2)
      expect(app.prompts.some(isBatch)).toBeFalse()
    } finally {
      await cleanup?.()
    }
  })

  test("an ask with no source gets a normal review", async () => {
    const messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/a.ts")])]
    const { app, cleanup } = await evaluateApp(() => messages, () => ALLOW)
    try {
      expect((await app.assert({ action: "edit", resources: ["src/a.ts"], effect: "ask", source: null })).effect).toBe("allow")
      expect(app.generated()).toBe(1)
      expect(isBatch(app.prompts[0]!)).toBeFalse()
    } finally {
      await cleanup?.()
    }
  })

  test("an expired hold is not used", () => {
    let now = 0
    const batcher = createEditBatcher({ holdMs: 1_000, now: () => now })
    const message = assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/a.ts")])
    const scan = batcher.scan("ses", "msg_2", "call_1", message, "/repo")!
    const second = scan.group[1]!
    const allow = { kind: "allow" as const, reasonCode: "ok", reason: "Allowed." }
    expect(batcher.hold("ses", "msg_2", second, { decision: allow, requestID: "per_1" }, batcher.generation("ses"))).toBeTrue()
    now = 1_001
    expect(batcher.take("ses", "msg_2", second)).toBeUndefined()
    // Fresh, it matches once.
    batcher.hold("ses", "msg_2", second, { decision: allow, requestID: "per_1" }, batcher.generation("ses"))
    expect(batcher.take("ses", "msg_2", second)).toEqual({ decision: allow, requestID: "per_1" })
    expect(batcher.take("ses", "msg_2", second)).toBeUndefined()
  })

  test("only allow verdicts are held, and none from a review that started before a clear", () => {
    const batcher = createEditBatcher({ holdMs: 60_000 })
    const message = assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/a.ts")])
    const second = batcher.scan("ses", "msg_2", "call_1", message, "/repo")!.group[1]!
    expect(batcher.hold("ses", "msg_2", second, { decision: { kind: "deny", reasonCode: "no", reason: "No." }, requestID: "per_1" }, 0)).toBeFalse()
    const generation = batcher.generation("ses")
    batcher.clearSession("ses", "message")
    expect(batcher.hold("ses", "msg_2", second, { decision: { kind: "allow", reasonCode: "ok", reason: "Ok." }, requestID: "per_1" }, generation)).toBeFalse()
  })

  test("the human answers ask 1 during the group review: nothing is held", async () => {
    const messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/a.ts")])]
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const debug = await debugPath()
    const app = floorServer(
      { model: "a/b", mode: "may-allow", reviewPath: "reply", debug },
      async ({ prompt }) => {
        if (!isBatch(prompt)) return ALLOW
        await gate
        return verdicts({ call_1: "allow", call_2: "allow" })
      },
      { messages: () => messages },
    )
    const cleanup = await server.setup(app.context)
    try {
      const first = await app.assert({ action: "edit", resources: ["src/a.ts"], effect: "allow", source: { messageID: "msg_2", id: "call_1" } })
      expect(first.effect).toBe("ask")
      await settle(30)
      // The human answers in the TUI.
      app.pending.splice(0, app.pending.length)
      app.emit({ type: "permission.replied", data: { sessionID: "ses_root", requestID: first.id, reply: "once" } })
      await settle(30)
      // The group review is cancelled with the request, not left to finish.
      expect(app.interrupted()).toBe(1)
      release()
      await settle(30)
      expect(app.replies).toHaveLength(0)
      const second = await app.assert({ action: "edit", resources: ["src/a.ts"], effect: "allow", source: { messageID: "msg_2", id: "call_2" } })
      await settle()
      expect(app.generated()).toBe(2)
      expect(isBatch(app.prompts[1]!)).toBeFalse()
      expect(app.replies).toEqual([{ sessionID: "ses_root", requestID: second.id, decision: "once" }])
      expect((await records(debug)).some((record) => record.event === "batch_review")).toBeFalse()
    } finally {
      await cleanup?.()
    }
  })

  test("a call from an earlier group is reviewed alone, even next to a new edit to the file", async () => {
    let messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/a.ts")])]
    const { app, cleanup, ask } = await evaluateApp(
      () => messages,
      ({ prompt }) => (isBatch(prompt) ? verdicts({ call_1: "allow", call_2: "allow", call_3: "allow" }) : ALLOW),
    )
    try {
      await ask("call_1")
      app.emit({ type: "session.inbox.enqueued", data: { sessionID: "ses_root", id: "inb_1", item: { type: "user" } } })
      await settle(20)
      messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/a.ts"), edit("call_3", "src/a.ts")])]
      await ask("call_2")
      expect(app.prompts.map(isBatch)).toEqual([true, false])
    } finally {
      await cleanup?.()
    }
  })

  test("path forms normalise to one key", async () => {
    expect(normaliseFilePath("src/a.ts", "/repo", false)).toBe("/repo/src/a.ts")
    expect(normaliseFilePath("./src/../src/a.ts", "/repo/", false)).toBe("/repo/src/a.ts")
    expect(normaliseFilePath("/repo/src/a.ts", "/elsewhere", false)).toBe("/repo/src/a.ts")
    expect(normaliseFilePath("C:\\Repo\\src\\a.ts", "c:/other", true)).toBe("c:/repo/src/a.ts")
    expect(normaliseFilePath("src\\a.ts", "C:\\Repo", true)).toBe("c:/repo/src/a.ts")
    // On POSIX a backslash is part of a file name, so it is not a separator.
    expect(normaliseFilePath("src\\a.ts", "/repo", false)).toBe("/repo/src\\a.ts")
    expect(normaliseFilePath("gpu:/work/a.ts", "/repo", false)).toBeUndefined()
    expect(normaliseFilePath("src/a.ts", undefined, false)).toBeUndefined()
    // The hash takes the normalised path, so the same edit through either form is one key.
    const input = { oldString: "a", newString: "b" }
    expect(callHash("edit", { ...input, path: "src/a.ts" }, "/repo/src/a.ts"))
      .toBe(callHash("edit", { newString: "b", path: "/repo/src/a.ts", oldString: "a" }, "/repo/src/a.ts"))
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3] } })).toBe('{"a":{"c":[3],"d":2},"b":1}')

    const messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "/repo-a/src/a.ts"), edit("call_3", "./src/../src/a.ts")])]
    const { app, cleanup, ask } = await evaluateApp(
      () => messages,
      ({ prompt }) => (isBatch(prompt) ? verdicts({ call_1: "allow", call_2: "allow", call_3: "allow" }) : ALLOW),
    )
    try {
      await ask("call_1")
      await ask("call_2", "msg_2", "/repo-a/src/a.ts")
      await ask("call_3")
      expect(app.generated()).toBe(1)
    } finally {
      await cleanup?.()
    }
  })

  test("a reply that omits a callID: that call gets a normal review", async () => {
    const messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/a.ts"), edit("call_3", "src/a.ts")])]
    const { app, cleanup, ask } = await evaluateApp(
      () => messages,
      ({ prompt }) => (isBatch(prompt) ? verdicts({ call_1: "allow", call_3: "allow" }) : ALLOW),
    )
    try {
      await ask("call_1")
      await ask("call_2")
      await ask("call_3")
      expect(app.prompts.map(isBatch)).toEqual([true, false])
    } finally {
      await cleanup?.()
    }
  })

  test("a reply without the current call's verdict: the current call is reviewed alone, the rest are held", async () => {
    const messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/a.ts")])]
    const { app, cleanup, ask } = await evaluateApp(
      () => messages,
      ({ prompt }) => (isBatch(prompt) ? verdicts({ call_2: "allow" }) : ALLOW),
    )
    try {
      expect((await ask("call_1")).effect).toBe("allow")
      expect((await ask("call_2")).effect).toBe("allow")
      expect(app.prompts.map(isBatch)).toEqual([true, false])
    } finally {
      await cleanup?.()
    }
  })

  test("an ask verdict in the group holds nothing", async () => {
    const messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/a.ts"), edit("call_3", "src/a.ts")])]
    const { app, cleanup, ask } = await evaluateApp(
      () => messages,
      ({ prompt }) => (isBatch(prompt) ? verdicts({ call_1: "allow", call_2: "allow", call_3: "ask" }) : ALLOW),
      { ask: true },
    )
    try {
      await ask("call_1")
      await ask("call_2")
      expect(app.prompts.map(isBatch)).toEqual([true, false])
    } finally {
      await cleanup?.()
    }
  })

  test("groups a write with edits to the same file; skips streaming and finished calls", async () => {
    const messages = [USER, assistant("msg_2", [
      edit("call_0", "src/a.ts", undefined, undefined, "completed"),
      edit("call_1", "src/a.ts"),
      write("call_2", "src/a.ts", "whole file"),
      { type: "tool", id: "call_3", name: "edit", state: { status: "streaming", input: '{"path":"src/a.ts"' }, time: { created: 0 } },
      { type: "tool", id: "call_4", name: "patch", state: { status: "running", input: { patchText: "x" } }, time: { created: 0 } },
    ])]
    const { app, cleanup, ask } = await evaluateApp(
      () => messages,
      ({ prompt }) => (isBatch(prompt) ? verdicts({ call_1: "allow", call_2: "allow" }) : ALLOW),
    )
    try {
      await ask("call_1")
      expect(app.prompts[0]).toContain('"callID":"call_1"')
      expect(app.prompts[0]).toContain('"callID":"call_2"')
      expect(app.prompts[0]).not.toContain("call_0")
      expect(app.prompts[0]).not.toContain("call_3")
      await ask("call_2")
      expect(app.generated()).toBe(1)
    } finally {
      await cleanup?.()
    }
  })

  test("batchEdits false: one review per ask", async () => {
    const messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/a.ts")])]
    const { app, cleanup, ask } = await evaluateApp(() => messages, () => ALLOW, { batchEdits: false })
    try {
      await ask("call_1")
      await ask("call_2")
      expect(app.generated()).toBe(2)
      expect(app.prompts.some(isBatch)).toBeFalse()
    } finally {
      await cleanup?.()
    }
  })

  test("auto behind a floor: the hook's batch review settles every ask, each answered once", async () => {
    const messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/a.ts"), edit("call_3", "src/a.ts")])]
    const app = floorServer(
      { model: "a/b", mode: "may-allow", reviewPath: "auto" },
      ({ prompt }) => (isBatch(prompt) ? verdicts({ call_1: "allow", call_2: "allow", call_3: "allow" }) : ALLOW),
      { messages: () => messages },
    )
    const cleanup = await server.setup(app.context)
    try {
      const ids: string[] = []
      for (const id of ["call_1", "call_2", "call_3"]) {
        const result = await app.assert({ action: "edit", resources: ["src/a.ts"], effect: "ask", source: { messageID: "msg_2", id } })
        ids.push(result.id!)
        await settle(30)
      }
      expect(app.generated()).toBe(1)
      expect(app.replies).toEqual(ids.map((requestID) => ({ sessionID: "ses_root", requestID, decision: "once" })))
    } finally {
      await cleanup?.()
    }
  })

  test("a reply that is not a verdict list fails like any invalid review", async () => {
    const messages = [USER, assistant("msg_2", [edit("call_1", "src/a.ts"), edit("call_2", "src/a.ts")])]
    const { app, cleanup, ask } = await evaluateApp(() => messages, () => ALLOW)
    try {
      // ALLOW is a single verdict, not a list: both model attempts fail, and the human is asked.
      expect((await ask("call_1")).effect).toBe("ask")
    } finally {
      await cleanup?.()
    }
  })

  test("the evaluate path subscribes only to the clearing events", async () => {
    const { app, cleanup } = await evaluateApp(() => [USER], () => ALLOW)
    try {
      expect(app.subscribed()).toBeFalse()
    } finally {
      await cleanup?.()
    }
  })
})

describe("parseBatchDecisions", () => {
  const entry = (callID: string, decision = "allow") => ({ callID, decision, reasonCode: "ok", reason: "Fine." })

  test("one decision per known callID", () => {
    const result = parseBatchDecisions({ verdicts: [entry("a"), entry("b", "deny"), entry("zz")] }, ["a", "b"])!
    expect([...result.keys()]).toEqual(["a", "b"])
    expect(result.get("b")!.kind).toBe("deny")
  })

  test("a duplicated or malformed entry gives that call no verdict", () => {
    const result = parseBatchDecisions({
      verdicts: [entry("a"), entry("a", "deny"), { ...entry("b"), extra: 1 }, entry("c", "maybe"), entry("d")],
    }, ["a", "b", "c", "d"])!
    expect([...result.keys()]).toEqual(["d"])
  })

  test("ask only when offered; not a list at all is null", () => {
    expect(parseBatchDecisions({ verdicts: [entry("a", "ask")] }, ["a"])!.size).toBe(0)
    expect(parseBatchDecisions({ verdicts: [entry("a", "ask")] }, ["a"], { ask: true })!.size).toBe(1)
    expect(parseBatchDecisions({ decision: "allow", reasonCode: "ok", reason: "Fine." }, ["a"])).toBeNull()
    expect(parseBatchDecisions({ verdicts: [], extra: true }, ["a"])).toBeNull()
  })
})

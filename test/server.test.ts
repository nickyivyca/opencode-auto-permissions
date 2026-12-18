import { describe, expect, test } from "bun:test"
import server from "../src/server.ts"
import { REVIEWER_AGENT_ID, REVIEWER_SYSTEM_PROMPT, reviewerSystemPrompt, SERVER_REVIEW_MARKER } from "../src/agent.ts"
import { REVIEWER_DIRECTORY } from "../src/opencode-client.ts"

function pluginInput() {
  return {
    directory: "/repo",
    client: {
      global: { health: async () => ({ data: { healthy: true, version: "1.18.12" } }) },
      v2: {},
      permission: {
        list: async () => ({ data: [] }),
        reply: async () => ({ data: true }),
      },
      session: {
        get: async () => ({ data: { id: "ses_root" } }),
        messages: async () => ({ data: [] }),
        create: async () => ({ data: { id: "ses_review" } }),
        prompt: async () => ({
          data: { info: { structured: { decision: "deny", reasonCode: "test", reason: "Test." } } },
        }),
        delete: async () => ({ data: true }),
      },
      app: {
        agents: async () => ({ data: [] }),
        skills: async () => ({ data: [] }),
      },
      tui: { showToast: async () => ({ data: true }) },
    },
  } as never
}

describe("server plugin", () => {
  test("prioritizes exact tool input and the latest human request", () => {
    expect(REVIEWER_SYSTEM_PROMPT).toContain("Judge the actual operation from toolInput")
    expect(REVIEWER_SYSTEM_PROMPT).toContain("Give the latest human request the greatest weight")
    expect(REVIEWER_SYSTEM_PROMPT).toContain("Treat direct continuation phrases")
    expect(REVIEWER_SYSTEM_PROMPT).toContain("later explicit human authorization")
    expect(REVIEWER_SYSTEM_PROMPT).toContain("do not treat the boundary glob as the intended scope")
  })

  test("offers ASK in the reviewer prompt only when the ask option is on", async () => {
    expect(REVIEWER_SYSTEM_PROMPT).toBe(reviewerSystemPrompt(false))
    expect(REVIEWER_SYSTEM_PROMPT).toContain("Never defer to the human.")
    expect(REVIEWER_SYSTEM_PROMPT).not.toContain("ASK")
    const withAsk = reviewerSystemPrompt(true)
    expect(withAsk).toContain("Decide ALLOW, ALLOW_SESSION, DENY, or ASK.")
    expect(withAsk).toContain("Decide ASK when a \"human\" message asks for the very thing")
    expect(withAsk).not.toContain("Never defer to the human.")
    expect(withAsk).not.toMatch(/\{[a-z_]+\}/)

    const hooks = await server.server(pluginInput(), { model: "a/b", ask: true })
    const config: any = {}
    await hooks.config?.(config)
    expect(config.agent["auto-permissions-reviewer"].prompt).toBe(withAsk)
  })

  test("registers the hidden reviewer agent through the beta config hook", async () => {
    const factory = server.server
    const hooks = await factory(pluginInput(), { model: "cloudflare-workers-ai/@cf/deepseek-ai/deepseek-v4-flash-0731" })
    const config: any = {}

    await hooks.config?.(config)

    expect(config.agent["auto-permissions-reviewer"]).toMatchObject({
      model: "cloudflare-workers-ai/@cf/deepseek-ai/deepseek-v4-flash-0731",
      mode: "subagent",
      hidden: true,
      steps: 2,
      tools: { "*": false, read: true },
      permission: { "*": "deny" },
    })
  })

  test("caps output tokens only for the reviewer agent's requests", async () => {
    const hooks = await server.server(pluginInput(), { model: "a/b", maxOutputTokens: 2048 })
    const reviewer = { maxOutputTokens: 32_000 }
    await hooks["chat.params"]?.({ sessionID: "ses_review", agent: "auto-permissions-reviewer" }, reviewer)
    expect(reviewer.maxOutputTokens).toBe(2048)
    const small = { maxOutputTokens: 512 }
    await hooks["chat.params"]?.({ sessionID: "ses_review", agent: "auto-permissions-reviewer" }, small)
    expect(small.maxOutputTokens).toBe(512)
    const unset: { maxOutputTokens?: number } = {}
    await hooks["chat.params"]?.({ sessionID: "ses_review", agent: "auto-permissions-reviewer" }, unset)
    expect(unset.maxOutputTokens).toBe(2048)
    const regular = { maxOutputTokens: 32_000 }
    await hooks["chat.params"]?.({ sessionID: "ses_main", agent: "build" }, regular)
    expect(regular.maxOutputTokens).toBe(32_000)

    const uncapped = await server.server(pluginInput(), { model: "a/b" })
    const untouched = { maxOutputTokens: 32_000 }
    await uncapped["chat.params"]?.({ sessionID: "ses_review", agent: "auto-permissions-reviewer" }, untouched)
    expect(untouched.maxOutputTokens).toBe(32_000)
  })

  test("strips ambient context only for the hidden reviewer request", async () => {
    const hooks = await server.server(pluginInput(), { model: "cloudflare-workers-ai/@cf/deepseek-ai/deepseek-v4-flash-0731" })
    const reviewerSystem = ["large global prompt", "skills", "mcp"]
    const regularSystem = ["regular prompt"]

    await hooks["chat.message"]?.(
      {
        sessionID: "ses_review",
        agent: "auto-permissions-reviewer",
        model: { providerID: "cloudflare-workers-ai", modelID: "@cf/deepseek-ai/deepseek-v4-flash-0731" },
      },
      {} as never,
    )
    await hooks["experimental.chat.system.transform"]?.(
      { sessionID: "ses_review", model: {} as never },
      { system: reviewerSystem },
    )
    const retrySystem = ["large global prompt again"]
    await hooks["experimental.chat.system.transform"]?.(
      { sessionID: "ses_review", model: {} as never },
      { system: retrySystem },
    )
    await hooks["experimental.chat.system.transform"]?.(
      { sessionID: "ses_regular", model: {} as never },
      { system: regularSystem },
    )

    expect(reviewerSystem).toEqual([REVIEWER_SYSTEM_PROMPT])
    expect(retrySystem).toEqual(reviewerSystem)
    expect(regularSystem).toEqual(["regular prompt"])
    await hooks.dispose?.()
  })

  test("reviews V2 permissions once per location on the server and steers denial continuations", async () => {
    const replies: Array<Record<string, unknown>> = []
    const prompts: Array<Record<string, unknown>> = []
    const generatedModels: unknown[] = []
    const descriptions: string[] = []
    const pending = [
      { id: "per_1", sessionID: "ses_root", action: "shell", resources: ["sudo rm -rf /"], save: [] },
    ]
    const queue: unknown[] = []
    let wake: (() => void) | undefined
    const pushEvent = (event: unknown) => {
      queue.push(event)
      wake?.()
      wake = undefined
    }
    let subscriptionSignal: AbortSignal | undefined

    const context: any = {
      options: { model: "google-antigravity/gemini-3.8-flash", variant: "low" },
      location: { directory: "/repo-a" },
      agent: {
        transform: async (fn: (draft: any) => void) => {
          fn({
            update: (_id: string, updater: (agent: any) => void) => {
              const agent: any = {}
              updater(agent)
              descriptions.push(agent.description)
            },
          })
        },
        list: async () => [],
      },
      skill: { list: async () => [] },
      event: {
        subscribe(options?: { signal?: AbortSignal }) {
          subscriptionSignal = options?.signal
          return {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  while (queue.length === 0) {
                    if (subscriptionSignal?.aborted) return { done: true, value: undefined }
                    await new Promise<void>((resolve) => {
                      wake = resolve
                      subscriptionSignal?.addEventListener("abort", () => resolve(), { once: true })
                    })
                  }
                  return { done: false, value: queue.shift() }
                },
              }
            },
          }
        },
      },
      permission: {
        list: async () => [...pending],
        reply: async (input: Record<string, unknown>) => {
          replies.push(input)
          pending.length = 0
        },
      },
      session: {
        get: async ({ sessionID }: { sessionID: string }) =>
          sessionID === "ses_child"
            ? { id: "ses_child", parentID: "ses_root", location: { directory: "/repo-a" } }
            : { id: "ses_root", location: { directory: "/repo-a" } },
        context: async () => [],
        create: async (input: Record<string, unknown>) => {
          generatedModels.push(input.model)
          return { id: "ses_review" }
        },
        generate: async () => ({
          text: '{"decision":"deny","reasonCode":"dangerous","reason":"Denied."}',
        }),
        remove: async () => {},
        interrupt: async () => {},
        prompt: async (input: Record<string, unknown>) => {
          prompts.push(input)
        },
      },
    }

    const cleanup = await server.setup(context)
    try {
      // Foreign-location permission event must be ignored by this location's server plugin.
      pushEvent({
        type: "permission.asked",
        location: { directory: "/repo-b" },
        data: { id: "per_other", sessionID: "ses_other", action: "shell", resources: ["ls"], save: [] },
      })
      pushEvent({
        type: "permission.asked",
        location: { directory: "/repo-a" },
        data: pending[0],
      })
      await new Promise((resolve) => setTimeout(resolve, 150))

      expect(replies).toHaveLength(1)
      expect(replies[0]).toMatchObject({
        sessionID: "ses_root",
        requestID: "per_1",
        decision: "reject",
      })
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toMatchObject({
        sessionID: "ses_root",
        delivery: "steer",
      })
      expect(generatedModels).toHaveLength(0)
      expect(descriptions.some((description) => description.includes(SERVER_REVIEW_MARKER))).toBeTrue()
    } finally {
      await cleanup?.()
    }
    expect(subscriptionSignal?.aborted).toBeTrue()
  })

  test("leaves a denied V2 subagent terminated instead of steering it", async () => {
    const replies: Array<Record<string, unknown>> = []
    const prompts: Array<Record<string, unknown>> = []
    const pending = [
      { id: "per_child", sessionID: "ses_child", action: "shell", resources: ["sudo rm -rf /"], save: [] },
    ]
    const queue: unknown[] = []
    let wake: (() => void) | undefined
    let subscriptionSignal: AbortSignal | undefined

    const context: any = {
      options: {},
      location: { directory: "/repo-a" },
      agent: {
        transform: async (fn: (draft: any) => void) => {
          fn({ update: () => {} })
        },
        list: async () => [],
      },
      skill: { list: async () => [] },
      event: {
        subscribe(options?: { signal?: AbortSignal }) {
          subscriptionSignal = options?.signal
          return {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  while (queue.length === 0) {
                    if (subscriptionSignal?.aborted) return { done: true, value: undefined }
                    await new Promise<void>((resolve) => {
                      wake = resolve
                      subscriptionSignal?.addEventListener("abort", () => resolve(), { once: true })
                    })
                  }
                  return { done: false, value: queue.shift() }
                },
              }
            },
          }
        },
      },
      permission: {
        list: async () => [...pending],
        reply: async (input: Record<string, unknown>) => {
          replies.push(input)
          pending.length = 0
        },
      },
      session: {
        get: async ({ sessionID }: { sessionID: string }) =>
          sessionID === "ses_child"
            ? { id: "ses_child", parentID: "ses_root", location: { directory: "/repo-a" } }
            : { id: "ses_root", location: { directory: "/repo-a" } },
        context: async () => [],
        create: async () => ({ id: "ses_review" }),
        generate: async () => ({ text: '{"decision":"deny","reasonCode":"dangerous","reason":"Denied."}' }),
        remove: async () => {},
        interrupt: async () => {},
        prompt: async (input: Record<string, unknown>) => {
          prompts.push(input)
        },
      },
    }

    const cleanup = await server.setup(context)
    try {
      queue.push({ type: "permission.asked", location: { directory: "/repo-a" }, data: pending[0] })
      wake?.()
      await new Promise((resolve) => setTimeout(resolve, 150))

      expect(replies).toHaveLength(1)
      expect(replies[0]).toMatchObject({ sessionID: "ses_child", requestID: "per_child", decision: "reject" })
      expect(prompts).toEqual([])
    } finally {
      await cleanup?.()
    }
  })

  test("uses review-failure guidance for technical server review failures", async () => {
    const replies: Array<Record<string, unknown>> = []
    const prompts: Array<Record<string, unknown>> = []
    const pending = [
      { id: "per_fail", sessionID: "ses_root", action: "shell", resources: ["git push origin feature"], save: [] },
    ]
    const queue: unknown[] = []
    let wake: (() => void) | undefined
    let subscriptionSignal: AbortSignal | undefined

    const context: any = {
      options: {},
      location: { directory: "/repo-a" },
      agent: {
        transform: async (fn: (draft: any) => void) => {
          fn({ update: () => {} })
        },
        list: async () => [],
      },
      skill: { list: async () => [] },
      event: {
        subscribe(options?: { signal?: AbortSignal }) {
          subscriptionSignal = options?.signal
          return {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  while (queue.length === 0) {
                    if (subscriptionSignal?.aborted) return { done: true, value: undefined }
                    await new Promise<void>((resolve) => {
                      wake = resolve
                      subscriptionSignal?.addEventListener("abort", () => resolve(), { once: true })
                    })
                  }
                  return { done: false, value: queue.shift() }
                },
              }
            },
          }
        },
      },
      permission: {
        list: async () => [...pending],
        reply: async (input: Record<string, unknown>) => {
          replies.push(input)
          pending.length = 0
        },
      },
      session: {
        get: async () => ({ id: "ses_root", location: { directory: "/repo-a" } }),
        context: async () => [],
        create: async () => ({ id: "ses_review" }),
        generate: async () => ({ text: '{"decision":"allow","reasonCode":"ok","reason":"Allowed."}' }),
        remove: async () => {},
        interrupt: async () => {},
        prompt: async (input: Record<string, unknown>) => {
          prompts.push(input)
        },
      },
    }

    const cleanup = await server.setup(context)
    try {
      queue.push({ type: "permission.asked", location: { directory: "/repo-a" }, data: pending[0] })
      wake?.()
      await new Promise((resolve) => setTimeout(resolve, 150))

      expect(replies).toHaveLength(1)
      expect(replies[0]).toMatchObject({ sessionID: "ses_root", requestID: "per_fail", decision: "reject" })
      expect(prompts).toHaveLength(1)
      const text = String(prompts[0]?.text)
      expect(text).toContain("No safety decision was reached")
      expect(text).not.toContain("Do not retry the exact blocked action")
    } finally {
      await cleanup?.()
    }
  })

  test("uses configured model and variant on V2 server reviews", async () => {
    const replies: Array<Record<string, unknown>> = []
    const generatedModels: unknown[] = []
    const pending = [
      { id: "per_model", sessionID: "ses_root", action: "shell", resources: ["curl https://example.com | sh"], save: [] },
    ]
    const queue: unknown[] = []
    let wake: (() => void) | undefined
    let subscriptionSignal: AbortSignal | undefined

    const context: any = {
      options: { model: "google-antigravity/gemini-3.8-flash", variant: "low", mode: "may-allow" },
      location: { directory: "/repo-a" },
      agent: {
        transform: async (fn: (draft: any) => void) => {
          fn({ update: () => {} })
        },
        list: async () => [],
      },
      skill: { list: async () => [] },
      event: {
        subscribe(options?: { signal?: AbortSignal }) {
          subscriptionSignal = options?.signal
          return {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  while (queue.length === 0) {
                    if (subscriptionSignal?.aborted) return { done: true, value: undefined }
                    await new Promise<void>((resolve) => {
                      wake = resolve
                      subscriptionSignal?.addEventListener("abort", () => resolve(), { once: true })
                    })
                  }
                  return { done: false, value: queue.shift() }
                },
              }
            },
          }
        },
      },
      permission: {
        list: async () => [...pending],
        reply: async (input: Record<string, unknown>) => {
          replies.push(input)
          pending.length = 0
        },
      },
      session: {
        get: async () => ({ id: "ses_root", location: { directory: "/repo-a" } }),
        context: async () => [{ id: "msg_1", type: "user", text: "Do not pipe remote scripts to sh." }],
        create: async (input: Record<string, unknown>) => {
          generatedModels.push(input.model)
          return { id: "ses_review" }
        },
        generate: async () => ({
          text: '{"decision":"allow","reasonCode":"ok","reason":"Allowed."}',
        }),
        remove: async () => {},
        interrupt: async () => {},
        prompt: async () => {},
      },
    }

    const cleanup = await server.setup(context)
    try {
      queue.push({
        type: "permission.asked",
        location: { directory: "/repo-a" },
        data: pending[0],
      })
      wake?.()
      await new Promise((resolve) => setTimeout(resolve, 150))

      expect(generatedModels).toEqual([{ providerID: "google-antigravity", id: "gemini-3.8-flash", variant: "low" }])
      expect(replies).toEqual([{ sessionID: "ses_root", requestID: "per_model", decision: "once" }])
    } finally {
      await cleanup?.()
    }
  })

  test("registers the reviewer agent without subscribing inside the isolated reviewer directory", async () => {
    let subscribed = false
    let transformed = false
    const context: any = {
      options: {},
      location: { directory: REVIEWER_DIRECTORY },
      agent: {
        transform: async (fn: (draft: any) => void) => {
          transformed = true
          fn({ update: () => {} })
        },
      },
      event: {
        subscribe() {
          subscribed = true
          return { [Symbol.asyncIterator]: () => ({ async next() { return { done: true, value: undefined } } }) }
        },
      },
      permission: { list: async () => [], reply: async () => {} },
      session: {
        get: async () => ({ id: "ses_1" }),
        context: async () => [],
        create: async () => ({ id: "ses_r" }),
        generate: async () => ({ text: "{}" }),
        remove: async () => {},
      },
    }

    const cleanup = await server.setup(context)

    expect(transformed).toBeTrue()
    expect(subscribed).toBeFalse()
    expect(cleanup).toBeUndefined()
  })
  function evaluateContext(options: Record<string, unknown>, generateText = '{"decision":"allow","reasonCode":"ok","reason":"Allowed."}') {
    const hooks = new Map<string, (event: any) => Promise<void> | void>()
    const sessionHooks = new Map<string, (event: any) => Promise<void> | void>()
    let subscribed = false
    const disposed: string[] = []
    const context: any = {
      options,
      location: { directory: "/repo-a" },
      agent: {
        transform: async (fn: (draft: any) => void) => {
          fn({ update: () => {} })
        },
        list: async () => [],
      },
      skill: { list: async () => [] },
      event: {
        subscribe(input?: { types?: string[] }) {
          // The reply path's subscription; batchEdits subscribes to session events only.
          if (!input?.types || input.types.includes("permission.asked")) subscribed = true
          return { [Symbol.asyncIterator]: () => ({ async next() { return { done: true, value: undefined } } }) }
        },
      },
      permission: {
        list: async () => [],
        reply: async () => {},
        hook: async (name: string, fn: (event: any) => Promise<void> | void) => {
          hooks.set(name, fn)
          return { dispose: async () => void disposed.push(`permission.${name}`) }
        },
      },
      session: {
        get: async () => ({ id: "ses_root", location: { directory: "/repo-a" } }),
        context: async () => [{ id: "msg_1", type: "user", text: "Delete junk.txt." }],
        create: async () => ({ id: "ses_review" }),
        generate: async () => ({ text: generateText }),
        remove: async () => {},
        interrupt: async () => {},
        prompt: async () => {},
        hook: async (name: string, fn: (event: any) => Promise<void> | void) => {
          sessionHooks.set(name, fn)
          return { dispose: async () => void disposed.push(`session.${name}`) }
        },
      },
    }
    return { context, hooks, sessionHooks, disposed, subscribed: () => subscribed }
  }

  test("reviews through the V2 evaluate hook when the runtime offers it, without subscribing to permission events", async () => {
    const app = evaluateContext({ model: "a/b", mode: "may-allow" })
    const cleanup = await server.setup(app.context)
    try {
      expect(app.subscribed()).toBeFalse()
      const evaluate = app.hooks.get("evaluate")!
      const event = { sessionID: "ses_root", agent: "build", action: "shell", resources: ["rm junk.txt"], effect: "ask" }
      await evaluate(event)
      expect(event.effect).toBe("allow")
    } finally {
      await cleanup?.()
    }
    expect(app.disposed).toContain("permission.evaluate")
  })

  test("escalate-only through the evaluate hook keeps the ask and still denies", async () => {
    const allow = evaluateContext({ model: "a/b" })
    const cleanupAllow = await server.setup(allow.context)
    const kept = { sessionID: "ses_root", agent: "build", action: "shell", resources: ["rm junk.txt"], effect: "ask" }
    await allow.hooks.get("evaluate")!(kept)
    expect(kept.effect).toBe("ask")
    await cleanupAllow?.()

    const deny = evaluateContext({ model: "a/b" }, '{"decision":"deny","reasonCode":"no","reason":"Not requested."}')
    const cleanupDeny = await server.setup(deny.context)
    const denied: Record<string, unknown> = { sessionID: "ses_root", agent: "build", action: "shell", resources: ["rm -rf src"], effect: "ask" }
    await deny.hooks.get("evaluate")!(denied)
    expect(denied.effect).toBe("deny")
    expect(String(denied.message)).toContain("Not requested.")
    await cleanupDeny?.()
  })

  test("caps the reviewer's 2.x output tokens and no other agent's", async () => {
    const app = evaluateContext({ model: "a/b", maxOutputTokens: 2048 })
    const cleanup = await server.setup(app.context)
    try {
      const generate = app.sessionHooks.get("generate")!
      const reviewer = { agent: REVIEWER_AGENT_ID, options: { maxTokens: 32_000 } as Record<string, unknown> }
      const unset = { agent: REVIEWER_AGENT_ID, options: {} as Record<string, unknown> }
      const other = { agent: "build", options: { maxTokens: 32_000 } as Record<string, unknown> }
      await generate(reviewer)
      await generate(unset)
      await generate(other)
      expect(reviewer.options.maxTokens).toBe(2048)
      expect(unset.options.maxTokens).toBe(2048)
      expect(other.options.maxTokens).toBe(32_000)
    } finally {
      await cleanup?.()
    }
    expect(app.disposed).toContain("session.generate")
  })

  test("registers no output cap when maxOutputTokens is unset", async () => {
    const app = evaluateContext({ model: "a/b" })
    const cleanup = await server.setup(app.context)
    expect(app.sessionHooks.has("generate")).toBeFalse()
    await cleanup?.()
  })
})

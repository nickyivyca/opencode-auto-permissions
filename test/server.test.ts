import { describe, expect, test } from "bun:test"
import server from "../src/server.ts"
import { REVIEWER_SYSTEM_PROMPT, reviewerSystemPrompt } from "../src/agent.ts"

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
      tools: { "*": false },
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
})

import { describe, expect, test } from "bun:test"
import { OpenCodeClientAdapter } from "../src/opencode-client.ts"

describe("OpenCodeClientAdapter", () => {
  test("uses the current V2 session and permission APIs", async () => {
    const calls: Array<{ method: string; input: any }> = []
    const adapter = new OpenCodeClientAdapter({
      agent: { list: async () => [] },
      skill: { list: async () => [] },
      session: {
        create: async (input: any) => {
          calls.push({ method: "create", input })
          return { id: "ses_review" }
        },
        generate: async (input: any) => {
          calls.push({ method: "generate", input })
          return { text: '{"decision":"allow","reasonCode":"safe","reason":"Safe operation."}' }
        },
        remove: async (input: any) => calls.push({ method: "remove", input }),
        interrupt: async () => {},
      },
      permission: {
        request: { list: async () => ({ data: [] }) },
        reply: async (input: any) => calls.push({ method: "reply", input }),
      },
    })

    await adapter.prewarm()
    await expect(adapter.generate({
      prompt: "review",
      model: { providerID: "example", id: "luna-5.6" },
      parentSessionID: "ses_parent",
      signal: new AbortController().signal,
    })).resolves.toEqual({ decision: "allow", reasonCode: "safe", reason: "Safe operation." })
    await expect(adapter.reply({
      sessionID: "ses_parent",
      requestID: "per_1",
      reply: "once",
      protocol: "v2",
    })).resolves.toBe("replied")

    expect(calls.map((call) => call.method)).toEqual(["create", "generate", "remove", "reply"])
    expect(calls[0]?.input).toMatchObject({
      agent: "auto-permissions-reviewer",
      model: { providerID: "example", id: "luna-5.6" },
    })
    // Every reviewer session denies everything at session level, which wins over global allows,
    // so the reviewer request carries no tools.
    expect(calls[0]?.input.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }])
    expect(calls[3]?.input).toEqual({ sessionID: "ses_parent", requestID: "per_1", decision: "once" })
  })

  test("reports the tokens and cost that V2 session.generate returns", async () => {
    const tokens = { input: 1200, output: 40, reasoning: 90, cache: { read: 3000, write: 0 } }
    const adapter = new OpenCodeClientAdapter({
      session: {
        create: async () => ({ data: { id: "ses_review" } }),
        // A verdict the parser will refuse: usage must be reported before parsing.
        generate: async () => ({ data: { text: "not json", tokens, cost: 0.0004 } }),
        remove: async () => {},
        interrupt: async () => {},
      },
      permission: { list: async () => [], reply: async () => {} },
    })
    const seen: { tokens?: unknown; usage?: unknown } = {}

    await expect(adapter.generate({
      prompt: "review",
      model: { providerID: "example", id: "luna-5.6" },
      parentSessionID: "ses_parent",
      signal: new AbortController().signal,
      onTokens: (reported) => { seen.tokens = reported },
      onUsage: (reported) => { seen.usage = reported },
    })).rejects.toThrow()

    expect(seen.tokens).toEqual(tokens)
    expect(seen.usage).toEqual({ turns: 1, tokens, cost: 0.0004 })
  })

  test("reports no V2 usage when session.generate returns no tokens", async () => {
    const adapter = new OpenCodeClientAdapter({
      session: {
        create: async () => ({ id: "ses_review" }),
        generate: async () => ({ text: '{"decision":"allow","reasonCode":"safe","reason":"Safe operation."}' }),
        remove: async () => {},
        interrupt: async () => {},
      },
      permission: { list: async () => [], reply: async () => {} },
    })
    let calls = 0

    await adapter.generate({
      prompt: "review",
      model: { providerID: "example", id: "luna-5.6" },
      parentSessionID: "ses_parent",
      signal: new AbortController().signal,
      onTokens: () => { calls++ },
      onUsage: () => { calls++ },
    })

    expect(calls).toBe(0)
  })

  test("keeps the read tool available for OpenCode free-tier reviewer requests", async () => {
    const calls: Array<{ method: string; input: any }> = []
    const adapter = new OpenCodeClientAdapter({
      session: {
        create: async (input: any) => {
          calls.push({ method: "create", input })
          return { id: "ses_review" }
        },
        generate: async (input: any) => {
          calls.push({ method: "generate", input })
          return { text: '{"decision":"allow","reasonCode":"safe","reason":"Safe operation."}' }
        },
        remove: async (input: any) => calls.push({ method: "remove", input }),
        interrupt: async () => {},
      },
      permission: { list: async () => [], reply: async () => {} },
    })

    await adapter.generate({
      prompt: "review",
      model: { providerID: "opencode", id: "deepseek-v4.1-flash-free" },
      parentSessionID: "ses_parent",
      signal: new AbortController().signal,
    })

    expect(calls[0]?.input.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: expect.stringContaining(".read-disabled-"), effect: "allow" },
    ])
  })

  test("prewarms the reviewer location without invoking a model", async () => {
    const calls: string[] = []
    const client = new OpenCodeClientAdapter({
      app: {
        agents: async () => calls.push("agents"),
        skills: async () => calls.push("skills"),
      },
    })

    await client.prewarm()

    expect(calls).toEqual(["agents", "skills"])
  })

  test("does not delete reviewer sessions owned by another OpenCode process", async () => {
    const deleted: unknown[] = []
    const client = new OpenCodeClientAdapter({
      app: {
        agents: async () => undefined,
        skills: async () => undefined,
      },
      v2: {
        session: {
          list: async () => ({
            data: {
              data: [
                { id: "ses_review", title: "Auto Permissions review" },
                { id: "ses_user", title: "User session" },
              ],
            },
          }),
          delete: async (input: unknown) => deleted.push(input),
        },
      },
    })

    await client.prewarm()

    expect(deleted).toEqual([])
  })

  test("uses an isolated deny-all reviewer session and deletes it", async () => {
    const calls: Array<{ method: string; input: any }> = []
    const client = new OpenCodeClientAdapter({
      session: {
        async create(input: unknown) {
          calls.push({ method: "create", input })
          return { data: { id: "ses_review" } }
        },
        async prompt(input: unknown) {
          calls.push({ method: "prompt", input })
          return {
            data: {
              info: {
                role: "assistant",
                structured: { decision: "deny", reasonCode: "x", reason: "Review." },
              },
              parts: [],
            },
          }
        },
        async delete(input: unknown) {
          calls.push({ method: "delete", input })
          return { data: true }
        },
      },
    })

    const text = await client.generate({
      prompt: "review",
      model: { providerID: "example", id: "luna-5.6" },
      parentSessionID: "ses_parent",
      signal: new AbortController().signal,
    })

    expect(text).toEqual({ decision: "deny", reasonCode: "x", reason: "Review." })
    expect(calls.map((call) => call.method)).toEqual(["create", "prompt", "delete"])
    expect(calls[0]?.input).toMatchObject({
      agent: "auto-permissions-reviewer",
      model: { providerID: "example", id: "luna-5.6" },
      permission: [
        { permission: "*", pattern: "*", action: "deny" },
        { permission: "StructuredOutput", pattern: "*", action: "allow" },
      ],
      directory: expect.stringContaining("opencode-auto-permissions"),
    })
    expect(calls[0]?.input).not.toHaveProperty("parentID")
    expect(calls[1]?.input).toMatchObject({
      agent: "auto-permissions-reviewer",
      format: {
        type: "json_schema",
        retryCount: 1,
      },
    })
  })

  test("prefers the V2 subclient for structured reviewer sessions when available", async () => {
    const calls: string[] = []
    const client = new OpenCodeClientAdapter({
      session: {
        create: async () => {
          calls.push("legacy")
          return { data: { id: "ses_legacy" } }
        },
        prompt: async () => ({ data: {} }),
      },
      v2: {
        session: {
          create: async () => {
            calls.push("v2-create")
            return { data: { id: "ses_review" } }
          },
          prompt: async () => {
            calls.push("v2-prompt")
            return { data: { info: { structured: { decision: "deny", reasonCode: "x", reason: "Review." } } } }
          },
          delete: async () => calls.push("v2-delete"),
        },
      },
    })

    await client.generate({
      prompt: "review",
      model: { providerID: "example", id: "luna-5.6" },
      parentSessionID: "ses_parent",
      signal: new AbortController().signal,
    })

    expect(calls).toEqual(["v2-create", "v2-prompt", "v2-delete"])
  })

  test("deletes the reviewer session when generation fails", async () => {
    let deleted = false
    const client = new OpenCodeClientAdapter({
      session: {
        create: async () => ({ data: { id: "ses_review" } }),
        prompt: async () => {
          throw new Error("provider failed")
        },
        delete: async () => {
          deleted = true
        },
      },
    })

    await expect(
      client.generate({
        prompt: "review",
        model: { providerID: "example", id: "luna-5.6" },
        parentSessionID: "ses_parent",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("provider failed")
    expect(deleted).toBeTrue()
  })

  test("falls back to strict JSON text when structured output is unavailable", async () => {
    const prompts: any[] = []
    const client = new OpenCodeClientAdapter({
      session: {
        create: async () => ({ data: { id: "ses_review" } }),
        prompt: async (input: any) => {
          prompts.push(input)
          if (prompts.length === 1) {
            return {
              data: {
                info: {
                  error: { name: "StructuredOutputError", data: { message: "No structured output", retries: 1 } },
                },
                parts: [],
              },
            }
          }
          return {
            data: {
              info: { role: "assistant" },
              parts: [{
                type: "text",
                text: '{"decision":"allow","reasonCode":"authorized","reason":"Requested by the user."}',
              }],
            },
          }
        },
        delete: async () => ({ data: true }),
      },
    })

    await expect(client.generate({
      prompt: "review",
      model: { providerID: "example", id: "luna-5.6" },
      parentSessionID: "ses_parent",
      signal: new AbortController().signal,
    })).resolves.toEqual({
      decision: "allow",
      reasonCode: "authorized",
      reason: "Requested by the user.",
    })
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toMatchObject({ format: { type: "text" } })
    expect(prompts[1].parts[0].text).toContain('exactly these three keys')
    expect(prompts[1].parts[0].text).toStartWith("Structured output was unavailable.")
    expect(prompts[1].parts[0].text).not.toContain("review")
    expect(prompts[1].parts[0].text).toContain('"decision": one of "allow", "allow_session", or "deny"')
  })

  test("falls back to strict JSON text when a thinking model rejects forced tool_choice", async () => {
    const prompts: any[] = []
    const client = new OpenCodeClientAdapter({
      session: {
        create: async () => ({ data: { id: "ses_review" } }),
        prompt: async (input: any) => {
          prompts.push(input)
          if (prompts.length === 1) {
            return {
              data: {
                info: {
                  error: {
                    name: "APIError",
                    data: {
                      message: "Thinking mode does not support this tool_choice (request_id: 9e9c1a4e-bf44-4e74-b8fa-006ec7fda734)",
                      statusCode: 400,
                      isRetryable: false,
                    },
                  },
                },
                parts: [],
              },
            }
          }
          return {
            data: {
              info: { role: "assistant" },
              parts: [{
                type: "text",
                text: '{"decision":"allow","reasonCode":"authorized","reason":"Requested by the user."}',
              }],
            },
          }
        },
        delete: async () => ({ data: true }),
      },
    })

    await expect(client.generate({
      prompt: "review",
      model: { providerID: "deepseek", id: "deepseek-flash" },
      parentSessionID: "ses_parent",
      signal: new AbortController().signal,
    })).resolves.toEqual({
      decision: "allow",
      reasonCode: "authorized",
      reason: "Requested by the user.",
    })
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toMatchObject({ format: { type: "text" } })
  })

  test.each(["structured", "text fallback"])("reports the reviewer turn's token usage from %s output", async (path) => {
    const tokens = { total: 1_250, input: 200, output: 40, reasoning: 10, cache: { read: 1_000, write: 0 } }
    const decision = { decision: "allow", reasonCode: "authorized", reason: "Requested by the user." }
    let prompts = 0
    const client = new OpenCodeClientAdapter({
      session: {
        create: async () => ({ data: { id: "ses_review" } }),
        prompt: async () => {
          prompts++
          if (path === "structured") return { data: { info: { role: "assistant", structured: decision, tokens }, parts: [] } }
          if (prompts === 1) {
            return { data: { info: { error: { name: "StructuredOutputError", data: { message: "No structured output" } } }, parts: [] } }
          }
          return { data: { info: { role: "assistant", tokens }, parts: [{ type: "text", text: JSON.stringify(decision) }] } }
        },
        delete: async () => ({ data: true }),
      },
    })
    const reported: unknown[] = []

    await expect(client.generate({
      prompt: "review",
      model: { providerID: "deepseek", id: "deepseek-flash" },
      parentSessionID: "ses_parent",
      signal: new AbortController().signal,
      onTokens: (usage) => reported.push(usage),
    })).resolves.toEqual(decision)
    expect(reported).toEqual([{ input: 200, output: 40, reasoning: 10, cache: { read: 1_000, write: 0 } }])
  })

  test("sums every reviewer turn's usage, the failed structured turn included", async () => {
    const decision = { decision: "allow", reasonCode: "authorized", reason: "Requested by the user." }
    let prompts = 0
    let usageBeforeDelete = false
    const usages: any[] = []
    const client = new OpenCodeClientAdapter({
      session: {
        create: async () => ({ data: { id: "ses_review" } }),
        prompt: async () => {
          prompts++
          if (prompts === 1) {
            return {
              data: {
                info: {
                  role: "assistant",
                  cost: 0.0001,
                  tokens: { input: 700, output: 0, reasoning: 0, cache: { read: 1_000, write: 0 } },
                  error: { name: "StructuredOutputError", data: { message: "No structured output" } },
                },
                parts: [],
              },
            }
          }
          return {
            data: {
              info: { role: "assistant", cost: 0.0002, tokens: { input: 50, output: 60, reasoning: 30, cache: { read: 1_700, write: 0 } } },
              parts: [{ type: "text", text: JSON.stringify(decision) }],
            },
          }
        },
        delete: async () => {
          usageBeforeDelete = usages.length === 1
          return { data: true }
        },
      },
    })

    await expect(client.generate({
      prompt: "review",
      model: { providerID: "deepseek", id: "deepseek-flash" },
      parentSessionID: "ses_parent",
      signal: new AbortController().signal,
      onUsage: (usage) => usages.push(usage),
    })).resolves.toEqual(decision)

    expect(usageBeforeDelete).toBeTrue()
    expect(usages).toHaveLength(1)
    expect(usages[0]).toMatchObject({
      turns: 2,
      tokens: { input: 750, output: 60, reasoning: 30, cache: { read: 2_700, write: 0 } },
    })
    expect(usages[0].cost).toBeCloseTo(0.0003, 10)
  })

  test("reports usage when the reviewer's output is invalid and omits cost nobody reported", async () => {
    const usages: unknown[] = []
    const client = new OpenCodeClientAdapter({
      session: {
        create: async () => ({ data: { id: "ses_review" } }),
        prompt: async () => ({
          data: {
            info: { role: "assistant", tokens: { input: 10, output: 5, cache: { read: 0, write: 0 } } },
            parts: [{ type: "text", text: "not json" }],
          },
        }),
        delete: async () => ({ data: true }),
      },
    })

    await expect(client.generate({
      prompt: "review",
      model: { providerID: "deepseek", id: "deepseek-flash" },
      parentSessionID: "ses_parent",
      signal: new AbortController().signal,
      onUsage: (usage) => usages.push(usage),
    })).rejects.toThrow()
    expect(usages).toEqual([{ turns: 1, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } }])
  })

  test.each([false, true])("offers ask in the output format only when asked (ask: %p)", async (ask) => {
    const bodies: any[] = []
    const client = new OpenCodeClientAdapter({
      session: {
        create: async () => ({ data: { id: "ses_review" } }),
        prompt: async (input: any) => {
          bodies.push(input.body ?? input)
          if (bodies.length === 1) {
            return { data: { info: { error: { name: "StructuredOutputError", data: { message: "No structured output" } } }, parts: [] } }
          }
          return { data: { info: { role: "assistant" }, parts: [{ type: "text", text: '{"decision":"ask","reasonCode":"x","reason":"Ask."}' }] } }
        },
        delete: async () => ({ data: true }),
      },
    })

    await client.generate({
      prompt: "review",
      model: { providerID: "deepseek", id: "deepseek-flash" },
      parentSessionID: "ses_parent",
      signal: new AbortController().signal,
      ...(ask ? { ask } : {}),
    })

    expect(bodies[0].format.schema.properties.decision.enum.includes("ask")).toBe(ask)
    expect(bodies[1].parts[0].text.includes('"ask"')).toBe(ask)
  })

  test("reports no token usage when the provider omits it", async () => {
    const client = new OpenCodeClientAdapter({
      session: {
        create: async () => ({ data: { id: "ses_review" } }),
        prompt: async () => ({
          data: {
            info: { role: "assistant", structured: { decision: "allow", reasonCode: "ok", reason: "Fine." }, tokens: { input: 1 } },
            parts: [],
          },
        }),
        delete: async () => ({ data: true }),
      },
    })
    const reported: unknown[] = []

    await client.generate({
      prompt: "review",
      model: { providerID: "deepseek", id: "deepseek-flash" },
      parentSessionID: "ses_parent",
      signal: new AbortController().signal,
      onTokens: (usage) => reported.push(usage),
    })
    expect(reported).toEqual([])
  })

  test("creates the stable reviewer session with a permission ruleset that allows structured output", async () => {
    const creates: any[] = []
    const client = new OpenCodeClientAdapter({
      postSessionIdPermissionsPermissionId: async () => {},
      session: {
        create: async (input: unknown) => {
          creates.push(input)
          return { data: { id: "ses_review" } }
        },
        prompt: async () => ({
          data: {
            info: { structured: { decision: "deny", reasonCode: "x", reason: "Review." } },
            parts: [],
          },
        }),
        delete: async () => ({ data: true }),
      },
    })

    await client.generate({
      prompt: "review",
      model: { providerID: "example", id: "luna-5.6" },
      parentSessionID: "ses_parent",
      signal: new AbortController().signal,
    })

    expect(creates[0]).toMatchObject({
      query: { directory: expect.stringContaining("opencode-auto-permissions") },
      body: {
        title: "Auto Permissions review",
        permission: [
          { permission: "*", pattern: "*", action: "deny" },
          { permission: "StructuredOutput", pattern: "*", action: "allow" },
        ],
      },
    })
  })

  test("keeps the read tool available for OpenCode free-tier stable reviewer sessions", async () => {
    const creates: any[] = []
    const client = new OpenCodeClientAdapter({
      postSessionIdPermissionsPermissionId: async () => {},
      session: {
        create: async (input: unknown) => {
          creates.push(input)
          return { data: { id: "ses_review" } }
        },
        prompt: async () => ({
          data: {
            info: { structured: { decision: "deny", reasonCode: "x", reason: "Review." } },
            parts: [],
          },
        }),
        delete: async () => ({ data: true }),
      },
    })

    await client.generate({
      prompt: "review",
      model: { providerID: "opencode", id: "deepseek-v4.1-flash-free" },
      parentSessionID: "ses_parent",
      signal: new AbortController().signal,
    })

    expect(creates[0]?.body?.permission).toEqual([
      { permission: "*", pattern: "*", action: "deny" },
      { permission: "StructuredOutput", pattern: "*", action: "allow" },
      { permission: "read", pattern: expect.stringContaining(".read-disabled-"), action: "allow" },
    ])
  })

  test("uses the generated stable abort envelope when review is cancelled", async () => {
    const calls: unknown[] = []
    const controller = new AbortController()
    const client = new OpenCodeClientAdapter({
      postSessionIdPermissionsPermissionId: async () => {},
      session: {
        create: async () => ({ data: { id: "ses_review" } }),
        prompt: async () => {
          controller.abort("permission resolved")
          throw new DOMException("permission resolved", "AbortError")
        },
        abort: async (input: unknown) => calls.push(input),
        delete: async () => ({ data: true }),
      },
    })

    await expect(
      client.generate({
        prompt: "review",
        model: { providerID: "cloudflare-workers-ai", id: "@cf/deepseek-ai/deepseek-v4-flash-0731" },
        parentSessionID: "ses_parent",
        signal: controller.signal,
      }),
    ).rejects.toThrow("permission resolved")
    await Promise.resolve()

    expect(calls).toEqual([
      {
        path: { id: "ses_review" },
        query: { directory: expect.stringContaining("opencode-auto-permissions") },
      },
    ])
  })

  test("treats a permission 404 as a lost race", async () => {
    const permission = {
      marker: "bound",
      async reply(this: { marker: string }) {
        expect(this.marker).toBe("bound")
        throw { status: 404 }
      },
    }
    const client = new OpenCodeClientAdapter({
      v2: {
        session: {
          permission,
        },
      },
    })

    await expect(
      client.reply({ sessionID: "ses_1", requestID: "per_1", reply: "once", protocol: "v2" }),
    ).resolves.toBe("not_found")
  })

  test("prefers the V2 session-scoped permission endpoint", async () => {
    const calls: string[] = []
    const client = new OpenCodeClientAdapter({
      permission: {
        reply: async () => calls.push("legacy"),
      },
      v2: {
        session: {
          permission: {
            reply: async () => calls.push("v2"),
          },
        },
      },
    })

    await client.reply({ sessionID: "ses_1", requestID: "per_1", reply: "once", protocol: "v2" })

    expect(calls).toEqual(["v2"])
  })

  test("sends session approval through the V2 endpoint", async () => {
    const replies: unknown[] = []
    const client = new OpenCodeClientAdapter({
      v2: {
        session: {
          permission: {
            reply: async (input: unknown) => replies.push(input),
          },
        },
      },
    })

    await client.reply({ sessionID: "ses_1", requestID: "per_1", reply: "always", protocol: "v2" })

    expect(replies).toEqual([{ sessionID: "ses_1", requestID: "per_1", reply: "always", protocol: "v2" }])
  })

  test("uses the direct V2 TUI session permission endpoint", async () => {
    const calls: string[] = []
    const client = new OpenCodeClientAdapter({
      session: {
        permission: {
          reply: async () => calls.push("v2-tui"),
        },
      },
    })

    await client.reply({ sessionID: "ses_1", requestID: "per_1", reply: "once", protocol: "v2" })

    expect(calls).toEqual(["v2-tui"])
  })

  test("falls back for transitional V2 requests in the legacy permission queue", async () => {
    const calls: string[] = []
    const client = new OpenCodeClientAdapter({
      permission: {
        reply: async () => calls.push("legacy"),
      },
      v2: {
        session: {
          permission: {
            reply: async () => ({ error: { _tag: "PermissionNotFoundError" } }),
          },
        },
      },
    })

    await client.reply({ sessionID: "ses_1", requestID: "per_1", reply: "once", protocol: "v2" })

    expect(calls).toEqual(["legacy"])
  })

  test("uses the stable permission endpoint for stable events", async () => {
    const calls: string[] = []
    const client = new OpenCodeClientAdapter({
      permission: {
        reply: async () => calls.push("stable"),
      },
      v2: {
        session: {
          permission: {
            reply: async () => calls.push("v2"),
          },
        },
      },
    })

    await client.reply({ sessionID: "ses_1", requestID: "per_1", reply: "once", protocol: "stable" })

    expect(calls).toEqual(["stable"])
  })

  test("sends a stable rejection's reason through the permission reply route", async () => {
    const posts: any[] = []
    const legacy: unknown[] = []
    const client = new OpenCodeClientAdapter({
      _client: { post: async (input: unknown) => (posts.push(input), { data: true }) },
      postSessionIdPermissionsPermissionId: async (input: unknown) => legacy.push(input),
    })

    await expect(client.reply({
      sessionID: "ses_1", requestID: "per_1", reply: "reject", message: "Blocked: use a branch.", protocol: "stable",
    })).resolves.toBe("replied_with_reason")

    expect(posts).toEqual([{
      url: "/permission/{requestID}/reply",
      path: { requestID: "per_1" },
      body: { reply: "reject", message: "Blocked: use a branch." },
      headers: { "Content-Type": "application/json" },
    }])
    expect(legacy).toEqual([])
  })

  test("falls back to the session-scoped route when the reply route is missing", async () => {
    const legacy: unknown[] = []
    const client = new OpenCodeClientAdapter({
      _client: { post: async () => ({ error: { name: "NotFoundError" }, response: { status: 404 } }) },
      postSessionIdPermissionsPermissionId: async (input: unknown) => (legacy.push(input), { data: true }),
    })

    await expect(client.reply({
      sessionID: "ses_1", requestID: "per_1", reply: "reject", message: "Blocked.", protocol: "stable",
    })).resolves.toBe("replied")
    expect(legacy).toEqual([{ path: { id: "ses_1", permissionID: "per_1" }, body: { response: "reject" } }])
  })

  test("keeps approvals on the session-scoped route", async () => {
    const posts: unknown[] = []
    const legacy: unknown[] = []
    const client = new OpenCodeClientAdapter({
      _client: { post: async (input: unknown) => posts.push(input) },
      postSessionIdPermissionsPermissionId: async (input: unknown) => legacy.push(input),
    })

    await client.reply({ sessionID: "ses_1", requestID: "per_1", reply: "once", protocol: "stable" })
    expect(posts).toEqual([])
    expect(legacy).toHaveLength(1)
  })

  test("sends session approval through the generated stable endpoint", async () => {
    const replies: unknown[] = []
    const client = new OpenCodeClientAdapter({
      postSessionIdPermissionsPermissionId: async (input: unknown) => replies.push(input),
    })

    await client.reply({ sessionID: "ses_1", requestID: "per_1", reply: "always", protocol: "stable" })

    expect(replies).toEqual([{ path: { id: "ses_1", permissionID: "per_1" }, body: { response: "always" } }])
  })

  test("uses the generated stable permission endpoint", async () => {
    const calls: unknown[] = []
    const client = new OpenCodeClientAdapter({
      postSessionIdPermissionsPermissionId: async (input: unknown) => calls.push(input),
    })

    await client.reply({ sessionID: "ses_1", requestID: "per_1", reply: "once", protocol: "stable" })

    expect(calls).toEqual([{ path: { id: "ses_1", permissionID: "per_1" }, body: { response: "once" } }])
  })

  test("uses current V2 session.generate and permission.reply even without permission.request.list", async () => {
    const calls: Array<{ method: string; input: any }> = []
    const adapter = new OpenCodeClientAdapter({
      agent: { list: async () => [] },
      skill: { list: async () => [] },
      session: {
        create: async (input: any) => {
          calls.push({ method: "create", input })
          return { id: "ses_review" }
        },
        generate: async (input: any) => {
          calls.push({ method: "generate", input })
          return { text: '{"decision":"allow","reasonCode":"safe","reason":"Safe operation."}' }
        },
        remove: async (input: any) => calls.push({ method: "remove", input }),
        interrupt: async () => {},
      },
      permission: {
        list: async () => [],
        reply: async (input: any) => calls.push({ method: "reply", input }),
      },
    })

    await expect(adapter.generate({
      prompt: "review",
      model: { providerID: "example", id: "luna-5.6" },
      parentSessionID: "ses_parent",
      signal: new AbortController().signal,
    })).resolves.toEqual({ decision: "allow", reasonCode: "safe", reason: "Safe operation." })
    await expect(adapter.reply({
      sessionID: "ses_parent",
      requestID: "per_1",
      reply: "once",
      protocol: "v2",
    })).resolves.toBe("replied")

    expect(calls.map((call) => call.method)).toEqual(["create", "generate", "remove", "reply"])
    expect(calls[3]?.input).toEqual({ sessionID: "ses_parent", requestID: "per_1", decision: "once" })
  })
})

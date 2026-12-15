/** Shared by the reviewPath and trustedPaths tests. */
// A distribution's internal "post" evaluate hook: it runs after every configured plugin's hook and
// turns each allow into ask, except for a few read-only tools.
const FLOOR_EXEMPT = new Set(["glob", "grep", "question", "read", "skill", "todowrite"])
function floorHook(event: { action: string; effect: string }) {
  if (event.effect === "allow" && !FLOOR_EXEMPT.has(event.action)) event.effect = "ask"
}

export const ALLOW = '{"decision":"allow","reasonCode":"requested","reason":"The user asked for this."}'
export const ALLOW_SESSION = '{"decision":"allow_session","reasonCode":"requested","reason":"The user asked for this."}'
export const DENY = '{"decision":"deny","reasonCode":"not_requested","reason":"Nobody asked for this."}'

/**
 * A 2.x server in miniature: assert() runs the registered evaluate hooks in order, then the floor;
 * a resulting ask is published as permission.asked and stays pending until a reply.
 */
export function floorServer(
  options: Record<string, unknown>,
  generate: () => Promise<string> | string = () => ALLOW,
  setup: { floor?: boolean; location?: Record<string, unknown> } = {},
) {
  const location = setup.location ?? { directory: "/repo-a" }
  const hooks: Array<(event: any) => Promise<void> | void> = []
  const pending: any[] = []
  const replies: Array<Record<string, unknown>> = []
  const queue: unknown[] = []
  let wake: (() => void) | undefined
  let subscribed = false
  let generated = 0
  let nextID = 0
  const push = (event: unknown) => {
    queue.push(event)
    wake?.()
    wake = undefined
  }
  const context: any = {
    options,
    location,
    agent: { transform: async (fn: (draft: any) => void) => fn({ update: () => {} }), list: async () => [] },
    skill: { list: async () => [] },
    event: {
      subscribe(input?: { signal?: AbortSignal }) {
        subscribed = true
        const signal = input?.signal
        return {
          [Symbol.asyncIterator]: () => ({
            async next() {
              while (queue.length === 0) {
                if (signal?.aborted) return { done: true, value: undefined }
                await new Promise<void>((resolve) => {
                  wake = resolve
                  signal?.addEventListener("abort", () => resolve(), { once: true })
                })
              }
              return { done: false, value: queue.shift() }
            },
          }),
        }
      },
    },
    permission: {
      hook: async (name: string, fn: (event: any) => Promise<void> | void) => {
        if (name === "evaluate") hooks.push(fn)
        return { dispose: async () => {} }
      },
      list: async ({ sessionID }: { sessionID: string }) => pending.filter((item) => item.sessionID === sessionID),
      reply: async (input: Record<string, unknown>) => {
        replies.push(input)
        const index = pending.findIndex((item) => item.id === input.requestID)
        if (index >= 0) pending.splice(index, 1)
      },
    },
    session: {
      get: async () => ({ id: "ses_root", location }),
      context: async () => [{ id: "msg_1", type: "user", text: "Print hello." }],
      create: async () => ({ id: "ses_review" }),
      generate: async () => {
        generated++
        return { text: await generate() }
      },
      remove: async () => {},
      interrupt: async () => {},
      prompt: async () => {},
    },
  }
  async function assert(input: {
    action: string
    resources: string[]
    effect: "allow" | "ask"
    metadata?: Record<string, unknown>
    save?: string[]
  }) {
    const source = { type: "tool" as const, messageID: "msg_2", id: `call_${++nextID}` }
    const event: any = { sessionID: "ses_root", agent: "build", action: input.action, resources: input.resources, metadata: input.metadata, source, effect: input.effect }
    for (const hook of setup.floor === false ? hooks : [...hooks, floorHook]) await hook(event)
    if (event.effect !== "ask") return { effect: event.effect as string, id: undefined }
    const request = {
      id: `per_${nextID}`,
      sessionID: "ses_root",
      action: input.action,
      resources: input.resources,
      save: input.save ?? [],
      ...(input.metadata ? { metadata: input.metadata } : {}),
      source,
    }
    pending.push(request)
    push({ type: "permission.asked", location, data: request })
    return { effect: "ask", id: request.id }
  }
  return { context, assert, replies, pending, subscribed: () => subscribed, generated: () => generated }
}

export async function settle(ms = 200) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}


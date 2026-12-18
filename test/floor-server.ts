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
  generate: (input: { prompt: string }) => Promise<string> | string = () => ALLOW,
  setup: { floor?: boolean; location?: Record<string, unknown>; messages?: () => unknown[] } = {},
) {
  const location = setup.location ?? { directory: "/repo-a" }
  const hooks: Array<(event: any) => Promise<void> | void> = []
  const pending: any[] = []
  const replies: Array<Record<string, unknown>> = []
  const prompts: string[] = []
  // Each subscription gets its own queue of the event types it asked for, as on a real server.
  const subscribers: Array<{ types?: string[]; queue: unknown[]; wake?: (() => void) | undefined }> = []
  let subscribed = false
  let generated = 0
  let interrupted = 0
  let nextID = 0
  const push = (event: unknown) => {
    const type = (event as { type?: string }).type ?? ""
    for (const subscriber of subscribers) {
      if (subscriber.types && !subscriber.types.includes(type)) continue
      subscriber.queue.push(event)
      subscriber.wake?.()
      subscriber.wake = undefined
    }
  }
  const context: any = {
    options,
    location,
    agent: { transform: async (fn: (draft: any) => void) => fn({ update: () => {} }), list: async () => [] },
    skill: { list: async () => [] },
    event: {
      subscribe(input?: { types?: string[]; signal?: AbortSignal }) {
        // The reply path's subscription; batchEdits subscribes to session events only.
        if (!input?.types || input.types.includes("permission.asked")) subscribed = true
        const subscriber: { types?: string[]; queue: unknown[]; wake?: (() => void) | undefined } = {
          ...(input?.types ? { types: input.types } : {}),
          queue: [],
        }
        subscribers.push(subscriber)
        const signal = input?.signal
        return {
          [Symbol.asyncIterator]: () => ({
            async next() {
              while (subscriber.queue.length === 0) {
                if (signal?.aborted) return { done: true, value: undefined }
                await new Promise<void>((resolve) => {
                  subscriber.wake = resolve
                  signal?.addEventListener("abort", () => resolve(), { once: true })
                })
              }
              return { done: false, value: subscriber.queue.shift() }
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
      context: async () => setup.messages?.() ?? [{ id: "msg_1", type: "user", text: "Print hello." }],
      create: async () => ({ id: "ses_review" }),
      generate: async (input: { prompt: string }) => {
        generated++
        prompts.push(input.prompt)
        return { text: await generate(input) }
      },
      remove: async () => {},
      interrupt: async () => {
        interrupted++
      },
      prompt: async () => {},
    },
  }
  async function assert(input: {
    action: string
    resources: string[]
    effect: "allow" | "ask"
    metadata?: Record<string, unknown>
    save?: string[]
    // The calling tool: messageID and call id. null sends an ask with no source.
    source?: { messageID: string; id: string } | null
  }) {
    ++nextID
    const source = input.source === null
      ? undefined
      : { type: "tool" as const, messageID: input.source?.messageID ?? "msg_2", id: input.source?.id ?? `call_${nextID}` }
    const event: any = { sessionID: "ses_root", agent: "build", action: input.action, resources: input.resources, metadata: input.metadata, ...(source ? { source } : {}), effect: input.effect }
    for (const hook of setup.floor === false ? hooks : [...hooks, floorHook]) await hook(event)
    if (event.effect !== "ask") return { effect: event.effect as string, id: undefined }
    const request = {
      id: `per_${nextID}`,
      sessionID: "ses_root",
      action: input.action,
      resources: input.resources,
      save: input.save ?? [],
      ...(input.metadata ? { metadata: input.metadata } : {}),
      ...(source ? { source } : {}),
    }
    pending.push(request)
    push({ type: "permission.asked", location, data: request })
    return { effect: "ask", id: request.id }
  }
  return { context, assert, replies, pending, prompts, emit: push, subscribed: () => subscribed, generated: () => generated, interrupted: () => interrupted }
}

export async function settle(ms = 200) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}


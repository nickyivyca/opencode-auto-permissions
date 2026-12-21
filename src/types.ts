// Structural equivalent of the OpenCode ModelRef used by both the stable and
// V2 clients. Declared locally because the stable and beta SDK packages type
// the same field set under different module paths.
export interface ReviewModel {
  providerID: string
  id: string
  variant?: string
}

export type PermissionProtocol = "stable" | "v2"

export type DenialKind = "denied" | "review_failed"

export interface PermissionRequest {
  id: string
  sessionID: string
  action: string
  resources: string[]
  always: string[]
  source?: { type: "tool"; messageID: string; callID: string }
  // Review conditions a plugin attached to its own permission request
  // (metadata.review). Set by plugin code from its configuration, never by the agent.
  toolConditions?: string
  // metadata.required: a managed-policy ask. Only a human answers it.
  required?: boolean
  protocol: PermissionProtocol
}

export type Decision =
  | { kind: "allow"; reasonCode: string; reason: string }
  | { kind: "allow_session"; reasonCode: string; reason: string }
  | { kind: "deny"; reasonCode: string; reason: string }
  // Only with the ask option: leave the request to OpenCode's own prompt.
  | { kind: "ask"; reasonCode: string; reason: string }

// Where a user-role message came from. Root-session messages are typed by the
// human; a subagent session's user messages are task prompts the coding agent
// wrote when it delegated work, so they are the agent's words, not the human's.
export type MessageSource = "human" | "subagent_prompt"

export interface ReviewMessage {
  source: MessageSource
  text: string
}

export interface ReviewInput {
  request: {
    action: string
    resources: string[]
    sessionPatterns: string[]
    toolInput?: unknown
  }
  // See PermissionRequest.toolConditions. Rendered as its own prompt section.
  toolConditions?: string
  // readFiles: files the command names (or an edit's target), offered by path and size.
  files?: Array<{ path: string; bytes: number; withheld?: "may_hold_secrets" }>
  context: {
    rootSessionID: string
    directory?: string
    userMessages: ReviewMessage[]
    model?: ReviewModel
    // Rendered instruction files, already capped. Absent when the option is off
    // or no file was found.
    instructions?: string
  }
}

export interface SessionData {
  root(sessionID: string): string | Promise<string>
  get(sessionID: string): { id: string; parentID?: string } | undefined
  message: {
    list(sessionID: string): unknown[]
    get(sessionID: string, messageID: string): unknown
    sync(sessionID: string): Promise<void>
  }
  permission: {
    list(sessionID: string): PermissionRequest[] | undefined
    sync(sessionID: string): Promise<void>
  }
}

export interface RuntimeContext {
  options: Readonly<Record<string, unknown>>
  client: unknown
  data: {
    on(type: string, handler: (event: unknown) => void): () => void
    session: SessionData
    location?: {
      default(): { directory?: string; workspaceID?: string }
    }
  }
  location?: { directory?: string; workspaceID?: string; worktree?: string; project?: { id?: string; directory?: string } }
  // Which OpenCode instruction-file discovery the reviewer mirrors. Unset = 1.x.
  instructionLayout?: "v1" | "v2"
  showToast?(input: {
    title?: string
    message: string
    variant?: "info" | "success" | "warning" | "error"
    duration?: number
  }): void
  resumeAfterDenial?(sessionID: string, reason: string, kind?: DenialKind): void
}

// Token usage of the reviewer turn that produced a decision, as reported by
// the provider. Cache counts show whether the stable prompt prefix was reused.
export interface ReviewTokens {
  input: number
  output: number
  reasoning?: number
  cache: { read: number; write: number }
}

// Everything one reviewer session consumed, summed over the turns that
// returned, failed structured-output turns included. A turn cut off by a
// timeout or cancellation returns nothing and is missing. Cost is OpenCode's
// own figure and is absent when no turn reported one.
export interface ReviewUsage {
  turns: number
  tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
  cost?: number
}

export interface ReviewerClient {
  prewarm?(): Promise<void>
  generate(input: {
    prompt: string
    model: ReviewModel
    parentSessionID: string
    location?: { directory?: string; workspaceID?: string }
    signal: AbortSignal
    onTokens?(tokens: ReviewTokens): void
    // Called once, before the reviewer session is deleted, when any turn returned.
    onUsage?(usage: ReviewUsage): void
    // Offer the ask verdict in the output format.
    ask?: boolean
    // batchEdits: ask for a list of verdicts, one per callID.
    batch?: boolean
    // readFiles: offer the read answer in the output format.
    read?: boolean
  }): Promise<unknown>
  reply(input: {
    sessionID: string
    requestID: string
    reply: "once" | "always" | "reject"
    message?: string
    protocol: PermissionProtocol
  // "replied_with_reason" means the rejection carried the message to the agent.
  }): Promise<"replied" | "replied_with_reason" | "not_found">
}

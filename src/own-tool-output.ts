import { homedir } from "node:os"
import { join, posix, win32 } from "node:path"
import { REVIEWER_AGENT_ID } from "./agent.ts"
import type { Config } from "./config.ts"
import type { Decision, RuntimeContext } from "./types.ts"

/**
 * ownToolOutput: OpenCode 2.x saves a tool result too long to show to `<data dir>/tool-output/tool_<id>` and
 * puts the path in the result's metadata (`outputPath`). The agent then reads that file, which asks
 * `external_directory` (and `read`, where the rules ask for paths outside the project). Such a request is
 * settled without a model call when the file is a saved output of this session or of a session above it.
 */

/** The name OpenCode gives a saved output: "tool_", 12 hex digits of time and counter, 14 random base-62 characters. */
export const TOOL_OUTPUT_NAME = /^tool_[0-9a-f]{12}[0-9A-Za-z]{14}$/

/** The tools whose call names one file in its `path` input. */
const FILE_TOOLS = new Set(["read", "grep"])
const ACTIONS = new Set(["external_directory", "read"])

/** OpenCode's own folder: `$XDG_DATA_HOME/opencode/tool-output`, else `~/.local/share/opencode/tool-output`. */
export function defaultToolOutputDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home = homedir(),
): string {
  const data = env.XDG_DATA_HOME?.trim() || join(home, ".local", "share")
  return join(data, "opencode", "tool-output")
}

/** What the settlement needs from the server: the request's tool call, and the session family's saved outputs. */
export interface ToolOutputLookup {
  call(sessionID: string, messageID: string, callID: string): Promise<{ name: string; input: unknown } | undefined>
  savedOutputs(sessionID: string): Promise<string[]>
}

export interface OwnToolOutputEvent {
  readonly sessionID: string
  readonly agent?: string
  readonly action: string
  readonly resources: ReadonlyArray<string>
  readonly metadata?: Record<string, unknown>
  readonly source?: { type: "tool"; messageID: string; id: string }
  readonly effect: "allow" | "ask" | "deny"
}

export type OwnToolOutputConfig = Pick<Config, "ownToolOutput" | "toolOutputDir" | "mode" | "shadow">

/**
 * The decision for a request that reads one of the session family's own saved outputs; undefined means a
 * normal review. Never in escalate-only or shadow mode, never for a `required` request or the reviewer agent,
 * never for an edit, a folder, a glob, or a file that no completed tool result of this session or a session
 * above it names in its metadata.
 */
export async function ownToolOutputSettlement(
  event: OwnToolOutputEvent,
  config: OwnToolOutputConfig,
  lookup: ToolOutputLookup | undefined,
  cwd: string | undefined,
  platform: NodeJS.Platform = process.platform,
): Promise<Decision | undefined> {
  if (!config.ownToolOutput || !lookup || config.shadow || config.mode !== "may-allow") return undefined
  if (event.agent === REVIEWER_AGENT_ID || event.effect !== "ask" || event.metadata?.required === true) return undefined
  if (!ACTIONS.has(event.action) || event.resources.length === 0 || !event.source) return undefined
  const call = await lookup.call(event.sessionID, event.source.messageID, event.source.id)
  if (!call || !FILE_TOOLS.has(call.name) || !isRecord(call.input) || typeof call.input.path !== "string") return undefined
  const paths = platform === "win32" ? win32 : posix
  const target = targetPath(call.input.path, cwd, platform)
  if (!target) return undefined
  const folder = paths.resolve(config.toolOutputDir)
  if (!samePath(paths.dirname(target), folder, platform) || !TOOL_OUTPUT_NAME.test(paths.basename(target))) return undefined
  const resourcesMatch = event.resources.every((resource) =>
    event.action === "read"
      ? samePath(resource, target, platform)
      : /[\\/]\*$/.test(resource) && samePath(resource.slice(0, -2), folder, platform),
  )
  if (!resourcesMatch) return undefined
  const saved = await lookup.savedOutputs(event.sessionID)
  if (!saved.some((path) => paths.isAbsolute(path) && samePath(path, target, platform))) return undefined
  return {
    kind: "allow",
    reasonCode: "own_tool_output",
    reason: "The file is a saved tool output of this session or a session above it.",
  }
}

/**
 * The absolute path a tool's `path` input names, or undefined when it cannot be settled: a `..` part, or a
 * relative path with no session folder. `~/` is the home folder, as in OpenCode's tools.
 */
export function targetPath(raw: string, cwd: string | undefined, platform: NodeJS.Platform = process.platform): string | undefined {
  const paths = platform === "win32" ? win32 : posix
  if (!raw || raw.split(platform === "win32" ? /[\\/]/ : /\//).includes("..")) return undefined
  const home = homedir()
  const expanded = raw === "~" ? home : /^~[\\/]/.test(raw) && (platform === "win32" || raw[1] === "/") ? paths.join(home, raw.slice(2)) : raw
  if (paths.isAbsolute(expanded)) return paths.resolve(expanded)
  return cwd && paths.isAbsolute(cwd) ? paths.resolve(cwd, expanded) : undefined
}

/** The same path after resolving; Windows ignores case and the separator. */
export function samePath(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") return win32.resolve(left).toLowerCase() === win32.resolve(right).toLowerCase()
  return posix.resolve(left) === posix.resolve(right)
}

/**
 * The `outputPath` of every completed, truncated tool result in these messages. Only tool-result metadata
 * counts, never text such as "full output saved to ...", which any command can print.
 */
export function savedOutputPaths(messages: ReadonlyArray<unknown>): string[] {
  return messages.flatMap((message) => {
    if (!isRecord(message)) return []
    const parts = message.type === "assistant" && Array.isArray(message.content)
      ? message.content
      : isRecord(message.info) && message.info.role === "assistant" && Array.isArray(message.parts)
        ? message.parts
        : []
    return parts.flatMap((part: unknown) => {
      if (!isRecord(part) || part.type !== "tool" || !isRecord(part.state) || part.state.status !== "completed") return []
      const metadata = part.state.metadata
      return isRecord(metadata) && metadata.truncated === true && typeof metadata.outputPath === "string"
        ? [metadata.outputPath]
        : []
    })
  })
}

/** The tool call `callID` of one message: its tool name and input. */
export function findToolCall(message: unknown, callID: string): { name: string; input: unknown } | undefined {
  if (!isRecord(message)) return undefined
  const parts = message.type === "assistant" && Array.isArray(message.content)
    ? message.content
    : isRecord(message.info) && message.info.role === "assistant" && Array.isArray(message.parts)
      ? message.parts
      : []
  const part = parts.find(
    (item: unknown) => isRecord(item) && item.type === "tool" && (item.id === callID || item.callID === callID),
  )
  if (!isRecord(part) || !isRecord(part.state)) return undefined
  const name = typeof part.name === "string" ? part.name : typeof part.tool === "string" ? part.tool : undefined
  return name ? { name, input: part.state.input } : undefined
}

/**
 * ownToolOutput: the request's tool call, and the saved outputs named by the tool results of the
 * session and every session above it (fetched fresh, so a result that just finished counts).
 */
export function toolOutputLookup(runtime: Pick<RuntimeContext, "data">): ToolOutputLookup {
  const data = runtime.data
  return {
    async call(sessionID, messageID, callID) {
      await data.session.message.sync(sessionID)
      return findToolCall(data.session.message.get(sessionID, messageID), callID)
    },
    async savedOutputs(sessionID) {
      await data.session.root(sessionID)
      const chain: string[] = []
      for (let current: string | undefined = sessionID; current && !chain.includes(current) && chain.length < 32;) {
        chain.push(current)
        current = data.session.get(current)?.parentID
      }
      await Promise.all(chain.map((id) => data.session.message.sync(id)))
      return chain.flatMap((id) => savedOutputPaths(data.session.message.list(id)))
    },
  }
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

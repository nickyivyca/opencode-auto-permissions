import { homedir } from "node:os"
import { join, posix, win32 } from "node:path"
import { REVIEWER_AGENT_ID } from "./agent.ts"
import type { Config } from "./config.ts"
import type { Decision, RuntimeContext } from "./types.ts"

/**
 * ownToolOutput: OpenCode 2.x saves output too long to show, and the agent then reads the file, which asks
 * `external_directory` (and `read`, where the rules ask for paths outside the project). Two folders:
 * - `<data dir>/tool-output/tool_<id>`: a tool result cut by OpenCode, named in its metadata (`outputPath`).
 * - `<data dir>/shell/<project id>/sh_<id>.out`: a shell command's output, named in the shell tool's structured
 *   output (`fullOutputPath`) and, for a command moved to the background, by `shellID` in its metadata.
 * Such a request is settled without a model call when the file is a saved output of this session or of a
 * session above it. Anything unclear goes to review.
 */

/** The name OpenCode gives a saved output: "tool_", 12 hex digits of time and counter, 14 random base-62 characters. */
export const TOOL_OUTPUT_NAME = /^tool_[0-9a-f]{12}[0-9A-Za-z]{14}$/
/** A shell command's ID, of the same form; its output file is `<id>.out`. */
export const SHELL_ID = /^sh_[0-9a-f]{12}[0-9A-Za-z]{14}$/
/** A project folder name under the shell folder: one plain name. */
const PROJECT_FOLDER = /^[0-9A-Za-z_-]+$/

/** The tools whose call names one file in its `path` input. */
const FILE_TOOLS = new Set(["read", "grep"])
const ACTIONS = new Set(["external_directory", "read"])
const MAX_RECORDED_SESSIONS = 500
const MAX_RECORDED_PER_SESSION = 200

/** OpenCode's data folder: `$XDG_DATA_HOME/opencode`, else `~/.local/share/opencode`. */
export function defaultOpencodeDataDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home = homedir(),
): string {
  const data = env.XDG_DATA_HOME?.trim() || join(home, ".local", "share")
  return join(data, "opencode")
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

export type OwnToolOutputConfig = Pick<Config, "ownToolOutput" | "opencodeDataDir" | "mode" | "shadow">

/**
 * The folder a saved-output file must be directly in, when `target` has the place and name form of one; else
 * undefined. A tool output is directly in `<data>/tool-output`; a shell output is in `<data>/shell/<project>`.
 */
export function savedOutputFolder(target: string, dataDir: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const paths = platform === "win32" ? win32 : posix
  const folder = paths.dirname(target)
  const name = paths.basename(target)
  const data = paths.resolve(dataDir)
  if (TOOL_OUTPUT_NAME.test(name) && samePath(folder, paths.join(data, "tool-output"), platform)) return folder
  if (
    name.endsWith(".out") &&
    SHELL_ID.test(name.slice(0, -4)) &&
    PROJECT_FOLDER.test(paths.basename(folder)) &&
    samePath(paths.dirname(folder), paths.join(data, "shell"), platform)
  ) {
    return folder
  }
  return undefined
}

/**
 * The decision for a request that reads one of the session family's own saved outputs; undefined means a
 * normal review. Never in escalate-only or shadow mode, never for a `required` request or the reviewer agent,
 * never for an edit, a folder, a glob, or a file that this session or a session above it did not save.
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
  const folder = savedOutputFolder(target, config.opencodeDataDir, platform)
  if (!folder) return undefined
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
 * The saved outputs that completed tool results in these messages name in their metadata: every truncated
 * result's `outputPath`, and, with `shellFolder` (`<data>/shell/<project>`), `<shellFolder>/<shellID>.out` for a
 * shell result's `shellID`. Never text such as "full output saved to ...", which any command can print.
 */
export function savedOutputPaths(messages: ReadonlyArray<unknown>, shellFolder?: string, platform: NodeJS.Platform = process.platform): string[] {
  const paths = platform === "win32" ? win32 : posix
  return messages.flatMap((message) => {
    if (!isRecord(message)) return []
    return messageParts(message).flatMap((part: unknown) => {
      if (!isRecord(part) || part.type !== "tool" || !isRecord(part.state) || part.state.status !== "completed") return []
      const metadata = part.state.metadata
      if (!isRecord(metadata)) return []
      const found: string[] = []
      if (metadata.truncated === true && typeof metadata.outputPath === "string") found.push(metadata.outputPath)
      if (shellFolder && toolName(part) === "shell" && typeof metadata.shellID === "string" && SHELL_ID.test(metadata.shellID)) {
        found.push(paths.join(shellFolder, `${metadata.shellID}.out`))
      }
      return found
    })
  })
}

/** The tool call `callID` of one message: its tool name and input. */
export function findToolCall(message: unknown, callID: string): { name: string; input: unknown } | undefined {
  if (!isRecord(message)) return undefined
  const part = messageParts(message).find(
    (item: unknown) => isRecord(item) && item.type === "tool" && (item.id === callID || item.callID === callID),
  )
  if (!isRecord(part) || !isRecord(part.state)) return undefined
  const name = toolName(part)
  return name ? { name, input: part.state.input } : undefined
}

/** The part of a `tool.execute.after` event the recorder reads. */
export interface ToolAfterEvent {
  readonly tool?: unknown
  readonly sessionID?: unknown
  readonly status?: unknown
  readonly result?: unknown
}

/**
 * ownToolOutput: the request's tool call, and the saved outputs of the session and every session above it.
 * Stored results are fetched fresh, so a result that just finished counts. `record` takes the shell tool's
 * `fullOutputPath` from its structured output as each call completes; those are kept in memory only, so after a
 * restart a foreground command's file is reviewed (a background command's is still found by its `shellID`).
 */
export function toolOutputLookup(
  runtime: Pick<RuntimeContext, "data">,
  options: { dataDir: string; projectID?: string | undefined },
  platform: NodeJS.Platform = process.platform,
): ToolOutputLookup & { record(event: ToolAfterEvent): void } {
  const data = runtime.data
  const paths = platform === "win32" ? win32 : posix
  const shellFolder = options.projectID && PROJECT_FOLDER.test(options.projectID)
    ? paths.join(options.dataDir, "shell", options.projectID)
    : undefined
  const recorded = new Map<string, string[]>()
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
      return chain.flatMap((id) => [
        ...savedOutputPaths(data.session.message.list(id), shellFolder, platform),
        ...(recorded.get(id) ?? []),
      ])
    },
    record(event) {
      if (event.tool !== "shell" || event.status !== "completed" || typeof event.sessionID !== "string") return
      const output = isRecord(event.result) && isRecord(event.result.output) ? event.result.output : undefined
      const path = output?.fullOutputPath
      if (typeof path !== "string" || !paths.isAbsolute(path)) return
      const list = recorded.get(event.sessionID) ?? []
      recorded.delete(event.sessionID)
      recorded.set(event.sessionID, [...list, path].slice(-MAX_RECORDED_PER_SESSION))
      if (recorded.size > MAX_RECORDED_SESSIONS) recorded.delete(recorded.keys().next().value!)
    },
  }
}

function messageParts(message: Record<string, any>): unknown[] {
  if (message.type === "assistant" && Array.isArray(message.content)) return message.content
  if (isRecord(message.info) && message.info.role === "assistant" && Array.isArray(message.parts)) return message.parts
  return []
}

function toolName(part: Record<string, any>): string | undefined {
  return typeof part.name === "string" ? part.name : typeof part.tool === "string" ? part.tool : undefined
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

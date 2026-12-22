import type { ReviewModel } from "./types.ts"
import { expandRulePath, type OutsidePathRule } from "./paths.ts"
import { parseTrustedRule } from "./trusted-paths.ts"
import { defaultDiagnosticsPath } from "./diagnostics.ts"
import { defaultUsagePath } from "./usage.ts"
import type { WindowsShell } from "./named-files.ts"
import { defaultToolOutputDir } from "./own-tool-output.ts"

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 900_000
const DEFAULT_USER_MESSAGE_COUNT = 8
const DEFAULT_INSTRUCTIONS_MAX_CHARS = 64_000
const DEFAULT_BATCH_HOLD_MS = 300_000
const DEFAULT_READ_FILES_MAX = 8
// writeReview: files no program runs and no agent reads as instructions. Instruction files and
// agent folders are reviewed anyway (see writeReviewTargets in evaluate.ts).
export const DEFAULT_WRITE_REVIEW_SKIP = [
  ".md", ".markdown", ".txt", ".rst", ".adoc",
  ".csv", ".tsv", ".log",
  ".png", ".jpg", ".jpeg", ".gif", ".webp",
]

export interface Config {
  model: ReviewModel | undefined
  modelLabel: string | undefined
  variant: string | undefined
  timeoutMs: number
  userMessageCount: number
  shadow: boolean
  // Lets the reviewer leave a human-vs-instruction-file conflict to the human.
  ask: boolean
  sessionApprovals: boolean
  runtime: "auto" | "stable" | "v2"
  diagnosticsPath: string | undefined
  // Uncapped per-attempt token and cost ledger.
  usagePath: string | undefined
  // true discovers files the way OpenCode does; a list names them explicitly.
  instructions: boolean | string[]
  instructionsMaxChars: number
  // Output-token cap for the reviewer's own requests (both model attempts); unset leaves the model's limit.
  maxOutputTokens: number | undefined
  // escalate-only: the plugin may only make a request stricter (allow -> ask, ask -> deny) and never
  // approves one. may-allow: it may also approve an ask.
  mode: "escalate-only" | "may-allow"
  // V2 evaluate hook only: also review requests the rules already allow, so they can be escalated.
  reviewAllowed: boolean
  // OpenCode's global config directory, for the instruction-file lookup. Undefined = OpenCode's own
  // default (OPENCODE_CONFIG_DIR, else $XDG_CONFIG_HOME/opencode). A distribution can name its own.
  globalConfigDir: string | undefined
  // V2 evaluate hook only: send shell commands whose path arguments leave the project and these
  // allowed folders to review, even when the rules allow them. Undefined = off.
  outsidePaths: OutsidePathRule[] | undefined
  // 2.x server only. Where the review settles a request:
  // evaluate: in the evaluate hook, before anyone is asked.
  // reply: on the published ask, through permission.reply. For runtimes where a later evaluate hook
  //   (a distribution's "post" plugin) can turn the hook's allow back into ask.
  // auto: both. The evaluate hook reviews; a published ask that hook allowed gets "once", and one it
  //   never reviewed is reviewed on the reply path.
  reviewPath: "evaluate" | "reply" | "auto"
  // 2.x server, may-allow only. Settles an external_directory request without a model call when every
  // folder it names is inside an "allow" entry. The list given here comes first, then the
  // trusted-paths.json files in the global config directory and its per-project overlay.
  // Undefined = off; true = the files only.
  trustedPaths: OutsidePathRule[] | undefined
  // 2.x server. "same-file": one review decides a turn's edits to one file; the other calls' allow
  // verdicts are held until their asks arrive. false: one review per ask.
  batchEdits: "same-file" | false
  // How long a held verdict stays usable.
  batchHoldMs: number
  // 2.x server. Offer the reviewer the files a shell command names (and an edit's target file), by
  // path and size; it may ask to read some before deciding. Off by default.
  readFiles: boolean
  // At most this many files offered per request.
  readFilesMax: number
  // 2.x evaluate hook. Review writes and edits the rules already allow, except files whose extension
  // is in writeReviewSkip. Off by default.
  writeReview: boolean
  // Lower-case extensions with the dot. Replaces the default list when given.
  writeReviewSkip: string[]
  // Wildcard paths (OpenCode style, `~` expanded) reviewed even when their extension is skipped.
  writeReviewAlways: string[]
  // Folder names whose files agents load as config or instructions, reviewed whatever their
  // extension. Added to the built-in .opencode, .claude and .agents.
  agentFolders: string[]
  // Wildcard paths (`~` expanded) that may hold secrets, added to the built-in patterns: readFiles
  // lists them but never reads them, and writeReview always reviews writes to them.
  secretPaths: string[]
  // Windows only: how the shell tool's paths are read. "bash" (Git Bash): "/c/x" and "/tmp/x" are
  // MSYS paths. "powershell": native paths only. "auto": native first, then MSYS.
  windowsShell: WindowsShell
  // 2.x evaluate hook, may-allow only. Settle a read of a saved tool output (an outputPath in a completed
  // tool result of this session or a session above it) without a model call. Off by default.
  ownToolOutput: boolean
  // OpenCode's saved-output folder, `~` expanded. Default: $XDG_DATA_HOME/opencode/tool-output.
  toolOutputDir: string
}

export function parseConfig(options: Readonly<Record<string, unknown>>): Config {
  const modelValue = options.model
  const variant = parseVariant(options.variant)
  const model = parseModel(modelValue, variant)

  return {
    model,
    modelLabel: typeof modelValue === "string" ? modelValue : undefined,
    variant,
    timeoutMs: boundedInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, 100, MAX_TIMEOUT_MS, "timeoutMs"),
    userMessageCount: boundedInteger(
      options.userMessageCount,
      DEFAULT_USER_MESSAGE_COUNT,
      1,
      20,
      "userMessageCount",
    ),
    shadow: options.shadow === true,
    ask: parseAsk(options.ask),
    sessionApprovals: options.sessionApprovals !== false,
    runtime: parseRuntime(options.runtime),
    diagnosticsPath: parseDiagnosticsPath(options.debug),
    usagePath: parseUsagePath(options.usage),
    instructions: parseInstructions(options.instructions),
    instructionsMaxChars: boundedInteger(
      options.instructionsMaxChars,
      DEFAULT_INSTRUCTIONS_MAX_CHARS,
      1_000,
      500_000,
      "instructionsMaxChars",
    ),
    maxOutputTokens:
      options.maxOutputTokens === undefined
        ? undefined
        : boundedInteger(options.maxOutputTokens, 0, 64, 1_000_000, "maxOutputTokens"),
    mode: parseMode(options.mode),
    reviewAllowed: parseBoolean(options.reviewAllowed, "reviewAllowed"),
    globalConfigDir: parseOptionalPath(options.globalConfigDir, "globalConfigDir"),
    outsidePaths: parseOutsidePaths(options.outsidePaths),
    reviewPath: parseReviewPath(options.reviewPath),
    trustedPaths: parseTrustedPaths(options.trustedPaths),
    batchEdits: parseBatchEdits(options.batchEdits),
    batchHoldMs: boundedInteger(options.batchHoldMs, DEFAULT_BATCH_HOLD_MS, 1_000, 3_600_000, "batchHoldMs"),
    readFiles: parseBoolean(options.readFiles, "readFiles"),
    readFilesMax: boundedInteger(options.readFilesMax, DEFAULT_READ_FILES_MAX, 1, 32, "readFilesMax"),
    writeReview: parseBoolean(options.writeReview, "writeReview"),
    writeReviewSkip: parseExtensions(options.writeReviewSkip),
    writeReviewAlways: parseStringList(options.writeReviewAlways, "writeReviewAlways").map((path) => expandRulePath(path)),
    agentFolders: parseFolderNames(options.agentFolders),
    secretPaths: parseStringList(options.secretPaths, "secretPaths").map((path) => expandRulePath(path)),
    windowsShell: parseWindowsShell(options.windowsShell),
    ownToolOutput: parseBoolean(options.ownToolOutput, "ownToolOutput"),
    toolOutputDir: options.toolOutputDir === undefined
      ? defaultToolOutputDir()
      : expandRulePath(parseOptionalPath(options.toolOutputDir, "toolOutputDir")!),
  }
}

function parseFolderNames(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && /^[^\\/]+$/.test(item.trim()) && item.trim())) {
    throw new Error('Auto Permissions agentFolders must be a list of folder names such as ".agents"')
  }
  return value.map((item: string) => item.trim())
}

function parseWindowsShell(value: unknown): WindowsShell {
  if (value === undefined) return "auto"
  if (value === "auto" || value === "bash" || value === "powershell") return value
  throw new Error('Auto Permissions windowsShell must be "auto", "bash", or "powershell"')
}

function parseExtensions(value: unknown): string[] {
  if (value === undefined) return [...DEFAULT_WRITE_REVIEW_SKIP]
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && /^\.[A-Za-z0-9_.+-]+$/.test(item))) {
    throw new Error('Auto Permissions writeReviewSkip must be a list of extensions such as ".md"')
  }
  return value.map((item) => item.toLowerCase())
}

function parseStringList(value: unknown, name: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.length > 0)) {
    throw new Error(`Auto Permissions ${name} must be a list of non-empty strings`)
  }
  return [...value]
}

function parseOutsidePaths(value: unknown): OutsidePathRule[] | undefined {
  if (value === undefined) return undefined
  const invalid = () => new Error('Auto Permissions outsidePaths must be a list of { "path": string, "effect": "allow" | "ask" }')
  if (!Array.isArray(value)) throw invalid()
  return value.map((rule) => {
    if (typeof rule !== "object" || rule === null) throw invalid()
    const { path, effect } = rule as Record<string, unknown>
    if (typeof path !== "string" || !path.trim() || (effect !== "allow" && effect !== "ask")) throw invalid()
    return { path: expandRulePath(path.trim()), effect }
  })
}

function parseTrustedPaths(value: unknown): OutsidePathRule[] | undefined {
  if (value === undefined || value === false) return undefined
  if (value === true) return []
  if (!Array.isArray(value)) {
    throw new Error('Auto Permissions trustedPaths must be true, false, or a list of { "path": string, "effect": "allow" | "ask" }')
  }
  try {
    return value.map((rule) => parseTrustedRule(rule))
  } catch (error) {
    throw new Error(`Auto Permissions trustedPaths: ${(error as Error).message}`)
  }
}

function parseBatchEdits(value: unknown): Config["batchEdits"] {
  if (value === undefined) return "same-file"
  if (value === false || value === "same-file") return value
  throw new Error('Auto Permissions batchEdits must be "same-file" or false')
}

function parseReviewPath(value: unknown): Config["reviewPath"] {
  if (value === undefined) return "evaluate"
  if (value === "evaluate" || value === "reply" || value === "auto") return value
  throw new Error('Auto Permissions reviewPath must be "evaluate", "reply", or "auto"')
}

function parseMode(value: unknown): Config["mode"] {
  if (value === undefined) return "escalate-only"
  if (value === "escalate-only" || value === "may-allow") return value
  throw new Error('Auto Permissions mode must be "escalate-only" or "may-allow"')
}

function parseBoolean(value: unknown, name: string): boolean {
  if (value === undefined || typeof value === "boolean") return value === true
  throw new Error(`Auto Permissions ${name} must be true or false`)
}

function parseOptionalPath(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === "string" && value.trim()) return value.trim()
  throw new Error(`Auto Permissions ${name} must be a non-empty path`)
}

function parseModel(value: unknown, variant: string | undefined): ReviewModel | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !value.trim()) {
    throw new Error('Auto Permissions model must use "provider/model" form')
  }
  const slash = value.indexOf("/")
  if (slash < 1 || slash === value.length - 1) {
    throw new Error('Auto Permissions model must use "provider/model" form')
  }
  const providerID = value.slice(0, slash).trim()
  const id = value.slice(slash + 1).trim()
  if (!providerID || !id) throw new Error('Auto Permissions model must use "provider/model" form')
  return { providerID, id, ...(variant ? { variant } : {}) }
}

function parseVariant(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === "string" && value.trim()) return value.trim()
  throw new Error("Auto Permissions variant must be a non-empty string")
}

function parseDiagnosticsPath(value: unknown): string | undefined {
  if (value === undefined || value === false) return undefined
  if (value === true) return defaultDiagnosticsPath()
  if (typeof value === "string" && value.trim()) return value.trim()
  throw new Error('Auto Permissions debug must be true, false, or a file path')
}

function parseUsagePath(value: unknown): string | undefined {
  if (value === undefined || value === false) return undefined
  if (value === true) return defaultUsagePath()
  if (typeof value === "string" && value.trim()) return value.trim()
  throw new Error('Auto Permissions usage must be true, false, or a file path')
}

function parseInstructions(value: unknown): boolean | string[] {
  if (value === undefined || value === false) return false
  if (value === true) return true
  if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item.trim())) {
    return value.map((item: string) => item.trim())
  }
  throw new Error("Auto Permissions instructions must be true, false, or a non-empty list of file paths")
}

function parseAsk(value: unknown): boolean {
  if (value === undefined || typeof value === "boolean") return value === true
  throw new Error("Auto Permissions ask must be true or false")
}

function parseRuntime(value: unknown): Config["runtime"] {
  if (value === undefined) return "auto"
  if (value === "auto" || value === "stable" || value === "v2") return value
  throw new Error('Auto Permissions runtime must be "auto", "stable", or "v2"')
}

function boundedInteger(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
  name: string,
): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new Error(`Auto Permissions ${name} must be an integer from ${minimum} to ${maximum}`)
  }
  return value as number
}

import { homedir } from "node:os"
import { posix, win32 } from "node:path"
import { pathsForWord, type MsysMounts, type WindowsShell } from "./named-files.ts"

/**
 * Outside-path routing for shell commands (OpenCode 2.x evaluate hook only).
 *
 * OpenCode 2.x checks a shell command against `external_directory` only for
 * `cd`-style targets and the working directory; a file argument such as
 * `cat ~/.ssh/key` is never checked. Permission rules cannot fill the gap,
 * because a rule matches the whole command text and `*` also matches spaces,
 * so `cat /tmp/*` cannot tell `cat /tmp/x` from `cat /tmp/x ~/.ssh/key`.
 *
 * This module reads the path arguments of one simple command (OpenCode has
 * already split pipelines and lists into separate resources) and reports the
 * ones outside the project and outside the configured allowed folders. It is
 * best effort and a review router, not a security boundary: a script or an
 * interpreter one-liner can reach any file without naming it on the command
 * line.
 */

export interface OutsidePathRule {
  path: string
  effect: "allow" | "ask"
}

export interface PathScope {
  // The project folders: the session's location and its project root.
  roots: string[]
  // Ordered, last match wins, as in OpenCode's own rules. Unmatched outside paths ask.
  rules: OutsidePathRule[]
  home?: string
  // Windows only: how the shell reads paths (option windowsShell) and, for tests, the MSYS mounts.
  platform?: NodeJS.Platform
  windowsShell?: WindowsShell
  msys?: MsysMounts
}

// Device files every shell uses for redirection; never worth a review.
const ALWAYS_ALLOWED = [/^\/dev\/(?:null|zero|stdin|stdout|stderr|tty)$/, /^\/dev\/fd\/\d+$/]
// PowerShell and cmd null devices, as redirect targets (`2>$null`, `>NUL`). Windows only.
const WINDOWS_NULL = /^(?:\$null|nul)$/i
const REDIRECT = /^(?:\d*|&)(?:>>?|<|>\||<>)(.*)$/

/** Splits one simple command into words, honouring quotes and backslashes. Dynamic parts are marked. */
export function shellWords(
  command: string,
  backslash: "escape" | "literal" = "escape",
): Array<{ text: string; dynamic: boolean; quoted: boolean }> {
  const words: Array<{ text: string; dynamic: boolean; quoted: boolean }> = []
  let text = ""
  let dynamic = false
  let quoted = false
  let started = false
  let quote: "'" | '"' | undefined
  const push = () => {
    if (started) words.push({ text, dynamic, quoted })
    text = ""
    dynamic = false
    quoted = false
    started = false
  }
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!
    if (quote === "'") {
      if (char === "'") quote = undefined
      else text += char
      continue
    }
    if (backslash === "escape" && char === "\\" && index + 1 < command.length) {
      text += command[++index]
      started = true
      continue
    }
    if (quote === '"') {
      if (char === '"') quote = undefined
      else {
        if (char === "$" || char === "`") dynamic = true
        text += char
      }
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      quoted = true
      started = true
      continue
    }
    if (/\s/.test(char)) {
      push()
      continue
    }
    if (char === "$" || char === "`") dynamic = true
    text += char
    started = true
  }
  push()
  return words
}

/**
 * The path-like arguments of a simple command: words (after the command name)
 * that start with `/`, `~` or `$HOME`, contain a `..` segment, or are a
 * redirect target or a `--option=value` with such a value. Words with other
 * `$` or backtick expansions are returned as unknown.
 */
export function pathArguments(
  command: string,
  home = homedir(),
  options: { platform?: NodeJS.Platform; backslash?: "escape" | "literal" } = {},
): { paths: string[]; unknown: string[] } {
  const windows = (options.platform ?? process.platform) === "win32"
  const words = shellWords(command, options.backslash)
  const paths: string[] = []
  const unknown: string[] = []
  let redirectNext = false
  let commandSeen = false
  for (const word of words) {
    let value = word.text
    if (!commandSeen && !redirectNext) {
      // Leading VAR=value assignments, then the command name itself: neither is a path argument.
      if (!word.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) continue
      commandSeen = true
      continue
    }
    if (redirectNext) {
      redirectNext = false
    } else {
      const redirect = word.quoted ? null : REDIRECT.exec(value)
      if (redirect) {
        if (!redirect[1]) {
          redirectNext = true
          continue
        }
        value = redirect[1]
      } else if (value.startsWith("--") && value.includes("=")) {
        value = value.slice(value.indexOf("=") + 1)
      } else if (value.startsWith("-")) {
        continue
      }
    }
    if (windows && WINDOWS_NULL.test(value)) continue
    const expanded = expandHome(value, home, windows)
    const candidate = expanded ?? value
    // Any expansion left after the home prefix makes the target unknowable here. Single-quoted
    // text is literal, so only words the tokenizer marked dynamic count.
    if (word.dynamic && /[$`]/.test(expanded === undefined ? value : value.replace(/^(?:\$HOME|\$\{HOME\})/, ""))) {
      unknown.push(value)
      continue
    }
    if (candidate.startsWith("/") || candidate.split("/").includes("..")) paths.push(candidate)
    // Windows: drive paths (C:\x, C:/x), UNC and current-drive roots (\\server, \x), and ..\ segments.
    else if (windows && (/^[A-Za-z]:[\\/]|^\\/.test(candidate) || candidate.split(/[\\/]/).includes(".."))) paths.push(candidate)
  }
  return { paths, unknown }
}

/** `~`, `~/x`, `$HOME`, `${HOME}`, `$HOME/x`; undefined when the word has no home prefix. */
function expandHome(value: string, home: string, windows = false): string | undefined {
  const match = (windows ? /^(?:~|\$HOME|\$\{HOME\})(?=[\\/]|$)/ : /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/).exec(value)
  if (!match) return undefined
  return `${home}${value.slice(match[0].length)}`
}

/** The arguments of `command` that are outside the scope, resolved; unknown words count as outside. */
export function outsidePaths(command: string, scope: PathScope, cwd: string): string[] {
  const home = scope.home ?? homedir()
  const platform = scope.platform ?? process.platform
  if (platform !== "win32") {
    const { paths, unknown } = pathArguments(command, home, { platform })
    const outside = [...unknown]
    for (const path of paths) {
      const absolute = posix.resolve(cwd, path)
      if (ALWAYS_ALLOWED.some((pattern) => pattern.test(absolute))) continue
      if (scope.roots.some((root) => inside(root, absolute, platform))) continue
      if (ruleEffect(scope.rules, absolute, platform) === "allow") continue
      outside.push(absolute)
    }
    return outside
  }
  // Windows. Git Bash reads `\` as an escape and PowerShell as a separator; "auto" tries both readings.
  // A word is in scope when any of the paths it may mean is: its Git Bash form (/tmp/x, against rules
  // written that way), the drive path Git Bash maps it to, or the native path.
  const shell = scope.windowsShell ?? "auto"
  const readings: Array<"escape" | "literal"> =
    shell === "bash" || !command.includes("\\") ? ["escape"] : shell === "powershell" ? ["literal"] : ["literal", "escape"]
  const unknown = new Set<string>()
  const paths = new Set<string>()
  for (const backslash of readings) {
    const found = pathArguments(command, home, { platform, backslash })
    for (const word of found.unknown) unknown.add(word)
    for (const word of found.paths) paths.add(word)
  }
  const outside = [...unknown]
  for (const path of paths) {
    if (path.startsWith("/") && ALWAYS_ALLOWED.some((pattern) => pattern.test(path))) continue
    const candidates = pathsForWord(path, cwd, { platform, windowsShell: shell, ...(scope.msys ? { msys: scope.msys } : {}) })
    const raw = path.startsWith("/") ? [path] : []
    if (candidates.some((candidate) => scope.roots.some((root) => inside(root, candidate, platform)))) continue
    if ([...raw, ...candidates].some((candidate) => ruleEffect(scope.rules, candidate, platform) === "allow")) continue
    outside.push(candidates[0] ?? path)
  }
  return outside
}

function ruleEffect(rules: OutsidePathRule[], path: string, platform: NodeJS.Platform): "allow" | "ask" {
  let effect: "allow" | "ask" = "ask"
  for (const rule of rules) if (wildcard(rule.path, path, platform)) effect = rule.effect
  return effect
}

export function inside(root: string, path: string, platform: NodeJS.Platform = process.platform): boolean {
  const lib = platform === "win32" ? win32 : posix
  const rel = lib.relative(lib.resolve(root), path)
  return rel === "" || (!rel.startsWith("..") && !lib.isAbsolute(rel))
}

/**
 * OpenCode-style wildcard: `*` matches any run of characters, `/` included; `?` one character. On
 * Windows, as in OpenCode's own Wildcard.match, `\` and `/` are the same separator on both sides and
 * case is ignored, so `~/projects/*` matches `C:\Users\dev\projects\x`.
 */
export function wildcard(pattern: string, value: string, platform: NodeJS.Platform = process.platform): boolean {
  const windows = platform === "win32"
  const subject = windows ? value.replaceAll("\\", "/") : value
  const glob = windows ? pattern.replaceAll("\\", "/") : pattern
  const source = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
  return new RegExp(`^${source}$`, windows ? "si" : "s").test(subject)
}

/** Expands a leading `~` in configured paths. */
export function expandRulePath(path: string, home = homedir()): string {
  return path === "~" ? home : path.startsWith("~/") ? `${home}${path.slice(1)}` : path
}

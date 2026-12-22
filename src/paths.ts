import { homedir } from "node:os"
import { isAbsolute, relative, resolve } from "node:path"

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
}

// Device files every shell uses for redirection; never worth a review.
const ALWAYS_ALLOWED = [/^\/dev\/(?:null|zero|stdin|stdout|stderr|tty)$/, /^\/dev\/fd\/\d+$/]
const REDIRECT = /^(?:\d*|&)(?:>>?|<|>\||<>)(.*)$/

/** Splits one simple command into words, honouring quotes and backslashes. Dynamic parts are marked. */
export function shellWords(command: string): Array<{ text: string; dynamic: boolean; quoted: boolean }> {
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
    if (char === "\\" && index + 1 < command.length) {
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
export function pathArguments(command: string, home = homedir()): { paths: string[]; unknown: string[] } {
  const words = shellWords(command)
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
    const expanded = expandHome(value, home)
    const candidate = expanded ?? value
    // Any expansion left after the home prefix makes the target unknowable here. Single-quoted
    // text is literal, so only words the tokenizer marked dynamic count.
    if (word.dynamic && /[$`]/.test(expanded === undefined ? value : value.replace(/^(?:\$HOME|\$\{HOME\})/, ""))) {
      unknown.push(value)
      continue
    }
    if (candidate.startsWith("/") || candidate.split("/").includes("..")) paths.push(candidate)
  }
  return { paths, unknown }
}

/** `~`, `~/x`, `$HOME`, `${HOME}`, `$HOME/x`; undefined when the word has no home prefix. */
function expandHome(value: string, home: string): string | undefined {
  const match = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/.exec(value)
  if (!match) return undefined
  return `${home}${value.slice(match[0].length)}`
}

/** The arguments of `command` that are outside the scope, resolved; unknown words count as outside. */
export function outsidePaths(command: string, scope: PathScope, cwd: string): string[] {
  const home = scope.home ?? homedir()
  const { paths, unknown } = pathArguments(command, home)
  const outside = [...unknown]
  for (const path of paths) {
    const absolute = resolve(cwd, path)
    if (ALWAYS_ALLOWED.some((pattern) => pattern.test(absolute))) continue
    if (scope.roots.some((root) => inside(root, absolute))) continue
    if (ruleEffect(scope.rules, absolute) === "allow") continue
    outside.push(absolute)
  }
  return outside
}

function ruleEffect(rules: OutsidePathRule[], path: string): "allow" | "ask" {
  let effect: "allow" | "ask" = "ask"
  for (const rule of rules) if (wildcard(rule.path, path)) effect = rule.effect
  return effect
}

export function inside(root: string, path: string): boolean {
  const rel = relative(resolve(root), path)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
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

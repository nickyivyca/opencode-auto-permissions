import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, posix } from "node:path"
import { expandRulePath, wildcard, type OutsidePathRule } from "./paths.ts"

/**
 * Trusted folders for OpenCode 2.x `external_directory` requests.
 *
 * A file tool asks `external_directory` for a path outside the session's project, with resources such
 * as `<dir>/*`. The request does not say whether the tool reads or writes; a write asks `edit` as a
 * separate request afterwards, so settling the folder boundary never approves a write.
 *
 * The lists are ordered `{ path, effect }` entries, last match wins, read in this order:
 * 1. the plugin option `trustedPaths` (when it is a list);
 * 2. `<global config dir>/trusted-paths.json`;
 * 3. `<global config dir>/project/<project id>/trusted-paths.json`, a personal per-project overlay
 *    outside the repository.
 * A list inside the repository itself is never read, so a cloned repository cannot trust itself more.
 * The files are read on every request, so an edit applies without a restart.
 */

export const TRUSTED_PATHS_FILE = "trusted-paths.json"

export type TrustedListSource = "options" | "global" | "project"

export interface TrustedMatch {
  // Which list and entry settled each resource, as "global:2": diagnostics never record paths.
  matches: string[]
}

export type TrustedResult =
  | { trusted: true; match: TrustedMatch }
  | { trusted: false; invalid?: TrustedListSource }

export interface TrustedPathsOptions {
  rules: OutsidePathRule[]
  globalConfigDir: string
  platform?: NodeJS.Platform
  home?: string
}

interface Entry {
  pattern: string
  effect: "allow" | "ask"
  label: string
}

export interface TrustedPaths {
  /** Whether every resource of an `external_directory` request lies inside an `allow` entry. */
  check(resources: ReadonlyArray<string>, projectID: string | undefined): Promise<TrustedResult>
}

export function createTrustedPaths(options: TrustedPathsOptions): TrustedPaths {
  const windows = (options.platform ?? process.platform) === "win32"
  const home = options.home ?? homedir()
  // Read on every check: the files are small, and an approved edit must apply at once.
  const loadFile = async (path: string): Promise<OutsidePathRule[] | "invalid"> => {
    let text: string
    try {
      text = await readFile(path, "utf8")
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : "invalid"
    }
    try {
      return parseTrustedList(JSON.parse(text), home)
    } catch {
      return "invalid"
    }
  }

  return {
    async check(resources, projectID) {
      if (resources.length === 0) return { trusted: false }
      const lists: Array<{ source: TrustedListSource; rules: OutsidePathRule[] | "invalid" }> = [
        { source: "options", rules: options.rules },
        { source: "global", rules: await loadFile(join(options.globalConfigDir, TRUSTED_PATHS_FILE)) },
      ]
      if (projectID && isSafeProjectID(projectID)) {
        lists.push({
          source: "project",
          rules: await loadFile(join(options.globalConfigDir, "project", projectID, TRUSTED_PATHS_FILE)),
        })
      }
      const entries: Entry[] = []
      for (const list of lists) {
        // A broken list could be the one that narrows another, so it disables trust altogether.
        if (list.rules === "invalid") return { trusted: false, invalid: list.source }
        list.rules.forEach((rule, index) => {
          const pattern = normalisePath(rule.path, windows, false)
          if (pattern !== undefined) entries.push({ pattern, effect: rule.effect, label: `${list.source}:${index}` })
        })
      }
      const matches = new Set<string>()
      for (const resource of resources) {
        const directory = resourceDirectory(resource, windows)
        if (directory === undefined) return { trusted: false }
        let last: Entry | undefined
        for (const entry of entries) if (covers(entry.pattern, directory)) last = entry
        if (!last || last.effect !== "allow") return { trusted: false }
        matches.add(last.label)
      }
      return { trusted: true, match: { matches: [...matches] } }
    },
  }
}

/** A trusted-paths file: a list of entries, or `{ "paths": [...] }`. Throws on anything else. */
export function parseTrustedList(value: unknown, home = homedir()): OutsidePathRule[] {
  const list = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.paths) ? value.paths : undefined
  if (!list) throw new Error('A trusted-paths list must be a list of { "path": string, "effect": "allow" | "ask" }')
  return list.map((rule: unknown) => parseTrustedRule(rule, home))
}

export function parseTrustedRule(rule: unknown, home = homedir()): OutsidePathRule {
  const invalid = () => new Error('A trusted-paths entry must be { "path": absolute or ~ path, "effect": "allow" | "ask" }')
  if (!isRecord(rule)) throw invalid()
  const { path, effect } = rule
  if (typeof path !== "string" || !path.trim() || (effect !== "allow" && effect !== "ask")) throw invalid()
  const expanded = expandRulePath(path.trim(), home)
  if (!isAbsoluteText(expanded.replaceAll("\\", "/"))) throw invalid()
  return { path: expanded, effect }
}

/**
 * The folder an `external_directory` resource names, normalised for comparison: separators, `..`,
 * a trailing `/*` removed, lower case on Windows. Undefined when it is not a local absolute path; a
 * resource on another machine (`gpu:/work/*`, `local:/x`) never matches.
 */
export function resourceDirectory(resource: string, windows: boolean): string | undefined {
  return normalisePath(resource, windows, true)
}

function normalisePath(raw: string, windows: boolean, stripContents: boolean): string | undefined {
  // An environment prefix: two or more characters before the first colon (a drive letter has one).
  if (/^[^/\\:]{2,}:/.test(raw)) return undefined
  let value = windows ? raw.replaceAll("\\", "/") : raw
  if (!isAbsoluteText(value)) return undefined
  if (/^[A-Za-z]:\//.test(value) && !windows) return undefined
  if (stripContents && value.endsWith("/*")) value = value.slice(0, -2)
  let prefix = ""
  if (windows && value.startsWith("//")) {
    prefix = "/"
    value = value.slice(1)
  } else if (/^[A-Za-z]:\//.test(value)) {
    prefix = value.slice(0, 2)
    value = value.slice(2)
  }
  let normalised = posix.normalize(value)
  if (normalised.length > 1 && normalised.endsWith("/")) normalised = normalised.slice(0, -1)
  const result = prefix + normalised
  return windows ? result.toLowerCase() : result
}

function isAbsoluteText(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:\//.test(value)
}

/** Whether an entry covers a folder: the folder itself or anything below it. */
function covers(pattern: string, directory: string): boolean {
  if (!/[*?]/.test(pattern)) {
    return directory === pattern || directory.startsWith(pattern.endsWith("/") ? pattern : `${pattern}/`)
  }
  if (wildcard(pattern, directory) || wildcard(pattern, `${directory}/`)) return true
  return pattern.endsWith("/*") && wildcard(pattern.slice(0, -2), directory)
}

function isSafeProjectID(id: string): boolean {
  return /^[A-Za-z0-9_.-]+$/.test(id) && id !== "." && id !== ".."
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

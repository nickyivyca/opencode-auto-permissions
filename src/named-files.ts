import { existsSync } from "node:fs"
import { open, stat } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { posix, win32 } from "node:path"
import { wildcard } from "./paths.ts"

/**
 * readFiles: the files a shell command names, offered to the reviewer by path and size only. The
 * reviewer may ask to read some of them; the plugin then reads one page of each, with the limits of
 * OpenCode 2.x's own read tool, and asks again with the contents.
 */

// OpenCode 2.x read tool: one page is at most 2000 lines or 50 KB; long lines are cut at 2000 characters.
export const READ_MAX_LINES = 2000
export const READ_MAX_BYTES = 51_200
export const READ_MAX_LINE_CHARS = 2000
const BINARY_PROBE_BYTES = 8192
export const DEFAULT_MAX_OFFERED = 8
// Words looked at per command, so a huge command cannot make the plugin stat thousands of paths.
const MAX_WORDS = 400

export interface NamedFile {
  // As the reviewer sees it and names it back: absolute, normalised.
  path: string
  bytes: number
  // Set when the file is listed but may not be read. The reviewer is told why.
  withheld?: "may_hold_secrets"
}

export interface FilePage {
  path: string
  text?: string
  binary?: boolean
  truncated?: { lines: number; bytes: number }
  error?: string
}

/**
 * Words of a shell command (POSIX or PowerShell) that may be paths: quotes removed, operators and
 * redirections treated as separators. Words with expansions or globs are skipped: the plugin does
 * not run the shell, so it cannot know what they become.
 */
export function commandWords(command: string, backslash: "escape" | "literal" = "escape"): string[] {
  const words: string[] = []
  let current = ""
  let quote: "'" | '"' | undefined
  let dynamic = false
  let started = false
  const flush = () => {
    if (started && !dynamic && current) words.push(current)
    current = ""
    dynamic = false
    started = false
  }
  for (let index = 0; index < command.length && words.length < MAX_WORDS; index++) {
    const char = command[index]!
    if (quote) {
      if (char === quote) {
        quote = undefined
        continue
      }
      if (quote === '"' && (char === "$" || char === "`")) dynamic = true
      if (quote === '"' && backslash === "escape" && char === "\\" && index + 1 < command.length) {
        current += command[++index]
        continue
      }
      current += char
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      started = true
      continue
    }
    if (backslash === "escape" && char === "\\" && index + 1 < command.length && command[index + 1] !== "\n") {
      current += command[++index]
      started = true
      continue
    }
    if (/\s/.test(char) || ";|&<>()".includes(char)) {
      flush()
      continue
    }
    if (char === "$" || char === "`" || char === "*" || char === "?" || char === "[" || char === "{") dynamic = true
    current += char
    started = true
  }
  flush()
  return words
}

/**
 * The words of a command as the shell may read them. A POSIX shell (Git Bash) reads `\` as an escape;
 * PowerShell reads it as a literal path separator (its escape is the backtick). With "auto" both
 * readings are tried, PowerShell's first. Elsewhere the POSIX reading only.
 */
export function windowsWords(command: string, platform: NodeJS.Platform, shell: WindowsShell): string[] {
  if (platform !== "win32" || shell === "bash" || !command.includes("\\")) return commandWords(command)
  if (shell === "powershell") return commandWords(command, "literal")
  return [...new Set([...commandWords(command, "literal"), ...commandWords(command)])]
}

/** Candidate path words: not options, not assignments, not URLs. */
function pathCandidates(words: string[]): string[] {
  return words.filter((word) => {
    if (word.startsWith("-")) return false
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) return false
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(word)) return false
    return true
  })
}

/**
 * Paths that may hold secrets, by path alone: folders (.ssh, .aws, .gnupg, secret, secrets, ...), names
 * (.env files, keys, credentials, tokens, passwords, personal access tokens), and the configured
 * secretPaths wildcards. Name words match whole name parts only, so tokenizer.py, keyboard.sh and
 * path.py stay readable while server-auth.json and "service pat.txt" do not.
 */
export function looksSecret(
  path: string,
  extra: ReadonlyArray<string> = [],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (SECRET_FOLDER.test(path)) return true
  if (extra.some((pattern) => wildcard(pattern, path, platform))) return true
  const name = (platform === "win32" ? win32 : posix).basename(path).toLowerCase()
  if (name === ".netrc" || name === ".pgpass" || name === ".npmrc" || name === ".pypirc") return true
  if (name.startsWith(".env") || name.endsWith(".env")) return true
  if (/^id_[a-z0-9]+/.test(name) || /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|gpg|asc)$/.test(name)) return true
  return name.split(/[._\-\s]+/).some((part) => SECRET_WORDS.has(part))
}

/**
 * readFiles: a file that may hold secrets is listed but never read. A file only its owner may read
 * is treated as private whatever its name (POSIX modes; Windows has none, so there only the path counts).
 */
export function mayHoldSecrets(
  path: string,
  mode: number,
  extra: ReadonlyArray<string> = [],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "win32" && (mode & 0o044) === 0) return true
  return looksSecret(path, extra, platform)
}

const SECRET_FOLDER = /(?:^|[\\/])(?:\.ssh|\.aws|\.gnupg|\.kube|\.docker|Keychains?|\.?secrets?)(?:[\\/]|$)/i

// Whole name parts only. "pat" is a personal access token ("github_pat.txt", "service pat.txt").
const SECRET_WORDS = new Set([
  "auth", "secret", "secrets", "token", "tokens", "password", "passwords", "passwd", "credential",
  "credentials", "creds", "private", "key", "keys", "apikey", "apikeys", "pat", "pats", "bearer",
])

/** How the shell tool's paths are read on Windows. Elsewhere paths are POSIX and this is ignored. */
export type WindowsShell = "auto" | "bash" | "powershell"

export interface NamedFileOptions {
  max?: number
  // Wildcards withheld in addition to the built-in secret patterns (option secretPaths).
  secretPaths?: ReadonlyArray<string>
  windowsShell?: WindowsShell
  platform?: NodeJS.Platform
  // MSYS mount points, for tests. Defaults: /tmp is the user's temp folder, the rest the Git root.
  msys?: MsysMounts
}

export interface MsysMounts {
  tmp: string
  root?: string
}

const MSYS_ROOT_MOUNTS = new Set(["usr", "bin", "etc", "opt", "mingw64", "mingw32", "clangarm64", "ucrt64", "lib", "share"])

/**
 * A Git Bash (MSYS) path as Windows sees it: "/c/Users/x" is "C:/Users/x", "/tmp/x" is under the
 * user's temp folder (Git for Windows mounts /tmp as usertemp), and "/usr", "/etc", "/mingw64" and
 * the like are under the Git root. Undefined when the word is not an MSYS path or its mount is unknown.
 */
export function msysToWindows(path: string, mounts: MsysMounts): string | undefined {
  if (!path.startsWith("/") || path.startsWith("//")) return undefined
  const drive = /^\/([A-Za-z])(?:\/(.*))?$/.exec(path)
  if (drive) return `${drive[1]!.toUpperCase()}:/${drive[2] ?? ""}`
  const [first = "", ...rest] = path.slice(1).split("/")
  const tail = rest.length ? `/${rest.join("/")}` : ""
  if (first === "tmp") return `${mounts.tmp.replaceAll("\\", "/").replace(/\/$/, "")}${tail}`
  if (!mounts.root) return undefined
  const root = mounts.root.replaceAll("\\", "/").replace(/\/$/, "")
  if (first === "") return root
  return MSYS_ROOT_MOUNTS.has(first) ? `${root}/${first}${tail}` : undefined
}

/** The Git for Windows root, found from git.exe on PATH (<root>/cmd, <root>/bin or <root>/mingw64/bin). */
export function gitForWindowsRoot(env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  const entries = (env.PATH ?? env.Path ?? "").split(";").filter(Boolean)
  for (const entry of entries) {
    const dir = entry.replace(/[\\/]+$/, "")
    // git.exe only: System32 has a bash.exe too (the WSL launcher).
    if (!existsSync(win32.join(dir, "git.exe"))) continue
    const lower = dir.toLowerCase().replaceAll("/", "\\")
    if (lower.endsWith("\\mingw64\\bin")) return win32.dirname(win32.dirname(dir))
    if (lower.endsWith("\\cmd") || lower.endsWith("\\bin")) return win32.dirname(dir)
  }
  return undefined
}

let cachedMounts: MsysMounts | undefined
function defaultMounts(): MsysMounts {
  if (!cachedMounts) {
    const root = gitForWindowsRoot()
    cachedMounts = root ? { tmp: tmpdir(), root } : { tmp: tmpdir() }
  }
  return cachedMounts
}

/**
 * The absolute paths a command word may mean, in the order to try them. On Windows a word that starts
 * with one "/" is a Git Bash path when the shell is bash, and the current drive's root otherwise; with
 * "auto" (the default: a plugin cannot see which shell OpenCode runs) both are tried, native first.
 */
export function pathsForWord(word: string, cwd: string | undefined, options: NamedFileOptions = {}): string[] {
  const platform = options.platform ?? process.platform
  const windows = platform === "win32"
  const path = windows ? win32 : posix
  const home = homedir()
  const expanded = word === "~" || word.startsWith("~/") || (windows && word.startsWith("~\\")) ? `${home}${word.slice(1)}` : word
  const native = (() => {
    if (path.isAbsolute(expanded)) return cwd && path.isAbsolute(cwd) ? path.resolve(cwd, expanded) : path.resolve(expanded)
    return cwd && path.isAbsolute(cwd) ? path.resolve(cwd, expanded) : undefined
  })()
  if (!windows) return native ? [native] : []
  const shell = options.windowsShell ?? "auto"
  const msys = shell === "powershell" ? undefined : msysToWindows(expanded, options.msys ?? defaultMounts())
  const translated = msys ? win32.resolve(msys) : undefined
  const ordered = shell === "bash" ? [translated, native] : [native, translated]
  return [...new Set(ordered.filter((item): item is string => !!item))]
}

/** The existing regular files a command names, resolved against its working folder. */
export async function findNamedFiles(
  command: string,
  cwd: string | undefined,
  options: NamedFileOptions | number = {},
): Promise<NamedFile[]> {
  const opts = typeof options === "number" ? { max: options } : options
  const max = opts.max ?? DEFAULT_MAX_OFFERED
  const platform = opts.platform ?? process.platform
  const seen = new Set<string>()
  const found: NamedFile[] = []
  for (const word of pathCandidates(windowsWords(command, platform, opts.windowsShell ?? "auto"))) {
    if (found.length >= max) break
    for (const path of pathsForWord(word, cwd, opts)) {
      if (seen.has(path)) break
      const info = await stat(path).catch(() => undefined)
      if (!info?.isFile()) continue
      seen.add(path)
      const withheld = mayHoldSecrets(path, info.mode, opts.secretPaths, platform)
      found.push({ path, bytes: info.size, ...(withheld ? { withheld: "may_hold_secrets" as const } : {}) })
      break
    }
  }
  return found
}

/** One page of a file, with the read tool's limits. A file with a NUL byte near its start is binary. */
export async function readPage(path: string): Promise<FilePage> {
  let handle
  try {
    handle = await open(path, "r")
    const buffer = Buffer.alloc(READ_MAX_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, READ_MAX_BYTES, 0)
    const info = await handle.stat()
    const head = buffer.subarray(0, bytesRead)
    if (head.subarray(0, BINARY_PROBE_BYTES).includes(0)) return { path, binary: true }
    let text = head.toString("utf8")
    let truncated = info.size > bytesRead
    // A cut inside a multi-byte character leaves a replacement character at the end; drop it.
    if (truncated) text = text.replace(/�$/, "")
    let lines = text.split("\n")
    if (truncated && lines.length > 1) lines = lines.slice(0, -1)
    if (lines.length > READ_MAX_LINES) {
      lines = lines.slice(0, READ_MAX_LINES)
      truncated = true
    }
    const shown = lines.map((line) => (line.length > READ_MAX_LINE_CHARS ? `${line.slice(0, READ_MAX_LINE_CHARS)}…` : line))
    return {
      path,
      text: shown.join("\n"),
      ...(truncated ? { truncated: { lines: shown.length, bytes: info.size } } : {}),
    }
  } catch (error) {
    return { path, error: error instanceof Error && "code" in error ? String((error as NodeJS.ErrnoException).code) : "unreadable" }
  } finally {
    await handle?.close()
  }
}

/**
 * The pages for a read verdict: only paths that were offered and not withheld, at most the offered
 * count. Anything else is refused by the verdict parser before this runs.
 */
export async function readOffered(paths: ReadonlyArray<string>, offered: ReadonlyArray<NamedFile>): Promise<FilePage[]> {
  const readable = new Map(offered.filter((file) => !file.withheld).map((file) => [file.path, file]))
  const unique = [...new Set(paths)].filter((path) => readable.has(path))
  return Promise.all(unique.map((path) => readPage(path)))
}

export function renderPages(pages: ReadonlyArray<FilePage>): string {
  return pages
    .map((page) => {
      if (page.error) return `--- ${page.path}: could not read (${page.error}) ---`
      if (page.binary) return `--- ${page.path}: binary file, not shown ---`
      const note = page.truncated
        ? ` (first ${page.truncated.lines} lines shown; the file has ${page.truncated.bytes} bytes)`
        : ""
      return `--- ${page.path}${note} ---\n${page.text}\n--- end of ${page.path} ---`
    })
    .join("\n\n")
}

export function pageBytes(pages: ReadonlyArray<FilePage>): number {
  return pages.reduce((sum, page) => sum + (page.text ? Buffer.byteLength(page.text) : 0), 0)
}

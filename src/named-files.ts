import { open, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, isAbsolute, resolve } from "node:path"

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
export function commandWords(command: string): string[] {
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
      if (quote === '"' && char === "\\" && index + 1 < command.length) {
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
    if (char === "\\" && index + 1 < command.length && command[index + 1] !== "\n") {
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
 * Files that may hold secrets are listed but never read: by folder (.ssh, .aws, .gnupg), by name
 * (.env files, keys, credentials, tokens, passwords, auth), and by mode: a file that only its owner
 * may read is treated as private, whatever its name.
 */
export function mayHoldSecrets(path: string, mode: number): boolean {
  if ((mode & 0o044) === 0) return true
  if (/(?:^|[\\/])(?:\.ssh|\.aws|\.gnupg|\.kube|\.docker|Keychains?)(?:[\\/]|$)/i.test(path)) return true
  const name = basename(path).toLowerCase()
  if (name === ".netrc" || name === ".pgpass" || name === ".npmrc" || name === ".pypirc") return true
  if (name.startsWith(".env") || name.endsWith(".env")) return true
  if (/^id_[a-z0-9]+/.test(name) || /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|gpg|asc)$/.test(name)) return true
  return name.split(/[._\-\s]+/).some((part) => SECRET_WORDS.has(part))
}

// Whole name parts only, so tokenizer.py and keyboard.sh stay readable while server-auth.json does not.
const SECRET_WORDS = new Set([
  "auth", "secret", "secrets", "token", "tokens", "password", "passwords", "passwd", "credential",
  "credentials", "creds", "private", "key", "keys", "apikey", "apikeys",
])

/** The existing regular files a command names, resolved against its working folder. */
export async function findNamedFiles(
  command: string,
  cwd: string | undefined,
  max: number = DEFAULT_MAX_OFFERED,
): Promise<NamedFile[]> {
  const home = homedir()
  const seen = new Set<string>()
  const found: NamedFile[] = []
  for (const word of pathCandidates(commandWords(command))) {
    if (found.length >= max) break
    let path = word === "~" || word.startsWith("~/") ? `${home}${word.slice(1)}` : word
    if (!isAbsolute(path)) {
      if (!cwd || !isAbsolute(cwd)) continue
      path = resolve(cwd, path)
    } else {
      path = resolve(path)
    }
    if (seen.has(path)) continue
    seen.add(path)
    const info = await stat(path).catch(() => undefined)
    if (!info?.isFile()) continue
    found.push({ path, bytes: info.size, ...(mayHoldSecrets(path, info.mode) ? { withheld: "may_hold_secrets" as const } : {}) })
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

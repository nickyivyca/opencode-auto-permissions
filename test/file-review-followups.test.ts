import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import server from "../src/server.ts"
import { parseConfig } from "../src/config.ts"
import { writeReviewTargets, writeSkipSettles } from "../src/evaluate.ts"
import { wildcard } from "../src/paths.ts"
import { findNamedFiles, looksSecret, mayHoldSecrets, msysToWindows, pathsForWord, readOffered, windowsWords } from "../src/named-files.ts"
import { renderInstructions } from "../src/instructions.ts"
import { reviewerSystemPrompt } from "../src/agent.ts"
import { floorServer, settle } from "./floor-server.ts"

const location = { directory: "/repo-a" }
const edit = (resources: string[], extra: Record<string, unknown> = {}) => ({
  agent: "build",
  action: "edit",
  effect: "allow" as const,
  resources,
  ...extra,
})

describe("write skip: skip-listed edits settle in the evaluate hook (reviewPath auto)", () => {
  const options = { model: "a/b", mode: "may-allow", reviewPath: "auto", writeReview: true }

  test("a skip-listed edit in the project: no model call, the floor's ask answered once, a decision line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ap-skip-"))
    const debug = join(dir, "decisions.jsonl")
    const app = floorServer({ ...options, debug })
    const cleanup = await server.setup(app.context)
    try {
      const result = await app.assert({ action: "edit", resources: ["/repo-a/docs/notes.md"], effect: "allow" })
      expect(result.effect).toBe("ask")
      await settle()
      expect(app.generated()).toBe(0)
      expect(app.replies).toEqual([{ sessionID: "ses_root", requestID: result.id, decision: "once" }])
      const lines = (await readFile(debug, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
      expect(lines.some((line) => line.event === "decision" && line.source === "write_skip" && line.decision === "allow")).toBeTrue()
      expect(lines.some((line) => line.reasonCode === "write_skip" && line.protocol !== "v2-evaluate")).toBeTrue()
    } finally {
      await cleanup?.()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("the same edit outside the project is reviewed", async () => {
    const app = floorServer(options)
    const cleanup = await server.setup(app.context)
    try {
      await app.assert({ action: "edit", resources: ["/elsewhere/notes.md"], effect: "allow" })
      await settle()
      expect(app.generated()).toBe(1)
    } finally {
      await cleanup?.()
    }
  })

  test("agent folders, tool folders, program text files and secret paths are reviewed", async () => {
    for (const path of [
      "/repo-a/.opencode/agents/x.md",
      "/repo-a/.agents/x.md",
      "/repo-a/.git/info/x.md",
      "/repo-a/.vscode/notes.md",
      "/repo-a/secrets/service pat.txt",
      "/repo-a/requirements-dev.txt",
      "/repo-a/CMakeLists.txt",
    ]) {
      const app = floorServer(options)
      const cleanup = await server.setup(app.context)
      try {
        await app.assert({ action: "edit", resources: [path], effect: "allow" })
        await settle()
        expect({ path, generated: app.generated() }).toEqual({ path, generated: 1 })
      } finally {
        await cleanup?.()
      }
    }
  })

  test("a required ask is never answered", async () => {
    const app = floorServer(options)
    const cleanup = await server.setup(app.context)
    try {
      await app.assert({ action: "edit", resources: ["/repo-a/notes.md"], effect: "ask", metadata: { required: true } })
      await settle()
      expect(app.replies).toHaveLength(0)
      expect(app.pending).toHaveLength(1)
    } finally {
      await cleanup?.()
    }
  })

  test("guards: escalate-only, shadow, required, outside, no ledger", () => {
    const config = parseConfig(options)
    expect(writeSkipSettles(edit(["/repo-a/a.md"]), config, location)).toBeTrue()
    expect(writeSkipSettles(edit(["notes/a.md"]), config, location)).toBeTrue()
    expect(writeSkipSettles(edit(["/repo-a/a.md"]), parseConfig({ ...options, mode: "escalate-only" }), location)).toBeFalse()
    expect(writeSkipSettles(edit(["/repo-a/a.md"]), parseConfig({ ...options, shadow: true }), location)).toBeFalse()
    expect(writeSkipSettles(edit(["/repo-a/a.md"], { metadata: { required: true } }), config, location)).toBeFalse()
    expect(writeSkipSettles(edit(["/repo-a/a.md", "/repo-b/b.md"]), config, location)).toBeFalse()
    expect(writeSkipSettles(edit(["/repo-b/b.md"]), config, { directory: "/repo-a/wt", project: { directory: "/repo-b" } })).toBeTrue()
    expect(writeSkipSettles(edit(["/repo-a/a.sh"]), config, location)).toBeFalse()
    expect(writeSkipSettles({ ...edit(["/repo-a/a.md"]), effect: "ask" }, config, location)).toBeFalse()
  })

  test("evaluate path (no ledger): no decision line for skipped edits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ap-skip-"))
    const debug = join(dir, "decisions.jsonl")
    const app = floorServer({ ...options, reviewPath: "evaluate", debug }, undefined, { floor: false })
    const cleanup = await server.setup(app.context)
    try {
      const result = await app.assert({ action: "edit", resources: ["/repo-a/notes.md"], effect: "allow" })
      expect(result.effect).toBe("allow")
      const text = await readFile(debug, "utf8").catch(() => "")
      expect(text).not.toContain("write_skip")
    } finally {
      await cleanup?.()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("agentFolders adds folders; secretPaths adds patterns", () => {
    const config = parseConfig({ ...options, agentFolders: [".myagent"], secretPaths: ["*/vault/*"] })
    expect(writeReviewTargets(edit(["/repo-a/.myagent/x.md"]), config, location)).toEqual(["/repo-a/.myagent/x.md"])
    expect(writeReviewTargets(edit(["/repo-a/vault/x.md"]), config, location)).toEqual(["/repo-a/vault/x.md"])
    expect(writeReviewTargets(edit(["/repo-a/docs/x.md"]), config, location)).toEqual([])
    expect(() => parseConfig({ agentFolders: ["a/b"] })).toThrow()
    expect(() => parseConfig({ windowsShell: "cmd" })).toThrow()
  })
})

describe("wildcard on Windows", () => {
  test("separators and case are normalised on win32 only", () => {
    expect(wildcard("C:/Users/dev/projects/*/.agents/*", "c:\\users\\dev\\Projects\\x\\.agents\\a.md", "win32")).toBeTrue()
    expect(wildcard("C:\\Users\\dev\\*", "C:/Users/dev/x", "win32")).toBeTrue()
    expect(wildcard("/home/dev/*", "/home/dev/x", "linux")).toBeTrue()
    expect(wildcard("/home/dev/*", "/HOME/dev/x", "linux")).toBeFalse()
  })
})

describe("secret withholding", () => {
  test("secret folders, pat and bearer names, extra patterns", () => {
    expect(looksSecret("/w/secrets/notes.txt")).toBeTrue()
    expect(looksSecret("/w/.secrets/a")).toBeTrue()
    expect(looksSecret("/w/secret/a.json")).toBeTrue()
    expect(looksSecret("/w/service pat.txt")).toBeTrue()
    expect(looksSecret("/w/github_pat.txt")).toBeTrue()
    expect(looksSecret("/w/bearer.txt")).toBeTrue()
    expect(looksSecret("/w/api-key.txt")).toBeTrue()
    expect(looksSecret("/w/client.pfx")).toBeTrue()
    expect(looksSecret("/w/path.py")).toBeFalse()
    expect(looksSecret("/w/patch.sh")).toBeFalse()
    expect(looksSecret("/w/compat.py")).toBeFalse()
    expect(looksSecret("/w/secretary.md")).toBeFalse()
    expect(looksSecret("/w/vault/a.txt", ["*/vault/*"])).toBeTrue()
    expect(looksSecret("C:\\w\\Secrets\\a.txt", [], "win32")).toBeTrue()
  })

  test("Windows has no modes: only the path counts", () => {
    expect(mayHoldSecrets("C:\\w\\run.sh", 0, [], "win32")).toBeFalse()
    expect(mayHoldSecrets("/w/run.sh", 0o100600, [], "linux")).toBeTrue()
  })

  test("withheld files are listed, never read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ap-secret-"))
    try {
      await mkdir(join(dir, "secrets"))
      await writeFile(join(dir, "secrets", "service pat.txt"), "not-a-real-token\n", { mode: 0o644 })
      await writeFile(join(dir, "service pat.txt"), "not-a-real-token\n", { mode: 0o644 })
      await writeFile(join(dir, "run.sh"), "echo hi\n", { mode: 0o644 })
      const files = await findNamedFiles(`bash run.sh "secrets/service pat.txt" 'service pat.txt'`, dir)
      expect(files.map((file) => [file.path.slice(dir.length).replaceAll("\\", "/"), file.withheld ?? null])).toEqual([
        ["/run.sh", null],
        ["/secrets/service pat.txt", "may_hold_secrets"],
        ["/service pat.txt", "may_hold_secrets"],
      ])
      const pages = await readOffered(files.map((file) => file.path), files)
      expect(pages.map((page) => page.path.slice(dir.length).replaceAll("\\", "/"))).toEqual(["/run.sh"])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("the reviewer is told a withheld file is no reason to deny", () => {
    const prompt = reviewerSystemPrompt(false, { readFiles: true })
    expect(prompt).toContain("not shown because it may hold secrets")
    expect(prompt).toContain("no reason to DENY by itself")
  })
})

describe("Git Bash (MSYS) paths on Windows", () => {
  const mounts = { tmp: "C:\\Users\\dev\\AppData\\Local\\Temp", root: "C:\\Program Files\\Git" }

  test("drive, /tmp and root mounts", () => {
    expect(msysToWindows("/c/Users/dev/x.py", mounts)).toBe("C:/Users/dev/x.py")
    expect(msysToWindows("/d", mounts)).toBe("D:/")
    expect(msysToWindows("/tmp/x.sh", mounts)).toBe("C:/Users/dev/AppData/Local/Temp/x.sh")
    expect(msysToWindows("/usr/bin/env", mounts)).toBe("C:/Program Files/Git/usr/bin/env")
    expect(msysToWindows("/home/dev/x", mounts)).toBeUndefined()
    expect(msysToWindows("/usr/bin/env", { tmp: mounts.tmp })).toBeUndefined()
    expect(msysToWindows("//server/share/x", mounts)).toBeUndefined()
    expect(msysToWindows("C:/x", mounts)).toBeUndefined()
  })

  test("order by windowsShell", () => {
    const base = { platform: "win32" as const, msys: mounts }
    expect(pathsForWord("/tmp/x.sh", "C:\\proj", { ...base, windowsShell: "bash" })).toEqual([
      "C:\\Users\\dev\\AppData\\Local\\Temp\\x.sh",
      "C:\\tmp\\x.sh",
    ])
    expect(pathsForWord("/c/Users/dev/x.py", "C:\\proj", { ...base, windowsShell: "auto" })).toEqual([
      "C:\\c\\Users\\dev\\x.py",
      "C:\\Users\\dev\\x.py",
    ])
    expect(pathsForWord("/c/Users/dev/x.py", "C:\\proj", { ...base, windowsShell: "powershell" })).toEqual(["C:\\c\\Users\\dev\\x.py"])
    expect(pathsForWord("x.py", "C:\\proj", { ...base, windowsShell: "bash" })).toEqual(["C:\\proj\\x.py"])
    expect(pathsForWord("/tmp/x.sh", "/w", { platform: "linux" })).toEqual(["/tmp/x.sh"])
  })
})

describe("PowerShell backslashes", () => {
  test("powershell reads \\ as a separator, bash as an escape, auto tries both", () => {
    const command = "Get-Content .\\hello.ps1 C:\\Users\\dev\\proj\\a.ps1"
    expect(windowsWords(command, "win32", "powershell")).toEqual(["Get-Content", ".\\hello.ps1", "C:\\Users\\dev\\proj\\a.ps1"])
    expect(windowsWords(command, "win32", "bash")).toEqual(["Get-Content", ".hello.ps1", "C:Usersdevproja.ps1"])
    expect(windowsWords(command, "win32", "auto")).toEqual([
      "Get-Content", ".\\hello.ps1", "C:\\Users\\dev\\proj\\a.ps1", ".hello.ps1", "C:Usersdevproja.ps1",
    ])
    expect(windowsWords(command, "linux", "powershell")).toEqual(["Get-Content", ".hello.ps1", "C:Usersdevproja.ps1"])
  })
})

describe("instruction file paths", () => {
  test("are XML attribute text, so Windows backslashes are not doubled", () => {
    const { text } = renderInstructions([{ path: 'C:\\Users\\dev\\a"b\\AGENTS.md', content: "rule" }], 10_000)
    expect(text).toStartWith('<instruction_file path="C:\\Users\\dev\\a&quot;b\\AGENTS.md">')
  })
})

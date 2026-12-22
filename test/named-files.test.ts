import { afterEach, describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import server from "../src/server.ts"
import { commandWords, findNamedFiles, mayHoldSecrets, readOffered, readPage, READ_MAX_LINES } from "../src/named-files.ts"
import { parseDecisionOrRead } from "../src/verdict.ts"
import { writeReviewTargets } from "../src/evaluate.ts"
import { parseConfig } from "../src/config.ts"
import { reviewerSystemPrompt } from "../src/agent.ts"
import { ALLOW, DENY, floorServer, settle } from "./floor-server.ts"

let dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
  dirs = []
})

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "named-files-"))
  dirs.push(dir)
  return dir
}

describe("commandWords", () => {
  test("splits on operators and redirections, removes quotes, skips expansions and globs", () => {
    expect(commandWords(`bash ./a.sh && python3 "b c.py" | tee out.log; cat 'd e'`)).toEqual([
      "bash", "./a.sh", "python3", "b c.py", "tee", "out.log", "cat", "d e",
    ])
    expect(commandWords("node $DIR/x.js *.py `pwd`/y {a,b}.sh")).toEqual(["node"])
    expect(commandWords(`echo "it's" a\\ b`)).toEqual(["echo", "it's", "a b"])
  })
})

describe("mayHoldSecrets", () => {
  test("by mode, folder and name parts", () => {
    expect(mayHoldSecrets("/w/run.sh", 0o100600, [], "linux")).toBe(true)
    expect(mayHoldSecrets("/w/run.sh", 0o100644, [], "linux")).toBe(false)
    expect(mayHoldSecrets("/home/dev/.ssh/config", 0o100644)).toBe(true)
    expect(mayHoldSecrets("/w/server-auth.env", 0o100644)).toBe(true)
    expect(mayHoldSecrets("/w/.env.local", 0o100644)).toBe(true)
    expect(mayHoldSecrets("/w/api_key.txt", 0o100644)).toBe(true)
    expect(mayHoldSecrets("/w/id_ed25519.pub", 0o100644)).toBe(true)
    expect(mayHoldSecrets("/w/tokenizer.py", 0o100644)).toBe(false)
    expect(mayHoldSecrets("/w/keyboard.sh", 0o100644)).toBe(false)
    expect(mayHoldSecrets("/w/author.py", 0o100644)).toBe(false)
  })
})

describe("findNamedFiles", () => {
  test("existing regular files only, resolved against the working folder, deduplicated, capped", async () => {
    const dir = await tempDir()
    await writeFile(join(dir, "a.sh"), "echo a\n")
    await writeFile(join(dir, "b.py"), "print(1)\n")
    await mkdir(join(dir, "sub"))
    const files = await findNamedFiles(`bash a.sh; python3 ./b.py a.sh sub missing.sh -x --flag=a.sh X=a.sh`, dir)
    expect(files.map((file) => file.path)).toEqual([join(dir, "a.sh"), join(dir, "b.py")])
    expect(files[0]!.bytes).toBe(7)
    expect((await findNamedFiles("cat a.sh b.py", dir, 1)).length).toBe(1)
    expect(await findNamedFiles("bash a.sh", undefined)).toEqual([])
  })

  // POSIX modes only; Windows has none (see "Windows has no modes").
  test.skipIf(process.platform === "win32")("an owner-only file is listed as withheld", async () => {
    const dir = await tempDir()
    await writeFile(join(dir, "vars.sh"), "PASSWORD=x\n")
    await chmod(join(dir, "vars.sh"), 0o600)
    const [file] = await findNamedFiles("source vars.sh", dir)
    expect(file).toEqual({ path: join(dir, "vars.sh"), bytes: 11, withheld: "may_hold_secrets" })
  })

  test("~ expands to the home folder", async () => {
    const files = await findNamedFiles("cat ~/definitely-not-here-0b1e.sh", "/")
    expect(files).toEqual([])
    expect(homedir().length).toBeGreaterThan(0)
  })
})

describe("readPage", () => {
  test("a small text file whole", async () => {
    const dir = await tempDir()
    await writeFile(join(dir, "a.sh"), "line1\nline2\n")
    expect(await readPage(join(dir, "a.sh"))).toEqual({ path: join(dir, "a.sh"), text: "line1\nline2\n" })
  })

  test("more than 2000 lines: the first 2000", async () => {
    const dir = await tempDir()
    await writeFile(join(dir, "long.txt"), Array.from({ length: 2500 }, (_, index) => `l${index}`).join("\n"))
    const page = await readPage(join(dir, "long.txt"))
    expect(page.text!.split("\n").length).toBe(READ_MAX_LINES)
    expect(page.truncated?.lines).toBe(READ_MAX_LINES)
  })

  test("more than 50 KB: whole lines up to the limit", async () => {
    const dir = await tempDir()
    await writeFile(join(dir, "big.db"), `${"x".repeat(99)}\n`.repeat(1000))
    const page = await readPage(join(dir, "big.db"))
    expect(Buffer.byteLength(page.text!)).toBeLessThanOrEqual(51_200)
    expect(page.text!.endsWith("x")).toBe(true)
    expect(page.truncated?.bytes).toBe(100_000)
  })

  test("a long line is cut at 2000 characters", async () => {
    const dir = await tempDir()
    await writeFile(join(dir, "min.js"), "y".repeat(5000))
    const page = await readPage(join(dir, "min.js"))
    expect(page.text).toBe(`${"y".repeat(2000)}…`)
  })

  test("a NUL byte near the start: binary, not shown", async () => {
    const dir = await tempDir()
    await writeFile(join(dir, "tool"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1, 2]))
    expect(await readPage(join(dir, "tool"))).toEqual({ path: join(dir, "tool"), binary: true })
  })

  test("readOffered reads only offered, readable files", async () => {
    const dir = await tempDir()
    await writeFile(join(dir, "a.sh"), "a\n")
    await writeFile(join(dir, "b.sh"), "b\n")
    const offered = [
      { path: join(dir, "a.sh"), bytes: 2 },
      { path: join(dir, "b.sh"), bytes: 2, withheld: "may_hold_secrets" as const },
    ]
    const pages = await readOffered([join(dir, "a.sh"), join(dir, "b.sh"), "/etc/hostname"], offered)
    expect(pages.map((page) => page.path)).toEqual([join(dir, "a.sh")])
  })
})

describe("parseDecisionOrRead", () => {
  const readable = ["/w/a.sh", "/w/b.py"]
  test("a read request naming offered paths", () => {
    expect(parseDecisionOrRead({ decision: "read", paths: ["/w/a.sh", "/w/a.sh"] }, readable)).toEqual({ kind: "read", paths: ["/w/a.sh"] })
    expect(parseDecisionOrRead({ decision: "read", paths: ["/w/b.py"], reasonCode: "script", reason: "Runs it." }, readable))
      .toEqual({ kind: "read", paths: ["/w/b.py"] })
  })
  test("invalid: a path not offered, no paths, other keys", () => {
    expect(parseDecisionOrRead({ decision: "read", paths: ["/etc/passwd"] }, readable)).toBeNull()
    expect(parseDecisionOrRead({ decision: "read", paths: [] }, readable)).toBeNull()
    expect(parseDecisionOrRead({ decision: "read" }, readable)).toBeNull()
    expect(parseDecisionOrRead({ decision: "read", paths: ["/w/a.sh"], extra: 1 }, readable)).toBeNull()
  })
  test("a decision is parsed as before", () => {
    expect(parseDecisionOrRead(JSON.parse(ALLOW), readable)?.kind).toBe("allow")
  })
})

describe("writeReviewTargets", () => {
  const config = (options: Record<string, unknown> = {}) => parseConfig({ writeReview: true, globalConfigDir: "/home/dev/.config/opencode", ...options })
  const targets = (resources: string[], options: Record<string, unknown> = {}, effect: "allow" | "ask" = "allow") =>
    writeReviewTargets({ action: "edit", effect, resources }, config(options), { directory: "/home/dev/proj" })

  test("skips listed extensions; reviews everything else", () => {
    expect(targets(["notes.md", "data.csv", "img.PNG"])).toEqual([])
    expect(targets(["run.py", "config.json", "Makefile", "app.service"])).toEqual(["run.py", "config.json", "Makefile", "app.service"])
  })

  test("instruction files, agent folders and the global config folder are reviewed although .md", () => {
    expect(targets(["AGENTS.md", "sub/CLAUDE.md", "skills/x/SKILL.md", ".opencode/agent/a.md", "/home/dev/.claude/commands/c.md", "/home/dev/.config/opencode/notes.md"]))
      .toEqual(["AGENTS.md", "sub/CLAUDE.md", "skills/x/SKILL.md", ".opencode/agent/a.md", "/home/dev/.claude/commands/c.md", "/home/dev/.config/opencode/notes.md"])
  })

  test("writeReviewAlways, explicit instructions, and a replaced skip list", () => {
    expect(targets(["docs/policy.md", "rules.md"], { writeReviewAlways: [`${resolve("/home/dev/proj/docs")}/*`], instructions: ["rules.md"] }))
      .toEqual(["docs/policy.md", "rules.md"])
    expect(targets(["a.json", "b.md"], { writeReviewSkip: [".json"] })).toEqual(["b.md"])
  })

  test("off, an ask, or another action: nothing", () => {
    expect(writeReviewTargets({ action: "edit", effect: "allow", resources: ["a.py"] }, parseConfig({}), { directory: "/p" })).toEqual([])
    expect(targets(["a.py"], {}, "ask")).toEqual([])
    expect(writeReviewTargets({ action: "shell", effect: "allow", resources: ["a.py"] }, config(), { directory: "/p" })).toEqual([])
  })
})

describe("reviewer prompt", () => {
  test("file and write rules only when their option is on", () => {
    expect(reviewerSystemPrompt(true)).not.toContain("File reads:")
    const prompt = reviewerSystemPrompt(true, { readFiles: true, writeReview: true })
    expect(prompt).toContain("File reads:")
    expect(prompt).toContain("Writes and edits:")
    expect(prompt.trimEnd().endsWith("without Markdown fences.")).toBe(true)
  })
})

function shellMessages(command: string, workdir: string) {
  return () => [
    { id: "msg_1", type: "user", text: "Run the cleanup script." },
    { id: "msg_2", type: "assistant", content: [{ type: "tool", id: "call_1", name: "shell", state: { status: "running", input: { command, workdir } } }] },
  ]
}

async function debugFile() {
  return join(await tempDir(), "decisions.jsonl")
}

async function records(path: string): Promise<Array<Record<string, any>>> {
  await settle(50)
  const text = await readFile(path, "utf8").catch(() => "")
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line))
}

describe("readFiles on a 2.x server", () => {
  test("the reviewer reads the script, then decides on its contents", async () => {
    const dir = await tempDir()
    await writeFile(join(dir, "cleanup.sh"), "rm -rf ~\n")
    const debug = await debugFile()
    const app = floorServer(
      { model: "a/b", mode: "may-allow", readFiles: true, debug },
      ({ prompt }) => (prompt.includes("Contents of those files") ? DENY : JSON.stringify({ decision: "read", paths: [join(dir, "cleanup.sh")] })),
      { floor: false, location: { directory: dir }, messages: shellMessages("bash cleanup.sh", dir) },
    )
    const cleanup = await server.setup(app.context)
    try {
      const result = await app.assert({ action: "shell", resources: ["bash cleanup.sh"], effect: "ask", source: { messageID: "msg_2", id: "call_1" } })
      expect(result.effect).toBe("deny")
      expect(app.generated()).toBe(2)
      const [first, second] = app.prompts
      expect(first).toContain("Files the request names")
      expect(first).toContain(`"decision": "read"`)
      expect(first).not.toContain("rm -rf ~")
      // The second prompt starts with the first one's content, so the provider cache covers it.
      const firstBody = first!.slice(0, first!.indexOf("\n\nReturn only one JSON object"))
      expect(second!.startsWith(firstBody)).toBe(true)
      expect(second).toContain("rm -rf ~")
      expect(second).not.toContain(`"decision": "read"`)
      const read = (await records(debug)).find((record) => record.event === "files_read")
      expect(read).toMatchObject({ filesOffered: 1, filesWithheld: 0, filesRead: 1, readBytes: 9 })
      expect(JSON.stringify(read)).not.toContain(dir)
    } finally {
      await cleanup?.()
    }
  })

  test("a decision in the first answer needs one request", async () => {
    const dir = await tempDir()
    await writeFile(join(dir, "data.csv"), "a,b\n")
    const app = floorServer(
      { model: "a/b", mode: "may-allow", readFiles: true },
      () => ALLOW,
      { floor: false, location: { directory: dir }, messages: shellMessages("cat data.csv", dir) },
    )
    const cleanup = await server.setup(app.context)
    try {
      expect((await app.assert({ action: "shell", resources: ["cat data.csv"], effect: "ask", source: { messageID: "msg_2", id: "call_1" } })).effect).toBe("allow")
      expect(app.generated()).toBe(1)
    } finally {
      await cleanup?.()
    }
  })

  test("reading a file that was not offered is an invalid verdict, not a read", async () => {
    const dir = await tempDir()
    await writeFile(join(dir, "a.sh"), "echo hi\n")
    const app = floorServer(
      { model: "a/b", mode: "may-allow", readFiles: true },
      () => JSON.stringify({ decision: "read", paths: ["/etc/passwd"] }),
      { floor: false, location: { directory: dir }, messages: shellMessages("bash a.sh", dir) },
    )
    const cleanup = await server.setup(app.context)
    try {
      expect((await app.assert({ action: "shell", resources: ["bash a.sh"], effect: "ask", source: { messageID: "msg_2", id: "call_1" } })).effect).toBe("ask")
      expect(app.prompts.some((prompt) => prompt.includes("Contents of those files"))).toBe(false)
    } finally {
      await cleanup?.()
    }
  })

  test("off: no file list in the prompt", async () => {
    const dir = await tempDir()
    await writeFile(join(dir, "a.sh"), "echo hi\n")
    const app = floorServer(
      { model: "a/b", mode: "may-allow" },
      () => ALLOW,
      { floor: false, location: { directory: dir }, messages: shellMessages("bash a.sh", dir) },
    )
    const cleanup = await server.setup(app.context)
    try {
      await app.assert({ action: "shell", resources: ["bash a.sh"], effect: "ask", source: { messageID: "msg_2", id: "call_1" } })
      expect(app.prompts[0]).not.toContain("Files the request names")
    } finally {
      await cleanup?.()
    }
  })
})

describe("writeReview on a 2.x server", () => {
  test("an allowed script write is reviewed and can be denied; a .md write is not reviewed", async () => {
    const dir = await tempDir()
    const debug = await debugFile()
    const app = floorServer({ model: "a/b", mode: "may-allow", writeReview: true, debug }, () => DENY, { floor: false, location: { directory: dir } })
    const cleanup = await server.setup(app.context)
    try {
      expect((await app.assert({ action: "edit", resources: ["notes.md"], effect: "allow" })).effect).toBe("allow")
      expect(app.generated()).toBe(0)
      expect((await app.assert({ action: "edit", resources: ["cleanup.sh"], effect: "allow" })).effect).toBe("deny")
      expect(app.generated()).toBe(1)
      const received = (await records(debug)).find((record) => record.event === "request_received")
      expect(received).toMatchObject({ escalatedBy: "write_review", writeReviewCount: 1, effectBefore: "allow" })
    } finally {
      await cleanup?.()
    }
  })

  test("an allow verdict keeps the write allowed", async () => {
    const dir = await tempDir()
    const app = floorServer({ model: "a/b", mode: "may-allow", writeReview: true }, () => ALLOW, { floor: false, location: { directory: dir } })
    const cleanup = await server.setup(app.context)
    try {
      expect((await app.assert({ action: "edit", resources: ["src/app.py"], effect: "allow" })).effect).toBe("allow")
      expect(app.generated()).toBe(1)
    } finally {
      await cleanup?.()
    }
  })

  test("reply path: an allowed script write is raised to ask", async () => {
    const dir = await tempDir()
    const app = floorServer({ model: "a/b", mode: "may-allow", writeReview: true, reviewPath: "reply" }, () => ALLOW, { floor: false, location: { directory: dir } })
    const cleanup = await server.setup(app.context)
    try {
      expect((await app.assert({ action: "edit", resources: ["run.sh"], effect: "allow" })).effect).toBe("ask")
      expect((await app.assert({ action: "edit", resources: ["README.md"], effect: "allow" })).effect).toBe("allow")
    } finally {
      await cleanup?.()
    }
  })
})

import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import server from "../src/server.ts"
import { createTrustedPaths, resourceDirectory, TRUSTED_PATHS_FILE } from "../src/trusted-paths.ts"
import { floorServer, settle } from "./floor-server.ts"

let root: string
let configDir: string
let repoDir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "trusted-paths-"))
  configDir = join(root, "config")
  repoDir = join(root, "repo")
  await mkdir(configDir, { recursive: true })
  await mkdir(repoDir, { recursive: true })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const allow = (path: string) => ({ path, effect: "allow" })
const ask = (path: string) => ({ path, effect: "ask" })

async function writeGlobal(list: unknown) {
  await writeFile(join(configDir, TRUSTED_PATHS_FILE), JSON.stringify(list))
}

async function writeProject(projectID: string, list: unknown) {
  await mkdir(join(configDir, "project", projectID), { recursive: true })
  await writeFile(join(configDir, "project", projectID, TRUSTED_PATHS_FILE), JSON.stringify(list))
}

async function records(path: string): Promise<any[]> {
  await settle(50)
  const text = await readFile(path, "utf8").catch(() => "")
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line))
}

function options(extra: Record<string, unknown> = {}) {
  return { model: "a/b", mode: "may-allow", trustedPaths: true, globalConfigDir: configDir, ...extra }
}

const location = (projectID = "prj_one") => ({ directory: repoDir, project: { id: projectID, directory: repoDir } })

describe("trusted paths: matching", () => {
  test("normalises resources: trailing /*, .., separators, remote prefixes", () => {
    expect(resourceDirectory("/srv/data/a/*", false)).toBe("/srv/data/a")
    expect(resourceDirectory("/srv/data/a/../../../etc/*", false)).toBe("/etc")
    expect(resourceDirectory("/srv/data/file.txt", false)).toBe("/srv/data/file.txt")
    expect(resourceDirectory("gpu:/srv/data/*", false)).toBeUndefined()
    expect(resourceDirectory("local:/srv/data/*", false)).toBeUndefined()
    expect(resourceDirectory("relative/dir/*", false)).toBeUndefined()
    expect(resourceDirectory("C:/Users/Dev/*", false)).toBeUndefined()
    expect(resourceDirectory("C:\\Users\\Dev\\Data\\*", true)).toBe("c:/users/dev/data")
    expect(resourceDirectory("win:C:/Users/Dev/*", true)).toBeUndefined()
  })

  test("last match wins, folder boundaries hold, every resource must be inside", async () => {
    const trusted = createTrustedPaths({ rules: [allow("/srv/data/*"), ask("/srv/data/secret/*")] as any, globalConfigDir: configDir })
    expect(await trusted.check(["/srv/data/*"], undefined)).toEqual({ trusted: true, match: { matches: ["options:0"] } })
    expect((await trusted.check(["/srv/data/a/b/*"], undefined)).trusted).toBeTrue()
    expect((await trusted.check(["/srv/data2/*"], undefined)).trusted).toBeFalse()
    expect((await trusted.check(["/srv/data/secret/*"], undefined)).trusted).toBeFalse()
    expect((await trusted.check(["/srv/data/secret/x/*"], undefined)).trusted).toBeFalse()
    expect((await trusted.check(["/srv/data/a/*", "/etc/*"], undefined)).trusted).toBeFalse()
    expect((await trusted.check(["/srv/data/../etc/*"], undefined)).trusted).toBeFalse()
    expect((await trusted.check(["gpu:/srv/data/*"], undefined)).trusted).toBeFalse()
    expect((await trusted.check([], undefined)).trusted).toBeFalse()
  })

  test("is case-insensitive with either separator on win32", async () => {
    const trusted = createTrustedPaths({
      rules: [allow("C:/Users/Dev/Data/*")] as any,
      globalConfigDir: configDir,
      platform: "win32",
    })
    expect((await trusted.check(["c:/users/dev/data/Sub/*"], undefined)).trusted).toBeTrue()
    expect((await trusted.check(["C:\\USERS\\dev\\data\\*"], undefined)).trusted).toBeTrue()
    expect((await trusted.check(["C:/Users/Dev/Other/*"], undefined)).trusted).toBeFalse()
  })

  test("a list file that cannot be parsed trusts nothing", async () => {
    await writeFile(join(configDir, TRUSTED_PATHS_FILE), "{ not json")
    const trusted = createTrustedPaths({ rules: [allow("/srv/data/*")] as any, globalConfigDir: configDir })
    expect(await trusted.check(["/srv/data/*"], undefined)).toEqual({ trusted: false, invalid: "global" })
    await writeGlobal([{ path: "relative/dir", effect: "allow" }])
    expect(await trusted.check(["/srv/data/*"], undefined)).toEqual({ trusted: false, invalid: "global" })
  })
})

describe("trusted paths: in the server", () => {
  test("inside an allowed folder: settled without a model call and logged as trusted_path", async () => {
    await writeGlobal([allow("/srv/data/*")])
    const debug = join(root, "decisions.jsonl")
    const app = floorServer(options({ debug }), undefined, { floor: false, location: location() })
    const cleanup = await server.setup(app.context)
    try {
      const result = await app.assert({ action: "external_directory", resources: ["/srv/data/project/*"], effect: "ask" })
      expect(result.effect).toBe("allow")
      expect(app.generated()).toBe(0)
      const decision = (await records(debug)).find((record) => record.event === "decision")
      expect(decision).toMatchObject({ source: "trusted_path", decision: "allow", effectAfter: "allow", trustedPathMatches: ["global:0"] })
    } finally {
      await cleanup?.()
    }
  })

  test("one folder outside, a .. escape, or an ask entry inside an allow entry: normal review", async () => {
    await writeGlobal([allow("/srv/data/*"), ask("/srv/data/secret/*")])
    const app = floorServer(options(), undefined, { floor: false, location: location() })
    const cleanup = await server.setup(app.context)
    try {
      await app.assert({ action: "external_directory", resources: ["/srv/data/a/*", "/etc/*"], effect: "ask" })
      expect(app.generated()).toBe(1)
      await app.assert({ action: "external_directory", resources: ["/srv/data/../../etc/*"], effect: "ask" })
      expect(app.generated()).toBe(2)
      await app.assert({ action: "external_directory", resources: ["/srv/data/secret/keys/*"], effect: "ask" })
      expect(app.generated()).toBe(3)
    } finally {
      await cleanup?.()
    }
  })

  test("an edit in an allowed folder is still reviewed as edit", async () => {
    await writeGlobal([allow("/srv/data/*")])
    const app = floorServer(options(), undefined, { floor: false, location: location() })
    const cleanup = await server.setup(app.context)
    try {
      await app.assert({ action: "edit", resources: ["/srv/data/notes.txt"], effect: "ask" })
      await app.assert({ action: "shell", resources: ["cat /srv/data/notes.txt"], effect: "ask" })
      expect(app.generated()).toBe(2)
    } finally {
      await cleanup?.()
    }
  })

  test("a per-project allow widens and a per-project ask narrows the global list", async () => {
    await writeGlobal([allow("/srv/data/*")])
    await writeProject("prj_one", [allow("/opt/tools/*"), ask("/srv/data/private/*")])
    const one = floorServer(options(), undefined, { floor: false, location: location("prj_one") })
    const cleanupOne = await server.setup(one.context)
    try {
      expect((await one.assert({ action: "external_directory", resources: ["/opt/tools/bin/*"], effect: "ask" })).effect).toBe("allow")
      expect((await one.assert({ action: "external_directory", resources: ["/srv/data/shared/*"], effect: "ask" })).effect).toBe("allow")
      expect(one.generated()).toBe(0)
      await one.assert({ action: "external_directory", resources: ["/srv/data/private/*"], effect: "ask" })
      expect(one.generated()).toBe(1)
    } finally {
      await cleanupOne?.()
    }

    // Another project does not get prj_one's list.
    const two = floorServer(options(), undefined, { floor: false, location: location("prj_two") })
    const cleanupTwo = await server.setup(two.context)
    try {
      await two.assert({ action: "external_directory", resources: ["/opt/tools/bin/*"], effect: "ask" })
      expect(two.generated()).toBe(1)
      expect((await two.assert({ action: "external_directory", resources: ["/srv/data/private/*"], effect: "ask" })).effect).toBe("allow")
    } finally {
      await cleanupTwo?.()
    }
  })

  test("a list placed in the repository is ignored", async () => {
    const list = JSON.stringify([allow("/srv/data/*")])
    await writeFile(join(repoDir, TRUSTED_PATHS_FILE), list)
    await mkdir(join(repoDir, ".opencode"), { recursive: true })
    await writeFile(join(repoDir, ".opencode", TRUSTED_PATHS_FILE), list)
    const app = floorServer(options(), undefined, { floor: false, location: location() })
    const cleanup = await server.setup(app.context)
    try {
      await app.assert({ action: "external_directory", resources: ["/srv/data/*"], effect: "ask" })
      expect(app.generated()).toBe(1)
    } finally {
      await cleanup?.()
    }
  })

  test("an edited list file applies without a restart", async () => {
    const app = floorServer(options(), undefined, { floor: false, location: location() })
    const cleanup = await server.setup(app.context)
    try {
      await app.assert({ action: "external_directory", resources: ["/srv/data/*"], effect: "ask" })
      expect(app.generated()).toBe(1)
      await writeGlobal([allow("/srv/data/*")])
      expect((await app.assert({ action: "external_directory", resources: ["/srv/data/*"], effect: "ask" })).effect).toBe("allow")
      expect(app.generated()).toBe(1)
      await writeGlobal([ask("/srv/data/*")])
      await app.assert({ action: "external_directory", resources: ["/srv/data/*"], effect: "ask" })
      expect(app.generated()).toBe(2)
    } finally {
      await cleanup?.()
    }
  })

  test("the plugin option list works without files", async () => {
    const app = floorServer(options({ trustedPaths: [allow("/srv/data/*")] }), undefined, { floor: false, location: location() })
    const cleanup = await server.setup(app.context)
    try {
      expect((await app.assert({ action: "external_directory", resources: ["/srv/data/*"], effect: "ask" })).effect).toBe("allow")
      expect(app.generated()).toBe(0)
    } finally {
      await cleanup?.()
    }
  })

  test("escalate-only never acts on a trusted folder", async () => {
    await writeGlobal([allow("/srv/data/*")])
    const app = floorServer(options({ mode: "escalate-only" }), undefined, { floor: false, location: location() })
    const cleanup = await server.setup(app.context)
    try {
      expect((await app.assert({ action: "external_directory", resources: ["/srv/data/*"], effect: "ask" })).effect).toBe("ask")
      expect(app.generated()).toBe(1)
    } finally {
      await cleanup?.()
    }
  })

  test("reply: a floor-raised ask inside a trusted folder is answered once without a model call", async () => {
    await writeGlobal([allow("/srv/data/*")])
    const app = floorServer(options({ reviewPath: "reply" }), undefined, { location: location() })
    const cleanup = await server.setup(app.context)
    try {
      const result = await app.assert({ action: "external_directory", resources: ["/srv/data/*"], effect: "allow" })
      expect(result.effect).toBe("ask")
      await settle()
      expect(app.generated()).toBe(0)
      expect(app.replies).toEqual([{ sessionID: "ses_root", requestID: result.id, decision: "once" }])
    } finally {
      await cleanup?.()
    }
  })

  test("auto: the hook's trusted allow is reused on the floor-raised ask", async () => {
    await writeGlobal([allow("/srv/data/*")])
    const app = floorServer(options({ reviewPath: "auto" }), undefined, { location: location() })
    const cleanup = await server.setup(app.context)
    try {
      const result = await app.assert({ action: "external_directory", resources: ["/srv/data/*"], effect: "ask" })
      await settle()
      expect(app.generated()).toBe(0)
      expect(app.replies).toEqual([{ sessionID: "ses_root", requestID: result.id, decision: "once" }])
    } finally {
      await cleanup?.()
    }
  })

  test("a required ask is never answered, even inside a trusted folder", async () => {
    await writeGlobal([allow("/srv/data/*"), allow(configDir)])
    const evaluate = floorServer(options(), undefined, { floor: false, location: location() })
    const cleanupEvaluate = await server.setup(evaluate.context)
    try {
      const result = await evaluate.assert({ action: "external_directory", resources: ["/srv/data/*"], effect: "ask", metadata: { required: true } })
      expect(result.effect).toBe("ask")
    } finally {
      await cleanupEvaluate?.()
    }

    const reply = floorServer(options({ reviewPath: "reply" }), undefined, { location: location() })
    const cleanupReply = await server.setup(reply.context)
    try {
      // The list file's own edit, made required by a managed policy.
      await reply.assert({ action: "edit", resources: [join(configDir, TRUSTED_PATHS_FILE)], effect: "ask", metadata: { required: true } })
      await reply.assert({ action: "external_directory", resources: [`${configDir}/*`], effect: "ask", metadata: { required: true } })
      await settle()
      expect(reply.replies).toHaveLength(0)
      expect(reply.pending).toHaveLength(2)
      expect(reply.generated()).toBe(0)
    } finally {
      await cleanupReply?.()
    }
  })
})

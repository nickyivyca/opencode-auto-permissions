import { describe, expect, test } from "bun:test"
import { DEFAULT_WRITE_REVIEW_SKIP, parseConfig } from "../src/config.ts"
import { join } from "node:path"
import { defaultOpencodeDataDir } from "../src/own-tool-output.ts"

describe("parseConfig", () => {
  test("parses an arbitrary provider/model reference", () => {
    expect(parseConfig({ model: "cloudflare-workers-ai/@cf/deepseek-ai/deepseek-v4-flash-0731" })).toEqual({
      model: { providerID: "cloudflare-workers-ai", id: "@cf/deepseek-ai/deepseek-v4-flash-0731" },
      modelLabel: "cloudflare-workers-ai/@cf/deepseek-ai/deepseek-v4-flash-0731",
      variant: undefined,
      timeoutMs: 30_000,
      userMessageCount: 8,
      shadow: false,
      ask: false,
      sessionApprovals: true,
      runtime: "auto",
      diagnosticsPath: undefined,
      usagePath: undefined,
      instructions: false,
      instructionsMaxChars: 64_000,
      maxOutputTokens: undefined,
      mode: "escalate-only",
      reviewAllowed: false,
      globalConfigDir: undefined,
      outsidePaths: undefined,
      reviewPath: "evaluate",
      trustedPaths: undefined,
      batchEdits: "same-file",
      batchHoldMs: 300_000,
      readFiles: false,
      readFilesMax: 8,
      writeReview: false,
      writeReviewSkip: DEFAULT_WRITE_REVIEW_SKIP,
      writeReviewAlways: [],
      agentFolders: [],
      secretPaths: [],
      windowsShell: "auto",
      ownToolOutput: false,
      opencodeDataDir: defaultOpencodeDataDir(),
    })
  })

  test("parses ownToolOutput and opencodeDataDir, expanding ~", () => {
    const parsed = parseConfig({ model: "a/b", ownToolOutput: true, opencodeDataDir: "~/data/opencode" })
    expect(parsed.ownToolOutput).toBeTrue()
    expect(parsed.opencodeDataDir.startsWith("~")).toBeFalse()
    expect(parsed.opencodeDataDir.endsWith("/data/opencode")).toBeTrue()
    expect(() => parseConfig({ ownToolOutput: "yes" })).toThrow()
    expect(() => parseConfig({ opencodeDataDir: "" })).toThrow()
  })

  test("parses outsidePaths, expanding ~, and rejects malformed rules", () => {
    const parsed = parseConfig({ model: "a/b", outsidePaths: [{ path: "/tmp/*", effect: "allow" }, { path: "~/scratch/*", effect: "allow" }] })
    expect(parsed.outsidePaths?.[0]).toEqual({ path: "/tmp/*", effect: "allow" })
    expect(parsed.outsidePaths?.[1]?.path.endsWith("/scratch/*")).toBeTrue()
    expect(parsed.outsidePaths?.[1]?.path.startsWith("~")).toBeFalse()
    expect(() => parseConfig({ model: "a/b", outsidePaths: "/tmp/*" })).toThrow()
    expect(() => parseConfig({ model: "a/b", outsidePaths: [{ path: "/tmp/*", effect: "deny" }] })).toThrow()
    expect(() => parseConfig({ model: "a/b", outsidePaths: [{ path: "", effect: "allow" }] })).toThrow()
  })

  test("parses the evaluate mode and rejects anything else", () => {
    expect(parseConfig({ model: "a/b", mode: "may-allow" }).mode).toBe("may-allow")
    expect(parseConfig({ model: "a/b", mode: "escalate-only" }).mode).toBe("escalate-only")
    expect(() => parseConfig({ model: "a/b", mode: "allow" })).toThrow()
  })

  test("parses reviewAllowed and globalConfigDir", () => {
    expect(parseConfig({ model: "a/b", reviewAllowed: true }).reviewAllowed).toBeTrue()
    expect(() => parseConfig({ model: "a/b", reviewAllowed: "yes" })).toThrow()
    expect(parseConfig({ model: "a/b", globalConfigDir: " /etc/dist " }).globalConfigDir).toBe("/etc/dist")
    expect(() => parseConfig({ model: "a/b", globalConfigDir: "" })).toThrow()
  })

  test("parses the reviewer output-token cap", () => {
    expect(parseConfig({ model: "a/b", maxOutputTokens: 2048 }).maxOutputTokens).toBe(2048)
    expect(parseConfig({ model: "a/b", maxOutputTokens: 64 }).maxOutputTokens).toBe(64)
    for (const maxOutputTokens of [63, 1_000_001, 1.5, "2048", null, false]) {
      expect(() => parseConfig({ model: "a/b", maxOutputTokens })).toThrow(/maxOutputTokens/)
    }
  })

  test("parses the ask option", () => {
    expect(parseConfig({ model: "a/b", ask: true }).ask).toBeTrue()
    expect(parseConfig({ model: "a/b", ask: false }).ask).toBeFalse()
    for (const ask of ["true", 1, null]) {
      expect(() => parseConfig({ model: "a/b", ask })).toThrow(/ask/)
    }
  })

  test("parses the instructions option", () => {
    expect(parseConfig({ model: "a/b", instructions: true }).instructions).toBeTrue()
    expect(parseConfig({ model: "a/b", instructions: false }).instructions).toBeFalse()
    expect(parseConfig({ model: "a/b", instructions: [" AGENTS.md ", "~/rules.md"] }).instructions)
      .toEqual(["AGENTS.md", "~/rules.md"])
    for (const instructions of ["AGENTS.md", [], [""], [1], null]) {
      expect(() => parseConfig({ model: "a/b", instructions })).toThrow(/instructions/)
    }
    expect(parseConfig({ model: "a/b", instructionsMaxChars: 32_000 }).instructionsMaxChars).toBe(32_000)
    for (const instructionsMaxChars of [999, 500_001, 1.5, "64000"]) {
      expect(() => parseConfig({ model: "a/b", instructionsMaxChars })).toThrow(/instructionsMaxChars/)
    }
  })

  test("allows slashes inside the model id", () => {
    expect(parseConfig({ model: "provider/org/model" }).model).toEqual({
      providerID: "provider",
      id: "org/model",
    })
  })

  test("applies an optional reviewer variant", () => {
    expect(parseConfig({ model: "cloudflare-workers-ai/@cf/deepseek-ai/deepseek-v4-flash-0731", variant: "high" }).model).toEqual({
      providerID: "cloudflare-workers-ai",
      id: "@cf/deepseek-ai/deepseek-v4-flash-0731",
      variant: "high",
    })
    expect(() => parseConfig({ model: "a/b", variant: "" })).toThrow(/variant/)
  })

  test("inherits the requesting session model by default", () => {
    expect(parseConfig({})).toMatchObject({ model: undefined, modelLabel: undefined, variant: undefined })
  })

  test.each([{ model: "" }, { model: "deepseek-v4-flash-0731" }, { model: "/deepseek-v4-flash-0731" }, { model: "provider/" }])(
    "rejects invalid model option %#",
    (options) => expect(() => parseConfig(options)).toThrow(),
  )

  test("raises the timeout cap without changing the default", () => {
    expect(parseConfig({ model: "a/b" }).timeoutMs).toBe(30_000)
    expect(parseConfig({ model: "a/b", timeoutMs: 900_000 }).timeoutMs).toBe(900_000)
  })

  test("rejects out-of-range runtime options", () => {
    expect(() => parseConfig({ model: "a/b", timeoutMs: 99 })).toThrow(/timeoutMs/)
    expect(() => parseConfig({ model: "a/b", timeoutMs: 900_001 })).toThrow(/timeoutMs/)
    expect(() => parseConfig({ model: "a/b", userMessageCount: 21 })).toThrow(/userMessageCount/)
  })

  test("supports a diagnostics-only runtime override", () => {
    expect(parseConfig({ model: "a/b", runtime: "stable" }).runtime).toBe("stable")
    expect(parseConfig({ model: "a/b", runtime: "v2" }).runtime).toBe("v2")
    expect(() => parseConfig({ model: "a/b", runtime: "other" })).toThrow(/runtime/)
  })

  test("allows session approvals to be disabled", () => {
    expect(parseConfig({ model: "a/b" }).sessionApprovals).toBeTrue()
    expect(parseConfig({ model: "a/b", sessionApprovals: false }).sessionApprovals).toBeFalse()
  })

  test("enables bounded diagnostics with a default or explicit path", () => {
    expect(parseConfig({ model: "a/b", debug: true }).diagnosticsPath).toEndWith(join("opencode", "auto-permissions", "decisions.jsonl"))
    expect(parseConfig({ model: "a/b", debug: "/tmp/decisions.jsonl" }).diagnosticsPath).toBe("/tmp/decisions.jsonl")
    expect(parseConfig({ model: "a/b", usage: true }).usagePath).toEndWith(join("opencode", "auto-permissions", "usage.jsonl"))
    expect(parseConfig({ model: "a/b", usage: "/tmp/usage.jsonl" }).usagePath).toBe("/tmp/usage.jsonl")
    expect(() => parseConfig({ model: "a/b", usage: 1 })).toThrow("usage must be true, false, or a file path")
    expect(() => parseConfig({ model: "a/b", debug: 1 })).toThrow(/debug/)
  })
})

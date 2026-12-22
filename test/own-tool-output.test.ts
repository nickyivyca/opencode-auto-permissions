import { describe, expect, test } from "bun:test"
import { REVIEWER_AGENT_ID } from "../src/agent.ts"
import { parseConfig } from "../src/config.ts"
import { installEvaluateHook, type PermissionEvaluation } from "../src/evaluate.ts"
import {
  ownToolOutputSettlement,
  savedOutputPaths,
  samePath,
  targetPath,
  toolOutputLookup,
  type ToolOutputLookup,
} from "../src/own-tool-output.ts"
import type { Decider } from "../src/reviewer.ts"
import type { RuntimeContext } from "../src/types.ts"

const DATA = "/home/dev/.local/share/opencode"
const DIR = `${DATA}/tool-output`
const PROJECT = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678"
const SHELL = `${DATA}/shell/${PROJECT}`
const SH_ID = "sh_290338e310017iD4pPTe75hFZG"
const SH_OWN = `${SHELL}/${SH_ID}.out`
const SH_OTHER = `${SHELL}/sh_2903c5aa4001A0Sj2w2KGN1t33.out`
const OWN = `${DIR}/tool_29715d728001D8YrZ1GMIsPmgj`
const OTHER = `${DIR}/tool_2976d790c0011EKDjvOqG5fgsc`
const CWD = "/home/dev/project"

const config = (options: Record<string, unknown> = {}) =>
  parseConfig({ model: "a/b", mode: "may-allow", ownToolOutput: true, opencodeDataDir: DATA, ...options })

/** A 2.x assistant message with one tool call. */
function toolMessage(id: string, callID: string, name: string, state: Record<string, unknown>) {
  return { id, type: "assistant", content: [{ type: "tool", id: callID, name, state }] }
}

function truncated(outputPath: string, status = "completed") {
  return { status, input: { command: "x" }, content: [], metadata: { truncated: true, outputPath } }
}

function lookup(call: { name: string; input: unknown } | undefined, saved: string[]): ToolOutputLookup {
  return { call: async () => call, savedOutputs: async () => saved }
}

function event(overrides: Partial<PermissionEvaluation> = {}): PermissionEvaluation {
  return {
    sessionID: "ses_child",
    agent: "build",
    action: "external_directory",
    resources: [`${DIR}/*`],
    source: { type: "tool", messageID: "msg_2", id: "call_read" },
    effect: "ask",
    ...overrides,
  }
}

function withoutSource(): PermissionEvaluation {
  const { source: _source, ...rest } = event()
  return rest
}

describe("ownToolOutputSettlement", () => {
  test("allows a read of the session's own saved output", async () => {
    const decision = await ownToolOutputSettlement(event(), config(), lookup({ name: "read", input: { path: OWN } }, [OWN]), CWD, "linux")
    expect(decision?.reasonCode).toBe("own_tool_output")
    expect(decision?.kind).toBe("allow")
  })

  test("also settles the read action, whose resource is the file", async () => {
    const decision = await ownToolOutputSettlement(
      event({ action: "read", resources: [OWN] }),
      config(),
      lookup({ name: "read", input: { path: OWN } }, [OWN]),
      CWD,
      "linux",
    )
    expect(decision?.kind).toBe("allow")
  })

  test("a grep of one own output file is settled", async () => {
    const decision = await ownToolOutputSettlement(event(), config(), lookup({ name: "grep", input: { pattern: "x", path: OWN } }, [OWN]), CWD, "linux")
    expect(decision?.kind).toBe("allow")
  })

  test("another session's file is reviewed", async () => {
    expect(await ownToolOutputSettlement(event(), config(), lookup({ name: "read", input: { path: OTHER } }, [OWN]), CWD, "linux")).toBeUndefined()
  })

  test("a folder, a glob, or a grep of the folder is reviewed", async () => {
    for (const call of [
      { name: "read", input: { path: DIR } },
      { name: "read", input: { path: `${DIR}/` } },
      { name: "glob", input: { pattern: "*", path: DIR } },
      { name: "grep", input: { pattern: "x", path: DIR } },
      { name: "grep", input: { pattern: "x" } },
    ]) {
      expect(await ownToolOutputSettlement(event(), config(), lookup(call, [OWN]), CWD, "linux")).toBeUndefined()
    }
  })

  test("a path with .. or a name other than OpenCode's is reviewed", async () => {
    for (const path of [
      `${DIR}/../tool-output/tool_29715d728001D8YrZ1GMIsPmgj`,
      `${DIR}/TOOL_2~1`,
      `${DIR}/tool_29715d728001D8YrZ1GMIsPmgj.png`,
      `${DIR}/sub/tool_29715d728001D8YrZ1GMIsPmgj`,
    ]) {
      expect(await ownToolOutputSettlement(event(), config(), lookup({ name: "read", input: { path } }, [OWN, path]), CWD, "linux")).toBeUndefined()
    }
  })

  test("an edit, a write, or a shell command in the folder is reviewed", async () => {
    for (const call of [
      { name: "edit", input: { path: OWN } },
      { name: "write", input: { path: OWN, content: "x" } },
      { name: "shell", input: { command: `cat ${OWN}` } },
    ]) {
      expect(await ownToolOutputSettlement(event(), config(), lookup(call, [OWN]), CWD, "linux")).toBeUndefined()
    }
    expect(
      await ownToolOutputSettlement(event({ action: "edit", resources: [OWN] }), config(), lookup({ name: "read", input: { path: OWN } }, [OWN]), CWD, "linux"),
    ).toBeUndefined()
  })

  test("resources that name another folder are reviewed", async () => {
    const call = lookup({ name: "read", input: { path: OWN } }, [OWN])
    for (const resources of [["/etc/*"], [`${DIR}/*`, "/etc/*"], [DIR], []]) {
      expect(await ownToolOutputSettlement(event({ resources }), config(), call, CWD, "linux")).toBeUndefined()
    }
    expect(await ownToolOutputSettlement(event({ action: "read", resources: [OTHER] }), config(), call, CWD, "linux")).toBeUndefined()
  })

  test("off, escalate-only, shadow, required, the reviewer agent, an allow, or no tool source: no settlement", async () => {
    const call = lookup({ name: "read", input: { path: OWN } }, [OWN])
    const cases: Array<[PermissionEvaluation, ReturnType<typeof config>]> = [
      [event(), config({ ownToolOutput: false })],
      [event(), config({ mode: "escalate-only" })],
      [event(), config({ shadow: true })],
      [event({ metadata: { required: true } }), config()],
      [event({ agent: REVIEWER_AGENT_ID }), config()],
      [event({ effect: "allow" }), config()],
      [withoutSource(), config()],
    ]
    for (const [input, options] of cases) {
      expect(await ownToolOutputSettlement(input, options, call, CWD, "linux")).toBeUndefined()
    }
  })

  test("a relative path resolves against the session folder; ~/ is the home folder", async () => {
    const decision = await ownToolOutputSettlement(
      event({ resources: ["/home/dev/project/data/tool-output/*"] }),
      config({ opencodeDataDir: "/home/dev/project/data" }),
      lookup(
        { name: "read", input: { path: "data/tool-output/tool_29715d728001D8YrZ1GMIsPmgj" } },
        ["/home/dev/project/data/tool-output/tool_29715d728001D8YrZ1GMIsPmgj"],
      ),
      CWD,
      "linux",
    )
    expect(decision?.kind).toBe("allow")
    expect(targetPath("out/x", undefined, "linux")).toBeUndefined()
    expect(targetPath("~/x", CWD, "linux")?.endsWith("/x")).toBeTrue()
    expect(targetPath("~/x", CWD, "linux")?.startsWith("~")).toBeFalse()
  })
})

describe("ownToolOutputSettlement on Windows", () => {
  const WDATA = "C:\\Users\\dev\\.local\\share\\opencode"
  const WDIR = `${WDATA}\\tool-output`
  const WOWN = `${WDIR}\\tool_29715d728001D8YrZ1GMIsPmgj`
  const wconfig = () => config({ opencodeDataDir: WDATA })

  test("drive-letter case and separators do not matter", async () => {
    const saved = [WOWN]
    for (const path of [
      WOWN,
      "c:\\users\\dev\\.local\\share\\opencode\\tool-output\\tool_29715d728001D8YrZ1GMIsPmgj",
      "C:/Users/dev/.local/share/opencode/tool-output/tool_29715d728001D8YrZ1GMIsPmgj",
    ]) {
      const decision = await ownToolOutputSettlement(
        event({ resources: ["C:/Users/dev/.local/share/opencode/tool-output/*"] }),
        wconfig(),
        lookup({ name: "read", input: { path } }, saved),
        "C:\\Users\\dev\\project",
        "win32",
      )
      expect(decision?.kind).toBe("allow")
    }
  })

  test("a short name, a .. part, or another file is reviewed", async () => {
    for (const path of [
      `${WDIR}\\TOOL_2~1`,
      "C:\\Users\\DEV~1\\.local\\share\\opencode\\tool-output\\tool_29715d728001D8YrZ1GMIsPmgj",
      `${WDIR}\\..\\tool-output\\tool_29715d728001D8YrZ1GMIsPmgj`,
      `${WDIR}\\tool_2976d790c0011EKDjvOqG5fgsc`,
    ]) {
      expect(
        await ownToolOutputSettlement(
          event({ resources: ["C:/Users/dev/.local/share/opencode/tool-output/*"] }),
          wconfig(),
          lookup({ name: "read", input: { path } }, [WOWN]),
          "C:\\Users\\dev\\project",
          "win32",
        ),
      ).toBeUndefined()
    }
  })

  test("samePath ignores case only on Windows", () => {
    expect(samePath("C:\\A\\b", "c:/a/B", "win32")).toBeTrue()
    expect(samePath("/a/b", "/A/b", "linux")).toBeFalse()
  })
})

describe("savedOutputPaths", () => {
  test("takes outputPath from completed, truncated tool results only", () => {
    const messages = [
      toolMessage("m1", "c1", "read", truncated(OWN)),
      toolMessage("m2", "c2", "read", truncated(OTHER, "running")),
      toolMessage("m3", "c3", "read", { status: "completed", metadata: { truncated: false, outputPath: OTHER } }),
      { info: { role: "assistant" }, parts: [{ type: "tool", callID: "c4", tool: "grep", state: truncated(`${DIR}/tool_29771fc63001tQv01cdwl20KyK`) }] },
    ]
    expect(savedOutputPaths(messages)).toEqual([OWN, `${DIR}/tool_29771fc63001tQv01cdwl20KyK`])
  })

  test("never trusts the text marker a command can print", () => {
    const spoof = toolMessage("m1", "c1", "shell", {
      status: "completed",
      content: [{ type: "text", text: `[lines 1-2 cut; full output saved to ${OTHER}]` }],
      metadata: { truncated: false, exit: 0 },
    })
    const user = { id: "u1", type: "user", text: `full output saved to ${OTHER}` }
    expect(savedOutputPaths([spoof, user])).toEqual([])
  })
})

/** A runtime whose sessions form ses_root > ses_parent > ses_child, plus an unrelated ses_other. */
function familyRuntime(messages: Record<string, unknown[]>): Pick<RuntimeContext, "data"> {
  const parents: Record<string, string | undefined> = { ses_root: undefined, ses_parent: "ses_root", ses_child: "ses_parent", ses_other: undefined }
  const synced = new Set<string>()
  return {
    data: {
      on: () => () => undefined,
      location: { default: () => ({}) },
      session: {
        root: async (id: string) => {
          let current = id
          while (parents[current]) current = parents[current]!
          return current
        },
        get: (id: string) => (id in parents ? { id, ...(parents[id] ? { parentID: parents[id] } : {}) } : undefined),
        message: {
          list: (id: string) => (synced.has(id) ? messages[id] ?? [] : []),
          get: (id: string, messageID: string) =>
            (synced.has(id) ? messages[id] ?? [] : []).find((message: any) => message.id === messageID),
          sync: async (id: string) => void synced.add(id),
        },
        permission: { list: () => [], sync: async () => undefined },
      },
    },
  }
}

describe("toolOutputLookup", () => {
  const messages = {
    ses_root: [toolMessage("m1", "c1", "shell", truncated(`${DIR}/tool_29771fc63001tQv01cdwl20KyK`))],
    ses_parent: [toolMessage("m2", "c2", "read", truncated(OWN))],
    ses_child: [toolMessage("msg_2", "call_read", "read", { status: "running", input: { path: OWN }, metadata: {} })],
    ses_other: [toolMessage("m9", "c9", "read", truncated(OTHER))],
  }

  test("finds the request's tool call", async () => {
    const found = await toolOutputLookup(familyRuntime(messages), { dataDir: DATA, projectID: PROJECT }, "linux").call("ses_child", "msg_2", "call_read")
    expect(found).toEqual({ name: "read", input: { path: OWN } })
  })

  test("collects the saved outputs of the session and every session above it, not of others", async () => {
    const saved = await toolOutputLookup(familyRuntime(messages), { dataDir: DATA, projectID: PROJECT }, "linux").savedOutputs("ses_child")
    expect(saved.sort()).toEqual([OWN, `${DIR}/tool_29771fc63001tQv01cdwl20KyK`].sort())
    expect(saved).not.toContain(OTHER)
  })
})

describe("installEvaluateHook with ownToolOutput", () => {
  function harness() {
    let callback: ((event: PermissionEvaluation) => Promise<void> | void) | undefined
    let reviews = 0
    const permission = {
      async hook(_name: "evaluate", fn: (event: PermissionEvaluation) => Promise<void> | void) {
        callback = fn
        return { dispose: async () => undefined }
      },
    }
    const decider: Decider = {
      async decide() {
        reviews++
        return { decision: { kind: "ask", reasonCode: "unclear", reason: "Reviewed." }, source: "model", input: {} as any }
      },
      dispose() {},
    }
    return {
      permission,
      decider,
      reviews: () => reviews,
      run: async (input: PermissionEvaluation) => {
        await callback!(input)
        return input
      },
    }
  }

  test("own file: no model call, allowed and recorded for the ledger", async () => {
    const app = harness()
    const settled: Array<[string, string | undefined]> = []
    await installEvaluateHook(
      app.permission,
      app.decider,
      config(),
      { directory: CWD },
      (_event, effect, decision) => settled.push([effect, decision?.reasonCode]),
      undefined,
      lookup({ name: "read", input: { path: OWN } }, [OWN]),
    )
    expect((await app.run(event())).effect).toBe("allow")
    expect(app.reviews()).toBe(0)
    expect(settled).toEqual([["allow", "own_tool_output"]])
  })

  test("another session's file goes to review", async () => {
    const app = harness()
    await installEvaluateHook(app.permission, app.decider, config(), { directory: CWD }, undefined, undefined, lookup({ name: "read", input: { path: OTHER } }, [OWN]))
    expect((await app.run(event())).effect).toBe("ask")
    expect(app.reviews()).toBe(1)
  })

  test("a failing lookup goes to review", async () => {
    const app = harness()
    const broken: ToolOutputLookup = { call: async () => { throw new Error("server gone") }, savedOutputs: async () => [OWN] }
    await installEvaluateHook(app.permission, app.decider, config(), { directory: CWD }, undefined, undefined, broken)
    expect((await app.run(event())).effect).toBe("ask")
    expect(app.reviews()).toBe(1)
  })
})

describe("shell saved outputs", () => {
  const shellEvent = (overrides: Partial<PermissionEvaluation> = {}) => event({ resources: [`${SHELL}/*`], ...overrides })
  const read = (path: string) => ({ name: "read", input: { path } })

  test("a shell output file of this session is settled, by external_directory and by read", async () => {
    expect((await ownToolOutputSettlement(shellEvent(), config(), lookup(read(SH_OWN), [SH_OWN]), CWD, "linux"))?.kind).toBe("allow")
    expect(
      (await ownToolOutputSettlement(event({ action: "read", resources: [SH_OWN] }), config(), lookup(read(SH_OWN), [SH_OWN]), CWD, "linux"))?.kind,
    ).toBe("allow")
  })

  test("another command's file, the project folder, or a wrong place or name form is reviewed", async () => {
    expect(await ownToolOutputSettlement(shellEvent(), config(), lookup(read(SH_OTHER), [SH_OWN]), CWD, "linux")).toBeUndefined()
    const cases: Array<[string, string[]]> = [
      [SHELL, [`${DATA}/shell/*`]],
      [`${DIR}/${SH_ID}.out`, [`${DIR}/*`]],
      [`${SHELL}/tool_29715d728001D8YrZ1GMIsPmgj`, [`${SHELL}/*`]],
      [`${DATA}/shell/${SH_ID}.out`, [`${DATA}/shell/*`]],
      [`${SHELL}/sub/${SH_ID}.out`, [`${SHELL}/sub/*`]],
      [`${SHELL}/${SH_ID}`, [`${SHELL}/*`]],
      [`${SHELL}/${SH_ID}.txt`, [`${SHELL}/*`]],
      [`${SHELL}/notes.out`, [`${SHELL}/*`]],
    ]
    for (const [path, resources] of cases) {
      expect(await ownToolOutputSettlement(shellEvent({ resources }), config(), lookup(read(path), [SH_OWN, path]), CWD, "linux")).toBeUndefined()
    }
  })

  test("a stored background result's shellID names its file in the session's project folder", () => {
    const background = toolMessage("m1", "c1", "shell", {
      status: "completed",
      metadata: { status: "running", truncated: false, shellID: SH_ID, pid: 42 },
    })
    const notShell = toolMessage("m2", "c2", "plugin_tool", { status: "completed", metadata: { shellID: "sh_2903c5aa4001A0Sj2w2KGN1t33" } })
    const badID = toolMessage("m3", "c3", "shell", { status: "completed", metadata: { shellID: "../../etc/passwd" } })
    expect(savedOutputPaths([background, notShell, badID], SHELL, "linux")).toEqual([SH_OWN])
    expect(savedOutputPaths([background], undefined, "linux")).toEqual([])
  })

  test("record keeps a completed shell call's fullOutputPath for its session only", async () => {
    const runtime = familyRuntime({})
    const outputs = toolOutputLookup(runtime, { dataDir: DATA, projectID: PROJECT }, "linux")
    outputs.record({ tool: "shell", sessionID: "ses_parent", status: "completed", result: { output: { fullOutputPath: SH_OWN, exitCode: 0 } } })
    outputs.record({ tool: "shell", sessionID: "ses_other", status: "completed", result: { output: { fullOutputPath: SH_OTHER } } })
    outputs.record({ tool: "shell", sessionID: "ses_child", status: "error", result: { output: { fullOutputPath: `${SHELL}/sh_2903c5aa4001AAAAAAAAAAAAAA.out` } } })
    outputs.record({ tool: "plugin_tool", sessionID: "ses_child", status: "completed", result: { output: { fullOutputPath: `${SHELL}/sh_2903c5aa4001BBBBBBBBBBBBBB.out` } } })
    outputs.record({ tool: "shell", sessionID: "ses_child", status: "completed", result: { output: { fullOutputPath: "relative/x.out" } } })
    expect(await outputs.savedOutputs("ses_child")).toEqual([SH_OWN])
    expect(await outputs.savedOutputs("ses_other")).toEqual([SH_OTHER])
  })

  test("without a project ID, a stored shellID names nothing", async () => {
    const messages = { ses_child: [toolMessage("m1", "c1", "shell", { status: "completed", metadata: { shellID: SH_ID } })] }
    expect(await toolOutputLookup(familyRuntime(messages), { dataDir: DATA }, "linux").savedOutputs("ses_child")).toEqual([])
    expect(await toolOutputLookup(familyRuntime(messages), { dataDir: DATA, projectID: "../x" }, "linux").savedOutputs("ses_child")).toEqual([])
  })

  test("Windows: a shell output in another case and with forward slashes is settled", async () => {
    const WDATA = "C:\\Users\\dev\\.local\\share\\opencode"
    const file = `${WDATA}\\shell\\${PROJECT}\\${SH_ID}.out`
    const decision = await ownToolOutputSettlement(
      event({ resources: [`c:/users/dev/.local/share/opencode/shell/${PROJECT}/*`] }),
      config({ opencodeDataDir: WDATA }),
      lookup(read(`c:/users/dev/.local/share/opencode/shell/${PROJECT}/${SH_ID}.out`), [file]),
      "C:\\Users\\dev\\project",
      "win32",
    )
    expect(decision?.kind).toBe("allow")
  })
})

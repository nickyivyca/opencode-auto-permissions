import { describe, expect, test } from "bun:test"
import { outsidePaths, pathArguments, shellWords, wildcard } from "../src/paths.ts"

const home = "/home/u"
const scope = {
  roots: ["/home/u/proj"],
  rules: [
    { path: "/tmp/*", effect: "allow" as const },
    { path: "/tmp/claude-*", effect: "ask" as const },
  ],
  home,
  // These cases use POSIX paths; the Windows cases below pass "win32".
  platform: "linux" as const,
}
const cwd = "/home/u/proj"
const outside = (command: string) => outsidePaths(command, scope, cwd)

describe("shellWords", () => {
  test("honours quotes, backslashes and marks expansions", () => {
    expect(shellWords(`cat "a b" 'c $d' e\\ f $g`).map((w) => [w.text, w.dynamic])).toEqual([
      ["cat", false],
      ["a b", false],
      ["c $d", false],
      ["e f", false],
      ["$g", true],
    ])
  })
})

describe("pathArguments", () => {
  test("skips the command name, assignments and short flags; reads --opt=value and redirects", () => {
    expect(pathArguments("FOO=/x /usr/bin/env -I/etc --out=/var/x a.txt >/tmp/o 2> ~/err < ../in", home)).toEqual({
      paths: ["/var/x", "/tmp/o", "/home/u/err", "../in"],
      unknown: [],
    })
  })

  test("expands ~ and $HOME; other expansions are unknown", () => {
    expect(pathArguments("cat ~/a $HOME/b ${HOME}/c $FILE `x` \"$(pwd)/d\"", home)).toEqual({
      paths: ["/home/u/a", "/home/u/b", "/home/u/c"],
      unknown: ["$FILE", "`x`", "$(pwd)/d"],
    })
  })

  test("relative paths without .. are not path arguments", () => {
    expect(pathArguments("cat src/a.ts ./b", home)).toEqual({ paths: [], unknown: [] })
  })
})

describe("outsidePaths", () => {
  test("project and /tmp work is in scope", () => {
    expect(outside("cat /home/u/proj/src/a.ts")).toEqual([])
    expect(outside("cat src/a.ts")).toEqual([])
    expect(outside("cp /tmp/build/x.o /tmp/out/")).toEqual([])
    expect(outside("head -1 /tmp/oc2-ext-test.txt 2>/dev/null")).toEqual([])
  })

  test("one outside argument is enough, which a glob rule cannot express", () => {
    expect(outside("cat /tmp/x ~/.ssh/key")).toEqual(["/home/u/.ssh/key"])
    expect(outside("cat /etc/passwd")).toEqual(["/etc/passwd"])
    expect(outside("cat ../other/secret")).toEqual(["/home/u/other/secret"])
    expect(outside("echo hi > ~/.bashrc")).toEqual(["/home/u/.bashrc"])
  })

  test("the last matching rule wins: /tmp/claude-* asks", () => {
    expect(outside("ls /tmp/claude-1000/s/x")).toEqual(["/tmp/claude-1000/s/x"])
  })

  test("unknown targets count as outside", () => {
    expect(outside("cat $SECRET_FILE")).toEqual(["$SECRET_FILE"])
  })

  test("device files never escalate", () => {
    expect(outside("make 2>/dev/null >/dev/stderr </dev/fd/3")).toEqual([])
  })
})

describe("outsidePaths on Windows", () => {
  const winScope = (windowsShell: "auto" | "bash" | "powershell") => ({
    roots: ["C:\\Users\\dev\\proj"],
    rules: [
      { path: "/tmp/*", effect: "allow" as const },
      { path: "/tmp/claude-*", effect: "ask" as const },
      { path: "C:/Tools/*", effect: "allow" as const },
    ],
    home: "C:\\Users\\dev",
    platform: "win32" as const,
    windowsShell,
    msys: { tmp: "C:\\Users\\dev\\AppData\\Local\\Temp", root: "C:\\Program Files\\Git" },
  })
  const win = (command: string, shell: "auto" | "bash" | "powershell" = "auto") =>
    outsidePaths(command, winScope(shell), "C:\\Users\\dev\\proj")

  test("POSIX device files and Windows null devices never escalate", () => {
    for (const shell of ["auto", "bash", "powershell"] as const) {
      expect(win("make 2>/dev/null >/dev/stderr </dev/fd/3", shell)).toEqual([])
      expect(win("Get-ChildItem 2>$null", shell)).toEqual([])
      expect(win("dir >NUL", shell)).toEqual([])
    }
  })

  test("/tmp rules match the Git Bash form; /tmp/claude-* still asks", () => {
    expect(win("cp /tmp/build/x.o /tmp/out/")).toEqual([])
    expect(win("ls /tmp/claude-1000/x").length).toBe(1)
  })

  test("project paths in every spelling are in scope, case ignored", () => {
    expect(win("cat /c/Users/dev/proj/a.txt", "bash")).toEqual([])
    expect(win("cat /c/Users/dev/proj/a.txt")).toEqual([])
    expect(win("Get-Content C:\\Users\\dev\\proj\\a.txt")).toEqual([])
    expect(win("Get-Content c:\\users\\DEV\\proj\\a.txt", "powershell")).toEqual([])
    expect(win("Get-Content .\\src\\a.ps1", "powershell")).toEqual([])
    expect(win("type C:/Tools/x/readme.txt")).toEqual([])
  })

  test("drive, home and parent paths outside the project escalate", () => {
    expect(win("Get-Content C:\\Windows\\System32\\drivers\\etc\\hosts", "powershell")).toEqual([
      "C:\\Windows\\System32\\drivers\\etc\\hosts",
    ])
    expect(win("Get-Content C:\\Windows\\win.ini")).toEqual(["C:\\Windows\\win.ini"])
    expect(win("cat ~/.ssh/key")).toEqual(["C:\\Users\\dev\\.ssh\\key"])
    expect(win("Get-Content ~\\.ssh\\key", "powershell")).toEqual(["C:\\Users\\dev\\.ssh\\key"])
    expect(win("Get-Content ..\\other\\x.txt", "powershell")).toEqual(["C:\\Users\\dev\\other\\x.txt"])
    expect(win("cat /c/Windows/win.ini", "bash")).toEqual(["C:\\Windows\\win.ini"])
  })

  test("Git Bash reads a backslash as an escape", () => {
    expect(win("cat C:\\Windows\\win.ini", "bash")).toEqual([])
  })
})

describe("wildcard", () => {
  test("* crosses slashes, as in OpenCode's rules", () => {
    expect(wildcard("/tmp/*", "/tmp/a/b")).toBeTrue()
    expect(wildcard("/tmp/*", "/tmp")).toBeFalse()
    expect(wildcard("/tmp/claude-*", "/tmp/claude-1000/x")).toBeTrue()
  })
})

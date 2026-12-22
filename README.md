# OpenCode Auto Permissions

[![release](https://img.shields.io/github/v/release/hueyexe/opencode-auto-permissions.svg)](https://github.com/hueyexe/opencode-auto-permissions/releases)
[![npm](https://img.shields.io/npm/v/opencode-auto-permissions.svg)](https://www.npmjs.com/package/opencode-auto-permissions)
[![tests](https://img.shields.io/badge/tests-129%20passing-brightgreen.svg)](./test)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue.svg)](./tsconfig.json)
[![OpenCode](https://img.shields.io/badge/OpenCode-stable%20%2B%20V2-blue.svg)](./docs/COMPATIBILITY_SPIKE.md)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

Automatic, context-aware permission review for OpenCode. Let routine work run normally, send riskier actions to a reviewer model, and keep coding agents moving while you are away.

The plugin supports stable and V2 OpenCode permission protocols automatically. It never grants permanent `always` permission.

## Install

Install the published npm package globally with OpenCode's built-in plugin installer:

```bash
opencode plugin add opencode-auto-permissions
```

Older stable builds use `opencode plugin -g opencode-auto-permissions` instead.

That is the complete plugin installation. You do not need to clone this repository, install Bun, run `npm install`, choose a reviewer model, or edit plugin entries manually.

OpenCode downloads the package, detects its separate server and TUI targets, and registers `opencode-auto-permissions` in your global plugin configuration (`~/.config/opencode/opencode.json` on current builds; older V2 betas also added a TUI entry to `~/.config/opencode/cli.json`).

Quit and restart OpenCode after installation because configuration is loaded at startup. Auto Permissions automatically uses the model and variant selected by the session that requested the action. Current V2 builds review permissions on the server, so local, remote, web, and multiple simultaneous clients share one reviewer. Older runtimes fall back to the TUI integration; the two paths coordinate so only one reviewer handles each request.

## Configure Permissions

The recommended setup is not to set every permission to `ask`. Allow routine work in OpenCode, then use `ask` for operations where context matters. Only `ask` requests reach Auto Permissions. For example, add risk-based rules to `~/.config/opencode/opencode.json`:

```json
{
  "permission": {
    "bash": {
      "*": "allow",
      "rm *": "ask",
      "sudo *": "ask",
      "git push *": "ask",
      "git reset --hard*": "ask",
      "git clean -f*": "ask",
      "curl * | *sh*": "ask",
      "wget * | *sh*": "ask"
    },
    "external_directory": "ask",
    "webfetch": "allow",
    "websearch": "allow"
  }
}
```

OpenCode uses the last matching permission rule, so keep the broad `"*": "allow"` rule first and the narrower `ask` rules after it. Adapt the list to your environment: deployments, infrastructure commands, package publication, and production database tools are good candidates for contextual review.

To confirm installation, restart OpenCode and inspect both global files for the package entry. Actions resolved by `allow` or `deny` rules will not invoke the plugin; use an `ask` rule to exercise automatic review.

## Update

Update the package plugin to the latest published version:

```bash
opencode plugin update opencode-auto-permissions
```

If your configuration entry pins a version (for example `opencode-auto-permissions@0.2.10`), remove the pin or repoint it first; the updater treats a satisfied version pin as current. Older stable builds use `opencode plugin -g --force opencode-auto-permissions@latest` instead.

Restart OpenCode after updating. If you use an advanced options tuple, confirm that the server and TUI entries still contain the same options after the update.

## Uninstall

Remove `opencode-auto-permissions` with `opencode plugin remove opencode-auto-permissions`, or remove its entry from the plugin array in `~/.config/opencode/opencode.json` (and from `~/.config/opencode/cli.json` on older V2 betas), then restart OpenCode.

Remove only this package's entries; leave other plugins and configuration unchanged.

## How It Works

For each supported permission request, Auto Permissions combines deterministic safety rules with an isolated, one-step reviewer model:

- OpenCode handles `allow` and `deny` rules before the plugin; Auto Permissions reviews requests configured as `ask`.
- Explicit user prohibitions and clearly catastrophic root/home deletion are rejected without model review.
- Contextual risks such as `sudo`, scoped deletion, force push, deployment, credential access, and external-directory access are judged against the user's request and target scope.
- External-directory boundaries are not treated as sensitive by default: ordinary project, tool, cache, log, state, temporary, and worktree paths are approved unless the target or operation presents a concrete hazard.
- Broad boundary globs such as `/tmp/*` are not treated as the requested scope when the tool input identifies a precise target; the reviewer evaluates the actual operation and latest user request.
- The reviewer is tuned for unattended agents: it defaults to approval when an action reasonably serves the task and uses `ask` only as a last resort.
- If a dedicated reviewer model times out, errors, or returns an invalid decision, the plugin tries the requesting session's model once, preserving that session model's variant. It does not retry the same provider/model, and a valid denial never triggers fallback.
- If no fallback is available or both attempts fail, the request is rejected automatically. The main agent is told that no safety decision was reached, that execution remains blocked, and that it may retry the same action once so a fresh review can run. A technical failure is never presented as a safety denial.
- Reviewer sessions are hidden and cannot execute real tools. They deny all permissions, except that OpenCode free-tier models keep an unreachable `read` allow rule because the free-tier gateway rejects requests that omit the read tool.
- Denial continuations are only delivered to resolved root sessions. A denied subagent stays terminated instead of being resumed after its parent task handle has already ended; unknown parentage also fails closed.
- Only a small, recent window of relevant user context is sent for review.
- Plugin-authored denial continuations are excluded from that context so an earlier verdict cannot become a self-reinforcing human instruction.

The reviewer never receives authority to execute the requested action. It always resolves the request by approving once, approving narrow matching requests for the current session, or rejecting with an actionable reason. The one exception is the opt-in `ask` verdict, described in [Leaving a Conflict to the Human](#leaving-a-conflict-to-the-human). Session approvals are held in memory by OpenCode and do not persist to later sessions.

Reviewer sessions are standalone and deleted after each decision or failure. Startup never deletes reviewer sessions because multiple OpenCode processes may be reviewing permissions concurrently; one process must not delete another process's active review.

Unless the `ask` option is on, Auto Permissions never asks the user to resolve a permission prompt. When the reviewer cannot safely approve, it denies and tells the coding agent why, what safer alternative to try, and to continue autonomously where possible.

Denial and failure continuations preserve the main session's selected agent, model, and variant. A permission decision does not reset the primary agent's reasoning effort.

### Session Approvals

For repeatable low-risk operations, the reviewer may choose `allow_session`. The plugin then uses OpenCode's own tool-provided `always` patterns, so future matching requests in that session bypass another model call. It never invents or broadens a permission pattern.

Code-side guardrails downgrade `allow_session` to a one-time approval when patterns are missing or broad, or when the action involves edits, external-directory boundaries, `sudo`, deletion, push, publish, deploy, credentials, destructive Git, or other non-repeatable effects. Eligible examples include narrow reads/searches and commands such as a specific `git fetch` or test invocation. Set `sessionApprovals: false` to force all model approvals to remain one-time.

When an action is rejected, Auto Permissions returns the reason to the main agent and asks it to continue with a safer alternative when possible. For example, it can target a generated subdirectory instead of a broad recursive delete, use `--force-with-lease` instead of an unrestricted force push, or inspect a deployment plan before applying it. A denial should redirect useful work rather than end the session.

### Project Instructions

With `instructions` enabled, the reviewer also receives instruction files such as `AGENTS.md`, so it can hold the agent to project rules like "never push to `main`".

- `true` copies OpenCode 1.x discovery: the first of `~/.config/opencode/AGENTS.md` and `~/.claude/CLAUDE.md`, then every `AGENTS.md` from the session directory up to the git root, nearest first (`CLAUDE.md`, then `CONTEXT.md`, only when no `AGENTS.md` is found). It follows `OPENCODE_CONFIG_DIR`, `OPENCODE_DISABLE_CLAUDE_CODE`, `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT`, and `OPENCODE_DISABLE_PROJECT_CONFIG` the way OpenCode does. The config `instructions` field and nested `AGENTS.md` files that OpenCode attaches when a file in a subfolder is read are not followed.
- Files are read on every review, so an edit applies to the next one.
- Instructions can only make reviews stricter. A prohibition counts as an explicit human boundary; nothing in a file can authorize an action or override a denial, and text addressed to the reviewer is ignored. A hostile file can at worst bring back the behavior without instructions.
- A human message overrides a conflicting rule only when it asks for the forbidden action itself. Messages the coding agent wrote for a subagent never count as the human. With the `ask` option on, the human decides that conflict instead (below).
- Edits to an instruction file are allowed when the human asked for them or when they only add information; an unrequested edit that removes or weakens a rule is denied. OpenCode allows edits by default, so add `ask` patterns such as `"*AGENTS.md": "ask"` to `edit` for those edits to be reviewed.
- When a rule depends on state the reviewer cannot see, such as the current branch, the action is denied until its target is explicit.
- With instructions loaded, routine commands such as test runs are no longer approved without a model review, because a file may forbid them.

The instruction text comes before the request in the review prompt, so providers with automatic prefix caching (DeepSeek, Moonshot) reuse it across reviews. Anthropic models cache only the system prompt here, so each review pays for the instruction text in full.

### Leaving a Conflict to the Human

With `ask: true`, the reviewer has a fourth verdict for one case: a human message asks for something an instruction-file rule forbids, either by naming the forbidden action ("run `git push origin main`") or by asking for the result the rule exists to prevent ("throw away my local changes" against "stash instead of `git reset --hard`"). The plugin then does not reply, so OpenCode's own permission prompt stays open and the human decides, the same way `shadow` mode leaves requests alone. A toast shows the reviewer's reason where the client displays toasts.

Everything else is unchanged. When a compliant action delivers what the human asked for, such as pushing a feature branch after "push it", the reviewer still denies and names that action, so the agent continues without interrupting anyone. A rule hit with no human request is denied, and a message the coding agent wrote for a subagent never counts as the human. The option has no effect without `instructions`.

Turn it on only where someone answers prompts. A headless run such as `opencode run` rejects any open permission request itself, so there an `ask` verdict amounts to a denial without a reason for the agent.

### Modes

`mode` decides what the plugin may do with a verdict:

| Verdict | `escalate-only` (default) | `may-allow` |
| --- | --- | --- |
| allow | no change: an ask stays an ask | an ask becomes allow |
| ask (with the `ask` option) | an allow becomes ask | an allow becomes ask |
| deny | deny, with the reason for the agent | deny, with the reason for the agent |
| review failed or timed out | ask the human | ask the human |

On OpenCode 1.x and on the 2.x event fallback, `escalate-only` means the plugin replies only to reject; approvals are left to the human.

### OpenCode 2.x: the evaluate hook

On OpenCode 2.x the plugin reviews inside `ctx.permission.hook("evaluate")`, before anyone is asked. The verdict changes the request's effect, so the result is the same in every client: TUI, web UI from `opencode serve`, desktop app, and `opencode run`. An event-driven reply cannot serve `run` or other unattended sessions, which reject a pending ask at once. OpenCode awaits evaluate hooks without a timeout, so the plugin bounds each review itself: two model attempts at `timeoutMs` each, plus 15 seconds. Past that the review counts as failed and the human is asked. A deny settled by OpenCode's rules or a managed policy never reaches the hook. On 2.x the reviewer reads the instruction files 2.x itself loads (per directory: `AGENTS.md`, else `CLAUDE.md`). Runtimes without the hook fall back to the event reviewer.

### OpenCode 2.x: a later hook that overrides the verdict (`reviewPath`)

OpenCode activates internal "pre" plugins first, then configured plugins, then internal "post" plugins, and runs evaluate hooks in that order. A distribution can ship a "post" evaluate hook, for example one that turns every allow into ask. That hook runs after this plugin's, so an allow from the reviewer becomes ask again, and a request the rules allow is never reviewed at all. `reviewPath` moves the review to where it can still settle the request:

| `reviewPath` | Where the review settles a request |
| --- | --- |
| `"evaluate"` (default) | In the evaluate hook, as above. |
| `"reply"` | On the published ask. The plugin reviews each ask and replies `once` (with `may-allow`) or rejects it with the reason. The evaluate hook reviews nothing; it only raises `reviewAllowed` and `outsidePaths` requests to ask, so they reach the reply path. |
| `"auto"` | Both. The evaluate hook reviews as on the evaluate path and records what it settled. A published ask that hook allowed gets `once` without a second review; one it settled as ask stays with the human; one it never reviewed (an allow that a later hook raised) is reviewed on the reply path. |

On the reply path the human answers whatever the review does not settle:
- A request OpenCode marks `required` (a managed-policy ask) is never answered.
- The reply is never `always`: no session approval is saved.
- A review that fails, or runs past two `timeoutMs` attempts plus 15 seconds, leaves the ask open. It is not rejected.
- With `escalate-only`, an allow verdict leaves the ask open, as on the 1.x path; only a deny is sent.
- The reviewer's own sessions and asks from other locations are ignored, and each request is reviewed once.

A reply needs someone to be asked. In `opencode run` and other unattended sessions, OpenCode settles an ask from its unattended rules before any reply can arrive, so use `"evaluate"` there.

### OpenCode 2.x: trusted folders (`trustedPaths`)

A file tool asks `external_directory` for a path outside the session's project, with a resource such as `/srv/data/*`. With `trustedPaths` set and `mode: "may-allow"`, such a request is allowed without a model call when every folder it names is inside an `allow` entry: in the evaluate hook, or with a `once` reply on the reply path. The decision is logged with `source: "trusted_path"` and `trustedPathMatches` (which list and entry, such as `"global:0"`; never the path).

The lists are ordered `{ "path": glob, "effect": "allow" | "ask" }` entries, `~` expanded, read in this order, and the last match wins:
1. the `trustedPaths` option, when it is a list;
2. `<global config dir>/trusted-paths.json`;
3. `<global config dir>/project/<project id>/trusted-paths.json`, a personal per-project list outside the repository. It can widen the global list (`allow`) or narrow it (`ask`).

A file holds a list, or `{ "paths": [...] }`. The files are read on every request, so an edit applies without a restart. A list in the repository itself (`trusted-paths.json`, `.opencode/`) is never read, so a cloned repository cannot trust itself more. If a list file cannot be parsed, no folder is trusted until it is fixed.

An entry covers its folder and everything below it: `/srv/data/*` and `/srv/data` both cover `/srv/data/a/b`. Before the match, a resource's trailing `/*` is removed, `..` is resolved, and on Windows separators and case are normalised. A resource on another machine (`gpu:/work/*`) never matches.

Limits:
- Only `external_directory`. A write to a trusted folder asks `edit` as its own request afterwards, and that is reviewed as usual; so is every shell command and MCP tool.
- A `required` request is never answered, and `escalate-only` never acts on the lists (it approves nothing).
- Agents can edit the list files, so make every edit reach the human. The plugin cannot do that itself; the user config can, with managed-policy entries that make such an edit a `required` ask:

  ```json
  {
    "policies": [
      { "action": "experimental.tool.auto", "resource": "edit:*trusted-paths*", "effect": "deny" },
      { "action": "experimental.tool.auto", "resource": "shell:*trusted-paths*", "effect": "deny" }
    ]
  }
  ```

  The shell entry matches the file name in the command, so a script that writes the file without naming it is not caught.

### OpenCode 2.x: reading a session's own saved tool output (`ownToolOutput`)

OpenCode 2.x saves output too long to show in two places under its data folder (`$XDG_DATA_HOME/opencode`):
- `tool-output/tool_<id>`: a tool result that OpenCode cut. The path is in the result's metadata (`outputPath`). Files stay 7 days.
- `shell/<project id>/sh_<id>.out`: a shell command's output. The path is in the shell tool's structured output (`fullOutputPath`). For a command moved to the background, the metadata also has its `shellID`.

Both folders are shared by all sessions. When the agent reads such a file, the read asks `external_directory` for the folder, and `read` too where the rules ask for paths outside the project. Trusting the folders with `trustedPaths` would let any session read every other session's saved output without a review.

With `ownToolOutput: true` and `mode: "may-allow"`, such a request is allowed in the evaluate hook without a model call when all of these hold:
1. The action is `external_directory` or `read`, and its resources name only the file's folder (`<folder>/*`) or only the file.
2. The call is a `read`, or a `grep` whose `path` is the file. Its `path` has no `..` part.
3. The file has the place and name form OpenCode gives it: directly in `tool-output` and named `tool_` + 12 hex digits + 14 letters and digits, or directly in a `shell/<project id>` folder and named `sh_` + the same + `.out`.
4. This session or a session above it saved the file (a subagent may read its parent's saved output):
   - the `outputPath` of a completed, truncated tool result in its messages;
   - `shell/<this project's id>/<shellID>.out` for the `shellID` of a completed shell result in its messages;
   - or the `fullOutputPath` of a shell call that completed while this plugin was running. The plugin records it from its own `tool.execute.after` hook, in memory.

   Paths are compared after resolving; on Windows, case and separators do not count.

The decision is logged with `source: "own_tool_output"`, without the path. With `reviewPath: "auto"`, the published ask is answered `once`.

Everything else is reviewed as usual: another session's file, a folder, a glob, a `grep` over a folder, a shell command, an edit or write, and a path in another form (`..`, a Windows short name such as `TOOL_2~1`). Text such as "full output saved to ..." never counts, because any command can print it.

Limits:
- If OpenCode keeps its data elsewhere, set `opencodeDataDir`.
- Only the messages since the session's last compaction count (the plugin reads at most the last 200 messages of each session). A file saved before that is reviewed.
- After a server restart, a foreground shell command's file from before the restart is reviewed: its path was only in memory. A background command's file is still found by its `shellID`.
- A file on another machine (an OpenCode environment path) is reviewed.
- A failed tool's long error message is saved too, but its path is only in the text, so reading it is reviewed.
- Another plugin can change a tool's metadata or output before this plugin sees it. The plugin does not try to catch this; the place and name checks limit it to files in the two folders.
- A forked session copies the original's messages, so it may read the original's saved outputs.
- `escalate-only` and `shadow` never settle these requests, and a `required` request is never answered.

### OpenCode 2.x: one review for a turn's edits to one file (`batchEdits`)

OpenCode 2.x creates all tool calls of an assistant message before it runs them, and an edit asks for permission while it holds that file's lock. So when the agent makes several edits to one file in one turn, the asks arrive one after another, and each one waits for its own review. With `batchEdits: "same-file"` (the default on the 2.x server), the first `edit` ask is reviewed together with the other `edit` and `write` calls of the same message that target the same file, have complete input, and have not run yet:

1. One model call returns a verdict per call (`callID`). Each call is still judged on its own; the prompt adds one line saying that the calls are consecutive edits to one file in one turn.
2. The current ask gets its own verdict.
3. The other `allow` verdicts are held in memory. When a later ask's call input (canonical JSON, path normalised) matches what was reviewed, it gets the held verdict with no model call, logged as `source: "batch"` with `batchRequestID`, the request whose review decided it.
4. Anything else gets a review of its own: a changed input, an ask with no tool source, a call the reply gave no valid verdict, an expired hold.

Every write still gets exactly one verdict from the reviewer model, and a held verdict is never applied to another call. Held verdicts are dropped when the session gets new input (a message the human types mid-turn included), on an abort, on any deny or ask verdict or rejected ask in the session, at the end of the message's step, and after `batchHoldMs`. If any call in a group gets deny or ask, none of the group's allows is held. If the human answers the first ask while the group review runs, the review is cancelled and nothing is held. Requests the managed policy marks `required` never reach the reviewer. Edits to different files, edits in different messages, and `patch` calls are not grouped. Without an event stream to clear holds, batching stays off.

### OpenCode 2.x: reading the files a command names (`readFiles`)

The reviewer normally sees only the command text, so `python3 build.py` is judged by the file name. With `readFiles: true`, the review prompt also lists the files the request names, by path and size only:

- for a shell command, each word that is an existing regular file, resolved against the call's `workdir` (else the session folder), `~` expanded; words with `$`, backticks or globs are skipped, because the plugin does not run the shell;
- for an edit, the file being edited, if it exists.

The reviewer may answer `{"decision": "read", "paths": [...]}` with paths copied from that list. The plugin then reads one page of each (the limits of OpenCode 2.x's own read tool: 2000 lines or 50 KB, lines cut at 2000 characters; a file with a NUL byte near its start is shown as binary) and asks once more, with the first prompt unchanged so the provider's prompt cache covers it. The second answer must be a decision. The reviewer is told to read any script the command runs or sources, and not to read plain data files. A path that was not offered makes the verdict invalid.

Files that may hold secrets are listed as not readable and never read: owner-only files (no group or other read permission; POSIX only, Windows has no such mode), files under `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `secret`, `secrets` or `.secrets` folders, `.env` files, keys and certificates (`.pem`, `.key`, `.p12`, `.pfx`, `.keystore`, ...), names with a whole part such as `auth`, `secret`, `token`, `password`, `credentials`, `key`, `apikey`, `pat` (personal access token) or `bearer`, and paths matching `secretPaths`. Whole parts only, so `path.py` and `patch.sh` stay readable. Withholding limits only what the reviewer reads: the request is still judged on its text and the conversation, and may be allowed. Diagnostics record counts only (`files_read`: offered, withheld, read, bytes), never paths. The usage ledger line sums both requests. 1.x has no read round.

On Windows, a word that starts with one `/` may be a Git Bash (MSYS) path: `/c/Users/x` is `C:\Users\x`, `/tmp` is the user's temp folder, and `/usr`, `/etc`, `/mingw64` are under the Git for Windows root (found from `git.exe` on `PATH`). A plugin cannot see which shell OpenCode runs, so `windowsShell` says it: `"bash"` tries the MSYS meaning first, `"powershell"` only the native one, and `"auto"` (default) the native one first, then MSYS. Git Bash reads `\` as an escape and PowerShell as a path separator, so `"powershell"` keeps backslashes in words, `"bash"` drops them, and `"auto"` tries both.

Limits: the file can change between the review and the run; scripts a script calls are not followed; paths built at run time are not resolved.

### OpenCode 2.x: reviewing allowed writes (`writeReview`)

With `writeReview: true`, a write or edit the rules already allow is still reviewed unless every file it touches has an extension in `writeReviewSkip` (default: `.md .markdown .txt .rst .adoc .csv .tsv .log .png .jpg .jpeg .gif .webp`, files no program runs). These are reviewed whatever their extension: `AGENTS.md`, `CLAUDE.md`, `CONTEXT.md`, `SKILL.md`; anything under a `.opencode`, `.claude` or `.agents` folder, a folder named in `agentFolders`, or the global config directory; anything under `.git`, `.vscode` or `.idea`; `requirements*.txt`, `constraints*.txt` and `CMakeLists.txt`; paths that may hold secrets (as for `readFiles`, including `secretPaths`); the files named in `instructions`; and paths matching `writeReviewAlways`. The request is reviewed like an ask, so an allow verdict keeps it allowed and a deny blocks it. The reviewer is told to judge what running or loading the result would do. With `reviewPath: "reply"` the write is raised to ask and reviewed on the reply path.

With `reviewPath: "auto"` and a later hook that raises allows to ask, a skipped edit would otherwise be the one request that still gets a model call (on the reply path) and a visible prompt. So in `may-allow` mode, an allowed edit whose files are all skipped and all inside the session's folder or project is settled in the evaluate hook with no model call: it is recorded as allowed (debug source `write_skip`), and the later ask is answered `once` from that record. Not in shadow mode, never for a `required` ask, and never for a file outside the project.

## Choosing Rules

Use OpenCode's three permission outcomes deliberately:

| Rule | Use it for | Plugin behavior |
| --- | --- | --- |
| `allow` | Routine, expected work that should never wait | OpenCode runs it immediately; the reviewer is not called. |
| `ask` | Risk depends on user intent, target, or scope | Auto Permissions reviews context and replies once. |
| `deny` | Actions that must never run in your environment | OpenCode blocks it immediately; the reviewer cannot override it. |

For unattended multi-agent work, prefer `allow` for ordinary reads, edits, tests, builds, and source-control inspection. Prefer `ask` over `deny` for commands that can be legitimate in the right context. Reserve `deny` for firm organizational or personal boundaries.

Avoid an all-`ask` configuration unless you are evaluating the plugin in `shadow` mode. It adds model latency to every tool call and makes reviewer outages affect routine work.

### Example: a real OpenCode 2.x setup

This is the maintainer's own server configuration. Paths are replaced with `true`, which writes the logs to the default place. Rules for other plugins' tools are left out.

OpenCode adds the top-level `permissions` to every agent, after that agent's built-in rules, and the last matching rule wins. For the default `build` and `general` agents the built-in rules are `*` allow and `*.env` read ask, so the top-level rules only make them stricter. But the same rules would also override the built-in denies of the read-only agents: `edit * allow` would let `plan` and `explore` edit, and `title` and `summary` deny everything. The `agents` block puts those denies back; OpenCode applies it after the top-level rules. OpenCode leaves a tool out of an agent's tool list when its action is denied for every resource, so with this block `explore` is not offered `edit` or `write` at all.

```json
{
  "permissions": [
    { "action": "shell", "resource": "*", "effect": "ask" },
    { "action": "edit", "resource": "*", "effect": "allow" },
    { "action": "edit", "resource": "*AGENTS.md", "effect": "ask" },
    { "action": "edit", "resource": "*CLAUDE.md", "effect": "ask" },
    { "action": "read", "resource": "*.env", "effect": "ask" },
    { "action": "read", "resource": "*.env.*", "effect": "ask" },
    { "action": "read", "resource": "*.env.example", "effect": "allow" },
    { "action": "external_directory", "resource": "*", "effect": "ask" },
    { "action": "external_directory", "resource": "/tmp/*", "effect": "allow" },
    { "action": "external_directory", "resource": "/tmp/claude-*", "effect": "ask" }
  ],
  "agents": {
    "plan": {
      "permissions": [
        { "action": "edit", "resource": "*", "effect": "deny" },
        { "action": "edit", "resource": "~/.opencode/plan/*", "effect": "allow" },
        { "action": "external_directory", "resource": "~/.opencode/plan/*", "effect": "allow" }
      ]
    },
    "explore": { "permissions": [{ "action": "edit", "resource": "*", "effect": "deny" }] },
    "title": { "permissions": [{ "action": "*", "resource": "*", "effect": "deny" }] },
    "summary": { "permissions": [{ "action": "*", "resource": "*", "effect": "deny" }] }
  },
  "plugins": [
    {
      "package": "opencode-auto-permissions",
      "options": {
        "model": "deepseek/deepseek-flash",
        "mode": "may-allow",
        "instructions": true,
        "ask": true,
        "sessionApprovals": false,
        "readFiles": true,
        "writeReview": true,
        "outsidePaths": [
          { "path": "/tmp/*", "effect": "allow" },
          { "path": "/tmp/claude-*", "effect": "ask" }
        ],
        "debug": true,
        "usage": true
      }
    }
  ]
}
```

`plan` may write only its plan files, which OpenCode keeps in `~/.opencode/plan/`, outside every project; the `external_directory` allow lets those writes skip the reviewer. If other plugins add tools, deny them for `explore` too. `reviewPath` is not set, so the review runs in the evaluate hook (`"evaluate"`). `outsidePaths` acts only on shell commands the rules allow, so with `shell` set to `ask` it changes nothing here. With this configuration, a tool call from the `build` or `general` agent goes through these steps:

```mermaid
flowchart TD
    call(["Tool call"]) --> rules{"OpenCode rules for the agent<br>built-in, then top-level, then agents block<br>last match wins"}
    rules -->|deny| blocked1["Blocked<br>no hook runs"]
    rules -->|"allow: read, glob, grep, web,<br>paths under /tmp"| run1["Runs<br>no review, no card"]
    rules -->|"allow: edit"| skip{"writeReview: every file<br>a skip-listed type, such as .md,<br>and not always reviewed?"}
    skip -->|yes| run1
    skip -->|no| review
    rules -->|"ask: shell, paths outside the project,<br>AGENTS.md or CLAUDE.md edits,<br>.env reads"| review["Reviewer model in the evaluate hook<br>with instruction-file rules (instructions)<br>may read the files the request names (readFiles)"]
    review -->|allow| run2["Runs<br>no card (may-allow)"]
    review -->|deny| blocked2["Blocked before any card<br>the agent gets the reason"]
    review -->|"ask: the human asked for something<br>an instruction-file rule forbids"| card["Card for the human"]
    review -->|"review failed or timed out"| card
    card --> human(["Human answers"])
```

An edit outside the project is checked twice: first as `external_directory` (an ask, so reviewed), then as `edit` (an allow, so it goes to the `writeReview` step). No later hook raises the reviewer's allow back to ask on this server. If your distribution adds one, see [`reviewPath`](#opencode-2x-a-later-hook-that-overrides-the-verdict-reviewpath).

## Configuration

The plugin tuple accepts these options:

| Option | Default | Description |
| --- | --- | --- |
| `model` | Requesting session model | Optional dedicated reviewer model in `provider/model` form. |
| `variant` | Selected model's default | Optional reviewer-only model variant. Use `"low"` when supported for faster decisions. |
| `sessionApprovals` | `true` | Reuse guarded, pattern-specific approvals immediately for the current session. Set `false` for one-time approvals only. |
| `timeoutMs` | `30000` | Per-model timeout from 100 to 900,000 milliseconds (15 minutes). A fallback gets its own budget, so two model attempts can take up to 30 minutes at the maximum (plus context/reply overhead). Raise this for slow local models, which can need several minutes for a long review prompt. |
| `userMessageCount` | `8` | Recent user messages included in review context, from 1 to 20. |
| `shadow` | `false` | Evaluate and record decisions without replying to permission requests. |
| `ask` | `false` | Let the reviewer leave a conflict between a human request and an instruction-file rule to the human, through OpenCode's own prompt. See [Leaving a Conflict to the Human](#leaving-a-conflict-to-the-human). |
| `runtime` | `"auto"` | Diagnostics override: `"auto"`, `"stable"`, or `"v2"`. Leave this on `"auto"` in normal use. |
| `debug` | `false` | Write the latest 100 privacy-minimized outcomes to a JSONL file. Use `true` for the default path or provide a file path. |
| `usage` | `false` | Append each model attempt's token counts and cost to an uncapped JSONL ledger. Use `true` for the default path or provide a file path. See [Usage Ledger](#usage-ledger). |
| `instructions` | `false` | Give the reviewer the project's instruction files. `true` finds the same files OpenCode loads for the session; a list names files explicitly, relative to the session directory or starting with `~/`. See [Project Instructions](#project-instructions). |
| `mode` | `"escalate-only"` | `"escalate-only"`: the plugin may only make a request stricter (allow to ask, ask to deny) and never approves one, so an approved request still goes to the human. `"may-allow"`: the plugin may also approve an ask. A request OpenCode marks `required` (a managed-policy ask) is never approved in either mode. See [Modes](#modes). |
| `reviewAllowed` | `false` | OpenCode 2.x only: also review requests the rules already allow, so the reviewer can escalate them to ask or deny. Each one costs a model call. |
| `outsidePaths` | unset (off) | OpenCode 2.x only. An ordered list of `{ "path": glob, "effect": "allow" \| "ask" }`, last match wins, `~` expanded. When set, every shell command is checked: if a path argument (absolute, `~`, `$HOME`, a `..` path, a redirect target or a `--opt=value`) is outside the project and not allowed by the list, or cannot be read because of `$VAR`, backticks or `$(...)`, an allowed command is escalated to ask and reviewed. Commands inside the project and the allowed folders cost no model call. OpenCode 2.x checks shell commands against `external_directory` only for `cd`-style targets, so without this `cat ~/.ssh/key` is never asked about. Best effort: a script or interpreter one-liner can reach files it does not name. Example: `[{ "path": "/tmp/*", "effect": "allow" }, { "path": "/tmp/claude-*", "effect": "ask" }]`. On Windows, `windowsShell` decides how a word is read, as for `readFiles`; drive paths (`C:\x`), `..\` paths and `~\` also count, `/dev/null`, `$null` and `NUL` never escalate, and a word is in scope when any path it may mean is (its Git Bash form such as `/tmp/x`, the drive path Git Bash maps it to, or the native path). |
| `reviewPath` | `"evaluate"` | OpenCode 2.x only: `"evaluate"`, `"reply"` or `"auto"`. Use `"reply"` or `"auto"` when a later evaluate hook (a distribution's "post" plugin) can turn the reviewer's allow back into ask. See [A later hook that overrides the verdict](#opencode-2x-a-later-hook-that-overrides-the-verdict-reviewpath). |
| `trustedPaths` | unset (off) | OpenCode 2.x, `may-allow` only. `true` reads the `trusted-paths.json` files; a list of `{ "path": glob, "effect": "allow" \| "ask" }` is used first, then the files. An `external_directory` request whose every folder is inside an `allow` entry is allowed without a model call. See [Trusted folders](#opencode-2x-trusted-folders-trustedpaths). |
| `batchEdits` | `"same-file"` | OpenCode 2.x server only. `"same-file"`: the first edit ask reviews the turn's other edits to the same file in the same model call, and their allow verdicts are held until their asks arrive. `false`: one review per ask. See [One review for a turn's edits to one file](#opencode-2x-one-review-for-a-turns-edits-to-one-file-batchedits). |
| `ownToolOutput` | `false` | OpenCode 2.x evaluate hook, `may-allow` only. Allow a `read` (or a one-file `grep`) of a saved tool or shell output of this session or a session above it, without a model call. See [Reading a session's own saved tool output](#opencode-2x-reading-a-sessions-own-saved-tool-output-owntooloutput). |
| `opencodeDataDir` | OpenCode's | OpenCode's data folder, which holds `tool-output` and `shell`, for `ownToolOutput`. Defaults to `$XDG_DATA_HOME/opencode`, else `~/.local/share/opencode`. `~` is expanded. |
| `readFiles` | `false` | OpenCode 2.x server only. List the files a shell command names (and an edit's target) in the review prompt; the reviewer may read one page of some before deciding. Secret-looking and owner-only files are never read. See [Reading the files a command names](#opencode-2x-reading-the-files-a-command-names-readfiles). |
| `readFilesMax` | `8` | Files listed per request, from 1 to 32. |
| `writeReview` | `false` | OpenCode 2.x only. Review writes and edits the rules allow, except files whose extension is in `writeReviewSkip`. See [Reviewing allowed writes](#opencode-2x-reviewing-allowed-writes-writereview). |
| `writeReviewSkip` | prose, data and image extensions | Lower-case extensions with the dot. Replaces the default list. |
| `writeReviewAlways` | `[]` | Wildcard paths (`~` expanded) reviewed even when their extension is skipped. On Windows, `\` and `/` match each other and case is ignored, as in all path wildcards here. |
| `agentFolders` | `[]` | Folder names agents load config or instructions from, added to `.opencode`, `.claude` and `.agents`. Writes under them are always reviewed. |
| `secretPaths` | `[]` | Wildcard paths (`~` expanded) that may hold secrets, added to the built-in patterns: `readFiles` never reads them and `writeReview` always reviews writes to them. |
| `windowsShell` | `"auto"` | Windows only, for `readFiles` and `outsidePaths`: `"bash"` (Git Bash paths first, `\` is an escape), `"powershell"` (native paths only, `\` is a separator) or `"auto"` (both). |
| `batchHoldMs` | `300000` | How long a held batch verdict stays usable, from 1,000 to 3,600,000 milliseconds. Holds are also dropped at the end of the step and on new input, abort, deny, ask or reject. |
| `globalConfigDir` | OpenCode's | The global config directory used to find the global `AGENTS.md` and the `trusted-paths.json` files. Defaults to `OPENCODE_CONFIG_DIR`, else `$XDG_CONFIG_HOME/opencode`. For a distribution that keeps its config elsewhere. |
| `maxOutputTokens` | unset | Output-token cap for the reviewer's own requests, from 64 to 1,000,000, set through OpenCode's `chat.params` hook (1.x) or session `generate` hook (2.x) for the reviewer agent only. It covers both model attempts (the fallback runs as the reviewer agent too) and never changes other agents. Use it with a slow local model, where one runaway review would otherwise hold the server for the model's whole output limit. A cut-off reply is an invalid decision, so it fails closed. |
| `instructionsMaxChars` | `64000` | Cap on the combined instruction text, from 1,000 to 500,000 characters. Over the cap, the middle is cut and the start and end are kept. |

Start with `shadow: true` if you want to observe behavior before enabling automatic replies. Because options are an advanced manual configuration, edit both generated entries so the server and TUI receive identical settings.

No configuration tuple is required. To override the automatic session-model selection with a dedicated reviewer model, or to use other advanced options, replace the package string in both generated plugin entries with the same options tuple:

```json
[
  "opencode-auto-permissions",
  { "model": "cloudflare-workers-ai/@cf/deepseek-ai/deepseek-v4-flash-0731", "variant": "none" }
]
```

Keep the entries in `~/.config/opencode/opencode.json` and, on older V2 betas that use it, `~/.config/opencode/cli.json` synchronized. A fast, reliable model that follows JSON instructions works best; deep reasoning adds unnecessary latency for permission review. Restart OpenCode after changing either file.

With `debug: true`, diagnostics are written to `$XDG_STATE_HOME/opencode/auto-permissions/decisions.jsonl` (normally `~/.local/state/opencode/auto-permissions/decisions.jsonl`). Records include action type, timing, verdict, reason, reply result, and failure category. Commands, paths, tool inputs, and conversation text are not logged.

### Usage Ledger

Reviewer sessions are deleted after each review, so their token use appears nowhere in OpenCode's own history. With `usage: true`, each model attempt that returned at least one turn appends one line to `$XDG_STATE_HOME/opencode/auto-permissions/usage.jsonl` (normally `~/.local/state/opencode/auto-permissions/usage.jsonl`). The plugin never truncates or rotates this file.

```json
{"ts":"2026-10-31T15:38:05.986Z","requestID":"per_…","sessionID":"ses_…","providerID":"deepseek","modelID":"deepseek-flash","attempt":1,"outcome":"decision","turns":2,"tokens":{"input":146,"output":44,"reasoning":224,"cache":{"read":1408,"write":0}},"cost":0.000186924}
```

- `sessionID` is the root coding session the request came from, not the deleted reviewer session.
- `attempt` is 2 for a fallback to the session's own model after the configured reviewer model failed.
- `outcome` is `decision`, `failure` (timeout, error, or invalid output), or `cancelled` (the request was answered elsewhere first).
- `turns` counts the reviewer turns summed into the line. A model that rejects structured output adds a turn for the text-JSON retry; that failed turn usually carries zero tokens.
- `cost` is OpenCode's own figure and is omitted when OpenCode reported none.
- A turn cut off by a timeout or cancellation returns no counts, so its partial use is missing from the line.

Concurrent identical requests share one review and therefore one line. Like the diagnostics, the ledger holds no prompts, reasons, commands, or paths.

Access to this bounded diagnostics file is deterministically allowed by the plugin so troubleshooting cannot be blocked by speculative sensitivity concerns. This exception applies only to Auto Permissions' own `decisions.jsonl` path.

Reviewer sessions are standalone rather than children of the active coding session. This keeps reviewer model and variant state isolated from the main agent and its displayed reasoning level.

Concurrent identical requests share one model review. Once a narrow, non-sensitive session pattern is approved, later matching requests in the same root session are approved without another model call. Destructive operations, pushes, publishing, deployments, credential access, and broad wildcard patterns remain one-time decisions.

The plugin does not force a universal reasoning level because variant names differ by provider. Omitting `variant` uses the selected model's variant. Avoid high or maximum reasoning for permission review unless your policy requires unusually complex analysis.

## Compatibility

The compatibility baseline was acceptance-tested in the real TUI with:

- OpenCode stable `1.18.12`
- OpenCode V2 `0.0.0-beta-202608110357`
- OpenCode V2 `2.3.0` (server-side review, multi-client deduplication, and fail-closed paths)
- OpenCode V2 `2.4.5` and `2.5.1` (evaluate-hook review): `opencode run` and a headless `opencode serve` driven through its API, in `may-allow` and `escalate-only` modes, plus a deny verdict from a stub reviewer. The deny reason reached the agent in both versions. The plugin was installed from a local directory. The web UI was not clicked; it uses the same server path as the API test.

Newer V2 builds (September 2026 and later) renamed the permission event payloads (`permission.v2.asked` back to `permission.asked`, and the reusable-pattern field from `always` to `save`); the plugin accepts both shapes. Current V2 builds review permissions on the server; older V2 betas and stable runtimes use the TUI or stable adapter. See the [compatibility notes](docs/COMPATIBILITY_SPIKE.md) for implementation evidence and known protocol differences.

## Development

This section is only for contributors. Users installing through `opencode plugin` do not need Bun or a repository checkout.

Development requires [Bun](https://bun.sh/) and Node.js 22 or later:

```bash
bun install
bun run verify
```

`verify` runs strict TypeScript checks, the test suite, a production build, and package export smoke tests. Isolated runtime launchers are also available:

```bash
bun run test:stable
bun run test:v2
```

The launchers leave normal OpenCode configuration and session data untouched. See [Testing](docs/TESTING.md) for setup and acceptance scenarios.

Contributions go through pull requests with prefixed branches. See [Contributing](CONTRIBUTING.md).

## License

[MIT](LICENSE)

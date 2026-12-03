import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { readOnlySettings } from "../src/agy.ts"
import { Gate, findAgy, run, type Progress } from "../src/run.ts"

setDefaultTimeout(30_000)

const agy = path.join(import.meta.dir, "bin", "agy")
const dir = mkdtempSync(path.join(tmpdir(), "opencode-antigravity-"))
const repo = path.join(dir, "repo")
const log = path.join(dir, "agy.log")
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo })

beforeAll(() => {
  mkdirSync(repo)
  git("init", "-q")
  writeFileSync(path.join(repo, "a.txt"), "a\n")
  process.env.FAKE_AGY_LOG = log
  process.env.FAKE_AGY_PIDS = path.join(dir, "pids.json")
})
afterAll(() => {
  delete process.env.FAKE_AGY_LOG
  delete process.env.FAKE_AGY_PIDS
  rmSync(dir, { recursive: true, force: true })
})

const calls = () =>
  readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map(
      (line): { args?: string[]; settings?: { permissions: { deny: string[] } }; start?: number; end?: number; pid: number } =>
        JSON.parse(line),
    )

type Input = Parameters<typeof run>[0]
const gemini = (scenario: string, extra: Partial<Input> = {}, start = run) =>
  start({ agy, cwd: repo, prompt: `scenario:${scenario}`, model: "gemini-4-neon-high", ...extra })
const write = { root: repo, commands: true }

async function withShell<T>(script: string, body: () => Promise<T>) {
  process.env.FAKE_AGY_SH = script
  try {
    return await body()
  } finally {
    delete process.env.FAKE_AGY_SH
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe("run", () => {
  test("a finished run reports Gemini's answer, conversation, access and usage", async () => {
    const report = await gemini("success")
    expect(report).toEqual({
      status: "done",
      result: expect.stringMatching(/^Created \[hello\.txt\]\(file:\/\/\S+\) \(`hi`\) and ran `ls`/),
      conversation: "f6f6fa12-dae5-411e-87ea-53a7bc612af4",
      model: "gemini-4-neon-high",
      access: ["read"],
      changed: [],
      denied: [],
      usage: { inputTokens: 14850, outputTokens: 422, thinkingTokens: 190, cachedTokens: 16693, seconds: expect.any(Number) },
    })
    expect(report.usage.seconds).toBeLessThan(10)
  })

  test("a follow-up reports this run's tokens, not the conversation's running total", async () => {
    const report = await gemini("schema", { conversation: "919df808-793b-4365-8fef-f645b6313390" })
    expect(report.usage).toMatchObject({ inputTokens: 10613 + 2591, outputTokens: 295 + 154 })
  })

  test("a schema run returns the structured answer as data", async () => {
    expect((await gemini("schema", { schema: { type: "object" } })).data).toEqual({
      bug: "add subtracts b from a (a - b) instead of adding them (a + b)",
      wrote: false,
    })
  })

  test("denied tool steps are reported even though the run says SUCCESS", async () => {
    const report = await gemini("denied")
    expect(report.status).toBe("done")
    expect(report.denied).toEqual([
      'permission check failed for write_file "/repo/hello.txt": Permission denied for write_file(/repo/hello.txt). Matches user-configured deny rule.',
      'permission check failed for unsandboxed "ls": Permission denied for unsandboxed(ls). Matches user-configured deny rule.',
    ])
  })

  test("denied_actions add only what the denied steps didn't already name", async () => {
    const report = await gemini("actions")
    expect(report.denied).toEqual([
      'permission check failed for write_file "/repo/hello.txt": user denied permission for write_file(/repo/hello.txt)',
    ])
  })

  test("an interrupted run is stopped, not failed", async () => {
    const report = await gemini("interrupted")
    expect(report).toMatchObject({ status: "stopped", conversation: "88c7cdac-c475-4db8-9607-63dbdd141b4d" })
  })

  test("a model agy rejects fails with its model list on one line", async () => {
    const report = await gemini("badmodel")
    expect(report.status).toBe("failed")
    expect(report.result).toStartWith('invalid model selection (--model "gemini-3.8-flash-low" --effort ""): model gemini-3.8-flash-low')
    expect(report.result).toContain(" Available models: Gemini 4 Neon (High), Gemini 4 Neon (XHigh),")
    expect(report.result).not.toContain("\n")
  })

  test("changed lists files written during the run, and already-dirty files only when they change", async () => {
    writeFileSync(path.join(repo, "dirty.txt"), "before\n")
    const report = await withShell("echo written > notes.md", () => gemini("success", { write }))
    expect(report.changed).toEqual(["notes.md"])
  })

  test("changed includes files from commits made during the run", async () => {
    writeFileSync(path.join(repo, "qa.txt"), "one\n")
    git("add", "qa.txt")
    git("commit", "-qm", "one")
    const report = await withShell("echo two > qa.txt && git -c user.name=t -c user.email=t@t commit -qam two", () =>
      gemini("success", { write }),
    )
    expect(report.changed).toEqual(["qa.txt"])
  })

  test("changed includes a symlink pointed somewhere else", async () => {
    for (const name of ["t1", "t2"]) {
      writeFileSync(path.join(repo, name), "same\n")
      utimesSync(path.join(repo, name), 1, 1)
    }
    symlinkSync("t1", path.join(repo, "link"))
    const report = await withShell("ln -sfn t2 link", () => gemini("success", { write }))
    expect(report.changed).toEqual(["link"])
  })

  test("running out of quota reports when it resets", async () => {
    const report = await gemini("quota")
    expect(report.status).toBe("quota")
    expect(report.resetsAt).toBe("2026-12-02T03:00:00.000Z")
  })

  test("a run with no result fails with agy's own error", async () => {
    const report = await gemini("crash")
    expect(report).toMatchObject({ status: "failed", result: "Error: authentication required. Run `agy` to sign in." })
  })

  test("a follow-up resumes the conversation and stays read-only", async () => {
    await gemini("success", { conversation: "c1" })
    const args = calls().at(-2)?.args ?? []
    expect(args.slice(args.indexOf("--settings"), args.indexOf("--settings") + 2)).toEqual([
      "--settings",
      JSON.stringify(readOnlySettings()),
    ])
    expect(args.slice(-2)).toEqual(["--conversation", "c1"])
  })

  test("progress reports the current Gemini tool and step count", async () => {
    const updates: Progress[] = []
    await gemini("success", { progress: (update) => updates.push(update) })
    expect(updates[0]).toEqual({ state: "queued", steps: 0 })
    expect(updates).toContainEqual({ state: "running", steps: 3, tool: "write_file" })
    expect(updates.at(-1)).toEqual({ state: "running", steps: 6, tool: "run_command" })
  })

  test("a SUCCESS result from an agy that then exits non-zero is not done", async () => {
    const report = await gemini("unclean")
    expect(report).toMatchObject({ status: "failed", result: "agy exited with code 3 after status SUCCESS." })
  })

  test("a stop while the run is being prepared never starts agy", async () => {
    const before = calls().length
    const stop = new AbortController()
    const report = await gemini("success", {
      signal: stop.signal,
      progress: (update) => update.state === "queued" && queueMicrotask(() => stop.abort()),
    })
    expect(report.status).toBe("stopped")
    expect(calls().length).toBe(before)
  })

  test("stopping kills agy and everything in its process group, even what ignores SIGTERM", async () => {
    const stop = new AbortController()
    const report = await gemini("hang", {
      signal: stop.signal,
      progress: (update) => update.tool === "run_command" && stop.abort(),
    })
    const pids: number[] = JSON.parse(readFileSync(process.env.FAKE_AGY_PIDS ?? "", "utf8"))
    expect(report).toMatchObject({ status: "stopped", conversation: "f6f6fa12-dae5-411e-87ea-53a7bc612af4" })
    const deadline = performance.now() + 1_000
    while (pids.some(alive) && performance.now() < deadline) await Bun.sleep(10)
    expect(pids.map(alive)).toEqual([false, false, false])
  })

  test("signals go only to agy's process group, and none after the report", async () => {
    const sent: number[] = []
    const kill = process.kill
    process.kill = (pid: number, signal?: string | number) => {
      if (signal !== 0) sent.push(pid)
      return kill.call(process, pid, signal)
    }
    try {
      const stop = new AbortController()
      await gemini("interrupted", { signal: stop.signal, progress: (update) => update.steps > 0 && stop.abort() })
      const atReport = sent.length
      await Bun.sleep(300)
      expect(atReport).toBeGreaterThan(0)
      expect(sent.length).toBe(atReport)
      expect(sent.every((pid) => pid < 0)).toBe(true)
    } finally {
      process.kill = kill
    }
  })

  test("a stopped run reports on time but keeps the repo's write lock until agy has exited", async () => {
    const stop = new AbortController()
    await gemini("slowstop", { write, signal: stop.signal, progress: (update) => update.tool === "run_command" && stop.abort() })
    const reported = Date.now()
    await gemini("success", { write })
    const entries = calls()
    const stopped = entries.filter((entry) => entry.args?.includes("scenario:slowstop")).at(-1)
    const ended = entries.find((entry) => entry.end !== undefined && entry.pid === stopped?.pid)?.end ?? Infinity
    expect(reported).toBeLessThan(ended)
    expect(entries.at(-2)?.start ?? 0).toBeGreaterThanOrEqual(ended)
  })

  test("looking for changes never runs the repo's own git helpers", async () => {
    const marker = path.join(dir, "filter-ran")
    git("config", "filter.probe.clean", `touch ${marker}; cat`)
    try {
      writeFileSync(path.join(repo, ".gitattributes"), "*.probe filter=probe\n")
      writeFileSync(path.join(repo, "x.probe"), "one\n")
      git("add", ".gitattributes", "x.probe")
      git("commit", "-qm", "probe")
      rmSync(marker, { force: true })
      const report = await withShell("echo two > x.probe", () => gemini("success", { write }))
      expect(report.changed).toEqual(["x.probe"])
      expect(existsSync(marker)).toBe(false)
    } finally {
      git("config", "--unset", "filter.probe.clean")
    }
  })

  test("a process agy leaves behind holding its output is killed and doesn't hold up the report", async () => {
    const report = await gemini("straggler")
    const pids: number[] = JSON.parse(readFileSync(process.env.FAKE_AGY_PIDS ?? "", "utf8"))
    expect(report.status).toBe("done")
    expect(pids.map(alive)).toEqual([false, false])
  })

  test("at most two runs go at once and writes to one repo take turns, across plugin copies and path aliases", async () => {
    const copy: typeof import("../src/run.ts") = await import(`${path.join(import.meta.dir, "..", "src", "run.ts")}?copy`)
    const alias = path.join(dir, "alias")
    symlinkSync(repo, alias)
    const before = calls().length
    await Promise.all([
      gemini("slow"),
      gemini("slow", {}, copy.run),
      gemini("slow", { cwd: alias }, copy.run),
      gemini("slow", { write }),
      gemini("slow", { cwd: alias, write }, copy.run),
    ])
    const spans = calls().slice(before)
    const starts = spans.filter((entry) => entry.start !== undefined)
    const ends = new Map(spans.filter((entry) => entry.end !== undefined).map((entry) => [entry.pid, entry.end ?? 0]))
    const overlap = (at: number) => starts.filter((entry) => (entry.start ?? 0) <= at && at < (ends.get(entry.pid) ?? 0)).length
    expect(Math.max(...starts.map((entry) => overlap(entry.start ?? 0)))).toBe(2)
    const [first, second] = starts.filter((entry) => entry.args?.includes("--sandbox"))
    expect((second?.start ?? 0) >= (ends.get(first?.pid ?? 0) ?? Infinity)).toBe(true)
  })

  test("a run from inside a repo denies the secret files of the whole repo and of every added folder", async () => {
    const project = realpathSync(mkdtempSync(path.join(dir, "project-")))
    execFileSync("git", ["init", "-q"], { cwd: project })
    const shared = realpathSync(mkdtempSync(path.join(dir, "shared-")))
    mkdirSync(path.join(project, "app"))
    writeFileSync(path.join(project, ".env"), "DUMMY=not-a-secret\n")
    writeFileSync(path.join(shared, ".npmrc"), "DUMMY=not-a-secret\n")
    await gemini("success", { cwd: path.join(project, "app"), folders: [shared] })
    const call = calls().at(-2)
    expect(call?.args?.slice(9, 11)).toEqual(["--add-dir", shared])
    expect(call?.settings?.permissions.deny.slice(3)).toEqual([
      `read_file(${path.join(project, ".env")})`,
      `read_file(${path.join(shared, ".npmrc")})`,
    ])
  })

  test("a deny list too long for one argument goes to agy as a private settings file, removed after the run", async () => {
    const big = mkdtempSync(path.join(dir, "big-"))
    for (let index = 0; index < 400; index++) writeFileSync(path.join(big, `${"k".repeat(150)}${index}.pem`), "")
    await gemini("success", { cwd: big })
    const call = calls().at(-2)
    const args = call?.args ?? []
    const file = args[args.indexOf("--settings") + 1] ?? ""
    expect(file).toEndWith("settings.json")
    expect(call?.settings?.permissions.deny).toHaveLength(403)
    expect(existsSync(file)).toBe(false)
  })
})

describe("agy", () => {
  test("only an executable file counts as agy, not a directory with its name", () => {
    const shadow = path.join(dir, "shadow")
    mkdirSync(path.join(shadow, "agy"), { recursive: true })
    expect(findAgy({ PATH: [shadow, path.dirname(agy)].join(path.delimiter) })).toBe(agy)
  })
})

describe("gate", () => {
  test("a stop while queued leaves the queue without running", async () => {
    const gate = new Gate(1)
    const release = await gate.acquire([])
    const stop = new AbortController()
    const queued = gate.acquire([], stop.signal)
    stop.abort()
    expect(await queued.then(() => "ran", () => "stopped")).toBe("stopped")
    release()
    const next = await gate.acquire([])
    next()
  })
})

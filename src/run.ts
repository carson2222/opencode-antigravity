import { execFile, spawn, type ChildProcess } from "node:child_process"
import { accessSync, constants, statSync } from "node:fs"
import { lstat, mkdtemp, readlink, realpath, rm, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import {
  agyArgs,
  deniedFrom,
  parseEvent,
  parseModels,
  quota,
  settingsJson,
  tidyError,
  type Brief,
  type Result,
  type Step,
  type Usage,
} from "./agy.ts"
import { secretFiles } from "./secrets.ts"

export type Status = "done" | "failed" | "stopped" | "quota"
export type Access = "read" | "edit" | "commands"

export interface Report {
  readonly status: Status
  readonly result: string
  readonly data?: unknown
  readonly conversation: string
  readonly model: string
  readonly access: readonly Access[]
  readonly changed: readonly string[]
  readonly denied: readonly string[]
  readonly usage: {
    readonly inputTokens: number
    readonly outputTokens: number
    readonly thinkingTokens: number
    readonly cachedTokens: number
    readonly seconds: number
  }
  readonly resetsAt?: string
}

export interface Progress {
  readonly state: "queued" | "running"
  readonly tool?: string
  readonly steps: number
}

export interface Run extends Brief {
  readonly agy: string
  readonly cwd: string
  readonly signal?: AbortSignal
  readonly progress?: (update: Progress) => void
}

const executable = (file: string) => {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** The user's own agy: PATH first, then the installer's default, since GUI apps often start with a bare PATH. */
export function findAgy(env: NodeJS.ProcessEnv = process.env) {
  const names = process.platform === "win32" ? ["agy.exe", "agy"] : ["agy"]
  const dirs = [...(env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute), path.join(homedir(), ".local", "bin")]
  return dirs.flatMap((dir) => names.map((name) => path.join(dir, name))).find(executable)
}

async function exec(file: string, args: readonly string[], cwd?: string, timeout = 60_000) {
  const maxBuffer = 64 * 1024 * 1024
  // Bun's node:child_process can emit 'exit' and 'close' before execFile attaches its callback: https://github.com/oven-sh/bun/issues/45483
  if (typeof Bun !== "undefined") {
    const child = Bun.spawn([file, ...args], { cwd, stdout: "pipe", stderr: "pipe", maxBuffer, timeout })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).arrayBuffer(),
      new Response(child.stderr).arrayBuffer(),
    ])
    if (stdout.byteLength > maxBuffer || stderr.byteLength > maxBuffer) throw new Error(`${file} exceeded the output limit`)
    if (code !== 0) throw new Error(Buffer.from(stderr).toString("utf8").trim() || `${file} exited with ${child.signalCode ?? code}`)
    return Buffer.from(stdout).toString("utf8")
  }
  return new Promise<string>((resolve, reject) =>
    execFile(file, args, { cwd, maxBuffer, timeout }, (error, stdout, stderr) =>
      error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout),
    ),
  )
}

export async function listModels(agy: string) {
  const models = parseModels(await exec(agy, ["models"]))
  if (models.length === 0) throw new Error("agy listed no models. Run `agy` once to sign in.")
  return models
}

/** Runs at most `limit` at once, and never two holding the same key. Waiters that fit go first; nothing is retried. */
export class Gate {
  private running = 0
  private readonly held = new Set<string>()
  private readonly waiting: { keys: readonly string[]; admit: () => void }[] = []

  constructor(private readonly limit: number) {}

  acquire(keys: readonly string[], signal?: AbortSignal) {
    return new Promise<() => void>((resolve, reject) => {
      const waiter = {
        keys,
        admit: () => {
          signal?.removeEventListener("abort", abort)
          this.running++
          for (const key of keys) this.held.add(key)
          let released = false
          resolve(() => {
            if (released) return
            released = true
            this.running--
            for (const key of keys) this.held.delete(key)
            this.drain()
          })
        },
      }
      const abort = () => {
        this.waiting.splice(this.waiting.indexOf(waiter), 1)
        reject(signal?.reason)
      }
      if (signal?.aborted) return reject(signal.reason)
      signal?.addEventListener("abort", abort, { once: true })
      this.waiting.push(waiter)
      this.drain()
    })
  }

  private drain() {
    for (const waiter of [...this.waiting]) {
      if (this.running >= this.limit) return
      if (waiter.keys.some((key) => this.held.has(key))) continue
      this.waiting.splice(this.waiting.indexOf(waiter), 1)
      waiter.admit()
    }
  }
}

interface Shared {
  readonly gate: Pick<Gate, "acquire">
  readonly live: Set<ChildProcess>
}

const SHARED = Symbol.for("opencode-antigravity")

// OpenCode can load the plugin more than once in one process (a module per location), so the run limit, the write
// locks and the processes to kill on exit live on the process, not the module.
function shared(): Shared {
  const holder: Record<symbol, Shared | undefined> = globalThis
  const existing = holder[SHARED]
  if (existing) return existing
  const created: Shared = { gate: new Gate(2), live: new Set() }
  holder[SHARED] = created
  process.once("exit", () => created.live.forEach((child) => kill(child, "SIGKILL")))
  return created
}

function kill(child: ChildProcess, name: NodeJS.Signals) {
  if (!child.pid) return
  if (process.platform === "win32") return void execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], () => {})
  try {
    process.kill(-child.pid, name)
  } catch {}
}

async function gitRoot(cwd: string) {
  return exec("git", ["rev-parse", "--show-toplevel"], cwd).then(
    (out) => out.replace(/\n$/, ""),
    () => undefined,
  )
}

const GIT = ["--no-optional-locks", "-c", "core.fsmonitor=false"]

interface Snapshot {
  readonly head?: string
  readonly files: Map<string, string>
}

async function identity(file: string) {
  const info = await lstat(file).catch(() => undefined)
  if (!info) return "gone"
  if (info.isSymbolicLink()) return `link:${await readlink(file).catch(() => "")}`
  return `${info.size}:${info.mtimeMs}`
}

const names = (out: string) => out.split("\0").filter(Boolean)

// HEAD plus every tracked and untracked file's identity, from git commands that never run repo-configured helpers:
// `git status` can run clean filters, and Gemini may edit .git/config. Undefined when git can't say.
async function snapshot(root: string | undefined): Promise<Snapshot | undefined> {
  if (!root) return undefined
  const [head, tracked, untracked] = await Promise.all([
    exec("git", [...GIT, "rev-parse", "--verify", "--quiet", "HEAD"], root).then(
      (sha) => sha.trim(),
      () => undefined,
    ),
    exec("git", [...GIT, "ls-files", "-z"], root).catch(() => undefined),
    exec("git", [...GIT, "ls-files", "-z", "--others", "--exclude-standard"], root).catch(() => undefined),
  ])
  if (tracked === undefined || untracked === undefined) return undefined
  const files = [...new Set([...names(tracked), ...names(untracked)])]
  const states = await Promise.all(files.map(async (file) => [file, await identity(path.join(root, file))] as const))
  return { ...(head ? { head } : {}), files: new Map(states) }
}

async function changes(root: string | undefined, before: Snapshot | undefined) {
  const after = await snapshot(root)
  if (!root || !before || !after) return []
  const { files } = before
  const dirty = [...new Set([...files.keys(), ...after.files.keys()])].filter((file) => files.get(file) !== after.files.get(file))
  const committed =
    after.head && after.head !== before.head
      ? await exec(
          "git",
          before.head
            ? [...GIT, "diff", "--name-only", "-z", "--no-renames", before.head, after.head]
            : [...GIT, "ls-tree", "-r", "--name-only", "-z", after.head],
          root,
        ).then(names, () => [])
      : []
  return [...new Set([...dirty, ...committed])].sort()
}

function deadline<T>(promise: Promise<T>, ms: number) {
  return Promise.race([promise, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms).unref())])
}

/** Resolves `ms` after `signal` aborts, and never if it doesn't. */
function afterStop(signal: AbortSignal | undefined, ms: number) {
  return new Promise<undefined>((resolve) => {
    const start = () => setTimeout(() => resolve(undefined), ms).unref()
    if (signal?.aborted) start()
    else signal?.addEventListener("abort", start, { once: true })
  })
}

function tail(text: string, lines = 20) {
  return text.trim().split("\n").slice(-lines).join("\n")
}

function total(steps: Iterable<Usage>) {
  const usage = { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0 }
  for (const step of steps) {
    usage.inputTokens += step.input_tokens ?? 0
    usage.outputTokens += step.output_tokens ?? 0
    usage.thinkingTokens += step.thinking_tokens ?? 0
    usage.cachedTokens += step.cache_read_tokens ?? 0
  }
  return usage
}

// agy gets SIGTERM and stops the commands it started (each in a process group of its own), which took it about 3.5s
// live; whatever is still in its group after this gets SIGKILL.
const GRACE_MS = 10_000
// OpenCode interrupts a stopped call about 5s after Stop, so a stopped report is out by then, finished or not.
const STOP_BUDGET_MS = 4_000

export async function run(input: Run): Promise<Report> {
  if (input.signal?.aborted) return report(input, { status: "stopped", result: "Stopped before Gemini started." })
  const root = await gitRoot(input.cwd)
  const repo = await realpath(root ?? input.cwd).catch(() => input.cwd)
  const keys = [...(input.write ? [`write:${repo}`] : []), ...(input.conversation ? [`conversation:${input.conversation}`] : [])]
  input.progress?.({ state: "queued", steps: 0 })
  const release = await shared()
    .gate.acquire(keys, input.signal)
    .catch(() => undefined)
  if (!release) return report(input, { status: "stopped", result: "Stopped before Gemini started." })
  let worker: Promise<unknown> = Promise.resolve()
  try {
    return await execute(input, root, repo, (exited) => (worker = exited))
  } finally {
    // A stopped report can return before agy exits; the slot and the repo stay held until it does.
    void worker.then(release)
  }
}

// Linux caps a single argument at 128 KiB; a deny list past this goes to agy as a settings file instead.
const INLINE_SETTINGS_KB = 64

async function settingsArg(json: string) {
  if (Buffer.byteLength(json) <= INLINE_SETTINGS_KB * 1024) return { arg: json, remove: async () => {} }
  const dir = await mkdtemp(path.join(tmpdir(), "opencode-antigravity-"))
  const file = path.join(dir, "settings.json")
  const remove = () => rm(dir, { recursive: true, force: true })
  return writeFile(file, json, { mode: 0o600 }).then(
    () => ({ arg: file, remove }),
    async (error: unknown) => {
      await remove()
      throw error
    },
  )
}

const failure = (error: unknown) => (error instanceof Error ? error : new Error(String(error)))

async function execute(
  input: Run,
  root: string | undefined,
  workspace: string,
  hold: (exited: Promise<unknown>) => void,
): Promise<Report> {
  const [before, secrets] = await Promise.all([
    snapshot(root),
    secretFiles([workspace, ...(input.folders ?? [])]).catch(failure),
  ])
  if (secrets instanceof Error) return report(input, { status: "failed", result: secrets.message })
  const settings = await settingsArg(settingsJson(input, secrets)).catch(failure)
  if (settings instanceof Error)
    return report(input, { status: "failed", result: `Could not write agy's settings file: ${settings.message}` })
  if (input.signal?.aborted) {
    await settings.remove()
    return report(input, { status: "stopped", result: "Stopped before Gemini started." })
  }
  const { live } = shared()
  const started = Date.now()
  let child: ChildProcess
  try {
    child = spawn(input.agy, agyArgs(input, settings.arg), {
      cwd: input.cwd,
      env: { ...process.env, PWD: input.cwd },
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    })
  } catch (error) {
    await settings.remove()
    return report(input, { status: "failed", result: `Could not start agy: ${failure(error).message}` })
  }
  live.add(child)

  let ended: number | undefined
  let escalate: ReturnType<typeof setTimeout> | undefined
  // The leader was just reaped, so its group ID can't have been reused while anything is left in the group.
  const end = () => {
    if (ended !== undefined) return
    ended = Date.now()
    clearTimeout(escalate)
    if (live.delete(child) && process.platform !== "win32") kill(child, "SIGKILL")
  }
  const exited = new Promise<{ code: number | null; error?: Error }>((resolve) => {
    child.once("error", (error) => {
      end()
      resolve({ code: null, error })
    })
    child.once("exit", (code) => {
      end()
      resolve({ code })
    })
    if (child.exitCode !== null || child.signalCode !== null) {
      end()
      resolve({ code: child.exitCode })
    }
  })
  hold(exited)
  const removed = exited.then(settings.remove).catch(() => {})
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()))
  const gaveUp = afterStop(input.signal, STOP_BUDGET_MS)

  const stop = () => {
    if (ended !== undefined) return
    kill(child, "SIGTERM")
    escalate = setTimeout(() => ended === undefined && kill(child, "SIGKILL"), GRACE_MS)
    escalate.unref()
  }
  if (input.signal?.aborted) stop()
  else input.signal?.addEventListener("abort", stop, { once: true })

  let conversation = input.conversation ?? ""
  let result: Result | undefined
  let stderr = ""
  let tool: string | undefined
  const steps: Step[] = []
  const usage = new Map<number, Usage>()
  const indexes = new Set<number>()
  input.progress?.({ state: "running", steps: 0 })

  child.stderr?.setEncoding("utf8")
  child.stderr?.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-64 * 1024)
  })
  if (child.stdout)
    createInterface({ input: child.stdout }).on("line", (line) => {
      const event = parseEvent(line)
      if (!event) return
      if (event.event === "init") conversation = event.conversation_id || conversation
      if (event.event === "result") result = event.result
      if (event.event !== "step_update") return
      const step = event.step_update
      conversation = step.conversation_id || conversation
      if (step.state !== "ACTIVE") steps.push(step)
      if (step.usage && typeof step.step_index === "number") usage.set(step.step_index, step.usage)
      const seen = indexes.size
      const last = tool
      if (typeof step.step_index === "number") indexes.add(step.step_index)
      tool = step.tool_name ?? tool
      if (indexes.size !== seen || tool !== last)
        input.progress?.({ state: "running", steps: indexes.size, ...(tool ? { tool } : {}) })
    })

  const exit = await Promise.race([exited, gaveUp])
  input.signal?.removeEventListener("abort", stop)
  const canSnapshot = exit && (await Promise.race([Promise.all([deadline(closed, 2_000), removed]), gaveUp]))
  child.stdout?.destroy()
  child.stderr?.destroy()
  const aborted = input.signal?.aborted ?? false
  const changed = canSnapshot ? ((await Promise.race([changes(root, before), gaveUp])) ?? []) : []
  const base = {
    conversation: result?.conversation_id || conversation,
    changed,
    denied: deniedFrom(steps, result?.denied_actions),
    usage: { ...total(usage.values()), seconds: ((ended ?? Date.now()) - started) / 1000 },
  }
  if (result?.status === "SUCCESS" && exit?.code === 0)
    return report(input, {
      ...base,
      status: "done",
      result: (result.response ?? "").trim(),
      ...(result.structured_output === undefined ? {} : { data: result.structured_output }),
    })
  if (aborted) return report(input, { ...base, status: "stopped", result: "Stopped by the user before Gemini finished." })
  if (exit?.error)
    return report(input, { ...base, status: "failed", result: `Could not start agy (${input.agy}): ${exit.error.message}` })
  const stopped =
    result?.status === "CANCELED" || result?.status === "INTERRUPTED" || result?.finished_reason === "interrupted"
  if (stopped) return report(input, { ...base, status: "stopped", result: "Gemini was interrupted before it finished." })
  const error = tidyError(
    (result?.status === "SUCCESS" ? undefined : result?.error) ||
      tail(stderr) ||
      `agy exited with code ${exit?.code}${result ? ` after status ${result.status}` : " without a result"}.`,
  )
  const limited = quota(error)
  if (limited) return report(input, { ...base, status: "quota", result: error, ...limited })
  return report(input, { ...base, status: "failed", result: error })
}

function access(input: Run): Access[] {
  if (!input.write) return ["read"]
  return input.write.commands ? ["read", "edit", "commands"] : ["read", "edit"]
}

function report(
  input: Run,
  outcome: Pick<Report, "status" | "result" | "data" | "resetsAt"> & Partial<Pick<Report, "conversation" | "changed" | "denied" | "usage">>,
): Report {
  return {
    status: outcome.status,
    result: outcome.result,
    ...(outcome.data === undefined ? {} : { data: outcome.data }),
    conversation: outcome.conversation ?? input.conversation ?? "",
    model: input.model,
    access: access(input),
    changed: outcome.changed ?? [],
    denied: outcome.denied ?? [],
    usage: outcome.usage ?? { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0, seconds: 0 },
    ...(outcome.resetsAt === undefined ? {} : { resetsAt: outcome.resetsAt }),
  }
}

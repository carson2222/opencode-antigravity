import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { CommandDefinition } from "@opencode/plugin/promise/command"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { CallID } from "@opencode/schema/tool"
import { gemini, type Host } from "../src/index.ts"

setDefaultTimeout(30_000)

const agy = path.join(import.meta.dir, "bin", "agy")
const dir = mkdtempSync(path.join(tmpdir(), "opencode-antigravity-plugin-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

type Answer = "allow" | "deny" | "reject"
const refuse = (answer: Answer, action: string) => {
  if (answer === "deny") throw Object.assign(new Error(`Permission denied: ${action}`), { _tag: "Tool.Error" })
  if (answer === "reject") throw new Error("The user rejected permission to use this specific tool call.")
}

function fakeHost(options: Record<string, unknown> = {}, permissions: Partial<Record<string, Answer>> = {}) {
  const asked: string[] = []
  const descriptions: string[] = []
  const commands: CommandDefinition[] = []
  const prompts: { text: string }[] = []
  const transforms: (() => void)[] = []
  const reloaded = Promise.withResolvers<void>()
  const registration = { dispose: async () => {} }
  const host: Host = {
    options,
    location: { directory: dir },
    tool: {
      transform: async (callback) => {
        const apply = () =>
          callback({
            list: () => [],
            get: () => undefined,
            namespace: () => {},
            add: (tool) => descriptions.push(tool.description),
            update: () => {},
            remove: () => {},
          })
        transforms.push(apply)
        apply()
        return registration
      },
      reload: async () => {
        transforms.forEach((apply) => apply())
        reloaded.resolve()
      },
    },
    command: {
      transform: async (callback) => {
        callback({ add: (definition) => commands.push(definition) })
        return registration
      },
    },
    session: {
      prompt: async (input) => prompts.push({ text: input.text }),
    },
    permission: {
      assert: async (input) => {
        asked.push(input.action)
        refuse(permissions[input.action] ?? "allow", input.action)
      },
    },
  }
  return { host, descriptions, commands, prompts, asked, reloaded: reloaded.promise }
}

const context = (codemode: boolean, progress: unknown[] = []) => ({
  codemode,
  sessionID: Session.ID.create(),
  agent: Agent.ID.make("build"),
  messageID: SessionMessage.ID.create(),
  id: CallID.make("call_1"),
  signal: new AbortController().signal,
  progress: async (update: unknown) => void progress.push(update),
})

describe("plugin", () => {
  test("lists agy's Gemini models in the tool description once they load", async () => {
    const { host, descriptions, reloaded } = fakeHost()
    await gemini(host, agy)
    expect(descriptions[0]).toContain("Default model: gemini-4-neon, effort high.")
    await reloaded
    expect(descriptions.at(-1)).toContain("Models: gemini-4-neon (low, medium, high, xhigh)")
    expect(descriptions.at(-1)).not.toContain("claude")
  })

  test("Code Mode fan-out gets every full report back, with live progress", async () => {
    const { host } = fakeHost({ effort: "low" })
    const call = await gemini(host, agy)
    const progress: unknown[] = []
    const reports = await Promise.all(
      ["a", "b", "c"].map((name) =>
        call?.({ prompt: `scenario:schema ${name}`, description: name, schema: { type: "object" } }, context(true, progress)),
      ),
    )
    expect(reports.map((report) => report?.output.data !== undefined)).toEqual([true, true, true])
    expect(reports[0]?.output.model).toBe("gemini-4-neon-low")
    expect(progress).toContainEqual(expect.objectContaining({ model: "gemini-4-neon-low", state: "running", tool: "read_file" }))
  })

  test("an unknown model fails before anything runs, listing the alternatives", async () => {
    const { host } = fakeHost()
    const call = await gemini(host, agy)
    await expect(call?.({ prompt: "x", description: "x", model: "gemini-9" }, context(false))).rejects.toThrow(
      /Available: gemini-4-neon/,
    )
  })

  test("a write run needs OpenCode's edit permission, and a denial stops it before agy starts", async () => {
    const { host, asked } = fakeHost({}, { edit: "deny" })
    const call = await gemini(host, agy)
    process.env.FAKE_AGY_SH = "echo written > notes.md"
    await expect(call?.({ prompt: "x", description: "x", write: true }, context(false))).rejects.toThrow(/edit/)
    delete process.env.FAKE_AGY_SH
    expect(asked).toEqual(["edit"])
    expect(await Bun.file(path.join(dir, "notes.md")).exists()).toBe(false)
  })

  test("commands are a separate grant: shell allowed adds them, shell denied leaves file edits only, a plain rejection stops", async () => {
    const access = async (shell: Answer) => {
      const call = await gemini(fakeHost({}, { shell }).host, agy)
      return call?.({ prompt: "x", description: "x", write: true }, context(false))
    }
    expect((await access("allow"))?.output.access).toEqual(["read", "edit", "commands"])
    const denied = await access("deny")
    expect(denied?.output.access).toEqual(["read", "edit"])
    expect(denied?.content).toContain("not run commands (OpenCode shell permission: Permission denied: shell)")
    await expect(access("reject")).rejects.toThrow(/rejected/)
  })

  test("the report text carries this run's time and tokens", async () => {
    const call = await gemini(fakeHost().host, agy)
    const report = await call?.({ prompt: "scenario:success", description: "x" }, context(false))
    expect(report?.content).toMatch(/^Gemini \(gemini-4-neon-high\) done after \d+s, 14,850 input and 422 output tokens \(190 thinking, 16,693 cached\)\./)
  })

  test("a brief too big for one argument fails before anything runs, pointing to a file instead", async () => {
    const call = await gemini(fakeHost().host, agy)
    await expect(call?.({ prompt: "x".repeat(101 * 1024), description: "x" }, context(false))).rejects.toThrow(
      /over the 100 KB limit\. Put the large context in a file in the workspace/,
    )
  })

  test("folders must be existing absolute directories, go to agy by real path, and only in read-only runs", async () => {
    const { host, asked } = fakeHost()
    const call = await gemini(host, agy)
    const run = (folders: string[], write = false) => call?.({ prompt: "x", description: "x", folders, write }, context(false))
    const shots = path.join(dir, "shots")
    mkdirSync(shots)
    writeFileSync(path.join(dir, "note.txt"), "")
    await expect(run(["shots"])).rejects.toThrow('Folder "shots" is not an absolute path.')
    await expect(run([path.join(dir, "missing")])).rejects.toThrow(/is not a directory/)
    await expect(run([path.join(dir, "note.txt")])).rejects.toThrow(/is not a directory/)
    await expect(run([shots], true)).rejects.toThrow(/only in read-only runs/)
    process.env.FAKE_AGY_LOG = path.join(dir, "agy.log")
    try {
      await run([shots])
    } finally {
      delete process.env.FAKE_AGY_LOG
    }
    const { args }: { args: string[] } = JSON.parse(readFileSync(path.join(dir, "agy.log"), "utf8").split("\n")[0] ?? "")
    expect(args.slice(args.indexOf("--add-dir"), args.indexOf("--add-dir") + 2)).toEqual(["--add-dir", realpathSync(shots)])
    expect(asked).toEqual([])
  })

  test("a folder outside the project needs OpenCode's external directory permission", async () => {
    const outside = mkdtempSync(path.join(tmpdir(), "opencode-antigravity-outside-"))
    try {
      const { host, asked } = fakeHost({}, { external_directory: "deny" })
      const call = await gemini(host, agy)
      await expect(call?.({ prompt: "x", description: "x", folders: [outside] }, context(false))).rejects.toThrow(
        /external_directory/,
      )
      expect(asked).toEqual(["external_directory"])
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  test("/gemini hands the user's task to the agent as a brief", async () => {
    const { host, commands, prompts } = fakeHost()
    await gemini(host, agy)
    const command = commands.find((item) => item.name === "gemini")
    await command?.execute({ sessionID: Session.ID.create(), prompt: { text: "audit the retry logic" }, delivery: "queue" })
    expect(prompts[0]?.text).toContain("Hand this task to Gemini with the gemini tool")
    expect(prompts[0]?.text).toContain("<task>\naudit the retry logic\n</task>")
  })
})

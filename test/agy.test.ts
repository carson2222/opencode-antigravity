import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { agyArgs, parseEvent, parseModels, pickModel, quota, readOnlySettings, writeSettings } from "../src/agy.ts"

const models = parseModels(readFileSync(path.join(import.meta.dir, "fixtures", "models.txt"), "utf8"))
const pick = (model: string, effort?: "low" | "max", allowOtherModels = false) =>
  pickModel(models, { model, ...(effort ? { effort } : {}), fallback: "high", allowOtherModels })

describe("models", () => {
  test("agy models groups effort-suffixed slugs into families", () => {
    expect(models.find((model) => model.family === "gemini-4-neon")?.efforts).toEqual(["low", "medium", "high", "xhigh"])
    expect(models.find((model) => model.family === "gemini-pro-orchestrator")?.efforts).toEqual([])
  })

  test("a family gets the default effort, an explicit effort, or the nearest one it has", () => {
    expect(pick("gemini-4-neon")).toBe("gemini-4-neon-high")
    expect(pick("gemini-4-neon", "low")).toBe("gemini-4-neon-low")
    expect(pick("gemini-4-neon", "max")).toBe("gemini-4-neon-xhigh")
    expect(pick("gemini-4-neon-medium")).toBe("gemini-4-neon-medium")
    expect(pick("gemini-pro-orchestrator", "low")).toBe("gemini-pro-orchestrator")
  })

  test("an unknown or non-Gemini model fails with the Gemini models on offer", () => {
    expect(() => pick("gemini-9")).toThrow(/Unknown Gemini model "gemini-9"\. Available: gemini-4-neon \(low, medium, high, xhigh\)/)
    expect(() => pick("claude-opus-5-5")).toThrow(/Available: (?!.*claude)/)
    expect(pick("claude-opus-5-5", undefined, true)).toBe("claude-opus-5-5-high")
  })
})

describe("settings", () => {
  test("read-only runs deny every command, write and MCP call, on the first run and on every follow-up", () => {
    expect(readOnlySettings()).toEqual({ agentMode: "", permissions: { deny: ["command(*)", "write_file(*)", "mcp(*)"] } })
    const settings = ["--settings", JSON.stringify(readOnlySettings())]
    const first = agyArgs({ prompt: "/model review", model: "gemini-4-neon-high" })
    const resumed = agyArgs({ prompt: "more", model: "gemini-4-neon-high", conversation: "c1" })
    expect(first).toEqual([
      "-p",
      "/model review",
      "--output-format",
      "stream-json",
      "--model",
      "gemini-4-neon-high",
      "--disable-slash-commands",
      ...settings,
    ])
    expect(resumed).toEqual(expect.arrayContaining([...settings, "--conversation", "c1"]))
  })

  test("write runs may write only under the project root, run commands only in the sandbox and only when granted, and never call MCP", () => {
    const write = agyArgs({ prompt: "fix", model: "m", write: { root: "/repo", commands: true }, schema: { type: "object" } })
    expect(write.slice(6)).toEqual([
      "--disable-slash-commands",
      "--settings",
      '{"agentMode":"","toolPermission":"proceed-in-sandbox","allowNonWorkspaceAccess":false,"permissions":{"allow":["write_file(/repo)"],"deny":["mcp(*)"]}}',
      "--sandbox",
      "--json-schema",
      '{"type":"object"}',
    ])
    expect(agyArgs({ prompt: "fix", model: "m", write: { root: "/repo", commands: false }, conversation: "c1" })).toEqual(
      expect.arrayContaining([
        "--settings",
        '{"agentMode":"","toolPermission":"proceed-in-sandbox","allowNonWorkspaceAccess":false,"permissions":{"allow":["write_file(/repo)"],"deny":["command(*)","mcp(*)"]}}',
        "--conversation",
        "c1",
      ]),
    )
  })

  test("secret files are denied by exact path in read-only and write runs, and folders join the workspace", () => {
    const secrets = ["/repo/.env", "/repo/sub/.env.local"]
    const denies = ["read_file(/repo/.env)", "read_file(/repo/sub/.env.local)"]
    expect(readOnlySettings(secrets).permissions.deny).toEqual(["command(*)", "write_file(*)", "mcp(*)", ...denies])
    expect(writeSettings({ root: "/repo", commands: true }, secrets).permissions.deny).toEqual(["mcp(*)", ...denies])
    expect(agyArgs({ prompt: "look", model: "m", folders: ["/shots", "/diff"] }).slice(9)).toEqual([
      "--add-dir",
      "/shots",
      "--add-dir",
      "/diff",
    ])
  })
})

describe("stream", () => {
  test("parses known events and ignores unknown ones", () => {
    expect(parseEvent('{"event":"init","conversation_id":"c1","init":{"cwd":"/x"}}')).toEqual({ event: "init", conversation_id: "c1" })
    expect(parseEvent('{"event":"future_thing"}')).toBeUndefined()
    expect(parseEvent("not json")).toBeUndefined()
  })

  test("null optional fields don't drop an event", () => {
    expect(parseEvent('{"event":"result","result":{"status":"SUCCESS","response":"ok","error":null,"denied_actions":null}}')).toEqual({
      event: "result",
      result: { status: "SUCCESS", response: "ok", error: null, denied_actions: null },
    })
  })

  test("quota errors carry the reset time when agy gives a valid one, in any case, and never throw", () => {
    const now = Date.parse("2026-12-01T00:00:00Z")
    expect(quota("RESOURCE_EXHAUSTED: resets at 2026-12-02T03:00:00Z", now)).toEqual({ resetsAt: "2026-12-02T03:00:00.000Z" })
    expect(quota("Quota exceeded. Resets in 2H 30M", now)).toEqual({ resetsAt: "2026-12-01T02:30:00.000Z" })
    expect(quota("Quota exceeded. Resets in 99999999999h", now)).toEqual({})
    expect(quota("model overloaded", now)).toBeUndefined()
  })
})

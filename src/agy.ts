import { Schema } from "effect"

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const
export type Effort = (typeof EFFORTS)[number]
export const Effort = Schema.Literals(EFFORTS)

export interface Model {
  readonly family: string
  readonly efforts: readonly Effort[]
}

export const DEFAULT_MODEL = "gemini-4-neon"
export const DEFAULT_EFFORT: Effort = "high"

const effortOf = (slug: string) => EFFORTS.find((effort) => slug.endsWith(`-${effort}`))

// `agy models` prints one `slug<TAB>label` line per model, with the effort baked into the slug (gemini-4-neon-high).
export function parseModels(text: string): Model[] {
  const families = new Map<string, Set<Effort>>()
  for (const line of text.split("\n")) {
    const slug = line.split("\t")[0]?.trim().toLowerCase()
    if (!slug || !line.includes("\t")) continue
    const effort = effortOf(slug)
    const family = effort ? slug.slice(0, -effort.length - 1) : slug
    const efforts = families.get(family) ?? new Set<Effort>()
    if (effort) efforts.add(effort)
    families.set(family, efforts)
  }
  return [...families].map(([family, efforts]) => ({
    family,
    efforts: EFFORTS.filter((effort) => efforts.has(effort)),
  }))
}

const isGemini = (model: Model) => model.family.startsWith("gemini-")

export function describeModels(models: readonly Model[], allowOtherModels: boolean) {
  return models
    .filter((model) => allowOtherModels || isGemini(model))
    .map((model) => (model.efforts.length ? `${model.family} (${model.efforts.join(", ")})` : model.family))
    .join(", ")
}

/**
 * The `--model` slug for a model family and effort. A model named with an effort (gemini-4-neon-low) keeps it unless
 * `effort` is set; an effort the model lacks falls to the nearest one it has, preferring the lower.
 */
export function pickModel(
  models: readonly Model[],
  request: { readonly model: string; readonly effort?: Effort; readonly fallback: Effort; readonly allowOtherModels: boolean },
) {
  const name = request.model.trim().toLowerCase()
  const suffix = effortOf(name)
  const model =
    models.find((item) => item.family === name) ??
    (suffix ? models.find((item) => item.family === name.slice(0, -suffix.length - 1)) : undefined)
  if (!model || !(request.allowOtherModels || isGemini(model)))
    throw new Error(
      `Unknown Gemini model "${request.model}". Available: ${describeModels(models, request.allowOtherModels)}.`,
    )
  if (model.efforts.length === 0) return model.family
  const wanted = EFFORTS.indexOf(request.effort ?? (model.family === name ? undefined : suffix) ?? request.fallback)
  const distance = (effort: Effort) => Math.abs(EFFORTS.indexOf(effort) - wanted) * 2 + (EFFORTS.indexOf(effort) > wanted ? 1 : 0)
  const effort = [...model.efforts].sort((a, b) => distance(a) - distance(b))[0]
  return effort ? `${model.family}-${effort}` : model.family
}

/**
 * Per-run settings for a read-only run. Deny beats every allow and every mode, and no command is safe to allow: agy
 * prefix-matches through file redirects, so even `command(git diff)` would allow `git diff > file`.
 * https://antigravity.google/docs/permissions https://antigravity.google/docs/cli/headless#permissions-in-headless-mode
 */
export function readOnlySettings(secrets: readonly string[] = []) {
  return {
    agentMode: "",
    permissions: { deny: ["command(*)", "write_file(*)", "mcp(*)", ...secrets.map(readFile)] },
  }
}

const readFile = (file: string) => `read_file(${file})`

export interface Grant {
  readonly root: string
  readonly commands: boolean
}

/**
 * Per-run settings for a write run. `write_file(<dir>)` grants that directory recursively and must be absolute with the
 * sandbox on; writes anywhere else stay unlisted, so headless soft-denies them. A `command` allow would also cover
 * commands run outside the sandbox, so commands get `proceed-in-sandbox` instead: sandboxed ones run, the rest ask and
 * are soft-denied. Pinning the default mode keeps `auto` from approving unsandboxed commands on accounts that have it.
 * The user's own rules merge in: their denies still win, and their allows still apply.
 * https://antigravity.google/docs/permissions https://antigravity.google/docs/cli/reference
 */
export function writeSettings(grant: Grant, secrets: readonly string[] = []) {
  return {
    agentMode: "",
    toolPermission: "proceed-in-sandbox",
    allowNonWorkspaceAccess: false,
    permissions: {
      allow: [`write_file(${grant.root})`],
      deny: [...(grant.commands ? [] : ["command(*)"]), "mcp(*)", ...secrets.map(readFile)],
    },
  }
}

export interface Brief {
  readonly prompt: string
  readonly model: string
  readonly write?: Grant
  readonly folders?: readonly string[]
  readonly schema?: unknown
  readonly conversation?: string
}

export const settingsJson = (brief: Brief, secrets: readonly string[] = []) =>
  JSON.stringify(brief.write ? writeSettings(brief.write, secrets) : readOnlySettings(secrets))

/**
 * `settings` is the JSON or a file holding it. --settings is never saved, so a follow-up that leaves it out runs with
 * the user's own settings: pass it every time.
 */
export function agyArgs(brief: Brief, settings = settingsJson(brief)) {
  return [
    "-p",
    brief.prompt,
    "--output-format",
    "stream-json",
    "--model",
    brief.model,
    "--disable-slash-commands",
    "--settings",
    settings,
    ...(brief.folders ?? []).flatMap((folder) => ["--add-dir", folder]),
    ...(brief.write ? ["--sandbox"] : []),
    ...(brief.schema === undefined ? [] : ["--json-schema", JSON.stringify(brief.schema)]),
    ...(brief.conversation ? ["--conversation", brief.conversation] : []),
  ]
}

const optional = <S extends Schema.Constraint>(schema: S) => Schema.optionalKey(Schema.NullOr(schema))
const text = optional(Schema.String)
const count = optional(Schema.Number)

const Usage = Schema.Struct({
  input_tokens: count,
  output_tokens: count,
  thinking_tokens: count,
  cache_read_tokens: count,
})
export type Usage = typeof Usage.Type

const Event = Schema.Union([
  Schema.Struct({ event: Schema.Literal("init"), conversation_id: text }),
  Schema.Struct({
    event: Schema.Literal("step_update"),
    step_update: Schema.Struct({
      conversation_id: text,
      step_index: count,
      state: text,
      step_type: text,
      tool_name: text,
      tool_info: optional(
        Schema.Struct({
          parameters: optional(Schema.Record(Schema.String, Schema.Unknown)),
          error: optional(Schema.Struct({ type: text, message: text })),
        }),
      ),
      usage: optional(Usage),
    }),
  }),
  Schema.Struct({
    event: Schema.Literal("result"),
    result: Schema.Struct({
      conversation_id: text,
      status: Schema.String,
      response: text,
      error: text,
      structured_output: Schema.optionalKey(Schema.Unknown),
      finished_reason: text,
      denied_actions: optional(Schema.Array(Schema.Struct({ action: text, display_name: text }))),
    }),
  }),
])
export type Event = typeof Event.Type
export type Result = Extract<Event, { event: "result" }>["result"]
export type Step = Extract<Event, { event: "step_update" }>["step_update"]

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Event))

export function parseEvent(line: string): Event | undefined {
  const event = decode(line)
  return event._tag === "Some" ? event.value : undefined
}

/**
 * What agy refused. A denied tool step ends in state ERROR with "permission check failed for <action> ..." while the run
 * still reports SUCCESS; `denied_actions` names actions headless couldn't prompt for, often the same ones.
 */
export function deniedFrom(steps: readonly Step[], actions: Result["denied_actions"]) {
  const fromSteps = steps.flatMap((step) => {
    const message = step.tool_info?.error?.message?.split("\n")[0]?.trim()
    return message?.startsWith("permission check failed") ? [message] : []
  })
  const fromActions = (actions ?? []).flatMap(({ action, display_name }) =>
    action && !fromSteps.some((message) => message.startsWith(`permission check failed for ${action} `))
      ? [display_name ? `${action} (${display_name})` : action]
      : [],
  )
  return [...new Set([...fromSteps, ...fromActions])]
}

/** agy's own error text, with its multi-line model list folded into one line. */
export function tidyError(error: string) {
  return error
    .replace(
      /\n\s*Available models:\s*\n([\s\S]*)$/,
      (_, list: string) =>
        ` Available models: ${list
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .join(", ")}.`,
    )
    .trim()
}

const QUOTA = /quota|rate.?limit|resource.?exhausted|\b429\b/i

/** Whether a failed run ran out of plan quota, and when it comes back if agy says so. */
export function quota(error: string, now = Date.now()): { readonly resetsAt?: string } | undefined {
  if (!QUOTA.test(error)) return undefined
  const stamp = error.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?/)?.[0]
  const relative = error.match(/resets?\s+in\s+((?:\d+\s*[hms]\s*)+)/i)?.[1]
  const seconds = [...(relative ?? "").matchAll(/(\d+)\s*([hms])/gi)].reduce((total, [, value, unit]) => {
    const scale = unit?.toLowerCase() === "h" ? 3600 : unit?.toLowerCase() === "m" ? 60 : 1
    return total + Number(value) * scale
  }, 0)
  const absolute = stamp ? Date.parse(stamp) : Number.NaN
  const at = new Date(!Number.isNaN(absolute) ? absolute : relative ? now + seconds * 1000 : Number.NaN)
  return Number.isNaN(at.getTime()) ? {} : { resetsAt: at.toISOString() }
}

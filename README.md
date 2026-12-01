# opencode-gemini

Give your OpenCode agent a Gemini colleague. The `gemini` tool hands a whole task to Gemini in Google's own Antigravity CLI (`agy`), on the Google AI plan you already pay for. Your agent gets back a report with Gemini's answer, typed data when it asks for it, the files that changed and the actions Gemini was blocked from.

![Demo](assets/demo.gif)

> [!NOTE]
> On Google AI Ultra, OpenCode is adding its own "Sign in with Google (AI Ultra)" ([anomalyco/opencode#67447](https://github.com/anomalyco/opencode/pull/67447), behind the `google_ai_plan` flag for now). That makes Gemini a regular OpenCode model. This plugin works on any plan, Pro included, and runs Antigravity's own agent with its own tools.

> [!IMPORTANT]
> On consumer Google AI plans, Google may use your Antigravity conversations to improve its products, and human reviewers may read them. You can opt out in Antigravity Settings. Do that before you send Gemini work code. See the [Terms of Service](https://antigravity.google/terms).

## How it works

Your agent writes a brief. The plugin runs `agy -p "<brief>" --output-format stream-json` in your project. Gemini plans and works with its own tools, and the plugin turns what it streams back into a report. Gemini sees the brief, plus its own earlier run when your agent continues one. The plugin never forwards your chat, system prompt or tools, and Gemini never calls back into OpenCode.

Runs use your plan's quota. If you turned on AI credits in Antigravity, a run past your quota can spend credits.

## Install

You need OpenCode 2.4.3 or newer and the [Antigravity CLI](https://antigravity.google/docs/cli/install). Run `agy` once to sign in. Then add the plugin to `~/.config/opencode/opencode.json`:

```json
{ "plugins": ["opencode-gemini"] }
```

The plugin looks for `agy` on your `PATH`, then in `~/.local/bin`.

## Options

```json
{
  "plugins": [{ "package": "opencode-gemini", "options": { "model": "gemini-4-carbon", "effort": "medium" } }]
}
```

| Option             | Default         | Meaning                                                                     |
| ------------------ | --------------- | --------------------------------------------------------------------------- |
| `model`            | `gemini-4-neon` | The model your agent gets unless it asks for another.                       |
| `effort`           | `high`          | `low`, `medium`, `high`, `xhigh` or `max`.                                  |
| `allowOtherModels` | `false`         | Also offer the non-Gemini models on your plan, such as Claude.              |

## Models and effort

`agy models` lists one entry per model and effort, such as `gemini-4-neon-high`. The plugin reads that list when OpenCode starts, which costs no quota, and shows your agent each model with the efforts it supports. New Google models appear without a plugin update.

You and your agent choose a model and an effort separately, and the plugin turns them into the `agy` model name. When a model lacks the effort you asked for, it uses the nearest one the model has. An unknown model fails before anything runs and lists the models you can use.

Effort is how long Gemini thinks. `low` is the fastest and uses the least quota. `max` is the slowest and uses the most.

## Using it

Your agent decides when to call `gemini`. The tool description tells it Gemini is worth it for whole tasks with a clear finish, big reads across many files, reviews and second opinions. It also tells the agent to skip Gemini for tiny edits and for anything that needs OpenCode's own tools.

Type `/gemini <task>` to hand Gemini a task yourself. Your agent passes it on and tells you what came back.

In Code Mode, `gemini` is a function your agent can fan out. Each call is a separate Gemini run, and `schema` makes `data` typed:

```js
const schema = {
  type: "object",
  properties: { bugs: { type: "array", items: { type: "string" } } },
  required: ["bugs"],
}
const reviews = await Promise.all(
  ["packages/api", "packages/web", "packages/worker"].map((dir) =>
    tools.gemini({
      description: `review ${dir}`,
      prompt: `Review ${dir} for race conditions. List each one with its file and line.`,
      schema,
    }),
  ),
)
return reviews.flatMap((review) => review.data?.bugs ?? [])
```

| Input          | Meaning                                                          |
| -------------- | ---------------------------------------------------------------- |
| `prompt`       | The whole brief, up to 100 KB. Gemini sees nothing from your chat. |
| `description`  | A short label for the call.                                      |
| `model`        | A model family from `agy models`, such as `gemini-4-carbon`.     |
| `effort`       | Overrides the default effort for this call.                      |
| `write`        | Lets Gemini edit files in the project, and run sandboxed commands if your shell permission allows. Off by default. |
| `schema`       | A JSON Schema. Gemini's answer comes back in `data`.             |
| `conversation` | Continues an earlier run.                                        |

The report has `status` (`done`, `failed`, `stopped` or `quota`), `result`, `data`, `conversation`, `model`, `access` (what Gemini was allowed to do), `changed`, `denied`, `usage` (tokens and seconds for this run, not the whole conversation), and `resetsAt` when your quota ran out. To read a whole run yourself, open it with `agy -r <conversation>`. For a bigger brief, put the context in a file in the project and name it in the brief.

Called directly, `gemini` shows live progress and returns a `stopped` report when you stop it. Inside Code Mode the host shows only the nested call rows, so a single long task is better as a direct call, and Code Mode is for fan-out.

## Safety

- **Read-only by default.** Each run passes its own `--settings`, which Antigravity never saves. They deny every shell command, file write and MCP tool call, so Gemini can only read and search your project with its own tools.
- **`write: true`** needs OpenCode's edit permission for the project, so you get asked when your setup asks for edits, and an agent that can't edit can't start one. Gemini may then write only inside the project folder; writes anywhere else are denied. Commands are a separate grant: Gemini gets them only when OpenCode's shell permission allows or you approve it, and then only inside Antigravity's [terminal sandbox](https://antigravity.google/docs/sandbox), which can write to the project, temp folders and build caches and reaches only the domains you allowed in Antigravity. A command that needs to leave the sandbox is denied. MCP tools stay denied. Your own Antigravity [permissions](https://antigravity.google/docs/permissions) still apply on top: their deny rules win, and their allow rules still grant what they name, so an allowed `command(...)` there can run outside the sandbox. Your per-file and per-command rules in OpenCode don't reach inside Gemini, so put the ones you need there.
- **What runs.** A read-only call and a `write: true` call run these. Without shell permission, the write call's deny list also has `command(*)`. Follow-ups repeat the same settings and add `--conversation <id>`, and `schema` adds `--json-schema`.

  ```sh
  agy -p "<brief>" --output-format stream-json --model gemini-4-neon-high --disable-slash-commands \
    --settings '{"agentMode":"","permissions":{"deny":["command(*)","write_file(*)","mcp(*)"]}}'
  agy -p "<brief>" --output-format stream-json --model gemini-4-neon-high --disable-slash-commands \
    --settings '{"agentMode":"","toolPermission":"proceed-in-sandbox","allowNonWorkspaceAccess":false,"permissions":{"allow":["write_file(/abs/project)"],"deny":["mcp(*)"]}}' --sandbox
  ```

- **Limits.** At most two runs go at once per OpenCode server, and only one write run per repo. Extra calls wait their turn. The plugin never retries a run.
- **Check the report.** A run that ends with `done` only means Gemini answered. `access` says what Gemini was allowed to do, and `denied` lists what it was blocked from. `changed` lists the files that changed in the git repo while it ran, including commits, whoever changed them.
- **Stop works.** Stopping the tool call stops `agy`, which stops the commands it started. Anything left in its process group is killed when it exits. A process that puts itself in a new process group or session can survive. On Windows, Stop ends `agy`'s process tree, but nothing is swept after a normal exit.

Runs take minutes, and a call waits for its report. With OpenCode's full Code Mode (`experimental.full_codemode`), a call that runs past Code Mode's timeout moves to the background, and the report wakes your agent when it arrives.

## Compliance

Google's [Terms of Service](https://antigravity.google/terms) (section 6) and [FAQ](https://antigravity.google/docs/faq#can-i-use-antigravity-cli-headless-mode-from-another-harness-or-share-accounts) allow running the unmodified Antigravity CLI in headless mode, including as a tool or subagent from another harness. They forbid using Antigravity credentials outside the official runtime, using the harness as a raw model proxy, and sharing accounts. This plugin:

- runs your installed `agy` with documented flags and never reads `~/.gemini` or your login,
- sends only the brief your agent wrote, and never forwards OpenCode's history, system prompt or tools,
- returns a report, never a model completion, and adds nothing to OpenCode's model picker,
- uses your one account, and never switches models or retries when your quota runs out.

## License

MIT

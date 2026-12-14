# devteam

A TypeScript development team for a Unity 2D game: a Game Architect designs a feature, a Unity Programmer implements it, and a QA Reviewer checks the result. Deterministic TypeScript controls delegation and fix rounds. The current provider is OpenAI through `@openai/agents`.

## Install and configure

Use Node.js 22.12+ (validated here with Node 24.4) and npm:

```bash
npm ci
npm run check
```

If you do not already have `.env`, copy `.env.example` to `.env`. Keep an existing `.env` and add missing settings manually. Set `OPENAI_API_KEY` and `GPT_MODEL` to a model available to your account that supports tools and structured outputs. There is deliberately no hardcoded model name. **Normal runs, including planning, make paid OpenAI calls. Tests, type checks, and `--help` do not.**

| Variable | Meaning / default |
| --- | --- |
| `OPENAI_API_KEY` | Required; never logged or written by the app |
| `GPT_MODEL` | Common model fallback; required unless all individual models are supplied |
| `ARCHITECT_MODEL` | Architect override; falls back to `GPT_MODEL` |
| `PROGRAMMER_MODEL` | Programmer override; falls back to `GPT_MODEL` |
| `REVIEWER_MODEL` | Reviewer override; falls back to `GPT_MODEL` |
| `UNITY_PROJECT_PATH` | Optional absolute path to your Unity project, containing `Assets/` |
| `UNITY_MCP_URL` | Optional Streamable HTTP endpoint, typically `http://localhost:8080/mcp` |
| `MAX_DEV_ITERATIONS` | Maximum **fix rounds after the initial implementation**; default 3, allowed 0–20 |
| `MAX_PROGRAMMER_TURNS` | SDK model turn limit per programmer invocation; default 30, allowed 1–200 |
| `MAX_REVIEWER_TURNS` | SDK model turn limit per reviewer invocation; default 20, allowed 1–200 |
| `MAX_ARCHITECT_TURNS` | SDK model turn limit per architect invocation; default 15, allowed 1–200 |
| `MAX_MODEL_OUTPUT_TOKENS` | Explicit output-token allowance per model response; default 8192, allowed 256–128000; must be supported by the configured model |

Blank optional values are treated as unset. URLs must use HTTP(S) without embedded credentials, query strings or fragments. Environment variables already present in the shell take precedence over `.env`. `.env` and local memory artifacts are ignored by Git; `.env.example` is safe to commit.

## Run

```bash
# Choose inspection, planning or development, then enter your task
npm start

# Custom feature
npm start -- "Create a difficult platforming section"

# Inspect files and propose changes, without any project writes or Unity connection
npm start -- --plan "Design a double-jump mechanic"

# Help requires no configuration and makes no API calls
npm start -- --help

# Offline validation
npm run typecheck
npm test
npm run check
```

Without `UNITY_PROJECT_PATH`, the app automatically uses planning-only mode. With a path and no MCP server, development can still propose and perform approved filesystem changes; Unity compilation, scene inspection and runtime tests remain unavailable. Set `--plan` explicitly whenever you want inspection and proposals only.

Running `npm start` without a task opens a repeating session: choose mode 1–4, enter a task, and return to the mode prompt when the run finishes, is blocked, or fails. Each task gets fresh agents, token budgets, evidence and its own report; its Unity connection and project lock are released before the next prompt. Enter `q` at the mode prompt, press Ctrl+D at an input prompt, or press Ctrl+C to exit. A mode flag without a task sets the first task's mode; subsequent tasks ask for the mode again. Supplying a task as a command-line argument runs once and exits.

Every file create/overwrite, directory creation, Unity mutation and test launch displays a human approval request in the terminal. Type `yes` to approve that one operation. All other answers, EOF/noninteractive execution and cancellation deny it. File prompts show old/new previews and the proposed SHA-256; deny a truncated preview if you need more review. Approval is a host callback, never a tool parameter or something another model can grant. No `--yes` bypass is provided.

Activity events go to stderr with UTC timestamps, stage, agent/tool names, elapsed time, token usage, QA findings and fix-round numbers. The terminal shows the plan, implementation and QA summaries. Each workflow result is saved under a unique ID in the ignored runs/ directory with owner-only file permissions. Pass --verbose for JSON on stdout. Reports contain task and model summaries, so treat them as private project data. Logger sinks can later forward events to a dashboard; inputs, file contents and raw SDK errors are not activity logs. Known API credentials are redacted from terminal output. SDK tracing is disabled.

Exit codes: `0` for a completed plan or QA-approved result, `2` for blocked development, a declined plan or unresolved QA, `1` for configuration/execution failure, `130` for interrupted execution. QA approval always still requires human review. Partial modifications may remain after a failure or cancellation; inspect the project before restarting.

When quitting a repeating session, the exit code reflects the last task (or `0` if no task ran). Ctrl+C exits with `130`.

## Architecture

```text
devteam/
├── agents/           # Role prompts, tools, structured output; OpenAI runner adapter
├── config/env.ts     # Central validation and fallback models
├── tools/
│   ├── filesystem.ts # Bounded Unity project filesystem policy and SDK tools
│   └── unity.ts      # SDK MCP client, dynamic discovery and per-role policy
├── workflows/
│   ├── schemas.ts    # Zod plans, implementation reports, QA and test evidence
│   └── developFeature.ts
├── utils/            # Activity events, approval, mutex and process lease
├── tests/            # Offline tests using temporary projects and mocks
├── memory/           # Reserved for future opt-in persistence; empty today
├── cli.ts
└── index.ts
```

- **Game Architect:** reads project files; returns requirements, implementation steps, exact acceptance criteria and constraints. In inspection mode it can also inspect Unity using read-only tools.
- **Unity Programmer:** inspects source before editing; receives filesystem writes and approved Unity operations; separates completed changes from proposals and reports test evidence and limitations.
- **QA Reviewer:** reads actual files and Unity state; can request a test launch with approval; returns structured issues, criterion-by-criterion results and test evidence. Cannot edit source, mutate scenes or invoke the programmer.

Inspection (--inspect) stops after the architect reports findings. Development requires explicit terminal approval of the plan before any implementation. Zero confirmed changes in a programmer round or repeated unresolved QA findings stop development early.

Workflow: architect → plan approval → initial programmer → reviewer → up to N programmer/reviewer fix rounds → human review. `MAX_DEV_ITERATIONS=3` permits at most four programmer runs and four QA runs. Each run has its own SDK model-turn budget. Planning runs all three roles once and does not attempt implementation fixes. The original task, plan, current implementation, previous reports and bounded host tool evidence are supplied between invocations. Provider inputs are detached copies so an adapter cannot mutate the workflow's requirements.

Each agent receives its remaining turn count. Its final configured turn exposes no tools and is reserved for the structured report, so extended inspection can end with an honest partial result instead of losing the report to `MaxTurnsExceededError`. This does not add extra model requests beyond the configured turn limit. Agents should batch related inspection rather than spending one model turn per object and component.

`approved: true` alone cannot stop the loop: every original criterion must have exactly one `met` result, no issues may remain, and no reported test may have failed. Missing/unverified criteria exhaust the configured limit and require attention. Output schemas are validated again by the workflow. Models are instructed to distinguish unavailable/not-run tests from actual success; structured output does not independently prove their factual claims.

The original `asTool()` calls were supported SDK usage, but their nested turn limits did not enforce development fix rounds. They have been replaced with explicit sequential calls. There are no recursive agent calls or agent-controlled workflow transitions.

The `DevelopmentTeam` interface is the provider boundary. To add Claude, Gemini or a local model later, implement its three methods and return the same schemas; the workflow and filesystem policy do not need to change. No additional provider is implemented now. The repository's existing Anthropic, Google and extensions packages remain installed but unused.

## Filesystem policy

Agents receive `list_project_files`, `read_file`, `write_file`, `search_project_files`, and `create_directory` according to their role. Tools return `{ ok: true, data }` or `{ ok: false, error: { code, message } }`.

- Paths must be relative to the canonical `UNITY_PROJECT_PATH`. Absolute paths, `..` segments, backslashes, hidden/sensitive paths, symbolic links (including internal links), multiply linked files and a replaced root are rejected. Final files are opened with `O_NOFOLLOW`.
- Root access is limited to `Assets`, `Packages` and approved metadata. `ProjectSettings` files are protected except read access to `ProjectVersion.txt`. Writes are limited to supported text assets under `Assets`; package manifests and project configuration cannot be overwritten.
- `Library`, `Temp`, `Logs`, `obj`, build outputs, `node_modules` and user settings are excluded. Supported text reads include C#, shaders, JSON and Unity YAML. Binary assets are not read or written. Direct writes to scenes, prefabs, `.asset` and `.meta` files are prohibited; use approved Unity tools.
- File reads/writes are limited to 256 KiB. Listings return up to 200 entries. Literal search returns at most 100 matches (300 characters per line), visits at most 3,000 entries and has an approximately 4 MiB scan budget (one bounded file can exceed the remaining budget). Truncated results are marked explicitly.
- All writes require approval. An existing file is rechecked after approval; changes made while the prompt was open cause the overwrite to fail. Directory creation is restricted and approved. No deletion, arbitrary shell or arbitrary C# execution tool exists.

Tools share a mutex and SDK function-tool concurrency is one. An exclusive temporary lease prevents another devteam process targeting the same canonical project from starting. Unity test jobs block file writes and Unity mutations until the same job has returned a terminal status. If a launch times out or its job ID is unknown, modifications stay blocked for that run.

The lease file is `devteam-<first 24 hex characters of SHA256(canonical project path)>.lock` in Node's `os.tmpdir()` (on macOS, normally under `$TMPDIR`). It contains a PID and project path. Normal exits release it. After a hard kill, inspect that exact file and confirm the PID is no longer running and Unity tests have finished before manually removing the stale file. The app does not guess whether it is safe to steal a lock.

## Unity MCP setup on macOS

Unity MCP is optional and is **not installed or started by devteam**. Follow the [Coplay installation guide](https://coplaydev.github.io/unity-mcp/getting-started/install) for your version.

1. Install Git, Python 3.10+ and `uv` if needed. With an existing Homebrew installation, `brew install uv` is one option; Coplay's setup wizard also guides dependency setup.
2. Open your Unity project. In Package Manager, add from Git URL:

   ```text
   https://github.com/CoplayDev/unity-mcp.git?path=/MCPForUnity#main
   ```

   This tracks Coplay's stable branch; pin a reviewed release tag for a reproducible game setup.
3. Open **Window → MCP for Unity**. Complete the wizard, choose **HTTP** transport, start the server and connect/start the Unity session. The exact button labels depend on the plugin release. devteam does not need to be one of the wizard's detected clients; its `.env` config supplies the URL.
4. Copy the HTTP `/mcp` endpoint shown in the window into `UNITY_MCP_URL`; the documented default is `http://localhost:8080/mcp`. Set `UNITY_PROJECT_PATH` to the same project's absolute root.
5. Keep that Editor open. Initially use a single connected Unity instance. devteam reads `mcpforunity://project/info` before exposing tools and before every call, and rejects an unverified/mismatched root. Automatic multi-instance selection is not implemented.
6. Enable the plugin's testing tool group if `run_tests`/`get_test_job` are absent. Tests in your game and its Unity Test Framework setup must already exist for meaningful execution results.
7. Start with `npm start -- --plan "Inspect the player architecture"`, then run development from an interactive terminal and review each proposed operation.

The integration uses the installed [OpenAI Agents SDK MCP client](https://openai.github.io/openai-agents-js/guides/mcp/): `MCPServerStreamableHttp`, live `listTools()` discovery and `mcpToFunctionTool` conversion of server-provided schemas. It closes the connection in `finally`, including after errors and signals, and closes partial connections when discovery or identity verification fails.

Discovered tools are filtered by a reviewed policy rather than trusting MCP `readOnlyHint` annotations:

| Tool | Programmer | Reviewer |
| --- | --- | --- |
| `find_gameobjects` | Inspect | Inspect |
| `read_console` | `get` only | `get` only |
| `manage_scene` | Inspection plus approved `create`, `load`, `save` | `get_hierarchy`, `get_active`, `get_build_settings`, `get_loaded_scenes` |
| `manage_gameobject` | Approved `create`, `modify`, `delete`, `duplicate`, `move` | Unavailable |
| `run_tests` | Approved launch | Approved launch |
| `get_test_job` | Poll results | Poll results |
| manage_asset / manage_prefabs | Scoped prefab search / metadata | Scoped prefab search / metadata |
| manage_components | Approved built-in component add; typed Sprite assignment and BoxCollider2D geometry wrappers | Unavailable (component resources remain readable) |
| batch_execute | Unavailable | Unavailable |
| All other tools | Unavailable | Unavailable |

Scene changes require explicit `Assets/` paths. Asset path arguments are checked against the filesystem policy. Per-call project/instance overrides, console clearing, batch calls, arbitrary code execution and script manipulation through MCP are blocked. C# source changes use the filesystem tools. Tool names/action schemas vary by Coplay version; unavailable tools are omitted, and unknown actions fail closed. An unavailable server falls back to filesystem-only development. A reachable server that cannot identify the correct project is also disabled.

## Extend tools and agents

Add a tool module using the SDK's `tool()` and a Zod object for parameters. Use required or nullable fields for strict schemas. Keep input/output bounds and return useful structured errors. Reuse `ProjectFilesystem` for disk access, the shared mutex for resource operations and the host `Approve` callback for mutations. Attach it explicitly to the permitted role in `agents/team.ts`/`cli.ts`. Add offline tests before widening the Unity policy; newly discovered MCP tools are deliberately not auto-authorized.

Add a role module in `agents/`, define its output schema in `workflows/schemas.ts`, then explicitly add its stage to the workflow and provider adapter. Keep iteration limits and resource scheduling in code. SDK `needsApproval` interruptions from third-party tools currently stop safely; this initial CLI uses immediate host approval callbacks rather than resumable SDK approval sessions. Do not silently auto-approve extension tools.

## Validation and limitations

`npm run check` runs strict TypeScript checking followed by Node's test runner through `tsx`. Tests use injected teams, a mock Unity client and temporary directories. They cover configuration, filesystem restrictions, traversal and link escapes, approvals, changed-file rejection, read/search limits, fix-round limits, schema validation, planning mode, project identity, discovery failures, cleanup, async test exclusion, redaction and process leases. No tests load `.env`, call a paid model or touch your real game. SDK-converted MCP tools are invoked directly in tests without an AI model.

Current limitations:

- Real model responses and a live Coplay/Unity session require manual integration verification. No compilation or runtime test success is claimed by this setup. Test results are reported with evidence, but model interpretations still need human review.
- Only one workflow runs per project. Other MCP clients, manual Editor changes and hostile processes do not honor devteam's lock. Portable Node path checks cannot eliminate all OS-level races with another process swapping ancestors between checks and I/O; this is a local trusted-project tool policy, not an operating-system sandbox.
- Unity executes existing project/editor scripts during ordinary editing and tests. Only use trusted projects and approve operations you understand. No arbitrary code execution MCP entrypoint is exposed to agents.
- File writes are not transactional across files; an OS/I/O failure can leave a partial write. There is no rollback, Git commit, auto-staging or persistent resume. Use your game's version control before starting work.
- Read/search/list output is bounded but has no general pagination yet. Large/binary assets need dedicated Unity tools. File writes protect common sensitive paths; they are not a complete secret scanner for credentials embedded in ordinary source files.
- Raw tool evidence stays in memory. Saved reports contain structured agent results and operation metadata. Large tasks/history can reach model context limits. Fix and turn limits bound work but are not dollar/token budgets. A model/API failure stops the run, preserving whatever approved changes already completed.
- MCP supports Streamable HTTP only. Legacy SSE, stdio, authenticated remote servers and automatic installation are not included. Pending Unity test jobs are not cancelled by closing the MCP connection; verify the Editor before restarting after interruption.

Next milestones: a live integration smoke test in a disposable Unity project; richer inspectable diffs and atomic file replacement; exact test-evidence validation and compilation status tools; explicit multi-instance routing; resumable approved work and persistent project memory; provider adapters and cost budgets; more reviewed Unity tools.

## Local agent monitor

`npm start` automatically opens http://127.0.0.1:4317 in your default browser once the monitor is listening. The React view shows each agent as Running or Idle and refreshes twice a second. Tasks and approvals stay in the CLI. The monitor stays open between tasks and resets its counters for each run. It closes when the CLI exits. If another process occupies port 4317 the CLI prints a notice and continues.

## Simple Unity tasks

Choose **4 direct** at startup or supply a task with the CLI flag:

```bash
npm run unity:diagnose
npm start -- --direct "Instantiate Common.prefab once in the current scene. Leave the scene unsaved."
```

Discovery prints the eight relevant live MCP schemas and the app's permission classifications without calling a model or editing the project. Direct mode runs the programmer with the same per-operation approval prompts, monitor and private run reports. Its result distinguishes verified Editor changes, acknowledged operations requiring review, and blocked execution. The ordinary development workflow still includes plan approval and QA.

The semantic tools resolve assets through Unity search, inspect prefab metadata, inspect the active scene and individual GameObjects, instantiate a prefab, create an empty object, add an approved built-in component, and explicitly save a scene. Ambiguous asset names require an exact project path. Prefab instantiation compares the scene identity across approval and compares object IDs and components before reporting the observed new object. It does not save. Component additions through the new wrapper are limited to BoxCollider2D, CircleCollider2D, Rigidbody2D and SpriteRenderer. Generic batch dispatch remains disabled.

All three roles can use `inspect_component` to read bounded live properties of Transform, SpriteRenderer, BoxCollider2D, CircleCollider2D and Rigidbody2D. Use `inspect_components` with all target IDs and component types for a batch in one model turn; for five platforms, request BoxCollider2D and SpriteRenderer together. The batch reports per-component errors, a 24 KiB result limit and exact unprocessed requests. The architect also receives GameObject search in development mode, so it can resolve target IDs and inspect actual collider geometry before planning. Inspection normalizes the installed serializer's flattened Transform representation and checks target/component identity.

The programmer can use `fit_box_colliders_to_sprites` for up to 20 existing BoxCollider2D components on the same objects as their SpriteRenderers. It derives local size and offset from each renderer's live `localBounds`, accounting for the pivot without multiplying by world scale. Serialized `SpriteRenderer.m_Size` is not used: a Simple-mode sprite can retain an unrelated size value. This fits a rectangle around renderer bounds, including any transparent margins; artwork-specific collision shapes still need inspection. Missing bounds and colliders with `autoTiling` enabled produce a clear blocker instead of guessed geometry.

For specified dimensions, `set_box_collider_2d` accepts an `edits` array of `{target, size: {x,y}, offset: {x,y} | null}`; null preserves the existing offset. Sizes must be positive finite Unity floats. Both tools preflight the whole batch, show old/new values in one approval, and recheck project, scene, transforms, components and fitting inputs after approval. They read back every dispatch, including ambiguous transport failures, and distinguish acknowledgement, observed change and verified geometry. Unprocessed targets and later property mismatches remain visible in host observations and QA. Neither tool saves the scene or changes a source prefab. Scene saving remains a separate explicit request and approval.

The numeric tool schema uses plain JSON numbers. Positivity, finiteness and Unity float-range checks run in the host before approval. Embedding float extrema in the model's constrained tool schema caused a live programmer response to end as `incomplete` with reason `max_output_tokens` before any tool call; the schema audit now flags extreme numeric bounds.

Retry the platform task through the harness, or inspect the live component serializer without a model call or mutation:

```sh
npm start -- --direct "Fit the existing BoxCollider2D components on Platform_1 through Platform_5 to their sprite bounds in the current scene."
npm run unity:diagnose -- --colliders
```

The collider diagnostic inspects up to 20 GameObjects with BoxCollider2D, prints collider properties and available SpriteRenderer bounds, and reports whether additional targets exist. It verifies the configured project before reading components.

Use get_file_info, read_file_range or search_file_content for large authorized text files. Byte-range reads cap at 16 KiB; single-file searches scan 256 KiB per call with continuation offsets. Prefer semantic Unity tools for prefab and scene operations.

Optional MAX_RUN_TOKENS limits a workflow using cumulative provider-reported usage. The default 0 disables the budget. The non-streaming provider checks before each new model call; the last response may exceed the threshold. This does not impose a hard billing ceiling. Actual cost and duration depend on the task and model.

## Sprite assignments and schema diagnostics

The programmer can search assets with `find_assets` and `find_sprites` (12 results per page), inspect slices with `list_sub_assets`, and validate a path or previously discovered GUID with `resolve_asset_reference`. Use a slice name or decimal-string local file ID for sheets. `assign_sprite` accepts up to 20 distinct GameObject IDs. `set_component_property` and `copy_component_reference` currently support SpriteRenderer.sprite. Each batch validates the targets, displays the proposed changes, requests approval once, and reads back each component. The report keeps pre-write values, dispatch and acknowledgement, readback, observed changes, and final verification. Scene saving requires a separate explicit request and approval.

The installed Unity MCP 10.3.0 provides asset search and metadata, component resources, and structured Sprite assignments through manage_components. Sprite discovery uses bounded local TextureImporter metadata. The component serializer can return only the texture path. This verifies a single-sprite texture. A sliced sheet needs independent slice identity for exact verification. A focused read-only Editor extension could expose the property's current GUID and local ID using AssetDatabase.TryGetGUIDAndLocalFileIdentifier, and enumerate sub-assets using LoadAllAssetsAtPath.

Two diagnostics use the configured Unity connection and make zero OpenAI requests:

```sh
npm run unity:diagnose -- --sprites cap
npm run tools:schemas
```

The schema audit captures serialized SDK function definitions with an in-memory HTTP transport. Add `-- --inspection` to audit inspection-mode catalogs, or `-- --summary` to print only tool names and findings. Direct mode defaults to 10 turns and 30,000 provider-reported tokens, configurable with MAX_DIRECT_TURNS and MAX_DIRECT_TOKENS. The global and direct budgets both apply. A response can cross the threshold before usage is available. The monitor reports request counts, actual tokens and tool output bytes.

Run reports retain sanitized exception types, agent/turn context and the last tool even for local SDK errors and exhausted turns. Incomplete model responses preserve status, reason, request ID, output allowance and reported usage; their reported tokens count toward the run budget. Raw prompts, response output and request bodies are not retained by diagnostics. Unexpected workflow errors still produce a report with available operation evidence and fresh Editor observations.

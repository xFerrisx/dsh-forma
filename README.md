# dsh-forma

**Sculta 3D modeling for DeepSeek Harness** — the package, repository, and client
module keep the legacy `dsh-forma` id; the engine and tools target Sculta.

A DeepSeek Harness (`dsh`) Host plugin that brings the [Sculta](https://github.com/wrong-nebula/sculta)
headless 3D modeling engine to an agent as six tools: evaluate Sculta-Pipe,
inspect geometry, convert/export models, run mesh and boolean operations,
render previews, and load the language reference.

Sculta is a ~1.7 MB pure-Rust polyhedral modeler with a watertight kernel,
strict-by-default booleans, analytic STEP export, and a zero-GPU studio
renderer. This plugin is a thin, safety-focused adapter: it owns process
invocation, path containment, temporary-artifact cleanup, and result shaping;
Sculta owns modeling.

> **Package and repository name:** the GitHub repository, package id, and
> client module id remain `dsh-forma` for continuity. Since v2.0.0 the engine
> target is **Sculta**; the former `forma_*` tools and `forma` command/row are
> now `sculta_*` and `sculta`.

### Migrating from the Forma-named version

- Profile row: `id: forma` → `id: sculta`.
- Agent tools: `forma_eval`/`forma_inspect`/`forma_export`/`forma_mesh`/
  `forma_render`/`forma_spec` → the same names with the `sculta_` prefix.
- Default output directory: `forma-output` → `sculta-output`.
- Live feed: `.forma-live/` → `.sculta-live/` (the old per-session feed is
  removed when the new one is created).
- Configuration keys are unchanged; the package and repository id stay
  `dsh-forma`.

```
agent ── sculta_eval ──► dsh-forma ── CLI (native / npm / npx) ──► sculta
                            │
                            └──────── MCP (JSON-RPC stdio) ─────► sculta-mcp
```

## Requirements

- DeepSeek Harness with the Plugin Manager (bundled with the desktop app).
- One of:
  - **Native sculta binary** (best: supports importing existing `.glb/.obj/.stl`):
    `cargo build --release` in a Sculta checkout, then point `binaryPath` at
    `target/release/sculta[.exe]`, or put `sculta` on `PATH`.
  - **npm WASM runtime**: `npm install sculta-3d` in the workspace, or leave
    `runtime: "auto"` so the plugin runs `npx -y -p sculta-3d@0.4.6 sculta`
    (needs network on first use unless the package is cached).
  - **MCP server**: `transport: "mcp"` starts `sculta-mcp` (native) or the
    package's `sculta-mcp` WASM server per tool call.

The WASM runtime deliberately disables filesystem import. `sculta_export`,
`sculta_inspect`, and `sculta_render` can import existing files only with a
native sculta binary; `sculta_eval`, `sculta_mesh` booleans on primitives, and
generated-model conversion work on every runtime.

## Install

From this directory, with the Plugin Manager:

1. **Plugins** → **Add plugin** → select this directory, or
2. call the `plugin_manager` tool with `action: "install_bundle"` and this
   directory's absolute path.

The bundle inserts one row, `sculta`, into the profile. Its default
configuration is empty; every key below has a default. Nothing is downloaded
until the first tool call.

## Configuration

Set these under the `sculta` row in `cordis.patch.yml`:

```yaml
- id: sculta
  name: dsh-forma
  config:
    runtime: binary
    binaryPath: C:/tools/sculta/sculta.exe
    outputDir: models
    timeoutMs: 45000
```

| Key | Default | Meaning |
| --- | --- | --- |
| `runtime` | `"auto"` | `auto` probes `binaryPath`, `PATH`'s `sculta`, a workspace `node_modules/sculta-3d`, then npx. `binary`, `node`, and `npx` force one. |
| `binaryPath` | `""` | Absolute path to a native `sculta` executable (cargo build or prebuilt). |
| `nodeScript` | `""` | Absolute path to `sculta-3d/bin/sculta.mjs` for a local npm install. |
| `nodePath` | `""` | Node-compatible executable for `.mjs` entry points; defaults to the running Node. |
| `npxPackage` | `"sculta-3d@0.4.6"` | Package npx runs. Pin a version for reproducible modeling. |
| `allowNetwork` | `true` | When false, npx runs with `--offline` and never reaches the registry. |
| `transport` | `"cli"` | `cli` runs one sculta process per call. `mcp` speaks JSON-RPC to `sculta-mcp` over stdio. |
| `mcpCommand` | `""` | Path to `sculta-mcp` or its `sculta-mcp.mjs`; otherwise derived from the runtime. |
| `workspaceRoot` | `""` | Overrides the session working directory as the containment root. |
| `outputDir` | `"sculta-output"` | Output directory, absolute or relative to the workspace root. Must stay inside the workspace. |
| `allowedInputDirs` | `[]` | Extra import directories relative to the workspace root; the workspace root is always allowed. |
| `env` | `{}` | Extra child environment, for example `BLENDER_BIN` for `.blend` export. |
| `timeoutMs` | `30000` | Wall-clock limit for eval, inspect, mesh, and export calls. |
| `renderTimeoutMs` | `60000` | Wall-clock limit for render and draw calls. |
| `maxScriptBytes` | `262144` | Maximum accepted Sculta-Pipe source size. |
| `maxOutputBytes` | `65536` | Maximum sculta diagnostic text returned to the model. |
| `defaultUnit` | `"m"` | Unit when a call omits `unit`. Sculta defaults to metres; use `"mm"` for millimetre work. |
| `maxRenderSize` | `4096` | Largest PNG edge a call may request. |
| `maxOutputFileBytes` | `268435456` | Largest single file the plugin publishes. |
| `maxParts` | `64` | Parts summarized per result; the rest are counted and omitted. |
| `keepTemp` | `false` | Keep per-call temporary directories for debugging. |
| `livePreview` | `true` | Write the session live-preview feed after each modeling step. |
| `livePreviewDebounceMs` | `300` | Wait this long after the last step before rendering, coalescing bursts. |
| `livePreviewMinIntervalMs` | `1200` | Never render live previews more often than this. |
| `livePreviewSize` | `512` | PNG edge length for the live preview. |
| `livePreviewView` | `"iso"` | Camera view for the live preview. |

Unknown keys fail activation with the offending name.

## Agent tools

| Tool | Purpose |
| --- | --- |
| `sculta_eval` | Evaluate Sculta-Pipe; optionally export a mesh, render a PNG, and draw an SVG in one call. Returns per-part invariants. |
| `sculta_inspect` | Read topology/geometry facts for a script or imported mesh, with optional lint and assembly contacts. Writes nothing. |
| `sculta_export` | Convert a script or `.glb/.obj/.stl` input to `glb`, `obj`, `stl`, `3mf`, `step`, or `blend`. |
| `sculta_mesh` | Import a mesh and apply decimate, remesh, scale, rotate, translate, or extra Sculta-Pipe operations (including boolean cuts). |
| `sculta_render` | Write a PNG studio preview (`quad/front/back/right/left/top/iso`) or an SVG blueprint; PNG previews are attached to the result when the model accepts images. |
| `sculta_spec` | Load the Sculta-Pipe language reference, a topic reference (`deform`, `curves`, `uv`, `normals`, `remesh`, `scene`), or the GBNF grammar. |

Every file parameter is **workspace-relative** for inputs and **relative to the
output directory** for outputs. Absolute paths inside those trees are accepted;
anything that resolves outside is rejected before sculta starts.

## Minimal example

```
sculta_eval(
  script: 'units("mm")\nflange = box(90, 60, 8, z0=0) | cut(cyl(16, 20)) | cut(cyl(4.5, 20), at=[(-33,-20,0),(33,-20,0),(-33,20,0),(33,20,0)])',
  export: "flange.glb",
  render: "flange.png",
  view: "quad",
  size: 384,
)
```

The result reports `WT=ok NM=0 g=5`, writes `sculta-output/flange.glb` and
`sculta-output/flange.png`, and returns the 4-view PNG as an image block.
See `examples/usage.md` for a longer session and `examples/flange.sculta` for
the script alone.

## Live preview

The plugin ships a browser half: a **Sculta live** sidebar tab and a **3D live**
button in the conversation header that opens it. After each successful
`sculta_eval`, `sculta_export`, or `sculta_mesh` step the Host updates a hidden
feed in the session workspace:

```
.sculta-live/<session>/state.json   # revision, status, tool, parts, bounds, error
.sculta-live/<session>/preview.png  # last valid rendered scene
```

The panel polls those files through the workspace-files Remote (no custom RPC)
and shows the preview, step label, status, part count, bounds, mesh totals, and
update time. Steps coalesce: `livePreviewDebounceMs` waits for a burst to settle
and `livePreviewMinIntervalMs` caps render frequency, so fast batches do not
thrash the renderer or disk. Set `livePreview: false` to disable the feed
entirely; the panel then stays on "waiting".

A failed step, including a strict-invariant rollback, never overwrites
`preview.png`: the panel keeps the last valid image, switches to the error
color, and shows the rollback message. The hidden session directory is removed
when the Agent is disposed or the plugin unloads.

### Try it step by step

1. In DSH, click **3D live** in the conversation header (or open the Sidebar
   guide and choose **Sculta live preview**).
2. Run these `sculta_eval` calls one at a time; the panel should advance
   revision by revision:

```
sculta_eval(script: 'units("mm")\nblade = box(30, 6, 600, z0=0) | bevel(vertical, 2, segs=1)')
sculta_eval(script: 'units("mm")\nblade = box(30, 6, 600, z0=0) | bevel(vertical, 2, segs=1)\nguard = box(160, 20, 20, z0=600) | bevel(vertical, 2, segs=1)')
sculta_eval(script: 'units("mm")\nblade = box(30, 6, 600, z0=0) | bevel(vertical, 2, segs=1)\nguard = box(160, 20, 20, z0=600) | bevel(vertical, 2, segs=1)\ngrip = cyl(12, 120, segs=24, z0=620)')
sculta_eval(script: 'units("mm")\nblade = box(30, 6, 600, z0=0) | bevel(vertical, 2, segs=1)\nguard = box(160, 20, 20, z0=600) | bevel(vertical, 2, segs=1)\ngrip = cyl(12, 120, segs=24, z0=620)\npommel = sphere(24) | move(0, 0, 758)')
```

3. Run a failing step such as
   `sculta_eval(script: 'bad = box(1, 1, 1) | cut(box(1, 1, 1))')`; the panel
   keeps the four-part preview and shows the rollback error.

The same workflow is automated against the real engine by:

```bash
node scripts/live-sword.mjs          # prints one line per revision
node scripts/live-sword.mjs --keep   # keep the temp workspace and preview
```

Reload the page after installing or upgrading the plugin so the browser module
graph includes the panel; if the client half was added to an already-running
installation, restart DSH once.

## Safety

- **Containment.** Inputs resolve inside the workspace (plus `allowedInputDirs`);
  outputs resolve inside `outputDir`. `..`, absolute paths outside the tree,
  and symlink escapes are rejected with a `PathError` before sculta runs.
- **Isolation.** Each call runs in `outputDir/.sculta-tmp-*` with a script file
  and file-backed stdout/stderr; the directory is removed in a `finally`,
  including on timeout, abort, or error. `keepTemp` retains it for debugging.
- **No shell.** Processes start with an argv array and `shell: false`; imported
  files are copied into the temporary directory under generated names.
- **Timeouts and cancellation.** Each call enforces its configured timeout and
  observes the tool's abort signal by terminating the process tree.
- **Bounded output.** Diagnostics are truncated to `maxOutputBytes`; parts are
  capped at `maxParts`.
- **Publishing.** Outputs move from the temporary directory to the destination
  and are checked for existence, non-emptiness, and size before publishing.
- **Live feed.** The feed lives only in `.sculta-live/<session>/` inside the
  workspace, is capped by the configured preview size, and is deleted with the
  Agent. It is a derived cache, never a source of truth.

### Declared permissions

| Permission | Why |
| --- | --- |
| Filesystem (read) | Read imported models inside the workspace. |
| Filesystem (write) | Write models, previews, and blueprints under `outputDir` only. |
| Process | Start sculta or sculta-mcp and terminate it on timeout or cancellation. |
| Network | npx package download when `runtime` needs it and `allowNetwork` is true; native, node, and cached npx runs need no network. |

## Verification

```bash
node --test --test-isolation=none "test/*.test.js"
node scripts/verify.mjs                 # CLI transport, real sculta
node scripts/verify.mjs --transport mcp # MCP transport (needs pipe-capable shell)
node scripts/live-sword.mjs             # step-by-step live feed, real sculta
```

The suite covers configuration validation, workspace containment (including
symlink escapes), schema/argv generation, MCP framing and failure handling,
live-preview debounce/rollback/cleanup, and a real end-to-end run that builds,
exports, renders, inspects, and converts a model. The MCP transport starts a
fresh server per call, so a tool result never depends on scene state left by an
earlier call.

## Limitations

- Importing existing files requires a native sculta binary; the WASM build
  rejects `load()` by design.
- The MCP transport returns Sculta's compact text observation, so `tris`,
  `euler`, and `surfaceArea` are omitted from MCP results; the CLI transport
  returns the full JSON invariants.
- `.blend` export needs Blender; set `env.BLENDER_BIN` if it is not on `PATH`.
- The plugin never modifies the model source; it only writes new files.

## License

GPL-3.0-or-later. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Sculta (formerly
Forma) is a separate GPL-3.0-or-later program invoked across a process boundary;
this plugin contains none of its code or binaries. The package and repository id
stay `dsh-forma` for continuity with existing installations.

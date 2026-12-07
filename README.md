# dsh-forma

A DeepSeek Harness (`dsh`) Host plugin that brings the [Forma](https://github.com/wrong-nebula/forma)
headless 3D modeling engine to an agent as six tools: evaluate Forma-Pipe,
inspect geometry, convert/export models, run mesh and boolean operations,
render previews, and load the language reference.

Forma is a ~1.7 MB pure-Rust polyhedral modeler with a watertight kernel,
strict-by-default booleans, analytic STEP export, and a zero-GPU studio
renderer. This plugin is a thin, safety-focused adapter: it owns process
invocation, path containment, temporary-artifact cleanup, and result shaping;
Forma owns modeling.

```
agent ── forma_eval ──► dsh-forma ── CLI (native / npm / npx) ──► forma
                            │
                            └──────── MCP (JSON-RPC stdio) ─────► forma-mcp
```

## Requirements

- DeepSeek Harness with the Plugin Manager (bundled with the desktop app).
- One of:
  - **Native forma binary** (best: supports importing existing `.glb/.obj/.stl`):
    `cargo build --release` in a Forma checkout, then point `binaryPath` at
    `target/release/forma[.exe]`, or put `forma` on `PATH`.
  - **npm WASM runtime**: `npm install forma-3d` in the workspace, or leave
    `runtime: "auto"` so the plugin runs `npx -y -p forma-3d@0.4.5 forma-3d`
    (needs network on first use unless the package is cached).
  - **MCP server**: `transport: "mcp"` starts `forma-mcp` (native) or
    `forma-3d-mcp` (npm) per tool call.

The WASM runtime deliberately disables filesystem import. `forma_export`,
`forma_inspect`, and `forma_render` can import existing files only with a
native forma binary; `forma_eval`, `forma_mesh` booleans on primitives, and
generated-model conversion work on every runtime.

## Install

From this directory, with the Plugin Manager:

1. **Plugins** → **Add plugin** → select this directory, or
2. call the `plugin_manager` tool with `action: "install_bundle"` and this
   directory's absolute path.

The bundle inserts one row, `forma`, into the profile. Its default
configuration is empty; every key below has a default. Nothing is downloaded
until the first tool call.

## Configuration

Set these under the `forma` row in `cordis.patch.yml`:

```yaml
- id: forma
  name: dsh-forma
  config:
    runtime: binary
    binaryPath: C:/tools/forma/forma.exe
    outputDir: models
    timeoutMs: 45000
```

| Key | Default | Meaning |
| --- | --- | --- |
| `runtime` | `"auto"` | `auto` probes `binaryPath`, `PATH`'s `forma`, a workspace `node_modules/forma-3d`, then npx. `binary`, `node`, and `npx` force one. |
| `binaryPath` | `""` | Absolute path to a native `forma` executable (cargo build or prebuilt). |
| `nodeScript` | `""` | Absolute path to `forma-3d/bin/forma.mjs` for a local npm install. |
| `nodePath` | `""` | Node-compatible executable for `.mjs` entry points; defaults to the running Node. |
| `npxPackage` | `"forma-3d@0.4.5"` | Package npx runs. Pin a version for reproducible modeling. |
| `allowNetwork` | `true` | When false, npx runs with `--offline` and never reaches the registry. |
| `transport` | `"cli"` | `cli` runs one forma process per call. `mcp` speaks JSON-RPC to `forma-mcp` over stdio. |
| `mcpCommand` | `""` | Path to `forma-mcp` or its `forma-mcp.mjs`; otherwise derived from the runtime. |
| `workspaceRoot` | `""` | Overrides the session working directory as the containment root. |
| `outputDir` | `"forma-output"` | Output directory, absolute or relative to the workspace root. Must stay inside the workspace. |
| `allowedInputDirs` | `[]` | Extra import directories relative to the workspace root; the workspace root is always allowed. |
| `env` | `{}` | Extra child environment, for example `BLENDER_BIN` for `.blend` export. |
| `timeoutMs` | `30000` | Wall-clock limit for eval, inspect, mesh, and export calls. |
| `renderTimeoutMs` | `60000` | Wall-clock limit for render and draw calls. |
| `maxScriptBytes` | `262144` | Maximum accepted Forma-Pipe source size. |
| `maxOutputBytes` | `65536` | Maximum forma diagnostic text returned to the model. |
| `defaultUnit` | `"m"` | Unit when a call omits `unit`. Forma defaults to metres; use `"mm"` for millimetre work. |
| `maxRenderSize` | `4096` | Largest PNG edge a call may request. |
| `maxOutputFileBytes` | `268435456` | Largest single file the plugin publishes. |
| `maxParts` | `64` | Parts summarized per result; the rest are counted and omitted. |
| `keepTemp` | `false` | Keep per-call temporary directories for debugging. |

Unknown keys fail activation with the offending name.

## Agent tools

| Tool | Purpose |
| --- | --- |
| `forma_eval` | Evaluate Forma-Pipe; optionally export a mesh, render a PNG, and draw an SVG in one call. Returns per-part invariants. |
| `forma_inspect` | Read topology/geometry facts for a script or imported mesh, with optional lint and assembly contacts. Writes nothing. |
| `forma_export` | Convert a script or `.glb/.obj/.stl` input to `glb`, `obj`, `stl`, `3mf`, `step`, or `blend`. |
| `forma_mesh` | Import a mesh and apply decimate, remesh, scale, rotate, translate, or extra Forma-Pipe operations (including boolean cuts). |
| `forma_render` | Write a PNG studio preview (`quad/front/back/right/left/top/iso`) or an SVG blueprint; PNG previews are attached to the result when the model accepts images. |
| `forma_spec` | Load the Forma-Pipe language reference, a topic reference (`deform`, `curves`, `uv`, `remesh`, `scene`), or the GBNF grammar. |

Every file parameter is **workspace-relative** for inputs and **relative to the
output directory** for outputs. Absolute paths inside those trees are accepted;
anything that resolves outside is rejected before forma starts.

## Minimal example

```
forma_eval(
  script: 'units("mm")\nflange = box(90, 60, 8, z0=0) | cut(cyl(16, 20)) | cut(cyl(4.5, 20), at=[(-33,-20,0),(33,-20,0),(-33,20,0),(33,20,0)])',
  export: "flange.glb",
  render: "flange.png",
  view: "quad",
  size: 384,
)
```

The result reports `WT=ok NM=0 g=5`, writes `forma-output/flange.glb` and
`forma-output/flange.png`, and returns the 4-view PNG as an image block.
See `examples/usage.md` for a longer session and `examples/flange.forma` for
the script alone.

## Safety

- **Containment.** Inputs resolve inside the workspace (plus `allowedInputDirs`);
  outputs resolve inside `outputDir`. `..`, absolute paths outside the tree,
  and symlink escapes are rejected with a `PathError` before forma runs.
- **Isolation.** Each call runs in `outputDir/.forma-tmp-*` with a script file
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

### Declared permissions

| Permission | Why |
| --- | --- |
| Filesystem (read) | Read imported models inside the workspace. |
| Filesystem (write) | Write models, previews, and blueprints under `outputDir` only. |
| Process | Start forma or forma-mcp and terminate it on timeout or cancellation. |
| Network | npx package download when `runtime` needs it and `allowNetwork` is true; native, node, and cached npx runs need no network. |

## Verification

```bash
node --test --test-isolation=none "test/*.test.js"
node scripts/verify.mjs                 # CLI transport, real forma
node scripts/verify.mjs --transport mcp # MCP transport (needs pipe-capable shell)
```

The suite covers configuration validation, workspace containment (including
symlink escapes), schema/argv generation, MCP framing and failure handling, and
a real end-to-end run that builds, exports, renders, inspects, and converts a
model. The MCP transport starts a fresh server per call, so a tool result never
depends on scene state left by an earlier call.

## Limitations

- Importing existing files requires a native forma binary; the WASM build
  rejects `load()` by design.
- The MCP transport returns Forma's compact text observation, so `tris`,
  `euler`, and `surfaceArea` are omitted from MCP results; the CLI transport
  returns the full JSON invariants.
- `.blend` export needs Blender; set `env.BLENDER_BIN` if it is not on `PATH`.
- The plugin never modifies the model source; it only writes new files.

## License

GPL-3.0-or-later. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Forma is a
separate GPL-3.0-or-later program invoked across a process boundary; this
plugin contains none of its code or binaries.

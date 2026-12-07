# Forma 3D modeling

Model watertight 3D parts with the [Forma](https://github.com/wrong-nebula/forma)
headless engine, directly from the agent.

## What it provides

Six tools backed by one modeling engine:

- **`forma_eval`** evaluates Forma-Pipe source into geometry and can export a
  mesh, render a PNG preview, and draw an SVG blueprint in the same call. The
  result reports per-part invariants: vertices, faces, watertightness,
  non-manifold and boundary edges, genus, volume, bounding box, and selector
  tags.
- **`forma_inspect`** reads those invariants for a script or an imported
  `.glb/.obj/.stl` file without writing anything, optionally with Forma's
  craftsmanship lint and assembly contact graph.
- **`forma_export`** converts a script or an imported mesh to `glb`, `obj`,
  `stl`, `3mf`, `step`, or `blend`.
- **`forma_mesh`** imports a mesh and applies decimation, voxel remeshing,
  transforms, or extra Forma-Pipe operations, including boolean cuts.
- **`forma_render`** writes a zero-GPU PNG studio preview (quad, front, back,
  right, left, top, or iso) or an SVG technical blueprint. A PNG preview is
  attached to the result when the current model accepts images.
- **`forma_spec`** loads the Forma-Pipe language reference, an advanced topic
  reference, or the GBNF grammar.

## Live preview

A **Forma live** sidebar tab (opened from the **3D live** conversation-header
button or the Sidebar guide) follows the current scene while you model. After
each successful evaluation, export, or mesh operation the plugin writes a
hidden `.forma-live/<session>/` feed inside the workspace and the panel refreshes
from it. The panel shows the rendered scene, step label, status, part count,
overall bounds, mesh totals, and update time.

Rapid steps coalesce through `livePreviewDebounceMs` and
`livePreviewMinIntervalMs`, and `livePreview: false` disables the feed. A failed
step, including a strict-invariant rollback, keeps the last valid image and
shows the error in place. The hidden feed is removed when the Agent is disposed
or the plugin unloads.

## Requirements

The plugin needs a forma runtime. In order of capability:

1. A native `forma` binary from `cargo build --release` (or a prebuilt release),
   configured with `binaryPath` or found on `PATH`. Only the native build can
   import existing model files.
2. A local `node_modules/forma-3d` npm install, configured with `nodeScript` or
   discovered under the workspace.
3. `npx -y -p forma-3d@0.4.5 forma-3d`, used by default when nothing else is
   available. The first call may need network access.

Set `transport: "mcp"` to speak JSON-RPC to `forma-mcp` instead of starting the
CLI. The MCP server is started fresh for each call, so results do not depend on
engine state left by an earlier call.

## Configuration

Configuration is optional; every key has a default. Common settings:

| Key | Default | Meaning |
| --- | --- | --- |
| `runtime` | `auto` | `auto`, `binary`, `node`, or `npx`. |
| `binaryPath` | empty | Native forma executable. |
| `transport` | `cli` | `cli` or `mcp`. |
| `outputDir` | `forma-output` | Destination tree for every written file; must stay inside the workspace. |
| `defaultUnit` | `m` | Unit when a call omits one. Use `mm` for millimetre parts. |
| `timeoutMs` | `30000` | Limit for eval, inspect, mesh, and export. |
| `renderTimeoutMs` | `60000` | Limit for render and draw. |
| `allowedInputDirs` | empty | Extra import directories inside the workspace. |
| `env` | empty | Extra child environment, such as `BLENDER_BIN`. |
| `keepTemp` | `false` | Keep per-call temporary directories for debugging. |
| `livePreview` | `true` | Write the live-preview feed after each modeling step. |
| `livePreviewDebounceMs` | `300` | Wait for a burst of steps to settle. |
| `livePreviewMinIntervalMs` | `1200` | Cap live-preview render frequency. |
| `livePreviewSize` | `512` | PNG edge length for the live preview. |
| `livePreviewView` | `iso` | Camera view for the live preview. |

Unknown configuration keys fail activation with the key name.

## Paths

Inputs are workspace-relative. Outputs are relative to the output directory,
which defaults to `forma-output`. Absolute paths inside those trees are
accepted; traversal, absolute escapes, and symlink escapes are rejected before
the engine starts. Every call runs in an isolated temporary directory that is
removed afterwards, including after a timeout or cancellation.

## Requirements and limits

- Importing existing files requires the native forma binary. The WASM npm build
  disables `load()` by design and the tools report that with a configuration
  hint.
- MCP results use Forma's compact text observation, so triangle counts, Euler
  characteristic, and surface area are omitted there; the CLI transport returns
  the complete JSON invariants.
- `.blend` export invokes Blender through Forma; set `env.BLENDER_BIN` when
  Blender is not on `PATH`.
- Models are written as new files; the plugin never edits an input in place.

## Permissions

Filesystem write access is limited to the output directory and the session's
hidden `.forma-live/` feed. Filesystem reads are limited to the workspace and
configured input directories. Process access is used to start forma and
terminate it on timeout or cancellation. Network access is used only when npx
must download the npm package and `allowNetwork` is true.

## License

GPL-3.0-or-later. Forma is a separate GPL-3.0-or-later program invoked across a
process boundary; this plugin ships none of its code or binaries. See the
package `LICENSE` and `NOTICE` files.

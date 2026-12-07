# Minimal usage example

Two calls are enough to build, verify, and preview a part. Paths are relative
to the plugin's output directory (`sculta-output` by default).

## 1. Build, export, and render in one call

```
sculta_eval(
  script: """
    units("mm")
    bracket = box(50, 30, 6, z0=0)
      | cut(cyl(8, 12))
      | cut(cyl(3, 12), at=[(-18,-9,0), (18,-9,0), (-18,9,0), (18,9,0)])
      | bevel(vertical, 2, segs=2)
      | mat("anodized", color=(0.18, 0.56, 0.60), metallic=0.7, roughness=0.35)
  """,
  export: "bracket.glb",
  render: "bracket-quad.png",
  view: "quad",
  size: 384,
)
```

Result:

```
Sculta eval OK via npx sculta-3d@0.4.6 in 94.3 ms (1 part, unit mm)
- bracket: 344 v, 532 f, 532 tri, watertight, NM 0, genus 5, vol 7099.015, 50 x 30 x 6 mm
Wrote sculta-output/bracket.glb (GLB, 21.2 KB)
Wrote sculta-output/bracket-quad.png (PNG, 12.2 KB)
```

The PNG arrives as an image block, so the next turn can look at the part
instead of describing it.

## 2. Verify geometry and convert

```
sculta_inspect(script: """...same script...""", lint: true)
```

```
Sculta inspect OK via npx sculta-3d@0.4.6 in 33.4 ms (1 part, unit mm)
- bracket: 344 v, 532 f, 532 tri, watertight, NM 0, genus 5, vol 7099.015, 50 x 30 x 6 mm
Lint: clean
```

```
sculta_export(script: """...same script...""", path: "bracket.step")
```

`sculta-output/bracket.step` is analytic B-Rep AP214 ready for a CAD tool.

## Operate on an existing mesh (native sculta)

```
sculta_mesh(
  input: "incoming/scan.stl",
  output: "scan-decimated.glb",
  decimate: 0.25,
  pipeline: "| cut(cyl(4, 20), at=[(0, 0, 0)])",
)
```

`input` is workspace-relative and may point outside the output directory;
`output` stays inside it. This path requires a native `sculta` binary because
the WASM runtime cannot import host files.

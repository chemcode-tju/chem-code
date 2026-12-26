# Atom Lens browser integration

Chem Code synchronized the local working tree of
[liyang-tju/extxyz-extension](https://github.com/liyang-tju/extxyz-extension)
on 2026-12-26. The plugin reports **0.13.7**. Its base commit is
`16af037a431c261b1059883b13373fe1ae9ff9fd`. Three files under `plugin/web/`
differed from that commit when checked. Their source SHA-256 values are below.

| Source file | SHA-256 | Adaptation |
| --- | --- | --- |
| `app.js` | `a7971453a8632a3aad82dca86d066e7ae3d14f9b62796c6ba2187b6b06d79b34` | The uncommitted Antigravity resource bridge is host-specific. Chem Code uses its authenticated file bridge. |
| `index.html` | `7ba8a18eb786e16f2b099fd697c98d50e33e3d2ce4958cfdbc5b0c468f0584ab` | Desktop plugin management and About controls are omitted. |
| `locales.json` | `5e8e4e54faa63cb94ea25c1eb7e1e5a824e834357e6a19d01e93ea26e0149df9` | Viewer strings are merged with Chem Code translations and embedded in `i18n.js`. Standalone SFTP, diagnostics and plugin management additions are excluded. |

## Scope and ownership

The bundled source is covered by [the upstream MIT notice](LICENSE-extxyz-extension.txt).
`plugin/web/` supplies the parser, appearance, geometry, solvent, water-ion,
protein, spatial, selection, topology, field, layer, analysis, series, chart,
surface, path, grid, snapshot and scene modules. The inspector, controls,
viewport and workbench use Chem Code's theme, shared icons and browser APIs.
The application owns the file controls, same-origin iframe protocol, HTTP
range adapter, login boundary, NEB ordering, restart-aware VASP/MD step matching,
playback visibility, authenticated ASE conversion and browser downloads.

The browser takes explicit GRO/PDB companions for XTC/TRR. A bounded TOP/ITP
reader handles unambiguous text metadata from selected files only. Desktop
TPR discovery, arbitrary include paths, native helpers, SSH configuration,
plugin distribution, MCP sharing, direct host writes and FFmpeg are excluded.
The browser reuses the animation frame loop and renders to lossless APNG
with a local [PNG animation encoder](https://www.w3.org/TR/png-3/#11AnimationInformation).
It sends no exported images to a server. No CDN or runtime dependency on the
upstream checkout is needed.

## Renderer and third-party licenses

The bundled [3Dmol renderer](vendor/LICENSE-3Dmol.txt) includes the four
transformations from upstream `plugin/renderer_adapter.py`. Its input is the
pinned `plugin/web/vendor/3Dmol-min.js`. Run the adapters on the original
renderer once, in the order used by upstream `plugin/server.py`.

```python
periodic_renderer(transparent_renderer(lighting_renderer(resize_safe_renderer(raw))))
```

The patched SHA-256 is
`e4157804c6238735fbbed0836f89710264540c97f272af6b7335a0572311579e`.
The light shader in `materials.glsl` is embedded at import time. The viewer
shares the same renderer for the screen and exported frames. The first
single-pane layout allocates one WebGL context. Inactive panes are lazy.

The XTC decoder is the upstream adaptation of Mol* 4.11.0. Its
[MIT license](vendor/LICENSE-Molstar.txt) and source attribution are bundled.
Toolbar icons use [Chem Code's pinned Lucide sprite](../vendor/lucide/ORIGIN.md).

## Validation and resources

Regression tests in `tests/structure/` include adapted upstream tests, a synthetic
proton-transfer fixture and a deterministic XTC reference from upstream tests.
The XTC reference includes generator provenance. All tests use repository-relative
imports. See [the viewer guide](../../../../docs/structure-viewer.md) for commands.

The file-browser XYZ index retains the bounded scanning approach from Atom Lens
`plugin/trajectory.py` at `7bf53a4`. Remote reads use Chem Code's existing
authenticated connections and opening snapshot. Indexed files can cache up to
160 frames or an estimated 256 MiB, with 72 neighbors prefetched. The aligned
2 MiB range cache is independently capped at 256 MiB. Analysis reads in small
batches and never assumes a frame index is a simulation step.

# Lucide UI icons

- Upstream: https://github.com/lucide-icons/lucide
- Documentation: https://lucide.dev/guide/
- Pinned commit: `333574bdecb43e7cb4a4bb1cd21d1367cfbbee2c` (2026-11-16).
- Retrieved: 2026-11-17 from the official repository.
- License: ISC, with the upstream Feather-derived MIT notice retained in `LICENSE`.

`icons/` contains unchanged upstream SVG files. `icons.json` maps Chem Code's stable `i-*` sprite identifiers to those filenames. `../../ui-icons.svg` copies each SVG's children into a `symbol`, retaining the upstream 24 × 24 view box and round line caps/joins. The sprite inherits its stroke width from the host SVG so the display weight is controlled by the shared theme. The original SVGs keep the 2-unit upstream stroke. CSS disclosure and selected-state masks use the same source files. Native select backgrounds embed the official `chevron-down` path at 24 × 24 / stroke 2 with the existing muted icon color; this avoids depending on inherited color inside an external SVG image.

The `i-gpt` symbol is the existing OpenAI brand artwork, covered separately by `../lobe-icons/LICENSE`. Chem Code and Antigravity brand marks, scientific charts, axes and numeric symbols are not UI control icons and remain unchanged. The 16 × 16 desktop icons are documented in [the desktop icon mapping](../iconmcp/ORIGIN.md). For additional Lucide controls retain the official source and update the mapping here.

2026-11-17 follow-up: `i-cite` uses `text-quote` for an indented passage, and `i-map` uses `panels-top-left` for the unified plan workspace. Both are unchanged upstream geometries at the pinned commit.

2026-11-17 refinement: `i-cite` returns to `quote`, rendered at 14px for a quieter action; `i-edit` uses the pinned `square-pen` source for new chat; `i-automation` uses `cpu` for the compute platform. Source geometries remain unchanged.

The original research memory icon used the pinned `brain` icon through `i-memory`, distinct from project folders.

The original project navigation used the pinned `folder-open` and `ellipsis-vertical` sources through `i-folder-open` and `i-more-vertical`; geometry is unchanged.

The structure viewer toolbar uses the pinned `pin` source through `i-pin` (2026-12-26).

On 2026-12-29 the desktop rail, chat actions, files, monitor, materials and terminal
added symbols from the same pinned commit. The source SVGs remain unmodified in
`icons/`. Consult `icons.json` for the precise mapping, including the left and right
panel states and the separate branch, bookmark and file comparison actions.


On 2026-12-31, the desktop set replaced 28 sprite entries. [icons.json](icons.json)
now maps only the Lucide symbols still used in the shared sprite. The original
SVGs are kept as pinned upstream references, including the CSS masks.

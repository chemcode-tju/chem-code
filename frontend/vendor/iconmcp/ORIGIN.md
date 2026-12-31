# Chem Code desktop icons

The 16 × 16 symbols in [ui-icons.svg](../../design/ui-icons.svg) implement the lightweight desktop set chosen on 2026-12-31. They use a 1.14-unit stroke with round caps. The complementary 24 × 24 controls use a 1.71-unit stroke so they render at the same weight.

[icons.json](icons.json) maps the 21 adapted symbols to [IconMCP](https://iconmcp.com/library) library sets and names. The paths follow UI8's vector data with rounded corners, orientation adjustments to the arrow and chevron, and application-specific IDs. The [MIT notice](LICENSE) is also embedded in the SVG for consumers that inline the sprite.

Chem Code supplies the remaining eight shapes. The notebook represents the research ledger (`list-checks`), the monitor represents job monitoring (`activity`), and a partial ring represents ongoing work (`running`). The other custom controls are `branch-plus`, `edit`, `more`, `memory`, and `alert`.

Keep stable IDs when updating the sprite. Use the application icon size from the shared theme. Brand artwork and scientific plots have separate conventions.

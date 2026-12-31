<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/chem-code-mark-dark.svg">
    <img alt="Chem Code" src="docs/images/chem-code-mark.svg" width="84">
  </picture>
</p>

<h1 align="center">Chem Code</h1>

<p align="center">
  <strong>Local-first research workspace for computational chemistry and catalysis.</strong><br>
  Plan multi-step DFT workflows, inspect 3D structures and convergence curves, monitor Slurm clusters, and build searchable research memory.
</p>

<p align="center">
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a> · <a href="https://chemcode-tju.github.io/chem-code/">Interactive Feature Gallery ↗</a> · <a href="https://github.com/chemcode-tju/chem-code/releases/latest">Download macOS Release ↗</a>
</p>

<p align="center">
  <img src="docs/images/overview.png" alt="Chem Code — Research Chat & Dependency Plan Graph" width="100%">
</p>

<p align="center">
  <sub>Showcase screenshots use synthetic Cu(111) + CO DFT fixtures for illustration.</sub>
</p>

---

## Core Features

- **[Project conversations](docs/project-workspace.md)** — Keep one main chat for a study. Delegate to independent agents on local or SSH hosts, continue a thread in its original context, and review results and editable project memory in one place. Agent location and calculation target can differ.
- **Desktop apps** — Apple Silicon and Intel Macs, Windows x64 and ARM64. Python, ASE, SciPy and SSH support come bundled. Open a local workspace without creating a Chem Code account.
- **[Project materials](docs/project-workflow.md)** — Browse reports, data, plots and structures by date. Group jobs for one follow-up after the batch finishes, with optional result collection and analysis.
- **Research Chat & Multi-Agent Collaboration** — Organize conversations into projects, attach structures or literature files, and work with local and hosted agents (Codex, Antigravity, ChatGPT, DeepSeek, or OpenAI-compatible endpoints). Configure reusable execution presets for per-step delegation or multi-agent group handoff with signed turns.
- **Research log** — Press ⌘K or Ctrl+K to search conversations, output versions and local calculation steps. Compare selected jobs across searches, export CSV with units and identifiers, or quote selected log lines in a draft. See the [research workflow](docs/research-log.md).
- **Dependency Plan Graph & Scientific Convergence** — Draft and revise multi-step calculation DAGs across Canvas and Kanban views. Submit independent branches in parallel over SSH/Slurm (no AiiDA required), inspect live VASP/LAMMPS energy and force convergence curves, and keep scheduler status strictly separate from scientific convergence.
- **[Embedded Atom Lens viewer](docs/structure-viewer.md)** — Compare structures side by side, inspect VASP scalar fields, analyze atom properties and play trajectories including GROMACS XTC/TRR with a matching topology. Export images, structures and APNG animations.
- **Slurm Job Board & Compute Telemetry** — Track a full year of cluster submissions with a GitHub-style activity heatmap, live running/queued snapshots, terminal state breakdown, hourly submission distribution, and CPU core-hour / GPU hour usage by card model.
- **Autonomous Workflow Monitors & Scheduled Wakeups** — Register durable Slurm job waits and recurring scheduled checks that keep running while the workspace host is online and automatically wake the originating research thread with results or anomalies.
- **Research Memory & Shared Knowledge** — Capture plans, converged calculation records, troubleshooting lessons, and Markdown notes with full-text search, version history, convergence evidence tags, and a local Knowledge MCP endpoint.
- **Bilingual UI & Solid Glass Themes** — Full English and Simplified Chinese interface with Light, Dark, and System themes and responsive desktop layouts.

## Feature Highlights

> Scroll horizontally to browse core workspaces; click any screenshot to view full size.

<table>
  <tr>
    <td align="center" valign="top">
      <a href="docs/images/features-structure-viewer.png"><img src="docs/images/features-structure-viewer.png" alt="3D Structure and Trajectory Viewer" width="440"></a><br>
      <strong>3D Structure &amp; Trajectory Viewer</strong><br>
      <sub>Inspect slabs, adsorbates, unit cells, and multi-frame trajectories directly inside the research panel.</sub>
    </td>
    <td align="center" valign="top">
      <a href="docs/images/features-step-convergence.png"><img src="docs/images/features-step-convergence.png" alt="VASP Ionic Convergence and Step Audit" width="440"></a><br>
      <strong>Convergence Charts &amp; Step Audit</strong><br>
      <sub>Interactive <code>E0</code>, <code>|ΔE|</code>, and <code>Fmax</code> curves with real units, execution records, and parameter tabs.</sub>
    </td>
    <td align="center" valign="top">
      <a href="docs/images/features-job-board.png"><img src="docs/images/features-job-board.png" alt="Slurm Job Dashboard and Compute Telemetry" width="440"></a><br>
      <strong>Slurm Job Dashboard</strong><br>
      <sub>Full-year submission heatmap, live queue state, peak submission hours, and CPU/GPU usage tracking.</sub>
    </td>
    <td align="center" valign="top">
      <a href="docs/images/features-monitor-tasks.png"><img src="docs/images/features-monitor-tasks.png" alt="Workflow Monitors and Scheduled Wakeups" width="440"></a><br>
      <strong>Workflow Monitors &amp; Wakeups</strong><br>
      <sub>Durable Slurm wait conditions and recurring scheduled tasks that wake the target research thread.</sub>
    </td>
    <td align="center" valign="top">
      <a href="docs/images/features-research-memory.png"><img src="docs/images/features-research-memory.png" alt="Research Memory in Dark Theme" width="440"></a><br>
      <strong>Research Memory &amp; Dark Theme</strong><br>
      <sub>Searchable Markdown protocols, troubleshooting lessons, and convergence evidence in Dark mode.</sub>
    </td>
  </tr>
</table>

## Releases & Installation

### Desktop v0.2.1

Choose the matching file on [GitHub Releases](https://github.com/chemcode-tju/chem-code/releases/tag/v0.2.1) and verify the download against `SHA256SUMS.txt`.

| System | Processor | File |
| --- | --- | --- |
| macOS 14+ | Apple Silicon | `Chem-Code-0.2.1-macOS-arm64.dmg` |
| macOS 14+ | Intel | `Chem-Code-0.2.1-macOS-x86_64.dmg` |
| Windows | Intel or AMD 64-bit | `Chem-Code-0.2.1-Windows-x64.zip` |
| Windows 11 | ARM64 | `Chem-Code-0.2.1-Windows-arm64.zip` |

**macOS** Quit the old app, open the DMG and drag **Chem Code.app** into Applications. Both builds use ad hoc signatures and have not been notarized by Apple.

**Windows** Extract the entire ZIP to a fresh local folder and open **Chem Code.exe**. The Windows packages have no Chem Code publisher signature. Starting with v0.2.1, use **Chem Code → Open Monitor** for an independent system tray monitor. The local ASE script sandbox requires macOS.

The app stores workspaces separately. Keep the same workspace to retain conversations and attachments when upgrading. Connect an authorized local agent or configure a model before chatting.

### From Source (Local Web Service)

```sh
git clone https://github.com/chemcode-tju/chem-code.git
cd chem-code
python3 -m venv .venv
.venv/bin/pip install -e ".[automation,dev]"
.venv/bin/python -m chemistry_agent
```

Then open <http://127.0.0.1:8765/> in your browser.

## Documentation

- [Desktop architecture](docs/architecture.md) · [Workspace UI](docs/UI_WORKSPACE.md) · [Project workflow](docs/project-workflow.md)
- [macOS App Guide & Packaging](apps/macos/README.md) · [Windows App & Packaging](apps/windows/README.md) · [Computation Platform & Slurm](docs/AUTOMATION.md)
- [3D Structure Viewer](docs/structure-viewer.md) · [Research Memory](docs/RESEARCH_MEMORY.md) · [Multi-Server & Shared Knowledge](docs/RESEARCH_ENVIRONMENTS.md)
- [Model Sign-In & Configuration](docs/MODEL_LOGIN.md) · [UI Design Contract](docs/design/ui-spec.md)

## License

Released under the [MIT License](LICENSE).

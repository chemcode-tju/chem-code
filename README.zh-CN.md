<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/chem-code-mark-dark.svg">
    <img alt="Chem Code" src="docs/images/chem-code-mark.svg" width="84">
  </picture>
</p>

<h1 align="center">Chem Code</h1>

<p align="center">
  <strong>面向计算化学与催化研究的本地优先科研工作台。</strong><br>
  在统一桌面端中规划多步 DFT 依赖工作流、查看三维结构与收敛曲线、监控 Slurm 集群并沉淀可检索科研记忆。
</p>

<p align="center">
  <a href="README.md">English</a> | <strong>简体中文</strong> · <a href="https://chemcode-tju.github.io/chem-code/?lang=zh">交互式功能展示页 ↗</a> · <a href="https://github.com/chemcode-tju/chem-code/releases/latest">下载 macOS Release ↗</a>
</p>

<p align="center">
  <img src="docs/images/overview.png" alt="Chem Code — 研究对话与多步依赖画布" width="100%">
</p>

<p align="center">
  <sub>功能展示截图采用合成的 Cu(111) + CO 吸附计算夹具，界面均为英文模式演示。</sub>
</p>

---

## 核心功能

- **[项目主对话](docs/project-workspace.md)** — 每个课题有一个固定的主对话。主 Agent 可把任务分给本机或服务器上的不同 Agent，接续原线程并集中接收回报。可以单独查看和修改项目记忆。执行 Agent 和实际计算节点可以不同。
- **桌面版与本地数据** — 适配 Apple Silicon 和 Intel Mac、Windows x64 和 ARM64。内置 Python、ASE、SciPy 与 SSH 依赖。无需注册 Chem Code 账号，项目、会话和附件保存在本机工作区。
- **[项目资料空间](docs/project-workflow.md)** — 按时间查看报告、数据、图片和结构。可将同批作业合并跟踪，待全部结束后统一取回选定结果，再按项目设置汇报。
- **研究对话与多 Agent 协作** — 支持项目文件夹管理、多文件与结构附件、内置 SSH 终端及多种模型后端（Codex、Antigravity、ChatGPT、DeepSeek 及 OpenAI 兼容服务）。支持配置执行预设，按步骤分配负责人或在对话群组中署名交接。
- **研究台账** — 按 ⌘K 或 Ctrl+K 跨会话搜索作业号、步骤和成果文件。可跨检索勾选对照，导出含单位和来源标识的 CSV，或把日志选区与行号带回草稿。详见[使用说明](docs/research-log.md)。
- **多步依赖方案与科学收敛核查** — 在画布与看板视图间切换管理依赖图，通过本机 SSH / Slurm 并行推进独立分支（无需 AiiDA）。内置 VASP / LAMMPS 能量与受力收敛曲线，严格区分调度完成与科学收敛。
- **[内嵌 Atom Lens 查看器](docs/structure-viewer.md)** — 支持多视图结构对比、VASP 标量场、原子属性分析、轨迹播放和几何测量。可打开带配套拓扑的 XTC/TRR，导出图片、结构与 APNG 动画。
- **Slurm 作业看板与算力统计** — 提供近一年作业提交热力图、当前运行/排队快照、终态分布、提交时段直方图，以及按卡型汇总的 CPU 核时与 GPU 小时消耗。
- **持续流程监控与定时唤醒** — 登记持久 Slurm 作业等待条件与独立周期性定时巡检任务，平台在线期间自动唤醒原研究对话汇报进展与异常。
- **科研记忆与共享知识** — 自动或手动沉淀计算方案、收敛记录、排错经验与 Markdown 文档，支持全文检索、版本历史、收敛证据标记与本地知识 MCP 接入。
- **双语界面与 Solid Glass 主题** — 内置英文 / 简体中文界面，支持浅色、深色与跟随系统主题。

## 功能展示

> 横向滑动浏览核心工作区；点击任意图片可查看原尺寸高清图。

<table>
  <tr>
    <td align="center" valign="top">
      <a href="docs/images/features-structure-viewer.png"><img src="docs/images/features-structure-viewer.png" alt="三维结构与轨迹查看器" width="440"></a><br>
      <strong>三维结构与轨迹查看</strong><br>
      <sub>在研究面板内直接交互查看表面、吸附体系、晶胞与多帧优化轨迹。</sub>
    </td>
    <td align="center" valign="top">
      <a href="docs/images/features-step-convergence.png"><img src="docs/images/features-step-convergence.png" alt="VASP 离子步收敛曲线与步骤核查" width="440"></a><br>
      <strong>收敛曲线与步骤核查</strong><br>
      <sub>保留真实单位的 <code>E0</code>、<code>|ΔE|</code>、<code>Fmax</code> 交互曲线、执行记录与参数文件。</sub>
    </td>
    <td align="center" valign="top">
      <a href="docs/images/features-job-board.png"><img src="docs/images/features-job-board.png" alt="Slurm 作业看板与机时统计" width="440"></a><br>
      <strong>Slurm 作业看板</strong><br>
      <sub>全年提交热力图、实时队列状态、提交高峰时段与 CPU / GPU 机时统计。</sub>
    </td>
    <td align="center" valign="top">
      <a href="docs/images/features-monitor-tasks.png"><img src="docs/images/features-monitor-tasks.png" alt="流程监控与定时唤醒" width="440"></a><br>
      <strong>流程监控与定时唤醒</strong><br>
      <sub>持久 Slurm 等待条件与独立定时巡检任务，自动唤醒对应研究对话。</sub>
    </td>
    <td align="center" valign="top">
      <a href="docs/images/features-research-memory.png"><img src="docs/images/features-research-memory.png" alt="深色主题下的科研记忆" width="440"></a><br>
      <strong>科研记忆与深色主题</strong><br>
      <sub>可检索的 Markdown 实验方案、故障经验、版本历史与收敛证据标记。</sub>
    </td>
  </tr>
</table>

## 下载与安装（Release）

### 桌面版 v0.2.1

从 [GitHub Releases](https://github.com/chemcode-tju/chem-code/releases/tag/v0.2.1) 下载符合处理器架构的文件，并用 `SHA256SUMS.txt` 核对下载内容。

| 系统 | 处理器 | 下载文件 |
| --- | --- | --- |
| macOS 14 及以上 | Apple Silicon（M 系列） | `Chem-Code-0.2.1-macOS-arm64.dmg` |
| macOS 14 及以上 | Intel | `Chem-Code-0.2.1-macOS-x86_64.dmg` |
| Windows | Intel / AMD 64 位 | `Chem-Code-0.2.1-Windows-x64.zip` |
| Windows 11 | ARM64 | `Chem-Code-0.2.1-Windows-arm64.zip` |

**macOS** 先退出旧版，打开 DMG，将 **Chem Code.app** 拖进「应用程序」并替换旧版。应用使用本地临时签名，尚未经过 Apple 公证。

**Windows** 将 ZIP 完整解压到新的本机文件夹，打开 **Chem Code.exe**。Windows 包尚未使用发布者证书签名。从 v0.2.1 开始，选择「Chem Code → 打开监控助手」即可在系统托盘独立监控作业。本机 ASE 脚本沙箱目前仅在 macOS 提供。

桌面程序与工作区分开保存，更新时沿用原工作区即可保留历史对话和附件。首次对话前，请配置模型或连接已授权的本机 Agent。

### 从源码启动（本地网页服务）

```sh
git clone https://github.com/chemcode-tju/chem-code.git
cd chem-code
python3 -m venv .venv
.venv/bin/pip install -e ".[automation,dev]"
.venv/bin/python -m chemistry_agent
```

随后在浏览器打开 <http://127.0.0.1:8765/>。

## 详细文档

- [桌面架构与升级](docs/architecture.md) · [共享前端](docs/UI_WORKSPACE.md) · [项目工作流](docs/project-workflow.md)
- [macOS 桌面版说明与构建](apps/macos/README.md) · [Windows 桌面版说明与构建](apps/windows/README.md) · [通用计算平台与 Slurm](docs/AUTOMATION.md)
- [三维结构查看器](docs/structure-viewer.md) · [科研记忆](docs/RESEARCH_MEMORY.md) · [多服务器与共享知识](docs/RESEARCH_ENVIRONMENTS.md)
- [模型登录与配置](docs/MODEL_LOGIN.md) · [统一界面设计规范](docs/design/ui-spec.md)

## 许可协议

源码采用 [MIT License](LICENSE) 开源许可。

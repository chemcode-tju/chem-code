# Chem Code 的桌面架构

Chem Code 是本地优先的模块化单体。普通桌面用户打开一套工作区，桌面进程管理随包 Python 服务。macOS 继续使用 AppKit 和 WKWebView，Windows 继续使用 Electron。两端共享前端、业务代码和 HTTP 契约。独立监控助手可以在退出桌面程序后继续观察队列。

## 从窗口找到代码

| 入口 | 源码 | 主要责任 |
| --- | --- | --- |
| Mac 窗口与菜单 | [apps/macos](../apps/macos/) | `main.m` 启动 AppKit，`ChemCode.m` 管理后台，`WorkspaceWindows.m` 管理窗口和原生桥接，`WorkspaceCommands.m` 分发菜单与工具栏命令，`WindowViews.m` 处理窗口控件，`WorkerPaths.m` 查找用户工具 |
| Windows 窗口与菜单 | [apps/windows/main.cjs](../apps/windows/main.cjs) | 单实例、浏览器资料目录、后台握手、终端关闭确认、监控助手与退出 |
| 独立监控 | [apps/monitor](../apps/monitor/) | Mac 菜单栏、Windows 托盘和共同的 `queue_probe.py`，保留各系统的登录启动与通知能力 |
| 共享工作台 | [frontend](../frontend/) | `index.html` 和 `app.mjs` 组装页面，设置、终端和结构查看器有独立 HTML 入口。参见[前端分工](UI_WORKSPACE.md) |
| 桌面服务 | [desktop.py](../src/chemistry_agent/desktop.py) | 选择工作区、配置回环服务、验证启动请求、响应监控唤醒和父进程退出 |
| 业务组装 | [backend/api/app.py](../backend/api/app.py) | 安装访问控制、资源、能力和路由。`api/lifecycle.py` 负责获取、恢复及逆序释放工作区资源 |

## 业务边界

| 目录 | 新代码放哪里 |
| --- | --- |
| `backend/core` | 基础配置、错误、身份和共享数据类型 |
| `backend/agents` | 模型服务、Agent 循环、工具注册基础、Codex 和 Antigravity 等运行时适配 |
| `backend/conversations` | 对话队列、检索、分支、上下文与会话内的计算交互 |
| `backend/projects` | 主对话、项目成员、派发、线程回报、记忆归属、资料索引及项目报告 |
| `backend/compute` | `environments` 管理环境，`hosts` 管理 Agent 运行主机和终端，`execution` 与 `plans` 管理计算执行及方案，`slurm` 管理调度接口，`ssh` 管理连接与传输 |
| `backend/monitoring` | 等待条件、周期检查、观察快照、身份核验、批次、唤醒回执与通知 |
| `backend/analysis` | 取回策略、结果证据、指标、图表、可选模型解读和归档任务 |
| `backend/knowledge` | 科研记忆、研究资产、知识库、插件及 MCP |
| `backend/storage` | SQLite、附件、用户、备份、工作区文件，以及本地目录、SSH 和执行节点文件系统 |
| `backend/api` | 桌面与服务共用的 HTTP 入口、页面路由、访问边界、请求编排和生命周期 |

入口统一装配依赖。领域模块可以保留紧邻业务的路由和工具，在 `api/app.py`、`api/tools.py` 注册。把可重用的文件解析、调度查询、取回与格式化放进对应领域，避免在多个路由里重复。部分旧接口仍通过 `app.state.automation` 和 `app.state.platform` 注入服务，保留调用契约。新增模块用 `chemistry_agent.<领域>` 导入。

## 用户操作如何流转

### 聊天和项目

1. 窗口启动本机后台，完成就绪及启动握手。桌面端使用自己的启动凭据。普通桌面工作区直接进入聊天，连接失败时保留当前草稿并允许重连。
2. `frontend/chat` 负责草稿、历史和投递。后端对话服务把消息交给选定的 Agent，项目服务管理主对话与子任务关系。新建独立聊天可选主机与目录，已有绑定从「对话摘要」查看。
3. 会话、项目、附件和计划沿用原有存储。模型授权、SSH 配置、项目目录和计算目标有不同的用途。更改显示主题不会改变研究目录或计算位置。

### 监控、自动接续和资料空间

1. 项目授权及规则确定可观察的作业。独立助手依据工作区发布的清单，周期性查询配置的 SSH 别名。助手可随时退出。观察期间无需模型。
2. 队列里看不到作业时仍需核实记账、身份和提交时间。整批规则等待所有成员终态和最早汇报时间。断网、缺少证据或身份不符时保留待核验状态。
3. 有资格的事件才能请求桌面端接续。`monitoring/desktop_wake.py` 重新核对请求和工作区，处理前台接手、回执和退出。`monitoring/continuation.py` 及批次模块负责刷新和交付，`projects/continuation.py` 连接主对话。
4. `analysis/result_queue.py` 按项目规则安排只读取回和分析。自动整理开启后保留来源、文件、指标和报告。单作业可设置解读模型。整批路径由主对话统一汇报，避免给每个成员单独发起解读。
5. 接续遇到审批就等待用户。后台空闲后退出，用户主动打开的窗口继续保留。调度终态、方案完成和科学收敛分别展示。详见[项目工作流](project-workflow.md)。

调度查询、核验、提交和结果读取各有脚本。`compute/ssh/ssh_cache.py` 规范化传输内容，同一远端账号下的客户端可复用匹配的缓存。命中仍有引导和请求参数传输。文件浏览和远端索引保留各自的根目录与权限检查。缓存不可用时可以直接传输脚本。没有新增远端守护进程。

## 源码、安装包和旧入口

| 源码目录 | wheel 中的位置 |
| --- | --- |
| `src/chemistry_agent` | `chemistry_agent` |
| `backend` | `chemistry_agent` |
| `frontend` | `chemistry_agent/frontend` |
| `apps/monitor/windows_monitor` | `chemistry_agent/windows_monitor` |

- 源码模式由 [包入口](../src/chemistry_agent/__init__.py) 扩展模块查找路径。安装时 [pyproject.toml](../pyproject.toml) 将四个来源收进一个包。保留原分发名、命令和桌面标识。插件仍在顶层 `plugins` 单独构建。
- 交付包使用 [package_audit.py](../scripts/package_audit.py) 按路径和内容比对源码。新增资源类型时同步检查 wheel 筛选规则、部署 ZIP 和 Docker 上下文。延迟导入的脚本、字体、WASM、PDF 字符表和许可证也属于运行资源。
- [静态资源](../backend/api/assets.py) 为原有扁平 URL 和结构查看器提供兼容路径。前端重新校验实际内容，预编译 Python 模块使用源文件哈希校验，避免同时间戳的更新被旧缓存遮住。
- `shared_desktop`、`shared_upgrade` 服务于已选择共享模式的旧安装。旧服务可能独立于应用窗口存活，更新应用时仍需要识别它并处理在途工作。普通桌面模式不需要安装这个服务。共享实例的配对、用户隔离、授权与备份仍由部署入口使用。
- `users`、`backup` 和 `backends/mcp_bridge` 仅转发历史启动命令。新实现分别在 `storage` 和 `agents/adapters`。桌面本地 HTTP、文件授权和 WebView 也在普通窗口中使用。

## 升级与回退

应用程序和用户工作区分开存储。Mac 默认读取 `~/Library/Application Support/Chem Code`，保留用户选过的目录。Windows 使用 `%LOCALAPPDATA%\Chem Code\Workspace`，浏览器配置在同级的 `Browser`。原有原生标识、前端偏好键和历史工作区布局保持不变。正常覆盖安装无需手工搬库。

用 [临时工作区样例](../tests/test_workspace_roundtrip.py) 验证旧版、新版、再回旧版的顺序。每次关闭上一进程，核对原会话和项目关联、附件内容、模型与服务器配置、监控状态。用临时 HOME、独立浏览器资料目录和伪造凭据。桌面回归不得借用用户工作区或向真实集群提交任务。

需要回退这个版本时，退出应用及测试助手，用上一版完整安装包重新打开同一工作区。不要把旧的数据库文件单独覆盖到仍在使用的目录。将来的破坏性数据变更应单独设计向后兼容路径，不能从本次代码迁移推断其他版本也能直接回退。

## 相关检查

- [工作区与旧版入口](../tests/test_workspace_roundtrip.py)、[共享服务升级](../tests/test_shared_upgrade.py)、[资源解析](../tests/test_frontend_layout.py)、[发布包](../tests/test_package_audit.py)
- [Mac 启动与菜单](../tests/macos/desktop.m)、[Windows 主进程事件](../tests/windows-shell.test.mjs)、[Windows 助手](../tests/test_windows_monitor.py)
- [接续隔离](../tests/test_continuation_isolation.py)、[批次](../tests/test_batch_continuation.py)、[退出后交付](../tests/test_desktop_continuation.py)
- [Mac 构建](../apps/macos/README.md)、[Windows 构建](../apps/windows/README.md)、[可选服务部署](../DEPLOYMENT.md)

### Windows 终端退出回归

普通单元测试可检查主进程调用顺序。要复现 Electron 在父窗口销毁时连带关闭子窗口的行为，还需在 Windows 上运行一次[实窗测试](../tests/windows-terminal-electron.cjs)。准备好解压的应用、Node.js 和可由 Node 加载的 `playwright-core`，在仓库根目录用 PowerShell 运行以下命令。

```powershell
$env:CHEM_CODE_TEST_EXECUTABLE = 'C:\测试\Chem Code\Chem Code.exe'
node tests/windows-terminal-electron.cjs
```

测试使用临时工作区和本地端口，模拟终端目标、WebSocket 与断开确认。取消退出后要在原连接继续收发，主窗口与后台都应保留。单独关闭主窗口后，终端应仍能访问同一个服务。确认断开后才能结束服务。此检查不连接真实 SSH 主机。

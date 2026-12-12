# Chem Code macOS 版

Apple Silicon（M 系列）和 macOS 14.0 或更新版本。打开 DMG，将 **Chem Code.app** 拖入「应用程序」，再双击打开。应用包含 Python、RDKit、ASE、SciPy、SSH 依赖与工作台资源。

- 打开应用即可使用本机工作台，无需注册或登录 Chem Code。首次启动会检测已安装并授权的 Codex 和 Antigravity。尚未授权时，可先用文件与结构工具，再在「设置 → Agent 与模型」配置已有 CLI 或模型服务。程序路径也可手动调整。
- 主窗口使用原生 AppKit 标题栏。对话标题、侧栏开关、研究面板、刷新和筛选操作随当前工作区切换。窗口拖动、双击和全屏由系统处理，明暗外观、窗口尺寸与位置随工作区恢复。
- 「前往」菜单的 `⌘1` 至 `⌘6` 依次进入对话、研究台账、作业监控、监控任务、作业看板和科研记忆。`⌘N` 新建对话，`⌘\` 切换侧栏，`⌥⌘I` 切换研究面板，`⌘,` 打开设置，`⌘+`、`⌘-` 和 `⌘0` 控制缩放。
- 「设置 → 服务器与环境」会发现 `~/.ssh/config` 中的主机别名。启用所需节点后再连接。对话的运行位置栏可选择本机或远端研究文件夹。VASP、CP2K、LAMMPS 等计算软件由目标计算环境提供。
- 会话、项目、模型配置和日志保存在当前 macOS 用户的独立工作区，默认位于 `~/Library/Application Support/Chem Code`。菜单「Chem Code → 更改工作区位置」可选择其他私有目录，下次打开生效。切换时旧数据保留在原处。
- 版本更新前用 `⌘Q` 退出，再替换「应用程序」中的 Chem Code.app。使用相同的 macOS 用户与工作区时，原有对话、附件和模型偏好继续保留。开发预览服务的独立数据库不会自动合并。若需备份，请在退出后复制整个工作区，并妥善保管其中的私密配置。
- 系统账户隔离工作区文件，应用为每个工作区保留独立的 WebKit 缓存和草稿。桌面服务只监听回环地址，并由应用自动建立访问会话。Codex 复用当前用户的原生授权，Antigravity 使用系统凭据存储。应用为各自的会话保存独立运行状态。
- 独立模式下，关闭窗口后应用仍可处理定时监控，`⌘Q` 会同时退出后台。启用下方的共享模式后，退出 Mac 客户端不会中断网页与后台服务。
- 本地知识 MCP 可以使用「设置 → 知识与技能 → MCP 配置」中的 stdio JSON。Streamable HTTP 客户端连接桌面地址时，需要用数据目录中的 `knowledge-mcp.token` 配置 Bearer 认证。该令牌只适用于知识 MCP。

## 本机共享工作区

已启用共享服务的 Mac 使用「文件 → 在浏览器中打开」连接默认浏览器。首次连接由 Mac 版签发 60 秒内有效的一次性凭据，此后可直接访问 [本机网页版](http://127.0.0.1:8768/)。授权保留 90 天，清除浏览器站点数据后可重新连接。网页只监听本机。对话、项目、附件、方案和模型设置由同一服务读写，草稿、布局和窗口位置各自保留。

共享模式采用当前用户的 LaunchAgent，固定使用默认工作区。原生窗口和网页分别从 17895 和 8768 端口连接同一个进程。后台只启动一次会话队列、计算调度和数据库连接。原有独立工作区仍留在原位置，切换服务不会自动复制外部数据，也不会恢复历史快照的计算。

维护共享部署时，先把兼容版安装到「应用程序」，确认单独运行正常后退出。使用 `python scripts/build_macos_service.py` 在 `output/macos` 生成当前用户的 `com.chem-code.local-web.plist`。先确认旧服务没有正在执行的请求，停用旧服务并备份配置和工作区，再将生成的配置安装到 `~/Library/LaunchAgents`，用 `launchctl bootstrap` 加载到当前用户的 GUI 域。升级时在空闲状态退出客户端，使用 `launchctl bootout` 停止共享服务，替换同一位置的应用后重新加载服务。工作区与浏览器授权保存在应用包外。备份数据前也需停止共享服务。

## 构建

在 Apple Silicon Mac 上使用 Xcode Command Line Tools、`uv` 和有 Pillow 的 Python 3.11 环境运行：

```sh
python scripts/package_macos.py
```

DMG 和 SHA-256 校验文件生成到 `output/macos/`。构建会检查内置 Mach-O 的架构与最低系统版本，并校验应用和磁盘映像。当前使用本地临时签名。对外发行需要 Developer ID 签名和 Apple 公证。[Apple 分发文档](https://developer.apple.com/documentation/xcode/packaging-mac-software-for-distribution)

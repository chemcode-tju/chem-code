# Chem Code for Windows

Intel 或 AMD 处理器请选择 x64 包，Windows 11 ARM 设备请选择原生 ARM64 包。将 ZIP 完整解压到新文件夹，再打开里面的 **Chem Code.exe**。应用自带桌面运行时、Python、ASE、SciPy 和 SSH 依赖，无需单独安装。

- 打开即可进入工作台，无需注册或登录 Chem Code。对话需要本机已授权的 Codex 或 Antigravity，或在「设置 → Agent 与模型」配置模型服务。可以填写 Agent 的 `.exe` 路径。
- 只在独立的新聊天里选择主机和工作目录。已有会话可点标题或右键侧栏会话打开「对话摘要」核对位置。目录可以直接输入 `C:\Research\Project` 或 `C:/Research/Project`。远端主机在「设置 → 服务器与环境」中配置。
- 升级时退出旧版再解压到新文件夹。会话、项目状态、设置和浏览器缓存保存在当前 Windows 用户的 `%LOCALAPPDATA%\Chem Code`。可以从 Chem Code 菜单打开应用数据目录。关闭应用会结束本地服务。
- 生成的 ASE Python 脚本需要 macOS 的执行沙箱。Windows 版支持打开结构和轨迹、项目资料空间与 SSH 终端。

Choose x64 for Intel/AMD or ARM64 for Windows 11 on Arm. Extract the entire ZIP and open **Chem Code.exe**. The workbench opens without a Chem Code account. Chat requires an authorized local Agent or a configured model service. Choose a host and folder in a new standalone chat. Open an existing chat’s title to review its location. User data is stored in `%LOCALAPPDATA%\Chem Code`.

## 常用操作

- `Ctrl+K` 打开搜索与命令，`Ctrl+F` 查找当前对话。`Ctrl+/` 打开快捷键清单，`Ctrl+Shift+/` 打开常用提示词。
- 回答下方的「更多操作」可保存摘录、创建分支或将项目答复存为报告。`Ctrl+Shift+B` 打开研究摘录，`Ctrl+Shift+E` 预览对话导出。
- `Ctrl+Alt+T` 打开服务器终端。单独关闭主窗口后，终端仍可使用。退出整个应用时，会先逐个确认仍有连接的终端。选择「取消」可保留当前连接和主窗口。已经确认断开的连接不会自动恢复。

## 退出后继续监控

1. 在「设置 → 服务器与环境」启用 Windows OpenSSH 别名。先确认在同一 Windows 账号下可以用系统 OpenSSH 无交互登录，已核对服务器指纹。托管密码连接不能用于退出后的监控。
2. 选择「Chem Code → 打开监控助手」。在任务栏通知区域点绿色波形图标，在「监控服务器」中分别勾选目标服务器，如 `nd2` 和 `nd3`。图标可能位于隐藏图标菜单。可以设置 1、2、5 或 15 分钟的刷新间隔。
3. 需要跨登录常驻时勾选「登录时启动」。该设置只作用于当前 Windows 用户。取消勾选可撤销，退出助手则只停止本次运行。移动应用或升级后，先打开新目录中的 Chem Code，让助手更新路径。
4. 在主对话上方点分栏图标，进入「项目概览 → 接续」启用规则并登记作业，托盘中保留「作业结束后唤醒主对话」。若要整批只汇报一次，选择「整批汇报」，可设置最早汇报时间。正常退出 Chem Code 后可以在托盘继续查看队列。

只有已授权项目的作业经记账核验后才会启动后台。需要审批时请打开桌面端处理。工作结束后后台自行退出。助手不会提交或取消作业。锁屏联网时可继续监控，休眠和关机期间暂停，唤醒后补查。SSH 查询按内容校验并复用远端当前账号的脚本缓存，不需要在集群上常驻服务。

Use **Chem Code → Open Monitor** and choose enabled system OpenSSH aliases under **Servers**. Turn on **Start at sign-in** if desired. Enable project continuation, register the jobs and keep the tray wake option checked. Quitting the desktop leaves the tray running. Only confirmed jobs from an authorized project can wake its lead. A batch waits for every member. Sleep pauses sampling until the computer resumes.

## 构建 / Build

在安装了 Python 3.11+ 和 `uv` 的机器上，从源码仓库运行。

```sh
python scripts/package_windows.py
```

构建产物及 SHA-256 校验文件位于 `output/windows/`。默认使用当前架构。在 macOS 交叉打包时用环境变量 `CHEM_CODE_WINDOWS_ARCH` 指定 `x64` 或 `arm64`。Windows 上的构建还会执行随包 Python 和科学依赖的导入检查。可执行文件未添加 Chem Code 的 Authenticode 发行签名。

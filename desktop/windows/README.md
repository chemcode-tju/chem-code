# Chem Code for Windows

Intel 或 AMD 处理器请选择 x64 包，Windows 11 ARM 设备请选择原生 ARM64 包。将 ZIP 完整解压到新文件夹，再打开里面的 **Chem Code.exe**。应用自带桌面运行时、Python、ASE、SciPy 和 SSH 依赖，无需单独安装。

- 打开即可进入工作台，无需注册或登录 Chem Code。对话需要本机已授权的 Codex 或 Antigravity，或在「设置 → Agent 与模型」配置模型服务。可以填写 Agent 的 `.exe` 路径。
- 在对话的运行位置栏选择研究目录，也可以直接输入 `C:\Research\Project` 或 `C:/Research/Project`。远端主机在「设置 → 服务器与环境」中配置。
- 升级时退出旧版再解压到新文件夹。会话、项目状态、设置和浏览器缓存保存在当前 Windows 用户的 `%LOCALAPPDATA%\Chem Code`。可以从 Chem Code 菜单打开应用数据目录。关闭应用会结束本地服务。
- 生成的 ASE Python 脚本需要 macOS 的执行沙箱。Windows 版支持打开结构和轨迹、项目资料空间与 SSH 终端。在应用内监控作业时请保持应用运行，退出后没有独立菜单栏助手。

Choose x64 for Intel/AMD or ARM64 for Windows 11 on Arm. Extract the entire ZIP and open **Chem Code.exe**. The workbench opens without a Chem Code account. Chat requires an authorized local Agent or a configured model service. Use the conversation's folder picker to select a research directory. User data is stored in `%LOCALAPPDATA%\Chem Code`.

## 构建 / Build

在安装了 Python 3.11+ 和 `uv` 的机器上，从源码仓库运行。

```sh
python scripts/package_windows.py
```

构建产物及 SHA-256 校验文件位于 `output/windows/`。默认使用当前架构。在 macOS 交叉打包时用环境变量 `CHEM_CODE_WINDOWS_ARCH` 指定 `x64` 或 `arm64`。Windows 上的构建还会执行随包 Python 和科学依赖的导入检查。可执行文件未添加 Chem Code 的 Authenticode 发行签名。

# 共享工作台的前端

修改界面前先看[统一设计规范](design/ui-spec.md)和正在改的组件。应用入口和分发方式见[桌面架构](architecture.md)。

## 找到改动位置

| 内容 | 入口 |
| --- | --- |
| 工作台 | `frontend/index.html` 定义结构，`frontend/app.mjs` 组装会话、项目、面板和桌面命令 |
| 共用组件 | `components` 提供菜单、选项、图标、请求、翻译与拖动逻辑。翻译词条随业务模块维护 |
| 配色和布局规则 | `design/theme.js` 在首次绘制前应用偏好，`theme.css` 统一颜色与字体，`solid-glass.css` 适配现有控件，`ui-icons.svg` 保存共享图标 |
| 聊天 | `chat` 负责位置选择、摘要、草稿、发送、排队、消息、历史补载、滚动、搜索、摘录、提示词和导出 |
| 项目 | `projects` 负责创建与启用、项目菜单、主对话、子任务、项目概览、资料空间和报告 |
| 工作区 | `workspace` 负责左右栏、历史导航、会话列表、各页面的加载和快捷键。`compute` 管理计算与监控页面，`files` 管理目录与文件，`terminal` 管理独立终端窗口 |
| 设置 | `settings.html` 与 `settings` 由设置对话框加载。语言、外观、字体预览和模型配置沿用各自的保存方式 |
| 预览 | `viewers` 按类型加载文本、图表、PDF、结构和轨迹。第三方字体和查看器依赖保留来源及许可 |

## 入口和兼容

- 工作台路由在 [router.mjs](../frontend/workspace/router.mjs) 注册。台账、记忆、监控、看板使用 [pages.mjs](../frontend/workspace/pages.mjs) 按需加载。用户切走后，晚到的响应不得重新打开原页或继续轮询。
- macOS 主窗口把可用操作交给 [desktop-chrome.mjs](../frontend/workspace/desktop-chrome.mjs) 同步到 AppKit。网页隐藏对应的重复控件。Windows、浏览器和独立子窗口保留页面导航。弹窗开启时，背景操作不可用。
- 模块内部使用相对导入。独立入口、图标和样式表使用带目录的 `/assets/...`。兼容旧地址时，在 [assets.py](../backend/api/assets.py) 处理。新增视图应当沿用当前路径。
- 新对话与项目对话的区别取决于会话和项目归属。项目主对话即使还没有消息，也不应出现独立聊天的位置选择器。已有对话通过标题或右键打开摘要。
- 新的纯图标按钮要同时提供悬停提示、无障碍名称、键盘焦点和适用的展开或选中状态。快捷键声明写在 `aria-keyshortcuts`，帮助面板和分发逻辑读取同一份信息。Mac 菜单有对应命令时同步检查。
- 保存用户选择的字体、字号和两侧首选宽度。窄窗口暂时压缩，恢复时使用原值。预览颜色变化时检查浅色与深色，不修改结构视口与导出图的科学配色。

## 回归检查

1. 用独立浏览器配置和临时数据库打开新对话、已有对话、项目主对话和子任务。观察初次进入、切换和重开后的内容。已有会话的检查包括未发草稿、阅读位置、附件和用户设置。
2. 试用键盘、鼠标和窄窗口。左右侧栏分别拖动、取消、收回和再次展开。检查标题、浮层边界、工具栏图标中心、汉字行高、长路径和英文标签。
3. [资源测试](../tests/test_frontend_layout.py) 检查引用和旧地址。[聊天工具](../tests/chat-tools-browser.mjs)、[断线](../tests/chat-reconnect-browser.mjs)、[外观](../tests/appearance-browser.mjs)、[项目](../tests/project-browser.mjs)、[资料](../tests/project-space-browser.mjs)、[文件比较](../tests/file-compare-browser.mjs) 和[终端](../tests/terminal-browser.mjs) 通过临时对象或本地替身覆盖实际浏览器交互。
4. 原生桌面还需检查菜单、弹窗、登录状态、关闭确认和重启恢复。一次真实启动能发现脚本单测覆盖不到的窗口尺寸、输入法和系统菜单冲突。

开发预览脚本 `scripts/run_ui_workspace.py` 会代理已有后端。只有明确选择的测试后端才适合做写入检查。普通桌面用户无需运行此脚本，也无需启用网页共享。

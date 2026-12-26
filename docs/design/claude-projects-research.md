# 从 Claude Code Projects 到计算化学项目主对话

2026-12-26 调研 · Chem Code 对照基线 `ae55673` · 本文区分已核实的产品行为与本仓库设计建议。末尾列出验收场景，实际交付范围以代码与测试记录为准。

**一个课题只需记住一个对话入口。** 研究者在这里提出目标、补充信息、纠正假设、查看结果。主对话把独立工作交给可以再次打开的任务线程，收到证据后汇总，只有需要看原始过程或批准某项操作时才进入线程。一次对话结束后，研究者仍能追溯当时用了哪个结构、哪个作业、哪版输入和哪个验收标准。

## 参考的是哪一种 Projects

Anthropic 在 [2026-09-17 的产品公告](https://claude.com/resources/articles/projects-redesigned) 中介绍了带 **Project coordinator** 的新版 Projects。官方 [Projects 手册](https://code.claude.com/docs/en/claude-projects) 和 [帮助中心](https://support.claude.com/en/articles/9517075-what-are-projects) 已更新到分阶段公测，网页、桌面和移动端可见性取决于账户与组织设置。发布时的纯云端描述已随本机线程支持而变化。

| 容易混淆的功能 | 谁分派、谁接续 | 对 Chem Code 的启发 |
| --- | --- | --- |
| [新版 Projects](https://code.claude.com/docs/en/claude-projects#how-a-project-is-organized) | 主对话负责分派和追踪。工作线程有独立会话，结果回到主对话 | 项目长期入口、线程状态、可追溯回报 |
| [经典 Projects](https://support.claude.com/en/articles/9517075-what-are-projects) 与 [Cowork](https://support.claude.com/en/articles/16761823-claude-cowork-and-chat-are-one-claude) | 经典项目组织对话、资料和指令。随着产品分批整合，需确认是否启用了协调器 | 保留已有文件夹和普通对话，显式启用协调功能 |
| [CLI Agent view](https://code.claude.com/docs/en/agent-view) | 用户发起多个本机会话，在统一列表看进度，必要时进入其中一个 | 状态概览和快速返回有价值，避免要求研究者手动维护每个任务 |
| [Subagents](https://code.claude.com/docs/en/sub-agents) | 会话内部委派短任务，主会话接收精简结果 | 隔离长日志、解析输出，按需回看原始材料 |
| [Agent teams](https://code.claude.com/docs/en/agent-teams) | 实验功能，组长和成员围绕一次任务共享清单并交换消息，有恢复与关闭限制 | 优先让项目主对话负责汇总，限制递归分派和同一文件并发写入 |
| [Dynamic workflows](https://code.claude.com/docs/en/workflows) | 脚本组织大量可重复工作，运行时执行 | 计算依赖、参数扫描、失败处理可由已有方案图和监控器承担 |
| [Agent SDK 会话](https://code.claude.com/docs/en/agent-sdk/sessions) 与 [Managed Agents](https://platform.claude.com/docs/en/managed-agents/multiagent-orchestration) | 前者支持按 ID 恢复或分叉，后者提供多线程事件与工具机制，同一托管会话的线程可共享沙箱 | 使用稳定 ID 和独立记录。上下文分离与文件隔离需要分别验证 |

官方[并行能力对照](https://code.claude.com/docs/en/agents)明确区分以上几种 Claude Code 工作方式。CLI 中多开终端或 Git worktree 分别解决交互和文件问题，主对话可以调度线程才解决长期分工。公开资料能验证行为和部分运行边界，无法据此确认 Anthropic 内部的系统提示词、数据库、检索算法、队列或重试协议。下文涉及 SQLite、权限和调度的做法均为 Chem Code 设计。

## 用户在新版 Projects 中经历什么

1. **定义目标。** 新建时可填项目名、目标和上下文，长期指令另设。主对话可以建议下一步。用户可要求先提议再启动，或调整回报频率。[创建项目](https://code.claude.com/docs/en/claude-projects#create-a-project)
2. **持续发送。** 简单问题直接回答。独立任务分开执行，同主题追问可转到已有线程。用户可从主对话打开相应线程，查看完整结果、纠偏或停止。线程的权限请求需在对应线程处理。[分派与跟进](https://code.claude.com/docs/en/claude-projects#send-work-and-read-results)
3. **集中看异常。** Overview 将需要用户回复、执行中、待审阅等状态分组，Context 汇集输入和产物。主对话看到线程回报，逐步日志保留在线程内。[项目概览](https://code.claude.com/docs/en/claude-projects#see-what-needs-you-in-overview)
4. **带着决策回来。** 主对话参考近期消息、近期线程和项目记忆。云线程启动时读取记忆索引，再按需读取条目。项目指令、记忆、文件各有用途，用户可要求更新和遗忘。[上下文管理](https://code.claude.com/docs/en/claude-projects#choose-models-and-let-claude-manage-context) · [项目记忆](https://code.claude.com/docs/en/claude-projects#give-a-project-standing-context)
5. **了解执行地点。** 云线程各用独立仓库副本和分支，仍可能产生合并冲突。本机线程依赖 Remote Control 与主机在线，继承项目指令但不会预载云端项目记忆文件。[本机线程](https://code.claude.com/docs/en/claude-projects#run-a-thread-on-your-own-computer) · [云会话](https://code.claude.com/docs/en/claude-code-on-the-web)
6. **控制成本。** 协调、工作、检查更新都会产生用量，语言描述的线程上限属于软约束。需要严格限制资源时应由运行时执行。[成本与限制](https://code.claude.com/docs/en/claude-projects#usage-and-cost)

这里的项目记忆是项目级能力。[本机自动记忆](https://code.claude.com/docs/en/memory) 通常按仓库划分，同一仓库的 worktree 可能共享本机记忆。不能用目录字符串代替 Chem Code 的账户、项目、会话归属。

## Codex 如何区分留言和追加任务

核对的是 OpenAI 公开仓库的 [固定提交 2c3aa99b2](https://github.com/openai/codex/commit/2c3aa99b28a441c46d5ccff3deb0e794d7cef93b)。具体行为随多 Agent 协议版本变化。

| 源码位置 | 能从代码确认的行为 | Chem Code 的取舍 |
| --- | --- | --- |
| [message_tool.rs](https://github.com/openai/codex/blob/2c3aa99b28a441c46d5ccff3deb0e794d7cef93b/codex-rs/core/src/tools/handlers/multi_agents_v2/message_tool.rs#L39-L105) | 普通消息和后续任务共享发送入口。线程身份由调用环境产生，可附上来源响应、工具调用和父回合。接收方由控制器解析 | 调用方只指定目标线程、内容和是否接续。服务器从会话确定身份。请求号用于断线重试 |
| [send_message.rs](https://github.com/openai/codex/blob/2c3aa99b28a441c46d5ccff3deb0e794d7cef93b/codex-rs/core/src/tools/handlers/multi_agents_v2/send_message.rs#L38-L45)、[followup_task.rs](https://github.com/openai/codex/blob/2c3aa99b28a441c46d5ccff3deb0e794d7cef93b/codex-rs/core/src/tools/handlers/multi_agents_v2/followup_task.rs#L35-L46) 和 [delivery.rs](https://github.com/openai/codex/blob/2c3aa99b28a441c46d5ccff3deb0e794d7cef93b/codex-rs/core/src/agent/control/delivery.rs#L11-L44) | V2 普通消息只入队。V3 的普通消息可以唤醒工作线程。追加任务会触发新回合 | 用一个工具表达两种明确意图。普通留言不主动调用模型，`wake=true` 在原会话排一轮 |
| [控制器](https://github.com/openai/codex/blob/2c3aa99b28a441c46d5ccff3deb0e794d7cef93b/codex-rs/core/src/agent/control/api.rs#L116-L219) 和 [信箱](https://github.com/openai/codex/blob/2c3aa99b28a441c46d5ccff3deb0e794d7cef93b/codex-rs/core/src/agent/control/mailbox.rs#L1-L58) | 控制器检查收件人和发件人，处理未驻留会话。该路径禁止用追加任务直接唤醒根 Agent。进程内信箱能保管已卸载会话的待收消息 | 研究项目允许显式唤醒主对话。SQLite 同时保存消息和追加任务请求，服务重启后能恢复。循环唤醒降为留言，保留原文 |
| [接收逻辑](https://github.com/openai/codex/blob/2c3aa99b28a441c46d5ccff3deb0e794d7cef93b/codex-rs/core/src/session/turn_input_agent.rs#L1-L63) 和 [完成回报](https://github.com/openai/codex/blob/2c3aa99b28a441c46d5ccff3deb0e794d7cef93b/codex-rs/core/src/agent/control/completion.rs#L94-L142) | Core 接受输入时只承诺已排队。V2 可以转送成功结果，V3 由工作线程主动报告成功结果 | 平台自动转送任务回报。留言送达、接收方主动确认、对话回合完成、调度状态和科学结论分别记录 |

这些机制可以独立于计算文件使用。给一个线程留言，或者让它继续算例分析，都无需先登记成果、填写校验和或等待对方逐条确认。需要传递原始字节时，资料库和计算依赖各自处理版本与完整性。是否需要另行核实数据、向谁追问、要不要重做，由 Agent 根据任务判断。

## Chem Code 的落点

以下针对集成工作台基线。在保持现有数据可用的前提下，把新增协调范围限定为一个项目的主会话和它明确委派的工作线程。

| 已有能力 | 可复用部分 | 需要补的边界 |
| --- | --- | --- |
| [项目 API](../../src/chemistry_agent/projects.py) 与 [侧栏](../../src/chemistry_agent/web/projects.mjs) | 项目名、归属、会话列表，删除文件夹保留会话 | 主会话 ID 唯一且稳定。新建后直接打开，历史项目按需启用。普通成员对话保留原范围 |
| [持久队列](../../src/chemistry_agent/chat_queue.py) 与 [存储](../../src/chemistry_agent/store.py) | 请求、检查点、同会话串行、跨重启恢复 | 子任务受理与回报分开。主会话派发后释放执行槽，不持锁等待子任务。不同模型服务的并发能力可能不同 |
| [群聊](../../src/chemistry_agent/backends/groups.py)、[旁问](../../src/chemistry_agent/workspace_chat.py)、[步骤 Agent](../../src/chemistry_agent/platform/task_agents.py) | 群聊接力、独立旁问、方案节点事件各自已有归属 | 项目线程独立会话，可被研究者再次打开。保留步骤 Agent 的强制范围和执行授权 |
| [消息引导](../../src/chemistry_agent/guidance.py) 与 [审批](../../src/chemistry_agent/backends/approvals.py) | 回合、问题、待办已有明确 ID | 跟进绑定具体线程和回合。无法即时纠偏时提示已排队。线程回报、文档内容和模型生成的派工文字不能产生新授权 |
| [记忆作用域](../../src/chemistry_agent/memory/scope.py)、[检索服务](../../src/chemistry_agent/memory/service.py)、[科学证据](../../src/chemistry_agent/memory/capture.py) | 版本、项目级全文检索、源记录、电子与离子收敛字段 | 自动注入限于当前项目。项目目标和指令与科研记忆分层，旧版本、未核实结论和当前决定有明确标识 |
| [附件](../../src/chemistry_agent/attachments.py)、[成果快照](../../src/chemistry_agent/workspace_files.py)、[研究台账](../research-log.md) | 文件 ID、来源、快照版本、作业与步骤引用 | 只检索已登记的指定范围内资料。按 ID 取内容，避免把整份轨迹、真实目录或宿主机信息加入每轮提示 |
| [等待条件](../../src/chemistry_agent/automation/wait_ledger.py) 与 [事件投递](../../src/chemistry_agent/platform/dispatch.py) | 观察、去重、重试、按方案/节点投递 | 作业事件先到负责线程，重要结果再回主对话。首次派工完成和最终研究任务完成分开记录 |

### 从一句要求到下一次汇报

以“比较 Cu(111) 三个位点的 CO 吸附，先复核已有计算，别提交新作业”为例。以下是合成用例，未运行计算。

1. 主对话登记目标、限定范围和验收条件。可让一条线程核对三份结构的组成、约束和覆盖度，另一条核对已有作业、能量定义、参考态和收敛证据。已有计算的复核不需要创建新的作业。
2. 线程接收自己的问题和适用的项目决策，按需从项目文件夹或资料库读取输入。若两项工作都要修改同一份输入，可给出独立副本或串行处理。
3. 线程回报提供可核验的引用，例如结构快照 ID、方案版本和步骤、主机与作业号、数值与单位、未确定项。完整轨迹和原始日志留在原处。主对话合并结果，只有证据足够才比较相对能量。
4. 若作业调度显示 `COMPLETED`，而离子收敛证据缺失，主对话应写“该作业已结束，离子收敛待核实”。研究者回复“桥位改用第二份 CONTCAR，其他条件不变”时，将修正送回原结构线程，由相关分析复核受影响的结论。
5. 重开工作台后能回答“上次为何没比较桥位”。恢复所需材料为最近决策、未决问题、线程回报和原始记录入口。不能把旧的“先别提交”或后来的某次执行批准推断为新的作业授权。

### 对长期运行最重要的实现约束

- **记忆可追溯。** 将用户明确确认、工作假设、自动采集的证据和当前状态分开。优先读现行版本和未决问题，明细通过 ID 回查。旧记录压缩后仍可追溯。更新、遗忘后重新构造下一轮输入，避免从旧摘要反复注入。原生后端可能只发送新增消息，需要单独验证更新是否传入。[上下文工程](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) 和 [长周期工作交接](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents) 提供了按需取数和可复核交接的依据。
- **回报可恢复。** 稳定任务 ID 关联子会话，每次执行有独立回执。子线程提交结果与登记待投递回报保持一致。主会话忙时排队，用户输入优先。重复事件按来源和回合去重，相邻结果可合并。重启后只恢复尚未确认的投递。外部效果不明时标“待核对”，避免盲目重提。[托管代理的会话与执行分离](https://www.anthropic.com/research/managed-agents) 是此处的工程参考。
- **权限按来源判定。** 用服务器端会话归属决定角色。限制线程递归创建和自动唤醒次数。为原生后端新建独立会话，避免复用父级外部线程 ID。只接受真实用户消息授予本轮执行权限，防止转述文本中的 `/auto`、`/shell` 被解析为批准。后台任务要清除父回合的临时授权。
- **进度不靠模型轮询。** 让调度器、文件解析器和现有等待记录观察实际变化。只有完成、阻塞、失败、需要确认或证据变化时才产生新回报。工作台后端离线时，项目无法继续本机推理或主动更新，集群已经受理的作业按集群状态处理。停止线程与取消远程作业是独立操作。
- **并行按成本选择。** 给每个线程说明目标、范围、证据、交付格式和停止条件。小问题本地回答，依赖链交给方案图。限制并发，避免每个参数点都创建一个常驻对话。Anthropic 的[多代理研究系统经验](https://www.anthropic.com/research/multi-agent-research-system)可用来指导分工，具体收益需用本地任务验证。

## 验收场景

使用临时数据库、合成文件、模拟模型与模拟调度记录。下表是可复现的检查目标。实际入口、工具、限制和验证方法见[项目工作区](../project-workspace.md)。

| 操作 | 预期可观察结果 |
| --- | --- |
| 新建、重新打开、重启、重命名 | 始终回到同一个主对话，旧项目和普通对话保留 |
| 先问一个短问题，再提交两个独立任务 | 前者直接答复，后者创建两个可打开的线程，主对话仍能接收输入 |
| 指定原任务追加指令并保留另一项工作 | 复用对应会话，展示已投递或已排队，另一个线程内容不变 |
| 主会话忙时多个线程完成，重复投递，随后重启 | 每个结果只回报一次，重启不重新执行已完成工作，回报能定位到原线程 |
| 工作线程等待审批、失败或中断 | 主入口能识别待处理事项，仍需对准确目标操作，普通聊天不会代为批准 |
| 修改项目决定，模拟长历史压缩并切换模型 | 最新决定和未决问题仍能恢复，详证可追溯，旧决定不会被当作现行要求 |
| 普通会话、另一项目、另一账户尝试按已知 ID 读取资料 | 未授权读取失败，结果中不出现无权限文件名或路径 |
| 同名结构产生两个版本，原路径发生修改 | 能按独立文件 ID 取到原字节，复制不覆盖当前文件，不改变原快照 |
| 合成作业显示完成，离子收敛未知 | 线程、方案、调度和科学证据分别呈现。未知值不填零，保持 eV、eV/Å、Å 等单位 |
| 浏览器断开、工作台恢复、外部执行结果不明 | 已受理工作不依赖浏览器，未核实的外部操作等待核对，避免重复执行 |
| 1440、768、390 像素与可调窄面板，中英切换、明暗主题 | 主对话、线程详情、待处理入口始终可用，长标题和科学表格不挤掉输入区 |

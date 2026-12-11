# 研究台账 · Research log

按 **⌘K** 或 **Ctrl+K** 打开台账。新对话页的位点筛选、NEB 复核和轨迹分析按钮只填充草稿。需要提交的方案仍沿用原有确认流程。

## 从作业号回到研究现场

1. 在计算步骤中输入主机和作业号，例如 `nd2 #83201`。空格分开的条件须同时匹配。点击标题可以回到对应步骤。右侧进度页也可以直接打开当前研究步骤。
2. 勾选记录，修改检索词或项目，再勾选要比较的记录。点击“对照所选”。切换记录类型或主动刷新会清空选择。
3. 在对照页读取已保存的验收结果和已取回的输出。点击列标题回到该步骤，或导出 CSV。导出包含会话、方案、版本、步骤、作业标识及单位。缺失值在界面显示为 —，在 CSV 中为空。
4. 在“成果文件”中按文件名或路径查找快照。相同路径可有多个版本，行内显示文件 ID 的前八位。预览文本时选中日志片段，点击引用图标，文件位置与行号会追加到原会话的草稿中。

## 结果的含义

- “步骤完成”按方案记录统计。“需复核”还涵盖明确未收敛的证据，因此同一步骤可以同时出现在两个筛选结果里。已完成父任务下未被采用的尝试保留在全部记录里，退出当前复核统计。
- 调度状态直接来自作业快照。NEB 读出记录的投影力与阈值，横条从零起，所有列共用刻度，短竖线表示各自的验收阈值。缺少证据时不会用调度结果代替收敛结论。
- 对照普通 Slurm 作业时只检查该次作业已取回的文件。VASP 取最后一次重启后完整的 OSZICAR 离子记录。仅在步号一致或缺少能量记录时显示 OUTCAR 中可确定原子范围的力。方向约束下的原始力不作为自由原子力。MD 时间和温度来自最近的有效采样点，只在单位明确时显示。
- 请核对体系组成、参考态、计算参数和约束后再比较能量。台账保留原值，不自动计算能垒或吸附能。
- 本机单用户计算平台可检索步骤。共享环境只展示当前账户可访问的对话和成果。台账搜索不连接计算节点。打开原步骤时仍使用该步骤已有的监控和文件读取逻辑。

## Quick use

Press **⌘K** or **Ctrl+K**. Combine terms such as `nd2 #83201`, select records across searches, then choose **Compare selected**. The table separates workflow status, Slurm state and scientific evidence. Bars share a zero baseline and vertical marks indicate NEB targets. Export CSV to preserve identifiers, values and units. Open an output version, select log lines and quote them into the source conversation. Nothing is sent automatically.

Step search requires a local single-user calculation workspace. Comparison reads saved metadata and locally retrieved outputs only. Opening a step uses its regular monitor. Shared workspaces expose only the signed-in user's conversations and outputs.

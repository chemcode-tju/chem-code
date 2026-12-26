# 结构与轨迹查看器

在 Chem Code 文件面板点击结构文件旁的查看按钮，或访问同一服务的 `/structures`，点击「打开结构文件」或拖入文件。无需模型密钥。启用账号模式时，页面、文件读取和转换接口均需登录。打开多个文件时，每个文件在独立的查看器中保留帧、视角和分析状态。切换到其他文档会暂停正在播放的视图，返回后继续。

## 支持格式

| 文件 | 读取方式与注意事项 |
| --- | --- |
| `.xyz`、`.extxyz` | 浏览器按帧读取，支持变原子数、晶胞、PBC、ID、自定义标量和矢量。CP2K 可同时选择一份 `.cell`，按注释中的 `i` 匹配每帧晶胞，缺少 PBC 时按三维周期显示。 |
| POSCAR、CONTCAR、`.vasp`、`.poscar`、`.contcar` | VASP 5/6，支持 Direct、Cartesian 和 Selective dynamics。需要元素名称行。 |
| XDATCAR、XDATCAR.1、`.xdatcar` | 支持重复头部和变胞。按离子步定位时使用最后一段重启记录，非逐步保存时拒绝猜测帧号。NEB 路径按显式的结构像顺序浏览。 |
| ASE `.traj` | ULM 二进制轨迹。 |
| LAMMPS `.dump`、`.lammpstrj` | atom/custom 文本，正交、restricted/general triclinic，按 ID 排序。可搭配 data、输入和日志。 |
| `.xyz.gz`、`.extxyz.gz`、`.dump.gz`、`.lammpstrj.gz` | 浏览器流式解压。尚未写完的 gzip 可能只显示完整帧。重新打开以刷新读取边界。其他压缩格式请先解压。 |
| LAMMPS `.data`、`.lmp` | 当前服务通过 ASE 转换为 extxyz。从 Atoms 标题或配套输入识别 atomic、full、charge、molecular、bond 和 angle。 |
| GROMACS `.gro`、`.xtc`、`.trr` | 浏览器按帧读取，坐标和盒长由 nm 转为 Å。二进制轨迹需选择相同原子顺序的 GRO 或单模型 PDB。 |
| `.pdb`、`.mmcif`、`.cif` | PDB 和含笛卡尔坐标的 mmCIF 优先使用内置模型与链解析。普通晶体 CIF 及需要转换的结构走当前服务的 ASE 接口。 |
| CHG、CHGCAR、CHGDIFF、AECCAR0–2、PARCHG、LOCPOT、ELFCAR | 浏览器读取 VASP 标量场，支持带编号后缀的文件。打开后显示切片、平面平均和等值面控件。 |

在「文件」中可指定格式。单次可选择一份结构或轨迹和配套文件，总数最多 32 个。不同轨迹请分别打开。二进制 LAMMPS dump、VASP 4 无元素名结构和必须使用 TPR 的工作流暂不支持。

### GROMACS 拓扑配对

本地可多选 XTC/TRR 和 GRO/PDB。在文件面板或作业监控页单独打开 XTC/TRR 时，确认当前目录中已经列出的拓扑文件，或选择本地配套文件。确认前不会为配对读取轨迹或拓扑。查看器不会自动按名称或原子数推断配对。请自行确认两者的原子顺序一致，尤其是去水、截取分组和重排后的轨迹。GRO 自身缺少独立的元素列，按原子名识别。五位序号可能回绕，跨帧身份依靠行序。

GRO 还可搭配自包含的 TOP 和明确选中的同名 ITP 引用，读取类型、质量、电荷和残基。仅解析文本中的原子定义与分子顺序，核对 GRO 的名称和原子数。TOP 与 ITP 合计上限 16 MiB。含宏、条件编译或外部力场路径时，请使用已预处理的 TOP，或仅选 GRO。网页不会探测本机安装环境、执行 GROMACS 命令或读取未选中的文件。

### LAMMPS 的元素、单位和原点

文件面板与作业监控支持为未压缩和 gzip 压缩的 dump 读取同目录配套信息。作业监控中的「最新帧」需要从文件末尾定位最后一个完整帧，仅用于未压缩 dump。

可多选以下文件，或将它们一起拖入查看器。

```text
LAMMPS/
  trajectory.lammpstrj
  system.data
  input.lammps        # 如果有
  log.lammps          # 如果有
```

数字 `type` 表示力场类型，不能直接当作原子序数。查看器从 dump 的 `element` / `typelabel`、data 的 `Atom Type Labels` / `Masses` 注释、输入或日志中的 `labelmap atom` / `dump_modify element` 读取元素关系；也识别与类型总数一致的 `pair_coeff * *` 末尾元素列表。没有明确元素声明时，只接受与标准原子量相差不超过 0.03 u 的唯一匹配，并在界面标注“质量推断”。任意力场标签（例如 `C1`）不会直接被当作元素；同位素、虚拟位点、粗粒化质量可能无法自动识别。

`units`、`atom_style`、`boundary` 从所选配套文件解析；data 由 `write_data` 写出的标题中若有 units，也会识别。目前支持 `metal` / `real`（长度均为 Å）。缺少单位信息时明确提示按 Å 显示；其他单位制拒绝读取。元素或单位冲突时拒绝合并，并提示选择同一次计算的配套文件。无需用户手填映射。仅读取文本，不执行输入命令，不展开变量、不自动访问 `include` / `read_data` 路径；需要的配套文件应一起选择。

每次支持一条轨迹加多个配套文件，不自动拼接多条独立轨迹。本地配套文件每份最多取 1 MiB 的文本用于识别，较大的日志取开头和末尾。dump 保留原子 ID 并排序，读取原始 wrapped/unwrapped 坐标列，不额外应用 image flags。晶胞原点整体平移到零。dump 优先使用 BOX BOUNDS 的边界标记；单独 data 若未提供 `boundary`，明确提示按三维周期显示。

实现参照 [LAMMPS dump 规范](https://docs.lammps.org/dump.html)、[read_data 规范](https://docs.lammps.org/read_data.html)、[type label 规范](https://docs.lammps.org/Howto_type_labels.html)、[倾斜晶胞规范](https://docs.lammps.org/Howto_triclinic.html) 与 [GROMACS GRO 格式规范](https://manual.gromacs.org/current/reference-manual/file-formats.html#gro)。

## 交互与分析

- 左键旋转、右键平移、滚轮缩放。Shift + 点击或拖动切换选择。可按原子、残基、链或分子选择。选中 2、3、4 个原子时依次显示距离、角度、带符号二面角。更多原子显示组成。
- 「显示」可设置元素可见性、原子样式、光照、晶胞边框、溶剂显示、氢键和水离子候选。候选由局部距离判据识别，请结合轨迹和化学环境复核。
- 沿有效晶胞方向各重复 1–12 次，最多显示 200 万个原子。重复仅影响画面，不改变原始晶胞、PBC、化学计数或导出原子数。Wrap、质心漂移校正也仅改变显示。漂移校正依赖连续、未折回坐标和可靠的跨帧对应。
- 时间轴逐帧、跳转和循环播放。帧数后的 `+` 表示仍在建立索引。长按前后帧按钮或左右键可快速倒放、快进。空格切换播放，H 隐藏或显示工具栏。折叠工具栏不重置播放状态。
- 「结构详情」可查粒子、类型和晶胞，展开「读取说明」查看元素与单位来源。LAMMPS 曲线联动可定位到最近的已保存步，查看器返回实际步号。VASP 离子步和 NEB 像按各自来源定位。
- 「分析」可对属性着色、按字段设置大小和矢量、筛选、叠加参考帧、切片、分析轨迹路径和表面。按数据条件提供几何量曲线、配位变化、RDF、RMSD/RMSF、SASA、PDB/mmCIF 序列与局部环境。跨帧对比应检查原子对应关系和周期约定。图表使用源文件提供的时间和单位，缺失时间时使用帧号。
- VASP 体数据按文件类型区分密度、磁化、局域势和 ELF。大网格的显示数据可降采样。请同时核对网格、单位和原始计算设置，等值面仅供分析与显示。

## 导出与资源边界

- 「下载源文件」保留原始格式与压缩。文件面板采用打开时的读取边界，超过 256 MiB 请使用宿主的文件下载功能。显式 NEB 文件序列不提供单一原件。
- 「导出结构」支持当前帧 ExtXYZ、XYZ 或 VASP POSCAR。可选全部、选中或可见原子，以及原始或当前显示坐标。请核对输出的字段与约束，XYZ 不保留晶胞，单帧导出不包含体网格。
- 快照提供 PNG、JPEG 和 PDF，支持 DPI、裁剪、属性色标及 PNG 透明背景。导出从活动视口读取，界面主题不会给结构重新着色。
- 「导出动画」使用逐帧无损 APNG，可指定范围、间隔、基础帧率、速度、长边分辨率和固定属性映射。每次最多 1,000 帧、长边 3,840 px，编码后的数据上限 128 MiB。取消或超过上限时不会下载部分文件。浏览器下载开始后仍需检查保存结果。
- 浏览器内置格式直接解析文件。需要 ASE 转换时，数据只上传到当前服务，请求结束后不保存转换文件。服务端上限为输入 32 MiB、每帧 100,000 原子、10,000 帧、累计 1,000,000 原子和输出 64 MiB。转换只保留可用结构字段，不能代替完整计算结果。
- 本地轨迹使用字节索引与近期帧缓存，默认最多 16 帧、估算 64 MiB，单个大帧可能超过预算。浏览器中常见格式的解析上限为每帧 100 万个原子，实际可用容量受设备内存和显卡限制。服务端 XYZ 索引仍限制为每帧 100,000 个原子。分段接口单次最多 8 MiB。文件面板轨迹复用 2 MiB 数据块并限制缓存，索引和预取不会下载无限追加的尾部。
- 此集成不安装 Atom Lens 桌面客户端，不开放 SSH 配置、MCP 共享、宿主路径读写、原生保存或 FFmpeg 服务。TRR/XTC 需要显式拓扑，TPR 和完整 GROMACS 预处理需要独立的桌面环境。

## 来源与验证

2026-12-26 从本机 `liyang-tju/extxyz-extension` 的 Atom Lens 0.13.7 工作树同步，基于 `16af037a431c261b1059883b13373fe1ae9ff9fd`。宿主专用的未提交代码与许可边界见[来源记录](../src/chemistry_agent/web/structure/ORIGIN.md)。

本轮回归使用合成结构、确定性 XTC 夹具和隔离的本地 Chrome。验证内容包括属性曲线、晶胞重复、双视图与四视图、GROMACS 配对、体数据、导出、嵌入式 NEB 路径、重启后离子步、MD 步、隐藏与恢复播放、模拟分段读取和认证错误。作业监控测试还覆盖子目录拓扑确认、作业身份参数和压缩轨迹的配套信息。没有连接真实集群或启动计算。

```sh
python -m pytest tests/test_structures.py tests/test_file_browser.py tests/test_queue_browser.py
node --test tests/structure/*.cjs tests/structure-bridge.test.mjs tests/trajectory-playback.test.mjs
```

另有可选的完整页面测试，安装 Playwright 并能启动本地 Chrome 后，在仓库根目录执行 `node tests/structure/viewer-browser.mjs`。测试在浏览器中拦截页面请求，仅读取仓库资源和合成夹具，不启动 Chem Code 服务，也不需要账号。动画使用 [PNG 第三版的 APNG 约定](https://www.w3.org/TR/png-3/)。

### 历史本地真实文件测试集

以下是旧版本验收记录，未在本轮同步中重新读取或运行。

2026-10-31 从 cluster-b 完整下载代表文件，新增 500 帧 GRO 和 1501 帧 LAMMPS 及对应 data/日志；也补充 800 帧 extxyz 和 511 帧 XYZ。下载文件的远端/本地 SHA-256 一致。所有测试数据被 Git 忽略，不随代码上传，远端计算文件未修改。

结构文件直接放在 `data/structure-tests/` 的各用例目录，进入目录即可选取；来源清单、哈希、报告保存在 `data/cluster-b-structures/`。长轨迹用例：

| 用例目录 | 帧数 | 首帧原子数 |
| --- | --- | --- |
| `GROMACS/` | 500 | 10,182 |
| `LAMMPS/`（轨迹 + data + 日志一起选择） | 1,501 | 709 |
| `EXTXYZ_800/`（训练结构集合，不是连续 MD） | 800 | 225 |
| `XYZ_511/`（CP2K） | 511 | 345 |
| `XDATCAR/` | 3,000 | 225 |
| `ASE_TRAJ/`（由完整 XDATCAR 生成） | 3,000 | 225 |

另外保留 POSCAR、CONTCAR、两个单帧 GRO、molecular data、两帧 dump 与配套 data/输入、21/200 帧 extxyz、23 帧 ORCA XYZ，分别位于独立用例目录。短文件用于覆盖其他格式情况，不替代长轨迹验收。

重新执行整套本地文件验收只需：

```sh
python scripts/validate_structure_files.py
```

此入口先校验原文件和配套文件哈希，用 ASE 读取全部帧，再由浏览器使用的同一 JavaScript 解析器完整建立索引，比较首/中/末帧的元素、坐标、晶胞和 PBC。GRO 逐帧切分后交给 ASE 独立读取；LAMMPS 浏览器测试自动解析真实配套文件，不向前端传入手工元素映射。ASE `.traj` 由完整 3000 帧 XDATCAR 生成，并逐帧比较转换前后的位置、晶胞、元素和 PBC。

本地 Chrome 已实际联合选取 LAMMPS 轨迹/data/日志，确认自动类型映射并显示第 1501 帧；500 帧 GRO 已验证首帧、末帧和播放。

15 个真实结构用例均通过；新增长 GRO/dump 的首/中/末帧坐标与 ASE 一致（最大误差 0 Å），所有用例最大误差约 `5×10⁻¹¹ Å`。报告写入 `data/cluster-b-structures/validation/report.json`，生成轨迹位于 `data/structure-tests/ASE_TRAJ/`，来源记录保存在元数据目录。这是格式读取一致性检验，不代表对模拟结果的科学有效性判断。

上述入口需要先安装项目依赖，并已准备本地测试集；它不会联网、下载或提交远端任务。Node.js 需支持 `fs.openAsBlob`，本次使用 Node.js 26。

# dsh-active-context

ACP（Active Context Pruning，模型主动裁剪上下文）是树外 Cordis 插件。工作模型选择已处理的历史、提交自己的摘要；插件验证目标和保护规则后，复用原生压缩事务替换所选完整节点区间。原始 Log 保留，供后续回读。

## 使用流程

1. 为一个或多个不重叠区间选择两个独特原文端点，按需通过历史工具回读。每个端点包含 `text` 和可选的实际消息 `role`。
2. 为每个区间写非空 `summary`，保留结论、精确名称与路径、修改和验证证据、失败原因、未解决项、约束、不确定性及回读入口。
3. 在一条独立 assistant 响应中直接调用一次 `context_compress`，提交 `regions`。只要 context_compress 可直接调用就优先 native；仅不能直接调用时，ptc 模式才用一次 `run_code`，完整 `code` 为 `return await tools.context_compress(<JSON literal>);`，将 `<JSON literal>` 替换为实际参数 JSON 对象。只允许首尾空白，不接受变量、注释、其他语句或调用。该 assistant 响应只包含这次调用及可选 reasoning，不带其他工具或任务正文。
4. 查看逐项结果。`status` 只有三种：`compressed`（全部区间提交且工具调用成功）、`partial`（保留了提交，但有区间或工具层失败）、`failed`（无一提交）。部分失败与全部失败分别返回真正的工具错误 `ACP_PARTIAL`／`ACP_ALL_FAILED`，不会只在成功结果正文中写失败。工具调用自身的失败另列 `call_error`（`aborted`／`error`）与 `final_error`，所以取消、宿主故障或策略拦截既不会被报成成功，也不会被批状态掩盖。`input_index` 从零开始对应输入，`execution_order` 给出实际尝试顺序；只有存在 `failed`／`not_attempted` 项时才出现 `retry`（需要重选的输入索引与重选说明）。每项给出原 `range`、仅扩展时出现的 `expanded: true`、实际选区节点数 `nodes`、`shadowed_tokens`／`replacement_tokens` 以及可回读的 `readback` seq；token 数使用 token-meter 路由计量，分别在预检和提交后测量。不返回内部事务 ID、重复计量、节省比例或 cleanup 状态。各 region 从 Surface 尾部向前执行；跨指令的 region 先提交摘要段，再按 Surface 顺序提交引用段；引用段因不缩水失败时跳过，该段历史保持原样。结果用 `retained_instruction_nodes`、`placeholder_segments`、`skipped_segments` 报告保留的指令数及已提交、跳过的引用段数。选区错误或主摘要不缩水只影响该项，其他独立合法项继续。取消、未知宿主故障或不确定提交停止余项，已提交项不回滚。只用当前正文重新选择失败或未执行项；成功项的原端点不保证还能匹配。

压力图过时（例如压缩部分成功后）时，可选调用只读工具 `context_boundaries` 获取同格式的最新区段与硬边界；支持原生与 PTC，也可和普通工具同批调用。图不包含当前 Step 的内容，也不会纳入捕获后新增的输入、指令或替换。`context_compress` 提交时仍按实时 Surface 重新校验。

普通 `run_code` 脚本可读取、搜索或打印 `context_compress` 字样，不会因此被拒绝。非规范脚本若实际调用该工具，由 `context_compress` 调用层的 guard 拒绝；此前已执行的普通调用不回滚。

接口示意：

```json
{
  "regions": [
    {
      "range": [
        { "text": "先核对输入数据的来源", "role": "user" },
        { "text": "来源核对结束，保留两项未解决约束", "role": "assistant" }
      ],
      "summary": "保留核对结论、精确名称与路径、两项未解决约束及必要回读入口。"
    }
  ]
}
```

每个 `range` 恰有两个端点，按当前 Surface 位置指定起点和终点，包含两端的完整节点及中间全部节点；两端可以定位同一节点。每个端点先独立匹配当前调用会话中可作端点的派生消息（将同一消息的 text block 无分隔符拼接）；仅正文零命中时，回退到 eligible assistant 节点内工具参数的 JSON 解码字符串叶值，必须唯一命中一个节点。正文已唯一命中或存在歧义时，都不再搜索参数。参数回退只接受未指定 role 或 assistant；递归遍历对象／数组的字符串值，不匹配键名、数字或原始 JSON，损坏 JSON 不参与搜索。命中参数会选择包含该调用的 assistant 节点，再照常补齐工具对。选择参数文本时，按调用中看到的原文复制，不增删转义，匹配使用同一解码值。匹配使用大小写敏感的 literal substring，不 trim、不规范化、不跨消息拼接。端点必须非空，空白本身也是字面文本。同一节点内多次或多 block 命中只算一个候选；不同节点重复则拒绝，可换更独特原文或加 `role`。歧义诊断给出候选总数与最多四个候选的实际角色、匹配附近的有界正文；工具结果附其实际调用名称，`read` 仅附已记录的 offset／limit，不复制其他参数。参数歧义线索附工具名、argument_path（从根开始的键名／数组索引）及有界字符串摘录，同节点的多次命中仍只算一个候选。`role` 只限定该端点，不过滤区间内部节点。无匹配诊断提醒哪些内容不可搜索；若去掉 `role` 后命中，会列出 `actual_roles` 并报告角色不符，不自动修改选区。

匹配按 source 排除 ACP 自生成的 acp-pressure notice/map 与 acp-maintenance 状态记录，按同一 turn/step 的实际 tool-call 关联排除 context_compress 自身 tool/result；规范 PTC 压缩程序的 root run_code 结果也退出端点候选。`context_boundaries` 原生结果和实际执行该工具的 PTC 根结果同样不参与端点匹配，但仍参与工具配对和保护校验。普通 notice、其他工具结果及真实 compact-checkpoint 摘要仍可匹配。这些展示节点只退出端点候选，仍在 range 内参与包含、工具跨度补齐、保护与冲突检查。所有 context_compress 调用的参数（包括较早失败／部分成功的调用）及 code 中含 context_compress 的 run_code 程序的 code 都不搜索（不要求程序规范或成功），不要从中选端点。匹配不搜索 reasoning、附件占位、provider wrapper 或原始 Log 文本，也不提供 regex、occurrence、模糊匹配或 ID 选区。匹配与 agent-loop 使用同一 `Session.deriveEventMessage` 派生正文，包含已落档的 message projection；Query `projectionMode: none` 只省略辅助状态／客户端视图快照，不绕过正文投影。正文已被替换时，只能命中当前摘要节点，不代表旧原节点仍存活。端点无匹配、歧义或倒序只使该 region 失败。批数、参数结构和总摘要预算错误仍拒绝整批。宿主解析端点后，自动向外扩展到完整 tool-call/result 配对；同一 assistant 的全部调用及扩展过程中纳入的工具对一起求闭包；即使只选中调用与结果之间的纯文本节点，也会补齐穿越该选区的完整工具跨度。当前正文缺失对应调用或结果时该 region 失败，已知范围仍参加冲突检查。宿主在预检确认原生切点平衡，不能补齐时仅拒绝该 region。

当前 system/developer、当前 Step、最近任务输入及承载该输入的存活 checkpoint 是硬保护节点，选区不能包含。`form:instructions` 消息（skill 内容、指令文件更新）没有其他保护原因时可以被跨越：ACP 剪掉选区首尾的指令，保留其余指令节点原位不动，把指令之间的历史分段替换：token 数最大的一段换成模型摘要，其余各段换成指向该摘要的一行引用，注明摘要在上方还是下方；太小、放不下引用的段保持原样。原生缩水检查逐段进行，摘要须小于最大那一段；不满足时错误信息给出该段与整个区段的 token 数。指令夹在工具调用与结果之间时，整个 region 被拒。摘要不必复述指令。自动补齐工具对后再检查整个区间的保护和跨 region 冲突，不能通过扩展绕过保护。保护拒绝返回阻挡节点总数、最多四个节点（真正的硬保护节点排在只因指令受保护的节点之前）的角色、全部原因、`selection_origin`（`original_range` 为原选区内，`tool_pair_expansion` 为工具对扩展纳入）与真实任务／指令正文短摘录；无正文或无唯一短原文时明确标注。历史保护可附最多四个安全 split ranges：它们位于原 range 内，工具跨度完整、原生切点平衡且不触保护；可直接沿用解析后的端点，分别撰写摘要，也可进一步细选。没有合法片段时说明原因，current_step 硬拒绝不提供绕行建议，必须等后续 Step 再压缩，届时仍须满足其他保护规则。扩展后共享节点的所有参与 region 都失败，相邻但不共享节点的区间可独立提交，不自动合并，其他合法 region 仍可执行。冲突诊断区分完全包含、部分重叠与相同范围，注明输入索引方向和共享节点数；已因保护或缺失配对失败的已知范围仍参与冲突。结果保留原 `range`、`input_index`、逐项状态、扩展时的 `expanded: true` 和原因；`nodes` 为实际完整选区节点数。

最终工具结果正常落档、Step 结束且至少有一个已确认提交时，插件在下一 Step 原生压力检查前，用短状态记录替换相邻调用与结果节点，支持部分成功。记录完整保留所有 region 的原 `input_index`、状态、`range`（含可选 role）、扩展标记、失败或未执行原因，以及原 assistant/tool-call/result 的 Log seq；不重放 summary。完整记录超出任一确认预算时保留原工具对，不截断端点或只留下 seq。工具层故障（不含已确认的 `ACP_PARTIAL`）、取消、不确定提交、无成功、清理前重启或资格不满足时也保留原工具对。原调用与结果始终可从 Log 回读。PTC 仅在规范单调用、全部 region 成功且 root 最终成功时清理；partial、失败、取消或宿主覆盖一律保留完整 root 工具对。子调用的最终批次事实投射到 root 结果；宿主最终取消或策略覆盖了投射内容时，追加有界、带来源的 ACP 状态 notice，不额外启动模型步骤。

每个已确认提交的 region 在完整结果与短状态记录中均保留 `source_session_id`、`source_start_seq`、`source_end_seq`：这是选区在原会话 Log 中的首末 seq，不是压缩操作的 seq；取选区内全部节点的最小与最大 seq：先前压缩生成的 checkpoint 位置靠前但 seq 较新，所以首末节点的 seq 不一定就是范围两端。中间 Log 可能夹有生命周期或其他不在该选区的事件。失败、未执行或未确认提交的项不附这些字段；`readback` 仍表示压缩事务本身，`log` 表示本次调用／返回记录。

短状态记录使用最近已落档 request/header 匹配精确 `pressureRoutes` 或 `pressureDefault`，并读取独立提醒器的同一份“提醒已落档、尚未复位”状态，而不只按压缩前的用量判断。R 为回落线（`resetBelowTokens`），S 为提醒线（`nudgeAtTokens`）；反馈按扣除旧工具对、计入反馈正文后的预估用量选择：

| 压缩后用量 | 没有未复位提醒 | 已提醒、尚未复位 |
|---|---|---|
| T ≥ S | 压力仍高，建议继续降到 R 以下 | 继续压到 R 以下，恢复提醒资格 |
| R ≤ T < S | 已低于提醒线，无需因压力继续压缩 | 仍未达到回落目标，继续压到 R 以下 |
| T < R | 已低于回落线，无需因压力继续压缩 | 本轮降压目标已达成，无需因压力继续压缩 |

主动压缩不会凭空产生必须达到 R 的任务；只有真正落档的提醒才形成待完成降压目标，提醒候选被拒绝或取消不算。反馈包含自身的计量，避免追加文字后超线却误报达标。路由未启用时不附压力反馈；不另发 acp-pressure 提醒、不修改持续高压去重和复位状态。反馈连同完整记录受 confirmation 预算约束，放不下则保留原工具对。

## 配置与运行条件

面向 DSH `0.3.0-rc.1`（Node `^24.22.3 || >=26.13.1`）。可用官方依赖构建；运行时须由 Host 提供同基线的 Session Store、支持 `captureSession` 的 Query 及 SQLite 实现。缺少捕获能力时，插件加载失败。API 清单、required runtime context 与 plugin record 影响见 [rc.1 兼容说明](<docs/rc1-compatibility.md>)。ACP 替换唯一 `compaction` provider；使用时须禁用原 Basic provider。原生自动压缩、模型切换压力检查、pruner 和 overflow 处理仍继承上游 Basic，不重复实现。使用方须显式挂载 native 或 PTC 工具注册表。依赖 Query `captureSession` 和 tokenMeter，不需要 session-tools；普通历史工具可独立启用。

配置分为 `acp` 和 `basic`：前者控制提交与提醒预算，后者控制原生压力策略。ACP 默认值：

| 配置 | 默认值 | 用途 |
|---|---:|---|
| `maxRegions` | 16 | 每批区间上限，至少允许 2 |
| `summaryMaxTokens` / `summaryMaxBytes` | 8000 / 32000 | 全批摘要总预算 |
| `resultMaxBytes` | 16000 | 工具结果预算 |
| `confirmationMaxTokens` / `confirmationMaxBytes` | 1200 / 8000 | 完整状态记录含消息包装的上限；超出时保留原工具对 |
| `reminderMaxTokens` / `reminderMaxBytes` | 1200 / 6000 | 整条压力提醒及消息包装预算 |
| `taskSourceKinds` | `user`, `agent-message`, `goal`, `schedule` | 最新任务来源；notice 不作为任务，agent-message 只认 relay |
| `pressureDefault` | 未配置 | 未列出模型的默认提醒／复位比例，直接相对最大 `contextWindow` |
| `pressureRoutes` | `[]` | 精确 provider/model 的绝对 token 阈值，优先于默认比例 |

提醒使用英文，包含约数 T、原生自动压缩阈值 H、行动建议和最简保护边界地图。地图通过与压缩共用的 Query 采样及保护机制读取当前活 Surface；按位置列出 current_step、system_or_developer 和 latest_task_input/checkpoint，多原因按此优先级分类；无其他保护原因的指令不逐条列出。连续同类保护节点合组，B1/B2 等只是本张地图标签，附实际 role 与采样时唯一的短 literal；重复或 relay 包装优先选择正文，更长 prefix 或 middle/end；无唯一短文本时明确标注。

地图提供经过端点唯一性、保护和工具对校验的历史区段，按估算 token 数降序排列。token 数只计将被替换的历史，不含原位保留的指令；指令把区段切成多段时附 `largest_segment_tokens`，摘要须小于它。端点优先取消息正文，正文没有唯一短文本时取工具调用参数中的字符串，与提交时的匹配规则一致；可以原样复制端点，也可在硬边界之间细选。B 标签和保护线索不可作端点。pre-step 尚未落档的新输入／current entering Step 不在地图且不可选；工具跨度自动扩展后仍可能触保护，实际校验为准。

整条提醒及包装沿用 reminderMaxTokens/Bytes。预算不足时优先列任务承载组，再从最大区段开始列出可选历史，余量列其他组。省略时列出省略区段数及 token 数，或未列硬边界组数及节点数。核心行动文字及遗漏说明也放不下时，生成失败并报告实际计量与上限，不消耗提醒资格。`pressureDefault` 在加载时要求 `0 <= resetBelowRatio < nudgeAtRatio < 1`；S = floor(contextWindow × nudgeAtRatio)，R = floor(contextWindow × resetBelowRatio)。比例直接相对模型最大上下文，不相对 H 换算。`pressureRoutes` 每项仍指定 `provider`、`model`、绝对 `nudgeAtTokens`（S）和 `resetBelowTokens`（R），精确匹配优先。运行时要求 `R < S < H`；H 是原生自动压缩线。容量未知或阈值不成立时，按 provider/model 警告一次并跳过提醒；阈值警告列出 C、S、R、H。未配默认值时，仅精确 routes 启用提醒。独立提前提醒在每段持续高压只发送一次，实时计量低于 R 才复位；恢复时保留已落档提醒状态。提醒不额外发起模型请求，不改变原生兜底。

配置示例（ACP 插件行的完整 `config`，原 Basic 行另行禁用）：

```yaml
acp:
  pressureDefault:
    nudgeAtRatio: 0.70
    resetBelowRatio: 0.65
  pressureRoutes: []
basic:
  thresholdRatio: 0.85
  headroomTokens: 20000
```

H 还受输出预留和 Basic modelPolicies 影响；使用者需自行选择低于 H 的提醒比例，详见[压力提醒](<docs/adr/0002-pressure-notices.md>)。

## 开发文档

- [行为核对](<docs/review-guide.md>)：字面定位、生命周期及源码验证方法。
- [成品构建与发布](<docs/delivery.md>)：打包、隔离安装、正式解析与 Loader 验证。
- [原文字面锚点设计](<docs/adr/0003-text-anchored-compaction.md>)：定位语义与取舍。
- [提交生命周期](<docs/adr/0001-active-compaction-submission.md>)与[压力提醒](<docs/adr/0002-pressure-notices.md>)：保护、事务、清理、计量和去重规则。
- [Query 同步只读采样](<../deepseek-harness/docs/subsystems/session-query.zh.md#synchronous-session-sampling>)。

跨仓库链接按并列工作区布局解析。

# 用量看板、能力分析与采集

先用“用量看板”查看用量走势，再用“用量分析”查找占用较多的工具、技能和内容。两处都支持按智能体筛选；用量分析还可限定会话和日期。

| 想了解什么 | 查看哪里 | 如何理解 |
| --- | --- | --- |
| 每日 Token、每会话平均 Token 和会话数量 | 用量看板 | 按 UTC 自然日统计；平均值只计算有上报用量的会话，缺失值不补零。 |
| 已知模型输入、输出和总量 | 用量分析中的模型用量 | 使用执行器上报的计数，同时查看完整性提示与未定位用量。 |
| 哪些能力占用较多 | 用量分析中的能力排名 | 比较 MCP 工具、内置工具、CLI、技能、插件、提示词和对话内容的估算。 |

能力排名提供两种口径：

- **模型输入上下文**（默认）：累计每次模型请求中的工具定义、参数和首次／重复结果。上下文复用会重复计入，用于发现随多轮对话累积的输入占用。
- **观测内容**：统计运行中可见的参数、返回文本和对话内容，不重复累计历史内容。它不需要配置 HTTP 模型转发或额外遥测。

默认根据 Codex／Claude Code 原生日志重建模型输入上下文，兼容已有 OAuth／API-key 登录。可选的 HTTP 请求采集使用直接请求证据，与日志重建去重。Runtime 使用匹配模型的词表估算文本 Token；MCP 包装器及未知模型使用通用文本兜底，计量方式会在详情中标明。

**模型上报用量与内容估算分别展示。** 内容估算用于分析占用，不能加到模型总量上；技能、插件等重叠视角也不能相加。未观察到的用量保留为未知。

## 用量看板

打开侧栏 **用量看板**（`/dashboard`），选择全部或单个 Agent，以及包含今天的最近 7／30／90／365 天。图表可切换为明细，会话明细可跳转到对应会话；图表也支持方向键查看数据点。

| 图表 | 统计口径 |
| --- | --- |
| 每日 Token | 按 UTC 自然日汇总已核对的输入、输出和总量；无法定位日期的用量单独提示，不摊入日期。 |
| 每日每会话平均 Token | 当日已知总 Token ÷ 当日上报过总量的去重 Session 数。同一会话的多次 Run 只计一个会话，已知零参与计算，未上报不补零。 |
| 每日会话数量 | 新建按 Session 创建日期统计；活跃按当天实际开始过 Run 的 Session 去重，排队中的 Run 不计入。整个筛选期的活跃会话总数另行去重。 |
| 每次会话 Token 总量 | 按 Session 创建日期筛选，默认展示最新 50 个会话，并在每页内按创建时间和 ID 排列；可翻页查看更早会话。数值是会话完整历史累计，可能包含筛选日期之外的用量。 |

每日 Token 与单会话历史总量的统计范围不同，不能直接比较两张图的合计。今天尚未结束；尚未上报、来源冲突与无法定位日期的情况保留各自提示。

## 启用与关闭

用量分析默认关闭（新安装和升级后均如此），需在 **系统设置 → 用量分析** 或通过 `GET/PUT /api/system-settings/usage-analysis`（`{"enabled":true}`）开启；`/usage` 页面在关闭时只显示已关闭状态，不发起分析查询。关闭仅影响之后启动的 Run，下表所有采集来源都不再记录，后台回补和排名暂停；`POST /api/usage/sources` 与 `POST /api/usage/sources/:id/collect` 返回 409 `usage_analysis_disabled`。Provider 上报的 token、用量看板、会话 Token 汇总、已有分析数据和保留期清理不受影响。重新开启后，关闭期间启动的 Run 不会从保留事件补算；仍保留的原生日志会从上次 checkpoint 继续采集。

## 采集范围

| 来源 | 自动采集 | 能说明什么 |
| --- | --- | --- |
| Runtime 事件 | 是，历史保留事件后台回补 | Run 用量证据、用户提示词、配置指令、模型回复／已观测思考及工具参数／结果估算；语义未经确认的模型计数不进入可累加总量 |
| Codex 本地记录 | 启动恢复、Run 收尾、维护前及关闭后 | Provider Session 累计范围、验证后的用量增量，以及消息／工具历史的累计输入重建；不虚构原生请求 ID |
| Claude Code 本地记录 | 启动恢复、Run 收尾、维护前及关闭后 | assistant usage、稳定消息身份和累计输入重建；不启用 Claude Code 原生遥测 |
| MCP 观察器 | 服务管理的 MCP 包装进程 | Server／Tool 身份、执行次数、参数／结果文本估算、结果字节数、状态、耗时；不代表最终模型输入 |
| Runtime Skill／CLI 证据 | 是，取决于事件字段 | Skill 目录可见、正文读取、参考文件读取、脚本执行；识别结构化参数和可确定的单条 Shell 命令 |
| 模型 HTTP 请求采集 | 配置上游后，对支持的托管 Runtime 自动接入 | 真实发送的模型输入、SSE／JSON 上报用量、具体工具定义和结果的输入贡献 |
| 上下文快照 | 显式登记后手动采集 | 已归一化模型请求／响应中的定义、参数、工具结果及重复输入 |

会话日志中的消息、工具参数和结果只分词一次，再按请求边界累计历史内容；请求自身输出不计入它自己的输入。Codex 重复 usage 通知、Claude 同一 message.id 的修订不重复累计。压缩标记会替换旧上下文，避免继续计算已移出的结果。MCP 定义优先使用原生日志中动态加载的工具定义；没有动态工具搜索时使用 Run 冻结的允许工具配置。支持新版 Codex 分开的 namespace/name，不把定义出现当作工具执行。日志缺少历史正文或能力配置时，已有内容仍可估算，缺口体现在 partial 标记和输入差额中。没有保留正文或只有不支持的媒体时明确显示内容缺口，不能按字节数伪造原文。组合 Shell 命令不会拆成若干 CLI；结构化 MCP 镜像不会再计入 CLI。字面单命令支持常见 env／rtk／shell 包装；明确的 cat／head／tail／sed 读取和解释器脚本路径可关联已投影 Skill。仅投影的 Skill 不是已使用；插件仅在投影或快照提供明确归属时可分析。不认识的日志、工具身份和 Provider 内部调用保留未知，未知不是零。

升级后自动分批回补已有 Run 的保留工具事件，使用原始事件时间。页面显示 `contentBackfill` 进度并自动刷新；一条损坏记录不会阻止其他记录处理，最终仍显示缺口。已删除正文或没有保留的历史 Skill 投影无法重建。回补按 Run 保存游标，重启续做；历史 MCP 在身份和时间唯一匹配时补到原调用，不重复加调用数。新用量表只保存计数、估算版本及关联，不复制现有事件正文。

旧 Session 和 Run 计数会幂等保留为未验证证据，不与新来源重复累加。Agent 详情与 Session 详情直接查询新账本；会话列表使用 `/api/usage/session-summaries?ids=1,2` 批量读取当前页的全时段汇总。`/api/agents/:id/usage` 与 Session 响应中的旧累计字段已停用。单次 Run 的 `usage` 仍表示该次运行的执行器观测，不作为跨运行累计值。

Codex ACP 的 `codex-acp-prompt-v1` 快照以 Run 开始时间归属日期，按本轮终态上报的未缓存输入、缓存读取和缓存写入还原输入总量。输入加输出必须等于本轮总量。账本沿用同一 epoch 的来源对账规则，避免与原生日志重复累计。缺少有效终态统计时保留已有观测，不从线程累计值、上下文占用或工具次数推算。

## 默认会话重建

默认来源链为：原生 usage 提供总账，原生消息记录提供可见上下文，运行时能力快照提供 MCP 定义及 Skill／插件关联。HTTP 请求采集是可选增强；代理认证、Provider 路由和模型选择不因默认分析改变。

原生插件通过执行器扩展启用后，其实际投影的 Skills 与托管 Skills 一起按 Run 登记，保留插件身份及缓存路径别名，Session 复用时不丢失归属。Claude 的 `Skill` 结果可能只有启动提示，实际指令另以带 `sourceToolUseID` 的消息注入；这部分正文归入 Skill／插件，随后续模型请求重复累计，不进入用户提示词。只保存计数和身份，不保存技能正文；旧 Run 缺失的投影不会用当前插件配置补造。

`/api/usage/summary` 的 `contextAnalysis` 返回已分析边界数量、重建边界数量、这些请求的上报输入、去重归因估算及两者差额。差额仅在每个已分析边界都有上报输入时提供；它包含隐藏系统内容、图片、协议包装、截断差异和分词误差，可能为负数。它与全量 Provider 输入／输出总账不是相同范围，不能以它倒推账单。Skill／插件是重叠标签，比较时同一内容位置只计一次。

重建状态不保存消息正文；每条新消息计量后合并为能力／类型／词表／首次状态分组，每个边界保存分组快照，而不是复制完整历史。来源游标与投影同事务提交，升级到 transcript/2 时按文件重新分析一次，之后断点续做；文件中没有的新信息不会凭空补齐。新 Run 的 MCP 定义配置可用于重算；同一 Session 配置未改变时复用已有快照。旧 Run 缺少的定义不使用当前配置冒充历史。

单次来源采集仍限时 30 秒。完成请求上下文后立即提交计数与续采位置；同一行随后产生的上报计数也在读取下一行前提交。后续解析或分词超时只中止未完成工作，已提交数据可立即查询。后台来源队列完成一轮后冷却 30 秒，再在后续恢复批次安排可重试来源，不依赖历史事件或统计投影全部回填完成；已清理会话的缺口不自动重试。

这些数值用于优化能力占用。日志没有完整呈现服务端实际上下文，因此重建统一标注为“会话重建估算”，不是精确账单；不按总输入比例给工具强行分摊差额。

## 如何读报表

能力排名支持 `dimension=all`（默认）以及单一能力类型；“全部能力”保留类型及 MCP Server 身份，不把同名工具合并。提示词和对话作为五个独立能力维度，使用同一套筛选、排名及证据详情：

| 能力维度 | 来源与口径 |
| --- | --- |
| `user_prompt` 用户提示词 | Run 用户输入；模型输入证据中的 user 消息，可能包含历史重放 |
| `configured_instructions` 配置的指令 | Session 指令快照；观测内容每 Run 计一次，累计视图每次进入上下文计一次 |
| `system_prompt` 模型请求中的系统提示词 | 请求或原生日志可见的 system/developer 内容；不可见的 Provider 隐藏指令保留在输入差额中 |
| `assistant_output` 模型回复 | 已持久化 output 文本片段；模型输入证据中的 assistant 历史 |
| `assistant_thought` 已观测思考内容 | 已持久化 thought 文本片段，不代表不可见的完整思考过程 |

内容维度使用 `contentObservations`，不虚构工具 `calls`；运行中观测的文本与实际模型输入分别显示，不能相加当作计费用量。`/api/usage/content-evidence` 按能力及 Agent／Session／Runtime／日期筛选和游标分页，`/api/usage/content-evidence/:id` 返回估算来源与关联身份，不返回正文。既有未分类快照不会凭空获得新的角色信息。

来源列表使用 `page`／`pageSize`（默认 20，最大 100）；排名和日期趋势使用 `limit`／`offset`；调用、内容观测与模型输入证据列表使用游标；详情暴露使用 `limit`／`offset` 和 `exposureTotal`。`capturePage`／`failurePage` 控制每页 20 条的采集健康／失败记录，完整数量及状态计数独立返回；`stageOffset` 控制阶段证据页。分页不会把当前页小计当成整体用量。

汇总、排名、趋势和来源各自加载展示；汇总慢或失败时，其他已加载区域仍可使用。排名先只计算所选排序指标并分页，再获取当页能力的完整指标。相同主体、日期和分桶的汇总与趋势共享一次账本读取。查询结果缓存最多 32 项，序列化大小合计最多 4 MiB，单项超过 512 KiB 不缓存；只保留无正文的统计投影，不保留原始会话或整份账本。相关计数变化后按下文的快照期限与 `fresh=1` 规则刷新。

能力排名按固定 UTC 自然日和 Session 维护唯一一份增量汇总，包含输入计数、去重 coverage 及对话内容计数。已完成的日期直接读取可索引的汇总列；排序先读取所需指标并分页，再读取当页能力的完整指标与估算来源。迟到数据、修订或删除仅使受影响分区失效，后台重建期间实时读取这些分区，避免使用旧聚合。跨天调用去重及 P50/P95 继续按原始调用计算，不相加每日去重数或百分位数。管理查询的 `from` 向 UTC 日初取整，非日界线的 `to` 向下一日开始取整，已对齐的 `to` 保持排他上界；响应返回实际范围。管理页面不再提供时区筛选，API 不再接受或返回 `timezone`。

`GET /api/usage/status` 使用相同的管理鉴权及主体、日期、Runtime 筛选，返回 `revision`、`sourceCounts`、失败／采集计数和 `contentBackfill`，不执行模型总量或排名查询。`revision` 是不透明的统计变更标记，不能解释为新增 Token 数；普通运行 events 和采集 checkpoint 不改变它。另返回不受筛选影响的 `recovery`、`eventRetention`、`detailRetention`：`accountingProjectionPending`、`rankingInputProjectionPending`、`dailyRankingProjectionPending` 表示对应统计投影的回填尚未完成；`eventPayloadCompactionPending`、`exposureIdentityCompactionPending`、`rankingInputMetadataCompactionPending` 表示旧副本清理尚未到达升级时的主键上界。`compactedEventPayloads`、`compactedExposureIdentities`、`compactedRankingInputMetadata`、`reclaimedEstimateProfiles`、`compactedRevokedSources` 是本进程已处理数，重启后清零，不表示数据库剩余总量。请求输入展示 JSON 的清理保留原始曝光与计数，查询按曝光主键恢复展示元数据。原事件清理的 `checkedRuns`、`retiredEvents`、跳过原因与耗时仍按进程记录。后台恢复时页面轮询轻量状态，采集完成后刷新统计，隐藏页面暂停轮询。

- `usage` 是当前筛选范围内可计量的已知部分；同时看 `completeness`、缺失请求数与来源状态。它不证明未观察到的调用为零。
- `sourceCounts` 包含保留的历史来源状态，`sourceRecoveryCounts` 只统计仍有 active 映射的来源。`collectionFailureTotal` 包含清理后的缺口，`retryableCollectionFailureTotal` 只统计未清理会话的失败；这些数量覆盖全部分页。失败条目的 `retryable` 标识能否自动补采，页面不会将已清理的缺口显示为等待重试，也不会仅因这些缺口继续轮询。
- 缓存读取／写入属于输入子集，不重复相加。Codex 连续累计记录的可信差额可形成时间区间；当 last_token_usage 与累计增量一致时，首请求和跨日请求可按该报告的完成时间归位；其他初始基线、跨日区间或倒退计数不强行分摊。日期筛选要求完整区间落入范围，按 UTC 日／周／月分桶时也不能跨桶。未定位部分单列，不使用导入日期。
- `calls` 只计实际执行，按工具开始时间筛选；若只保留完成事件，使用其结束时间筛选，开始时间和耗时仍未知。`observedArgumentTokens`、`observedResultTokens`、`observedTotalTokens` 为观测到的输入、返回及合计文本估算，默认按合计排序；内容维度分别归入输入或返回，工具维度分别对应参数或结果。`observedArgumentCalls`／`observedResultCalls` 只表示有数值的工具调用数，不保证全部模态都已计量。`payloadEstimates` 保留估算来源，详情中的 `partial` 标明媒体缺口或历史采样。`contextOnlyCalls` 按关联模型请求时间筛选，不加入实际调用数；Skill／插件标签、仅定义等暴露通过模型请求输入证据查看，不为其虚构调用记录。
- 首次／重复根据 Session 和 Provider epoch 的完整已知历史分类；选择另一日期不会把重复输入重新算作首次。采集前历史不完整时，首次状态保留未知。
- 不同 Server 的同名 Tool 分开。模型输入证据与包装进程的执行 ID 无法关联时分别展示，不能只凭内容或时间认定为同一次调用。
- 分词结果是按配置模型词表进行的文本估算，图片等不支持的内容和不完整上下文保留缺口。查看调用详情可以检查出现位置与计数；新账本不保留正文。

首次／重复结果排名的排序值与展示值一致：有上下文输入但没有该类结果时为已知零；存在该类结果但全部计数未知时仍为未知。明细、请求投影、日汇总和归档混合查询使用相同规则，未知值排在已知值之后，相同值按能力 ID 和完整身份稳定排序。统计数值与首次／重复／未知历史的分类不变。

## 配置多模型词表

`USAGE_TOKENIZERS` 默认为 `[]`。服务首次需要计数时，按内置的精确模型映射获取官方词表，并缓存到 `DATA_DIR/tokenizers`；启动和查询已有排名不会预下载。当前自动映射支持 `deepseek-flash`、`deepseek-v4.1-flash`、`deepseek-ai/DeepSeek-V4.1-Flash` 和 `Qwen/Qwen2.5-0.5B`。DeepSeek 映射使用 [V4.1 Flash 固定版本](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash/tree/dba1be0a40aa45a94ad051997016db3960a90277)。不猜测未列出的模型别名。手动配置优先；未匹配模型或缺少模型名时使用 `unicode-weighted-v1` 兜底。响应返回模型名时优先使用该名称；否则使用快照记录或请求中的模型名。`models` 必须列出实际会出现的完整名称，不使用通配符。

需要离线部署、覆盖自动映射或添加其他模型时，把可信来源的 `tokenizer.json` 和 `tokenizer_config.json` 放在服务可读目录，固定下载版本并验证 SHA-256。例如下面的 Qwen 配置对应公开仓库 `Qwen/Qwen2.5-0.5B` 的 revision `060db6499f32faf8b98477b0a26969ef7d8b9987`：

```dotenv
USAGE_TOKENIZERS='[{"id":"qwen25-05b","models":["Qwen/Qwen2.5-0.5B"],"tokenizerPath":"/srv/remote-agent/tokenizers/qwen25-05b/tokenizer.json","configPath":"/srv/remote-agent/tokenizers/qwen25-05b/tokenizer_config.json","tokenizerSha256":"c0382117ea329cdf097041132f6d735924b697924d6f6fc3945713e96ce87539","configSha256":"c91efca15ceff6e9ee9424db58a6f59cd41294e550a86cbd07e3c1fb500b34f9"}]'
```

词表来源：[tokenizer.json](https://huggingface.co/Qwen/Qwen2.5-0.5B/resolve/060db6499f32faf8b98477b0a26969ef7d8b9987/tokenizer.json)、[tokenizer_config.json](https://huggingface.co/Qwen/Qwen2.5-0.5B/resolve/060db6499f32faf8b98477b0a26969ef7d8b9987/tokenizer_config.json)。手动配置中的路径由操作者创建；自动获取也只下载 JSON 词表与配置，不加载模型权重或执行远程代码。更换模型时需要使用其自身词表、配置和哈希，不能只改 `models`。

可以为 profile 设置 `modelProvider`，用于区分不同上游的同名模型。HTTP 采集的上游配置也设置同值；手动快照在对应 `requests[]` 记录上提供同名字段。来源没有该身份时不会命中限定 Provider 的 profile。不限定 Provider 的 profile 是操作者对这些完整模型名的显式通用绑定；更具体的 Provider 绑定优先。

手动配置在下一次启动加载，最多 16 个 profile、每个 100 个模型名；单词表最多 16 MiB，配置文件最多 1 MiB，总文件量最多 64 MiB。只接受本地普通文件和正确哈希，缺失、损坏或重复匹配使启动失败。自动词表固定仓库 commit 和 SHA-256，校验通过后原子落盘；同一词表合并并发下载，磁盘缓存校验后可离线复用。每个自动资产最多 32 MiB，每次请求超时 15 秒；官方源失败后重试 [HF-Mirror 国内镜像](https://hf-mirror.com/)，两个来源均失败时等待 60 秒后再次尝试。镜像也必须匹配固定官方 SHA-256，不发送认证信息。有已知词表时，下载在后台进行，当前计数返回 `tokens=null`、`reason=tokenizer_pending`，显示“等待词表计量”；不会保存字符兜底值。未知模型仍使用全文兜底。这些是词表资产和网络边界，不是待估算正文大小限制。

估算只数可见文本，不为每块添加 BOS/EOS 等模板标记；正文中的特殊标记按普通文本处理，因此即便词表匹配，也不是完整请求或账单的精确重建。BPE 正文缓存关闭，有限的计数缓存只保存哈希和数字。

排名与明细保留模型、Provider、引擎版本、profile ID、词表内容指纹及缺口原因。旧数据保留为 `legacy_reference`，不会因更换配置重新标为新模型计数。多个模型、词表版本及兜底估算分别展示，也汇成近似 token 小计供排名，并标明“混合估算”。可以按 token、输入字节或实际调用次数排序。估算完整表示各项都有数值，不表示等同于准确账单。

兜底按 Unicode 码点扫描：ASCII 字母、数字和空白权重为 0.25，ASCII 符号为 0.5，其他 BMP 码点为 1，补充平面码点为 2；总和向上取整，空文本为 0。它按字符类型粗估，中英文、代码符号和 Emoji 不统一除以四。持久化 `method=text_heuristic`、`heuristicVersion=unicode-weighted-v1` 及触发原因。已采集的可见文本全部参与计数，不采样、不截断，也不因超过 256 KiB 或每上下文累计 1 MiB 改用兜底或记为未知。超过 64K UTF-16 单元的文本以及自动词表加载在 Worker 中处理，该阈值只改变调度方式。每个计数引擎同时处理一个 Worker 任务，空闲 60 秒释放 Worker 和词表；计数结果缓存只保留 256 个哈希及数字。已有词表但分词失败时保留失败原因和未知计数，不冒用字符兜底。不会把图片 base64、缺失正文当普通文本估算；原有采集传输与块数边界仍独立生效。

Claude 等未配置兼容本地词表的模型继续显示已报告 usage，工具级 token 使用兜底估算并说明原因。官方远程 token-count API 尚未接入；当前不会把正文再次发往外部计数服务。不能使用旧 Claude 或其他模型词表冒充当前模型的准确计数。

## Usage 明细保留

`USAGE_DETAIL_RETENTION_DAYS` 默认为 `7`，`0` 暂停。仅处理已完成存储清理的 Session；全部 Run 结束时间和最新上下文／对话明细时间都须达到截止时间，且 Session 空闲、无维护和活动 Run、无 active 来源映射。计量回填有缺失、错误、待办或落后，以及对话空计数、请求总量／每日汇总未就绪时，保留明细等待下次检查。因此 7 天是最短保留期，未清理存储的长会话会继续保留明细；现有 Session 保留期不变。

处理先原子冻结 Session 的 UTC 日汇总，再分批移除 `agent_usage_exposures`、`agent_usage_context_inputs`、`agent_usage_conversation_content`。每批最多 250 行，失败回滚该批，重启从剩余行继续；整轮结束后间隔 5 分钟复查。保留 Provider 账本、请求总量、调用与 payload 计数、词表来源、上下文调用关联及每日排名。原来的首次／重复、coverage、跨日调用去重、P50/P95、未知与零值口径保持不变；新会话尚未回填时，也会同时查询冻结历史与当前明细。

证据 API 沿用管理鉴权：列表返回仍可用的行，并以 `detailsExpired` 表明当前主体、日期、Runtime 和能力范围包含已过期证据；分页只覆盖可用明细。旧 context/content 详情链接返回 `410 usage_details_expired`，无法识别的链接返回 404。调用详情继续返回调用计数，附 `detailsExpired: true` 和空暴露列表，界面解释为过期，不解释为从未存在。归档后不再登记或提交该 Session 的回放、词表重算或迟到计量。保留的日汇总不能支持日内精确切分；管理统计继续使用 UTC 自然日，内部非日对齐查询涉及归档历史时明确返回过期错误。

`GET /api/usage/status` 另提供全局进程内 `detailRetention`（`enabled`、`retentionDays`、`checkedSessions`、`retiredSessions`、`retiredRows`、`lastAction`、耗时、错误时间与 `skippedByReason`）和筛选范围内 `detailsExpired`。进程计数重启清零；持久化归档进度不会丢失。暂停不会恢复已删明细或解冻统计；需要明细时应在归档前调整配置并备份。此策略不删除 Session/Run/Task/Conversation 元数据或最终回复，不自动 VACUUM。

## 历史兜底估算与重算

原始事件默认至少保留至 Run 结束后 7 天，由 `USAGE_EVENT_RETENTION_DAYS` 配置，`0` 关闭。后台每步按主键只检查一个 Run，连续批次直接复查同一 Run；扫到末尾后休息 5 分钟，再检查到期或恢复空闲的 Run。后台只在 Session 空闲、没有排队／执行中的 Run 或维护操作，且该 Run 内容计量与词表补算完成后删除到期的 `message`／`tool` 正文。等待词表、计量失败、空计数、回填缺失或游标落后时保留原文与进度，分别在跳过原因中显示 `backfill_incomplete` 或 `counting_incomplete`。已知零和明确不支持计数的媒体不阻止清理，未知计数不补零。回填游标用于检查清理资格，删除范围仍由原始事件和清理游标决定；清理独立调度，不等待其他 Run 或统计汇总回填。每批最多 100 条、4 MiB，单条大事件可独占一批。用户输入、最终回复、状态／错误事件、Provider 用量、能力排名和会话关联继续保留；这与 Workspace／Provider Home 的存储清理独立。

清理及 Run 的过期游标在同一事务提交，重启续做，事件序号不会复用。管理事件列表与 SSE 请求的 `afterSeq` 落在已清理范围时返回 `410 run_events_expired`；Run 响应提供 `eventsPrunedAt`／`eventsPrunedThroughSeq`，页面展示过期提示和最终回复。原始正文清理后，不再安排该 Run 的内容补算或词表历史重算。旧版本已清理的原文不会自动恢复，相关缺口仍保留，迟到的计量结果不再提交；已有计数、来源标记和未知值保留，不补零；不影响新 Run 使用新词表。新对话计量直接引用共享估算元数据，旧记录随清理批次尽力去重，去重失败不阻止原文清理，不启动全库重写。统计和原始事件仍在同一个 SQLite 文件，释放页面用于后续复用，不自动 VACUUM，也不承诺文件立即缩小。

文件数据库的汇总／趋势和能力排名分别使用只读查询 Worker；另一个按需 Worker 进行 epoch 对账和每日排名回填。每个 Worker 一次一个任务、最多排队 16 个、页缓存 8 MiB，空闲 60 秒释放。Worker 请求从入队起最多等待 30 秒：队列过期移除任务，执行过期返回 `503 usage_query_timeout` 并请求终止 Worker；队列满返回 `503 usage_query_busy`。原生 SQLite 调用可能延迟线程退出及读快照释放，确认退出前不启动替代线程，后续排队任务仍遵守自己的期限。关闭服务也会等待已请求终止的线程退出。汇总、趋势和请求输入对照共享一次一致快照。正在执行的相同查询跨普通数据修订继续合并，完成结果保留真实 `asOf` 和 `revision`；相关数据变化后最多复用 30 秒，`stale=true` 表示期间已有变更。`fresh=1` 跳过已完成缓存，但仍共享相同在途请求；页面“刷新统计”和采集完成后的刷新使用该选项。Session 删除立即使旧快照失效。Worker 隔离主线程阻塞，不意味着首次回填前的大范围查询已达到秒级。

词表按需获取，无需重启才能从等待状态恢复。Runtime 的等待记录使用原 Run、事件身份持久化重试进度；获取成功后自动补算，替换原记录的计数和计量来源，不新增调用、不改变 Provider 上报用量。运行中的 Run 可以提交后台补算，模型执行不等待下载。重试有 60 秒间隔，不反复扫描失败任务；页面超过一分钟后改为每 30 秒检查轻量状态，数据变化后再刷新统计，等待不再显示成加载失败。

启动时只为新获得词表的模型重新安排未归档 Session 的已有 Runtime 回补任务，按 Run 保存已处理模型与游标。原始 Run 输入、Session 指令快照和保留的 message/tool 事件可以重算；历史 MCP 镜像仅在与包装器调用唯一匹配时升级原计数。完成事件没有正文时，使用最后一次进度事件的计量元数据；已成功的词表计数不被等待状态覆盖，原文不会复制到用量表。重算按事件和字节分批，先在事务外计量，再把一批计数与进度游标放在同一个短事务中提交，避免逐事件提交的写放大。重启沿用已提交游标，不重新扫描已完成批次，也不重复增加使用次数。

每批最多遍历 100 条事件，正文预算 4 MiB；单条最多 16 MiB 的既有采集边界保持不变。每处理一条后检查 25 毫秒软时间预算；后台调度在批次之间休息本轮耗时的 3 倍，最少 50 毫秒、最多 1 秒。回填发现没有待办时至少间隔 5 秒复查，整个恢复队列空闲时每 30 秒检查；原始事件清理由独立清理调度推进，后续新补算任务可能延后至下一轮被发现。单条大记录、文件采集和 SQLite 提交仍可能超过预算，这不是 CPU 硬配额。停止后台恢复会取消未完成计量，未提交批次下次从原游标继续。Worker 重建时先校验并加载已有磁盘词表，可立即计量，不会因空闲回收再次进入等待下载状态。

这些自动重算仅覆盖 Runtime 保留内容。原生日志保留时可按用量边界重建可见历史的重复输入；缺失的隐藏系统提示词、媒体或已删除正文仍不能恢复。HTTP 采集账本只保存无正文证据。历史导入快照可在保留原文时提交新 revision 重新计量。已清理的工具/消息正文不能重建，旧估算保持其原来源标记，不能直接改标为官方词表计数。

新的 HTTP 采集会先保存 Provider 上报用量，随后在内存里等待词表并完成上下文计数。等待仍受既有的 64 个观察任务及传输体积边界约束；关闭、撤销或删除会取消等待并释放正文，未完成的上下文保留明确缺口。进程崩溃后不能恢复这部分未持久化正文。文件采集可以从未提交的 checkpoint 重试。需要长期保存原文才能保证所有历史上下文可重算，当前不新增这种持久化。

HTTP 传输结束后的计量限时 30 秒，包含同 Session 内排队；超时记录 `capture_processing_timeout`，保留已提交用量并拒收迟到估算。撤销通道只等待自身 Session 的任务，其他 Session 的计量不会阻塞清理。清理前的采集准备（包括来源发现）同样限时 30 秒；超时取消后续登记并继续清理。维护开始时撤销旧后台采集的写入权限，旧发现任务不能覆盖此次清理留下的失败记录。

Worker 隔离主线程计算，但不消除 CPU、内存和磁盘开销。分词任务顺序执行，Run 超时、取消或采集撤销会终止对应的 Worker 计算或移除排队任务；Run 保留的正文交给后台补算，业务终态仍由原有 Runtime 合同决定。闲置词表在 60 秒后释放。大规模重算应先观察进程 RSS、CPU、数据库/WAL 增长和 API 延迟。页面支持 Agent／Session／日期筛选查看进度；当前没有手动选择重算范围或暂停任务的管理入口。

## 启用自动请求采集

自动采集通过服务拥有的 loopback HTTP 转发入口观察真实模型请求，无需自行生成上下文快照，也不依赖 Claude 原生遥测。默认关闭；由运维显式指定允许使用的上游与 API key 环境变量名。例如：

```dotenv
USAGE_CAPTURE_UPSTREAMS='{"codex":{"baseUrl":"https://api.openai.com/v1","protocol":"responses","apiKeyEnv":"USAGE_OPENAI_API_KEY"},"claude_code":{"baseUrl":"https://api.anthropic.com","protocol":"anthropic_messages","apiKeyEnv":"USAGE_ANTHROPIC_API_KEY"}}'
```

相应 `USAGE_OPENAI_API_KEY`／`USAGE_ANTHROPIC_API_KEY` 由服务的 Secret 管理方式注入，不放入上述 JSON、仓库或导入快照。上游地址必须使用 HTTPS，本机测试可用 loopback HTTP；拒绝 URL 内嵌凭据、query 和 fragment。配置在服务下次启动生效，不会修改全局 Provider 配置。

此模式显式选择 API-key 路由。托管 Provider 只收到临时本地凭据和入口，转发层移除传入认证信息后注入所配置的上游 key。Codex 使用 Responses HTTP/SSE，关闭该托管入口的 WebSocket；Claude 使用 Messages HTTP/SSE。现成 OAuth、Bedrock、Vertex 以及绕过此入口的内部模型调用不属于该采集合同，不能因为启用了配置就声称全部覆盖。Chat Completions 的通用协议适配器也用于兼容端点。

当前自动 Runtime 接入仅支持 `codex` 和 `claude_code`；配置 `hermes` 或 `deepseek_harness` 会明确报错。通用 Chat Completions 协议支持不等于已经接通 Hermes 的实际启动配置。未启用自动采集的 Runtime 继续使用已有日志与执行事件来源。DeepSeek Harness 当前 ACP 仅报告上下文占用，没有累计输入 / 输出 token，也尚无原生日志适配器；缺失的用量保持未知。

运行后查看用量页的采集状态，再检查具体 MCP Tool 排名。只有实际收到请求才有采集证据；“等待请求”、中断、解析失败或超限不会显示成已完整采集。请求正文只在内存中短暂处理，数据库保存用量、哈希、字节数、身份和估算结果，不保存请求／响应或工具正文。

管理汇总中的 `captureHealth` 按会话／epoch 返回运行时、状态、已观察请求数、不完整次数和稳定错误码。状态为 `waiting`、`pending`、`observed`、`incomplete`；`observed` 表示收到了请求，不保证所有远端历史或内部调用都已覆盖。服务重启会把未收尾的采集标为中断。

HTTP 观察副本的请求／响应各限 2 MiB，解压后各限 4 MiB，单 SSE 事件限 1 MiB，同时观察处理最多 64 个请求。超限后仍继续转发，并记录采集缺口。支持 gzip、deflate、brotli；zstd 取决于所运行 Node 22 小版本是否提供对应解码能力，不支持时明确保留缺口。每 Session／epoch 最多保留 2,048 个无正文工具调用身份，用于关联后续结果。

自动归因使用托管 MCP 身份与逐调用证据：同名但不同 Server 的工具分开；只有某次读取明确命中已投影 Skill 路径时，才给该次参数／结果增加 Skill 与已知插件归属。不会把所有 Read、整个后续推理或所有工具定义归给该 Skill。未知身份继续显示 unknown。

已识别的内置工具和 CLI 复用 Runtime 能力身份，因此调用次数与模型输入估算可在同一能力排名中查看。显式 executable／program／argv 和字面单条命令可细分 CLI；Shell 定义及组合命令归到 Shell，不给每个内部程序分摊定义。Provider 未知工具名仍为 unknown，MCP 的显式映射优先。无正文调用缓存保留首次确认的 Skill／插件标签（包括空标签），历史调用在后续 Run 重放时不会按新配置改写归属。

完整 HTTP 交换且请求显式包含上下文时，输入证据标记为 full；传输捕获完整也不代表服务端隐式历史完整。`previous_response_id`、远端 conversation、未知模态、加密内容及采集中断保留 partial／opaque；模型账单用量仍独立使用响应上报字段。原生日志和请求采集按共同身份对账，不能直接相加。

同一 epoch／计量项的日期视图只选一套来源依据：自动采集的真实模型请求优先于原生日志推导的时间区间，不把两者相加。不限日期时，原生累计父范围仍可补足总量；如果只采到部分请求，余量保留为未定位用量，并提示覆盖缺口。例如累计 190、只捕获 70 时，日期已定位部分为 70，余下 120 不会按时间猜分。如果新的已核验请求明细超过尚未更新的累计父范围，就以明细作为该指标的已知总量，并标记范围冲突。

## 登记一个上下文快照

上下文快照（Context Snapshot）是本项目定义的 `context-snapshot-v1` 文件格式，来源标识为 `context_snapshot`。它是自动采集之外的手动导入入口，不等同于某个第三方工具的原生导出。手动导入时由生产方按下述合同生成快照。

1. 在服务的 `.env` 中显式授权只供导入的目录；默认没有任何外部导入根目录。由运维创建目录并让服务用户只访问需要的文件。配置在下次服务启动生效。

   ```dotenv
   USAGE_IMPORT_ROOTS='{"manual":"/srv/remote-agent/usage-imports"}'
   ```

2. 把快照放在该目录，例如 `capture.json`。初次体验可以使用仓库内的[合成示例](examples/context-snapshot.json)，请将它绑定到专门的测试 Session，避免污染真实统计。示例已报告用量是 440；未为示例中的模型配置词表时，工具 token 使用兜底估算，输入与调用证据仍可查询。

3. 使用管理 Token 获取目标 Session 当前 epoch，再登记明确映射。下面需要 curl 和 jq；`API_TOKEN` 由操作者的 Secret 管理方式注入，示例通过 stdin 传给 curl，不放进命令参数。

   ```sh
   USAGE_BASE_URL=http://127.0.0.1:3000
   USAGE_SESSION_ID=1
   usage_api() {
     curl --silent --show-error --fail-with-body --config - "$@" <<EOF
   header = "Authorization: Bearer ${API_TOKEN:?API_TOKEN is required}"
   EOF
   }
   USAGE_EPOCH=$(usage_api "$USAGE_BASE_URL/api/usage/summary?sessionId=$USAGE_SESSION_ID" | jq -er '.providerEpochId')
   jq -n --arg session "$USAGE_SESSION_ID" --arg epoch "$USAGE_EPOCH" '{
     sourceKey: "manual-capture", kind: "context_snapshot",
     inputRef: {importRootId: "manual", relativePath: "capture.json"},
     mappings: [{sourceSessionKey: "example-capture", sessionId: $session, providerEpochId: $epoch}]
   }' > usage-registration.json
   USAGE_SOURCE_ID=$(usage_api -X POST -H 'Content-Type: application/json' \
     --data-binary @usage-registration.json "$USAGE_BASE_URL/api/usage/sources" | jq -er '.id')
   usage_api -X POST "$USAGE_BASE_URL/api/usage/sources/$USAGE_SOURCE_ID/collect"
   usage_api "$USAGE_BASE_URL/api/usage/sources"
   ```

   登记返回 201，相同配置重试返回 200，配置冲突返回 409。collect 返回 202 和持久化 collection ID；它只代表已接纳，不代表已完成。查看 sources 中该来源的 `status`，失败时显示稳定 `errorCode`；重复 collect 不会重复累加。

   管理接口按类型化错误码映射已知的 400／404／409／410 错误。向明细已归档的 Session 登记来源，或对只关联已归档 Session 的来源发起 collect，返回 410 `usage_details_expired`。共享来源仍可采集其他未归档 Session，归档映射的记录会被拒收。数据库等未预期内部异常返回 500 与通用 `usage_source_failed`，不返回原始异常内容，也不把内部故障当作无效输入。

   `GET /api/usage/sources` 支持可选 `agentId`、`sessionId`，同时提供时必须匹配同一映射。界面的来源列表与轮询使用当前 Agent／Session 筛选；返回来源时仍保留该来源的完整映射。来源状态不按日期裁剪。

   修正已结束 Codex 会话的旧上下文估算时，先用 `GET /api/usage/sources?sessionId=<id>&page=1&pageSize=20` 分页找到目标 `codex_log` 来源 ID，再执行：

   ```sh
   usage_api -X POST -H 'Content-Type: application/json' --data '{"rebuild":true}' \
     "$USAGE_BASE_URL/api/usage/sources/$USAGE_SOURCE_ID/collect"
   ```

   这只重建未归档 Session 的指定来源估算，不重复累计模型上报用量，也不会自动重放全部历史来源。返回 202 后按来源状态核对 `completed`；单次采集超时会保留已提交游标，可用普通 collect 继续。源文件已被清理、轮换或旧前缀改写时不能重建，失败原因会保存在该来源的 `errorCode`。

4. 完成后打开 `/usage?sessionId=1&range=all`（替换 Session ID），或查询：

   ```sh
   usage_api "$USAGE_BASE_URL/api/usage/summary?sessionId=$USAGE_SESSION_ID"
   usage_api "$USAGE_BASE_URL/api/usage/capabilities?sessionId=$USAGE_SESSION_ID&dimension=mcp_tool"
   usage_api "$USAGE_BASE_URL/api/usage/invocations?sessionId=$USAGE_SESSION_ID&origin=context"
   ```

   从排名查看调用或模型输入证据，再查看详情中的 `exposures` 和对应模型请求。模型输入证据直接来自持久化暴露，因此只有定义、没有执行的 MCP，以及作为标签归属的 Skill／插件也能下钻；这些证据不会增加执行次数。

Provider 文件也可显式登记 `codex_log` 或 `claude_log`。使用授权导入根目录，或以 `inputRef: {providerSessionRef: "业务SessionID", relativePath: "相对路径"}` 指向该 Session 托管的 Provider Home。Agent、原生 Session ID、路径和 epoch 均由服务核对；不能指定任意绝对路径或 URL。

## 快照合同

顶层字段为 `format`、非负整数 `revision`、`historyComplete`、`capabilities` 和 `requests`；完整例子见上文。`historyComplete` 默认 false，只有确认包含此 epoch 的相关历史时才设 true。

- `requests[].id` 与 `session_id` 是生产方稳定身份；相同内容的两次真实请求必须有两个 ID。`timestamp` 应带 UTC 或 offset；为兼容已归一化记录，未带 offset 时按 UTC 解释。
- `canonical_request_body`／`canonical_response_body` 是 JSON 字符串或 null，必须是已归并的完整对象，不是 SSE 分片。支持 Responses、Chat Completions、Anthropic Messages 的常见文本／工具结构；未知端点不形成账单总量，也不声称完整解析。
- `context_fidelity` 为 `complete`、`partial`、`opaque`；`response_complete` 表达终态。缺正文保留 `none`，未展开的 `previous_response_id`／conversation 上下文保留 partial，不按时间猜前驱。
- `capabilities[].runtimeName` 对应 payload 内的实际工具名；`capability` 包含 `id/kind/name`，MCP 还应有 `serverId`。可选 `tags` 为同一块补充 Skill／plugin 归属。未知别名保留 unknown；不会从工具显示名猜 MCP Server。
- 更新文件时保留原请求 ID、递增快照 `revision`，再 collect。旧请求的终态修订会替换旧投影；同一 revision 的内容变化不作为新观测。文件需原位更新并在 collect 前完成，替换 inode 必须用新的 sourceKey 重新登记。

## 查询和维护

管理台 `/dashboard` 提供四类趋势：每日 token、每日每会话平均 token、每日会话数量及逐会话累计 token。支持 Agent 与最近 7／30／90／365 天筛选、明细切换和手动刷新。

- `GET /api/usage/dashboard?from=2026-10-01T00:00:00Z&to=2026-10-15T00:00:00Z`：可选 `agentId`，返回 `summary`、每日分配之外的 `unplacedUsage`、区间 `counts` 和完整 `daily` 日期序列。每日项包含 `day/usage/newSessions/activeSessions/runs/reportedSessions/averageTokensPerSession`。
- `GET /api/usage/session-trend?from=2026-10-01T00:00:00Z&to=2026-10-15T00:00:00Z&limit=50&offset=0`：按创建日期筛选 Session，默认按创建时间及 ID 升序返回；可选 `order=desc` 从最近会话开始分页。`items` 含 `sessionId/title/agentId/agentName/createdAt/summary`，其中 `summary` 为会话完整历史用量；`total` 不受当前页限制。可选 `agentId`，`limit` 为 1–100，默认 50；`offset` 为 0–100000，默认 0。管理台使用 `order=desc` 获取最近一页，再按时间升序绘图；页脚说明有总量上报和未上报的会话数量，历史缺失值继续保留为空。

两个接口沿用管理鉴权，要求 `from/to`，按下述 UTC 日界线规则取整后限制为 1–366 天，返回实际 `from/to`、`timeZone: "UTC"` 和 `asOf`；不支持 `sessionId/runtimeKind/timezone/fresh`。每次读取新快照，文件数据库使用已有只读查询 Worker。每日及逐会话查询独立返回各自统计时间。

每日平均值 = 当天已知总 token ÷ 当天总 token 非空的去重 Session 数；一个 Session 的多个请求、Run 或 epoch 只进入分母一次，已知零参与，未上报不参与，无上报时平均值为 null。它是已知部分的平均值，不能代表缺失数据；无时间和跨日用量不分摊。新建数按 Session 创建日统计，活跃数按当天有 Run 开始的 Session 去重；未开始的排队执行不计入，开始后失败或取消的执行仍计入。区间活跃总数独立去重，不累加每日去重数。日期缺口保留会话计数 0 和未上报 token null。逐会话累计量可能含日期范围外用量，不能与每日图求和核对。

共同筛选为 `agentId/sessionId/from/to/runtimeKind`。日期统一按 UTC 自然日统计，采用 `[from,to)`；不接受 `timezone` 参数。时间趋势支持 day/week/month，周从周一开始。首版只支持已映射主体的 `subagents=self`，不自动扫描或推断 Provider 内部子 Agent 树。

能力维度为 `mcp_tool/builtin_tool/cli/skill/plugin/hook/unknown`，另含细分提示词与对话维度。排名支持 `limit`（1–200）、`offset` 以及调用数、定义输入、参数输入、结果首次／重复输入、累计输入贡献、失败数、P95 耗时排序。调用列表使用 `cursor`；`origin=counted` 与 `execution` 只看实际执行，`context` 只看输入证据。不同 origin 不相加。

`GET /api/usage/context-evidence` 按能力和模型请求列出输入证据，支持共同筛选以及 `capabilityId/capabilityKind/capabilityServerId`、`cursor/limit`。`GET /api/usage/context-evidence/:id` 返回对应暴露的身份、位置、字节数、估算和首次／重复归属，保留原模型请求与工具调用关联，不返回正文。该查询独立于执行列表，能解释未使用的工具定义、Skill／插件标签和未知输入来源。

Reset／存储 cleanup 先停止产生记录，冻结来源并尝试提交尾部统计，再删除 Provider 文件。Reset 采集未完成时返回 `usage_collection_pending` 并保留维护状态，阻止新 Run，重试或重启继续；cleanup 采集失败或超时后继续删除，保留已有统计和缺口。存储删除或收尾失败仍保留维护状态供恢复。Reset 切换 epoch 并保留历史账本。显式删除 Session 撤销映射、清除其统计并拒收旧来源重放。

启动恢复会发现尚未登记的托管日志，关闭 Runtime 后再补采落盘尾部。发现或采集失败以 `collectionFailures` 保留，重试成功后清除；存储清理后的失败缺口仍可查询，但不会重新激活已删除或已清理的 Session。

快照文件上限 16 MiB；JSONL 日志流式读取，不设该整文件上限，单行最多 16 MiB。每上下文最多处理 2,048 块，超出块数保留 partial；已采集的每块文本完整计数，不另设分词字节上限。采集单次限时 30 秒，同来源串行；读取失败不影响已完成的业务结果；存储清理前尽力采集，失败或超时记录缺口后继续删除，旧来源映射转为 retained 并退出自动重试。Reset 仍要求采集屏障完成。备份现有 SQLite 即包含账本；已导入正文不进入新账本，源文件仍由操作者管理。

## 性能与恢复边界

服务启动时将上次进程遗留的来源 `collecting` 状态改为 `failed / usage_collection_interrupted`，保留已提交 checkpoint 和采集 ID。有 active 映射的来源继续由恢复队列续采；只有 retained 映射的来源不自动重试，也不会再因遗留状态永久阻止明细过期。真实进行中的采集仍会阻止归档，已提交的用量不重复累计。

能力排名读取按请求、能力、块类型、证据和估算配置合并的输入计数，保留原始暴露次数、已知／缺失数、字节数和全／单 Runtime 首次分类。上下文修订、迟到首项移动同时修复受影响投影；原始证据仍可下钻。最新优先、每批最多 5 个旧上下文后台回填，未完成的筛选范围继续使用明细查询。模型用量按 Session／epoch 和 Runtime 视角保存压缩的已对账事实，已完成 epoch 不再反复读取原账本或建立包含关系；脏 epoch 仍从账本核对，结果只有在修订号未变化时才提交。查询继续保留跨来源去重、累计父范围、跨日期区间和未归位统计，日期分配在对账后执行，成本仍随所选计量事实规模增长。排序／翻页不重新加载汇总与趋势。

托管日志保存字节位置、行号及无正文解析状态，只解析新增行；仍以 64 KiB 缓冲区校验完整旧前缀，读取开销随文件大小增长，以识别原地改写。最多 100 条观测与 checkpoint 原子提交。半行与半个 UTF-8 字符留待后续重试，维护屏障不会把它们视作完整采集。新增索引和元数据字典首次启动时迁移；同一模型的已完成补算不会每次启动重做。SQLite 回收页供后续复用，迁移不会自动执行全库 VACUUM。

## 无用副本与重放状态清理

新计量事件只登记去重身份与归属，完整 observation 保存在账本中，不再复制到事件 payload。新 exposure 的身份哈希复用 `content_key`；API 返回同样的 `contentIdentityHash`。历史不同哈希值继续保留。升级记录旧表主键上界，独立后台调度每批最多访问 100 个旧事件和 250 条旧 exposure，游标与清理同事务提交，重启续做，不扫描后来写入的新空副本。

全部排名输入已就绪后，每批最多检查 100 个估算 profile，仅回收没有输入、调用 payload 或对话引用的项。完全 revoked 且无进行中采集的来源删除大 checkpoint 与输入／配置副本，保留来源／映射身份，后续 collect 返回 `usage_mapping_revoked`；retained 来源继续保留重建状态。清理独立于可能较长的统计回填，不删除模型用量、历史证据、去重键或撤销标记，不运行在线 VACUUM。

可执行本地合成查询对比：`pnpm exec tsx scripts/benchmark-usage-queries.ts`。脚本仅创建并删除临时 SQLite，不启动 Provider 或调用外部服务。结果比较相同数据的明细／投影查询路径，不能作为生产 p95。

# dsh-docchain

[English](./README.md) | 中文

一个知识库和文档转换 DSH 插件，内置文件名/内容/元数据检索、主题查询、文档批量上传、文档转 Markdown 解析、多子智能体深度研究工作流，以及知识图谱（Neo4j）能力：查本体结构、执行只读 Cypher、增删改图谱节点/关系，全部走 DocChain API（无需 Neo4j 密码）。任意机器上用 `plugin_manager install_bundle` 安装即可生效，无需手动拷贝到 `~/.agents/skills`。

它的配置页不止一个服务地址：可以保存一组**常用环境**（每个环境有自己的地址与凭据）并一键切换，还能按环境预选**主题**，之后直接说"在这个主题里搜"而不必报 id。

全部能力都以**原生工具**提供，由宿主进程内直接执行（不再经由 shell 跑脚本）：

| 工具 | 说明 |
|---|---|
| `docchain_doc_search` | 按 doc_id / 文档名称定位文档，列出详情，可选读取正文（分段续读） |
| `docchain_content_search` | 在文档正文中按关键词搜索，返回命中行号与内容 |
| `docchain_filename_search` | 在指定主题内按文件名关键词查找文档 |
| `docchain_topic_info` | 查询主题列表，支持分页与名称/ID 关键字过滤 |
| `docchain_meta_search` | 按自定义元数据字段筛选文档（字符串/数值/时间，AND / OR 组） |
| `docchain_upload` | 把文件或文件夹（仅顶层）批量上传到指定主题 |
| `docchain_similar_docs` | 文档查重：在指定范围内找出互为重复的文档组（默认全库），输出分组名单 |
| `docchain_sensitive_scan` | 敏感词扫描：找出哪些文档里出现了哪些敏感词（默认全库），词条为插件内置 |
| `docchain_image_search` | 图搜图：用本地图片检索相似图片 |
| `docchain_image_describe` | 文档图片转文字：逐张生成中文描述（流程图改出 PlantUML 草图）并写成旁路描述 md |
| `doc2markdown` | 把 docx/doc/pdf/pptx/xlsx/图片等解析为 Markdown |
| `docchain_kg_schema` | 查主题本体结构（实体类型含属性 + 关系类型），走 DocChain API |
| `docchain_kg_cypher` | 在主题知识图谱执行只读 Cypher，走 DocChain API |
| `docchain_kg_upsert_node` | 新增/编辑本体或实体节点，走 DocChain API |
| `docchain_kg_upsert_relation` | 新增本体或实体关系，走 DocChain API |
| `docchain_kg_delete_node` | 删除节点（连带其关系），走 DocChain API |
| `docchain_kg_delete_relation` | 删除关系，走 DocChain API |

**哪些还注册成技能**：上表里的检索/上传/转换/查重能力已经有原生工具，模型直接看得到工具，再给一份 SKILL.md 只是把同一套参数说明重复一遍，因此这些目录下的 `SKILL.md` 已改名为 `SKILL.md.redundant` 归档——扫描时被当作普通资源目录跳过，不再注册为技能。**`scripts/` 保持原样**，因为工具进程内 `require` 的就是这些脚本，两条路径共用同一份实现。

**本包不再注册任何技能**：全部能力都以原生工具提供。原先仅靠 SKILL.md 承载的 `deep-research-advanced`（研究成果方法论）与 `docchain-kg`（图谱纪律与常识）已移除——它们的内容分别被「原生工具」与工具自身的 schema 覆盖；图谱写操作先确认等要求由工具参数与宿主权限机制保证。

## 安装

同一个包装进哪个 profile，取决于你如何运行 DSH：

| 运行方式 | 命令 |
|---|---|
| 桌面版 | `dsh plugin --profile desktop add github:wct-lab/dsh-docchain` |
| `dsh web` | `dsh plugin --profile web add github:wct-lab/dsh-docchain` |

装完重启 DSH，让宿主半区与客户端半区重新加载。或从本地目录安装：

```text
plugin_manager install_bundle target=<本目录绝对路径>
```

## 配置说明（必读）

包内不携带任何凭据。除 `doc2markdown` 外的每个脚本（Node.js）运行前都需要 docchain 服务地址与 API Key；`doc2markdown`（Node.js）两者都不需要——使用内置默认地址并匿名上传，同样可用上述配置链指向其他地址/Key。

| 配置项 | 说明 | 必填 |
|---|---|---|
| `docchain_url` | docchain 服务地址，如 `http://<host>:7100/llmdoc` | 是 |
| `docchain_api_key` | API 认证密钥 | 是 |

四种配置方式，按**优先级**从高到低：

1. 环境变量 `DOCCHAIN_URL`、`DOCCHAIN_API_KEY`；
2. 技能目录下的配置文件 `<skill>/scripts/config.json`；
3. 插件状态文件 `~/.dsh/storages/docchain-config.json`（插件配置写入，见下）；
4. 包内 `skills/docchain_config.json`（文件分发兜底；包内只带模板 `docchain_config.example.json`）。

环境变量优先级最高，高于其下所有来源，也包括插件配置页上选中的环境——见 [多环境切换](#多环境切换)。

配置文件格式（均为 JSON）：

```json
{
  "docchain_url": "http://<host>:7100/llmdoc",
  "docchain_api_key": "your-api-key-here"
}
```

所有脚本均仅需 Node.js，在技能根目录下以 `node scripts/<脚本>.js …` 方式运行（参数见各 SKILL.md）。

## 插件配置（推荐）

插件自带 Web 客户端的**配置页**：在 `dsh web` 中打开侧栏的「插件」，找到 `dsh-docchain` 插件，点击其行上的配置控件即可打开。页面管理的是一组环境；地址与 Key 都是环境的属性，在该环境行内录入与编辑，没有独立的顶层输入框。Key 本身写入凭据存储，只写不读：页面不会回显已保存的值，只提示是否已配置。

插件遵循官方凭据模式，Config schema 包含：

| 字段 | 含义 |
|---|---|
| `docchain_url` | 没有生效环境时使用的服务地址；volatile 字段，由页面与生效环境保持同步 |
| `docchain_api_key_ref` | API Key 的凭据引用名，默认 `DOCCHAIN_API_KEY` |
| `docchain_api_key` | 备用：直接写死 Key（不推荐；凭据存储优先） |
| `docchain_environments` | 常用环境列表（JSON）：每个环境的名称、地址、凭据引用名以及预选主题；生效环境优先于 `docchain_url` |
| `neo4j_uri` | Neo4j 连接地址（Bolt），如 `neo4j://<host>:17687`；保留供将来直连工具复用（当前无工具使用） |
| `neo4j_user` | Neo4j 用户名，默认 `neo4j` |
| `neo4j_password` | Neo4j 密码；保留供将来直连工具复用（当前图谱工具全部走 API，无需此字段） |
| `neo4j_database` | Neo4j 数据库名，默认 `neo4j` |

Key 的实际值保存在**凭据存储** `~/.dsh/.credentials.yaml`（`refs:` 段，仅本用户可读）——可通过配置页写入或直接编辑文件，改动热生效；也可以用同名启动环境变量提供。激活时、存储凭据变化时、以及本行设置保存时，解析出的值会被镜像写入 `~/.dsh/storages/docchain-config.json`（权限 `0600`）：该文件是当前解析结果的纯投影，配置清空后对应条目随之消失；脚本每次运行读取该文件。

Key 解析顺序：凭据存储（启动环境 > 存储文件）> `docchain_api_key` 行内字面值。

引用名本身就是配置：**让 `docchain_api_key_ref` 保持未配置是受支持的状态，不是故障。** 页面会显示「未配置」，脚本以「配置不完整」退出，而不会回落到别的引用——一把「存在但不对」的 key 会静默查到错误的账号，比直接报错难发现得多。

修改配置的方式：

- 使用插件页上的**配置页**——新增或编辑一个环境（含地址与 Key）；或
- 在凭据存储中保存/更新 `DOCCHAIN_API_KEY`——无需触碰本插件即生效；或
- 直接编辑 `~/.dsh/storages/docchain-config.json`（下一次脚本运行即生效；插件在激活或配置变化时会按解析结果重写该文件，需要长期覆盖请用环境变量或技能级 config.json）；或
- 在插件 config 行（patch `config` / preset override）设置 `docchain_url` / `docchain_api_key_ref` / `docchain_api_key` 后重新激活插件。

## 多环境切换

配置页可以保存一组**常用环境**，换 docchain 服务时不必再重输地址与 Key。

- 页面顶部只显示当前生效的环境；点开展开列表，可切换、新增、编辑、删除。
- 点选即生效——不用按保存、不用重启。
- 每个环境各自保存地址与独立的凭据引用，所以切回去不需要重新输入 Key。Key 始终存在凭据存储里，只写不读。
- 页面只管理环境：地址与 Key 都是环境的属性，在该行内编辑，没有独立的输入框要同步。一个环境都没保存时行内显示「未选择环境」，此时仍以旧的 `docchain_url` / `docchain_api_key_ref` 配置兜底（可在 profile 的 `cordis.patch.yml` 里改）。
- 删除环境会连带删除它的凭据——除非还有别的环境共用同一引用，或它就是本行自己的兜底引用。正在生效的环境不能删除，需先切走。

数据存放位置：

| 内容 | 位置 |
|---|---|
| 环境列表（名称、地址、凭据引用名、预选主题） | profile 的 `cordis.patch.yml` 中 `config.docchain_environments` |
| 各环境的 Key | `~/.dsh/.credentials.yaml` 的 `refs:` 段，键名形如 `DOCCHAIN_API_KEY__<ID>` |
| 当前生效值——地址、Key，以及生效环境选中的主题 `docchain_topic_ids` / `docchain_topic_names` | `~/.dsh/storages/docchain-config.json`，每次切换重写 |

两个需要知道的限制：

- **环境变量优先。** 每个技能脚本都先读 `DOCCHAIN_URL` / `DOCCHAIN_API_KEY`，再读投影文件，所以启动时导出的变量会静默压过页面上的选择。想让页面说了算，就不要设置它们。
- 两个标签页同时改同一行：后保存者覆盖。

### 主题

每个环境还可以预先选择最多 **10 个主题**，之后直接说"在这个主题里搜"即可，不必再报 ID。

- 主题列表来自当前环境：一个关键词框，服务端**同时按 topic_id 与主题名称**匹配（子串、大小写不敏感，输入完整 id 或完整名称即可收窄到一条）+ 分页；每行显示 `topic_id` 与名称。
- 浏览器拿不到 API Key，所以页面请求宿主的同源路由 `GET /plugin/dsh-docchain/topics`，由宿主代查服务。
- 选择按环境保存（存在该环境的 `topics` 里），切换环境时主题随之切换。
- 只要选了至少一个主题，宿主会把「当前环境 + 这些 topic_id」注入 agent 上下文；用户说"当前主题"或未指定 `topic_ids` 时使用它。一个都没选则不注入。
- 服务地址必须是接口地址，不能是浏览器登录页：`/login?redirect=…` 这类地址会让主题列表加载失败（列表里会标 ⚠）。

两个限制：服务端删掉的主题不会从选择里自动移除（存的是名称快照，之后用它必然失败）；该路由对本机任何能访问该端口的进程可见——它只返回当前环境的主题名称，不含任何凭据。

## 工作机制

Bundle 插入一个 Host 插件（`dsh-docchain`），激活时在 `ctx.skills` 上注册技能提供者，服务本包 `<skills>/<name>/SKILL.md` 下的每个技能目录：

- 目录条目来自各 SKILL.md 的 frontmatter（`name`、`description`）；每次加载都重新读文件。
- 目录下**没有 `SKILL.md` 的子目录会被跳过**（日志里不报错，当作普通资源目录），这正是归档机制的依据：`SKILL.md.redundant` 不匹配文件名，能力由同名工具承担，`scripts/` 仍被工具 `require`。
- 提供者 rank 为 **450**：项目根（`.dsh/skills` = 100、项目 `.agents/skills` = 200）、runtime 注册（250）与 `customSkillDirs`（300）优先级更高，`~/.dsh/skills`（400）同样优先；本 Bundle 高于 `~/.agents/skills`（500）与 bundled 根（600）。也就是说：`~/.agents/skills` 里的同名旧副本会被本 Bundle 覆盖；确认无误后可删除旧副本，只保留单一来源。
- 配置页依赖两个可选服务：宿主在 Web 服务器上注册 `GET /plugin/dsh-docchain/topics`（浏览器拿不到 API Key，由宿主代当前环境查询），以及一段描述「当前环境 + 已选主题」的 prompt section。缺少这两个服务的部署仍然拥有技能提供者与投影文件。
- 这两者都不缓存业务状态：每次调用都读实时行配置，所以切换环境或主题后，脚本与下一步模型都能立刻看到，无需重启。

## 原生工具

三个核心检索能力同时以 DSH 工具提供，模型直接调用、宿主进程内执行，**不再经由 shell 跑脚本**。

| 工具 | 参数要点 |
|---|---|
| `docchain_doc_search` | `doc_ids` 或 `keyword` 二选一；`content: true` 读正文（限 1 个 id）；`offset` / `max_lines` 分段续读 |
| `docchain_content_search` | `keywords` 必填；`doc_ids` / `topic_ids` 至少一个；`operator` 取 `or`/`and` |
| `docchain_filename_search` | `keywords` + `topic_ids` 均必填（只在该主题范围内按文件名查） |
| `docchain_topic_info` | `page` / `size` / `keyword` 都可选 |
| `docchain_meta_search` | `conditions` 为 `[{field, op, value}]`（AND）、`or_groups` 组内 OR 组间 AND；`list_fields: true` 列字段 |
| `docchain_upload` | `path` + `topic_id` 必填；`mode` 取 `file`/`folder`（仅顶层） |
| `docchain_similar_docs` | 全部参数可选。**只有 `topic_ids` 能收窄范围**；省略则全库扫描（5.5 万篇约 8–9 分钟）。`doc_ids` 不改变范围，只把含这些文档的组置顶。非法 ID 直接报错，不会悄悄扩大成全库 |
| `docchain_image_search` | `image` 必填；`topic_ids` 省略则用配置页选中主题；`all` 扫全库 |
| `docchain_image_describe` | `doc_ids` 直接处理；只给 `keyword` 时**仅返回候选**；`read` 读回已生成的描述 md；`list_models` 看可用视觉模型；批量 >1 篇需 `confirm` |
| `doc2markdown` | `file_path` 必填；`action` 取 `convert`/`check`；`md_only` 只导出单个 md |
| `docchain_kg_schema` | `topic_id` 必填；`ontology_type` 取 `ontology`/`dg_ontology` |
| `docchain_kg_cypher` | `topic_id` + `cypher` 必填；只读查询（MATCH/CALL/SHOW…RETURN），无 LIMIT 自动补 |
| `docchain_kg_upsert_node` | `topic_id` + `node_type`（`ontology`/`entity`）必填；本体需 `entity_name`，实体需 `ontology_id_list`；`doc_ids` 关联文档 |
| `docchain_kg_upsert_relation` | `topic_id` + `relation_type` + `source` + `target` 必填；实体关系还需 `ontology_id` |
| `docchain_kg_delete_node` | `topic_id` + `entity_id` 必填（连带删除其所有关系） |
| `docchain_kg_delete_relation` | `topic_id` + `relation_id` 必填 |

实现上工具与脚本**共用同一份代码**：宿主 `require` 脚本模块后调用其导出的计算函数，所以工具结果与 `node scripts/...` 的输出不会分叉。工具注册走 `ctx.inject(["tools"])`——宿主没有工具服务时，技能、投影文件与配置页照常工作，只是没有这些工具。

工具失败时返回 `{ ok: false, error, message }`，`error` 取值与脚本一致：`CONFIG` / `NO_RESULTS` / `NOT_FOUND` / `NO_PERMISSION` / `SERVER_ERROR`（`doc2markdown` 另有 `PENDING`，表示仍在转换、用 `check` 继续）。参数一律用数组或对象（`doc_ids: [1, 2]`），不再拼逗号字符串。

`docchain_upload`、`docchain_image_describe` 与 `doc2markdown` 的 `convert` 标记为**不可并发**（前者写知识库、中间那个是长任务、后者是长流程）；其余检索类工具可并发。

## 技能详解

### docchain-filename-search（在指定主题内按文件名搜索）

在**指定主题范围内**按文件名关键词定位文档。

**交互方式**：描述要查找的文件名关键词，**必须指定主题 ID**（本技能只在这些主题里找）。

> 与 `docchain-doc-search` 的分工：若要**跨全部主题**按文件名查找，或用 doc_id 定位、读文档正文，请用 `docchain-doc-search`；本技能是"限定主题 + 只按文件名"。

**示例**：

- "帮我在主题112中找文档名包含'合同'的文件"
- "在主题1,10里搜索'采购'或'协议'的文档"

### docchain-doc-search（按文档 ID / 文档名称定位并读正文）

按 doc_id 或文档名称关键字找到"是哪个文档"，列出详情（名称、所属主题、页数、大小、状态）；需要时可读取指定文档的正文（分段返回，用 `next_offset` 续读）。用于"这个 id 是哪份文档""名字带 XX 的文档有哪些""把某份文档的正文读出来"。

**交互方式**：给出一个或多个文档 ID，或一个文档名称关键字（`--keyword` 为全库跨主题搜索）；要读正文时指定单个文档 ID 加 `--content`。

> 与 `docchain-filename-search` 的区别：本技能按文件名全库搜、且能按 doc_id 查详情与读正文；只想在某个主题内按文件名找，用 `docchain-filename-search`。与 `docchain-content-search` 的区别：本技能按 doc_id / 文档名找文档本身，不是在正文里搜关键词。

**示例**：

- "查一下文档 125672 是什么"
- "125672 和 125755 分别是哪两份文档"
- "找一下名字带'评价标准'的文档"
- "把文档 125755 的开头读出来"

### docchain-content-search（文档内容搜索）

在文档内容中搜索关键词，返回匹配行的行号和内容，支持"或/且"两种操作符。

**交互方式**：指定搜索范围和关键词。必须提供 `doc_ids` 和 `topic_ids` 至少其一。

**示例**：

- "在文档123里搜索'合同'"
- "在主题1,2里搜索同时包含'API'和'接口'的内容"

### docchain-meta-search（元数据查询）

通过自定义元数据字段条件筛选文档，支持字符串、数值、时间类型的精确匹配与范围查询。

**交互方式**：描述筛选条件。必须指定主题 ID 或文档 ID。

**示例**：

- "在主题112中查找元数据中作者是张三的文档"
- "在主题113中查找金额字段大于1000的合同"

### docchain-topic-info（主题查询）

查询 docchain 系统中的主题列表，支持分页浏览与按名称关键字过滤。常作为其他技能的前置步骤：先拿到主题 ID，再按主题检索或上传。

**交互方式**：直接询问有哪些主题，可带页码、每页数量或名称关键字。

**示例**：

- "有哪些主题"
- "看下主题列表第 2 页，每页 10 条"
- "按关键字 test 过滤主题名称"

### docchain-upload（文档上传）

把本地单个文件或整个文件夹批量上传到指定 docchain 主题，逐个上传并显示进度与成功/失败统计。文件夹仅扫描顶层文件（不递归）。

**交互方式**：给出文件/文件夹路径与目标主题 ID（`--topic_id` 必填）。

**示例**：

- "把 ./report.pdf 上传到主题 123"
- "把 ./docs 文件夹里的文档批量上传到主题 456"

### doc2markdown（文档转 Markdown）

把文档（docx、doc、pdf、ppt、xlsx、图片、epub、mobi 等常见格式）上传到 docchain 解析服务，转换结果下载到源文件同目录——可以是单个 `.md` 文件（`--md`）或含图片、表格的完整 MD 包。

**交互方式**：给出文件路径，如"读一下 ./report.pdf 的内容"或"把 合同.docx 转成 Markdown"。

**示例**：

- "总结 /path/to/report.pdf 的内容"
- "把 合同.docx 转成单个 Markdown 文件"

服务地址与 API Key 沿用检索脚本同一配置链，但均为可选：不配置时使用内置默认服务地址（`https://lab.hjcloud.com/llmdoc`）匿名上传。

### docchain-image-search（图搜图）

把一张本地图片上传到当前环境，返回库里相似的图片——**图片本身**，以及它所属的主题（id 与名称）、文档名和相似度。命中的图片会下载到临时目录，便于在对话里展示。

**用法** — 发一张照片或截图然后提问。docchain 接口没有全局图片搜索，所以检索按主题进行：默认用配置页选中的主题，也可 `--topic_ids` 指定，或用 `--all` 扫描全部主题。

- "这张截图是哪个文档里的？"
- "帮我找类似的图片"

需要注意：

- `score` 是服务端的**视觉相似度**（0–1，原图检索原图 = 1），**不是助手的判断**；请把它当作排序依据，而不是绝对值——低分不等于无关；
- 能否搜到**按主题**区分：图片向量是一个主题一个主题建立的，没做过向量化的主题对任何查询都返回空（实测：同一实例上有向量的主题能命中、没有的恒为空）。脚本会把这种情况说明白，而不是让你以为库里没有；
- 个别图片会让服务端返回 HTTP 500（那张图处理不了），脚本会按主题记录并如实提示，不会静默失败；
- `--all` 会遍历全部主题，慢且请求量大（数千次查询）。知道主题时优先用选中的主题。

### docchain-image-describe（文档图片转文字）

把文档里的图片转成文字：读文档主 md → 逐张图片交给多模态模型 → 普通图片在图片上方插入 `<!-- image-desc: … -->` 中文描述 → 写成该文档的**旁路描述 md**。

**流程图/架构图这类结构图走另一条路**：模型只回答「节点 + 边」的数据，由脚本按固定模板渲染成一段 `plantuml` 草图，放在本该是描述的位置。模型不写 PlantUML 语法（语法由脚本生成，所以一定合法）；照片、界面截图、曲线图、表格仍然写中文描述。

**主 md 一字不动**：描述存在独立文件里，用 `GET /v1/doc/read?doc_id=<id>&read_format=image_description_md` 读回。因此普通阅读行为不受影响，chat-agent 需要图片语义时才读这份旁路文件。

**用法**：

- "把 125755 里的图片都转成文字"
- "帮我搜名字带'大语言模型'的文档，我自己选"（只给 `keyword`，**只返回候选清单**，不处理）
- "125755 的图片描述生成好了吗？"（`read: true`）
- "这台机器能用哪些视觉模型？"（`list_models: true`）

需要注意：

- **时间**：描述按"信息密度"生成（平均约 350–400 字符），单张约 8–12 秒。结构图那张要**3 次调用**（分类 + 主读 + 复核），约 25–50 秒；描述图 **2 次**（分类 + 描述）。9 张图实测 1–4 分钟（网关波动大）。默认一次处理完整篇；`max_images` 只在确实想控成本时用——它判断不出描述质量，拆成两轮还会让用户重复选一次视觉模型；
- **先分类再执行**：每张图先单独问一次「该出结构还是该写描述」，只让它回答一个词。判据是"图里的**连接线**是否承载信息"：有连线、且去掉连线关系就没了 → 结构；靠色块/分栏/竖排标注表达的版式信息图、方框之间没有连线的并列表 → 描述（哪怕看起来有很多方框）。结果里 `diagram.structured` / `diagram.as_prose` 是两个分类计数，`diagram.suspect` 是"判成描述但回答里又出现图数据"、被补问过一次的张数，`diagram.annotation_guard` 是"判成结构但节点多是版面标注"、被兜底退回描述的张数；
- **产物形态（两种图统一）**：结构图 → 一段 `plantuml` 代码块；其它图 → 一段中文描述注释。**无论哪种，原图都不再嵌进正文**，统一改成一行 `[原图](地址)` 链接，需要对照时点开；
- **可疑复核**：判成"描述"、但那次回答里出现了图数据签名 `"nodes":` 时，会补问一次结构提示词，能出图就改判为图；平时刻意不做，避免每张都多花一次调用。实测两篇文档 14 张图里触发 0 次；
- **两遍读图**：结构图用主模型读一遍、复核模型再读一遍。第二遍做两件事：① 只删两家**方向相反**的边（其余保留）；② 比对节点集，把「复核有、主模型没有」的数量报成 `diagram.missing_from_primary`（**只告警不补图** —— 复核也可能幻觉出不存在的部门，补进去等于制造新错误）。`docchain_vision_judge_model` 传空串可关掉，省一半调用；
- **规模**：单张最多 **80 节点 / 140 条边**；渲染后超过 **6000 字符**才会裁剪。这三条只是"防爆"兜底——**正常组织架构图（40~60 个方框）不会再被裁**。理由：产物是给对话助手读的代码，删一个节点助手就永远不知道那个部门存在（实测 41 节点的组织图曾被裁到 24 个，13 个团队在产物里一个字不剩）。万一仍触发裁剪，被裁数记在 `diagram.trimmed` 并出 `DIAGRAM_TRIMMED` 警告；
- **推断边画虚线**：图上编号（`1`、`2` 这类）会被当噪声丢掉，为免主干断开，丢弃节点的前驱会直连其后继——**这条线原图并不存在**。它渲染成虚线 `..>` 并计入 `diagram.speculated`，非 0 时出 `DIAGRAM_SPECULATED` 警告。**实线才是原图里的确定关系**；
- **漏画节点会被报出**：`diagram.missing_from_primary` 是「复核看见、主模型漏认」的节点数。非 0 出 `DIAGRAM_MISSING` 警告，说明草图可能少画——**空白比多一条线难发现得多**；
- **名字被截断会留痕**：超过 28 字符的节点名会被截短（实测「郑州开发一团队」→「郑州开发一团」）。数量记在 `diagram.labels_truncated`，`DIAGRAM_LABEL_TRUNCATED` 警告里列出原名与截断后的对照；
- **不漏方框是硬要求**：提示词要求模型先数一遍方框总数写进 `boxCount` 再逐个列出，且**不再限制节点数量**（原写"不超过 20 个"，与代码侧 80 上限矛盾，等于让模型主动漏读）；扇出上限也从 8 放宽到 40，否则一个中心挂二十几个平级部门时，第 9 个之后的边和节点会被一起吃掉；
- **漏读会被检测并补问**：模型自报的 `boxCount` 多于实际列出的节点数时（它自己承认漏了），工具补问一次并带上目标数量。张数记在 `diagram.under_read` / `under_read_fixed`，并出 `DIAGRAM_UNDER_READ` 警告；
- **可信范围**：≤8 节点的简单树可靠；9 节点以上必须核对三处——旁挂框有否被拉平成平级子节点、行尾有否漏节点、有否出现无父节点的孤立子树；多树拼接的长图建议改用 `diagram: "off"` 的纯文字描述；
- **版式图兜底**：即使判成结构图，只要"节点名"里 ≥3 个且 ≥25% 是版面标注（含句读 `：，。；、` 或分层间隔号 `·`），就退回描述（计 `diagram.annotation_guard`）。省略号 `…` 不算证据——那是截断长名字的痕迹，拿它判会误伤正常架构图；
- **叠层清理**：主 md 里若有旧 `image-desc` 注释，生成时先剥掉再写本次结果，不会出现"同一张图既像草图又像注释"；
- **清噪**：1–2 位序号、纯符号、`L×/N×/×N` 这类重复次数会被丢掉；`4096`、`224×224×3` 这类真实层宽/尺寸保留；同名且**邻居完全一致**的重复节点会合并（`512→512→512` 这类同名长链不合并）；
- **草图不是还原**：所有结构图统一画成"带标签的方框 + 箭头"**竖排**，时序图不会画成"参与者 + 消息"那种标准时序图；数据不可用时先补一次纯描述（`diagram.prose_retry`），补不到才记失败；
- **精度优先**：提示词要求专有名词/字段名/单位/数值/公式**照抄原文**，同时删掉纯装饰描述（圆角、线条、填充）与重复句 —— 实测比"完整还原"版短 57%，信息量反而更高；
- **长度**：单条上限默认 **2000** 字符（`docchain_vision_max_desc_chars` 可调）；超长时**先让模型压缩**（保留名称/数值/公式，删修饰语），压不下来才按句末截断。结果里三个计数要分清：`compressed`（走了压缩）、`truncated`（最终仍被砍）、`incomplete`（撞上 max_tokens，内容停在半句）—— **后两者不为 0 才说明真的丢信息**；
- **并发**：8 是实测最优点（12 起被网关限流 429，3/4 反而更慢）；
- **幂等口径**：每次从干净的主 md 重新生成，结构不会累积；但模型输出有波动，重复跑的产物不保证逐字相同；
- **体积**：185 张图的描述 md 约 1.4 MB；>400 张图会提示 `LARGE_PAYLOAD`；
- **描述是模型读图的结果**，密集表格与公式可能误读，关键数据请回看原图。

**视觉模型配置**：读图用的模型**跟随你在对话里选的那个**，工具没有 `model` 参数，没有任何东西能悄悄替换它。当前对话模型读不了图时，工具会暂停并让你从网关清单里点选一个视觉模型，**选择只对本次调用生效，不改你的对话模型**。下面的字段是"取不到对话模型"时的兜底。默认 `https://lab.iwhalecloud.com/gpt-proxy/v1`，Key 取凭据库的 `IWHALE_API_KEY`。要换地址/长度上限，改这几个字段（配置页不渲染输入框，改设置文档即可）：

```yaml
docchain_vision_url: https://lab.iwhalecloud.com/gpt-proxy/v1
docchain_vision_model: g-doubao-seed-2.1-pro       # 兜底：取不到对话模型时才用
docchain_vision_candidates: g-doubao-seed-2.1-pro,g-doubao-seed-2.1-turbo,g-qwen3.8-max,g-hy4,local-qwen3.8-27b
                                                  # 2026-12 已按网关现状刷新：原清单 5 个里 4 个
                                                  # 已下线（返回 model_sunset 404），含原兜底模型。
                                                  # 网关模型池会变，再遇 404 先跑 list_models 核对。
                                                  # 逗号分隔，最好在前。顺序来自实测横评
                                                  # （5 模型 × 6 张真实组织架构图 × 每张 2 次）：
                                                  # doubao 两个全对；qwen 在"两排平级"图上 0 分；
                                                  # glm 会把简单扇出误判成描述。
                                                  # 第一个可用项当主模型兜底；
                                                  # 复核模型取其中第一个"可用且与主模型不同"的
                                                  # （同一个模型读两遍拿不到第二视角）。
                                                  # 已写进插件自带的 cordis.patch.yml，装上就有。
docchain_vision_judge_model:                      # 留空 = 由候选列表挑复核模型；显式写 "" = 只读一遍（不复核）
docchain_vision_fallback_model: g-deepseek-flash      # 主模型不可用时自动降级一次
docchain_vision_key_ref: IWHALE_API_KEY               # 凭据引用名
docchain_vision_max_desc_chars: 1200                  # 单条描述字数上限（超出按句末截断）
docchain_vision_diagram: on                           # 结构图输出 plantuml 草图；off = 全部只写描述
```

CLI 用环境变量：`VISION_BASE_URL` / `VISION_MODEL` / `VISION_JUDGE_MODEL` / `VISION_FALLBACK_MODEL` / `VISION_API_KEY` / `VISION_MAX_DESC_CHARS` / `VISION_DIAGRAM`。用 `list_models` 可以先看这把 key 到底能用哪些视觉模型。

**接自己的模型服务**：`docchain_vision_url` + `docchain_vision_key_ref` 改指自己的 OpenAI 兼容网关即可（豆包方舟、通义百炼、自建 vLLM 都行）。模型清单会**自动适应用户的网关**：

- 网关返回 `is_vision` 字段 → 以字段为准；
- 没有该字段（豆包官方、阿里、OpenAI 的 `/v1/models` 都只有 id）→ 按模型名识别（`vision` / `vl` / `gpt-4o` / `doubao-2.x` 等）；
- 内置候选名在你的网关上**一个都不存在**时，按你网关自己的顺序列出，而不是列一堆用不了的。

**拿不到任何视觉模型时**（例如当前用的是 DeepSeek 账号，它只有纯文本模型），工具**不会弹窗列模型**，而是直接提示：

> 当前没有可使用的视觉模型，请更换 API key 选择可使用的视觉模型。

这样不会让用户白点一次再撞墙。

### docchain-similar-docs（文档查重 / 重复分组）

在指定范围内找出**互为重复的文档组**，输出分组名单：第 1 组 {A,B,C}、第 2 组 {D,E} …
分组与主题无关——不同主题下的两篇文档只要指纹够近，就归入同一组。

**数据来源**：`POST /v1/doc_info/meta_field_query` 返回记录里的 **`simhash` 字段**。
工具批量取回指纹后在**本地算 64 位海明距离**，距离 ≤ 3 判为重复。

> 早期版本逐篇调 `GET /v1/doc/similar`，结果不可用：部署前的存量文档该接口恒返回
> 0 条（不是"没重复"，是查不出来），且每篇只回固定条数会把同一批文档拆碎。
> 换成 `simhash` 字段后，实测全库 55,703 篇**全部取到**，其中 36,967 篇有指纹。

**用法**：

- "库里有哪些重复文档" → 不传参数，**全库扫描**（约 8–9 分钟）
- "test1011 里有重复吗" → `topic_ids: [10904]`
- "140177 跟谁重复" → `doc_ids: [140177]`（仍是全库扫描，含它那组置顶）
- "140177 在 test1011 里跟谁重复" → `topic_ids` + `doc_ids`（范围由 topic_ids 决定）

**只有 `topic_ids` 能收窄范围。** `doc_ids` 从不会收窄——同一个文件被传到多个主题正是查重最该发现的场景。
非法 ID（`topic_ids: [0]`、`["abc"]`）直接报错，不会静默退回全库扫描。

**两层可信度**，每层都不能省，因为"在同一组"不等于"是同一份文件"：

- `group_type`——相似关系是否**两两成立**。并查集连通分量不保证：A~B、B~C 同时成立时，
  A 与 C 可能差 5 位。`pairwise` = 组内任意两篇都满足阈值；`chain` = 部分成员只经他人间接相连。
  每组另给 `pair_count` / `possible_pair_count` / `pair_coverage`。
- `dup_confidence`——指纹相同是否真的**同一份文件**。simhash 把整篇压成 64 位，
  指纹相同**不代表内容一样**。只用元数据判断，不加请求、不拉正文：
  - `high`：文件名主干**和**文件大小都一致（真复制）；
  - `verify`：两者有差异（另存、修订或模板套用，**要人看**）；
  - `homogeneous`：全组文件都很小且文件名各异（短文本撞指纹，**大概率不是重复**，已排到报告末尾）。

  每组带 `dup_confidence_reason`，如「文件大小有 4 种（19.9 KB–27.7 KB）」。

**扫描状态**见 `scope.status`：`complete` / `partial`（有主题失败、截断或文档缺指纹）/ `failed`。
空结果的 `outcome` 区分 `empty` / `no_fingerprint` / `partial_no_group` / `all_failed` / `no_group`——
**"查不了"绝不报成"没有重复"**。

**统计口径**分得清：`topic_count`（主题数）、`total_reported_docs`（文档数）、`scanned_docs`、
`valid_simhash_docs`、`without_simhash`、`invalid_simhash`、`coverage_rate`。
没有可用指纹的文档单列在报告「未参与检测的文档」一节。

**报告分两个区**：

```
## 文档重复（N 组）        ← 在前
## 图片/扫描件（M 组）     ← 在后，带核对提示
```

图片/扫描件（.jpg/.png/.pdf）的指纹来自 OCR，表单类证件的模板字段高度雷同，
实测最大的组（814/369/161 篇）全是不同人的学籍验证报告、保密承诺函，
所以隔离到后区并明确提示核对内容。

**实测规模**（全库）：1,982 组、涉及 11,107 篇，其中 1,308 组是文档组、674 组含图片/扫描件。

**接口语义（全部实测）**：

- `meta_field_query` 的 **`page` 参数无效**，只能按 `topic_ids` 分片；
- **`size` 必须按主题的 `total` 给足**，否则大主题被截断——
  曾因固定 `size=1000` 导致全库只取到 28% 的数据；
- `/v1/doc/similar` 的 `topic_id` 是**选择器不是过滤器**（不传恒返回 0 条），
  只传 `topic_id` 不传 `doc_id` 会报 HTTP 422；
- `/v1/doc/list` 的 `page` 同样无效、`size` 硬顶 10000。

**位宽是 64 位**：91 条实测样本全部满足 `similarity = (1 − 距离/64) × 100`，
即 0→100%、1→98.44%、2→96.88%、3→95.31%。

**海明距离只标在组头**：它是一对文档的属性，不是单篇文档的属性（3 篇有 3 个值，
10 篇有 45 个）。组头给的是**直接相似关系**的范围（不是组内任意两篇——链式组两端可能超阈值），
另附指纹回归度 `(1 − 距离/64) × 100`，它**不是文本相似度**。

**报告文件**：HTML，文件名带扫描范围（`-全库`、`-主题-10904`），不同扫描不会互相覆盖；
HTML 写失败时降级为 Markdown。超过 40 组时 payload 精简（`payload_slimmed: true`），
只返回前 40 组各 5 篇样例，完整名单在报告里。

**已知限制**：

1. **18,736 篇没有 simhash**（约 34%），多为短文档/图片，服务端未生成指纹，
   这些文档无法参与比对，报告里单列成节；
2. 只认指纹相近（距离 ≤ 3），改写、翻译、同义表述识别不了；
3. 海明距离 0 只说明指纹相同，**不代表正文逐字相同**；
4. `dup_confidence` 是**标记不是判定**——它区分"很可能重复"和"很可能不重复"，
   不能替代人工核验。同一份文件另存了 4 个版本，元数据分不出来，只能标 `verify`。

### docchain-sensitive-scan（敏感词扫描）

在给定范围内找出**哪些文档里出现了哪些敏感词**，输出「文档 × 命中词」清单。

和查重是同一套范围语义，不同的扫描对象：查重扫**文档之间**（谁和谁重复，用于删多余副本），
本工具扫**文档内部**（哪篇里有什么词，用于处置内容）。

**范围**：不传参数 = 全库扫描；传 `topic_ids` 只扫这些主题；传 `doc_id` 只扫这篇。

**词条来源**：**插件内置**（`lib/data/sensitive-words.js`）。工具运行时不读平台规则库、
不调任何规则接口——不依赖网络，同一份插件在哪台机器上跑结果都一样。

词表提炼自运营维护的《敏感信息规则库》与《新增规则库》，分成两级：

- **计分类**：看到就知道要处理的词（客户名单、源代码、渠道返点表、涉黄短视频…）
- **语义线索**：密级标注（绝密/机密/内部资料）、财经术语（下注/盘口/外围）、
  日常用品与运动项目（浴盐/冰壶/溜冰）、文化词（萝莉/正太）——**只列出来交人判断，
  不参与定级**。这类词原先在表里，会把带保密标识的公文模板全判成高风险。

要临时加词用配置项 `docchain_sensitive_extra_words`，写成 `企业涉密:渠道返点表`；
不写类别按语义线索处理。

**风险等级不累加分数**，由该篇**命中的最重类别**决定：

| 等级 | 触发类别 |
|---|---|
| 高 | 企业涉密 / 政治敏感 / 暴恐违禁 / 真实身份证 · 银行卡 |
| 中 | 手机号 · 邮箱 / 色情低俗 / 赌博 / 毒品 / 脚本注入 |
| 低 | 仅广告垃圾类命中 |

每篇同时给出可读理由（`因命中『客*单』8 处、『真实身份证』3 处`），不要求读权重表。

> 旧脚本口径是 `总分 = Σ 类别分 × 命中次数`，实测 15 篇文档平均 **1426.9 分**、12 篇判 High——
> 分数随文档长度线性放大，「禁止传销条例节选」因传销属广告类只值 15 分被判 Low、
> 「反恐怖主义法」因暴力类值 60 分被判 High，两者其实同属法规引用。本工具不再给总分。

**个人信息只认真实号码**：身份证（含校验位）、银行卡（过 Luhn）、手机号、邮箱、护照、车牌。
文中只写「手机号」三个字不算命中——任何流程表格都写着"请填写手机号"。

**命中一律脱敏**：词显示为 `客*单`，号码显示为 `1101**********1234`。
`with_context: true` 时给命中处前后各 12 字的脱敏骨架，报告与回复都不出现明文敏感词。

号码**分段书写也能识别**：`6222 0212 3456 7890`、`1101 0119 9003 0745 12`、`138-0013-8000`
这类按真实排版加了空格或短横的写法，会先做紧凑化再匹配。不这样做的话，真实文档里
按四位一组排版的银行卡号**一个都匹配不到**，属于整类漏检。紧凑化只吞"数字与数字之间"
的排版分隔符、最多连续 2 个，所以 `订单 2024 编号 8891` 不会被拼成假号码。

**图片里的文字也扫**：图片块的 `content` 通常是空的，内容在服务端写入的
`description` / `summary` 里。主题开启摘要模式时，图片在入库阶段就被识别成文本存进
这两个字段，本工具直接扫它们（零额外调用）。主题没开摘要时两者都是空的，图片内容
确实读不到，会记进 `image_docs` 并给出 `blind_images`（读不到文字的张数）。

**疑似法规引用**：命中词前后 40 字含《……法》《……条例》或「第 N 条」时标 `law_citation`——
**只标记不压制**，法条节选文档仍计入命中，是否算误报由人判断。

**状态要看清**：`complete` 才能说"没有命中"；`partial` 只能说"已检测部分"；`failed` 表示无法判断。
`failed_docs`（读取失败）、`unparsed_docs`（无可读正文）、`image_docs`（含**读不到文字**的图片，
看 `blind_images` 张数）
都是「没查到 ≠ 没问题」，不能算进低风险。

**报告**：HTML，分「按文档 / 按敏感词 / 语义线索 / 未完成检测与图片盲区」四区，
文件名带扫描范围，不同范围不互相覆盖。

## 卸载

移除 Bundle 后，提供者与技能一并注销：

```text
dsh plugin remove dsh-docchain
```

（或 `plugin_manager remove_bundle`）。

卸载不会清理本插件写下的内容：`~/.dsh/storages/docchain-config.json` 与 `~/.dsh/.credentials.yaml` 中的 `DOCCHAIN_API_KEY__*` 条目会保留，需要手动删除。

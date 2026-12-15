---
name: docchain-kg
description: DocChain 知识图谱。全部走 DocChain API（无需 Neo4j 密码）：查本体结构（schema）、执行 Cypher（cypher）、写操作（本体/实体/关系增删）。
whenToUse: 用户问及 DocChain 知识图谱、实体/关系、图谱节点、本体、Neo4j，或需要新增/编辑/删除图谱节点与关系时使用。
---

# DocChain 知识图谱

操作说明、参数表一律以 6 个工具 `docchain_kg_*` 自身的 description 与 schema 为准，本文件**只写工具表达不了的纪律与图谱常识**。

## 图谱结构

- 事实知识图谱在数据库 `neo4j`：核心标签 `Document`（含 name/topic_id/doc_id）、`Entity`、`ontology`，关系 `CONTAINS`（Document → 实体/表格行节点）。
- 每个主题另有一个文档地图库 `docchaintopic{topic_id}`。
- 本体节点用标签 `:ontology`，实体节点用标签 `:Entity`；关系（本体/实体）都用业务名作 Neo4j 关系类型。落库形态由后端负责，插件侧只传业务名与 id。

## 硬性纪律

1. **禁止使用后端自动抽取接口 `generate_kg_by_content`（及 extract / query-status）**：该能力抽取质量差、不可控，本项目已弃用。知识图谱抽取一律由 AI 读文档后，用 `docchain_kg_upsert_node` + `docchain_kg_upsert_relation` 手动逐实体/关系写入（先查 schema 拿本体，cypher 用于验证）。
2. **`docchain_kg_cypher` 只读**（MATCH/CALL/SHOW…RETURN）。写操作只能走专用工具，**不要用 cypher 工具执行写语句**。
3. **写操作不可撤销，执行前必须先向用户确认**；各写工具会返回生成的 entity_id / relation_id。

## 工作顺序

1. `docchain_kg_schema`（topic_id）—— 先拿本体结构（实体类型 + 关系类型，含属性定义）。
2. `docchain_kg_cypher`（topic_id + cypher）—— 定位实体、查关系、看子图，或任意组合查询（如 `MATCH (n) WHERE n.entity_name CONTAINS '关键字' RETURN n`）。
3. 编辑 / 删除前必须先有 `entity_id` / `relation_id`，不确定就先在第 2 步检索确认。

## 工具边界

- **列文档不属于图谱能力**：用文档工具 `docchain_doc_search` / `docchain_filename_search`，不要用图谱工具去翻文档。
- 节点属性里的 `embedding`（向量）和 `origin_json`（原始 JSON）会被读工具自动跳过，避免刷屏。
- 单次返回行数受 `maxRecords`（默认 50）限制。
- schema / cypher / 写操作按 `topic_id` 路由到主题库（`docchaintopic{topic_id}`）。

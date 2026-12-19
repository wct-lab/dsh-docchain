/**
 * Native DSH tools for the three core docchain capabilities.
 *
 * Each tool runs the SAME code the CLI scripts run: the host half requires the
 * script modules and calls their exported compute functions in-process, so
 * there is exactly one implementation per capability and a tool result can
 * never drift from a `node scripts/...` run. Nothing here spawns a process.
 *
 * Service resolution is delegated to the caller (`resolveServiceConfig`) so
 * this module stays free of the plugin's Config and credential internals.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { defineTool, registerTools, withAbort } from './define.js';
import { sensitiveScanTool } from './sensitive.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, '..', '..');
const require = createRequire(import.meta.url);

/** The skill scripts are CommonJS (each ships `{"type":"commonjs"}`). */
const docSearch = require(path.join(packageRoot, 'skills', 'docchain-doc-search', 'scripts', 'doc_search.js'));
// 已迁到本文件的：docchain_topic_info、docchain_filename_search、docchain_upload。
// docchain_content_search。
const metaSearch = require(path.join(packageRoot, 'skills', 'docchain-meta-search', 'scripts', 'query_meta_field.js'));
const imageSearch = require(path.join(packageRoot, 'skills', 'docchain-image-search', 'scripts', 'image_search.js'));
const imageDescribe = require(path.join(packageRoot, 'skills', 'docchain-image-describe', 'scripts', 'describe_images.js'));
const doc2markdown = require(path.join(packageRoot, 'skills', 'doc2markdown', 'scripts', 'doc2markdown.js'));

// Take the caps from the script module so a tool call and a CLI run clamp
// identically instead of drifting apart over time.
const MAX_LINES_CAP = docSearch.MAX_LINES_CAP ?? 2000;
const KEYWORD_RESULT_CAP = docSearch.KEYWORD_RESULT_CAP ?? 100;

/**
 * A business failure the tool layer reports as `{ok:false, error, message}`.
 * Mirrors `DocchainError` in the script modules so both paths speak one
 * vocabulary; this local class exists because the scripts' class instances are
 * only known to the scripts.
 */
class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
  }
}

/**
 * Clamp an integer argument into a range, using the default when absent.
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 */
function clampInt(value, fallback, min, max) {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.min(Math.max(n, min), max);
}

/** Normalize an id list argument to a positive integer array (or null). */
function idList(value) {
  if (!Array.isArray(value)) return null;
  const ids = value
    .map((item) => (typeof item === 'number' ? item : Number(item)))
    .filter((item) => Number.isInteger(item) && item > 0);
  return ids.length ? ids : null;
}

/** Normalize a keyword list argument to trimmed non-empty strings. */
function keywordList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item).trim()).filter(Boolean);
}

/**
 * Resolve service config for one call.
 * @param {() => Promise<{docchain_url: string, docchain_api_key: string}>} resolve
 * @returns {Promise<{docchain_url: string, docchain_api_key: string}>}
 */
async function serviceConfig(resolve) {
  const config = await resolve();
  if (!config || !config.docchain_url || !config.docchain_api_key) {
    throw new ToolError(
      'CONFIG',
      'docchain 服务地址或 API Key 未配置：请在 dsh-docchain 插件配置页选择环境并填入凭据，或设置 DOCCHAIN_URL / DOCCHAIN_API_KEY 环境变量。',
    );
  }
  return config;
}

// === 新增：运行时动态模型绑定与能力校验 ===
// 从一个事件对象里取出 { provider, model }。形状在不同版本间不一致，
// 按从具体到通用依次退让，取第一个真正带模型名的；都没有就返回null。
// 注意不能用?? 串起来：空对象也null"，会把后面的候选整个短路掉。
function pickModelFromEvent(event) {
  const candidates = [
    event?.target?.data, // 某些版本把载荷放在target 。
        event?.data,         // 实测结构：顶层直接是 data
    event?.target,
    event,
  ];
  for (const data of candidates) {
    const model = data?.model;
    if (typeof model === 'string' && model.trim()) {
      return { model: model.trim(), provider: data?.provider };
    }
  }
  return null;
}

async function getCurrentSessionModel(exec) {
  const agent = exec?.agent;
  if (!agent) return null;
  try {
    // exec.ctx 在工具执行上下文里并不存在（实测 exec 的键里没有ctx。
    // 直接访问会抛 TypeError: Cannot read properties of undefined (reading 'get')）。
    // 会话查询服务可能挂在 exec、agent agent.ctx 上，逐层找，都拿不到就    // 返回 null —调用方据此跳过能力校验，不把用户误判成选错模型。
    const holders = [exec, agent, agent?.ctx, exec?.ctx];
    let sessionQuery = null;
    for (const holder of holders) {
      if (!holder) continue;
      const candidate =
        typeof holder.get === 'function' ? holder.get('sessionQuery') : undefined;
      if (candidate && typeof candidate.listEvents === 'function') {
        sessionQuery = candidate;
        break;
      }
      const direct = holder.sessionQuery;
      if (direct && typeof direct.listEvents === 'function') {
        sessionQuery = direct;
        break;
      }
    }
    if (!sessionQuery) return null;

    const events = await sessionQuery.listEvents(agent.id);
    const ctxEvent = [...events].reverse().find(e => e.type === 'request/context');
    if (!ctxEvent) return null;

    // listEvents 给的是摘要，readEvent 才是完整事件。实测readEvent 直接返回
    // { type, seq, time, data: { provider, model } }，没有target 包裹。
    // readEvent 出错时不影响结论：摘要里通常已经常model，退回去用它。
    let full;
    try {
      full = await sessionQuery.readEvent({ sessionId: agent.id, seq: ctxEvent.seq });
    } catch {
      full = undefined;
    }

    return pickModelFromEvent(full) ?? pickModelFromEvent(ctxEvent);
  } catch {
    return null;
  }
}

// 视觉模型候选，按综合能力排序。弹窗按这个顺序展示，复核撞车时也从这里挑。
// 单一来源放在 describe_images.js（配置docchain_vision_candidates 也走那里），
// 这里只是拿不到脚本导出时的兜底。顺序依据见 describe_images.js 的实测记录。
const PREFERRED_VISION_MODELS = imageDescribe.DEFAULT_VISION_CANDIDATES ?? [
  'g-doubao-seed-2.1-pro',
  'g-doubao-seed-2.1-turbo',
  'g-qwen3.8-max',
  'g-hy4',
  'local-qwen3.8-27b',
];

/**
 * 把网关给的模型描述压成一句话。
 *
 * 网关原文（实测）。
 *   `支持能力：深度思考、文本生成,工具调用,图片理解 对应模型【qwen3-vl-plus-2025-09-23】，
 *    Qwen3系列视觉理解模型，实现思考模式和非思考模式的有效融合，在视觉感知与识别能力大幅提升，
 *    视觉理解能力最强，思考模式默认关闭
 *
 * 这段话在弹窗里有两个问题：① 太长，一个选项占三行，五个选项就看不全。
 *   前半截是「所有模型都一样的模板」（「支持能力：深度思考、文本生成,工具调用,图片理解」），
 * 全是噪音，真正的区别在后半句。
 *
 * 所以：去掉「支持能力：」前缀和「对应模型【…」这些模板，只留真正描述这个模型的那句话。
 *
 * @param {string} raw 网关给的 model_desc
 * @returns {string} 一句话描述（可能为空）
 */
function summarizeModelDesc(raw) {
  let text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  // 去掉"支持能力：这段模板前缀（一直到"对应模型"为止）。
  // 注意这里用的是惰性匹配到"对应模型"这个锚点，不能写成`[^对]*` —。
  // 能力清单本身就可能含"字，那样会提前截断。
  text = text.replace(/^支持能力[:：][\s\S]*?对应模型/u, '').trim();
  // 去掉"对应模型【…整段（含括号里的具体版本号—选项名已经是模型名，版本号是噪音。
  text = text.replace(/对应模型\s*【[^】]*】/gu, '').trim();
  // 万一只剩一个无主的【…】，一并去掉
  text = text.replace(/^【[^】]*】/u, '').trim();
  // 清掉残留的分隔标点
  text = text.replace(/^[、。；;\s]+/u, '').trim();
  if (!text) return '';
  // 只剩模板残留时视为空
  if (/^(支持能力|模型|对应模型)[:：]?$/u.test(text)) return '';
  // 取第一句（到第一个句号为止），再兜底按长度截断
  const firstSentence = text.split(/[。；;]/u)[0].trim();
  const out = (firstSentence || text).replace(/^[、\s]+/u, '').trim();
  if (!out) return '';
  return out.length > 42 ? `${out.slice(0, 41)}…` : out;
}

/**
 * 模型名里能认出这是个视觉模型的特征词。
 *
 * **只有网关不返回** `is_vision` 字段时才用得上 —— 各家云厂商的 `/v1/models`
 * 通常只有一个`id`（实测豆包官方、OpenAI 官方都是这样），没有能力标记。
 * 这时只能按名字猜。
 *
 * 命中任一即视为视觉模型。宁可漏认（少列几个，用户还能自由输入）。
 * 也不要把纯文本模型列进去 —选了它只会报错。
 */
const VISION_NAME_HINTS = [
  /vision/i,
  /\bvl\b/i,
  /-vl-/i,
  /multimodal/i,
  /omni/i,
  /多模态/,
  /glm-?4\.?[56]?v/i,
  // 豆包 2.x 系列默认就是多模态，名字里不带vision 字样.x 要带 vision 才算。
  /doubao-.*(2\.[01]|seed-2)/i,
  /gpt-4(o|\.1|\.5)?/i,
  /claude-3|claude-4/i,
  /gemini/i,
  /qwen.*vl/i,
];

/** 看名字能不能认出是视觉模型。 */
function looksLikeVisionModel(id) {
  const name = String(id || '');
  return VISION_NAME_HINTS.some((re) => re.test(name));
}

/**
 * 拉取网关的视觉模型清单。
 *
 * **必须能适应「别人的网关」**：外部用户在 DSH 里接自己的模型 Key（比如豆包官方 API），
 * 他们的模型名跟我们网关上的一套完全不同 —— `g-doubao-seed-2.1-pro`、`g-gpt-5.6-sol`
 * 这些带 `g-` 的是我们网关的别名，对方一个都没有。
 * 早先的实现只认 `is_vision=1`，遇到这种网关就返回空清单，弹窗里一个模型都列不出来。
 *
 * 现在的口径：
 *   1. **有 `is_vision` 字段以它为准**（权威，别猜）；
 *   2. 没有该字段按模型名特征词猜（见 VISION_NAME_HINTS）；
 *   3. 排序：先按 PREFERRED_VISION_MODELS 里出现的位置；**清单里的一个都没命中时**，
 *      直接用网关返回的顺序 —— 让外部用户看到的是**自己网关上真有的模型**。
 *
 * @returns {Promise<{models: Array<{id: string, desc: string}>, matchedPreferred: boolean}>}
 */
async function listVisionModelsDetailed(baseUrl, apiKey) {
  try {
    const res = await fetch(`${baseUrl}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!res.ok) return { models: [], matchedPreferred: false };
    const payload = await res.json();
    const models = Array.isArray(payload) ? payload : (payload?.data ?? []);
    if (!Array.isArray(models)) return { models: [], matchedPreferred: false };
    const vision = [];
    for (const m of models) {
      const id = m?.id;
      if (typeof id !== 'string' || !id.trim()) continue;
      // 网关抖33 DocChain 知识库应用也标成了is_vision=1（实测）。
      // 它们不是能读图的大模型，选中只会报错，所以按 is_docchain 剔掉。
      if (m.is_docchain === 1 || m.is_docchain === '1' || m.is_docchain === true) continue;
      // 有能力标记时以标记为准；没标记才按名字猜。
      const hasFlag = m.is_vision !== undefined && m.is_vision !== null;
      const isVision = hasFlag
        ? m.is_vision === 1 || m.is_vision === '1' || m.is_vision === true
        : looksLikeVisionModel(id);
      if (!isVision) continue;
      vision.push({ id, desc: String(m.model_desc ?? m.desc ?? '') });
    }
    const rank = (id) => {
      const i = PREFERRED_VISION_MODELS.indexOf(id);
      return i === -1 ? PREFERRED_VISION_MODELS.length : i;
    };
    const matchedPreferred = vision.some((m) => rank(m.id) < PREFERRED_VISION_MODELS.length);
    vision.sort((a, b) => {
      const d = rank(a.id) - rank(b.id);
      return d !== 0 ? d : a.id.localeCompare(b.id);
    });
    return { models: vision, matchedPreferred };
  } catch {
    return { models: [], matchedPreferred: false };
  }
}

/** 兼容旧签名的薄封装：只要清单。 */
async function listVisionModels(baseUrl, apiKey) {
  const { models } = await listVisionModelsDetailed(baseUrl, apiKey);
  return models;
}

/**
 * 当前模型读不了图时，让用户从视觉模型清单里挑一个。
 *
 *   · scheme A：只对这一次调用生效，不改对话模型的设置 —— 控制权留在人手上。
 * 返回 { model, fromList }：fromList=true 表示从过滤过的清单里点选，
 * 名字可信；false 表示用户自由输入，调用方还要校验它能不能读图。
 * 用户没选或无法提问时返回null（调用方据此报错退出）。
 */
async function askUserForVisionModel(exec, { currentModel, baseUrl, apiKey }) {
  const agent = exec?.agent;
  if (!agent) return null;
  // userQuestions 可能挂在 exec agent 上，逐层找。
  let userQuestions = null;
  for (const holder of [exec, agent, agent?.ctx, exec?.ctx]) {
    if (!holder) continue;
    const candidate = typeof holder.get === 'function' ? holder.get('userQuestions') : undefined;
    if (candidate && typeof candidate.ask === 'function') {
      userQuestions = candidate;
      break;
    }
    const direct = holder.userQuestions;
    if (direct && typeof direct.ask === 'function') {
      userQuestions = direct;
      break;
    }
  }
  if (!userQuestions) return null;

  const { models, matchedPreferred } = await listVisionModelsDetailed(baseUrl, apiKey);

  // **拿不到任何可用视觉模型就不弹窗，直接报错**
  //
  // 这条是用户定下的口径：如果当前使用的账号 / API key **根本没有**能读图的模型
  // （典型场景：用的是DeepSeek 账号，它只有纯文本模型），弹窗列出什么都跑不通。
  // 列我们自己网关那套名字，用户点了404；列他的纯文本模型，选中照样读不了图。
  // 与其让用户白点一次再撞墙，不如当场告诉他该换 Key。
  //
  // "清单为空"（账号下确实没有视觉模型）与"拉不到清单（网络/ 地址 / Key 无效。
  // 合并成同一条提示—两种情况下用户要做的事完全一样：换一个带视觉模型的API key。
  if (models.length === 0) {
    throw new ToolError(
      'NO_VISION_MODEL',
      '当前没有可使用的视觉模型，请更换 API key 选择可使用的视觉模型。\n' +
        '（图片描述需要能读图的模型。若你当前用的是纯文本模型账号，请换成带视觉模型的API key。' +
        '也可以直接在对话模型下拉里选择一个能读图的模型。）',
    );
  }

  // 只列 5 个。
  // 早先切8 个，还在说明里写"另有 N 个未列出" —那段话占一行、又不提供任何可操作信息。
  // 用户既不能从这里看到那些模型，也不能选，只是多了一行噪音。删掉说明，精简5 个。
  const MAX_OPTIONS = 5;
  const shown = models.slice(0, MAX_OPTIONS);

  // 提示语要分情况：外部用户接自己的模型 Key 时，我们那套候选名他一个都没有。
  // 这时候弹窗列的是**他自己的模型网关上**的模型，得让他知道这点，否则他会以为怎么跟文档写的不一样。
  const headerNote = matchedPreferred ? '' : '（下面是**你自己的模型网关上**可用的视觉模型）';

  try {
    const answer = await userQuestions.ask({
      agent,
      questions: [
        {
          id: 'vision-model',
          header: '需要视觉模型',
          question:
            `当前对话模型 ${currentModel} 不支持读图，请选择一个视觉模型完成本次图片描述（只对这次调用生效，不会改动你的对话模型）` +
            headerNote,
          options: shown.map((m) => ({
            label: m.id,
            // 描述压成一句话：网关原文有"支持能力：这类所有模型通用的模板前缀。
            // 一条占三四行，五个选项根本看不全。真正的区别在后半句，只留那半句。
            description: summarizeModelDesc(m.desc) || undefined,
          })),
        },
      ],
    });
    const picked = Array.isArray(answer?.answers)
      ? answer.answers.find((a) => a && a.id === 'vision-model')
      : undefined;
    const fromList = Array.isArray(picked?.selected) && picked.selected[0];
    const custom = typeof picked?.custom === 'string' ? picked.custom.trim() : '';
    // 从列表里点的选项来自 is_vision=1 的清单，可信；自由输入的名字没经过任何过滤，
    // 用户可能手打一个纯文本模型，交给调用方二次校验。
    if (typeof fromList === 'string' && fromList.trim()) {
      return { model: fromList.trim(), fromList: true };
    }
    if (custom) return { model: custom, fromList: false };
    return null;
  } catch {
    return null;
  }
}

// 返回三态：true=支持图片 / false=确定不支持/ null=查不到（网络、限流、模型不在清单里）。
// null 必须单独处理：不能当成false，否则网关一限流就把用户误报成模型不支持图片。
async function isModelVision(modelId, baseUrl, apiKey) {
  if (!modelId) return null;
  try {
    const res = await fetch(`${baseUrl}/models`, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${apiKey}` }
    });
    // 429/5xx 时网关返回{ error: ... } 而不是模型清单，此时结论未知。
    if (!res.ok) return null;
    const payload = await res.json();
    // OpenAI 兼容 /models 返回 { data: [...] }；也兼容直接返回数组的网关。
    const models = Array.isArray(payload) ? payload : (payload?.data ?? []);
    if (!Array.isArray(models) || models.length === 0) return null;
    const m = models.find((x) => x?.id === modelId);
    // 清单里没有这个模型（可能是限流导致的截断清单）→ 结论未知，不判死。
    if (!m) return null;
    // DocChain 知识库应用被网关一并标成is_vision=1，但它们不是能读图的大模型。
    if (m.is_docchain === 1 || m.is_docchain === '1' || m.is_docchain === true) return false;
    // is_vision 是权威字段，只要它明确给出（0 1）就直接采信，不再猜模型名。
    const flag = m.is_vision;
    if (flag === 0 || flag === '0' || flag === false) return false;
    if (flag === 1 || flag === '1' || flag === true) return true;
    // 只有网关没给该字段时才退回文本判断，避免误放行纯文本模型。
    const desc = `${m.model_desc ?? ''} ${m.desc ?? ''}`;
    if (desc.includes('图片理解')) return true;
    if (/(vision|vl)[-_]/i.test(m.id)) return true;
    return false;
  } catch {
    return null;
  }
}
// === 结束新增 ===

/**
 * 把 md 正文切成指定行区间，返回与查重报告同一套口径的文本。
 *
 * 与脚本版 `docSearch.readContent` 的差别只有一处：**清洗规则改用 cleanQuote**。
 * 这样 `same as left`、`|----|` 这类 docx 转换残留不会再出现在正文里，
 * 用户拿它核对查重报告时，两边的字面是一致的。
 *
 * 分页语义保持不变：`offset` / `max_lines` / `total_lines` / `next_offset
 * 仍按行号计，续读方式不变。
 *
 * @param {{docchain_url: string, docchain_api_key: string}} config
 * @param {number} docId
 * @param {number} offset
 * @param {number} maxLines
 * @returns {Promise<object>}
 */
async function runReadContentMerged(config, docId, offset, maxLines) {
  const detail = await assertDocExists(config, docId);

  let merged;
  try {
    merged = await fetchDocLinesMerged(config, docId);
  } catch (error) {
    // 空文档/ 未转换完成在服务端表现为 500，对"读正文这个动作来说等价于没内容。
    if (error instanceof ToolError && error.code === 'SERVER_ERROR' && /HTTP 5\d\d/.test(error.message)) {
      throw new ToolError('NOT_FOUND', `文档 ${docId} 无法读取正文（可能是空文档或尚未转换）`);
    }
    throw error;
  }

  const { lines, totalLines } = merged;
  const start = Math.min(offset, totalLines);
  const end = Math.min(start + maxLines, totalLines);
  const chunk = lines.slice(start, end);
  const nextOffset = end < totalLines ? end : null;

  let topicName = '';
  if (detail.topic_id) {
    try {
      const res = await fetch(`${String(config.docchain_url).replace(/\/+$/, '')}/v1/topic/info?topic_id=${detail.topic_id}`, {
        headers: config.docchain_api_key ? { 'X-Api-Key': config.docchain_api_key } : {},
      });
      if (res.ok) {
        const payload = await res.json();
        const info = payload && payload.data ? payload.data : payload;
        topicName = (info && info.name) || '';
      }
    } catch {
      /* 主题名只是装饰，取不到就算了 */
    }
  }

  return {
    ok: true,
    mode: 'content',
    doc_id: detail.doc_id,
    name: detail.name,
    topic_id: detail.topic_id,
    topic_name: topicName,
    offset: start,
    max_lines: maxLines,
    total_lines: totalLines,
    returned_lines: chunk.length,
    truncated: nextOffset !== null,
    next_offset: nextOffset,
    text: chunk.join('\n'),
  };
}

const docSearchTool = (resolveServiceConfig) =>
  defineTool({
    name: 'docchain_doc_search',
    description:
      '定位 docchain 文档并按需读取正文。按 doc_id（一个或多个）或文档名称关键字找到是哪个文档，返回名称、所属主题、页数、大小、状态 content=true 时读取指定文档的正文（分段返回，用 next_offset 续读）。注意：这是按 doc_id / 文档名定位文档，不是按文档正文内容关键字搜索（那用 docchain_content_search）；要限定主题范围按文件名找（那用 docchain_filename_search）。',
    parameters: {
      type: 'object',
      properties: {
        doc_ids: {
          type: 'array',
          items: { type: 'integer' },
          description: '文档 ID 列表，可多个。与 keyword 二选一。',
        },
        keyword: {
          type: 'string',
          description: '文档名称关键字，全库跨主题匹配。与 doc_ids 二选一。',
        },
        topic_ids: {
          type: 'array',
          items: { type: 'integer' },
          description: '可选：按主题ID 过滤结果（keyword 模式生效）。',
        },
        content: {
          type: 'boolean',
          description: '读取正文；只允许搭配 1 个 doc_id。默认 false。',
        },
        offset: {
          type: 'integer',
          description: '读取正文的起始行号，默认 0；续读时填上一次返回的 next_offset。',
        },
        max_lines: {
          type: 'integer',
          description: '每次读取的最大行数，默认 2000，上限2000。',
        },
        size: {
          type: 'integer',
          description: 'keyword 模式返回条数上限，默认200，上限100。',
        },
      },
      additionalProperties: false,
    },
    concurrencySafe: () => true,
    async run(args, exec) {
      const config = await serviceConfig(resolveServiceConfig);
      const docIds = idList(args.doc_ids);
      const hasKeyword = typeof args.keyword === 'string' && args.keyword.trim() !== '';

      if (docIds && hasKeyword) {
        throw new ToolError('CONFIG', 'doc_ids 与 keyword 只能二选一');
      }
      if (!docIds && !hasKeyword) {
        throw new ToolError('CONFIG', '必须提供 doc_ids 或 keyword 之一');
      }
      if (args.content && (!docIds || docIds.length !== 1)) {
        throw new ToolError('CONFIG', 'content 读取正文时只允许指定 1 个 doc_id');
      }

      const maxLines = clampInt(args.max_lines, 2000, 1, MAX_LINES_CAP);
      const offset = clampInt(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);

      if (args.content) {
        return withAbort(
          runReadContentMerged(config, docIds[0], offset, maxLines),
          exec?.signal,
        );
      }
      if (hasKeyword) {
        const size = clampInt(args.size, 200, 1, KEYWORD_RESULT_CAP);
        return withAbort(docSearch.searchByKeyword(config, args.keyword.trim(), idList(args.topic_ids), size), exec?.signal);
      }
      return withAbort(docSearch.listDetails(config, docIds), exec?.signal);
    },
  });

// === 正文内容搜索（实现在本文件，scripts 只留薄壳==
//
// 原脚本487 行里 271 行（56%）是 CLI 脚手架。业务是「POST 关键词按文档分组归一化」
/** 在文档正文里搜关键词，返回按文档分组的结果。 */
async function searchInDoc(config, { docIds, topicIds, keywords, operator, limit }) {
  const base = String(config.docchain_url).replace(/\/+$/, '');
  const body = { keywords, operator, limit };
  if (docIds) body.doc_ids = docIds;
  if (topicIds) body.topic_ids = topicIds;

  let res;
  try {
    res = await fetch(`${base}/v1/skills/search_in_doc_content`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.docchain_api_key ? { 'X-Api-Key': config.docchain_api_key } : {}),
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new ToolError('SERVER_ERROR', `网络错误${error?.message ?? error}`);
  }
  if (res.status === 401 || res.status === 403) throw new ToolError('NO_PERMISSION', '无权限访问文档或主题');
  if (res.status >= 500) throw new ToolError('SERVER_ERROR', `服务端错误（HTTP ${res.status}）`);
  if (!res.ok) throw new ToolError('SERVER_ERROR', `API 请求失败：HTTP ${res.status}`);
  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new ToolError('SERVER_ERROR', '搜索结果返回的不是JSON');
  }
  if (payload && payload.success === false) {
    throw new ToolError('SERVER_ERROR', `API请求失败: ${payload.err || '未知错误'}`);
  }
  return payload;
}

/** 归一化成给模型看的形状：按文档分组，只留行号与行内容。 */
function buildContentPayload(data) {
  const documents = (data.results || []).map((result) => ({
    doc_id: result.doc_id ?? null,
    doc_name: result.doc_name || '',
    topic_id: result.topic_id ?? null,
    matches: (result.data || []).map((item) => ({
      line_number: item.line_number,
      line_content: String(item.line_content).trim(),
    })),
  }));
  return {
    ok: true,
    mode: 'content',
    keywords: data.keywords || [],
    operator: data.operator || 'or',
    total: documents.reduce((sum, d) => sum + d.matches.length, 0),
    documents,
  };
}

/** 业务入口：搜索 + 归一化 + 空结果抛 NO_RESULTS。 */
async function runContentSearch(config, params) {
  const data = await searchInDoc(config, params);
  const payload = buildContentPayload(data);
  if (!payload.total) {
    throw new ToolError('NO_RESULTS', `未找到包含${JSON.stringify(payload.keywords)} 的内容`);
  }
  return payload;
}

const contentSearchTool = (resolveServiceConfig) =>
  defineTool({
    name: 'docchain_content_search',
    description:
      '在 docchain 文档正文中搜索关键词,返回命中行的行号与内容按文档分组。必须至少提供 doc_ids 或 topic_ids 之一作为搜索范围。支持or（任一关键词命中）/ and（同时命中）。适用于这个文档里有没有提到 X""哪些文档写了 Y"。注意：本工具搜的是正文内容；按文档名或 doc_id 定位文档用docchain_doc_search。',
    parameters: {
      type: 'object',
      properties: {
        keywords: {
          type: 'array',
          items: { type: 'string' },
          description: '要搜索的关键词列表（必填）。',
        },
        doc_ids: {
          type: 'array',
          items: { type: 'integer' },
          description: '限定搜索的文档ID 列表。与 topic_ids 至少给一个。',
        },
        topic_ids: {
          type: 'array',
          items: { type: 'integer' },
          description: '限定搜索的主题ID 列表。与 doc_ids 至少给一个。',
        },
        operator: {
          type: 'string',
          enum: ['or', 'and'],
          description: '关键词之间的逻辑关系，默认or。',
        },
        limit: {
          type: 'integer',
          description: '返回命中条数上限，默认30。',
        },
      },
      required: ['keywords'],
      additionalProperties: false,
    },
    concurrencySafe: () => true,
    async run(args, exec) {
      const config = await serviceConfig(resolveServiceConfig);
      const keywords = keywordList(args.keywords);
      const docIds = idList(args.doc_ids);
      const topicIds = idList(args.topic_ids);

      if (keywords.length === 0) throw new ToolError('CONFIG', 'keywords 不能为空');
      if (!docIds && !topicIds) throw new ToolError('CONFIG', '必须提供 doc_ids 或 topic_ids 之一');
      if (args.operator !== undefined && args.operator !== 'or' && args.operator !== 'and') {
        throw new ToolError('CONFIG', "operator 只能是 'or' 或 'and'");
      }

      const limit = clampInt(args.limit, 30, 1, 1000);
      return withAbort(
        runContentSearch(config, {
          docIds,
          topicIds,
          keywords,
          operator: args.operator ?? 'or',
          limit,
        }),
        exec?.signal,
      );
    },
  });

// === 文档比对 / 查重（非结构化文本去重）===
//
// 服务端唯一可用的比对接口是 `GET /v1/doc/similar`（simhash）：给一个doc_id。
// 返回与它指纹相近的其他文档。它只回答谁和谁相似，不回答"哪一段相似。
// 所以段落定位必须在本机做——用 `/v1/doc/read?read_format=json` 取两侧chunk
// 后逐对比较。
//
// 三条实测硬约束（改这段代码前先读）：
//   1. `page_num` / `positions` / `metadata.pages` 实测恒为 0 或空，报告里
//      **不得出现页码**。
//   2. **chunk 边界由各文档自己决定，绝不可跨文档对齐**：实测 139053 有 11 块。
//      139064 29 块（其中 17 content 为空）。因此配对只能按内容全量交叉
//      匹配，不能按 chunk_id 序号对号入座。
//   3. `search_in_doc_content` 返回的`line_number` **各文档自己的行号**。
//      两侧不能画区间等号，只能分别标注。
//
// simhash 接口的参数行为也都是实测出来的，不是猜的。
//   · `topic_id` 是白名单（传了只在该主题内查），不是排除项；
//   · 结果永不包含查询文档自身。
//   · `size` 是纯上限，负数在服务端会变成"末尾切片"（size=-1 少返回一条）。
//     所以客户端必须报<=0 夹成默认值再发；
//   · doc_id / topic_id 不存在时服务端**静默返回 []**，和"确实没有重复
//     长得一模一样——这两者必须在客户端分开，否则用户会误判"该文档是独一份
/** 相似段落判为"重合"的字面阈值（字符 5-gram 单向重合度）。先只认字面。 */
/*
 * 为什么是 0.5：判定改用overlapOf（以较长一侧为分母）后，短句被长文完整包含
 * 就能拿满分，长度差不再惩罚。代价是对「套话」更敏感 —— 两段都含《操作系统》时。
 * 这类通用表述时容易误配。阈值随之从 0.85 提到 0.5 的等价严格度。
 * 短的一侧至少要有一半的 5-gram 出现在对方文中。
 * 实测 19 到 304 字的长段落，短句被完整包含时 overlap=1.0。
 * 两段只有零散通用词时 overlap < 0.2.5 落在这两者中间。
 */
const SIMILAR_OVERLAP_THRESHOLD = 0.5;
/** 参与比对的段落最短字数；更短的（页码、单字标题、空块）不参检。 */
const SIMILAR_MIN_PARAGRAPH_CHARS = 15;
/**
 * 超长单句被切开时，切口往回找边界的最大回退比例（占目标长度的比例）。
 * 0.3 = 最多回退 30%：再往回退就偏离目标长度太远，宁可硬切。
 */
const SIMILAR_SPLIT_BACKTRACK_RATIO = 0.3;
/**
 * 切分超长单句时可作为切口的位置。
 * 这些字符后面断句不会把词劈开，所以优先切在这里。
 */
const SIMILAR_SPLIT_BOUNDARY = '。！？；，、：,.!?;: \u3000/|<>\n';
/** 默认返回条数（与服务端默认一致）。 */
const SIMILAR_DEFAULT_SIZE = 20;

/**
 * 最大团精算的节点上限。
 *
 * 团枚举最坏是指数级。实测全库最大的候选连通分量是 408 个节点（图片类误判）。
 * 远超这个量级，所以对超过上限的分量*放弃精算来保住可用\
 * 不输出这些组，而不是输出一个自己都解释不了的组。
 * 真实文档的重复团通常只有 20 篇，几十的上限足够。
 */
const SIMILAR_CLIQUE_MAX_NODES = 60;

/**
 * 团枚举的**安全**节点上限。
 *
 * `maximalCliques()` 内部用普通Number 位运算（`1 << i`）表示集合，
 * JS 位运算是 32 位的：达到 32 个节点时 `1 << 32 === 1`，集合会
 * 静默塌陷、算出错误的团。原上限写的是60，属于**必然出错**的配置。
 *
 * 该函数已不在查重主链路上（主路径用并查集连通分量），所以这里不重写
 * 算法，只把上限压回正确范围。若将来要恢复团枚举，必须改用BigInt 位掩码。
 */
const SIMILAR_CLIQUE_SAFE_NODES = 31;

/**
 * 「两篇算重复」的海明距离阈值。
 *
 * 64 位 simhash 的经典取法是 3：实测本库里同一批重复件的距离都在 0
 * 到 2（25676 系列全是 0~2，几份「乙改甲稿」是 3）。再放宽到 4 以上没有意义。
 * 不相干的文档也会被连起来。
 */
const SIMILAR_SIMHASH_THRESHOLD = 3;

/**
 * 服务端simhash 的位数。
 *
 * 实测确定是 64 位：字段是 16 个十六进制字符，且服务端给出的百分比
 * 恒等于`(1 距离/64) × 100`0→100、1→98.44、6.885.31。
 * 91 个样本无一例外）。换算百分比时必须用它，不能写死 32 或 128。
 */
const SIMILAR_SIMHASH_BITS = 64;

/**
 * payload 精简阈值：超过就只回前 N 组概要，完整名单留在报告文件里。
 *
 * 实测全库 1982 组 / 11106 篇，完整 payload 十几 MB。其中大部分内容
 * 模型在聊天里根本不会逐条念——报告文件才是交付物。
 * 这里只留 40 组：够模型概览主要有哪些重复，又不至于撑爆上下文。
 */
const SIMILAR_PAYLOAD_MAX_GROUPS = 40;

/** 成员总数超过它也算大扫描（组不多但单组巨大时同样要精简）。 */
const SIMILAR_PAYLOAD_MAX_DOCS = 3000;

/**
 * 短文本阈值（字节）。低于它的文档，simhash 的 64 位压不住内容差异。
 *
 * 实测依据：库里那批85~91 字节的.txtKB 的录音转写.md。
 * 内容彼此无关却撞同一个指纹。取 200 字节与实测吻合，
 * 且远小于最小的一批真实文档（评分表32KB）。
 */
const SIMILAR_SHORT_DOC_BYTES = 200;

/**
 * 首批试探的条数。小主题一次就够，大主题拿到total 后再按需放大。
 */
const SIMILAR_SIMHASH_BATCH = 1000;

/**
 * `doc/list/pagination` 的单页条数**实测上限就是 100**。
 * 传 200/500/1000 一律返回 0 条（不是报错，是静默空列表）。
 * 所以这个值不能调大，调大等于什么都拿不到。
 */
const SIMILAR_MD5_PAGE_SIZE = 100;

/**
 * `doc/list/pagination` 的翻页上限**实测不带 topic_id 时最多 100 页**。
 * 第 101 页起返回空；带 topic_id 时没有这个限制（4478 篇的主题能翻到第 45 页）。
 ** 因此全库只md5 必须**按主题分片*，不能用全库视图——那样最多只能拿到1 万篇。
 */
const SIMILAR_MD5_MAX_PAGE = 200;

/**
 * 单次请求的条数上限。
 *
 * 实测最大主题 8882 篇，填 10000 能一次取全（`records.length === total`）。
 * 超过这个量没有实测过，也不该有——单主题超过 1 万篇的情况本身罕见。
 */
const SIMILAR_SIMHASH_MAX_BATCH = 20000;
const SIMILAR_MODE_COARSE = 'coarse';
/** 精细对比：逐段比对并生成说明报告（默认）。 */
const SIMILAR_MODE_FINE = 'fine';
/** size 上限。服务端不额外截断，这里只是防止一次拉回过多。 */
const SIMILAR_MAX_SIZE = 200;
/**
 * 全量检索时扫描主题列表的每页条数（服务端上限500）。
 * 实测 2914 个主题分 6 页拉完，约 6 秒。
 */
const SIMILAR_TOPIC_PAGE_SIZE = 500;
/**
 * 全量检索时同时查几个主题。
 * 服务端单主题查询实测 4570ms；并发 8 跑 2914 个主题约 16 秒。
 * 再高会压到服务端（且收益递减），再低会让用户等太久。
 */
const SIMILAR_TOPIC_CONCURRENCY = 8;
/**
 * 全量检索最多扫描多少个主题。
 * 服务端没有全局相似度接口，只能按主题逐个查；主题数增长时必须有止损，
 * 否则一次调用会变成几分钟的扫描。超限时如实告知用户「没扫全」。
 */
const SIMILAR_MAX_TOPIC_SCAN = 5000;
/**
 * 反向补全时拉取文档列表的条数。
 * `/v1/doc/list` 的 size 参数不被严格遵守（实测传 20 也返回全量）。
 * 这里给一个大值确保候选集完整；结果会挂topic_id 过滤，不会全量进内存。
 */
const SIMILAR_DOC_LIST_SIZE = 10000;
/**
 * 最多为多少段做行号反查（每段两侧各一次请求，必须设限）。
 * 实测单次 search_in_doc_content 约 10000ms，限并发 5 处理 60 段约 2 秒；
 * 原20 会让长文档大量段落显示「行号未知」，反查等于白做。
 */
const SIMILAR_MAX_LINE_LOOKUPS = 60;
/** 摘要正文的最短有效字数；清洗后短于此值视为只剩格式残留"。 */
const SIMILAR_MIN_QUOTE_CHARS = 6;

/**
 * 校验主题存在。服务端对不存在的主题返回HTTP 400。
 * 而 simhash 接口遇到它只是静默返回空 —— 所以在查重前必须先挡一道。
 * @param {{docchain_url: string, docchain_api_key: string}} config
 * @param {number} topicId
 */
async function assertTopicExists(config, topicId) {
  const base = String(config.docchain_url).replace(/\/+$/, '');
  let res;
  try {
    res = await fetch(`${base}/v1/topic/info?topic_id=${encodeURIComponent(topicId)}`, {
      headers: config.docchain_api_key ? { 'X-Api-Key': config.docchain_api_key } : {},
    });
  } catch (error) {
    throw new ToolError('SERVER_ERROR', `校验主题失败${error?.message ?? error}`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new ToolError('NO_PERMISSION', `无权限访问主题${topicId}`);
  }
  if (res.status === 400 || res.status === 404) {
    throw new ToolError('NOT_FOUND', `主题 ${topicId} 不存在或无权限`);
  }
  if (!res.ok) {
    throw new ToolError('SERVER_ERROR', `校验主题失败：HTTP ${res.status}`);
  }
}

/**
 * 取主题名称（用于报告里显示这篇文档属于哪个主题"）。
 *
 * 为什么需要单独查：`/v1/doc/filedetail` 只返回`topic_id`，不返回名字。
 * 报告里只显示数字 ID，用户看不出"这两篇是不是同一个主题、是不是跨主题命中。
 *
 * 失败一律返回null*不抛错*）：主题名只是展示信息，
 * 不能因为查不到名字就让整个查重失败。
 *
 * @param {{docchain_url: string, docchain_api_key: string}} config
 * @param {number} topicId
 * @param {Map<number,string|null>} [cache] 同一次调用里避免重复请求
 * @returns {Promise<string|null>}
 */
async function fetchTopicName(config, topicId, cache = null) {
  const id = Number(topicId);
  if (!Number.isInteger(id) || id <= 0) return null;
  if (cache && cache.has(id)) return cache.get(id);
  const base = String(config.docchain_url).replace(/\/+$/, '');
  let name = null;
  try {
    const res = await fetch(`${base}/v1/topic/info?topic_id=${encodeURIComponent(id)}`, {
      headers: config.docchain_api_key ? { 'X-Api-Key': config.docchain_api_key } : {},
    });
    if (res.ok) {
      const payload = await res.json();
      const data = payload?.data ?? payload;
      if (data && typeof data.name === 'string' && data.name.trim()) name = data.name.trim();
    }
  } catch {
    name = null;
  }
  if (cache) cache.set(id, name);
  return name;
}

/**
 * 调一次simhash 相似文档接口。错误分层与 searchInDoc 保持一致。
 * @param {{docchain_url: string, docchain_api_key: string}} config
 * @param {{docId: number, topicId?: number|null, size?: number}} params
 * @returns {Promise<Array>} 原始 data 数组
 */
async function similarDocs(config, { docId, topicId = null, size = SIMILAR_DEFAULT_SIZE } = {}) {
  const base = String(config.docchain_url).replace(/\/+$/, '');
  const params = new URLSearchParams({ doc_id: String(docId) });
  // topic_id === 0 与服务端"不传"同义，直接不发，避免歧义。
  if (topicId && topicId > 0) params.set('topic_id', String(topicId));
  if (size && size > 0) params.set('size', String(size));

  let res;
  try {
    res = await fetch(`${base}/v1/doc/similar?${params.toString()}`, {
      headers: config.docchain_api_key ? { 'X-Api-Key': config.docchain_api_key } : {},
    });
  } catch (error) {
    throw new ToolError('SERVER_ERROR', `网络错误${error?.message ?? error}`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new ToolError('NO_PERMISSION', '无权限访问文档或主题');
  }
  if (res.status === 422) {
    throw new ToolError('CONFIG', '参数不合法（HTTP 422）：doc_id 必须是正整数');
  }
  if (res.status >= 500) throw new ToolError('SERVER_ERROR', `服务端错误（HTTP ${res.status}）`);
  if (!res.ok) throw new ToolError('SERVER_ERROR', `API 请求失败：HTTP ${res.status}`);

  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new ToolError('SERVER_ERROR', '相似文档接口返回的不是JSON');
  }
  if (payload && payload.success === false) {
    throw new ToolError('SERVER_ERROR', `API请求失败: ${payload.err || '未知错误'}`);
  }
  return Array.isArray(payload?.data) ? payload.data : [];
}

/**
 * 全量检索：不指定主题时，遍历所有主题分别查 simhash，再合并去重。
 *
 * 为什么必须这样做：服务端**没有**「全局相似度接口」。实测 `topic_id` 不传或传
 * 0 都只返回一条（几乎等于没查）；传 -1 返回空；传了主题才有意义。
 * 限定在文档自身所属主题同样不可行 —— 实测 125676 在 topic 10904 下只能查到 9 篇，全量遍历能查到 10 篇，少的 9.docx 恰好就在 10904 这个主题里却单查查不到。所以用户没说主题，就等于用户不知道重复文档在哪个主题下。
 * 此时任何收窄范围的默认值都会漏查。
 *
 * @param {{docchain_url: string, docchain_api_key: string}} config
 * @param {{docId: number, size?: number, onProgress?: Function}} params
 * @returns {Promise<{items: Array, topicCount: number, scannedTopics: number, truncated: boolean}>}
 */
async function scanAllTopics(config, { docId, size = SIMILAR_DEFAULT_SIZE, onProgress = null, topics = null } = {}) {
  // 先把主题列表拉全。拉不全的话"全量"就是假的，宁可报错也不静默少扫。
  //    调用方可能已并行拉好（省一次等待），没给就自己拉。
  const list = topics || await fetchAllTopics(config);
  const reportedTotal = list.reportedTotal;
  const allTopics = list.topics;
  if (allTopics.length === 0) {
    throw new ToolError('SERVER_ERROR', '主题列表为空，无法做全量检索');
  }

  const truncated = allTopics.length > SIMILAR_MAX_TOPIC_SCAN;
  const scanList = truncated ? allTopics.slice(0, SIMILAR_MAX_TOPIC_SCAN) : allTopics;

  // 逐个主题查。单个主题查询失败不能拖垮整次全量检索：
  //    记录失败数，最后如实告诉用户N 个主题没查成"。
  let failedTopics = 0;
  let done = 0;
  const perTopic = await mapWithConcurrency(
    scanList,
    async (topic) => {
      try {
        const data = await similarDocs(config, { docId, topicId: topic.id, size });
        return Array.isArray(data) ? data : [];
      } catch (error) {
        failedTopics += 1;
        return [];
      } finally {
        done += 1;
        if (onProgress && done % 200 === 0) onProgress({ done, total: scanList.length });
      }
    },
    SIMILAR_TOPIC_CONCURRENCY,
  );

  // 合并去重：同一篇文档理论上只会在一个主题下被查到，
  //    按 OCR/重入可能导致同一 doc_id 在多个主题出现，doc_id 保留相似度最高的那条。
  const byDoc = new Map();
  for (const list of perTopic) {
    if (!Array.isArray(list)) continue;
    for (const hit of list) {
      const id = Number(hit?.doc_id) || 0;
      if (!id) continue;
      const existing = byDoc.get(id);
      if (!existing || Number(hit.similarity) > Number(existing.similarity)) {
        byDoc.set(id, hit);
      }
    }
  }

  // 反向补全：服务端的相似度是**单向**的（A→B 有结果，B→A 可能没有）。
  //    实测同时出现两种漏检。
  //      · 125676 正向查不到10.docx，但从10.docx 反查能查到125676。
  //      · 3.docx 在两个方向上都查不到，可它反查时明确报125676 列了出来。
  //    所以只做正向、甚至只反查"已命中的那些"都会稳定漏人。
  //
  //    做法：拿正向命中所在的主题，枚举该主题下的**全部文档**。
  //    逐个反查"它有没有把被查询文档列为相似"。命中即证明这层关系成立
  //    （反查能看到就说明simhash 认为两者相近，哪怕正向没返回）。
  //
  //    成本：只上有正向命中的主题"枚举 + 反查，不是重扫全库；
  //    同一次调用内 doc_id 去重，不会重复查同一篇。
  const reverse = await completeByReverseLookup(config, {
    docId,
    size,
    known: [...byDoc.values()],
    onWarn: (msg) => warnings.push(msg),
  });
  for (const hit of reverse.items) {
    const id = Number(hit?.doc_id) || 0;
    if (!id || byDoc.has(id)) continue;
    byDoc.set(id, hit);
  }

  return {
    items: [...byDoc.values()],
    topicCount: allTopics.length,
    reportedTotal,
    scannedTopics: scanList.length,
    failedTopics,
    truncated,
    reverseAdded: reverse.added,
    reverseProbed: reverse.probed,
    reverseFailed: reverse.failed,
  };
}

/**
 * 反向补全：把"有正向命中的主题"下的全部文档逐个反查。
 * 看它有没有把被查询文档列为相似。
 *
 * 为什么要做：服务端 simhash 结果**单向**，会稳定漏检。实测同一主题下：
 *   · 125676 正向查不到10.docx，但从10.docx 反查能看到125676。
 *   · 3.docx 正反两个方向都查不到，可它反查时明确列出了125676。
 * 只反查已命中的那些"捞不回第 2 种——它压根不在正向结果里。
 * 所以必须枚举主题下的全量文档再逐个验证。
 *
 * 成本控制。
 *   · 只处理**已有正向命中**的主题（没命中的主题不可能有相关文档。
 *     否则它自己就该被正向查到）；
 *   · 单次调用按 doc_id 去重，不重复查同一篇；
 *   · 单篇反查失败只记录，不影响已有结果。
 *
 * @param {object} config
 * @param {{docId: number, size: number, known: Array,
 *          restrictTopics?: number[]|null, onWarn?: Function}} params
 *   restrictTopics：只在这些主题内反查。用户限定了 topic_id 时必须传。
 *   否则会把别的主题的文档也补进来，违背"只查这个主题"的约定。
 * @returns {Promise<{items: Array, added: number, probed: number, failed: number}>}
 */
async function completeByReverseLookup(config, { docId, size, known, restrictTopics = null, onWarn = null }) {
  // 只针对有正向命中的主题。
  const hotTopics = new Set();
  for (const hit of known) {
    const topic = Number(hit?.topic_id) || 0;
    if (topic) hotTopics.add(topic);
  }
  // 限定主题时，即便正向一篇都没命中，也要在这个主题内扫一遍：
  // 服务端可能整批漏掉（实测 topic 10904 正向只回 9 篇）。
  // 这时"没有命中"不等于没有重复"。
  const restrict = Array.isArray(restrictTopics) && restrictTopics.length
    ? new Set(restrictTopics.map(Number))
    : null;
  if (restrict) {
    for (const t of restrict) hotTopics.add(t);
  }
  if (hotTopics.size === 0) return { items: [], added: 0, probed: 0, failed: 0 };

  // 枚举这些主题下的全部文档，作为反查候选。
  const candidates = new Map(); // doc_id -> { topic, row }
  for (const topic of hotTopics) {
    let rows = [];
    try {
      rows = await listDocsInTopic(config, topic);
    } catch {
      continue; // 枚举失败就退回只反查已知命中
    }
    for (const row of rows) {
      const id = Number(row?.id) || 0;
      if (id && id !== Number(docId) && !candidates.has(id)) candidates.set(id, { topic, row });
    }
  }
  // 枚举不到时至少把已知命中纳入反查范围，不能因为有异常就完全不补。
  for (const hit of known) {
    const id = Number(hit?.doc_id) || 0;
    const topic = Number(hit?.topic_id) || 0;
    if (id && topic && id !== Number(docId) && !candidates.has(id)) {
      candidates.set(id, { topic, row: hit });
    }
  }
  if (candidates.size === 0) return { items: [], added: 0, probed: 0, failed: 0 };

  const hits = [];
  let probed = 0;
  let failed = 0;
  const tasks = [...candidates.entries()];
  await mapWithConcurrency(
    tasks,
    async ([candidateId, { topic }]) => {
      probed += 1;
      try {
        const data = await similarDocs(config, { docId: candidateId, topicId: topic, size });
        // 反查能看到被查询文档，就证明这对关系成立——哪怕正向没返回。
        const queriedRow = (data || []).find((row) => Number(row?.doc_id) === Number(docId));
        if (queriedRow) {
          hits.push({
            candidateId,
            topic,
            data,
            // 该候选在主题文档列表里的自身信息（path 等）。
            // 反查清单里通常不含它自己，没有这个就只剩一个光秃秃doc_id。
            selfRow: candidates.get(candidateId)?.row || null,
            // 服务端返回清单里不含被查询文档自己"，所以拿不到"候选文档的相似度。
            // 但反查方向上有一行的相似度是可信的：它描述的是候被查询这对关系。
            // 这是唯一能拿到真实数值的地方，不用它就只能写 null。
            queriedSimilarity: Number.isFinite(Number(queriedRow.similarity))
              ? Number(queriedRow.similarity)
              : null,
            queriedHamming: Number.isFinite(Number(queriedRow.hamming_distance))
              ? Number(queriedRow.hamming_distance)
              : null,
          });
        }
      } catch {
        failed += 1;
      }
    },
    SIMILAR_TOPIC_CONCURRENCY,
  );

  // 反查证明相关的文档本身才是漏掉的那批。
  //
  // 相似度来源按可信度排序：
  //   候选自己的清单里若包含自己（一般不会），用那行。
  //   否则用反查方向上"被查询文档那行的相似度——它描述的就是这一对的关系。
  //   都没有才null（明确表示服务端未提供"），绝不再0—。
  //      0 在报告里读起来像"完全不相似，而我们恰恰刚证明了它们相似。
  const items = [];
  for (const hit of hits) {
    const selfRow = (hit.data || []).find((row) => Number(row?.doc_id) === Number(hit.candidateId));
    if (selfRow) {
      items.push(selfRow);
      continue;
    }
    items.push({
      doc_id: hit.candidateId,
      topic_id: hit.topic,
      path: String(hit.selfRow?.path || hit.selfRow?.name || ''),
      hamming_distance: hit.queriedHamming,
      similarity: hit.queriedSimilarity,
      mark: 'reverse_only',
    });
  }
  if (failed && onWarn) {
    onWarn(`反向补全时有 ${failed} 篇文档查询失败，可能仍有漏查`);
  }
  return { items, added: items.length, probed, failed };
}

/**
 * 列出一个主题下的全部文档（用于反向补全的候选集）。
 *
 * 为什么不用`search_in_doc_content`：那个接口要关键词，命中受索引限制，
 * 枚举不全（实测同一主题只返回 3 篇，而主题下实际有 15 篇）。
 * `/v1/doc/list` 能拉全量再按 topic_id 过滤，才拿得到完整候选。
 *
 * @param {object} config
 * @param {number} topicId
 * @returns {Promise<Array>}
 */
async function listDocsInTopic(config, topicId) {
  const base = String(config.docchain_url).replace(/\/+$/, '');
  // `topic_id` 在服务端就是过滤条件：带上它 121ms 返回该主题全部文档（实测 20 条且
  // 全部属于该主题）；不带则要拉全库 10000 条再在客户端筛，实测 8.9 秒。
  // 全库扫描会调用本函数上千次，用错写法会把 20 秒变成几小时。
  const url = `${base}/v1/doc/list?page=1&size=${SIMILAR_DOC_LIST_SIZE}&keyword=&topic_id=${encodeURIComponent(topicId)}`;
  let res;
  try {
    res = await fetch(url, {
      headers: config.docchain_api_key ? { 'X-Api-Key': config.docchain_api_key } : {},
    });
  } catch (error) {
    throw new ToolError('SERVER_ERROR', `枚举主题文档失败${error?.message ?? error}`);
  }
  if (!res.ok) throw new ToolError('SERVER_ERROR', `枚举主题文档失败：HTTP ${res.status}`);
  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new ToolError('SERVER_ERROR', '文档列表返回的不是JSON');
  }
  const rows = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
  // 服务端过滤已生效，这里只做兜底：万一某版服务端忽略参数，客户端再筛一次，
  // 避免把别的主题的文档当成这个主题的。
  return rows.filter((row) => Number(row?.topic_id) === Number(topicId));
}

/**
 * 把主题列表翻页拉全。
 * 单独抽出来，是因为runSimilarDocs 要把它和"确认文档存在"并行发出去。
 * @returns {Promise<{topics: Array, reportedTotal: number}>}
 */
async function fetchAllTopics(config) {
  const topics = [];
  let page = 1;
  let reportedTotal = 0;
  while (true) {
    const result = await fetchTopics(config, page, SIMILAR_TOPIC_PAGE_SIZE);
    reportedTotal = result.total || reportedTotal;
    if (!Array.isArray(result.data) || result.data.length === 0) break;
    topics.push(...result.data);
    if (topics.length >= (result.total || 0)) break;
    page += 1;
    // 防御：total 异常大时不要无限翻页。
    if (page > Math.ceil(SIMILAR_MAX_TOPIC_SCAN / SIMILAR_TOPIC_PAGE_SIZE) + 5) break;
  }
  return { topics, reportedTotal };
}

/**
 * 带重试的 GET 请求。
 *
 * 为什么需要：服务端偶尔 5xx（实测读 140160 正文第一次就 500，重试即成功）。
 * 不重试会把临时抖动"直接变成用户看到的错误。
 *
 * 只对**幂等 GET** 的 5xx 与网络错误重试；4xx 一律不重试（参数错就是错）。
 *
 * @param {string} url
 * @param {object} [options] fetch 选项
 * @param {{retries?: number, backoffMs?: number, onRetry?: Function}} [policy]
 * @returns {Promise<{res: Response, retries: number}>}
 */
async function fetchWithRetry(url, options = {}, policy = {}) {
  const retries = Number.isInteger(policy.retries) ? policy.retries : SIMILAR_HTTP_RETRIES;
  const backoffMs = Number.isInteger(policy.backoffMs) ? policy.backoffMs : SIMILAR_HTTP_BACKOFF_MS;
  let attempt = 0;
  let lastError = null;
  while (attempt <= retries) {
    try {
      const res = await fetch(url, options);
      if (res.status >= 500 && attempt < retries) {
        attempt += 1;
        if (policy.onRetry) policy.onRetry({ attempt, reason: `HTTP ${res.status}` });
        await sleepMs(backoffMs * attempt);
        continue;
      }
      return { res, retries: attempt };
    } catch (error) {
      lastError = error;
      if (attempt >= retries) break;
      attempt += 1;
      if (policy.onRetry) policy.onRetry({ attempt, reason: error?.message ?? String(error) });
      await sleepMs(backoffMs * attempt);
    }
  }
  throw lastError || new ToolError('SERVER_ERROR', '请求失败');
}

/**
 * 等待若干毫秒。抽成函数便于测试里替换。
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleepMs(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 取文档正文的 chunk 列表，并剔除不参检的块。
 *
 * 空块是真实存在的（实测 139064 的 29 块里有 17 块 content 为空），
 * 必须显式排除并计数——否则会被当成不相似的段落"污染分母。
 *
 * @param {{docchain_url: string, docchain_api_key: string}} config
 * @param {number} docId
 * @returns {Promise<{chunks: Array<{index:number, chunkId:number, content:string}>, skipped:number}>}
 */
async function fetchDocChunks(config, docId, policy = {}) {
  const base = String(config.docchain_url).replace(/\/+$/, '');
  let res;
  let usedRetries = 0;
  try {
    const out = await fetchWithRetry(
      `${base}/v1/doc/read?doc_id=${encodeURIComponent(docId)}&read_format=json`,
      { headers: config.docchain_api_key ? { 'X-Api-Key': config.docchain_api_key } : {} },
      {
        ...policy,
        onRetry: (info) => {
          usedRetries = info.attempt;
          if (policy.onRetry) policy.onRetry(info);
        },
      },
    );
    res = out.res;
    usedRetries = out.retries;
  } catch (error) {
    throw new ToolError('SERVER_ERROR', `读取文档 ${docId} 正文失败${error?.message ?? error}`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new ToolError('NO_PERMISSION', `无权限读取文档${docId} 的正文`);
  }
  // 5xx 必须报SERVER_ERROR，不能报 NOT_FOUND。
  // 服务端偶500 时（实测 140160 首次读就 500），NOT_FOUND 会让用户
  // 以为文档不存在或内容为空，方向完全错了。
  if (res.status >= 500) {
    throw new ToolError('SERVER_ERROR', `读取文档 ${docId} 正文失败：HTTP ${res.status}`);
  }
  if (!res.ok) throw new ToolError('SERVER_ERROR', `读取正文失败：HTTP ${res.status}`);

  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new ToolError('SERVER_ERROR', '文档正文返回的不是JSON');
  }
  const raw = Array.isArray(payload?.chunks) ? payload.chunks : [];
  const chunks = [];
  let skipped = 0;
  let fromHtml = 0;
  for (const item of raw) {
    const { text, source } = pickChunkText(item);
    if (text.trim().length < SIMILAR_MIN_PARAGRAPH_CHARS) {
      skipped += 1;
      continue;
    }
    if (source === 'html' || source === 'full') fromHtml += 1;
    chunks.push({
      index: chunks.length,
      chunkId: Number(item?.chunk_id) || 0,
      content: text,
      textSource: source,
    });
  }
  return { chunks, skipped, fromHtml };
}

/**
 * 取一篇文档「完整正文」用于报告里的弹层查看。
 *
 * 和 `fetchDocChunks` 的区别：那边是为比对服务的（只挑够长的段落、丢掉空块），
 * 这里要的是**人眼看到的全文**——每个 chunk 的 content / description 都保留，
 * 表格块用 html_content 原文，图片块带上它的 url（调用方再决定是否内嵌原图）。
 *
 * 失败不抛异常：弹层只是锦上添花，读不到某篇不能让整份报告生成失败——
 * 返回 { ok:false, error }，渲染时提示「正文读取失败」。
 *
 * @param {{docchain_url:string, docchain_api_key:string}} config
 * @param {number} docId
 * @returns {Promise<{ok:boolean, blocks:Array<{type:string, text?:string, html?:string, url?:string, page?:number}>, error?:string}>}
 */
async function fetchDocFullContent(config, docId) {
  const base = String(config.docchain_url).replace(/\/+$/, '');
  try {
    const res = await fetch(
      `${base}/v1/doc/read?doc_id=${encodeURIComponent(docId)}&read_format=json`,
      { headers: config.docchain_api_key ? { 'X-Api-Key': config.docchain_api_key } : {} },
    );
    if (!res.ok) return { ok: false, blocks: [], error: `HTTP ${res.status}` };
    let payload;
    try {
      payload = await res.json();
    } catch {
      return { ok: false, blocks: [], error: '返回不是 JSON' };
    }
    const raw = Array.isArray(payload?.chunks) ? payload.chunks : [];
    const blocks = [];
    for (const c of raw) {
      const type = String(c?.type || 'text');
      const page = Number(c?.page_num) || 0;
      const content = typeof c?.content === 'string' ? c.content.trim() : '';
      const desc = typeof c?.description === 'string' ? c.description.trim() : '';
      const html = typeof c?.html_content === 'string' ? c.html_content.trim() : '';
      const url = typeof c?.url === 'string' ? c.url.trim() : '';
      if (type === 'image') {
        blocks.push({ type: 'image', text: desc || content || undefined, url: url || undefined, page });
        continue;
      }
      if (type === 'table' && html) {
        blocks.push({ type: 'table', html, text: content || undefined, page });
        continue;
      }
      const text = content || desc || htmlToText(html);
      if (text) blocks.push({ type: 'text', text, page });
    }
    return { ok: true, blocks };
  } catch (error) {
    return { ok: false, blocks: [], error: error?.message || String(error) };
  }
}

/**
 * 把图片 url 取回并转成 data URI（供报告内嵌原图）。
 *
 * 走 `doc/read?read_format=path&path=<url>`，这条路径实测能拿到图片原始字节。
 * 失败返回 null —— 弹层里那时就只显示图片 url 文本，不影响其余正文。
 *
 * @param {{docchain_url:string, docchain_api_key:string}} config
 * @param {number} docId
 * @param {string} path
 * @returns {Promise<string|null>} `data:image/...;base64,...`
 */
async function fetchDocImageDataUri(config, docId, path) {
  const base = String(config.docchain_url).replace(/\/+$/, '');
  try {
    const res = await fetch(
      `${base}/v1/doc/read?doc_id=${encodeURIComponent(docId)}&read_format=path&path=${encodeURIComponent(path)}`,
      { headers: config.docchain_api_key ? { 'X-Api-Key': config.docchain_api_key } : {} },
    );
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || 'image/png';
    if (!ct.startsWith('image/')) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) return null;
    return `data:${ct};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

/**
 * 取文档的 Markdown 原文（`read_format=md`）。
 *
 * 为什么查重也要给出一条md 读取路径：`docchain_doc_search content=true` 走的
 * 就是这条路，而查重比对走的是 `read_format=json` + htmlToText。两条路对同一份文档渲染出的表格文本不一样（前者留 `|学院|软件学院|`，后者是 `same as left`），
 * 用户拿doc_search 的输出去核对报告，永远对不上。
 *
 * 这里把 md 原文取回来，由调用方用*同一套* cleanQuote 清洗，保证两边读到的
 * 是同一段文字。
 *
 * @param {{docchain_url: string, docchain_api_key: string}} config
 * @param {number} docId
 * @returns {Promise<string>}
 */
async function fetchDocMarkdown(config, docId) {
  const base = String(config.docchain_url).replace(/\/+$/, '');
  let res;
  try {
    res = await fetch(`${base}/v1/doc/read?doc_id=${encodeURIComponent(docId)}&read_format=md`, {
      headers: config.docchain_api_key ? { 'X-Api-Key': config.docchain_api_key } : {},
    });
  } catch (error) {
    throw new ToolError('SERVER_ERROR', `读取文档 ${docId} 正文失败${error?.message ?? error}`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new ToolError('NO_PERMISSION', `无权限读取文档${docId} 的正文`);
  }
  if (res.status >= 500) {
    throw new ToolError('SERVER_ERROR', `读取文档 ${docId} 正文失败：HTTP ${res.status}`);
  }
  if (!res.ok) throw new ToolError('SERVER_ERROR', `读取正文失败：HTTP ${res.status}`);

  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new ToolError('SERVER_ERROR', '文档正文返回的不是JSON');
  }
  // 服务端对 md 直接返回字符串；兼容包一层data 的情况。
  if (typeof payload === 'string') return payload;
  if (typeof payload?.data === 'string') return payload.data;
  return '';
}

/**
 * 按行读文档正文，并用与查重报告相同的 cleanQuote 清洗每一行。
 *
 * 只读 doc_search 用；查重比对仍然走 fetchDocChunks（表格块只有 json 路径能取到文本）。
 *
 * @param {{docchain_url: string, docchain_api_key: string}} config
 * @param {number} docId
 * @returns {Promise<{lines: string[], rawLines: string[], totalLines: number}>}
 */
async function fetchDocLinesMerged(config, docId) {
  const markdown = await fetchDocMarkdown(config, docId);
  const rawLines = markdown.split('\n');
  const lines = rawLines.map((line) => cleanQuote(line));
  return { lines, rawLines, totalLines: rawLines.length };
}

/**
 * 把服务端的html_content 转成可比对的纯文本。
 *
 * 为什么必须有这一步：文档里的**表格**在 read_format=json 下 content 是空串，
 * 文本全在 html_content 中（实测 doc 139096 的第 1 块就是这种）。
 * 早先只读 content，导致表格里被复制的段落完全没参与比对，被误判成空块。
 *
 * 处理：块级标签转换行 → 剥掉其余标签 → 反转义常见实体 → 折叠空白。
 * @param {string} html
 * @returns {string}
 */
function htmlToText(html) {
  return String(html || '')
    // 块级标签先变分隔符，否则相邻单元格的字会粘在一起（"软件学院专业"。
    .replace(/<\s*(br|\/td|\/tr|\/p|\/div|\/li|\/h[1-6])\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}/**
 * 从一个chunk 里取出可参与比对的文本，并说明取自哪个字段。
 *
 * 三级回退：content html_content full_content。
 * 前两个都短于阈值时，才认为这块真的没有可比文本。
 * @param {object} item
 * @returns {{text: string, source: 'content'|'html'|'full'|'none'}}
 */
function pickChunkText(item) {
  const direct = typeof item?.content === 'string' ? item.content.trim() : '';
  if (direct.length >= SIMILAR_MIN_PARAGRAPH_CHARS) {
    return { text: direct, source: 'content' };
  }
  const html = typeof item?.html_content === 'string' ? htmlToText(item.html_content) : '';
  if (html.length >= SIMILAR_MIN_PARAGRAPH_CHARS) {
    return { text: html, source: 'html' };
  }
  const full = typeof item?.full_content === 'string' ? item.full_content.trim() : '';
  if (full.length >= SIMILAR_MIN_PARAGRAPH_CHARS) {
    return { text: full, source: 'full' };
  }
  // content 有点内容但不达标时，仍用它（比彻底丢弃诚实：报告里能看出这段太短）。
  if (direct.length) return { text: direct, source: 'content' };
  if (html.length) return { text: html, source: 'html' };
  if (full.length) return { text: full, source: 'full' };
  return { text: '', source: 'none' };
}
function normalizeForCompare(text) {
  return String(text || '')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/** 取字符串的字符n-gram 集合。 */
function shinglesOf(text, n = 5) {
  const set = new Set();
  if (text.length < n) {
    if (text.length) set.add(text);
    return set;
  }
  for (let i = 0; i + n <= text.length; i += 1) set.add(text.slice(i, i + n));
  return set;
}

/** 两个集合的Jaccard 相似度（对称，保留作对照指标）。 */
function jaccardOf(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of small) if (large.has(item)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/**
 * 单向重合度：短的一侧有多大比例被对方覆盖。
 *
 * 为什么不能用 Jaccard：它折长度差也当成不相似。实测一句19 字的话被
 * 304 字的长段落**完整包含**时，Jaccard = 0，于是明明有原文却对不上。
 * 这不是阈值严不严的问题，是对称指标在长度悬殊时直接归零。
 *
 * containment(A, B) = |A ∩ B| / min(|A|, |B|)，即以**较短**一侧作分母。
 * 也就是说：短的那一侧有多少比例的 5-gram 出现在对方文中，短侧被完整包含时为 1。
 *
 * 注意：它**不是对称的**，所以不能拿它当「相似度」对外展示，只用于
 * 「这一句是否出现在对方文中」这个判定。对外展示的相似度仍用 jaccardOf。
 *
 * @param {Set<string>} a
 * @param {Set<string>} b
 * @returns {number}
 */
function overlapOf(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of small) if (large.has(item)) inter += 1;
  if (!inter) return 0;
  return inter / small.size;
}

/**
 * 描述两段文字的差异，用于报告的相似度理由。
 *
 * 只找第一处差异就停：报告要的是哪里不一样，不是完整diff。
 * 完全相同返回 null，由调用方写成完全一致。
 *
 * @param {string} a
 * @param {string} b
 * @returns {{aPart: string, bPart: string}|null}
 */function describeFirstDiff(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  if (left === right) return null;
  let start = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start += 1;
  // 从尾部再收一段相同前缀，剩下的才是真正的差异片段。
  let endA = left.length;
  let endB = right.length;
  while (endA > start && endB > start && left[endA - 1] === right[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const clamp = (s) => (s.length > 24 ? `${s.slice(0, 24)}…` : s);
  const aPart = clamp(left.slice(start, endA)) || '（空。';
  const bPart = clamp(right.slice(start, endB)) || '（空。';
  return { aPart, bPart };
}

/**
 * 判断一对配对的内容关系属于哪种，并给出增删字数。
 *
 * 只依据**两个数字**：单向重合度 overlap 与两侧长度。
 * 不含任何针对某类文档的判断（不认参考文献、不认表格、不认语言），
 * 所以对任意文档都成立。
 *
 * - overlap === 1 且两侧等长 → 完全相同
 * - overlap === 1 且 A 更长 → A 是 B 的超集（A 多出 a_extra 字）
 * - overlap === 1 且 B 更长 → B 是 A 的超集（B 多出 b_extra 字）
 * - overlap < 1 两侧各有独有片段
 *
 * @param {{overlap:number, a_text?:string, b_text?:string, identical?:boolean}} pair
 * @returns {{kind:'same'|'a_superset'|'b_superset'|'partial', aExtra:number, bExtra:number}}
 */
function classifyPairDiff(pair) {
  const aLen = pairFullText(pair).length;
  const bLen = typeof pair?.b_text === 'string' ? pair.b_text.length : 0;
  const overlap = Number(pair?.overlap) || 0;
  if (pair?.identical) {
    return { kind: 'same', aExtra: 0, bExtra: 0, aLen, bLen };
  }
  // 长度差是"多出多少字的直接估计：overlap=1 说明短的一侧被完整包含。
  // 那么长的一侧多出来的就是纯增量，不用再做一次diff 就能算。
  if (overlap >= 1) {
    if (aLen > bLen) return { kind: 'a_superset', aExtra: aLen - bLen, bExtra: 0, aLen, bLen };
    if (bLen > aLen) return { kind: 'b_superset', aExtra: 0, bExtra: bLen - aLen, aLen, bLen };
    return { kind: 'same', aExtra: 0, bExtra: 0, aLen, bLen };
  }
  return { kind: 'partial', aExtra: 0, bExtra: 0, aLen, bLen };
}

/**
 * 把一段文本切成可比对的子片段。
 *
 * 为什么需要这一层：服务端切块粒度极不均匀 —— 39095（PDF）3 块平均 400 字，
 * 而 139096（docx）整张表格被当成 1 个 1288 字的块。用户把 A 的 100 字复制进了 B 那个 1288 字的块里，用整块对整块算，相似度会被 1188 字无关内容稀释到 5%，怎么调阈值都救不回来。
 *
 * 所以比对单位下探到"块内子片段：按标点断句，再把句子累加到目标长度。
 * 这样一个片段就大致对应「一小段」，跨格式、跨切块粒度都能对上。
 *
 * @param {string} text
 * @param {{targetChars?: number, minChars?: number}} [opts]
 * @returns {Array<{text: string}>}
 */
function splitIntoSegments(text, opts = {}) {
  const target = opts.targetChars || 150;
  const minChars = opts.minChars || SIMILAR_MIN_PARAGRAPH_CHARS;
  const source = String(text || '').replace(/\s+/g, ' ').trim();
  if (!source) return [];

  // **先摘 HTML 标签再断句**
  // 不这么做的话，`<img src='/llmdoc/v1/doc/read?doc_id=...' />` 里的 `?` 会被
  // 当成问句结束符，把标签劈成两半：前半段`<img src='...read?` cleanQuote
  // 的半截标签"规则丢掉、变成空串，后半段`doc_id=139096&read_format=path...
  // 却因为已经不是一个完整标签而保留下来，最后原样印进报告。
  // 整段标签没有正文价值，这里一并丢弃；标签之间的文字照常保留。
  const withoutTags = source
    .replace(/<img\b[^>]*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // 按中英文句末标点断句，保留标点让引用读起来自然。
  const sentences = withoutTags.match(/[^。！？；!?;\n]+[。！？；!?;\n]?/g) || [withoutTags];

  // 关键**一句一片段**，不做跨句累加。
  // 早先按目标长度累加，结果抛重合的那句不相干的上下文粘进同一片段。
  // 两边粘的上下文又不一样，相似度被稀释后仍然对不上（实测 70 字重叠被稀释到 0）。
  // 单句成段后，重合与否只看这一句本身。
  //
  // 同一块内重复的句子只留第一个：docx 表格被服务端转成 `|a<br>b<br>| same as left |
  // 之类的结构时，同一句话会在一个块里出现多次。重复的句子再参与匹配，
  // 除了把配对数和重合率抬高，不提供任何新信息。
  const segments = [];
  const seen = new Set();
  const push = (piece) => {
    const key = normalizeForCompare(piece);
    if (!key || seen.has(key)) return;
    seen.add(key);
    segments.push({ text: piece });
  };
  for (const sentence of sentences) {
    const piece = sentence.trim();
    if (!piece || piece.length < minChars) continue;
    if (piece.length <= target) {
      push(piece);
      continue;
    }
    // 超长单句（表格拼出来的长串、代码块）按目标长度切，否则它自己就成了一大块。
    // 切点必须**落在边界上**，不能无条件切在「第 150 个字」处。
    // 定长硬切会把英文单词从中间劈开，实测块 14 的参考文献出现过
    // `ital Transformation…`（Digital 被切掉前半）`nd Engineering,2026,2(1):
    // （and Engineering 被切掉前半）。后者还会被当成"本文档独有内容。
    // diff 显示出一处根本不存在的差异。
    for (const slice of splitAtBoundary(piece, target, minChars)) push(slice);
  }
  return segments;
}

/**
 * 把超长文本按目标长度切块，切口尽量落在词词标点边界上。
 *
 * 做法：从 i+target 往回找最近的边界字符；最多回退 target 的 30%
 * （再往回退就偏离目标太远，宁可硬切）。
 *
 * 边界字符集是"不会把词切开"的位置：中英文标点、空白。
 * 以及服务端表格转义留下的 `<br>` 残留和 `|`。注意不能把 `.` 之后的缩写当边界处理 —— 那需要语义判断，这里只求「不在词中间切」。
 *
 * @param {string} piece
 * @param {number} target
 * @param {number} minChars
 * @returns {string[]}
 */
function splitAtBoundary(piece, target, minChars) {
  const out = [];
  let i = 0;
  while (i < piece.length) {
    // 剩下的一截已经不超过目标长度，整段收下。
    if (piece.length - i <= target) {
      out.push(piece.slice(i));
      break;
    }
    let cut = i + target;
    const floor = i + Math.max(1, Math.floor(target * SIMILAR_SPLIT_BACKTRACK_RATIO));
    for (let k = cut; k > floor; k -= 1) {
      if (SIMILAR_SPLIT_BOUNDARY.includes(piece[k - 1])) {
        cut = k;
        break;
      }
    }
    // i cut 之间一个边界都没有（纯英文长串、纯数字），只能硬切。
    out.push(piece.slice(i, cut));
    i = cut;
  }
  return out.filter((s) => s.length >= minChars);
}

/**
 ** 全量交叉匹配两侧 chunk，找出重合的**子片段*。
 *
 * **不按 chunk_id 配对**：两份文档的切分位置天然不同，按序号对齐会得出完全错误的对应关系。这里把两侧都摊平成子片段，两两算字面相似度，再按分数降序贪心一对一匹配。
 *
 * @param {Array<{index:number, chunkId:number, content:string}>} chunksA
 * @param {Array<{index:number, chunkId:number, content:string}>} chunksB
 * @param {{threshold?: number, segmentChars?: number}} [opts]
 * @returns {Array<object>} 配对列表，按 overlap 降序
 */
function compareChunks(chunksA, chunksB, opts = {}) {
  const threshold = typeof opts.threshold === 'number' ? opts.threshold : SIMILAR_OVERLAP_THRESHOLD;
  const segmentChars = opts.segmentChars;

  // 摊平成子片段，同时记住它来自哪个块、是块内第几段。
  //
  // 跨块去重：同一行文字在一份文档里只保留第一次出现。
  // 服务端对 docx 表格会同时给两份表示——第 1 块是 `content` 里的整段纯文本，
  // 7 content 为空、只有`html_content` 里的同一张表格（实测 139096）。
  // 不去重的话，同一句话在两侧各被抓到两次，配对数翻倍、两条结论并列，
  // 用户看到的就是任务与目标出现了两遍"。保留首次出现= 保留原文位置。
  const flattenDoc = (chunks) => {
    const out = [];
    const seenLine = new Set();
    let repeated = 0;
    chunks.forEach((chunk, chunkPos) => {
      const segs = splitIntoSegments(chunk.content, { targetChars: segmentChars });
      let segPos = 0;
      segs.forEach((seg) => {
        const norm = normalizeForCompare(seg.text);
        if (!norm) return;
        if (seenLine.has(norm)) {
          repeated += 1;
          return;
        }
        seenLine.add(norm);
        out.push({
          chunkPos,
          chunkId: chunk.chunkId,
          segPos,
          segTotal: segs.length,
          // 原文也做一次cleanQuote，与展示层**同源**。
          // 不能只清洗展示层：像 `<img src='...'>` 这种整段标签，清洗后是空串，
          // 但比较时用的 norm 里还留着它的 5-gram，于是比对成功、展示为空。
          // 报告里就会出现「doc_id=139096&read_format=path…」这种半截路径。
          rawText: cleanQuote(seg.text),
          text: seg.text,
          norm,
          shingles: shinglesOf(norm),
        });
        segPos += 1;
      });
    });
    return { items: out, repeated };
  };

  const flatA = flattenDoc(chunksA);
  const flatB = flattenDoc(chunksB);
  let preparedA = flatA.items;
  let preparedB = flatB.items;

  // 全量交叉积是 O(n·m)。两份各 1000 段以上的长文档会到百万级比较。
  // 慢到用户以为卡死。超过上限时按固定步**均匀抽样**，而不是截掉尾部。
  // 截掉尾部会让"只在文档后半段重复的情况完全漏检。
  const sampled = [];
  const cap = Number.isInteger(opts.maxSegments) ? opts.maxSegments : SIMILAR_MAX_SEGMENTS;
  const sample = (list, label) => {
    if (list.length <= cap) return list;
    const step = list.length / cap;
    const picked = [];
    for (let i = 0; i < cap; i += 1) picked.push(list[Math.floor(i * step)]);
    sampled.push({ side: label, total: list.length, used: picked.length });
    return picked;
  };
  preparedA = sample(preparedA, 'A');
  preparedB = sample(preparedB, 'B');

  const candidates = [];
  for (let i = 0; i < preparedA.length; i += 1) {
    for (let j = 0; j < preparedB.length; j += 1) {
      // 判定用单向重合度（短的一侧被覆盖的比例），展示用的相似度另算 Jaccard。
      // 判定和展示分开：overlapOf 不对称，不能当相似度给用户看。
      const overlap = overlapOf(preparedA[i].shingles, preparedB[j].shingles);
      if (overlap >= threshold) {
        candidates.push({
          i,
          j,
          overlap,
          // 展示指标：跟"重合多少"是两件事，报告里单独一列，取两位小数即可。
          jaccard: Number(jaccardOf(preparedA[i].shingles, preparedB[j].shingles).toFixed(4)),
        });
      }
    }
  }
  // 分数降序；同分时按两侧序号，保证结果稳定（可复现、可测试）。
  candidates.sort((x, y) => y.overlap - x.overlap || x.i - y.i || x.j - y.j);

  const usedA = new Set();
  const usedB = new Set();
  const pairs = [];
  let noise = 0;
  for (const cand of candidates) {
    if (usedA.has(cand.i) || usedB.has(cand.j)) continue;
    usedA.add(cand.i);
    usedB.add(cand.j);
    const a = preparedA[cand.i];
    const b = preparedB[cand.j];
    const diff = describeFirstDiff(a.norm, b.norm);
    // 清洗后只剩格式残留（整段 `<img>`、表格分隔线）的片段不产出配对：
    // 它的"原文"是空串，留在报告里只会变成一行莫名其妙的分号加路径。
    // 这类残留的条数由调用方通过 noise 统计，末尾会写进报告。
    const aTextClean = a.rawText;
    const bTextClean = b.rawText;
    if (!hasMeaningfulQuote(aTextClean) && !hasMeaningfulQuote(bTextClean)) {
      noise += 1;
      continue;
    }
    // 摘录先清洗再截断：反过来的话img src='...'> 这类标签会在截断点被切断。
    // 残缺的半截标签"躲过清洗规则，最后显示成一串看不懂的路径。
    // 这里直接复用 flatten 已经算好的rawText（与判定同源的清洗结果）。
    // 不再对原文重新清洗一次——两次清洗的顺序不同会得到不同结果。
    const quote = (text) => cleanQuote(text).slice(0, 80);
    const aClean = aTextClean;
    const bClean = bTextClean;
    pairs.push({
      // 块的序号（对外仍"展示，保持报告可读）
      a_index: a.chunkPos,
      // a_chunk_id 已移除：chunkPos 是文档内**有效正文块重排后**的序号，
      // fetchDocChunks 给的 chunkId（服务端真实 chunk_id）不一致，
      // 两个都输出只会让报告里的"N 出现两套对不上的编号。
      a_seg: a.segPos + 1,
      a_seg_total: a.segTotal,
      a_quote: quote(a.text),
      b_index: b.chunkPos,
      b_seg: b.segPos + 1,
      b_seg_total: b.segTotal,
      b_quote: quote(b.text),
      // 真实字数：quote 被截80 字，拿它当字数会把长段落全部算少。
      // 覆盖率必须用这里的完整长度，否则「两段各 300 字全重合」会报成 27%。
      a_len: aClean.length,
      b_len: bClean.length,
      // 完整原文（已清洗、未截断）：报告渲染时才截断。
      // 这样引文不会在半句话上被切断。
      a_text: aClean,
      b_text: bClean,
      overlap: Number(cand.overlap.toFixed(4)),
      // Jaccard 作为对照指标保留：它衡量"两段整体有多。
      // 对长度差异敏感；单看它会把短句被长文包含判成 0。
      jaccard: cand.jaccard,
      identical: cand.overlap === 1 && a.norm === b.norm,
      diff: diff ? { a_part: diff.aPart, b_part: diff.bPart } : null,
    });
  }
  // 抽样信息挂到返回值上，调用方据此决warnings 与报告提示。
  // 必须让用户看这次是抽样跑的，否则漏检会被当成"没有重合"。
  pairs.sampled = sampled;
  // 只有格式残留、没有正文的配对数，报告里要如实说明被剔除了多少条。
  pairs.noise = noise;
  // 同一行文字在单侧文档内重复出现的次数（表格双表示导致），报告里要说明。
  pairs.repeatedSelf = flatA.repeated;
  pairs.repeatedHit = flatB.repeated;
  return pairs;
}

/**
 * 从一段引文里挑出最适合当检索关键词的片段。
 *
 * 为什么不能直接取前 30 字：报告里的引文常以「学院软件学院 专业 …」这种模板化表头开头，在两篇文档里都会命中**第 1 块**，行号因此系统性错误。
 *
 * 改成指**最长的连续非空白串**：它通常就是那句话本身，可区分度高得多。
 * 太短的（< 8 字）区分度不够，宁可返回 null 让上层写「行号未知」，
 * 也不要给出一个看起来确定、实际是错的数字。
 *
 * @param {string} quote
 * @returns {string|null}
 */
function pickLocateKeyword(quote) {
  const text = String(quote || '');
  // 去掉标点与空白后再切分：关键词里带标点会影响服务端匹配。
  const chunks = text
    .split(/[\s\p{P}\p{S}]+/u)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!chunks.length) return null;
  const longest = chunks.reduce((best, cur) => (cur.length > best.length ? cur : best), '');
  if (longest.length < SIMILAR_MIN_LOCATE_KEYWORD) return null;
  return longest.slice(0, SIMILAR_MAX_LOCATE_KEYWORD);
}

/**
 * 在一篇文档里反查一段文字出现在第几行。
 *
 * 服务端 `search_in_doc_content` 返回的 line_number 是**该文档自己的**行号。
 * 两侧文档之间不可比，所以每个引用都要各自查一次。
 *
 * limit 用 5 而不是 1：关键词可能命中多处，只取第一条就是第一条碰巧命中的行。
 * 不是真正位置。拿到候选后按「命中内容与引文的相似度」挑最像的那条。
 *
 * @returns {Promise<number|null>} 行号，查不到返回 null
 */
async function locateInDoc(config, docId, quote, cache = null) {
  const keyword = pickLocateKeyword(quote);
  if (!keyword) return null;
  const cacheKey = `${docId}::${keyword}`;
  if (cache && cache.has(cacheKey)) return cache.get(cacheKey);

  const base = String(config.docchain_url).replace(/\/+$/, '');
  let line = null;
  try {
    const res = await fetch(`${base}/v1/skills/search_in_doc_content`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.docchain_api_key ? { 'X-Api-Key': config.docchain_api_key } : {}),
      },
      body: JSON.stringify({ keywords: [keyword], operator: 'or', limit: 5, doc_ids: [docId] }),
    });
    if (res.ok) {
      const payload = await res.json();
      const candidates = payload?.results?.[0]?.data;
      line = pickBestLineHit(Array.isArray(candidates) ? candidates : [], quote);
    }
  } catch {
    line = null;
  }
  if (cache) cache.set(cacheKey, line);
  return line;
}

/**
 * 在若干候选命中里挑「和引文最像」的那条，返回它的行号。
 *
 * 打分用单向重合度（与查重判定同一套口径），命中内容与引文越像分越高；
 * 全部候选都拿不到有效行号时返回 null。
 *
 * 服务端实际返回的字段是line_content（实测），不是content/text。
 * 早先只读 content 时命中行内容恒为空串，打分全部为 0。
 * 于是"最像的一条退化成"第一条——多行命中时会指错行。
 *
 * @param {Array<object>} candidates
 * @param {string} quote
 * @returns {number|null}
 */
function pickBestLineHit(candidates, quote) {
  const target = shinglesOf(normalizeForCompare(quote));
  let best = null;
  for (const item of candidates) {
    const line = Number(item?.line_number);
    if (!Number.isFinite(line) || line <= 0) continue;
    const content = String(
      item?.line_content ?? item?.content ?? item?.text ?? item?.line ?? '',
    );
    const score = content ? overlapOf(target, shinglesOf(normalizeForCompare(content))) : 0;
    if (!best || score > best.score) best = { line, score };
  }
  return best ? best.line : null;
}

/**
 * 限并发地执行一组异步任务，结果顺序与输入一致。
 *
 * 行号反查是每段一次请求，20 段 × 2 篇 = 40 次；串行跑会让单篇文档耗时几分钟。这里并发 5，既不压倒服务端也不会让用户干等。
 *
 * @template T, R
 * @param {T[]} items
 * @param {(item: T, index: number) => Promise<R>} worker
 * @param {number} limit
 * @param {{signal?: AbortSignal|null}} [opts] 取消后不再派发新任务。
 *        已在跑的任务交给调用方自己检查signal 提前收手
 * @returns {Promise<R[]>}
 */
async function mapWithConcurrency(items, worker, limit = SIMILAR_LINE_LOOKUP_CONCURRENCY, opts = {}) {
  const { signal = null } = opts || {};
  const results = new Array(items.length);
  let cursor = 0;
  const runners = new Array(Math.max(1, Math.min(limit, items.length))).fill(0).map(async () => {
    while (cursor < items.length) {
      // 取消后立刻停止领取新任务，避免排队中的请求继续打到服务端。
      if (signal?.aborted) return;
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * 归一化 simhash 返回，并把 size 的实际生效值算清楚。
 * @param {Array} data 服务端data 数组
 * @param {{docId:number, topicId:number|null, size:number, effectiveSize:number, warnings:string[]}} ctx
 */
function buildSimilarPayload(data, { docId, topicId = null, size, effectiveSize, warnings = [] }) {
  const items = (data || [])
    .map((item) => {
      // null 表示服务端没给这个方向的数值（反查补全的条目），不能折算成 0。
      // 0 既是合法汉明距离，又会把 mark 误判成same_fingerprint。
      const rawHamming = item?.hamming_distance;
      const hamming = rawHamming === null || rawHamming === undefined
        ? null
        : Number(rawHamming) || 0;
      return {
        doc_id: Number(item?.doc_id) || 0,
        topic_id: Number(item?.topic_id) || 0,
        path: String(item?.path || ''),
        // 服务端给的是百分比（0-100），保留小数，不做四舍五入到整数。
        // 反查补全出来的文档没有正向数值时保持 null，不能落0—。
        // 0 会被读成"完全不相似，而这类文档恰恰是刚被证明相似的。
        similarity: item?.similarity === null || item?.similarity === undefined
          ? null
          : Number.isFinite(Number(item.similarity))
            ? Number(item.similarity)
            : 0,
        hamming_distance: hamming,
        // 不用 'identical' 这个词：实测两篇未6 条参考文献差异的文档。
        // 服务端仍返回 hamming_distance=0。这个词会让模型/用户直接读成
        // "内容相同"，事实并非如此same_fingerprint' 只说清了实际含义。
        mark: item?.mark === 'reverse_only'
          ? 'reverse_only'
          : hamming === 0
            ? 'same_fingerprint'
            : hamming === null
              ? 'unknown'
              : 'near',
      };
    })
    // 排序必须稳定：现网全是100/0，等出现 hamming>0 的近似样本才用得上后两级。
    // similarity null 的排在最后（不能参与数值相减，否则 NaN 会打乱顺序）。
    .sort(
      (a, b) =>
        (b.similarity ?? -1) - (a.similarity ?? -1) ||
        (a.hamming_distance ?? Number.MAX_SAFE_INTEGER) - (b.hamming_distance ?? Number.MAX_SAFE_INTEGER) ||
        a.doc_id - b.doc_id,
    );

  return {
    ok: true,
    mode: 'similar',
    query: { doc_id: docId, topic_id: topicId, size: effectiveSize },
    total: items.length,
    items,
    warnings: [...warnings],
    notes: [
      '结果不含查询文档自身（服务端行为）。',
      'similarity 是百分比-100），不是 0-1 的概率。',
      'hamming_distance=0 只说明 64 位内容摘要相同**不能推断正文相同**' +
        '（实测有文档相差 6 条参考文献仍返回 0）。判断内容是否相同要看报告里的归属判定。',
      '该接口只覆盖 simhash 判定为高度相近的文档；结果为空表示当前范围内没有重复，不代表文档内容有问题。',
    ],
  };
}

/**
 * 清洗原文摘录里的格式残留，让用户读到的是人话。
 *
 * 表格块还原出来的文本会混进 markdown 表格语法（`|`）、未剥干净的 `<br>`。
 * 图片标签、以及 docx 转换器留下的 `same as left` 占位符 —— 直接展示很影响阅读。
 * 而且这些残留会让"看起来像正文"的噪音混进报告。
 *
 * @param {string} text
 * @returns {string}
 */
function cleanQuote(text) {
  let out = String(text || '');
  // 图片整段去掉（含自闭合与带属性的写法）。优先于通用标签剥离。
  // 否则 <img ...> 被当普通标签剥掉后，里面的 src 路径会留成文字。
  out = out.replace(/<img\b[^>]*\/?>/gi, ' ');
  // **截断产生的半截标签**：摘录只保留前 80 字，一个 <img src='...'> 可能正好
  // 被切断，剩下的`<img src='/llmdoc/v1/doc/read?` 没有闭合尖括号，上面的规则  // 匹配不到。这里把"< 到行的残片整段丢掉，它本来也不承载内容。
  out = out.replace(/<[^>]*$/g, ' ');
  out = out.replace(/<\/?[a-z][a-z0-9]*\b[^>]*\/?>/gi, ' ');
  // docx 转表格时的同上/同左"占位符，单凭这个词没有信息量。
  out = out.replace(/\b(same\s+as\s+(left|right|above|below))\b/gi, ' ');
  out = out.replace(/\b(left|right|above|below)\b(?=\s*\|)/gi, ' ');
  out = out.replace(/&nbsp;/gi, ' ');
  out = out.replace(/&lt;/gi, '<');
  out = out.replace(/&gt;/gi, '>');
  out = out.replace(/&quot;/gi, '"');
  out = out.replace(/&#39;/gi, "'");
  out = out.replace(/&amp;/gi, '&');
  // markdown 表格分隔线与竖线：`|----|----|` 这类纯结构没有内容价值。
  out = out.replace(/\|[\s\-:|]*\|/g, ' ');
  out = out.replace(/[|]/g, ' ');
  // 残留的只含符号的片段（`---- ---- ----`）一并压掉。
  out = out.replace(/(?:^|\s)[-–—_=~*·.]{2,}(?=\s|$)/g, ' ');
  out = out.replace(/\s+/g, ' ').trim();
  return out;
}

/**
 * 判断一条摘录是否还有「有信息量」的内容。
 *
 * 清洗后可能只剩标点或长度极短——这种条目没必要进报告，
 * 它只会让用户以为"这里也重复了"，实际上是一行表格分隔线。
 * @param {string} text
 * @returns {boolean}
 */
function hasMeaningfulQuote(text) {
  const cleaned = cleanQuote(text);
  if (cleaned.length < SIMILAR_MIN_QUOTE_CHARS) return false;
  // 去掉标点后仍要有足够多的实义字符
  const substantive = cleaned.replace(/[\s\p{P}\p{S}]/gu, '');
  return substantive.length >= SIMILAR_MIN_QUOTE_CHARS;
}

/**
 * 一条重合记录在 A 侧的真实字数。
 *
 * 为什么不能直接用 a_quote.length：compareChunks 把引文截成 80 字，长段落会因此被系统性算少（实测报 300 字段落算成 80 字，覆盖率从 100% 掉到 27%）。
 * a_len 是清洗后的完整长度，优先用它；老数据没有该字段时退回引文长度。
 *
 * @param {object} pair
 * @returns {number}
 */
function pairCharLen(pair) {
  if (Number.isFinite(pair?.a_len)) return pair.a_len;
  return cleanQuote(pair?.a_quote).length;
}

/**
 * 一条重合记录在 A 侧的完整原文（已清洗、未截断）。
 * 报告渲染时才截断，引文因此不会在半句话上被切断。
 *
 * @param {object} pair
 * @returns {string}
 */
function pairFullText(pair) {
  if (typeof pair?.a_text === 'string') return pair.a_text;
  return cleanQuote(pair?.a_quote);
}

/**
 * 段落级归属判定：谁是谁的子集，各自多出什么。
 *
 * 为什么必须有这一节：重合率只回答"有多少字逐字重复"*不回答内容归属*。
 * 用户拿它推导"ceshi1 是不是139096 的子集，推了两次都是错的 * （实际两篇互不包含：139096 多出 [5]–[10] 六条参考文献，140160 多出
 * "操作系统…融合体"那段评述）。归属是集合问题，必须用集合差回答。
 *
 * 做法：把两侧都摊平成段落，逐段判断"能否在对方文中找到（单向重合度达标即可）。
 * 找不到的就是**独有段落**。这一节和重合率是两个不同指标，报告里分开展示。
 *
 * @param {Array<{index:number, chunkId:number, content:string}>} selfChunks
 * @param {Array<{index:number, chunkId:number, content:string}>} hitChunks
 * @param {number} [threshold]
 * @returns {{self_only:Array, hit_only:Array, shared_count:number, self_only_chars:number, hit_only_chars:number, relation:string}}
 */
function attributeSegments(selfChunks, hitChunks, threshold = SIMILAR_OVERLAP_THRESHOLD) {
  // compareChunks 同一口径：同一行文字在一份文档里只算一段。
  // 不按行去重会出两个错。
  // 「段数」和字数虚高——实测139096 8 段独有内容被报成 8 1200 字，
  //    实际只有 4 段、约 600 字，同一批参考文献在10 和块 14 各出现一次；
  // 「两篇共有」也虚高3 段），与「仅本文档有 4 段」对不上总数。
  const flatten = (chunks) => {
    const out = [];
    const seen = new Set();
    chunks.forEach((chunk, chunkPos) => {
      const segs = splitIntoSegments(chunk.content, {});
      let segPos = 0;
      segs.forEach((seg) => {
        const norm = normalizeForCompare(seg.text);
        if (!norm) return;
        if (seen.has(norm)) return;
        seen.add(norm);
        out.push({
          chunk_pos: chunkPos,
          seg_pos: segPos + 1,
          text: cleanQuote(seg.text),
          shingles: shinglesOf(norm),
        });
        segPos += 1;
      });
    });
    return out;
  };

  const selfSegs = flatten(selfChunks);
  const hitSegs = flatten(hitChunks);

  // 判断"这一段的原文是否出现在对方文中：只要单向重合度达标就算找到。
  const canFind = (seg, pool) => pool.some((other) => overlapOf(seg.shingles, other.shingles) >= threshold);

  const selfOnly = selfSegs.filter((seg) => !canFind(seg, hitSegs));
  const hitOnly = hitSegs.filter((seg) => !canFind(seg, selfSegs));
  const sharedSelf = selfSegs.length - selfOnly.length;

  return {
    self_only: selfOnly,
    hit_only: hitOnly,
    shared_count: sharedSelf,
    self_only_chars: selfOnly.reduce((sum, seg) => sum + seg.text.length, 0),
    hit_only_chars: hitOnly.reduce((sum, seg) => sum + seg.text.length, 0),
    // 归属关系：四种可能，全部从集合差直接推出，不做语义猜测。
    relation: relateSets(selfSegs.length, selfOnly.length, hitSegs.length, hitOnly.length),
  };
}

/**
 * 由集合差推出归属关系。
 *
 * - 两侧都没有独有段落完全一致 * - 只有本文档有独有段落 对方是本文档的子集 * - 只有对方有独有段落本文档是对方的子集 * - 两侧都有独有段落 互不包含
 * - 一侧段落数上0 视为没读到正文，不参与判断 *
 * @param {number} selfTotal
 * @param {number} selfOnlyCount
 * @param {number} hitTotal
 * @param {number} hitOnlyCount
 * @returns {'identical'|'hit_is_subset'|'self_is_subset'|'neither'|'unknown'}
 */
function relateSets(selfTotal, selfOnlyCount, hitTotal, hitOnlyCount) {
  if (!selfTotal || !hitTotal) return 'unknown';
  if (selfOnlyCount === 0 && hitOnlyCount === 0) return 'identical';
  if (hitOnlyCount === 0) return 'hit_is_subset';
  if (selfOnlyCount === 0) return 'self_is_subset';
  return 'neither';
}

/** 归属关系对应的中文说明。 */
const RELATION_LABEL_MD = {
  identical: '两篇内容一致（没有各自独有的段落）',
  hit_is_subset: '**对方文档是本文档的子集**（对方没有独有内容）',
  self_is_subset: '**本文档是对方的子集**（本文档没有独有内容）。',
  neither: '**两篇互不包含**——各有独有内容，不是单纯的删减关系',
  unknown: '无法判定（有一侧没有读到正文）',
};
/** 标签文案。 */
const RELATION_LABEL = RELATION_LABEL_MD;

/**
 * 取归属判定的中文标签。
 *
 ** HTML 报告不能直接用RELATION_LABEL：里面带 `**` 加粗标记。
 * 塞进 HTML 会原样显示成星号（实测报告里出现过 ** `<b>**对方文档是本文档的子集*（对方没有独有内容）</b>`）。
 *
 * @param {string} relation
 * @param {{bold?: 'md'|'html'}} [opts]
 * @returns {string}
 */
function relationLabel(relation, opts = {}) {
  const raw = RELATION_LABEL_MD[relation] || RELATION_LABEL_MD.unknown;
  if (opts.bold !== 'html') return raw;
  // **x** 转成 <b>x</b>。转完再断言没有残留星号。
  // 避免以后新增的标签漏转换又不报错。
  return raw.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
}

/**
 * 由归属关系推出下一步该怎么做。
 *
 * 刻意不做"自动选定保留哪一篇：两份文档哪个是正式版本、哪个该归档。
 * 取决于业务规则（提交时间、主题归属、审核状态），工具只看得到正文。
 * 所以这里只给方向，并把判断依据写清楚，让人自己拍板。
 *
 * @param {string} relation
 * @param {{self_only_chars:number, hit_only_chars:number}} attr
 * @param {{bold?: 'md'|'html'}} [opts] bold='md' 用 **加粗**；'html' 用 <b> 标签。
 *   默认 'md'。
 **   HTML 报告必须传'html'：直接塞进HTML 会把 `**` 原样显示成星号。
 * @returns {string}
 */
function suggestKeep(relation, attr, opts = {}) {
  const b = (text) => (opts.bold === 'html' ? `<b>${text}</b>` : `**${text}**`);
  switch (relation) {
    case 'identical':
      return '两篇内容一致，属于重复入库；保留任意一篇即可，建议核对入库时间后归档较早的那份。';
    case 'hit_is_subset':
      return `对方的内容是本文档的真子集，建议${b('保留本文档')}（内容更完整），对方可归档。`;
    case 'self_is_subset':
      return `本文档的内容是对方的真子集，建议${b('保留对方文档')}（内容更完整），本文档可归档。`;
    case 'neither':
      return (
        '两篇各有独有内容（本文档失' +
        `${attr?.self_only_chars ?? 0} 字，对方有 ${attr?.hit_only_chars ?? 0} 字），` +
        `${b('不是简单的重复入库')}，需要人工确认哪一份是正式版本，或考虑合并两份的独有部分。`
      );
    default:
      return '一侧没有读到正文，无法判断保留哪一份，请先确认两篇文档都能正常读取。';
  }
}

/**
 * 把连续重合的片段合并成一条，供报告摘要使用。
 *
 * 一份73 处重合的报告里，绝大多数是同一条目下文第1…段连续对上。
 * 逐条列出只是把同一件事重复 73 遍。合并后用户看到的是"某几段连续一致。
 *
 * 合并条件：A 侧块号与段号都连续+ B 侧块号与段号都连续。
 *
 * @param {Array<object>} pairs
 * @returns {Array<{aFirst:object, aLast:object, bFirst:object, bLast:object, count:number, chars:number, firstQuote:string}>}
 */
function mergeConsecutivePairs(pairs) {
  if (!pairs.length) return [];
  const sorted = [...pairs].sort(
    (x, y) => x.a_index - y.a_index || x.a_seg - y.a_seg || x.b_index - y.b_index || x.b_seg - y.b_seg,
  );
  const groups = [];
  let current = null;
  // 归一化文本它被归并进去的那个配对。服务端会把同一段正文切进多个chunk
  // （实测139096 本课题将开发同时出现在第 23 块），逐条列出会让
  // 用户以为"重复了十几次"，实际只有一段话。这里按文本归并成一条。
  const seenText = new Map();
  for (const pair of sorted) {
    const key = normalizeForCompare(pairFullText(pair));
    if (key && seenText.has(key)) {
      // 同一段文字重复出现：不新建条目，只把它记进当前组的重复次数。
      // 另记一条aliases：附录按幸存配对渲染，被归并掉的配对（a_index 8 那两条）
      // 自己的块号在附录里仍然会「行号未知」——把"我其实是第N 块那段记下来，
      // 附录改用幸存配对的块号行号，不再出现查不到行号的悬空条目。
      const survivor = seenText.get(key);
      if (current) current.duplicateCount = (current.duplicateCount || 0) + 1;
      const aliasKey = { a: pair.a_index, b: pair.b_index };
      if (survivor) {
        survivor.mergedFrom = survivor.mergedFrom || [];
        survivor.mergedFrom.push(aliasKey);
      }
      continue;
    }
    if (key) seenText.set(key, pair);
    if (current) {
      const aNext = current.aLast.a_index === pair.a_index && current.aLast.a_seg + 1 === pair.a_seg;
      const bNext = current.bLast.b_index === pair.b_index && current.bLast.b_seg + 1 === pair.b_seg;
      if (aNext && bNext) {
        current.aLast = pair;
        current.bLast = pair;
        current.count += 1;
        current.chars += pairCharLen(pair);
        current.members.push(pair);
        continue;
      }
    }
    current = {
      aFirst: pair,
      aLast: pair,
      bFirst: pair,
      bLast: pair,
      count: 1,
      chars: pairCharLen(pair),
      firstQuote: pairFullText(pair),
      overlap: pair.overlap,
      diff: pair.diff,
      /** 该组包含的全部配对，追加顺序与排序后一致；行号反查按它取前 N 段。 */
      members: [pair],
    };
    groups.push(current);
  }
  return groups;
}

/**
 * 把一份文档的块摊平成"去重后的正文片段"，供覆盖率分母使用。
 *
 * 必须与 compareChunks 里的摊平口径**完全一致**，否则分子（去重后的配对）
 * 和分母（去重前的全文字数）对不上，覆盖率会系统性偏低：
 * 实测 139096 的表格双表示让同一段正文在分母里出现两遍，
 * 覆盖率因此从 82% 掉到 58%。
 *
 * @param {Array<object>} chunks
 * @returns {{totalChars:number, segCount:number}}
 */
function uniqueBodyStats(chunks = []) {
  const seen = new Set();
  let totalChars = 0;
  for (const chunk of chunks) {
    for (const seg of splitIntoSegments(chunk.content)) {
      const norm = normalizeForCompare(seg.text);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      totalChars += cleanQuote(seg.text).length;
    }
  }
  return { totalChars, segCount: seen.size };
}

/**
 * 统计一篇对手文档的比对结果，产出可直接展示的数字。
 *
 * @param {Array<object>} pairs
 * @param {Array<object>} selfChunks 查询文档的有效块
 * @param {Array<object>} hitChunks 对手文档的有效块
 */
function summarizeComparison(pairs, selfChunks = [], hitChunks = []) {
  // 分母去重后的正文片段"算：占位符、表格分隔线这些格式残留不计入正文，
  // 同一段文字被服务端拆进多个块（表格双表示）也只计一次。
  // 只用 cleanQuote 累加块长度会把重复内容算进分母，覆盖率被压低。
  const totalSelf = uniqueBodyStats(selfChunks).totalChars;
  const totalHit = uniqueBodyStats(hitChunks).totalChars;
  // 同一块内可能匹配多段，用"块_段去重，避免重复计数。
  const seenSelf = new Set();
  const seenHit = new Set();
  let matchedSelfChars = 0;
  let matchedHitChars = 0;
  for (const pair of pairs) {
    const ka = `${pair.a_index}_${pair.a_seg}`;
    const kb = `${pair.b_index}_${pair.b_seg}`;
    // 字数必须取完整原文的长度：a_quote 被截80 字，用它会把这300 字的
    // 段落只算 80 字——实测「两段各 300 字完全重合」被算成 27% 覆盖率。
    // 老数据没有a_len 字段时退回quote 长度，至少不会崩。
    const aLen = pairCharLen(pair);
    const bLen = Number.isFinite(pair.b_len) ? pair.b_len : cleanQuote(pair.b_quote).length;
    // 两侧各自由**本侧**的键去重：早先两侧都用pair.a_* 当去重键，当多个 A     // 匹配到同一个B 段时，B 侧字数会被重复累加，算出 104% 这种超过 100%     // 重合率（实测）。现在每侧只按自己那侧的 "块_ 计一次。
    if (!seenSelf.has(ka)) {
      seenSelf.add(ka);
      matchedSelfChars += aLen;
    }
    if (!seenHit.has(kb)) {
      seenHit.add(kb);
      matchedHitChars += bLen;
    }
  }
  // 分母整篇正文"，分子理论上不该超过它；真超过说明占比统计出了问题。
  // 这里夹到 100%，绝不给用户看104% 这种自相矛盾的数字。
  const pct = (part, total) => {
    if (!(total > 0)) return 0;
    return Math.min(100, Math.round((part / total) * 100));
  };
  return {
    pairs: pairs.length,
    groups: mergeConsecutivePairs(pairs).length,
    matched_chars: matchedSelfChars,
    self_coverage: pct(matchedSelfChars, totalSelf),
    hit_coverage: pct(matchedHitChars, totalHit),
    self_total_chars: totalSelf,
    hit_total_chars: totalHit,
  };
}

/** 摘要表最多列多少行连续区间。 */
const SIMILAR_REPORT_SUMMARY_ROWS = 10;
/** 幂等 GET 的重试次数（服务端偶尔 5xx，实测重试即成功）。 */
const SIMILAR_HTTP_RETRIES = 2;
/** 重试退避基数（毫秒），按 attempt 线性放大。 */
const SIMILAR_HTTP_BACKOFF_MS = 300;
/** 行号反查的并发数。 */
const SIMILAR_LINE_LOOKUP_CONCURRENCY = 5;
/**
 * 行号反查关键词的最短长度。
 *
 * 原值 8 过于保守：中文按标点切出来的词条常常只有 4 个字（「结构严谨、逻辑清晰、排版规范」整句最长词条是 4 字）。
 * 于是整句被判"没有可用关键词，直接放弃反查、报「行号未知」。
 * 实测服务端对 4 字关键词（结构严谨/ 计科23J02 / 重复率）全部正常命中。
 * 所以压到4。低于4 字（如「班级」）虽然也能命中。
 * 但一个词会同时出现在太多行，挑行的歧义大于收益，不再往下降。
 */
const SIMILAR_MIN_LOCATE_KEYWORD = 4;
/** 行号反查关键词的最大长度（服务端对超长关键词匹配率会下降）。 */
const SIMILAR_MAX_LOCATE_KEYWORD = 40;
/** 单侧参与交叉比对的最大段数。超过则均匀抽样（全量交叉积是O(n·m)）。 */
const SIMILAR_MAX_SEGMENTS = 4000;
/** 摘要表里每条内容的展示上限（字）。表格要横向可读，不能太长。 */
const SIMILAR_TABLE_QUOTE_CHARS = 60;
/** 字符级diff 允许的最大段落长度；超过就不再逐字比对。 */
const SIMILAR_DIFF_MAX_CHARS = 1200;
/** HTML 报告里独有内容"少于等于这么多段时默认展开。 */
const SIMILAR_HTML_ONLY_OPEN_LIMIT = 8;
/**
 * 某条差异占总差异的比例低于此值时，额外提示本条只是差异的一小部分。
 * 0.3 = 30%。纯比例判据，不针对任何文档类型。
 */
const SIMILAR_DIFF_MINOR_RATIO = 0.3;
/** 附录里每条内容的展示上限（字）。附录是给人核对的，要能读到整句。 */
const SIMILAR_APPENDIX_QUOTE_CHARS = 200;
/** 归属判定里每类独有段落最多预览几条。 */
const SIMILAR_ATTRIBUTION_PREVIEW = 5;

/**
 * 展示层截断：只在渲染时按字数裁，并补省略号。
 *
 * 为什么不在compareChunks 里截：那里一截，字数就再也取不回来了
 * （覆盖率曾被算成 27%），而且引文会在半句话上断掉。完整原文一律留到展示时再裁。
 *
 * 裁断点会尽量退到句子标点之后，避免把一句话切成两半。
 * 退不到就硬切——宁可硬切，也不能为了好看丢掉后面的内容不出现在报告里。
 *
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function truncateForDisplay(text, max) {
  const s = String(text || '');
  if (s.length <= max) return s;
  const head = s.slice(0, max);
  // max 之后 30 字以内找句末标点，能把整句收住就收住。
  const tailWindow = s.slice(max, max + 30);
  const stop = tailWindow.search(/[。！？；!?;]/);
  if (stop >= 0) return `${s.slice(0, max + stop + 1)}…`;
  return `${head}…`;
}

/**
 * 校验文档存在并取回它的基本信息。
 *
 * 不用 docSearch.listDetails：那个模块自带了 http/https 封装，走的是 Node 原生
 * 请求而不是fetch，既无法在测试里统一拦截，也和本文件的其余实现风格分裂。
 * `/v1/doc/filedetail` 对不存在的文档返回字面`null`（实测），据此判定即可。
 *
 * @param {{docchain_url: string, docchain_api_key: string}} config
 * @param {number} docId
 * @returns {Promise<{doc_id:number, topic_id:number, name:string}>}
 */
async function assertDocExists(config, docId) {
  const base = String(config.docchain_url).replace(/\/+$/, '');
  let res;
  try {
    res = await fetch(`${base}/v1/doc/filedetail?doc_id=${encodeURIComponent(docId)}`, {
      headers: config.docchain_api_key ? { 'X-Api-Key': config.docchain_api_key } : {},
    });
  } catch (error) {
    throw new ToolError('SERVER_ERROR', `校验文档失败${error?.message ?? error}`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new ToolError('NO_PERMISSION', `无权限访问文档${docId}`);
  }
  if (res.status >= 500) throw new ToolError('SERVER_ERROR', `校验文档失败：HTTP ${res.status}`);
  if (!res.ok) throw new ToolError('NOT_FOUND', `文档 ${docId} 不存在或无权访问`);

  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new ToolError('SERVER_ERROR', '文档详情返回的不是JSON');
  }
  if (!payload || typeof payload !== 'object') {
    throw new ToolError('NOT_FOUND', `文档 ${docId} 不存在或无权访问`);
  }
  return {
    doc_id: Number(payload.id) || docId,
    topic_id: Number(payload.topic_id) || 0,
    name: typeof payload.path === 'string' ? payload.path : '',
  };
}

/**
 * 文档查重业务入口：校验 → simhash 归一 →（可选）逐段说明报告。
 *
 * 关键顺序不能变：**先校验存在性再查相似度**。服务端对不存在的 doc_id /
 * topic_id 一律静默返回[]，若先查就会把参数写错"误报户没有重复"。
 *
 * @param {{docchain_url: string, docchain_api_key: string}} config
 * @param {object} params
 * @param {number} params.docId
 * @param {number|null} [params.topicId]
 * @param {number} [params.size]
 * @param {boolean} [params.detail] 是否生成逐段说明报告
 * @param {boolean} [params.group] 是否额外判断对手之间是否也互相重复 * @returns {Promise<object>}
 */
/**
 * 解析本次查重的**扫描范围**。
 *
 * 规则（用户确认过的语义）。
 *   · 给了 topic_ids 只扫这些主题
 *   · **没给 topic_ids → 全库**，无论有没有给 doc_ids
 *
 * 为什么给了 doc_ids 也照样扫全库"。
 *   早先这里曾收窄为"只扫这些文档所属的主题"，理由是"它不可能和别的主题的文档
 *   相似"——这个理由是错的。同一个文件被不同人传到不同知识库，正是查重最该 *   发现的场景；用户也明确说进全库查找可能会在不同主题下找到相似文档。
 *   收窄到归属主题会让跨主题重复直接查不到。
 *
 * doc_ids 在这里的职责只是**标记**：让哪些组里含用户关心的文档。
 * 报告里据此把相关组置顶。它不改变扫描范围。
 *
 * 无论是否给 doc_ids，都先校验文档存在性 —— 服务端对不存在的 doc_id
 * 静默返回空，不校验会把参数写错"误报户没有重复"。
 *
 * **参数非法必须报错，不能静默降级成全库**。
 *   早先这里用`filter(n > 0)` 丢掉非法 ID，于是`topic_ids: [0]`、`[abc]
 *   过滤后变成空数组，接着走进全库分支——一个写错的参数会变成一次 *   耗时七八分钟的全库扫描，还会给出用户压根没想要的结果范围。
 *   现在只认「压根没传」和 `undefined/null` 为未指定；显式传了非法值就报错。
 *
 * @param {object} config
 * @param {number[]|undefined|null} docIds
 * @param {number[]|undefined|null} topicIds
 * @returns {Promise<{mode:string, topicIds:number[]|null, docIds:number[],
 *                    docs:Array|null, docTopics:Map<number,number>,
 *                    docsOutsideScope:number[]}>}
 */
async function resolveScanScope(config, docIds, topicIds) {
  // 空数组的处理要区分「没传」和「传了个空的」：
  // 上层 runSimilarScan 的默认值就是[]，那是没指定，必须当未传处理。
  // 但用户模型显式写了 `topic_ids: []` 时语义含糊，宁可报错让他明确。
  const ids = normalizeIdList(docIds, 'doc_ids');
  const topics = normalizeIdList(topicIds, 'topic_ids');

  // 指定了文档就要先确认它们存在（并顺手记下所属主题，仅用于展示排查）。
  const docTopics = new Map();
  if (ids.length) {
    const failures = [];
    await mapWithConcurrency(ids, async (id) => {
      try {
        const detail = await assertDocExists(config, id);
        const t = Number(detail?.topic_id) || 0;
        if (t) docTopics.set(id, t);
      } catch (error) {
        failures.push(`${id}${error?.message || '查询失败'}）`);
      }
    });
    if (docTopics.size !== ids.length) {
      const missing = ids.filter((id) => !docTopics.has(id));
      const detail = failures.length ? `${failures.join('、')}` : '';
      throw new ToolError('NOT_FOUND', `文档 ${missing.join('、')} 不存在或无权访问${detail}`);
    }
  }

  // 同时给了主题：落在范围外的文档要明确指出来。
  // 不报错——用户的意图可能是在这几个主题里查，顺带标记这份文档。
  // 但必须让他知道这份文档根本不在扫描范围内，否则会以为查过了。
  const docsOutsideScope = topics.length
    ? ids.filter((id) => {
        const t = docTopics.get(id) || 0;
        return t && !topics.includes(t);
      })
    : [];

  // 给了主题：只扫这些主题。
  if (topics.length) {
    return { mode: 'topic_list', topicIds: topics, docIds: ids, docs: null, docTopics, docsOutsideScope };
  }
  // 没给主题：一律全库。topicIds null fetchSimhashes 自己拉全主题。
  return { mode: 'all_topics', topicIds: null, docIds: ids, docs: null, docTopics, docsOutsideScope };
}

/**
 * 校验并归一化 ID 列表。
 *
 * 「没传」与「传了但全是非法值」必须区分开——见 resolveScanScope 的说明。
 *
 * @param {Array<number|string>|undefined|null} value
 * @param {string} label 用于报错的参数名
 * @returns {number[]} 去重后的正整数数组 * @throws {ToolError} 传入非数组、含非正整数、或显式空数组时
 */
function normalizeIdList(value, label, { explicitEmptyIsError = false } = {}) {
  if (value === undefined || value === null) return [];
  const raw = Array.isArray(value) ? value : [value];
  // 显式空数组：用户写了这个参数却什么也没给，语义含糊。
  // 宁可报错让他明确，也不能替他决定"那就全库吗。
  if (!raw.length) {
    if (explicitEmptyIsError) {
      throw new ToolError('CONFIG', `${label} 是空数组：要么不传（默认全库），要么给出具体的正整数 ID`);
    }
    return [];
  }
  const out = [];
  const bad = [];
  for (const item of raw) {
    // 只接受真正的正整数；字符串数字（"10904"）也接受。
    // 因为 CLI 和模型传参时经常是字符串。
    const n = typeof item === 'string' && item.trim() !== '' ? Number(item) : item;
    if (typeof n === 'number' && Number.isInteger(n) && n > 0) {
      if (!out.includes(n)) out.push(n);
    } else {
      bad.push(String(item));
    }
  }
  if (bad.length) {
    // 报错要给出下一步怎么做：用户常说「查一个test1011 主题」，
    // 把主题名直接塞进 topic_ids 在这里会挂掉，必须点明要先用名称ID。
    const hint = label === 'topic_ids'
      ? '。如果手上是主题**名称**（如 test1011），先用 docchain_topic_info 按名称查出topic_id 再传'
      : '';
    throw new ToolError('CONFIG', `${label} 含非法 ID：${bad.join('、')}。只能传正整数${hint}`);
  }
  return out;
}

/**
 * 全库/多主题查重：取指纹本地比对 归组 报告。
 *
 * 数据源是 `meta_field_query` 里的 simhash 字段，**不再逐篇查 doc/similar**。
 * 后者对存量文档恒返回0 条、对同一篇又只回固定条数，拿它做全库查重
 * 会同时漏掉老文档和同批内的重复关系。详见 SIMILAR_SIMHASH_THRESHOLD 上方的说明。
 *
 * @param {object} config
 * @param {{docIds?:number[], topicIds?:number[], size?:number, detail?:boolean,
 *          onProgress?:Function, signal?:AbortSignal|null}} params
 * @returns {Promise<object>}
 */
async function runSimilarScan(config, { docIds = [], topicIds = [], size = SIMILAR_DEFAULT_SIZE, detail = false, onProgress = null, signal = null } = {}) {
  const warnings = [];
  const startedAt = new Date();
  // 到这一层，undefined 表示"调用方没指定"，[] 表示"指定了但为空"—。
  // 后者是参数错误，不能当成那就全库吗。
  const scope = await resolveScanScope(config, docIds, topicIds);
  const queryDocIds = scope.docIds;

  if (scope.docsOutsideScope.length) {
    warnings.push(
      `文档 ${scope.docsOutsideScope.join('、')} 不在本次指定的主题范围内，` +
        '它们不会参与比对（报告里也不会出现「含指定文档」的标记）。',
    );
  }

  // 批量取范围内文档的simhash。
  const fetched = await fetchSimhashes(config, scope.topicIds, { onProgress, signal });
  const docs = fetched.docs;
  const stats = buildScanStats(fetched);

  if (fetched.cancelled) {
    warnings.push('扫描已被取消，下面是取消之前已取到的部分结果*不代表完整检测*。');
  }
  if (fetched.failedTopicList.length) {
    const shown = fetched.failedTopicList.slice(0, 5)
      .map((t) => `${t.topic_id}${t.reason}）`).join('。');
    const more = fetched.failedTopicList.length > 5 ? ` 等 ${fetched.failedTopicList.length} 个` : '';
    warnings.push(`有 ${fetched.failedTopicList.length} 个主题的内容读取失败，可能漏查：${shown}${more}`);
  }
  if (fetched.truncatedTopicList.length) {
    const shown = fetched.truncatedTopicList.slice(0, 5)
      .map((t) => `主题 ${t.topic_id} 报告 ${t.reported} 篇、实只${t.fetched} 篇`).join('。');
    const more = fetched.truncatedTopicList.length > 5 ? ` 等 ${fetched.truncatedTopicList.length} 个` : '';
    warnings.push(
      `有 ${fetched.truncatedTopicList.length} 个主题未能完整读取，这些主题内可能漏检重复${shown}${more}`,
    );
  }
  // 没有可参与比对的指纹时，**具体原因**给结论，
  //    不能一律说成范围内没有文档——那会把"查不了谎报户没有重复"。
  if (!docs.length) {
    return emptyScanPayload(scope, stats, warnings, { startedAt, signal });
  }

  //  md5（精确指纹）。失败不影响主流程——simhash 那套结论已经成立。
  //     拿不到md5 只是少了"字节完全相同"这层确证，报告里如实标注即可。
  let md5Info = { md5ByDocId: new Map(), scannedDocs: 0, withMd5: 0, failedTopicList: [], truncatedTopicList: [], cancelled: false };
  try {
    md5Info = await fetchFileMd5s(config, scope.topicIds, { onProgress, signal });
    if (md5Info.failedTopicList.length) {
      warnings.push(
        `有 ${md5Info.failedTopicList.length} 个主题的 md5 读取失败，这些主题内的文档无法做字节级确证：` +
          md5Info.failedTopicList.slice(0, 5).map((t) => `${t.topic_id}${t.reason}）`).join('、'),
      );
    }
  } catch (error) {
    warnings.push(`md5 读取失败${error?.message || error}），本次只给出内容相似度的结论，无法做字节级确证。`);
  }

  // 本地按海明距离归组。
  const groups = groupBySimhash(docs, SIMILAR_SIMHASH_THRESHOLD);
  for (const group of groups) {
    group.contains_query = group.members.some((m) => queryDocIds.includes(m.doc_id));
    for (const member of group.members) member.is_query = queryDocIds.includes(member.doc_id);
  }
  // 「含指定文档」的组置顶。
  groups.sort((x, y) => {
    if (x.contains_query !== y.contains_query) return x.contains_query ? -1 : 1;
    if (y.size !== x.size) return y.size - x.size;
    const minX = x.hamming_range.min ?? Number.MAX_SAFE_INTEGER;
    const minY = y.hamming_range.min ?? Number.MAX_SAFE_INTEGER;
    return minX - minY;
  });
  groups.forEach((g, i) => {
    g.group_no = i + 1;
  });

  //  md5 子组统计并到每个 simhash 组上，并做置信度升级。
  //
  // 升级规则只有一条：**整组 md5 完全一致**（每篇都有 md5 且只有一种）时，
  // 高置信重复升为"已确证重复——文件名+大小一致只是推断，
  // md5 相同是字节级铁证。其余情况（md5 不一致或有人md5）一律不升级。
  // 增量信息写在 md5_stats 里，由报告如实呈现，绝不猜测。
  const md5ByDocId = md5Info.md5ByDocId;
  for (const group of groups) {
    attachMd5ToGroup(group, md5ByDocId);
    // 确证 / 否定 / 判定不了，三种结论在这里一次定完。
    // 「内容相近但字节不同」的组不删，留在 payload 里供模型回答。
    // 但报告正文不列——用户要的是最终结果，不是粗筛的半成品。
    const c = concludeByMd5(group);
    group.dup_confidence = c.level;
    group.dup_confidence_label = c.label;
    group.dup_confidence_reason = c.reason;
    if (c.note) group.dup_confidence_note = c.note;
  }

  // 报告正文只收「能站住的重复」：md5 确证的、元数据高置信的，以及图片组。
  //
  // 为什么精确判定的组也要留：报告里要能看出这组横跨了哪些主题、都是哪几个
  // doc_id，这些只有simhash 组身上有（md5 组只有id 和名字）。
  // 它们本来就会被md5 升级成confirmed，所以这里是**兜底**不是主路径。
  const isReportGroup = (g) => g.dup_confidence !== 'unrelated';
  const excludedGroups = groups.filter((g) => !isReportGroup(g));

  // 标注图片/扫描件：它们的相似度来自 OCR 模板字段，不代表内容重复。
  const imageGroups = annotateImageGroups(groups);
  if (imageGroups) {
    warnings.push(
      `有 ${imageGroups} 个组含图片/扫描件（.jpg/.png/.pdf 等）。这类文档的内容是 OCR 识别出来的文本，` +
        '而表单类扫描件的模板字段（姓名、证件号、落款）高度雷同，容易被判为相似——' +
        '这些组已单独放在报告末尾的「图片/扫描件」区，请核对正文内容后再认定重复。',
    );
  }

  // 分区：纯文档组在前，图片/扫描件组在后。
  //
  // 为什么要分：实测全库最大的几个组（814 / 369 / 161 篇）全是
  // "教育部学籍在线验证报告"保密承诺出这类不同人的证件扫描件，
  // OCR 出来的模板字段一模一样。它们排在报告最前面，用户第一眼  // 就会以为工具把不相干的东西判成了重复，从而不信任整份报告。
  // 分开之后，开头看到的是真正的文档重复。
  //
  // **每个区内部都要把「同质内容嫌疑」压到最后**：groupBySimhash 里排过一次，
  // 但这里重新拼装顺序会覆盖掉它——实测就出现过第 3247 组是短文本碰撞组。
  // 混在真重复中间，用户照样会先看到最不准的结果。
  const reported = groups.filter(isReportGroup);
  const docGroups = reported.filter((g) => g.image_count === 0);
  const imgGroups = reported.filter((g) => g.image_count > 0);
  // 相邻区内按置信度排序，区内再独立从 1 编号。不能先在拼装后的整张表上排序再编号，
  // 也不能跨区使用上一区的序号/排位。
  for (const [section, groupList] of [['doc', docGroups], ['image', imgGroups]]) {
    groupList.sort((a, b) => {
      const rank = (g) => (g.dup_confidence === 'homogeneous' ? 1 : 0);
      return rank(a) - rank(b); // 同置信度保持组生成时的相对顺序（稳定排序）
    });
    groupList.forEach((g, i) => {
      g.group_no = i + 1;
      g.section = section;
    });
  }
  const ordered = [...docGroups, ...imgGroups];
  groups.length = 0;
  groups.push(...ordered);

  // 补主题名，报告里要能看出这组横跨了哪些主题。
  //
  // 本工具*只用到三个接口*，改代码时不要再引入别的。
  //   · GET  /v1/topic/list_by_pagination   —列主题（仅全库扫描需要）
  //   · POST /v1/doc_info/meta_field_query  —doc_id/path/topic_id/simhash（核心）
  //   · GET  /v1/topic/info?topic_id=       —topic_id 主题名（就是这一段）
  // 另外指定 doc_ids 时会GET /v1/doc/filedetail 校验文档存在。
  //
  // 已废弃、不要绕回去的两个接口：
  //   · GET /v1/doc/similar —存量文档恒返回0 条，且每篇只回固定条数，
  //     拿它做全库查重会同时漏掉老文档和同批内的重复关系。
  //   · GET /v1/doc/list    —page 参数无效、size 硬顶 10000，取不全。
  const topicNameCache = new Map();
  // md5 否掉的组也会进报告（单独一节），它们的主题名同样要补，
  // 否则那一节的主题列全是裸 id，用户看不出是哪个知识库的。
  for (const group of [...groups, ...excludedGroups]) {
    for (const member of group.members) {
      if (member.topic_id) member.topic_name = await fetchTopicName(config, member.topic_id, topicNameCache);
    }
  }

  // 本次扫描范围的*主题名*：报告标题要写「test1011 主题下」，
  // 光有 scope.scanned_topic_ids（一串数字）用户看不出查的是哪个知识库。
  //
  // 只在指定主题时取~5 个，且多数已被上面的成员循环预热到缓存里）；
  // 全库扫描是几千个主题，逐个取名纯属浪费——那种情况标题直接写「全库扫描」。
  const scopeTopicNames = [];
  if (Array.isArray(scope.topicIds) && scope.topicIds.length) {
    for (const tid of scope.topicIds) {
      scopeTopicNames.push({
        topic_id: tid,
        // 取名失败就是 null，报告里退回显示ID，不编名字。
        name: await fetchTopicName(config, tid, topicNameCache),
      });
    }
  }

  const totalDocs = groups.reduce((sum, g) => sum + g.size, 0);

  // · md5 独立发现的重复：**simhash 那一遍看不到的**
  //
  // 最有价值的就是这批——没有指纹的文档，simhash 完全覆盖不到。
  // 但它们有 md5。实测全库1.87 万篇无指纹，纯靠 simhash 会整批漏掉。
  //
  // 口径要说清楚：这里只列**没有任何成员出现在simhash 组里**"md5 组，
  // 否则会和上面 1983 组重复展示，用户以为重复数量翻倍了。
  const simhashGroupedIds = new Set();
  for (const g of groups) for (const m of g.members) simhashGroupedIds.add(m.doc_id);
  const docById = new Map();
  for (const d of docs) docById.set(d.doc_id, d);
  // md5 组里可能有simhash 那遍没取到的文档（无指纹 / 缺记录）。
  // 它们的文件名要单独查——但只查命中的，不查全库。
  const allMd5Groups = groupByMd5(md5ByDocId, docById);
  const md5OnlyGroups = allMd5Groups.filter((g) => g.doc_ids.some((id) => !simhashGroupedIds.has(id)));
  const missingNameIds = new Set();
  for (const g of md5OnlyGroups) for (const m of g.members) if (!m.doc_name) missingNameIds.add(m.doc_id);
  const md5TopicNameCache = new Map();
  if (missingNameIds.size) {
    // 上限 500 篇，避免极端情况把报告生成拖死；超出的在报告里如实说明。
    let filled = 0;
    for (const id of missingNameIds) {
      if (filled >= 500) break;
      try {
        const info = await assertDocExists(config, id);
        const member = md5OnlyGroups.flatMap((g) => g.members).find((m) => m.doc_id === id);
        if (member) {
          member.doc_name = info.name;
          member.topic_id = member.topic_id || info.topic_id;
        }
        filled += 1;
      } catch { /* 单篇查不到就留空，不编*/ }
    }
  }
  for (const g of md5OnlyGroups) {
    for (const m of g.members) {
      if (m.topic_id) m.topic_name = await fetchTopicName(config, m.topic_id, md5TopicNameCache);
    }
  }
  const md5OnlyDocs = md5OnlyGroups.reduce((s, g) => s + g.size, 0);

  // ---- 弹层要用「文档原文」：在生成 HTML 之前把三区成员的正文抓好 ----
  // 只抓这三个区：文档重复 / 内容相近但字节不同 / 图片·扫描件。
  // 精确重复的组是 md5 一致的多份副本，看一篇就够；未完成解析没正文可抓。
  // 全库扫描同样抓（用户的实际情况是「全库」≈自己那一批文档，不是五万篇总量）。
  const notComparedDocs = buildNotCompared(stats, fetched);
  const docContents = new Map(); // doc_id -> { ok, blocks }
  const imageCache = new Map();  // 图片 url -> data uri
  const contentIds = [];
  // 先把每篇文档里图片 url 对应的原图抓回来（读 content 时一起做），
  // 这样弹层渲染时直接引用 data uri，不用再请求。
  const contentImages = new Map(); // doc_id -> Map(url -> data uri)
  const pushContentId = (id) => {
    const n = Number(id) || 0;
    if (n && !contentIds.includes(n)) contentIds.push(n);
  };
  for (const g of [...groups, ...excludedGroups]) {
    // 同组里 md5 相同的成员字节完全相同，只嵌代表一篇（doc_id 最小）。
    const leader = md5LeaderMap(g.members || []);
    for (const m of g.members || []) {
      if (leader.get(Number(m.doc_id)) === Number(m.doc_id)) pushContentId(m.doc_id);
    }
  }
  for (const g of md5OnlyGroups) {
    // 精确重复组 md5 全组一致 → 整组只嵌最小 doc_id 一篇。
    const ids = (g.members || []).map((m) => Number(m?.doc_id) || 0).filter(Boolean);
    if (ids.length) pushContentId(Math.min(...ids));
  }
  for (const s of notComparedDocs.samples || []) pushContentId(s.doc_id);
  const idsToFetch = [...new Set(contentIds)];
  await mapWithConcurrency(idsToFetch, async (id) => {
    const content = await fetchDocFullContent(config, id);
    docContents.set(id, content);
    if (!content?.ok) return;
    for (const block of content.blocks || []) {
      if (block.type !== 'image' || !block.url) continue;
      if (!imageCache.has(block.url)) {
        imageCache.set(block.url, await fetchDocImageDataUri(config, id, block.url));
      }
      if (!contentImages.has(id)) contentImages.set(id, new Map());
      contentImages.get(id).set(block.url, imageCache.get(block.url));
    }
  }, 6);
  const payload = {
    ok: true,
    mode: 'similar',
    // 统计口径只在这里算一次，报告层直接读，不再自己重算。
    // 之前 topic_count 被塞进文档总数"就是各层各算一遍造成的。
    scope: {
      mode: scope.mode,
      ...stats,
      // 报告文件名要用它区分任务，别删。
      scanned_topic_ids: Array.isArray(scope.topicIds) ? [...scope.topicIds].sort((a, b) => a - b) : [],
      // 同上，但带名字：报告标题要写「test1011 主题下」。
      // name null 表示取名失败，报告退回只显示 ID。
      topic_names: scopeTopicNames,
      doc_filter: queryDocIds,
      threshold: SIMILAR_SIMHASH_THRESHOLD,
      scanned_at: startedAt.toISOString(),
    },
    total_groups: groups.length,
    total_docs: totalDocs,
    document_group_count: docGroups.length,
    image_group_count: imgGroups.length,
    // 全量分布：payload 精简后只剩前 40 组，光看 groups 数不出全库有多少组
    // 可以直接认定重复"。这里给全量聚合，模型才能一句话说清全貌。
    dup_confidence_counts: countBy(groups, (g) => g.dup_confidence, ['confirmed', 'high', 'verify', 'homogeneous']),
    // md5 判为非重复的组：**不进主报告正文**，单独成一节（默认折叠），
    // 因为其中混着两种成因——内容真的改过，和内容没变、只是保存方式不同    // （另存换软件重新上传都会变字节）。后者其实还是重复，只是 md5 抓不到，
    // 直接丢掉等于把用户的重复藏起来，所以列出来让他自己判断。
    excluded_by_md5: buildExcludedByMd5(excludedGroups, { withGroups: true }),
    group_type_counts: countBy(groups, (g) => g.group_type, ['pairwise', 'chain']),
    // md5 精确判重的结果。simhash 把相近"、md5 完全相同"，两者互补：
    // md5 组若成员全在 simhash 组里，就只是给已有结论加确证（体现在组上的md5_stats）；
    // 只有成员没被 simhash 覆盖到的，才单列md5_only_groups 里，避免重复计数。
    md5: {
      available: md5Info.withMd5,
      scanned: md5Info.scannedDocs,
      failed_topics: md5Info.failedTopicList.length,
      total_groups: allMd5Groups.length,
      total_docs: allMd5Groups.reduce((s, g) => s + g.size, 0),
      only_groups: md5OnlyGroups.length,
      only_docs: md5OnlyDocs,
    },
    md5_only_groups: md5OnlyGroups,
    // 弹层用：每篇文档的正文块（text / table html / image 描述）与内嵌图片 data uri。
    doc_contents: Object.fromEntries(docContents),
    doc_images: Object.fromEntries(
      [...contentImages].map(([id, m]) => [id, Object.fromEntries(m)]),
    ),
    groups,
    // 未参与检测的文档单列出来，报告里单独成区，混在warnings 里看不见。
    not_compared: notComparedDocs,
    warnings,
    notes: [
      `分组依据：比较任意两篇文档的内容摘要，差异位数${SIMILAR_SIMHASH_THRESHOLD} 判为重复。`,
      '分组与主题无关：不同主题下的两篇文档只要内容够接近，就归入同一组。',
      '海明距离 0 表示内容摘要完全相同，但从**不代表正文逐字相同**。',
      `本次${stats.valid_simhash_docs} 篇文档参与比对；未完成解析的文档无法参与。`,
    ],
  };

  // 报告。无结果的路径也走同一个attachReport，避免两处口径漂移。
  return attachReport(payload, warnings);
}

/**
 * 「内容相近但字节不同」的组汇总。
 *
 * 报告正文不把它们混进重复列表（md5 说不一致，不能确认是同一份文件）。
 * *也不能不给*：这批里混着两种成因，
 *   · 内容真的改过（不同版本）→ 确实不是重复
  *   · 内容没变、只是保存方式不同（另存 / 换软件/ 重新上传）→ 其实还是重复
 * md5 分不出这两者（它只看字节），所以列出来让人自己判断。
 *
 * @param {object[]} groups
 * @param {{withGroups?: boolean}} opts withGroups 为真时附带可渲染的完整组
 * @returns {object}
 */
function buildExcludedByMd5(groups, { withGroups = false } = {}) {
  const list = Array.isArray(groups) ? groups : [];
  const out = {
    group_count: list.length,
    doc_count: list.reduce((s, g) => s + (g.size || 0), 0),
    sample_groups: list.slice(0, 5).map((g) => ({
      size: g.size,
      md5_distinct: g.md5_stats?.distinct ?? null,
      reason: g.dup_confidence_reason,
      sample_members: (g.members || []).slice(0, 3).map((m) => ({
        doc_id: m.doc_id,
        doc_name: m.doc_name,
        topic_id: m.topic_id,
      })),
    })),
  };
  if (!withGroups) return out;
  // 报告要渲染完整成员表，所以给组本身；大组只保留前 20 篇样例，
  // 全量名单没有业务价值（这些组的结论就是"不是同一份文件）。
  out.groups = list.map((g, i) => ({
    group_no: i + 1,
    size: g.size,
    group_type: g.group_type,
    hamming_range: g.hamming_range,
    pair_count: g.pair_count,
    possible_pair_count: g.possible_pair_count,
    pair_coverage: g.pair_coverage,
    image_count: g.image_count,
    md5_stats: g.md5_stats,
    dup_confidence_reason: g.dup_confidence_reason,
    members: (g.members || []).slice(0, 20).map((m) => ({
      doc_id: m.doc_id,
      doc_name: m.doc_name,
      topic_id: m.topic_id,
      topic_name: m.topic_name,
      file_size: m.file_size,
      md5: m.md5,
      md5_sub: m.md5_sub,
    })),
    members_omitted: Math.max(0, (g.members || []).length - 20),
  }));
  return out;
}

/**
 * 按某个字段统计分组数量，缺失的键记 0。
 *
 * 记 0 是必要的：报告和模型都要能直接读 `counts.homogeneous`。
 * 不能因为这一档恰好没有就变成 undefined。
 *
 * @template T
 * @param {T[]} items
 * @param {(item:T)=>string} pick
 * @param {string[]} keys 必须出现的键
 * @returns {Record<string, number>}
 */
function countBy(items, pick, keys) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const k of keys) out[k] = 0;
  for (const item of Array.isArray(items) ? items : []) {
    const k = pick(item);
    if (typeof k === 'string' && k) out[k] = (out[k] || 0) + 1;
  }
  return out;
}

/** 范围内一篇文档都没有时的最小返回。 */
function emptyScanPayload(scope, stats, warnings, { startedAt = new Date(), signal = null } = {}) {
  const outcome = classifyScanOutcome(stats, { cancelled: Boolean(signal?.aborted) });
  const conclusions = {
    no_docs: '该范围内没有任何文档，无需比对。',
    no_fingerprint: `该范围内有${stats.scanned_docs} 篇文档，**没有一篇完成了内容解析**，` +
      '因此无法判断它们之间是否存在重复。这不等于没有重复文档"。',
    all_failed: '所有主题的内容读取都失败了**无法判断是否存在重复文档**。',
    partial_no_group: `已检测的部分没有发现相似文档，但有${stats.failed_topics} 个主题读取失败、` +
      `${stats.truncated_topics} 个主题数据不完整，尚未检测到的范围内仍可能有重复。`,
    no_group: `已检测${stats.valid_simhash_docs} 篇文档，未发现内容差异位数${SIMILAR_SIMHASH_THRESHOLD} 的相似文档。`,
  };
  const payload = {
    ok: true,
    mode: 'similar',
    scope: {
      mode: scope.mode,
      ...stats,
      scanned_topic_ids: Array.isArray(scope.topicIds) ? [...scope.topicIds].sort((a, b) => a - b) : [],
      topic_names: [],
      doc_filter: scope.docIds,
      scanned_at: startedAt.toISOString(),
    },
    outcome,
    total_groups: 0,
    total_docs: 0,
    document_group_count: 0,
    image_group_count: 0,
    groups: [],
    dup_confidence_counts: { high: 0, verify: 0, homogeneous: 0 },
    group_type_counts: { pairwise: 0, chain: 0 },
    not_compared: buildNotCompared(stats, null),
    warnings,
    notes: [conclusions[outcome] || conclusions.no_group],
  };
  // 即使一组也没有，也要出报告：报告里有统计口径和"为什么没查到"。
  // 只回一句没有重复"会让用户没法判断这次检测到底可不可信。
  return attachReport(payload, warnings);
}

/**
 * 生成并落盘 HTML 报告。
 *
 * 抽成函数是因为*有结果*和*无结果*两条路径都要出报告，
 * 重复写两遍必然会出现统计口径不一致。
 *
 * @param {object} payload
 * @param {string[]} warnings 会被追加降级提示
 * @returns {object} 同一个payload（report 字段已填充）
 */
function attachReport(payload, warnings) {
  // 只出 HTML 一份报告：Markdown 版已下线，不再有降级链。
  // 写文件失败就直接说明原因，不让调用方拿到一份「看起来成功」的空报告。
  const html = buildGroupListHtml(payload);
  const htmlWritten = writeGroupReportFile(payload, html);
  if (htmlWritten) {
    payload.report = { html, path: htmlWritten.path, file_name: htmlWritten.fileName, format: 'html' };
  } else {
    payload.report = { format: 'none' };
    warnings.push('HTML 报告写文件失败：请检查报告目录是否有写入权限，以及磁盘是否已满');
  }
  // 弹层正文/图片 base64 只服务于报告 HTML；嵌进返回给模型的 payload 会把上下文撑爆
  // （几十篇文档 × 正文/图片 = 几 MB）。HTML 已生成，这里统一剥离。
  delete payload.doc_contents;
  delete payload.doc_images;
  return slimPayload(payload);
}

/**
 * 分组太多时精简返回给模型的 payload。
 *
 * 全库扫描实测 1982 组、1106 篇文档，完整 payload 连内联 HTML
 * 有十几MB，塞进上下文既没必要也不安全—*完整名单本来就在报告文件里*。
 * 所以超过阈值时只保留：统计数字 + 前 N 组概要（不含成员明细）的报告路径。
 * 并明确告诉模型剩下的去报告里看"。
 *
 * 阈值以下原样返回，不做任何裁剪——小范围扫描正是需要全量数据的时候。
 *
 * @param {object} payload
 * @returns {object} 同一个对象（可能已裁剪）
 */
function slimPayload(payload) {
  const groups = Array.isArray(payload?.groups) ? payload.groups : [];
  // 大扫描才裁：组数多，或者成员总数多。
  const bigByGroups = groups.length > SIMILAR_PAYLOAD_MAX_GROUPS;
  const bigByMembers = (payload?.total_docs || 0) > SIMILAR_PAYLOAD_MAX_DOCS;
  if (!bigByGroups && !bigByMembers) return payload;

  const kept = groups.slice(0, SIMILAR_PAYLOAD_MAX_GROUPS).map((g) => ({
    group_no: g.group_no,
    size: g.size,
    group_type: g.group_type,
    dup_confidence: g.dup_confidence,
    dup_confidence_label: g.dup_confidence_label,
    dup_confidence_reason: g.dup_confidence_reason,
    hamming_range: g.hamming_range,
    pair_count: g.pair_count,
    possible_pair_count: g.possible_pair_count,
    pair_coverage: g.pair_coverage,
    contains_query: g.contains_query,
    section: g.section,
    image_count: g.image_count,
    // md5 结论要完整带过去：它只有几个数字，但正是"这一组到底是不是同一份文件
    // 的判据。精简掉它，模型就只能看到"已确证重复却不知道为什么。
    md5_stats: g.md5_stats,
    md5_uniform: g.md5_uniform,
    md5_empty: g.md5_empty,
    dup_confidence_note: g.dup_confidence_note,
    // 只留前几篇给人看的样例；完整成员在报告文件里。
    sample_members: (g.members || []).slice(0, 5).map((m) => ({
      doc_id: m.doc_id,
      doc_name: m.doc_name,
      topic_id: m.topic_id,
      topic_name: m.topic_name,
      is_query: m.is_query,
      // 子组号让模型能说清哪几篇属于同一个md5 子组"，不占多少体积。
      md5_sub: m.md5_sub,
    })),
  }));

  payload.groups = kept;
  payload.groups_omitted = groups.length - kept.length;
  payload.payload_slimmed = true;
  // 被排除的组本来就只给计数+5 组样例，体积可控，不用再裁
  // md5 独立发现的组同样要裁：实测全库1153 组，全量塞进 payload 会和
  // groups 一样撑爆上下文。规则与 groups 一致（40 组、每组至多5 篇样例）。
  // *总数保留在payload.md5 *，模型仍然能报出全貌。
  const md5Only = Array.isArray(payload.md5_only_groups) ? payload.md5_only_groups : [];
  if (md5Only.length > SIMILAR_PAYLOAD_MAX_GROUPS) {
    payload.md5_only_groups = md5Only.slice(0, SIMILAR_PAYLOAD_MAX_GROUPS).map((g) => ({
      md5: g.md5,
      size: g.size,
      doc_ids: g.doc_ids.slice(0, 50),
      members: (g.members || []).slice(0, 5).map((m) => ({
        doc_id: m.doc_id,
        doc_name: m.doc_name,
        topic_id: m.topic_id,
        topic_name: m.topic_name,
      })),
    }));
    payload.md5_only_groups_omitted = md5Only.length - SIMILAR_PAYLOAD_MAX_GROUPS;
  }
  // 「内容相近但字节不同」的组同样要裁：实测 810 × 每篇一条记录，
  // 全量塞进 payload 会白白占掉几 MB 上下文。总数保留在group_count 里。
  const near = payload.excluded_by_md5?.groups;
  if (Array.isArray(near) && near.length > SIMILAR_PAYLOAD_MAX_GROUPS) {
    payload.excluded_by_md5 = {
      ...payload.excluded_by_md5,
      groups: near.slice(0, SIMILAR_PAYLOAD_MAX_GROUPS),
      groups_omitted: near.length - SIMILAR_PAYLOAD_MAX_GROUPS,
    };
  }
  // 内联 HTML 与完整名单重复，大扫描时去掉，报告文件里有。
  if (payload.report && typeof payload.report === 'object') {
    delete payload.report.html;
  }
  payload.notes = [
    ...(Array.isArray(payload.notes) ? payload.notes : []),
    `组数较多，本次只返回前${kept.length} 组的概要（每组至多5 篇样例），` +
      `其余 ${payload.groups_omitted} 组请查看报告文件 ${payload.report?.file_name || ''}。`,
  ];
  return payload;
}

/**
 * 把 fetchSimhashes 的返回值折算成对外统计口径。
 *
 * **只做搬运和除法，不做任何估算**：拿不到服务端总数就退回 `total_reported_docs`
 * 就是 null，不能拿 `scanned_docs` 冒充——那正是之前 topic_count 出错的根源。
 *
 * @param {object} fetched fetchSimhashes 的返回。
 * @returns {object} 供 payload.scope 使用的统计字段 */
function buildScanStats(fetched) {
  const scannedDocs = Number(fetched?.scannedDocs) || 0;
  const valid = Number(fetched?.validSimhashDocs) || 0;
  const without = Number(fetched?.withoutSimhash) || 0;
  const invalid = Number(fetched?.invalidSimhash) || 0;
  const failed = Array.isArray(fetched?.failedTopicList) ? fetched.failedTopicList.length : 0;
  const truncated = Array.isArray(fetched?.truncatedTopicList) ? fetched.truncatedTopicList.length : 0;
  const planned = Number(fetched?.plannedTopics) || 0;
  const scannedTopics = Number(fetched?.scannedTopics) || 0;
  const reported = fetched?.totalReportedDocs === null || fetched?.totalReportedDocs === undefined
    ? null
    : Number(fetched.totalReportedDocs);
  return {
    topic_count: planned,
    scanned_topics: scannedTopics,
    total_reported_docs: reported,
    scanned_docs: scannedDocs,
    valid_simhash_docs: valid,
    without_simhash: without,
    invalid_simhash: invalid,
    not_compared_docs: without + invalid,
    failed_topics: failed,
    truncated_topics: truncated,
    // 覆盖率= 能参与比对的文档 / 实际取到的文档。取不到文档时为 null，不再0 也不再1。
    coverage_rate: scannedDocs > 0 ? valid / scannedDocs : null,
    // complete / partial / failed，见 classifyScanOutcome。
    status: classifyScanOutcome({ scanned_docs: scannedDocs, valid_simhash_docs: valid, failed_topics: failed, truncated_topics: truncated, scanned_topics: scannedTopics }),
  };
}

/**
 * 判定扫描状态与结论类型。
 *
 * 为什么要单独一个函数：**「没查到」和「查不了」必须分开**。
 * 之前只要没有指纹就返回该范围内没有任何文档"，等于把三类完全不同的 * 情况都说成了同一句，用户会以为库里真的没有重复。
 *
 * @param {object} stats
 * @param {{cancelled?:boolean}} [opts]
 * @returns {string} complete / partial / failed
 */
function classifyScanOutcome(stats, opts = {}) {
  const scanned = Number(stats?.scanned_docs) || 0;
  const valid = Number(stats?.valid_simhash_docs) || 0;
  const failed = Number(stats?.failed_topics) || 0;
  const truncated = Number(stats?.truncated_topics) || 0;
  const scannedTopics = Number(stats?.scanned_topics) || 0;

  if (opts.cancelled) return 'failed';
  // 一个主题都没读成功：不是没有重复"，是"没法判断"。
  if (scannedTopics === 0 && failed > 0) return 'failed';
  if (scanned === 0) return 'empty';
  if (valid === 0) return 'no_fingerprint';
  if (failed > 0 || truncated > 0 || valid < scanned) return 'partial';
  return 'complete';
}

/**
 * 「未参与检测的文档」区块数据。
 *
 * 只列**程序真实拿到证据**的原因（缺指纹 / 指纹非法），
 * 服务端没给的（解析失败、正在解析、内容过短）一律标 unknown。
 * 不猜——猜错的分类比不分类更误导。
 *
 * @param {object} stats
 * @param {object|null} fetched
 * @returns {{total:number, by_reason:object, samples:Array}}
 */
function buildNotCompared(stats, fetched) {
  const list = Array.isArray(fetched?.withoutSimhashDocs) ? fetched.withoutSimhashDocs : [];
  const byReason = { missing: 0, invalid: 0 };
  for (const item of list) {
    const key = item?.reason === 'invalid' ? 'invalid' : 'missing';
    byReason[key] += 1;
  }
  return {
    total: Number(stats?.not_compared_docs) || 0,
    by_reason: {
      missing: Number(stats?.without_simhash) || byReason.missing,
      invalid: Number(stats?.invalid_simhash) || byReason.invalid,
      // 服务端目前不返回解析状态，这里如实写0 而不是编一个数。
      unknown: 0,
    },
    // 只留前200 条给报告做样例，避免 payload 撑爆上下文。
    samples: list.slice(0, 200),
    truncated_sample: list.length > 200,
  };
}

async function runSimilarDocs(config, params = {}) {
  const docId = Number(params.docId);
  if (!Number.isInteger(docId) || docId <= 0) {
    throw new ToolError('CONFIG', 'doc_id 必填，且必须是正整数');
  }
  const topicId = Number(params.topicId) > 0 ? Number(params.topicId) : null;
  // mode 优先于detail：mode 是后来加的显式语义，detail 保留兼容。
  // 不传 mode 时按 detail 推：detail=false coarse，否则fine。
  // 这样老调用（只传 detail）行为不变。
  const requestedMode = params.mode;
  const mode = requestedMode === SIMILAR_MODE_COARSE || requestedMode === SIMILAR_MODE_FINE
    ? requestedMode
    : params.detail === false
      ? SIMILAR_MODE_COARSE
      : SIMILAR_MODE_FINE;
  const detail = mode === SIMILAR_MODE_FINE;
  const group = params.group === true;
  const warnings = [];

  // 粗筛阶段的最小相似度：只在客户端过滤，服务端没有这个参数。
  // 默认不过滤（0）：你说这一个文档的重复文档不会很多"。
  // 少返回一条的代价比多返回一条大得多。
  const rawMinSim = Number(params.minSimilarity);
  const minSimilarity = Number.isFinite(rawMinSim) && rawMinSim > 0
    ? Math.min(100, Math.floor(rawMinSim))
    : 0;

  // size：服务端<=0 解释末尾切片"零条"，都跑最多返回几条无关。
  // 在客户端夹紧，绝不让非法值出去。
  const requestedSize = Number(params.size);
  let effectiveSize = SIMILAR_DEFAULT_SIZE;
  if (Number.isFinite(requestedSize) && requestedSize > 0) {
    effectiveSize = Math.min(Math.floor(requestedSize), SIMILAR_MAX_SIZE);
    if (requestedSize > SIMILAR_MAX_SIZE) {
      warnings.push(`size=${requestedSize} 超过上限，已按${SIMILAR_MAX_SIZE} 处理`);
    }
  } else if (params.size !== undefined && params.size !== null) {
    warnings.push(`size=${params.size} 无效（必须为正整数），已按默认${SIMILAR_DEFAULT_SIZE} 处理`);
  }

  // 先确认文档存在。服务端对不存在的id 静默返回 []，这一步是唯一的分水岭。
  //
  // 不指定主题时要拉全部主题（实测约 6 秒），这件事确认文档存在"彼此独立。
  // 并行发出去，用户少等一次往返。失败时不影响主流程，真正用到时再报错。
  const topicListPromise = !topicId
    ? fetchAllTopics(config).catch((error) => ({ error }))
    : null;

  const queriedDoc = await assertDocExists(config, docId);

  // 再确认主题存在（若给了）。
  if (topicId) await assertTopicExists(config, topicId);

  // 到这里两个参数都是真的，查相似度才有意义。
  //
  // 关键语义*不指明主题= 全量检索*。
  // 用户没说主题，通常就是不知道重复文档落在哪个主题下。
  // 此时任何"收窄到文档自身主题的默认值都会漏查  // （实测125676：全量10 篇，限定自身主题 10904 只有 9 篇）。
  // 所以topicId 为空时遍历全部主题分别查，而不是退化成"不传 topic_id"—。
  // 服务端在不传 topic_id 时几乎等于不查（实测只回 1 条）。
  let data;
  let scanInfo = null;
  if (topicId) {
    // 单主题快路径*但反向补全照样要做*。
    // 服务端在一个主题内也会漏（实测 topic 10904 正向只回 9 篇，
    // 漏掉的10.docx 只能靠反查捞回来）。早先这条路径跳过反查，
    // 结果"topic_id"不传 topic_id"给出 9 / 10 篇两种答案，
    // 同一个问题两种结果，用户看到的就是不稳定。
    data = await similarDocs(config, { docId, topicId, size: effectiveSize });
    const reverse = await completeByReverseLookup(config, {
      docId,
      size: effectiveSize,
      // 只在该主题内反查：用户既然限定了主题，就不该把别的主题的文档拉进来。
      known: (data || []).map((row) => ({ ...row, topic_id: Number(row?.topic_id) || topicId })),
      restrictTopics: [topicId],
      onWarn: (msg) => warnings.push(msg),
    });
    const seen = new Set((data || []).map((row) => Number(row?.doc_id)));
    for (const hit of reverse.items) {
      const id = Number(hit?.doc_id) || 0;
      if (id && !seen.has(id)) {
        seen.add(id);
        data.push(hit);
      }
    }
  } else {
    const prefetched = await topicListPromise;
    if (prefetched && prefetched.error) throw prefetched.error;
    const scan = await scanAllTopics(config, {
      docId,
      size: effectiveSize,
      topics: prefetched,
    });
    data = scan.items;
    scanInfo = scan;
    // 全量检索本身是**正常路径**，不该走 warnings 变成一条黄色警告框。
    // 它只说明"在什么范围查的，和"出问题了"是两件事。
    // 这个事实已经由payload.scope 承载，报告抬头会    // "（未指定主题，全量检索）" 一行小字标出来。
    // 只有真正可能漏查的情况（部分主题失败、扫描被截断）才升级成警告。
    if (scan.failedTopics) {
      warnings.push(
        `全量检索时${scan.failedTopics} 个主题查询失败，可能有漏查；` +
          '可指定topic_id 重查相关主题。',
      );
    }
    if (scan.truncated) {
      warnings.push(
        `主题总数 ${scan.topicCount} 超过扫描上限 ${SIMILAR_MAX_TOPIC_SCAN}，` +
          `只扫了前 ${scan.scannedTopics} 个，可能漏查。请指定 topic_id 精确查询。`,
      );
    }
  }
  const payload = buildSimilarPayload(data, {
    docId,
    topicId,
    size: params.size,
    effectiveSize,
    warnings,
  });
  // 全量检索的范围事实要留在payload 里，方便调用方和报告区分"查了哪些主题"。
  if (scanInfo) {
    payload.scope = {
      mode: 'all_topics',
      topic_count: scanInfo.topicCount,
      scanned_topics: scanInfo.scannedTopics,
      failed_topics: scanInfo.failedTopics,
      truncated: scanInfo.truncated,
    };
  } else {
    payload.scope = { mode: 'single_topic', topic_id: topicId, topic_count: 1, scanned_topics: 1 };
  }
  // buildSimilarPayload 只做了数组拷贝，后续 push 的必须共用同一个数组引用，
  // 否则"重复组多花了 N 次查询这类事后追加的提示会丢。
  payload.warnings = warnings;
  payload.queried = {
    doc_id: queriedDoc.doc_id,
    doc_name: queriedDoc.name,
    topic_id: queriedDoc.topic_id,
  };

  payload.mode = mode;

  // 粗筛阶段的相似度过滤：在客户端做，因为服务端没有阈值参数。
  // 只影响返回哪些对手"，不影响这些对手的相似度数值。
  if (minSimilarity > 0) {
    const before = payload.items.length;
    payload.items = payload.items.filter((hit) => Number(hit.similarity) >= minSimilarity);
    payload.total = payload.items.length;
    if (payload.items.length !== before) {
      warnings.push(
        `按 min_similarity=${minSimilarity} 过滤掉了 ${before - payload.items.length} 篇相似文档`,
      );
    }
  }
  // 相似度降序：粗筛的输出就是最像的排前面，调用方不用自己再排。
  payload.items.sort((x, y) => Number(y.similarity) - Number(x.similarity) || x.doc_id - y.doc_id);

  // 补主题名：报告里要显示这篇文档属于哪个主题"。
  // filedetail 只给 topic_id，名字得单独查；同一次调用内按topic 缓存。
  // 多个对手同属一个主题时只发一次请求。查不到就留 null，不影响主流程。
  const topicNameCache = new Map();
  payload.queried.topic_name = await fetchTopicName(config, payload.queried.topic_id, topicNameCache);
  for (const hit of payload.items) {
    hit.topic_name = await fetchTopicName(config, hit.topic_id, topicNameCache);
    // 跨主题命中要在报告里标出来：用户看到"这两个文档怎么会被放在一起比
    // 时，必须能在报告里自己找到答案。
    hit.cross_topic = Number(hit.topic_id) !== Number(payload.queried.topic_id);
  }

  // 粗筛到此为止：不拉正文、不出报告。
  // 实测粗筛 106ms、精细对比437ms，差的不是时间，明要不要读正文"。
  if (!detail) {
    payload.report = {
      format: 'none',
      note: '粗筛模式只返回相似文档清单；要看逐段说明请用 mode="fine"。',
    };
    // 粗筛也可以判断对手之间是否重复（纯相似度查询，不读正文）。
    if (group && payload.items.length > 1) {
      await attachDuplicateGroups(config, payload, docId, group, warnings);
    }
    return payload;
  }

  if (payload.total === 0) {
    payload.report = {
      format: 'none',
      note: '该范围内没有 simhash 判为相近的文档，无需生成报告。',
    };
    return payload;
  }

  // 逐段比对：拉两侧正文，本地全量交叉匹配。
  const details = [];
  let selfChunks = null;
  let selfSkipped = 0;
  let selfFromHtml = 0;
  for (const hit of payload.items) {
    const detailEntry = { pairs: [], chunkCount: 0, skippedChunks: 0, fromHtmlChunks: 0, lineNumbers: {} };
    // 正文读取可能重试：把这件事如实记warnings，用户才知道刚才服务器抖过。
    const retryNote = (docLabel) => (info) => {
      warnings.push(`文档 ${docLabel} 正文读取第${info.attempt} 次重试（${info.reason}）`);
    };
    try {
      if (!selfChunks) {
        const own = await fetchDocChunks(config, docId, { onRetry: retryNote(String(docId)) });
        selfChunks = own.chunks;
        selfSkipped = own.skipped;
        selfFromHtml = own.fromHtml || 0;
      }
      const other = await fetchDocChunks(config, hit.doc_id, { onRetry: retryNote(String(hit.doc_id)) });
      const pairs = compareChunks(selfChunks, other.chunks);
      detailEntry.pairs = pairs;
      detailEntry.chunkCount = pairs.length;
      // 被剔除的"只有格式残留"的配对数，报告里要如实写出来。
      detailEntry.noiseCount = pairs.noise || 0;
      // 同一行文字在文档内重复出现的次数（表格双表示），报告里要说明。
      detailEntry.repeatedSelf = pairs.repeatedSelf || 0;
      detailEntry.repeatedHit = pairs.repeatedHit || 0;
      detailEntry.skippedChunks = selfSkipped + other.skipped;
      detailEntry.fromHtmlChunks = selfFromHtml + (other.fromHtml || 0);
      // 覆盖率要按两侧正文总量算，所以把块列表也带上。
      detailEntry.summary = summarizeComparison(pairs, selfChunks, other.chunks);
      // 归属判定：重合率回答"重了多少字，归属回答谁多出什么。
      // 两者是不同问题，必须都算出来分开给，不能用一个去替代另一个。
      detailEntry.attribution = attributeSegments(selfChunks, other.chunks);
      // 段数超限时compareChunks 会抽样；必须让用户看到，否则漏检会被当成"没有重合"。
      if (Array.isArray(pairs.sampled) && pairs.sampled.length) {
        detailEntry.sampled = pairs.sampled;
        for (const s of pairs.sampled) {
          warnings.push(
            `文档 ${hit.doc_id} 逐段比对${s.side} 侧共 ${s.total} 段，超过上限，已均匀抽样 ${s.used} 段参与比对（可能漏检）`,
          );
        }
      }

      // 行号反查：只对重合片段做，且受上限约束（每段一次请求）。
      // 键要带子片段序号：同一个块里配上的第1 段和3 段是不同位置。
      // 用限并发跑：40 次请求串行会让单篇文档耗时几分钟。
      // 附录按合并后的「组」展示，所以先合并再取样：不在组里的配对      // （被按文本归并掉的重复）附录根本不显示，为它们发请求纯属浪费。
      const groupsForLines = mergeConsecutivePairs(pairs);
      const appendixPairs = groupsForLines.map((g) => g.aFirst);
      const lookups = appendixPairs.slice(0, SIMILAR_MAX_LINE_LOOKUPS);
      const lineCache = new Map();
      const resolved = await mapWithConcurrency(lookups, async (pair) => {
        const [aLine, bLine] = await Promise.all([
          locateInDoc(config, docId, pair.a_quote, lineCache),
          locateInDoc(config, hit.doc_id, pair.b_quote, lineCache),
        ]);
        return { pair, aLine, bLine };
      });
      for (const { pair, aLine, bLine } of resolved) {
        if (aLine) detailEntry.lineNumbers[`a${pair.a_index}_${pair.a_seg}`] = aLine;
        if (bLine) detailEntry.lineNumbers[`b${pair.b_index}_${pair.b_seg}`] = bLine;
      }
      // 只有附录里真的会出现、但没轮到反查的条目才叫"截断"。
      // 早先拿pairs.length（含被归并掉的重复配对）当总数。
      // 实测 46 处配对合并成 13 段后仍报「另有 2 段未反查」。
      // 2 条附录里根本不显示，用户按这条提示去找会找不到。
      if (appendixPairs.length > lookups.length) {
        detailEntry.lineLookupTruncated = appendixPairs.length - lookups.length;
      }
    } catch (error) {
      // 单篇正文拉不到不能让整次查重失败：记warnings，继续下一篇。
      warnings.push(`文档 ${hit.doc_id} 的逐段比对失败${error?.message ?? error}`);
    }
    details.push(detailEntry);
  }

  // 报告只出 HTML：Markdown 版已下线，这里不预先生成任何内联文本。
  payload.report = {};

  // 重复组（可选）
  if (group && payload.items.length > 1) {
    await attachDuplicateGroups(config, payload, docId, effectiveSize, warnings);
  }

  // 报告主体是重复分组"，这份结构也要进 payload。
  // 模型在聊天里回话时直接照着列组，不必自己从 items 里重新归并  // （它归并出来的分组和报告里的可能不一致，用户两边对照就会发现问题）。
  payload.duplicate_groups = buildDuplicateGroups(payload.items, details, payload.queried).map((g) => ({
    group_no: g.no,
    size: g.members.length,
    similarity_range: groupSimRange(g),
    members: g.members.map((m) => ({
      doc_id: m.doc_id,
      doc_name: m.doc_name,
      topic_id: m.topic_id,
      similarity: m.similarity,
      hamming_distance: m.hamming_distance,
      is_query: Boolean(m.is_query),
    })),
  }));
  payload.notes.push(
    `共 ${payload.duplicate_groups.length} 组重复文档。分组依据：与查询文档的 simhash 相似度，` +
      '以及逐段比对得出的有无独有内容"；不同组之间互不相似。',
  );

  // 弹层用正文：查询文档 + 每个对手各抓一份（含图片 data uri）。读不到只是弹层显示失败，不影响报告。
  const docContents = new Map();
  const docImages = new Map();
  const similarContentIds = [payload.queried.doc_id, ...payload.items.map((h) => h.doc_id)]
    .map(Number).filter((n) => n > 0);
  await mapWithConcurrency([...new Set(similarContentIds)], async (id) => {
    const content = await fetchDocFullContent(config, id);
    docContents.set(id, content);
    if (!content?.ok) return;
    const imgs = new Map();
    for (const block of content.blocks || []) {
      if (block.type !== 'image' || !block.url) continue;
      imgs.set(block.url, await fetchDocImageDataUri(config, id, block.url));
    }
    if (imgs.size) docImages.set(id, Object.fromEntries(imgs));
  }, 6);
  payload.doc_contents = Object.fromEntries(docContents);
  payload.doc_images = Object.fromEntries(docImages);

  // 报告落盘：present/预览/下载都要求一个真实存在的文件路径。
  // 只出 HTML 一份；写失败直接说明原因，不再准备 Markdown 兜底。
  const html = buildSimilarityHtmlReport(payload.queried, payload.items, details, {
    warnings,
    scope: payload.scope,
    docContents: payload.doc_contents,
    docImages: payload.doc_images,
  });
  const htmlWritten = writeHtmlReportFile(payload.queried, html);
  if (htmlWritten) {
    payload.report = {
      html,
      path: htmlWritten.path,
      file_name: htmlWritten.fileName,
      format: 'html',
    };
  } else {
    payload.report = { format: 'none' };
    warnings.push('HTML 报告写文件失败：请检查报告目录是否有写入权限，以及磁盘是否已满');
  }
  // 弹层正文/图片只服务于报告 HTML，不塞回模型上下文。
  delete payload.doc_contents;
  delete payload.doc_images;

  return payload;
}

/**
 * 判断相似文档之间是否也互相重复，合成重复组。
 *
 * 与报告解耦：结果挂在 `payload.groups`（顶层），不挂在 `payload.report` 上。
 * 早先直接写`payload.report.groups`，而粗筛模式根本不创建 `payload.report`。
 * 于是 `group: true` + 粗筛会抛 TypeError。
 *
 * 每个命中文档恰查一次（不是"每个组查一次）：单独统计次数。
 * 才能如实告诉用户这次多花了多少请求。
 *
 * @param {object} config
 * @param {object} payload 会被就地修改（写 groups。
 * @param {number} docId 查询文档
 * @param {number} effectiveSize
 * @param {string[]} warnings
 */
async function attachDuplicateGroups(config, payload, docId, effectiveSize, warnings) {
  const groups = [];
  const seen = new Set();
  let groupQueries = 0;
  for (const hit of payload.items) {
    if (seen.has(hit.doc_id)) continue;
    try {
      groupQueries += 1;
      const peers = await similarDocs(config, { docId: hit.doc_id, size: effectiveSize });
      const members = [hit.doc_id];
      for (const peer of peers) {
        const peerId = Number(peer?.doc_id) || 0;
        if (peerId && payload.items.some((x) => x.doc_id === peerId) && !members.includes(peerId)) {
          members.push(peerId);
        }
      }
      members.forEach((id) => seen.add(id));
      if (members.length > 1) {
        groups.push({
          members: [docId, ...members].sort((a, b) => a - b),
          size: members.length + 1,
          doc_name: hit.path,
        });
      }
    } catch {
      /* 重复组是附加信息，失败不影响主结果*/
    }
  }
  if (groups.length) payload.groups = groups;
  warnings.push(`重复组判断额外执行了 ${groupQueries} 次相似度查询`);
}

/** 报告文件名的最大长度（含扩展名），避免 doc_name 过长导致路径超限。 */
const REPORT_NAME_MAX = 80;

// ---------------------------------------------------------------- HTML 报告渲染
//
// 为什么默认出 HTML：这份报告的价值全在「哪一段和哪一段不一样」。
// Markdown 只能把差异写成`差异：「x」→「（空）」` 一行文字，HTML
// 能把两侧并排、用 <del>/<ins> 上色，并<details> 45 条完全一致
// 折起来，让用户一眼看到那 1 条真正的不一致。
// 零前端依赖：折叠HTML5 原生 <details>，不需要一行JS
/** HTML 转义：正文来自文档，必须转义，否则一个`<` 就能破坏整页结构。 */
function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 把内部文案里的Markdown 加粗标记转成 HTML。
 *
 * 为什么要这一步：置信度理由、警告这些字符串是*同一份*给 Markdown 和 HTML 用的。
 ** 里面写了 `**请勿按重复处理*`。HTML 侧直接escapeHtml 会让星号原样显示在页面上
 * （实测全库报告里有 152 处 `**` 字面量）。
 *
 * **先转义再替换**，顺序不能反 —— 反了就等于给文档内容开了注入口子。
 *
 * @param {string} text
 * @returns {string} 已转义、`**x**` 已变成 `<b>x</b>` 的安全 HTML
 */
function escapeHtmlWithBold(text) {
  return escapeHtml(text).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
}

/**
 * 字符级diff，LCS 实现。
 *
 * 为什么要「连续片段合并」：逐字符标出增删会渲染成一串 `<del>n</del><del>d</del><del> </del>`，屏幕上是一片碎红字。
 * 看不清到底删了什么。这里把相邻同类片段合并成一段。
 *
 * 复杂度 O(n·m)。段落已被切分到 150 字上下，最坏 150×150 次循环可忽略。
 * 仍设长度上限保护，防止异常长段落把主线程拖住。
 *
 * @param {string} a
 * @param {string} b
 * @returns {{a: Array<{type:string,text:string}>, b: Array<{type:string,text:string}>, tooLong:boolean}}
 */
function charDiff(a, b) {
  const A = String(a ?? '');
  const B = String(b ?? '');
  if (A.length > SIMILAR_DIFF_MAX_CHARS || B.length > SIMILAR_DIFF_MAX_CHARS) {
    return { a: [{ type: 'eq', text: A }], b: [{ type: 'eq', text: B }], tooLong: true };
  }
  const n = A.length;
  const m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const outA = [];
  const outB = [];
  const pushTo = (list, type, text) => {
    const last = list[list.length - 1];
    if (last && last.type === type) last.text += text;
    else list.push({ type, text });
  };
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) {
      pushTo(outA, 'eq', A[i]);
      pushTo(outB, 'eq', B[j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      pushTo(outA, 'del', A[i]);
      i += 1;
    } else {
      pushTo(outB, 'ins', B[j]);
      j += 1;
    }
  }
  while (i < n) {
    pushTo(outA, 'del', A[i]);
    i += 1;
  }
  while (j < m) {
    pushTo(outB, 'ins', B[j]);
    j += 1;
  }
  return { a: outA, b: outB, tooLong: false };
}

/** 把 diff 片段渲染成 HTML，只对非 eq 片段上色。 */
function renderDiffSide(segments, tag) {
  return segments
    .map((seg) => (seg.type === 'eq' ? escapeHtml(seg.text) : `<${tag}>${escapeHtml(seg.text)}</${tag}>`))
    .join('');
}

/** 报告里统一的位置描述：A 第 N 块第 M 段 / B 同理。 */
function htmlPosition(pair, side) {
  const idx = side === 'a' ? pair.a_index : pair.b_index;
  const seg = side === 'a' ? pair.a_seg : pair.b_seg;
  return `${side === 'a' ? 'A' : 'B'} 第 {idx + 1} 块第${seg}段`;
}

/** 报告的公共样式。内嵌，单文件可离线打开。 */
const SIMILAR_REPORT_CSS = `
:root{--ink:#1f2328;--muted:#656d76;--line:#d0d7de;--bg:#fff;--soft:#f6f8fa;--ok:#1a7f37;--bad:#cf222e;--warnbg:#fff8c5}
*{box-sizing:border-box}
body{margin:0;padding:32px 20px 64px;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;line-height:1.65}
.wrap{max-width:960px;margin:0 auto}
h1{font-size:22px;margin:0 0 4px;font-weight:650}
/* 标题后的检索范围小字：说明性质，不抢版面*/
.scopebadge{font-size:13px;font-weight:400;color:var(--muted);margin-left:6px}
h2{font-size:17px;margin:36px 0 12px;padding-bottom:8px;border-bottom:1px solid var(--line);font-weight:650}
h3{font-size:14px;margin:22px 0 10px;color:var(--muted);font-weight:650}
.meta{color:var(--muted);font-size:13px;margin-bottom:20px}
.stattable{border-collapse:collapse;margin:0 0 18px;font-size:13px;width:100%;max-width:720px}
.stattable th{text-align:left;font-weight:500;color:var(--muted);padding:5px 12px 5px 0;width:150px;vertical-align:top;white-space:nowrap}
.stattable td{padding:5px 0;border-bottom:1px solid var(--line)}
/* 概览表里数值后面的说明小字：解释这一档该怎么看，不占列宽 */
.stattable .rownote{display:block;color:var(--muted);font-size:12px;margin-top:1px}
.gtype{display:inline-block;font-size:12px;padding:1px 6px;border-radius:4px;margin-right:8px;font-weight:600}
.gtype-pair{background:#dafbe1;color:#1a7f37}
.gtype-chain{background:#fff8c5;color:#9a6700}
.gtype-high{background:#ddf4ff;color:#0969da}
.gtype-verify{background:#fbefff;color:#8250df}
.gtype-homogeneous{background:#ffebe9;color:#cf222e}
/* 「已确证重复」：md5 字节级完全相同，比高置信更硬，用最深的成功色 */
.gtype-confirmed{background:#1a7f37;color:#fff}
/* 「文件为空」：不是重复，是数据事故，用警示色与重复档区分开 */
.gtype-empty{background:#ffebe9;color:#cf222e}
/* 「内容相近但字节不同」：不是重复，但可能是另存过的真重复，用中性灰避免
   和绿色（已确证）抢注意力，也不至于像红色那样看起来像错误 */
.gtype-near{background:#eaeef2;color:#57606a}
.causelist{margin:8px 0 12px;padding-left:22px;font-size:14px;line-height:1.8}
.causelist li{margin-bottom:2px}
.secsep-excluded{color:#57606a}
/* 术语说明表：左边是词，右边是「是什么/ 怎么读/ 别误解成」三行*/
.glosstable{width:100%;border-collapse:collapse;font-size:13px}
.glosstable th{text-align:left;vertical-align:top;width:180px;padding:10px 12px;
  font-weight:650;color:#1f2328;border-bottom:1px solid var(--line)}
.glosstable td{padding:10px 12px;border-bottom:1px solid var(--line);line-height:1.7}
.glosstable tr:last-child th,.glosstable tr:last-child td{border-bottom:none}
.glosline{display:block}
.glosline b{color:var(--muted);font-weight:600}
.gloswarn{color:#9a6700;margin-top:4px}
.confnote{font-size:13px;color:var(--muted);margin:0 0 12px;padding-left:10px;border-left:3px solid var(--line)}
.docid{font-size:12px;color:var(--muted);font-weight:400;margin-left:6px}
.stats{display:flex;gap:10px;flex-wrap:wrap;margin:14px 0 4px}
.stat{flex:1 1 96px;border:1px solid var(--line);border-radius:8px;padding:10px 12px;text-align:center;background:var(--soft)}
.stat b{display:block;font-size:20px;font-weight:650;color:#0969da}
.stat span{font-size:12px;color:var(--muted)}
.stat.ok b{color:var(--ok)} .stat.bad b{color:var(--bad)}
.onlywrap{display:grid;grid-template-columns:1fr 1fr;gap:10px}
@media(max-width:720px){.onlywrap{grid-template-columns:1fr}}
.onlycol{border:1px solid var(--line);border-radius:8px;overflow:hidden;background:var(--soft)}
.onlycol.self-only{border-color:#d4a72c;background:var(--warnbg)}
.onlyhead{font-size:13px;font-weight:650;padding:8px 12px;border-bottom:1px solid rgba(0,0,0,.08)}
.onlyempty{padding:14px 12px;font-size:13px;color:var(--muted)}
.onlyitem{font-size:13px;padding:8px 12px;border-bottom:1px dashed rgba(0,0,0,.1);word-break:break-word}
.onlyitem:last-child{border-bottom:none}
.onlyitem .pos{display:inline-block;font-size:11px;color:var(--muted);margin-right:6px;background:rgba(0,0,0,.05);border-radius:4px;padding:1px 5px}
.suggest{font-size:13px;background:var(--soft);border-left:3px solid #0969da;padding:8px 12px;border-radius:0 6px 6px 0;margin:12px 0}
.diffbox{border:1px solid #ffccc7;border-left:4px solid var(--bad);border-radius:8px;padding:10px 14px;margin:10px 0;background:#fff}
.diffhead{font-size:12px;font-weight:650;color:var(--muted);margin-bottom:8px}
.weight{font-size:12px;color:#0969da;background:#ddf4ff;border-radius:6px;padding:5px 10px;margin-bottom:8px}
.minor{font-size:12px;color:var(--warn);background:var(--warnbg);border-left:3px solid #d4a72c;border-radius:0 6px 6px 0;padding:6px 10px;margin-bottom:8px}
.side{font-size:13px;margin:6px 0;padding:8px 10px;background:var(--soft);border-radius:6px;word-break:break-word}
.side b{display:inline-block;min-width:18px;color:var(--muted)}
del{background:#ffebe9;color:var(--bad);text-decoration:line-through}
ins{background:#dafbe1;color:var(--ok);text-decoration:none}
details{border:1px solid var(--line);border-radius:8px;margin:8px 0;background:var(--soft)}
details summary{cursor:pointer;padding:9px 14px;font-size:13px;font-weight:600;user-select:none}
details[open] summary{border-bottom:1px solid var(--line)}
.sameitem{padding:10px 14px;border-bottom:1px solid rgba(0,0,0,.06);background:#fff}
.sameitem:last-child{border-bottom:none}
.samebody{font-size:13px;color:#32383f;word-break:break-word;margin-top:4px}
.note{font-size:12px;color:var(--muted);padding:8px 0}
.warn{background:var(--warnbg);border:1px solid #d4a72c;border-radius:8px;padding:10px 14px;font-size:13px;margin:16px 0}
.warn ul{margin:6px 0 0;padding-left:20px}
/* 抬头两栏：左汇总数字、右「本次扫描有以下情况」。
   汇总表本身窄，右半边一直空着；把警告挪进去，一屏就能同时看到   "查出多少"和"这次有没有异常"。窄屏自动堆成一栏。 */
.headcols{display:flex;gap:20px;align-items:flex-start;margin:14px 0 0}
.headmain{flex:1 1 auto;min-width:0}
.headside{flex:0 0 38%;min-width:0}
.headside .warn{margin:0}
@media(max-width:860px){
  .headcols{flex-direction:column;gap:10px}
  .headside{flex:1 1 auto;width:100%}
}
.cross{display:inline-block;font-size:11px;font-weight:650;color:#9a6700;background:var(--warnbg);border:1px solid #d4a72c;border-radius:4px;padding:1px 6px;margin-left:8px;vertical-align:middle}
.crosstip{background:var(--warnbg);border:1px solid #d4a72c;border-radius:8px;padding:10px 14px;font-size:13px;margin:0 0 16px}
footer{margin-top:40px;padding-top:14px;border-top:1px solid var(--line);font-size:12px;color:var(--muted)}
/* 总览清单：报告开头的锚点跳转入口 */
.ovtable{width:100%;border-collapse:collapse;margin:12px 0;font-size:13px}
.ovtable th{text-align:left;font-weight:650;font-size:12px;color:var(--muted);background:var(--soft);padding:8px 10px;border-bottom:1px solid var(--line);white-space:nowrap}
.ovtable td{padding:8px 10px;border-bottom:1px solid rgba(0,0,0,.06);vertical-align:top}
.ovtable tr:hover td{background:#f6f8fa}
.ovtable a{color:#0969da;text-decoration:none;font-weight:600}
.ovtable a:hover{text-decoration:underline}
.ovtable .mono{font-variant-numeric:tabular-nums;white-space:nowrap}
/* 逐篇差异明细的整块折叠容器 */
.evidence{border:1px solid var(--line);border-radius:10px;margin:24px 0 0;background:var(--soft)}
.evidence>summary{list-style:none;cursor:pointer;user-select:none;padding:12px 16px;font-size:14px;font-weight:650}
.evidence>summary::-webkit-details-marker{display:none}
.evidence>summary::before{content:'▸';color:var(--muted);font-size:12px;margin-right:8px}
.evidence[open]>summary::before{content:'▾'}
.evidence[open]>summary{border-bottom:1px solid var(--line)}
.evidence>summary:hover{background:#eef1f4}
.evbody{padding:14px 16px}
/* 分组视角：组内成员之间的归属关系小标 */
.ovrelation{font-size:12px;color:var(--muted);white-space:nowrap}
/* 分区标题：文档重复/ 图片/扫描件*/
.secsep{font-size:16px;margin:30px 0 10px;padding:8px 0 8px 12px;border-left:4px solid #0969da;background:var(--soft);border-radius:0 6px 6px 0}
.secsep-img{border-left-color:#d4a72c}
/* 分区标题 + 说明合成一块：标题条在上、说明紧贴其下，共用一个外框。
   分开看时像"标题"和"正文"两坨不相干的东西，合起来才是一个区的入口。 */
.secblock{margin:30px 0 16px;border:1px solid var(--line);border-radius:10px;overflow:hidden;background:#fff}
.secblock .secsep{margin:0;border-radius:0}
.secnote{padding:11px 16px 12px 16px;font-size:12.5px;color:#57606a;line-height:1.8;
  background:#fff;border-top:1px solid rgba(0,0,0,.06)}
.secnote p{margin:0 0 7px}
.secnote p:last-child{margin-bottom:0}
.secnote ol,.secnote ul{margin:6px 0 7px;padding-left:20px}
.secnote li{margin-bottom:3px}
.secnote li:last-child{margin-bottom:0}
/* 分区可折叠：整区（标题 + 说明 + 全部组）是一个 details，默认收起。 */
.secwrap{margin:30px 0 16px}
.secwrap>details.secfold{margin:0;border:1px solid var(--line);border-radius:10px;overflow:hidden;background:#fff}
details.secfold>summary.sechead{list-style:none;cursor:pointer;user-select:none;padding:0}
details.secfold>summary.sechead::-webkit-details-marker{display:none}
details.secfold>summary.sechead:hover{background:#eef1f4}
details.secfold>summary.sechead .secsep{margin:0;border-radius:0;pointer-events:none}
details.secfold>summary.sechead .secsep::before{content:'▸';display:inline-block;width:18px;color:var(--muted);font-size:12px}
details.secfold[open]>summary.sechead .secsep::before{content:'▾'}
details.secfold>summary.sechead .secnote{pointer-events:none;border-top:1px solid rgba(0,0,0,.06)}
details.secfold .secbody>.secnote:first-child{margin-bottom:12px}
details.secfold .secbody{padding:4px 12px 12px}
details.secfold .secbody .dupgroup{margin:12px 0 0}
details.secfold .secbody .dupgroup:last-child{margin-bottom:0}
/* 目录：报告顶部可点击的区段索引。文档多时不用一路往下滑 */
.toc{border:1px solid var(--line);border-radius:10px;padding:12px 16px;margin:18px 0 4px;background:var(--soft)}
.toc-title{font-size:13px;font-weight:650;color:var(--muted);margin-bottom:8px}
.toc-list{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:8px}
.toc-list li{margin:0}
.toc-list a{display:inline-block;font-size:13px;font-weight:600;color:#0969da;text-decoration:none;
  background:#fff;border:1px solid var(--line);border-radius:6px;padding:6px 12px}
.toc-list a:hover{background:#0969da;color:#fff;border-color:#0969da}
.toc-list .toc-n{color:var(--muted);font-weight:400;margin-left:6px}
.toc-list a:hover .toc-n{color:#dbeafe}
/* 每个区标题右侧的「返回目录」：滚到某一区时点它回到顶部目录 */
.backtoc{float:right;font-size:12px;font-weight:600;color:#0969da;text-decoration:none;
  border:1px solid var(--line);border-radius:6px;padding:3px 10px;background:#fff;margin-left:12px}
.backtoc:hover{background:#0969da;color:#fff;border-color:#0969da}
/* 重复分组：一组一块，组头 + 成员表*/
.dupgroup{border:1px solid var(--line);border-radius:10px;margin:16px 0;background:#fff;overflow:hidden}
/* 每组是一个details 元素：默认收起，只露组头，点开才显示成员表。
   组头本身是summary，所以要压掉浏览器给 summary 的默认样式。
   本文件与报告生成代码里都避免写出裸标签字样：报告有按标签名统计开合数量的回归测试。 */
.dupgroup>summary.duphead{list-style:none;cursor:pointer;user-select:none}
.dupgroup>summary.duphead::-webkit-details-marker{display:none}
.dupgroup>summary.duphead:hover{background:#eef1f4}
/* 组头的开合指示三角：收起 ▸，展开 ▾ */
.dupgroup>summary.duphead::before{content:'▸';color:var(--muted);font-size:12px;flex:none}
.dupgroup[open]>summary.duphead::before{content:'▾'}
.dupgroup>summary.duphead{border-bottom:1px solid transparent}
.dupgroup[open]>summary.duphead{border-bottom-color:var(--line)}
.duphead{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:11px 14px;background:var(--soft);border-bottom:1px solid var(--line)}
/* 折叠时的文件名摘要：占满剩余宽度、单行省略，绝不把组头撑成两行*/
.dupnames{flex:1 1 100%;min-width:0;font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dupno{font-size:14px;font-weight:650}
.dupmeta{font-size:12px;color:var(--muted)}
.dupgroup .ovtable{margin:0}
.dupgroup .ovtable th:first-child,.dupgroup .ovtable td:first-child{color:var(--muted);width:34px}
.dupgroup .ovtable tr:last-child td{border-bottom:none}
.ovtopic{font-size:12px;color:var(--muted);max-width:180px;word-break:break-word}
.qtag{display:inline-block;font-size:11px;font-weight:650;color:#fff;background:#0969da;border-radius:4px;padding:1px 6px;margin-left:6px;vertical-align:middle}
.backtop{float:right;font-size:12px;font-weight:400;color:#0969da;text-decoration:none;padding-top:4px}
.backtop:hover{text-decoration:underline}
.crosstip-inline{display:inline-block;font-size:11px;font-weight:650;color:#0a3069;background:#ddf4ff;border:1px solid #54aeff;border-radius:4px;padding:1px 6px;margin-left:6px;vertical-align:middle}
.reltag{display:inline-block;font-size:12px;font-weight:600;padding:2px 8px;border-radius:999px;white-space:nowrap}
.rel-hit_is_subset{color:#9a6700;background:var(--warnbg)}
.rel-self_is_subset{color:#0a3069;background:#ddf4ff}
.rel-identical{color:var(--ok);background:#dafbe1}
.rel-neither{color:var(--bad);background:#ffebe9}
.rel-unknown{color:var(--muted);background:var(--soft)}
/* 每篇文档一个可折叠章节，默认收起*/
.hitsection{border:1px solid var(--line);border-radius:10px;margin:14px 0;background:#fff;overflow:hidden}
.hitsection>summary{list-style:none;cursor:pointer;user-select:none;padding:13px 16px;font-size:14px;font-weight:650;background:var(--soft);display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.hitsection>summary::-webkit-details-marker{display:none}
.hitsection>summary::before{content:'▸';color:var(--muted);font-size:12px;flex:none}
.hitsection[open]>summary::before{content:'▾'}
.hitsection[open]>summary{border-bottom:1px solid var(--line)}
.hitsection>summary:hover{background:#eef1f4}
.secidx{color:var(--muted);font-weight:600}
.secbody{padding:4px 16px 16px}
.secmeta{display:flex;justify-content:space-between;align-items:center;margin:8px 0 0}
.secbody h3{margin-top:20px}
/* 海明距离说明 */
.hamnote{border:1px solid var(--line);border-left:4px solid #0969da;border-radius:0 8px 8px 0;background:var(--soft);padding:12px 16px;margin:14px 0 18px;font-size:13px}
.hamtitle{font-size:14px;font-weight:650;margin-bottom:6px}
.hamnote p{margin:6px 0;line-height:1.65}
.hamnote code{background:#fff;border:1px solid var(--line);border-radius:4px;padding:1px 5px;font-size:12px}
.hamtable{border-collapse:collapse;margin:8px 0;font-size:12px;background:#fff}
.hamtable th{text-align:left;font-weight:650;color:var(--muted);padding:5px 12px;border-bottom:1px solid var(--line)}
.hamtable td{padding:5px 12px;border-bottom:1px solid rgba(0,0,0,.05);font-variant-numeric:tabular-nums}
.hamtable tr:last-child td{border-bottom:none}
.hamwarn{color:#7d4e00;background:var(--warnbg);border-radius:6px;padding:8px 12px;margin-top:10px!important}
.hamfoot{color:var(--muted);font-size:12px;border-top:1px dashed var(--line);padding-top:8px;margin-top:10px!important}
/* ---- 文档正文弹层 ---- */
.doclink{color:#0969da;text-decoration:none;cursor:pointer}
.doclink:hover{text-decoration:underline}
.doclink::after{content:' ⧉';font-size:11px;color:var(--muted)}
.dlg{display:none;position:fixed;inset:0;z-index:999;background:rgba(15,23,42,.55);padding:28px 20px}
.dlg.open{display:flex;align-items:flex-start;justify-content:center}
.dlgbox{background:#fff;border-radius:12px;width:min(920px,100%);max-height:calc(100vh - 56px);
  display:flex;flex-direction:column;box-shadow:0 18px 50px rgba(0,0,0,.35);overflow:hidden}
.dlghead{display:flex;align-items:center;gap:10px;padding:13px 18px;border-bottom:1px solid var(--line);
  background:var(--soft);flex:none}
.dlgtitle{font-size:15px;font-weight:650;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dlgmeta{font-size:12px;color:var(--muted);white-space:nowrap}
.dlgclose{border:1px solid var(--line);background:#fff;border-radius:6px;padding:4px 10px;font-size:13px;cursor:pointer}
.dlgbody{padding:16px 20px 24px;overflow:auto;font-size:14px;line-height:1.75;word-break:break-word}
.dlgbody .dblock{margin:0 0 14px}
.dlgbody .dblock:last-child{margin-bottom:0}
.dlgbody .dbtable{overflow-x:auto}
.dlgbody .dbtable table{border-collapse:collapse;font-size:12.5px}
.dlgbody .dbtable td,.dlgbody .dbtable th{border:1px solid var(--line);padding:4px 8px}
.dlgbody .dbimg{max-width:100%;height:auto;border:1px solid var(--line);border-radius:6px;display:block}
.dlgbody .dbimgurl{font-size:12px;color:var(--muted);word-break:break-all}
.dlgbody .dberr{color:var(--bad);font-size:13px}
.dlgclose:hover{background:#eef1f4}
`;

/**
 * 归属关系的*短标签*（清单表用）。
 *
 * 不能用relationLabel：那句是完整解释对方文档是本文档的子集（对方没有独有内容），
 * 10 行都印一遍会把表格撑得很宽，而且信息完全重复。
 * 归并说明已经在上方统一解释过一次，表格里只需要一眼能扫的短词。
 */
const RELATION_SHORT = {
  identical: '完全一致',
  hit_is_subset: '对方是子集',
  self_is_subset: '本文档是子集',
  neither: '互不包含',
  unknown: '无法判定',
};

/** @param {string} relation */
function relationShort(relation) {
  return RELATION_SHORT[relation] || RELATION_SHORT.unknown;
}

/**
 * 每个命中文档的锚点id。
 * 用 doc_id 而不是序号：序号会随相似度排序变化，doc_id 稳定。
 * 清单和章节两边独立算也不会对不上。
 */
function hitAnchor(hit) {
  return `hit-${Number(hit?.doc_id) || 0}`;
}

/**
 * 每个重复组的锚点 id。
 *
 * 组号稳定，但**两个区（文档重复 / 图片·扫描件）各自从 1 编号**，
 * 只给区号做 anchor 会撞（两区的第 1 组都是 dup-1）。所以这里接上区前缀：
 *   · 文档重复区   dup-N（保持旧锚点不变，外部链接和旧测试都能用）
 *   · 图片/扫描件区 dup-img-N
 */
function groupAnchor(no, section = 'doc') {
  const n = Number(no) || 0;
  return section === 'image' ? `dup-img-${n}` : `dup-${n}`;
}

/**
 * 报告里五个区的锚点id（目录跳转用）。
 *
 * 集中定义而不是散在各处拼字符串：目录和区标题必须指同一处，
 * 两边各写一遍会出现"点了没反应这种最难查的问题。
 */
const SIMILAR_SECTION = {
  doc: 'sec-doc',
  image: 'sec-image',
  near: 'sec-near',
  md5: 'sec-md5',
  notCompared: 'sec-notcompared',
};

/** 目录本身的锚点id（每个区的「返回目录」指向它）。 */
const SIMILAR_TOC_ID = 'report-toc';

/**
 * 报告里是否有任何一个区真的有内容。
 *
 ** 用来决定要不要出「检测结论」：只有**四个区全空*才算"什么都没查到。
 * 判据不能只看 `groups.length`——那明确认重复组，某个主题可能0 组确认重复 * 却有好几组内容相近，这时报告里明明有东西，不该挂一个「结论」。
 *
 * @param {object} payload
 * @param {object[]} [groups] 确认重复组（缺省取 payload.groups）。
 * @returns {boolean}
 */
function hasAnySection(payload, groups = null) {
  const list = Array.isArray(groups) ? groups
    : (Array.isArray(payload?.groups) ? payload.groups : []);
  if (list.length) return true;
  if ((payload?.excluded_by_md5?.group_count ?? 0) > 0) return true;
  if ((payload?.md5?.only_groups ?? 0) > 0) return true;
  const nc = payload?.not_compared;
  if (nc && (nc.total ?? 0) > 0) return true;
  // payload 精简后groups 可能被裁，但样例区仍在——也算有内容。
  if (Array.isArray(payload?.md5_only_groups) && payload.md5_only_groups.length) return true;
  return false;
}

/**
 * 报告顶部的可点击目录。
 *
 * 只列**真实存在的区**：某个区一个组都没有时，给个点了没反应的链接比不给更糟。每项右侧带组数/篇数，不点也能知道哪个体量大。
 *
 * @param {object} payload
 * @returns {string[]}
 */
function buildTocHtml(payload) {
  const md5 = payload?.md5 || {};
  const ex = payload?.excluded_by_md5 || {};
  const nc = payload?.not_compared || {};
  const items = [];
  if ((payload?.document_group_count ?? 0) > 0) {
    items.push([SIMILAR_SECTION.doc, '文档重复', `${payload.document_group_count} 组`]);
  }
  if ((payload?.image_group_count ?? 0) > 0) {
    items.push([SIMILAR_SECTION.image, '图片/扫描件', `${payload.image_group_count} 组`]);
  }
  if ((ex.group_count ?? 0) > 0) {
    items.push([SIMILAR_SECTION.near, '内容相近但字节不同', `${ex.group_count} 组`]);
  }
  if ((md5.only_groups ?? 0) > 0) {
    items.push([SIMILAR_SECTION.md5, '精确重复', `${md5.only_groups} 组`]);
  }
  if ((nc.total ?? 0) > 0) {
    items.push([SIMILAR_SECTION.notCompared, '未完成解析的文档', `${nc.total} 篇`]);
  }
  if (!items.length) return [];
  const parts = [];
  parts.push(`<nav class="toc" id="${SIMILAR_TOC_ID}">`);
  parts.push('<div class="toc-title">目录</div>');
  parts.push('<ul class="toc-list">');
  for (const [id, name, count] of items) {
    parts.push(`<li><a href="#${id}">${escapeHtml(name)}<span class="toc-n">${escapeHtml(count)}</span></a></li>`);
  }
  parts.push('</ul></nav>');
  return parts;
}

/**
 * 区段标题 + 「返回目录 说明*合成一个整体*。
 *
 * 说明必须和标题包在同一个框里：以前标题条是一块、说明是下面另一段，
 * 视觉上像两坨不相干的东西，读的人得自己把「这一区是什么意思」和
 * 「这一区叫什么」对上。合起来之后，一个框就是一个区的入口。
 *
 * 返回链接放在**标题右侧**而不是区末尾：一个区可能有上千组。
 * 放在末尾等于让人先滚完才看得到，失去意义。
 *
 * @param {string} id 区锚点（目录指向它）
 * @param {string} title 标题文字（内部会转义。
 * @param {{extraClass?: string, notes?: string[]}} [opts]
 *   notes 是**已经拼好的 HTML 片段**（调用方负责转义），每项成一个说明段。
 * @returns {string}
 */
function sectionHeadHtml(id, title, { extraClass = '', notes = [] } = {}) {
  const head = `<h2 class="secsep${extraClass ? ` ${extraClass}` : ''}" id="${id}">` +
    escapeHtml(title) +
    `<a class="backtoc" href="#${SIMILAR_TOC_ID}">↑ 目录</a></h2>`;
  const shown = (Array.isArray(notes) ? notes : []).filter(Boolean);
  const noteHtml = shown.length ? `<div class="secnote">${shown.join('')}</div>` : '';
  return `<section class="secwrap"><details class="secfold" id="${id}" data-sec="${id}">` +
    `<summary class="sechead">${head}</summary><div class="secbody">${noteHtml}`;
}

/** 与 sectionHeadHtml 成对使用；只有真正包住全部内容后才闭合外层折叠区。 */
function sectionFootHtml() {
  return '</div></details></section>';
}

// ---------------------------------------------------------------- 全库查重：边收集 + 并查集归组//
// 为什么要换成这个模型。
//   旧实现是「从一篇文档出发查它的邻居」，报告天然是这篇 vs 9 。
//   用户要的是库里哪几篇是同一份东西——这是*图的连通分量*问题。
//   与从哪一篇出发无关。所以改成先收全库的「A 相似 B」边，再用并查集归组。
//
// === 实测出来的接口语义（改这段前必读，踩过坑==
//   · `topic_id` **不是过滤器，是选择器**：不给 topic_id 时接口恒返回 0
//     （同一 doc_id 连查 3 次都是 0）；带上文档自己所属的主题则稳定返回 9 条。
//     所以全局相似度查询根本不存在，每一次查询都必须指明主题。
//   · 只传 topic_id 不传 doc_id HTTP 422。必须以文档为起点。
//   · 结果**不保证双向**：实测 140177 有 40180，而 40180 查 40177 也无。
//     12567640186 无4018625676 有（ham=2）。
//     所以并查集必须把两侧方向的边都收进来，只查一侧会漏。
//   · 结果**不含查询文档自身**，边的一端要由查询方自己补上。
//
// 因此全库扫描 = 枚举全库文档 每篇用它**自己所属的主题**查一次。
// 把「查询方 每条返回」当成一条边。成本= 文档数× 69ms，与之前结论一致
// ---------------------------------------------------------------- 全库查重：simhash 本地比对
//
// === 为什么换了数据源（这段是被实测推翻后重写的，改之前先读）===
// 早先用的是`GET /v1/doc/similar`（逐篇这篇还像），它有三个致命问题。
//   · 每篇只返回固定条数（实测最9 条，size=200 无效），各篇漏掉的还不同。
//   · 部署前的存量文档全部返回 0 条——不是确实没重复，是查不出来。
//   · 结果不保证双向，只能靠双向确认"去噪，还是会把11 篇同内容拆成 4 个团。
//
// 后来发现 `POST /v1/doc_info/meta_field_query` 的返回记录里**直接simhash**。
//     { doc_id, topic_id, path, simhash: "ea85242deaa5ad53", simhash_bands: [...] }
// 实测 96% 的文档都有这个字段，而且同一批重复件的指纹几乎逐位相同
// 25676/140177/140180 三篇都是 ea85242deaa5ad53，只差末几位）。
//
// 所以正确做法是*批量取回全库指纹，在本地算64 位海明距离*。
//   好处 老文档一并覆盖（它们的指纹一直都在，只是 query 接口召回不出来）。
//   好处 任意两篇都能精确比较，不再受"每篇只回 9 权限制。
//   好处 本地计算是确定的，不需要双向确认这种补丁。
//
// 接口约束（实测）。
//   · `page` 参数无效（第 1/2/3 页返回同一批），只能靠 `topic_ids` 分片。
//   · `size` 单次最多约 1000~5000 条，size 越大越慢000 条约 10 秒）。
//   · 不给 topic_ids 时能拿到全库 total，但同样size 上限约束
/** 把 64 位 simhash 字符串转成 BigInt。非法输入返回 null。 */
function parseSimhash(value) {
  const s = String(value ?? '').trim();
  if (!/^[0-9a-fA-F]{16}$/.test(s)) return null;
  return BigInt(`0x${s}`);
}

/**
 * 文件大小 正整数；拿不到返回null。
 *
 * 不要写成 `Number(x) || 0` 是空文件这个合法值，用它表示"不知道
 * 会让空文件混进大小一致的判断里。
 *
 * @param {*} value
 * @returns {number|null}
 */
function parseFileSize(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

/**
 * 从 meta_data 里取文件修改时间字符串。
 *
 * 服务端把它塞进 JSON 字符串里（`{"modified": "2023-12-27 08:31:00", ...}`），
 * 取不到就返回 null，不猜。
 *
 * @param {*} metaData
 * @returns {string|null}
 */
function parseModified(metaData) {
  if (!metaData) return null;
  try {
    const obj = typeof metaData === 'string' ? JSON.parse(metaData) : metaData;
    const v = obj?.modified;
    return v ? String(v) : null;
  } catch {
    return null;
  }
}

/**
 * 两个 simhash 之间的海明距离（不同的位数）。
 *
 * 用 BigInt 异或再数 1 的个数，最多 64 次迭代，比字符串逐字符比较快得多。
 *
 * @param {bigint} a
 * @param {bigint} b
 * @returns {number} 04
 */
function hammingOfSimhash(a, b) {
  let x = a ^ b;
  let count = 0;
  while (x) {
    x &= x - 1n;
    count += 1;
  }
  return count;
}

/**
 * 批量取回指定主题范围内的文档指纹。
 *
 * **必须按主题逐个请求，且 size 要够多**：实测
 *   · 40 个主题打包传、size=1000 只回 1000 条就截断，全库只取到 28%。
 *   · 单个主题 size=1000，而该主题有 4478 篇，只剩前 1000 篇；
 *   · size 给足000 / 10000）则 `records.length === total`，一次拿全。
 * 所以这里*先按主题的total 估算需要多少条，再一次取失*。
 * 并在返回条数 < total 时自动放大size 重取，避免少了不知道。
 *
 * 代价：大主题（实测最大 8882 篇）单次要几十秒，但换来的是不丢数据。
 *
 * **指纹合法性在这里一次判完**，不要留到 `groupBySimhash` 再跳过：
 * 否则非法指纹会先被算进已扫描文档数"，然后静默蒸发，
 * 报告上的覆盖率和实际参与比对的文档数就对不上了。
 *
 * @param {object} config
 * @param {number[]|null} topicIds null = 全库
 * @param {{onProgress?: Function}} [opts]
 * @returns {Promise<{
 *   docs: Array<{doc_id:number, topic_id:number, doc_name:string, simhash:string}>,
 *   plannedTopics: number,   已计划扫描的主题数 *   scannedTopics: number,   成功读取的主题数
 *   totalReportedDocs: number|null, 服务端报告的文档总数（一个主题都没读到时不null，不估算。
 *   scannedDocs: number,     实际取到的唯一文档数（含无指纹/非法指纹。
 *   validSimhashDocs: number, 合法指纹数= docs.length
 *   withoutSimhash: number,  缺指纹 *   invalidSimhash: number,  有值但格式非法
 *   withoutSimhashDocs: Array<{doc_id,topic_id,doc_name,reason}>,
 *   failedTopicList: Array<{topic_id, reason}>,
 *   truncatedTopicList: Array<{topic_id, reported, fetched}>,
 *   cancelled: boolean,
 * }>}
 */
async function fetchSimhashes(config, topicIds = null, { onProgress = null, signal = null } = {}) {
  const base = String(config.docchain_url).replace(/\/+$/, '');
  const headers = { 'Content-Type': 'application/json' };
  if (config.docchain_api_key) headers['X-Api-Key'] = config.docchain_api_key;

  /** 取消时抛这个，与其他错误区分开，便于如实回答「已取消」而不是「失败」。 */
  const abortError = () => {
    const err = new Error('已取消');
    err.name = 'AbortError';
    err.cancelled = true;
    return err;
  };
  const throwIfAborted = () => {
    if (signal?.aborted) throw abortError();
  };

  let topics;
  if (Array.isArray(topicIds) && topicIds.length) {
    topics = [...new Set(topicIds.map(Number).filter((n) => n > 0))];
  } else {
    const list = await fetchAllTopics(config);
    topics = list.topics.map((t) => Number(t?.id ?? t?.topic_id)).filter((n) => n > 0);
    if (!topics.length) throw new ToolError('SERVER_ERROR', '主题列表为空，无法做全库检索');
  }

  const docs = [];
  const seen = new Set();
  const withoutSimhashDocs = [];
  const failedTopicList = [];
  const truncatedTopicList = [];
  let scannedDocs = 0;
  let withoutSimhash = 0;
  let invalidSimhash = 0;
  let scannedTopics = 0;
  let totalReportedDocs = null;
  let cancelled = false;
  let done = 0;

  const post = async (topicId, size) => {
    // 取消要传fetch 本身：否则用户点了取消，正在飞的请求还会跑完。
    // 大主题单次几十秒，白等。
    const res = await fetch(`${base}/v1/doc_info/meta_field_query`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ topic_ids: [topicId], size }),
      signal: signal || undefined,
    }).catch((error) => {
      if (signal?.aborted) throw abortError();
      throw error;
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    if (payload && payload.success === false) throw new Error(payload.err || '接口返回失败');
    return payload?.data || {};
  };

  await mapWithConcurrency(
    topics,
    async (topicId) => {
      // 已取消就不要再发新请求，把剩余主题直接跳过。
      if (signal?.aborted) {
        cancelled = true;
        done += 1;
        return;
      }
      try {
        // 先小批试探：小主题一次就够，大主题拿到total 后再补足。
        let data = await post(topicId, SIMILAR_SIMHASH_BATCH);
        const total = Number(data.total) || 0;
        let records = Array.isArray(data.records) ? data.records : [];
        // 没取全就按total 放大重取一次——不猜size，按实际条数要。
        if (total > records.length) {
          data = await post(topicId, Math.min(total, SIMILAR_SIMHASH_MAX_BATCH));
          records = Array.isArray(data.records) ? data.records : [];
        }

        scannedTopics += 1;
        totalReportedDocs = (totalReportedDocs || 0) + total;

        // 数据完整性：先按"本主题内唯一 doc_id"数实际拿到多少，
        // 再和服务端total 比。不能直接用 records.length——重复记录会造成假达标。
        const topicIdsSeen = new Set();
        for (const rec of records) {
          const id = Number(rec?.doc_id) || 0;
          if (!id) continue;
          topicIdsSeen.add(id);
        }
        if (topicIdsSeen.size < total) {
          truncatedTopicList.push({ topic_id: topicId, reported: total, fetched: topicIdsSeen.size });
        }

        for (const rec of records) {
          const id = Number(rec?.doc_id) || 0;
          if (!id || seen.has(id)) continue;
          seen.add(id);
          scannedDocs += 1;
          const raw = rec?.simhash;
          const hash = String(raw ?? '').trim();
          const topicIdOfDoc = Number(rec?.topic_id) || 0;
          const name = String(rec?.path || '');
          if (!hash) {
            withoutSimhash += 1;
            withoutSimhashDocs.push({ doc_id: id, topic_id: topicIdOfDoc, doc_name: name, reason: 'missing' });
            continue;
          }
          // 格式校验放在这里6 位十六进制（64 bit）才算有效。
          // 服务端若将来换了表示法，必须先核实规范再改，不能猜。
          const value = parseSimhash(hash);
          if (value === null) {
            invalidSimhash += 1;
            withoutSimhashDocs.push({ doc_id: id, topic_id: topicIdOfDoc, doc_name: name, reason: 'invalid' });
            continue;
          }
          docs.push({
            doc_id: id,
            topic_id: topicIdOfDoc,
            doc_name: name,
            // 统一小写，下游分桶slice 才稳定。
            simhash: hash.toLowerCase(),
            value,
            // 是不是同一份文件要用的旁证。服务端本来就在返回。
            // 顺手带上不产生额外请求。
            file_size: parseFileSize(rec?.file_size),
            modified: parseModified(rec?.meta_data),
          });
        }
      } catch (error) {
        if (error?.cancelled || signal?.aborted) {
          cancelled = true;
        } else {
          // 记下具体原因失败 3 一对排查毫无用处。
          failedTopicList.push({ topic_id: topicId, reason: error?.message || String(error) });
        }
      } finally {
        done += 1;
        if (onProgress && done % 200 === 0) onProgress({ phase: 'fetch', done, total: topics.length });
      }
    },
    SIMILAR_TOPIC_CONCURRENCY,
    { signal },
  );

  return {
    docs,
    plannedTopics: topics.length,
    scannedTopics,
    totalReportedDocs,
    scannedDocs,
    validSimhashDocs: docs.length,
    withoutSimhash,
    invalidSimhash,
    withoutSimhashDocs,
    failedTopicList,
    truncatedTopicList,
    cancelled,
  };
}

/**
 * `doc/list/pagination` 记录里`ext` 字段 对象。
 *
 * 实测这是**对象**不是 JSON 字符串（早期文档写的字符串形态也要兼容）。
 * 之前把它当字符串解析，`JSON.parse` 抛异常后整批 md5 被当成没有"。
 * 差点误判成接口不返回md5"——两种形态都要认。
 *
 * @param {*} value
 * @returns {object|null}
 */
function parseDocExt(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return value;
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return null;
    try {
      const parsed = JSON.parse(s);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** md5 必须是32 位十六进制；其余一律当作没有"。 */
function parseFileMd5(value) {
  const s = String(value ?? '').trim().toLowerCase();
  return /^[0-9a-f]{32}$/.test(s) ? s : null;
}

/**
 * 按主题批量取回文件的 md5。
 *
 * **数据源是 `GET /doc/list/pagination?page=&size=100&topic_id=`**。
 * 不是 `doc_ext/meta_data`：后者一次只能查一篇，全库要 5.5 万次请求。
 * 前者一页100 篇，全库约4500 次。
 *
 * 三个实测约束决定了这里的写法。
 *   · `size` 上限就是 100，传大了一律回 0 条（静默空列表，不报错）。
 *   · 不给 `topic_id` 时翻到第 101 页就空（最多 1 万篇），所以*必须按主题分片*。
 *   · 给了 `topic_id` 则没有页数上限（4478 篇的主题能翻到45 页，取全且不重）。
 *
 * md5 与 simhash 恰好互补：md5 不依赖正文解析，**没有 simhash 的文档也可能有 md5**。
 * 所以这批人正是靠它补出来的。
 *
 * @param {object} config
 * @param {number[]|null} topicIds null = 全库
 * @param {{onProgress?: Function, signal?: AbortSignal}} [opts]
 * @returns {Promise<{
 *   md5ByDocId: Map<number,string>,
 *   scannedDocs: number,
 *   withMd5: number,
 *   plannedTopics: number,
 *   scannedTopics: number,
 *   failedTopicList: Array<{topic_id:number, reason:string}>,
 *   truncatedTopicList: Array<{topic_id:number, reported:number, fetched:number}>,
 *   cancelled: boolean,
 * }>}
 */
async function fetchFileMd5s(config, topicIds = null, { onProgress = null, signal = null } = {}) {
  const base = String(config.docchain_url).replace(/\/+$/, '');
  const headers = {};
  if (config.docchain_api_key) headers['X-Api-Key'] = config.docchain_api_key;

  const abortError = () => {
    const err = new Error('已取消');
    err.name = 'AbortError';
    err.cancelled = true;
    return err;
  };

  let topics;
  if (Array.isArray(topicIds) && topicIds.length) {
    topics = [...new Set(topicIds.map(Number).filter((n) => n > 0))];
  } else {
    const list = await fetchAllTopics(config);
    topics = list.topics.map((t) => Number(t?.id ?? t?.topic_id)).filter((n) => n > 0);
    if (!topics.length) throw new ToolError('SERVER_ERROR', '主题列表为空，无法做全库检索');
  }

  const md5ByDocId = new Map();
  const failedTopicList = [];
  const truncatedTopicList = [];
  let scannedDocs = 0;
  let withMd5 = 0;
  let scannedTopics = 0;
  let cancelled = false;
  let done = 0;

  const fetchPage = async (topicId, page) => {
    const url = `${base}/v1/doc/list/pagination?page=${page}` +
      `&size=${SIMILAR_MD5_PAGE_SIZE}&topic_id=${topicId}`;
    const res = await fetch(url, {
      headers,
      signal: signal || undefined,
    }).catch((error) => {
      if (signal?.aborted) throw abortError();
      throw error;
    });
    if (res.status === 401 || res.status === 403) {
      throw new ToolError('NO_PERMISSION', `无权限读取主题${topicId}`);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    if (payload && payload.success === false) throw new Error(payload.err || '接口返回失败');
    return payload?.data || {};
  };

  await mapWithConcurrency(
    topics,
    async (topicId) => {
      if (signal?.aborted) {
        cancelled = true;
        done += 1;
        return;
      }
      try {
        let reported = null;
        let got = 0;
        for (let page = 1; page <= SIMILAR_MD5_MAX_PAGE; page += 1) {
          const data = await fetchPage(topicId, page);
          if (reported === null && data.total !== undefined && data.total !== null) {
            reported = Number(data.total) || 0;
          }
          const list = Array.isArray(data.list) ? data.list : [];
          if (!list.length) break;
          for (const rec of list) {
            // 这个接口的主键叫 id，不可doc_id。
            const id = Number(rec?.id ?? rec?.doc_id) || 0;
            if (!id) continue;
            got += 1;
            scannedDocs += 1;
            const md5 = parseFileMd5(parseDocExt(rec?.ext)?.file_md5);
            if (md5) {
              withMd5 += 1;
              md5ByDocId.set(id, md5);
            }
          }
          // 不满一页说明到底了，不用再发下一次请求。
          if (list.length < SIMILAR_MD5_PAGE_SIZE) break;
        }
        scannedTopics += 1;
        if (reported !== null && got < reported) {
          truncatedTopicList.push({ topic_id: topicId, reported, fetched: got });
        }
      } catch (error) {
        if (error?.cancelled || signal?.aborted) {
          cancelled = true;
        } else if (error?.code === 'NO_PERMISSION') {
          cancelled = false;
          failedTopicList.push({ topic_id: topicId, reason: error.message });
        } else {
          failedTopicList.push({ topic_id: topicId, reason: error?.message || String(error) });
        }
      } finally {
        done += 1;
        if (onProgress && done % 200 === 0) onProgress({ phase: 'md5', done, total: topics.length });
      }
    },
    SIMILAR_TOPIC_CONCURRENCY,
    { signal },
  );

  return {
    md5ByDocId,
    scannedDocs,
    withMd5,
    plannedTopics: topics.length,
    scannedTopics,
    failedTopicList,
    truncatedTopicList,
    cancelled,
  };
}

/**
 * 按 md5 精确分组：md5 完全相同的文档归为一组，字节级完全相同。
 *
 * 与 simhash 的关系是**互补而非替代**。
 *   · simhash 把「内容相近」（改过一点也能抓到），但**依赖正文解析**。
 *     没解析出正文的文档根本没有指纹，查重时整批漏掉；
 *   · md5 是「字节完全相同」（改一个标点就不算），且*不依赖解析*。
 *     只要有文件就能算出来，所以能覆盖 simhash 覆盖不到的那批人。
 *
 * @param {Map<number,string>} md5ByDocId
 * @param {Map<number,object>} docById 已知文档信息（补文件名主题），没有的留给调用方
 * @returns {Array<{md5:string, doc_ids:number[], size:number, members:object[]}>}
 */
function groupByMd5(md5ByDocId, docById = new Map()) {
  const byMd5 = new Map();
  for (const [docId, md5] of md5ByDocId) {
    if (!md5) continue;
    if (!byMd5.has(md5)) byMd5.set(md5, []);
    byMd5.get(md5).push(docId);
  }
  const groups = [];
  for (const [md5, ids] of byMd5) {
    if (ids.length < 2) continue;
    const members = ids.map((id) => {
      const known = docById.get(id);
      return {
        doc_id: id,
        doc_name: known?.doc_name ?? '',
        topic_id: known?.topic_id ?? 0,
        file_size: known?.file_size ?? null,
        md5,
      };
    });
    members.sort((a, b) => a.doc_id - b.doc_id);
    groups.push({ md5, doc_ids: [...ids].sort((a, b) => a - b), size: ids.length, members });
  }
  // 大组在前，组大小相同指md5 排序保证输出稳定。
  groups.sort((a, b) => (b.size - a.size) || a.md5.localeCompare(b.md5));
  return groups;
}

/**
 * 把 md5 子组统计并到 simhash 组的成员上（**不改动原组结果**）。
 *
 * 报告里「方式一」的展现形式要用它：组头一行说明 md5 分布 N 种。
 * 成员表每行标注自己属于哪个子组。这里只算统计，不拆\
 * 拆组会让报告从 1983 组膨胀到几千组，用户反而看不动。
 *
 * @param {object} group groupBySimhash 产出的组
 * @param {Map<number,string>} md5ByDocId
 * @returns {{known:number, unknown:number, distinct:number, sizes:number[]}}
 */
function attachMd5ToGroup(group, md5ByDocId) {
  const sizes = new Map(); // md5 篇数
  let known = 0;
  let unknown = 0;
  // 子组编号按篇数降序、md5 升序"稳定分配，报告里引用不会每次变。
  const memberMd5 = new Map();
  for (const m of group.members) {
    const md5 = md5ByDocId.get(m.doc_id) || null;
    memberMd5.set(m.doc_id, md5);
    if (!md5) {
      unknown += 1;
      continue;
    }
    known += 1;
    sizes.set(md5, (sizes.get(md5) || 0) + 1);
  }
  const ordered = [...sizes.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));
  const subIndex = new Map(ordered.map(([md5], i) => [md5, i + 1]));
  for (const m of group.members) {
    const md5 = memberMd5.get(m.doc_id) || null;
    m.md5 = md5;
    m.md5_sub = md5 ? subIndex.get(md5) : null;
  }
  const stats = {
    known,
    unknown,
    distinct: ordered.length,
    sizes: ordered.map(([, n]) => n),
  };
  group.md5_stats = stats;
  // 子组的md5 值（按子组号顺序），渲染时要靠它标出"空文件。
  group.md5_sub_values = ordered.map(([md5]) => md5);
  // 整组只有一个md5 且覆盖全字节完全相同，用于升级置信度。
  group.md5_uniform = known === group.members.length && ordered.length === 1 && known > 0;
  // 唯一的那种md5 就是空文件这不是重复"，是"都没内容"，绝不能当成确证升级。
  group.md5_empty = group.md5_uniform && ordered[0][0] === EMPTY_FILE_MD5;
  return stats;
}

/**
 * 用 md5 给一个 simhash 组下**最终结论**（确证 / 否定 / 判定不了）。
 *
 * 这是"粗筛 精筛 出结果那条链的最后一环：simhash 只负责把候选找出来。
 * 是不是真的重复由 md5 定。三种结局。
 *
 *   confirmed   整组 md5 一致                   「已确证重复。
 *   unrelated   组内出现多种 md5    「内容相近但非重复」，**不进报告正文**
 *   verify      读不到md5 / 覆盖率不多         真的判断不了，才需要人看 *
 * 「unrelated」这一档是这次收口的关键：以前它被算在「需核验」里。
 * 于是 687 组「simhash 说像、md5 说不一样」的组就堆在报告里等人判断。
 * 那本该是程序的结论，不是人的工作。
 *
 * 两个例外必须留在"判断不了"里，不能因为 md5 不一致就断言不是重复。
 *   · 空文件（md5 全是空内容固定值）：不是重复，是导入失败的数据事故。
 *   · 文件都很小且名字各异（homogeneous）：短文本撞指纹，本来就不该按重复处理。
 *
 * @param {object} group attachMd5ToGroup 处理过的组 * @returns {{level:string, label:string, reason:string, note?:string}}
 */
function concludeByMd5(group) {
  const stats = group?.md5_stats;
  const total = Array.isArray(group?.members) ? group.members.length : 0;

  // 全部 md5 一致字节级铁证。
  if (group?.md5_uniform) {
    // 空文件单独说清楚都没内容"不等于是同一份文档。
    // 把它写成确证重复等于把数据事故当成业务结论报给用户。
    if (group.md5_empty) {
      return {
        level: 'verify',
        label: '文件为空',
        reason: `${total} 篇的文件内容都是空的（md5 为空文件固定值），不是同一份文档的副本`,
        note: '疑为导入失败，不应按重复处理',
      };
    }
    const uniformMd5 = group.members.find((m) => m.md5)?.md5 || '';
    if (group.dup_confidence === 'homogeneous') {
      // 短文本组的同步升级"没有意义：它们的相似本来就可能来自撞指纹。
      return {
        level: 'homogeneous',
        label: '同质内容嫌疑',
        reason: group.dup_confidence_reason || '短文本的指纹区分力弱，很可能不是重复',
      };
    }
    return {
      level: 'confirmed',
      label: '已确证重复',
      reason: `${stats.known} 篇的 md5 完全一致（${uniformMd5.slice(0, 8)}…），字节级完全相同`,
    };
  }

  // 组内出现两种以上 md5 至少有一对不是同一份文件。
  //
  // 边界：只有1 篇缺 md5、其余全一样时有两种md5"本身仍然是硬结论
  // （缺 md5 的那篇不会凭空拥有别人的 md5），所以照常判非重复。
  // 缺得多的就退回去误判断不了"，不能让缺失数据变成"不是重复"的证据。
  if (stats && stats.distinct >= 2) {
    const lackRate = total ? stats.unknown / total : 0;
    if (lackRate <= 0.2) {
      const parts = [`组内 md5 ${stats.distinct} 种`];
      const sizes = stats.sizes || [];
      if (sizes.some((n) => n >= 2)) {
        parts.push(`其中 ${sizes.filter((n) => n >= 2).length} 种子组含 2 篇以上`);
      }
      parts.push('至少有一对文档的字节内容不同，**不是同一份文件**');
      return {
        level: 'unrelated',
        label: '内容相近但非重复',
        reason: parts.join('、'),
      };
    }
    return {
      level: 'verify',
      label: '需核验',
      reason: `组内有 ${stats.distinct} 种 md5，但 ${stats.unknown}/${total} 篇读不到 md5，` +
        '不足以判定是否为同一份文件',
    };
  }

  // 只有 1 md5 但有文档缺md5 缺的那些确实不知道。
  if (stats && stats.known > 0) {
    return {
      level: 'verify',
      label: '需核验',
      reason: `已读到 md5 的 ${stats.known} 篇内容一致，另有 ${stats.unknown} 篇读不到 md5，无法判断`,
    };
  }

  // 一篇md5 都没读到 退回到纯元数据判断。
  //    classifyGroupDupConfidence 的结论原样保留，只是把理由补清楚。
  return {
    level: group.dup_confidence === 'high' ? 'high' : 'verify',
    label: group.dup_confidence === 'high' ? '高置信重复' : '需核验',
    reason: `${group.dup_confidence_reason || '元数据不足以判定'}（本组没有读到 md5，无法做字节级确证）`,
  };
}

/**
 * 本地两两比对，把海明距离 阈值的文档归成重复组。
 *
 * 为什么要「指纹分桶」而不是真的两两全比：5.5 万篇两两就是 15 亿次比较。
 * 不可行。simhash 的标准做法是**分段索引** —— 64 位切成 4 段 16 位，
 * 两张指纹距离 3 时，必然至少有一段完全相同（鸽巢原理 段里
 * 最多 3 段可能被「污染」）。所以只需在同段相同的桶内比较。
 *
 * 这是**精确**算法，不是近似：距离 3 的对一定会落在同一段桶里。
 *
 ** **先在唯一指纹之间比对，再映射回文档*：重复入库的文档里，同一份文件 * 常常一模一样传了几十次（实测最大的组814 篇只有少数几种指纹）。
 * 若直接按文档两两比，814 篇 / 33 万对里绝大多数是「同一个指纹自己跟自己」。
 * 聚合后只需比较"指纹 A vs 指纹 B"，再把结果展开成文档对。
 *
 * @param {Array<{doc_id:number, topic_id:number, doc_name:string, simhash:string}>} docs
 * @param {number} threshold 海明距离阈。
 * @returns {Array<{group_no:number, size:number, hamming_range:object,
 *                  pair_count:number, possible_pair_count:number, pair_coverage:number,
 *                  is_pairwise_similar:boolean, group_type:string,
 *                  contains_query:boolean, members:Array<object>}>}
 */
function groupBySimhash(docs, threshold = SIMILAR_SIMHASH_THRESHOLD) {
  // 按完整指纹聚合：hex 同一指纹的文档列表。
  const byFingerprint = new Map();
  for (const doc of docs) {
    const value = parseSimhash(doc.simhash);
    if (value === null) continue;
    const hex = doc.simhash.toLowerCase();
    if (!byFingerprint.has(hex)) byFingerprint.set(hex, { hex, value, docs: [] });
    byFingerprint.get(hex).docs.push(doc);
  }
  const fingerprints = [...byFingerprint.values()];

  // 4 × 16 位分桶（只在唯一指纹之间）。
  const buckets = new Map();
  for (const fp of fingerprints) {
    for (let band = 0; band < 4; band += 1) {
      const key = `${band}:${fp.hex.slice(band * 4, band * 4 + 4)}`;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(fp);
    }
  }

  // 桶内比较唯一指纹，收集距离阈值的指纹对。
  // 同一对指纹会因为命中多个分桶而重复出现，key 去重。
  const fpPairs = [];
  const seenPair = new Set();
  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = list[i];
        const b = list[j];
        const key = a.hex < b.hex ? `${a.hex}|${b.hex}` : `${b.hex}|${a.hex}`;
        if (seenPair.has(key)) continue;
        seenPair.add(key);
        const dist = hammingOfSimhash(a.value, b.value);
        if (dist <= threshold) fpPairs.push({ a, b, hamming: dist });
      }
    }
  }

  // 指纹对文档对**距离0 的指纹对内部留一条边即可**。
  // 同指纹的文档彼此距离必然是0，全部展开会产生O(n²) 条边
  // 14 篇同指纹就是 33 万条）。连通性不受影响——并查集只需要  // 把它们串起来，`pair_count` 的完整值另外按公式算。
  const ds = new DisjointSet();
  const docMeta = new Map();
  for (const fp of fingerprints) {
    const ids = fp.docs.map((d) => d.doc_id).sort((x, y) => x - y);
    for (const doc of fp.docs) docMeta.set(doc.doc_id, doc);
    // 同指纹内部：串成一条链即可连通。
    for (let i = 1; i < ids.length; i += 1) {
      ds.add(ids[i - 1]);
      ds.add(ids[i]);
      ds.union(ids[i - 1], ids[i]);
      fp._starEdge = fp._starEdge || [];
      fp._starEdge.push({ a: ids[i - 1], b: ids[i], hamming: 0 });
    }
    if (!ds.find(ids[0])) ds.add(ids[0]);
  }

  // 不同指纹之间：用代表文档建边（代表相同即同一分量，其余成员已被链连通）。
  const repPairs = [];
  for (const { a, b, hamming } of fpPairs) {
    const ra = a.docs[0].doc_id;
    const rb = b.docs[0].doc_id;
    ds.add(ra);
    ds.add(rb);
    ds.union(ra, rb);
    repPairs.push({ ra, rb, hamming, a, b });
  }

  // 按连通分量聚合。
  const byRoot = new Map();
  const touch = (id) => {
    const r = ds.find(id);
    if (!byRoot.has(r)) byRoot.set(r, { members: new Set(), hams: [] });
    byRoot.get(r).members.add(id);
    return byRoot.get(r);
  };
  for (const fp of fingerprints) {
    for (const doc of fp.docs) touch(doc.doc_id);
    for (const e of fp._starEdge || []) {
      const g = touch(e.a);
      touch(e.b);
      // 同指纹内部的 0 距离不需要重复累加，统计时按公式算。
      if (!g.hams.includes(0)) g.hams.push(0);
    }
  }
  for (const rp of repPairs) {
    const g = touch(rp.ra);
    touch(rp.rb);
    if (!g.hams.includes(rp.hamming)) g.hams.push(rp.hamming);
  }

  const groups = [];
  for (const { members, hams } of byRoot.values()) {
    const n = members.size;
    if (n < 2) continue;

    const memberList = [...members]
      .sort((x, y) => x - y)
      .map((id) => {
        const m = docMeta.get(id);
        return {
          doc_id: id,
          doc_name: m?.doc_name || '',
          topic_id: Number(m?.topic_id) || 0,
          topic_name: null,
          simhash: m?.simhash || '',
          file_size: m?.file_size ?? null,
          modified: m?.modified ?? null,
          is_query: false,
        };
      });

    // 直接相似关系数量：不能用建边数（同指纹内部只留了链边）。
    // 精确算法countSimilarPairsInGroup —组内两两按指纹距离判定。
    const pairCount = countSimilarPairsInGroup(memberList, threshold);
    const possible = (n * (n - 1)) / 2;
    // 是不是同一份文件：只看元数据，不拉正文。
    const dupConfidence = classifyGroupDupConfidence(memberList);

    let hamMin = null;
    let hamMax = null;
    for (const h of hams) {
      if (!Number.isFinite(h)) continue;
      if (hamMin === null || h < hamMin) hamMin = h;
      if (hamMax === null || h > hamMax) hamMax = h;
    }

    groups.push({
      group_no: 0,
      size: n,
      // 口径说明见报告页脚：这是**直接相似关系**的距离范围，
      // 不是组内任意两篇的距离范围（链式组里两端可能超过阈值）。
      hamming_range: hamMin === null ? { min: null, max: null } : { min: hamMin, max: hamMax },
      pair_count: pairCount,
      possible_pair_count: possible,
      pair_coverage: possible > 0 ? pairCount / possible : 0,
      is_pairwise_similar: pairCount === possible,
      // pairwise = 组内任意两篇都满足阈值；chain = 部分成员只经他人间接相连。
      group_type: pairCount === possible ? 'pairwise' : 'chain',
      // 这一组有多大概率真是同一份文件（high / verify / homogeneous）。
      dup_confidence: dupConfidence.level,
      dup_confidence_label: dupConfidence.label,
      dup_confidence_reason: dupConfidence.reason,
      contains_query: false,
      members: memberList,
    });
  }

  // 排序：先同质内容嫌疑"（它们大概率不是重复，排在最前会让用户  // 第一眼看到最不准的组），再按组成员数降序。
  groups.sort((x, y) => {
    const rank = (g) => (g.dup_confidence === 'homogeneous' ? 1 : 0);
    if (rank(x) !== rank(y)) return rank(x) - rank(y);
    if (y.size !== x.size) return y.size - x.size;
    const minX = x.hamming_range.min ?? Number.MAX_SAFE_INTEGER;
    const minY = y.hamming_range.min ?? Number.MAX_SAFE_INTEGER;
    if (minX !== minY) return minX - minY;
    return x.members[0].doc_id - y.members[0].doc_id;
  });
  return groups;
}

/**
 * 统计一个组内*实际满足阈*的文档对数量。
 *
 * 先按指纹分堆：同指纹的堆内部 C(k,2) 全部满足（距离0）；
 * 不同堆之间只需比较堆，距离 阈值则整堆相乘。
 * 这样 814 篇同指纹的组只需要O(堆数²) 而不是33 万次比较。
 *
 * @param {Array<{doc_id:number, simhash:string}>} members
 * @param {number} threshold
 * @returns {number}
 */
function countSimilarPairsInGroup(members, threshold) {
  const piles = new Map();
  for (const m of members) {
    const value = parseSimhash(m.simhash);
    if (value === null) continue;
    const hex = m.simhash.toLowerCase();
    if (!piles.has(hex)) piles.set(hex, { value, count: 0 });
    piles.get(hex).count += 1;
  }
  const list = [...piles.values()];
  let total = 0;
  for (let i = 0; i < list.length; i += 1) {
    const same = list[i].count;
    total += (same * (same - 1)) / 2;
    for (let j = i + 1; j < list.length; j += 1) {
      if (hammingOfSimhash(list[i].value, list[j].value) <= threshold) {
        total += list[i].count * list[j].count;
      }
    }
  }
  return total;
}

/**
 * 文件名主干：去掉扩展名、副本标记、编号与流水号后剩下的部分。
 *
 * 用来判断"这些文档是不是同一个文件被传了多次"。
 * 实测必须削掉这几类东西，否则 `xx.docx` 和 `xx(1).docx` 会被当成两个名字。
 *   · 副本标记 `(1)`、`- 副本`、`- copy
 *   · 长流水号（`1427915627718991872_`、`1438610623691620352_...md`。
 *
 * @param {string} name
 * @returns {string}
 */
function docNameStem(name) {
  return String(name || '')
    .replace(/\.[^.]+$/, '')
    .replace(/[（(]\s*\d+\s*[）)]/g, '')
    .replace(/[-_\s]*(副本|copy)([-_\s\d]*)/gi, '')
    .replace(/_?\d{6,}/g, '')
    .replace(/[\s\-_]+/g, '')
    .toLowerCase();
}

/**
 ** 判断一个重复组**有多大概率真的是同一份文件*。
 *
 ** 为什么需要这个：simhash 把整篇压成64 位，指纹相同**不等于*内容一样。
 * 全库实测 691 不同指纹 篇的组里，有一批根本不是重复：
 *   · 26 到 85 字节的 .txt —— 太短，指纹必然撞。
 *   · 一两个 KB 的 .md 录音转写（美容院面诊、智慧洗衣房）—— 格式雷同、内容各异。
 * 把它们和真重复（119 篇同一份评分表）混在一个列表里，用户没法判断该信谁。
 *
 * 判据只用服务端本来就返回的元数据*不拉正文、不加请求*。
 *   · 文件名主干是否一致（同一份文件被传多次名字基本一致）
 *   · 文件大小是否一致（同一份文件字节数完全相同）
 *   · 文件是否小到指纹失去区分力（实测 <200B 的文本几乎必然互相撞。
 *
 * @param {Array<{doc_name:string, file_size:number|null}>} members
 * @returns {{level:string, label:string, reason:string}}
 *   level: high（高置信重复 verify（需核验 homogeneous（同质内容嫌疑）
 */
function classifyGroupDupConfidence(members) {
  const list = Array.isArray(members) ? members : [];
  if (list.length < 2) {
    return { level: 'verify', label: '需核验', reason: '组内不足 2 篇，无法比对' };
  }

  const sizes = list.map((m) => m?.file_size).filter((n) => Number.isFinite(n));
  const uniqSizes = new Set(sizes);
  const stems = new Set(list.map((m) => docNameStem(m?.doc_name)));
  const sameSize = sizes.length === list.length && uniqSizes.size === 1;
  const sameStem = stems.size === 1;

  // 短文本：整组文件都不大时，simhash 64 位压不住内容差异。
  // 不同内容撞同一个指纹是常事。阈值取 200 字节，来自实测那批85~91B txt。
  const allSizesKnown = sizes.length === list.length;
  const allTiny = allSizesKnown
    && sizes.every((n) => n <= SIMILAR_SHORT_DOC_BYTES)
    && !sameSize;  // 大小完全相同的短文件反而可能是真复制，交给下面 md5 判定
  if (sameSize && sameStem) {
    return {
      level: 'high',
      label: '高置信重复',
      reason: `文件名与文件大小均一致（${formatBytes(sizes[0])}）`,
    };
  }

  if (allTiny && !sameStem) {
    const max = Math.max(...sizes);
    return {
      level: 'homogeneous',
      label: '同质内容嫌疑',
      // 不带 Markdown 标记：这段文字会同时返HTML title 属性和展开后的说明行，
      // 的加粗标记的话，页面上会原样显示成星号（实测全库报告里有 152 处）。
      reason: `文件都很小（最大 ${formatBytes(max)}）且文件名各不相同，` +
        '短文本的指纹区分力弱，很可能不是重复，请勿按重复处理',
    };
  }

  // 其余情况如实列出差异，让用户知道自己要看什么。
  const diffs = [];
  if (!sameSize) {
    diffs.push(allSizesKnown ? `文件大小${uniqSizes.size} 种（${summarizeSizes(sizes)}）` : '文件大小信息不全');
  }
  if (!sameStem) diffs.push(`文件名有 ${stems.size} 种`);
  return {
    level: 'verify',
    label: '需核验',
    reason: diffs.join('、') || '元数据不足以判定',
  };
}

/** 字节数人话。 */
function formatBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '未知大小';
  if (v < 1024) return `${v} 字节`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(1)} MB`;
}

/** 大小分布摘要：种类少就全列，多了只给区间。 */
function summarizeSizes(sizes) {
  const uniq = [...new Set(sizes)].sort((a, b) => a - b);
  if (uniq.length <= 4) return uniq.map(formatBytes).join('。');
  return `${formatBytes(uniq[0])}${formatBytes(uniq[uniq.length - 1])}`;
}

/**
 * 全库枚举文档（按主题维度取，因为 /v1/doc/list 的 page 参数无效）。
 * 硬顶 10000 条，只有 topic_id 过滤可靠）。
 *
 * @param {object} config
 * @param {number[]|null} topicIds 只取这些主题；null = 全部主题
 * @returns {Promise<{docs: Array<{doc_id:number, doc_name:string, topic_id:number}>,
 *                    topicCount: number, failedTopics: number, truncatedTopics: number}>}
 */
async function listAllDocs(config, topicIds = null) {
  let topics;
  if (Array.isArray(topicIds) && topicIds.length) {
    topics = [...new Set(topicIds.map(Number).filter((n) => n > 0))];
  } else {
    const list = await fetchAllTopics(config);
    topics = list.topics.map((t) => Number(t?.id ?? t?.topic_id)).filter((n) => n > 0);
    if (!topics.length) throw new ToolError('SERVER_ERROR', '主题列表为空，无法做全库检索');
  }

  const docs = [];
  const seen = new Set();
  let failedTopics = 0;
  let truncatedTopics = 0;

  await mapWithConcurrency(
    topics,
    async (topicId) => {
      try {
        const rows = await listDocsInTopic(config, topicId);
        if (rows.length >= SIMILAR_DOC_LIST_SIZE) truncatedTopics += 1;
        for (const row of rows) {
          const id = Number(row?.id) || 0;
          if (!id || seen.has(id)) continue;
          seen.add(id);
          docs.push({
            doc_id: id,
            doc_name: String(row?.path || row?.name || ''),
            topic_id: Number(row?.topic_id) || topicId,
          });
        }
      } catch {
        failedTopics += 1;
      }
    },
    SIMILAR_TOPIC_CONCURRENCY,
  );

  return { docs, topicCount: topics.length, failedTopics, truncatedTopics };
}

/**
 * 收集全库相似边。
 *
 * 每篇文档用它**自己所属的主题**查一次 simhash，把「它 → 每条返回」记成边。
 * 两个方向都收（因为服务端不保证双向），并按doc_id 对去重。
 *
 * @param {object} config
 * @param {{docs: Array, size?: number, onProgress?: Function}} params
 * @returns {Promise<{edges: Array<{a:number,b:number,hamming:number|null}>,
 *                    docsMeta: Map<number, object>, failedDocs: number, probedDocs: number}>}
 */
async function collectEdges(config, { docs, size = SIMILAR_DEFAULT_SIZE, onProgress = null }) {
  const docsMeta = new Map();
  for (const doc of docs) docsMeta.set(doc.doc_id, { ...doc });
  const edges = [];
  const edgeSeen = new Set();
  // 每个文档"自己认得"的邻居。双向确认需要它：只看并集无法区分  // "两边都认为像"只有一边命中，而后者里混着大量噪声。
  const directed = new Map();
  let failedDocs = 0;
  let probed = 0;

  await mapWithConcurrency(
    docs,
    async (doc) => {
      probed += 1;
      try {
        const rows = await similarDocs(config, { docId: doc.doc_id, topicId: doc.topic_id, size });
        const mine = new Set();
        for (const row of Array.isArray(rows) ? rows : []) {
          const other = Number(row?.doc_id) || 0;
          if (!other || other === doc.doc_id) continue;
          mine.add(other);
          // 返回行里通常不带主题，用查到的row.topic_id 补；补不到就先留 0。
          // 由分组阶段用 docsMeta 回填（同 doc_id 的元信息以枚举结果为准）。
          if (!docsMeta.has(other)) {
            docsMeta.set(other, {
              doc_id: other,
              doc_name: String(row?.path || row?.doc_name || ''),
              topic_id: Number(row?.topic_id) || 0,
            });
          }
          const a = Math.min(doc.doc_id, other);
          const b = Math.max(doc.doc_id, other);
          const key = `${a}-${b}`;
          if (edgeSeen.has(key)) continue;
          edgeSeen.add(key);
          const ham = row?.hamming_distance === null || row?.hamming_distance === undefined
            ? null
            : Number(row.hamming_distance);
          edges.push({ a, b, hamming: Number.isFinite(ham) ? ham : null });
        }
        directed.set(doc.doc_id, mine);
      } catch {
        failedDocs += 1;
      } finally {
        if (onProgress && probed % 200 === 0) onProgress({ done: probed, total: docs.length });
      }
    },
    SIMILAR_TOPIC_CONCURRENCY,
  );

  return { edges, directed, docsMeta, failedDocs, probedDocs: docs.length };
}

/**
 * 并查集*只用来找"候选团"，不再直接当作分组结果*
 *
 * 为什么改了：早先直接拿连通分量当重复组，实测出严重误判。
 * 全库扫描时`算力平台演示评审` / `云服务采购需求` / `投标策略讨论` 三篇
 * 被归成一组，但实测它们*两两之间根本没有直接相似关系*\
 * 只是各自与某个内容混杂的长文档"局部重合，于是被链式串了起来。
 *
 * 相似不是传递关系：A~B、B~C 推不出A~C。
 * 所以并查集在这里的职责降级不把可能有关系的文档圈到一起。
 * 真正的分组由 findStrictCliques 在两两都相似的要求下重新做。
 */
class DisjointSet {
  constructor() {
    this.parent = new Map();
    this.rank = new Map();
  }

  add(x) {
    if (!this.parent.has(x)) {
      this.parent.set(x, x);
      this.rank.set(x, 0);
    }
  }

  find(x) {
    let root = x;
    while (this.parent.get(root) !== root) root = this.parent.get(root);
    // 路径压缩：把链上所有节点直接挂到根，后续查询O(1)
    let cur = x;
    while (this.parent.get(cur) !== root) {
      const next = this.parent.get(cur);
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }

  union(x, y) {
    const rx = this.find(x);
    const ry = this.find(y);
    if (rx === ry) return false;
    const rankX = this.rank.get(rx) || 0;
    const rankY = this.rank.get(ry) || 0;
    if (rankX < rankY) {
      this.parent.set(rx, ry);
    } else if (rankX > rankY) {
      this.parent.set(ry, rx);
    } else {
      this.parent.set(ry, rx);
      this.rank.set(rx, rankX + 1);
    }
    return true;
  }
}

/**
 * 把边整理成邻接表：`docId -> Set(与它**直接**相似的 docId)`。
 *
 * 边的两端互为邻接——服务端不保证双向，但它们相似"这个事实是双向的。
 */
function buildAdjacency(edges) {
  const adj = new Map();
  const touch = (id) => {
    if (!adj.has(id)) adj.set(id, new Set());
    return adj.get(id);
  };
  for (const edge of edges) {
    touch(edge.a).add(edge.b);
    touch(edge.b).add(edge.a);
  }
  return adj;
}

/**
 * 在一个候选连通分量里找**所有极大团**（maximal clique）：两两都必须有直接边。
 *
 * 为什么必须是团：用户会问「A 和 B 相似、B 和 C 相似，那 A 和 C 怎么会无关」，
 * 因为相似可以靠一段中间文本间接传达，不是传递关系。一个组如果自己都 * 解释不了"为什么这几篇在一组，这个组就不该输出。
 *
 * 算法：Bron–Kerbosch，按邻接表用 Set 实现。
 * 实测真实重复团只有20 篇，候选分量小，穷举完全可接受。
 * 超过 SIMILAR_CLIQUE_MAX_NODES 的分量直接放弃（宁可不出组，也不出错组）。
 *
 * @param {Set<number>} vertices 候选分量 * @param {Map<number, Set<number>>} adj 全图邻接表 * @param {number} maxSize 超过该规模的分量不做精算
 * @returns {number[][]} 若干极大团，按大小降序 */
function maximalCliques(vertices, adj, maxSize = SIMILAR_CLIQUE_SAFE_NODES) {
  if (vertices.size > maxSize) return [];
  // 安全上限压在 31：下面的集合表示用的是`1 << i` 这种 32 位位运算。
  // 原先的maxSize 60，节点数32 就会静默算错（`1 << 32 === 1`）。
  // 这个函数已经不在查重主链路上（主路径用并查集），留着只是为了
  // 不让旧的导入方直接崩掉；真要再用，必须先换成 BigInt 位掩码。
  const limit = Math.min(maxSize, SIMILAR_CLIQUE_SAFE_NODES);
  if (vertices.size > limit) return [];

  // 先按"度数降序"给节点排个固定顺序，Bron–Kerbosch 在稠密图上前者更快，
  // 也让输出稳定（同样输入永远得到同样的分组顺序）。
  const order = [...vertices].sort((x, y) => (adj.get(y)?.size || 0) - (adj.get(x)?.size || 0) || x - y);
  const idx = new Map(order.map((id, i) => [id, i]));
  const n = order.length;

  // 用位掩码（Number 足够：n <= 60）表示集合，交集/并集都是常数时间。
  const nbMask = new Array(n).fill(0);
  for (let i = 0; i < n; i += 1) {
    let m = 0;
    for (const other of adj.get(order[i]) || []) {
      const j = idx.get(other);
      if (j !== undefined && j !== i) m |= 1 << j;
    }
    nbMask[i] = m;
  }

  const popcount = (m) => {
    let c = 0;
    let x = m;
    while (x) {
      x &= x - 1;
      c += 1;
    }
    return c;
  };

  const results = [];
  const rBits = [];

  const bk = (R, P, X) => {
    if (P === 0 && X === 0) {
      if (rBits.length >= 2) results.push([...rBits]);
      return;
    }
    // pivot：在 P∪X 里挑邻居最多的节点，只尝试它的非邻居    let pivot = -1;
    let best = -1;
    const px = P | X;
    for (let i = 0; i < n; i += 1) {
      if (!((px >> i) & 1)) continue;
      const c = popcount(P & nbMask[i]);
      if (c > best) {
        best = c;
        pivot = i;
      }
    }
    const candidates = pivot >= 0 ? P & ~nbMask[pivot] : P;
    for (let i = 0; i < n; i += 1) {
      const bit = 1 << i;
      if (!((candidates >> i) & 1)) continue;
      rBits.push(order[i]);
      bk(R | bit, P & nbMask[i], X & nbMask[i]);
      rBits.pop();
      P &= ~bit;
      X |= bit;
    }
  };

  let allMask = 0;
  for (let i = 0; i < n; i += 1) allMask |= 1 << i;
  bk(0, allMask, 0);

  // 只保留极大团：去掉被别的团完全包含的。
  const sets = results.map((m) => m.slice().sort((a, b) => a - b));
  const kept = [];
  for (let i = 0; i < sets.length; i += 1) {
    let dominated = false;
    for (let j = 0; j < sets.length; j += 1) {
      if (i === j) continue;
      if (sets[j].length <= sets[i].length) continue;
      const superset = new Set(sets[j]);
      if (sets[i].every((v) => superset.has(v))) {
        dominated = true;
        break;
      }
    }
    if (!dominated) kept.push(sets[i]);
  }
  const seenKey = new Set();
  const unique = [];
  for (const s of kept) {
    const key = s.join(',');
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    unique.push(s);
  }
  return unique.sort((x, y) => y.length - x.length || x[0] - y[0]);
}

/**
 * 定向验证一批文档对是否真的相似，把服务端漏掉的边补回来。
 *
 * 为什么必须补：实测同一主题 11 篇文档的 55 个两两组合，即使把 `size` 提到 200。
 * 仍有 12 对没被任何一次查询返回。也就是说*服务端不保证"相似的文档一定出现在
 ** 对方的结果里"**，这是simhash 近似检索的固有特性，不是截断。
 * 拿缺边的邻接表去做两两都必须相近的严格判定，会把本来该在一组的文档拆散。
 *
 * 做法：对每个候选对，从两侧各查一次（任一方向命中即证明相似）。
 * 命中就补一条边。只个候选团内部"的对做这件事，不重扫全库。
 *
 * @param {object} config
 * @param {Array<{a:number,b:number}>} pairs
 * @param {Map<number, object>} docsMeta 用于拿到每篇文档所属主题 * @param {{size?: number}} [opts]
 * @returns {Promise<{confirmed: Array<{a:number,b:number,hamming:number|null}>,
 *                    rejected: Array<{a:number,b:number}>, probed: number, failed: number}>}
 */
async function verifyPairs(config, pairs, docsMeta, { size = SIMILAR_MAX_SIZE } = {}) {
  const confirmed = [];
  const rejected = [];
  let failed = 0;

  // 先按"查询文档"归并，让同一篇文档的多对只需一次请求。
  const bySource = new Map();
  for (const pair of pairs) {
    for (const src of [pair.a, pair.b]) {
      if (!bySource.has(src)) bySource.set(src, new Set());
      bySource.get(src).add(src === pair.a ? pair.b : pair.a);
    }
  }

  // 逐篇查一次，得到"它自己认得哪些邻居。
  const neighborOf = new Map();
  await mapWithConcurrency(
    [...bySource.keys()],
    async (docId) => {
      const meta = docsMeta.get(docId);
      const topicId = Number(meta?.topic_id) || 0;
      if (!topicId) {
        failed += 1;
        return;
      }
      try {
        const rows = await similarDocs(config, { docId, topicId, size });
        const map = new Map();
        for (const row of Array.isArray(rows) ? rows : []) {
          const other = Number(row?.doc_id) || 0;
          if (!other) continue;
          const h = row?.hamming_distance === null || row?.hamming_distance === undefined
            ? null
            : Number(row.hamming_distance);
          map.set(other, Number.isFinite(h) ? h : null);
        }
        neighborOf.set(docId, map);
      } catch {
        failed += 1;
      }
    },
    SIMILAR_TOPIC_CONCURRENCY,
  );

  for (const pair of pairs) {
    const a = Math.min(pair.a, pair.b);
    const b = Math.max(pair.a, pair.b);
    const fromB = neighborOf.get(b)?.get(a);
    const fromA = neighborOf.get(a)?.get(b);
    // 任一方向命中即认为相似；两个方向都有距离时取较小的（更保守地表示"更近"）。
    const ham = fromA !== undefined && fromA !== null
      ? (fromB !== undefined && fromB !== null ? Math.min(fromA, fromB) : fromA)
      : fromB !== undefined && fromB !== null
        ? fromB
        : undefined;
    if (ham === undefined) rejected.push({ a, b });
    else confirmed.push({ a, b, hamming: Number.isFinite(ham) ? ham : null });
  }

  return { confirmed, rejected, probed: bySource.size, failed };
}

/**
 * 由相似边构造重复组*双向确认 + 链式连*）。
 *
 ** ⚠️ **这个函数已不在查重主链路上*。全库查重现在走 `groupBySimhash
 * （先取全库 simhash 指纹、本地算海明距离），不再依赖 `doc/similar` 的邻居结果，因而也不需要「双向确认」这个补丁。本函数保留是为了兼容旧的导入方与既有测试 —— **要改查重行为请改 `groupBySimhash`**。
 *
 * 以下历史背景解释了当初为什么这么设计，保留供排查旧报告时参考。
 *
 * 为什么最终选这个，而不是严格团。
 **   实测同一主题 11 篇内容相同的文档，服务端每篇**只返回9 条邻居*（`size=200
 *   也无效），且各篇漏掉的不是同一批；其中 140185 和 140186 在任何方向都
 *   不认得对方。也就是说**服务端拿不出完整的两两边**，这不是截断而是
 *   simhash 近似检索的固有特性（有固定返回条数上限）。
 *   拿这样的数据做两两都必须相近会把这 11 篇拆成 9/7/7/6 四个重叠子团。
 *   属于纯粹的数据质量问题导致的误拆。
 *
 * 所以改用两个措施把噪声压下去，同时保住"内容相同就聚在一起。
 *   **双向确认**：只有当 A→B 和 B→A **两个方向都命中**时才记边。
 *      单方向的漏命中有很大概率是噪声（A 与某个长文档局部重合）。
 *      双向同时命中才说明它们彼此都觉得像。
 *   链式连通（并查集）：A~B、B~C 就归一组。在双向确认的前提下。
 *      这种"经由中间文档间接相似"的残余误并已经显著减少。
 *
 * 只保留成员2 的组：单篇不构成重复。
 *
 * @param {Array<{a:number,b:number,hamming:number|null}>} edges
 * @param {Map<number, object>} docsMeta
 * @param {{queryDocIds?: number[], directed?: Map<number, Set<number>>}} [opts]
 *   directed：每个文档自己认得"的邻居集合。给了就按双向确认过滤。
 * @returns {Array<object>}
 */
function buildGroupsFromEdges(edges, docsMeta, opts = {}) {
  const queryIds = new Set((opts.queryDocIds || []).map(Number).filter((n) => n > 0));
  const directed = opts.directed instanceof Map ? opts.directed : null;

  // 先建邻接表；给了 directed 就只收双向命中的边。
  const adj = new Map();
  const keptEdges = [];
  const hammingOf = new Map();
  const touch = (id) => {
    if (!adj.has(id)) adj.set(id, new Set());
    return adj.get(id);
  };
  for (const edge of edges) {
    if (directed) {
      const ab = directed.get(edge.a)?.has(edge.b);
      const ba = directed.get(edge.b)?.has(edge.a);
      if (!ab || !ba) continue;
    }
    touch(edge.a).add(edge.b);
    touch(edge.b).add(edge.a);
    keptEdges.push(edge);
    hammingOf.set(`${edge.a}-${edge.b}`, edge.hamming);
  }

  // 连通分量= 重复组。
  const ds = new DisjointSet();
  for (const id of adj.keys()) ds.add(id);
  for (const edge of keptEdges) ds.union(edge.a, edge.b);

  const byRoot = new Map();
  for (const id of adj.keys()) {
    const root = ds.find(id);
    if (!byRoot.has(root)) byRoot.set(root, new Set());
    byRoot.get(root).add(id);
  }

  const groups = [];
  for (const component of byRoot.values()) {
    if (component.size < 2) continue;

    // 组内距离范围：只统计双向确认过的边。
    const hams = [];
    for (const edge of keptEdges) {
      if (!component.has(edge.a) || !component.has(edge.b)) continue;
      const h = edge.hamming;
      if (h !== null && h !== undefined && Number.isFinite(Number(h))) hams.push(Number(h));
    }

    const members = [...component]
      .sort((x, y) => x - y)
      .map((id) => {
        const meta = docsMeta.get(id) || { doc_id: id, doc_name: '', topic_id: 0 };
        return {
          doc_id: id,
          doc_name: meta.doc_name || '',
          topic_id: Number(meta.topic_id) || 0,
          topic_name: meta.topic_name || null,
          is_query: queryIds.has(id),
        };
      });

    groups.push({
      group_no: 0, // 排序后再编号
      size: members.length,
      hamming_range: hams.length
        ? { min: Math.min(...hams), max: Math.max(...hams) }
        : { min: null, max: null },
      edge_count: keptEdges.filter((e) => component.has(e.a) && component.has(e.b)).length,
      contains_query: members.some((m) => m.is_query),
      members,
    });
  }

  // 组排序：成员数降序距离最小值升序首成员doc_id 升序。
  // 「含指定文档」的组永远置顶：用户会doc_ids 就是想看它们落在哪，
  // 让它在第 7 屏出现等于没做这个功能。
  groups.sort((x, y) => {
    if (x.contains_query !== y.contains_query) return x.contains_query ? -1 : 1;
    if (y.size !== x.size) return y.size - x.size;
    const minX = x.hamming_range.min ?? Number.MAX_SAFE_INTEGER;
    const minY = y.hamming_range.min ?? Number.MAX_SAFE_INTEGER;
    if (minX !== minY) return minX - minY;
    return x.members[0].doc_id - y.members[0].doc_id;
  });
  groups.forEach((g, i) => {
    g.group_no = i + 1;
  });
  return groups;
}


/**
 ** 把「以查询文档为中心的一批对手」归并成**重复组*。
 *
 * 为什么需要：报告的视角必须是"这个库里哪几篇是同一份东西。
 * 而不是这篇文档和另外9 篇各差在哪。
 * 10 篇相似文档里可能其实是两组互不相干的东\
 *   {125676, 1, 2, 3} 一组，{30, 400, 401} 另一组。
 * 逐对列出时这两组会被摊平成10 行，读者根本看不出"这是两坨"。
 *
 ** 归并规则只用**已经拿到的数据*，不额外发请求：
 *   · 每篇对手都是从查询文档的相似列表里出来的，所以天然与查询文档同组。
 *   · 对手之间只有在本次比对里**确实没有独有段落**（自己的段全能在对方文中找到）。
 *     且对方也没有自己找不到的段落）时，才自信地并进同一组；
 *   · 与查询文档相似度相同、又没能逐段比对的，按相似度聚成一组 *     （同一批文档的指纹距离通常一致，例如 9 篇全是96.88%/距离 2）。
 *
 ** 这样得到的是**证据支持的分组*，不是全都塞进一组。
 *
 * @param {Array<object>} hits
 * @param {Array<object>} details 与 hits 同序
 * @param {object} [queried] 查询文档，第一组的代表
 * @returns {Array<object>} 组数组，按第 1 篇成员的相似度降序 */
function buildDuplicateGroups(hits, details = [], queried = null) {
  const rows = hits.map((hit, i) => {
    const detail = details[i] || {};
    const relation = detail.attribution?.relation || 'unknown';
    return {
      hit,
      detail,
      relation,
      pairCount: Array.isArray(detail.pairs) ? detail.pairs.length : 0,
      selfOnlyChars: detail.attribution?.self_only_chars ?? null,
    };
  });

  // 先按"与查询文档的相似度档位分桶。
  //
  // 为什么不能要求完全相等：服务端返回的是小数（100 / 98.44 / 96.88），
  // 而同一批重复文档的指纹距离往往只差一位。实测10 篇里
  // 96.88% 98.44% 是连续档位，按完全相等"分桶会把它们劈成 3 组。
  // 用户看到的就成了"3 组重复文档，完全不对。
  // 这里按相似度**从高到低扫描，相邻差 SIMILAR_GROUP_SIM_TOLERANCE 视为同档**。
  // 换成海明距离就是"1 位以内。
  const ordered = [...rows].sort((a, b) => (b.hit.similarity ?? -1) - (a.hit.similarity ?? -1));
  const SIM_TOLERANCE = 1.6; // 2 位距离3.12% / 1.56%；取 1.6% 正好卡在 1 位以内
  const buckets = [];
  for (const row of ordered) {
    const sim = row.hit.similarity;
    const last = buckets[buckets.length - 1];
    if (last && sim !== null && sim !== undefined && last.max !== null && last.max - sim <= SIM_TOLERANCE) {
      last.rows.push(row);
      last.sims.push(Number(sim));
      last.max = Math.min(last.max, Number(sim));
    } else {
      buckets.push({ sim, max: sim === null || sim === undefined ? null : Number(sim), rows: [row], sims: sim === null || sim === undefined ? [] : [Number(sim)] });
    }
  }

  // 桶内再按"是否互为子集/一致细分：同一相似度里也可能混着真不同的两份。
  //    只有明确 evidence 说完全没有独有内容"的关系才能并组。
  const canMerge = (relation) => relation === 'identical' || relation === 'hit_is_subset' || relation === 'self_is_subset';

  const groups = [];
  const makeGroup = (memberRows, sim) => {
    const members = [];
    if (queried?.doc_id) members.push({ ...queried, is_query: true });
    for (const r of memberRows) {
      members.push({
        doc_id: r.hit.doc_id,
        doc_name: r.hit.path || '(未命名',
        topic_id: r.hit.topic_id,
        topic_name: r.hit.topic_name,
        similarity: r.hit.similarity,
        hamming_distance: r.hit.hamming_distance,
        mark: r.hit.mark,
        cross_topic: Boolean(r.hit.cross_topic),
        pair_count: r.pairCount,
        relation: r.relation,
      });
    }
    return { no: groups.length + 1, sim, members };
  };

  for (const bucket of buckets) {
    if (bucket.rows.length === 1) {
      groups.push(makeGroup(bucket.rows, bucket.sim));
      continue;
    }
    // 桶内细分：逐条判断能否与当前已开的分组并到一起。
    // 分桶只保证指纹距离接近"，不保证"内容真的互为子集"—。
    // 同一档位里完全可能混着另一份真不同的文档。
    const open = [];
    for (const row of bucket.rows) {
      const target = open.find((g) =>
        g.rows.every(
          (other) =>
            // 还没做逐段比对（粗筛）时没有归属信息，同档位即同组"处理。
            // 做过比对就要求双方都给出"没有独有内容"的结论。
            other.relation === 'unknown' || row.relation === 'unknown'
              ? true
              : canMerge(row.relation) && canMerge(other.relation),
        ),
      );
      if (target) target.rows.push(row);
      else open.push({ rows: [row] });
    }
    for (const g of open) groups.push(makeGroup(g.rows, bucket.sim));
  }

  // 组号按组大小、再按相似度排序，让最大的组排第一。
  groups.sort((a, b) => b.members.length - a.members.length || (b.sim ?? -1) - (a.sim ?? -1));
  groups.forEach((g, i) => {
    g.no = i + 1;
  });
  return groups;
}

/** 组内成员的相似度区间文字，例如「96.88%~100%」或「96.88%」。 */
function groupSimRange(group) {
  const vals = group.members
    .map((m) => m.similarity)
    .filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v)))
    .map(Number);
  if (!vals.length) return '—';
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  return min === max ? `${max}%` : `${min}%–${max}%`;
}

/**
 * 判断文件名是否属于图片/扫描件这类按 OCR 取文本的文档。
 *
 * 为什么要单独识别：实测`待入职人员材料` 主题下全是jpg/png/pdf 扫描件，
 * 它们的OCR 文本都是"教育部学籍在线验证报告"姓名""身份证号"这类模板字段。
 * simhash 因此判定它们高度相似（距离0），但每张其实是不同人的材料。
 * 不提示的话，用户会以为工具把几百份材料判成了重复件。
 */
const SIMILAR_IMAGE_EXT = /\.(jpg|jpeg|png|bmp|gif|webp|tif|tiff|heic|pdf)$/i;

/** @param {string} name @returns {boolean} */
function isImageLikeDoc(name) {
  return SIMILAR_IMAGE_EXT.test(String(name || '').trim());
}

/**
 * 为组补充"图片/扫描件占比信息，供报告给出 OCR 误判提示。
 *
 * @param {Array<object>} groups 会就地写入image_count / image_ratio
 * @returns {number} 含图片类的组数 */
function annotateImageGroups(groups) {
  let affected = 0;
  for (const group of groups) {
    const members = Array.isArray(group.members) ? group.members : [];
    const imageCount = members.filter((m) => isImageLikeDoc(m.doc_name)).length;
    group.image_count = imageCount;
    group.image_ratio = members.length ? imageCount / members.length : 0;
    if (imageCount > 0) affected += 1;
  }
  return affected;
}

/**
 * 组头展示的海明距离文字。
 *
 * 为什么是一个区间而不是单值：海明距离是*一对文档*的属性，不是单篇文档的属性。
 * 3 篇的组有 3 个距离值，10 篇的组有 45 个。把「一个距离」塞进「一行文档」从来就没有意义。所以只在组头给范围，成员表不重复。
 *
 * 实测这批数据组内距离只有 0，区间表达完全够用。
 */
function groupHammingText(group) {
  const { min, max } = group?.hamming_range || {};
  if (min === null || min === undefined) return '—';
  if (max === null || max === undefined || min === max) return String(min);
  return `${min}–${max}`;
}

/**
 * 海明距离折算的百分比*指纹回归度，不是文本相似度*）。
 *
 * 公式取自实测：服务端返回的百分比恰为 `(1 距离/64) × 100
 * 0→100、1→98.44、6.885.31 全部吻合1 个样本验证）。
 *
 * 必须与距离并列展示并标注口径：它只说明64 位指纹有多接近，
 * 不是「正文有 96% 相同」。一旦被当成文本相似度，用户拿它和旧接口的 * 向量相似度对照就会发现对不上，反而增加困惑。
 *
 * @param {number} d 海明距离 04
 * @returns {string|null} 如 `98.4%`；入参非法时返回 null
 */
function hammingToPercentText(d) {
  // 必须先挡null/''：Number(null) === 0、Number('') === 0。
  // 否则"没有距离信息"的组会被折算成100%，凭空制造一个满分。
  if (d === null || d === undefined || d === '') return null;
  const n = Number(d);
  if (!Number.isFinite(n) || n < 0 || n > SIMILAR_SIMHASH_BITS) return null;
  const pct = ((SIMILAR_SIMHASH_BITS - n) / SIMILAR_SIMHASH_BITS) * 100;
  // 整数不补小数，其余保留一位，避免 `100.0%` 这种噪声。
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

/**
 * 组头展示的百分比区间，与 `groupHammingText` 严格对应。
 *
 * 单值时输出单值（`98.4%`），区间时输出`95.3%–100%`（小值在前，与大值在前的
 * 距离区间视觉顺序一致，读作「从 min 到 max」）。
 *
 * @param {object} group
 * @returns {string|null} 没有距离信息时返回null，调用方应整段省略 */
function groupPercentText(group) {
  const { min, max } = group?.hamming_range || {};
  const lo = hammingToPercentText(min);
  if (!lo) return null;
  if (max === null || max === undefined || min === max) return lo;
  // 距离越大百分比越小，所以区间右端对应距离最小值，左端对应距离最大值。
  return `${hammingToPercentText(max)}–${lo}`;
}

/** 组标题里"几句几篇"的统一表述。 */
function groupSizeText(group) {
  return `${group?.size ?? (group?.members?.length || 0)} 篇`;
}

/**
 * 分组类型的人话表述。
 *
 * 并查集连通分量*不保证*组内两两相似：A~B、B~C 时 A 和 C 可能已差 5 位。
 * 把这种组直接说成"互为重复"是过度断言，必须让用户看得出区别。
 *
 * @param {object} group
 * @returns {string}
 */
function groupTypeText(group) {
  if (group?.group_type === 'chain') return '链式关联组';
  return '两两相似组';
}

/**
 * 「直接相似关系N / 总对数（覆盖率）」。
 *
 * @param {object} group
 * @returns {string}
 */
function groupPairText(group) {
  const pair = Number(group?.pair_count) || 0;
  const possible = Number(group?.possible_pair_count) || 0;
  if (!possible) return '—';
  const cov = Number.isFinite(group?.pair_coverage) ? group.pair_coverage : pair / possible;
  return `${pair} / ${possible} 对（${(cov * 100).toFixed(1)}%）`;
}

/**
 * 重复置信度的显示文字（缺失时不显示，不编一个默认档）。
 *
 * @param {object} group
 * @returns {string}
 */
function groupConfidenceText(group) {
  return group?.dup_confidence_label || '';
}

/**
 * 空内容的 MD5（`echo -n "" | md5sum`）。
 *
 * 为什么必须单独认：库里实测有 13 个 `file_size: 1` 的坏文档。
 * 它们的md5 全是这个值。若当成普md5 组处理，报告会显示成
 * 「13 篇 md5 相同」—— 用户会以为是 13 份同一文件。
 * 实际是 13 个**空壳**。这是数据事故，不是重复。
 */
const EMPTY_FILE_MD5 = 'd41d8cd98f00b204e9800998ecf8427e';

/**
 * 组内 md5 分布的补充说明（Markdown 和 HTML 共用）。
 *
 ** **只在有额外信息时才输出*——整组md5 一致时返回空串。
 * 那种情况置信度那一行已经说了 md5 完全一致，字节级完全相同。
 * 这里再说一遍就是同一句话重复两遍（实测报告里每篇确证组都顶着两行）。
 *
 * 有价值的是另外两种情况：
 *   · 分成几种   列出每种子组各多少篇
 *   · 有人没 md5 明确「其中 N 篇没有 md5」，不能让用户以为剩下的人也一样
 *   · 空文件     说清「是空壳，不是重复」，避免被当成真重复处理
 * @param {object} group
 * @returns {string} 无额外信息时返回空串（调用方据此决定要不要显示这一行）
 */
function groupMd5Text(group) {
  const s = group?.md5_stats;
  if (!s || !s.known) return '';
  const total = group.members?.length ?? 0;
  // 空文件优先说明：这组"一致是都没内容"，不是同一份文件。
  if (group.md5_uniform && group.md5_empty) {
    return `**md5 完全相同，但内容是空的**：${s.known} 篇的 md5 都是空文件的固定值，` +
      '说明这些文件**没有内容**（多为导入失败），不是同一份文档的副本，不应按重复处理。';
  }
  // 整组一致置信度那一行已经说清楚，这里不再重复。
  if (group.md5_uniform) return '';
  const list = s.sizes.map((n, i) => {
    const subMd5 = group.md5_sub_values?.[i];
    return `子组 ${i + 1}（${n} 篇${subMd5 === EMPTY_FILE_MD5 ? '，空文件' : ''}）`;
  }).join('。');
  const unknownNote = s.unknown ? `；另有 ${s.unknown} 篇没有 md5` : '';
  return `**md5 分布 ${s.distinct} 种**：${list}${unknownNote}。` +
    `同子组内字节完全相同（共 ${s.known} / ${total} 篇有 md5），跨子组则不是同一份文件。`;
}

/**
 * 「这些词是什么意思」术语说明（Markdown 和 HTML 同源文案）。
 *
 * 报告里的 md5 / 海明距离 / 相似度/ 字节级完全相同都是外部术语。
 * 不解释的话用户只能靠猜，而且容易把「相似度 95%」误读成「正文95% 相同」。
 *
 ** 每条给三样东西：**是什么、怎么读、别误解成什么*。
 * 只解释真正会被看到的那几个，不给算法内部的词（两跳、链式）做科普。
 *
 * @returns {Array<{term: string, what: string, read: string, warn?: string}>}
 */
function glossaryItems() {
  return [
    {
      term: 'md5 —— 文件的「指纹」',
      what: '每个文件都会被算出一个32 位字符，文件内容差一个字节就会变。',
      read: '两个文件的md5 一样= 它们逐字节完全相同，就是同一份文件的副本。',
      warn: 'md5 不同不代表内容不同：同一份文档另存一次、或换 Word/WPS 保存。' +
        '字节就变了。这种「内容没变但 md5 不同」的情况不会被判成重复。',
    },
    {
      term: '相似度 —— 内容有多像',
      what: '系统把每篇文档压缩成 64 位的摘要，比较两篇差几位来算相似程度。',
      read: '0% ~ 100%，越高越像。达到95.3% 以上（差 3 位以内）才会被当作「可能重复」去找。',
      warn: '它不是「正文有 95% 相同」，只表示摘要有多接近。',
    },
    {
      term: '海明距离 —— 摘要差几位',
      what: '就是上面说的「差几位」，取值 0 ~ 64。',
      read: '0 = 摘要完全相同，越大越不像。界面上和相似度说的是同一件事，只是换个说法。',
    },
    {
      term: '字节级完全相同',
      what: '不只是文字一样，连文件里的空格、格式、保存信息都一模一样。',
      read: '这是最硬的「重复」结论，可以直接删多余的。',
    },
    {
      term: '未完成解析/ 解析失败',
      what: '系统没能从这份文件里提取出文字（扫描件、损坏文件、格式不支持等）。',
      read: '所以没法比对内容相似度，只能用 md5 查「完全一样」的重复。',
      warn: '不等于「没查」——它们已经参与过字节级比对。',
    },
  ];
}

/**
 * 折叠状态下组头附带的前几篇文档名"摘要。
 *
 * 目的：不点开也能判断这组到底是同一份文件传了两遍还是"不同人的材料被误判。
 * 报告里那批OCR 扫描件组（如待入职人员材料）全靠这个判断，所以只对含图片的组启用。
 *
 * 每篇只留能区分的部分。
 * - 去掉开头的纯数字流水号前缀（`1427915627718991872_` 这种），它对区分毫无信息量，
 *   却又很长，留着会把整行挤爆，删掉后反而能露出真正有意义的中文名。
 * - 超长再截断，保证组头只占一行。
 *
 * @param {Array<object>} members
 * @param {number} [limit] 最多几篇 * @param {number} [maxChars] 单篇最多保留几个字
 * @returns {string|null} 没有成员时返回null
 */
function describeMemberNames(members, limit = 3, maxChars = 18) {
  const list = Array.isArray(members) ? members : [];
  if (!list.length) return null;
  const pick = list.slice(0, limit).map((m) => {
    let name = String(m?.doc_name || '(未命名');
    // 只削掉长串数字+ 分隔符的前缀，正常文件名（如 `2026年度报告.docx`）不动。
    name = name.replace(/^\d{8,}[_\-\s]*/, '');
    if (name.length > maxChars) name = `${name.slice(0, maxChars)}…`;
    return name;
  });
  const rest = list.length - pick.length;
  return rest > 0 ? `${pick.join('、')} 等 ${list.length} 篇` : pick.join('、');
}

/**
 * 每组内「同一 md5 子组只嵌一篇」：给定成员列表，返回 Map(doc_id → 代表 doc_id)。
 *
 * 代表 = 该 md5 子组里 doc_id 最小的那篇。没有 md5 的成员自己当代表（各自嵌）。
 * 不是“md5 全组一致”就只嵌一篇——是**同一个 md5 值**只嵌一篇。
 *
 * @param {Array<{doc_id:number, md5?:string|null}>} members
 * @returns {Map<number, number>}
 */
function md5LeaderMap(members) {
  const out = new Map();
  const leaderByMd5 = new Map();
  for (const m of members || []) {
    const id = Number(m?.doc_id) || 0;
    if (!id) continue;
    const md5 = typeof m.md5 === 'string' && m.md5 ? m.md5 : null;
    if (!md5) {
      out.set(id, id);
      continue;
    }
    // 代表固定取该 md5 子组里 doc_id 最小的一篇（稳定，不随成员顺序变）。
    const cur = leaderByMd5.get(md5);
    if (cur === undefined || id < cur) leaderByMd5.set(md5, id);
  }
  for (const m of members || []) {
    const id = Number(m?.doc_id) || 0;
    if (!id) continue;
    const md5 = typeof m.md5 === 'string' && m.md5 ? m.md5 : null;
    out.set(id, md5 ? leaderByMd5.get(md5) : id);
  }
  return out;
}

/**
 * 把一组成员的名字渲染成链接（点击弹出正文）。
 *
 * 同一个 md5 子组里的文档字节完全相同，只嵌一份正文：组内第一个（最小下标）
 * 作为代表带 data-content，其余成员指向同一个 doc_id。没有该文档正文时退回纯文本，
 * 不生成点了没反应的链接。
 *
 * @param {object} m 成员
 * @param {object} ctx { contents: Record<string,{ok:boolean,blocks:Array}>, images: Record<string,Record<string,string>>, hasContent: (id:number)=>boolean }
 * @returns {string}
 */
function memberNameHtml(m, ctx, tag = '', leaderId = null) {
  const name = escapeHtml(m.doc_name || '(未命名');
  const id = Number(m.doc_id) || 0;
  // 指向“正文所在的那篇”：同一 md5 子组里只嵌一篇（leaderId），其余成员链接指向它。
  const target = leaderId !== null && leaderId !== undefined ? Number(leaderId) || id : id;
  const ok = target && ctx && typeof ctx.hasContent === 'function' && ctx.hasContent(target);
  if (!ok) return name + tag;
  return `<a class="doclink" href="#doc-${target}" data-doc="${target}" data-name="${escapeHtml(m.doc_name || '')}">${name}</a>` + tag;
}

/**
 * 组装弹层：点击文档名时，用页面内的隐藏模板把正文塞进弹层显示。
 *
 * 正文用 <template> 放在报告末尾（内容不随首屏渲染）；点击时按 data-doc 找模板克隆。
 * 弹层本身只有一个，页面上的所有链接共用。
 *
 * @param {object} payload
 * @returns {string[]}
 */
function buildDocDialogHtml(payload) {
  const contents = payload?.doc_contents && typeof payload.doc_contents === 'object' ? payload.doc_contents : {};
  const images = payload?.doc_images && typeof payload.doc_images === 'object' ? payload.doc_images : {};
  const ids = Object.keys(contents);
  if (!ids.length) return [];
  const parts = [];
  // 弹层外壳
  parts.push(
    '<div class="dlg" id="docDlg" role="dialog" aria-modal="true" aria-hidden="true">' +
      '<div class="dlgbox">' +
        '<div class="dlghead">' +
          '<span class="dlgtitle" id="docDlgTitle"></span>' +
          '<span class="dlgmeta" id="docDlgMeta"></span>' +
          '<button type="button" class="dlgclose" id="docDlgClose">关闭 ✕</button>' +
        '</div>' +
        '<div class="dlgbody" id="docDlgBody"></div>' +
      '</div>' +
    '</div>',
  );
  // 每篇文档一份隐藏模板：data-doc 标识；内容为已经转义/清洗的 HTML 片段。
  parts.push('<div id="docTemplates" style="display:none">');
  for (const id of ids) {
    const content = contents[id];
    const imgMap = images[id] || {};
    let body = '';
    if (!content || content.ok === false) {
      body = `<div class="dberr">正文读取失败：${escapeHtml(content?.error || '未知错误')}</div>`;
    } else if (!content.blocks || !content.blocks.length) {
      body = '<div class="dberr">这篇文档没有可显示的正文（可能未完成解析）。</div>';
    } else {
      for (const block of content.blocks) {
        if (block.type === 'image') {
          const data = block.url && imgMap[block.url];
          if (data) {
            body += `<div class="dblock"><img class="dbimg" src="${data}" alt="${escapeHtml(block.text || '图片')}"></div>`;
          } else if (block.url) {
            body += `<div class="dblock"><span class="dbimgurl">[图片] ${escapeHtml(block.url)}</span></div>`;
          } else if (block.text) {
            body += `<div class="dblock">${escapeHtml(block.text)}</div>`;
          }
          continue;
        }
        if (block.type === 'table') {
          body += `<div class="dblock dbtable">${block.html || escapeHtml(block.text || '')}</div>`;
          continue;
        }
        body += `<div class="dblock">${escapeHtml(block.text || '')}</div>`;
      }
    }
    parts.push(`<div class="doctpl" data-doc="${id}">${body}</div>`);
  }
  parts.push('</div>');
  // 脚本：点 .doclink → 打开弹层；关闭 / 点遮罩 / ESC。
  parts.push(
    '<script>(function(){' +
      'var dlg=document.getElementById("docDlg");if(!dlg)return;' +
      'var body=document.getElementById("docDlgBody");' +
      'var title=document.getElementById("docDlgTitle");' +
      'var meta=document.getElementById("docDlgMeta");' +
      'var tplWrap=document.getElementById("docTemplates");' +
      'function close(){dlg.classList.remove("open");dlg.setAttribute("aria-hidden","true");}' +
      'function open(id,name){' +
        'var tpl=tplWrap.querySelector(".doctpl[data-doc=\\""+id+"\\"]");' +
        'if(!tpl)return;' +
        'title.textContent=name||("doc_id "+id);' +
        'meta.textContent="doc_id "+id;' +
        'body.innerHTML="";body.appendChild(tpl.cloneNode(true));body.scrollTop=0;' +
        'dlg.classList.add("open");dlg.setAttribute("aria-hidden","false");' +
      '}' +
      'document.addEventListener("click",function(e){' +
        'var a=e.target.closest&&e.target.closest(".doclink");' +
        'if(!a)return;e.preventDefault();' +
        'open(a.getAttribute("data-doc"),a.getAttribute("data-name"));' +
      '});' +
      'document.getElementById("docDlgClose").addEventListener("click",close);' +
      'dlg.addEventListener("click",function(e){if(e.target===dlg)close();});' +
      'document.addEventListener("keydown",function(e){if(e.key==="Escape")close();});' +
      '})();</script>',
  );
  return parts;
}

/**
 * 「内容相近但字节不同」章节（HTML）。
 *
 * 组头默认折叠（与全报告统一），但整节不藏起来——这批里有内容没变。
 * 只是另存一份的真重复，直接丢掉会让用户以为库里没有这批东西。
 *
 * @param {object} payload
 * @returns {string[]}
 */
function excludedByMd5Html(payload, docCtxRef = null) {
  const ex = payload?.excluded_by_md5;
  if (!ex || !ex.group_count) return [];
  const groups = Array.isArray(ex.groups) ? ex.groups : [];
  const parts = [];
  // 说明整段（两段文字+ 两种成因的列表）跟标题包在同一个框里。
  parts.push(sectionHeadHtml(
    SIMILAR_SECTION.near,
    `内容相近但字节不同（${ex.group_count} 组，涉及 ${ex.doc_count} 篇）`,
    {
      extraClass: 'secsep-excluded',
      notes: [
        '<p><b>这些组不算重复，但可能仍有你想清掉的东西。</b>' +
          '它们的正文很像，md5 却不一致——说明至少有一份文件不是另一份的副本。常见两种原因：</p>' +
          '<ol class="causelist">' +
          '<li><b>内容真的改过</b>（改了字、加了段落）→ 确实是不同文档，不该按重复删除。</li>' +
          '<li><b>内容没变，只是保存方式不同</b>（另存过一次、换 Word/WPS 保存、隔天重新上传）' +
          '你打开会发现内容一模一样，这种其实还是重复，只是 md5 抓不到。</li>' +
          '</ol>' +
          '<p>md5 只看字节，分不出这两种，所以本节原样列出供你判断。</p>',
      ],
    },
  ));
  if (!groups.length) {
    parts.push('<p class="note">组数较多，完整名单请见 HTML 版报告。</p>');
    return parts;
  }
  for (const g of groups) {
    const members = g.members || [];
    const head = members[0]?.doc_name || '(未命名';
    parts.push(`<details class="dupgroup" id="near-${g.group_no}">`);
    parts.push(
      '<summary class="duphead">' +
        `<span class="dupno">近似第 ${g.group_no} 组</span>` +
        `<span class="dupmeta">${g.size} 篇</span>` +
        '<span class="gtype gtype-near" title="正文相近，但 md5 不一致，至少有一份不是副本">内容相近但字节不同</span>' +
        `<span class="dupmeta">海明距离 ${escapeHtml(groupHammingText(g))}</span>` +
        `<span class="dupmeta">md5 ${g.md5_stats?.distinct ?? '?'} 种</span>` +
        `<span class="dupnames">${escapeHtml(head)}</span>` +
        '</summary>',
    );
    parts.push('<table class="ovtable">');
    parts.push('<thead><tr><th>#</th><th>文档</th><th>doc_id</th><th>主题名称/topic_id</th><th>大小</th><th>md5 子组（同组=同文件）</th></tr></thead><tbody>');
    const leader = md5LeaderMap(members);
    members.forEach((m, j) => {
      const topic = m.topic_name
        ? `${escapeHtml(m.topic_name)}（${m.topic_id}）`
        : (m.topic_id || '—');
      const size = Number.isFinite(m.file_size) ? formatBytes(m.file_size) : '—';
      const md5Cell = m.md5
        ? `${m.md5_sub ? `子组 ${m.md5_sub}` : '—'}（${escapeHtml(m.md5.slice(0, 8))}）`
        : '无 md5';
      parts.push(
        '<tr>' +
          `<td>${j + 1}</td>` +
          `<td>${memberNameHtml(m, docCtxRef, '', leader.get(Number(m.doc_id)))}</td>` +
          `<td class="mono">${m.doc_id ?? '-'}</td>` +
          `<td class="ovtopic">${topic}</td>` +
          `<td class="mono">${escapeHtml(size)}</td>` +
          `<td class="mono">${md5Cell}</td>` +
          '</tr>',
      );
    });
    parts.push('</tbody></table>');
    if (g.members_omitted) {
      parts.push(`<p class="note">另有 ${g.members_omitted} 篇未列出（本节只列前 20 篇）。</p>`);
    }
    parts.push('</details>');
  }
  parts.push(sectionFootHtml());
  return parts;
}

/**
 * 报告抬头那张统计表的行数据（MD 和 HTML 共用）。
 *
 ** **一切数值都取自 payload.scope，不在这里二次统计*。
 * 之前报告上的"主题数实际是文档数，就是因为每层各算各的。
 *
 * @param {object} payload
 * @returns {Array<[string,string]>} 键值对，顺序即展示顺序
 */
/**
 * 标题右侧的范围徽标。
 *
 * 写主题名而不是「指定范围」：用户打开报告第一眼要能确认「这是我说的那个知识库吗」，
 * 「指定范围」四个字提供不了这个信息，还得去翻运行明细里的数字ID。
 *
 * 三种写法。
 *   · 全库            （全库扫描）
 *   · 1 个主题       （test1011 主题下）
 *   · 2 个以上主题   （test1011 有 3 个主题）
 * 取名失败时退回ID（（主题 10904））——宁可显示数字，也不编一个名字。
 *
 * @param {object} payload
 * @returns {string} 带全角括号的徽标文字；空串表示不显示
 */
function scopeBadgeText(payload) {
  const scope = payload?.scope || {};
  if (scope.mode === 'all_topics') return '（全库扫描）';
  const named = Array.isArray(scope.topic_names) ? scope.topic_names : [];
  const ids = Array.isArray(scope.scanned_topic_ids) ? scope.scanned_topic_ids : [];
  if (!named.length && !ids.length) return '（指定范围）';
  const list = named.length ? named : ids.map((id) => ({ topic_id: id, name: null }));
  // 单主题：优先用名字，没有名字就退回ID。
  if (list.length === 1) {
    const one = list[0];
    return one.name ? `（${one.name} 主题下）` : `（主题 ${one.topic_id}）`;
  }
  const first = list[0].name || `主题 ${list[0].topic_id}`;
  return `（${first} 等 ${list.length} 个主题）`;
}

function scopeStatsRows(payload) {
  const scope = payload?.scope || {};
  const modeText = scope.mode === 'all_topics' ? '全库扫描' : '指定范围';
  const num = (v) => (v === null || v === undefined ? '未知' : String(v));
  const pct = (v) => (v === null || v === undefined ? '未知' : `${(v * 100).toFixed(1)}%`);
  return [
    ['检测范围', modeText],
    ['检测时间', formatScanTime(scope.scanned_at)],
    ['检测覆盖率', pct(scope.coverage_rate)],
    ['判定阈值', `汉明距离 ≤ ${num(scope.threshold)}`],
    ['扫描状态', scanStatusText(payload)],
  ];
}

/**
 * 扫描状态的**人话**版。
 *
 * 旧文案是固定的一句部分完成（存在读取失败、数据截断或文档未参与比对）"。
 * 实测全库扫描的读取失败和截断都是 0，只有三分之一文档缺指纹，
 * 把三个原因并列会让用户以为接口在报错。这里按实际成因生成，只说真发生的那件。
 *
 * @param {object} payload
 * @returns {string}
 */
function scanStatusText(payload) {
  const scope = payload?.scope || {};
  const nc = payload?.not_compared || {};
  const failed = Number(scope.failed_topics) || 0;
  const truncated = Number(scope.truncated_topics) || 0;
  const notCompared = Number(nc.total) || 0;
  // md5 拿到了，就说明这批人参与了字节级比对未参与比对是错的。
  const md5Ok = payload?.md5 && payload.md5.available > 0;
  const reasons = [];
  if (notCompared) {
    const rate = scope.coverage_rate !== null && scope.coverage_rate !== undefined
      ? `，占 ${((1 - scope.coverage_rate) * 100).toFixed(1)}%`
      : '';
    reasons.push(md5Ok
      ? `${notCompared} 篇未完成解析，但已用 md5 参与字节级比对${rate}`
      : `${notCompared} 篇未完成解析、无法参与比对${rate}`);
  }
  if (failed) reasons.push(`${failed} 个主题读取失败`);
  if (truncated) reasons.push(`${truncated} 个主题数据被截断`);

  if (scope.status === 'failed') return '未能完成，无法给出可靠结论';
  if (scope.status === 'empty') return '范围内没有文档';
  if (scope.status === 'no_fingerprint') return '范围内有文档，但都没有完成解析，无法比对';
  if (scope.status === 'complete') return '完整';
  if (reasons.length) return `部分完成 · ${reasons.join(' · ')}`;
  return '部分完成';
}

/**
 * 抬头那张「运行明细」表的行数据（MD 和 HTML 共用，默认折叠）。
 *
 * 这些是排查用的过程数据，平铺在抬头会和业务结论抢位\
 * 全库扫描时20 行里有一半是"实际读取主题数= 计划扫描主题数这种永远相等的对。
 * **正常时恒为 0 的项（读取失败、数据截断、非法指纹）不占行**。
 * 出问题了才出现，这样一张全 0 表本身就代表一切正常。
 *
 * @param {object} payload
 * @returns {Array<[string,string]>}
 */
function scanDetailRows(payload) {
  const scope = payload?.scope || {};
  const num = (v) => (v === null || v === undefined ? '未知' : String(v));
  const rows = [
    ['计划扫描主题数', num(scope.topic_count)],
    ['实际读取主题数', num(scope.scanned_topics)],
    ['服务端报告文档总数', num(scope.total_reported_docs)],
    ['实际获取文档数', num(scope.scanned_docs)],
    ['可参与比对的文档数', num(scope.valid_simhash_docs)],
    ['未完成解析的文档数', num(scope.without_simhash)],
  ];
  if (Number(scope.invalid_simhash)) rows.push(['解析结果异常的文档数', num(scope.invalid_simhash)]);
  if (Number(scope.failed_topics)) rows.push(['读取失败主题数', num(scope.failed_topics)]);
  if (Number(scope.truncated_topics)) rows.push(['数据截断主题数', num(scope.truncated_topics)]);
  const md5 = payload?.md5;
  if (md5 && (md5.scanned || md5.available)) {
    rows.push(['md5 已读取文档数', num(md5.available)]);
    rows.push(['md5 完全一致的组数（含已在主分组内的）', num(md5.total_groups)]);
    if (Number(md5.failed_topics)) rows.push(['md5 读取失败主题数', num(md5.failed_topics)]);
  }
  return rows;
}

/**
 * 抬头「结果概览」的行数据（MD 和 HTML 共用）。
 *
 * **按你该做什么组织，不按算法结构组织**
 * 之前的表格有 14 行，其中 6 行恒为0 或属于内部结构（两两/链式），
 * 用户看不出哪几行跟自己有关。现在只留三组数，对应三个动作：
 *
 *   重复文档   直接删多余的
 *   内容相近   需要你打开看一眼（里面可能混着另存过的真重复）
 *   解析失败   只能查完全一样，知道有这回事
 *
 * 其余明细（主题数、覆盖率、阈值、两跳/链式）都在 scanDetailRows 里，
 * 折叠在「运行明细」中，想看的人点开。
 *
 * @param {object} payload
 * @returns {Array<[string,string,string?]>} [标签, 数 备注]
 */
function scanSummaryRows(payload) {
  const md5 = payload?.md5 || null;
  const num = (v) => (v === null || v === undefined ? '未知' : String(v));
  const rows = [
    ['重复文档', `${num(payload?.total_groups)} 组 · ${num(payload?.total_docs)} 篇`, 'md5 完全相同，删除多余的即可'],
  ];
  // 内容相近的那批：不算重复，但里面可能有内容没变、只是另存过"的真重复。
  // 所以要单独一行提示用户去看，不能吞掉。
  const ex = payload?.excluded_by_md5;
  if (ex && ex.group_count > 0) {
    rows.push([
      '内容相近',
      `${num(ex.group_count)} 组 · ${num(ex.doc_count)} 篇`,
      '不算重复，但可能混着另存过的真重复，建议看一眼',
    ]);
  }
  // md5 有数据时才报— 没查"是两件事。
  if (md5 && md5.available > 0 && md5.only_groups > 0) {
    rows.push([
      '解析失败',
      `${num(md5.only_groups)} 组 · ${num(md5.only_docs)} 篇`,
      '没能提取出内容，所以只能查出完全一样的重复',
    ]);
  }
  return rows;
}

/** ISO 时间 本地可读时间。拿不到就写"未知"，不编。 */
function formatScanTime(value) {
  if (!value) return '未知';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '未知';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * 「精确重复」章节（HTML）。
 *
 * 默认展开：这批组通常不多（只含simhash 看不到的那部分）。
 * 而且是字节级完全相同的硬结论，值得直接呈现。
 *
 * @param {object} payload
 * @returns {string[]}
 */
function md5OnlyHtml(payload, docCtx = null) {
  const groups = Array.isArray(payload?.md5_only_groups) ? payload.md5_only_groups : [];
  if (!groups.length) return [];
  const parts = [];
  parts.push(sectionHeadHtml(
    SIMILAR_SECTION.md5,
    `精确重复（${groups.length} 组，md5 完全相同）`,
    {
      notes: [
        '<p>这一节和上面的分组b>结论强度相同</b>——都是md5 完全一致，' +
          '都标「已确证重复」——区别只在b>怎么找到的</b>：上面那些文档已完成解析。' +
          '能算出内容摘要，先被内容比对找到；这一节的文档<b>没有完成解析</b>' +
          '（平台未生成内容摘要），内容比对根本看不到它们——md5 不依赖解析，所以能找到</p>',
      ],
    },
  ));
  groups.forEach((g, i) => {
    const head = g.members?.[0]?.doc_name || '(未命名';
    const isEmpty = g.md5 === EMPTY_FILE_MD5;
    // 与「文档重复」「图片/扫描件」两区一致：默认折叠。
    // 这一区实测1600 组，若全部展开，打开报告就要一次渲染1600 张表。
    // 首屏会明显卡；组头已带篇数、标签、md5 和首个文件名，折叠状态照样能扫。
    // id 与文档区同规则，外部链接 #md5-N 可直达并自动展开（见页尾脚本）。
    parts.push(`<details class="dupgroup" id="md5-${i + 1}">`);
    parts.push(
      '<summary class="duphead">' +
        `<span class="dupno">精确第 ${i + 1} 组</span>` +
        `<span class="dupmeta">${g.size} 篇</span>` +
        (isEmpty
          ? '<span class="gtype gtype-empty">文件为空</span>'
          : '<span class="gtype gtype-confirmed" title="组内文档的 md5 完全一致，字节级完全相同">已确证重复</span>') +
        `<span class="dupmeta mono">${escapeHtml(g.md5)}</span>` +
        `<span class="dupnames">${escapeHtml(head)}</span>` +
        '</summary>',
    );
    if (isEmpty) {
      parts.push(
        '<p class="note"><b>⚠️ 这一组的文件内容是空的</b>（md5 为空文件的固定值），不是同一份文档的副本。' +
          '常见原因是导入时只写入了记录、没写入文件b>不应按重复处理</b>，建议重新上传</p>',
      );
    }
    parts.push('<table class="ovtable">');
    parts.push('<thead><tr><th>#</th><th>文档</th><th>doc_id</th><th>主题名称/topic_id</th></tr></thead><tbody>');
    // 这一组 md5 完全一致，只嵌一篇正文：整组指向同一个代表（doc_id 最小的一篇）。
    const leaderId = (() => {
      const ids = (g.members || []).map((x) => Number(x?.doc_id) || 0).filter(Boolean);
      return ids.length ? Math.min(...ids) : 0;
    })();
    (g.members || []).forEach((m, j) => {
      const topic = m.topic_name
        ? `${escapeHtml(m.topic_name)}（${m.topic_id}）`
        : (m.topic_id || '—');
      parts.push(
        '<tr>' +
          `<td class="mono">${j + 1}</td>` +
          `<td>${memberNameHtml(m, docCtx, '', leaderId)}</td>` +
          `<td class="mono">${m.doc_id}</td>` +
          `<td class="ovtopic">${topic}</td>` +
          '</tr>',
      );
    });
    parts.push('</tbody></table></details>');
  });
  parts.push(
    '<p class="note">md5 相同只能证明<b>文件本身一模一样</b>，不能证明它和库里别的文档不重复。' +
      '内容相近但改过几个字的版本md5 不同，要靠上面的相似度分组去找</p>',
  );
  parts.push(sectionFootHtml());
  return parts;
}

/**
 * 「未完成解析的文档」区块的 HTML 行。
 *
 * 默认折叠：全库扫描时这一区可能有上万条，展开会把报告撑爆。
 * 措辞与结论口径一致——没有内容摘要不等于没查，md5 已经覆盖了字节级比对。
 *
 * @param {object} payload
 * @returns {string[]}
 */
function notComparedHtml(payload, docCtx = null) {
  const nc = payload?.not_compared;
  if (!nc || !nc.total) return [];
  const reasons = nc.by_reason || {};
  const md5Ok = payload?.md5 && payload.md5.available > 0;
  const parts = [];
  // 说明跟着标题进同一折叠区，统计表和样例列表也包含在外层里面。
  const note = md5Ok
    ? '<p>这些文档<b>没有完成解析</b>（平台没有为它们生成可用于比对的内容摘要），' +
      '所以<b>无法比对内容相似度</b>。' +
      '但它们<b>已用 md5 参与字节级比对</b>——结果见上方「精确重复」一节，那里列出的组就是靠 md5 找出来的。' +
      '也就是说：这批文档<b>能查出「完全一样」的重复，查不出「改过几个字」的相近</b>。' +
      '若要让它们也支持相近比对，需要让服务端重新解析、补上内容摘要。</p>'
    : '<p>这些文档没有完成解析，且本次未能取得 md5，因此<b>未能参与比对</b>。' +
      '它们之间或与其它文档是否重复无法判断。</p>';
  parts.push(sectionHeadHtml(
    SIMILAR_SECTION.notCompared,
    `未完成解析的文档（${nc.total} 篇）`,
    { notes: [note] },
  ));
  parts.push('<table class="stattable"><tbody>');
  parts.push(`<tr><th>未生成内容摘要</th><td>${reasons.missing ?? 0}</td></tr>`);
  parts.push(`<tr><th>内容摘要格式异常</th><td>${reasons.invalid ?? 0}</td></tr>`);
  if (reasons.unknown) parts.push(`<tr><th>其他/未知</th><td>${reasons.unknown}</td></tr>`);
  parts.push('</tbody></table>');
  if (Array.isArray(nc.samples) && nc.samples.length) {
    parts.push(`<details class="dupgroup"><summary class="duphead">查看样例（前 ${nc.samples.length} 篇）</summary>`);
    parts.push('<table class="ovtable"><thead><tr><th>文档</th><th>doc_id</th><th>主题名称/topic_id</th><th>原因</th></tr></thead><tbody>');
    for (const s of nc.samples) {
      const reason = s.reason === 'invalid' ? '内容摘要格式异常' : '未生成内容摘要';
      const nameHtml = docCtx && docCtx.hasContent(Number(s.doc_id))
        ? `<a class="doclink" href="#doc-${Number(s.doc_id) || 0}" data-doc="${Number(s.doc_id) || 0}" data-name="${escapeHtml(s.doc_name || '')}">${escapeHtml(s.doc_name || '(未命名')}</a>`
        : escapeHtml(s.doc_name || '(未命名');
      parts.push(
        '<tr>' +
          `<td>${nameHtml}</td>` +
          `<td class="mono">${s.doc_id ?? '-'}</td>` +
          `<td class="ovtopic">${s.topic_id || '—'}</td>` +
          `<td>${reason}</td>` +
          '</tr>',
      );
    }
    parts.push('</tbody></table></details>');
  }
  parts.push(sectionFootHtml());
  return parts;
}

/** 分组名单的HTML 版。样式沿用已有报告，保持观感一致。 */
function buildGroupListHtml(payload) {
  // 这里既可能收到完整payload，也可能收到已精简的（members 被换成 sample_members）。
  // 精简过的调用方再渲染一次时，直接.map 会抛 TypeError 并把整份报告写成 1 字节。
  // 统一走这个取成员的函数：有完整成员用完整的，没有就用样例。
  const membersOf = (group) => (
    Array.isArray(group?.members) ? group.members
      : Array.isArray(group?.sample_members) ? group.sample_members
        : []
  );
  const groups = Array.isArray(payload?.groups) ? payload.groups : [];
  const scope = payload?.scope || {};
  const warnings = Array.isArray(payload?.warnings) ? payload.warnings : [];
  // 文档正文弹层上下文：哪些文档有正文可看（payload.doc_contents 由 runSimilarScan 抓）。
  const docContentsMap = payload?.doc_contents && typeof payload.doc_contents === 'object' ? payload.doc_contents : {};
  const docCtx = {
    contents: docContentsMap,
    images: payload?.doc_images && typeof payload.doc_images === 'object' ? payload.doc_images : {},
    hasContent: (id) => Object.prototype.hasOwnProperty.call(docContentsMap, String(id)),
  };
  const parts = [];
  parts.push('<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">');
  parts.push('<meta name="viewport" content="width=device-width,initial-scale=1">');
  parts.push('<title>重复文档检查报告</title>');
  parts.push(`<style>${SIMILAR_REPORT_CSS}</style></head><body><div class="wrap">`);
  const badge = scopeBadgeText(payload);
  parts.push(`<h1>重复文档检查报告${badge ? `<span class="scopebadge">${escapeHtml(badge)}</span>` : ''}</h1>`);
  // 抬头只放业务结论：找到几组、涉及几篇、三档可信度各多少。
  // 过程数据（主题数/文档数、内容摘要数、失败数）折进「运行明细」。
  parts.push(
    `<div class="meta">共 <b>${payload.total_groups ?? 0}</b> 组重复文档，` +
      `涉及 <b>${payload.total_docs ?? 0}</b> 篇` +
      (payload.image_group_count
        ? `（<b>${payload.document_group_count}</b> 组文档、<b>${payload.image_group_count}</b> 组含图片/扫描件）`
        : '') +
      '</div>',
  );
  // 抬头分两栏：左边是汇总数字，右边是「本次扫描有以下情况」。
  //
  // 为什么不再让警告独占一行放在目录下面：汇总表是窄的，右半边一直空着。
  // 而警告被挤到目录之后——想看警告得往下滚一整屏。放到右栏既填了空白。
  // 又让"这次扫描有没有异常和查出多少"在同一屏里一起看到。
  // 窄屏（微信里打开）自动堆成一栏，不影响阅读。
  parts.push('<div class="headcols">');
  parts.push('<div class="headmain">');
  parts.push('<table class="stattable"><tbody>');
  for (const [label, value, note] of scanSummaryRows(payload)) {
    parts.push(
      `<tr><th>${escapeHtml(label)}</th><td>${escapeHtml(value)}` +
        (note ? `<span class="rownote">${escapeHtml(note)}</span>` : '') +
        '</td></tr>',
    );
  }
  parts.push('</tbody></table>');
  parts.push('<table class="stattable"><tbody>');
  for (const [label, value] of scopeStatsRows(payload)) {
    parts.push(`<tr><th>${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`);
  }
  parts.push('</tbody></table>');
  parts.push('</div>');
  if (warnings.length) {
    parts.push('<div class="headside">');
    parts.push('<div class="warn"><b>本次扫描有以下情况：</b><ul>');
    // 警告文案是Markdown 风格的（`**加粗**`），escapeHtmlWithBold 负责转义+转粗体，
    // 页面上不会出现字面的「**未参与比对**」。
    for (const w of warnings) {
      parts.push(`<li>${escapeHtmlWithBold(w)}</li>`);
    }
    parts.push('</ul></div>');
    parts.push('</div>');
  }
  parts.push('</div>');
  parts.push('<details class="dupgroup"><summary class="duphead">运行明细</summary>');
  parts.push('<table class="stattable"><tbody>');
  for (const [label, value] of scanDetailRows(payload)) {
    parts.push(`<tr><th>${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`);
  }
  parts.push('</tbody></table></details>');
  // 术语说明：md5 / 相似度/ 海明距离 都是外部词，不解释就只能靠猜。
  // 而且「相似度 95%」很容易被误读成「正文95% 相同」。默认折叠，不打扰。
  // 标题用「名词解释」：公文里最常见，不像这些词是什么意思那样口语。
  // 也不用写「（点击展开）」——前面的 已经表示可展开，写了是废话。
  parts.push('<details class="dupgroup glossary"><summary class="duphead">名词解释</summary>');
  parts.push('<table class="glosstable"><tbody>');
  for (const item of glossaryItems()) {
    parts.push(
      '<tr>' +
        `<th>${escapeHtml(item.term)}</th>` +
        '<td>' +
          `<span class="glosline"><b>是什么：</b>${escapeHtml(item.what)}</span>` +
          `<span class="glosline"><b>怎么读：</b>${escapeHtml(item.read)}</span>` +
          (item.warn ? `<span class="glosline gloswarn"><b>别误解成：</b>${escapeHtml(item.warn)}</span>` : '') +
        '</td>' +
        '</tr>',
    );
  }
  parts.push('</tbody></table></details>');
  // 目录紧跟抬头，滚下去之前就能一眼看到有哪几个区、点一下直达。
  // （扫描情况已经移到抬头的右栏，不再排在这里。）
  parts.push(...buildTocHtml(payload));
  // 「检测结论」只在**真的什么都没有**时出现。
  //
  // 以前判据是`!groups.length`（没有任何确认重复组），于是像主题10904 这种
  // "0 组确认重复、但有2 组内容相近的报告也会挂一个「检测结论」。
  // 可是下面紧接着就有内容，标题起不到结论的作用，反而让人以为那是总结。
  // 现在要看的是"四个区是不是都空"，只要有一个区有东西就不算空。
  if (hasAnySection(payload, groups)) {
    // 两个分区各自折叠：区标题和说明在 secfold 的 summary 里，整组列表嵌套在其后。
    // 默认收起，点击区标题展开该区；每组内部仍可独立展开，默认收起。
    // 只有分区的 group.section 和 group_no 各自独立，锚点也按分区分开。
    const orderedGroups = groups.map((group) => ({
      group,
      section: group.image_count ? 'image' : 'doc',
    }));
    let currentSection = null;
    for (let gi = 0; gi < orderedGroups.length; gi += 1) {
      const { group, section } = orderedGroups[gi];
      // 分区标题：文档组在前、图片组在后。
      // 实测最大的几个组（814/369/161 篇）全是不同人的证件扫描件，
      // 若不分区，报告一打开就是它们，会让用户以为工具判错了。
      if (section !== currentSection) {
        if (currentSection !== null) parts.push('</div></details></section>');
        currentSection = section;
        const isImage = section === 'image';
        parts.push('<section class="secwrap">');
        parts.push(
          `<details class="secfold" id="${isImage ? SIMILAR_SECTION.image : SIMILAR_SECTION.doc}"` +
            `${isImage ? ' data-sec="image"' : ' data-sec="doc"'}>`,
        );
        const title = isImage
          ? `图片/扫描件（${payload.image_group_count ?? 0} 组）`
          : `文档重复（${payload.document_group_count ?? 0} 组）`;
        let head = '';
        head += `<h2 class="secsep${isImage ? ' secsep-img' : ''}"` +
          ` id="${isImage ? SIMILAR_SECTION.image : SIMILAR_SECTION.doc}">` +
          escapeHtml(title) +
          `<a class="backtoc" href="#${SIMILAR_TOC_ID}">↑ 目录</a></h2>`;
        parts.push('<summary class="sechead">' + head + '</summary>');
        parts.push('<div class="secbody">');
        if (isImage) {
          parts.push('<div class="secnote"><p>这一区的文档靠 OCR 取文本，表单类扫描件（学籍验证、保密承诺函、证件）' +
            '的模板字段高度雷同，容易被判为相似。<b>请核对正文内容后再认定重复。</b></p></div>');
        }
      }
      const crossTopics = new Set(membersOf(group).map((m) => m.topic_id).filter(Boolean));
      // 每组默认收起details> 不带 open 属性即折叠，点组头展开成员表。
      parts.push(`<details class="dupgroup" id="${groupAnchor(group.group_no, group.section)}">`);
      parts.push(
        '<summary class="duphead">' +
          `<span class="dupno">第 ${group.group_no} 组</span>` +
          `<span class="dupmeta">${groupSizeText(group)}</span>` +
          // 分组类型放在最前：链式组和两两相似组的可信度差很多。
          // 用户不点开也该立刻看出这一组是不是真的互为重复。
          `<span class="gtype ${group.group_type === 'chain' ? 'gtype-chain' : 'gtype-pair'}" ` +
            `title="${group.group_type === 'chain' ? '部分成员只通过其他文档间接相连，并非组内两两相似' : '组内任意两篇都满足相似阈值'}">` +
            `${groupTypeText(group)}</span>` +
          (group.dup_confidence_label
            ? `<span class="gtype gtype-${escapeHtml(group.dup_confidence)}" ` +
              // title 属性里不能有标签，所以这里只去标记、不动<b>
              `title="${escapeHtml(String(group.dup_confidence_reason || '').replace(/\*\*/g, ''))}">` +
              `${escapeHtml(group.dup_confidence_label)}</span>`
            : '') +
          `<span class="dupmeta">直接相似关系 ${escapeHtml(groupPairText(group))}</span>` +
          `<span class="dupmeta" title="只统计满足阈值的直接相似关系，不含链式间接关联">` +
            `海明距离 ${escapeHtml(groupHammingText(group))}</span>` +
          (groupPercentText(group)
            ? `<span class="dupmeta" title="由文档内容计算得出，不是正文逐字对比的比例">相似度 ${escapeHtml(groupPercentText(group))}</span>`
            : '') +
          (group.contains_query ? '<span class="qtag">含指定文档</span>' : '') +
          (group.image_count ? `<span class="reltag rel-neither">含图片 ${group.image_count} 篇</span>` : '') +
          (crossTopics.size > 1 ? '<span class="cross">跨主题</span>' : '') +
          // 普通文档组也给文件名摘要：折叠状态下光看"N 119 
          // 根本判断不出这组是招标文件还是评分表。图片组本来就有这个。
          // 文档组反而更需要——它们才是用户真正关心的。
          `<span class="dupnames">${escapeHtml(describeMemberNames(membersOf(group)) || '')}</span>` +
          '</summary>',
      );
      const showMd5Col = group.md5_stats && group.md5_stats.known > 0;
      parts.push('<table class="ovtable">');
      parts.push(
        showMd5Col
          ? '<thead><tr><th>#</th><th>文档</th><th>doc_id</th><th>主题名称/topic_id</th><th>md5 子组（同组=同文件）</th></tr></thead><tbody>'
          : '<thead><tr><th>#</th><th>文档</th><th>doc_id</th><th>主题名称/topic_id</th></tr></thead><tbody>',
      );
      const colSpan = showMd5Col ? 5 : 4;
      // 置信度依据放在展开后的第一行，配合组头的标签，点开就知道为什么这么判。
      // 必须写在 <tbody> 里：夹在 <table> <thead> 之间会被浏览器挪走。
      if (group.dup_confidence_label) {
        parts.push(
          `<tr><td colspan="${colSpan}" class="confnote"><b>${escapeHtml(group.dup_confidence_label)}</b>：` +
            `${escapeHtmlWithBold(group.dup_confidence_reason || '')}</td></tr>`,
        );
      }
      // md5 子组分布：组内md5 不一致时，这是判断到底哪几篇真的一样的唯一依据。
      const md5Line = groupMd5Text(group);
      if (md5Line) {
        parts.push(
          `<tr><td colspan="${colSpan}" class="confnote">${escapeHtml(md5Line.replace(/\*\*/g, ''))}</td></tr>`,
        );
      }
      const leader = md5LeaderMap(membersOf(group));
      membersOf(group).forEach((m, i) => {
        const topic = m.topic_name
          ? `${escapeHtml(m.topic_name)}（${m.topic_id}）`
          : m.topic_id
            ? String(m.topic_id)
            : '—';
        const tag = m.is_query ? '<span class="qtag">指定文档</span>' : '';
        const md5Cell = showMd5Col
          ? `<td class="mono">${
            m.md5 ? `${m.md5_sub ? `子组 ${m.md5_sub}` : '—'}（${escapeHtml(m.md5.slice(0, 8))}）` : '无 md5'
          }</td>`
          : '';
        parts.push(
          '<tr>' +
            `<td>${i + 1}</td>` +
            `<td>${memberNameHtml(m, docCtx, tag, leader.get(Number(m.doc_id)))}</td>` +
            `<td class="mono">${m.doc_id ?? '-'}</td>` +
            `<td class="ovtopic">${topic}</td>` +
            md5Cell +
            '</tr>',
        );
      });
      parts.push('</tbody></table>');
      parts.push('</details>');
    }
    if (currentSection !== null) parts.push('</div></details></section>');
  } else {
    // 四个区全空：这时候才给「检测结论」。放一个框里，和其他区同一套样式。
    parts.push(sectionHeadHtml(
      'sec-verdict',
      '检测结论',
      { notes: (Array.isArray(payload?.notes) ? payload.notes : []).map(
        // notes Markdown 风格文案，可能带 `**加粗**`。
        // escapeHtml 会把星号原样打到页面上（实测漏出过）。
        (n) => `<p>${escapeHtmlWithBold(n)}</p>`,
      ) },
    ));
    parts.push(sectionFootHtml());
  }
  // 这三*不能放在 else 分支*：没有确认重复"的组时（groups 为空。
  // 它们照样可能有内容。实测踩过坑——某个主题0 组确认重复 组内容相近，
  // 目录里明明列着「内容相近2 组」，点进去却是空白，因为这一节压根没渲染。
  parts.push(...excludedByMd5Html(payload, docCtx));
  parts.push(...md5OnlyHtml(payload, docCtx));
  parts.push(...notComparedHtml(payload, docCtx));
  // 文档正文弹层（含每篇文档的隐藏模板 + 弹层脚本）。放在最后，不占首屏。
  parts.push(...buildDocDialogHtml(payload));
  parts.push(
    '<footer>分组依据：逐篇计算文档内容的摘要值，两两比较后把足够接近的文档归为一组，<b>与主题无关</b>。' +
      '不同主题下的两篇文档只要内容够接近就归入同一组。' +
      '<b>分组类型</b>：「两两相似组」= 组内任意两篇都满足阈值；「链式关联组」= 部分成员只通过其他文档' +
      '间接相连（A 像 B、B 像 C，但 A 与 C 可能并不相似）。相似关系<b>不可传递</b>。' +
      '链式组不能当成「全部互为重复」。' +
      '<b>海明距离</b> = 两篇文档的内容摘要之间不同的位数（0–64，越小越像），组头给的是' +
      '<b>直接相似关系</b>的距离范围，只统计满足阈值的文档对，<b>不是组内任意两篇的距离</b>。' +
      '「相似度」= (1 − 距离 ÷ 64) × 100，由文档内容计算得出，<b>不是正文逐字对比的比例</b>。' +
      '判定阈值是距离 ≤ 3（相似度 ≥ 95.3%），比这更远就不算相似候选。' +
      '距离 0 只说明内容摘要相同，不代表正文逐字相同；达到阈值只说明是高度相似的候选，未经人工确认。' +
      '未达到阈值也不能证明两篇文档没有局部内容重复。</footer>',
  );
  parts.push('</div>');
  // 组默认收起，但从外部链接#dup-N 打开时要能直接看到那一组，
  // 所以补一段锚点展开脚本（与逐篇明细报告里的逻辑一致）。
  // 组默认收起，但从外部链接#dup-N 打开时要能直接看到那一组，
  // 所以补一段锚点展开脚本（与逐篇明细报告里的逻辑一致）。
  // 只展开 hash 指向的那个元素（若它是 <details>）或它最近的 <details> 祖先；
  // 不碰其它组——否则用户点过目录后一屏组会被展开，折叠状态就没了。
  parts.push(
    '<script>(function(){' +
      'function openTarget(){' +
      'var id=location.hash.slice(1);if(!id)return;' +
      // 只认十进制 id / 组锚点，避免 #report-toc 之类把整页组都打开
      'if(!/^(sec-(doc|image|near|md5|notcompared|verdict)|dup-(img-)?\\d+|md5-\\d+|near-\\d+|hit-\\d+|doc-\\d+)$/.test(id))return;' +
      'var el=document.getElementById(id);' +
      'while(el){if(el.tagName==="DETAILS"){el.open=true;return;}el=el.parentElement;}' +
      '}' +
      'window.addEventListener("hashchange",openTarget);' +
      'document.addEventListener("DOMContentLoaded",openTarget);' +
      '})();</script>',
  );
  parts.push('</body></html>');
  return parts.join('\n');
}

/**
 * 把分组名单报告落盘。
 *
 * **文件名必须能区分扫描任务**：早先只有全库和指定主题两种名字。
 * 于是查主题10904 和查主题 10024 会写同一个 * `重复文档检查报告指定主题.html`，后跑的把先跑的覆盖\
 * 用户手上那张 present 出去的卡片，指向的可能已经是另一份报告。
 *
 * 现在的命名带上与本次范围一一对应的标识：
 *   · 全库：`...-全库.html
 *   · 指定主题：`...-主题-10904-10024.html`（按 ID 升序，最多列 4 个）
 *   · 只按文档查：`...-文档-125676.html
 * 同一范围反复扫描仍然覆盖同名文件（只留最新一份，不堆垃圾），
 * 但不同范围绝不会互相覆盖。
 *
 * @param {object} payload
 * @param {string} content
 * @param {'html'|'md'} ext
 * @returns {{path:string, fileName:string}|null}
 */
function writeGroupReportFile(payload, content, ext = 'html') {
  try {
    const dir = path.join(os.tmpdir(), 'dsh-docchain-similar');
    fs.mkdirSync(dir, { recursive: true });
    const scope = payload?.scope || {};
    let scopeName = '全库';
    if (scope.mode !== 'all_topics') {
      const tids = Array.isArray(scope.scanned_topic_ids) ? scope.scanned_topic_ids : [];
      if (tids.length) {
        const shown = tids.slice(0, 4).join('-');
    scopeName = tids.length > 4 ? `主题-${shown}等${tids.length}个` : `主题-${shown}`;
      } else {
        const dids = Array.isArray(scope.doc_filter) ? scope.doc_filter : [];
        scopeName = dids.length ? `文档-${dids.slice(0, 4).join('-')}` : '指定范围';
      }
    }
    const fileName = `重复文档检查报告${scopeName}.${ext}`;
    const full = path.join(dir, fileName);
    fs.writeFileSync(full, content, 'utf8');
    return { path: full, fileName };
  } catch {
    return null;
  }
}


/**
 * 渲染报告开头的「重复文档分组」总览。
 *
 * 为什么是"分组"而不是清单"。
 *   报告要回答的是这个库里哪几篇是同一份东西，不是
 *   「这篇文档和另外 9 篇各差在哪」。逐对列出会把互不相干的两坨
 *   （比如 {1,100,139} 和 {30,400,401}）摊平成 11 行，
 *   读者根本看不出"这里是两组。
 *
 * 结构：一个组一块，块内是该组的成员表。
 *   组头一行说清 N 篇 · M 组 · 相似度区间。
 *   成员表给出每篇的 doc_id / 主题 / 与本文档的相似度 / 海明距离。
 *   文档名可点，直达底部该篇的逐段说明（如果有生成）。
 *
 * @param {Array<object>} hits
 * @param {Array<object>} details 与 hits 同序
 * @param {object} [queried] 查询文档
 * @returns {string}
 */
function renderOverviewSection(hits, details = [], queried = null, docCtx = null) {
  const out = [];
  const groups = buildDuplicateGroups(hits, details, queried);
  const memberTotal = groups.reduce((sum, g) => sum + g.members.length, 0);

  out.push('<h2 id="overview">重复文档分组</h2>');
  // 一句话结论：比 10 行表格更快被读懂。
  if (groups.length === 1) {
    out.push(`<div class="verdict">共发现 <b>1</b> 组重复文档，合计 <b>${memberTotal}</b> 篇。</div>`);
  } else {
    out.push(
      `<div class="verdict">共发现 <b>${groups.length}</b> 组重复文档，合计 <b>${memberTotal}</b> 篇。` +
      `组号之间没有关系——不同组的文档互不相似。</div>`,
    );
  }
  out.push(renderHammingNote(hits));

  for (const group of groups) {
    const topicSet = new Set(group.members.map((m) => m.topic_id).filter(Boolean));
    const crossNote = topicSet.size > 1 ? '<span class="cross">跨主题</span>' : '';
    // 同样默认收起details> 不带 open 属性即折叠，点组头展开成员表。
    out.push(`<details class="dupgroup" id="${groupAnchor(group.no)}">`);
    out.push(
      '<summary class="duphead">' +
        `<span class="dupno">第 ${group.no} 组</span>` +
        `<span class="dupmeta">${group.members.length} 篇</span>` +
        `<span class="dupmeta">相似度${groupSimRange(group)}</span>` +
        crossNote +
        '</summary>',
    );
    out.push('<table class="ovtable">');
    out.push(
      '<thead><tr><th>#</th><th>文档</th><th>doc_id</th><th>主题名称/topic_id</th>' +
        '<th>相似度</th><th>海明距离</th></tr></thead><tbody>',
    );
    group.members.forEach((m, i) => {
      const simText = m.similarity === null || m.similarity === undefined ? '—' : `${m.similarity}%`;
      // 海明距离原样展示 / 1 / 2 / 3），不做美化。
      // 它是 64 位指纹里不同的位数，是个计数，不是百分比。
      const hamText = m.hamming_distance === null || m.hamming_distance === undefined
        ? '—'
        : String(m.hamming_distance);
      const topicText = m.topic_name
        ? `${escapeHtml(m.topic_name)}（${m.topic_id}）`
        : m.topic_id
          ? String(m.topic_id)
          : '—';
      // 只有真的生成了逐段说明的对手才有可跳转的章节；
      // 没有章节却给个死链，比不给链接更糟。
      const anchor = hitAnchor(m);
      const hasSection = !m.is_query && details.some((d, idx) => hits[idx]?.doc_id === m.doc_id && d);
      const hasContent = docCtx && docCtx.hasContent(Number(m.doc_id));
      // 有正文就把文档名做成弹层链接（还能看原文）；有逐段章节的仍保留下方锚点跳转。
      const docTarget = hasContent ? Number(m.doc_id) : null;
      const nameText = escapeHtml(m.doc_name || '(未命名');
      const nameHtml = hasContent
        ? `<a class="doclink" href="#doc-${docTarget}" data-doc="${docTarget}" data-name="${escapeHtml(m.doc_name || '')}">${nameText}</a>`
          + (hasSection ? ` <a class="doclink-anchor" href="#${anchor}" title="跳到逐篇差异明细">↧</a>` : '')
        : hasSection
          ? `<a href="#${anchor}">${nameText}</a>`
          : nameText;
      const queryTag = m.is_query ? '<span class="qtag">查询文档</span>' : '';
      const reverseTag = m.mark === 'reverse_only'
        ? '<span class="crosstip-inline" title="正向查询未返回，靠反向补全发现">反查</span>'
        : '';
      const crossTag = m.cross_topic && !m.is_query ? '<span class="cross">跨主题</span>' : '';
      out.push(
        '<tr>' +
          `<td>${i + 1}</td>` +
          `<td>${nameHtml}${queryTag}${reverseTag}${crossTag}</td>` +
          `<td class="mono">${m.doc_id ?? '-'}</td>` +
          `<td class="ovtopic">${topicText}</td>` +
          `<td class="mono">${simText}</td>` +
          `<td class="mono">${hamText}</td>` +
          '</tr>',
      );
    });
    out.push('</tbody></table>');
    out.push('</details>');
  }
  return out.join('\n');
}

/**
 * 「海明距离」解释块。
 *
 * 为什么需要：报告里两个数字都只相似"，含义完全不\
 *   · 相似度%：服务端把海明距离折算成的百分比，只反映指纹层面。
 *   · 重合率%：本工具逐段比对算出的字面重合，反映正文层面。
 * 用户看到"相似度100%、海明距离0"却仍有多段缺失时会觉得自相矛盾，
 * 不解释清楚就会误以为报告出错。
 *
 * 文案里带上本次实测的最大距离，让它是一段针对这份报告"的说明，
 * 而不是一段可以无脑跳过的模板话。
 *
 * @param {Array<object>} hits
 * @returns {string}
 */
function renderHammingNote(hits = []) {
  const dists = hits
    .map((h) => h.hamming_distance)
    .filter((d) => d !== null && d !== undefined && Number.isFinite(Number(d)))
    .map(Number);
  if (!dists.length) return '';
  const maxDist = Math.max(...dists);
  const allZero = maxDist === 0;

  const rows = [];
  rows.push(
    '<div class="hamnote">',
    '<div class="hamtitle">「海明距离」是什么</div>',
    '<p>服务端先给每篇文档算一个<b>64 位 simhash 指纹</b>（正文经分词、取特征、加权后压成的一个0/1）。' +
      '<b>海明距离</b> = 两篇文档指纹里<b>不同的位数</b>，取值 0–64，越小越像。' +
    '表里的「相似度」就是由它折算出来的（公式：<code>(64 − 距离) ÷ 64 × 100%</code>）。</p>',
    '<table class="hamtable"><thead><tr><th>海明距离</th><th>相似度</th><th>含义</th></tr></thead><tbody>',
    '<tr><td>0</td><td>100%</td><td>两篇指纹完全相同</td></tr>',
    '<tr><td>1</td><td>98.44%</td><td>64 位里已差 1 位</td></tr>',
    '<tr><td>2</td><td>96.88%</td><td>差 2 位</td></tr>',
    '<tr><td>3</td><td>95.31%</td><td>差 3 位</td></tr>',
    '<tr><td>4</td><td>93.75%</td><td>差 4 位</td></tr>',
    '</tbody></table>',
  );

  // 针对本次数据的结论，避免用户把指纹数值当成正文结论。
  if (allZero) {
    rows.push(
      '<p class="hamwarn"><b>本次所有文档的海明距离都是 0</b>，但这不代表正文完全相同。' +
    '请以上面的「重合处」「差异类型」和章节里的逐段结果为准。</p>',
    );
  } else {
    rows.push(
      `<p class="hamwarn">本次最大距离为 <b>${maxDist}</b>。` +
    '注意：<b>海明距离 0（相似度 100%）只说明指纹相同，不代表正文逐字相同</b>。' +
        '实测有文档相差6 条参考文献，指纹距离仍为 0。' +
    '判断内容是否真的重复，要看「重合处」「本文档覆盖」和「差异类型」。</p>',
    );
  }

  rows.push(
    '<p class="hamfoot">为什么指纹相同、正文却可能不同：simhash 把整篇压成64 位，' +
      '局部增删（一段话、几条参考文献）对整体加权结果影响很小，不足以翻转任何一位。' +
  '所以它只能用来<b>快速筛出候选</b>，不能用来判断重复到什么程度——' +
  '后者由本工具逐段比对给出。</p>',
    '</div>',
  );
  return rows.join('\n');
}

/**
 * 渲染一篇对手文档的整个段落（三层信息）。
 *
 * 整篇默认**收起**：0 篇文档全部展开会滚动很久，用户通常只想先看清单。
 * 挑出要处理的那一两篇再点开。所以外层包一个<details class="hitsection">。
 *
 * 内部三层的信息价值排序不变：
 *   未匹配内容（谁多出什么）—展开章节后默认可见，这是"该留哪份"的唯一依据
 *   有差异的配对 —同上
 *   完全一致的配对 —再折一层，通常占绝大多数 */
function renderHitSection(hit, index, detail, docCtx = null) {
  const pairs = Array.isArray(detail.pairs) ? detail.pairs : [];
  const groups = mergeConsecutivePairs(pairs);
  const summary = detail.summary || summarizeComparison(pairs, [], []);
  const attr = detail.attribution;
  const diffGroups = groups.filter((g) => !g.aFirst.identical);
  const sameGroups = groups.filter((g) => g.aFirst.identical);
  const out = [];

  // 摘要行放在<summary> 里：收起状态下也要能一眼看到这篇的关键数字。
  // 否则用户得逐篇点开才知道哪篇值得看。
  const relationText = attr ? relationShort(attr.relation) : '无法判定';
  const covText = summary.self_coverage === undefined ? '—' : `${summary.self_coverage}%`;
  const crossTag = hit.cross_topic ? '<span class="cross">跨主题</span>' : '';
  const reverseTag = hit.mark === 'reverse_only'
    ? '<span class="crosstip-inline" title="正向查询未返回，靠反向补全发现">反查</span>'
    : '';
  const hitName = escapeHtml(hit.path || '(未命名');
  const hitNameHtml = docCtx && docCtx.hasContent(Number(hit.doc_id))
    ? `<a class="doclink" href="#doc-${Number(hit.doc_id)}" data-doc="${Number(hit.doc_id)}" data-name="${escapeHtml(hit.path || '')}">${hitName}</a>`
    : hitName;
  out.push(
    `<details class="hitsection" id="${hitAnchor(hit)}">`,
    '<summary>' +
      `<span class="secidx">${index + 1}.</span> ${hitNameHtml}` +
      `<span class="docid">doc_id ${hit.doc_id}</span>` +
      `<span class="docid">重合 ${pairs.length} 处</span>` +
      `<span class="docid">本文档覆盖${covText}</span>` +
      `<span class="reltag rel-${attr ? attr.relation : 'unknown'}">${escapeHtml(relationText)}</span>` +
      reverseTag +
      crossTag +
      '</summary>',
  );
  out.push('<div class="secbody">');

  // 标题带上主题：用户需要能自己判断"这两篇是不是同一个主题。
  const topicText = hit.topic_name
    ? `主题 ${escapeHtml(hit.topic_name)}（${hit.topic_id}）`
    : hit.topic_id
      ? `主题 ${hit.topic_id}`
      : '';
  out.push(
    '<div class="secmeta">' +
      (topicText ? `<span class="docid">${topicText}</span>` : '') +
    '<a class="backtop" href="#overview">↑ 返回分组</a>' +
      '</div>',
  );
  out.push('<div class="stats">');
  out.push(`<div class="stat"><b>${pairs.length}</b><span>重合处</span></div>`);
  out.push(`<div class="stat ok"><b>${sameGroups.length}</b><span>完全一致</span></div>`);
  out.push(`<div class="stat bad"><b>${diffGroups.length}</b><span>有差异</span></div>`);
  out.push(`<div class="stat"><b>${summary.self_coverage}%</b><span>本文档覆盖</span></div>`);
  out.push(`<div class="stat"><b>${summary.hit_coverage}%</b><span>对方覆盖</span></div>`);
  out.push('</div>');

  // 未匹配内容：并排两栏。
  //    这两坨**默认收起**（不论段数多少）：独有正文往往很长。
  //    展开状态下报告会变得极长，用户明确要求"想看哪个再点开"。
  if (attr) {
    out.push('<h3>谁多出什么</h3>');
    out.push(`<div class="verdict">判定。
    {relationLabel(attr.relation, { bold: 'html' })}</div>`);
    out.push('<div class="onlywrap">');
    const cols = [
      { list: attr.self_only, label: '仅本文档有', cls: 'self-only', chars: attr.self_only_chars },
      { list: attr.hit_only, label: '仅对方有', cls: 'hit-only', chars: attr.hit_only_chars },
    ];
    for (const col of cols) {
      out.push(`<div class="onlycol ${col.cls}">`);
      // 标题只出现一次：段数和字数放过<summary>，不再额外加一行onlyhead。
      // 否则折叠时屏幕上会看到仅本文档有（4 段，585 字）"      // "4 段，点击收起"两行几乎一样的话。
      const headText = `${col.label}（${col.list.length} 段${col.list.length ? `，${col.chars} 字` : ''}）`;
      if (!col.list.length) {
        out.push(`<div class="onlyhead">${headText}</div>`);
        out.push('<div class="onlyempty">（无）</div>');
      } else {
        // 一律默认收起：独有正文动辄几十段，展开会让报告长到没法读。
        // 段数和字数已经写在summary 上，不点开也知道有多少内容。
        out.push('<details>');
        out.push(`<summary>${headText}</summary>`);
        for (const seg of col.list) {
          out.push(
      `<div class="onlyitem"><span class="pos">第${seg.chunk_pos + 1}块第${seg.seg_pos}段</span>${escapeHtml(seg.text)}</div>`,
          );
        }
        out.push('</details>');
      }
      out.push('</div>');
    }
    out.push('</div>');
    // bold:'html' 拿到 <b> 标签；内容已由 suggestKeep 内部固定（无用户输入），
    // 所以这里不能再整体 escapeHtml，否则 <b> 会被转义成字面标签。
    out.push(
      `<p class="suggest">建议：${suggestKeep(attr.relation, attr, { bold: 'html' })}</p>`,
    );
  }

  // 有差异的配对：字符级高亮 + 本条差异在整体中占多大分量。
  if (diffGroups.length) {
    // 全文差异总量：仅本文档有的字数+ 仅对方有的字数。
    // 用它和本条差异"对比，用户才知道眼前这条是小头还是大头。
    const totalOnlyChars = attr ? (attr.self_only_chars || 0) + (attr.hit_only_chars || 0) : 0;
    out.push(`<h3>有差异的内容（${diffGroups.length} 条）</h3>`);
    for (const group of diffGroups) {
      const pair = group.aFirst;
      const info = classifyPairDiff(pair);
      const diff = charDiff(pairFullText(pair), pairFullText({ ...pair, a_text: pair.b_text }));
      const thisExtra = info.aExtra + info.bExtra;
      out.push('<div class="diffbox">');
      out.push(
      `<div class="diffhead">${htmlPosition(pair, 'a')} ↔ ${htmlPosition(pair, 'b')}` +
          `<span class="pct">　重合度${(pair.overlap * 100).toFixed(1)}%</span></div>`,
      );

      // 分量说明：本条多出多少、全文多出多少、本条占比。
      if (thisExtra > 0) {
        const who = info.kind === 'a_superset' ? '本文档' : '对方';
        const ratio = totalOnlyChars > 0 ? Math.round((thisExtra / totalOnlyChars) * 100) : 100;
        const facts = [`本条${who}多出 ${thisExtra} 字`];
        if (totalOnlyChars > 0) {
          facts.push(`全文：两侧共多出 ${totalOnlyChars} 字`);
          facts.push(`本条占${ratio}%`);
        }
        out.push(`<div class="weight">${facts.map(escapeHtml).join('　·　')}</div>`);
        // 本条占比很小 明确告诉用户大头在别处，别把这条当成全部差异。
        // 判据是纯比例，不针对任何文档类型。
        if (totalOnlyChars > 0 && ratio < SIMILAR_DIFF_MINOR_RATIO * 100) {
          out.push(
        '<div class="minor">本条只是差异的一小部分，主要差异见上方「谁多出什么」。</div>',
          );
        }
      }

      if (diff.tooLong) {
        out.push('<div class="note">段落过长，未做字符级比对</div>');
        out.push(`<div class="side"><b>A</b> ${escapeHtml(pairFullText(pair))}</div>`);
        out.push(`<div class="side"><b>B</b> ${escapeHtml(pairFullText({ ...pair, a_text: pair.b_text }))}</div>`);
      } else {
        out.push(`<div class="side"><b>A</b> ${renderDiffSide(diff.a, 'del')}</div>`);
        out.push(`<div class="side"><b>B</b> ${renderDiffSide(diff.b, 'ins')}</div>`);
      }
      out.push('</div>');
    }
  } else {
    out.push('<h3>有差异的内容</h3><div class="note">未发现逐字差异。</div>');
  }

  // 完全一致的配对：默认折叠。
  if (sameGroups.length) {
    out.push('<details class="samegroup">');
    out.push(`<summary>完全一致的段落（${sameGroups.length} 条，点击展开）</summary>`);
    for (const group of sameGroups) {
      const pair = group.aFirst;
      out.push('<div class="sameitem">');
      out.push(`<div class="diffhead">${htmlPosition(pair, 'a')} ↔ ${htmlPosition(pair, 'b')}</div>`);
      out.push(`<div class="samebody">${escapeHtml(pairFullText(pair))}</div>`);
      out.push('</div>');
    }
    out.push('</details>');
  }

  out.push('</div>'); // .secbody
  out.push('</details>');
  return out.join('\n');
}

/**
 * 生成 HTML 报告全文。
 *
 * @param {{doc_id:number, doc_name:string, topic_id:number|null}} query
 * @param {Array<object>} hits
 * @param {Array<object>} details
 * @param {{warnings?: string[]}} [extra]
 * @returns {string}
 */
function buildSimilarityHtmlReport(query, hits, details = [], extra = {}) {
  const warnings = Array.isArray(extra.warnings) ? extra.warnings : [];
  const scope = extra.scope && typeof extra.scope === 'object' ? extra.scope : null;
  // 弹层上下文：查询文档 + 对手的正文都已在 runSimilarDocs 抓过。
  const docContentsMap = extra.docContents && typeof extra.docContents === 'object' ? extra.docContents : {};
  const docCtx = {
    contents: docContentsMap,
    images: extra.docImages && typeof extra.docImages === 'object' ? extra.docImages : {},
    hasContent: (id) => Object.prototype.hasOwnProperty.call(docContentsMap, String(id)),
  };
  const parts = [];
  parts.push('<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">');
  parts.push('<meta name="viewport" content="width=device-width,initial-scale=1">');
  parts.push('<title>重复文档检查报告</title>');
  parts.push(`<style>${SIMILAR_REPORT_CSS}</style></head><body><div class="wrap">`);
  // 检索范围用标题后的小字标注，不占一块版面。
  // 用户看到"只找到N 时第一件要确认的就是搜了多大范围"。
  // 所以这个信息必须在最显眼处；但它属于"说明"而非"警告"。
  // 正常路径不该弹一个黄色警告框出来。
  const scopeBadge = scope?.mode === 'all_topics'
    ? '（未指定主题，全量检索）'
    : scope?.topic_id
      ? `（仅主题 ${scope.topic_id}）`
      : '';
  parts.push(`<h1>重复文档检查报告${scopeBadge ? `<span class="scopebadge">${escapeHtml(scopeBadge)}</span>` : ''}</h1>`);
  const qTopic = query?.topic_name
    ? `主题 ${escapeHtml(query.topic_name)}（${query.topic_id}）`
    : query?.topic_id
      ? `主题 ${query.topic_id}`
      : '';
  // 抬头说明**检索入口**，不把它写成「以这篇为中心」。
  // 报告主体是分组，"从哪篇出发查到的"只是一条来源信息。
  // 范围已经标在标题上，这里不再重复。
  parts.push(
    `<div class="meta">检索入口：<b>${escapeHtml(query?.doc_name || '(未命名')}</b>` +
      `（doc_id ${query?.doc_id ?? '-'}${qTopic ? '，' + qTopic : ''}）· 由它出发找到 ${hits.length} 篇相似文档` +
      `</div>`,
  );
  // 跨主题命中单独提示：这是"这两篇为什么会被放在一起比"的答案。
  const crossCount = hits.filter((h) => h.cross_topic).length;
  if (crossCount) {
    parts.push(
      `<div class="crosstip">其中 <b>${crossCount}</b> 篇来自其他主题。` +
      `跨主题表示这两份文档不在同一个主题下，是否属于重复入库请结合实际业务判断。</div>`,
    );
  }
  if (warnings.length) {
    parts.push('<div class="warn"><b>本次比对有以下情况：</b><ul>');
    // buildGroupListHtml：警告是 Markdown 风格的，星号不能 literal 打到页面上。
    for (const w of warnings) {
      parts.push(`<li>${escapeHtmlWithBold(w)}</li>`);
    }
    parts.push('</ul></div>');
  }
  if (!hits.length) {
    parts.push('<p class="note">该范围内没有 simhash 判为相近的文档。</p>');
  } else {
    // 开头先给分组：用户要的是哪几篇是同一份东西。
    // 逐段章节只是证据，放在后面按需展开。
    parts.push(renderOverviewSection(hits, details, query, docCtx));
    // 逐篇的差异明细属于次要证据，整块折起来：
    // 主报告到这里就结束了，想看某篇细节再展开。
    if (hits.length) {
    parts.push('<details class="evidence"><summary>逐篇差异明细（点开查看）</summary><div class="evbody">');
      hits.forEach((hit, i) => parts.push(renderHitSection(hit, i, details[i] || {}, docCtx)));
      parts.push('</div></details>');
    }
  }
  // 文档正文弹层（隐藏模板 + 脚本）
  parts.push(...buildDocDialogHtml({ doc_contents: docContentsMap, doc_images: docCtx.images }));
  parts.push(
    '<footer>已知字段含义：相似度 = 服务端 64 位 simhash 指纹的相似度折算（(64−海明距离)÷64）；' +
      '重合处= 两篇文档逐字重合的段落数；本文档覆盖 = 本文档有多少字能在对方文中找到。' +
      '「重复」= 服务端 simhash 判为高度相近，不是人工确认结论。</footer>',
  );
  // 章节默认收起，但 <details> 收起后浏览器不会因为 URL 锚点自动展开它。
  // 用户点清单里的文档名会跳到一片空白。这里补一小段脚本。
  // 页面载入时和点击锚点时，把目标<details> 展开。
  // 不依赖任何框架；脚本被禁用时退化成"跳到收起状态的章节"，不影响阅读。
  parts.push(
    '<script>(function(){' +
      'function openTarget(){' +
      'var id=location.hash.slice(1);if(!id)return;' +
      'var el=document.getElementById(id);' +
      // 目标本身可能是<details>，也可能在其内部；两种情况都要展开。
      'while(el){if(el.tagName==="DETAILS"){el.open=true;}el=el.parentElement;}' +
      '}' +
      'window.addEventListener("hashchange",openTarget);' +
      'document.addEventListener("DOMContentLoaded",openTarget);' +
      '})();</script>',
  );
  parts.push('</div></body></html>');
  return parts.join('\n');
}

/**
 * HTML 报告落盘。失败返回 null（调用方据此给出写入失败提示）。
 *
 * 文件名*不含时间或*：同一篇文档反复查时只保留最新一份。
 * 早先带时间戳，实测一个上午就堆出十几份几乎相同的报告。
 * 用户既分不清哪份是最新的，`present` 出来的也可能是旧的那份。
 * 用 doc_id + 文档名做稳定文件名，重复生成就原地覆盖。
 *
 * @param {{doc_id:number, doc_name:string}} queried
 * @param {string} html
 * @returns {{path:string, fileName:string}|null}
 */
function writeHtmlReportFile(queried, html) {
  try {
    const dir = path.join(os.tmpdir(), 'dsh-docchain-similar');
    fs.mkdirSync(dir, { recursive: true });
    const safeName = String(queried?.doc_name || 'document')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, '_')
      .slice(0, Math.max(1, REPORT_NAME_MAX - 40));
    // 文件名带上报告名：下载后在下载目录里一眼能认出是什么文件，
    // 光看 "125676-xxx.docx.html" 分不清这是查重报告还是别的。
    const fileName = `${queried?.doc_id ?? 'doc'}-${safeName}-重复文档检查报告.html`;
    const full = path.join(dir, fileName);
    fs.writeFileSync(full, html, 'utf8');
    return { path: full, fileName };
  } catch {
    return null;
  }
}

const similarDocsTool = (resolveServiceConfig) =>
  defineTool({
    name: 'docchain_similar_docs',
    description:
      '文档查重（非结构化文本去重）：在指定范围内找出**互为重复的文档组**，输出分组名单（第 1 组 {A,B,C}、第 2 组 {D,E} …）。' +
      '**只有传 topic_ids 才收窄范围；不传 topic_ids 一律全库扫描**（包括只给了 doc_ids 的情况）。' +
      'doc_ids 只用来标记这些文档落在哪些组，含它们的组会置顶，**不改变扫描范围**——' +
      '因为同一个文件被传到不同主题正是查重最该发现的场景，收窄到归属主题会漏掉跨主题重复。' +
      '**非法 ID 会直接报错，不会降级成全库**：topic_ids: [0] 或 ["abc"] 一律拒绝。' +
      '实现方式是从 meta_field_query 批量取各主题的 simhash 指纹，在本地算 64 位海明距离（≤ 3 判为重复），' +
      '再用并查集连通分量归组，**与主题无关**：不同主题下的文档只要指纹近就归入同一组。' +
      '每组列出成员的名字、doc_id、主题；组头标**分组类型**、**重复置信度**、**直接相似关系覆盖率**、**海明距离范围**。' +
      '**group_type 区分两种组**：pairwise（两两相似组，组内任意两篇都满足阈值）与 chain（链式关联组，' +
      '部分成员只经其他文档间接相连，**并非组内两两都相似**）。相似关系不可传递，链式组不能说成"互为重复"。' +
      '**dup_confidence 区分内容摘要相同是否真是同一份文件**（摘要相同 ≠ 内容一样）：' +
      'confirmed（md5 完全一致，字节级铁证）、high（文件名与大小都一致，可认定真重复）。' +
      'verify（**读不到 md5，真的判断不了**，才需要人看）、homogeneous（文件都很小且名字各异，短文本区分力弱，' +
      '**大概率不是重复**，已排到报告末尾——不要把这类算进"重复文档"总数）。' +
      '每组带 dup_confidence_reason 说明依据，回复时引用它，别自己编理由。' +
      '**md5 是精筛，不是旁注**：内容摘要只负责找候选，是不是真重复用md5 定。' +
      '组内出现 2 种以为md5 的判为「内容相近但非重复」，**已从 payload.groups 剔除**（仍保留在服务端报告的计数里），' +
      '其数量与篇数在 payload.excluded_by_md5 里，**要如实报出来**（用户会问"相近的那些组呢"），' +
      '但不要说成需要处理——它们已有结论。' +
      '**md5 从 doc/list/pagination 按主题翻页取**，抓"字节完全相同"，' +
      '覆盖不依赖正文解析的未完成解析文档。payload.md5.only_groups 是**内容比对看不到、只靠 md5 发现**的重复组，' +
      '报告里单独成「精确重复」一节，**要单独汇报，不要并进主分组总数**（否则看起来像重复翻倍）。' +
      '组内 md5 不一致时看md5_stats（同子组内才是同一份文件）；md5_empty 为真的组是*空文件*。' +
      '是导入失败的数据事故，**不是重复**，必须明说不能按重复处理。' +
      '**dup_confidence_counts / group_type_counts 是全量聚合**，payload 精简后仍保留。' +
      '先说全库分布（几组已确证、几组高置信、几组需核验），再说前几组；不要只描述被裁剪的前 40 组，' +
      '引用具体组号前必须核对payload.groups 里确有该组且标签相符。' +
      '**耗时**：全库约 5.5 万篇实测约 6 分钟（simhash 约 4 分钟 + md5 约 2 分钟；该数值是特定环境的实测参考，不是承诺）；' +
      '指定几个主题只需几百毫秒。' +
      '用户只关心自己主题时务必传 topic_ids，不要每次都扫全库。' +
      '**先看 scope.status 再下结论**：complete 才能读没有重复"；partial 只能读已检测范围内"。' +
      'failed 表示无法判断。outcome 字段进一步区分empty / no_fingerprint / partial_no_group / all_failed / no_group。' +
      '**绝不能把"判不了""没查全"说成"没有重复文档"**。' +
      'scope 里 topic_count 是主题数、total_reported_docs 是文档数，二者不要混用；' +
      'not_compared.total 是未完成解析的文档数，**这批人已用 md5 参与字节级比对**。' +
      '回复时要说清"查得出完全一样、查不出改过几个字的相近"，不能说成"完全没查"。' +
      '**报告是 .html 文件，路径在 report.path**：拿到后必须用 present 工具声明为交付物；' +
      '不要把报告正文贴进回复——回复里只需说明发现几组、每组有哪几篇，再给文件卡片。' +
      '组数超过 40（或涉及文档超 3000）时会返回精简结果：payload_slimmed 为 true，' +
      '只含前 40 组概要（每组至多 5 篇样例）和 groups_omitted 省略数，完整名单在报告文件里——' +
      '此时不要抱怨数据不全，直接引导用户看报告。' +
      '分组以 payload.groups 为准，不要自己重新归并。' +
      '注意：含图片/扫描件的组会在warnings 里提示——这类文档的相似度来自OCR，表单模板字段雷同容易误判。' +
      '只识别内容摘要判定为高度相近的文档，不识别改写同义表述；海明距离0 不代表正文逐字相同。只读，不修改任何文档。',
    parameters: {
      type: 'object',
      properties: {
        topic_ids: {
          type: 'array',
          items: { type: 'integer' },
          description:
            '只扫这些主题。**用户说了具体主题/知识库时才传**；省略则扫描全库（很慢，实测 5~6 分钟）。' +
            '**只接受 topic_id（正整数），不接受主题名称**——用户说的是名称（如 "test1011"）时。' +
            '先用 docchain_topic_info 按名称查出topic_id，再传进来。' +
            '多个主题会合成一个扫描范围：主题内部、跨主题的重复都会归到同一组。' +
            '必须是不同0 的正整数；传了非法值会报错而不是退回全库。',
        },
        doc_ids: {
          type: 'array',
          items: { type: 'integer' },
          description:
            '标出这些文档落在哪些重复组：含它们的组会置顶。**不改变扫描范围**——不传 topic_ids 时仍是全库扫描。' +
            '与 topic_ids 同时传时，范围由 topic_ids 决定；若这些文档不在所给主题内，会在warnings 里提示。',
        },
        topic_id: {
          type: 'integer',
          description: '【兼容单数写法】等同 topic_ids: [该值]。',
        },
        doc_id: {
          type: 'integer',
          description: '【兼容单数写法】等同 doc_ids: [该值]。',
        },
      },
      additionalProperties: false,
    },
    concurrencySafe: () => true,
    // 实测全库（约 2900 个主题/ 5.6 万篇）约 5~6 分钟；指定几个主题只需几百毫秒。
    // 30 分钟是硬上限，不是预期耗时。
    timeoutMs: 30 * 60 * 1000,
    async run(args, exec) {
      const config = await serviceConfig(resolveServiceConfig);
      // 单数/复数两种写法都接受，合并去重后统一走扫描路径。
      // 这里用hasOwnProperty 区分「没传」和「传了个空数组」：
      // 前者是"没指定范围（默认全库），后者是参数写错，必须报错。
      const hasDocArg = Object.prototype.hasOwnProperty.call(args, 'doc_ids')
        || Object.prototype.hasOwnProperty.call(args, 'doc_id');
      const hasTopicArg = Object.prototype.hasOwnProperty.call(args, 'topic_ids')
        || Object.prototype.hasOwnProperty.call(args, 'topic_id');
      const docIds = [
        ...(Array.isArray(args.doc_ids) ? args.doc_ids : []),
        ...(args.doc_id ? [args.doc_id] : []),
      ];
      const topicIds = [
        ...(Array.isArray(args.topic_ids) ? args.topic_ids : []),
        ...(args.topic_id ? [args.topic_id] : []),
      ];
      // 只传了doc_ids 却全被过滤掉（比如传了0 / "abc"），normalizeIdList 会报错。
      // 但若用户压根没传，就别让空数组触发报错——传 undefined 表示未指定。
      // size/detail 不在本工具的参数里：全库扫描按主题total 自适应取数。
      // 没有"每篇返回几条"这个概念，留着只会让人以为能调。
      return withAbort(
        runSimilarScan(config, {
          docIds: hasDocArg ? docIds : undefined,
          topicIds: hasTopicArg ? topicIds : undefined,
          signal: exec?.signal || null,
        }),
        exec?.signal,
      );
    },
  });

/**
 * 在给定主题范围内按文件名关键词搜索。关键词之间是「或」。
 * @param {{docchain_url: string, docchain_api_key: string}} config
 * @param {string[]} keywords
 * @param {number[]|null} topicIds
 */
async function searchByFilename(config, keywords, topicIds) {
  const base = String(config.docchain_url).replace(/\/+$/, '');
  let res;
  try {
    res = await fetch(`${base}/v1/skills/search_docs_by_filename`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.docchain_api_key ? { 'X-Api-Key': config.docchain_api_key } : {}),
      },
      body: JSON.stringify({ topic_ids: topicIds, keywords }),
    });
  } catch (error) {
    throw new ToolError('SERVER_ERROR', `网络错误（${error?.message ?? error}）`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new ToolError('NO_PERMISSION', '无权限访问主题');
  }
  if (res.status === 404) throw new ToolError('NOT_FOUND', '主题不存在');
  if (res.status >= 500) throw new ToolError('SERVER_ERROR', `服务端错误（HTTP ${res.status}）`);
  if (!res.ok) throw new ToolError('SERVER_ERROR', `API 请求失败：HTTP ${res.status}`);
  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new ToolError('SERVER_ERROR', '搜索结果返回的不是JSON');
  }
  if (payload && payload.success === false) {
    throw new ToolError('SERVER_ERROR', `API请求失败: ${payload.err || '未知错误'}`);
  }
  return payload;
}

/** 归一化成给模型看的形状。 */
function buildFilenamePayload(data) {
  return {
    ok: true,
    mode: 'filename',
    keywords: data.keywords || [],
    total: data.total || 0,
    documents: (data.results || []).map((result) => ({
      doc_id: result.doc_id,
      doc_name: result.doc_name,
      topic_id: result.topic_id,
    })),
  };
}

/** 业务入口：搜索 + 归一化 + 空结果抛 NO_RESULTS。 */
async function runFilenameSearch(config, { keywords, topicIds }) {
  const data = await searchByFilename(config, keywords, topicIds);
  const payload = buildFilenamePayload(data);
  if (!payload.total) {
    throw new ToolError('NO_RESULTS', `未找到文档名称包含${JSON.stringify(payload.keywords)} 的文档`);
  }
  return payload;
}

const filenameSearchTool = (resolveServiceConfig) =>
  defineTool({
    name: 'docchain_filename_search',
    description:
      '在指定主题范围内按文件名关键词搜索docchain 文档（支持多个关键词，或关系）。topic_ids 必填：本工具只在这些主题里找。适用于在某个主题里按文件名找文档。若要跨全部主题按文件名查找，用 docchain_doc_search 的 keyword 参数。',
    parameters: {
      type: 'object',
      properties: {
        keywords: {
          type: 'array',
          items: { type: 'string' },
          description: '文件名关键词列表（必填）。',
        },
        topic_ids: {
          type: 'array',
          items: { type: 'integer' },
          description: '要搜索的主题 ID 列表（必填）。本工具只在该范围内查找。',
        },
      },
      required: ['keywords', 'topic_ids'],
      additionalProperties: false,
    },
    concurrencySafe: () => true,
    async run(args, exec) {
      const config = await serviceConfig(resolveServiceConfig);
      const keywords = keywordList(args.keywords);
      const topicIds = idList(args.topic_ids);

      if (keywords.length === 0) throw new ToolError('CONFIG', 'keywords 不能为空');
      if (!topicIds) throw new ToolError('CONFIG', 'topic_ids 必填：本工具只在指定主题内按文件名搜索');

      // 直接调本文件的业务函数，不再绕到 scripts/。
      return withAbort(runFilenameSearch(config, { keywords, topicIds }), exec?.signal);
    },
  });

// === 主题列表查询（实现在本文件，不再放在 scripts 里）===
//
// 这是第一个从 `skills/*/scripts/` 搬进来的能力，作为试点。搬之前那个脚本
// 382 行里有239 行（63%）纯粹是为了"能在命令行单独跑"而写的：解析 --flag。
// 四级配置优先级、手写HTTP 封装、打印到 stdout exit。工具路径一条都用不到。
//
// 现在的分工：
//   · 本文件 —业务实现（发请求 + 归一化），工具直接调，不经过脚本
//   · scripts —只剩一个薄壳，命令行跑时去 require 本文件的函数
//
// HTTP Node 自带fetch（Node 18+），不再手写 http/https 封装
/**
 * 分页查询主题列表。
 * @param {{docchain_url: string, docchain_api_key: string}} config
 * @param {number} page 页码 起）
 * @param {number} size 每页条数
 * @param {string|null} keyword 名称/ID 关键字，空则不传
 * @returns {Promise<{total: number, page: number, size: number, data: Array}>}
 */
async function fetchTopics(config, page = 1, size = 20, keyword = null) {
  const base = String(config.docchain_url).replace(/\/+$/, '');
  const params = new URLSearchParams({ page: String(page), size: String(size) });
  if (keyword && String(keyword).trim()) params.set('keyword', String(keyword).trim());
  const endpoint = `${base}/v1/topic/list_by_pagination?${params.toString()}`;

  let res;
  try {
    res = await fetch(endpoint, { headers: { 'X-Api-Key': config.docchain_api_key } });
  } catch (error) {
    throw new ToolError('SERVER_ERROR', `查询主题列表失败（${error?.message ?? error}）`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new ToolError('NO_PERMISSION', `无权限访问主题列表（HTTP ${res.status}）`);
  }
  if (res.status >= 500) throw new ToolError('SERVER_ERROR', `服务端错误（HTTP ${res.status}）`);
  if (!res.ok) throw new ToolError('SERVER_ERROR', `API 请求失败：HTTP ${res.status}`);

  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new ToolError('SERVER_ERROR', '主题列表返回的不是JSON');
  }
  // 接口返回 {"success":true,"data":{"total":X,"data":[...]}}，要剥一层。
  if (payload && payload.success === false) {
    throw new ToolError('SERVER_ERROR', `查询主题列表失败（${payload.err || '未知错误'}）`);
  }
  const result = payload && payload.data;
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    return { total: result.total || 0, page, size, data: result.data || [] };
  }
  return result || { total: 0, page, size, data: [] };
}

/**
 * 把接口结果压成给模型看的形状。
 *
 * 只留 `id` 和 `name`：`state` / `create_date` / `create_by_name` 模型几乎不看。
 * 而默认一页 200 条时它们占了约六成字符 —— 一次普通查询要消耗近万 token。
 */
function formatTopics(data) {
  const total = data.total || 0;
  const page = data.page || 1;
  const size = data.size || 20;
  const pages = size > 0 ? Math.ceil(total / size) : 0;
  const topics = data.data || [];
  return {
    total,
    page,
    size,
    pages,
    topics: topics.map((topic) => ({ id: topic.id, name: topic.name || '' })),
  };
}

/** 业务入口：查一次并归一化。工具和命令行薄壳都调它。 */
async function runTopicInfo(config, { page = 1, size = 20, keyword = null } = {}) {
  const result = await fetchTopics(config, page, size, keyword);
  return Object.assign({ ok: true, mode: 'topics' }, formatTopics(result));
}

const topicInfoTool = (resolveServiceConfig) =>
  defineTool({
    name: 'docchain_topic_info',
    description:
      '查询 docchain 文档主题（topic_id，注意不是Kafka Topic）列表，支持分页与按名称/ID 关键字过滤。适用于有哪些主题"查某个主题的 id"。常作为其它检索的前置步骤：先拿到 topic_id，再按主题检索或上传。',
    parameters: {
      type: 'object',
      properties: {
        page: { type: 'integer', description: '页码，默认1。'
},
        size: { type: 'integer', description: '每页条数，默认 20，上限 500。'
},
        keyword: { type: 'string', description: '按主题名称或主题 ID 的关键字过滤。'
},
      },
      additionalProperties: false,
    },
    concurrencySafe: () => true,
    async run(args, exec) {
      const config = await serviceConfig(resolveServiceConfig);
      const keyword = typeof args.keyword === 'string' && args.keyword.trim() ? args.keyword.trim() : null;
      // 直接调本文件的业务函数，不再绕到 scripts/ 里。
      return withAbort(
        runTopicInfo(config, {
          page: clampInt(args.page, 1, 1, Number.MAX_SAFE_INTEGER),
          size: clampInt(args.size, 20, 1, 500),
          keyword,
        }),
        exec?.signal,
      );
    },
  });

/** One metadata condition, as the model should express it. */
const conditionSchema = {
  type: 'object',
  properties: {
    field: { type: 'string', description: '元数据字段名，例如author。'
},
    op: {
      type: 'string',
      description:
        '操作符：字符串eq / ne / contains；数值num_eq / num_ne / num_gt / num_gte / num_lt / num_lte；时间time_eq / time_ne / time_gt / time_gte / time_lt / time_lte。',
    },
    value: { type: 'string', description: '比较值（统一按字符串传）。'
},
  },
  required: ['field', 'op', 'value'],
  additionalProperties: false,
};

const metaSearchTool = (resolveServiceConfig) =>
  defineTool({
    name: 'docchain_meta_search',
    description:
      '按自定义元数据字段查询docchain 文档：conditions 之间是AND，or_groups 组内 OR、组间 AND。必须提供 topic_ids 或 doc_ids 之一。list_fields=true 时改为列出指定主题的元数据字段结构（不确定字段名时先用它）。适用于作者是张三的文档"金额大于 1000 的合后。',
    parameters: {
      type: 'object',
      properties: {
        topic_ids: { type: 'array', items: { type: 'integer' }, description: '检索的主题 ID 列表。'
},
        doc_ids: { type: 'array', items: { type: 'integer' }, description: '检索的文档 ID 列表。'
},
        conditions: { type: 'array', items: conditionSchema, description: 'AND 条件列表。'
},
        or_groups: {
          type: 'array',
          items: { type: 'array', items: conditionSchema },
          description: 'OR 条件组：组内任一条件满足即可,组与组之间是 AND。',
        },
        size: { type: 'integer', description: '返回条数上限，默认100。'
},
        list_fields: {
          type: 'boolean',
          description: 'true 时只列出这些主题的元数据字段结构（需要topic_ids），不执行查询。',
        },
      },
      additionalProperties: false,
    },
    concurrencySafe: () => true,
    async run(args, exec) {
      const config = await serviceConfig(resolveServiceConfig);
      const topicIds = idList(args.topic_ids);
      const docIds = idList(args.doc_ids);

      if (args.list_fields) {
        if (!topicIds) throw new ToolError('CONFIG', 'list_fields 需要提供topic_ids');
        return withAbort(metaSearch.runMetaFields(config, topicIds), exec?.signal);
      }
      if (!topicIds && !docIds) {
        throw new ToolError('CONFIG', '必须提供 topic_ids 或 doc_ids 之一');
      }
      return withAbort(
        metaSearch.runMetaQuery(config, {
          conditions: Array.isArray(args.conditions) ? args.conditions : [],
          orGroups: Array.isArray(args.or_groups) ? args.or_groups : [],
          topicIds,
          docIds,
          size: clampInt(args.size, 100, 1, 1000),
        }),
        exec?.signal,
      );
    },
  });

// === 上传（实现在本文件，scripts 只留薄壳==
//
// 原脚本459 行里 159 行是 CLI 脚手架。业务是「扫目录 逐个 POST multipart 汇总」。
// 手写 multipart（拼 boundary、算 Content-Length）换成原生FormData。
//
// 注意：这是*写操作*，会影响知识库。工具层设了 concurrencySafe: false，永不并发
/** 扫描目标路径：单个文件直接返回，文件夹只扫顶层（不递归），结果排序。 */
function scanUploadTarget(target) {
  if (!fs.existsSync(target)) throw new ToolError('NOT_FOUND', `路径不存在 ${target}`);
  const stat = fs.statSync(target);
  if (stat.isFile()) return [target];
  if (!stat.isDirectory()) return [];
  const files = [];
  for (const entry of fs.readdirSync(target)) {
    const full = path.join(target, entry);
    if (fs.statSync(full).isFile()) files.push(full);
  }
  return files.sort();
}

/**
 * 上传单个文件或整个文件夹（仅顶层）。
 *
 * mode 与目标类型不匹配要**明确报错**，不再静默放过：
 *   · mode=folder 但给的是文件  报错（早先会当成"上传这个文件"照传，用户 *     以为自己上传了一整个文件夹，其实只有那一个）
 *   · mode=file 但给的是文件夹 报错（早先会走到读目录EISDIR，报一条 *     看不懂的底层错误。
 *
 * 也没有文件时不再返回 `{ok:true, total:0}`：一个字都没上传却回 ok:true。
 * 模型会当成传完了。没东西可传本身就是一次失败。
 *
 * @param {{docchain_url: string, docchain_api_key: string}} config
 * @param {{target: string, topicId: number, mode?: 'file'|'folder'}} params
 */
async function runUpload(config, { target, topicId, mode = 'file' } = {}) {
  if (!topicId || !Number.isInteger(topicId) || topicId <= 0) {
    throw new ToolError('CONFIG', 'topic_id 必填，且必须是正整数');
  }
  if (!target) throw new ToolError('CONFIG', 'target 必填：要上传的文件或文件夹路径');
  if (!fs.existsSync(target)) throw new ToolError('NOT_FOUND', `路径不存在 ${target}`);
  const isDir = fs.statSync(target).isDirectory();

  if (mode === 'folder' && !isDir) {
    throw new ToolError(
      'CONFIG',
      `mode=folder 要求 target 是文件夹，但这是一个文件：${target}。\n` +
        '要上传单个文件请用mode=file（默认）。',
    );
  }
  if (mode !== 'folder' && isDir) {
    throw new ToolError(
      'CONFIG',
      `target 是一个文件夹：${target}。上传整个文件夹请显式传 mode=folder（只扫顶层文件，不递归）。`,
    );
  }

  const files = mode === 'folder' ? scanUploadTarget(target) : [target];
  if (files.length === 0) {
    throw new ToolError('NO_RESULTS', `文件夹里没有可上传的文件（只看顶层，不递归子目录）（${target}）`);
  }
  const results = [];
  let success = 0;
  for (const filePath of files) {
    const result = await uploadOneFile(config, filePath, topicId);
    results.push(result);
    if (result.success) success += 1;
  }
  return {
    ok: true,
    mode: 'upload',
    total: files.length,
    success,
    failed: files.length - success,
    results,
  };
}

/** 上传一个文件到指定主题，返回{success, doc_id?, error?}。永不抛错。 */
async function uploadOneFile(config, filePath, topicId) {
  if (!fs.existsSync(filePath)) return { success: false, error: `文件不存在 ${filePath}`, file: filePath };
  const base = String(config.docchain_url).replace(/\/+$/, '');
  const endpoint = `${base}/v1/skills/upload_doc?${new URLSearchParams({ topic_id: String(topicId) })}`;
  try {
    const content = new Blob([fs.readFileSync(filePath)]);
    const form = new FormData();
    form.append('file', content, path.basename(filePath));
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'X-Api-Key': config.docchain_api_key },
      body: form,
    });
    const text = await res.text();
    if (res.status === 401 || res.status === 403) {
      return { success: false, error: `无权限上传到该主题（HTTP ${res.status}）`, file: filePath };
    }
    if (!res.ok) {
      return { success: false, error: `API请求失败: HTTP ${res.status} ${text}`, file: filePath };
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return { success: false, error: '上传接口返回的不是JSON', file: filePath };
    }
    if (data && data.success === false) {
      return { success: false, error: `API请求失败: ${data.err || '未知错误'}`, file: filePath };
    }
    if (data && typeof data === 'object' && 'error' in data) {
      return { success: false, error: data.error, file: filePath };
    }
    return {
      success: true,
      file: filePath,
      doc_id: data.doc_id,
      doc_name: data.doc_name,
      topic_id: data.topic_id,
    };
  } catch (error) {
    return { success: false, error: `API请求失败: ${error?.message ?? error}`, file: filePath };
  }
}

const uploadTool = (resolveServiceConfig) =>
  defineTool({
    name: 'docchain_upload',
    description:
      '把本地文件或整个文件夹（仅顶层文件，不递归）批量上传到指定 docchain 主题。这是写操作，会真正写入知识库：调用前务必和用户确认目标主题与路径。返回每个文件的上传结果（doc_id）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要上传的文件路径，或文件夹路径（mode=folder 时）。'
},
        topic_id: { type: 'integer', description: '目标主题 ID（必填）。'
},
        mode: {
          type: 'string',
          enum: ['file', 'folder'],
          description: 'file（默认）上传单个文件；folder 上传该文件夹内顶层文件。',
        },
      },
      required: ['path', 'topic_id'],
      additionalProperties: false,
    },
    // Writes to the knowledge base: never schedule these in parallel.
    concurrencySafe: () => false,
    async run(args, exec) {
      const config = await serviceConfig(resolveServiceConfig);
      if (!Number.isInteger(args.topic_id) || args.topic_id <= 0) {
        throw new ToolError('CONFIG', 'topic_id 必填，且必须是正整数');
      }
      if (typeof args.path !== 'string' || !args.path.trim()) {
        throw new ToolError('CONFIG', 'path 必填：要上传的文件或文件夹路径');
      }
      return withAbort(
        runUpload(config, {
          target: args.path,
          topicId: args.topic_id,
          mode: args.mode === 'folder' ? 'folder' : 'file',
        }),
        exec?.signal,
      );
    },
  });

const imageSearchTool = (resolveServiceConfig) =>
  defineTool({
    name: 'docchain_image_search',
    description:
      '图搜图：用一张本地图片在当前 docchain 环境检索相似图片返回命中图片本身（本地路径）、所属主题（topic_id 与名称）、文档名与相似度。注意：图片向量按主题建立，没做过图片向量化的主题对任何查询都返回空（这不是"库里没有"）。省略topic_ids 时用配置页当前环境选中的主题。',
    parameters: {
      type: 'object',
      properties: {
        image: { type: 'string', description: '本地图片路径（jpg/jpeg/png/webp/bmp，≤20MB）。'
},
        topic_ids: {
          type: 'array',
          items: { type: 'integer' },
          description: '检索的主题 ID 列表；省略则用配置页选中的主题。',
        },
        all: { type: 'boolean', description: '扫描全部主题：慢且请求量大，知道主题时不要用。'
},
        limit: { type: 'integer', description: '返回条数上限。'
},
        concurrency: { type: 'integer', description: '并发检索的主题数。'
},
        max_seconds: { type: 'integer', description: '整体超时秒数，超时提前结束并如实说明。'
},
      },
      required: ['image'],
      additionalProperties: false,
    },
    concurrencySafe: () => true,
    async run(args, exec) {
      const config = await serviceConfig(resolveServiceConfig);
      return withAbort(
        imageSearch.runImageSearch(
          {
            url: config.docchain_url,
            key: config.docchain_api_key,
            topicIds: Array.isArray(config.topicIds) ? config.topicIds : [],
          },
          {
            image: args.image,
            topicIds: idList(args.topic_ids),
            all: Boolean(args.all),
            limit: args.limit,
            concurrency: args.concurrency,
            maxSeconds: args.max_seconds,
            quiet: true,
          },
        ),
        exec?.signal,
      );
    },
  });

const imageDescribeTool = (resolveServiceConfig) =>
  defineTool({
    name: 'docchain_image_describe',
    description:
      '把文档里的图片转成文字：读文档主 md 逐张图片交给视觉模型生成中文描述 在每张图片上方插入 `<!-- image-desc: -->` 调保存接口写成**旁路描述 md**（主 md 一字不动，可用 read_format=image_description_md 读回）。' +
      '三种用法：① 用 doc_ids 直接处理；② 只给 keyword 时仅返回候选清单、不处理，由用户选定后再带 doc_ids 调；list_models=true 查看当前 key 可用的视觉模型。' +
      'read=true 只读取已生成的描述md。批量（>1 篇）默认先返回清单，需 confirm=true 才执行；dry_run=true 只生成不保存。' +
      '**视觉模型跟随对话模型**：用的是你当前在对话里选的那个模型。若它不支持读图，工具会暂停并弹窗让你从视觉模型清单里挑一个，选完继续执行；该选择只对本次调用生效，不会改动对话模型。' +
      '流程图/架构图这类结构图会改成输出一段PlantUML 草图（代码块替代描述注释,语法由脚本生成、保证合法）；其余图片照旧输出中文描述注释。diagram="off" 可整体退回纯描述。',
    parameters: {
      type: 'object',
      properties: {
        doc_ids: {
          type: 'array',
          items: { type: 'integer' },
          description: '文档 ID 列表。为空时必须给 keyword 或 list_models。',
        },
        keyword: {
          type: 'string',
          description: '文档名关键字：只返回候选清单，不描述、不保存，等用户选定后再带 doc_ids 调用。',
        },
        topic_ids: {
          type: 'array',
          items: { type: 'integer' },
          description: '候选模式的搜索范围；省略则用配置页选中的主题。',
        },
        max_images: {
          type: 'integer',
          description:
            '每篇最多处理几张图，0（默认）=全部。默认一次处理完整篇；不要为了"先看效果"把它设成 2 再重跑一遍——试跑既判断不出描述质量，还会让用户重复选择视觉模型。',
        },
        concurrency: {
          type: 'integer',
          description: '同时处理几张图，默认 8、上限10。实测12 起会被网关限流（429）。',
        },
        dry_run: { type: 'boolean', description: 'true 只生成描述 md 并返回统计，不调用保存接口。' },
        list_models: { type: 'boolean', description: 'true 时只列出当前 key 可用的视觉模型。' },
        read: { type: 'boolean', description: 'true 时只读取已生成的描述 md（未生成返回 NOT_GENERATED）。' },
        confirm: { type: 'boolean', description: '批量处理（>1 篇）时的确认开关；不传则只返回待处理清单。' },
        diagram: {
          type: 'string',
          enum: ['off', 'on'],
          description:
            '结构图（流程图/架构图）是否改出 PlantUML 草图：on（默认）出草图、不留描述注释；off 全部图片都只写描述注释。',
        },
      },
      additionalProperties: false,
    },
    // 长任务：一篇185 张图的文档实测约 3 分钟，绝不与别的调用并发。
    concurrencySafe: () => false,
    // 40 分钟：结构图那次要输出JSON，比纯描述慢（实测单21s vs 16s）；
    // 185 张图7.5 分钟，给 400 张级文档留余量，同时保留宿主的取消能力。
    timeoutMs: 40 * 60 * 1000,
    async run(args, exec) {
      const config = await serviceConfig(resolveServiceConfig);
      const visionConfig = config.vision || {};

      // 步骤1: 先读当前会话模型（通用，不依赖 provider 名）
      // 工具不再接受 model 参数：模型只能来自对话选择，或用户在弹窗里点选。
      const current = await getCurrentSessionModel(exec);
      let resolvedModel = current?.model || '';

      // 步骤2: 能力校验（关键！。
      // 只拦确定不支持的模型；查不到（限流/网络/清单未收录）时放行，
      // 由真正发请求时暴露问题，避免网关抖动把用户误判成选错模型。
      //
      // 以下四种模式都不读图，不该因为对话模型是纯文本就打断用户去选模型：
      //   · read        —只读已生成的旁路 md
      //   · list_models —只拉模型清单
      //   · candidates  —没给 doc_ids（只给keyword），只返回候选清单      //   · preview     —多篇文档未确认，只返回待处理清单
      // 判断条件必须和脚本里的分流顺序一致，否则两边会漂移：
      //   docIds.length === 0                       doCandidates
      //   docIds.length > 1 && !confirm             doPreview
      // idList 在没有有效ID 时返回null，不能直接取 length。
      const docs = idList(args.doc_ids) || [];
      const isCandidates = docs.length === 0;
      const isPreview = docs.length > 1 && !args.confirm;
      const needsVision =
        !args.read && !args.list_models && !isCandidates && !isPreview;

      // 步骤3: **确认真的要用视觉网关**才检查 Key。
      //
      // 早先这一步在整个 run() 的最前面，后果是**对话模型本身就能读图**时，
      // 用户仍然视觉模型 Key 未配置挡住 —而他根本不需要那Key。
      // 工具会直接用对话模型读图。典型的冤枉。
      //
      // 现在的口径：
      //   · 不读图的操作（read / list_models / candidates / preview）→ 不查 Key
      //     （list_models 要拉清单，但它自己有更明确的报错，见下）
      //   · 对话模型**确定**能读图（is_vision === true）→ 不查 Key，直接跑
      //   · 其余情况（不能读图/ 查不到）都要Key，没有就明确告诉他去      //
      // 能力校验只做一次，把结论(`isVis`) 留到下面复用。早先这里连续调了两次      // isModelVision —每次都要拉一遍网关的 /models 清单 —一次普通描述调用      // 平白多花一个来回，还更容易撞上 429。
      let isVis = null;
      let needsVisionGateway = needsVision;
      // list_models 不读图（needsVision=false），但它**同样要判定对话模型能不能读图**。
      // 能读图的人不需要网关Key，也就不该被"Key 未配置挡住看清单。
      // 所以这个模式下也补做一次能力校验（结论下面复用，不额外多发请求）。
      const wantsModelList = Boolean(args.list_models);
      if ((needsVision || wantsModelList) && resolvedModel) {
        isVis = await isModelVision(resolvedModel, visionConfig.url, visionConfig.key);
        if (isVis === true) needsVisionGateway = false; // 对话模型自己就能读图
      }

      // list_models 是唯一"不读图、但**确实**要用视觉网关"的操作：它必须真的去拉清单，
      // 而拉清单要带 Key。所以它单独在这里查 Key。
      //
        // 注意别写成「op 是 list_models 就一律查 Key」：那样一来，对话模型本身能读图
      // 这正是本工具早先修过的冤枉（见上面步骤的注释），不能在 list_models 上再犯一次。
      if (wantsModelList && isVis !== true) needsVisionGateway = true;

      if (needsVisionGateway && !visionConfig.key) {
        throw new ToolError(
          'CONFIG',
          `视觉模型 Key 未配置：请把网关 Key 写入凭据库的 ${visionConfig.keyRef || 'IWHALE_API_KEY'}，` +
            '或设置环境变量VISION_API_KEY。\n' +
            '（如果你当前选的对话模型本身就能读图，则不需要这项配置。）',
        );
      }

      let overriddenByUser = false;
      if (resolvedModel && needsVision) {
        // **只有「确定能读图」才放行，其余一律弹窗让用户选**
        //
        // 口径变化（用户拍板）：早先是 `isVis === false` 才弹窗，`null`（查不到。
        // 直接放行。后果实测过：对话模型是 `deepseek-flash`，它不在网关清单里。
        // 判成 null → 不弹窗 → 拿它去发请求 → 404 → 静默降级到 g-deepseek-v4-flash
        // 读图。用户全程没参与选型，读图的模型并不是他以为的那个。
        //
        // 现在是白名单：查得到且确认能读图才不打断；查不到就等于不能用，照样弹窗。
        // 代价也认：网关临时限流导致清单拉不到时，会多弹一次选择—。
        // 但这静默换了个模型替用户读图"要好。
        if (isVis !== true) {
          // 到这一步确定要借视觉模型了，Key 必须就位才能拉清单发请求。
          if (!visionConfig.key) {
            throw new ToolError(
              'CONFIG',
              `当前对话模型 "${resolvedModel}" 不能确认支持读图，需要接入一个视觉模型，但视觉网关Key 未配置。\n` +
                `请把 Key 写入凭据库的 ${visionConfig.keyRef || 'IWHALE_API_KEY'}，或设置环境变量 VISION_API_KEY；` +
                `也可以直接在对话模型下拉里换成一个能读图的模型。`,
            );
          }
          // 暂停并让用户挑一个视觉模型；选择只对本次调用生效（scheme A）。
          const chosen = await askUserForVisionModel(exec, {
            currentModel: resolvedModel,
            baseUrl: visionConfig.url,
            apiKey: visionConfig.key,
          });
          if (!chosen) {
            throw new ToolError(
              'MODEL_NOT_VISION',
              `当前对话模型 "${resolvedModel}" 不支持图片理解。\n` +
                `请在对话模型下拉中换成视觉模型后重试，例如：` +
                PREFERRED_VISION_MODELS.join(' / ') +
                '。',
            );
          }
          // 自由输入的名字没过过滤，得自己确认它真能读图，否则会拿纯文本模型去跑。
          if (!chosen.fromList) {
            const chosenIsVision = await isModelVision(
              chosen.model,
              visionConfig.url,
              visionConfig.key,
            );
            if (chosenIsVision === false) {
              throw new ToolError(
                'MODEL_NOT_VISION',
                `你选择的模型"${chosen.model}" 也不支持图片理解。\n` +
                  `请换一个视觉模型，例如：` +
                  PREFERRED_VISION_MODELS.join(' / ') +
                  '。',
              );
            }
          }
          resolvedModel = chosen.model;
          overriddenByUser = true;
        }
      }

      // 步骤3: 透传结describe_images
      const payload = await withAbort(
        imageDescribe.runDescribeImages(
          {
            url: config.docchain_url,
            key: config.docchain_api_key,
            topicIds: Array.isArray(config.topicIds) ? config.topicIds : [],
            // resolvedModel 为空时不要写进vision.model，否则会遮住配置里的默认值。
            vision: resolvedModel ? { ...visionConfig, model: resolvedModel } : { ...visionConfig },
          },
          {
            docIds: docs,
            keyword: typeof args.keyword === 'string' ? args.keyword : '',
            topicIds: idList(args.topic_ids) || [],
            maxImages: clampInt(args.max_images, 0, 0, 2000),
            concurrency: clampInt(args.concurrency, 8, 1, 10),
            dryRun: Boolean(args.dry_run),
            model: resolvedModel,
            listModels: Boolean(args.list_models),
            read: Boolean(args.read),
            confirm: Boolean(args.confirm),
            diagram: typeof args.diagram === 'string' ? args.diagram : '',
            quiet: true,
          },
        ),
        exec?.signal,
      );
      if (overriddenByUser && payload && typeof payload === 'object' && !Array.isArray(payload)) {
        payload.vision_model_source = 'user-selected-for-this-call';
      }
      return payload;
    },
  });

const doc2markdownTool = () =>
  defineTool({
    name: 'doc2markdown',
    description:
      '把 docx/doc/pdf/ppt/pptx/xls/xlsx/图片等文档解析转换为 Markdown，结果保存到源文件同目录：md_only=true 只导出单个 .md，false（默认）导出含图片与表格的完整MD 包。action="check" 时用之前转换返回的doc_id 继续查询状态并下载。大文档转换会排队，返回 error="PENDING" 时不算失败，用同一个doc_id 再查一次即可。本工具使用 doc2markdown 自己的服务地址与密钥配置，与其他工具的配置链独立。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['convert', 'check'],
          description: 'convert（默认）上传并转换；check 按 doc_id 查询状态并下载。',
        },
        file_path: {
          type: 'string',
          description: 'convert：要转换的源文件路径；check：决定保存位置与命名的路径（通常与转换时相同）。',
        },
        doc_id: { type: 'string', description: 'check 模式必填：上一次convert 返回的文档ID。'
},
        md_only: { type: 'boolean', description: 'true 只导出单个 .md 文件；false（默认）导出完整 MD 包。'
},
      },
      required: ['file_path'],
      additionalProperties: false,
    },
    // A convert already runs a long upload + poll loop; never batch these.
    concurrencySafe: () => false,
    async run(args, exec) {
      const action = args.action === 'check' ? 'check' : 'convert';
      if (action === 'check' && !args.doc_id) {
        throw new ToolError('CONFIG', 'check 模式需要doc_id');
      }
      return withAbort(
        doc2markdown.runDoc2Markdown({
          action,
          file_path: args.file_path,
          doc_id: args.doc_id,
          md_only: Boolean(args.md_only),
        }),
        exec?.signal,
      );
    },
  });

/**
 * Build the tool definitions.
 * @param {() => Promise<{docchain_url: string, docchain_api_key: string, topicIds?: number[]}>} resolveServiceConfig
 */
export function buildDocchainTools(resolveServiceConfig) {
  return [
    docSearchTool(resolveServiceConfig),
    contentSearchTool(resolveServiceConfig),
    filenameSearchTool(resolveServiceConfig),
    similarDocsTool(resolveServiceConfig),
    sensitiveScanTool(resolveServiceConfig),
    topicInfoTool(resolveServiceConfig),
    metaSearchTool(resolveServiceConfig),
    uploadTool(resolveServiceConfig),
    imageSearchTool(resolveServiceConfig),
    imageDescribeTool(resolveServiceConfig),
    doc2markdownTool(),
  ];
}

/**
 * Register the tools on a context that exposes `ctx.tools`.
 * @param {object} ctx - the tools-injected scope (or the plugin context)
 * @param {() => Promise<{docchain_url: string, docchain_api_key: string, topicIds?: number[]}>} resolveServiceConfig
 * @returns {() => void} disposer
 */
export function registerDocchainTools(ctx, resolveServiceConfig) {
  return registerTools(ctx, buildDocchainTools(resolveServiceConfig));
}

// 供命令行薄壳使用：业务实现只在这一个文件里，脚本那边 import 这里的函数。
// 已迁移：docchain_topic_info、docchain_filename_search、docchain_upload、docchain_content_search。
export {
  runTopicInfo,
  fetchTopics,
  formatTopics,
  runFilenameSearch,
  searchByFilename,
  buildFilenamePayload,
  runUpload,
  scanUploadTarget,
  uploadOneFile,
  runContentSearch,
  searchInDoc,
  buildContentPayload,
  runSimilarDocs,
  similarDocs,
  scanAllTopics,
  fetchAllTopics,
  completeByReverseLookup,
  listDocsInTopic,
  assertDocExists,
  assertTopicExists,
  fetchDocChunks,
  fetchDocMarkdown,
  fetchDocLinesMerged,
  runReadContentMerged,
  fetchWithRetry,
  compareChunks,
  buildSimilarPayload,
  buildSimilarityHtmlReport,
  writeHtmlReportFile,
  charDiff,
  escapeHtml,
  renderHitSection,
  renderOverviewSection,
  buildDuplicateGroups,
  listAllDocs,
  collectEdges,
  buildGroupsFromEdges,
  fetchSimhashes,
  groupBySimhash,
  parseSimhash,
  hammingOfSimhash,
  SIMILAR_SIMHASH_THRESHOLD,
  verifyPairs,
  maximalCliques,
  buildAdjacency,
  DisjointSet,
  runSimilarScan,
  resolveScanScope,
  buildGroupListHtml,
  buildDocDialogHtml,
  memberNameHtml,
  md5LeaderMap,
  fetchDocFullContent,
  fetchDocImageDataUri,
  groupHammingText,
  hammingToPercentText,
  groupPercentText,
  groupTypeText,
  groupPairText,
  groupConfidenceText,
  classifyGroupDupConfidence,
  docNameStem,
  parseFileSize,
  parseModified,
  formatBytes,
  slimPayload,
  countSimilarPairsInGroup,
  buildScanStats,
  classifyScanOutcome,
  countBy,
  buildNotCompared,
  normalizeIdList,
  emptyScanPayload,
  attachReport,
  scopeStatsRows,
  scopeBadgeText,
  hasAnySection,
  scanStatusText,
  scanDetailRows,
  scanSummaryRows,
  parseDocExt,
  parseFileMd5,
  fetchFileMd5s,
  groupByMd5,
  attachMd5ToGroup,
  concludeByMd5,
  buildExcludedByMd5,
  excludedByMd5Html,
  groupMd5Text,
  glossaryItems,
  buildTocHtml,
  sectionHeadHtml,
  SIMILAR_SECTION,
  SIMILAR_TOC_ID,
  md5OnlyHtml,
  notComparedHtml,
  describeMemberNames,
  writeGroupReportFile,
  groupSimRange,
  groupAnchor,
  renderHammingNote,
  hitAnchor,
  relationShort,
  RELATION_SHORT,
  classifyPairDiff,
  locateInDoc,
  pickLocateKeyword,
  pickBestLineHit,
  mapWithConcurrency,
  normalizeForCompare,
  shinglesOf,
  describeFirstDiff,
  jaccardOf,
  overlapOf,
  htmlToText,
  pickChunkText,
  splitIntoSegments,
  cleanQuote,
  hasMeaningfulQuote,
  pairCharLen,
  pairFullText,
  truncateForDisplay,
  attributeSegments,
  relateSets,
  suggestKeep,
  relationLabel,
  RELATION_LABEL,
  fetchTopicName,
  mergeConsecutivePairs,
  summarizeComparison,
};

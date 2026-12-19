/**
 * 敏感词扫描：在 docchain 知识库里找「哪些文档里出现了哪些敏感词」。
 *
 * === 与 docchain_similar_docs 的关系（改这段前先读）
 * 同一个范围语义，不同的扫描对象：
 *   · similar-docs — 扫文档**之间**：谁和谁是同一份，产出分组名单，用于删多余副本。
 *   · 本文件      — 扫文档**内部**：哪篇里有什么词，产出「文档 × 命中词」清单。
 * 范围语义必须完全一致（不传=全库 / topic_ids 收窄 / doc_id 定位），
 * 所以范围解析、并发、报告样式都直接复用 docchain.js 的导出，不另写一套。
 *
 * === 三条实测硬约束（踩过，别再绕回去）
 * 1. **`read_format=json` 的 `content` 会截断长表格。**
 *    实测规则库文档：表格块的 `content` 只有半截，完整文本在 `html_content` 里；
 *    另一个方向也存在——某块 `content` 里完整、`html_content` 里只有表头。
 *    所以同一块必须 content 与 html_content **都扫**，且按块去重，
 *    不能像查重那样 pickChunkText 二选一。
 * 2. **规则库走 `read_format=md` 才完整。** 实测 md 3360 字符含全部 10 张表，
 *    json 的 content 拼不回去。
 * 3. **平台导出的表头是 `<td>` 不是 `<th>`**，按标签认表头会失败，只能认第一行内容。
 *
 * === 为什么不给总分
 * 旧脚本口径是 `总分 = Σ 类别分 × 命中次数`，实测 15 篇文档平均 1426.9 分、
 * 12 篇判 High——因为分数会随文档长度线性放大，长文档必然高分，
 * 「传销条例节选」只值 15 分判 Low，「反恐怖主义法」值 60 分判 High，
 * 区别只在于词被划进哪个类别。所以本工具**不累加总分**，
 * 等级只由「命中的最重类别」决定，并附可读理由。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  assertDocExists,
  assertTopicExists,
  escapeHtml,
  fetchTopicName,
  fetchTopics,
  htmlToText,
  listDocsInTopic,
  mapWithConcurrency,
  pickChunkText,
} from './docchain.js';
import { defineTool, withAbort } from './define.js';
import {
  SENSITIVE_CATEGORY_META,
  SENSITIVE_CATEGORY_ALIASES,
  SENSITIVE_PII_TYPES,
  SENSITIVE_STOP_WORDS,
  SENSITIVE_DESCRIPTIVE_SUFFIXES,
  SENSITIVE_MIN_WORD_CHARS,
  SENSITIVE_MAX_WORD_CHARS,
  SENSITIVE_GRADE_META,
  builtinRules,
} from '../data/sensitive-words.js';

class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
  }
}

// ---------------------------------------------------------------- 常量

/** 默认规则库主题（平台「安全检测规则库」）。 */
/**
 * 词条来源：**插件内置**。
 *
 * 工具运行时不读平台规则库、不调任何规则接口——词表就在
 * `lib/data/sensitive-words.js` 里，跟插件一起发版。所以这里没有
 * 「规则库主题」这个概念，也没有降级链：不依赖网络，结果可复现。
 */
export const SENSITIVE_WORD_SOURCE = 'builtin';

// ---------------------------------------------------------------- 用户词表与意图识别

/** 公司统一模型网关（与图片描述共用同一套 config.vision，见 docchain.js）。 */
const sensitiveRequire = createRequire(import.meta.url);
const packageRootForSensitive = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const visionClient = sensitiveRequire(
  path.join(packageRootForSensitive, 'skills', 'docchain-image-describe', 'scripts', 'vision.js'),
);
/** 意图识别可用的类别（9 个计分类 + 语义线索），模型只能从这里面选。 */
const INTENT_CATEGORIES = ['SECRET', 'POLITICS', 'VIOLENCE', 'PORN', 'GAMBLE', 'DRUG', 'AD', 'XSS', 'SEMANTIC'];
/** 网关默认模型（与图片描述共用）：拿不到会话模型时用它做意图识别。 */
const INTENT_FALLBACK_MODEL = 'g-doubao-seed-2.1-pro';
/** 进程内缓存：key = 词表内容 hash → { words, model }。重启即清空，重启后第一次扫描重算。 */
const sensitiveIntentCache = new Map();

/**
 * 取当前会话模型：从会话事件里读（复用 docchain.js 的同款思路，不依赖 provider 名）。
 * 拿不到就返回 null，交给调用方回落到网关默认模型。
 */
async function currentSessionModel(exec) {
  const agent = exec?.agent;
  if (!agent) return null;
  try {
    let sessionQuery = null;
    for (const holder of [exec, agent, agent?.ctx, exec?.ctx]) {
      if (!holder) continue;
      const candidate = typeof holder.get === 'function' ? holder.get('sessionQuery') : undefined;
      if (candidate && typeof candidate.listEvents === 'function') { sessionQuery = candidate; break; }
      const direct = holder.sessionQuery;
      if (direct && typeof direct.listEvents === 'function') { sessionQuery = direct; break; }
    }
    if (!sessionQuery) return null;
    const events = await sessionQuery.listEvents(agent.id);
    const ctxEvent = [...events].reverse().find((e) => e.type === 'request/context');
    if (!ctxEvent) return null;
    let full;
    try { full = await sessionQuery.readEvent({ sessionId: agent.id, seq: ctxEvent.seq }); } catch { full = undefined; }
    const pick = (event) => {
      for (const data of [event?.target?.data, event?.data, event?.target, event]) {
        if (data && typeof data.model === 'string' && data.model.trim()) return { model: data.model.trim(), provider: data.provider };
      }
      return null;
    };
    return pick(full) ?? pick(ctxEvent);
  } catch {
    return null;
  }
}

/**
 * 让模型给用户词做意图识别：每个词判一个类别（9 类之一或语义线索）+ 一句话理由。
 * 走公司统一网关 chat/completions（config.vision.url + config.vision.key）。
 * 失败返回 null（调用方自行降级为语义线索）。
 */
async function identifyUserWords(words, config, exec, signal) {
  const vision = config?.vision || {};
  if (!vision.url || !vision.key) return null;
  const session = await currentSessionModel(exec);
  const model = session?.model || INTENT_FALLBACK_MODEL;
  const prompt = [
    '你是敏感词分类助手。下面每个词是一个要检测的敏感词，请判断它在文档中出现时属于哪一类，并给一句话理由。',
    '类别只能是或其中之一：' + INTENT_CATEGORIES.join('、') + '。',
    'SECRET=企业涉密高敏感词（客户名单/密钥/财务内幕），POLITICS=政治敏感，VIOLENCE=暴恐违禁，PORN=色情，GAMBLE=赌博，DRUG=毒品，AD=广告，XSS=脚本注入，SEMANTIC=普通语义词/密级标注（不计分，只提示人工复核）。',
    '只输出 JSON 数组，不要 markdown，不要解释： [{"word":"原词","category":"类别代码","reason":"一句话"}]。',
    '待判断的词：',
    ...words.map((w) => '- ' + w),
  ].join('\n');
  try {
    const reply = await visionClient.completeText({
      baseUrl: vision.url,
      apiKey: vision.key,
      model,
      prompt,
      maxTokens: 1200,
      timeout: 30000,
      signal,
    });
    const text = String(reply?.text || '');
    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (!jsonMatch) return null;
    const parsed = JSON.parse(jsonMatch[0]);
    if (!Array.isArray(parsed)) return null;
    const out = new Map();
    for (const item of parsed) {
      const w = typeof item?.word === 'string' ? item.word.trim() : '';
      if (!w) continue;
      const rawCat = String(item?.category || '').trim().toUpperCase();
      const cat = INTENT_CATEGORIES.includes(rawCat) ? rawCat : 'SEMANTIC';
      out.set(w, { category: cat, reason: String(item?.reason || '').trim() });
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * 构建用户词表：整表覆盖，只用用户词；每词一条，带模型判出的类别。
 * 模型给不出内容时该词降级 SEMANTIC。
 * @returns {Promise<object>}
 */
async function buildUserRuleSet(rawWords, config, exec, signal) {
  const words = [];
  const seen = new Set();
  const dropped = [];
  // 只保留通过校验的词
  const valid = [];
  for (const raw of rawWords || []) {
    const w = String(raw || '').trim();
    if (!w) continue;
    const verdict = classifyWord(w);
    if (!verdict.keep) {
      dropped.push({ word: w, category: null, reason: verdict.reason, source: 'user' });
      continue;
    }
    const key = w;
    if (seen.has(key)) continue;
    seen.add(key);
    valid.push(w);
  }
  if (!valid.length) {
    return { status: 'user', source: 'user', word_count: 0, words: [], by_category: {}, dropped, warnings: [], intent_failed: [] };
  }
  const hash = JSON.stringify(valid);
  let cached = sensitiveIntentCache.get(hash);
  if (!cached) {
    const identified = await identifyUserWords(valid, config, exec, signal);
    const failed = [];
    const intent = {};
    for (const w of valid) {
      if (identified && identified.has(w)) {
        intent[w] = identified.get(w);
      } else {
        intent[w] = { category: 'SEMANTIC', reason: '' };
        failed.push(w);
      }
    }
    cached = { intent, failed };
    sensitiveIntentCache.set(hash, cached);
  }
  for (const w of valid) {
    const it = cached.intent[w] || { category: 'SEMANTIC', reason: '' };
    words.push({
      word: w,
      category: it.category,
      source: 'user',
      score: null,
      intent_reason: it.reason || '',
    });
  }
  const byCategory = {};
  for (const word of words) byCategory[word.category] = (byCategory[word.category] || 0) + 1;
  const warnings = [];
  if (cached.failed.length) {
    warnings.push(`有 ${cached.failed.length} 个用户词未完成意图识别，已按语义线索列出，不计风险等级。`);
  }
  return {
    status: 'user',
    source: 'user',
    word_count: words.length,
    words,
    by_category: byCategory,
    dropped,
    warnings,
    intent_failed: cached.failed,
  };
}

/** 停用词的来源标记，写进 dropped_words 的 reason。 */
const STOP_REASON = 'stop_word';
const SUFFIX_REASON = 'descriptive_suffix';
const TOO_LONG_REASON = 'too_long';
const TOO_SHORT_REASON = 'too_short';
/**
 * 上下文窗口：命中词前后各留几个字。
 *
 * 12 → 40：实测 12 字经常只够露出半个短语（「…按本通知要求，请」），
 * 用户看不出这句话在讲什么。40 字大约是一句中文的长度，能看到完整的句子。
 * 号码仍会掩码，所以放大窗口不会多泄露个人信息，只是多给出语境。
 */
const CONTEXT_CHARS = 40;
/**
 * 句子对齐的最大外扩/回退字数。
 *
 * 窗口固定切字必然出现「半个词」的边界，读起来像被生硬截断。
 * 在这些额外字数内找句读（。；！？或换行），找到就把边界推过去；
 * 找不到就保留原窗口——宁可截断，也不能无限外扩把整段拖进报告。
 */
const CONTEXT_ALIGN_LOOKBACK = 20;
const CONTEXT_ALIGN_LOOKAHEAD = 20;
/** 同一篇里同一个词最多列几处明细，其余折叠成「另有 N 处」。 */
const MAX_SPOTS_PER_WORD = 3;

/**
 * 单篇文档在 summarizeDocHits 里最多保留的命中位置条数。
 * 词库词另有 200 条上限（见 summarizeDocHits），这个只是给正则命中兜底：
 * 实测 799 页投标 PDF 全文 406 处号码/邮箱，上限须高于词库词的 200 才不会截断。
 */
const SPOTS_HARD_CAP = 5000;
/**
 * 词条匹配时，最多吞掉几个连续的分隔符。
 *
 * 只吞「词中间」的排版分隔符（空格/换行/短横/零宽字符）。给上限是为了
 * 不把相隔很远的两个字拼成词：`客户   名单`（三个空格）仍算同一个词，
 * 但 `客户</td></tr><tr><td>名单` 这种跨单元格的距离不该拼起来。
 */
const WORD_SEPARATOR_MAX = 3;
/** 法规引用判定的前后窗口（字）。 */
const LAW_WINDOW_CHARS = 40;
/** 法规引用的文本特征。 */
const LAW_PATTERN = /《[^》]{2,40}(法|条例|规定|办法|细则|决定|通知)》|第[一二三四五六七八九十百零〇\d]{1,6}条/;
/** 大范围扫描的并发数，与查重一致。 */
const SENSITIVE_CONCURRENCY = 8;
/**
 * 不再看类别的「一命中就判高」项：能直接反查到具体个人或账户的强标识。
 * 与《规则库编写规范》一致（身份证、银行卡属高危实体）。
 */
const SENSITIVE_HIGH_PII = ['身份证', '银行卡'];
/** payload 裁剪阈值。 */
const SENSITIVE_MAX_DOCS = 200;
const SENSITIVE_MAX_WORDS = 2000;
/** 全库扫描超过这个文档数就给耗时警告。 */
const SENSITIVE_WARN_DOCS = 5000;
/**
 * 全库扫描时每个分片最多扫几个主题。
 *
 * 全库有近 3000 个主题、数万篇正文，一次扫完实测要二十分钟以上（并发 8、
 * 每篇都要拉一次正文），而且超时会被中断、结果也大到没法用。
 *
 * 实测：200 主题 = 1136 篇 = 455 秒（每篇约 0.4 秒），太久了；
 * 取 50：每主题平均 5-6 篇，一片约 280 篇 ≈ 2 分钟，够快又能一次交付，
 * 全库约 59 片可以一段段推进。
 */
const SENSITIVE_TOPIC_CHUNK = 50;
/**
 * 语境复核：命中词当「定位锚点」，看它所在句子/附近有没有「具体内容」
 * （真实号码、凭证形态、结构化名单/字段等）。
 * 没有具体内容的命中只是空泛字面匹配，不计入定级。
 */
const EVIDENCE_SENTENCE_CHARS = 60;
const SENSITIVE_EMPTY_EVIDENCE = 'empty_evidence';
const SENSITIVE_EMPTY_EVIDENCE_LABEL = '空泛命中（缺具体内容）';
const LABELED_FIELD_RE = /(?:姓名|名称|公司|单位|联系人|电话|手机|邮箱|住址|地址|职位|职务|部门|身份证号?|银行卡号?|账号|账户|密码|密钥|Key|Secret|Token|网址|地址)\s*[:：]\s*\S{2,}/i;
// 表格行/成列的数据：至少两段以上被分隔符隔开的「值段」，段里要带数字——
// 纯文字堆叠（如「客户名单、供应商清单、定价策略」这种词条罗列）不算具体内容。
// 表格行/成列的数据：同一段里至少 2 个「值段」带数字（电话、编号、金额、日期、量级…），
// 段间以空格/逗号/分号/制表符/竖线分隔。纯文字堆叠（「客户名单、供应商清单、定价策略」）不算。
const DATA_ROW_RE = /(?:\d[^\s,，、;；|\t]{1,20}[\s,，、;；|\t]+[^\s,，、;；|\t\d]{1,12}[\s,，、;；|\t]*\d|\d[^\s,，、;；|\t]{1,20}[\s,，、;；|\t]+\d)/;
const CREDENTIAL_RE = /(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})/;
const ENV_CREDENTIAL_RE = /(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)\s*[:=]\s*\S{3,}/i;
const CN_CREDENTIAL_RE = /(?:数据库密码|root\s*密码|管理员密码|服务器密码|支付密码)\s*[:：=]?\s*[^\s，。；;]{3,}/i;
const URL_CREDENTIAL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s/]+@|:\/\/[^\s/]+:[^\s/]+@/i;
const MONEY_RE = /(?:\d[\d,]*(?:\.\d+)?\s*(?:万|亿|元))|(?:[¥￥$]\s*\d[\d,]*(?:\.\d+)?)|(?:\d{4,}\s*元)/;
const KEY_VALUE_RE = /\b[A-Za-z_][A-Za-z0-9_.-]{1,20}\s*[:=]\s*[^\s，。；;]{2,}/;

/** 文档列表单主题上限，与查重一致。 */
const SENSITIVE_DOC_LIST_SIZE = 10000;

// ---------------------------------------------------------------- 归一化与匹配

/**
 * 匹配前归一化：全角转半角、去掉零宽字符与多余空白、统一大小写。
 *
 * 只用于**匹配判断**，不用于展示——展示要保留原文位置，
 * 否则 offset 对不上原文，上下文会取错。
 * @param {string} text
 * @returns {string} 长度可能与原文不同，**不可用它算 offset**
 */
export function normalizeForMatch(text) {
  return String(text ?? '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .normalize('NFKC')
    .toLowerCase();
}

/**
 * 归一化但**保持长度不变**的版本，用于匹配后回算原文位置。
 *
 * 全角转半角在本项目的实际语料里是 1:1 的（Ａ→a、１→1），
 * 但 `normalize('NFKC')` 可能改变长度（例如 ㈱→(株)），
 * 所以这里先用 length 校验，不一致就退回原文，绝不拿错位的 offset 去切上下文。
 * @param {string} text
 * @returns {{text: string, aligned: boolean}}
 */
function normalizeAligned(text) {
  const raw = String(text ?? '');
  const out = normalizeForMatch(raw);
  return { text: out, aligned: out.length === raw.length };
}

/**
 * 匹配前**删掉词中间的分隔符**，并把紧凑串下标映射回原文下标。
 *
 * 为什么需要：词条匹配一直是原文逐字 indexOf，插一个空格就整类漏检——
 * 实测「客户 名单」「客户-名单」「客户\n名单」「客 户 名 单」全部 0 命中。
 * 这不是对抗性绕过，排版把词拆开是常态（表格换行、两端对齐、手工加空格）。
 *
 * 与 {@link compactNumbers} 的区别（两者**不能合并**）：
 *   · compactNumbers 只吞「数字与数字之间」的分隔符，因为它是给号码正则用的，
 *     若也吞中文之间的空格，`订单 编号` 会被拼成「订单编号」造出新词；
 *   · 本函数给**词表**用，吞掉的规则不同，见下。
 *
 * 吞掉的只限于「紧挨在两个非空白字符之间」的排版分隔符：
 *   · 空白：空格、不间断空格、全角空格、制表符
 *   · 零宽字符：\u200b-\u200d、\ufeff（复制粘贴常见）
 *   · 换行：\n、\r（表格单元格换行）
 *   · 短横与中点：-、－、—、–、·
 * 且最多连续 {@link WORD_SEPARATOR_MAX} 个，避免把相隔很远的两个词拼起来。
 * **首尾的分隔符一律保留**，否则 `客户 名单 技术` 里首尾空格被吞会让偏移整体左移、
 * 定位错位。
 *
 * @param {string} text
 * @returns {{text: string, map: number[]}} map[i] = 紧凑串第 i 个字符在原文的下标
 */
function compactWords(text) {
  const src = String(text ?? '');
  const out = [];
  /** map[i] = 紧凑串第 i 个字符在原文里的下标 */
  const map = [];
  const SEP_RE = /[\s\u00A0\u3000\u200b-\u200d\ufeff\-－—–·]/;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (!SEP_RE.test(ch)) {
      out.push(ch);
      map.push(i);
      continue;
    }
    // 分隔符：只有「左边已有非分隔字符、右边（跳过连续分隔符后）还有非分隔字符」
    // 才吞掉。首部与尾部的分隔符必须保留——它们是原文偏移的一部分。
    if (out.length === 0) {
      out.push(ch);
      map.push(i);
      continue;
    }
    let k = i;
    let run = 0;
    while (k < src.length && SEP_RE.test(src[k])) {
      k += 1;
      run += 1;
    }
    // 到末尾了（尾部全是分隔符）、或中间隔了太多分隔符：原样保留，不吞。
    if (k >= src.length || run > WORD_SEPARATOR_MAX) {
      out.push(ch);
      map.push(i);
      continue;
    }
    // 吞掉这一段分隔符，循环变量前进到下一个非分隔字符。
    i = k - 1;
  }
  return { text: out.join(''), map };
}

// ---------------------------------------------------------------- 规则集装配

/**
 * 把中文/英文类别写法归一成标准类别。
 *
 * 认不出来返回 null——调用方把它记进 unrecognized_types，
 * **不静默丢弃**：运营在规则库里写了个自创类别，用户必须能看见。
 * @param {string} raw
 * @returns {string|null}
 */
export function normalizeCategory(raw) {
  const key = String(raw ?? '').replace(/\s+/g, '');
  if (!key) return null;
  if (SENSITIVE_CATEGORY_META[key]) return key;
  for (const [code, aliases] of Object.entries(SENSITIVE_CATEGORY_ALIASES)) {
    if (aliases.some((alias) => alias === key)) return code;
  }
  return null;
}

/**
 * 判断一条规则内容是不是评分行（不是词条）。
 *
 * 规则库允许把评分表单独放一张表，但实测也会混进词表里
 * （「涉密文档 | 单次命中基础分 +60」在评分表里，而「XSS-DOM危险调用 |
 * 命中 eval/document.cookie 单次基础分 +35」形式又更杂）。
 * 这些行必须**先识别并排除出词表**，否则「单次命中基础分」自己会成为词条，
 * 每份规则库文档都会命中它自己。
 * @param {string} content
 * @returns {null|{kind:'base'|'threshold', value:number, extra?:number}}
 */
export function parseScoreRow(content) {
  const text = String(content ?? '').trim();
  if (!text) return null;
  // 判定顺序不能反：「单条命中≥70分直接判High」里也有「命中」二字与数字，
  // 先判基础分会把它误当类别分值。先阈值，再基础分。
  //
  // 1) 等级划分：总分≥80为High，60~79为Medium / 单条命中≥70分直接判High
  if (/等级划分|总分\s*[≥>]/.test(text)) {
    const high = /总分\s*[≥>]\s*(-?\d+)/.exec(text);
    const med = /(-?\d+)\s*[~～-]\s*(-?\d+)\s*为\s*medium/i.exec(text)
      || /[≥>]\s*(-?\d+)\s*为\s*medium/i.exec(text);
    if (high || med) {
      return {
        kind: 'threshold',
        value: high ? Number(high[1]) : Number(med[1]),
        extra: med && med[2] !== undefined ? Number(med[2]) : undefined,
      };
    }
  }
  const single = /单条(?:命中)?\s*[≥>]\s*(-?\d+)/.exec(text);
  if (single) return { kind: 'threshold', value: Number(single[1]) };
  // 2) 类别/正则单次命中基础分：「单次命中基础分 +60」「命中 eval 单次基础分 +35」
  const base = /单次(?:命中)?(?:基础)?分?\s*[+＋]\s*(-?\d+)/.exec(text);
  if (base) return { kind: 'base', value: Number(base[1]) };
  return null;
}

/**
 * 一个候选词要不要进词库。
 * @param {string} word
 * @returns {{keep: boolean, reason?: string}}
 */
export function classifyWord(word) {
  const w = String(word ?? '').trim();
  if (!w) return { keep: false, reason: TOO_SHORT_REASON };
  const len = [...w].length;
  if (len < SENSITIVE_MIN_WORD_CHARS) return { keep: false, reason: TOO_SHORT_REASON };
  if (len > SENSITIVE_MAX_WORD_CHARS) return { keep: false, reason: TOO_LONG_REASON };
  if (SENSITIVE_STOP_WORDS.has(w)) return { keep: false, reason: STOP_REASON };
  if (SENSITIVE_DESCRIPTIVE_SUFFIXES.some((suffix) => w.endsWith(suffix))) {
    return { keep: false, reason: SUFFIX_REASON };
  }
  // 整句（含标点或空白且很长）也按超长句处理。
  if (/[。；;]/.test(w)) return { keep: false, reason: TOO_LONG_REASON };
  return { keep: true };
}

/**
 * 解析一份规则文档的 md，产出词条与评分。
 *
 * @param {string} markdown
 * @param {{source?: string}} [opts]
 * @returns {{rules: Array<{word:string, category:string, score:number|null, source:string}>,
 *            scoreRows: Array<object>, dropped: Array<object>, tables: number}}
 */
export function parseRuleDocument(markdown, { source = 'rule_topic' } = {}) {
  const rules = [];
  const scoreRows = [];
  const dropped = [];
  const tables = extractMarkdownTables(markdown);

  for (const table of tables) {
    if (!table.length) continue;
    const header = table[0];
    if (!isRuleTable(header)) continue;
    for (const row of table.slice(1)) {
      const typeRaw = cellOf(header, row, '类型');
      const content = cellOf(header, row, '规则内容');
      if (!typeRaw && !content) continue;

      // 评分行先拦下来：它出现在词表里也不能当词条。
      const score = parseScoreRow(content);
      if (score) {
        scoreRows.push({
          raw_type: typeRaw,
          content,
          category: normalizeCategory(typeRaw),
          kind: score.kind,
          value: score.value,
          extra: score.extra,
          source,
        });
        continue;
      }

      const category = normalizeCategory(typeRaw);
      if (!category) {
        // 类别认不出来：词条整行跳过，但必须让用户看见是哪一行、哪个类别。
        dropped.push({
          word: content,
          raw_category: typeRaw,
          reason: 'unknown_category',
          source,
        });
        continue;
      }

      // 分值列（规范允许）：非负整数才认，认不出就当没填，继承类别分。
      const scoreCell = cellOf(header, row, '分值');
      const wordScore = /^\d+$/.test(scoreCell) ? Number(scoreCell) : null;

      for (const rawWord of content.split(/[、,，]/)) {
        const word = rawWord.trim();
        if (!word) continue;
        const verdict = classifyWord(word);
        if (!verdict.keep) {
          dropped.push({
            word,
            category,
            raw_category: typeRaw,
            reason: verdict.reason,
            source,
          });
          continue;
        }
        rules.push({ word, category, score: wordScore, source });
      }
    }
  }

  return { rules, scoreRows, dropped, tables: tables.length };
}

/**
 * 合并多份规则文档的解析结果。
 *
 * 裁决规则（与《规则库编写规范》一致）：
 *   · 词与语义线索取并集；
 *   · 同类同词保留**先出现**的词级分值；
 *   · 类别分/正则分/阈值冲突取**后出现**者（由调用方排好文档顺序再调本函数）。
 *
 * @param {Array<{doc_id:number, doc_name:string, parsed:object}>} docs 已按加载顺序排好
 * @returns {object} rule set
 */
export function mergeRuleSets(docs) {
  /** @type {Map<string, Map<string, object>>} category -> word -> entry */
  const byCategory = new Map();
  const dropped = [];
  const scoreRows = [];
  const warnings = [];
  const unrecognized = new Map();

  for (const doc of docs) {
    for (const item of doc.parsed.dropped) {
      dropped.push(item);
      if (item.reason === 'unknown_category') {
        const key = item.raw_category || '(空)';
        unrecognized.set(key, (unrecognized.get(key) || 0) + 1);
      }
    }
    for (const row of doc.parsed.scoreRows) scoreRows.push(row);
    for (const rule of doc.parsed.rules) {
      if (!byCategory.has(rule.category)) byCategory.set(rule.category, new Map());
      const bucket = byCategory.get(rule.category);
      if (bucket.has(rule.word)) {
        // 同类同词：保留首次的词级分值，来源标注两者。
        const exist = bucket.get(rule.word);
        exist.duplicate_sources.push(rule.source);
        continue;
      }
      bucket.set(rule.word, {
        word: rule.word,
        category: rule.category,
        score: rule.score,
        source: rule.source,
        duplicate_sources: [],
      });
    }
  }

  // 类别分/正则分：后出现的覆盖前面的。
  const categoryScores = {};
  const regexScores = {};
  const thresholds = {};
  for (const row of scoreRows) {
    if (row.kind === 'base') {
      if (row.category === 'PII') {
        // 「身份证」「银行卡」这类是正则项，不进词库，只配分值。
        const piiType = SENSITIVE_PII_TYPES.find((t) => String(row.raw_type).includes(t));
        if (piiType) regexScores[piiType] = row.value;
        continue;
      }
      if (row.category && row.category !== 'SEMANTIC') categoryScores[row.category] = row.value;
      continue;
    }
    if (row.kind === 'threshold') {
      // 规范：总分≥N 为 High；(M~K) 为 Medium 上限 = High 下限 − 1。
      thresholds.high = row.value;
      if (row.extra !== undefined) thresholds.medium = row.extra;
      else if (Number.isFinite(row.value)) thresholds.medium = row.value - 1;
    }
  }
  if (scoreRows.length) {
    // 同一批规则里有阈值就被记下来，但**不参与定级**（新口径），
    // 只作为 rule_set 的元信息如实呈现，避免用户以为阈值生效了。
    warnings.push(
      '规则库里的评分与阈值已解析，但本工具不按累加分判定风险等级（等级由命中的最重类别决定），这些数值仅供参考。',
    );
  }
  for (const [raw, count] of unrecognized) {
    warnings.push(`规则库里有 ${count} 条规则的类别「${raw}」无法识别，已跳过。可在外置配置里补别名。`);
  }

  const words = [];
  for (const bucket of byCategory.values()) for (const entry of bucket.values()) words.push(entry);

  return {
    words,
    by_category: Object.fromEntries([...byCategory.entries()].map(([cat, bucket]) => [cat, bucket.size])),
    category_scores: categoryScores,
    regex_scores: regexScores,
    thresholds,
    dropped,
    unrecognized_types: Object.fromEntries(unrecognized),
    warnings,
  };
}

/** 词表构建成匹配用的索引：按长度倒序，保证「客户名单」优先于「客户」。 */
function buildMatcher(words, { ignoreCase = true } = {}) {
  const sorted = [...words].sort((a, b) => [...b.word].length - [...a.word].length);
  const prepared = sorted.map((entry) => ({
    ...entry,
    needle: ignoreCase ? normalizeForMatch(entry.word) : String(entry.word),
  }));
  return { entries: prepared, ignoreCase };
}

// ---------------------------------------------------------------- 文档正文

/**
 * 取一篇文档的全部可比文本。
 *
 * 与查重的关键差异：**同一块的 content 与 html_content 都要扫**。
 * 实测表格块 content 只有半截、正文块 html_content 为空，两边都可能有词，
 * 只取其中一个必然漏词（查重那边用 pickChunkText 二选一，是因为它只需要
 * 一份代表文本算相似度；这里要的是「一个都不能漏」）。
 *
 * 也**不能直接用 `fetchDocChunks`**：它会丢掉短于 15 字的块（那是为查重
 * 定的阈值），而敏感词扫描里一个 3 字的块也可能就是全部内容。
 * 所以这里自己读 `/v1/doc/read`，一块不丢。
 *
 * @param {object} config
 * @param {number} docId
 * @returns {Promise<{blocks: Array<{chunk_id:number, order:number, texts:string[]}>, chunk_total:number, empty_blocks:number}>}
 */
async function extractDocText(config, docId) {
  const raw = await fetchRawChunks(config, docId);
  const blocks = [];
  let empty = 0;
  for (const [index, chunk] of raw.entries()) {
    const texts = [];
    const seen = new Set();
    for (const candidate of chunkTexts(chunk)) {
      const text = String(candidate ?? '').trim();
      const key = normalizeForMatch(text);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      texts.push(text);
    }
    if (!texts.length) {
      empty += 1;
      continue;
    }
    blocks.push({ chunk_id: Number(chunk?.chunk_id) || index, order: blocks.length, texts });
  }
  // raw 原样带出去：图片盲区判定要看块的 type 与各字段是否为空，
  // 而 blocks 只保留了「被扫的文本」，没有这些信息。
  return { blocks, chunk_total: raw.length, empty_blocks: empty, raw };
}

/**
 * 一个块里值得扫的全部文本。
 *
 * **要扫哪些字段、怎么去重，取决于这个块是不是表格**（实测踩过两次，改前必读）：
 *
 *   · 表格块：content 与 html_content **往往就是同一段 HTML**。
 *     两个都扫等于每个号码、每个词数两遍——实测投标文件里 9 个表格块
 *     因此把卡号算多了 30 处。表格块只取一份：html_content 完整时优先它，
 *     否则取 content。table_content 是它的镜像，只在前面都空时兜底。
 *
 *   · 正文块：content 是纯文本、html_content 通常为空；但**两者都可能有词**，
 *     所以都要扫（早年只取其一会漏词）。
 *
 *   · 图片块：`content` 通常是空的，真正的内容在 **`description` / `summary`** 里。
 *     这两个字段由服务端在文档入库时写入（主题开启摘要模式时才有），
 *     对图片 OCR / 视觉模型识别出的文字就是**我们唯一能拿到的文本**。
 *     实测（doc 140881，开了摘要的论文 PDF）：14 个 image 块的 content 长度
 *     只有 76–275，而 description 有 464–725 字，summary 也有 118–207 字；
 *     不扫它们等于把整篇文档的图全跳过。反过来，主题没开摘要时两者都是空的，
 *     这时图片块会落到 empty_blocks 里，由调用方记进图片盲区。
 *
 * 调用方会按内容做一次去重，这里也尽量不产出重复文本。
 */
function chunkTexts(chunk) {
  const out = [];
  const content = typeof chunk?.content === 'string' ? chunk.content : '';
  const rawHtml = typeof chunk?.html_content === 'string' ? chunk.html_content : '';
  const rawTable = typeof chunk?.table_content === 'string' ? chunk.table_content : '';
  const html = rawHtml.trim() ? htmlToText(rawHtml) : '';
  const table = rawTable.trim() ? htmlToText(rawTable) : '';
  const isTable = String(chunk?.type || '') === 'table';
  // 图片/图表块的识别文本：服务端写入的图片描述与摘要。
  // 与 content 一样按纯文本对待（不经过 htmlToText，它们本身就是自然语言）。
  const desc = typeof chunk?.description === 'string' ? chunk.description : '';
  const summary = typeof chunk?.summary === 'string' ? chunk.summary : '';

  if (isTable) {
    // 表格：只留一份完整文本。html_content 是原始 HTML，信息最全。
    if (html.trim()) out.push(html);
    else if (table.trim()) out.push(table);
    else if (content.trim()) out.push(htmlToText(content));
    const full = typeof chunk?.full_content === 'string' ? chunk.full_content : '';
    if (full.trim() && !out.length) out.push(full);
    // 表格截图同样可能带描述（摘要模式下服务端会写），补上。
    if (desc.trim()) out.push(desc);
    if (summary.trim()) out.push(summary);
    if (!out.length) {
      const picked = pickChunkText(chunk);
      if (picked?.text) out.push(picked.text);
    }
    return out;
  }

  // 正文：content 与 html_content 都可能带词，两个都要。
  if (content.trim()) out.push(content);
  if (html.trim()) out.push(html);
  if (table.trim()) out.push(table);
  const full = typeof chunk?.full_content === 'string' ? chunk.full_content : '';
  if (full.trim()) out.push(full);
  // 图片块：content 往往是空占位，图片里的文字只存在于 description / summary。
  // 正文块上这两个字段一般也是空的，所以无条件补不会引入重复。
  if (desc.trim()) out.push(desc);
  if (summary.trim()) out.push(summary);
  // 全都为空时再退回查重的选文逻辑（它认识最后几种变体）。
  if (!out.length) {
    const picked = pickChunkText(chunk);
    if (picked?.text) out.push(picked.text);
  }
  return out;
}

/**
 * 读一篇文档的原始 chunk 数组，不做任何长度过滤。
 *
 * 与查重 `fetchDocChunks` 的区别只有一条：**不按 15 字阈值丢块**。
 * 错误分层与它保持一致，方便调用方统一处理。
 *
 * @param {object} config
 * @param {number} docId
 * @returns {Promise<Array<object>>}
 */
async function fetchRawChunks(config, docId) {
  const base = String(config.docchain_url).replace(/\/+$/, '');
  let res;
  try {
    res = await fetch(`${base}/v1/doc/read?doc_id=${encodeURIComponent(docId)}&read_format=json`, {
      headers: config.docchain_api_key ? { 'X-Api-Key': config.docchain_api_key } : {},
    });
  } catch (error) {
    throw new ToolError('SERVER_ERROR', `读取文档 ${docId} 正文失败（${error?.message ?? error}）`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new ToolError('NO_PERMISSION', `无权限读取文档 ${docId} 的正文`);
  }
  // 空文档/未转换完成在服务端表现为 5xx，对「读正文」这个动作等价于没内容。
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
  return Array.isArray(payload?.chunks) ? payload.chunks : [];
}

// ---------------------------------------------------------------- 匹配与脱敏

/**
 * 词条**原样显示**，不再打星。
 *
 * 早先是「首字 + 星号 + 末字」，实测反馈看不懂：`数****单` 到底是「数据接口清单」
 * 还是「数据库连接串」？用户看到掩码词根本无法判断要不要处理，而处置恰恰要求
 * 先看清楚命中了什么。
 *
 * 为什么词条可以明文、号码必须掩码（两者风险性质不同）：
 *   · 词条是**词库里的通用业务名词**（客户名单 / 技术方案 / 境外博彩代理）。
 *     知道「这篇文档里出现了这几个字」本身不泄露任何人的隐私；
 *   · 号码是**真实个人信息**（身份证 / 银行卡 / 手机号）。报告一旦被转发，
 *     泄露的是他人隐私，且不可撤回。
 * 所以这里保留函数、但直接返回原文，号码仍走 {@link maskNumber}。
 *
 * 保留函数而不是删掉：调用点有十几处，保留单点便于将来若要恢复可逆掩码只改这一处。
 * @param {string} word
 */
export function maskWord(word) {
  return String(word ?? '');
}

/**
 * 号码类命中只保留结构性首尾，中间全遮。
 * @param {string} value
 */
export function maskNumber(value) {
  const s = String(value ?? '');
  if (s.length <= 6) return '*'.repeat(s.length);
  return `${s.slice(0, 4)}${'*'.repeat(Math.max(4, s.length - 8))}${s.slice(-4)}`;
}

/**
 * 取命中词前后的脱敏骨架。
 *
 * **上下文里的其它敏感词与号码也必须掩码**。实测踩过两次：
 * 一次是相邻字里正好是另一个规则词（「算法参数表」「网络赌」「做任务返利」），
 * 一次是号码根本没被当词表处理（窗口里直接露出 13870996431）——
 * 相邻字里正好是另一个规则词（「算法参数表」「网络赌」「做任务返利」），
 * 都等于绕过了脱敏红线。所以这里拿到骨架后再跑两遍：先词表，再号码。
 *
 * @param {string} text 全文
 * @param {number} start 命中起点
 * @param {number} end 命中终点
 * @param {Array<object>} matcherEntries 词表（可能为空）
 * @returns {{head: string, tail: string}}
 */
function contextAround(text, start, end) {
  const src = String(text ?? '');
  const chars = [...src];
  let headStart = Math.max(0, start - CONTEXT_CHARS);
  let tailEnd = Math.min(chars.length, end + CONTEXT_CHARS);

  // 向句子边界对齐：固定 12 字切出来的窗口经常从半个词、半个数字开始
  // （实测「…按本通知要求，请」/「案」「奖金调整通知」…），读起来像被生硬截断。
  // 先在窗口外一点点范围内找句读，找到了就把边界推过去；
  // 找不到就保留原窗口（宁可截断，也不能无限外扩把整段拖进来）。
  const SENTENCE_BREAK = /[。；！？\n\r]|[.!?;](?=\s|$)/;
  // 头部：从 headStart 往前找最近的句读，最多再退 ALIGN_LOOKBACK 字
  const lookback = Math.max(0, headStart - CONTEXT_ALIGN_LOOKBACK);
  for (let i = headStart - 1; i >= lookback; i -= 1) {
    if (SENTENCE_BREAK.test(chars[i])) {
      headStart = i + 1;
      break;
    }
  }
  // 尾部：从 tailEnd 往后找最近的句读，最多再进 ALIGN_LOOKAHEAD 字
  const lookahead = Math.min(chars.length, tailEnd + CONTEXT_ALIGN_LOOKAHEAD);
  for (let i = tailEnd; i < lookahead; i += 1) {
    if (SENTENCE_BREAK.test(chars[i])) {
      tailEnd = i + 1;
      break;
    }
  }

  const head = chars.slice(headStart, start).join('');
  const tail = chars.slice(end, tailEnd).join('');
  return {
    head: maskOtherWords(head).trim(),
    tail: maskOtherWords(tail).trim(),
  };
}

/**
 * 窗口文本的后处理：词条现在明文显示，所以只剩「号码要掩码」这一件事。
 *
 * 词条不再需要替换（{@link maskWord} 直接返回原文），旧实现对每个词做
 * indexOf + slice 重建字符串，词条明文后等于原地转圈，纯属浪费。
 * 保留这个函数是为了留下「窗口只处理号码」这一处单点，别再有人往这里加掩码逻辑。
 */
function maskOtherWords(window) {
  if (!window) return window;
  return maskPiiInWindow(window);
}

/**
 * 把窗口里的号码类命中一并掩码。
 *
 * 词表管不到号码（号码是正则识别的），漏掉这一点就等于：命中的那个词打了码，
 * 隔壁的手机号却原样印在报告里。实测出现过。
 */
function maskPiiInWindow(window) {
  let out = window;
  for (const spec of PII_PATTERNS) {
    const re = new RegExp(spec.pattern.source, spec.pattern.flags);
    out = out.replace(re, (full, captured) => {
      const value = captured ?? full;
      if (spec.validate && !spec.validate(value)) return full;
      return full.replace(value, maskNumber(value));
    });
  }
  return out;
}

/**
 * 在命中词所在的语境里找『具体内容』——判定这次命中是真实内容还是空泛字面匹配。
 *
 * 这是一个通用规则，对所有词条生效、不针对某个词。判据全部是形态识别（拿不准一律放行）：
 *   · 真实标识：身份证/银行卡/手机号/邮箱/护照/港澳通行证/统一社会信用代码/固定电话/车牌/QQ/微信
 *     —— 走已有 PII 正则并自带校验位，校验不过的不算；
 *   · 凭证形态：电子邮箱、URL、带密钥前缀的串、prefix: value 形态的密钥/口令；
 *   · 带字段名的值：姓名/电话/邮箱/住址/账号/密码/密钥 等后跟非空值；
 *   · 结构化数据：表格行（含分隔符的数据）、多字段并列、金额；
 *   · 密集号串：连续出现多组数字块（表格里的名单、量级数据）。
 *
 * 没有以上任何形态 = 只是词本身出现了（被提及/被讨论/被标注密级），标记为空泛命中，不计入定级。
 *
 * 窗口只取词所在句及前后一小段，不拿整篇文档来判：同一篇里别处的真实号码
 * 不能证明这个词旁边就有具体内容，所以必须按命中位置判。
 *
 * @param {string} text 原文
 * @param {number} start 命中词起始下标（原文）
 * @param {number} end 命中词结束下标（原文）
 * @returns {{evidence: boolean, kinds: string[]}}
 */
function detectEvidence(text, start, end) {
  const src = String(text ?? '');
  if (!src) return { evidence: false, kinds: [] };
  const s = Math.max(0, Number.isFinite(start) ? start : 0);
  const e = Math.min(src.length, Number.isFinite(end) ? end : s);
  // 词所在句：向前后扩到句读/换行，再各留一点余量（短句能带上旁边的字段或值）
  const SENTENCE_BREAK = /[\u3002\uff1b\uff01\uff1f\n\r;!?]/;
  let sentStart = s;
  let sentEnd = e;
  let guard = 0;
  while (sentStart > 0 && (s - sentStart) < EVIDENCE_SENTENCE_CHARS && guard < 1000) {
    if (SENTENCE_BREAK.test(src[sentStart - 1])) break;
    sentStart -= 1; guard += 1;
  }
  guard = 0;
  while (sentEnd < src.length && (sentEnd - e) < EVIDENCE_SENTENCE_CHARS && guard < 1000) {
    if (SENTENCE_BREAK.test(src[sentEnd])) break;
    sentEnd += 1; guard += 1;
  }
  // 严格按句边界切（不外扩）：同一篇别处的号码不能证明这个词有内容，
  // 只有这句里出现了具体内容才算。
  const window = src.slice(sentStart, sentEnd);

  const kinds = [];

  // 1) 真实个人标识 —— 走已有 PII 正则并自带校验位（正则自带边界，校验不过不算）
  let idCard = false;
  let otherPii = false;
  for (const spec of PII_PATTERNS) {
    const re = new RegExp(spec.pattern.source, spec.pattern.flags);
    let m;
    while ((m = re.exec(window)) !== null) {
      const value = m[1] ?? m[0];
      if (spec.validate && !spec.validate(value)) continue;
      if (spec.type === '身份证' || spec.type === '银行卡') idCard = true;
      else otherPii = true;
      if (idCard && otherPii) break;
    }
    if (idCard && otherPii) break;
  }
  if (idCard) kinds.push('强标识');
  if (otherPii) kinds.push('号码');

  // 2) 凭证形态
  if (CREDENTIAL_RE.test(window)) kinds.push('密钥串');
  if (ENV_CREDENTIAL_RE.test(window)) kinds.push('环境变量凭据');
  if (CN_CREDENTIAL_RE.test(window)) kinds.push('中文凭据');
  if (URL_CREDENTIAL_RE.test(window)) kinds.push('URL凭据');
  if (MONEY_RE.test(window)) kinds.push('金额');
  if (LABELED_FIELD_RE.test(window)) kinds.push('字段名');
  if (DATA_ROW_RE.test(window)) kinds.push('表格行');

  // 3) 密度：同一小窗口里出现多组数字（名单/量级数据的形态）。
  //    数字块长度 >= 2 才算，避免把版本号、年份当数据；至少 2 组才成密度。
  if (!idCard && !otherPii) {
    const nums = window.match(/\d{2,}/g) || [];
    if (nums.length >= 2) kinds.push('密集号码');
  }
  // 4) 键值对形态（英文或数字键 + 冒号/等号 + 值）
  if (KEY_VALUE_RE.test(window)) {
    const kv = window.match(new RegExp(KEY_VALUE_RE.source, 'gi')) || [];
    if (kv.length >= 1) kinds.push('键值对');
  }

  // 把 kinds 去重
  const uniq = [...new Set(kinds)];
  return { evidence: uniq.length > 0, kinds: uniq };
}
/** 判断这段上下文是不是在引法规条文。 */
function looksLikeLawCitation(text, start, end) {
  const window = String(text ?? '').slice(
    Math.max(0, start - LAW_WINDOW_CHARS),
    Math.min(String(text ?? '').length, end + LAW_WINDOW_CHARS),
  );
  return LAW_PATTERN.test(window);
}

/**
 * 号码内部最多允许吞掉的连续分隔符个数。
 * 取 2：够覆盖 `6222  0212`（手误多打一个空格）、`1101-0119-9003` 这类写法，
 * 又不会把"数字段 + 较宽空隙 + 数字段"的表格排版拼成假号码。
 */
const PII_SEPARATOR_MAX = 2;

/**
 * 号码紧凑化：删掉**号码内部**的分隔符，并带回原文下标映射。
 *
 * 为什么必须做：真实文档里的号码几乎都是分段的——
 *   · 银行卡：`6222 0212 3456 7890`（四位一组，教科书式排版）
 *   · 身份证：`1101 0119 9003 0745 12`
 *   · 手机号：`138 0013 8000`、`138-0013-8000`
 *   · 视觉模型转述图片时也会原样保留图上的空格（实测三个模型全部如此）
 *
 * 直接在原文上跑正则，这些号码**一个都匹配不到**——不是漏几个，是整类漏检。
 * 所以先产出一份"只剩连续数字"的紧凑串给 PII 正则用，再用 map 把紧凑串的
 * 每个下标映射回原文下标；命中之后仍然能在原文里定位、切上下文。
 *
 * 只删分隔符、不删其它字符，也不合并相隔很远的两段数字：
 * 允许删的只有紧跟在数字之间（或数字与数字块之间）的空格、短横、点、
 * 不间断空格等排版分隔符，最多连续 {@link PII_SEPARATOR_MAX} 个。
 * 这样 `订单 2024 编号 8891` 不会被拼成 `20248891` 误判成号码。
 *
 * @param {string} text
 * @returns {{text: string, map: number[]}}
 */
export function compactNumbers(text) {
  const src = String(text ?? '');
  const out = [];
  /** map[i] = 紧凑串第 i 个字符在原文里的下标 */
  const map = [];
  const sep = /[\s\u00A0\u3000\-－—–.·]/;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (!sep.test(ch)) {
      out.push(ch);
      map.push(i);
      continue;
    }
    // 分隔符：只有"左边是数字、右边（跳过连续分隔符后）也是数字"才吞掉。
    if (out.length === 0 || !/[0-9]/.test(out[out.length - 1])) {
      out.push(ch);
      map.push(i);
      continue;
    }
    let k = i;
    let run = 0;
    while (k < src.length && sep.test(src[k])) {
      k += 1;
      run += 1;
    }
    // 连续分隔符太多就当作正常排版（不是号码），原样保留。
    if (run > PII_SEPARATOR_MAX || k >= src.length || !/[0-9]/.test(src[k])) {
      out.push(ch);
      map.push(i);
      continue;
    }
    i = k - 1; // 吞掉这一整段分隔符
  }
  return { text: out.join(''), map };
}

/** PII 正则表。命中值一律走 maskNumber，不进上下文。 */
export const PII_PATTERNS = [
  {
    type: '身份证',
    // 18 位（末位可为 X）与 15 位老号。前后不能紧邻字母数字，避免误配长串。
    pattern: /(?<![0-9A-Za-z])([1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])(?![0-9A-Za-z])/g,
    validate: validateIdCard,
  },
  {
    type: '银行卡',
    pattern: /(?<![0-9])((?:62|4|5[1-5])\d{13,17})(?![0-9])/g,
    validate: (value) => luhn(value),
  },
  {
    type: '手机号',
    pattern: /(?<![0-9])(1[3-9]\d{9})(?![0-9])/g,
    validate: null,
  },
  {
    type: '邮箱',
    pattern: /(?<![0-9A-Za-z._%+-])([0-9A-Za-z._%+-]+@[0-9A-Za-z.-]+\.[A-Za-z]{2,})(?![0-9A-Za-z])/g,
    validate: null,
  },
  {
    type: '护照',
    pattern: /(?<![0-9A-Za-z])([EGH]\d{8})(?![0-9A-Za-z])/g,
    validate: null,
  },
  {
    // 港澳通行证：C + 8 位数字（2014 年后新式）。
    // 旧式「C1234567(9)」这种带括号校验位的写法常见于表格，这里只认新式连续写法，
    // 避免把「C12345678」这类业务编号误判。
    type: '港澳通行证',
    pattern: /(?<![0-9A-Za-z])[Cc](\d{8})(?![0-9A-Za-z])/g,
    validate: null,
  },
  {
    // 统一社会信用代码：18 位，机构标识（企业身份证）。
    // 结构：1 位登记管理部门 + 1 位机构类别 + 6 位行政区划 + 9 位主体标识 + 1 位校验。
    // 字符集去掉 I O Z S V（GB 32100-2015 明确规定这五个字母不用）。
    // 校验位用标准加权算法（见 validCreditCode），不做校验会把大量
    // 等长的订单号、项目编号误判成信用代码。
    type: '统一社会信用代码',
    pattern: /(?<![0-9A-Za-z])([0-9A-HJ-NPQRTUWXY]{2}\d{6}[0-9A-HJ-NPQRTUWXY]{10})(?![0-9A-Za-z])/g,
    validate: validCreditCode,
  },
  {
    // 固定电话：区号(3-4位) + 号码(7-8位)，落在压缩后的纯数字串上。
    // 真实文档里 `010-62345678`、`0571 88889999` 都是常见写法，
    // compactNumbers 已把中间的分隔符压掉，这里匹配纯数字即可。
    //
    // 必须做区号白名单校验：只按形状匹配会把 `2024012345`、
    // `2024-1234567`（日期+编号）这类长数字串误认成固话。
    type: '固定电话',
    pattern: /(?<![0-9])(0(?:10|2\d|[3-9]\d{2})[2-9]\d{6,7})(?![0-9])/g,
    validate: validLandline,
  },
  {
    // QQ 号：5-11 位纯数字。
    // 必须带上下文才算——裸数字串无法和订单号、金额、编号区分，
    // 所以只在前面出现「QQ / QQ号 / q q」时才成立。
    //
    // 分隔符用 `[\s:：号]*` 而不是 `[:：号]?`：后者在「QQ号：123」里
    // 匹配掉「号」之后，后面的「：」没人消费，整条就失配了（实测踩到）。
    type: 'QQ号',
    pattern: /(?<=(?:QQ|Qq|qq|q q|Q Q)[\s:：号]*)([1-9]\d{4,10})(?![0-9])/g,
    validate: null,
  },
  {
    // 微信号：wxid_ 开头的原始 ID，或「微信号：xxx」后跟自定义 ID。
    // 自定义 ID 允许 6-20 位字母数字下划线短横。
    // 分隔符同样用 `*` 循环，理由见上面 QQ 号那条注释。
    type: '微信号',
    pattern: /(?<=(?:微信号|微信|WeChat|wechat)[\s:：号]*)([A-Za-z][-_A-Za-z0-9]{5,19})(?![0-9A-Za-z_-])|(?<![0-9A-Za-z])(wxid_[A-Za-z0-9]{6,})/g,
    validate: null,
  },
  {
    type: '车牌',
    pattern: /(?<![\u4e00-\u9fa5A-Za-z0-9])([京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼使领][A-HJ-NP-Z][A-HJ-NP-Z0-9]{5,6})(?![\u4e00-\u9fa5A-Za-z0-9])/g,
    validate: null,
  },
];

/** 全部内置号码类型（与 PII_PATTERNS 一一对应）。 */
export const PII_TYPES = PII_PATTERNS.map((spec) => spec.type);

/** Luhn 校验，银行卡必须过。 */
export function luhn(value) {
  const s = String(value ?? '');
  if (!/^\d{12,19}$/.test(s)) return false;
  let sum = 0;
  let dbl = false;
  for (let i = s.length - 1; i >= 0; i -= 1) {
    let d = s.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

/**
 * 固定电话区号白名单校验。
 *
 * 只按形状（区号 + 号码）匹配远远不够：`2024012345`、`2024-1234567`、
 * `0101234567`（10 位纯编号）都会满足形状，但它们是日期、编号，不是电话。
 * 所以额外要求区号落在真实分配段里：
 *   · 010  北京（惟一的 3 位区号）
 *   · 02x  上海 021 / 天津 022 / 重庆 023 / 沈阳 024 / 南京 025 / 武汉 027 /
 *          成都 028 / 西安 029
 *   · 0[3-9]xx 其余地级市（区号首位 3-9，第二位不限）
 * @param {string} value 压缩后的纯数字串（形如 01062345678）
 */
export function validLandline(value) {
  const s = String(value ?? '');
  // 3 位区号 + 8 位码 = 11 位；4 位区号 + 7 位码 = 11 位。
  // 也接受 4 位区号 + 8 位码 = 12 位（部分地方号码扩容过）。
  if (s.length !== 11 && s.length !== 12) return false;
  if (!/^0\d+$/.test(s)) return false;
  // 3 位区号只有 010。
  if (s.startsWith('010')) {
    const rest = s.slice(3);
    return rest.length >= 8 && /^[2-9]/.test(rest);
  }
  // 4 位区号：0 + 2/3/.../9 开头。
  if (!/^0[2-9]\d{2}/.test(s)) return false;
  const rest = s.slice(4);
  return (rest.length === 7 || rest.length === 8) && /^[2-9]/.test(rest);
}

/**
 * 统一社会信用代码校验位（GB 32100-2015）。
 *
 * 不做校验的话，任何 18 位「两位字母 + 六位数字 + 十位码」的串都会命中，
 * 实测订单号、项目编号很容易满足这个形状，误报率极高。
 * @param {string} value 18 位代码
 */
export function validCreditCode(value) {
  const s = String(value ?? '').toUpperCase();
  if (!/^[0-9A-HJ-NPQRTUWXY]{18}$/.test(s)) return false;
  const chars = '0123456789ABCDEFGHJKLMNPQRTUWXY';
  const weights = [1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28];
  let sum = 0;
  for (let i = 0; i < 17; i += 1) {
    const idx = chars.indexOf(s[i]);
    if (idx < 0) return false;
    sum += idx * weights[i];
  }
  const check = (31 - (sum % 31)) % 31;
  return chars[check] === s[17];
}

/** 身份证校验位（GB 11643-1999）。 */
export function validateIdCard(value) {
  // 必须先取原文大写：匹配走的是归一化后的小写文本，末位 X 会变成 x，
  // 直接和 CheckCode 里的 'X' 比会把合法号码判成非法（实测踩过）。
  const s = String(value ?? '').trim().toUpperCase();
  if (s.length === 15) return /^\d{15}$/.test(s);
  if (s.length !== 18) return false;
  // 号码本身只接受数字或末位 X，避免把基建项目代码一类的串当身份证。
  if (!/^\d{17}[\dX]$/.test(s)) return false;
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const checkCodes = '10X98765432';
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += Number(s[i]) * weights[i];
  return checkCodes[sum % 11] === s[17];
}

/**
 * 构造一个校验位正确的 18 位身份证号（用于测试与自检）。
 * 只生成号码结构，不代表真实存在的证件。
 * @param {{area?: string, birthday?: string, seq?: string}} opts
 */
export function buildIdCard({ area = '110101', birthday = '19900307', seq = '775' } = {}) {
  const body = `${area}${birthday}${seq}`;
  if (!/^\d{17}$/.test(body)) throw new Error('身份证前 17 位必须是数字');
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const checkCodes = '10X98765432';
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += Number(body[i]) * weights[i];
  return body + checkCodes[sum % 11];
}

/**
 * 扫一段文本，返回命中明细。
 *
 * 一个位置只记一次：多词互相包含时（客户名单 / 名单）长词优先，
 * 短词若落在已被长词覆盖的区间内就跳过，否则同一句会被算两次。
 *
 * @param {string} text
 * @param {object} matcher buildMatcher 的产物
 * @param {{piiRegexScores?: object, piiEnabled?: boolean}} [opts]
 * @returns {Array<object>}
 */
export function matchText(text, matcher, opts = {}) {
  const raw = String(text ?? '');
  if (!raw) return [];
  const { text: normalized, aligned: normalizedAligned } = matcher.ignoreCase === false
    ? { text: raw, aligned: true }
    : normalizeAligned(raw);
  // 再压掉词中间的分隔符，让「客户 名单」「客户-名单」「客户\n名单」也能命中。
  //
  // 两步分开做、而不是合并进 normalizeAligned：
  //   · normalizeAligned 保证「长度 1:1」时才 aligned，它的语义是「下标可直接复用」；
  //   · 压缩会**改变长度**，必须靠 map 换算，语义不同，混在一起会破坏前者。
  // 压缩只能在归一化之后做，否则全角空格（\u3000）会被 NFKC 提前转成半角，
  // 与原文下标对不上。
  const { text: haystack, map: wordMap } = compactWords(normalized);
  // 只要压缩真的删了字符，haystack 的下标就不再等于原文下标，必须走 map。
  // 用一个可判定的标志代替原来的 aligned：完全没有分隔符时（绝大多数纯文本），
  // haystack 与 normalized 逐字相同、下标可直用，省掉 map 查找。
  const compacted = haystack.length !== normalized.length;
  // 原文下标还原：normalized 与原文等长（normalizedAligned）时，
  // normalized 下标 == 原文下标；否则退回「不给定位」，与改动前行为一致。
  const toRawStart = compacted
    ? (idx) => (normalizedAligned ? wordMap[idx] : -1)
    : (idx) => (normalizedAligned ? idx : -1);
  // 回算原文位置的换算表：normalizeAligned 的 text 已是原文的子集（长度相同），
  // 归一化后每个 code unit 都能在下标 i 处取回原文（大小写/全半角都是 1:1）。
  // 不建立这张表就会出现「切上下文时按归一化串取、却又用原文切片」的错位。
  const hits = [];
  /** 已被更长词覆盖的区间 */
  const taken = [];

  for (const entry of matcher.entries) {
    const needle = entry.needle;
    if (!needle) continue;
    let from = 0;
    let count = 0;
    let firstIndex = -1;
    // 语境复核计数：这个词在本段里有多少处带『具体内容』，多少处没有。
    let evidenceCount = 0;
    let emptyCount = 0;
    for (;;) {
      const at = haystack.indexOf(needle, from);
      if (at < 0) break;
      from = at + needle.length;
      // 起点换算回原文下标。压缩过就用 map，没压缩就是同一个下标。
      // 归一化改变过长度时 toRawStart 会返回 -1，表示「只计数、不给定位」。
      const start = toRawStart(at);
      const located = start >= 0;
      // 终点要按**原文**跨度算：压缩掉分隔符后，原文里的词比 needle 更长
      // （「客户 名单」在紧凑串里是 4 个字，原文里占 5 个）。
      // 用紧凑串的 needle.length 直接加会切掉尾巴，上下文少半个字。
      const end = located
        ? toRawStart(at + needle.length - 1) + 1
        : -1;
      if (located) {
        const covered = taken.some(([s, e]) => start >= s && end <= e);
        if (covered) continue;
        taken.push([start, end]);
      }
      count += 1;
      if (firstIndex < 0) firstIndex = at;
      // 定位不到（NFKC 改变长度）时没法复核命中附近的语境：不把它当『有具体内容』
      // 参与定级（默认放行会把没查到的当成查到了）；只作空泛命中列出来给人工判断。
      if (!located) emptyCount += 1;
      if (count <= MAX_SPOTS_PER_WORD && located) {
        // 归一化串与原文长度一致（normalizeAligned 已校验），下标可直接复用；
        // 判法规引用用原串取窗口，避免大小写归一影响《》《》判定。
        const ctx = contextAround(raw, start, end);
        const ev = detectEvidence(raw, start, end);
        if (ev.evidence) evidenceCount += 1; else emptyCount += 1;
        hits.push({
          kind: 'word',
          word: entry.word,
          category: entry.category,
          source: entry.source,
          offset: start,
          context_head: ctx.head,
          context_tail: ctx.tail,
          law_citation: looksLikeLawCitation(raw, start, end),
          evidence: ev.evidence,
          evidence_kinds: ev.kinds,
        });
      }
    }
    if (count > 0) {
      hits.push({
        kind: 'word_summary',
        word: entry.word,
        category: entry.category,
        source: entry.source,
        count,
        evidence_count: evidenceCount,
        empty_count: emptyCount,
        // 与 offset 同口径，必须是**原文**下标；定位不了就给 -1，
        // 不能把紧凑串下标混进来，否则调用方按它切原文会切错。
        first_offset: firstIndex < 0 ? -1 : toRawStart(firstIndex),
        spots_listed: Math.min(count, MAX_SPOTS_PER_WORD),
      });
    }
  }

  if (opts.piiEnabled !== false) {
    // 勾选的内置号码类型：不传 = 全部 11 类（内置全量行为）；传数组 = 只扫这些类型。
    // 空数组 = 一类都不扫（用户只勾了词、没勾任何号码）。
    const wantedTypes = Array.isArray(opts.piiTypes) ? opts.piiTypes : null;
    // 先把所有类型扫出来，再按**位置**去重：一个 18 位号既像身份证又像银行卡，
    // 两条规则都会命中同一个位置。不去重就会把同一份内容算两次
    // （实测投标文件里 3 个 18 位号被同时算成身份证和银行卡，
    //   报告上的「银行卡 99 处」里混着身份证）。
    //
    // 号码一律在 **紧凑化文本** 上匹配（见 compactNumbers）。真实文档里
    // 卡号、身份证号普遍带空格/短横分段——`6222 0212 3456 7890`、`1101 0119 9003 0745 12`。
    // 直接在原文上跑正则，这类号码**一个都匹配不到**（实测视觉模型转述出来的号码
    // 原样保留了分段空格，纯文本层面的固定电话分段、卡号分组也一样会漏）。
    // 紧凑化只删"号码内部的分隔符"，并带回原文下标映射，命中仍能落回原文位置。
    const { text: piiText, map: piiMap } = compactNumbers(raw);
    const occurrences = [];
    for (const spec of PII_PATTERNS) {
      if (wantedTypes && !wantedTypes.includes(spec.type)) continue;
      const re = new RegExp(spec.pattern.source, spec.pattern.flags);
      let m;
      while ((m = re.exec(piiText)) !== null) {
        const value = m[1] ?? m[0];
        if (spec.validate && !spec.validate(value)) continue;
        // 落回原文区间：紧凑串的下标经 piiMap 换回原文下标，
        // 这样同一个号码在原文里的真实跨度（含分隔符）才是去重依据。
        const rawStart = piiMap[m.index] ?? m.index;
        const rawEnd = (piiMap[m.index + value.length - 1] ?? m.index + value.length - 1) + 1;
        occurrences.push({
          start: rawStart,
          end: rawEnd,
          type: spec.type,
          value,
          // 校验位通过的类型优先：身份证有 GB 11643 校验，比「看起来像卡号」可靠得多。
          rank: spec.validate ? 2 : 1,
        });
      }
    }
    // 同一区间只保留最可信的一种类型。
    const claimed = new Map();
    for (const item of occurrences) {
      // 去重键用**号码本身**而不是区间：同一个号码在原文里可能因分行、
      // 不同分隔方式出现，区间不同但号码相同，仍应只算一次。
      const key = item.value.toUpperCase();
      const exist = claimed.get(key);
      if (!exist || item.rank > exist.rank) claimed.set(key, item);
    }
    const byType = new Map();
    for (const item of claimed.values()) {
      if (!byType.has(item.type)) byType.set(item.type, { count: 0, first: null, items: [] });
      const bucket = byType.get(item.type);
      bucket.count += 1;
      const masked = maskNumber(item.value);
      if (!bucket.first) bucket.first = { offset: item.start, masked };
      // 按 offset 排序，报告里「命中位置」按出现顺序列。
      bucket.items.push({ start: item.start, end: item.end, masked });
    }
    for (const bucket of byType.values()) bucket.items.sort((a, b) => a.start - b.start);
    for (const [type, bucket] of byType) {
      hits.push({
        kind: 'pii',
        category: 'PII',
        pii_type: type,
        source: 'regex',
        count: bucket.count,
        first_masked: bucket.first ? bucket.first.masked : '',
        spots_listed: Math.min(bucket.count, MAX_SPOTS_PER_WORD),
        // 每处号码/邮箱都带真实位置（块内偏移 + 前后文），供报告「命中位置」列使用。
        spots: bucket.items.map((item) => {
          const ctx = contextAround(raw, item.start, item.end);
          return {
            masked: item.masked,
            offset: item.start,
            context_head: ctx.head,
            context_tail: ctx.tail,
          };
        }),
      });
    }
  }

  return hits;
}

/** 把逐块命中汇总成一篇文档的结果。 */
export function summarizeDocHits(blockHits) {
  /** @type {Map<string, object>} */
  const byWord = new Map();
  const byCategory = {};
  const spots = [];
  let total = 0;

  for (const block of blockHits) {
    for (const hit of block.hits) {
      // ⚠ total 只累加「汇总型」条目（word_summary / pii），**不能**无条件
      // `total += hit.count ?? 1`。
      //
      // 早先它就写在循环最前面，于是同一个词被加两遍：
      //   · kind='word' 是**明细**条目，它没有 count 字段，`?? 1` 把它当 1 次；
      //   · kind='word_summary' 才是真正的次数汇总，又加一次。
      // 实测「这里出现客户名单」（实际只命中 1 次）报成了 total_hits = 2，
      // 文档越长、词越多，虚高越接近一倍。
      if (hit.kind === 'word_summary') {
        total += hit.count;
        const key = hit.word;
        const exist = byWord.get(key);
        if (exist) {
          // 同一个词跨块出现：累加次数，保留前 MAX_SPOTS_PER_WORD 处。
          exist.count += hit.count;
          exist.evidence_count = (exist.evidence_count || 0) + (hit.evidence_count || 0);
          exist.empty_count = (exist.empty_count || 0) + (hit.empty_count || 0);
          continue;
        }
        byWord.set(key, {
          word: hit.word,
          category: hit.category,
          source: hit.source,
          count: hit.count,
          masked: maskWord(hit.word),
          law_citation: false,
          evidence_count: hit.evidence_count || 0,
          empty_count: hit.empty_count || 0,
        });
        continue;
      }
      if (hit.kind === 'word') {
        const entry = byWord.get(hit.word);
        if (entry) entry.law_citation = entry.law_citation || hit.law_citation;
        if (spots.length < 200) {
          spots.push({
            word: hit.word,
            category: hit.category,
            masked: maskWord(hit.word),
            chunk_index: block.order,
            chunk_id: block.chunk_id,
            offset: hit.offset,
            context_head: hit.context_head,
            context_tail: hit.context_tail,
            law_citation: hit.law_citation,
            evidence: hit.evidence !== false,
            evidence_kinds: hit.evidence_kinds || [],
          });
        }
        continue;
      }
      if (hit.kind === 'pii') {
        total += hit.count;
        const key = `pii:${hit.pii_type}`;
        const exist = byWord.get(key);
        if (exist) {
          exist.count += hit.count;
          exist.evidence_count += hit.count;
          continue;
        }
        byWord.set(key, {
          word: hit.pii_type,
          category: 'PII',
          source: 'regex',
          count: hit.count,
          masked: hit.first_masked,
          law_citation: false,
          pii_type: hit.pii_type,
          evidence_count: hit.count,
          empty_count: 0,
        });
        // 正则命中的号码/邮箱/证件号以前从不进 spots（只有词库词有逐处上下文），
        // 报告里这几行「命中位置」永远是一根横杠——用户想核对具体号码在哪一段
        // 却无从下手。现在把每处正则命中都带上真实位置（与词库词一样按词归行）。
        // 正则命中不计入词库词的 200 条上限，改由 SPOTS_HARD_CAP 兜底。
        for (const piiSpot of hit.spots || []) {
          if (spots.length >= SPOTS_HARD_CAP) break;
          spots.push({
            word: hit.pii_type,
            category: 'PII',
            masked: piiSpot.masked,
            chunk_index: block.order,
            chunk_id: block.chunk_id,
            offset: piiSpot.offset,
            page_num: piiSpot.page_num ?? null,
            context_head: piiSpot.context_head || '',
            context_tail: piiSpot.context_tail || '',
            law_citation: false,
            evidence: true,
            evidence_kinds: ['强标识'],
            pii: true,
          });
        }
      }
    }
  }

  for (const entry of byWord.values()) {
    byCategory[entry.category] = (byCategory[entry.category] || 0) + entry.count;
  }

  const words = [...byWord.values()].sort((a, b) => b.count - a.count);
  return {
    total_hits: total,
    words,
    by_category: byCategory,
    spots: spots.slice(0, 200),
  };
}

// ---------------------------------------------------------------- 定级

/**
 * 按「命中的最重类别」定级，并给出可读理由。
 *
 * 与旧口径的区别：这里**不累加分数**。旧公式
 * `总分 = Σ 类别分 × 命中次数` 会让长文档必然高分，
 * 实测 15 篇文档平均 1426.9 分、12 篇判 High，
 * 而「禁止传销条例节选」因传销属广告类只值 15 分被判 Low、
 * 「反恐怖主义法」因暴力类值 60 分被判 High——两者其实同属法规引用。
 *
 * @param {Array<object>} words summarizeDocHits 的 words
 * @returns {{level:'high'|'medium'|'low'|'none', label:string, reason:string, top:Array<object>}}
 */
export function gradeDocument(words) {
  const scoring = (words || []).filter((w) => w.category !== 'SEMANTIC');
  if (!scoring.length) {
    const semantic = (words || []).filter((w) => w.category === 'SEMANTIC');
    if (semantic.length) {
      return {
        level: 'none',
        label: SENSITIVE_GRADE_META.none.label,
        reason: `只命中语义线索 ${semantic.length} 个词，需人工判断，不计风险等级`,
        top: semantic.slice(0, 3),
      };
    }
    return { level: 'none', label: SENSITIVE_GRADE_META.none.label, reason: '未命中任何敏感词', top: [] };
  }

  // ===== 语境复核（对全部词条生效，不针对某个词）=====
  // 命中词只是「定位锚点」：先看它所在句子/附近有没有『具体内容』。
  // 没有具体内容（没有真实号码、凭证形态、结构化字段/表格/金额……）的命中，
  // 只是空泛字面匹配，不再拿来给文档定级，只在报告里列出供人工复核。
  // 判定看 entry.evidence_count（matchText 里逐处标好的）；
  // 老调用方没传这个字段时默认按『有内容』处理，保持既有行为不变。
  const meaningful = (entry) => {
    if (entry.evidence_count === undefined) return true;
    if (entry.evidence_count > 0) return true;
    const hasEmptyMark = entry.empty_count !== undefined || entry.empty_evidence === true;
    return !hasEmptyMark;
  };
  const meaningfulScoring = scoring.filter(meaningful);
  if (!meaningfulScoring.length) {
    const emptyLabels = scoring.map((entry) => `『${entry.masked || maskWord(entry.word)}』`);
    return {
      level: 'none',
      label: SENSITIVE_EMPTY_EVIDENCE_LABEL,
      reason: `命中 ${emptyLabels.slice(0, 3).join('、')} 等 ${scoring.length} 处词，但命中词附近没有具体内容（真实号码、凭证、结构化字段/表格/金额等），属空泛字面匹配，不计风险等级`,
      top: scoring.slice(0, 3),
    };
  }

  // 单个命中项自己的等级：ID 号/银行卡号这类强标识单独判高，
  // 其余按类别等级。只看类别会把「真实身份证」和「手机号」一起判成中风险，
  // 而这两者泄漏后果差得很远。
  const gradeOfWord = (entry) => {
    if (SENSITIVE_HIGH_PII.includes(entry.word)) return 'high';
    return SENSITIVE_CATEGORY_META[entry.category]?.grade || 'none';
  };
  const rankOf = (entry) => SENSITIVE_GRADE_META[gradeOfWord(entry)]?.rank ?? 0;
  let best = 'low';
  for (const entry of meaningfulScoring) {
    const grade = gradeOfWord(entry);
    if (!grade || grade === 'none') continue;
    if ((SENSITIVE_GRADE_META[grade]?.rank ?? 0) > (SENSITIVE_GRADE_META[best]?.rank ?? 0)) best = grade;
  }
  const top = [...meaningfulScoring]
    .sort((a, b) => rankOf(b) - rankOf(a) || b.count - a.count)
    .slice(0, 3);
  const parts = top.map((entry) => `『${entry.masked}』${entry.count} 处`);
  const emptyScoring = scoring.filter((entry) => !meaningful(entry));
  const emptyNote = emptyScoring.length
    ? `；另有 ${emptyScoring.length} 个词只命中空泛字面（附近没有具体内容），未计入定级`
    : '';
  return {
    level: best,
    label: SENSITIVE_GRADE_META[best]?.label || best,
    reason: `因命中 ${parts.join('、')}${emptyNote}`,
    top,
  };
}

// ---------------------------------------------------------------- 范围解析

/**
 * 解析本次扫描范围。
 *
 * 复用查重的语义（不传=全库 / topic_ids 收窄 / doc_id 定位）。
 *
 * 注意：**不再剔除任何主题**。早先为了不把平台规则库自己扫进去，
 * 这里会强制排除规则库主题；现在词条内置在插件里、不读平台，
 * 「知识库里哪些主题该排除」对工具是未知的，
 * 用户给了扫就是扫——替用户猜一个主题 ID 然后静默跳过，比多扫一篇更难解释。
 *
 * @param {object} config
 * @param {number[]} docIds
 * @param {number[]} topicIds
 * @param {{topicOffset?: number, topicLimit?: number}} [slice] 全库分批参数
 */
export async function resolveSensitiveScope(config, docIds, topicIds, slice = {}) {
  const warnings = [];
  const topics = Array.isArray(topicIds) ? [...topicIds] : [];
  const ids = Array.isArray(docIds) ? [...docIds] : [];
  if (ids.length) {
    // 指定文档时先确认存在，并记下归属主题用于展示。
    const docTopics = new Map();
    await mapWithConcurrency(ids, async (id) => {
      try {
        const detail = await assertDocExists(config, id);
        const topic = Number(detail?.topic_id) || 0;
        if (topic) docTopics.set(id, topic);
      } catch {
        /* 存在的判定放在下面统一报错 */
      }
    });
    const missing = ids.filter((id) => !docTopics.has(id));
    if (missing.length) {
      throw new ToolError('NOT_FOUND', `文档 ${missing.join('、')} 不存在或无权访问`);
    }
    return { mode: 'docs', topicIds: topics, docIds: ids, docTopics, warnings };
  }

  if (topics.length) return { mode: 'topic_list', topicIds: topics, docIds: [], docTopics: new Map(), warnings };
  // 全库扫描按主题分批：topicOffset / topicLimit 只对 all_topics 生效。
  // 2944 个主题、约 5.5 万篇正文，一次性拉完要跑 20 分钟以上且报告大到没法用；
  // 分片后每片单独出报告，带上「下一片从哪开始」的提示，可以一段一段推进。
  const offset = Math.max(0, Math.floor(Number(slice.topicOffset) || 0));
  const limit = Math.max(0, Math.floor(Number(slice.topicLimit) || 0));
  return {
    mode: 'all_topics',
    topicIds: null,
    docIds: [],
    docTopics: new Map(),
    warnings,
    topicOffset: offset,
    topicLimit: limit,
  };
}

/** 列出范围内的全部文档（去重、带回主题名）。 */
async function collectScopeDocs(config, scope, { signal = null } = {}) {
  const warnings = [];
  if (scope.mode === 'docs') {
    const docs = [];
    for (const id of scope.docIds) {
      const topicId = Number(scope.docTopics.get(id)) || 0;
      docs.push({ doc_id: id, topic_id: topicId, doc_name: '', topic_name: null });
    }
    return { docs, topicsScanned: 0, failedTopics: [], warnings };
  }

  let topics;
  if (Array.isArray(scope.topicIds) && scope.topicIds.length) {
    topics = scope.topicIds.map(Number).filter((n) => n > 0);
  } else {
    const list = await fetchTopicsAll(config);
    topics = list.map(Number).filter((n) => n > 0);
    if (!topics.length) throw new ToolError('SERVER_ERROR', '主题列表为空，无法扫描全库');
    // 全库分批：主题总数、本片范围、是否还有下一片都要如实回报，
    // 否则用户分不清「扫完了」和「只扫了前 200 个主题」。
    const totalTopics = topics.length;
    const offset = Math.max(0, Math.floor(Number(scope.topicOffset) || 0));
    // 没指定 limit 时按 SENSITIVE_TOPIC_CHUNK 分片。全库 2944 个主题一次性
    // 拉完要跑二十分钟以上、报告大到没法看，默认就分片而不是默认全量。
    const limit = Math.max(1, Math.floor(Number(scope.topicLimit) || SENSITIVE_TOPIC_CHUNK));
    {
      const start = Math.min(offset, totalTopics);
      const end = Math.min(start + limit, totalTopics);
      topics = topics.slice(start, end);
      scope.topicTotal = totalTopics;
      scope.topicFrom = start + 1; // 1-based，便于阅读
      scope.topicTo = end;
      scope.topicHasMore = end < totalTopics;
      scope.topicNextOffset = end;
    }
  }

  const docs = [];
  const seen = new Set();
  const failedTopics = [];
  let topicsScanned = 0;
  await mapWithConcurrency(
    topics,
    async (topicId) => {
      if (signal?.aborted) return;
      try {
        const rows = await listDocsInTopic(config, topicId);
        topicsScanned += 1;
        for (const row of rows) {
          const id = Number(row?.id) || 0;
          if (!id || seen.has(id)) continue;
          seen.add(id);
          docs.push({
            doc_id: id,
            topic_id: Number(row?.topic_id) || topicId,
            doc_name: String(row?.path || row?.name || ''),
            topic_name: null,
          });
        }
      } catch (error) {
        failedTopics.push({ topic_id: topicId, reason: error?.message || String(error) });
      }
    },
    SENSITIVE_CONCURRENCY,
    { signal },
  );
  if (failedTopics.length) {
    warnings.push(
      `有 ${failedTopics.length} 个主题的文档列表读取失败，可能漏扫：` +
        failedTopics.slice(0, 5).map((t) => `${t.topic_id}（${t.reason}）`).join('、'),
    );
  }
  return { docs, topicsScanned, failedTopics, warnings };
}

/** 把主题列表翻全（分页）。 */
async function fetchTopicsAll(config) {
  const ids = [];
  let page = 1;
  for (;;) {
    const result = await fetchTopics(config, page, 500);
    const rows = Array.isArray(result.data) ? result.data : [];
    for (const row of rows) {
      const id = Number(row?.id ?? row?.topic_id) || 0;
      if (id) ids.push(id);
    }
    if (!rows.length || ids.length >= (result.total || 0) || page > 20) break;
    page += 1;
  }
  return [...new Set(ids)];
}

// ---------------------------------------------------------------- 主流程

/**
 * 构建本次扫描用的内置词表（36 词 + 语义线索）。
 *
 * 只覆盖内置词库；用户自定义词表由 {@link buildUserRuleSet} 处理（整表覆盖，见 runSensitiveScan）。
 * 不访问网络、不读平台、结果可复现。
 *
 * @returns {object}
 */
export function buildRuleSet() {
  const words = [];
  const seen = new Set();
  const dropped = [];

  for (const rule of builtinRules()) {
    const verdict = classifyWord(rule.word);
    if (!verdict.keep) {
      dropped.push({ word: rule.word, category: rule.category, reason: verdict.reason, source: rule.source });
      continue;
    }
    const key = `${rule.category}\u0000${rule.word}`;
    if (seen.has(key)) continue;
    seen.add(key);
    words.push({ ...rule, score: null });
  }


  const byCategory = {};
  for (const word of words) byCategory[word.category] = (byCategory[word.category] || 0) + 1;

  return {
    status: 'builtin',
    source: SENSITIVE_WORD_SOURCE,
    word_count: words.length,
    words,
    by_category: byCategory,
    dropped,
    warnings: [],
  };
}

/**
 * 扫描主入口。
 *
 * @param {object} config
 * @param {{docIds?:number[], topicIds?:number[], categories?:string[],
 *          extraWords?:string[], ignoreCase?:boolean, withContext?:boolean,
 *          maxHitsPerDoc?:number, topicOffset?:number, topicLimit?:number,
 *          signal?:AbortSignal|null}} params
 */
export async function runSensitiveScan(config, params = {}) {
  const startedAt = new Date();
  const warnings = [];
  const {
    docIds = [],
    topicIds = [],
    categories = null,
    userWords = [],
    piiTypes = null,
    ignoreCase = true,
    withContext = false,
    maxHitsPerDoc = 50,
    signal = null,
  } = params;

  // 词表来源：用户词表非空 → 整表覆盖（不再加载内置词库、语义线索、PII 正则）；
  // 用户词表为空 → 走内置词库（36 词 + 语义线索 + 11 类 PII 正则）。
  const useUserWords = Array.isArray(userWords) && userWords.length > 0;
  const ruleSet = useUserWords
    ? await buildUserRuleSet(userWords, config, params.exec || null, signal)
    : buildRuleSet({});
  warnings.push(...ruleSet.warnings);
  // 意图识别理由：用户词表时每个词带一句话，供命中词条展示
  const intentReasonMap = new Map((ruleSet.words || []).map((w) => [w.word, w.intent_reason || '']));

  // 类别筛选：只扫用户关心的类别，其余不参与。
  let words = ruleSet.words;
  if (Array.isArray(categories) && categories.length) {
    const wanted = new Set(categories.map((c) => normalizeCategory(c)).filter(Boolean));
    const unknown = categories.filter((c) => !normalizeCategory(c));
    if (unknown.length) warnings.push(`未识别的类别已忽略：${unknown.join('、')}`);
    words = words.filter((w) => wanted.has(w.category));
    if (!words.length) {
      throw new ToolError('CONFIG', `按类别筛选后没有任何词条（请求的类别：${categories.join('、')}）`);
    }
  }
  const matcher = buildMatcher(words, { ignoreCase });

  const scope = await resolveSensitiveScope(config, docIds, topicIds, {
    topicOffset: params.topicOffset,
    topicLimit: params.topicLimit,
  });
  warnings.push(...scope.warnings);
  const collected = await collectScopeDocs(config, scope, { signal });
  warnings.push(...collected.warnings);

  const totalDocs = collected.docs.length;
  if (totalDocs === 0) {
    return buildEmptyPayload({
      scope, ruleSet, warnings, startedAt, mode: scope.mode,
    });
  }
  if (scope.mode === 'all_topics' && totalDocs > SENSITIVE_WARN_DOCS) {
    warnings.push(
      `本次要扫 ${totalDocs} 篇文档，全库扫描耗时较长（每篇都要拉一次正文）。建议用 topic_ids 收窄范围。`,
    );
  }

  const topicNameCache = new Map();
  const byDoc = [];
  const failedDocs = [];
  const unparsedDocs = [];
  const imageDocs = [];
  // 「扫到了、结果确实是 0 命中」的文档。必须与 unparsedDocs / failedDocs 分开：
  // 前者是**完成检测后的干净结论**，后者是**没检测成**。把两者混为「无命中」，
  // 就等于把「没查到」说成「没问题」。
  const cleanDocs = [];
  // 空泛命中文档：命中了词但附近没有具体内容（语境复核未过），单列。
  const blankDocs = [];
  // 扫描跑完了但没得出任何风险结论的文档（正文为空、被跳过等）。
  // 它们既不是 none，也不是 failed：doc 记录在、遍历到了、却没落到任何档位。
  const undeterminedDocs = [];
  let processed = 0;

  await mapWithConcurrency(
    collected.docs,
    async (doc) => {
      if (signal?.aborted) return;
      try {
        const extracted = await extractDocText(config, doc.doc_id);
        const docName = doc.doc_name || (await safeDocName(config, doc.doc_id));
        const topicName = doc.topic_id ? await fetchTopicName(config, doc.topic_id, topicNameCache) : null;
        if (!extracted.blocks.length) {
          unparsedDocs.push({
            doc_id: doc.doc_id,
            doc_name: docName,
            topic_id: doc.topic_id,
            reason: '没有可读正文（文档为空或尚未完成解析）',
          });
          undeterminedDocs.push({
            doc_id: doc.doc_id,
            doc_name: docName,
            topic_id: doc.topic_id,
            reason: '没有可读正文（文档为空或尚未完成解析）',
          });
          return;
        }
        const blockHits = [];
        // 图片盲区判定：两种形态都要认。
        //
        //   · `type === 'image'` 的块——图片内容独立成块时的标准形态。
        //     这类块的 content 往往**就是空串**（真正的文字在 description 里，
        //     或者主题没开摘要时压根没有），所以**不能靠找 Markdown 图片语法来判**。
        //   · 正文里内联的 `![](…)` / `<img>`——图片混在正文 md 里的形态。
        //
        // 早先只认第二种，导致 type=image 且 content 为空的块一个都统计不到，
        // 「含图片未检测」这份名单恒为空——盲区被静默吞掉（实测踩到）。
        let hasImage = false;
        /** 图片块里一个字的识别文本都没有的张数（真正的盲区） */
        let blindImages = 0;
        for (const block of extracted.blocks) {
          for (const text of block.texts) {
            if (/!\[[^\]]*\]\(|<img\b/i.test(text)) hasImage = true;
            // 用户词表启用时：piiTypes 显式给出（含空数组）→ 只扫勾选的号码类型；
          // 没给（null）→ 号码正则全关（旧行为，兼容既有调用）。
          blockHits.push({ order: block.order, chunk_id: block.chunk_id, hits: matchText(text, matcher, { piiEnabled: !useUserWords || Array.isArray(piiTypes), piiTypes: useUserWords && Array.isArray(piiTypes) ? piiTypes : undefined }) });
          }
        }
        for (const chunk of extracted.raw) {
          const isImageChunk = String(chunk?.type || '') === 'image';
          if (!isImageChunk) continue;
          hasImage = true;
          // 这个块的识别文本（description / summary / content）全空 = 读不到内容。
          const readable = [chunk.description, chunk.summary, chunk.content]
            .some((v) => typeof v === 'string' && v.trim());
          if (!readable) blindImages += 1;
        }
        const summary = summarizeDocHits(blockHits);
        const grade = gradeDocument(summary.words);
        const trimmed = limitWords(summary.words, maxHitsPerDoc);
        const entry = {
          doc_id: doc.doc_id,
          doc_name: docName,
          topic_id: doc.topic_id,
          topic_name: topicName,
          risk_level: grade.level,
          risk_label: grade.label,
          reason: grade.reason,
          total_hits: summary.total_hits,
          word_count: summary.words.length,
          by_category: summary.by_category,
          words: trimmed.words.map((w) => ({ ...w, ...(intentReasonMap.get(w.word) ? { intent_reason: intentReasonMap.get(w.word) } : {}) })),
          words_omitted: trimmed.omitted,
          has_image: hasImage,
          blind_images: blindImages,
        };

        // 命中位置**始终**保留：上下文是 summarizeDocHits 无条件算好的
        // （每个 word 命中都带了 context_head/tail），不取只是白白丢掉。
        //
        // 早先这里用 `if (withContext)` 包住，结果报告里的「命中位置」列
        // 只在传了 with_context 时才有——不传就整列消失（实测反馈：巡检报告
        // 的表格只剩 敏感词|类别|次数）。用户无从判断命中是真是假。
        // with_context 现在只决定**工具 JSON 返回值**里带不带细节，
        // 不再决定报告里显不显示。
        // 区分词库词与正则命中：词库词仍受 SENSITIVE_MAX_SPOTS_DEFAULT（30）约束，
        // 正则命中（号码/邮箱/证件号）全部保留进报告，不丢任何一处位置。
        const keptSpots = summary.spots.filter((spot) => trimmed.kept.has(spot.word));
        const wordSpots = keptSpots.filter((spot) => spot.category !== 'PII');
        const piiSpots = keptSpots.filter((spot) => spot.category === 'PII');
        // 给每处位置补上 PDF 真实页号（若有，PDF 解析结果才带 page_num）：
        // 报告里的锚点从「第 N 段」文本块序号换成「第 N 页」，方便直接翻原文件。
        const rawChunks = Array.isArray(extracted?.raw) ? extracted.raw : [];
        const withPage = (spot) => {
          const chunk = rawChunks.find((c) => Number(c?.chunk_id) === spot.chunk_id);
          const page = Number(chunk?.page_num);
          return Number.isFinite(page) && page >= 1 ? { ...spot, page_num: page } : spot;
        };
        entry.spots = [...wordSpots.slice(0, SENSITIVE_MAX_SPOTS_DEFAULT), ...piiSpots].map(withPage);
        entry.spots_omitted = Math.max(0, wordSpots.length - SENSITIVE_MAX_SPOTS_DEFAULT);
        // 早先这里是 `if (summary.words.length) byDoc.push(entry);`——0 命中的文档
        // 直接被丢掉，于是 grade_counts.none 恒为 0、四档之和恒小于 total_docs，
        // 报告上看不出「到底有几篇是扫过确认干净的」。现在一律入 byDoc，
        // 由 risk_level='none' 承载，四档之和 == 完成检测的篇数。
        byDoc.push(entry);
        // clean_docs 只放「0 命中、扫过确认干净」的文档；
        // 只命中空泛字面（附近无具体内容）的文档不算风险档，也不列为「确认干净」，单列到 blankDocs。
        const isEmptyEvidenceOnly = grade.level === 'none' && grade.label === SENSITIVE_EMPTY_EVIDENCE_LABEL;
        if (!summary.words.length) {
          cleanDocs.push({
            doc_id: doc.doc_id,
            doc_name: docName,
            topic_id: doc.topic_id,
          });
        }
        if (isEmptyEvidenceOnly && summary.words.length) {
          blankDocs.push({
            doc_id: doc.doc_id,
            doc_name: docName,
            topic_id: doc.topic_id,
            words: summary.words.map((w) => w.word),
          });
        }
        if (hasImage) {
          imageDocs.push({
            doc_id: doc.doc_id,
            doc_name: docName,
            topic_id: doc.topic_id,
            // 读不到文字的图片张数；为 0 说明图片内容已被扫到（摘要模式给了 description）
            blind_images: blindImages,
          });
        }
      } catch (error) {
        const failure = {
          doc_id: doc.doc_id,
          doc_name: doc.doc_name,
          topic_id: doc.topic_id,
          reason: error?.message || String(error),
        };
        failedDocs.push(failure);
        undeterminedDocs.push({ ...failure, reason: `读取失败：${failure.reason}` });
      } finally {
        processed += 1;
      }
    },
    SENSITIVE_CONCURRENCY,
    { signal },
  );

  // 排序：高风险在前，同档按命中的类别数、再按命中数。
  const rank = (doc) => SENSITIVE_GRADE_META[doc.risk_level]?.rank ?? 0;
  byDoc.sort(
    (a, b) =>
      rank(b) - rank(a) ||
      Object.keys(b.by_category).length - Object.keys(a.by_category).length ||
      b.total_hits - a.total_hits ||
      a.doc_id - b.doc_id,
  );

  // 词矩阵：每个词出现在哪几篇、共几处。
  const wordIndex = buildWordIndex(byDoc);

  const scannedOk = byDoc.length + unparsedDocs.length;
  // 分档自检：每篇「遍历到」的文档必须恰好落进一个风险档位
  // （high / medium / low / none）。早先 status 只看 failedDocs/unparsedDocs 是否为空，
  // 于是「文档记录在、遍历到了、却一篇都没进档」这种失败会原样报 complete：
  // 主题 11012 实测 total_docs=1、scanned_docs=1、四档之和=0，仍是 complete，
  // 对外看起来和无命中一样。这里用「四档之和 vs 已分档篇数」兜住它。
  const gradeCounts = countGrades(byDoc);
  const gradedDocs = gradeCounts.high + gradeCounts.medium + gradeCounts.low + gradeCounts.none;
  const totalGradable = byDoc.length + undeterminedDocs.length;
  const gradeMismatch = processed > 0 && gradedDocs !== totalGradable;
  const status = signal?.aborted
    ? 'failed'
    : failedDocs.length === 0 && unparsedDocs.length === 0 && collected.failedTopics.length === 0 && !gradeMismatch
      ? 'complete'
      : scannedOk === 0
        ? 'failed'
        : 'partial';
  if (signal?.aborted) warnings.push('扫描已被取消，下面是取消之前已取到的部分结果，不代表完整检测。');
  if (unparsedDocs.length) {
    warnings.push(
      // 警告文案会原样进 HTML，这里不用 Markdown 的 ** 加粗（会露出星号）。
      `有 ${unparsedDocs.length} 篇文档没有可读正文（未完成解析或为空），它们没有被检测，不能当成「没有敏感信息」。`,
    );
  }
  if (failedDocs.length) {
    warnings.push(`有 ${failedDocs.length} 篇文档读取失败，未完成检测。`);
  }
  if (gradeMismatch) {
    warnings.push(
      `分档不一致：本次遍历到 ${totalGradable} 篇，但只有 ${gradedDocs} 篇落进了风险档位，` +
        `另有 ${totalGradable - gradedDocs} 篇没有得到任何结论。这不是「没有敏感信息」，是「无法判定」。`,
    );
  }
  if (imageDocs.length) {
    warnings.push(
      `有 ${imageDocs.length} 篇文档含图片，本工具只扫文本、不做图片 OCR。` +
        '图片里可能有漏检的敏感信息，不能据此宣称「未发现敏感信息」。',
    );
  }
  const lawDocs = byDoc.filter((d) => d.words.some((w) => w.law_citation));
  if (lawDocs.length) {
    warnings.push(
      `有 ${lawDocs.length} 篇文档的命中疑似来自法律法规条文引用（如「反恐怖主义法」「禁止传销条例」），` +
        '报告里已标注「疑似法规引用」，但仍计入命中，请人工判断。',
    );
  }
  // 全库分批的续扫提示必须写清楚——否则用户会把「扫了 200 个主题」当成「扫完全库」。
  if (scope.topicTotal) {
    warnings.push(
      `全库共 ${scope.topicTotal} 个主题，本次只扫了第 ${scope.topicFrom}-${scope.topicTo} 个（${scope.topicTo - scope.topicFrom + 1} 个）。` +
        (scope.topicHasMore
          ? `还有 ${scope.topicTotal - scope.topicTo} 个主题没扫，继续扫请传 topic_offset=${scope.topicNextOffset}。`
          : '已是最后一片，全库扫描完成。'),
    );
  }

  const payload = {
    ok: true,
    mode: 'sensitive',
    status,
    scope: {
      mode: scope.mode,
      scanned_topic_ids: Array.isArray(scope.topicIds) ? [...scope.topicIds].sort((a, b) => a - b) : [],
      doc_filter: scope.docIds || [],
      total_docs: totalDocs,
      scanned_docs: processed,
      failed_docs: failedDocs.length,
      unparsed_docs: unparsedDocs.length,
      scanned_at: startedAt.toISOString(),
      // 全库分批时给出主题切片信息，便于判断「这一片扫的是什么、还有没有下一片」。
      topic_total: scope.topicTotal ?? null,
      topic_from: scope.topicFrom ?? null,
      topic_to: scope.topicTo ?? null,
      topic_has_more: scope.topicHasMore ?? null,
      topic_next_offset: scope.topicNextOffset ?? null,
    },
    rule_set: {
      status: ruleSet.status,
      source: ruleSet.source,
      word_count: ruleSet.word_count,
      by_category: ruleSet.by_category,
    },
    grade_counts: gradeCounts,
    category_counts: countCategories(byDoc),
    // 命中文档数不含 none 档（none 是「扫过、确认干净」）。
    total_hit_docs: byDoc.filter((d) => d.risk_level !== 'none').length,
    total_docs: totalDocs,
    // 四档之和必须等于它。对不上说明有文档没得到结论。
    graded_docs: gradedDocs,
    undetermined_count: undeterminedDocs.length,
    by_doc: byDoc,
    by_word: wordIndex.words,
    semantic_review: wordIndex.semantic,
    dropped_words: ruleSet.dropped.slice(0, 200),
    dropped_words_total: ruleSet.dropped.length,
    failed_docs: failedDocs,
    unparsed_docs: unparsedDocs.slice(0, 200),
    undetermined_docs: undeterminedDocs.slice(0, 200),
    clean_docs: cleanDocs.slice(0, 200),
    blank_docs: blankDocs.slice(0, 200),
    image_docs: imageDocs.slice(0, 200),
    warnings,
    notes: [
      '等级由「命中的最重类别」决定，不累加分数：涉密/涉政/暴恐/真实身份证·银行卡 → 高；手机号·邮箱/色情/赌博/毒品 → 中；仅广告 → 低。',
      '只认文档里真实存在的号码（身份证、银行卡、手机号、邮箱、护照、车牌），文中只写「手机号」三个字不算命中。',
      '命中词按原文显示（如「客户名单」），便于判断命中是否成立；真实号码仍掩码（如 1101**********1234），不进明文。',
      '语境复核（对全部词条生效）：命中词只当定位锚点，会看它所在句子/附近有没有具体内容（真实号码、凭证形态、结构化字段/表格/金额等）。只有词本身出现、附近没有具体内容的，算空泛字面匹配，不计入风险等级，在报告里单列为空泛命中。',
      '只做字面匹配：改写、同义表述、外语翻译识别不了。',
      '只读，不修改任何文档。',
    ],
  };

  // 报告必须在剔除 spots **之前**生成：命中位置是报告里的核心列，
  // 而它体积大、不适合塞进工具返回值。先渲染，再决定返回什么。
  const report = buildReport(payload);
  payload.report = report;

  // with_context 只控制**返回值**粒度，不影响报告内容。
  // 不传时把 spots 从返回的 JSON 里去掉（报告文件里仍然完整），
  // 否则每篇最多 30 条上下文 × 几百篇会把上下文窗口撑爆。
  if (!withContext) {
    for (const doc of payload.by_doc) {
      if (doc.spots) {
        // 保留条数信息，让调用方能判断「报告里有、但这次没返回」
        doc.spots_in_report = doc.spots.length + (doc.spots_omitted || 0);
        delete doc.spots;
      }
    }
  }

  return slimPayload(payload);
}

const SENSITIVE_MAX_SPOTS_DEFAULT = 30;

/** 按 maxHitsPerDoc 截断每篇的词条明细，返回保留集合用于过滤 spots。 */
function limitWords(words, limit) {
  const cap = Number.isFinite(limit) && limit > 0 ? limit : 50;
  const kept = new Set(words.slice(0, cap).map((w) => w.word));
  return { words: words.slice(0, cap), omitted: Math.max(0, words.length - cap), kept };
}

/** 按词聚合：每个词出现在哪几篇、共几处。 */
function buildWordIndex(byDoc) {
  const map = new Map();
  const semantic = [];
  for (const doc of byDoc) {
    for (const word of doc.words) {
      const key = `${word.category}\u0000${word.word}`;
      let entry = map.get(key);
      if (!entry) {
        entry = {
          word: word.word,
          masked: word.masked,
          category: word.category,
          total_hits: 0,
          doc_count: 0,
          law_citation: false,
          docs: [],
        };
        map.set(key, entry);
      }
      entry.total_hits += word.count;
      entry.empty_evidence_total = (entry.empty_evidence_total || 0) + (word.empty_count || 0);
      entry.doc_count += 1;
      entry.law_citation = entry.law_citation || Boolean(word.law_citation);
      entry.docs.push({ doc_id: doc.doc_id, doc_name: doc.doc_name, count: word.count });
    }
  }
  const all = [...map.values()].sort(
    (a, b) => b.doc_count - a.doc_count || b.total_hits - a.total_hits,
  );
  return {
    words: all.filter((w) => w.category !== 'SEMANTIC'),
    semantic: all.filter((w) => w.category === 'SEMANTIC'),
  };
}

function countGrades(byDoc) {
  const out = { high: 0, medium: 0, low: 0, none: 0 };
  for (const doc of byDoc) out[doc.risk_level] = (out[doc.risk_level] || 0) + 1;
  return out;
}

function countCategories(byDoc) {
  const out = {};
  for (const doc of byDoc) {
    for (const [category, count] of Object.entries(doc.by_category || {})) {
      out[category] = (out[category] || 0) + count;
    }
  }
  return out;
}

/** 范围内一篇也没扫到时的返回，明确区分「没文档」与「读不到」。 */
function buildEmptyPayload({ scope, ruleSet, warnings, startedAt, mode }) {
  const payload = {
    ok: true,
    mode: 'sensitive',
    status: 'empty',
    scope: {
      mode,
      scanned_topic_ids: Array.isArray(scope.topicIds) ? [...scope.topicIds].sort((a, b) => a - b) : [],
      doc_filter: scope.docIds || [],
      total_docs: 0,
      scanned_docs: 0,
      failed_docs: 0,
      unparsed_docs: 0,
      scanned_at: startedAt.toISOString(),
    },
    rule_set: {
      status: ruleSet.status,
      source: ruleSet.source,
      word_count: ruleSet.word_count,
      by_category: ruleSet.by_category,
    },
    grade_counts: { high: 0, medium: 0, low: 0, none: 0 },
    category_counts: {},
    total_hit_docs: 0,
    total_docs: 0,
    graded_docs: 0,
    undetermined_count: 0,
    by_doc: [],
    by_word: [],
    semantic_review: [],
    dropped_words: ruleSet.dropped.slice(0, 200),
    dropped_words_total: ruleSet.dropped.length,
    failed_docs: [],
    unparsed_docs: [],
    undetermined_docs: [],
    clean_docs: [],
    image_docs: [],
    warnings,
    notes: ['该范围内没有任何文档，无需检测。'],
  };
  payload.report = buildReport(payload);
  return slimPayload(payload);
}

/** 单篇取不到名字时退回去查一次文件详情。 */
async function safeDocName(config, docId) {
  try {
    const detail = await assertDocExists(config, docId);
    return detail?.name || `doc_${docId}`;
  } catch {
    return `doc_${docId}`;
  }
}

// ---------------------------------------------------------------- 报告

/**
 * 生成 HTML 报告并落盘。
 *
 * 报告的定位：**第一屏就能回答「哪篇里有什么词、在第几段」**，
 * 不要求用户先读权重表。所以抬头是等级分布与理由，正文是按文档清单，
 * 词矩阵作为「泄漏面」视角放在后面。
 */
export function buildReport(payload) {
  const html = renderReportHtml(payload);
  const written = writeReportFile(payload, html);
  if (!written) {
    return { format: 'none' };
  }
  return { format: 'html', path: written.path, file_name: written.fileName, html };
}

/** 落盘到临时目录，文件名编码扫描范围，不同范围不互相覆盖。 */
function writeReportFile(payload, html) {
  try {
    const dir = path.join(os.tmpdir(), 'dsh-docchain-sensitive');
    fs.mkdirSync(dir, { recursive: true });
    const scope = payload?.scope || {};
    let scopeName = '全库';
    if (scope.mode === 'docs') {
      const ids = Array.isArray(scope.doc_filter) ? scope.doc_filter : [];
      scopeName = ids.length === 1 ? `文档-${ids[0]}` : `文档-${ids.slice(0, 4).join('-')}等${ids.length}篇`;
    } else if (Array.isArray(scope.scanned_topic_ids) && scope.scanned_topic_ids.length) {
      const tids = scope.scanned_topic_ids;
      scopeName = tids.length === 1 ? `主题-${tids[0]}` : `主题-${tids.slice(0, 4).join('-')}等${tids.length}个`;
    }
    const fileName = `敏感词扫描报告-${scopeName}.html`;
    const full = path.join(dir, fileName);
    fs.writeFileSync(full, html, 'utf8');
    return { path: full, fileName };
  } catch {
    return null;
  }
}

/** 报告 CSS：复用查重报告的观感，只补本工具特有的几处。 */
const SENSITIVE_REPORT_CSS = `
:root{--ink:#1f2328;--muted:#656d76;--line:#d0d7de;--bg:#fff;--soft:#f6f8fa;--ok:#1a7f37;--bad:#cf222e;--warnbg:#fff8c5}
*{box-sizing:border-box}
body{margin:0;padding:32px 20px 64px;background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;line-height:1.65}
.wrap{max-width:960px;margin:0 auto}
h1{font-size:22px;margin:0 0 4px;font-weight:650}
.scopebadge{font-size:13px;font-weight:400;color:var(--muted);margin-left:6px}
h2{font-size:17px;margin:36px 0 12px;padding-bottom:8px;border-bottom:1px solid var(--line);font-weight:650}
.meta{color:var(--muted);font-size:13px;margin-bottom:20px}
.stattable{border-collapse:collapse;margin:0 0 18px;font-size:13px;width:100%;max-width:720px}
.stattable th{text-align:left;font-weight:500;color:var(--muted);padding:5px 12px 5px 0;width:150px;vertical-align:top;white-space:nowrap}
.stattable td{padding:5px 0;border-bottom:1px solid var(--line)}
.ovtable{width:100%;border-collapse:collapse;margin:12px 0;font-size:13px}
.ovtable th{text-align:left;font-weight:650;font-size:12px;color:var(--muted);background:var(--soft);padding:8px 10px;border-bottom:1px solid var(--line);white-space:nowrap}
.ovtable td{padding:8px 10px;border-bottom:1px solid rgba(0,0,0,.06);vertical-align:top}
.ovtable tr:hover td{background:#f6f8fa}
.ovtable .mono{font-variant-numeric:tabular-nums;white-space:nowrap}
/* 短列的固定宽度：不设宽度时浏览器按内容分配，「企业涉密」「语义线索」这类
   四五个字的列会被长内容的「命中位置」挤成窄条，于是「企业/涉密」上下折行
   （实测截图）。这几个类给细、中、宽三档，用来把列宽钉住。
   为什么用 min-width 而不是 width：短词列不会缩到折行，长内容列仍可自由伸展。 */
.ovtable .col-word{min-width:112px}
.ovtable .col-cat{min-width:84px;white-space:nowrap}
.ovtable .col-num{min-width:64px;white-space:nowrap;text-align:right}
.ovtable .col-name{min-width:0}
.ovtable .col-spot{min-width:280px;max-width:640px}
.gtype{display:inline-block;font-size:12px;padding:1px 6px;border-radius:4px;margin-right:8px;font-weight:600}
.gtype-high{background:#ffebe9;color:#cf222e}
.gtype-medium{background:#fff8c5;color:#9a6700}
.gtype-low{background:#dafbe1;color:#1a7f37}
.gtype-none{background:#eaeef2;color:#57606a}
.gtype-unknown{background:#fbefff;color:#8250df}
.masked{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--soft);border:1px solid var(--line);border-radius:4px;padding:0 4px}
.tag{display:inline-block;font-size:11px;padding:1px 6px;border-radius:4px;margin-left:6px;background:#ddf4ff;color:#0969da}
.tag-law{background:#fff8c5;color:#9a6700}
.dupgroup{border:1px solid var(--line);border-radius:10px;margin:16px 0;background:#fff;overflow:hidden}
.dupgroup>summary.duphead{list-style:none;cursor:pointer;user-select:none}
.dupgroup>summary.duphead::-webkit-details-marker{display:none}
.dupgroup>summary.duphead::before{content:'▸';color:var(--muted);font-size:12px;flex:none}
.dupgroup[open]>summary.duphead::before{content:'▾'}
.dupgroup>summary.duphead:hover{background:#eef1f4}
.duphead{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:11px 14px;background:var(--soft);border-bottom:1px solid var(--line)}
.dupnames{flex:1 1 100%;min-width:0;font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dupno{font-size:14px;font-weight:650}
.dupmeta{font-size:12px;color:var(--muted)}
.dupgroup .ovtable{margin:0}
.confnote{font-size:13px;color:var(--muted);padding:8px 14px}
.ctx{font-size:12.5px;color:#32383f;background:var(--soft);border-left:3px solid var(--line);padding:6px 10px;margin:6px 0;word-break:break-word}
.ctx .hit{background:#ffebe9;color:var(--bad);font-weight:600;padding:0 2px;border-radius:3px}
/* 表格单元格里的命中位置：比独立的 .ctx 更紧凑，一行一段，不抢行高。 */
.spot{font-size:12px;color:#32383f;line-height:1.7;word-break:break-word}
.spot .spotpara{display:inline;margin-right:6px}
.spot .spottext{display:block}
.spot+.spot{margin-top:2px;padding-top:2px;border-top:1px dashed rgba(0,0,0,.08)}
.spotpara{display:inline-block;font-size:11px;color:var(--muted);background:var(--soft);border:1px solid var(--line);border-radius:3px;padding:0 4px;margin-right:5px;flex:none}
.spot .hit{background:#ffebe9;color:var(--bad);font-weight:600;padding:0 2px;border-radius:3px}
.spotnone{color:var(--muted)}
.spotmore{font-size:11.5px;color:var(--muted);margin-top:2px}
.ev-ok{color:#1a7f37;font-weight:600}
.ev-empty{color:#9a6700;font-weight:600}
.tag-empty{background:#fff8c5;color:#9a6700}
.gtype-empty{background:#fff8c5;color:#9a6700}
.warn{background:var(--warnbg);border:1px solid #d4a72c;border-radius:8px;padding:10px 14px;font-size:13px;margin:16px 0}
.warn ul{margin:6px 0 0;padding-left:20px}
.note{font-size:12px;color:var(--muted);padding:8px 0}
.secblock{margin:30px 0 16px;border:1px solid var(--line);border-radius:10px;overflow:hidden;background:#fff}
.secsep{font-size:16px;margin:0;padding:8px 0 8px 12px;border-left:4px solid #0969da;background:var(--soft);border-radius:0 6px 6px 0;font-weight:650}
.secsep-img{border-left-color:#d4a72c}
.secnote{padding:11px 16px 12px;font-size:12.5px;color:#57606a;line-height:1.8;background:#fff;border-top:1px solid rgba(0,0,0,.06)}
.secnote p{margin:0 0 7px}
/* 可折叠分区：整节收起，头就是那根蓝条标题。
   与 .dupgroup（单篇文档的展开卡片）是两种不同粒度的折叠，样式刻意区分：
   .secfold 是全节级，.dupgroup 是个体级。 */
.secfold{margin:30px 0 16px;border:1px solid var(--line);border-radius:10px;overflow:hidden;background:#fff}
.secfold>summary.secsep{list-style:none;cursor:pointer;user-select:none;display:flex;align-items:center;gap:8px}
.secfold>summary.secsep::-webkit-details-marker{display:none}
.secfold>summary.secsep::before{content:'▸';color:var(--muted);font-size:12px;flex:none;margin-left:4px}
.secfold[open]>summary.secsep::before{content:'▾'}
.secfold>summary.secsep:hover{background:#eef1f4}
.secfold>summary.secsep>h2{font-size:16px;margin:0;font-weight:650;flex:1 1 auto;min-width:0}
.secfold .secbody{padding:0 16px 14px}
.backtoc{float:right;font-size:12px;font-weight:600;color:#0969da;text-decoration:none;border:1px solid var(--line);border-radius:6px;padding:3px 10px;background:#fff;margin-left:12px}
.backtoc:hover{background:#0969da;color:#fff;border-color:#0969da}
.toc{border:1px solid var(--line);border-radius:10px;padding:12px 16px;margin:18px 0 4px;background:var(--soft)}
.toc-title{font-size:13px;font-weight:650;color:var(--muted);margin-bottom:8px}
.toc-list{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:8px}
.toc-list a{display:inline-block;font-size:13px;font-weight:600;color:#0969da;text-decoration:none;background:#fff;border:1px solid var(--line);border-radius:6px;padding:6px 12px}
.toc-list a:hover{background:#0969da;color:#fff;border-color:#0969da}
.toc-n{color:var(--muted);font-weight:400;margin-left:6px}
.glosstable{width:100%;border-collapse:collapse;font-size:13px}
.glosstable th{text-align:left;vertical-align:top;width:180px;padding:10px 12px;font-weight:650;border-bottom:1px solid var(--line)}
.glosstable td{padding:10px 12px;border-bottom:1px solid var(--line);line-height:1.7}
.glosline{display:block}
.headcols{display:flex;gap:20px;align-items:flex-start;margin:14px 0 0}
.headmain{flex:1 1 auto;min-width:0}
.headside{flex:0 0 38%;min-width:0}
.headside .warn{margin:0}
@media(max-width:860px){.headcols{flex-direction:column;gap:10px}.headside{flex:1 1 auto;width:100%}}
footer{margin-top:40px;padding-top:14px;border-top:1px solid var(--line);font-size:12px;color:var(--muted)}
`;

const REPORT_TOC_ID = 'report-toc';
const SEC_DOC = 'sec-doc';
const SEC_NONE = 'sec-none';
const SEC_WORD = 'sec-word';
const SEC_SEMANTIC = 'sec-semantic';
const SEC_FAILED = 'sec-failed';
const SEC_EMPTY = 'sec-empty';

/** 渲染整份报告（导出以便测试直接断言 HTML 内容）。 */
export function renderReportHtml(payload) {
  const parts = [];
  parts.push('<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">');
  parts.push('<meta name="viewport" content="width=device-width,initial-scale=1">');
  parts.push('<title>敏感词扫描报告</title>');
  parts.push(`<style>${SENSITIVE_REPORT_CSS}</style></head><body><div class="wrap">`);

  const scope = payload?.scope || {};
  const badge = scopeBadge(scope);
  parts.push(`<h1>敏感词扫描报告${badge ? `<span class="scopebadge">${escapeHtml(badge)}</span>` : ''}</h1>`);
  const hits = payload?.total_hit_docs ?? 0;
  const total = payload?.total_docs ?? 0;
  // 四档必须全部列出来，缺了「未命中」就会出现「9+2+1=12，但扫了 15 篇」的对不上账，
  // 读者第一眼就会怀疑漏了几篇。high+medium+low+none 应当正好等于已分档篇数。
  const g = payload?.grade_counts || {};
  // 注意：本函数后半段已有 `undetermined`（未完成检测区的明细数组），
  // 这里必须换个名字，否则同一作用域重复声明会直接语法报错。
  const undeterminedCount = payload?.undetermined_count ?? 0;
  // 命中词里多少是「空泛字面」（附近没有具体内容）——这些词不进风险定级、报告
  // 默认不展开，只在抬头给一句总数，免得读者把命中数当成敏感内容数量。
  const emptyWords = (Array.isArray(payload?.by_doc) ? payload.by_doc : [])
    .flatMap((doc) => (Array.isArray(doc?.words) ? doc.words : []))
    .filter((w) => (w.empty_count || 0) > 0 && !(w.evidence_count > 0)).length;
  const emptyWordNote = emptyWords
    ? `；空泛字面词 <b>${emptyWords}</b> 个（只出现词、附近没有具体内容，不计入定级，已隐藏）`
    : '';
  parts.push(
    `<div class="meta">共扫描 <b>${total}</b> 篇文档，其中 <b>${hits}</b> 篇命中敏感词` +
      `（高风险 <b>${g.high ?? 0}</b> 篇、中风险 <b>${g.medium ?? 0}</b> 篇、` +
      `低风险 <b>${g.low ?? 0}</b> 篇），` +
      // 括号里只放「命中敏感词的 N 篇」内部的等级分布（9+2+1=12，与前面的 12 对应）；
      // 「未命中」是这批命中文档之外的另一类，所以写在括号外，和 12 篇并列。
      // 两者相加正好等于扫描总数，读者一眼能对账。
      `<b>${g.none ?? 0}</b> 篇未命中` +
      // 无法判定的文档单列，不能并进「未命中」——那是「没检测成」，不是「确认干净」。
      (undeterminedCount ? `，另有 <b>${undeterminedCount}</b> 篇未能判定` : '') +
      emptyWordNote +
      `</div>`,
  );

  // 抬头：左汇总，右提示。两栏结构沿用查重报告，避免用户在两份报告间重新适应。
  parts.push('<div class="headcols">');
  parts.push('<div class="headmain">');
  parts.push('<table class="stattable"><tbody>');
  for (const [label, value] of summaryRows(payload)) {
    parts.push(`<tr><th>${escapeHtml(label)}</th><td>${value}</td></tr>`);
  }
  parts.push('</tbody></table>');
  parts.push('</div>');
  const warnings = Array.isArray(payload?.warnings) ? payload.warnings : [];
  if (warnings.length) {
    parts.push('<div class="headside"><div class="warn"><b>本次扫描有以下情况：</b><ul>');
    for (const w of warnings) parts.push(`<li>${escapeHtml(w)}</li>`);
    parts.push('</ul></div></div>');
  }
  parts.push('</div>');

  // 术语说明：等级/掩码都是自造词，不解释就只能靠猜。
  parts.push('<details class="dupgroup"><summary class="duphead">名词解释</summary>');
  parts.push('<table class="glosstable"><tbody>');
  for (const item of glossary()) {
    parts.push(
      '<tr>' +
        `<th>${escapeHtml(item.term)}</th>` +
        `<td><span class="glosline"><b>是什么：</b>${escapeHtml(item.what)}</span>` +
        `<span class="glosline"><b>怎么读：</b>${escapeHtml(item.read)}</span>` +
        (item.warn ? `<span class="glosline"><b>别误解成：</b>${escapeHtml(item.warn)}</span>` : '') +
        '</td></tr>',
    );
  }
  parts.push('</tbody></table></details>');

  parts.push(...tocHtml(payload));

  // 一、按文档（只放有命中的；0 命中的另开「未命中」区，见下）
  //
  // 为什么拆开：by_doc 现在无条件收录每一篇（包含 risk_level='none'），
  // 否则四档之和凑不齐文档总数、无法对账。但「需要处置的」和「扫完确认干净的」
  // 是两种性质，混在同一份清单里，处置的人要翻到底才知道哪些已经过了，
  // 也容易把「未见命中」误读成「没检测」。
  const allDocs = Array.isArray(payload?.by_doc) ? payload.by_doc : [];
  // 空泛命中文档：命中了词，但命中词附近没有具体内容（语境复核未通过），不计入风险档位。
  const hitDocs = allDocs.filter((doc) => doc.risk_level !== 'none');
  const emptyEvidenceDocs = allDocs.filter(isEmptyEvidenceDoc);
  const cleanDocsInReport = allDocs.filter((doc) => doc.risk_level === 'none' && !isEmptyEvidenceDoc(doc));
  if (hitDocs.length) {
    parts.push(secHead(SEC_DOC, `按文档（${hitDocs.length} 篇命中）`));
    hitDocs.forEach((doc, index) => {
      parts.push(...renderDocBlock(doc, index + 1));
    });
    parts.push(closeSection());
  } else if (cleanDocsInReport.length) {
    // 一篇都没命中时不再空喊『没有文档命中』，直接指向未命中区。
    const emptyNote = emptyEvidenceDocs.length
      ? `另有 ${emptyEvidenceDocs.length} 篇只命中空泛字面（词出现了但附近没有具体内容），见「空泛命中」分区。`
      : '';
    parts.push(secHead(SEC_DOC, '按文档', [
      `<p>本次扫描范围内没有文档命中任何敏感词，${cleanDocsInReport.length} 篇文档的检测结论见「未命中」分区。${emptyNote}</p>`,
    ]));
    parts.push(closeSection());
  } else {
    parts.push(secHead(SEC_DOC, '按文档', ['<p>本次扫描范围内没有文档命中任何敏感词。</p>']));
    parts.push(closeSection());
  }

  // 空泛命中文档：词出现了，但附近没有具体内容 —— 不计风险。
  // 按用户反馈（「如果是空泛字面就不用放到里面了，主要想找到的是具体的敏感内容」），
  // 不再默认展开成一整节：只在抬头给一句总数，并把各文档的「第 N 段」线索折进
  // HTML 注释，需要排查时在源码里能翻到，页面上不占篇幅。
  if (emptyEvidenceDocs.length) {
    const clues = emptyEvidenceDocs.map((doc) => {
      const w = (doc.words || []).map((x) => x.word || x.masked).join('、');
      const anchors = [...new Set((doc.spots || []).map(spotAnchor))].slice(0, 6).join('、');
      return `${doc.doc_id} ${doc.doc_name || ''}（${w}${anchors ? `，见${anchors}` : ''}）`;
    });
    parts.push(`<!-- 空泛命中（已隐藏，不计入定级）：${clues.join('；')} -->`);
  }

  // 二、词矩阵
  // 空泛字面（附近没有具体内容）的词不再列进矩阵——用户只看「具体的敏感内容」。
  // 正则命中（号码/邮箱/证件号）不依赖语境复核，永远保留；词库词只有一个计数
  // 且为空时视为空泛，剔除。被剔除的词给总数，不展开明细。
  // 判据以「按文档」各自的逐词复核结果为准（doc.words 里每个词都有 evidence_count）；
  // by_word 汇总没有 evidence_count，且它的 empty_evidence_total 对「部分空泛」的词
  // 可能记多了，不能直接拿来判「整词都是空泛」。
  const docWordByKey = new Map();
  for (const doc of allDocs) {
    for (const w of Array.isArray(doc?.words) ? doc.words : []) {
      const key = `${w.category}\u0000${w.word}`;
      if (!docWordByKey.has(key)) docWordByKey.set(key, []);
      docWordByKey.get(key).push(w);
    }
  }
  const allWords = Array.isArray(payload?.by_word) ? payload.by_word : [];
  const isBlankWord = (w) => {
    if (!w || w.category === 'PII' || w.source === 'regex') return false;
    const seen = docWordByKey.get(`${w.category}\u0000${w.word}`) || [];
    if (seen.length) {
      // 至少一处有具体内容 / 没有复核信息 → 不算空泛，保留。
      return !seen.some((x) => x.evidence_count === undefined || x.evidence_count > 0);
    }
    const total = Number(w.total_hits) || 0;
    const empty = Number(w.empty_evidence_total) || 0;
    return total > 0 && empty >= total;
  };
  const words = allWords.filter((w) => !isBlankWord(w));
  const blankWords = allWords.filter(isBlankWord);
  if (words.length) {
    parts.push(secHead(SEC_WORD, `按敏感词（${words.length} 个词命中）`, [
      '<p>这一节回答「哪个词泄漏面最广」：一个词出现在几篇文档里、共几处。</p>' +
        (blankWords.length ? `<p class="note">另有 ${blankWords.length} 个空泛字面词（附近没有具体内容）未列出。</p>` : ''),
    ]));
    // 列序：词 → 类别 → 主要文档 → 出现文档数 → 命中总数。
    // 「主要文档」放中间、数字挪到最后：文档名长短不一，放中间能吃掉弹性空间，
    // 两个计数列固定窄宽排在末尾，一眼扫到（实测反馈要求）。
    parts.push(
      '<table class="ovtable"><thead><tr>' +
        '<th class="col-word">敏感词</th><th class="col-cat">类别</th>' +
        '<th>主要文档</th>' +
        '<th class="col-num">出现文档数</th><th class="col-num">命中总数</th>' +
        '</tr></thead><tbody>',
    );
    for (const word of words.slice(0, 100)) {
      const docs = (word.docs || []).slice(0, 3)
        .map((d) => `${escapeHtml(d.doc_name || String(d.doc_id))}（${d.count}）`).join('<br>');
      parts.push(
        '<tr>' +
          `<td class="col-word"><span class="masked">${escapeHtml(word.masked)}</span>` +
          (word.law_citation ? '<span class="tag tag-law">疑似法规引用</span>' : '') +
          '</td>' +
          `<td class="col-cat">${escapeHtml(SENSITIVE_CATEGORY_META[word.category]?.label || word.category)}</td>` +
          `<td>${docs}</td>` +
          `<td class="mono col-num">${word.doc_count}</td>` +
          `<td class="mono col-num">${word.total_hits}</td>` +
          '</tr>',
      );
    }
    parts.push('</tbody></table>');
    if (words.length > 100) parts.push(`<p class="note">另有 ${words.length - 100} 个词命中，已在结果数据里给出。</p>`);
    parts.push(closeSection());
  }

  // 三、语义线索：与空泛同口径，没有具体内容的线索也不再列出（同样给总数）。
  const semanticRaw = Array.isArray(payload?.semantic_review) ? payload.semantic_review : [];
  const semanticBlank = semanticRaw.filter((w) => {
    const total = Number(w.total_hits) || 0;
    const empty = Number(w.empty_evidence_total) || 0;
    return total > 0 && empty >= total;
  });
  const semantic = semanticRaw.filter((w) => !semanticBlank.includes(w));
  if (semantic.length) {
    parts.push(secHead(SEC_SEMANTIC, `语义线索待复核（${semantic.length} 个）`, [
      '<p>这些词不计分、不参与风险等级，只提示「值得人工看一眼」。例如「报价单」「内部参考」本身不是违规内容，但出现在什么语境里只有人能判断。</p>' +
        (semanticBlank.length ? `<p class="note">另有 ${semanticBlank.length} 个空泛字面线索词（附近没有具体内容）未列出。</p>` : ''),
    ]));
    // 列序与「按敏感词」保持一致：词 → 主要文档 → 出现文档数 → 命中总数。
    parts.push(
      '<table class="ovtable"><thead><tr>' +
        '<th class="col-word">线索词</th><th>主要文档</th>' +
        '<th class="col-num">出现文档数</th><th class="col-num">命中总数</th>' +
        '</tr></thead><tbody>',
    );
    for (const word of semantic.slice(0, 50)) {
      const docs = (word.docs || []).slice(0, 3)
        .map((d) => `${escapeHtml(d.doc_name || String(d.doc_id))}（${d.count}）`).join('<br>');
      parts.push(
        '<tr>' +
          `<td class="col-word"><span class="masked">${escapeHtml(word.masked)}</span></td>` +
          `<td>${docs}</td>` +
          `<td class="mono col-num">${word.doc_count}</td>` +
          `<td class="mono col-num">${word.total_hits}</td>` +
          '</tr>',
      );
    }
    parts.push('</tbody></table>');
    parts.push(closeSection());
  }

  // 四、未命中
  //
  // 位置在「语义线索」之后、「未完成检测」之前：先看完「有什么问题」
  // （按文档 / 按敏感词 / 语义线索），再看「哪些确认没问题」，最后才是
  // 「哪些没检测成」。未命中夹在两类问题之间会打断这个阅读顺序。
  //
  // 「未命中」= 本轮检测能力下、文本扫完 0 命中，是一个**会随检测能力变化**的集合：
  // 将来接入图片 OCR 后，图片里若命中，risk_level 会被重新算成 high/medium/low，
  // 这篇文档就自动离开本区、进「按文档」——分区逻辑不用再改一次。
  // 因此含图片的文档照样进本区，但保留「含图片未检测」标记，提醒它的图片是盲区。
  if (cleanDocsInReport.length) {
    const blindCount = cleanDocsInReport.filter((d) => d.has_image).length;
    parts.push(secHead(SEC_NONE, `未命中（${cleanDocsInReport.length} 篇）`, [
      '<p>这些文档的<b>文本</b>已完整检测，未命中任何敏感词。' +
        '「未命中」指的是<b>本轮检测范围</b>内没有命中，不是永久结论。' +
        (blindCount
          ? `其中 <b>${blindCount}</b> 篇带「含图片未检测」标记：它们的文字是干净的，但图片内容尚未检测，不能当作整篇安全。`
          : '') +
        '</p>',
    ]));
    cleanDocsInReport.forEach((doc, index) => {
      // 序号在本区内从 1 开始，和「按文档」区互不干扰。
      parts.push(...renderDocBlock(doc, index + 1));
    });
    parts.push(closeSection());
  }

  // 五、未完成检测
  const failed = Array.isArray(payload?.failed_docs) ? payload.failed_docs : [];
  const unparsed = Array.isArray(payload?.unparsed_docs) ? payload.unparsed_docs : [];
  const images = Array.isArray(payload?.image_docs) ? payload.image_docs : [];
  const undetermined = Array.isArray(payload?.undetermined_docs) ? payload.undetermined_docs : [];
  const clean = Array.isArray(payload?.clean_docs) ? payload.clean_docs : [];
  if (failed.length || unparsed.length || images.length || undetermined.length) {
    parts.push(secHead(SEC_FAILED, '未完成检测与图片盲区', [
      '<p>这一区列的都是<b>「没查到 ≠ 没问题」</b>的文档：读不到的、没解析的、内容藏在图片里的，都不能算作「没有敏感信息」。</p>',
    ]));
    if (failed.length) {
      parts.push('<h3 style="font-size:14px;margin:14px 0 8px;">读取失败</h3>');
      parts.push('<table class="ovtable"><thead><tr><th>文档</th><th>doc_id</th><th>原因</th></tr></thead><tbody>');
      for (const doc of failed) {
        parts.push(
          `<tr><td>${escapeHtml(doc.doc_name || '(未命名)')}</td><td class="mono">${doc.doc_id}</td>` +
            `<td>${escapeHtml(doc.reason || '')}</td></tr>`,
        );
      }
      parts.push('</tbody></table>');
    }
    if (unparsed.length) {
      parts.push('<h3 style="font-size:14px;margin:14px 0 8px;">没有可读正文（未解析或为空）</h3>');
      parts.push('<table class="ovtable"><thead><tr><th>文档</th><th>doc_id</th><th>原因</th></tr></thead><tbody>');
      for (const doc of unparsed) {
        parts.push(
          `<tr><td>${escapeHtml(doc.doc_name || '(未命名)')}</td><td class="mono">${doc.doc_id}</td>` +
            `<td>${escapeHtml(doc.reason || '')}</td></tr>`,
        );
      }
      parts.push('</tbody></table>');
    }
    if (undetermined.length) {
      parts.push('<h3 style="font-size:14px;margin:14px 0 8px;">无法判定（既非命中，也非无命中）</h3>');
      parts.push(
        '<p class="note">这些文档遍历到了、却没有得到任何风险结论。' +
          '它们<b>不属于「扫过确认干净」</b>，不能算作未发现敏感信息。</p>',
      );
      parts.push('<table class="ovtable"><thead><tr><th>文档</th><th>doc_id</th><th>原因</th></tr></thead><tbody>');
      for (const doc of undetermined) {
        parts.push(
          `<tr><td>${escapeHtml(doc.doc_name || '(未命名)')}</td><td class="mono">${doc.doc_id}</td>` +
            `<td>${escapeHtml(doc.reason || '')}</td></tr>`,
        );
      }
      parts.push('</tbody></table>');
    }
    if (images.length) {
      parts.push('<h3 style="font-size:14px;margin:14px 0 8px;">含图片（未做 OCR）</h3>');
      parts.push('<p class="note">这些文档的图片内容没有检测。扫描结果为「未命中」时，不代表图片里也没有。</p>');
      parts.push('<table class="ovtable"><thead><tr><th>文档</th><th>doc_id</th></tr></thead><tbody>');
      for (const doc of images) {
        parts.push(`<tr><td>${escapeHtml(doc.doc_name || '(未命名)')}</td><td class="mono">${doc.doc_id}</td></tr>`);
      }
      parts.push('</tbody></table>');
    }
    parts.push(closeSection());
  }

  parts.push(
    '<footer>等级由<b>命中的最重类别</b>决定，<b>不累加分数</b>：涉密 / 涉政 / 暴恐 / 真实身份证·银行卡判「高」，' +
      '手机号·邮箱 / 色情 / 赌博 / 毒品判「中」，仅有广告类命中判「低」。' +
      '命中词按<b>原文</b>显示（如「客户名单」），真实号码仍掩码（如 1101**********1234）。' +
      '**语境复核（对全部词条生效）**：命中词只当定位锚点，逐处看它所在句子/附近有没有具体内容（真实号码、凭证形态、结构化字段/表格/金额等）；只有词本身出现、附近没有具体内容的算空泛字面匹配，不计入风险等级，报告单列为空泛命中。' +
'只做字面匹配：改写、同义表述、外语翻译识别不了。' +
      '本工具只读，不修改任何文档。</footer>',
  );
  parts.push('</div>');
  // 从外部锚点打开时自动展开对应区块。
  parts.push(
    '<script>(function(){' +
      'function openTarget(){var id=location.hash.slice(1);if(!id)return;var el=document.getElementById(id);' +
      'while(el){if(el.tagName==="DETAILS"){el.open=true;}el=el.parentElement;}}' +
      'window.addEventListener("hashchange",openTarget);' +
      'document.addEventListener("DOMContentLoaded",openTarget);})();</script>',
  );
  parts.push('</body></html>');
  return parts.join('\n');
}

/** 抬头汇总行。 */
function summaryRows(payload) {
  const scope = payload?.scope || {};
  const ruleSet = payload?.rule_set || {};
  const row = (label, value) => [label, escapeHtml(value)];
  const ruleText = ruleSet.source === 'user'
    ? `用户自定义词表（${ruleSet.word_count || 0} 个词，整表覆盖内置词库）`
    : `插件内置词库（${ruleSet.word_count || 0} 个词，不依赖网络）`;
  // 「无命中」必须显式写出来：它是「扫过并确认 0 命中」的结论，
  // 与「无法判定」是两件事，不能因为它是 0 就省略掉这一档。
  const gradeText =
    `高 ${payload?.grade_counts?.high ?? 0} · 中 ${payload?.grade_counts?.medium ?? 0} · ` +
    `低 ${payload?.grade_counts?.low ?? 0} · 无命中 ${payload?.grade_counts?.none ?? 0}`;
  const graded = payload?.graded_docs ?? 0;
  const undetermined = payload?.undetermined_count ?? 0;
  const scanned = scope.scanned_docs ?? 0;
  // 一行对账：分档合计 + 无法判定 应当 == 已遍历篇数。对不上就直接红字说明。
  const reconcile = graded + undetermined === scanned
    ? `已分档 ${graded}${undetermined ? ` + 无法判定 ${undetermined}` : ''} = 已遍历 ${scanned}`
    : `⚠ 已分档 ${graded} + 无法判定 ${undetermined} ≠ 已遍历 ${scanned}（有文档未得出任何结论）`;
  return [
    row('扫描范围', scopeBadge(scope) || '全库'),
    row('扫描时间', formatTime(scope.scanned_at)),
    row('文档总数', `${scope.total_docs ?? 0}`),
    row('命中文档', `${payload?.total_hit_docs ?? 0}`),
    row('风险分布', gradeText),
    row('分档核对', reconcile),
    row('词条来源', ruleText),
    row('扫描状态', statusText(payload?.status)),
  ];
}

function scopeBadge(scope) {
  if (!scope) return '';
  if (scope.mode === 'docs') {
    const ids = Array.isArray(scope.doc_filter) ? scope.doc_filter : [];
    return ids.length === 1 ? `（文档 ${ids[0]}）` : `（${ids.length} 篇指定文档）`;
  }
  if (scope.mode === 'all_topics') return '（全库扫描）';
  const ids = Array.isArray(scope.scanned_topic_ids) ? scope.scanned_topic_ids : [];
  if (!ids.length) return '（指定范围）';
  return ids.length === 1 ? `（主题 ${ids[0]}）` : `（主题 ${ids[0]} 等 ${ids.length} 个）`;
}

function statusText(status) {
  const map = { complete: '完整', partial: '部分完成（见下方提示）', failed: '未能完成', empty: '范围内无文档' };
  return map[status] || String(status || '');
}

function formatTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * 区段标题 + 说明，**整节可折叠，默认收起**。
 *
 * 四个区的展开状态必须一致（实测反馈：只有「按文档」能收起，后面三个全摊开，
 * 页面一屏全是表格）。这里统一成 `<details>`：
 *   · 收起时只显示那根蓝条标题，标题里的数字就是「有多少」；
 *   · 说明文字留在详情里，展开才看到——否则每节的说明会把折叠的好处抵消掉；
 *   · 用 `data-sec` 承接原来的 id，让「从别处锚点跳转」仍能定位并自动展开。
 *
 * 与渲染函数配对使用：本函数返回开标签，序列化末尾必须补 {@link closeSection}。
 *
 * @param {string} id 锚点 id（目录里链接的就是它）
 * @param {string} title 标题（含数量）
 * @param {string[]} [notes] 展开后才显示的说明
 * @returns {string}
 */
function secHead(id, title, notes = []) {
  const parts = [`<details class="secfold" data-sec="${id}" id="${id}">`];
  parts.push(
    '<summary class="secsep">' +
      `<h2>${escapeHtml(title)}</h2>` +
      `<a class="backtoc" href="#${REPORT_TOC_ID}">↑ 目录</a>` +
      '</summary>',
  );
  const shown = (Array.isArray(notes) ? notes : []).filter(Boolean);
  parts.push('<div class="secbody">');
  if (shown.length) parts.push(`<div class="secnote">${shown.join('')}</div>`);
  return parts.join('');
}

/** 关闭一个由 {@link secHead} 开出的折叠分区。 */
function closeSection() {
  return '</div></details>';
}

/** 空泛命中文档：命中了词但附近没有具体内容（语境复核未过），不计入风险档、单列。 */
function isEmptyEvidenceDoc(doc) {
  return doc.risk_level === 'none'
    && doc.risk_label === SENSITIVE_EMPTY_EVIDENCE_LABEL
    && (Array.isArray(doc.words) ? doc.words.length : 0) > 0;
}

/** 目录：只列真实存在的区，点了没反应比不给更糟。 */
function tocHtml(payload) {
  const items = [];
  const tocDocs = Array.isArray(payload?.by_doc) ? payload.by_doc : [];
  const tocHits = tocDocs.filter((doc) => doc.risk_level !== 'none').length;
  const tocNone = tocDocs.filter((doc) => doc.risk_level === 'none').length;
  if (tocHits) items.push([SEC_DOC, '按文档', `${tocHits} 篇`]);
  else if (tocNone) items.push([SEC_DOC, '按文档', '0 篇']);
  // 「未命中」排在语义线索之后、未完成检测之前：先问题、再确认没问题、
  // 最后才是没检测成的。顺序必须与正文分区渲染顺序一致，否则点了目录会跳错位置。
  // 词矩阵/语义线索里空泛字面的词已隐藏（见正文），目录计数也要用同样的口径，
  // 否则会指向不存在的行数。
  const tocBlankWord = (w) => {
    if (!w || w.category === 'PII') return false;
    const total = Number(w.total_hits) || 0;
    const empty = Number(w.empty_evidence_total) || 0;
    return total > 0 && empty >= total;
  };
  // 与正文「按敏感词」保持完全同一判据（逐 doc 词的复核结果），否则目录显示 7、
  // 标题写 6，点进去对不上。
  const docWordsByKey = new Map();
  for (const doc of tocDocs) {
    for (const w of Array.isArray(doc?.words) ? doc.words : []) {
      const key = `${w.category}\u0000${w.word}`;
      if (!docWordsByKey.has(key)) docWordsByKey.set(key, []);
      docWordsByKey.get(key).push(w);
    }
  }
  const tocWordIsBlank = (w) => {
    if (!w || w.category === 'PII') return false;
    const seen = docWordsByKey.get(`${w.category}\u0000${w.word}`) || [];
    if (seen.length) return !seen.some((x) => x.evidence_count === undefined || x.evidence_count > 0);
    return tocBlankWord(w);
  };
  const tocWordCount = (payload?.by_word || []).filter((w) => !tocWordIsBlank(w)).length;
  if (tocWordCount) items.push([SEC_WORD, '按敏感词', `${tocWordCount} 个`]);
  // 空泛命中一节不再展示（用户反馈：只关心有具体内容的），目录不列。
  const tocSemanticCount = (payload?.semantic_review || []).filter((w) => !tocWordIsBlank({ ...w, category: 'SEMANTIC' })).length;
  if (tocSemanticCount) items.push([SEC_SEMANTIC, '语义线索', `${tocSemanticCount} 个`]);
  if (tocNone) items.push([SEC_NONE, '未命中', `${tocNone} 篇`]);
  const blind = (payload?.failed_docs || []).length + (payload?.unparsed_docs || []).length + (payload?.image_docs || []).length;
  if (blind) items.push([SEC_FAILED, '未完成检测与图片盲区', `${blind} 篇`]);
  if (!items.length) return [];
  const parts = [];
  parts.push(`<nav class="toc" id="${REPORT_TOC_ID}"><div class="toc-title">目录</div><ul class="toc-list">`);
  for (const [id, name, count] of items) {
    parts.push(`<li><a href="#${id}">${escapeHtml(name)}<span class="toc-n">${escapeHtml(count)}</span></a></li>`);
  }
  parts.push('</ul></nav>');
  return parts;
}

/** 单篇文档一块：默认收起，组头就给出「哪篇、什么等级、命中了什么」。 */
function renderDocBlock(doc, index) {
  const parts = [];
  const gradeCls = `gtype-${doc.risk_level === 'none' ? 'none' : doc.risk_level}`;
  parts.push(`<details class="dupgroup" id="doc-${doc.doc_id}">`);
  // 命中位置按词归到行内：`spots` 带 word，可以精确对应。
  // 早先是整张表后面一个全局列表，用户看到「第 N 段」却不知道是哪一行词的，
  // 想核对某个词得自己去那一堆上下文里翻（实测反馈）。
  const spotsByWord = new Map();
  for (const spot of Array.isArray(doc.spots) ? doc.spots : []) {
    if (!spotsByWord.has(spot.word)) spotsByWord.set(spot.word, []);
    spotsByWord.get(spot.word).push(spot);
  }

  // 空泛字面（只有词、附近没有具体内容）不再列进明细表：用户只看有具体内容的。
  // 判据：正则命中（source=regex / 个人信息）永远保留；词库词 evidence_count>0 才显示。
  const allWords = Array.isArray(doc.words) ? doc.words : [];
  const isBlankWord = (word) => {
    if (!word) return false;
    if (word.category === 'PII' || word.source === 'regex') return false;
    if (word.evidence_count === undefined) return false;
    return !(word.evidence_count > 0);
  };
  const words = allWords.filter((w) => !isBlankWord(w));
  const blankWords = allWords.filter(isBlankWord);
  // 卡片头部的「N 处 · M 个词」只算有具体内容的，免得和展开后的表格对不上。
  const hitCount = words.reduce((sum, w) => sum + (Number(w.count) || 0), 0);
  const summaryMeta = `${hitCount} 处 · ${words.length} 个词` +
    (blankWords.length ? `（另 ${blankWords.length} 个空泛字面词已隐藏）` : '');
  parts.push(
    '<summary class="duphead">' +
      `<span class="dupno">${index}</span>` +
      `<span class="gtype ${gradeCls}">${escapeHtml(doc.risk_label || '')}</span>` +
      `<span class="dupmeta">${escapeHtml(summaryMeta)}</span>` +
      (doc.has_image ? '<span class="tag tag-law">含图片未检测</span>' : '') +
      `<span class="dupnames">${escapeHtml(doc.doc_name || '')}（doc_id ${doc.doc_id}${doc.topic_name ? ` · ${doc.topic_name}` : ''}）</span>` +
      '</summary>',
  );
  // 等级理由放在展开后的第一行：用户点开就知道「为什么判这个等级」。
  parts.push(`<div class="confnote"><b>${escapeHtml(doc.risk_label || '')}</b>：${escapeHtml(doc.reason || '')}</div>`);

  const hasSpots = words.some((w) => spotsByWord.has(w.word));
  parts.push(
    '<table class="ovtable"><thead><tr>' +
      '<th class="col-word">敏感词</th><th class="col-cat">类别</th>' +
      '<th class="col-evidence">语境复核</th>' +
      (hasSpots ? '<th>命中位置</th>' : '') +
      '<th class="col-num">次数</th>' +
      '</tr></thead><tbody>',
  );
  for (const word of words) {
    const spots = spotsByWord.get(word.word) || [];
    parts.push(
      '<tr>' +
        `<td class="col-word"><span class="masked">${escapeHtml(word.masked || maskWord(word.word))}</span>` +
        (word.law_citation ? '<span class="tag tag-law">疑似法规引用</span>' : '') +
        '</td>' +
        `<td class="col-cat">${escapeHtml(SENSITIVE_CATEGORY_META[word.category]?.label || word.category)}</td>` +
        `<td class="col-evidence">${renderEvidenceCell(word)}</td>` +
        (hasSpots ? `<td>${renderSpotCell(spots)}</td>` : '') +
        `<td class="mono col-num">${word.count}</td>` +
        '</tr>',
    );
  }
  parts.push('</tbody></table>');
  if (doc.words_omitted) {
    parts.push(`<div class="confnote">另有 ${doc.words_omitted} 个词命中未在此列出。</div>`);
  }
  if (hasSpots) {
    parts.push('<div class="confnote">「命中位置」里命中词按原文显示，上下文取前后各 40 字并尽量对齐到句子边界；其中的真实号码已掩码。「第 N 段」是文档里的第 N 个文本块；PDF 给的是「第 N 页」真实页号。号码/邮箱/证件号等正则命中同样逐处列出位置（表格里最多列 3 处，多出的显示「另有 N 处」，该词的位置统计不截断）。</div>');
    parts.push('<div class="confnote">「语境复核」看命中词附近有没有具体内容：有真实号码、凭证、结构化字段/表格/金额才算实；只是词本身出现（被提及、被讨论、密级标注）标为「空泛字面」，不计入风险等级——本报告表格已隐藏这类词。</div>');
  }
  if (doc.spots_omitted) {
    parts.push(`<div class="confnote">另有 ${doc.spots_omitted} 处命中位置未列出。</div>`);
  }
  parts.push('</details>');
  return parts;
}

/**
 * 「语境复核」单元格：这个词的命中是『有具体内容支撑』，还是只是词本身出现（空泛字面）。
 *
 * 依据是 matchText 逐处做的 detectEvidence：附近没有真实号码、凭证、结构化字段/表格/金额，
 * 就标为「空泛」——提醒这不是敏感数据，只是词出现了。
 */
function renderEvidenceCell(word) {
  const evidence = word.evidence_count;
  const empty = word.empty_count;
  if (evidence === undefined) return '<span class="spotnone">—</span>';
  const parts = [];
  if (evidence > 0) parts.push(`<span class="ev-ok">有具体内容</span> <span class="mono">${evidence}</span> 处`);
  if (empty > 0) parts.push(`<span class="ev-empty">空泛字面</span> <span class="mono">${empty}</span> 处`);
  return parts.length ? parts.join('<br>') : '<span class="spotnone">—</span>';
}
/**
 * 一处命中位置的段落/页码锚点。
 * PDF 有真实页号（page_num >= 1）时给「第 N 页」，其余给「第 N 段 / 文本块」。
 */
function spotAnchor(spot) {
  if (spot && Number.isFinite(spot.page_num) && spot.page_num >= 1) return `第 ${spot.page_num} 页`;
  return `第 ${(spot?.chunk_index ?? 0) + 1} 段`;
}

/**
 * 单元格里的命中位置：每处一段，最多 3 处，多的折成「另有 N 处」。
 *
 * 为什么限 3 处：一个词在长文档里可能命中几十次，全塞进表格会把行撑到几屏高，
 * 反而看不清「这个词出现在哪」。要全量看命中位置，用 `with_context` 拿原始数据。
 */
function renderSpotCell(spots) {
  if (!spots.length) return '<span class="spotnone">—</span>';
  const shown = spots.slice(0, MAX_SPOTS_PER_WORD);
  const html = shown
    .map(
      (spot) =>
        // 位置锚点（第 N 段 / 第 N 页）另起一行，不和上下文文字挤在同一个行内块里，
        // 上下文里的真实号码本来就已掩码；这里的 masked 是当前词的主命中值。
        `<div class="spot"><span class="spotpara">${spotAnchor(spot)}</span>` +
        `<span class="spottext">${escapeHtml(spot.context_head || '')}` +
        `<span class="hit">${escapeHtml(spot.masked)}</span>` +
        `${escapeHtml(spot.context_tail || '')}</span>` +
        '</div>',
    )
    .join('');
  const rest = spots.length - shown.length;
  return html + (rest > 0 ? `<div class="spotmore">另有 ${rest} 处</div>` : '');
}

/** 名词解释。 */
function glossary() {
  return [
    {
      term: '命中',
      what: '文档正文里出现了规则库或内置词库中的某个词，或出现了符合规则的号码。',
      read: '一个词在同一篇里出现多次，次数分开累计。表格里的「次数」按出现次数算。',
      warn: '命中只说明「出现了这个词」，不说明文档违规。法规引用、技术讨论都会命中。',
    },
    {
      term: '掩码',
      what: '真实号码打成「1101**********1234」这种形式，只保留结构性的首尾。',
      read: '词条按原文显示（「客户名单」就是「客户名单」），号码才掩码——号码是他人真实隐私，报告可能被转发，不打码就是数据泄露。',
      warn: '掩码不是脱敏处理，原文仍在文档里，处置要改文档本身。',
    },
    {
      term: '风险等级',
      what: '由该篇命中的最重类别决定，不累加分数。',
      read: '涉密/涉政/暴恐/真实身份证·银行卡 → 高；手机号·邮箱/色情/赌博/毒品 → 中；仅广告 → 低。',
      warn: '等级不随文档变长而升高，也不代表「刑责大小」，只是一个处置优先级的提示。',
    },
    {
      term: '语义线索',
      what: '本身不算违规、但值得人工看一眼的词（如「报价单」「内部参考」）。',
      read: '只列出来，不参与定级。',
      warn: '不要因为语义线索没命中就认为文档没问题。',
    },
    {
      term: '语境复核（空泛命中，已隐藏）',
      what: '命中词只当定位锚点：看它所在句子/附近有没有具体内容——真实号码、凭证形态、结构化字段/表格/金额等。',
      read: '有具体内容才算有效命中；附近没有具体内容（只是词本身被提及、被讨论、密级标注）的标为空泛字面，不计入风险等级，且不在本报告表格里展示，只在抬头给总数。',
      warn: '这是形态判断不是语义判断：词附近恰有数字/字段会被当成有内容；换个说法的真实泄露也仍可能识别不了。',
    },
    {
      term: '疑似法规引用',
      what: '命中词前后 40 字里出现了《……法》《……条例》或「第 N 条」这类结构。',
      read: '常见于法律法规节选文档，命中的是法条本身用语。',
      warn: '只是标记，命中仍然计入，是否算误报由人判断。',
    },
    {
      term: '未完成检测',
      what: '文档读不到、没有可读正文，或内容在图片里而没有做 OCR。',
      read: '这些文档「没查到」不等于「没问题」。',
      warn: '不能把这类文档算进低风险。',
    },
  ];
}

/** payload 太大时精简，完整名单在报告文件里。 */
function slimPayload(payload) {
  const byDoc = Array.isArray(payload?.by_doc) ? payload.by_doc : [];
  const byWord = Array.isArray(payload?.by_word) ? payload.by_word : [];
  const bigByDoc = byDoc.length > SENSITIVE_MAX_DOCS;
  const bigByWord = byWord.length > SENSITIVE_MAX_WORDS;
  if (!bigByDoc && !bigByWord) {
    if (payload?.report && typeof payload.report === 'object') {
      // 内联 HTML 与报告文件重复，不塞进上下文。
      delete payload.report.html;
    }
    return payload;
  }
  payload.by_doc = byDoc.slice(0, SENSITIVE_MAX_DOCS);
  payload.by_doc_omitted = byDoc.length - payload.by_doc.length;
  payload.by_word = byWord.slice(0, SENSITIVE_MAX_WORDS);
  payload.by_word_omitted = byWord.length - payload.by_word.length;
  payload.payload_slimmed = true;
  if (payload.report && typeof payload.report === 'object') delete payload.report.html;
  payload.notes = [
    ...(Array.isArray(payload.notes) ? payload.notes : []),
    `结果较多，本次只返回前 ${SENSITIVE_MAX_DOCS} 篇文档与 ${SENSITIVE_MAX_WORDS} 个词，完整名单见报告文件。`,
  ];
  return payload;
}

// ---------------------------------------------------------------- 工具定义

const sensitiveScanTool = (resolveServiceConfig) =>
  defineTool({
    name: 'docchain_sensitive_scan',
    description:
      '知识库敏感词扫描：在指定范围内找出**哪些文档里出现了哪些敏感词**，输出按文档与按词两个视角的清单。' +
      '与 docchain_similar_docs 是同一套范围语义（不传=全库扫描；topic_ids 收窄到主题；doc_id 只扫单篇），不同的扫描对象：' +
      '一个扫文档之间，一个扫文档内部。' +
      '**词条来源**：配置页「自定义敏感词」非空时，整表覆盖内置词库（只按用户词检测；意图识别由模型给每个词判类别，模型不可用时降级为语义线索）。号码类型由配置项 docchain_sensitive_pii_types 单独勾选：勾了才扫对应正则，没勾不扫（留空则一类号码都不扫）；用户词表为空时仍使用插件内置词库（36 词 + 11 类 PII 正则），不读平台、不依赖网络。' +
'规则集里 source 字段标明词条来源（user / builtin），报告抬头也会显示。' +
      '**风险等级由「命中的最重类别」决定，不累加分数**：涉密/涉政/暴恐/真实身份证·银行卡 → 高；' +
      '手机号·邮箱/色情/赌博/毒品 → 中；仅广告类 → 低。等级旁边给可读理由（如命中『客户名单』8 处），不用读权重表。' +
      '**个人信息只认真实号码**（身份证含校验位、银行卡过 Luhn、手机号、邮箱、护照、车牌）；' +
      '文中只写「手机号」三个字不算命中。' +
      '命中词按**原文**返回（『客户名单』），便于判断命中是否成立；**真实号码仍掩码**，只给 1101**********1234 形态。' +
      '每篇文档给出命中的词、次数、所在段落；with_context=true 时额外返回命中位置上下文（命中词前后各 40 字，尽量对齐句子边界，其中的号码已掩码）。' +
      '**命中词前后 40 字出现《…法》《…条例》或「第 N 条」时标「疑似法规引用」**——只标记不压制，法条节选文档仍计入命中，由人判断是否误报。' +
      '**status 要看清楚**：complete 才能说"没有命中"；partial 只能读"已检测部分"；failed 表示无法判断。' +
      'failed_docs / unparsed_docs 是「没查到 ≠ 没问题」的文档；image_docs 是含图片但**未做 OCR** 的文档，不能据此宣称"未发现敏感信息"。' +
      '只做字面匹配：改写、同义表述、外语翻译识别不了。' +
      '**耗时与全库扫描**：每篇都要拉一次正文，主题内几十篇通常几十秒。' +
      '全库有近 3000 个主题、数万篇正文（实测每篇约 0.4 秒），**一次扫完要半小时以上且会被超时中断**，因此全库扫描默认按 50 个主题一片分批（约 2 分钟）：' +
      '不传 topic_ids 时先扫第一片，返回的 scope.topic_next_offset 就是下一片的起点，' +
      '再传 topic_offset=该值继续扫，直到 scope.topic_has_more 为 false。' +
      '全库巡检请按这个方式推进，或先用 topic_ids 收窄到具体主题。只读，不修改任何文档。',
    parameters: {
      type: 'object',
      properties: {
        topic_ids: {
          type: 'array',
          items: { type: 'integer' },
          description:
            '只扫这些主题下的文档。省略则扫描全库（会按 topic_offset/topic_limit 分片）。只接受正整数 topic_id；' +
            '手上是主题名称（如「客户服务中心」）时先用 docchain_topic_info 查出 ID。',
        },
        topic_id: { type: 'integer', description: '【兼容单数写法】等同 topic_ids: [该值]。' },
        doc_ids: {
          type: 'array',
          items: { type: 'integer' },
          description: '只扫这几篇文档；与 topic_ids 同时给时，范围仍是这几篇。文档不存在会直接报 NOT_FOUND。',
        },
        doc_id: { type: 'integer', description: '【兼容单数写法】等同 doc_ids: [该值]。' },
        topic_offset: {
          type: 'integer',
          description:
            '【全库分批用】从第几个主题开始扫（0 起，按主题 id 升序）。' +
            '全库有近 3000 个主题、数万篇正文，一次扫完要跑半小时以上且会被超时中断、报告大到没法用。' +
            '不传 topic_ids 时配合 topic_limit 分片推进：先扫一片，看返回的 scope.topic_next_offset 再扫下一片。',
        },
        topic_limit: {
          type: 'integer',
          description:
            '【全库分批用】本片最多扫几个主题，默认 50（实测约 280 篇、2 分钟）。' +
            '按每篇约 0.4 秒估算，想把单片压到 1 分钟内可传 20-30。0 或不传按默认值处理。',
        },
        categories: {
          type: 'array',
          items: { type: 'string' },
          description:
            '只扫这些类别，可传英文代码（SECRET/POLITICS/VIOLENCE/PORN/GAMBLE/DRUG/AD/PII/SEMANTIC）' +
            '或中文写法（企业涉密/政治敏感/暴恐违禁/色情低俗/赌博/毒品/广告垃圾/个人信息）。省略则全部。',
        },
        with_context: {
          type: 'boolean',
          description:
          '为 true 时返回每处的上下文（命中词前后各 40 字并尽量对齐句子边界，命中词按原文，其中的真实号码已掩码）。' +
            '默认 false 只给段落定位，避免把上下文塞进上下文窗口。用户问"在哪里"时再开。',
        },
        max_hits_per_doc: {
          type: 'integer',
          description: '每篇文档最多返回几个词条明细，默认 50。超出的计入 words_omitted，完整见报告。',
        },
      },
      additionalProperties: false,
    },
    concurrencySafe: () => true,
    timeoutMs: 30 * 60 * 1000,
    async run(args, exec) {
      const config = await serviceConfig(resolveServiceConfig);
      const hasDocArg = Object.prototype.hasOwnProperty.call(args, 'doc_ids')
        || Object.prototype.hasOwnProperty.call(args, 'doc_id');
      const hasTopicArg = Object.prototype.hasOwnProperty.call(args, 'topic_ids')
        || Object.prototype.hasOwnProperty.call(args, 'topic_id');
      const docIds = dedupeIds([
        ...(Array.isArray(args.doc_ids) ? args.doc_ids : []),
        ...(args.doc_id ? [args.doc_id] : []),
      ]);
      const topicIds = dedupeIds([
        ...(Array.isArray(args.topic_ids) ? args.topic_ids : []),
        ...(args.topic_id ? [args.topic_id] : []),
      ]);
      if (hasDocArg && !docIds.length) {
        throw new ToolError('CONFIG', 'doc_ids 是空数组：要么不传（默认全库），要么给出具体的正整数 doc_id');
      }
      if (hasTopicArg && !topicIds.length) {
        throw new ToolError('CONFIG', 'topic_ids 是空数组：要么不传（默认全库），要么给出具体的正整数 topic_id');
      }
      const userWords = Array.isArray(config.sensitive_words)
        ? config.sensitive_words
        : [];
      // 勾选的内置号码类型：配置给了数组（含空数组）→ 按勾选扫；未配置 → null（走默认行为）。
      const piiTypes = Array.isArray(config.sensitive_pii_types) ? config.sensitive_pii_types : null;

      return withAbort(
        runSensitiveScan(config, {
          docIds,
          topicIds,
          categories: Array.isArray(args.categories) ? args.categories : null,
          userWords,
          piiTypes,
          exec,
          ignoreCase: config.sensitive_ignore_case !== false,
          withContext: args.with_context === true,
          maxHitsPerDoc: Number(args.max_hits_per_doc) > 0 ? Number(args.max_hits_per_doc) : 50,
          topicOffset: Number(args.topic_offset) > 0 ? Number(args.topic_offset) : 0,
          topicLimit: Number(args.topic_limit) > 0 ? Number(args.topic_limit) : 0,
          signal: exec?.signal || null,
        }),
        exec?.signal,
      );
    },
  });

/** 正整数去重；非法值直接报错（与查重同口径，不静默忽略）。 */
function dedupeIds(list) {
  const out = [];
  const bad = [];
  for (const item of list) {
    const n = typeof item === 'string' && item.trim() !== '' ? Number(item) : item;
    if (typeof n === 'number' && Number.isInteger(n) && n > 0) {
      if (!out.includes(n)) out.push(n);
    } else {
      bad.push(String(item));
    }
  }
  if (bad.length) throw new ToolError('CONFIG', `含非法 ID：${bad.join('、')}。只能传正整数`);
  return out;
}

/** 与 docchain.js 的 serviceConfig 同义：缺配置时报可执行的错误。 */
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

export { sensitiveScanTool, extractDocText, writeReportFile, clearSensitiveIntentCache };
/** 清空意图识别的进程内缓存（测试用：让同一个词表能重新走一遍模型识别）。 */
function clearSensitiveIntentCache() { sensitiveIntentCache.clear(); }

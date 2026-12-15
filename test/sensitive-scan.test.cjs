/**
 * docchain_sensitive_scan 的测试。
 *
 * 全部离线运行：不联网、不需要 API Key。凡是涉及 HTTP 的部分都通过替换
 * global.fetch 注入假响应，这样既能验证「请求发了什么」，也能验证「返回怎么归一化」。
 *
 * 词条是**插件内置**的（lib/data/sensitive-words.js），工具运行时不读平台规则库，
 * 所以这里没有任何规则库接口的桩——一旦有人把读平台的代码加回来，
 * 「不访问规则库」那条测试会立刻失败。
 *
 * 重点保护五类踩过或容易踩的坑：
 *   1. 长表格 content 会被截断，完整文本在 html_content —— 只读一个字段必漏词；
 *   2. content 与 html_content 二选一会漏词，所以两个字段都要扫；
 *   3. 「单条命中≥70分直接判High」里也有「命中」二字，评分行判定顺序反了会误判；
 *   4. 上下文窗口里会漏出相邻敏感词或手机号（实测两次）；
 *   5. 密级标注/财经术语这类泛化词不能进计分类，否则整篇文档被误判高风险。
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const LIB = pathToFileURL(path.join(__dirname, '..', 'lib', 'tools', 'sensitive.js')).href;

let mod;
test.before(async () => {
  mod = await import(LIB);
});

const CONFIG = { docchain_url: 'http://example.test/llmdoc', docchain_api_key: 'k' };

/** 造一个假 fetch：按 URL 关键字路由，并记录所有请求。 */
function makeFetch(routes) {
  const calls = [];
  const fake = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', body: options.body });
    for (const [pattern, responder] of routes) {
      if (String(url).includes(pattern)) {
        const result = typeof responder === 'function' ? responder(url, options) : responder;
        return {
          ok: result.status ? result.status < 400 : true,
          status: result.status || 200,
          json: async () => result.body,
          text: async () => result.text ?? JSON.stringify(result.body),
        };
      }
    }
    return { ok: false, status: 404, json: async () => ({ success: false }), text: async () => '{}' };
  };
  fake.calls = calls;
  return fake;
}

// ---------------------------------------------------------------- 词表与来源

test('词库是插件内置的：不依赖网络，结果可复现', () => {
  const a = mod.buildRuleSet({});
  const b = mod.buildRuleSet({});
  assert.strictEqual(a.status, 'builtin');
  assert.strictEqual(a.source, 'builtin');
  assert.ok(a.word_count > 200, `内置词应足够覆盖，实际 ${a.word_count}`);
  assert.deepStrictEqual(
    a.words.map((w) => w.word).sort(),
    b.words.map((w) => w.word).sort(),
    '两次构建必须完全一致',
  );
});

test('泛化词降级为语义线索，不进计分类', () => {
  const rules = mod.buildRuleSet({});
  const category = new Map(rules.words.map((w) => [w.word, w.category]));
  // 密级标注：文档声明了保密属性，不代表内容机密
  for (const word of ['绝密', '机密', '内部资料', '仅限传阅']) {
    assert.strictEqual(category.get(word), 'SEMANTIC', `${word} 必须是语义线索`);
  }
  // 声明性用语：页眉页脚/免责声明里到处都是
  for (const word of ['请勿外传', '尚未公开']) {
    assert.strictEqual(category.get(word), 'SEMANTIC', `${word} 必须是语义线索`);
  }
  // 财经术语
  for (const word of ['下注', '盘口', '外围']) {
    assert.strictEqual(category.get(word), 'SEMANTIC', `${word} 必须是语义线索`);
  }
  // 日常用品 / 运动项目 / 文化词
  for (const word of ['浴盐', '冰壶', '溜冰', '萝莉', '正太']) {
    assert.strictEqual(category.get(word), 'SEMANTIC', `${word} 必须是语义线索`);
  }
});

test('强判别力词保留在计分类', () => {
  const rules = mod.buildRuleSet({});
  const category = new Map(rules.words.map((w) => [w.word, w.category]));
  assert.strictEqual(category.get('客户名单'), 'SECRET');
  assert.strictEqual(category.get('源代码'), 'SECRET');
  assert.strictEqual(category.get('渠道返点表'), 'SECRET');
  assert.strictEqual(category.get('算法参数表'), 'SECRET');
  assert.strictEqual(category.get('涉黄短视频'), 'PORN');
  assert.strictEqual(category.get('网络赌场'), 'GAMBLE');
  assert.strictEqual(category.get('上头水'), 'DRUG');
  assert.strictEqual(category.get('做任务返利'), 'AD');
});

test('同一个词不会同时出现在计分类与语义类', () => {
  const rules = mod.buildRuleSet({});
  const scoring = new Set(rules.words.filter((w) => w.category !== 'SEMANTIC').map((w) => w.word));
  const semantic = rules.words.filter((w) => w.category === 'SEMANTIC').map((w) => w.word);
  const both = semantic.filter((w) => scoring.has(w));
  assert.deepStrictEqual(both, [], '同词跨计分类与语义类会让等级说不清');
});

test('词条长度都在 2–12 字之间', () => {
  const rules = mod.buildRuleSet({});
  const bad = rules.words.filter((w) => {
    const len = [...w.word].length;
    return len < 2 || len > 12;
  });
  assert.deepStrictEqual(bad.map((w) => w.word), []);
});

test('extraWords：写成「类别:词」才进计分类，不写类别按语义线索', () => {
  const rules = mod.buildRuleSet({ extraWords: ['企业涉密:渠道返点表', '临时线索词'] });
  const category = new Map(rules.words.map((w) => [w.word, w.category]));
  assert.strictEqual(category.get('临时线索词'), 'SEMANTIC');
  // 已存在的同词同类别不会重复计入
  const dup = rules.words.filter((w) => w.word === '渠道返点表');
  assert.strictEqual(dup.length, 1);
});

// ---------------------------------------------------------------- 词表判定工具

test('classifyWord：长度、停用词、描述性后缀、断句符', () => {
  assert.strictEqual(mod.classifyWord('好').keep, false, '单字丢弃');
  assert.strictEqual(mod.classifyWord('利润').keep, false, '停用词丢弃');
  assert.strictEqual(mod.classifyWord('中奖').keep, false, '停用词丢弃');
  assert.strictEqual(mod.classifyWord('网络赌博的推广').keep, false, '描述性后缀丢弃');
  assert.strictEqual(mod.classifyWord('客户名单').keep, true);
  assert.strictEqual(mod.classifyWord('关于公司核心客户名单的说明').keep, false, '超长句丢弃');
  assert.strictEqual(mod.classifyWord('这一句；还有标点').keep, false, '整句丢弃');
});

test('parseScoreRow：单条阈值必须先于基础分判定', () => {
  const row = mod.parseScoreRow('单条命中≥60分直接判High');
  assert.strictEqual(row.kind, 'threshold');
  assert.strictEqual(row.value, 60);
  const reg = mod.parseScoreRow('单次命中基础分 +50（正则检测，不在词库）');
  assert.strictEqual(reg.kind, 'base');
  assert.strictEqual(reg.value, 50);
});

test('normalizeCategory：中文别名归一化', () => {
  assert.strictEqual(mod.normalizeCategory('经营秘密'), 'SECRET');
  assert.strictEqual(mod.normalizeCategory('技术秘密'), 'SECRET');
  assert.strictEqual(mod.normalizeCategory('色情描述'), 'PORN');
  assert.strictEqual(mod.normalizeCategory('毒品交易'), 'DRUG');
  assert.strictEqual(mod.normalizeCategory('诈骗话术'), 'AD');
  assert.strictEqual(mod.normalizeCategory('语义线索'), 'SEMANTIC');
  assert.strictEqual(mod.normalizeCategory('自创类别'), null);
});

// ---------------------------------------------------------------- 匹配与掩码

/** 用指定词表构造 matcher。 */
function matcherOf(pairs) {
  return {
    ignoreCase: true,
    entries: pairs.map(([word, category]) => ({ word, category, source: 't', needle: word.toLowerCase() })),
  };
}

test('maskWord：两个字及以下不能近似还原原文', () => {
  assert.strictEqual(mod.maskWord('机密'), '机*');
  assert.strictEqual(mod.maskWord('客户名单'), '客**单');
  assert.ok(!mod.maskWord('机密').includes('密'));
});

test('maskNumber：只保留结构性首尾', () => {
  const masked = mod.maskNumber('110101199001011234');
  assert.ok(masked.startsWith('1101'));
  assert.ok(masked.endsWith('1234'));
  assert.ok(!masked.includes('19900101'));
});

test('matchText：命中词、计数与上下文', () => {
  const hits = mod.matchText(
    '本文件包含客户名单与源代码，客户名单请勿外传。',
    matcherOf([['客户名单', 'SECRET'], ['源代码', 'SECRET']]),
    { piiEnabled: false },
  );
  const summary = hits.find((h) => h.kind === 'word_summary' && h.word === '客户名单');
  assert.ok(summary);
  assert.strictEqual(summary.count, 2, '同一词出现两次要计两次');
  const spots = hits.filter((h) => h.kind === 'word' && h.word === '客户名单');
  assert.strictEqual(spots.length, 2);
  assert.ok(spots[0].context_tail.length > 0, '上下文应带上后面的字');
  assert.ok(!spots[0].context_tail.includes('源代码'), '相邻敏感词必须被掩码');
  assert.ok(spots[0].context_tail.includes('源*码'), '相邻敏感词要以掩码形式出现');
});

test('matchText：长词优先，短词落在长词内部不重复计数', () => {
  const hits = mod.matchText('这里有一份客户名单。', matcherOf([['客户名单', 'SECRET'], ['名单', 'SECRET']]), {
    piiEnabled: false,
  });
  const summary = hits.filter((h) => h.kind === 'word_summary');
  assert.strictEqual(summary.length, 1);
  assert.strictEqual(summary[0].word, '客户名单');
});

test('matchText：全角与大小写归一后仍能命中', () => {
  const hits = mod.matchText('配置项 ＡＣＣＥＳＳＫＥＹ 为 xxx', matcherOf([['ACCESSKEY', 'SECRET']]), {
    piiEnabled: false,
  });
  assert.strictEqual(hits.filter((h) => h.kind === 'word_summary').length, 1);
});

test('matchText：上下文里的其它敏感词也必须掩码（实测泄漏过的脱敏漏洞）', () => {
  const entries = [
    { word: '数据接口清单', category: 'SECRET', source: 't', needle: '数据接口清单' },
    { word: '算法参数表', category: 'SECRET', source: 't', needle: '算法参数表' },
  ];
  const hits = mod.matchText('，另附「算法参数表」与「数据接口清单」。', { ignoreCase: true, entries }, { piiEnabled: false });
  const spots = hits.filter((h) => h.kind === 'word');
  assert.strictEqual(spots.length, 2);
  for (const spot of spots) {
    const windowText = `${spot.context_head}${spot.context_tail}`;
    assert.ok(!windowText.includes('算法参数表'), '上下文不得泄漏明文敏感词');
    assert.ok(!windowText.includes('数据接口清单'), '上下文不得泄漏明文敏感词');
  }
});

test('matchText：上下文里的号码也必须掩码（实测曾原样露出手机号）', () => {
  const entries = [{ word: '家庭住址', category: 'SECRET', source: 't', needle: '家庭住址' }];
  const hits = mod.matchText(
    '13870996431家庭住址：南昌市高新万科四季花城，联系 sckf@example.com',
    { ignoreCase: true, entries },
    { piiEnabled: false },
  );
  const spots = hits.filter((h) => h.kind === 'word');
  assert.strictEqual(spots.length, 1);
  const windowText = `${spots[0].context_head}${spots[0].context_tail}`;
  assert.ok(!/(?<!\d)1[3-9]\d{9}(?!\d)/.test(windowText), '上下文不得露出明文手机号');
  assert.ok(!windowText.includes('sckf@example.com'), '上下文不得露出明文邮箱');
});

// ---------------------------------------------------------------- PII

test('PII：真实号码命中，文字描述「手机号」不算', () => {
  const empty = { ignoreCase: true, entries: [] };
  const decoy = mod.matchText('请填写您的手机号和身份证号。', empty, { piiEnabled: true });
  assert.strictEqual(decoy.length, 0, '只写「手机号」三个字不能算命中');

  const idCard = mod.buildIdCard();
  const real = mod.matchText(`联系方式：13800138000，身份证 ${idCard}`, empty, { piiEnabled: true });
  const types = real.filter((h) => h.kind === 'pii').map((h) => h.pii_type);
  assert.ok(types.includes('手机号'), '真实手机号必须命中');
  assert.ok(types.includes('身份证'), '校验位正确的身份证必须命中');
});

test('validateIdCard：校验位不对的号码不算', () => {
  const good = mod.buildIdCard();
  assert.strictEqual(mod.validateIdCard(good), true);
  const wrongTail = good.slice(0, 17) + (good[17] === '0' ? '1' : '0');
  assert.strictEqual(mod.validateIdCard(wrongTail), false, '末位校验不对必须判否');
  assert.strictEqual(mod.validateIdCard(good.toLowerCase()), mod.validateIdCard(good), '大小写不能影响校验结论');
});

test('buildIdCard：生成的前 17 位固定、校验位由权重算出', () => {
  const id = mod.buildIdCard();
  assert.strictEqual(id.length, 18);
  assert.ok(id.startsWith('11010119900307'));
  assert.strictEqual(mod.validateIdCard(id), true);
});

test('luhn：银行卡必须过校验', () => {
  assert.strictEqual(mod.luhn('4111111111111111'), true);
  assert.strictEqual(mod.luhn('6222020200112233444'), false);
});

test('PII：同一个号码被身份证和银行卡同时匹配时只算一次，且归为身份证', () => {
  const empty = { ignoreCase: true, entries: [] };
  // 找一个既过身份证校验、又满 18 位卡号格式的号码
  let both = null;
  for (let i = 0; i < 4000 && !both; i += 1) {
    const candidate = mod.buildIdCard({ area: '420502', birthday: '20000101', seq: String(100 + i).padStart(3, '0') });
    if (mod.luhn(candidate)) both = candidate;
  }
  assert.ok(both, '应能构造出同时满足两种格式的号码');
  const hits = mod.matchText(`身份证号 ${both} 已登记`, empty, { piiEnabled: true });
  const types = hits.filter((h) => h.kind === 'pii').map((h) => h.pii_type);
  assert.deepStrictEqual(types, ['身份证'], '同一区间只保留最可信的一种类型');
  const total = hits.filter((h) => h.kind === 'pii').reduce((sum, h) => sum + h.count, 0);
  assert.strictEqual(total, 1, '不能把同一份内容算两次');
});

// ---------------------------------------------------------------- 定级

test('gradeDocument：按最重类别定级，文档再长也不升档', () => {
  const shortSecret = mod.gradeDocument([{ word: '客户名单', masked: '客**单', category: 'SECRET', count: 1 }]);
  const longAd = mod.gradeDocument([{ word: '刷单', masked: '刷*', category: 'AD', count: 999 }]);
  assert.strictEqual(shortSecret.level, 'high');
  assert.strictEqual(longAd.level, 'low', '大量广告命中也不能升成高风险');
  assert.ok(shortSecret.reason.includes('客**单'), '理由里要带具体词');
});

test('gradeDocument：语义线索不参与定级（密级标注不再判高风险）', () => {
  const onlySemantic = mod.gradeDocument([
    { word: '机密', masked: '机*', category: 'SEMANTIC', count: 12 },
    { word: '内部资料', masked: '内**料', category: 'SEMANTIC', count: 5 },
  ]);
  assert.strictEqual(onlySemantic.level, 'none');
  assert.ok(onlySemantic.reason.includes('语义线索'));
});

test('gradeDocument：真实身份证让文档判高', () => {
  const g = mod.gradeDocument([{ word: '身份证', masked: '1101****', category: 'PII', count: 2 }]);
  assert.strictEqual(g.level, 'high');
});

test('gradeDocument：只有手机号判中', () => {
  const g = mod.gradeDocument([{ word: '手机号', masked: '1380****', category: 'PII', count: 3 }]);
  assert.strictEqual(g.level, 'medium');
});

// ---------------------------------------------------------------- 报告

test('renderReportHtml：不出现明文命中词，等级理由可见', () => {
  const payload = {
    ok: true,
    status: 'complete',
    scope: { mode: 'topic_list', scanned_topic_ids: [10613], total_docs: 1, scanned_docs: 1, scanned_at: '2026-12-11T06:00:00Z' },
    rule_set: { status: 'builtin', source: 'builtin', word_count: 283 },
    grade_counts: { high: 1, medium: 0, low: 0, none: 0 },
    category_counts: { SECRET: 1 },
    total_hit_docs: 1,
    total_docs: 1,
    by_doc: [{
      doc_id: 140334,
      doc_name: '企业涉密测试.xlsx',
      topic_id: 10613,
      topic_name: '安全检测示例库',
      risk_level: 'high',
      risk_label: '高风险',
      reason: '因命中 『客**单』1 处',
      total_hits: 1,
      word_count: 1,
      by_category: { SECRET: 1 },
      words: [{ word: '客户名单', masked: '客**单', category: 'SECRET', count: 1 }],
      has_image: false,
    }],
    by_word: [{ word: '客户名单', masked: '客**单', category: 'SECRET', total_hits: 1, doc_count: 1, docs: [{ doc_id: 140334, doc_name: '企业涉密测试.xlsx', count: 1 }] }],
    semantic_review: [],
    failed_docs: [],
    unparsed_docs: [],
    image_docs: [],
    warnings: [],
    notes: [],
  };
  const html = mod.renderReportHtml(payload);
  assert.ok(html.includes('客**单'), '掩码词应出现');
  assert.ok(!html.includes('客户名单'), '报告不能出现明文敏感词');
  assert.ok(html.includes('高风险'));
  assert.ok(html.includes('因命中'));
  const opens = (html.match(/<details/g) || []).length;
  const closes = (html.match(/<\/details>/g) || []).length;
  assert.strictEqual(opens, closes, 'details 必须成对闭合');
});

test('renderReportHtml：图片盲区必须提示，不能宣称「未发现敏感信息」', () => {
  const payload = {
    ok: true,
    status: 'partial',
    scope: { mode: 'all_topics', total_docs: 1, scanned_docs: 1, scanned_at: '2026-12-11T06:00:00Z' },
    rule_set: { status: 'builtin', source: 'builtin', word_count: 283 },
    grade_counts: { high: 0, medium: 0, low: 0, none: 0 },
    total_hit_docs: 0,
    total_docs: 1,
    by_doc: [],
    by_word: [],
    semantic_review: [],
    failed_docs: [],
    unparsed_docs: [],
    image_docs: [{ doc_id: 110341, doc_name: '图片敏感信息测试文档.docx' }],
    warnings: ['有 1 篇文档含图片，本工具只扫文本、不做图片 OCR。'],
    notes: [],
  };
  const html = mod.renderReportHtml(payload);
  assert.ok(html.includes('图片'));
  assert.ok(html.includes('OCR'));
});

// ---------------------------------------------------------------- 扫描（走假 fetch）

test('runSensitiveScan：全程不访问任何规则库接口', async () => {
  const original = global.fetch;
  try {
    const fake = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 3001, topic_id: 10613, path: 'a.docx' } }],
      ['/v1/doc/read', {
        body: { chunks: [{ chunk_id: 0, content: '本文件包含客户名单与产品配方。' }] },
      }],
      ['/v1/topic/info', { body: { data: { id: 10613, name: '示例库' } } }],
    ]);
    global.fetch = fake;
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [3001] });
    // 工具只该碰这三个接口，绝不该出现规则库主题 / 规则文档读取
    for (const call of fake.calls) {
      assert.ok(!/topic_id=10578/.test(call.url), `不得访问规则库主题：${call.url}`);
      assert.ok(!/read_format=md/.test(call.url), `不得走规则文档的 md 读取：${call.url}`);
    }
    assert.strictEqual(scan.rule_set.status, 'builtin');
    assert.strictEqual(scan.rule_set.source, 'builtin');
    assert.strictEqual(scan.status, 'complete');
    assert.strictEqual(scan.by_doc.length, 1);
  } finally {
    global.fetch = original;
  }
});

test('runSensitiveScan：长表格截断回归 —— content 截断而 html_content 完整时仍要命中', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 2001, topic_id: 10613, path: '超长表格.docx' } }],
      ['/v1/doc/read', {
        body: {
          chunks: [
            // 关键：content 只截到一半，词只出现在 html_content 里
            { chunk_id: 0, content: '|1|企业涉密|供应商清', html_content: '<td>|1|企业涉密|供应商清单|高|</td>' },
          ],
        },
      }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [2001] });
    assert.strictEqual(scan.by_doc.length, 1, '截断的表格也必须被识别出命中');
    assert.ok(scan.by_doc[0].total_hits >= 1, '至少命中一次');
  } finally {
    global.fetch = original;
  }
});

test('runSensitiveScan：短块也要扫（3 字块可能是全部内容）', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 2003, topic_id: 10613, path: '短文.docx' } }],
      ['/v1/doc/read', { body: { chunks: [{ chunk_id: 0, content: '客户名单' }] } }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [2003] });
    assert.strictEqual(scan.by_doc.length, 1, '短于 15 字的块不能被当成空块丢掉');
  } finally {
    global.fetch = original;
  }
});

test('runSensitiveScan：表格块的 content 与 html_content 是同一段 HTML 时不能算两遍', async () => {
  const original = global.fetch;
  try {
    const sameHtml = '<table><tr><td>田盛智</td><td>4111111111111111</td></tr></table>';
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 2004, topic_id: 10613, path: '表格.docx' } }],
      ['/v1/doc/read', {
        body: {
          chunks: [
            { chunk_id: 0, type: 'table', content: sameHtml, html_content: sameHtml },
          ],
        },
      }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [2004] });
    assert.strictEqual(scan.by_doc.length, 1);
    const pii = scan.by_doc[0].words.filter((w) => w.category === 'PII');
    const total = pii.reduce((sum, w) => sum + w.count, 0);
    assert.strictEqual(total, 1, `同一个号码只能算一次，实际算了 ${total} 次`);
  } finally {
    global.fetch = original;
  }
});

test('runSensitiveScan：读取失败的文档单列，不能当成「干净」', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 2002, topic_id: 10613, path: '坏文档.docx' } }],
      ['/v1/doc/read', { status: 500, text: 'boom' }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [2002] });
    assert.strictEqual(scan.failed_docs.length, 1);
    assert.strictEqual(scan.by_doc.length, 0);
    assert.ok(scan.warnings.some((w) => w.includes('读取失败')));
    assert.ok(scan.status === 'partial' || scan.status === 'failed', '不能报成干净');
  } finally {
    global.fetch = original;
  }
});

test('runSensitiveScan：不存在的 doc_id 报 NOT_FOUND 而非「无命中」', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([['/v1/doc/filedetail', { status: 404, body: { success: false } }]]);
    await assert.rejects(
      () => mod.runSensitiveScan(CONFIG, { docIds: [999999] }),
      (error) => error.code === 'NOT_FOUND',
    );
  } finally {
    global.fetch = original;
  }
});

test('runSensitiveScan：categories 只扫指定类别', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 3002, topic_id: 10613, path: 'b.docx' } }],
      ['/v1/doc/read', { body: { chunks: [{ chunk_id: 0, content: '本文件包含客户名单，还有广告刷单。' }] } }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [3002], categories: ['企业涉密'] });
    assert.strictEqual(scan.by_doc.length, 1);
    const cats = Object.keys(scan.by_doc[0].by_category);
    assert.deepStrictEqual(cats, ['SECRET'], '只应命中企业涉密');
  } finally {
    global.fetch = original;
  }
});

// ---------------------------------------------------------------- 工具定义

test('工具定义：名称、参数可选、只读可并发、无规则库主题参数', async () => {
  const docchain = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'tools', 'docchain.js')).href);
  const built = docchain.buildDocchainTools(async () => CONFIG);
  const tool = built.find((t) => t.name === 'docchain_sensitive_scan');
  assert.ok(tool, '必须注册 docchain_sensitive_scan');
  assert.ok(!tool.parameters.required || tool.parameters.required.length === 0, '不传参数即全库扫描');
  for (const key of ['topic_ids', 'topic_id', 'doc_ids', 'doc_id', 'categories', 'with_context']) {
    assert.ok(tool.parameters.properties[key], `必须有 ${key} 参数`);
  }
  assert.strictEqual(
    tool.parameters.properties.rule_topic_id,
    undefined,
    '词条内置，不再暴露规则库主题参数',
  );
  assert.strictEqual(tool.isConcurrencySafe({}), true, '只读工具应可并发');
  assert.ok(tool.description.includes('最重类别'), '描述必须写明等级按最重类别判定');
  assert.ok(tool.description.includes('掩码'), '描述必须写明命中会掩码');
  assert.ok(tool.description.includes('内置'), '描述必须写明词条是内置的');
});

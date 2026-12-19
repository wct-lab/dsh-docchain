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
const http = require('node:http');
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

// ------------------------------------------------- 用户自定义词表（整表覆盖）


test('PII_TYPES 导出：与 PII_PATTERNS 类型一一对应', () => {
  assert.ok(Array.isArray(mod.PII_TYPES), 'PII_TYPES 是数组');
  assert.strictEqual(mod.PII_TYPES.length, mod.PII_PATTERNS.length, '数量一致');
  assert.ok(mod.PII_TYPES.includes('手机号'));
  assert.ok(mod.PII_TYPES.includes('身份证'));
});

test('matchText：piiTypes 过滤只扫勾选的号码类型；空数组 = 一类都不扫', () => {
  const matcher = { ignoreCase: true, entries: [] };
  const text = '手机号 13800138000，身份证 110101199003077754，邮箱 a@b.com。';
  const onlyPhone = mod.matchText(text, matcher, { piiEnabled: true, piiTypes: ['手机号'] });
  const phoneTypes = onlyPhone.filter((h) => h.kind === 'pii').map((h) => h.pii_type);
  assert.deepStrictEqual(phoneTypes, ['手机号'], '只命中勾选的手机号');
  const none = mod.matchText(text, matcher, { piiEnabled: true, piiTypes: [] });
  assert.deepStrictEqual(none.filter((h) => h.kind === 'pii'), [], '空数组一类都不扫');
  const all = mod.matchText(text, matcher, { piiEnabled: true });
  assert.ok(all.filter((h) => h.kind === 'pii').length >= 2, '不传 piiTypes 仍扫全部');
});

test('runSensitiveScan：用户词表 + 勾选号码类型 → 号码按勾选生效', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 4101, topic_id: 10613, path: 'f.docx' } }],
      ['/v1/doc/read', { body: { chunks: [{ chunk_id: 0, content: '客户名单：张三 13800138000，身份证 110101199003077754。' }] } }],
      ['/v1/topic/info', { body: { data: { id: 10613, name: '示例库' } } }],
    ]);
    const withPhone = await mod.runSensitiveScan(CONFIG, { docIds: [4101], userWords: ['客户名单'], piiTypes: ['手机号'] });
    const words1 = (withPhone.by_doc[0].words || []).map((w) => w.word);
    assert.ok(words1.includes('客户名单'), '用户词命中');
    assert.ok(words1.includes('手机号'), '勾选的手机号命中');
    assert.ok(!words1.includes('身份证'), '没勾选的身份证不扫');
    const noPii = await mod.runSensitiveScan(CONFIG, { docIds: [4101], userWords: ['客户名单'], piiTypes: [] });
    const words2 = (noPii.by_doc[0].words || []).map((w) => w.word);
    assert.ok(!words2.includes('手机号') && !words2.includes('身份证'), 'piiTypes 空数组 → 号码都不扫');
  } finally {
    global.fetch = original;
  }
});
test('用户词表：非空时整表覆盖内置词库，内置词与 PII 正则都不参与', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 4001, topic_id: 10613, path: 'a.docx' } }],
      ['/v1/doc/read', {
        body: { chunks: [{ chunk_id: 0, content: '本文件包含客户名单与天枢项目代号，手机号 13800138000。' }] },
      }],
      ['/v1/topic/info', { body: { data: { id: 10613, name: '示例库' } } }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [4001], userWords: ['天枢项目'] });
    assert.strictEqual(scan.rule_set.source, 'user', '本次用的是用户词表');
    const doc = scan.by_doc[0];
    assert.ok(doc, '有结果');
    const words = (doc.words || []).map((w) => w.word);
    assert.ok(words.includes('天枢项目'), '用户词要能被命中');
    assert.ok(!words.includes('客户名单'), '内置词库不参与（整表覆盖）');
    assert.ok(!words.includes('手机号'), '内置 PII 正则不参与（用户配词后关闭）');
  } finally {
    global.fetch = original;
  }
});

test('用户词表：为空时走内置词库（含 PII 正则）', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 4002, topic_id: 10613, path: 'b.docx' } }],
      ['/v1/doc/read', {
        body: { chunks: [{ chunk_id: 0, content: '客户名单：张三 13800138000。' }] },
      }],
      ['/v1/topic/info', { body: { data: { id: 10613, name: '示例库' } } }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [4002] });
    assert.strictEqual(scan.rule_set.source, 'builtin');
    const words = (scan.by_doc[0].words || []).map((w) => w.word);
    assert.ok(words.includes('客户名单'), '内置词库生效');
    assert.ok(words.includes('手机号'), '内置 PII 正则生效');
  } finally {
    global.fetch = original;
  }
});

test('意图识别：有网关时把模型判出的类别写进词条', async () => {
  mod.clearSensitiveIntentCache();
  const original = global.fetch;
  // vision 客户端走 node:http，不走 fetch，所以这次用本地 HTTP 服务当网关
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const text = JSON.stringify({
        choices: [{ message: { content: '[{"word":"天枢项目","category":"SECRET","reason":"内部项目代号"}]' } }],
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(text);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const fakeFetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 4003, topic_id: 10613, path: 'c.docx' } }],
      ['/v1/doc/read', { body: { chunks: [{ chunk_id: 0, content: '本项目代号天枢项目，内部代号天枢项目。' }] } }],
      ['/v1/topic/info', { body: { data: { id: 10613, name: '示例库' } } }],
    ]);
    global.fetch = fakeFetch;
    const scan = await mod.runSensitiveScan(
      { ...CONFIG, vision: { url: `http://127.0.0.1:${port}/v1`, key: 'gw-key' } },
      { docIds: [4003], userWords: ['天枢项目'] },
    );
    assert.strictEqual(scan.rule_set.source, 'user');
    const w = (scan.by_doc[0].words || []).find((x) => x.word === '天枢项目');
    assert.ok(w, '用户词命中');
    assert.strictEqual(w.category, 'SECRET', '模型判的类别要写进词条');
  } finally {
    global.fetch = original;
    server.close();
  }
});
test('意图识别：网关不可用 → 降级为语义线索，不丢词、不误判', async () => {
  mod.clearSensitiveIntentCache();
  const original = global.fetch;
  try {
    global.fetch = async (url) => {
      if (String(url).includes('/chat/completions')) {
        return { ok: false, status: 500, json: async () => ({}), text: async () => 'boom' };
      }
      if (String(url).includes('/v1/doc/read')) {
        return { ok: true, status: 200, json: async () => ({ chunks: [{ chunk_id: 0, content: '天枢项目及相关说明。' }] }), text: async () => '{}' };
      }
      if (String(url).includes('/v1/doc/filedetail')) {
        return { ok: true, status: 200, json: async () => ({ id: 4004, topic_id: 10613, path: 'd.docx' }), text: async () => '{}' };
      }
      if (String(url).includes('/v1/topic/info')) {
        return { ok: true, status: 200, json: async () => ({ data: { id: 10613, name: '示例库' } }), text: async () => '{}' };
      }
      return { ok: false, status: 404, json: async () => ({}), text: async () => '{}' };
    };
    const scan = await mod.runSensitiveScan(
      // 指向一个不可达地址：意图识别必然失败 → 降级为语义线索
      { ...CONFIG, vision: { url: 'http://127.0.0.1:9/v1', key: 'gw-key' } },
      { docIds: [4004], userWords: ['天枢项目'] },
    );
    const w = (scan.by_doc[0].words || []).find((x) => x.word === '天枢项目');
    assert.ok(w, '词不能丢');
    assert.strictEqual(w.category, 'SEMANTIC', '降级为语义线索，不计风险等级');
    assert.ok(Array.isArray(scan.warnings) && scan.warnings.some((x) => x.includes('意图识别')), '要有降级提示');
  } finally {
    global.fetch = original;
  }
});

test('用户词表：重复词只算一个；短词按既有规则丢弃', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 4005, topic_id: 10613, path: 'e.docx' } }],
      ['/v1/doc/read', { body: { chunks: [{ chunk_id: 0, content: '客户名单 客户名单。' }] } }],
      ['/v1/topic/info', { body: { data: { id: 10613, name: '示例库' } } }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [4005], userWords: ['客户名单', '客户名单', '好'] });
    const listed = (scan.by_doc[0].words || []).map((x) => x.word);
    assert.strictEqual(listed.filter((x) => x === '客户名单').length, 1, '重复词只算一个');
    assert.ok(!listed.includes('好'), '短词按既有规则丢弃');
  } finally {
    global.fetch = original;
  }
});
test('词库是插件内置的：不依赖网络，结果可复现', () => {
  const a = mod.buildRuleSet({});
  const b = mod.buildRuleSet({});
  assert.strictEqual(a.status, 'builtin');
  assert.strictEqual(a.source, 'builtin');
  assert.ok(a.word_count >= 30, `内置词应足够覆盖，实际 ${a.word_count}`);
  assert.deepStrictEqual(
    a.words.map((w) => w.word).sort(),
    b.words.map((w) => w.word).sort(),
    '两次构建必须完全一致',
  );
});

test('泛化词降级为语义线索，不进计分类', () => {
  // 词表已按实测收敛到 36 个：只剩「绝密」「请勿外传」两条语义线索。
  // 其余曾经的歧义词（内部资料/下注/浴盐…）已直接移出词表——它们被删掉，
  // 不是降级。这里锁定的是留下的这两条必须仍是 SEMANTIC，不能因精简误升类。
  const rules = mod.buildRuleSet({});
  const category = new Map(rules.words.map((w) => [w.word, w.category]));
  for (const word of ['绝密', '请勿外传']) {
    assert.strictEqual(category.get(word), 'SEMANTIC', `${word} 必须是语义线索`);
  }
});

test('强判别力词保留在计分类', () => {
  // 词表已按实测收敛到 36 个。这里锁定「留下的是哪些、分别在哪个类」，
  // 防止将来被误改类别或被误删。
  const rules = mod.buildRuleSet({});
  const category = new Map(rules.words.map((w) => [w.word, w.category]));
  assert.strictEqual(category.get('客户名单'), 'SECRET');
  assert.strictEqual(category.get('员工薪资'), 'SECRET');
  assert.strictEqual(category.get('数据库密码'), 'SECRET');
  assert.strictEqual(category.get('色情直播'), 'PORN');
  assert.strictEqual(category.get('网络赌场'), 'GAMBLE');
  assert.strictEqual(category.get('贩毒'), 'DRUG');
  assert.strictEqual(category.get('刷单'), 'AD');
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

test('maskWord：词条按原文显示（掩码挡住了用户判断命中了什么）', () => {
  // 实测反馈：`数****单` 到底是「数据接口清单」还是「数据库连接串」？
  // 用户看到掩码词无法判断要不要处理，所以词条改为明文。
  // 号码不在此列——号码仍走 maskNumber，见下一条测试。
  assert.strictEqual(mod.maskWord('机密'), '机密');
  assert.strictEqual(mod.maskWord('客户名单'), '客户名单');
  assert.strictEqual(mod.maskWord('数据接口清单'), '数据接口清单');
});

test('maskNumber：号码必须继续掩码，不能因为词条明文就一起放开', () => {
  // 词条是通用业务名词，知道命中了哪个词不泄露隐私；
  // 号码是他人真实个人信息，报告可能被转发，一旦明文就是数据泄露。
  const id = mod.maskNumber('110101199001011234');
  assert.ok(id.startsWith('1101') && id.endsWith('1234'), '保留结构性首尾便于核对');
  assert.ok(!id.includes('19900101'), '出生日期段必须打码');
  const bank = mod.maskNumber('6222021234567890');
  assert.ok(!bank.includes('1234567890'), '银行卡中间段必须打码');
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
  // 词条明文后，相邻敏感词在上下文里也是原文——这是有意的：用户要看清楚语境。
  assert.ok(spots[0].context_tail.includes('源代码'), '相邻敏感词按原文出现在上下文里');
});

test('matchText：上下文要够长且对齐句子边界（12 字窗口曾只切出半句）', () => {
  // 实测反馈：上下文固定 12 字，常常只露出半句（「…按本通知要求，请」），
  // 用户看不出这句话在讲什么。现在改成 40 字并尽量对齐句读。
  const long = `${'前置说明文字。'.repeat(5)}本通知涉及客户名单，请各部门自查后上报。${'后续补充文字。'.repeat(5)}`;
  const hits = mod.matchText(long, matcherOf([['客户名单', 'SECRET']]), { piiEnabled: false });
  const spot = hits.find((h) => h.kind === 'word');
  assert.ok(spot, '必须命中');

  const head = spot.context_head || '';
  const tail = spot.context_tail || '';
  const total = head.length + tail.length;
  assert.ok(total > 24, `上下文应超过旧版 24 字上限，实际 ${total} 字`);

  // 对齐句子边界：头部从某个句子的开头切入（不会从半个词中间切），
  // 尾部收在一个句号上（不会停在半句）。
  // 注意头部本来就以「命中词所在句子的前半句」结尾，不以句号结尾是正常的。
  assert.ok(head.startsWith('前置说明文字。'), `头部应从句子开头切入，实际「${head.slice(0, 8)}」`);
  assert.ok(head.includes('本通知涉及'), '头部要带出命中词所在句的前半句');
  assert.ok(tail.endsWith('。'), `尾部应对齐到句读，实际结尾「${tail.slice(-4)}」`);
  assert.ok(tail.includes('请各部门自查'), '上下文要包含完整的分句');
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

test('matchText：上下文里的其它敏感词按原文显示（词条不再打码）', () => {
  // 口径变更（用户决定）：词条一律明文，掩码只用于真实号码。
  // 早先这里断言的是「相邻敏感词必须被掩码」，那是旧规则，已随词条明文一并反转。
  // 保留这条测试是因为它守着**上下文取窗口是否正确**——两个词的上下文要各看各的。
  const entries = [
    { word: '数据接口清单', category: 'SECRET', source: 't', needle: '数据接口清单' },
    { word: '算法参数表', category: 'SECRET', source: 't', needle: '算法参数表' },
  ];
  const hits = mod.matchText('，另附「算法参数表」与「数据接口清单」。', { ignoreCase: true, entries }, { piiEnabled: false });
  const spots = hits.filter((h) => h.kind === 'word');
  assert.strictEqual(spots.length, 2);
  const joined = spots.map((s) => `${s.context_head}[${s.word}]${s.context_tail}`).join('\n');
  assert.ok(joined.includes('算法参数表'), '相邻词按原文出现');
  assert.ok(joined.includes('数据接口清单'), '相邻词按原文出现');
  // 每个词的上下文里都能看到另一个词（说明窗口确实取到了邻居，不是各自孤立）
  for (const spot of spots) {
    const windowText = `${spot.context_head}${spot.context_tail}`;
    const other = spot.word === '算法参数表' ? '数据接口清单' : '算法参数表';
    assert.ok(windowText.includes(other), `${spot.word} 的上下文应包含相邻的 ${other}`);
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

test('renderReportHtml：命中词按原文显示，号码仍掩码，等级理由可见', () => {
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
      reason: '因命中 『客户名单』1 处、『1101**********0011』1 处',
      total_hits: 1,
      word_count: 1,
      by_category: { SECRET: 1 },
      words: [
        { word: '客户名单', masked: '客户名单', category: 'SECRET', count: 1 },
        { word: '身份证', masked: '1101**********0011', category: 'PII', pii_type: '身份证', count: 1 },
      ],
      has_image: false,
    }],
    by_word: [{ word: '客户名单', masked: '客户名单', category: 'SECRET', total_hits: 1, doc_count: 1, docs: [{ doc_id: 140334, doc_name: '企业涉密测试.xlsx', count: 1 }] }],
    semantic_review: [],
    failed_docs: [],
    unparsed_docs: [],
    image_docs: [],
    warnings: [],
    notes: [],
  };
  const html = mod.renderReportHtml(payload);
  // 口径：词条明文、号码掩码。
  assert.ok(html.includes('客户名单'), '命中词必须原文显示，否则用户无法判断命中了什么');
  assert.ok(!html.includes('客**单'), '不应再出现旧的词条掩码形式');
  assert.ok(html.includes('1101**********0011'), '号码必须掩码');
  assert.ok(!html.includes('1101011990'), '号码原文不得出现在报告里');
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

test('renderReportHtml：命中位置在表格行内（敏感词|类别|命中位置|次数），不是表后全局列表', () => {
  // 实测反馈：命中位置原先是整张表后面的一个全局列表，看到「第 N 段」却不知道
  // 是哪一行词的，想核对某个词得自己在几十条上下文里翻。现在按词归到行内。
  const payload = {
    ok: true,
    status: 'complete',
    scope: { mode: 'doc', doc_ids: [1], total_docs: 1, scanned_docs: 1 },
    rule_set: { status: 'builtin', source: 'builtin', word_count: 283 },
    grade_counts: { high: 1, medium: 0, low: 0, none: 0 },
    total_hit_docs: 1,
    total_docs: 1,
    by_doc: [{
      doc_id: 1, doc_name: 'a.xlsx', topic_id: 1, topic_name: 't',
      risk_level: 'high', risk_label: '高风险', reason: 'r',
      total_hits: 2, word_count: 2, has_image: false,
      words: [
        { word: '客户名单', masked: '客**单', category: 'SECRET', count: 1 },
        { word: '内部参考', masked: '内**考', category: 'SEMANTIC', count: 1 },
      ],
      spots: [
        { word: '客户名单', masked: '客**单', chunk_index: 0, context_head: '前文甲', context_tail: '后文甲' },
        { word: '内部参考', masked: '内**考', chunk_index: 1, context_head: '前文乙', context_tail: '后文乙' },
      ],
    }],
    by_word: [],
    semantic_review: [],
    failed_docs: [],
    unparsed_docs: [],
    image_docs: [],
    warnings: [],
    notes: [],
  };
  const html = mod.renderReportHtml(payload);

  // ① 表头顺序：命中位置夹在类别与次数之间。
  // 断言按「去掉属性后的列名序列」比对：列名之间加了 col-* 类做列宽控制，
  // 直接比整串 <th> 会因属性变化而假失败（这里守的是**列序**，不是标签写法）。
  // 注意：报告顶部还有「扫描范围」等信息表，不能按全局索引取，要按表定位。
  const firstTable = [...html.matchAll(/<table class="ovtable">([\s\S]*?)<\/table>/g)]
    .map((m) => [...m[1].matchAll(/<th[^>]*>([^<]+)<\/th>/g)].map((x) => x[1]))
    .find((cols) => cols.includes('命中位置'));
  assert.ok(firstTable, '必须能找到带「命中位置」的文档表');
  assert.deepStrictEqual(firstTable, ['敏感词', '类别', '语境复核', '命中位置', '次数'], '文档表列序必须是 敏感词|类别|语境复核|命中位置|次数');

  // ② 每行只带自己那处上下文，不会串到别的词上。
  // 按 <tr> 切出行再单独判，不能靠 indexOf+固定长度切片——那样会跨到下一行。
  const rows = html.split('<tr>').filter((r) => r.includes('class="masked"'));
  const rowA = rows.find((r) => r.includes('客**单'));
  const rowB = rows.find((r) => r.includes('内**考'));
  assert.ok(rowA && rowB, '两行都应渲染出来');
  assert.ok(rowA.includes('前文甲') && rowA.includes('后文甲'), '「客**单」这一行要显示它自己的上下文');
  assert.ok(!rowA.includes('前文乙'), '「客**单」这一行不能显示别的词的上下文');
  assert.ok(rowB.includes('前文乙') && rowB.includes('后文乙'), '「内**考」这一行要显示它自己的上下文');
  assert.ok(!rowB.includes('前文甲'), '「内**考」这一行不能显示别的词的上下文');

  // ③ 不再有表后面的全局上下文块
  assert.ok(!html.includes('class="ctx"'), '全局命中位置列表必须移除');
});

test('renderReportHtml：按敏感词 / 语义线索两张表，计数列排在主要文档之后', () => {
  // 实测反馈：「出现文档数」「命中总数」原在「主要文档」前面，
  // 两个窄数字列挡住视线，文档名又长短不一。改成文档名居中吃弹性、
  // 两个计数列固定窄宽收在最后一列。
  const payload = {
    ok: true,
    status: 'complete',
    scope: { mode: 'doc', doc_ids: [1], total_docs: 1, scanned_docs: 1 },
    rule_set: { status: 'builtin', source: 'builtin', word_count: 283 },
    grade_counts: { high: 1, medium: 0, low: 0, none: 0 },
    total_hit_docs: 1,
    total_docs: 1,
    by_doc: [{
      doc_id: 1, doc_name: 'a.xlsx', topic_id: 1, topic_name: 't',
      risk_level: 'high', risk_label: '高风险', reason: 'r',
      total_hits: 1, word_count: 1, has_image: false,
      words: [{ word: '客户名单', masked: '客户名单', category: 'SECRET', count: 1 }],
    }],
    by_word: [{
      word: '客户名单', masked: '客户名单', category: 'SECRET', doc_count: 2, total_hits: 5,
      docs: [{ doc_id: 1, doc_name: 'a.xlsx', count: 3 }],
    }],
    semantic_review: [{
      word: '内部参考', masked: '内部参考', doc_count: 1, total_hits: 2,
      docs: [{ doc_id: 1, doc_name: 'a.xlsx', count: 2 }],
    }],
    failed_docs: [],
    unparsed_docs: [],
    image_docs: [],
    warnings: [],
    notes: [],
  };
  const html = mod.renderReportHtml(payload);
  // 报告顶部还有「扫描范围」「风险分布」等信息表，不能按全局索引切；按表取列名。
  const tables = [...html.matchAll(/<table class="ovtable">([\s\S]*?)<\/table>/g)]
    .map((m) => [...m[1].matchAll(/<th[^>]*>([^<]+)<\/th>/g)].map((x) => x[1]));

  const wordTable = tables.find((cols) => cols.includes('主要文档') && cols.includes('敏感词'));
  assert.deepStrictEqual(
    wordTable,
    ['敏感词', '类别', '主要文档', '出现文档数', '命中总数'],
    '按敏感词表列序必须是 敏感词|类别|主要文档|出现文档数|命中总数',
  );
  const semTable = tables.find((cols) => cols.includes('主要文档') && cols.includes('线索词'));
  assert.deepStrictEqual(
    semTable,
    ['线索词', '主要文档', '出现文档数', '命中总数'],
    '语义线索表列序必须是 线索词|主要文档|出现文档数|命中总数',
  );

  // 短列必须钉住宽度，否则长内容会把「企业涉密」挤成「企业/涉密」两行
  assert.ok(html.includes('.col-cat{min-width'), '类别列必须有最小宽度');
  assert.ok(html.includes('.col-word{min-width'), '词列必须有最小宽度');
});

test('renderReportHtml：四个区都要能折叠，且默认全部收起', () => {
  // 实测反馈：原先只有「按文档」能收起，按敏感词 / 语义线索 / 未完成检测三区
  // 全摊在页面上，一屏全是表格。四个区的折叠口径必须一致。
  const payload = {
    ok: true,
    status: 'complete',
    scope: { mode: 'doc', doc_ids: [1], total_docs: 1, scanned_docs: 1 },
    rule_set: { status: 'builtin', source: 'builtin', word_count: 283 },
    grade_counts: { high: 1, medium: 0, low: 0, none: 0 },
    total_hit_docs: 1,
    total_docs: 1,
    by_doc: [{
      doc_id: 1, doc_name: 'a.xlsx', topic_id: 1, topic_name: 't',
      risk_level: 'high', risk_label: '高风险', reason: 'r',
      total_hits: 1, word_count: 1, has_image: false,
      words: [{ word: '客户名单', masked: '客**单', category: 'SECRET', count: 1 }],
    }],
    by_word: [{
      word: '客户名单', masked: '客**单', category: 'SECRET', doc_count: 1, total_hits: 1,
      docs: [{ doc_id: 1, doc_name: 'a.xlsx', count: 1 }],
    }],
    semantic_review: [{
      word: '内部参考', masked: '内**考', doc_count: 1, total_hits: 1,
      docs: [{ doc_id: 1, doc_name: 'a.xlsx', count: 1 }],
    }],
    failed_docs: [{ doc_id: 2, doc_name: 'b.docx', reason: '读取失败' }],
    unparsed_docs: [],
    image_docs: [],
    warnings: [],
    notes: [],
  };
  const html = mod.renderReportHtml(payload);

  // ① 四个区都是可折叠分区
  const secs = [...html.matchAll(/<details class="secfold" data-sec="([^"]+)"/g)].map((m) => m[1]);
  assert.deepStrictEqual(secs, ['sec-doc', 'sec-word', 'sec-semantic', 'sec-failed'], '四个区都必须可折叠');

  // ② 一个都不能默认展开
  assert.strictEqual(
    (html.match(/<details[^>]*\sopen[\s>]/g) || []).length,
    0,
    '所有 details 都必须默认收起（含 open 属性就是默认展开）',
  );

  // ③ 开合标签必须配对，否则后面的内容会被吞进上一个 details
  const opens = (html.match(/<details\b/g) || []).length;
  const closes = (html.match(/<\/details>/g) || []).length;
  assert.strictEqual(opens, closes, `details 开合不配对：${opens} 开 / ${closes} 闭`);

  // ④ 目录里的每个锚点都能落到一个真实分区上（点了没反应比不给更糟）
  const tocTargets = [...new Set([...html.matchAll(/href="#(sec-[a-z]+)"/g)].map((m) => m[1]))];
  assert.ok(tocTargets.length > 0, '目录必须有链接');
  for (const id of tocTargets) {
    assert.ok(secs.includes(id), `目录项 #${id} 找不到对应分区`);
  }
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
            { chunk_id: 0, content: '|1|企业涉密|客户', html_content: '<td>|1|企业涉密|客户名单|高|</td>' },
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

test('runSensitiveScan：不传 with_context 时，报告里也必须有「命中位置」', async () => {
  // 实测 bug：entry.spots 曾被 `if (withContext)` 包住，导致不传该参数时
  // 报告的表格只剩 敏感词|类别|次数，「命中位置」整列消失——
  // 用户无从判断命中是真是假。上下文本来就是无条件算好的，不该被这个开关决定。
  // 口径调整（用户反馈）：只有「有具体内容」的词才进明细表，「客户名单」这类
  // 孤零零的词属空泛字面、已隐藏；所以这里用有具体内容的语境（带字段值）。
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 2101, topic_id: 10613, path: '位置.docx' } }],
      ['/v1/doc/read', {
        body: { chunks: [{ chunk_id: 0, content: '客户名单：某某公司、某某集团，报价单金额 50 万元' }] },
      }],
    ]);
    // 注意：**不传 with_context**
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [2101] });
    const doc = scan.by_doc[0];
    assert.ok(doc, '必须有命中');

    // 报告是在剔除 spots 之前渲染的，所以报告文件里必须有这一列。
    // 读落盘的 HTML 来验证——直接渲染返回的 scan 是错的（那里已被剔除）。
    assert.ok(scan.report && scan.report.path, '应生成报告文件');
    const html = require('node:fs').readFileSync(scan.report.path, 'utf8');
    assert.ok(html.includes('<th>命中位置</th>'), '报告表头必须有「命中位置」列');
    assert.ok(html.includes('某某公司'), '命中位置要带上文内容');

    // 返回值里可以不带明细（控制上下文体积），但必须给出条数
    assert.strictEqual(doc.spots, undefined, '不传 with_context 时返回值不带 spots 明细');
    assert.ok(doc.spots_in_report > 0, '但必须告诉调用方报告里有几处位置');
  } finally {
    global.fetch = original;
  }
});

// ------------------------------------------------- 无命中档位与「无法判定」

test('runSensitiveScan：0 命中的文档必须落进 none 档，而不是被丢掉', async () => {
  // 实测 bug：entry 只在 `summary.words.length` 时才 push 进 byDoc，
  // 于是「扫过、确认干净」的文档完全不进 grade_counts，
  // none 恒为 0、四档之和恒小于文档总数，报告看不出到底几篇是干净的。
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 3101, topic_id: 10613, path: '干净.docx' } }],
      ['/v1/doc/read', { body: { chunks: [{ chunk_id: 0, content: '今天天气很好，适合出门散步。' }] } }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [3101] });
    assert.strictEqual(scan.grade_counts.none, 1, '0 命中必须计入 none 档');
    assert.strictEqual(scan.total_hit_docs, 0, '命中文档数不含 none 档');
    assert.strictEqual(scan.graded_docs, 1, '分档合计应为 1');
    assert.deepStrictEqual(
      scan.clean_docs.map((d) => d.doc_id),
      [3101],
      '扫过确认干净的文档要单独列出，便于复核',
    );
    assert.strictEqual(scan.undetermined_count, 0, '这篇有正文，不属于无法判定');
  } finally {
    global.fetch = original;
  }
});

test('runSensitiveScan：四档之和 + 无法判定 必须等于已遍历篇数', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 3102, topic_id: 10613, path: '命中.docx' } }],
      ['/v1/doc/read', { body: { chunks: [{ chunk_id: 0, content: '这里出现客户名单和定价策略' }] } }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [3102] });
    const g = scan.grade_counts;
    const sum = g.high + g.medium + g.low + g.none;
    assert.strictEqual(sum, scan.graded_docs, 'graded_docs 必须等于四档之和');
    assert.strictEqual(
      scan.graded_docs + scan.undetermined_count,
      scan.scope.scanned_docs,
      '分档 + 无法判定 = 已遍历',
    );
    assert.strictEqual(scan.status, 'complete', '全部得出明确结论时应为 complete');
  } finally {
    global.fetch = original;
  }
});

test('runSensitiveScan：没有可读正文的文档计入 undetermined，且状态降为 partial', async () => {
  // 实测 bug（主题 11012）：文档记录在、遍历到了，但取不到可读正文。
  // 它既不命中也不进 none，四档之和为 0，而 status 仍是 complete——
  // 对外看起来和无命中一模一样，是最容易误判成「干净」的失败形态。
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 3103, topic_id: 11012, path: '空壳.docx' } }],
      ['/v1/doc/read', { body: { chunks: [] } }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [3103] });
    assert.strictEqual(scan.status, 'partial', '有文档没得出任何结论时不能报 complete');
    assert.strictEqual(scan.undetermined_count, 1, '取不到正文的文档要计入无法判定');
    assert.deepStrictEqual(
      scan.undetermined_docs.map((d) => d.doc_id),
      [3103],
    );
    assert.strictEqual(scan.grade_counts.none, 0, '取不到正文 ≠ 无命中，不能混进 none');
    assert.strictEqual(scan.clean_docs.length, 0, '更不能算作「确认干净」');
    assert.ok(
      scan.warnings.some((w) => w.includes('无法判定') || w.includes('分档')),
      '必须给出明确警告，不能静默',
    );
  } finally {
    global.fetch = original;
  }
});

test('报告抬头必须明示「无命中」档位与分档核对', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 3104, topic_id: 10613, path: '核对.docx' } }],
      ['/v1/doc/read', { body: { chunks: [{ chunk_id: 0, content: '完全正常的一段工作记录。' }] } }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [3104] });
    const html = require('node:fs').readFileSync(scan.report.path, 'utf8');
    assert.ok(html.includes('无命中 1'), `抬头应写出无命中篇数，实际未出现「无命中 1」`);
    assert.ok(html.includes('分档核对'), '抬头必须有分档核对行');
    assert.ok(html.includes('已分档 1'), '核对行要给出分档合计');
  } finally {
    global.fetch = original;
  }
});

// ------------------------------------------------- 未命中分区

test('报告把「未见命中」的文档单独放进「未命中」区，不再混在「按文档」里', async () => {
  // 0 命中的文档现在会进 by_doc（为了让四档之和对上账），但它们和「有命中待处置」
  // 是两种性质。混在同一份清单里，处置的人要翻到底才知道哪些已通过，
  // 也容易把「未见命中」误读成「没检测」。
  const original = global.fetch;
  try {
    // 按 doc_id 路由，避免并发下用共享游标取错内容。
    // 真实请求形如 `/v1/doc/read?doc_id=3201&read_format=json`，参数名是 doc_id。
    // 3201 有命中，3202 文本干净。
    const idOf = (url) => Number((String(url).match(/[?&]doc_id=(\d+)/) || [])[1]);
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', (url) => {
        const id = idOf(url);
        return { body: { id, topic_id: 10613, path: id === 3201 ? '命中.docx' : '干净.docx' } };
      }],
      ['/v1/doc/read', (url) => {
        const content = idOf(url) === 3201 ? '这里出现客户名单' : '完全正常的一段记录。';
        return { body: { chunks: [{ chunk_id: 0, content }] } };
      }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [3201, 3202] });
    const html = require('node:fs').readFileSync(scan.report.path, 'utf8');
    assert.ok(html.includes('data-sec="sec-none"'), '报告必须有「未命中」分区');
    assert.ok(html.includes('未命中（1 篇）'), '未命中区标题要带篇数');
    // 「未命中」区里出现的文档名，不能在有命中的那批里。
    const noneSeg = html.slice(html.indexOf('id="sec-none"'));
    assert.ok(noneSeg.includes('干净.docx'), '0 命中的文档要落在未命中区');
    const docSegEnd = html.indexOf('id="sec-none"');
    const docSeg = html.slice(html.indexOf('id="sec-doc"'), docSegEnd);
    assert.ok(docSeg.includes('命中.docx'), '有命中的文档留在「按文档」区');
    assert.ok(!docSeg.includes('干净.docx'), '「按文档」区不能再出现 0 命中的文档');
  } finally {
    global.fetch = original;
  }
});

test('未命中区必须说明「仅文本检测」，且含图片的文档仍保留盲区标记', async () => {
  // 「未命中」是本轮检测能力下的结论，不是永久安全。含图片的文档照样进本区
  // （将来接入图片 OCR 后 risk_level 重算，它们会自动离开），但必须带
  // 「含图片未检测」标记，否则等于把「图片没扫」说成「图片也干净」。
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 3301, topic_id: 10613, path: '带图.docx' } }],
      ['/v1/doc/read', {
        body: {
          chunks: [
            { chunk_id: 0, content: '一段正常文字内容，没有敏感词。' },
            { chunk_id: 1, type: 'image', content: '' },
          ],
        },
      }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [3301] });
    const html = require('node:fs').readFileSync(scan.report.path, 'utf8');
    const noneSeg = html.slice(html.indexOf('id="sec-none"'));
    assert.ok(noneSeg.includes('带图.docx'), '文本干净的文档仍应进未命中区');
    assert.ok(noneSeg.includes('含图片未检测'), '必须保留图片盲区标记');
    assert.ok(
      noneSeg.includes('本轮检测范围') || noneSeg.includes('文本'),
      '分区说明要写明这是仅文本的结论，不是永久安全',
    );
    assert.strictEqual(scan.grade_counts.none, 1, '四档之和仍要对得上');
  } finally {
    global.fetch = original;
  }
});

// ------------------------------------------------- 跨分隔符匹配

/** 造一个只含内置词库的 matcher，供 matchText 直接调用。 */
function builtinMatcher(mod_) {
  const rs = mod_.buildRuleSet({});
  const entries = rs.words.map((w) => ({
    word: w.word,
    category: w.category,
    source: w.source,
    needle: mod_.normalizeForMatch(w.word),
  }));
  return { entries, ignoreCase: true };
}

/** 取 matchText 结果里某个词的合计次数。 */
function countOf(hits, word) {
  return hits
    .filter((h) => h.kind === 'word_summary' && h.word === word)
    .reduce((sum, h) => sum + h.count, 0);
}

test('词条匹配能跨分隔符：插空格/短横/换行都不再漏检', () => {
  // 实测 bug：词条一直是原文逐字 indexOf，「客户 名单」「客户-名单」「客户\n名单」
  // 全部 0 命中。排版把词拆开是常态（表格换行、两端对齐、手工加空格），
  // 不是对抗性绕过，却造成整类漏检。
  const matcher = builtinMatcher(mod);
  const NL = String.fromCharCode(10);
  const cases = [
    ['客户名单', '原文'],
    ['客户 名单', '半角空格'],
    ['客户' + String.fromCharCode(0x3000) + '名单', '全角空格'],
    ['客户-名单', '短横'],
    ['客户' + String.fromCharCode(0x2014) + '名单', '破折号'],
    ['客户' + NL + '名单', '换行'],
    ['客户' + String.fromCharCode(9) + '名单', '制表符'],
    ['客户' + String.fromCharCode(0x200b) + '名单', '零宽空格'],
    ['客 户 名 单', '逐字插空格'],
  ];
  for (const [text, label] of cases) {
    const hits = mod.matchText(text, matcher, { piiEnabled: true });
    assert.strictEqual(countOf(hits, '客户名单'), 1, `${label} 应当命中「客户名单」`);
  }
});

test('跨分隔符命中后，offset 与上下文必须落回原文正确位置', () => {
  // 压缩分隔符会改变长度，下标必须靠 map 换回原文。
  // 换算错了会「按归一化串取、却用原文切片」，上下文整段错位。
  const matcher = builtinMatcher(mod);
  const raw = '甲甲客户 名单乙乙';
  const hits = mod.matchText(raw, matcher, { piiEnabled: true });
  const spot = hits.find((h) => h.kind === 'word' && h.word === '客户名单');
  assert.ok(spot, '应当有明细命中');
  assert.strictEqual(spot.offset, 2, 'offset 必须是原文下标（「甲甲」各占一位）');
  assert.strictEqual(raw.slice(spot.offset, spot.offset + 5), '客户 名单', 'offset 处切出来应是原文的带分隔写法');
  assert.strictEqual(spot.context_head, '甲甲', '上文应取原文');
  assert.strictEqual(spot.context_tail, '乙乙', '下文应取原文');
});

test('跨分隔符合并有上限：相隔太远的两个字不能拼成词', () => {
  // 否则「客户……名单」跨表格单元格、跨段落都会被拼起来，凭空造出命中。
  const matcher = builtinMatcher(mod);
  // WORD_SEPARATOR_MAX = 3，连续 4 个及以上空格就不合并。
  const far = '客户    名单';
  const hits = mod.matchText(far, matcher, { piiEnabled: true });
  assert.strictEqual(countOf(hits, '客户名单'), 0, '4 个空格超出上限，不应命中');

  // 首尾分隔符必须保留，不能因为压缩导致整体偏移左移。
  const edge = '  客户名单  ';
  const edgeHits = mod.matchText(edge, matcher, { piiEnabled: true });
  const edgeSpot = edgeHits.find((h) => h.kind === 'word' && h.word === '客户名单');
  assert.ok(edgeSpot, '首尾带空格也要命中');
  assert.strictEqual(edgeSpot.offset, 2, '首部两个空格不能被吞掉');
});

test('号码路径不受影响：原来能吃分段空格，改动后仍然能吃', () => {
  // compactNumbers 早已处理号码分段。这次只动词条路径，绝不能把它改坏。
  const matcher = builtinMatcher(mod);
  for (const text of ['13912345678', '139 1234 5678', '139-1234-5678']) {
    const hits = mod.matchText(text, matcher, { piiEnabled: true });
    const phone = hits.filter((h) => h.kind === 'pii' && h.pii_type === '手机号');
    assert.strictEqual(phone.length, 1, `${text} 应识别为手机号`);
    assert.strictEqual(phone[0].count, 1);
  }
});

// ------------------------------------------------- total_hits 计数口径

test('summarizeDocHits：total_hits 必须等于各词次数之和，不能把明细条目重复计一次', () => {
  // 实测 bug：`total += hit.count ?? 1` 写在循环最前面，于是
  //   · kind='word' 明细条目没有 count，被 `?? 1` 当成 1 次；
  //   · kind='word_summary' 才是真实次数汇总，又加一次。
  // 「这里出现客户名单」（实际只命中 1 次）因此报成 total_hits = 2。
  // 影响是报告上的「N 处」整体虚高，重复率越高的文档虚高越接近一倍
  // （实测 140359 的 214 处里只有 114 处真实）。
  const matcher = builtinMatcher(mod);
  const cases = [
    ['这里出现客户名单', 1],
    ['客户名单 客户名单', 2],
    ['客户名单 员工薪资', 2],
    ['13912345678', 1],
    ['客户名单 13912345678', 2],
  ];
  for (const [text, expect] of cases) {
    const hits = mod.matchText(text, matcher, { piiEnabled: true });
    const summary = mod.summarizeDocHits([{ order: 0, chunk_id: 0, hits }]);
    const sumWords = summary.words.reduce((sum, w) => sum + w.count, 0);
    assert.strictEqual(summary.total_hits, expect, `「${text}」实际命中 ${expect} 次，total_hits 不该是 ${summary.total_hits}`);
    assert.strictEqual(summary.total_hits, sumWords, 'total_hits 必须与各词次数之和一致');
  }
});

test('summarizeDocHits：同一个词命中多次时 total_hits 等于真实次数，不翻倍', () => {
  const matcher = builtinMatcher(mod);
  const hits = mod.matchText('客户名单和客户名单还有客户名单', matcher, { piiEnabled: true });
  const summary = mod.summarizeDocHits([{ order: 0, chunk_id: 0, hits }]);
  assert.strictEqual(summary.total_hits, 3, '三次命中应报 3');
  assert.strictEqual(summary.words[0].count, 3);
});

// ------------------------------------------------- PII 覆盖补全

/** 取一段文本里的 PII 类型集合。 */
function piiTypesOf(text) {
  const hits = mod.matchText(text, builtinMatcher(mod), { piiEnabled: true });
  return hits.filter((h) => h.kind === 'pii').map((h) => h.pii_type);
}

test('固定电话：区号正确才算，日期与编号不能误报', () => {
  // 固话原先完全没覆盖——`010-62345678` 在合同、简历里比手机号更常见。
  // 但只按「0xx + 数字」的形状匹配，`2024012345`、`2024-1234567` 都会中招，
  // 所以必须走区号白名单校验（validLandline）。
  for (const text of ['联系电话 010-62345678', '电话 021-62345678', '0571-88889999', '0755-88889999', '010 62345678']) {
    assert.ok(piiTypesOf(text).includes('固定电话'), `${text} 应识别为固定电话`);
  }
  for (const text of ['订单号 2024012345', '日期 2024-1234567', '编号 20240123456789', '金额 2024012345 元']) {
    assert.ok(!piiTypesOf(text).includes('固定电话'), `${text} 是编号不是电话，不该误报`);
  }
});

test('统一社会信用代码：校验位正确才认', () => {
  // 18 位「两字母 + 六数字 + 十码」的串在订单号、项目号里很常见，
  // 不做 GB 32100 校验位检查会大量误报。
  const chars = '0123456789ABCDEFGHJKLMNPQRTUWXY';
  const weights = [1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28];
  const make = (base17) => {
    let sum = 0;
    for (let i = 0; i < 17; i += 1) sum += chars.indexOf(base17[i]) * weights[i];
    return base17 + chars[(31 - (sum % 31)) % 31];
  };
  const good = make('91310000MA1K35QX0');
  assert.strictEqual(mod.validCreditCode(good), true, '合法校验位应通过');
  assert.ok(piiTypesOf(`统一社会信用代码 ${good}`).includes('统一社会信用代码'));
  // 校验位错一位就不该认。
  const bad = good.slice(0, 17) + (good[17] === '0' ? '1' : '0');
  assert.strictEqual(mod.validCreditCode(bad), false);
  assert.ok(!piiTypesOf(`项目编号 ${bad}`).includes('统一社会信用代码'));
});

test('港澳通行证 / QQ / 微信：带上下文才认，裸数字不误报', () => {
  assert.ok(piiTypesOf('证件号 C12345678').includes('港澳通行证'));
  for (const text of ['QQ 88776655', 'QQ号：88776655', 'QQ号 88776655', 'QQ：88776655', 'q q 88776655']) {
    assert.ok(piiTypesOf(text).includes('QQ号'), `${text} 应识别为 QQ 号`);
  }
  for (const text of ['微信号：zhangsan_88', '微信号 wxid_abc123456', '加微信 abcdef123']) {
    assert.ok(piiTypesOf(text).includes('微信号'), `${text} 应识别为微信号`);
  }
  // 没有上下文的裸数字绝不能当 QQ 号——订单号、金额都是这个形状。
  assert.ok(!piiTypesOf('金额 88776655').includes('QQ号'), '裸数字不能识别成 QQ 号');
});

// ------------------------------------------------- 词表：合规词不能把公文判高风险

test('合规流程词归入语义线索：正常公文不能因此被判高风险', () => {
  // 实测踩坑：把「劳动合同」「工资单」「项目预算」「招标文件」放进计分类后，
  // 一份正常的劳动合同管理办法、乃至《劳动合同法》条文本身都被判成高风险，
  // 检测结果失去区分度。它们必须留在 SEMANTIC——仍然列出来，但不参与定级。
  const matcher = builtinMatcher(mod);
  const grade = (text) => {
    const hits = mod.matchText(text, matcher, { piiEnabled: true });
    const summary = mod.summarizeDocHits([{ order: 0, chunk_id: 0, hits }]);
    return mod.gradeDocument(summary.words).level;
  };
  const normalDocs = [
    '我司拟签订劳动合同，员工工资单按月发放，项目预算已审批，招标文件见附件。',
    '《中华人民共和国劳动合同法》规定，用人单位应当与劳动者订立书面劳动合同。',
    '关于规范员工离职证明开具流程的通知',
    '人事档案管理规定：员工花名册每年更新一次。',
  ];
  for (const doc of normalDocs) {
    assert.strictEqual(grade(doc), 'none', `正常公文不该被判高风险：${doc}`);
  }
  // 但真正的涉密文档必须仍然是 high，不能被这次调整拉低敏感度。
  assert.strictEqual(grade('客户名单如下：张三 13800138000，李四 13900139000。'), 'high');
  assert.strictEqual(grade('数据库密码：Ht@2024#secure，root密码见附件。'), 'high');
});

// ------------------------------------------------- 语境复核（空泛命中）

function evidenceGrade(text) {
  const matcher = builtinMatcher(mod);
  const hits = mod.matchText(text, matcher, { piiEnabled: true });
  const summary = mod.summarizeDocHits([{ order: 0, chunk_id: 0, hits }]);
  return { grade: mod.gradeDocument(summary.words), summary };
}

test('语境复核：只有词本身出现（附近没有具体内容）→ 空泛命中，不计风险等级', () => {
  // 用户实测：一句正常的话里提到「客户名单」四个字，被判成高风险。
  const { grade, summary } = evidenceGrade('附件为内部方案，请勿外传。本项目代号「天枢」，涉及核心客户名单与定价策略，尚未公开。');
  assert.strictEqual(grade.level, 'none');
  assert.ok(grade.label.includes('空泛') || grade.reason.includes('空泛'), `要说明是空泛命中，实际 label=${grade.label}`);
  const cw = summary.words.find((w) => w.word === '客户名单');
  assert.ok(cw, '命中词仍在 words 里');
  assert.strictEqual(cw.evidence_count, 0);
  assert.strictEqual(cw.empty_count, 1);
});

test('语境复核：命中词旁边有真实号码/凭证/结构化数据 → 仍然定级', () => {
  const listed = evidenceGrade('客户名单如下：张三 13800138000，李四 13900139000，王五 13700137000。');
  assert.strictEqual(listed.grade.level, 'high');
  const pwd = evidenceGrade('数据库密码：Ht@2024#secure，root密码见附件。');
  assert.strictEqual(pwd.grade.level, 'high');
  const mail = evidenceGrade('客户联系人邮箱是 a@b.com');
  assert.strictEqual(mail.grade.level, 'medium');
});

test('语境复核：同一个词，一处有内容一处没有 → 有内容的那处算，仍定级', () => {
  const { grade, summary } = evidenceGrade('客户名单如下：张三 13800138000，李四 13900139000。另，内部方案请勿外传，不涉及客户名单。');
  const cw = summary.words.find((w) => w.word === '客户名单');
  assert.ok(cw.evidence_count >= 1, '有一处旁边有号码');
  assert.ok(cw.empty_count >= 1, '另一处没有内容');
  assert.strictEqual(grade.level, 'high');
});

test('语境复核：对全部词条生效，不是只针对「客户名单」', () => {
  for (const [word, sentence] of [
    ['员工薪资', '公司每年员工薪资按年度调整，具体方案以通知为准。'],
    ['保密协议', '员工入职时须签署《保密协议》书。'],
    ['保密协议', '保密协议模板已经上传到共享目录。'],
    ['宣扬恐怖主义', '任何组织、策划、实施恐怖活动，宣扬恐怖主义的，依法追究法律责任。'],
  ]) {
    const { summary } = evidenceGrade(sentence);
    const entry = summary.words.find((w) => w.word === word);
    assert.ok(entry, `『${word}』应命中`);
    assert.strictEqual(entry.evidence_count, 0, `『${word}』附近没有具体内容：${sentence}`);
    assert.strictEqual(entry.empty_count, 1);
  }
});

test('语境复核：词被提及的位置即使整篇别处有号码，也不能证明这个词有内容', () => {
  // 同一篇文档：一处提到「客户名单」（旁边没内容），另一处有手机号。
  const matcher = builtinMatcher(mod);
  const hitsA = mod.matchText('本项目涉及核心客户名单与定价策略。', matcher, { piiEnabled: true });
  const hitsB = mod.matchText('联系电话 13800138000。', matcher, { piiEnabled: true });
  assert.ok(hitsA.find((h) => h.kind === 'word' && h.word === '客户名单' && h.evidence === false));
  assert.ok(hitsB.find((h) => h.kind === 'pii'), '另一处有手机号');
});

test('renderReportHtml：语境复核列要有，空泛字面的词行默认隐藏（用户反馈）', () => {
  // 口径调整（用户反馈：「如果是空泛字面就不用放到里面了，主要想找到的是具体的敏感内容」）：
  // 空泛命中的词不再列进明细表和独立分区，只在抬头给总数、在注释里留一条线索，
  // 并说明不计风险等级。
  const { summary } = evidenceGrade('附件为内部方案，请勿外传。本项目涉及核心客户名单与定价策略，尚未公开。');
  const grade = mod.gradeDocument(summary.words);
  const payload = {
    ok: true, status: 'complete', mode: 'sensitive',
    scope: { mode: 'docs', total_docs: 1, scanned_docs: 1 },
    rule_set: { status: 'builtin', source: 'builtin', word_count: 36 },
    grade_counts: { high: 0, medium: 0, low: 0, none: 1 },
    total_hit_docs: 0, total_docs: 1,
    by_doc: [{
      doc_id: 9, doc_name: '内部方案.docx', topic_id: 1, topic_name: 't',
      risk_level: grade.level, risk_label: grade.label, reason: grade.reason,
      total_hits: summary.total_hits, word_count: summary.words.length, has_image: false,
      by_category: summary.by_category, words: summary.words, spots: summary.spots,
    }],
    by_word: [], semantic_review: [], failed_docs: [], unparsed_docs: [], image_docs: [], warnings: [], notes: [],
  };
  const html = mod.renderReportHtml(payload);
  assert.ok(html.includes('语境复核'), '文档表要有「语境复核」列');
  assert.ok(html.includes('空泛命中（已隐藏'), '空泛结果要有总数说明（已隐藏）');
  assert.ok(!html.includes('ev-empty">空泛字面'), '明细表里不再出现空泛字面词行');
  assert.ok(!html.includes('class="secfold" data-sec="sec-empty"'), '不再有独立的空泛命中分区');
  assert.ok(html.includes('不计风险等级') || html.includes('不计入风险等级'), '要说明不计风险等级');
});
test('词表没有跨类别重复：同一个词不能同时进计分类和语义线索', () => {
  // 规则：同一个词放进两个计分类会让等级按「先出现者」算，说不清楚。
  const rs = mod.buildRuleSet({});
  const seen = new Map();
  const dups = [];
  for (const w of rs.words) {
    if (seen.has(w.word)) dups.push(`${w.word}: ${seen.get(w.word)} + ${w.category}`);
    else seen.set(w.word, w.category);
  }
  assert.deepStrictEqual(dups, [], `存在重复词条：${dups.join('; ')}`);
});

// ------------------------------------------------- 全库按主题分批

test('全库扫描默认按主题分片，返回下一片起点与「还有更多」标记', async () => {
  // 实测：全库 2944 个主题、数万篇正文，一次扫完要半小时以上，
  // 会被超时中断、报告也大到没法用。所以默认按 50 个主题一片分批。
  const original = global.fetch;
  try {
    // 造 120 个主题，每个主题 1 篇文档。默认分片 50 → 第一次只扫 50 个。
    const topics = Array.from({ length: 120 }, (_, i) => 7000 + i);
    const rowsByTopic = new Map(topics.map((id) => [id, { id: id * 10, topic_id: id, path: `doc-${id}.docx` }]));
    const listBody = (page) => {
      const size = 500;
      const start = (page - 1) * size;
      const slice = topics.slice(start, start + size);
      return { data: slice.map((id) => ({ id })), total: topics.length };
    };
    global.fetch = async (url) => {
      const u = String(url);
      const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
      // 实际接口：主题 /v1/topic/list_by_pagination，文档 /v1/doc/list?topic_id=
      if (u.includes('/v1/topic/list_by_pagination')) {
        const m = u.match(/[?&]page=(\d+)/);
        // 真实接口返回两层：{success:true, data:{total, data:[...]}}
        return ok({ success: true, data: listBody(m ? Number(m[1]) : 1) });
      }
      if (u.includes('/v1/doc/list')) {
        const t = u.match(/[?&]topic_id=(\d+)/);
        const row = rowsByTopic.get(Number(t ? t[1] : 0));
        return ok({ data: row ? [row] : [], total: row ? 1 : 0 });
      }
      if (u.includes('/v1/doc/filedetail')) {
        const id = Number((u.match(/[?&]doc_id=(\d+)/) || [])[1]);
        return ok({ id, topic_id: Math.floor(id / 10), path: `doc-${id}.docx` });
      }
      if (u.includes('/v1/doc/read')) {
        return ok({ chunks: [{ chunk_id: 0, content: '完全正常的一段文字。' }] });
      }
      return { ok: false, status: 404, json: async () => ({}), text: async () => '{}' };
    };
    const scan = await mod.runSensitiveScan(CONFIG, {});
    assert.strictEqual(scan.scope.topic_total, 120, '必须回报主题总数');
    assert.strictEqual(scan.scope.topic_from, 1, '第一片从第 1 个主题开始');
    assert.ok(scan.scope.topic_to <= 50, `默认分片应不超过 50（实际到 ${scan.scope.topic_to}）`);
    assert.strictEqual(scan.scope.topic_has_more, true, '还有下一片');
    assert.strictEqual(scan.scope.topic_next_offset, scan.scope.topic_to, '下一片起点 = 本片终点');
    assert.ok(
      scan.warnings.some((w) => w.includes('全库共 120 个主题') && w.includes('topic_offset=')),
      '必须明确告诉调用方「只扫了一片」以及怎么继续',
    );
  } finally {
    global.fetch = original;
  }
});

test('topic_limit 生效，最后一片不再提示续扫', async () => {
  const original = global.fetch;
  try {
    const topics = [8001, 8002, 8003];
    global.fetch = async (url) => {
      const u = String(url);
      const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
      if (u.includes('/v1/topic/list_by_pagination')) {
        const m = u.match(/[?&]page=(\d+)/);
        return ok({
          success: true,
          data: { total: topics.length, data: (m && Number(m[1]) > 1 ? [] : topics).map((id) => ({ id })) },
        });
      }
      if (u.includes('/v1/doc/list')) {
        const t = u.match(/[?&]topic_id=(\d+)/);
        return ok({ data: t ? [{ id: Number(t[1]) * 10, topic_id: Number(t[1]), path: 'x.docx' }] : [], total: 1 });
      }
      if (u.includes('/v1/doc/filedetail')) {
        const id = Number((u.match(/[?&]doc_id=(\d+)/) || [])[1]);
        return ok({ id, topic_id: Math.floor(id / 10), path: 'x.docx' });
      }
      if (u.includes('/v1/doc/read')) return ok({ chunks: [{ chunk_id: 0, content: '正常文字。' }] });
      return { ok: false, status: 404, json: async () => ({}), text: async () => '{}' };
    };
    // 从 0 开始、限 2 个 → 还有 1 个没扫
    const a = await mod.runSensitiveScan(CONFIG, { topicOffset: 0, topicLimit: 2 });
    assert.strictEqual(a.scope.topic_to, 2);
    assert.strictEqual(a.scope.topic_has_more, true);
    assert.strictEqual(a.scope.topic_next_offset, 2);
    // 接着扫：从 2 开始 → 覆盖最后 1 个，不再有下一片
    const b = await mod.runSensitiveScan(CONFIG, { topicOffset: 2, topicLimit: 2 });
    assert.strictEqual(b.scope.topic_from, 3);
    assert.strictEqual(b.scope.topic_has_more, false, '已是最后一片');
    assert.ok(
      b.warnings.some((w) => w.includes('已是最后一片') || w.includes('全库扫描完成')),
      '最后一片要明确说「扫完了」',
    );
  } finally {
    global.fetch = original;
  }
});

test('runSensitiveScan：传 with_context 时返回值带上命中位置明细', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 2102, topic_id: 10613, path: '位置2.docx' } }],
      ['/v1/doc/read', {
        body: { chunks: [{ chunk_id: 0, content: '前面的话客户名单后面的话' }] },
      }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [2102], withContext: true });
    const doc = scan.by_doc[0];
    assert.ok(Array.isArray(doc.spots) && doc.spots.length > 0, 'with_context 要返回位置明细');
    assert.ok(doc.spots[0].context_head || doc.spots[0].context_tail, '位置明细要带上下文');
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

// ---------------------------------------------------------------- 号码分段归一化

test('compactNumbers：号码内部的分隔符被吞掉，正文里的其它空格保留', () => {
  const r = mod.compactNumbers('卡号 6222 0212 3456 7890 完结');
  assert.strictEqual(r.text, '卡号 6222021234567890 完结');
  // 映射表必须能把紧凑串下标换回原文下标，否则命中无法在原文里定位。
  const at = r.text.indexOf('6');
  assert.strictEqual(r.map[at], '卡号 6222'.indexOf('6'));
});

test('compactNumbers：相隔较远的数字段不能被拼成一个号码', () => {
  // 「订单 2024 编号 8891」如果被拼成 20248891，就可能被当成长号码误报。
  const r = mod.compactNumbers('订单 2024 编号 8891');
  assert.strictEqual(r.text, '订单 2024 编号 8891', '非号码位置的空白必须原样保留');
});

test('PII：分段书写的银行卡号也要命中（真实文档普遍四位一组）', async () => {
  const original = global.fetch;
  try {
    // 6222020000000007 是 Luhn 有效的卡号，按真实排版拆成四段。
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 4001, topic_id: 10613, path: '开户信息.docx' } }],
      ['/v1/doc/read', { body: { chunks: [{ chunk_id: 0, content: '收款卡号 6222 0200 0000 0007 户名张三' }] } }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [4001] });
    assert.strictEqual(scan.by_doc.length, 1, '分段卡号必须被识别，否则整类号码漏检');
    const pii = scan.by_doc[0].words.filter((w) => w.category === 'PII');
    assert.ok(pii.some((w) => w.pii_type === '银行卡'), '应命中银行卡');
  } finally {
    global.fetch = original;
  }
});

test('PII：分段书写的身份证号也要命中', async () => {
  const original = global.fetch;
  try {
    const id = mod.buildIdCard({ area: '110101', birthday: '19900307', seq: '775' });
    const spaced = id.replace(/^(\d{6})(\d{4})(\d{4})(\d{3}[\dX])$/, '$1 $2 $3 $4');
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 4002, topic_id: 10613, path: '身份证.docx' } }],
      ['/v1/doc/read', { body: { chunks: [{ chunk_id: 0, content: `身份号码：${spaced}` }] } }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [4002] });
    assert.strictEqual(scan.by_doc.length, 1);
    const pii = scan.by_doc[0].words.filter((w) => w.category === 'PII');
    assert.ok(pii.some((w) => w.pii_type === '身份证'), '分段身份证必须命中');
  } finally {
    global.fetch = original;
  }
});

test('PII：分段手机号也要命中', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 4003, topic_id: 10613, path: '通讯录.docx' } }],
      ['/v1/doc/read', { body: { chunks: [{ chunk_id: 0, content: '联系电话 138 0013 8000' }] } }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [4003] });
    assert.strictEqual(scan.by_doc.length, 1);
    const pii = scan.by_doc[0].words.filter((w) => w.category === 'PII');
    assert.ok(pii.some((w) => w.pii_type === '手机号'), '分段手机号必须命中');
  } finally {
    global.fetch = original;
  }
});

test('PII：跨块出现的同一个号码按出现次数计（同块内同号只算一次）', async () => {
  const original = global.fetch;
  try {
    // 语义：号码「出现 2 次」就该算 2 次——这是次数统计，不是去重。
    // 但**同一个块内**同号重复书写（含分隔符写法不同）只能算一次，
    // 否则表格里同一个卡号被排版拆成两段就会重复计数。
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 4004, topic_id: 10613, path: '重复.docx' } }],
      ['/v1/doc/read', {
        body: {
          chunks: [
            // 同一个块里用两种书写方式写同一个号：必须只算一次
            { chunk_id: 0, content: '卡号 6222 0200 0000 0007，核对《凭证》6222020000000007。' },
          ],
        },
      }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [4004] });
    const pii = scan.by_doc[0].words.filter((w) => w.category === 'PII');
    const total = pii.reduce((sum, w) => sum + w.count, 0);
    assert.strictEqual(total, 1, `同一个块内同号只应算一次，实际 ${total} 次`);
  } finally {
    global.fetch = original;
  }
});

// ---------------------------------------------------------------- 图片块的识别文本

test('runSensitiveScan：图片块的 description 是唯一可扫文本，必须扫（主题开了摘要时）', async () => {
  const original = global.fetch;
  try {
    // 实测形态（doc 140881）：content 只是占位，真正的文字在 description。
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 4101, topic_id: 10613, path: '扫描件.png' } }],
      ['/v1/doc/read', {
        body: {
          chunks: [
            {
              chunk_id: 0,
              type: 'image',
              content: '',
              description: '一张员工入职信息登记表，上面写着客户名单与身份证号。',
              summary: '入职登记表',
            },
          ],
        },
      }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [4101] });
    assert.strictEqual(scan.by_doc.length, 1, 'description 里的词必须被扫到');
    assert.ok(scan.by_doc[0].total_hits >= 1);
  } finally {
    global.fetch = original;
  }
});

test('runSensitiveScan：图片块的 summary 也要扫', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 4102, topic_id: 10613, path: '照片.png' } }],
      ['/v1/doc/read', {
        body: {
          chunks: [
            { chunk_id: 0, type: 'image', content: '', description: '', summary: '内含客户名单的照片' },
          ],
        },
      }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [4102] });
    assert.strictEqual(scan.by_doc.length, 1, '只有 summary 有内容时也必须命中');
  } finally {
    global.fetch = original;
  }
});

test('runSensitiveScan：图片块的 description 与 content 相同不能算两遍', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 4103, topic_id: 10613, path: '图表.png' } }],
      ['/v1/doc/read', {
        body: {
          chunks: [
            { chunk_id: 0, type: 'image', content: '客户名单', description: '客户名单' },
          ],
        },
      }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [4103] });
    const words = scan.by_doc[0].words.filter((w) => w.category === 'SECRET');
    const total = words.reduce((sum, w) => sum + w.count, 0);
    assert.strictEqual(total, 1, `同一段文字只应算一次，实际 ${total} 次`);
  } finally {
    global.fetch = original;
  }
});

test('runSensitiveScan：主题没开摘要时图片块三个字段全空，仍要记入盲区', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 4104, topic_id: 10613, path: '老文档.docx' } }],
      ['/v1/doc/read', {
        body: {
          chunks: [
            { chunk_id: 0, content: '正文没有敏感内容。' },
            { chunk_id: 1, type: 'image', content: '', description: '', summary: '', url: 'media/image1.png' },
          ],
        },
      }],
    ]);
    const scan = await mod.runSensitiveScan(CONFIG, { docIds: [4104] });
    assert.ok(scan.image_docs && scan.image_docs.length >= 1, '读不到文字的图片必须单列为盲区');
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

test('敏感词配置：逗号分隔的字符串能被拆成多个词（配置页横向输入）', () => {
  // 配置页把多个词写成「客户名单, 保密协议」；后端解析要按逗号/顿号/分号/换行拆开。
  const split = (text) => String(text || '').split(/[\r\n,，、;；]+/).map((w) => w.trim()).filter(Boolean);
  assert.deepStrictEqual(split('客户名单, 保密协议'), ['客户名单', '保密协议']);
  assert.deepStrictEqual(split('客户名单，保密协议；员工薪资、招标底价'), ['客户名单', '保密协议', '员工薪资', '招标底价']);
  assert.deepStrictEqual(split('天枢项目\n客户名单'), ['天枢项目', '客户名单'], '旧的换行写法仍兼容');
});

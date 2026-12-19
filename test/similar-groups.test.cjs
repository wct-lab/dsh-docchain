/**
 * 全库查重（重复分组）的单元测试。
 *
 * 覆盖的是这一次改造的核心：**并查集归组**。它与「从一篇文档出发找邻居」
 * 是两种完全不同的模型，出错的后果也完全不同——分组错了，
 * 报告里"这几篇是同一份东西"这个结论就是错的，比漏查更危险。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const MOD_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'tools', 'docchain.js')).href;

let mod;
test.before(async () => {
  mod = await import(MOD_URL);
});

/** 造一个 docsMeta。 */
const meta = (entries) => {
  const m = new Map();
  for (const [id, name, topic] of entries) {
    m.set(id, { doc_id: id, doc_name: name, topic_id: topic });
  }
  return m;
};

/** 造一条边。 */
const edge = (a, b, hamming = 0) => ({ a: Math.min(a, b), b: Math.max(a, b), hamming });

/** 把 0 的低 n 位翻成 1，构造与全零指纹相距 n 位的指纹。 */
const flip = (n) => (2n ** BigInt(n) - 1n).toString(16).padStart(16, '0');

// ---------------------------------------------------------------- 并查集

test('DisjointSet：union 后 find 相同，不同集合不连通', () => {
  const ds = new mod.DisjointSet();
  for (const x of [1, 2, 3, 4]) ds.add(x);
  ds.union(1, 2);
  ds.union(2, 3);
  assert.strictEqual(ds.find(1), ds.find(3), '链式合并要连通');
  assert.notStrictEqual(ds.find(1), ds.find(4), '没连边的不许并到一起');
});

test('DisjointSet：路径压缩后结果不变且不抛错', () => {
  const ds = new mod.DisjointSet();
  const n = 200;
  for (let i = 0; i < n; i += 1) ds.add(i);
  for (let i = 1; i < n; i += 1) ds.union(i - 1, i);
  const root = ds.find(0);
  for (let i = 0; i < n; i += 1) assert.strictEqual(ds.find(i), root);
});

// ---------------------------------------------------------------- 归组（旧入口，保留兼容测试）

test('buildGroupsFromEdges：两两都相似的三角形归为一组', () => {
  const groups = mod.buildGroupsFromEdges(
    [edge(1, 2, 1), edge(2, 3, 2), edge(1, 3, 3)],
    meta([[1, 'a.docx', 9], [2, 'b.docx', 9], [3, 'c.docx', 9]]),
  );
  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].members.length, 3);
});

test('buildGroupsFromEdges：没有双向信息时按边连通归组（链式）', () => {
  const groups = mod.buildGroupsFromEdges(
    [edge(1, 2), edge(2, 3)],
    meta([[1, 'a.docx', 9], [2, 'b.docx', 9], [3, 'c.docx', 9]]),
  );
  assert.strictEqual(groups.length, 1, '链式相连的仍归一组');
  assert.strictEqual(groups[0].members.length, 3);
});

test('buildGroupsFromEdges：单向命中不算边（双向确认）', () => {
  // 实测噪声：A 与某个长文档局部重合，只有 A 认得 B，B 不认得 A。
  // 这种单方向命中必须丢弃，否则会把不相干的文档串成一大组。
  const directed = new Map([
    [1, new Set([2, 3])],
    [2, new Set([1, 3])], // 2 认得 1 和 3
    [3, new Set()], // 3 谁也不认得
  ]);
  const groups = mod.buildGroupsFromEdges(
    [edge(1, 2), edge(2, 3)],
    meta([[1, 'a.docx', 9], [2, 'b.docx', 9], [3, 'c.docx', 9]]),
    { directed },
  );
  // 1-2 双向都命中 → 保留；2-3 只有 2 认得 3，3 不认 2 → 丢弃
  assert.strictEqual(groups.length, 1, '只保留双向确认的那条边');
  assert.deepStrictEqual(groups[0].members.map((m) => m.doc_id).sort(), [1, 2]);
});

test('buildGroupsFromEdges：双向确认后全部被否时不出组', () => {
  const directed = new Map([[1, new Set()], [2, new Set()]]);
  const groups = mod.buildGroupsFromEdges(
    [edge(1, 2)],
    meta([[1, 'a', 9], [2, 'b', 9]]),
    { directed },
  );
  assert.deepStrictEqual(groups, []);
});

test('buildGroupsFromEdges：两条独立链不合并', () => {
  const groups = mod.buildGroupsFromEdges(
    [edge(1, 2), edge(30, 40)],
    meta([[1, 'a', 9], [2, 'b', 9], [30, 'c', 9], [40, 'd', 9]]),
  );
  assert.strictEqual(groups.length, 2);
});

test('buildGroupsFromEdges：孤立节点不成组', () => {
  const groups = mod.buildGroupsFromEdges([edge(1, 2)], meta([[1, 'a', 9], [2, 'b', 9], [3, 'c', 9]]));
  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].members.length, 2);
});

test('buildGroupsFromEdges：跨主题的文档能归到同一组', () => {
  const groups = mod.buildGroupsFromEdges(
    [edge(1, 2)],
    meta([[1, '同名.docx', 100], [2, '另一个.docx', 200]]),
  );
  assert.strictEqual(groups.length, 1, '不同主题下相似的文档也要归为一组');
});

test('buildGroupsFromEdges：海明距离取组内最小/最大', () => {
  const groups = mod.buildGroupsFromEdges(
    [edge(1, 2, 0), edge(2, 3, 3), edge(1, 3, 2)],
    meta([[1, 'a', 9], [2, 'b', 9], [3, 'c', 9]]),
  );
  assert.deepStrictEqual(groups[0].hamming_range, { min: 0, max: 3 });
});

test('buildGroupsFromEdges：距离缺失时不编造 0', () => {
  const groups = mod.buildGroupsFromEdges([edge(1, 2, null)], meta([[1, 'a', 9], [2, 'b', 9]]));
  assert.deepStrictEqual(groups[0].hamming_range, { min: null, max: null }, '不知道就写 null');
});

test('buildGroupsFromEdges：组按成员数降序排列', () => {
  const groups = mod.buildGroupsFromEdges(
    [edge(1, 2), edge(2, 3), edge(50, 60)],
    meta([[1, 'a', 9], [2, 'b', 9], [3, 'c', 9], [50, 'd', 9], [60, 'e', 9]]),
  );
  assert.ok(groups[0].members.length >= groups[1].members.length);
});

test('buildGroupsFromEdges：含指定文档的组永远置顶', () => {
  const groups = mod.buildGroupsFromEdges(
    [edge(1, 2), edge(50, 60), edge(60, 70)],
    meta([[1, 'a', 9], [2, 'b', 9], [50, 'd', 9], [60, 'e', 9], [70, 'f', 9]]),
    { queryDocIds: [2] },
  );
  assert.ok(groups[0].members.some((m) => m.doc_id === 2), '用户指定的文档所在组要置顶');
});

test('buildGroupsFromEdges：成员带 is_query 标记', () => {
  const groups = mod.buildGroupsFromEdges(
    [edge(1, 2)],
    meta([[1, 'a', 9], [2, 'b', 9]]),
    { queryDocIds: [2] },
  );
  const m2 = groups[0].members.find((m) => m.doc_id === 2);
  assert.strictEqual(m2.is_query, true);
});

test('buildGroupsFromEdges：没有边时返回空数组', () => {
  assert.deepStrictEqual(mod.buildGroupsFromEdges([], new Map()), []);
});

test('buildGroupsFromEdges：重复边不影响分组结果', () => {
  const groups = mod.buildGroupsFromEdges(
    [edge(1, 2, 0), edge(1, 2, 0), edge(2, 1, 0)],
    meta([[1, 'a', 9], [2, 'b', 9]]),
  );
  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].members.length, 2);
});

test('buildGroupsFromEdges：元信息缺失的成员也能列出来，不抛错', () => {
  const groups = mod.buildGroupsFromEdges([edge(1, 2)], meta([[1, 'a', 9]]));
  assert.strictEqual(groups.length, 1, '缺元信息不能把这个成员丢掉');
  assert.strictEqual(groups[0].members.length, 2);
});

// ---------------------------------------------------------------- 组头文字

test('groupHammingText：单一值不写成区间', () => {
  assert.strictEqual(mod.groupHammingText({ hamming_range: { min: 2, max: 2 } }), '2');
});

test('groupHammingText：有跨度时写成区间', () => {
  assert.strictEqual(mod.groupHammingText({ hamming_range: { min: 0, max: 3 } }), '0–3');
});

test('groupHammingText：未知距离显示占位符', () => {
  assert.strictEqual(mod.groupHammingText({ hamming_range: { min: null, max: null } }), '—');
  assert.strictEqual(mod.groupHammingText({}), '—');
});

// ---------------------------------------------------------------- 报告：HTML

/** 造一份最小 payload 供报告测试。 */
const samplePayload = () => ({
  scope: { mode: 'all_topics', status: 'complete', topic_count: 2, scanned_docs: 4, threshold: 3 },
  total_groups: 2,
  total_docs: 4,
  document_group_count: 2,
  image_group_count: 0,
  groups: [
    {
      group_no: 1, size: 3, hamming_range: { min: 0, max: 2 }, pair_count: 3, possible_pair_count: 3,
      pair_coverage: 1, is_pairwise_similar: true, group_type: 'pairwise',
      dup_confidence: 'high', dup_confidence_label: '高置信重复',
      dup_confidence_reason: '文件名与文件大小均一致（31.8 KB）',
      contains_query: true, section: 'doc', image_count: 0,
      members: [
        { doc_id: 1, doc_name: '甲.docx', topic_id: 100, topic_name: '主题甲', is_query: true },
        { doc_id: 2, doc_name: '乙.docx', topic_id: 200, topic_name: '主题乙', is_query: false },
        { doc_id: 3, doc_name: '丙.docx', topic_id: 200, topic_name: '主题乙', is_query: false },
      ],
    },
    {
      group_no: 2, size: 2, hamming_range: { min: 0, max: 0 }, pair_count: 1, possible_pair_count: 1,
      pair_coverage: 1, is_pairwise_similar: true, group_type: 'pairwise',
      dup_confidence: 'verify', dup_confidence_label: '需核验',
      dup_confidence_reason: '文件大小有 2 种',
      contains_query: false, section: 'doc', image_count: 0,
      members: [
        { doc_id: 10, doc_name: '丁.docx', topic_id: 100, topic_name: '主题甲', is_query: false },
        { doc_id: 11, doc_name: '戊.docx', topic_id: 200, topic_name: '主题乙', is_query: false },
      ],
    },
  ],
  warnings: [],
  notes: [],
});

/**
 * 从 HTML 里切出「重复组」区块。
 *
 * 不能用手写的正则 `<details class="dupgroup">…</tbody></table>` 开头端匹配：
 * 抬头里的「运行明细」也是 `<details class="dupgroup">`，会抢到第一个位置，
 * 让后面按下标取组的用例全部错位。只认带 id="dup-N" 的才是真的重复组。
 */
const groupBlocks = (html) =>
  html.match(/<details class="dupgroup" id="dup-\d+"[\s\S]*?<\/tbody><\/table>/g) || [];

test('buildGroupListHtml：组头有篇数和海明距离范围', () => {
  const html = mod.buildGroupListHtml(samplePayload());
  assert.ok(html.includes('3 篇'));
  assert.ok(html.includes('0–2'));
});

test('buildGroupListHtml：成员表列出文档名、doc_id、主题', () => {
  const html = mod.buildGroupListHtml(samplePayload());
  assert.ok(html.includes('甲.docx'));
  assert.ok(html.includes('主题甲'));
});

test('buildGroupListHtml：不在组头标主题归属', () => {
  // 用户明确说过不要"列表开头显示哪个主题下的相似文档"。
  const html = mod.buildGroupListHtml(samplePayload());
  const heads = html.match(/<summary class="duphead">[\s\S]*?<\/summary>/g) || [];
  assert.ok(heads.length > 0);
  for (const h of heads) assert.ok(!h.includes('主题甲'), '组头不得重复成员的主题信息');
});

test('buildGroupListHtml：每组默认收起（details 不带 open）', () => {
  const html = mod.buildGroupListHtml(samplePayload());
  assert.ok(!/<details class="dupgroup"[^>]*\sopen/.test(html), '默认必须折叠');
});

test('buildGroupListHtml：含图片的组在折叠状态下露出前 3 篇文件名', () => {
  const payload = samplePayload();
  payload.groups[0].image_count = 4;
  payload.groups[0].members = [
    { doc_id: 1, doc_name: '1427915627718991872_产品需求评审会议.jpg', topic_id: 100, topic_name: '甲', is_query: false },
    { doc_id: 2, doc_name: '第二份材料.jpg', topic_id: 100, topic_name: '甲', is_query: false },
    { doc_id: 3, doc_name: '第三份材料.jpg', topic_id: 100, topic_name: '甲', is_query: false },
    { doc_id: 4, doc_name: '第四份材料.jpg', topic_id: 100, topic_name: '甲', is_query: false },
  ];
  const html = mod.buildGroupListHtml(payload);
  const blocks = groupBlocks(html);
  const heads = (blocks[0] || '').match(/<summary class="duphead">[\s\S]*?<\/summary>/g) || [];
  assert.ok(heads[0].includes('dupnames'), '含图片组要有文件名摘要');
  assert.ok(heads[0].includes('产品需求评审会议'), '要露出可辨识的文件名');
  assert.ok(!heads[0].includes('1427915627718991872'), '长数字流水号前缀应被去掉');
  assert.ok(heads[0].includes('第三份材料'), '最多列 3 篇');
  assert.ok(!heads[0].includes('第四份材料'), '第 4 篇不列');
  assert.ok(heads[0].includes('等 4 篇'), '要提示总数');
});

test('describeMemberNames：超长文件名截断、正常文件名不动', () => {
  const long = mod.describeMemberNames([{ doc_name: '这是一个非常非常非常长的文件名需要被截断处理.docx' }]);
  assert.ok(long.endsWith('…'), '超长要省略');
  const normal = mod.describeMemberNames([{ doc_name: '2026年度报告.docx' }]);
  assert.strictEqual(normal, '2026年度报告.docx', '普通文件名不得被削');
  assert.strictEqual(mod.describeMemberNames([]), null, '空组返回 null');
});

test('buildGroupListHtml：组头并列「相似度」，且明确不是正文相似度', () => {
  const html = mod.buildGroupListHtml(samplePayload());
  assert.ok(/相似度\s*96\.9%–100%/.test(html), '距离 0–2 应折算为 96.9%–100%');
  assert.ok(html.includes('不是正文逐字对比的比例'), '页脚必须声明百分比口径');
  assert.ok(!html.includes('指纹回归度'), '业务区不该出现「指纹回归度」这种需要先懂指纹的叫法');
});

test('hammingToPercentText：与服务端口径一致', () => {
  assert.strictEqual(mod.hammingToPercentText(0), '100%');
  assert.strictEqual(mod.hammingToPercentText(1), '98.4%');
  assert.strictEqual(mod.hammingToPercentText(2), '96.9%');
  assert.strictEqual(mod.hammingToPercentText(3), '95.3%');
  assert.strictEqual(mod.hammingToPercentText(4), '93.8%');
  assert.strictEqual(mod.hammingToPercentText(64), '0%');
});

test('hammingToPercentText：非法输入返回 null 而不是 NaN', () => {
  for (const bad of [null, undefined, '', -1, 65, NaN, 'abc']) {
    assert.strictEqual(mod.hammingToPercentText(bad), null, `${String(bad)} 应返回 null`);
  }
});

test('groupPercentText：区间方向随距离反向（距离越大百分比越小）', () => {
  assert.strictEqual(mod.groupPercentText({ hamming_range: { min: 0, max: 0 } }), '100%');
  assert.strictEqual(mod.groupPercentText({ hamming_range: { min: 0, max: 3 } }), '95.3%–100%');
  assert.strictEqual(mod.groupPercentText({ hamming_range: { min: 2, max: 2 } }), '96.9%');
  assert.strictEqual(mod.groupPercentText({ hamming_range: { min: null, max: null } }), null);
  assert.strictEqual(mod.groupPercentText({}), null);
});

test('buildGroupListHtml：跨主题组带「跨主题」标记', () => {
  const html = mod.buildGroupListHtml(samplePayload());
  const groups = groupBlocks(html);
  assert.ok(groups[0].includes('跨主题'), '三篇横跨两个主题，要标跨主题');
  assert.ok(groups[1].includes('跨主题'), '两篇横跨两个主题，要标跨主题');
});

test('buildGroupListHtml：指定文档带标记', () => {
  const html = mod.buildGroupListHtml(samplePayload());
  assert.ok(html.includes('含指定文档'), '组头要标');
  assert.ok(html.includes('指定文档'), '成员行也要标');
});

test('buildGroupListHtml：无重复时给出明确结论', () => {
  const html = mod.buildGroupListHtml({
    ...samplePayload(), groups: [], total_groups: 0, total_docs: 0,
    notes: ['已检测 100 篇文档，未发现指纹距离 ≤ 3 的相似文档。'],
  });
  assert.ok(html.includes('检测结论'));
  assert.ok(html.includes('未发现指纹距离'), '结论来自 payload.notes，不写死文案');
});

test('buildGroupListHtml：警告如实显示', () => {
  const html = mod.buildGroupListHtml({ ...samplePayload(), warnings: ['有 3 个主题读取失败'] });
  assert.ok(html.includes('有 3 个主题读取失败'));
});

// ---------------------------------------------------------------- 报告：Markdown

test('buildGroupListHtml：分区标题的先后顺序正确', () => {
  const payload = samplePayload();
  payload.image_group_count = 1;
  payload.document_group_count = 1;
  payload.groups[1].image_count = 2;
  const html = mod.buildGroupListHtml(payload);
  assert.ok(html.indexOf('文档重复') < html.indexOf('图片/扫描件'));
});

test('buildGroupListHtml：没有图片组时不出现图片分区', () => {
  const html = mod.buildGroupListHtml(samplePayload());
  // 只看渲染出来的内容（正文），不看 <style> 里的 CSS 注释：
  // 样式表里那句 `/* 分区标题：文档重复/ 图片/扫描件*/` 是注释，不是用户能看到的文字。
  const body = html.replace(/<style[\s\S]*?<\/style>/gi, '');
  assert.ok(!body.includes('图片/扫描件'), '没有图片组就不该有这个分区');
});

// ---------------------------------------------------------------- simhash 基础

test('parseSimhash：16 位十六进制解析成功，非法输入返回 null', () => {
  assert.strictEqual(mod.parseSimhash('7e37a840debfcbe9'), BigInt('0x7e37a840debfcbe9'));
  assert.strictEqual(mod.parseSimhash('zzz'), null);
  assert.strictEqual(mod.parseSimhash(''), null);
  assert.strictEqual(mod.parseSimhash('7e37a840debfcbe'), null, '15 位不合法');
});

test('hammingOfSimhash：相同为 0，差一位为 1', () => {
  const a = mod.parseSimhash('0000000000000000');
  assert.strictEqual(mod.hammingOfSimhash(a, a), 0);
  assert.strictEqual(mod.hammingOfSimhash(a, mod.parseSimhash('0000000000000001')), 1);
});

test('hammingOfSimhash：全 0 与全 f 相差 64 位', () => {
  assert.strictEqual(
    mod.hammingOfSimhash(mod.parseSimhash('0000000000000000'), mod.parseSimhash('ffffffffffffffff')),
    64,
  );
});

test('groupBySimhash：距离在阈值内归为一组', () => {
  const mk = (id, hex) => ({ doc_id: id, topic_id: 9, doc_name: `d${id}.docx`, simhash: hex });
  // 用 flip 精确构造：距基准 0/1/3 位，都在阈值 3 以内。
  const base = '0000000000000000';
  const groups = mod.groupBySimhash([
    mk(140177, base), mk(140178, flip(1)), mk(140180, flip(3)),
  ], 3);
  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].size, 3);
});

test('groupBySimhash：距离超过阈值不归组', () => {
  const mk = (id, hex) => ({ doc_id: id, topic_id: 9, doc_name: `d${id}.docx`, simhash: hex });
  const groups = mod.groupBySimhash([
    mk(1, '0000000000000000'),
    mk(2, '000000000000000f'),
  ], 3);
  assert.strictEqual(groups.length, 0, '差 4 位不该归组');
});

test('groupBySimhash：分桶不会漏掉阈值内的对（鸽巢原理）', () => {
  const mk = (id, hex) => ({ doc_id: id, topic_id: 9, doc_name: `d${id}.docx`, simhash: hex });
  // 构造距离恰为 3、且三个差异分散在三个不同 16 位段的指纹：
  // 段 0 最高位、段 1 中一位、段 3 最低位各差 1 → 段 2 完全相同。
  const a = '0000000000000000';
  const b = '8000000000010001';
  assert.strictEqual(
    mod.hammingOfSimhash(mod.parseSimhash(a), mod.parseSimhash(b)), 3,
    '构造值必须真的差 3 位',
  );
  const groups = mod.groupBySimhash([mk(1, a), mk(2, b)], 3);
  assert.strictEqual(groups.length, 1, '4 段分桶保证 ≤3 位一定能召回');
});

test('groupBySimhash：没有 simhash 的文档被跳过而不是当成空指纹', () => {
  const groups = mod.groupBySimhash([
    { doc_id: 1, topic_id: 9, doc_name: 'a', simhash: '' },
    { doc_id: 2, topic_id: 9, doc_name: 'b', simhash: '0000000000000000' },
  ], 3);
  assert.strictEqual(groups.length, 0, '空指纹不能互相匹配成一组');
});

test('groupBySimhash：组按大小降序，同大小按距离升序', () => {
  const mk = (id, hex) => ({ doc_id: id, topic_id: 9, doc_name: `d${id}.docx`, simhash: hex });
  const groups = mod.groupBySimhash([
    mk(1, '0000000000000000'), mk(2, '0000000000000000'),
    mk(10, 'ffffffffffffffff'), mk(11, 'ffffffffffffffff'), mk(12, 'ffffffffffffffff'),
  ], 3);
  assert.strictEqual(groups[0].size, 3, '大的在前');
});

test('groupBySimhash：同一指纹能归成一大组（跨主题也归一组）', () => {
  const docs = [];
  for (let i = 1; i <= 20; i += 1) {
    docs.push({ doc_id: i, topic_id: (i % 3) + 1, doc_name: 'same.docx', simhash: '7e37a840debfcbe9' });
  }
  const groups = mod.groupBySimhash(docs, 3);
  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].size, 20);
});

// ---------------------------------------------------------------- 扫描范围

const CONFIG = { docchain_url: 'http://example.invalid/llmdoc', docchain_api_key: 'k' };

/** 临时替换 globalThis.fetch，跑完恢复。 */
async function withFakeFetch(impl, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

test('resolveScanScope：什么都不给 → 全库（topicIds 为 null）', async () => {
  const scope = await mod.resolveScanScope(CONFIG, [], []);
  assert.strictEqual(scope.mode, 'all_topics');
  assert.strictEqual(scope.topicIds, null, 'null 表示让 fetchSimhashes 自己拉全部主题');
});

test('resolveScanScope：给主题 → 只扫这些主题，且无需拉全库主题', async () => {
  // 不给 fetch 任何 stub 也能通：说明这条路径不发网络请求。
  const scope = await mod.resolveScanScope(CONFIG, [], [10904, 10024]);
  assert.strictEqual(scope.mode, 'topic_list');
  assert.deepStrictEqual(scope.topicIds, [10904, 10024]);
});

test('resolveScanScope：主题去重', async () => {
  const scope = await mod.resolveScanScope(CONFIG, [], [10904, 10904, 10904]);
  assert.deepStrictEqual(scope.topicIds, [10904]);
});

test('resolveScanScope：只给文档 → 仍然全库扫描（不因 doc_ids 收窄范围）', async () => {
  // 这是被用户纠正过的规则：同一个文件被传到不同主题，正是查重最该发现的场景。
  await withFakeFetch(
    async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: 140177, path: '1.docx', topic_id: 10904 }),
    }),
    async () => {
      const scope = await mod.resolveScanScope(CONFIG, [140177], []);
      assert.strictEqual(scope.mode, 'all_topics', '没给主题就该全库');
      assert.strictEqual(scope.topicIds, null, 'null 表示扫描全部主题');
      assert.deepStrictEqual(scope.docIds, [140177], '文档仍被记录下来用于标记');
    },
  );
});

test('resolveScanScope：文档不存在时报错，而不是静默当成空范围', async () => {
  await withFakeFetch(
    async () => ({ ok: false, status: 404, json: async () => ({}) }),
    async () => {
      await assert.rejects(() => mod.resolveScanScope(CONFIG, [999999], []), /不存在或无权访问/);
    },
  );
});

test('resolveScanScope：给了主题就只扫该主题，且不再拉全库主题', async () => {
  const scope = await mod.resolveScanScope(CONFIG, [], [10904, 10024]);
  assert.strictEqual(scope.mode, 'topic_list');
  assert.deepStrictEqual(scope.topicIds, [10904, 10024]);
});

test('resolveScanScope：主题 + 文档一起给 → 范围由主题决定', async () => {
  await withFakeFetch(
    async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: 140177, path: '1.docx', topic_id: 10904 }),
    }),
    async () => {
      const scope = await mod.resolveScanScope(CONFIG, [140177], [10024]);
      assert.strictEqual(scope.mode, 'topic_list');
      assert.deepStrictEqual(scope.topicIds, [10024], '范围只看 topic_ids');
      assert.deepStrictEqual(scope.docIds, [140177], '但文档仍被标记');
    },
  );
});

// ---------------------------------------------------------------- 报告文件

test('writeGroupReportFile：全库与指定范围文件名可区分', () => {
  const all = mod.writeGroupReportFile(
    { scope: { mode: 'all_topics', topic_count: 2917 } },
    'x',
    'html',
  );
  assert.ok(all.fileName.includes('全库'), '全库报告文件名要能认出来');
  const some = mod.writeGroupReportFile(
    { scope: { mode: 'topic_list', topic_count: 2 } },
    'x',
    'html',
  );
  assert.ok(!some.fileName.includes('全库'));
  assert.ok(some.fileName.endsWith('.html'));
});

// ---------------------------------------------------------------- P0-2.1 统计口径

/** 造一个 fetchSimhashes 风格的返回值。 */
const fetchedOf = (over = {}) => ({
  docs: [],
  plannedTopics: 10,
  scannedTopics: 10,
  totalReportedDocs: 100,
  scannedDocs: 100,
  validSimhashDocs: 100,
  withoutSimhash: 0,
  invalidSimhash: 0,
  withoutSimhashDocs: [],
  failedTopicList: [],
  truncatedTopicList: [],
  cancelled: false,
  ...over,
});

test('buildScanStats：topic_count 是主题数，不是文档数', () => {
  // 这是原始 bug：totalReported（文档总数）被当成 topic_count，
  // 全库报告上"2917 个主题"实际显示的是 55685 篇文档。
  const stats = mod.buildScanStats(fetchedOf({ plannedTopics: 2917, scannedTopics: 2917, totalReportedDocs: 55685 }));
  assert.strictEqual(stats.topic_count, 2917, '主题数');
  assert.strictEqual(stats.total_reported_docs, 55685, '文档总数单独一个字段');
  assert.notStrictEqual(stats.topic_count, stats.total_reported_docs);
});

test('buildScanStats：scanned_docs 含无指纹文档，不与 valid 混为一谈', () => {
  const stats = mod.buildScanStats(fetchedOf({
    scannedDocs: 1000, validSimhashDocs: 660, withoutSimhash: 300, invalidSimhash: 40,
  }));
  assert.strictEqual(stats.scanned_docs, 1000, '取到的唯一文档总数');
  assert.strictEqual(stats.valid_simhash_docs, 660, '真正参与比对的');
  assert.strictEqual(stats.not_compared_docs, 340, '300 缺 + 40 非法');
});

test('buildScanStats：coverage_rate 按实际取到的文档算', () => {
  const stats = mod.buildScanStats(fetchedOf({ scannedDocs: 1000, validSimhashDocs: 660 }));
  assert.ok(Math.abs(stats.coverage_rate - 0.66) < 1e-9);
});

test('buildScanStats：服务端没给总数时 total_reported_docs 为 null，不拿实取数冒充', () => {
  const stats = mod.buildScanStats(fetchedOf({
    totalReportedDocs: null, scannedDocs: 500, validSimhashDocs: 400,
  }));
  assert.strictEqual(stats.total_reported_docs, null, '拿不到就是拿不到');
});

test('buildScanStats：失败与截断主题都计入统计', () => {
  const stats = mod.buildScanStats(fetchedOf({
    failedTopicList: [{ topic_id: 1, reason: 'HTTP 500' }, { topic_id: 2, reason: 'timeout' }],
    truncatedTopicList: [{ topic_id: 8038, reported: 8882, fetched: 9000 }],
  }));
  assert.strictEqual(stats.failed_topics, 2);
  assert.strictEqual(stats.truncated_topics, 1);
});

// ---------------------------------------------------------------- P0-2.4 五种场景

test('classifyScanOutcome：范围内没有文档', () => {
  const state = mod.classifyScanOutcome({ scanned_docs: 0, valid_simhash_docs: 0, scanned_topics: 5, failed_topics: 0 });
  assert.strictEqual(state, 'empty');
});

test('classifyScanOutcome：有文档但全无指纹 ≠ 没有重复', () => {
  const state = mod.classifyScanOutcome({ scanned_docs: 100, valid_simhash_docs: 0, scanned_topics: 5, failed_topics: 0 });
  assert.strictEqual(state, 'no_fingerprint', '不能说成"没有文档"，更不能说"没有重复"');
});

test('classifyScanOutcome：全部主题读取失败 = 无法判断', () => {
  const state = mod.classifyScanOutcome({ scanned_docs: 0, valid_simhash_docs: 0, scanned_topics: 0, failed_topics: 10 });
  assert.strictEqual(state, 'failed');
});

test('classifyScanOutcome：部分失败 = 只能给出部分结论', () => {
  const state = mod.classifyScanOutcome({
    scanned_docs: 100, valid_simhash_docs: 100, scanned_topics: 8, failed_topics: 2,
  });
  assert.strictEqual(state, 'partial');
});

test('classifyScanOutcome：数据齐全 = complete', () => {
  const state = mod.classifyScanOutcome({
    scanned_docs: 100, valid_simhash_docs: 100, scanned_topics: 10, failed_topics: 0, truncated_topics: 0,
  });
  assert.strictEqual(state, 'complete');
});

test('classifyScanOutcome：有文档缺指纹也算 partial，不能报 complete', () => {
  const state = mod.classifyScanOutcome({
    scanned_docs: 100, valid_simhash_docs: 90, scanned_topics: 10, failed_topics: 0, truncated_topics: 0,
  });
  assert.strictEqual(state, 'partial', '10 篇没参与比对，覆盖不完整');
});

test('emptyScanPayload：无指纹时明确说"无法判断"，而不是"没有文档"', () => {
  const stats = mod.buildScanStats(fetchedOf({
    scannedDocs: 50, validSimhashDocs: 0, withoutSimhash: 50, scannedTopics: 3,
  }));
  const payload = mod.emptyScanPayload({ mode: 'topic_list', docIds: [] }, stats, [], {});
  assert.strictEqual(payload.outcome, 'no_fingerprint');
  const text = payload.notes.join(' ');
  assert.ok(!text.includes('没有任何文档'), '不能谎称范围内没有文档');
  assert.ok(text.includes('无法判断'), '要如实说明判断不了');
  assert.ok(text.includes('不等于'), '要明确否定"没有重复"这个误读');
});

// ---------------------------------------------------------------- P0-2.3 非法参数

test('normalizeIdList：没传返回空数组', () => {
  assert.deepStrictEqual(mod.normalizeIdList(undefined, 'topic_ids'), []);
  assert.deepStrictEqual(mod.normalizeIdList(null, 'topic_ids'), []);
});

test('normalizeIdList：非法 ID 报错，不被静默丢弃', () => {
  for (const bad of [[0], [-1], ['abc'], [1.5], [NaN], [0, 5]]) {
    assert.throws(
      () => mod.normalizeIdList(bad, 'topic_ids'),
      /非法 ID/,
      `${JSON.stringify(bad)} 应报错——静默丢掉会触发全库扫描`,
    );
  }
});

test('normalizeIdList：字符串数字被接受（模型/CLI 常传字符串）', () => {
  assert.deepStrictEqual(mod.normalizeIdList(['10904', 10024], 'topic_ids'), [10904, 10024]);
});

test('normalizeIdList：去重且保持原顺序', () => {
  assert.deepStrictEqual(mod.normalizeIdList([3, 1, 3, 2, 1], 'doc_ids'), [3, 1, 2]);
});

test('normalizeIdList：显式空数组按开关决定是否报错', () => {
  assert.deepStrictEqual(mod.normalizeIdList([], 'topic_ids'), [], '默认宽容：上层默认值就是 []');
  assert.throws(
    () => mod.normalizeIdList([], 'topic_ids', { explicitEmptyIsError: true }),
    /空数组/,
  );
});

test('resolveScanScope：非法 topic_id 报错，不静默变成全库', async () => {
  // 核心回归：`topic_ids: [0]` 过滤后为空 → 以前会走进全库分支，
  // 一个写错的参数变成八九分钟的全库扫描。
  await assert.rejects(() => mod.resolveScanScope(CONFIG, [], [0]), /非法 ID/);
  await assert.rejects(() => mod.resolveScanScope(CONFIG, [], ['abc']), /非法 ID/);
});

test('resolveScanScope：非法 doc_id 报错，不静默跳过', async () => {
  await assert.rejects(() => mod.resolveScanScope(CONFIG, [0], []), /非法 ID/);
});

test('resolveScanScope：文档不在指定主题内时给出 docsOutsideScope', async () => {
  await withFakeFetch(
    async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: 140177, path: '1.docx', topic_id: 10904 }),
    }),
    async () => {
      const scope = await mod.resolveScanScope(CONFIG, [140177], [10024]);
      assert.deepStrictEqual(scope.docsOutsideScope, [140177], '要能让调用方提示用户');
      assert.deepStrictEqual(scope.topicIds, [10024], '但范围仍以 topic_ids 为准');
    },
  );
});

test('resolveScanScope：文档在范围内时 docsOutsideScope 为空', async () => {
  await withFakeFetch(
    async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: 140177, path: '1.docx', topic_id: 10904 }),
    }),
    async () => {
      const scope = await mod.resolveScanScope(CONFIG, [140177], [10904]);
      assert.deepStrictEqual(scope.docsOutsideScope, []);
    },
  );
});

// ---------------------------------------------------------------- P0-2.5 指纹校验

test('parseSimhash：16 位十六进制合法，其余非法', () => {
  assert.ok(mod.parseSimhash('7e37a840debfcbe9') !== null);
  assert.ok(mod.parseSimhash('7E37A840DEBFCBE9') !== null, '大写也合法');
  for (const bad of ['', '   ', '123', '7e37a840debfcbe', '7e37a840debfcbe9f', 'zzzzzzzzzzzzzzzz', null, undefined]) {
    assert.strictEqual(mod.parseSimhash(bad), null, `${JSON.stringify(bad)} 应判非法`);
  }
});

test('parseSimhash：全零与最高位是合法的 64 位边界', () => {
  assert.strictEqual(mod.parseSimhash('0000000000000000'), 0n);
  assert.strictEqual(mod.parseSimhash('ffffffffffffffff'), (2n ** 64n) - 1n);
  assert.strictEqual(mod.parseSimhash('8000000000000000'), 2n ** 63n);
});

// ---------------------------------------------------------------- 大组不得爆栈

test('groupBySimhash：超大相同指纹组不爆栈（原 Math.min(...hams) 会 RangeError）', () => {
  // 800 篇完全相同的指纹 → 约 32 万条边，展开运算符会把参数压进调用栈。
  const docs = [];
  for (let i = 1; i <= 800; i += 1) {
    docs.push({ doc_id: i, topic_id: 9, doc_name: `f${i}.docx`, simhash: '7e37a840debfcbe9' });
  }
  const groups = mod.groupBySimhash(docs, 3);
  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].size, 800);
  assert.deepStrictEqual(groups[0].hamming_range, { min: 0, max: 0 });
});

// ---------------------------------------------------------------- P1-3.1 链式关联

/** 造一篇文档。 */
const doc = (id, hash, topic = 1) => ({
  doc_id: id, topic_id: topic, doc_name: `d${id}.docx`, simhash: hash,
});

test('groupBySimhash：A~B~C 但 A 与 C 不相似 → 链式关联组', () => {
  // A 与 B 距离 2，B 与 C 距离 2，A 与 C 距离 4（> 阈值 3）
  const A = '0000000000000000';
  const B = flip(2);
  const C = flip(4);
  const [g] = mod.groupBySimhash([doc(1, A), doc(2, B), doc(3, C)], 3);
  assert.strictEqual(g.group_type, 'chain', '不能当成组内两两相似');
  assert.strictEqual(g.is_pairwise_similar, false);
  assert.strictEqual(g.size, 3);
  assert.strictEqual(g.pair_count, 2, '只有 A-B 和 B-C 满足阈值');
  assert.strictEqual(g.possible_pair_count, 3, '3 篇理论上有 3 对');
  assert.ok(Math.abs(g.pair_coverage - 2 / 3) < 1e-9);
});

test('groupBySimhash：组内两两都相似 → 两两相似组', () => {
  const A = '0000000000000000';
  const [g] = mod.groupBySimhash([doc(1, A), doc(2, A), doc(3, A)], 3);
  assert.strictEqual(g.group_type, 'pairwise');
  assert.strictEqual(g.is_pairwise_similar, true);
  assert.strictEqual(g.pair_count, 3);
  assert.strictEqual(g.possible_pair_count, 3);
  assert.strictEqual(g.pair_coverage, 1);
});

test('groupBySimhash：pair_count 与暴力两两统计一致（分桶不漏边）', () => {
  const hashes = [
    '0000000000000000', flip(1), flip(2), flip(3),
    'ffffffffffffffff', 'fffffffffffffffe', 'aaaaaaaaaaaaaaaa',
  ];
  const docs = hashes.map((h, i) => doc(i + 1, h));
  const groups = mod.groupBySimhash(docs, 3);
  let bruteTotal = 0;
  for (const g of groups) bruteTotal += g.pair_count;
  let expected = 0;
  for (let i = 0; i < docs.length; i += 1) {
    for (let j = i + 1; j < docs.length; j += 1) {
      const a = mod.parseSimhash(docs[i].simhash);
      const b = mod.parseSimhash(docs[j].simhash);
      if (mod.hammingOfSimhash(a, b) <= 3) expected += 1;
    }
  }
  assert.strictEqual(bruteTotal, expected, '分桶后的 pair_count 总和必须等于暴力全比');
});

test('groupBySimhash：不同指纹的大组 pair_count 正确（按指纹堆相乘）', () => {
  // 400 篇指纹 A + 400 篇指纹 B（距离 1），两堆 → 800×799/2 全部满足
  const A = '0000000000000000';
  const B = flip(1);
  const docs = [];
  for (let i = 1; i <= 400; i += 1) docs.push(doc(i, A));
  for (let i = 401; i <= 800; i += 1) docs.push(doc(i, B));
  const [g] = mod.groupBySimhash(docs, 3);
  assert.strictEqual(g.size, 800);
  assert.strictEqual(g.possible_pair_count, (800 * 799) / 2);
  assert.strictEqual(g.pair_count, (800 * 799) / 2, '两堆互相都满足');
  assert.strictEqual(g.group_type, 'pairwise');
});

test('groupReport：链式组在报告里明确标注"并非组内两两都相似"', () => {
  const A = '0000000000000000';
  const B = flip(2);
  const C = flip(4);
  const groups = mod.groupBySimhash([doc(1, A), doc(2, B), doc(3, C)], 3);
  const payload = {
    scope: { mode: 'topic_list', status: 'complete', threshold: 3 },
    total_groups: 1, total_docs: 3, document_group_count: 1, image_group_count: 0,
    groups, warnings: [], notes: [],
  };
  const html = mod.buildGroupListHtml(payload);
  assert.ok(html.includes('链式关联组'));
  assert.ok(html.includes('gtype-chain'), 'HTML 要有区分类型的高亮');
});

// ---------------------------------------------------------------- P1-6.4 文件隔离

test('writeGroupReportFile：不同主题不互相覆盖', () => {
  const a = mod.writeGroupReportFile(
    { scope: { mode: 'topic_list', scanned_topic_ids: [10904] } }, 'x', 'html',
  );
  const b = mod.writeGroupReportFile(
    { scope: { mode: 'topic_list', scanned_topic_ids: [10024] } }, 'x', 'html',
  );
  const all = mod.writeGroupReportFile({ scope: { mode: 'all_topics' } }, 'x', 'html');
  assert.notStrictEqual(a.fileName, b.fileName, '两个不同主题必须写到不同文件');
  assert.notStrictEqual(a.fileName, all.fileName);
  assert.ok(a.fileName.includes('10904'), '文件名要能看出是哪个主题');
  assert.ok(all.fileName.includes('全库'));
});

test('writeGroupReportFile：同一范围重复扫描仍覆盖同一文件（不堆垃圾）', () => {
  const a = mod.writeGroupReportFile(
    { scope: { mode: 'topic_list', scanned_topic_ids: [10904] } }, 'x', 'html',
  );
  const b = mod.writeGroupReportFile(
    { scope: { mode: 'topic_list', scanned_topic_ids: [10904] } }, 'y', 'html',
  );
  assert.strictEqual(a.fileName, b.fileName);
});

test('writeGroupReportFile：多主题按 ID 列出，过多时标数量', () => {
  const few = mod.writeGroupReportFile(
    { scope: { mode: 'topic_list', scanned_topic_ids: [10024, 10904] } }, 'x', 'html',
  );
  assert.ok(few.fileName.includes('10024'), '按升序排列');
  const many = mod.writeGroupReportFile(
    { scope: { mode: 'topic_list', scanned_topic_ids: [1, 2, 3, 4, 5, 6] } }, 'x', 'html',
  );
  assert.ok(many.fileName.includes('等6个'), '超过 4 个要标总数');
});

// ---------------------------------------------------------------- P1-6.5 payload 精简

test('slimPayload：小范围扫描不动数据', () => {
  const payload = {
    total_docs: 10,
    groups: [{ group_no: 1, size: 2, members: [{ doc_id: 1 }, { doc_id: 2 }] }],
    report: { html: '<html>', file_name: 'r.html' },
  };
  const out = mod.slimPayload(payload);
  assert.strictEqual(out.groups[0].members.length, 2, '小结果必须保留完整成员');
  assert.ok(!out.payload_slimmed);
  assert.strictEqual(out.report.html, '<html>', '小结果保留内联 HTML');
});

test('slimPayload：超大扫描裁组、裁成员、去掉内联 Markdown', () => {
  const groups = [];
  for (let i = 1; i <= 100; i += 1) {
    groups.push({
      group_no: i, size: 3, group_type: 'pairwise',
      members: Array.from({ length: 30 }, (_, k) => ({ doc_id: i * 100 + k, doc_name: `d${k}.docx` })),
    });
  }
  const payload = {
    total_groups: 100, total_docs: 3000,
    groups, report: { html: '<html>', file_name: 'big.html' },
  };
  const out = mod.slimPayload(payload);
  assert.strictEqual(out.groups.length, 40, '只留前 40 组');
  assert.strictEqual(out.groups_omitted, 60, '要说明省了多少组');
  assert.strictEqual(out.payload_slimmed, true);
  assert.strictEqual(out.groups[0].sample_members.length, 5, '每组只留 5 篇样例');

  assert.strictEqual(out.report.html, undefined, '内联 HTML 要去掉');
  assert.strictEqual(out.report.file_name, 'big.html', '报告路径必须保留');
  assert.ok(out.notes.some((n) => n.includes('big.html')), '要告诉模型去哪看完整名单');
});

// ---------------------------------------------------------------- 重复置信度

const member = (id, name, size) => ({ doc_id: id, doc_name: name, file_size: size });

test('docNameStem：削掉副本标记、编号与长流水号', () => {
  assert.strictEqual(mod.docNameStem('报告.docx'), mod.docNameStem('报告(1).docx'));
  assert.strictEqual(mod.docNameStem('报告.docx'), mod.docNameStem('报告 - 副本.docx'));
  assert.strictEqual(mod.docNameStem('报告.docx'), mod.docNameStem('报告_copy.docx'));
  assert.strictEqual(
    mod.docNameStem('1438610623691620352_美容院面诊.md'),
    mod.docNameStem('1438610497367572480_美容院面诊.md'),
    '长流水号前缀要削掉',
  );
});

test('classifyGroupDupConfidence：同名同大小 → 高置信重复', () => {
  const r = mod.classifyGroupDupConfidence([
    member(1, '附件4_安保服务绩效考核评分表.xlsx', 32517),
    member(2, '附件4_安保服务绩效考核评分表.xlsx', 32517),
    member(3, '附件4_安保服务绩效考核评分表(1).xlsx', 32517),
  ]);
  assert.strictEqual(r.level, 'high');
  assert.strictEqual(r.label, '高置信重复');
  assert.ok(r.reason.includes('31.8 KB'), '要说出大小依据');
});

test('classifyGroupDupConfidence：同名不同大小 → 需核验，并说明有几种大小', () => {
  const r = mod.classifyGroupDupConfidence([
    member(1, '招标说明文件.docx', 28317),
    member(2, '招标说明文件.docx', 23029),
    member(3, '招标说明文件.docx', 25259),
    member(4, '招标说明文件.docx', 20338),
  ]);
  assert.strictEqual(r.level, 'verify');
  assert.strictEqual(r.label, '需核验');
  assert.ok(r.reason.includes('4 种'), '要告诉用户大小有几种');
});

test('classifyGroupDupConfidence：异名同大小 → 需核验（可能是改名上传）', () => {
  const r = mod.classifyGroupDupConfidence([
    member(1, '甲公司报价.xlsx', 4096),
    member(2, '乙公司报价.xlsx', 4096),
  ]);
  assert.strictEqual(r.level, 'verify');
  assert.ok(r.reason.includes('文件名有 2 种'));
});

test('classifyGroupDupConfidence：都是超短文件且名字各异 → 同质内容嫌疑', () => {
  // 实测库里那批 85~91 字节的 .txt，内容无关却撞同一指纹。
  const r = mod.classifyGroupDupConfidence([
    member(1, '96aba48d-ce02.txt', 85),
    member(2, '048d44ef-fdec.txt', 91),
    member(3, '9e643596-d0d3.txt', 87),
  ]);
  assert.strictEqual(r.level, 'homogeneous');
  assert.strictEqual(r.label, '同质内容嫌疑');
  assert.ok(r.reason.includes('请勿按重复处理'), '必须明确劝住用户');
});

test('classifyGroupDupConfidence：超短但同名同大小 → 仍算高置信重复', () => {
  // 短文件也可能是真复制，只要名字和大小完全一致。
  const r = mod.classifyGroupDupConfidence([
    member(1, 'note.txt', 85),
    member(2, 'note.txt', 85),
  ]);
  assert.strictEqual(r.level, 'high');
});

test('classifyGroupDupConfidence：大小信息缺失时不谎报"一致"', () => {
  const r = mod.classifyGroupDupConfidence([
    member(1, 'a.docx', null),
    member(2, 'a.docx', null),
  ]);
  assert.notStrictEqual(r.level, 'high', '拿不到大小就不能断言一致');
  assert.ok(r.reason.includes('信息不全'));
});

test('parseFileSize：0 是合法大小，缺失才是 null', () => {
  assert.strictEqual(mod.parseFileSize(0), 0, '空文件大小就是 0');
  assert.strictEqual(mod.parseFileSize(null), null);
  assert.strictEqual(mod.parseFileSize(''), null);
  assert.strictEqual(mod.parseFileSize('1234'), 1234);
  assert.strictEqual(mod.parseFileSize('abc'), null);
});

test('parseModified：从 meta_data JSON 串里取 modified', () => {
  assert.strictEqual(
    mod.parseModified('{"title": "", "modified": "2023-12-27 08:31:00"}'),
    '2023-12-27 08:31:00',
  );
  assert.strictEqual(mod.parseModified('not json'), null);
  assert.strictEqual(mod.parseModified(null), null);
  assert.strictEqual(mod.parseModified('{}'), null);
});

test('groupBySimhash：每组都带 dup_confidence 三件套', () => {
  const docs = [
    { doc_id: 1, topic_id: 9, doc_name: 'same.xlsx', simhash: '0000000000000000', file_size: 1000 },
    { doc_id: 2, topic_id: 9, doc_name: 'same.xlsx', simhash: '0000000000000000', file_size: 1000 },
    { doc_id: 3, topic_id: 9, doc_name: 'a.txt', simhash: 'ffffffffffffffff', file_size: 85 },
    { doc_id: 4, topic_id: 9, doc_name: 'b.txt', simhash: 'ffffffffffffffff', file_size: 90 },
  ];
  const groups = mod.groupBySimhash(docs, 3);
  assert.strictEqual(groups.length, 2);
  for (const g of groups) {
    assert.ok(typeof g.dup_confidence === 'string', '要有等级');
    assert.ok(typeof g.dup_confidence_label === 'string', '要有中文标签');
    assert.ok(typeof g.dup_confidence_reason === 'string', '要有依据');
  }
  // 同质内容嫌疑的那组排在最后，别让最不准的排最前
  assert.strictEqual(groups[groups.length - 1].dup_confidence, 'homogeneous');
});

test('countBy：缺失的键补 0，不是 undefined', () => {
  const counts = mod.countBy(
    [{ c: 'high' }, { c: 'high' }, { c: 'verify' }],
    (x) => x.c,
    ['high', 'verify', 'homogeneous'],
  );
  assert.strictEqual(counts.high, 2);
  assert.strictEqual(counts.verify, 1);
  assert.strictEqual(counts.homogeneous, 0, '这一档没有也要给 0');
  assert.deepStrictEqual(mod.countBy([], () => 'x', ['a']), { a: 0 });
});

test('payload 汇总：三档与两类的全量计数在精简后仍然保留', async () => {
  // 构造 3 组真重复 + 1 组同质嫌疑，但让 total_docs 超过阈值触发精简。
  const records = [];
  let id = 1;
  for (let k = 0; k < 3; k += 1) {
    const h = (BigInt(k) * 0x1000000000000n).toString(16).padStart(16, '0');
    for (let m = 0; m < 2; m += 1) {
      records.push({ doc_id: id++, topic_id: 9, path: `same${k}.docx`, simhash: h, file_size: 5000 });
    }
  }
  records.push({ doc_id: id++, topic_id: 9, path: 'a.txt', simhash: 'ffffffffffffffff', file_size: 80 });
  records.push({ doc_id: id++, topic_id: 9, path: 'b.txt', simhash: 'ffffffffffffffff', file_size: 90 });

  const fakeFetch = async (url) => ({
    ok: true,
    status: 200,
    json: async () => (String(url).includes('meta_field_query')
      ? { success: true, data: { total: records.length, records } }
      : { success: true, data: { id: 1, path: 'x', topic_id: 9 } }),
  });
  const r = await withFakeFetch(fakeFetch, () => mod.runSimilarScan(CONFIG, { topicIds: [9] }));

  assert.ok(r.dup_confidence_counts, '必须有全量置信度汇总');
  assert.strictEqual(typeof r.dup_confidence_counts.high, 'number');
  assert.strictEqual(typeof r.dup_confidence_counts.verify, 'number');
  assert.strictEqual(typeof r.dup_confidence_counts.homogeneous, 'number');
  // 三档之和必须等于总组数，不能漏算
  const sum = r.dup_confidence_counts.high + r.dup_confidence_counts.verify + r.dup_confidence_counts.homogeneous;
  assert.strictEqual(sum, r.total_groups, '三档之和必须等于总组数');

  assert.ok(r.group_type_counts, '必须有两两/链式汇总');
  const sum2 = r.group_type_counts.pairwise + r.group_type_counts.chain;
  assert.strictEqual(sum2, r.total_groups, '两类之和必须等于总组数');
});

test('报告统计表：只按"你该做什么"给三组数', () => {
  // 曾经有 14 行，其中 6 行恒为 0 或属于算法内部结构（两两/链式），
  // 用户看不出哪几行跟自己有关。现在只留：重复文档 / 内容相近 / 解析失败。
  const payload = {
    ...samplePayload(),
    total_groups: 1178,
    total_docs: 3874,
    dup_confidence_counts: { confirmed: 1178, high: 0, verify: 0, homogeneous: 0 },
    group_type_counts: { pairwise: 1169, chain: 9 },
    excluded_by_md5: { group_count: 810, doc_count: 7264 },
    md5: { available: 56054, only_groups: 1600, only_docs: 9122 },
  };
  const html = mod.buildGroupListHtml(payload);
  assert.ok(html.includes('重复文档') && html.includes('内容相近'));
});

test('slimPayload：精简不会丢掉顶层汇总字段', () => {
  const groups = [];
  for (let i = 1; i <= 100; i += 1) {
    groups.push({ group_no: i, size: 2, group_type: 'pairwise', members: [{ doc_id: i }] });
  }
  const payload = {
    total_groups: 100,
    total_docs: 5000,
    dup_confidence_counts: { high: 60, verify: 30, homogeneous: 10 },
    group_type_counts: { pairwise: 80, chain: 20 },
    groups,
    report: { file_name: 'x.html' },
  };
  const out = mod.slimPayload(payload);
  assert.strictEqual(out.payload_slimmed, true);
  assert.strictEqual(out.dup_confidence_counts.high, 60, '汇总必须保留');
  assert.strictEqual(out.group_type_counts.chain, 20, '汇总必须保留');
});

test('groupReport：置信度标签与依据都进报告', () => {
  const docs = [
    { doc_id: 1, topic_id: 9, doc_name: 'x.xlsx', simhash: '0000000000000000', file_size: 32517 },
    { doc_id: 2, topic_id: 9, doc_name: 'x.xlsx', simhash: '0000000000000000', file_size: 32517 },
  ];
  const groups = mod.groupBySimhash(docs, 3);
  const payload = {
    scope: { mode: 'topic_list', status: 'complete', threshold: 3 },
    total_groups: 1, total_docs: 2, document_group_count: 1, image_group_count: 0,
    groups, warnings: [], notes: [],
  };
  const html = mod.buildGroupListHtml(payload);
  assert.ok(html.includes('高置信重复'));
  assert.ok(html.includes('gtype-high'), 'HTML 要有对应配色');
  assert.ok(html.includes('confnote'), '展开后要能看到依据');
});

test('报告顺序：同质内容嫌疑组必须沉到各自分区的末尾', async () => {
  // 回归：groupBySimhash 里排过序，但 runSimilarScan 按「文档组/图片组」
  // 重新拼装顺序时会覆盖掉它。实测全库报告里第 32、147 组是短文本碰撞组，
  // 混在真重复中间——用户第一眼看到的就是最不准的结果。
  //
  // 必须测 runSimilarScan 的输出：buildGroupListHtml 只按传入顺序渲染，
  // 在渲染层测是测不到这个 bug 的。
  const big = 4096;
  const records = [
    // 同质内容嫌疑：两个极短、名字不同的 txt，指纹相同
    { doc_id: 1, topic_id: 9, path: 'a.txt', simhash: 'ffffffffffffffff', file_size: 85 },
    { doc_id: 2, topic_id: 9, path: 'b.txt', simhash: 'ffffffffffffffff', file_size: 90 },
    // 高置信重复：同名同大小的正常文档
    { doc_id: 3, topic_id: 9, path: 'c.docx', simhash: '0000000000000000', file_size: big },
    { doc_id: 4, topic_id: 9, path: 'c.docx', simhash: '0000000000000000', file_size: big },
  ];
  const fakeFetch = async (url) => ({
    ok: true,
    status: 200,
    json: async () => (String(url).includes('meta_field_query')
      ? { success: true, data: { total: records.length, records } }
      : String(url).includes('/doc/list/pagination')
        // 两组分别给同一个 md5：同质嫌疑组即使 md5 一致也不升级，
        // 高置信组照常确证——排在最后的规则照样要生效。
        ? {
          success: true,
          data: {
            total: records.length,
            list: records.map((r) => ({
              id: r.doc_id,
              topic_id: r.topic_id,
              path: r.path,
              ext: { file_md5: (r.doc_id <= 2 ? 'a' : 'b').repeat(32) },
            })),
          },
        }
        : { success: true, data: { id: 1, path: 'x', topic_id: 9 } }),
  });
  const result = await withFakeFetch(
    fakeFetch,
    () => mod.runSimilarScan(CONFIG, { topicIds: [9] }),
  );
  const labels = result.groups.map((g) => g.dup_confidence);
  // 现在 md5 是精筛：高置信组拿到一致 md5 → confirmed；同质嫌疑组保持自己的档位。
  assert.ok(
    labels.includes('confirmed') && labels.includes('homogeneous'),
    `两组都要出现，实际拿到 ${JSON.stringify(labels)}`,
  );
  assert.strictEqual(
    labels[labels.length - 1], 'homogeneous',
    '同质嫌疑必须排最后，不能混在真重复中间',
  );
});

// ===== md5 精确判重 =====
//
// md5 是"字节级完全相同"的铁证，simhash 是"内容相近"的候选。
// 两者互补：md5 覆盖 simhash 覆盖不到的无指纹文档，simhash 覆盖 md5 覆盖不到的改动版本。
// 这里的测试守住三件最容易出错的事：
//   ① ext 字段是**对象**不是字符串（写错解析会把整批 md5 当成没有）
//   ② 只有整组 md5 一致才能升级为「已确证重复」，有人缺 md5 也不算
//   ③ md5 组不能和 simhash 组重复计数

test('parseDocExt：对象与 JSON 字符串两种形态都要认', () => {
  const md5 = 'c34e74308edfd91a2bd04b38c18b4a8c';
  assert.deepStrictEqual(mod.parseDocExt({ file_md5: md5 }), { file_md5: md5 }, '对象形态');
  assert.deepStrictEqual(mod.parseDocExt(`{"file_md5":"${md5}"}`), { file_md5: md5 }, '字符串形态');
  for (const bad of [null, undefined, '', '   ', 'not-json', 123]) {
    assert.strictEqual(mod.parseDocExt(bad), null, `${String(bad)} 应返回 null`);
  }
});

test('parseFileMd5：只认 32 位十六进制', () => {
  assert.strictEqual(
    mod.parseFileMd5('C34E74308EDFD91A2BD04B38C18B4A8C'),
    'c34e74308edfd91a2bd04b38c18b4a8c',
    '大写要归一成小写',
  );
  for (const bad of [null, undefined, '', 'abc', 'c34e74308edfd91a2bd04b38c18b4a8', 'z'.repeat(32)]) {
    assert.strictEqual(mod.parseFileMd5(bad), null, `${String(bad)} 应返回 null`);
  }
});

test('groupByMd5：md5 相同才成组，单篇不成组', () => {
  const m = new Map([
    [1, 'a'.repeat(32)],
    [2, 'a'.repeat(32)],
    [3, 'b'.repeat(32)],
    [4, 'b'.repeat(32)],
    [5, 'c'.repeat(32)],
  ]);
  const groups = mod.groupByMd5(m);
  assert.strictEqual(groups.length, 2, 'c 只有一篇，不成组');
  assert.deepStrictEqual(groups[0].doc_ids, [1, 2]);
  assert.deepStrictEqual(groups[1].doc_ids, [3, 4]);
  assert.strictEqual(groups[0].size, 2);
});

test('attachMd5ToGroup：整组同一 md5 → md5_uniform 为真', () => {
  const group = {
    members: [{ doc_id: 1 }, { doc_id: 2 }, { doc_id: 3 }],
  };
  const md5 = 'a'.repeat(32);
  const stats = mod.attachMd5ToGroup(group, new Map([[1, md5], [2, md5], [3, md5]]));
  assert.strictEqual(stats.known, 3);
  assert.strictEqual(stats.unknown, 0);
  assert.strictEqual(stats.distinct, 1);
  assert.strictEqual(group.md5_uniform, true);
  assert.strictEqual(group.members[0].md5, md5);
  assert.strictEqual(group.members[0].md5_sub, 1);
});

test('attachMd5ToGroup：有人缺 md5 就不算整组一致', () => {
  // 这是最容易错的地方：3 篇里有 2 篇同 md5、1 篇没 md5，
  // 不代表"这 3 篇字节相同"，绝不能升级为已确证。
  const group = { members: [{ doc_id: 1 }, { doc_id: 2 }, { doc_id: 3 }] };
  const md5 = 'a'.repeat(32);
  const stats = mod.attachMd5ToGroup(group, new Map([[1, md5], [2, md5]]));
  assert.strictEqual(stats.known, 2);
  assert.strictEqual(stats.unknown, 1);
  assert.strictEqual(group.md5_uniform, false, '缺少 md5 的篇目不能算进确证');
  assert.strictEqual(group.members[2].md5, null);
});

test('attachMd5ToGroup：多种 md5 → 给出子组分布且编号稳定', () => {
  const group = { members: [{ doc_id: 1 }, { doc_id: 2 }, { doc_id: 3 }, { doc_id: 4 }] };
  const A = 'a'.repeat(32);
  const B = 'b'.repeat(32);
  // 顺序打乱传入，验证子组编号按"篇数降序"而非字典序
  const stats = mod.attachMd5ToGroup(group, new Map([[1, B], [2, A], [3, A], [4, B]]));
  assert.strictEqual(stats.distinct, 2);
  assert.deepStrictEqual(stats.sizes, [2, 2]);
  assert.strictEqual(group.md5_uniform, false);
  assert.strictEqual(group.members[0].md5_sub, group.members[3].md5_sub, '同一 md5 必须同一子组');
});

test('groupMd5Text：整组一致时不输出，不一致时才列子组', () => {
  // 整组一致时置信度那一行已经说了"md5 完全一致，字节级完全相同"，
  // 这里再说一遍就是同一句话重复两遍（实测每篇确证组都顶着两行）。
  const uniform = {
    members: [{ md5: 'a'.repeat(32) }],
    md5_stats: { known: 3, unknown: 0, distinct: 1, sizes: [3] },
    md5_uniform: true,
  };
  assert.strictEqual(mod.groupMd5Text(uniform), '', '整组一致不该再重复一遍');

  const split = {
    members: [{ md5: 'a' }, { md5: 'b' }],
    md5_stats: { known: 2, unknown: 1, distinct: 2, sizes: [1, 1] },
    md5_uniform: false,
  };
  const text2 = mod.groupMd5Text(split);
  assert.ok(text2.includes('2 种'), '要说明有几种 md5');
  assert.ok(text2.includes('没有 md5'), '缺 md5 的话必须说明，不能让人以为都一样');

  assert.strictEqual(mod.groupMd5Text({ members: [], md5_stats: { known: 0 } }), '', '没有 md5 数据时不显示');
});

test('attachMd5ToGroup：空文件 md5 要标成 md5_empty，不能当成普通一致', () => {
  // 实测：主题 11416 有 13 篇 file_size=1 的坏文档，md5 全是空内容固定值。
  // 若当成普通 md5 组，报告会写"13 篇 md5 相同"——用户会以为 13 份同一文件，
  // 实际是 13 份空壳。这是数据事故，不是重复。
  const emptyMd5 = 'd41d8cd98f00b204e9800998ecf8427e';
  const group = { members: [{ doc_id: 1 }, { doc_id: 2 }, { doc_id: 3 }] };
  mod.attachMd5ToGroup(group, new Map([[1, emptyMd5], [2, emptyMd5], [3, emptyMd5]]));
  assert.strictEqual(group.md5_uniform, true, '确实一致');
  assert.strictEqual(group.md5_empty, true, '但要识别出是空文件');

  const text = mod.groupMd5Text(group);
  assert.ok(text.includes('空的'), '必须说明内容是空的');
  assert.ok(text.includes('不应按重复处理'), '必须明确劝阻按重复处理');
});

test('runSimilarScan：空文件组不升级为「已确证重复」', async () => {
  const big = 4096;
  const emptyMd5 = 'd41d8cd98f00b204e9800998ecf8427e';
  const records = [
    { doc_id: 1, topic_id: 9, path: 'c.docx', simhash: '0000000000000000', file_size: big },
    { doc_id: 2, topic_id: 9, path: 'c.docx', simhash: '0000000000000000', file_size: big },
  ];
  const fakeFetch = async (url) => {
    const u = String(url);
    if (u.includes('meta_field_query')) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { total: 2, records } }) };
    }
    if (u.includes('/doc/list/pagination')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            total: 2,
            list: [
              { id: 1, topic_id: 9, path: 'c.docx', ext: { file_md5: emptyMd5 } },
              { id: 2, topic_id: 9, path: 'c.docx', ext: { file_md5: emptyMd5 } },
            ],
          },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ success: true, data: {} }) };
  };
  const r = await withFakeFetch(fakeFetch, () => mod.runSimilarScan(CONFIG, { topicIds: [9] }));
  assert.notStrictEqual(r.groups[0].dup_confidence, 'confirmed', '空文件绝不能升级为确证');
  assert.ok(r.groups[0].md5_empty, '要标记为空文件');
  assert.ok(r.groups[0].dup_confidence_reason?.includes('空'), '要给出说明');
});

test('runSimilarScan：空文件组标成「文件为空」，不是需核验也不是重复', async () => {
  const big = 4096;
  const emptyMd5 = 'd41d8cd98f00b204e9800998ecf8427e';
  const records = [
    { doc_id: 1, topic_id: 9, path: 'c.docx', simhash: '0000000000000000', file_size: big },
    { doc_id: 2, topic_id: 9, path: 'c.docx', simhash: '0000000000000000', file_size: big },
  ];
  const fakeFetch = async (url) => {
    const u = String(url);
    if (u.includes('meta_field_query')) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { total: 2, records } }) };
    }
    if (u.includes('/doc/list/pagination')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            total: 2,
            list: [
              { id: 1, topic_id: 9, path: 'c.docx', ext: { file_md5: emptyMd5 } },
              { id: 2, topic_id: 9, path: 'c.docx', ext: { file_md5: emptyMd5 } },
            ],
          },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ success: true, data: {} }) };
  };
  const r = await withFakeFetch(fakeFetch, () => mod.runSimilarScan(CONFIG, { topicIds: [9] }));
  assert.strictEqual(r.groups[0].dup_confidence, 'verify');
  assert.strictEqual(r.groups[0].dup_confidence_label, '文件为空', '空文件要有自己的标签，不能混进需核验');
  assert.ok(r.groups[0].dup_confidence_reason.includes('空的'), '要说清是文件内容为空');
});

test('slimPayload：精简后必须保留 md5 结论，否则模型只说得出"已确证"说不出原因', () => {
  // 实测全库 1982 组、1153 组精确重复，一定走精简分支。
  // 精简时若把 md5_stats 丢掉，"为什么确证"就无从解释。
  const groups = Array.from({ length: 60 }, (_, i) => ({
    group_no: i + 1,
    size: 3,
    group_type: 'pairwise',
    dup_confidence: 'confirmed',
    dup_confidence_label: '已确证重复',
    dup_confidence_reason: 'md5 一致',
    md5_stats: { known: 3, unknown: 0, distinct: 1, sizes: [3] },
    md5_uniform: true,
    md5_empty: false,
    members: Array.from({ length: 3 }, (_, j) => ({
      doc_id: i * 10 + j, doc_name: `f${j}.docx`, topic_id: 1, md5_sub: 1,
    })),
  }));
  const payload = mod.slimPayload({
    groups,
    total_docs: 180,
    md5_only_groups: Array.from({ length: 60 }, (_, i) => ({
      md5: String(i).padStart(32, 'a'),
      size: 2,
      doc_ids: [i * 2, i * 2 + 1],
      members: [
        { doc_id: i * 2, doc_name: 'x', topic_id: 1 },
        { doc_id: i * 2 + 1, doc_name: 'y', topic_id: 1 },
      ],
    })),
    notes: [],
  });
  assert.strictEqual(payload.payload_slimmed, true);
  assert.ok(payload.groups.length <= 40);
  assert.ok(payload.groups[0].md5_stats, 'md5_stats 要保留');
  assert.strictEqual(payload.groups[0].md5_uniform, true, 'md5_uniform 要保留');
  assert.strictEqual(payload.groups[0].sample_members[0].md5_sub, 1, '子组号要保留');
  assert.ok(payload.md5_only_groups.length <= 40, '精确重复组也要裁');
  assert.ok(payload.md5_only_groups_omitted > 0, '要说明省略了多少组');
});

test('HTML 报告里不得出现字面 ** 星号（回归：曾漏出 152 处）', () => {
  // 事故：置信度理由和警告文案是同一份给 MD 和 HTML 用的，里面写了 **加粗**。
  // HTML 侧只做 escapeHtml，星号就原样显示在页面上（实测全库报告 152 处）。
  const payload = {
    scope: { mode: 'all_topics', status: 'partial' },
    total_groups: 2, total_docs: 4,
    docs: [],
    dup_confidence_counts: { confirmed: 0, high: 0, verify: 1, homogeneous: 1 },
    group_type_counts: { pairwise: 2, chain: 0 },
    not_compared: { total: 10, by_reason: { missing: 10 } },
    md5: { available: 4, scanned: 4, failed_topics: 0, total_groups: 1, total_docs: 2, only_groups: 0, only_docs: 0 },
    md5_only_groups: [],
    warnings: ['这批文档**未参与比对**，清单见报告。'],
    groups: [
      {
        group_no: 1, size: 2, group_type: 'pairwise', dup_confidence: 'homogeneous',
        dup_confidence_label: '同质内容嫌疑',
        // 蓄意带 Markdown 标记，模拟 classifyGroupDupConfidence 的旧文案
        dup_confidence_reason: '短文本撞指纹，**请勿按重复处理**',
        pair_count: 1, possible_pair_count: 1, pair_coverage: 1,
        hamming_range: { min: 0, max: 0 }, image_count: 0, contains_query: false,
        members: [
          { doc_id: 1, doc_name: 'a.txt', topic_id: 1 },
          { doc_id: 2, doc_name: 'b.txt', topic_id: 1 },
        ],
      },
    ],
  };
  const html = mod.buildGroupListHtml(payload);
  assert.ok(!html.includes('**'), `HTML 里不能出现字面星号，实际出现 ${(html.match(/\*\*/g) || []).length} 处`);
  assert.ok(html.includes('<b>请勿按重复处理</b>'), '要转成真正的加粗');
  // title 属性里不能有标签，星号应被去掉而不是变成 <b>
  assert.ok(/title="[^"]*请勿按重复处理[^"]*"/.test(html), 'title 里应是纯文本');
});

test('报告文案：未完成解析 ≠ 没查，md5 已覆盖', () => {
  const payload = {
    md5: { available: 100, only_groups: 5, only_docs: 20 },
    not_compared: { total: 50, by_reason: { missing: 50 } },
    scope: { status: 'partial', coverage_rate: 0.66 },
  };

  const status = mod.scanStatusText(payload);
  assert.ok(status.includes('已用 md5'), `扫描状态要实事求是，实际: ${status}`);
  assert.ok(!status.includes('未参与比对'), '不能再说未参与比对');
});

test('精简后的 payload 仍可渲染（回归：曾把报告写成 1 字节）', () => {
  // 事故：全库扫描返回的是 slimPayload 处理过的 payload，members 已被换成 sample_members。
  // 对这份 payload 再调 buildGroupListHtml 时读 group.members.map 抛 TypeError，
  // 被 attachReport 的裸 catch 吞掉后降级处理不当，最终报告文件落成 1 字节。
  // 渲染层必须容错，不能假定 members 一定在。
  const groups = Array.from({ length: 50 }, (_, i) => ({
    group_no: i + 1,
    size: 3,
    group_type: 'pairwise',
    dup_confidence: 'confirmed',
    dup_confidence_label: '已确证重复',
    dup_confidence_reason: 'md5 一致',
    md5_stats: { known: 3, unknown: 0, distinct: 1, sizes: [3] },
    md5_uniform: true,
    members: Array.from({ length: 3 }, (_, j) => ({
      doc_id: i * 10 + j, doc_name: `f${j}.docx`, topic_id: j % 2 ? 100 : 200,
      topic_name: `主题${j % 2 ? 100 : 200}`, md5_sub: 1,
    })),
  }));
  const slim = mod.slimPayload({
    groups,
    total_docs: 150,
    total_groups: 50,
    md5_only_groups: [{ md5: 'a'.repeat(32), size: 2, doc_ids: [1, 2], members: [
      { doc_id: 1, doc_name: 'x', topic_id: 1 }, { doc_id: 2, doc_name: 'y', topic_id: 1 },
    ] }],
    scope: { mode: 'all_topics', status: 'partial' },
    notes: [],
    warnings: [],
  });
  assert.ok(slim.groups[0].members === undefined, '前提：精简后确实没有 members');
  assert.doesNotThrow(() => mod.buildGroupListHtml(slim), 'HTML 渲染不能抛错');
  const html = mod.buildGroupListHtml(slim);
  assert.ok(html.length > 1000, '要真的渲染出内容，不能是空串');
  assert.ok(html.includes('已确证重复'), 'md5 结论要出现在报告里');
});

test('runSimilarScan：整组 md5 一致 → 升级为「已确证重复」', async () => {
  const big = 4096;
  const md5 = 'c34e74308edfd91a2bd04b38c18b4a8c';
  const records = [
    { doc_id: 1, topic_id: 9, path: 'c.docx', simhash: '0000000000000000', file_size: big },
    { doc_id: 2, topic_id: 9, path: 'c.docx', simhash: '0000000000000000', file_size: big },
  ];
  const fakeFetch = async (url) => {
    const u = String(url);
    if (u.includes('meta_field_query')) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { total: 2, records } }) };
    }
    if (u.includes('/doc/list/pagination')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            total: 2,
            list: [
              { id: 1, topic_id: 9, path: 'c.docx', file_size: big, ext: { file_md5: md5 } },
              { id: 2, topic_id: 9, path: 'c.docx', file_size: big, ext: { file_md5: md5 } },
            ],
          },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ success: true, data: { id: 9, name: '主题', topic_id: 9 } }) };
  };
  const r = await withFakeFetch(fakeFetch, () => mod.runSimilarScan(CONFIG, { topicIds: [9] }));
  assert.strictEqual(r.groups.length, 1);
  assert.strictEqual(r.groups[0].dup_confidence, 'confirmed', 'md5 一致要升级');
  assert.strictEqual(r.groups[0].dup_confidence_label, '已确证重复');
  assert.ok(r.groups[0].dup_confidence_reason.includes('md5'), '理由要说明是 md5 判定的');
  assert.strictEqual(r.dup_confidence_counts.confirmed, 1);
  assert.strictEqual(r.dup_confidence_counts.high, 0, '升级后不再计为 high');
});

test('runSimilarScan：md5 不一致 → 判为非重复，不进报告正文', async () => {
  const big = 4096;
  const records = [
    { doc_id: 1, topic_id: 9, path: 'c.docx', simhash: '0000000000000000', file_size: big },
    { doc_id: 2, topic_id: 9, path: 'c.docx', simhash: '0000000000000000', file_size: big },
  ];
  const fakeFetch = async (url) => {
    const u = String(url);
    if (u.includes('meta_field_query')) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { total: 2, records } }) };
    }
    if (u.includes('/doc/list/pagination')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            total: 2,
            list: [
              { id: 1, topic_id: 9, path: 'c.docx', ext: { file_md5: 'a'.repeat(32) } },
              { id: 2, topic_id: 9, path: 'c.docx', ext: { file_md5: 'b'.repeat(32) } },
            ],
          },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ success: true, data: {} }) };
  };
  const r = await withFakeFetch(fakeFetch, () => mod.runSimilarScan(CONFIG, { topicIds: [9] }));
  // md5 是精筛：粗筛找出来的候选，精筛说不是同一份就不再进报告。
  assert.strictEqual(r.groups.length, 0, 'md5 不同的组不能出现在报告正文');
  assert.strictEqual(r.total_groups, 0, '总数也要扣掉，不能报一个不存在于正文的组数');
  assert.strictEqual(r.excluded_by_md5.group_count, 1, '被排除的组数要如实记下');
  assert.strictEqual(r.excluded_by_md5.doc_count, 2);
});

test('runSimilarScan：md5 读取失败不影响主流程', async () => {
  const big = 4096;
  const records = [
    { doc_id: 1, topic_id: 9, path: 'c.docx', simhash: '0000000000000000', file_size: big },
    { doc_id: 2, topic_id: 9, path: 'c.docx', simhash: '0000000000000000', file_size: big },
  ];
  const fakeFetch = async (url) => {
    const u = String(url);
    if (u.includes('meta_field_query')) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { total: 2, records } }) };
    }
    if (u.includes('/doc/list/pagination')) throw new Error('network down');
    return { ok: true, status: 200, json: async () => ({ success: true, data: {} }) };
  };
  const r = await withFakeFetch(fakeFetch, () => mod.runSimilarScan(CONFIG, { topicIds: [9] }));
  assert.strictEqual(r.groups.length, 1, 'md5 挂了，指纹结论仍要照常给出');
  assert.ok(
    r.warnings.some((w) => w.includes('md5')),
    '要在报告里如实说明 md5 没拿到',
  );
});

test('业务区不出现 simhash / 指纹这类需要先懂原理的词', () => {
  // 用户不一定知道指纹是什么。报告用「内容摘要」「相似度」讲就够了。
  // 例外：折叠的术语说明块里，"文件的「指纹」"是给 md5 打的比方——
  // 那是**解释**术语的地方，不是把术语丢给用户，所以排除在外。
  const payload = samplePayload();
  const stripGlossary = (s) => s.replace(
    /<details class="dupgroup glossary">[\s\S]*?<\/details>/,
    '',
  ).replace(/<details><summary>名词解释[\s\S]*?<\/details>/, '');
  const blocks = [
    stripGlossary(mod.buildGroupListHtml(payload)),
    mod.scanStatusText({
      md5: { available: 1 },
      not_compared: { total: 3 },
      scope: { status: 'partial', coverage_rate: 0.5 },
    }),
  ];
  for (const block of blocks) {
    assert.ok(!/simhash/i.test(block), '不该出现 simhash');
    assert.ok(!block.includes('指纹'), '不该出现「指纹」');
    assert.ok(!block.includes('指纹回归度'), '不该出现「指纹回归度」');
  }
});

test('标题徽标：指定主题时写主题名，不写「指定范围」', () => {
  // 「指定范围」四个字提供不了"这是我说的那个知识库吗"这个信息。
  const one = {
    ...samplePayload(),
    scope: {
      mode: 'topic_list',
      scanned_topic_ids: [10904],
      topic_names: [{ topic_id: 10904, name: 'test1011' }],
    },
  };
  assert.strictEqual(mod.scopeBadgeText(one), '（test1011 主题下）');

  const many = {
    ...samplePayload(),
    scope: {
      mode: 'topic_list',
      scanned_topic_ids: [10904, 10024, 11234],
      topic_names: [
        { topic_id: 10904, name: 'test1011' },
        { topic_id: 10024, name: '合同库' },
        { topic_id: 11234, name: '制度库' },
      ],
    },
  };
  assert.strictEqual(mod.scopeBadgeText(many), '（test1011 等 3 个主题）');

  const all = { ...samplePayload(), scope: { mode: 'all_topics' } };
  assert.strictEqual(mod.scopeBadgeText(all), '（全库扫描）');
});

test('标题徽标：取名失败要退回显示 topic_id，不能编名字', () => {
  const payload = {
    ...samplePayload(),
    scope: {
      mode: 'topic_list',
      scanned_topic_ids: [10904],
      topic_names: [{ topic_id: 10904, name: null }],
    },
  };
  assert.strictEqual(mod.scopeBadgeText(payload), '（主题 10904）');

  // 连 topic_names 都没有时，用 ID 兜底
  const noNames = {
    ...samplePayload(),
    scope: { mode: 'topic_list', scanned_topic_ids: [10904, 10024] },
  };
  assert.strictEqual(mod.scopeBadgeText(noNames), '（主题 10904 等 2 个主题）');
});

test('标题徽标：HTML 和 Markdown 都要带上', () => {
  const payload = {
    ...samplePayload(),
    scope: {
      mode: 'topic_list',
      scanned_topic_ids: [10904],
      topic_names: [{ topic_id: 10904, name: 'test1011' }],
    },
  };
  assert.ok(mod.buildGroupListHtml(payload).includes('test1011 主题下'), 'HTML 标题要带');
});

test('表头：主题列要标成「主题名称/topic_id」，让数字有解释', () => {
  // 单元格里是「test1011（10904）」，表头只写「主题」的话，
  // 用户看不出括号里的数字是什么。
  const html = mod.buildGroupListHtml(fullSectionPayload());
  assert.ok(html.includes('主题名称/topic_id'), 'HTML 表头要说明');
  assert.ok(!/<th>主题<\/th>/.test(html), '不该再有裸的「主题」表头');
});

test('扫描情况放在抬头右栏，不能挪到目录之后', () => {
  // 汇总表是窄的，右半边一直空着；警告原来被挤在目录下面，
  // 想看「这次扫描有没有异常」得往下滚一整屏。
  const payload = {
    ...fullSectionPayload(),
    warnings: ['有 675 个组含图片/扫描件（.jpg/.png/.pdf 等），请核对正文内容。'],
  };
  const html = mod.buildGroupListHtml(payload);
  assert.ok(html.includes('class="headcols"'), '抬头要分两栏');
  assert.ok(html.includes('class="headside"'), '右栏要存在');

  // 警告必须在 headside 里
  const side = html.slice(html.indexOf('class="headside"'));
  const sideEnd = side.indexOf('</div>', side.indexOf('class="warn"'));
  assert.ok(side.includes('本次扫描有以下情况'), '警告文字要在右栏里');

  // 且必须排在「运行明细」之前（也就是抬头的框里，而不是目录后面）
  const warnAt = html.indexOf('本次扫描有以下情况');
  const detailAt = html.indexOf('运行明细');
  const tocAt = html.indexOf('class="toc"');
  assert.ok(warnAt < detailAt, `警告应在运行明细之前，实际 ${warnAt} vs ${detailAt}`);
  assert.ok(warnAt < tocAt, '警告应在目录之前（抬头位置）');

  // 没有告警时不该留一个空的右栏
  const noWarn = mod.buildGroupListHtml({ ...fullSectionPayload(), warnings: [] });
  assert.ok(!noWarn.includes('class="headside"'), '没告警就别输出空右栏');
});

test('检测结论只在四个区全空时出现', () => {
  // 判据是"四个区全空"，不是"没有确认重复组"。
  // 主题 10904 那种 0 组确认重复、2 组内容相近的报告，
  // 以前会挂一个「检测结论」，可下面就有内容，标题起不到结论的作用。
  const empty = {
    ...samplePayload(),
    groups: [],
    total_groups: 0,
    total_docs: 0,
    document_group_count: 0,
    image_group_count: 0,
    excluded_by_md5: { group_count: 0, doc_count: 0, groups: [] },
    md5_only_groups: [],
    md5: { available: 20, only_groups: 0, only_docs: 0 },
    not_compared: { total: 0, by_reason: {} },
  };
  assert.ok(mod.buildGroupListHtml(empty).includes('检测结论'), '全空时要给结论');

  const hasNear = {
    ...empty,
    excluded_by_md5: { group_count: 2, doc_count: 13, groups: [] },
  };
  assert.ok(!mod.buildGroupListHtml(hasNear).includes('检测结论'), '有内容相近组时不出结论');

  const hasOnly = { ...empty, md5: { available: 20, only_groups: 1, only_docs: 2 } };
  assert.ok(!mod.buildGroupListHtml(hasOnly).includes('检测结论'), '有精确重复组时不出结论');

  const hasNotCompared = { ...empty, not_compared: { total: 5, by_reason: { missing: 5 } } };
  assert.ok(!mod.buildGroupListHtml(hasNotCompared).includes('检测结论'), '有未解析文档时不出结论');
});

test('检测结论本身也放进统一的分区框里', () => {
  // 全部分区都用同一个 secfold：标题、说明与正文留在外层详细信息里。
  const empty = {
    ...samplePayload(),
    groups: [],
    total_groups: 0,
    total_docs: 0,
    document_group_count: 0,
    image_group_count: 0,
    excluded_by_md5: { group_count: 0, doc_count: 0, groups: [] },
    md5_only_groups: [],
    md5: { available: 20, only_groups: 0, only_docs: 0 },
    not_compared: { total: 0, by_reason: {} },
    // 结论区的说明来自 notes；samplePayload 里没有这个字段，这里显式给一条。
    notes: ['分组依据：比较任意两篇文档的内容摘要。'],
  };
  const html = mod.buildGroupListHtml(empty);
  // 直接按区块定位：页面前面的名词解释/目录里也可能出现"结论"字样，
  // 用 indexOf('检测结论') 当锚点会撞到别处。
  const blockStart = html.lastIndexOf('<details class="secfold" id="sec-verdict"');
  assert.ok(blockStart >= 0, '结论区要有整区可折叠的外层');
  const blockEnd = html.indexOf('</div></details></section>', blockStart);
  assert.ok(blockEnd > blockStart, '结论说明被外层收起区包住');
  const block = html.slice(blockStart, blockEnd);
  assert.ok(block.includes('检测结论'), `标题在框内\n${block.slice(0, 300)}`);
  assert.ok(block.includes('class="secnote"'), '说明要在同一个框里');
  assert.ok(block.includes('分组依据'), '说明内容也要在框内');
});

test('名词解释块：md5 / 相似度 / 海明距离 都要解释，且默认折叠', () => {
  const payload = samplePayload();
  for (const html of [mod.buildGroupListHtml(payload)]) {
    assert.ok(html.includes('名词解释'), '要有名词解释入口');
    // 「这些词是什么意思？（点击展开）」太口语，且 ▸ 已表示可展开，别写废话
    assert.ok(!html.includes('这些词是什么意思'), '不该再用口语化标题');
    assert.ok(!html.includes('（点击展开）'), '不该写「点击展开」，三角标已经说明了');
    assert.ok(html.includes('肯定是同一份') || html.includes('同一份文件的副本'), 'md5 要说清含义');
    assert.ok(html.includes('不是「正文有 95% 相同」') || html.includes('不是正文逐字对比的比例'),
      '相似度必须提醒别误读');
    assert.ok(html.includes('海明距离'), '海明距离要解释');
    assert.ok(html.includes('未完成解析') || html.includes('解析失败'), '解析失败要解释');
  }
  const html = mod.buildGroupListHtml(payload);
  assert.ok(/<details class="dupgroup glossary">/.test(html) && !/glossary" open/.test(html),
    '名词解释默认折叠，不打扰不需要的人');
});

test('所有分组一律默认折叠，不能有的区展开、有的区收起', () => {
  // 回归：实测全库报告里「文档重复」区折叠、「精确重复」区 1600 组全展开，
  // 打开报告要一次渲染 1600 张表，首屏明显卡，交互也不一致。
  const payload = samplePayload();
  payload.md5_only_groups = [
    { md5: 'd'.repeat(32), size: 2, doc_ids: [7, 8], members: [
      { doc_id: 7, doc_name: 'x.md', topic_id: 3 },
      { doc_id: 8, doc_name: 'x.md', topic_id: 3 },
    ] },
  ];
  const html = mod.buildGroupListHtml(payload);
  assert.ok(
    !/<details class="dupgroup" open>/.test(html),
    '任何分组都不该默认展开',
  );
  assert.ok(
    html.includes('id="md5-1"'),
    '精确重复区也要给锚点，外部链接能直达那一组',
  );
  // 文档区的组本来就是折叠的，两处规则必须一致。
  assert.ok(html.includes('id="dup-1"'), '文档区锚点仍在');
});

test('两个区块的重复标签必须一致：都叫「已确证重复」', () => {  // 回归：曾经「文档重复」区写「已确证重复」、「精确重复」区写「md5 相同」，
  // 同一个事实两个名字，用户看不出它们是不是一回事。
  const payload = {
    md5_only_groups: [{
      md5: 'd'.repeat(32),
      size: 2,
      doc_ids: [7, 8],
      members: [
        { doc_id: 7, doc_name: 'x.md', topic_id: 3, topic_name: '主题甲' },
        { doc_id: 8, doc_name: 'x.md', topic_id: 3, topic_name: '主题甲' },
      ],
    }],
  };

  const html = mod.md5OnlyHtml(payload).join('\n');
  assert.ok(html.includes('已确证重复'), 'HTML 版要一致');
  assert.ok(!html.includes('>md5 相同<'), 'HTML 版也不能再用「md5 相同」');
});

test('空文件组在两个区块里都不标成重复', () => {
  const payload = {
    md5_only_groups: [{
      md5: 'd41d8cd98f00b204e9800998ecf8427e',
      size: 2,
      doc_ids: [7, 8],
      members: [
        { doc_id: 7, doc_name: 'a.md', topic_id: 3 },
        { doc_id: 8, doc_name: 'b.md', topic_id: 3 },
      ],
    }],
  };
  const html = mod.md5OnlyHtml(payload).join('\n');
  assert.ok(html.includes('gtype-empty'), '空文件用空文件样式');
  assert.ok(!html.includes('gtype-confirmed'), '空文件不能用确证重复的样式');
});

// ===== 精筛收口：simhash 只找候选，md5 下结论 =====
//
// 用户要的是最终结果，不是"粗筛找到一堆、你自己看"。所以 md5 必须能
// 把组判成"是重复"或"不是重复"，只在真判断不了时才留给人。
// 「需核验」以前混着"md5 说不一致"的组（全库 687 组），那本该是程序的结论。

/** 造一个 attachMd5ToGroup 处理过的组。 */
function makeGroup({ members, confidence = 'high', reason = '文件名与大小均一致' }) {
  const group = {
    members: members.map((m) => ({ doc_id: m.doc_id, doc_name: m.doc_name, md5: m.md5 ?? null })),
    dup_confidence: confidence,
    dup_confidence_reason: reason,
    size: members.length,
  };
  const md5ByDocId = new Map(members.filter((m) => m.md5).map((m) => [m.doc_id, m.md5]));
  mod.attachMd5ToGroup(group, md5ByDocId);
  return group;
}

test('concludeByMd5：整组 md5 一致 → 已确证重复', () => {
  const g = makeGroup({
    members: [
      { doc_id: 1, doc_name: 'a.docx', md5: 'c'.repeat(32) },
      { doc_id: 2, doc_name: 'a.docx', md5: 'c'.repeat(32) },
    ],
  });
  const c = mod.concludeByMd5(g);
  assert.strictEqual(c.level, 'confirmed');
  assert.strictEqual(c.label, '已确证重复');
  assert.ok(c.reason.includes('字节级完全相同'));
});

test('concludeByMd5：md5 有 2 种以上 → 判非重复，不再算「需核验」', () => {
  // 这是这次收口的核心：simhash 说像、md5 说不像，结论就是"不是重复"，
  // 不该把判断责任推回给人。
  const g = makeGroup({
    members: [
      { doc_id: 1, doc_name: 'a.docx', md5: 'a'.repeat(32) },
      { doc_id: 2, doc_name: 'b.docx', md5: 'b'.repeat(32) },
      { doc_id: 3, doc_name: 'c.docx', md5: 'b'.repeat(32) },
    ],
  });
  const c = mod.concludeByMd5(g);
  assert.strictEqual(c.level, 'unrelated');
  assert.strictEqual(c.label, '内容相近但非重复');
  assert.ok(c.reason.includes('不是同一份文件'));
});

test('concludeByMd5：只有 1 篇缺 md5 → 仍可判非重复', () => {
  // 缺 md5 的那篇不会凭空拥有别人的 md5，所以"有两种"仍是硬结论。
  const g = makeGroup({
    members: [
      { doc_id: 1, doc_name: 'a.docx', md5: 'a'.repeat(32) },
      { doc_id: 2, doc_name: 'b.docx', md5: 'b'.repeat(32) },
      { doc_id: 3, doc_name: 'c.docx', md5: 'b'.repeat(32) },
      { doc_id: 4, doc_name: 'd.docx', md5: 'b'.repeat(32) },
      { doc_id: 5, doc_name: 'e.docx', md5: 'b'.repeat(32) },
      { doc_id: 6, doc_name: 'f.docx', md5: null },
    ],
  });
  assert.strictEqual(mod.concludeByMd5(g).level, 'unrelated');
});

test('concludeByMd5：缺 md5 太多 → 退回「需核验」，不能让缺失变成证据', () => {
  const g = makeGroup({
    members: [
      { doc_id: 1, doc_name: 'a.docx', md5: 'a'.repeat(32) },
      { doc_id: 2, doc_name: 'b.docx', md5: 'b'.repeat(32) },
      { doc_id: 3, doc_name: 'c.docx', md5: null },
      { doc_id: 4, doc_name: 'd.docx', md5: null },
    ],
  });
  const c = mod.concludeByMd5(g);
  assert.strictEqual(c.level, 'verify');
  assert.strictEqual(c.label, '需核验');
  assert.ok(c.reason.includes('读不到 md5'));
});

test('concludeByMd5：一篇 md5 都没有 → 退回元数据判断，并说明没做字节级确证', () => {
  const g = makeGroup({
    members: [
      { doc_id: 1, doc_name: 'a.docx', md5: null },
      { doc_id: 2, doc_name: 'b.docx', md5: null },
    ],
    confidence: 'verify',
    reason: '文件名有 2 种',
  });
  const c = mod.concludeByMd5(g);
  assert.strictEqual(c.level, 'verify', '没有 md5 且文件名大小不一致时，确实判断不了');
  assert.ok(c.reason.includes('没有读到 md5'), '要说明为什么没确证');
});

test('concludeByMd5：一篇 md5 都没有但元数据高度一致 → 保留高置信', () => {
  const g = makeGroup({
    members: [
      { doc_id: 1, doc_name: 'a.docx', md5: null },
      { doc_id: 2, doc_name: 'a.docx', md5: null },
    ],
  });
  const c = mod.concludeByMd5(g);
  assert.strictEqual(c.level, 'high', '读不到 md5 不等于判断不了，元数据证据照样成立');
  assert.ok(c.reason.includes('没有读到 md5'), '仍要如实说明没做字节级确证');
});

test('concludeByMd5：空文件归「文件为空」，不是需核验也不是重复', () => {
  const g = makeGroup({
    members: [
      { doc_id: 1, doc_name: 'a.md', md5: 'd41d8cd98f00b204e9800998ecf8427e' },
      { doc_id: 2, doc_name: 'b.md', md5: 'd41d8cd98f00b204e9800998ecf8427e' },
    ],
  });
  const c = mod.concludeByMd5(g);
  assert.strictEqual(c.level, 'verify');
  assert.strictEqual(c.label, '文件为空');
  assert.strictEqual(c.note, '疑为导入失败，不应按重复处理');
});

test('excludedByMd5Html：同样两种成因都要说，且默认折叠', () => {
  const payload = {
    excluded_by_md5: {
      group_count: 1,
      doc_count: 2,
      groups: [{
        group_no: 1,
        size: 2,
        hamming_range: { min: 1, max: 1 },
        md5_stats: { known: 2, unknown: 0, distinct: 2, sizes: [1, 1] },
        members: [
          { doc_id: 1, doc_name: 'a.docx', topic_id: 3, file_size: 100, md5: 'a'.repeat(32), md5_sub: 1 },
          { doc_id: 2, doc_name: 'b.docx', topic_id: 3, file_size: 100, md5: 'b'.repeat(32), md5_sub: 2 },
        ],
      }],
    },
  };
  const html = mod.excludedByMd5Html(payload).join('\n');
  assert.ok(html.includes('内容相近但字节不同'));
  assert.ok(html.includes('内容真的改过'));
  assert.ok(html.includes('保存方式不同'));
  assert.ok(html.includes('id="near-1"'), '要能锚点直达');
  assert.ok(!/<details class="dupgroup" open>/.test(html), '和其他区一样默认折叠');
  assert.ok(!html.includes('gtype-confirmed'), '不能借用已确证的绿色标签');
});

test('scanSummaryRows：内容相近单列一行，且不计入重复组数', () => {
  const payload = {
    total_groups: 10,
    total_docs: 30,
    excluded_by_md5: { group_count: 674, doc_count: 2109 },
  };
  const rows = mod.scanSummaryRows(payload);
  const map = new Map(rows.map(([k, v]) => [k, v]));
  assert.strictEqual(map.get('重复文档'), '10 组 · 30 篇');
  assert.strictEqual(map.get('内容相近'), '674 组 · 2109 篇');
  assert.strictEqual(rows.length, 2, '只该有两行，其余都不进抬头');
});

// ===== 目录：文档多时不用一路往下滑 =====

/** 造一份五区齐全的 payload。 */
function fullSectionPayload() {
  return {
    ...samplePayload(),
    total_groups: 1178,
    total_docs: 3874,
    document_group_count: 630,
    image_group_count: 548,
    groups: [
      {
        group_no: 1, size: 2, group_type: 'pairwise', image_count: 0,
        pair_count: 1, possible_pair_count: 1, pair_coverage: 1,
        hamming_range: { min: 0, max: 0 }, dup_confidence: 'confirmed',
        dup_confidence_label: '已确证重复', dup_confidence_reason: 'md5 一致',
        md5_stats: { known: 2, unknown: 0, distinct: 1, sizes: [2] },
        members: [
          { doc_id: 1, doc_name: 'a.docx', topic_id: 3, topic_name: '甲' },
          { doc_id: 2, doc_name: 'a.docx', topic_id: 3, topic_name: '甲' },
        ],
      },
      {
        group_no: 2, size: 2, group_type: 'pairwise', image_count: 2,
        pair_count: 1, possible_pair_count: 1, pair_coverage: 1,
        hamming_range: { min: 1, max: 1 }, dup_confidence: 'confirmed',
        dup_confidence_label: '已确证重复', dup_confidence_reason: 'md5 一致',
        md5_stats: { known: 2, unknown: 0, distinct: 1, sizes: [2] },
        members: [
          { doc_id: 3, doc_name: 'scan.pdf', topic_id: 3, topic_name: '甲' },
          { doc_id: 4, doc_name: 'scan.pdf', topic_id: 3, topic_name: '甲' },
        ],
      },
    ],
    excluded_by_md5: {
      group_count: 811, doc_count: 7291,
      groups: [{
        group_no: 1, size: 2, hamming_range: { min: 1, max: 1 },
        md5_stats: { known: 2, unknown: 0, distinct: 2, sizes: [1, 1] },
        members: [
          { doc_id: 5, doc_name: 'v1.docx', topic_id: 3, file_size: 100, md5: 'a'.repeat(32), md5_sub: 1 },
          { doc_id: 6, doc_name: 'v2.docx', topic_id: 3, file_size: 100, md5: 'b'.repeat(32), md5_sub: 2 },
        ],
      }],
    },
    md5_only_groups: [{
      md5: 'd'.repeat(32), size: 2, doc_ids: [7, 8],
      members: [
        { doc_id: 7, doc_name: 'x.md', topic_id: 3 },
        { doc_id: 8, doc_name: 'x.md', topic_id: 3 },
      ],
    }],
    md5: { available: 56054, only_groups: 1609, only_docs: 9144 },
    not_compared: { total: 18734, by_reason: { missing: 18734 } },
  };
}

test('目录：五个区都给跳转入口，且每项带数量', () => {
  const html = mod.buildGroupListHtml(fullSectionPayload());
  assert.ok(html.includes('class="toc"'), '要有目录块');
  assert.ok(html.includes(`id="${mod.SIMILAR_TOC_ID}"`), '目录本身要有锚点，供返回');
  for (const [key, name] of [
    ['doc', '文档重复'],
    ['image', '图片/扫描件'],
    ['near', '内容相近但字节不同'],
    ['md5', '精确重复'],
    ['notCompared', '未完成解析的文档'],
  ]) {
    const id = mod.SIMILAR_SECTION[key];
    assert.ok(html.includes(`href="#${id}"`), `目录要链到 ${name}`);
    assert.ok(html.includes(`id="${id}"`), `${name} 的标题要有对应锚点`);
  }
});

test('目录：点了要能跳，所以 href 和 id 必须一一对应', () => {
  // 最难受的 bug：目录项点了没反应。这里逐个校验锚点真的存在。
  const html = mod.buildGroupListHtml(fullSectionPayload());
  const hrefs = [...html.matchAll(/<a href="#(sec-[a-z0-9]+)"/g)].map((m) => m[1]);
  assert.ok(hrefs.length >= 5, `应至少 5 个区链接，实际 ${hrefs.length}`);
  for (const id of new Set(hrefs)) {
    assert.ok(html.includes(`id="${id}"`), `链接 #${id} 找不到对应元素`);
  }
});

test('目录：返回目录的按钮放在每个区标题里，不是区末尾', () => {
  // 一个区可能上千组，放在末尾等于要滚完才看得到，失去意义。
  const html = mod.buildGroupListHtml(fullSectionPayload());
  const allHead = [...html.matchAll(/<h2\b[^>]*class="secsep[^"]*"[^>]*>([\s\S]*?)<\/h2>/g)];
  assert.ok(allHead.length >= 5, `应有 5 个区标题，实际 ${allHead.length}`);
  for (const [, inner] of allHead) {
    assert.ok(
      inner.includes('backtoc') && inner.includes(`href="#${mod.SIMILAR_TOC_ID}"`),
      '每个区标题里要有返回目录链接',
    );
  }
});

test('目录：没有内容的区不出现在目录里（避免点了没反应）', () => {  const payload = {
    ...samplePayload(),
    document_group_count: 1,
    image_group_count: 0,
    excluded_by_md5: { group_count: 0, doc_count: 0, groups: [] },
    md5_only_groups: [],
    md5: { available: 100, only_groups: 0, only_docs: 0 },
    not_compared: { total: 0, by_reason: {} },
  };
  const html = mod.buildGroupListHtml(payload);
  assert.ok(html.includes(`href="#${mod.SIMILAR_SECTION.doc}"`), '有内容的区要列');
  assert.ok(!html.includes(`href="#${mod.SIMILAR_SECTION.near}"`), '空的区不该出现');
  assert.ok(!html.includes(`href="#${mod.SIMILAR_SECTION.md5}"`), '空的区不该出现');
  assert.ok(!html.includes(`href="#${mod.SIMILAR_SECTION.notCompared}"`), '空的区不该出现');
});

test('零组确认重复时，「内容相近」这一节照样要渲染出来', () => {
  // 实测踩到的坑：某主题 20 篇文档、0 组确认重复、2 组内容相近。
  // 报告抬头写着「内容相近 2 组 · 13 篇」，目录里也有这一项，
  // 但正文一个字都没有——因为渲染逻辑把它放在"有确认重复组"的分支里，
  // groups 为空时整节被跳过。用户看到的就是"点了没反应、什么都看不到"。
  const payload = {
    ...samplePayload(),
    groups: [],
    total_groups: 0,
    total_docs: 0,
    document_group_count: 0,
    image_group_count: 0,
    excluded_by_md5: {
      group_count: 2,
      doc_count: 13,
      groups: [{
        group_no: 1, size: 2, hamming_range: { min: 1, max: 2 },
        md5_stats: { known: 2, unknown: 0, distinct: 2, sizes: [1, 1] },
        members: [
          { doc_id: 11, doc_name: '甲.docx', topic_id: 10904, file_size: 2048, md5: 'a'.repeat(32), md5_sub: 1 },
          { doc_id: 12, doc_name: '乙.docx', topic_id: 10904, file_size: 2100, md5: 'b'.repeat(32), md5_sub: 2 },
        ],
      }],
    },
    md5: { available: 20, only_groups: 0, only_docs: 0 },
    not_compared: { total: 0, by_reason: {} },
  };
  const html = mod.buildGroupListHtml(payload);
  // 目录里有链接，正文就必须有对应锚点，否则点了没反应。
  assert.ok(html.includes(`href="#${mod.SIMILAR_SECTION.near}"`), '目录要列这一区');
  assert.ok(html.includes(`id="${mod.SIMILAR_SECTION.near}"`), '正文必须有这一节的标题');
  assert.ok(html.includes('甲.docx') && html.includes('乙.docx'), '成员要列出来，不能只有标题');
  // 零组确认重复、但内容相近区有货 → **不**出「检测结论」：
  // 下面紧接着就有内容，挂个"结论"标题反而让人以为那是总结。
  assert.ok(!html.includes('检测结论'), '有内容相近组时不该出检测结论');

});

test('精确重复区在零组确认重复时也要渲染', () => {
  const payload = {
    ...samplePayload(),
    groups: [],
    total_groups: 0,
    total_docs: 0,
    document_group_count: 0,
    image_group_count: 0,
    excluded_by_md5: { group_count: 0, doc_count: 0, groups: [] },
    md5_only_groups: [{
      md5: 'e'.repeat(32), size: 2, doc_ids: [21, 22],
      members: [
        { doc_id: 21, doc_name: 'p.pdf', topic_id: 5 },
        { doc_id: 22, doc_name: 'p.pdf', topic_id: 5 },
      ],
    }],
    md5: { available: 20, only_groups: 1, only_docs: 2 },
    not_compared: { total: 0, by_reason: {} },
  };
  const html = mod.buildGroupListHtml(payload);
  assert.ok(html.includes(`id="${mod.SIMILAR_SECTION.md5}"`), '精确重复那一节要有标题');
  assert.ok(html.includes('p.pdf'), '成员要列出来');
});

test('分区说明要和标题包在同一个框里，不能是框外另起一段', () => {
  // 以前标题条是一块、说明是下面另一段，视觉上像两坨不相干的东西。
  // 全部分区同一结构：整区是 details，summary 只放标题；说明放在其后的 secbody，随整区收起。
  const html = mod.buildGroupListHtml(fullSectionPayload());
  const chunks = html.split('<section class="secwrap">').slice(1);
  assert.ok(chunks.length >= 5, `应覆盖五个区，实际 ${chunks.length}`);
  const findBlock = (needle) => chunks.find((c) => c.includes(needle));
  assert.ok(/<details[^>]*class="secfold"[^>]*data-sec="doc"/.test(html), '文档重复是可折叠区');

  const imageBlock = html.slice(html.indexOf('data-sec="image"'));
  assert.ok(imageBlock.length > 0, '图片区要有可折叠区');
  const noteInBody = (block, noteNeedle, firstContentNeedle) => {
    assert.ok(block.includes(noteNeedle), '说明仍在原区内');
    const summaryStart = block.indexOf('<summary class="sechead">');
    const summaryEnd = block.indexOf('</summary>', summaryStart);
    const bodyStart = block.indexOf('<div class="secbody">', summaryEnd);
    assert.ok(summaryStart >= 0 && summaryEnd > summaryStart && bodyStart > summaryEnd);
    const summary = block.slice(summaryStart, summaryEnd);
    const body = block.slice(bodyStart + '<div class="secbody">'.length).replace(/^\r?\n/, '').trimStart();
    assert.ok(!summary.includes('secnote') && !summary.includes(noteNeedle), `收起的可点击标题里不能有说明文字 (${noteNeedle})`);
    assert.ok(body.trimStart().startsWith('<div class="secnote">'), '说明应为展开内容里的第一项');
    const noteStart = body.indexOf('<div class="secnote">');
    const noteEnd = body.indexOf('</div>', noteStart + '<div class="secnote">'.length);
    assert.ok(body.indexOf(noteNeedle) < noteEnd, '说明文本留在说明框内');
    assert.ok(body.indexOf(firstContentNeedle) > noteStart && body.indexOf(firstContentNeedle) > noteEnd,
      `说明先于组内容、统计表等 (${noteStart}/${noteEnd}/${body.indexOf(firstContentNeedle)})`);
    return { summary, body };
  };
  assert.ok(/<details[^>]*class="secfold"[^>]*id="sec-image"/.test(html), '图片区要用整区折叠');
  const blockOf = (id) => html.split('<section class="secwrap">').slice(1)
    .map((s) => s.slice(s.indexOf('<details'), s.indexOf('</div></details></section>')))
    .find((s) => s.startsWith(`<details class="secfold" id="${id}"`));
  const imageFold = blockOf('sec-image');
  assert.ok(imageFold, '图片折叠区应能定位');
  noteInBody(imageFold, 'OCR 取文本', 'class="dupgroup"');

  const nearBlock = blockOf('sec-near');
  assert.ok(nearBlock && nearBlock.startsWith('<details class="secfold"'), '内容相近区要有可折叠外层');
  assert.ok(nearBlock.includes('causelist'), '两种成因的列表仍保留');
  noteInBody(nearBlock, '这些组不算重复', 'id="near-1"');

  const md5Block = blockOf('sec-md5');
  assert.ok(md5Block && md5Block.startsWith('<details class="secfold"'), '精确重复区要有可折叠外层');
  noteInBody(md5Block, '没有完成解析', 'id="md5-1"');

  const pendingBlock = blockOf('sec-notcompared');
  assert.ok(pendingBlock && pendingBlock.startsWith('<details class="secfold"'), '未完成解析区要有可折叠外层');
  noteInBody(pendingBlock, '这些文档<b>没有完成解析', 'class="stattable"');
  assert.ok(!pendingBlock.slice(0, pendingBlock.indexOf('</summary>')).includes('class="secnote"'), '未完成解析说明不能留在折叠标题内');
  assert.ok(pendingBlock.includes('未生成内容摘要'), '未完成解析区的统计表仍在外层折叠区内');

  // 框外的独立 note 不能重复出现同样的说明（否则就是两处都渲染了）
  assert.strictEqual(
    (html.match(/这一区的文档靠 OCR 取文本/g) || []).length,
    1,
    '说明只该出现一次，不能既在框内又在框外',
  );
});

test('整区折叠：文档/图片区各自包住整组列表，标题与每组仍可独立折叠', () => {
  const payload = fullSectionPayload();
  payload.document_group_count = 1;
  payload.image_group_count = 2;
  const imageGroup = payload.groups.splice(1, 1)[0];
  delete imageGroup.group_no;
  delete imageGroup.section;
  payload.groups.push(imageGroup);
  imageGroup.group_no = 3;
  imageGroup.size = 3;
  payload.groups.push({ ...imageGroup, group_no: 0,
    members: [{ doc_id: 100, doc_name: 'scan2.pdf', topic_id: 3, topic_name: '甲' }, { doc_id: 101, doc_name: 'scan3.pdf', topic_id: 3, topic_name: '甲' }],
  });
  const html = mod.buildGroupListHtml(payload);
  const style = html.match(/<style[^>]*>[\s\S]*?<\/style>/)[0];
  assert.ok(style.includes('details.secfold>summary.sechead') && style.includes('summary.sechead::-webkit-details-marker'),
    '折叠标题要用整行 summary，并隐藏浏览器自带的折叠标记');
  assert.ok(style.includes('details.secfold[open]>summary.sechead') && html.includes('<div class="secbody">'),
    '展开和收起靠外层 details 的 open 状态，区标题单独放在可点击的 summary 里');
  for (const kind of ['doc', 'image']) {
    const start = html.indexOf(`<details class="secfold" id="sec-${kind}"`);
    assert.ok(start > 0, `缺少整区折叠框 sec-${kind}`);
    assert.ok(!/^<details[^>]*\bopen\b/.test(html.slice(start)), '整区应默认收起');
    const mark = '<div class="secbody">';
    const bodyStart = html.indexOf(mark, start) + mark.length;
    const end = html.indexOf('</div></details></section>', bodyStart);
    assert.ok(bodyStart > start && end > bodyStart, '外层应包住该区全部组，直到下一 section 才闭合');
    const body = html.slice(bodyStart, end);
    const groups = [...body.matchAll(/<details class="dupgroup" id="([^"]+)">/g)];
    assert.ok(groups.length > 0, '标题下应实际有组，而不是空 container');
    assert.ok(!/<details[^>]*\bopen\b/.test(body), '内区每组仍默认收起');
    assert.ok(body.includes('</details>'), '每组应可单独展开');
    assert.strictEqual((body.match(/<details class="dupgroup"/g) || []).length, (body.match(/<\/details>/g) || []).length,
      '区内容区中每组仅闭合自身，不提前闭合外层');
    assert.ok(body.replace(/<details class="dupgroup"[^>]*>[\s\S]*?<\/table>[\s\S]*?<\/details>/g, '')
      .replace(/<div class="secnote">[\s\S]*?<\/div>/g, '').replace(/\s/g, '') === '',
      '区里除说明与第 1 组、第 2 组等组块外不应出现渲染漏掉的其它内容');
  }
  assert.ok(html.indexOf('<details class="secfold" id="sec-doc"') < html.indexOf('<details class="secfold" id="sec-image"'), '文档和图片分区顺序');
  assert.strictEqual((html.match(/id="sec-image"/g) || []).length, 2, '目录与标题锚点指向同区');
});

const scoringReportFixture = () => {
  const records = [];
  const md5s = new Map();
  // 用真实扫描的同组文档名和小文件大小构造同质嫌疑；其他情况由 md5 确证。
  const specs = [
    { id: 1, topic: 7, size: 2, homogeneous: false, images: 0, md5: 'confirmed' },
    { id: 10, topic: 9, size: 5, homogeneous: true, images: 0, md5: 'confirmed' },
    { id: 20, topic: 8, size: 3, homogeneous: true, images: 0, md5: 'confirmed' },
    { id: 30, topic: 7, size: 2, homogeneous: false, images: 0, md5: null },
    { id: 40, topic: 8, size: 4, homogeneous: false, images: 4, md5: 'confirmed' },
    { id: 50, topic: 9, size: 2, homogeneous: false, images: 2, md5: 'confirmed' },
    { id: 60, topic: 7, size: 3, homogeneous: false, images: 3, md5: 'confirmed' },
    { id: 70, topic: 8, size: 2, homogeneous: true, images: 2, md5: 'confirmed' },
  ];
  for (const spec of specs) {
    // 两两相似阈值是 3；同组命中全部满足阈值，md5 在组内相同、跨组不同。
    const exact = new Map([[1, '75552'], [10, 'b555e'], [20, '155540'], [30, '265573'], [40, '38556d'], [50, '4c5519'], [60, '9255c7'], [70, '1215474']]).get(spec.id).padStart(16, '0');
    for (let i = 1; i <= spec.size; i += 1) {
      const id = spec.id + i;
      const name = spec.homogeneous ? `短文${'甲乙丙丁戊'[i - 1]}.txt` : (spec.images >= i ? `${spec.id}.png` : `文档${spec.id}.docx`);
      records.push({
        doc_id: id, topic_id: spec.topic, doc_name: name, path: name,
        simhash: exact, file_size: spec.homogeneous ? (i % 2 ? 65 : 70) : 4096, modified: null,
        doc_md5: spec.md5 === 'confirmed' ? `${spec.id.toString(16).padStart(8, '0')}`.repeat(4) : null,
      });
      if (spec.md5 === 'drop') md5s.set(id, `${id.toString(16).padStart(8, '0')}`.repeat(4));
    }
  }
  const resolve = (url) => {
    const u = String(url);
    if (u.includes('meta_field_query')) return { total: records.length, records: records.map((r) => ({ ...r, doc_md5: undefined })) };
    if (u.includes('/doc/list/pagination')) return { total: records.length, list: records.map((r) => ({
      id: r.doc_id, topic_id: r.topic_id, path: r.path, ext: { file_md5: r.doc_md5 || md5s.get(r.doc_id) },
    })) };
    if (u.includes('/doc/read?')) return { chunks: [{ chunk_id: 0, content: '正文', html_content: '<p>正文</p>', children: [] }] };
    return { id: 7, name: '测试主题' };
  };
  return {
    resolve,
    fakeFetch: async (url) => ({ ok: true, status: 200, json: async () => ({ success: true, data: resolve(url) }) }),
  };
};

test('报告排序与编号：文档/图片各区独立排序，同置信度不跨区混排，md5 升级不改变组内文档顺序', async () => {
  const fixture = scoringReportFixture();
  // 用扫描接口返回的不同主题数据顺序，验证独立排序和编号产生的结果。
  const rawGroups = mod.groupBySimhash(fixture.resolve('meta_field_query').records, 3);
  assert.deepStrictEqual(rawGroups.map((g) => [g.members[0].doc_id, g.size, g.dup_confidence]), [
    [41, 4, 'high'], [61, 3, 'high'], [2, 2, 'high'], [31, 2, 'high'], [51, 2, 'high'],
    [11, 5, 'homogeneous'], [21, 3, 'homogeneous'], [71, 2, 'homogeneous'],
  ]);
  const result = await withFakeFetch(fixture.fakeFetch, () => mod.runSimilarScan(CONFIG, { topicIds: [7] }));
  const groups = result.groups;
  assert.deepStrictEqual(groups.map((g) => [g.members[0].doc_id, g.dup_confidence]), [
    [2, 'confirmed'], [31, 'high'], [11, 'homogeneous'], [21, 'homogeneous'], [71, 'homogeneous'],
    [41, 'confirmed'], [61, 'confirmed'], [51, 'confirmed'],
  ]);
  assert.strictEqual(result.excluded_by_md5.group_count, 0);
  assert.deepStrictEqual(groups.filter((g) => g.section === 'doc').map((g) => g.group_no), [1, 2, 3, 4, 5]);
  assert.deepStrictEqual(groups.filter((g) => g.section === 'image').map((g) => g.group_no), [1, 2, 3]);
  for (const g of groups) {
    assert.deepStrictEqual(g.members.map((m) => m.doc_id), Array.from({ length: g.size }, (_, i) => g.members[0].doc_id + i));
  }
  const html = result.report.html;
  const mainPart = html.split('<section class="secwrap">').slice(1, 3).map((s) => s.split('</section>')[0]).join('\n');
  assert.deepStrictEqual([...mainPart.matchAll(/<details class="dupgroup" id="([^"]+)">/g)].map((m) => m[1]),
    ['dup-1', 'dup-2', 'dup-3', 'dup-4', 'dup-5', 'dup-img-1', 'dup-img-2', 'dup-img-3'],
    'md5 分析不会按大小重排，排序独立且锚点不撞车');
  assert.ok(result.report.path && result.report.path.startsWith(path.join(require('node:os').tmpdir(), 'dsh-docchain-similar')));
});

test('检测结论里的说明不能漏出字面 ** 星号', () => {  // notes 是 Markdown 风格文案（含 **加粗**），HTML 里必须转成标签，
  // 之前用 escapeHtml 渲染，页面上会原样显示星号。
  const payload = {
    ...samplePayload(),
    groups: [],
    total_groups: 0,
    total_docs: 0,
    document_group_count: 0,
    image_group_count: 0,
    excluded_by_md5: { group_count: 0, doc_count: 0, groups: [] },
    md5_only_groups: [],
    not_compared: { total: 0, by_reason: {} },
  };
  const html = mod.buildGroupListHtml(payload);
  assert.strictEqual((html.match(/\*\*/g) || []).length, 0, '页面上不该出现字面 **');
  assert.ok(html.includes('<b>'), '加粗要渲染成标签');
});

// ---------------------------------------------------------------- 文档正文弹层

/** 给 samplePayload 塞一份 doc_contents/doc_images（成员 id 是 1/2/3/10/11）。 */
const withDocContents = (payload) => ({
  ...payload,
  doc_contents: {
    '1': { ok: true, blocks: [{ type: 'text', text: '第一篇正文内容' }] },
    '2': { ok: true, blocks: [{ type: 'text', text: '第二篇正文内容' }] },
    '3': { ok: true, blocks: [{ type: 'text', text: '第三篇正文内容' }] },
  },
  doc_images: {},
});

test('doclink：有正文的成员名字变成可点链接，且模板齐全', () => {
  const payload = withDocContents(samplePayload());
  const html = mod.buildGroupListHtml(payload);
  assert.ok(html.includes('class="doclink"'), '成员名要带 doclink');
  assert.ok(html.includes('class="doctpl" data-doc="1"'), '要有 1 的正文模板');
  assert.ok(html.includes('id="docDlg"'), '要有弹层外壳');
  // 每个 doclink 的 data-doc 都要有对应模板
  const targets = [...html.matchAll(/<a class="doclink"[^>]*data-doc="(\d+)"/g)].map((m) => m[1]);
  const tpls = new Set([...html.matchAll(/<div class="doctpl" data-doc="(\d+)"/g)].map((m) => m[1]));
  for (const id of targets) assert.ok(tpls.has(id), `data-doc ${id} 必须对应到模板`);
});

test('doclink：没有正文的文档仍显示为纯文本，不生成死链', () => {
  const payload = samplePayload();
  // 不给 doc_contents → 没有可点的内容
  const html = mod.buildGroupListHtml(payload);
  assert.ok(!html.includes('class="doclink"'), '没有正文可看时不该有 doclink');
});

test('doclink：md5 相同的成员只嵌一篇正文，都指向同一篇', () => {
  const payload = {
    ...withDocContents(samplePayload()),
    doc_contents: { '1': { ok: true, blocks: [{ type: 'text', text: '第一篇正文内容' }] } },
    // 两个成员同一个 md5 子组
    groups: [{
      group_no: 1, size: 2, group_type: 'pairwise', dup_confidence: 'confirmed',
      hamming_range: { min: 0, max: 0 }, pair_count: 1, possible_pair_count: 1, pair_coverage: 1,
      md5_stats: { known: 2, unknown: 0, distinct: 1, sizes: [2] },
      md5_uniform: true,
      members: [
        { doc_id: 1, doc_name: 'a.docx', topic_id: 1, md5: 'a'.repeat(32), md5_sub: 1 },
        { doc_id: 2, doc_name: 'b.docx', topic_id: 1, md5: 'a'.repeat(32), md5_sub: 1 },
      ],
    }],
  };
  const html = mod.buildGroupListHtml(payload);
  // 只嵌 1 的模板；2 的链接仍指向 1
  assert.ok(html.includes('class="doctpl" data-doc="1"'));
  assert.ok(!html.includes('class="doctpl" data-doc="2"'), '同一 md5 的 2 不应再嵌一份');
  assert.ok(/data-doc="1"[^>]*>b\.docx/.test(html), 'b.docx 的链接要指向代表 1');
});

test('弹层脚本：语法可解析，点击 doclink 能打开弹层', () => {
  const payload = withDocContents(samplePayload());
  const html = mod.buildGroupListHtml(payload);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const dialogScript = scripts.find((s) => s.includes('docDlg'));
  assert.ok(dialogScript, '报告里要有弹层脚本');
  // 能编译即语法合法
  // eslint-disable-next-line no-new-func
  new Function(dialogScript);
  assert.ok(dialogScript.includes('classList.add("open")'), '要点开后加 open');
  assert.ok(dialogScript.includes('Escape'), 'ESC 能关');
  assert.ok(dialogScript.includes('docDlgClose'), '关闭按钮存在');
});

test('md5LeaderMap：同 md5 归到最小 doc_id，无 md5 各自为代表', () => {
  const map = mod.md5LeaderMap([
    { doc_id: 5, md5: 'aaa' },
    { doc_id: 3, md5: 'aaa' },
    { doc_id: 9, md5: null },
  ]);
  assert.strictEqual(map.get(5), 3);
  assert.strictEqual(map.get(3), 3);
  assert.strictEqual(map.get(9), 9);
});

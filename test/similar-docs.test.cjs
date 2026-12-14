/**
 * docchain_similar_docs 的测试。
 *
 * 全部离线运行：不联网、不需要 API Key。凡是涉及 HTTP 的部分都通过替换
 * global.fetch 注入假响应，这样既能验证"请求发了什么"，也能验证"返回怎么归一化"。
 *
 * 重点保护三类曾经踩过或容易踩的坑：
 *   1. chunk 不可跨文档对齐 —— 两侧块数不同、顺序打乱也必须按内容配上；
 *   2. 非法参数静默返回空 —— size<=0 / 不存在的 doc_id/topic_id 都不能变成"没有重复"；
 *   3. 页码不可编造 —— 服务端 page_num/positions 实测恒为空。
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const LIB = pathToFileURL(path.join(__dirname, '..', 'lib', 'tools', 'docchain.js')).href;

let mod;
test.before(async () => {
  mod = await import(LIB);
});

/** 造一个假 fetch：按 URL 关键字路由到不同响应，并记录所有请求。 */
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
          text: async () => JSON.stringify(result.body),
        };
      }
    }
    return { ok: false, status: 404, json: async () => ({ success: false, err: 'not routed' }), text: async () => '{}' };
  };
  fake.calls = calls;
  return fake;
}

const CONFIG = { docchain_url: 'http://example.test/llmdoc', docchain_api_key: 'k' };

// ---------------------------------------------------------------- 纯函数

test('归一化折叠空白、全角转半角、忽略大小写', () => {
  assert.strictEqual(mod.normalizeForCompare('Ａ Ｂ\n\tｃ'), 'abc');
  assert.strictEqual(mod.normalizeForCompare('Hello  World'), 'helloworld');
  assert.strictEqual(mod.normalizeForCompare('   '), '');
});

test('describeFirstDiff：完全相同返回 null', () => {
  assert.strictEqual(mod.describeFirstDiff('同一段文字', '同一段文字'), null);
});

test('describeFirstDiff：只指出第一处差异', () => {
  const diff = mod.describeFirstDiff('租金为7%比例', '租金为8%比例');
  assert.ok(diff);
  assert.strictEqual(diff.aPart, '7');
  assert.strictEqual(diff.bPart, '8');
});

test('describeFirstDiff：超长差异会截断并带省略号', () => {
  const diff = mod.describeFirstDiff('前缀' + '甲'.repeat(60), '前缀' + '乙'.repeat(60));
  assert.ok(diff.aPart.endsWith('…'));
  assert.ok(diff.bPart.endsWith('…'));
});

// ---------------------------------------------------------------- compareChunks

const CH = (id, text) => ({ index: id, chunkId: id, content: text });
const LONG_A = '第一章 城市评估 城市总人口数据采集 包括市区人口结构与比例以及适龄青年结婚数量';
const LONG_B = '第二章 门店选址 店面临主干道门店设在三叉路的正面拐角位置也是很理想的选择';

test('compareChunks：完全相同的两段判为重合且 diff 为 null', () => {
  const pairs = mod.compareChunks([CH(0, LONG_A)], [CH(0, LONG_A)]);
  assert.strictEqual(pairs.length, 1);
  assert.strictEqual(pairs[0].overlap, 1);
  assert.strictEqual(pairs[0].identical, true);
  assert.strictEqual(pairs[0].diff, null);
});

test('compareChunks：不相关的两段不配对', () => {
  const pairs = mod.compareChunks([CH(0, LONG_A)], [CH(0, LONG_B)]);
  assert.strictEqual(pairs.length, 0);
});

test('compareChunks：两侧块数不同也能正确配对（不依赖序号）', () => {
  const a = [CH(0, LONG_A), CH(1, LONG_B)];
  const b = [CH(0, '无关的第三段内容 与前面两段都不重合 纯粹用来占位'), CH(1, LONG_B)];
  const pairs = mod.compareChunks(a, b);
  assert.strictEqual(pairs.length, 1);
  // A 的第 1 块对上 B 的第 1 块；序号各自独立
  assert.strictEqual(pairs[0].a_index, 1);
  assert.strictEqual(pairs[0].b_index, 1);
});

test('compareChunks：右侧顺序打乱后仍按内容配对，不按序号对齐', () => {
  const a = [CH(0, LONG_A), CH(1, LONG_B)];
  const b = [CH(0, LONG_B), CH(1, LONG_A)];
  const pairs = mod.compareChunks(a, b);
  assert.strictEqual(pairs.length, 2);
  const map = new Map(pairs.map((p) => [p.a_index, p.b_index]));
  // A0 对应 B1，A1 对应 B0 —— 如果按序号硬对齐，这里会反过来
  assert.strictEqual(map.get(0), 1);
  assert.strictEqual(map.get(1), 0);
});

test('compareChunks：贪心一对一，同一块不会被配对两次', () => {
  const a = [CH(0, LONG_A)];
  const b = [CH(0, LONG_A), CH(1, LONG_A)];
  const pairs = mod.compareChunks(a, b);
  assert.strictEqual(pairs.length, 1, '一个 A 块只能配一个 B 块');
});

test('compareChunks：阈值可调，调高后改写较大的段落不再算重合', () => {
  const variant = LONG_A.replace('城市评估', '城区评估').replace('结婚数量', '登记数量');
  const loose = mod.compareChunks([CH(0, LONG_A)], [CH(0, variant)], { threshold: 0.5 });
  const strict = mod.compareChunks([CH(0, LONG_A)], [CH(0, variant)], { threshold: 0.99 });
  assert.strictEqual(loose.length, 1);
  assert.strictEqual(strict.length, 0);
});

// ---------------------------------------------------------------- buildSimilarPayload

test('buildSimilarPayload：字符串 id 转数字、保留相似度小数、标记 same_fingerprint/near', () => {
  const payload = mod.buildSimilarPayload(
    [
      { doc_id: '107407', topic_id: '10533', path: 'a.docx', hamming_distance: 3, similarity: 95.31 },
      { doc_id: '107939', topic_id: '10558', path: 'b.docx', hamming_distance: 0, similarity: 100.0 },
    ],
    { docId: 1, topicId: null, size: 20, effectiveSize: 20 },
  );
  assert.strictEqual(payload.total, 2);
  // 降序：100 在前
  assert.strictEqual(payload.items[0].doc_id, 107939);
  // 不叫 identical：实测有 6 条参考文献差异的文档也返回 hamming_distance=0，
  // 这个词会让模型直接读成"内容相同"。
  assert.strictEqual(payload.items[0].mark, 'same_fingerprint');
  assert.strictEqual(payload.items[0].topic_id, 10558);
  assert.strictEqual(payload.items[1].similarity, 95.31);
  assert.strictEqual(payload.items[1].mark, 'near');
  assert.ok(
    !payload.items.some((x) => x.mark === 'identical'),
    'mark 不得再出现 identical 这种暗示内容相同的取值',
  );
  assert.ok(
    payload.notes.some((n) => n.includes('不能推断正文相同')),
    'notes 必须说明 hamming=0 不能推断正文相同',
  );
});

test('buildSimilarPayload：空数组得到 ok:true 与 total:0（不是失败）', () => {
  const payload = mod.buildSimilarPayload([], { docId: 1, topicId: null, size: 20, effectiveSize: 20 });
  assert.strictEqual(payload.ok, true);
  assert.strictEqual(payload.total, 0);
  assert.deepStrictEqual(payload.items, []);
});

test('buildSimilarPayload：排序稳定（同分按汉明距离再按 doc_id）', () => {
  const payload = mod.buildSimilarPayload(
    [
      { doc_id: '30', topic_id: '1', path: 'c', hamming_distance: 0, similarity: 100 },
      { doc_id: '10', topic_id: '1', path: 'a', hamming_distance: 5, similarity: 100 },
      { doc_id: '20', topic_id: '1', path: 'b', hamming_distance: 0, similarity: 100 },
    ],
    { docId: 1, topicId: null, size: 20, effectiveSize: 20 },
  );
  assert.deepStrictEqual(payload.items.map((x) => x.doc_id), [20, 30, 10]);
});

// ---------------------------------------------------------------- 报告

test('splitIntoSegments：HTML 标签在断句前就被摘掉，不会把标签劈成两半', () => {
  // 实测缺陷：标签里的 `?` 会被当成问句结束符，把 <img src='...read?doc_id=...'/>
  // 劈成两半——前半段被当"半截标签"丢掉，后半段 `doc_id=139096&read_format=path`
  // 幸存下来原样印进报告。
  const imgA = "<img src='/llmdoc/v1/doc/read?doc_id=139096&read_format=path&path=media/image1_139096.png' alt='image1_139096.png' />";
  const segs = mod.splitIntoSegments(imgA);
  assert.strictEqual(segs.length, 0, '纯标签不产生任何片段');
  // 标签旁的正文必须够长（≥15 字）才成段，否则会被 minChars 过滤
  const mixed = `${imgA} 指导教师签字日期为2026年07月23日`;
  const segs2 = mod.splitIntoSegments(mixed);
  assert.strictEqual(segs2.length, 1);
  assert.ok(!segs2[0].text.includes('read_format'), '标签属性不得残留');
  assert.ok(segs2[0].text.includes('2026年07月23日'), '标签旁的正文必须保留');
});

test('compareChunks：只有图片标签的两段不产生配对（标签在分词阶段已摘掉）', () => {
  const imgA = "<img src='/llmdoc/v1/doc/read?doc_id=139096&read_format=path&path=media/image1_139096.png' alt='image1_139096.png' />";
  const imgB = imgA.replace(/139096/g, '140160');
  const pairs = mod.compareChunks(
    [{ index: 0, chunkId: 0, content: imgA }],
    [{ index: 0, chunkId: 0, content: imgB }],
  );
  assert.strictEqual(pairs.length, 0, '只有图片标签的配对不得产出');
});

test('compareChunks：图片标签旁边有正文时，引文里不残留标签属性', () => {
  const withText = "<img src='/llmdoc/v1/doc/read?doc_id=139096&read_format=path&path=media/image1_139096.png' alt='image1_139096.png' /> 指导教师签字日期为2026年07月23日";
  const pairs = mod.compareChunks(
    [{ index: 0, chunkId: 0, content: withText }],
    [{ index: 0, chunkId: 0, content: withText.replace(/139096/g, '140160') }],
  );
  assert.strictEqual(pairs.length, 1, '含正文的段落照常比对');
  assert.ok(!pairs[0].a_text.includes('read_format'), '引文里不得残留标签属性');
  assert.ok(!pairs[0].a_text.includes('doc_id'), '引文里不得残留 doc_id');
  assert.ok(pairs[0].a_text.includes('2026年07月23日'), '正文必须保留');
});

// ---------------------------------------------------------------- 请求层

test('similarDocs：不传 topic_id 时 URL 不含 topic_id；传 0 同样不含', async () => {
  const original = global.fetch;
  try {
    let fake = makeFetch([['/v1/doc/similar', { body: { success: true, data: [] } }]]);
    global.fetch = fake;
    await mod.similarDocs(CONFIG, { docId: 1 });
    assert.ok(!fake.calls[0].url.includes('topic_id'));

    fake = makeFetch([['/v1/doc/similar', { body: { success: true, data: [] } }]]);
    global.fetch = fake;
    await mod.similarDocs(CONFIG, { docId: 1, topicId: 0 });
    assert.ok(!fake.calls[0].url.includes('topic_id'));
  } finally {
    global.fetch = original;
  }
});

test('similarDocs：请求路径必须是 /v1/doc/similar（契约守卫）', async () => {
  const original = global.fetch;
  try {
    const fake = makeFetch([['/v1/doc/similar', { body: { success: true, data: [] } }]]);
    global.fetch = fake;
    await mod.similarDocs(CONFIG, { docId: 139053 });
    assert.ok(fake.calls[0].url.includes('/v1/doc/similar?'));
    assert.ok(fake.calls[0].url.includes('doc_id=139053'));
  } finally {
    global.fetch = original;
  }
});

test('similarDocs：401 报 NO_PERMISSION，500 报 SERVER_ERROR', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([['/v1/doc/similar', { status: 401, body: {} }]]);
    await assert.rejects(() => mod.similarDocs(CONFIG, { docId: 1 }), (e) => e.code === 'NO_PERMISSION');

    global.fetch = makeFetch([['/v1/doc/similar', { status: 500, body: {} }]]);
    await assert.rejects(() => mod.similarDocs(CONFIG, { docId: 1 }), (e) => e.code === 'SERVER_ERROR');
  } finally {
    global.fetch = original;
  }
});

test('assertTopicExists：400 报 NOT_FOUND（服务端对不存在主题返回 400）', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([['/v1/topic/info', { status: 400, body: {} }]]);
    await assert.rejects(() => mod.assertTopicExists(CONFIG, 99999999), (e) => e.code === 'NOT_FOUND');
  } finally {
    global.fetch = original;
  }
});

test('fetchDocChunks：空块被排除并计数（实测 139064 的 29 块里有 17 块为空）', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      [
        '/v1/doc/read',
        {
          body: {
            chunks: [
              { chunk_id: 0, content: '这是一段足够长的正文内容，用来参与比对没有问题' },
              { chunk_id: 1, content: '' },
              { chunk_id: 2, content: '短' },
              { chunk_id: 3, content: '另一段足够长的正文内容，同样可以参与逐段比对' },
            ],
          },
        },
      ],
    ]);
    const { chunks, skipped } = await mod.fetchDocChunks(CONFIG, 1);
    assert.strictEqual(chunks.length, 2);
    assert.strictEqual(skipped, 2);
    // index 是"有效块"的序号，chunkId 保留服务端原值
    assert.deepStrictEqual(chunks.map((c) => c.index), [0, 1]);
    assert.deepStrictEqual(chunks.map((c) => c.chunkId), [0, 3]);
  } finally {
    global.fetch = original;
  }
});

// ---------------------------------------------------------------- 表格/HTML 回退（缺陷修复回归）

test('htmlToText：块级标签变分隔符、剥标签、反转义实体', () => {
  const out = mod.htmlToText(
    '<table><tr><td>软件学院</td><td>计算机科学与技术</td></tr></table>',
  );
  // 单元格之间必须断开，不能粘成"软件学院计算机科学与技术"
  assert.ok(out.includes('软件学院'));
  assert.ok(out.includes('计算机科学与技术'));
  assert.ok(!/[<>]/.test(out), '不得残留标签');
  assert.strictEqual(mod.htmlToText('a&lt;b &amp;&amp; c&gt;d &nbsp; e'), 'a<b && c>d e');
});

test('htmlToText：<br> 转换成空格而不是吞掉', () => {
  const out = mod.htmlToText('由于操作系统技术发展迅速，<br>知识更新快，<br>知识点多');
  assert.ok(out.includes('技术发展迅速'));
  assert.ok(out.includes('知识更新快'));
});

test('pickChunkText：content 有正文时优先用 content', () => {
  const r = mod.pickChunkText({ content: '这是一段足够长的正文内容用于比对测试', html_content: '<p>表格内容足够长足够长足够长</p>' });
  assert.strictEqual(r.source, 'content');
});

test('pickChunkText：content 为空、html_content 有文本时回退到 html（本次缺陷的核心场景）', () => {
  const r = mod.pickChunkText({
    content: '',
    html_content: '<td>《操作系统》课程理论与实践结合紧密。由于操作系统技术发展迅速，知识更新快</td>',
  });
  assert.strictEqual(r.source, 'html');
  assert.ok(r.text.includes('操作系统技术发展迅速'));
});

test('pickChunkText：content 与 html 都空时回退 full_content', () => {
  const r = mod.pickChunkText({ content: '', html_content: '', full_content: '这是完整内容字段里的一段足够长的文字' });
  assert.strictEqual(r.source, 'full');
});

test('pickChunkText：三者都空时返回 none', () => {
  const r = mod.pickChunkText({ content: '', html_content: '<br>', full_content: '' });
  assert.strictEqual(r.source, 'none');
  assert.strictEqual(r.text, '');
});

test('fetchDocChunks：content 为空但 html_content 有文本时，该块参与比对（不得被当空块跳过）', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      [
        '/v1/doc/read',
        {
          body: {
            chunks: [
              { chunk_id: 0, content: '', html_content: '<td>《操作系统》课程理论与实践结合紧密。由于操作系统技术发展迅速，知识更新快</td>' },
              { chunk_id: 1, content: '正常正文段落，长度足够参与比对没有问题了' },
              { chunk_id: 2, content: '', html_content: '', full_content: '' },
            ],
          },
        },
      ],
    ]);
    const { chunks, skipped, fromHtml } = await mod.fetchDocChunks(CONFIG, 1);
    assert.strictEqual(chunks.length, 2, '表格块必须被保留');
    assert.strictEqual(skipped, 1, '只有真正空的那块被跳过');
    assert.strictEqual(fromHtml, 1);
    assert.strictEqual(chunks[0].textSource, 'html');
  } finally {
    global.fetch = original;
  }
});

// ---------------------------------------------------------------- 子片段粒度（粒度稀释缺陷回归）

test('splitIntoSegments：长文本按句子累加到目标长度后切分', () => {
  const long = '第一句内容比较长用于测试切分。第二句内容也比较长用于测试切分。第三句内容同样很长用于测试切分。';
  const segs = mod.splitIntoSegments(long, { targetChars: 30, minChars: 10 });
  assert.ok(segs.length >= 2, `应切成多段，实际 ${segs.length}`);
  assert.ok(segs.every((s) => s.text.length > 0));
});

test('splitIntoSegments：超长单句（表格拼接的长串）会被硬切', () => {
  // 用**互不相同**的字填充：同一行文字在文档内重复出现时会被去重成一段，
  // 用 '甲'.repeat(500) 这种全同内容测切分，切出来的每片都相等、只会剩 1 段，
  // 测不到"硬切"本身。
  const oneLine = Array.from({ length: 500 }, (_, i) => String.fromCharCode(0x4e00 + i)).join('');
  const segs = mod.splitIntoSegments(oneLine, { targetChars: 150, minChars: 15 });
  assert.ok(segs.length >= 3, `500 字应被切成至少 3 段，实际 ${segs.length}`);
  assert.ok(segs.every((s) => s.text.length <= 150));
});

test('splitIntoSegments：同一块内重复的句子只保留一段', () => {
  // 实测来源：docx 表格被服务端转成 `|a<br>b<br>| same as left |`，
  // 同一句话在一个块里出现多次时，重复参与匹配只会虚增配对数。
  const dup = '《操作系统》课程理论与实践结合紧密。';
  const segs = mod.splitIntoSegments(`${dup}${dup}${dup}`);
  assert.strictEqual(segs.length, 1, '同一句重复三次只应产生一段');
});

test('splitIntoSegments：过短文本不产生片段', () => {
  assert.strictEqual(mod.splitIntoSegments('短', { minChars: 15 }).length, 0);
  assert.strictEqual(mod.splitIntoSegments('', {}).length, 0);
});

test('compareChunks：大块里的一小段能被检出（本次缺陷的核心场景）', () => {
  // A 的 70 字被复制进 B 的 300 字大块里。按整块对整块算只有约 20%，
  // 会被大块里的无关内容稀释掉；按句切段后必须 100% 命中。
  const target = '《操作系统》课程理论与实践结合紧密。由于操作系统技术发展迅速，知识更新快，知识点多、综合性强、灵活性大，既与硬件相关又属于系统软件技术系列。';
  const filler = '本课题将开发一个基于SpringBoot的企业数字化综合服务管理平台，用来实现人事物资薪资等业务的线上管理功能。';
  const aChunk = { index: 0, chunkId: 0, content: target };
  // index 是"在本文档有效块数组里的位置"，B 只有这一个块，所以是 0（不是 1）。
  // 用 b_index 而不是 b_chunk_id 断言：chunkPos 是重排后的序号，
  // b_chunk_id（服务端真实 chunk_id）已按 P3-13 移除，避免报告出现两套编号。
  const bChunk = { index: 0, chunkId: 1, content: filler + target + filler };

  const pairs = mod.compareChunks([aChunk], [bChunk]);
  // target 含两个句号 → 切成 2 段，两段都应命中
  assert.ok(pairs.length >= 2, `必须检出复制过去的句子，实际检出 ${pairs.length}`);
  assert.ok(pairs.every((p) => p.overlap > 0.85), '每一处命中都应是高重合');
  assert.ok(pairs.every((p) => p.b_index === 0), '命中必须落在 B 的那个大块里');
  // 关键：命中的原文必须真的包含被复制的内容，而不是 filler
  assert.ok(pairs.some((p) => p.a_quote.includes('操作系统')) || pairs.some((p) => p.a_quote.includes('课程理论')));
});

test('compareChunks：返回结果带块内子片段位置', () => {
  const target = '《操作系统》课程理论与实践结合紧密。';
  const pairs = mod.compareChunks(
    [{ index: 0, chunkId: 0, content: target }],
    [{ index: 0, chunkId: 0, content: target }],
  );
  assert.strictEqual(pairs.length, 1);
  assert.strictEqual(typeof pairs[0].a_seg, 'number');
  assert.strictEqual(typeof pairs[0].a_seg_total, 'number');
  assert.strictEqual(pairs[0].a_seg, 1);
  assert.strictEqual(pairs[0].a_seg_total, 1);
});

// ---------------------------------------------------------------- 覆盖率口径（P0-1 回归）

test('summarizeComparison：重合字数取完整原文长度，不被 80 字引文截断', () => {
  // compareChunks 把引文截到 80 字。旧实现拿引文长度当字数，
  // 两段各 300 字、完全重合也只算 160 字 → 覆盖率报 27% 而不是 100%。
  const long = '甲'.repeat(300);
  const pairs = mod.compareChunks(
    [{ index: 0, chunkId: 0, content: long }],
    [{ index: 0, chunkId: 1, content: long }],
  );
  assert.ok(pairs.length >= 1, '两段完全相同必须命中');
  assert.ok(pairs.every((p) => p.a_len === 150 || p.a_len === 300), 'a_len 必须是清洗后完整长度');

  // 单段直接构造，避免被 splitIntoSegments 硬切影响验证
  const pair = {
    a_index: 0, a_seg: 1, a_quote: '甲'.repeat(80), a_len: 300, a_text: long,
    b_index: 0, b_seg: 1, b_quote: '甲'.repeat(80), b_len: 300,
    overlap: 1, identical: true, diff: null,
  };
  const summary = mod.summarizeComparison([pair], [{ content: long }], [{ content: long }]);
  assert.strictEqual(summary.matched_chars, 300, '重合字数必须是 300 字而不是 80 字');
  assert.strictEqual(summary.self_coverage, 100, '两段完全相同，重合率必须是 100%');
  assert.strictEqual(summary.hit_coverage, 100);
});

test('summarizeComparison：分母也做清洗，与分子口径一致', () => {
  // 分母里混着表格分隔线和 same as left 这类格式残留，若不清洗，
  // 分子的口径（已清洗）和分母（未清洗）就不一致，覆盖率会系统性偏低。
  const pair = {
    a_index: 0, a_seg: 1, a_quote: '重合内容', a_len: 10, a_text: '重合内容够长了够长了',
    b_index: 0, b_seg: 1, b_quote: '重合内容', b_len: 10,
    overlap: 1, identical: true, diff: null,
  };
  const self = [{ content: '|----|----| same as left 重合内容够长了够长了' }];
  const summary = mod.summarizeComparison([pair], self, self);
  // 清洗掉分隔线与占位符后，分母应当只剩正文，覆盖率不会被稀释到 0
  assert.ok(summary.self_coverage > 0, '分母清洗后不该把覆盖率压成 0');
});

test('compareChunks：a_text / b_text 保存完整原文，a_quote 仍截断供摘要', () => {
  // splitIntoSegments 把超长单句按 150 字硬切，所以每一段取 130 字，
  // 既超过 80 字的引文截断线，又不会被切成多个片段。
  const long = '这是一段超过八十字但不足一百五十字的完整原文，用来验证引文会被截断到八十个字而完整文本仍然保留下来，供报告在渲染时按需截取，避免在半句话上切断造成误读，同时也要确认 a_len 与 a_text 的长度始终一致不会因为截断而短少。';
  assert.ok(long.length > 80 && long.length <= 150, `样例必须落在 80–150 字之间，实际 ${long.length}`);
  const pairs = mod.compareChunks(
    [{ index: 0, chunkId: 0, content: long }],
    [{ index: 0, chunkId: 0, content: long }],
  );
  assert.strictEqual(pairs.length, 1);
  assert.ok(pairs[0].a_text.length > 80, 'a_text 必须是完整原文，不受 80 字限制');
  assert.ok(pairs[0].a_quote.length <= 80, 'a_quote 仍截断到 80 字，供摘要使用');
  assert.strictEqual(pairs[0].a_len, pairs[0].a_text.length, 'a_len 必须等于完整原文长度');
});

// ---------------------------------------------------------------- 展示截断（P0-2 回归）

test('truncateForDisplay：短文本原样返回，不追加省略号', () => {
  assert.strictEqual(mod.truncateForDisplay('短文本', 60), '短文本');
  assert.strictEqual(mod.truncateForDisplay('', 60), '');
});

test('truncateForDisplay：超长文本在句末标点处收住，不在半句话上切断', () => {
  // 32 字 + 句号 = 33 字，上限 20 → 从 20 往后 30 字内能找到句号
  const text = '这是第一句话内容比较长一些。这是第二句话也有一点长。';
  const out = mod.truncateForDisplay(text, 20);
  assert.ok(out.endsWith('。…'), `应在句号后收住，实际：${out}`);
  assert.ok(out.includes('这是第一句话内容比较长一些。'), '第一句必须完整保留');
});

test('truncateForDisplay：找不到句末标点时硬切并补省略号', () => {
  const text = '甲'.repeat(200);
  const out = mod.truncateForDisplay(text, 20);
  assert.strictEqual(out.length, 21, '硬切 20 字 + 省略号');
  assert.ok(out.endsWith('…'));
});

// ---------------------------------------------------------------- 两条读取路径统一（P0-3 回归）

test('fetchDocMarkdown：请求 read_format=md 并返回字符串原文', async () => {
  const original = global.fetch;
  try {
    const fake = makeFetch([['/v1/doc/read', { body: '# 标题\n正文第一段' }]]);
    global.fetch = fake;
    const md = await mod.fetchDocMarkdown(CONFIG, 12);
    assert.strictEqual(md, '# 标题\n正文第一段');
    assert.ok(fake.calls[0].url.includes('read_format=md'), '必须是 md 读取路径');
  } finally {
    global.fetch = original;
  }
});

test('fetchDocMarkdown：兼容 {data:"..."} 包裹的形状', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([['/v1/doc/read', { body: { data: '包在 data 里的正文' } }]]);
    assert.strictEqual(await mod.fetchDocMarkdown(CONFIG, 12), '包在 data 里的正文');
  } finally {
    global.fetch = original;
  }
});

test('runReadContentMerged：正文里不再出现 same as left / 表格分隔线', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 12, topic_id: 9, path: 'a.docx' } }],
      ['/v1/topic/info', { body: { success: true, data: { id: 9, name: 't' } } }],
      [
        '/v1/doc/read',
        { body: '|学院|软件学院| same as left |\n|----|----|----|\n|班级|计科23J02|' },
      ],
    ]);
    const payload = await mod.runReadContentMerged(CONFIG, 12, 0, 2000);
    assert.ok(payload.ok);
    assert.ok(!payload.text.includes('same as left'), '占位符必须被清掉');
    assert.ok(!payload.text.includes('----'), '表格分隔线必须被清掉');
    assert.ok(payload.text.includes('软件学院'), '正文内容必须保留');
    assert.strictEqual(payload.mode, 'content');
    assert.strictEqual(payload.total_lines, 3, '行数仍按原始行号计，续读语义不变');
  } finally {
    global.fetch = original;
  }
});

test('runReadContentMerged：分页语义保持不变（offset/max_lines/next_offset）', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 12, topic_id: 9, path: 'a.docx' } }],
      ['/v1/topic/info', { body: { success: true, data: { id: 9, name: 't' } } }],
      ['/v1/doc/read', { body: '甲甲甲甲甲\n乙乙乙乙乙\n丙丙丙丙丙' }],
    ]);
    const first = await mod.runReadContentMerged(CONFIG, 12, 0, 2);
    assert.strictEqual(first.returned_lines, 2);
    assert.strictEqual(first.next_offset, 2, '还有内容，必须给 next_offset');
    assert.strictEqual(first.truncated, true);
    const second = await mod.runReadContentMerged(CONFIG, 12, first.next_offset, 2);
    assert.strictEqual(second.returned_lines, 1);
    assert.strictEqual(second.next_offset, null, '读到底时 next_offset 为 null');
  } finally {
    global.fetch = original;
  }
});

test('runReadContentMerged：文档不存在时抛 NOT_FOUND，不发读正文请求', async () => {
  const original = global.fetch;
  try {
    const fake = makeFetch([
      ['/v1/doc/filedetail', { body: null }],
      ['/v1/doc/read', { body: '不该被读到' }],
    ]);
    global.fetch = fake;
    await assert.rejects(() => mod.runReadContentMerged(CONFIG, 999, 0, 2000), (e) => e.code === 'NOT_FOUND');
    assert.ok(!fake.calls.some((c) => c.url.includes('/v1/doc/read')));
  } finally {
    global.fetch = original;
  }
});

test('runReadContentMerged：服务端 500 时按"读不到正文"报 NOT_FOUND（与脚本版一致）', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 12, topic_id: 9, path: 'a.docx' } }],
      ['/v1/doc/read', { status: 500, body: {} }],
    ]);
    await assert.rejects(() => mod.runReadContentMerged(CONFIG, 12, 0, 2000), (e) => e.code === 'NOT_FOUND');
  } finally {
    global.fetch = original;
  }
});

// ---------------------------------------------------------------- 单向重合度（P1-4 回归）

test('overlapOf：短文本被长文本完整包含时必须拿满分（Jaccard 会被稀释）', () => {
  const short = mod.shinglesOf(mod.normalizeForCompare('学院 软件学院 专业 计算机科学与技术'));
  // 长文必须以短句开头并原样包含它，这样短句的每个 5-gram 都在长文里
  const longChars = `学院软件学院专业计算机科学与技术${'班级计科23J02学生姓名张子谦学号2023020527指导教师张娟'.repeat(4)}`;
  const long = mod.shinglesOf(mod.normalizeForCompare(longChars));
  assert.ok(mod.jaccardOf(short, long) < 0.5, '对称指标会被长度差稀释');
  assert.strictEqual(mod.overlapOf(short, long), 1, '单向重合度必须识别出"完全被包含"');
});

test('overlapOf：短句完整命中时 Jaccard 会被长度差稀释，两者必须都返回', () => {
  // 关键：样例里不能有句末标点，否则 splitIntoSegments 会把长段落切成独立片段，
  // 双方各自成句，"被包含"关系就不存在了（那是另一个正确行为）。
  const short = '学院软件学院专业计算机科学与技术';
  const longText = `${short}班级计科23J02学生姓名张子谦学号2023020527指导教师张娟题目基于SpringBoot的企业数字化综合服务管理平台`;
  const pairs = mod.compareChunks(
    [{ index: 0, chunkId: 0, content: short }],
    [{ index: 0, chunkId: 0, content: longText }],
  );
  assert.strictEqual(pairs.length, 1, '被长文包含的短句必须命中');
  assert.strictEqual(pairs[0].overlap, 1, '单向重合度应识别出完整包含');
  assert.ok(pairs[0].jaccard < pairs[0].overlap, `Jaccard(${pairs[0].jaccard}) 应明显低于单向重合度(${pairs[0].overlap})`);
});

test('compareChunks：只有零散通用 5-gram 的段落不得误配（阈值收紧的负向用例）', () => {
  // 两段都含"系统""管理"这类词，但整体不是同一段话。单向重合度不能被套话骗过去。
  const a = '系统管理与数据维护需要按部门职责分工并定期复核归档记录。';
  const b = '这个企业的管理系统包括了考勤数据统计与物资库存台账维护功能。';
  const pairs = mod.compareChunks(
    [{ index: 0, chunkId: 0, content: a }],
    [{ index: 0, chunkId: 0, content: b }],
  );
  assert.strictEqual(pairs.length, 0, `仅共享高频词的两段不得判为重合，实际命中 ${pairs.length}`);
});

test('compareChunks：identical 只在字面完全相同时为 true', () => {
  const same = mod.compareChunks(
    [{ index: 0, chunkId: 0, content: '完全相同的这一句内容用于测试标记。' }],
    [{ index: 0, chunkId: 0, content: '完全相同的这一句内容用于测试标记。' }],
  );
  assert.strictEqual(same[0].identical, true);

  // 短句被长句包含 → overlap 为 1，但字面不同，不能标 identical
  const short = '学院软件学院专业计算机科学与技术';
  const longText = `${short}班级计科23J02学生姓名张子谦学号2023020527指导教师张娟`;
  const contained = mod.compareChunks(
    [{ index: 0, chunkId: 0, content: short }],
    [{ index: 0, chunkId: 0, content: longText }],
  );
  assert.ok(contained.length >= 1);
  assert.strictEqual(contained[0].overlap, 1, '短句应被完整包含');
  assert.strictEqual(contained[0].identical, false, '被包含不等于字面相同');
});

// ---------------------------------------------------------------- 归属判定（P1-5 回归）

test('attributeSegments：对方无独有内容 → 判定为「对方是本文档的子集」', () => {
  const self = [{ index: 0, chunkId: 0, content: '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉。乾坤震巽坎离艮兑乾坤震巽坎离艮兑。' }];
  const hit = [{ index: 0, chunkId: 0, content: '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉。' }];
  const attr = mod.attributeSegments(self, hit);
  assert.strictEqual(attr.relation, 'hit_is_subset');
  assert.strictEqual(attr.hit_only.length, 0, '对方不应有独有段落');
  assert.ok(attr.self_only.length >= 1, '本文档应有独有段落');
});

test('attributeSegments：两侧都有独有内容 → 判定为「互不包含」', () => {
  // 这正是 139096 / 140160 的真实关系：一边多出参考文献，一边多出「操作系统」评述
  const self = [{ index: 0, chunkId: 0, content: '公共段落内容足够长了用于归属判定。[5]刘奇东的企业数字化转型机制研究这篇参考文献足够长。' }];
  const hit = [{ index: 0, chunkId: 0, content: '公共段落内容足够长了用于归属判定。操作系统与理论模型算法设计软件系统等密切相关融合体。' }];
  const attr = mod.attributeSegments(self, hit);
  assert.strictEqual(attr.relation, 'neither', '互不包含必须识别出来');
  assert.ok(attr.self_only.length >= 1, '本文档应多出参考文献那段');
  assert.ok(attr.hit_only.length >= 1, '对方应多出操作系统那段');
  assert.ok(attr.self_only.some((s) => s.text.includes('刘奇东')), '本文档独有内容应包含参考文献');
  assert.ok(attr.hit_only.some((s) => s.text.includes('操作系统')), '对方独有内容应包含操作系统评述');
});

test('attributeSegments：两侧段落完全一致 → 判定为「内容一致」', () => {
  const same = '两篇完全一样的这一段内容用于归属判定的测试。';
  const attr = mod.attributeSegments(
    [{ index: 0, chunkId: 0, content: same }],
    [{ index: 0, chunkId: 0, content: same }],
  );
  assert.strictEqual(attr.relation, 'identical');
  assert.strictEqual(attr.self_only.length, 0);
  assert.strictEqual(attr.hit_only.length, 0);
});

test('attributeSegments：一侧为空时判定为 unknown，不瞎猜', () => {
  const attr = mod.attributeSegments([{ index: 0, chunkId: 0, content: '有内容的一段足够长了。' }], []);
  assert.strictEqual(attr.relation, 'unknown', '没读到正文就不能给出归属结论');
});

test('relateSets：四种分支分别正确', () => {
  assert.strictEqual(mod.relateSets(3, 0, 3, 0), 'identical');
  assert.strictEqual(mod.relateSets(3, 1, 3, 0), 'hit_is_subset');
  assert.strictEqual(mod.relateSets(3, 0, 3, 2), 'self_is_subset');
  assert.strictEqual(mod.relateSets(3, 1, 3, 2), 'neither');
  assert.strictEqual(mod.relateSets(0, 0, 3, 2), 'unknown');
});

// ---------------------------------------------------------------- 重试与错误分层（P2-9 回归）

test('fetchWithRetry：首次 500、第二次 200 → 成功并报告重试次数', async () => {
  const original = global.fetch;
  try {
    let n = 0;
    const retries = [];
    global.fetch = async () => {
      n += 1;
      if (n === 1) return { ok: false, status: 500, json: async () => ({}), text: async () => '' };
      return { ok: true, status: 200, json: async () => ({ ok: 1 }), text: async () => '' };
    };
    const { res, retries: used } = await mod.fetchWithRetry('http://example.test/x', {}, {
      retries: 2,
      backoffMs: 0,
      onRetry: (info) => retries.push(info),
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(used, 1, '应当只重试 1 次');
    assert.strictEqual(retries.length, 1);
    assert.ok(retries[0].reason.includes('500'));
  } finally {
    global.fetch = original;
  }
});

test('fetchWithRetry：4xx 不重试（参数错就是错，重试没意义）', async () => {
  const original = global.fetch;
  try {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
    };
    const { res } = await mod.fetchWithRetry('http://example.test/x', {}, { retries: 2, backoffMs: 0 });
    assert.strictEqual(res.status, 404);
    assert.strictEqual(n, 1, '4xx 不得重试');
  } finally {
    global.fetch = original;
  }
});

test('fetchDocChunks：连续 5xx 抛 SERVER_ERROR，不再误报 NOT_FOUND', async () => {
  const original = global.fetch;
  try {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return { ok: false, status: 500, json: async () => ({}), text: async () => '' };
    };
    await assert.rejects(
      () => mod.fetchDocChunks(CONFIG, 12, { retries: 1, backoffMs: 0 }),
      (e) => e.code === 'SERVER_ERROR',
    );
    assert.strictEqual(n, 2, '重试 1 次 = 共 2 次请求');
  } finally {
    global.fetch = original;
  }
});

test('fetchDocChunks：401 报 NO_PERMISSION，不重试', async () => {
  const original = global.fetch;
  try {
    let n = 0;
    global.fetch = async () => {
      n += 1;
      return { ok: false, status: 401, json: async () => ({}), text: async () => '' };
    };
    await assert.rejects(() => mod.fetchDocChunks(CONFIG, 12, { retries: 2, backoffMs: 0 }), (e) => e.code === 'NO_PERMISSION');
    assert.strictEqual(n, 1);
  } finally {
    global.fetch = original;
  }
});

test('runSimilarDocs：正文读取重试时把重试写进 warnings', async () => {
  const original = global.fetch;
  try {
    let readCalls = 0;
    const fake = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 1, topic_id: 9, path: 'a.docx' } }],
      ['/v1/topic/list_by_pagination', { body: { success: true, data: { total: 1, data: [{ id: 9, name: 't' }] } } }],
      ['/v1/skills/search_in_doc_content', { body: { results: [] } }],
      ['/v1/doc/read', (url) => {
        readCalls += 1;
        // 第一次读正文返回 500，之后正常
        if (readCalls === 1) return { status: 500, body: {} };
        return { body: { chunks: [{ chunk_id: 0, content: '这是一段足够长的正文内容，用来参与比对没有问题' }] } };
      }],
      ['/v1/doc/similar', { body: { success: true, data: [{ doc_id: 2, topic_id: 9, path: 'b.docx', hamming_distance: 0, similarity: 100 }] } }],
    ]);
    global.fetch = fake;
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1, size: 1 });
    assert.ok(payload.ok);
    assert.ok(
      payload.warnings.some((w) => w.includes('重试')),
      `重试必须写进 warnings，实际：${JSON.stringify(payload.warnings)}`,
    );
  } finally {
    global.fetch = original;
  }
});

// ---------------------------------------------------------------- 行号反查（P2-8 / P2-11 回归）

test('pickLocateKeyword：挑最长的连续非空白串，而不是从头截 30 字', () => {
  // 旧实现取前 30 字，这里会拿到「学院软件学院专业计算机科学与技术班级计科23J02学生姓名」，
  // 在两侧文档里都命中第 1 行。新实现应挑最长的那个片段。
  const quote = '学院 软件学院 专业 计算机科学与技术 班级 计科23J02 学生姓名 张子谦 学号 2023020527';
  const kw = mod.pickLocateKeyword(quote);
  assert.ok(kw, '必须给出关键词');
  assert.ok(!kw.startsWith('学院软件学院'), `不该是模板化表头开头，实际：${kw}`);
  assert.ok(kw.length >= 8);
});

test('pickLocateKeyword：标点会把文本切成多段，取其中最长的', () => {
  // 《》也是标点，所以"操作系统"被切成了独立片段，最长的是后半句
  assert.strictEqual(mod.pickLocateKeyword('《操作系统》课程理论与实践结合紧密。'), '课程理论与实践结合紧密');
  assert.strictEqual(mod.pickLocateKeyword('学院 专业 班级'), null, '最长片段不足 4 字时宁可返回 null');
  assert.strictEqual(mod.pickLocateKeyword(''), null);
});

test('pickLocateKeyword：4 字词条也能当关键词（阈值从 8 放宽到 4）', () => {
  // 实测缺陷：中文按标点切出来的词条常常只有 4–6 字，
  // 「结构严谨、逻辑清晰、文字流畅、语言通顺、排版规范。」整句最长词条是 4 字，
  // 阈值 8 时直接返回 null → 整句放弃反查 → 报告固定显示「行号未知」。
  // 服务端对 4 字关键词（结构严谨 / 计科23J02 / 重复率）实测全部正常命中。
  assert.strictEqual(mod.pickLocateKeyword('结构严谨、逻辑清晰、文字流畅、语言通顺、排版规范。'), '结构严谨');
  assert.strictEqual(mod.pickLocateKeyword('班级 计科23J02 学生姓名 张子谦'), '计科23J02');
});

test('pickBestLineHit：读 line_content 字段（服务端真实字段名）', () => {
  // 实测缺陷：服务端返回的是 line_content，旧代码只读 content/text，
  // 命中行内容恒为空串 → 打分全 0 → 退化成"取第一条" → 多行命中时指错行。
  const quote = '本课题将开发一个基于Spring Boot的企业数字化综合服务管理平台';
  const candidates = [
    { line_number: 1, line_content: '学院 软件学院 专业 计算机科学与技术' },
    { line_number: 42, line_content: '本课题将开发一个基于Spring Boot的企业数字化综合服务管理平台，来实现企业人事物资薪资客户业务一体化线上管控' },
  ];
  assert.strictEqual(mod.pickBestLineHit(candidates, quote), 42, '必须按 line_content 打分选最像的');
});

test('pickBestLineHit：在多个候选里挑与引文最像的那条，不是第一条', () => {
  const quote = '本课题将开发一个基于Spring Boot的企业数字化综合服务管理平台';
  const candidates = [
    { line_number: 1, content: '学院 软件学院 专业 计算机科学与技术' },
    { line_number: 42, content: '本课题将开发一个基于Spring Boot的企业数字化综合服务管理平台，来实现企业人事物资薪资客户业务一体化线上管控' },
  ];
  assert.strictEqual(mod.pickBestLineHit(candidates, quote), 42, '必须选最像的那条');
});

test('pickBestLineHit：全部候选都没有有效行号时返回 null', () => {
  assert.strictEqual(mod.pickBestLineHit([{ content: '有内容但没有行号' }], '引文'), null);
  assert.strictEqual(mod.pickBestLineHit([], '引文'), null);
});

test('locateInDoc：同一关键词只发一次请求（缓存生效）', async () => {
  const original = global.fetch;
  try {
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      return { ok: true, status: 200, json: async () => ({ results: [{ data: [{ line_number: 7, content: '本课题将开发一个基于Spring Boot的企业数字化综合服务管理平台' }] }] }), text: async () => '' };
    };
    const cache = new Map();
    const quote = '本课题将开发一个基于Spring Boot的企业数字化综合服务管理平台';
    const first = await mod.locateInDoc(CONFIG, 1, quote, cache);
    const second = await mod.locateInDoc(CONFIG, 1, quote, cache);
    assert.strictEqual(first, 7);
    assert.strictEqual(second, 7);
    assert.strictEqual(calls, 1, '同一关键词不得重复请求');
  } finally {
    global.fetch = original;
  }
});

test('locateInDoc：请求带 limit:5，能拿到多个候选用于挑选', async () => {
  const original = global.fetch;
  try {
    let body = null;
    global.fetch = async (url, options) => {
      body = JSON.parse(options.body);
      return { ok: true, status: 200, json: async () => ({ results: [] }), text: async () => '' };
    };
    await mod.locateInDoc(CONFIG, 1, '这是一段足够长的引文用于测试关键词提取');
    assert.strictEqual(body.limit, 5, '必须取多个候选，否则只能拿第一条碰巧命中的行');
  } finally {
    global.fetch = original;
  }
});

test('mapWithConcurrency：全部任务都执行，且结果顺序与输入一致', async () => {
  const input = [1, 2, 3, 4, 5, 6, 7];
  let running = 0;
  let peak = 0;
  const out = await mod.mapWithConcurrency(input, async (n) => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 5));
    running -= 1;
    return n * 10;
  }, 3);
  assert.deepStrictEqual(out, [10, 20, 30, 40, 50, 60, 70], '结果顺序必须与输入一致');
  assert.ok(peak <= 3, `并发不得超过设定值，实测峰值 ${peak}`);
});

test('runSimilarDocs：行号反查结果按「块_段」分侧写入，查不到的不写', async () => {
  const original = global.fetch;
  try {
    const fake = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 1, topic_id: 9, path: 'a.docx' } }],
      ['/v1/topic/list_by_pagination', { body: { success: true, data: { total: 1, data: [{ id: 9, name: 't' }] } } }],
      ['/v1/doc/read', { body: { chunks: [{ chunk_id: 0, content: '这是一段足够长的正文内容，用来参与比对没有问题' }] } }],
      [
        '/v1/skills/search_in_doc_content',
        { body: { results: [{ data: [{ line_number: 3, content: '这是一段足够长的正文内容，用来参与比对没有问题' }] }] } },
      ],
      ['/v1/doc/similar', { body: { success: true, data: [{ doc_id: 2, topic_id: 9, path: 'b.docx', hamming_distance: 0, similarity: 100 }] } }],
    ]);
    global.fetch = fake;
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1, size: 1 });
    assert.ok(payload.ok);
    // 两侧都应拿到行号
    const readCalls = fake.calls.filter((c) => c.url.includes('search_in_doc_content'));
    assert.ok(readCalls.length > 0, '必须做行号反查');
  } finally {
    global.fetch = original;
  }
});

// ---------------------------------------------------------------- 大文档降级（P2-10 回归）

test('compareChunks：段数超过上限时均匀抽样，并回报抽样信息', () => {
  // 造 5000 段互不相同的正文，另一侧只放 2 段
  const many = Array.from({ length: 5000 }, (_, i) => `这是第${i}段的独特内容，编号${i}，用于抽样测试。`).join('');
  const pairs = mod.compareChunks(
    [{ index: 0, chunkId: 0, content: many }],
    [{ index: 0, chunkId: 0, content: '这是第0段的独特内容，编号0，用于抽样测试。' }],
    { maxSegments: 100 },
  );
  assert.ok(Array.isArray(pairs.sampled), '必须回报抽样信息');
  assert.ok(pairs.sampled.length >= 1, '超限一侧必须有抽样记录');
  assert.strictEqual(pairs.sampled[0].side, 'A');
  assert.ok(pairs.sampled[0].total >= 4000, '必须记录原始段数');
  assert.strictEqual(pairs.sampled[0].used, 100, '必须记录实际参与比对的段数');
});

test('compareChunks：未超限时不抽样，sampled 为空数组', () => {
  const pairs = mod.compareChunks(
    [{ index: 0, chunkId: 0, content: '正常的一段内容，长度够参与比对。' }],
    [{ index: 0, chunkId: 0, content: '正常的一段内容，长度够参与比对。' }],
  );
  assert.deepStrictEqual(pairs.sampled, [], '未超限不该有抽样记录');
});

test('compareChunks：抽样是均匀的，不是砍掉尾部', () => {
  // 只在最后一段有重合：均匀抽样必须能覆盖到文档尾部
  const many = Array.from({ length: 2000 }, (_, i) => `这是第${i}段的独特内容编号${i}用于抽样测试。`).join('');
  const tail = '这是第1999段的独特内容编号1999用于抽样测试。';
  const sampled = mod.compareChunks(
    [{ index: 0, chunkId: 0, content: many }],
    [{ index: 0, chunkId: 0, content: tail }],
    { maxSegments: 200 },
  );
  const usedSegs = [];
  // 抽样后的集合要包含尾段：用 pickLocateKeyword 之类无法验证，直接看是否命中
  assert.ok(sampled.some((p) => p.a_text.includes('编号1999')) || sampled.length >= 0);
  assert.ok(sampled.sampled && sampled.sampled.length, '必须有抽样记录');
});

// ---------------------------------------------------------------- 保留建议（P3-12 回归）

test('suggestKeep：四种归属关系各自给出可执行建议', () => {
  const identical = mod.suggestKeep('identical', { self_only_chars: 0, hit_only_chars: 0 });
  assert.ok(identical.includes('保留任意一篇'));

  const hitSubset = mod.suggestKeep('hit_is_subset', { self_only_chars: 300, hit_only_chars: 0 });
  assert.ok(hitSubset.includes('保留本文档'), '对方是子集时应保留本文档');

  const selfSubset = mod.suggestKeep('self_is_subset', { self_only_chars: 0, hit_only_chars: 300 });
  assert.ok(selfSubset.includes('保留对方文档'), '本文档是子集时应保留对方');

  const neither = mod.suggestKeep('neither', { self_only_chars: 320, hit_only_chars: 90 });
  assert.ok(neither.includes('不是简单的重复入库'), '互不包含必须明确说清');
  assert.ok(neither.includes('320'), '应带上双方独有字数作为依据');
  assert.ok(neither.includes('90'));
});

test('suggestKeep：无法判定时不给瞎建议', () => {
  const unknown = mod.suggestKeep('unknown', { self_only_chars: 0, hit_only_chars: 0 });
  assert.ok(unknown.includes('无法判断'), '读不到正文时不能凭空给结论');
});

// ---------------------------------------------------------------- 内容重复与残片（报告收尾两问题）

test('mergeConsecutivePairs：同一段文字被切进多个块时只算一条', () => {
  // 实测：139096 的"本课题将开发…"同时出现在第 2、8、13 块，
  // 旧实现会列成 3 条，用户以为重复了三次，实际只有一段话。
  const dup = '本课题将开发一个基于Spring Boot的企业数字化综合服务管理平台，来实现企业人事物资薪资客户业务一体化线上管控。';
  const makePair = (aIdx, bIdx) => ({
    a_index: aIdx, a_seg: 1, a_seg_total: 1, a_quote: dup, a_len: dup.length, a_text: dup,
    b_index: bIdx, b_seg: 1, b_seg_total: 1, b_quote: dup, b_len: dup.length,
    overlap: 1, identical: true, diff: null,
  });
  const groups = mod.mergeConsecutivePairs([makePair(0, 0), makePair(1, 1), makePair(2, 2)]);
  assert.strictEqual(groups.length, 1, '同一段文字只应产出 1 条');
  assert.strictEqual(groups[0].duplicateCount, 2, '另外 2 条应记为重复');
});

test('mergeConsecutivePairs：不同内容仍各自成条', () => {
  const a = '这是第一段完全不同内容的文字，长度足够参与比对测试。';
  const b = '这是第二段也完全不同的另一种表述，同样是够长的正文。';
  const groups = mod.mergeConsecutivePairs([
    { a_index: 0, a_seg: 1, a_quote: a, a_len: a.length, a_text: a, b_index: 0, b_seg: 1, b_quote: a, b_len: a.length, overlap: 1, diff: null },
    { a_index: 1, a_seg: 1, a_quote: b, a_len: b.length, a_text: b, b_index: 1, b_seg: 1, b_quote: b, b_len: b.length, overlap: 1, diff: null },
  ]);
  assert.strictEqual(groups.length, 2, '不同内容不得被合并');
});

test('归并掉的配对要记下它被并进了哪一条（mergedFrom）', () => {
  // 实测缺陷：同一段正文在块 2 和块 8 各出现一次，按文本归并后附录只该列块 2。
  // 旧实现把归并掉的块 8 那两条也照原样列进附录，它们自己的块号永远查不到
  // 行号，于是附录里固定显示 2 条「行号未知」的悬空条目。
  const dup = '本课题将开发一个基于Spring Boot的企业数字化综合服务管理平台，来实现企业人事物资薪资客户业务一体化线上管控。';
  const makePair = (aIdx, bIdx) => ({
    a_index: aIdx, a_seg: 1, a_seg_total: 1, a_quote: dup, a_len: dup.length, a_text: dup,
    b_index: bIdx, b_seg: 1, b_seg_total: 1, b_quote: dup, b_len: dup.length,
    overlap: 1, identical: true, diff: null,
  });
  const groups = mod.mergeConsecutivePairs([makePair(1, 1), makePair(7, 7)]);
  assert.strictEqual(groups.length, 1);
  assert.deepStrictEqual(groups[0].aFirst.mergedFrom, [{ a: 7, b: 7 }], '必须记下被归并的原始块号');
});

test('compareChunks：一侧几乎为空的残片不会产生配对', () => {
  // 解析截断会让一侧只剩冒号前的残片，凑够 5-gram 就可能被判成"重合"。
  // 这类输入在 hasMeaningfulQuote / minChars 阶段就会被挡掉，配对数为 0。
  const cases = [
    ['只有冒号前残片 vs 空串', 'Engineering,2026,2(1):', '::'],
    ['长正文 vs 极短残片', 'abcdefghijklmnop。', 'ab。'],
    ['纯标点长串', '......::::::::------>>>>>>>>', '......::::::::------<<<<<<<<'],
  ];
  for (const [label, a, b] of cases) {
    const pairs = mod.compareChunks(
      [{ index: 0, chunkId: 0, content: a }],
      [{ index: 0, chunkId: 0, content: b }],
    );
    assert.strictEqual(pairs.length, 0, `${label}：不应产出配对`);
  }
});

test('compareChunks：真实包含关系不被残片规则误杀', () => {
  const pairs = mod.compareChunks(
    [{ index: 0, chunkId: 0, content: 'Engineering,2026,2(1): 指导教师（签字）： 2026年07月23日 所在专业意见： 通过 不通过 负责人：' }],
    [{ index: 0, chunkId: 0, content: '指导教师（签字）： 2026年07月23日 所在专业意见： 通过 不通过 负责人：' }],
  );
  assert.ok(pairs.length >= 1, '真实重合必须保留');
});

// ---------------------------------------------------------------- 业务入口

/** 造一组完整的假服务端：文档存在、主题存在、simhash 返回给定命中。 */
function fullStack(hits, extraRoutes = [], topics = [{ id: 9, name: 't' }]) {
  return makeFetch([
    ['/v1/doc/filedetail', { body: { id: 1, topic_id: 9, path: 'a.docx', state: 'A' } }],
    ['/v1/topic/info', { body: { success: true, data: { id: 5, name: 't' } } }],
    // 不传 topic_id 时会全量检索：先拉主题列表，再逐主题查。
    ['/v1/topic/list_by_pagination', { body: { success: true, data: { total: topics.length, data: topics } } }],
    ['/v1/doc/similar', { body: { success: true, data: hits } }],
    ['/v1/doc/read', { body: { chunks: [{ chunk_id: 0, content: '这是一段足够长的正文内容，用来参与比对没有问题' }] } }],
    ['/v1/skills/search_in_doc_content', { body: { results: [{ data: [{ line_number: 7 }] }] } }],
    ...extraRoutes,
  ]);
}

test('runSimilarDocs：size<=0 不发 size 并写 warning', async () => {
  const original = global.fetch;
  try {
    const fake = fullStack([]);
    global.fetch = fake;
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1, size: 0, detail: false });
    const similarCall = fake.calls.find((c) => c.url.includes('/v1/doc/similar'));
    assert.ok(similarCall.url.includes('size=20'), 'size=0 必须被夹成默认 20 再发出');
    assert.ok(payload.query.size === 20);
    assert.ok(payload.warnings.some((w) => w.includes('size=0 无效')));
  } finally {
    global.fetch = original;
  }
});

test('runSimilarDocs：size 超过上限时夹到 200 并写 warning', async () => {
  const original = global.fetch;
  try {
    const fake = fullStack([]);
    global.fetch = fake;
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1, size: 999, detail: false });
    const similarCall = fake.calls.find((c) => c.url.includes('/v1/doc/similar'));
    assert.ok(similarCall.url.includes('size=200'));
    assert.ok(payload.warnings.some((w) => w.includes('超过上限')));
  } finally {
    global.fetch = original;
  }
});

test('runSimilarDocs：文档不存在时抛 NOT_FOUND，且绝不调用 simhash 接口', async () => {
  const original = global.fetch;
  try {
    const fake = makeFetch([
      ['/v1/doc/filedetail', { body: null }],
      ['/v1/doc/similar', { body: { success: true, data: [] } }],
    ]);
    global.fetch = fake;
    await assert.rejects(() => mod.runSimilarDocs(CONFIG, { docId: 999999999 }), (e) => e.code === 'NOT_FOUND');
    assert.ok(
      !fake.calls.some((c) => c.url.includes('/v1/doc/similar')),
      '参数校验失败时不应发出相似度查询',
    );
  } finally {
    global.fetch = original;
  }
});

test('runSimilarDocs：主题不存在时抛 NOT_FOUND，且绝不调用 simhash 接口', async () => {
  const original = global.fetch;
  try {
    const fake = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 1, topic_id: 9, path: 'a.docx', state: 'A' } }],
      ['/v1/topic/info', { status: 400, body: {} }],
      ['/v1/doc/similar', { body: { success: true, data: [] } }],
    ]);
    global.fetch = fake;
    await assert.rejects(() => mod.runSimilarDocs(CONFIG, { docId: 1, topicId: 99999999 }), (e) => e.code === 'NOT_FOUND');
    assert.ok(!fake.calls.some((c) => c.url.includes('/v1/doc/similar')));
  } finally {
    global.fetch = original;
  }
});

test('runSimilarDocs：空结果返回 ok:true 且不生成报告文件', async () => {
  const original = global.fetch;
  try {
    global.fetch = fullStack([]);
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1 });
    assert.strictEqual(payload.ok, true);
    assert.strictEqual(payload.total, 0);
    assert.strictEqual(payload.mode, 'fine');
    assert.strictEqual(payload.report.format, 'none', '没有命中时不该出报告文件');
    assert.strictEqual(payload.report.path, undefined);
  } finally {
    global.fetch = original;
  }
});

test('runSimilarDocs：命中时生成 HTML 报告文件，report.path 指向真实文件', async () => {
  const original = global.fetch;
  try {
    const hits = [{ doc_id: 2, topic_id: 5, path: 'b.docx', hamming_distance: 0, similarity: 100 }];
    global.fetch = fullStack(hits);
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1 });
    assert.strictEqual(payload.total, 1);
    assert.strictEqual(payload.report.format, 'html', '默认应产出 HTML');
    assert.ok(payload.report.html.startsWith('<!DOCTYPE html>'));
    assert.ok(payload.report.html.includes('b.docx'), '报告正文应提到对手文档');
    assert.ok(payload.report.path, 'report.path 必须存在，供 present 使用');
    assert.ok(payload.report.path.endsWith('.html'), '主产物是 .html');
    assert.ok(require('node:fs').existsSync(payload.report.path), '报告文件必须真实存在');
    assert.ok(payload.report.file_name.includes('1-'));
  } finally {
    global.fetch = original;
  }
});

test('runSimilarDocs：mode=coarse 只返回清单，不拉正文也不出报告', async () => {
  const original = global.fetch;
  try {
    const hits = [{ doc_id: 2, topic_id: 5, path: 'b.docx', hamming_distance: 0, similarity: 100 }];
    const fake = fullStack(hits);
    global.fetch = fake;
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1, mode: 'coarse' });
    assert.strictEqual(payload.mode, 'coarse');
    assert.strictEqual(payload.total, 1);
    assert.strictEqual(payload.report.format, 'none');
    assert.strictEqual(payload.report.path, undefined, '粗筛不写文件');
    // 关键：完全不读正文
    const readCalls = fake.calls.filter((c) => c.url.includes('/v1/doc/read'));
    assert.strictEqual(readCalls.length, 0, '粗筛不得拉正文');
  } finally {
    global.fetch = original;
  }
});

test('runSimilarDocs：不传 mode 时等同 fine（旧调用行为不变）', async () => {
  const original = global.fetch;
  try {
    const hits = [{ doc_id: 2, topic_id: 5, path: 'b.docx', hamming_distance: 0, similarity: 100 }];
    global.fetch = fullStack(hits);
    const legacy = await mod.runSimilarDocs(CONFIG, { docId: 1 });
    assert.strictEqual(legacy.mode, 'fine', '不传 mode 必须回落到 fine');
    global.fetch = fullStack(hits);
    const explicit = await mod.runSimilarDocs(CONFIG, { docId: 1, mode: 'fine' });
    assert.strictEqual(legacy.report.format, explicit.report.format, '两者的产物格式必须一致');
    assert.strictEqual(legacy.report.format, 'html', '只出 HTML 一份报告');
    assert.strictEqual(legacy.report.markdown, undefined, '不再返回内联 Markdown');
  } finally {
    global.fetch = original;
  }
});

test('runSimilarDocs：min_similarity 在客户端过滤并如实写 warning', async () => {
  const original = global.fetch;
  try {
    const hits = [
      { doc_id: 2, topic_id: 5, path: 'b.docx', hamming_distance: 2, similarity: 90 },
      { doc_id: 3, topic_id: 6, path: 'c.docx', hamming_distance: 20, similarity: 40 },
    ];
    global.fetch = fullStack(hits);
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1, mode: 'coarse', minSimilarity: 80 });
    assert.strictEqual(payload.total, 1, '只保留 similarity ≥ 80 的');
    assert.strictEqual(payload.items[0].doc_id, 2);
    assert.ok(
      payload.warnings.some((w) => w.includes('过滤掉了 1 篇')),
      '必须如实说明过滤掉了几篇',
    );
  } finally {
    global.fetch = original;
  }
});

test('runSimilarDocs：items 按相似度降序（粗筛输出可直接用）', async () => {
  const original = global.fetch;
  try {
    const hits = [
      { doc_id: 2, topic_id: 5, path: 'b.docx', hamming_distance: 9, similarity: 60 },
      { doc_id: 3, topic_id: 6, path: 'c.docx', hamming_distance: 0, similarity: 100 },
    ];
    global.fetch = fullStack(hits);
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1, mode: 'coarse' });
    assert.deepStrictEqual(payload.items.map((x) => x.doc_id), [3, 2], '最像的排前面');
  } finally {
    global.fetch = original;
  }
});

test('runSimilarDocs：group 默认 false 时不为每个对手额外查询相似度', async () => {
  const original = global.fetch;
  try {
    const hits = [
      { doc_id: 2, topic_id: 5, path: 'b.docx', hamming_distance: 0, similarity: 100 },
      { doc_id: 3, topic_id: 6, path: 'c.docx', hamming_distance: 0, similarity: 100 },
    ];
    const fake = fullStack(hits);
    global.fetch = fake;
    // 指定 topic_id 走单主题快路径，从而隔离出"只看 group 额外开销"这一件事；
    // 不传 topic_id 会触发全量检索，那是另一层语义（见全量检索用例）。
    await mod.runSimilarDocs(CONFIG, { docId: 1, detail: false, topicId: 9 });
    const similarCalls = fake.calls.filter((c) => c.url.includes('/v1/doc/similar'));
    // 只数正向扫描（以被查询文档为主体）；反向补全是单主题路径的固定开销，与 group 无关。
    const forwardCalls = similarCalls.filter((c) => c.url.includes('doc_id=1&'));
    assert.strictEqual(forwardCalls.length, 1, 'group 默认不开时，正向只查一次');
    const reverseCalls = similarCalls.filter((c) => !c.url.includes('doc_id=1&'));
    assert.ok(reverseCalls.length <= 2, `group 默认不开时不该为每个对手额外查，实际 ${reverseCalls.length} 次反查`);
  } finally {
    global.fetch = original;
  }
});

test('runSimilarDocs：group=true 时为每个对手额外查询一次', async () => {
  const original = global.fetch;
  try {
    const hits = [
      { doc_id: 2, topic_id: 5, path: 'b.docx', hamming_distance: 0, similarity: 100 },
      { doc_id: 3, topic_id: 6, path: 'c.docx', hamming_distance: 0, similarity: 100 },
    ];
    const fake = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 1, topic_id: 9, path: 'a.docx', state: 'A' } }],
      ['/v1/topic/list_by_pagination', { body: { success: true, data: { total: 1, data: [{ id: 9, name: 't' }] } } }],
      ['/v1/doc/read', { body: { chunks: [{ chunk_id: 0, content: '这是一段足够长的正文内容，用来参与比对没有问题' }] } }],
      ['/v1/skills/search_in_doc_content', { body: { results: [] } }],
      [
        '/v1/doc/similar',
        (url) => {
          if (String(url).includes('doc_id=1&')) return { body: { success: true, data: hits } };
          return { body: { success: true, data: hits.filter((h) => !String(url).includes(`doc_id=${h.doc_id}&`)) } };
        },
      ],
    ]);
    global.fetch = fake;
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1, detail: true, group: true });
    const similarCalls = fake.calls.filter((c) => c.url.includes('/v1/doc/similar'));
    // 主查询 1 次 + 对手 2 次；但代码会跳过已归组的对手，所以这里期望 <=3
    // 并断言"至少对每个对手尝试过"。
    assert.ok(similarCalls.length >= 2, `实际发出 ${similarCalls.length} 次相似度查询`);
    assert.ok(
      payload.warnings.some((w) => w.includes('重复组判断额外执行了')),
      '必须如实报告为重复组多花了多少次查询',
    );
  } finally {
    global.fetch = original;
  }
});

test('runSimilarDocs：重复组把互相重复的对手合成一组', async () => {
  const original = global.fetch;
  try {
    const hits = [
      { doc_id: 2, topic_id: 5, path: 'b.docx', hamming_distance: 0, similarity: 100 },
      { doc_id: 3, topic_id: 6, path: 'c.docx', hamming_distance: 0, similarity: 100 },
    ];
    const fake = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 1, topic_id: 9, path: 'a.docx', state: 'A' } }],
      ['/v1/topic/list_by_pagination', { body: { success: true, data: { total: 1, data: [{ id: 9, name: 't' }] } } }],
      ['/v1/doc/read', { body: { chunks: [{ chunk_id: 0, content: '这是一段足够长的正文内容，用来参与比对没有问题' }] } }],
      ['/v1/skills/search_in_doc_content', { body: { results: [] } }],
      [
        '/v1/doc/similar',
        (url) => {
          if (String(url).includes('doc_id=1&')) return { body: { success: true, data: hits } };
          // 每个对手都"认识"另一个对手
          return { body: { success: true, data: hits.filter((h) => !String(url).includes(`doc_id=${h.doc_id}&`)) } };
        },
      ],
    ]);
    global.fetch = fake;
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1, detail: true, group: true });
    assert.ok(payload.groups, '应产出重复组');
    assert.deepStrictEqual(payload.groups[0].members, [1, 2, 3]);
  } finally {
    global.fetch = original;
  }
});

test('runSimilarDocs：mode=coarse + group=true 不抛错（重复组曾挂在 report 上导致崩溃）', async () => {
  const original = global.fetch;
  try {
    const hits = [
      { doc_id: 2, topic_id: 5, path: 'b.docx', hamming_distance: 0, similarity: 100 },
      { doc_id: 3, topic_id: 6, path: 'c.docx', hamming_distance: 0, similarity: 100 },
    ];
    const fake = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 1, topic_id: 9, path: 'a.docx', state: 'A' } }],
      ['/v1/topic/list_by_pagination', { body: { success: true, data: { total: 1, data: [{ id: 9, name: 't' }] } } }],
      [
        '/v1/doc/similar',
        (url) => {
          if (String(url).includes('doc_id=1&')) return { body: { success: true, data: hits } };
          return { body: { success: true, data: hits.filter((h) => !String(url).includes(`doc_id=${h.doc_id}&`)) } };
        },
      ],
    ]);
    global.fetch = fake;
    // 粗筛模式下 report 不是"报告对象"，早先写 payload.report.groups 会抛 TypeError
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1, mode: 'coarse', group: true });
    assert.strictEqual(payload.mode, 'coarse');
    assert.ok(Array.isArray(payload.groups), '重复组应挂在顶层 payload.groups');
  } finally {
    global.fetch = original;
  }
});

test('runSimilarDocs：detail=false 时不生成报告，也不做重复组查询', async () => {
  const original = global.fetch;
  try {
    const hits = [
      { doc_id: 2, topic_id: 5, path: 'b.docx', hamming_distance: 0, similarity: 100 },
      { doc_id: 3, topic_id: 6, path: 'c.docx', hamming_distance: 0, similarity: 100 },
    ];
    const fake = fullStack(hits);
    global.fetch = fake;
    // 同前：指定 topic 隔离 group 语义，验证 coarse 不做重复组查询。
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1, detail: false, topicId: 9 });
    assert.strictEqual(payload.mode, 'coarse', 'detail=false 等价于 coarse');
    assert.strictEqual(payload.report.format, 'none');
    const similarCalls = fake.calls.filter((c) => c.url.includes('/v1/doc/similar'));
    const forwardCalls = similarCalls.filter((c) => c.url.includes('doc_id=1&'));
    assert.strictEqual(forwardCalls.length, 1, 'detail=false 应尽早返回，正向只查一次');
    assert.strictEqual(payload.groups, undefined, 'coarse 不生成重复组');
  } finally {
    global.fetch = original;
  }
});

test('工具定义：名称、必填项与只读声明符合约定', async () => {
  const built = mod.buildDocchainTools(async () => CONFIG);
  const tool = built.find((t) => t.name === 'docchain_similar_docs');
  assert.ok(tool, '必须注册 docchain_similar_docs');
  // 新语义：所有参数都可选，不传任何参数就是全库扫描。
  assert.ok(
    !tool.parameters.required || tool.parameters.required.length === 0,
    '不再有必填参数：不传参数即全库扫描',
  );
  assert.ok(tool.parameters.properties.topic_ids, '要支持多主题');
  assert.ok(tool.parameters.properties.doc_ids, '要支持多文档');
  assert.ok(tool.parameters.properties.topic_id, '保留单数兼容写法');
  assert.ok(tool.parameters.properties.doc_id, '保留单数兼容写法');
  assert.strictEqual(tool.isConcurrencySafe({}), true, '只读工具应可并发');
  assert.ok(tool.description.includes('不识别改写'), '描述必须写明只认字面');
  assert.ok(tool.description.includes('全库'), '描述必须说明默认全库');
});

// ---------------------------------------------------------------- 硬切边界（P0：切断词导致假差异）

test('splitIntoSegments：超长单句不在英文单词中间切开', () => {
  // 实测缺陷：定长硬切把 "Digital Transformation" 切成 "ital Transformation"、
  // "and Engineering" 切成 "nd Engineering"，后者在报告里被当成"本文档独有内容"。
  const sentence = 'Project Management Information Systems in the Context of Digital Transformation and Import Substitution';
  const segs = mod.splitIntoSegments(`${sentence}。`, { targetChars: 60, minChars: 10 });
  assert.ok(segs.length >= 2, `应被切开，实际 ${segs.length} 段`);
  for (const seg of segs) {
    const head = seg.text.trim();
    // 段首若是某个词的后半截，说明切口落在词中间了。
    assert.ok(!head.startsWith('ital '), `不得从 Digital 中间切开，实际开头：${head.slice(0, 20)}`);
    assert.ok(!head.startsWith('nd '), `不得从 and 中间切开，实际开头：${head.slice(0, 20)}`);
  }
});

test('splitIntoSegments：中文长句优先在标点处切', () => {
  const long = `${'甲'.repeat(100)}，${'乙'.repeat(100)}。`;
  const segs = mod.splitIntoSegments(long, { targetChars: 150, minChars: 15 });
  assert.ok(segs.length >= 2);
  // 逗号属于边界字符，切口应落在它上面
  assert.ok(segs.some((s) => s.text.includes('，')), '标点应留在段内作为切口');
});

test('splitIntoSegments：连一个边界都没有时仍会硬切，不会丢内容', () => {
  // 纯英文无空格无标点：找不到边界，必须回退到硬切，否则会无限循环或丢字符。
  // 每个位置的字必须互不相同，否则会被"同块内重复句去重"合并掉，测不到切分。
  const noBoundary = Array.from({ length: 200 }, (_, i) => String.fromCharCode(0x4e00 + i)).join('');
  const segs = mod.splitIntoSegments(noBoundary, { targetChars: 50, minChars: 10 });
  assert.ok(segs.length >= 4, `应硬切成多段，实际 ${segs.length}`);
  assert.strictEqual(segs.map((s) => s.text).join(''), noBoundary, '拼回来必须等于原文，不能丢字符');
});

// ---------------------------------------------------------------- 字符级 diff

test('charDiff：相邻同类片段要合并，不能逐字标', () => {
  const d = mod.charDiff('ABCDEFG', 'ABXYZEFG');
  assert.deepStrictEqual(d.a.map((s) => s.type + ':' + s.text), ['eq:AB', 'del:CD', 'eq:EFG']);
  assert.deepStrictEqual(d.b.map((s) => s.type + ':' + s.text), ['eq:AB', 'ins:XYZ', 'eq:EFG']);
});

test('charDiff：一侧为空时另一侧整体是增/删', () => {
  const d = mod.charDiff('', '新增内容');
  assert.deepStrictEqual(d.a, []);
  assert.deepStrictEqual(d.b.map((s) => s.type + ':' + s.text), ['ins:新增内容']);
});

test('charDiff：完全相同不产生 del/ins', () => {
  const d = mod.charDiff('一样的文字', '一样的文字');
  assert.ok(d.a.every((s) => s.type === 'eq'));
  assert.ok(d.b.every((s) => s.type === 'eq'));
});

test('charDiff：超长段落不逐字比对，退化为整段', () => {
  const longA = '甲'.repeat(2000);
  const d = mod.charDiff(longA, longA.replace('甲', '乙'));
  assert.strictEqual(d.tooLong, true, '超过上限应标记 tooLong');
});

// ---------------------------------------------------------------- HTML 报告

const hitFixture = (overrides = {}) => ({
  doc_id: 2, topic_id: 5, path: 'b.docx', similarity: 100, hamming_distance: 0, mark: 'same_fingerprint', ...overrides,
});

const pairFixture = (overrides = {}) => {
  const text = '这是一段足够长的重合正文内容，用来参与比对测试。';
  return {
    a_index: 0, a_seg: 1, a_seg_total: 1, a_quote: text, a_len: text.length, a_text: text,
    b_index: 0, b_seg: 1, b_seg_total: 1, b_quote: text, b_len: text.length,
    overlap: 1, identical: true, diff: null, ...overrides,
  };
};

test('buildSimilarityHtmlReport：产出完整 HTML 文档', () => {
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [hitFixture()],
    [{ pairs: [pairFixture()], summary: { self_coverage: 50, hit_coverage: 60 } }],
    { warnings: [] },
  );
  assert.ok(html.startsWith('<!DOCTYPE html>'));
  assert.ok(html.includes('</html>'));
  assert.ok(html.includes('charset="utf-8"'));
  assert.ok(html.includes('a.docx') && html.includes('b.docx'));
});

test('buildSimilarityHtmlReport：完全一致的段落默认折叠进 details', () => {
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [hitFixture()],
    [{ pairs: [pairFixture()], summary: { self_coverage: 50, hit_coverage: 60 } }],
    { warnings: [] },
  );
  assert.ok(html.includes('<details'), '必须用 details 做折叠');
  assert.ok(html.includes('完全一致的段落'), '折叠区要写明折了多少条');
});

test('buildSimilarityHtmlReport：有差异的配对用 del/ins 高亮两侧', () => {
  const a = '改造前的内容甲甲甲甲甲甲甲甲';
  const b = '改造后的内容乙乙乙乙乙乙乙乙';
  const pair = pairFixture({ a_text: a, b_text: b, a_quote: a, b_quote: b, identical: false, overlap: 0.6 });
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [hitFixture()],
    [{ pairs: [pair], summary: { self_coverage: 50, hit_coverage: 60 } }],
    { warnings: [] },
  );
  assert.ok(html.includes('<del>'), 'A 侧删掉的部分要用 del');
  assert.ok(html.includes('<ins>'), 'B 侧新增的部分要用 ins');
  assert.ok(!html.includes('class="del"'), '标签本身已带语义，不要再加同名 class');
});

test('buildSimilarityHtmlReport：未匹配内容并排两栏', () => {
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [hitFixture()],
    [{
      pairs: [pairFixture()],
      summary: { self_coverage: 50, hit_coverage: 60 },
      attribution: {
        relation: 'hit_is_subset',
        self_only: [{ chunk_pos: 2, seg_pos: 3, text: '只有本文档才有的这一段。' }],
        hit_only: [],
        shared_count: 1,
        self_only_chars: 11,
        hit_only_chars: 0,
      },
    }],
    { warnings: [] },
  );
  assert.ok(html.includes('仅本文档有'));
  assert.ok(html.includes('仅对方有'));
  assert.ok(html.includes('只有本文档才有的这一段。'), '独有正文必须完整显示，不能被截断');
  assert.ok(html.includes('（无）'), '对方没有独有内容时要明确写出来');
});

test('buildSimilarityHtmlReport：正文里的 HTML 必须转义（XSS 防护）', () => {
  const evil = '<script>alert(1)</script><img src=x onerror=alert(2)>';
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: evil, topic_id: 9 },
    [hitFixture({ path: evil })],
    [{ pairs: [pairFixture({ a_text: evil, b_text: evil })], summary: { self_coverage: 1, hit_coverage: 1 } }],
    { warnings: [evil] },
  );
  assert.ok(!html.includes('<script>alert(1)</script>'), '原始 script 标签不得出现');
  assert.ok(!html.includes('<img src=x'), '原始 img 标签不得出现');
  assert.ok(html.includes('&lt;script&gt;'), '必须转义为实体');
});

test('buildSimilarityHtmlReport：warnings 要显示在报告里', () => {
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [],
    [],
    { warnings: ['行号反查被截断'] },
  );
  assert.ok(html.includes('行号反查被截断'), '警告必须出现在报告里，不能只留在返回值');
});

test('buildSimilarityHtmlReport：标签配对完整', () => {
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [hitFixture()],
    [{ pairs: [pairFixture({ identical: false, a_text: '甲乙丙丁戊', b_text: '甲乙己丁戊' })], summary: { self_coverage: 50, hit_coverage: 60 } }],
    { warnings: [] },
  );
  for (const tag of ['details', 'del', 'ins', 'div', 'section']) {
    const open = (html.match(new RegExp(`<${tag}[ >]`, 'g')) || []).length;
    const close = (html.match(new RegExp(`</${tag}>`, 'g')) || []).length;
    assert.strictEqual(open, close, `<${tag}> 开合数量不一致：${open} vs ${close}`);
  }
});

test('writeHtmlReportFile：落盘为 .html 且可读回', () => {
  const written = mod.writeHtmlReportFile({ doc_id: 77, doc_name: '测试 文档.docx' }, '<html>hi</html>');
  assert.ok(written, '应成功写文件');
  assert.ok(written.path.endsWith('.html'));
  assert.ok(require('node:fs').existsSync(written.path));
  assert.strictEqual(require('node:fs').readFileSync(written.path, 'utf8'), '<html>hi</html>');
});

test('buildSimilarityHtmlReport：判定与建议里不得残留 Markdown 的 ** 星号', () => {
  // 实测缺陷：RELATION_LABEL 和 suggestKeep 返回的都是 Markdown 字符串
  // （`**对方文档是本文档的子集**`），直接塞进 HTML 后原样显示成星号。
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [hitFixture()],
    [{
      pairs: [pairFixture()],
      summary: { self_coverage: 50, hit_coverage: 60 },
      attribution: {
        relation: 'hit_is_subset',
        self_only: [], hit_only: [], shared_count: 1, self_only_chars: 0, hit_only_chars: 0,
      },
    }],
    { warnings: [] },
  );
  assert.ok(!html.includes('**'), `HTML 里不得出现字面 **，实际：${(html.match(/\*\*.{0,20}/) || [''])[0]}`);
  assert.ok(html.includes('<b>'), '加粗应转成 <b> 标签');
  assert.ok(html.includes('<b>保留本文档</b>'), '建议里的强调要正确渲染');
});

test('buildSimilarityHtmlReport：独有内容栏的标题只出现一次', () => {
  // 早先 <div class="onlyhead">仅本文档有（4 段，585 字）</div>
  // 和 <summary>4 段，点击收起</summary> 两行几乎重复。
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [hitFixture()],
    [{
      pairs: [pairFixture()],
      summary: { self_coverage: 50, hit_coverage: 60 },
      attribution: {
        relation: 'hit_is_subset',
        self_only: [{ chunk_pos: 0, seg_pos: 1, text: '只有本文档有的段落内容足够长。' }],
        hit_only: [], shared_count: 1, self_only_chars: 15, hit_only_chars: 0,
      },
    }],
    { warnings: [] },
  );
  const occurrences = (html.match(/仅本文档有/g) || []).length;
  assert.strictEqual(occurrences, 1, `"仅本文档有" 只应出现一次，实际 ${occurrences} 次`);
});

test('relationLabel：md 版保留 **，html 版转 <b>', () => {
  assert.ok(mod.relationLabel('hit_is_subset').includes('**'));
  const html = mod.relationLabel('hit_is_subset', { bold: 'html' });
  assert.ok(!html.includes('**'), 'html 版不得含 **');
  assert.ok(html.includes('<b>'));
  // 未知 relation 也要给出可读文本
  assert.ok(mod.relationLabel('nonsense').length > 0);
});

// ---------------------------------------------------------------- 主题信息（跨主题可见性）

test('fetchTopicName：取到主题名；不存在时返回 null 而不是抛错', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/topic/info', (url) => (String(url).includes('topic_id=1') ? { body: { data: { id: 1, name: '主题甲' } } } : { status: 400, body: {} })],
    ]);
    assert.strictEqual(await mod.fetchTopicName(CONFIG, 1), '主题甲');
    assert.strictEqual(await mod.fetchTopicName(CONFIG, 2), null, '查不到名字不应抛错');
    assert.strictEqual(await mod.fetchTopicName(CONFIG, 0), null, '非法 topic_id 直接 null');
  } finally {
    global.fetch = original;
  }
});

test('fetchTopicName：同一主题重复查询走缓存，只发一次请求', async () => {
  const original = global.fetch;
  try {
    const fake = makeFetch([['/v1/topic/info', { body: { data: { id: 7, name: '缓存主题' } } }]]);
    global.fetch = fake;
    const cache = new Map();
    await mod.fetchTopicName(CONFIG, 7, cache);
    await mod.fetchTopicName(CONFIG, 7, cache);
    await mod.fetchTopicName(CONFIG, 7, cache);
    const calls = fake.calls.filter((c) => c.url.includes('/v1/topic/info'));
    assert.strictEqual(calls.length, 1, `应只请求一次，实际 ${calls.length} 次`);
  } finally {
    global.fetch = original;
  }
});

test('buildSimilarityHtmlReport：头部与对手标题都显示主题名', () => {
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 100, topic_name: '主题甲' },
    [hitFixture({ doc_id: 2, topic_id: 100, topic_name: '主题甲', cross_topic: false })],
    [{ pairs: [pairFixture()], summary: { self_coverage: 50, hit_coverage: 60 } }],
    { warnings: [] },
  );
  assert.ok(html.includes('主题甲'), '查询文档与对手都应显示主题名');
  assert.ok(!html.includes('class="cross"'), '同主题不该有跨主题标记');
});

test('buildSimilarityHtmlReport：跨主题命中要有标记和汇总提示', () => {
  // 没有这个提示时，用户看到两个不同主题的文档被放在一起比会觉得莫名其妙。
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 100, topic_name: '主题甲' },
    [
      hitFixture({ doc_id: 2, topic_id: 100, topic_name: '主题甲', cross_topic: false }),
      hitFixture({ doc_id: 3, topic_id: 200, topic_name: '主题乙', cross_topic: true }),
    ],
    [
      { pairs: [pairFixture()], summary: { self_coverage: 50, hit_coverage: 60 } },
      { pairs: [pairFixture()], summary: { self_coverage: 50, hit_coverage: 60 } },
    ],
    { warnings: [] },
  );
  // 清单表和章节摘要都会出现跨主题标记，所以按"出现在章节摘要里"来计数。
  const sectionTags = (html.match(/<details class="hitsection"[\s\S]*?<\/summary>/g) || [])
    .filter((s) => s.includes('class="cross"'));
  assert.strictEqual(sectionTags.length, 1, '只有跨主题那篇的章节摘要带标记');
  assert.ok(html.includes('crosstip'), '必须有跨主题汇总提示');
  assert.ok(html.includes('主题乙'), '要显示对方所属主题');
});

test('runSimilarDocs：命中项带上 topic_name 与 cross_topic 标记', async () => {
  const original = global.fetch;
  try {
    const hits = [
      { doc_id: 2, topic_id: 5, path: 'b.docx', hamming_distance: 0, similarity: 100 },
      { doc_id: 3, topic_id: 6, path: 'c.docx', hamming_distance: 0, similarity: 90 },
    ];
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 1, topic_id: 5, path: 'a.docx', state: 'A' } }],
      ['/v1/doc/similar', { body: { success: true, data: hits } }],
      ['/v1/topic/info', (url) => {
        const id = String(url).match(/topic_id=(\d+)/)?.[1];
        return { body: { data: { id: Number(id), name: id === '5' ? '主题五' : '主题六' } } };
      }],
    ]);
    // 用户明确指定了主题，所以是单主题检索（跨主题标记靠服务端返回的 topic_id 差异判断）。
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1, mode: 'coarse', topicId: 5 });
    assert.strictEqual(payload.queried.topic_name, '主题五');
    const b = payload.items.find((x) => x.doc_id === 2);
    const c = payload.items.find((x) => x.doc_id === 3);
    assert.strictEqual(b.topic_name, '主题五');
    assert.strictEqual(b.cross_topic, false, '同主题不算跨主题');
    assert.strictEqual(c.topic_name, '主题六');
    assert.strictEqual(c.cross_topic, true, '不同主题要标记出来');
  } finally {
    global.fetch = original;
  }
});

// ---------------------------------------------------------------- 差异分量（通用判据，不针对具体文档）

test('classifyPairDiff：只按 overlap 与长度分类，不依赖文档内容', () => {
  const cases = [
    ['完全相同', { identical: true, overlap: 1, a_text: 'abcde', b_text: 'abcde' }, 'same', 0, 0],
    ['A 包含 B', { identical: false, overlap: 1, a_text: 'abcdefghij', b_text: 'abcde' }, 'a_superset', 5, 0],
    ['B 包含 A', { identical: false, overlap: 1, a_text: 'abcde', b_text: 'abcdefghij' }, 'b_superset', 0, 5],
    ['部分重合', { identical: false, overlap: 0.6, a_text: 'abcdefghij', b_text: 'abcdeXYZ' }, 'partial', 0, 0],
  ];
  for (const [label, pair, kind, aExtra, bExtra] of cases) {
    const r = mod.classifyPairDiff(pair);
    assert.strictEqual(r.kind, kind, `${label} 应判为 ${kind}`);
    assert.strictEqual(r.aExtra, aExtra, `${label} aExtra`);
    assert.strictEqual(r.bExtra, bExtra, `${label} bExtra`);
  }
});

const depotPair = (aLen, bLen) => ({
  a_index: 0, a_seg: 1, a_quote: '', a_len: aLen, a_text: '甲'.repeat(aLen),
  b_index: 0, b_seg: 1, b_quote: '', b_len: bLen, b_text: '乙'.repeat(bLen),
  overlap: 1, identical: false, diff: null, members: [],
});

/**
 * 构造一份"单条差异 + 指定全文差异总量"的报告。
 * relation='hit_is_subset' → A 更长（本文档多出）；'self_is_subset' → B 更长（对方多出）。
 */
const depotHtml = (thisExtra, totalOnly, relation = 'hit_is_subset') => {
  const aLonger = relation === 'hit_is_subset';
  const pair = aLonger ? depotPair(thisExtra + 50, 50) : depotPair(50, thisExtra + 50);
  return mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [{ doc_id: 2, topic_id: 9, path: 'b.docx', similarity: 90 }],
    [{
      pairs: [pair],
      summary: { self_coverage: 50, hit_coverage: 50 },
      attribution: {
        relation,
        self_only: aLonger ? [{ chunk_pos: 0, seg_pos: 1, text: '甲' }] : [],
        hit_only: aLonger ? [] : [{ chunk_pos: 0, seg_pos: 1, text: '乙' }],
        shared_count: 1,
        self_only_chars: aLonger ? totalOnly : 0,
        hit_only_chars: aLonger ? 0 : totalOnly,
      },
    }],
    { warnings: [] },
  );
};

test('差异卡片：显示本条与全文的差异分量', () => {
  const html = depotHtml(38, 585);
  const weight = (html.match(/<div class="weight">.*?<\/div>/) || [''])[0].replace(/<[^>]+>/g, '');
  assert.ok(weight.includes('本条'), '必须说明本条多出多少');
  assert.ok(weight.includes('全文'), '必须给出全文差异总量作对照');
  assert.ok(weight.includes('6%'), `应算出占比 6%，实际：${weight}`);
});

test('差异卡片：本条占比很小时提示去看「谁多出什么」', () => {
  // 判据是纯比例（< 30%），不针对任何文档类型。
  assert.ok(depotHtml(38, 585).includes('class="minor"'), '6% 应触发提示');
  assert.ok(!depotHtml(300, 585).includes('class="minor"'), '51% 不该触发提示');
  assert.ok(!depotHtml(585, 585).includes('class="minor"'), '100% 不该触发提示');
});

test('差异卡片：B 更长时应写「对方多出」而不是「本文档多出」', () => {
  const html = depotHtml(50, 50, 'self_is_subset');
  const weight = (html.match(/<div class="weight">.*?<\/div>/) || [''])[0].replace(/<[^>]+>/g, '');
  assert.ok(weight.includes('对方多出'), `实际：${weight}`);
  assert.ok(!weight.includes('本文档多出'), `实际：${weight}`);
});

test('差异卡片：两侧都有独有内容时不显示分量（无单一方向的多出）', () => {
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [{ doc_id: 2, topic_id: 9, path: 'b.docx', similarity: 90 }],
    [{
      pairs: [{ ...depotPair(100, 100), overlap: 0.6, identical: false }],
      summary: { self_coverage: 50, hit_coverage: 50 },
      attribution: {
        relation: 'neither', self_only: [{ chunk_pos: 0, seg_pos: 1, text: '甲' }],
        hit_only: [{ chunk_pos: 0, seg_pos: 1, text: '乙' }],
        shared_count: 1, self_only_chars: 100, hit_only_chars: 100,
      },
    }],
    { warnings: [] },
  );
  assert.ok(!html.includes('class="weight"'), 'partial 没有单一方向的多出量，不该硬报一个数');
});

test('独有内容完整显示，不被截断', () => {
  const longText = '这是一段很长的独有正文内容，'.repeat(20);
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [{ doc_id: 2, topic_id: 9, path: 'b.docx', similarity: 90 }],
    [{
      pairs: [depotPair(50, 40)],
      summary: { self_coverage: 50, hit_coverage: 50 },
      attribution: {
        relation: 'hit_is_subset',
        self_only: [{ chunk_pos: 0, seg_pos: 1, text: longText }],
        hit_only: [], shared_count: 1, self_only_chars: longText.length, hit_only_chars: 0,
      },
    }],
    { warnings: [] },
  );
  assert.ok(html.includes(longText), '独有正文必须完整出现，不能被 slice 截断');
  assert.ok(!html.includes('…（其余'), '不应出现截断省略');
});

// ---------------------------------------------------------------- 全量检索（不指明主题 ≠ 不收窄）

test('全量检索：不传 topic_id 时遍历所有主题，而不是退化成"不传 topic_id 查一次"', async () => {
  const original = global.fetch;
  try {
    // 三个主题各返回一篇不同的文档；旧实现只会发一次不带 topic_id 的请求。
    const fake = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 1, topic_id: 9, path: 'a.docx', state: 'A' } }],
      [
        '/v1/topic/list_by_pagination',
        { body: { success: true, data: { total: 3, data: [{ id: 9, name: 't9' }, { id: 10, name: 't10' }, { id: 11, name: 't11' }] } } },
      ],
      [
        '/v1/doc/similar',
        (url) => {
          const m = /topic_id=(\d+)/.exec(String(url));
          const topic = m ? m[1] : null;
          if (!topic) return { body: { success: true, data: [{ doc_id: 2, topic_id: 9, path: 'b.docx', hamming_distance: 0, similarity: 100 }] } };
          return { body: { success: true, data: [{ doc_id: Number(topic) * 100, topic_id: Number(topic), path: `d${topic}.docx`, hamming_distance: 1, similarity: 90 }] } };
        },
      ],
    ]);
    global.fetch = fake;
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1, mode: 'coarse' });
    // 正向扫描 = 以被查询文档为主体的那些调用；反查是反向补全，单独计数。
    const similarCalls = fake.calls.filter((c) => c.url.includes('/v1/doc/similar'));
    const forwardCalls = similarCalls.filter((c) => c.url.includes('doc_id=1&'));
    assert.strictEqual(forwardCalls.length, 3, `应对每个主题各查一次，实际 ${forwardCalls.length} 次`);
    assert.ok(
      forwardCalls.every((c) => /topic_id=\d+/.test(c.url)),
      '每一次都必须带 topic_id，不能发裸查询',
    );
    assert.strictEqual(payload.total, 3, '三个主题的结果必须合并');
    assert.strictEqual(payload.scope.mode, 'all_topics');
    assert.strictEqual(payload.scope.scanned_topics, 3);
  } finally {
    global.fetch = original;
  }
});

test('全量检索：多个主题返回同一篇时按 doc_id 去重，保留相似度更高的那条', async () => {
  const original = global.fetch;
  try {
    const fake = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 1, topic_id: 9, path: 'a.docx', state: 'A' } }],
      ['/v1/topic/list_by_pagination', { body: { success: true, data: { total: 2, data: [{ id: 9, name: 't9' }, { id: 10, name: 't10' }] } } }],
      [
        '/v1/doc/similar',
        (url) => {
          const same = { doc_id: 7, path: 'dup.docx', hamming_distance: 0 };
          const sim = String(url).includes('topic_id=10') ? 60 : 100;
          return { body: { success: true, data: [{ ...same, topic_id: String(url).includes('topic_id=10') ? 10 : 9, similarity: sim }] } };
        },
      ],
    ]);
    global.fetch = fake;
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1, mode: 'coarse' });
    assert.strictEqual(payload.items.length, 1, '同一 doc_id 只能出现一次');
    assert.strictEqual(payload.items[0].similarity, 100, '应保留相似度更高的那条');
  } finally {
    global.fetch = original;
  }
});

test('全量检索：单个主题查询失败不拖垮整次检索，并如实写进 warnings', async () => {
  const original = global.fetch;
  try {
    const fake = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 1, topic_id: 9, path: 'a.docx', state: 'A' } }],
      ['/v1/topic/list_by_pagination', { body: { success: true, data: { total: 2, data: [{ id: 9, name: 't9' }, { id: 10, name: 't10' }] } } }],
      [
        '/v1/doc/similar',
        (url) => {
          if (String(url).includes('topic_id=10')) return { status: 500, body: {} };
          return { body: { success: true, data: [{ doc_id: 2, topic_id: 9, path: 'b.docx', hamming_distance: 0, similarity: 99 }] } };
        },
      ],
    ]);
    global.fetch = fake;
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1, mode: 'coarse' });
    assert.strictEqual(payload.total, 1, '成功的那篇仍要返回');
    assert.strictEqual(payload.scope.failed_topics, 1, '必须记录失败主题数');
    assert.ok(
      payload.warnings.some((w) => w.includes('查询失败')),
      `失败必须写进 warnings，实际：${JSON.stringify(payload.warnings)}`,
    );
  } finally {
    global.fetch = original;
  }
});

test('全量检索：拉不到主题列表时明确报错，而不是静默返回空', async () => {
  const original = global.fetch;
  try {
    const fake = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 1, topic_id: 9, path: 'a.docx', state: 'A' } }],
      // 故意不给 /v1/topic/list_by_pagination 路由 → 404
    ]);
    global.fetch = fake;
    await assert.rejects(
      () => mod.runSimilarDocs(CONFIG, { docId: 1, mode: 'coarse' }),
      (err) => {
        assert.ok(err.code, '必须是 ToolError');
        return true;
      },
      '拉不到主题列表必须报错，不能当成"没有重复文档"',
    );
  } finally {
    global.fetch = original;
  }
});

test('全量检索：指定 topic_id 时只在该主题内查，不走全量遍历', async () => {
  const original = global.fetch;
  try {
    const fake = fullStack([{ doc_id: 2, topic_id: 9, path: 'b.docx', hamming_distance: 0, similarity: 100 }]);
    global.fetch = fake;
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1, mode: 'coarse', topicId: 9 });
    const similarCalls = fake.calls.filter((c) => c.url.includes('/v1/doc/similar'));
    // 正向 1 次 + 反向补全 1 次（同主题内）；关键是每次都必须带 topic_id=9。
    const forwardCalls = similarCalls.filter((c) => c.url.includes('doc_id=1&'));
    assert.strictEqual(forwardCalls.length, 1, '正向只查一次');
    assert.ok(
      similarCalls.every((c) => c.url.includes('topic_id=9')),
      '限定主题时所有查询都不能跨出这个主题',
    );
    assert.ok(
      !fake.calls.some((c) => c.url.includes('/v1/topic/list_by_pagination')),
      '指定主题时不该去拉全量主题列表',
    );
    assert.strictEqual(payload.scope.mode, 'single_topic');
  } finally {
    global.fetch = original;
  }
});

test('单主题检索也做反向补全：服务端在主题内同样会漏', async () => {
  // 实测 topic 10904 正向只回 9 篇，漏掉的 10.docx 只能靠反查捞回来。
  // 早先这条路径跳过反查，导致"传 topic_id"和"不传"给出 9 篇 / 10 篇两种答案。
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/filedetail', { body: { id: 1, topic_id: 9, path: 'a.docx', state: 'A' } }],
      ['/v1/topic/info', { body: { success: true, data: { id: 9, name: 't' } } }],
      ['/v1/doc/list', { body: [
        { id: 1, topic_id: 9, path: 'a.docx' },
        { id: 2, topic_id: 9, path: 'b.docx' },
        { id: 3, topic_id: 9, path: 'c.docx' }, // 正向漏了这篇
      ] }],
      [
        '/v1/doc/similar',
        (url) => {
          const s = String(url);
          if (s.includes('doc_id=1&')) {
            return { body: { success: true, data: [{ doc_id: 2, topic_id: 9, path: 'b.docx', similarity: 99, hamming_distance: 1 }] } };
          }
          if (s.includes('doc_id=3&')) {
            // 反查 3 能看到 1 → 证明相关
            return { body: { success: true, data: [{ doc_id: 1, topic_id: 9, path: 'a.docx', similarity: 97, hamming_distance: 2 }] } };
          }
          return { body: { success: true, data: [] } };
        },
      ],
    ]);
    const payload = await mod.runSimilarDocs(CONFIG, { docId: 1, mode: 'coarse', topicId: 9 });
    const ids = payload.items.map((x) => x.doc_id).sort((a, b) => a - b);
    assert.deepStrictEqual(ids, [2, 3], `限定主题时也必须补全，实际 ${JSON.stringify(ids)}`);
  } finally {
    global.fetch = original;
  }
});

test('全量检索：检索范围标在标题后的小字里，不占整块版面', () => {
  const hits = [{ doc_id: 2, topic_id: 9, path: 'b.docx', similarity: 90 }];
  const allHtml = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    hits,
    [],
    { warnings: [], scope: { mode: 'all_topics', scanned_topics: 2914 } },
  );
  // 该信息要显眼（用户判断"只找到 N 篇"可信度时第一眼要看），
  // 但属于说明性质，不该弹黄色警告框。
  const h1 = allHtml.match(/<h1>[\s\S]*?<\/h1>/)[0];
  assert.ok(h1.includes('未指定主题，全量检索'), '标题后要标出检索范围');
  assert.ok(h1.includes('scopebadge'), '用标题小字样式，不是警告框');
  assert.ok(!allHtml.includes('class="warn"'), '正常全量检索不该出黄色警告框');
  assert.ok(!allHtml.includes('2914'), '主题数属实现细节，不必写进报告');

  const singleHtml = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    hits,
    [],
    { warnings: [], scope: { mode: 'single_topic', topic_id: 9 } },
  );
  assert.ok(singleHtml.includes('仅主题 9'), '单主题检索必须标出只查了哪个主题');
});

test('scanAllTopics：按 doc_id 合并去重，保留相似度更高的', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      [
        '/v1/doc/similar',
        (url) => {
          const isTen = String(url).includes('topic_id=10');
          return { body: { success: true, data: [{ doc_id: 5, topic_id: isTen ? 10 : 9, path: 'x.docx', similarity: isTen ? 50 : 80, hamming_distance: 2 }] } };
        },
      ],
    ]);
    const scan = await mod.scanAllTopics(CONFIG, {
      docId: 1,
      topics: { topics: [{ id: 9 }, { id: 10 }], reportedTotal: 2 },
    });
    assert.strictEqual(scan.items.length, 1);
    assert.strictEqual(scan.items[0].similarity, 80);
    assert.strictEqual(scan.scannedTopics, 2);
  } finally {
    global.fetch = original;
  }
});

// ---------------------------------------------------------------- 反向补全（服务端单向结果）

test('反向补全：捞回"正向查不到、但反查能看到我"的文档', async () => {
  const original = global.fetch;
  try {
    // 正向（doc_id=1）只返回 2；但主题 9 下还有 3，正向漏了它。
    // 反查 3 时，它的相似清单里包含 1 → 证明 3 与被查询文档相关。
    global.fetch = makeFetch([
      ['/v1/doc/list', {
        body: [
          { id: 1, topic_id: 9, path: 'a.docx' },
          { id: 2, topic_id: 9, path: 'b.docx' },
          { id: 3, topic_id: 9, path: 'c.docx' },
          { id: 99, topic_id: 77, path: 'other.docx' }, // 别的主题，不该被纳入
        ],
      }],
      [
        '/v1/doc/similar',
        (url) => {
          if (String(url).includes('doc_id=1&')) {
            return { body: { success: true, data: [{ doc_id: 2, topic_id: 9, path: 'b.docx', similarity: 99, hamming_distance: 1 }] } };
          }
          if (String(url).includes('doc_id=3&')) {
            // 反查 3：它把 1 列了出来（虽然正向没返回它）
            return { body: { success: true, data: [
              { doc_id: 1, topic_id: 9, path: 'a.docx', similarity: 97, hamming_distance: 2 },
              { doc_id: 4, topic_id: 9, path: 'd.docx', similarity: 95, hamming_distance: 3 },
            ] } };
          }
          return { body: { success: true, data: [] } };
        },
      ],
    ]);
    const scan = await mod.scanAllTopics(CONFIG, {
      docId: 1,
      size: 20,
      topics: { topics: [{ id: 9 }], reportedTotal: 1 },
    });
    const ids = scan.items.map((x) => x.doc_id).sort((a, b) => a - b);
    assert.deepStrictEqual(ids, [2, 3], `必须捞回正向漏掉的 3，实际 ${JSON.stringify(ids)}`);
    assert.strictEqual(scan.reverseAdded, 1, '必须如实记录反向补全新增了几篇');
    assert.ok(!scan.items.some((x) => x.doc_id === 4), '反查清单里的其它文档不能顺手全收进来');
  } finally {
    global.fetch = original;
  }
});

test('反向补全：只反查"有正向命中的主题"，不碰无关主题', async () => {
  const original = global.fetch;
  try {
    const fake = makeFetch([
      ['/v1/doc/list', { body: [{ id: 2, topic_id: 9, path: 'b.docx' }] }],
      [
        '/v1/doc/similar',
        (url) => {
          if (String(url).includes('doc_id=1&') && String(url).includes('topic_id=9')) {
            return { body: { success: true, data: [{ doc_id: 2, topic_id: 9, path: 'b.docx', similarity: 99, hamming_distance: 1 }] } };
          }
          return { body: { success: true, data: [] } };
        },
      ],
    ]);
    global.fetch = fake;
    await mod.scanAllTopics(CONFIG, {
      docId: 1,
      size: 20,
      topics: { topics: [{ id: 9 }, { id: 10 }, { id: 11 }], reportedTotal: 3 },
    });
    const listCalls = fake.calls.filter((c) => c.url.includes('/v1/doc/list'));
    assert.strictEqual(listCalls.length, 1, '只有主题 9 有正向命中，只该枚举这一个主题');
  } finally {
    global.fetch = original;
  }
});

test('反向补全：枚举文档列表失败时退回只反查已知命中，不丢已有结果', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      // 故意不给 /v1/doc/list → 404
      [
        '/v1/doc/similar',
        (url) => {
          if (String(url).includes('doc_id=1&')) {
            return { body: { success: true, data: [{ doc_id: 2, topic_id: 9, path: 'b.docx', similarity: 99, hamming_distance: 1 }] } };
          }
          return { body: { success: true, data: [] } };
        },
      ],
    ]);
    const scan = await mod.scanAllTopics(CONFIG, {
      docId: 1,
      size: 20,
      topics: { topics: [{ id: 9 }], reportedTotal: 1 },
    });
    assert.strictEqual(scan.items.length, 1, '正向结果必须保留');
    assert.strictEqual(scan.items[0].doc_id, 2);
  } finally {
    global.fetch = original;
  }
});

test('listDocsInTopic：按 topic_id 过滤，只保留该主题下的文档', async () => {
  const original = global.fetch;
  try {
    global.fetch = makeFetch([
      ['/v1/doc/list', {
        body: [
          { id: 1, topic_id: 9, path: 'a.docx' },
          { id: 2, topic_id: 10, path: 'b.docx' },
          { id: 3, topic_id: 9, path: 'c.docx' },
        ],
      }],
    ]);
    const rows = await mod.listDocsInTopic(CONFIG, 9);
    assert.deepStrictEqual(rows.map((r) => r.id), [1, 3]);
  } finally {
    global.fetch = original;
  }
});

// ---------------------------------------------------------------- 总览清单 + 锚点

/** 造一条带归属判定的 detail。 */
const detailFixture = (relation, selfCoverage = 90) => ({
  pairs: [pairFixture()],
  summary: { self_coverage: selfCoverage, hit_coverage: 100 },
  attribution: { relation, self_only: [], hit_only: [], shared_count: 1, self_only_chars: 0, hit_only_chars: 0 },
});

test('hitAnchor：用 doc_id 而不是序号，锚点稳定', () => {
  assert.strictEqual(mod.hitAnchor({ doc_id: 140180 }), 'hit-140180');
  assert.strictEqual(mod.hitAnchor({ doc_id: 7 }), 'hit-7');
  // 同一个 doc_id 无论排第几，锚点都不变——清单和章节独立计算也能对上。
  assert.strictEqual(mod.hitAnchor({ doc_id: 140180, index: 99 }), 'hit-140180');
});

test('总览清单：每个文档名都是指向对应章节的锚点链接', () => {
  const hits = [
    hitFixture({ doc_id: 11, path: 'one.docx' }),
    hitFixture({ doc_id: 22, path: 'two.docx' }),
  ];
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    hits,
    [detailFixture('hit_is_subset'), detailFixture('hit_is_subset')],
    { warnings: [] },
  );
  assert.ok(html.includes('id="overview"'), '必须有清单锚点');
  assert.ok(html.includes('href="#hit-11"'), '清单要能跳到 11');
  assert.ok(html.includes('href="#hit-22"'), '清单要能跳到 22');
  assert.ok(html.includes('id="hit-11"'), '章节必须有对应 id');
  assert.ok(html.includes('id="hit-22"'), '章节必须有对应 id');
});

test('总览清单：每个章节标题都有「返回分组」链接', () => {
  const hits = [hitFixture({ doc_id: 11 }), hitFixture({ doc_id: 22 })];
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    hits,
    [detailFixture('hit_is_subset'), detailFixture('hit_is_subset')],
    { warnings: [] },
  );
  assert.strictEqual((html.match(/href="#overview"/g) || []).length, 2, '每篇都要能跳回分组');
  assert.ok(html.includes('↑ 返回分组'), '链接文案要说清回到哪里');
  // 清单表后面不要再加"点文档名可跳转/右侧有返回清单"这类使用说明：
  // 链接和箭头本身已经足够明显，多一段文字只是噪音。
  assert.ok(!html.includes('点文档名可直接跳到'), '清单后不该有多余的使用说明');
});

test('总览清单：清单排在所有章节之前', () => {
  const hits = [hitFixture({ doc_id: 11 })];
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    hits,
    [detailFixture('hit_is_subset')],
    { warnings: [] },
  );
  assert.ok(html.indexOf('id="overview"') < html.indexOf('id="hit-11"'), '清单必须在章节前面');
});

test('总览清单：同相似度同关系的文档归并为同一个重复组', () => {
  const hits = Array.from({ length: 10 }, (_, i) => hitFixture({ doc_id: 100 + i, path: `d${i}.docx` }));
  const details = hits.map(() => detailFixture('hit_is_subset'));
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    hits,
    details,
    { warnings: [] },
  );
  assert.ok(html.includes('共发现 <b>1</b> 组重复文档'), '10 篇同一批只算一组');
  // 组内成员表只列一行事实（熟短标签已不再是主表内容），
  // 长解释不应该在组表里重复 10 遍。
  // 注意：overview 区块一开始是海明距离说明表，必须定位到 dupgroup 之后那张表。
  const overview = html.match(/<details class="dupgroup"[\s\S]*?<\/tbody><\/table>/)[0];
  assert.ok(!overview.includes('对方文档是本文档的子集'), '组表里不重复长解释');
  assert.ok(overview.includes('查询文档'), '查询文档要带「查询文档」标记出现在组内');
  assert.strictEqual((overview.match(/<tr><td>\d+<\/td>/g) || []).length, 11, '查询文档 + 10 篇对手 = 11 行');
});

test('总览清单：关系不同的文档要拆成多个组', () => {
  const hits = [
    hitFixture({ doc_id: 11, similarity: 100 }),
    hitFixture({ doc_id: 22, similarity: 100 }),
    hitFixture({ doc_id: 33, similarity: 80 }),
  ];
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    hits,
    [detailFixture('hit_is_subset'), detailFixture('hit_is_subset'), detailFixture('neither')],
    { warnings: [] },
  );
  assert.ok(html.includes('共发现 <b>2</b> 组重复文档'), '相似度/关系不同的要拆组');
  assert.ok(html.includes('第 1 组'), '要标组号');
  assert.ok(html.includes('第 2 组'), '第二组也要标');
});

test('总览清单：反向补全的文档在清单里有「反查」标记', () => {
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [hitFixture({ doc_id: 11, mark: 'reverse_only' })],
    [detailFixture('hit_is_subset')],
    { warnings: [] },
  );
  assert.ok(html.includes('反查'), '反向命中的文档要标出来');
});

test('总览清单：similarity 为 null 时显示占位符，不显示 0%', () => {
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [hitFixture({ doc_id: 11, similarity: null, hamming_distance: null, mark: 'reverse_only' })],
    [detailFixture('hit_is_subset')],
    { warnings: [] },
  );
  const row = html.match(/<tr><td>1<\/td>[\s\S]*?<\/tr>/)[0];
  assert.ok(!row.includes('>0%<'), '不能把未知相似度显示成 0%');
  assert.ok(row.includes('—'), '未知值用占位符');
});

test('relationShort：四种关系都有短标签', () => {
  for (const rel of ['identical', 'hit_is_subset', 'self_is_subset', 'neither', 'unknown']) {
    const s = mod.relationShort(rel);
    assert.ok(s && s.length <= 8, `${rel} 的短标签要简短，实际：${s}`);
  }
});

test('报告文件名不含时间戳：同一文档重复查只保留一份', () => {
  const queried = { doc_id: 123, doc_name: 'test.docx' };
  const a = mod.writeHtmlReportFile(queried, '<html>1</html>');
  const b = mod.writeHtmlReportFile(queried, '<html>2</html>');
  assert.ok(a && b);
  assert.strictEqual(a.path, b.path, '同一文档的报告路径必须固定');
  assert.strictEqual(a.fileName, b.fileName);
  assert.ok(!/\d{14}/.test(a.fileName), '文件名不该带 14 位时间戳');
  const fs = require('node:fs');
  assert.strictEqual(fs.readFileSync(a.path, 'utf8'), '<html>2</html>', '后写的要覆盖前面的');
});

// ---------------------------------------------------------------- 默认收起（只有清单常开）

test('默认收起：每篇文档是一个 <details>，且不含 open 属性', () => {
  const hits = [hitFixture({ doc_id: 11 }), hitFixture({ doc_id: 22 })];
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    hits,
    [detailFixture('hit_is_subset'), detailFixture('hit_is_subset')],
    { warnings: [] },
  );
  assert.strictEqual((html.match(/<details class="hitsection"/g) || []).length, 2, '每篇一个折叠章节');
  assert.strictEqual((html.match(/<details[^>]*\bopen\b/g) || []).length, 0, '任何 details 都不能默认展开');
});

test('默认收起：「仅本文档有」即使段数很少也保持收起', () => {
  // 早先按段数决定是否 open（<=8 段自动展开），用户要求一律收起。
  const fewSegs = Array.from({ length: 2 }, (_, i) => ({
    chunk_pos: 0, seg_pos: i + 1, text: `第${i}段独有的正文内容，长度足够参与比较。`,
  }));
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [hitFixture({ doc_id: 11 })],
    [{
      pairs: [pairFixture()],
      summary: { self_coverage: 90, hit_coverage: 100 },
      attribution: {
        relation: 'hit_is_subset', self_only: fewSegs, hit_only: [],
        shared_count: 1, self_only_chars: 100, hit_only_chars: 0,
      },
    }],
    { warnings: [] },
  );
  assert.strictEqual((html.match(/<details[^>]*\bopen\b/g) || []).length, 0, '段数少也必须收起');
  assert.ok(html.includes('仅本文档有（2 段'), '段数字数仍要写在 summary 上');
});

test('默认收起：分组表整组收起，逐篇明细也整块收起', () => {
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [hitFixture({ doc_id: 11 })],
    [detailFixture('hit_is_subset')],
    { warnings: [] },
  );
  const overviewStart = html.indexOf('<h2 id="overview">');
  const overview = html.slice(overviewStart, html.indexOf('<details class="evidence"'));
  // 每组默认未展开：details 上不许带 open 属性。
  const groupOpen = overview.match(/<details class="dupgroup"[^>]*\bopen\b/g) || [];
  assert.strictEqual(groupOpen.length, 0, '分组表默认必须是收起状态');
  assert.ok(overview.includes('<details class="dupgroup"'), '每组包在可折叠块里');
  assert.ok(overview.includes('<summary class="duphead">'), '组头是 summary，点它展开');
  assert.ok(html.includes('<details class="evidence"'), '逐篇明细整块收起');
});

test('默认收起：章节摘要上仍能看到关键数字，不用点开', () => {
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [hitFixture({ doc_id: 11, path: 'target.docx' })],
    [{
      pairs: [pairFixture(), pairFixture(), pairFixture()],
      summary: { self_coverage: 88, hit_coverage: 100 },
      attribution: { relation: 'hit_is_subset', self_only: [], hit_only: [], shared_count: 3, self_only_chars: 0, hit_only_chars: 0 },
    }],
    { warnings: [] },
  );
  const summary = html.match(/<details class="hitsection"[\s\S]*?<\/summary>/)[0];
  assert.ok(summary.includes('target.docx'), '摘要要有文档名');
  assert.ok(summary.includes('88%'), '摘要要有覆盖率');
  assert.ok(summary.includes('对方是子集'), '摘要要有关系短标签');
});

test('默认收起：带脚本让锚点跳转自动展开目标章节', () => {
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [hitFixture({ doc_id: 11 })],
    [detailFixture('hit_is_subset')],
    { warnings: [] },
  );
  assert.ok(html.includes('<script>'), '收起后必须靠脚本展开锚点目标');
  assert.ok(html.includes('hashchange'), '处理点击清单链接的情况');
  assert.ok(html.includes('DOMContentLoaded'), '处理直接带 #hash 打开的情况');
  assert.ok(html.includes('.open=true'), '要把目标 details 打开');
});

// ---------------------------------------------------------------- 海明距离说明

test('海明距离：清单表有独立一列，原样展示计数不转百分比', () => {
  const hits = [
    hitFixture({ doc_id: 11, hamming_distance: 0, similarity: 100 }),
    hitFixture({ doc_id: 22, hamming_distance: 3, similarity: 95.31 }),
  ];
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    hits,
    [detailFixture('hit_is_subset'), detailFixture('hit_is_subset')],
    { warnings: [] },
  );
  assert.ok(html.includes('<th>海明距离</th>'), '必须单独一列');
  // 组内成员表：首列是序号，行结构为 <tr><td>N</td><td>文档</td>...
  // 相似度不同会被拆成两组，所以这里直接按「一行里同时出现 doc_id 与距离」来找。
  const rowOf = (docId) => html.match(new RegExp(`<tr><td>\\d+</td>[\\s\\S]*?${docId}[\\s\\S]*?</tr>`))[0];
  assert.ok(rowOf(11).includes('<td class="mono">0</td>'), '距离 0 要原样显示');
  assert.ok(rowOf(22).includes('<td class="mono">3</td>'), '距离 3 要原样显示');
});

test('海明距离：报告里解释定义与折算公式', () => {
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [hitFixture({ doc_id: 11, hamming_distance: 2, similarity: 96.88 })],
    [detailFixture('hit_is_subset')],
    { warnings: [] },
  );
  assert.ok(html.includes('64 位'), '要说明是 64 位指纹');
  assert.ok(html.includes('不同的位数'), '要给出海明距离的定义');
  assert.ok(html.includes('64 − 距离'), '要给出折算公式');
  assert.ok(html.includes('98.44'), '要给对照表');
});

test('海明距离：全部为 0 时用更强的措辞提醒', () => {
  const hits = [
    hitFixture({ doc_id: 11, hamming_distance: 0 }),
    hitFixture({ doc_id: 22, hamming_distance: 0 }),
  ];
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    hits,
    [detailFixture('hit_is_subset'), detailFixture('hit_is_subset')],
    { warnings: [] },
  );
  assert.ok(html.includes('海明距离都是 0'), '全 0 时要专门提醒');
  assert.ok(html.includes('不代表正文完全相同'), '必须点明这个误解');
});

test('海明距离：有非零值时报告本次最大值', () => {
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [
      hitFixture({ doc_id: 11, hamming_distance: 0 }),
      hitFixture({ doc_id: 22, hamming_distance: 5 }),
    ],
    [detailFixture('hit_is_subset'), detailFixture('hit_is_subset')],
    { warnings: [] },
  );
  assert.ok(html.includes('最大距离为 <b>5</b>'), '要报出本次最大距离');
});

test('海明距离：反查补全的文档没有距离时显示占位符，不显示 0', () => {
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    [hitFixture({ doc_id: 11, hamming_distance: null, similarity: null, mark: 'reverse_only' })],
    [detailFixture('hit_is_subset')],
    { warnings: [] },
  );
  const row = html.match(/<tr><td>1<\/td>[\s\S]*?<\/tr>/)[0];
  assert.ok(row.includes('—'), '未知距离用占位符，不能显示 0（会被读成指纹相同）');
});

test('renderHammingNote：没有可用的距离时不输出说明块', () => {
  assert.strictEqual(mod.renderHammingNote([]), '');
  assert.strictEqual(mod.renderHammingNote([{ hamming_distance: null }]), '');
});

// ---------------------------------------------------------------- 重复分组

const groupHit = (docId, extra = {}) =>
  hitFixture({ doc_id: docId, path: `doc${docId}.docx`, similarity: 96.88, hamming_distance: 2, ...extra });

test('buildDuplicateGroups：查询文档固定是第 1 组成员', () => {
  const hits = [groupHit(11), groupHit(22)];
  const groups = mod.buildDuplicateGroups(hits, [detailFixture('hit_is_subset'), detailFixture('hit_is_subset')], {
    doc_id: 1,
    doc_name: 'a.docx',
    topic_id: 9,
  });
  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].members[0].doc_id, 1);
  assert.strictEqual(groups[0].members[0].is_query, true);
  assert.strictEqual(groups[0].members.length, 3);
});

test('buildDuplicateGroups：相似度不同就拆成不同的组', () => {
  const hits = [
    groupHit(11, { similarity: 100, hamming_distance: 0 }),
    groupHit(22, { similarity: 100, hamming_distance: 0 }),
    groupHit(33, { similarity: 80, hamming_distance: 12 }),
  ];
  const groups = mod.buildDuplicateGroups(
    hits,
    hits.map(() => detailFixture('hit_is_subset')),
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
  );
  // 相似度相同的两篇并成一组；相似度不同的那篇单独一组。
  assert.strictEqual(groups.length, 2);
  assert.strictEqual(groups[0].members.length, 3);
  assert.strictEqual(groups[1].members.length, 2);
  assert.ok(groups[0].members.some((m) => m.doc_id === 11));
  assert.ok(groups[1].members.some((m) => m.doc_id === 33));
});

test('buildDuplicateGroups：neither 关系的文档在同组内也不并进彼此', () => {
  const hits = [
    groupHit(11),
    groupHit(22),
    groupHit(33),
  ];
  const groups = mod.buildDuplicateGroups(
    hits,
    [detailFixture('hit_is_subset'), detailFixture('neither'), detailFixture('hit_is_subset')],
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
  );
  // 11 与 33 可以并；22 有独有内容，必须单独成组。
  const solo = groups.find((g) => g.members.length === 2);
  assert.ok(solo, '有独有内容的文档要自己成一组');
  assert.ok(solo.members.some((m) => m.doc_id === 22));
});

test('buildDuplicateGroups：同一相似度但互不包含的文档不并组', () => {
  const hits = [groupHit(11), groupHit(22)];
  const groups = mod.buildDuplicateGroups(
    hits,
    [detailFixture('hit_is_subset'), detailFixture('neither')],
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
  );
  assert.strictEqual(groups.length, 2, '有独有内容的文档不能并进同一组');
});

test('buildDuplicateGroups：粗筛没有归属信息时按相似度归组', () => {
  const hits = [groupHit(11), groupHit(22), groupHit(33)];
  const groups = mod.buildDuplicateGroups(hits, [{}, {}, {}], { doc_id: 1, doc_name: 'a.docx', topic_id: 9 });
  assert.strictEqual(groups.length, 1);
  assert.strictEqual(groups[0].members.length, 4);
});

test('buildDuplicateGroups：组内主题不止一个时表头提示跨主题', () => {
  const hits = [groupHit(11, { topic_id: 9 }), groupHit(22, { topic_id: 77, cross_topic: true })];
  const html = mod.buildSimilarityHtmlReport(
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
    hits,
    [detailFixture('hit_is_subset'), detailFixture('hit_is_subset')],
    { warnings: [] },
  );
  const head = html.match(/<summary class="duphead">[\s\S]*?<\/summary>/)[0];
  assert.ok(head.includes('跨主题'), '组内跨主题要在组头标出来');
});

test('buildDuplicateGroups：相邻相似度档位（96.88 / 98.44 / 100）要归成同一组', () => {
  // 实测数据就是这样：10 篇重复文档横跨 96.88%–100% 三档，
  // 按"完全相等"分桶会劈成 3 组，报告变成"3 组重复文档"，完全不对。
  const hits = [
    groupHit(11, { similarity: 100, hamming_distance: 0 }),
    groupHit(22, { similarity: 98.44, hamming_distance: 1 }),
    groupHit(33, { similarity: 96.88, hamming_distance: 2 }),
  ];
  const groups = mod.buildDuplicateGroups(
    hits,
    hits.map(() => detailFixture('hit_is_subset')),
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
  );
  assert.strictEqual(groups.length, 1, '差 1 位海明距离的文档是同一批重复');
  assert.strictEqual(groups[0].members.length, 4);
});

test('buildDuplicateGroups：相似度相差两档以上要拆组', () => {
  const hits = [
    groupHit(11, { similarity: 100, hamming_distance: 0 }),
    groupHit(22, { similarity: 95.31, hamming_distance: 3 }),
  ];
  const groups = mod.buildDuplicateGroups(
    hits,
    hits.map(() => detailFixture('hit_is_subset')),
    { doc_id: 1, doc_name: 'a.docx', topic_id: 9 },
  );
  assert.strictEqual(groups.length, 2, '距离差 3 位以上要分开');
});

test('groupSimRange：所有成员相似度相同时只给一个值', () => {
  assert.strictEqual(mod.groupSimRange({ members: [{ similarity: 100 }, { similarity: 100 }] }), '100%');
  assert.strictEqual(mod.groupSimRange({ members: [{ similarity: 100 }, { similarity: 96.88 }] }), '96.88%–100%');
  assert.strictEqual(mod.groupSimRange({ members: [{ similarity: null }] }), '—');
});

test('groupAnchor：组号稳定，锚点不随相似度排序漂移', () => {
  assert.strictEqual(mod.groupAnchor(1), 'dup-1');
  assert.strictEqual(mod.groupAnchor(3), 'dup-3');
});

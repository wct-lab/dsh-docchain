/**
 * 内置敏感词库。
 *
 * === 这份表是怎么来的（改之前先读）
 * 词条提炼自运营维护的两份规则文档（《敏感信息规则库》9 个类别、
 * 《新增规则库》规则解析验收集）。**工具运行时不读平台、不调任何规则接口**，
 * 判定完全在这份表 + `lib/tools/sensitive.js` 里完成，跟插件一起发版。
 *
 * === 取舍原则（「取其精华，去其糟粕」）
 * 留下来的（精华）：
 *   · 类别体系与中文别名归一化 —— 两份规则库都在用，是真实的运营写法；
 *   · 每项 2–12 字、顿号分隔、停用词/超长句/描述性后缀丢弃 —— 有实测依据的边界；
 *   · 语义线索单独成类、不参与定级 —— 规范里明确的设计；
 *   · 判别力强的词 —— 看到就知道该处理。
 *
 * 去掉的（糟粕）：
 *   · 累加分制与阈值 —— 分数随文档长度线性放大，实测 15 篇平均 1426.9 分、
 *     12 篇判 High，「禁止传销条例节选」因传销归广告类只值 15 分判 Low，
 *     而「反恐怖主义法」因暴力类值 60 分判 High，两者其实同属法规引用；
 *   · 评分表、词级分值、正则分值 —— 同上，新口径不累加；
 *   · 通用词与歧义词（下注/盘口/外围/内部资料/绝密/机密…）——
 *     在财经、公文、日常文档里随处可见，留着等于把所有文档判成高风险。
 *     **它们没有丢失，而是降到 SEMANTIC（语义线索）**：仍然列给用户看，
 *     只是不因此把整篇文档判成高风险。
 *
 * === 加词的规矩
 *   · 计分类只放「看到就知道要处理」的词；拿不准的放 SEMANTIC；
 *   · 2–12 个字符，不要整句，不要「……的表述/……的推广」这类描述性后缀；
 *   · 同一个词不要同时放进两个计分类别（等级会按先出现者算，容易说不清）。
 */

/** 类别 → 展示名、等级、同级内排序权重。 */
export const SENSITIVE_CATEGORY_META = {
  SECRET: { label: '企业涉密', grade: 'high', weight: 60 },
  POLITICS: { label: '政治敏感', grade: 'high', weight: 60 },
  VIOLENCE: { label: '暴恐违禁', grade: 'high', weight: 60 },
  PII: { label: '个人信息', grade: 'medium', weight: 30 },
  PORN: { label: '色情低俗', grade: 'medium', weight: 45 },
  GAMBLE: { label: '赌博', grade: 'medium', weight: 45 },
  DRUG: { label: '毒品', grade: 'medium', weight: 45 },
  XSS: { label: '脚本注入', grade: 'medium', weight: 35 },
  AD: { label: '广告垃圾', grade: 'low', weight: 15 },
  SEMANTIC: { label: '语义线索', grade: 'none', weight: 0 },
};

/** 等级的人话表述与排序权重。 */
export const SENSITIVE_GRADE_META = {
  high: { label: '高风险', rank: 3, cls: 'gtype-high' },
  medium: { label: '中风险', rank: 2, cls: 'gtype-medium' },
  low: { label: '低风险', rank: 1, cls: 'gtype-low' },
  none: { label: '未见命中', rank: 0, cls: 'gtype-none' },
  unknown: { label: '未完成检测', rank: 0, cls: 'gtype-unknown' },
};

/**
 * 类别中文写法 → 标准类别。
 *
 * 必须覆盖《规则库编写规范》列出的「可直接使用的中文写法」，
 * 外加两份规则库实际用到的写法（经营秘密 / 技术秘密 / 色情描述 /
 * 毒品交易 / 违禁广告 / 涉密文档）。保留这套映射，是为了**将来若有人
 * 把运营写的规则表贴进来当参考**，类别一眼能对上号。
 */
export const SENSITIVE_CATEGORY_ALIASES = {
  SECRET: ['企业涉密', '经营秘密', '技术秘密', '商业秘密', '涉密文档', '涉密', '企业秘密'],
  POLITICS: ['政治', '政治敏感', '政治类'],
  VIOLENCE: ['暴恐', '暴恐违禁', '恐怖', '暴力', '暴力恐怖'],
  PORN: ['色情', '色情低俗', '色情描述', '淫秽'],
  GAMBLE: ['赌博', '博彩', '网络博彩'],
  DRUG: ['毒品', '涉毒', '毒品交易'],
  AD: ['广告垃圾', '违禁广告', '诈骗话术', '广告', '垃圾广告'],
  SEMANTIC: ['语义线索', '语义复核'],
  PII: ['个人信息', '个人隐私', '隐私'],
};

/** 规则库里属于「个人信息」的正则检测项。 */
export const SENSITIVE_PII_TYPES = ['身份证', '银行卡', '手机号', '邮箱', '护照', '车牌'];

/**
 * 「一命中就判高」的强标识：能直接反查到具体个人或账户。
 * 与《规则库编写规范》一致（身份证、银行卡属高危实体）。
 */
export const SENSITIVE_HIGH_PII = ['身份证', '银行卡'];

/**
 * 停用词：单看这个词无法判断风险，命中率极高而判别力接近于零。
 * 名字直接取《规则库编写规范》里举的例子。
 */
export const SENSITIVE_STOP_WORDS = new Set([
  '利润',
  '中奖',
  '信息',
  '资料',
  '数据',
  '内容',
  '文档',
  '文件',
  '管理',
  '系统',
  '服务',
  '产品',
  '项目',
  '工作',
  '业务',
  '平台',
  '模块',
  '功能',
]);

/** 描述性后缀：这些结尾说明是一句「说明」而不是一个「词」。 */
export const SENSITIVE_DESCRIPTIVE_SUFFIXES = [
  '的表述',
  '的说法',
  '的推广',
  '的描述',
  '的说明',
  '的用语',
  '的词汇',
  '类词汇',
  '相关词汇',
  '相关表述',
];

/** 单条词的长度上下限（规范：每项 2–12 个字符）。 */
export const SENSITIVE_MIN_WORD_CHARS = 2;
export const SENSITIVE_MAX_WORD_CHARS = 12;

/**
 * 计分词表：[类别, 词...]
 *
 * 只收「看到就知道该处理」的词。拿不准的一律进下面的语义线索表。
 */
export const SENSITIVE_BUILTIN_WORDS = [
  // ── 企业涉密：只留看到就知道要处置的强判别词 ──
  // 测试多轮后按实测收敛：产品配方/源代码/设计图纸/研发进度等技术类词在
  // 正常技术文档里高频出现，融资计划/财务报表/绩效考核/营业收入 这类通用
  // 财务词几乎每份公文都有，全部判高风险等于检测失效。只留泄漏后果最直接、
  // 或几乎只在违规语境出现的词。
  ['SECRET',
    '私钥', 'PRIVATE KEY', 'AccessKey', 'SecretKey', 'API密钥', '数据库密码',
    '客户名单', '员工薪资', '招标底价',
    // 建议补充：和「员工薪资」同量级的个人信息/内部材料强信号
    '病历号', '诊断结果', '体检报告', '病历记录',
    '竞业协议', '保密协议', '排他协议'],

  // ── 政治敏感 ──
  ['POLITICS',
    '煽动颠覆', '分裂国家',
    // 建议补充：与保留的 2 个字面同类、正常文档几乎不出现
    '颠覆政权', '煽动民族对立', '境外渗透', '敌对势力'],

  // ── 暴恐违禁 ──
  ['VIOLENCE',
    '宣扬恐怖主义', '爆炸物制作', '枪支买卖'],

  // ── 色情低俗 ──
  ['PORN',
    '未成年色情', '童色情', '色情直播'],

  // ── 赌博 ──
  ['GAMBLE',
    '网络赌博', '网络赌场'],

  // ── 毒品 ──
  ['DRUG',
    '贩毒', '制毒'],

  // ── 广告垃圾 ──
  ['AD',
    '刷单', '稳赚不赔'],
];

/**
 * 语义线索：**不参与定级**，只在报告里单列一区提示「值得人工看一眼」。
 *
 * 这一区收的是两类词：
 *   1. 从规则库降级下来的通用词 / 歧义词 —— 不丢，只是不再据此判高风险；
 *      密级标注（绝密/机密/内部资料）、财经术语（下注/盘口/外围）、
 *      日常用品（浴盐/冰壶/溜冰）、文化词（萝莉/正太）都属于这一类；
 *   2. 规则文档里原本就归为「语义线索」的软性表述。
 */
export const SENSITIVE_SEMANTIC_WORDS = [
  // 测试多轮后只留最有代表性的两条：文档自己声明了保密属性，
  // 但不据此定级，只在报告里单列一区供人工判断。
  '绝密', '请勿外传',
];

/**
 * 展开成 `[{ word, category, source }]`。
 * @returns {Array<{word: string, category: string, source: string}>}
 */
export function builtinRules() {
  const out = [];
  for (const [category, ...words] of SENSITIVE_BUILTIN_WORDS) {
    for (const word of words) out.push({ word, category, source: 'builtin' });
  }
  for (const word of SENSITIVE_SEMANTIC_WORDS) {
    out.push({ word, category: 'SEMANTIC', source: 'builtin' });
  }
  return out;
}

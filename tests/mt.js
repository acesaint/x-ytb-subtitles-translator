/* Step 3 断言：翻译层纯函数 + 用假 transport 跑完整队列（不联网）。 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'yt-sub.user.js'), 'utf8');
const FIX4 = fs.readFileSync(path.join(__dirname, 'fixtures', 'auto_en.json3'), 'utf8');
const FIX59 = fs.readFileSync(path.join(__dirname, 'fixtures', 'real-dQw4w9WgXcQ-en-manual.json3'), 'utf8');

let pass = 0;
const fails = [];

function ok(name, cond, extra) {
  if (cond) pass++;
  else {
    fails.push(name + (extra ? '  → ' + extra : ''));
    console.log('  \u2717 ' + name + (extra ? '  ' + extra : ''));
  }
}

function fmt(v) {
  try { return JSON.stringify(v); } catch (e) { return String(v); }
}

function eq(name, got, want) {
  ok(name, got === want, 'got ' + fmt(got) + ', want ' + fmt(want));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 环境桩 ---------------- */

function mkStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    key: (i) => (i < m.size ? Array.from(m.keys())[i] : null),
    get length() { return m.size; },
    _map: m,
  };
}

function mkXHR() {
  return class FakeXHR {
    constructor() {
      this.responseType = '';
      this.responseText = '';
      this.listeners = {};
    }
    open() {}
    send() {}
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    emit(t) { (this.listeners[t] || []).forEach((fn) => fn.call(this)); }
  };
}

function mkBox(opts) {
  const o = opts || {};
  const XHR = mkXHR();
  const videoEl = o.video || { currentTime: 0, isConnected: true, readyState: 4 };
  const box = {
    window: {},
    document: {
      querySelector: (s) => (s === 'video' ? videoEl : null),
      addEventListener: () => {},
      readyState: 'complete',
      getElementById: () => null,
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, textContent: '' }),
      head: null,
      documentElement: null,
    },
    location: {
      hostname: 'www.youtube.com',
      href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      origin: 'https://www.youtube.com',
    },
    navigator: {},
    localStorage: o.storage || mkStorage(),
    console: { log: () => {}, error: console.error, warn: () => {} },
    URL,
    URLSearchParams,
    AbortController,
    XMLHttpRequest: XHR,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    getComputedStyle: () => ({ position: 'relative' }),
    fetch: () => Promise.reject(new Error('offline')),
  };
  if (o.gmGet) box.GM_getValue = o.gmGet;
  if (o.gmSet) box.GM_setValue = o.gmSet;
  box.window.window = box.window;
  box.window.addEventListener = () => {};
  box.window.fetch = box.fetch;
  box.globalThis = box;
  vm.createContext(box);
  vm.runInContext(SRC, box, { filename: 'yt-sub.user.js' });
  box.fetch = box.window.fetch;
  return { api: box.window.__YSUB__, core: box.window.__YSUB_CORE__, XHR, box, video: videoEl };
}

function fire(sb, url, body) {
  const x = new sb.XHR();
  x.open('GET', url);
  x.send();
  x.responseText = body;
  x.emit('load');
}

/* 假 transport：默认把每条原文译成 "译:原文" */
function mkTransport(handler) {
  const calls = [];
  const fn = (url, headers, body) => {
    const j = JSON.parse(body);
    calls.push({ url, headers, model: j.model, sys: j.messages[0].content, user: j.messages[1].content });
    if (handler) {
      const r = handler(j, calls.length, calls);
      if (r && typeof r.then === 'function') return r;
      if (r) return Promise.resolve(r);
    }
    const out = [];
    const re = /\[\[(\d+)\]\]\n([^\n]*)/g;
    let m;
    while ((m = re.exec(j.messages[1].content)) !== null) out.push('[[' + m[1] + ']]\n译:' + m[2]);
    return Promise.resolve({ status: 200, text: JSON.stringify({ choices: [{ message: { content: out.join('\n') } }] }) });
  };
  fn.calls = calls;
  return fn;
}

async function waitIdle(api, ms) {
  const t0 = Date.now();
  const lim = ms || 4000;
  while (Date.now() - t0 < lim) {
    const s = api.mt.stats();
    if (!s.running && s.pending === 0) return s;
    await sleep(10);
  }
  return api.mt.stats();
}

/* ---------------- 1. 地址归一 ---------------- */
console.log('1. 地址归一');
{
  const { core: C } = mkBox();
  eq('空值', C.normEndpoint(''), '');
  eq('裸域名补 v1', C.normEndpoint('https://a.com'), 'https://a.com/v1/chat/completions');
  eq('尾斜杠', C.normEndpoint('https://a.com/'), 'https://a.com/v1/chat/completions');
  eq('以 /v1 结尾', C.normEndpoint('https://a.com/v1'), 'https://a.com/v1/chat/completions');
  eq('/v1 带尾斜杠', C.normEndpoint('https://a.com/v1/'), 'https://a.com/v1/chat/completions');
  eq('已是完整 endpoint', C.normEndpoint('https://a.com/v1/chat/completions'), 'https://a.com/v1/chat/completions');
  eq('完整 endpoint 带尾斜杠', C.normEndpoint('https://a.com/v1/chat/completions/'), 'https://a.com/v1/chat/completions');
  eq('无协议头补 http', C.normEndpoint('127.0.0.1:11434'), 'http://127.0.0.1:11434/v1/chat/completions');
  eq('含空格与尾斜杠', C.normEndpoint(' http://127.0.0.1:1234/ '), 'http://127.0.0.1:1234/v1/chat/completions');
  eq('bilibili 端点', C.normEndpoint('https://index-translate.bilibili.com/v1'), 'https://index-translate.bilibili.com/v1/chat/completions');
  eq('多级前缀', C.normEndpoint('https://a.com/openai/v1'), 'https://a.com/openai/v1/chat/completions');
  eq('带 query 不乱拼', C.normEndpoint('https://a.com/v1?x=1'), 'https://a.com/v1/chat/completions');
}

/* ---------------- 2. 编号解析 ---------------- */
console.log('2. 编号解析');
{
  const { core: C } = mkBox();
  eq('标准 [[n]]', C.parseNumbered('[[0]]\n甲\n[[1]]\n乙', 2).join('|'), '甲|乙');
  eq('【n】', C.parseNumbered('【0】甲\n【1】乙', 2).join('|'), '甲|乙');
  eq('行首 [n]', C.parseNumbered('[0] 甲\n[1] 乙', 2).join('|'), '甲|乙');
  eq('行首 n.', C.parseNumbered('0. 甲\n1. 乙', 2).join('|'), '甲|乙');
  eq('行首 n:', C.parseNumbered('0: 甲\n1: 乙', 2).join('|'), '甲|乙');
  eq('顺序错乱按编号归位', C.parseNumbered('[[1]]\n乙\n[[0]]\n甲', 2).join('|'), '甲|乙');
  eq('缺号留空', C.parseNumbered('[[0]]\n甲', 2).join('|'), '甲|');
  eq('越界编号忽略', C.parseNumbered('[[0]]\n甲\n[[9]]\n垃圾', 2).join('|'), '甲|');
  eq('重复编号取首个', C.parseNumbered('[[0]]\n甲\n[[0]]\n乙', 1).join('|'), '甲');
  eq('剥代码围栏', C.parseNumbered('```\n[[0]]\n甲\n```', 1)[0], '甲');
  eq('多行正文合成一行', C.parseNumbered('[[0]]\n第一行\n第二行\n[[1]]\n乙', 2)[0], '第一行 第二行');
  eq('纯垃圾全空', C.parseNumbered('抱歉，我无法完成', 2).join('|'), '|');
  eq('4 位数字不误判为编号', C.parseNumbered('[[0]]\n2023. 那一年', 1)[0], '2023. 那一年');
  eq('空输入不抛错', C.parseNumbered('', 3).length, 3);
  eq('null 输入不抛错', C.parseNumbered(null, 2).length, 2);
}

/* ---------------- 3. 纯文本解析 ---------------- */
console.log('3. 纯文本解析');
{
  const { core: C } = mkBox();
  eq('行数一致', C.parsePlain('甲\n乙\n丙', 3).join('|'), '甲|乙|丙');
  eq('行数不一致返回 null', C.parsePlain('甲\n乙', 3), null);
  eq('空行被忽略后计数', C.parsePlain('甲\n\n乙', 2).join('|'), '甲|乙');
  eq('单条多行合并', C.parsePlain('第一行\n第二行', 1)[0], '第一行 第二行');
  eq('单条去引号', C.parsePlain('"你好"', 1)[0], '你好');
  eq('空返回 null', C.parsePlain('   ', 1), null);
}

/* ---------------- 4. 返回体与错误 ---------------- */
console.log('4. 返回体与错误');
{
  const { core: C } = mkBox();
  eq('OpenAI 标准体', C.extractContent('{"choices":[{"message":{"content":"甲"}}]}'), '甲');
  eq('流式 delta', C.extractContent('{"choices":[{"delta":{"content":"乙"}}]}'), '乙');
  eq('旧 text 字段', C.extractContent('{"choices":[{"text":"丙"}]}'), '丙');
  eq('纯文本直返', C.extractContent('直接是译文'), '直接是译文');
  eq('空 choices', C.extractContent('{"choices":[]}'), '');
  eq('error.message 提取', C.apiErrorOf('{"error":{"message":"bad key"}}'), 'bad key');
  eq('非 JSON 无错误', C.apiErrorOf('<html>500</html>'), '');
  eq('401 归类', C.failOf(401, null).kind, 'auth');
  eq('404 归类', C.failOf(404, null).kind, 'url');
  eq('429 归类', C.failOf(429, null).kind, 'rate');
  eq('500 归类', C.failOf(503, null).kind, 'server');
  eq('超时归类', C.failOf(0, { kind: 'timeout' }).kind, 'timeout');
  eq('网络归类', C.failOf(0, { kind: 'network' }).kind, 'network');
  ok('错误文案给出去路', C.failOf(404, null).msg.indexOf('/chat/completions') > -1, C.failOf(404, null).msg);
}

/* ---------------- 5. 提示词构造 ---------------- */
console.log('5. 提示词构造');
{
  const { core: C } = mkBox();
  const items = [{ i: 0, text: 'Hello' }, { i: 1, text: 'World' }];
  const b = C.buildBody(items, [], { targetLang: '简体中文', model: 'm1' });
  eq('system 含目标语言', b.messages[0].content.indexOf('简体中文') > -1, true);
  ok('system 要求保留编号', b.messages[0].content.indexOf('[[编号]]') > -1);
  eq('编号从 0 连续', b.messages[1].content, '【待译】\n[[0]]\nHello\n[[1]]\nWorld');
  eq('temperature 为 0', b.temperature, 0);
  eq('stream 关闭', b.stream, false);
  eq('带 model', b.model, 'm1');
  ok('无上下文时不出现"上文参考"', b.messages[1].content.indexOf('上文参考') === -1);

  const b2 = C.buildBody(items, [{ text: 'A', trans: '甲' }], { targetLang: '日语', model: '' });
  ok('有上下文时出现"上文参考"', b2.messages[1].content.indexOf('上文参考') > -1);
  ok('上下文含已译句', b2.messages[1].content.indexOf('译文：甲') > -1);
  eq('空 model 序列化后省略', JSON.stringify(b2).indexOf('"model"'), -1);

  const p = C.buildPlainBody(items, { targetLang: '简体中文', model: 'm1' });
  eq('纯文本模式按行拼接', p.messages[1].content, 'Hello\nWorld');
  ok('纯文本模式要求行数一致', p.messages[0].content.indexOf('行数') > -1);
}

/* ---------------- 6. 缓存键与语言判定 ---------------- */
console.log('6. 缓存键与语言判定');
{
  const { core: C } = mkBox();
  eq('缓存键格式', C.cacheKeyOf('vid1', 'en', '简体中文', 'm1', 'id'), 'ysub:v2:vid1|en|简体中文|m1|id');
  eq('缺字段用占位', C.cacheKeyOf('', '', '', ''), 'ysub:v2:-|-|-|-|-');
  eq('zh 源等于中文目标', C.isTargetLang('zh-Hans'), true);
  eq('en 源不等于中文目标', C.isTargetLang('en'), false);
  eq('空源语言不判定', C.isTargetLang(''), false);
}

/* ---------------- 7. 端到端：4 句一批译完 ---------------- */
(async () => {
  console.log('7. 端到端：4 句一批译完');
  {
    const sb = mkBox();
    const api = sb.api;
    const tp = mkTransport();
    api.mt.configure({ baseUrl: 'https://x.test/v1', model: 'm1' });
    api.mt.setTransport(tp);
    eq('endpoint 归一正确', api.mt.config().endpoint, 'https://x.test/v1/chat/completions');

    fire(sb, 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&fmt=json3', FIX4);
    const cues = api.cues();
    ok('抓取到 4 句', cues.length === 4, 'cues=' + cues.length);
    const s = await waitIdle(api);

    ok('4 句全部有译文', cues.every((c) => c.trans && c.trans.indexOf('译:') === 0),
      JSON.stringify(cues.map((c) => c.trans)));
    eq('只发 1 次请求（4 句一批）', s.reqs, 1);
    eq('done 计 4', s.done, 4);
    eq('无失败', s.fail, 0);
    eq('译文与原文逐句对应', cues[0].trans, '译:' + cues[0].text);
    eq('空密钥不发 Authorization', tp.calls[0].headers.Authorization, undefined);
    eq('请求地址正确', tp.calls[0].url, 'https://x.test/v1/chat/completions');
    eq('请求带 model', tp.calls[0].model, 'm1');
    ok('缓存已落盘', sb.box.localStorage._map.size === 1, 'keys=' + sb.box.localStorage._map.size);
    const ck = Array.from(sb.box.localStorage._map.keys())[0];
    eq('缓存键含视频与语言', ck, 'ysub:v2:dQw4w9WgXcQ|en|简体中文|m1|id');
  }

  /* ---------------- 8. 重看不发请求 ---------------- */
  console.log('8. 重看同一视频：请求数 0');
  {
    const storage = mkStorage();
    const sb1 = mkBox({ storage });
    sb1.api.mt.configure({ baseUrl: 'https://x.test/v1', model: 'm1' });
    sb1.api.mt.setTransport(mkTransport());
    fire(sb1, 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&fmt=json3', FIX4);
    const s1 = await waitIdle(sb1.api);
    eq('首次请求 1 次', s1.reqs, 1);

    const sb2 = mkBox({ storage });
    const tp2 = mkTransport();
    sb2.api.mt.configure({ baseUrl: 'https://x.test/v1', model: 'm1' });
    sb2.api.mt.setTransport(tp2);
    fire(sb2, 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&fmt=json3', FIX4);
    const s2 = await waitIdle(sb2.api);
    eq('第二次请求 0 次', s2.reqs, 0);
    eq('第二次缓存命中 4', s2.hits, 4);
    ok('第二次译文来自缓存', sb2.api.cues().every((c) => c.trans && c.trans.indexOf('译:') === 0));
  }

  /* ---------------- 9. 有密钥时发 Bearer ---------------- */
  console.log('9. 密钥头');
  {
    const sb = mkBox();
    const tp = mkTransport();
    sb.api.mt.configure({ baseUrl: 'https://x.test/v1', model: 'm1', key: 'sk-abc' });
    sb.api.mt.setTransport(tp);
    fire(sb, 'https://www.youtube.com/api/timedtext?v=AAA&lang=en&fmt=json3', FIX4);
    await waitIdle(sb.api);
    eq('带 Bearer', tp.calls[0].headers.Authorization, 'Bearer sk-abc');
    eq('config 不回显密钥', sb.api.mt.config().key, undefined);
    eq('config 只报 hasKey', sb.api.mt.config().hasKey, true);
  }

  /* ---------------- 10. 乱格式 → 单条重试 ---------------- */
  console.log('10. 乱格式：单条重试兜底');
  {
    const sb = mkBox();
    let n = 0;
    const tp = mkTransport((j) => {
      n++;
      if (n === 1) return { status: 200, text: JSON.stringify({ choices: [{ message: { content: '抱歉，我无法完成' } }] }) };
      const user = j.messages[1].content;
      const m = /\[\[(\d+)\]\]\n([^\n]*)/.exec(user);
      return { status: 200, text: JSON.stringify({ choices: [{ message: { content: '[[0]]\n单条:' + m[2] } }] }) };
    });
    sb.api.mt.configure({ baseUrl: 'https://x.test/v1', model: 'm1', retry: 1 });
    sb.api.mt.setTransport(tp);
    fire(sb, 'https://www.youtube.com/api/timedtext?v=BBB&lang=en&fmt=json3', FIX4);
    const s = await waitIdle(sb.api);
    ok('4 句仍全部译出', sb.api.cues().every((c) => c.trans && c.trans.indexOf('单条:') === 0),
      JSON.stringify(sb.api.cues().map((c) => c.trans)));
    ok('记录了格式失败', s.parseFail >= 1, 'parseFail=' + s.parseFail);
    eq('请求数 = 1 批 + 4 单条', s.reqs, 5);
  }

  /* ---------------- 11. 500 熔断 ---------------- */
  console.log('11. 500 熔断停止');
  {
    const sb = mkBox();
    const tp = mkTransport(() => ({ status: 500, text: 'boom' }));
    sb.api.mt.configure({ baseUrl: 'https://x.test/v1', model: 'm1' });
    sb.api.mt.setTransport(tp);
    fire(sb, 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&fmt=json3', FIX59);
    const s = await waitIdle(sb.api);
    eq('已停止', s.stopped, true);
    eq('错误归类为 server', s.lastError && s.lastError.kind, 'server');
    ok('请求数受限（熔断后不再打）', s.reqs <= 6, 'reqs=' + s.reqs);
    ok('全部未译', sb.api.cues().every((c) => !c.trans));
  }

  /* ---------------- 12. 超时归类 ---------------- */
  console.log('12. 超时');
  {
    const sb = mkBox();
    const tp = mkTransport(() => Promise.reject(Object.assign(new Error('timeout'), { kind: 'timeout' })));
    sb.api.mt.configure({ baseUrl: 'https://x.test/v1', model: 'm1' });
    sb.api.mt.setTransport(tp);
    fire(sb, 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&fmt=json3', FIX59);
    const s = await waitIdle(sb.api);
    eq('已停止', s.stopped, true);
    eq('错误归类为 timeout', s.lastError && s.lastError.kind, 'timeout');
  }

  /* ---------------- 13. 优先级：从播放点开始 ---------------- */
  console.log('13. 优先级：先译播放点附近');
  {
    const sb = mkBox();
    const tp = mkTransport();
    sb.api.mt.configure({ baseUrl: 'https://x.test/v1', model: 'm1', items: 6 });
    sb.api.mt.setTransport(tp);
    sb.video.currentTime = 30;
    sb.api.render();                                  // 让渲染层绑定 video
    fire(sb, 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&fmt=json3', FIX59);
    await waitIdle(sb.api);
    const cues = sb.api.cues();
    let idx = cues.findIndex((c) => c.st >= 29);
    if (idx < 0) idx = 0;
    const firstText = (/\[\[0\]\]\n([^\n]*)/.exec(tp.calls[0].user) || [])[1];
    eq('第一批首句 = 播放点那句', firstText, cues[idx].text);
    ok('并非从第 0 句开始', firstText !== cues[0].text);
    eq('59 句全部译出', cues.filter((c) => c.trans).length, cues.length);
  }

  /* ---------------- 14. 换视频后旧结果不写回 ---------------- */
  console.log('14. 换代保护');
  {
    const sb = mkBox();
    const resolvers = [];
    sb.api.mt.configure({ baseUrl: 'https://x.test/v1', model: 'm1' });
    sb.api.mt.setTransport(() => new Promise((res) => resolvers.push(res)));

    fire(sb, 'https://www.youtube.com/api/timedtext?v=VIDA&lang=en&fmt=json3', FIX4);
    await sleep(20);
    ok('视频 A 已发请求', resolvers.length >= 1, 'n=' + resolvers.length);

    fire(sb, 'https://www.youtube.com/api/timedtext?v=VIDB&lang=en&fmt=json3', FIX4);
    await sleep(20);
    const beforeB = sb.api.cues().map((c) => c.trans);
    ok('视频 B 初始无译文', beforeB.every((t) => !t), JSON.stringify(beforeB));

    resolvers[0]({ status: 200, text: JSON.stringify({ choices: [{ message: { content: '[[0]]\n旧视频译文' } }] }) });
    await sleep(30);
    ok('旧请求结果未写回新视频', sb.api.cues().every((c) => !c.trans),
      JSON.stringify(sb.api.cues().map((c) => c.trans)));
    eq('视频 id 已切换', sb.api.state.videoId, 'VIDB');
  }

  /* ---------------- 15. 不翻的情形 ---------------- */
  console.log('15. 不该翻译的情形');
  {
    const sb = mkBox();
    const tp = mkTransport();
    sb.api.mt.configure({ baseUrl: 'https://x.test/v1', model: 'm1' });
    sb.api.mt.setTransport(tp);
    fire(sb, 'https://www.youtube.com/api/timedtext?v=ZH1&lang=zh-Hans&fmt=json3', FIX4);
    await waitIdle(sb.api);
    eq('源语言已是中文 → 零请求', tp.calls.length, 0);

    const sb2 = mkBox();
    const tp2 = mkTransport();
    sb2.api.mt.configure({ baseUrl: '', model: 'm1' });
    sb2.api.mt.setTransport(tp2);
    fire(sb2, 'https://www.youtube.com/api/timedtext?v=NO1&lang=en&fmt=json3', FIX4);
    await waitIdle(sb2.api);
    eq('未配置地址 → 零请求', tp2.calls.length, 0);

    const sb3 = mkBox();
    const tp3 = mkTransport();
    sb3.api.mt.configure({ baseUrl: 'https://x.test/v1', model: 'm1' });
    sb3.api.mt.setTransport(tp3);
    // 带 tlang 且无 pot：degraded 轨，不再二次翻译
    fire(sb3, 'https://www.youtube.com/api/timedtext?v=DG1&lang=en&tlang=zh-Hans&fmt=json3', FIX4);
    await waitIdle(sb3.api);
    eq('degraded 译轨 → 零请求', tp3.calls.length, 0);
  }

  /* ---------------- 16. 缓存容量与清理 ---------------- */
  console.log('16. 缓存容量与清理');
  {
    const storage = mkStorage();
    const sb = mkBox({ storage });
    sb.api.mt.configure({ baseUrl: 'https://x.test/v1', model: 'm1' });
    sb.api.mt.setTransport(mkTransport());
    fire(sb, 'https://www.youtube.com/api/timedtext?v=CAP1&lang=en&fmt=json3', FIX4);
    await waitIdle(sb.api);
    eq('缓存 1 个视频', storage._map.size, 1);
    const n = sb.api.mt.clearCache();
    eq('清理返回删除数', n, 1);
    eq('清理后为空', storage._map.size, 0);
  }

  /* ---------------- 17. 纯文本模式 ---------------- */
  console.log('17. 纯文本模式');
  {
    const sb = mkBox();
    const tp = mkTransport((j) => {
      const lines = j.messages[1].content.split('\n').filter(Boolean).map((x) => 'P:' + x);
      return { status: 200, text: JSON.stringify({ choices: [{ message: { content: lines.join('\n') } }] }) };
    });
    sb.api.mt.configure({ baseUrl: 'https://x.test/v1', model: 'm1', promptMode: 'plain', items: 2 });
    sb.api.mt.setTransport(tp);
    fire(sb, 'https://www.youtube.com/api/timedtext?v=PL1&lang=en&fmt=json3', FIX4);
    await waitIdle(sb.api);
    ok('纯文本模式 4 句全译', sb.api.cues().every((c) => c.trans && c.trans.indexOf('P:') === 0),
      JSON.stringify(sb.api.cues().map((c) => c.trans)));
    ok('纯文本请求不含编号', tp.calls[0].user.indexOf('[[') === -1);
    eq('按 items=2 分批 → 2 次请求', tp.calls.length, 2);
  }

  /* ---------------- 18. 重复文本只译一次 ---------------- */
  console.log('18. 重复文本去重');
  {
    const FIXDUP = JSON.stringify({ events: [
      { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: 'Same line' }] },
      { tStartMs: 3000, dDurationMs: 2000, segs: [{ utf8: 'Other line' }] },
      { tStartMs: 6000, dDurationMs: 2000, segs: [{ utf8: 'Same line' }] },
    ] });
    const sb = mkBox();
    const tp = mkTransport();
    sb.api.mt.configure({ baseUrl: 'https://x.test/v1', model: 'm1' });
    sb.api.mt.setTransport(tp);
    fire(sb, 'https://www.youtube.com/api/timedtext?v=DUP1&lang=en&fmt=json3', FIXDUP);
    const s = await waitIdle(sb.api);
    const cs = sb.api.cues();
    eq('3 句', cs.length, 3);
    eq('只发 1 次请求', s.reqs, 1);
    eq('重复句只出现在请求里一次', (tp.calls[0].user.match(/Same line/g) || []).length, 1);
    ok('3 句全部有译文', cs.every((c) => c.trans), JSON.stringify(cs.map((c) => c.trans)));
    eq('重复句译文一致', cs[0].trans, cs[2].trans);
    eq('done 计 3 句', s.done, 3);
  }

  /* ---------------- 19. 熔断后可手动重试 ---------------- */
  console.log('19. 熔断后重试');
  {
    const sb = mkBox();
    let broken = true;
    const tp = mkTransport(() => (broken ? { status: 500, text: 'boom' } : null));
    sb.api.mt.configure({ baseUrl: 'https://x.test/v1', model: 'm1' });
    sb.api.mt.setTransport(tp);
    fire(sb, 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&fmt=json3', FIX59);
    const s1 = await waitIdle(sb.api);
    eq('先熔断', s1.stopped, true);
    eq('零译文', sb.api.cues().filter((c) => c.trans).length, 0);

    broken = false;
    sb.api.mt.retry();
    const s2 = await waitIdle(sb.api);
    eq('重试后恢复', s2.stopped, false);
    eq('重试后全部译出', sb.api.cues().filter((c) => c.trans).length, sb.api.cues().length);
    eq('pending 清空', s2.pending, 0);
  }

  /* ---------------- 20. GM 持久化 ---------------- */
  console.log('20. GM 持久化');
  {
    const saved = {};
    const sb = mkBox({ gmSet: (k, v) => { saved[k] = v; } });
    sb.api.mt.configure({ baseUrl: 'https://y.test/v1', model: 'gm-model' });
    ok('写入 GM 存储', typeof saved['ysub.mt'] === 'string', JSON.stringify(Object.keys(saved)));
    ok('存储内容含 model', (saved['ysub.mt'] || '').indexOf('gm-model') > -1);

    const sb2 = mkBox({ gmGet: (k, d) => (k === 'ysub.mt' ? saved['ysub.mt'] : d) });
    eq('启动时读回地址', sb2.api.mt.config().baseUrl, 'https://y.test/v1');
    eq('启动时读回模型', sb2.api.mt.config().model, 'gm-model');
  }

  /* ---------------- 21. 失败批次自动回填（不等手动重试） ---------------- */
  console.log('21. 失败批次自动回填');
  {
    const sb = mkBox();
    let n = 0;
    const tp = mkTransport(() => {
      n++;
      return n === 1 ? { status: 429, text: 'slow down' } : null;
    });
    sb.api.mt.configure({ baseUrl: 'https://x.test/v1', model: 'm1', items: 6 });
    sb.api.mt.setTransport(tp);
    fire(sb, 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&fmt=json3', FIX59);
    const s = await waitIdle(sb.api, 6000);
    const cues = sb.api.cues();
    eq('未熔断', s.stopped, false);
    eq('失败句已回填并全部译出', cues.filter((c) => c.trans).length, cues.length);
    ok('确实先失败过一次', s.fail >= 1, 'fail=' + s.fail);
    ok('请求数只多一批', s.reqs <= Math.ceil(cues.length / 6) + 1, 'reqs=' + s.reqs);
  }

  /* ---------------- 22. 换视频时旧请求失败不误触发熔断 ---------------- */
  console.log('22. 换视频 abort 不计入新熔断');
  {
    const sb = mkBox();
    const pending = [];
    sb.api.mt.configure({ baseUrl: 'https://x.test/v1', model: 'm1' });
    sb.api.mt.setTransport(() => new Promise((res, rej) => pending.push(rej)));
    fire(sb, 'https://www.youtube.com/api/timedtext?v=OLDV&lang=en&fmt=json3', FIX4);
    await sleep(20);
    ok('旧视频已发请求', pending.length >= 1, 'n=' + pending.length);

    fire(sb, 'https://www.youtube.com/api/timedtext?v=NEWV&lang=en&fmt=json3', FIX4);
    await sleep(10);
    for (const rej of pending.slice()) {
      rej(Object.assign(new Error('abort'), { kind: 'network' }));
    }
    await sleep(40);
    const s = sb.api.mt.stats();
    eq('新视频未被旧请求拉熔断', s.stopped, false);
    eq('视频已切换', sb.api.state.videoId, 'NEWV');
  }

  /* ---------------- 汇总 ---------------- */
  console.log('\n' + '='.repeat(46));
  if (fails.length) {
    console.log('失败项：');
    fails.forEach((f) => console.log('  - ' + f));
    console.log('\n通过 ' + pass + ' / 失败 ' + fails.length);
    process.exit(1);
  }
  console.log('Step 3 翻译层：通过 ' + pass + ' / 失败 0');
})();

/* Step 4 断言：设置面板的纯函数层（字段表/归一/往返/导入导出/测试连接）。
 * 不建 DOM：面板的 DOM 行为由 tests/live.js --settings 在真实浏览器里验。 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'yt-sub.user.js'), 'utf8');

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
    constructor() { this.responseType = ''; this.responseText = ''; this.listeners = {}; }
    open() {}
    send() {}
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    emit(t) { (this.listeners[t] || []).forEach((fn) => fn.call(this)); }
  };
}

function mkBox(opts) {
  const o = opts || {};
  const gm = new Map();
  const box = {
    window: {},
    document: {
      querySelector: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
      readyState: 'complete',
      getElementById: () => null,
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, textContent: '' }),
      head: null,
      documentElement: null,
      body: null,
    },
    location: {
      hostname: 'www.youtube.com',
      href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      origin: 'https://www.youtube.com',
    },
    navigator: {},
    localStorage: mkStorage(),
    console: { log: () => {}, error: console.error, warn: () => {} },
    URL,
    URLSearchParams,
    AbortController,
    XMLHttpRequest: mkXHR(),
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    getComputedStyle: () => ({ position: 'relative' }),
    fetch: () => Promise.reject(new Error('offline')),
    GM_getValue: (k, d) => (gm.has(k) ? gm.get(k) : d),
    GM_setValue: (k, v) => { gm.set(k, v); },
    GM_registerMenuCommand: () => {},
  };
  box.window.window = box.window;
  box.window.addEventListener = () => {};
  box.window.removeEventListener = () => {};
  box.window.fetch = box.fetch;
  box.globalThis = box;
  vm.createContext(box);
  vm.runInContext(SRC, box, { filename: 'yt-sub.user.js' });
  return { api: box.window.__YSUB__, core: box.window.__YSUB_CORE__, box, gm };
}

const sb = mkBox();
const api = sb.api;
if (!api || !api.settings) {
  console.error('FATAL: 未导出 __YSUB__.settings');
  process.exit(1);
}
const S = api.settings;
const C = api.core;
const CFG = api.config;

/* ---------------- 1. 字段表完整性（无死键 / 无遗漏） ---------------- */
console.log('1. 字段表');
{
  const mtKeys = Object.keys(CFG.mt);
  const fieldKeys = S.fields.map((f) => f.k);
  eq('CFG.mt 键数', mtKeys.length, 14);
  eq('字段表 = mt 键 + autoEnableCC', S.fields.length, mtKeys.length + 1);
  const missing = mtKeys.filter((k) => fieldKeys.indexOf(k) < 0);
  eq('每个 mt 键都有输入框', missing.length, 0);
  const dead = S.fields.filter((f) => !f.top && !Object.prototype.hasOwnProperty.call(CFG.mt, f.k)).map((f) => f.k);
  eq('没有指向不存在键的死字段', dead.length, 0);
  eq('键无重复', new Set(fieldKeys).size, fieldKeys.length);
  eq('每个字段有中文标签', S.fields.every((f) => typeof f.label === 'string' && f.label.length > 0), true);
  eq('每个字段有分组', S.fields.every((f) => ['model', 'mt', 'beh', 'adv'].indexOf(f.group) >= 0), true);
  eq('每种控件类型都实现', S.fields.every((f) => ['text', 'password', 'num', 'bool', 'select'].indexOf(f.kind) >= 0), true);
  const numFields = S.fields.filter((f) => f.kind === 'num');
  eq('数字字段都有上下界', numFields.every((f) => Number.isFinite(f.min) && Number.isFinite(f.max) && f.min <= f.max), true);
  eq('默认值都在界内', numFields.every((f) => CFG.mt[f.k] >= f.min && CFG.mt[f.k] <= f.max), true);
}

/* ---------------- 2. 数值/枚举/文本归一 ---------------- */
console.log('2. 输入归一');
{
  const cur = CFG.mt.items;
  eq('空串保持原值', S.coerce('items', ''), cur);
  eq('纯空格保持原值', S.coerce('items', '   '), cur);
  eq('下界夹取', S.coerce('items', '0'), 2);
  eq('上界夹取', S.coerce('items', '999'), 40);
  eq('非数字保持原值', S.coerce('items', 'abc'), cur);
  eq('0 是合法值（上文条数）', S.coerce('context', '0'), 0);
  eq('0 是合法值（重试次数）', S.coerce('retry', '0'), 0);
  eq('超大超时被夹到 120000', S.coerce('timeout', '1e9'), 120000);
  eq('小数取整', S.coerce('chars', '1200.6'), 1201);
  eq('两侧空格忽略', S.coerce('concurrency', ' 3 '), 3);
  eq('枚举合法值保留', S.coerce('promptMode', 'plain'), 'plain');
  eq('枚举非法值回落默认', S.coerce('promptMode', 'weird'), 'id');
  eq('布尔 false', S.coerce('enabled', false), false);
  eq('布尔任意真值', S.coerce('enabled', 'x'), true);
  eq('文本去首尾空格', S.coerce('baseUrl', '  https://a.com/v1  '), 'https://a.com/v1');
  eq('未知键返回 null', S.coerce('nope', '1'), null);
}

/* ---------------- 3. patchOf 分组 ---------------- */
console.log('3. 表单 → 补丁');
{
  const p1 = S.patchOf({ baseUrl: 'https://a.com/v1' });
  eq('mt 键进 mt 组', p1.mt.baseUrl, 'https://a.com/v1');
  eq('mt 组不含 top 键', Object.prototype.hasOwnProperty.call(p1.mt, 'autoEnableCC'), false);
  const p2 = S.patchOf({ autoEnableCC: false });
  eq('顶层键进 top 组', p2.top.autoEnableCC, false);
  eq('top 组不含 mt 键', Object.keys(p2.mt).length, 0);
  const p3 = S.patchOf({ bogus: 1 });
  eq('未知键被丢弃（mt）', Object.keys(p3.mt).length, 0);
  eq('未知键被丢弃（top）', Object.keys(p3.top).length, 0);
  const all = {};
  S.fields.forEach((f) => { all[f.k] = CFG.mt[f.k]; });
  const p4 = S.patchOf(all);
  eq('全字段 → 14 个 mt 键', Object.keys(p4.mt).length, 14);
  eq('全字段 → 1 个 top 键', Object.keys(p4.top).length, 1);
}

/* ---------------- 4. 往返一致（读→写→读） ---------------- */
console.log('4. 往返一致');
{
  const vals = S.valuesOf(CFG.mt, CFG);
  eq('valuesOf 覆盖所有字段', Object.keys(vals).length, S.fields.length);
  const p = S.patchOf(vals);
  const bad = [];
  for (const f of S.fields) {
    const want = f.top ? CFG.autoEnableCC : CFG.mt[f.k];
    const got = f.top ? p.top[f.k] : p.mt[f.k];
    if (String(got) !== String(want)) bad.push(f.k + ':' + fmt(want) + '→' + fmt(got));
  }
  eq('15 项读写往返一致', bad.length, 0);
  ok('不一致明细', bad.length === 0, bad.join(', '));
}

/* ---------------- 5. 地址预览 ---------------- */
console.log('5. 地址预览');
{
  eq('空地址不可用', S.endpointInfo('').ok, false);
  eq('空地址有提示', S.endpointInfo('').msg.indexOf('未填') === 0, true);
  const a = S.endpointInfo('abc');
  eq('裸单词判无效', a.ok, false);
  ok('裸单词提示主机名', a.msg.indexOf('主机名') >= 0, a.msg);
  eq('只有协议头判无效', S.endpointInfo('http://').ok, false);
  eq('超长判无效', S.endpointInfo('https://a.com/' + 'x'.repeat(500)).ok, false);
  const b = S.endpointInfo('https://index-translate.bilibili.com/v1');
  eq('bilibili 端点归一', b.url, 'https://index-translate.bilibili.com/v1/chat/completions');
  eq('bilibili 端点可用', b.ok, true);
  const c = S.endpointInfo('127.0.0.1:11434');
  eq('本地地址补协议', c.url, 'http://127.0.0.1:11434/v1/chat/completions');
  eq('本地地址可用', c.ok, true);
  eq('localhost 可用', S.endpointInfo('localhost:8000/v1').ok, true);
  const d = S.endpointInfo('https://a.com /v1');
  eq('含空格仍可用', d.ok, true);
  ok('含空格有说明', d.msg.indexOf('空格') >= 0, d.msg);
  const e = S.endpointInfo('http://192.168.1.5:8080');
  eq('内网 IP 可用', e.ok, true);
  ok('明文 HTTP 有说明', e.msg.indexOf('明文') >= 0, e.msg);
  eq('已是完整端点不重复追加', S.endpointInfo('https://a.com/v1/chat/completions').url, 'https://a.com/v1/chat/completions');
  eq('core 也暴露 endpointInfo', typeof C.endpointInfo, 'function');
}

/* ---------------- 6. 导出 / 导入 ---------------- */
console.log('6. 导出导入');
{
  const txt = S.exportConfig();
  let j = null;
  try { j = JSON.parse(txt); } catch (e) { j = null; }
  ok('导出是合法 JSON', !!j);
  eq('导出含 mt', !!(j && j.mt), true);
  eq('导出含 autoEnableCC', typeof (j && j.autoEnableCC), 'boolean');
  eq('导出含全部 14 键', Object.keys(j.mt).length, 14);

  const r1 = S.parseConfig(txt);
  eq('导入自家导出成功', r1.ok, true);
  eq('导入识别 15 项', Object.keys(r1.vals).length, 15);

  eq('坏 JSON 被拒', S.parseConfig('{bad').ok, false);
  eq('数组被拒', S.parseConfig('[]').ok, false);
  eq('空对象被拒', S.parseConfig('{}').ok, false);
  eq('空字符串被拒', S.parseConfig('').ok, false);

  const r2 = S.parseConfig('{"items":6,"context":0}');
  eq('兼容裸 mt 段', r2.ok, true);
  eq('裸 mt 段识别 2 项', Object.keys(r2.vals).length, 2);
  eq('导入 0 值不被丢', r2.vals.context, 0);

  const r3 = S.parseConfig('{"mt":{"items":9999,"bogus":1}}');
  const p3 = S.patchOf(r3.vals);
  eq('导入越界值被夹取', p3.mt.items, 40);
  eq('导入未知键被忽略', Object.prototype.hasOwnProperty.call(p3.mt, 'bogus'), false);

  const r4 = S.parseConfig('{"autoEnableCC":false}');
  eq('只导顶层开关也认', r4.ok, true);
  eq('顶层开关值正确', S.patchOf(r4.vals).top.autoEnableCC, false);
}

/* ---------------- 7. 生效与持久化 ---------------- */
console.log('7. 生效与持久化');
{
  api.mt.configure({ context: 0 });
  eq('configure 接受 0', CFG.mt.context, 0);
  api.mt.configure({ retry: 0 });
  eq('configure 接受 retry 0', CFG.mt.retry, 0);
  api.mt.configure({ items: 999 });
  eq('configure 越界夹取', CFG.mt.items, 40);
  api.mt.configure({ items: 12, retry: 2, context: 2 });
  eq('恢复默认 items', CFG.mt.items, 12);
  api.mt.configure({ bogus: 1 });
  eq('configure 不新增键', Object.prototype.hasOwnProperty.call(CFG.mt, 'bogus'), false);
  api.mt.configure({ baseUrl: 'https://a.com/v1' });
  eq('configure 后 endpoint 立即可用', api.mt.endpoint(), 'https://a.com/v1/chat/completions');
  ok('configure 写入 GM 存储', sb.gm.has('ysub.mt'), [...sb.gm.keys()].join(','));
  const saved = JSON.parse(sb.gm.get('ysub.mt'));
  eq('存储里是新地址', saved.baseUrl, 'https://a.com/v1');
}

/* ---------------- 8. 测试连接（假 transport） ---------------- */
console.log('8. 测试连接');
(async () => {
  const mkT = (handler) => {
    const calls = [];
    const fn = (url, headers, body) => {
      const j = JSON.parse(body);
      calls.push({ url, headers, body: j, sys: j.messages[0].content, user: j.messages[1].content });
      return handler(j, calls.length);
    };
    fn.calls = calls;
    return fn;
  };

  {
    const t = mkT(() => Promise.resolve({
      status: 200,
      text: JSON.stringify({ choices: [{ message: { content: '[[0]]\n你好' } }] }),
    }));
    api.mt.setTransport(t);
    const r = await S.testConn({ baseUrl: 'https://a.com/v1', model: 'm', promptMode: 'id', timeout: 5000 });
    eq('成功判 ok', r.ok, true);
    eq('回显状态码', r.status, 200);
    ok('回显译文', r.msg.indexOf('你好') >= 0, r.msg);
    eq('请求打到归一后的端点', t.calls[0].url, 'https://a.com/v1/chat/completions');
    eq('请求体只发 1 条', t.calls[0].body.messages[1].content.indexOf('[[0]]') >= 0, true);
    eq('测试用当前表单模型名', t.calls[0].body.model, 'm');
    eq('temperature 为 0', t.calls[0].body.temperature, 0);
  }
  {
    const t = mkT(() => Promise.resolve({ status: 401, text: '{"error":{"message":"bad key"}}' }));
    api.mt.setTransport(t);
    const r = await S.testConn({ baseUrl: 'https://a.com/v1', key: 'k', timeout: 5000 });
    eq('401 判失败', r.ok, false);
    ok('401 提示密钥', r.msg.indexOf('密钥') >= 0, r.msg);
    ok('401 带服务端原文', r.msg.indexOf('bad key') >= 0, r.msg);
    eq('有密钥才发 Authorization', t.calls[0].headers.Authorization, 'Bearer k');
  }
  {
    const t = mkT(() => Promise.resolve({ status: 404, text: '' }));
    api.mt.setTransport(t);
    const r = await S.testConn({ baseUrl: 'https://a.com/v1', timeout: 5000 });
    eq('404 判失败', r.ok, false);
    ok('404 提示地址', r.msg.indexOf('404') >= 0, r.msg);
  }
  {
    const t = mkT(() => Promise.reject(Object.assign(new Error('timeout'), { kind: 'timeout' })));
    api.mt.setTransport(t);
    const r = await S.testConn({ baseUrl: 'https://a.com/v1', timeout: 5000 });
    eq('超时判失败', r.ok, false);
    ok('超时提示超时', r.msg.indexOf('超时') >= 0, r.msg);
  }
  {
    const t = mkT(() => Promise.resolve({ status: 200, text: JSON.stringify({ choices: [{ message: { content: '随便说说' } }] }) }));
    api.mt.setTransport(t);
    const r = await S.testConn({ baseUrl: 'https://a.com/v1', timeout: 5000 });
    eq('解析不出编号判失败', r.ok, false);
    ok('提示切协议模式', r.msg.indexOf('协议模式') >= 0, r.msg);
  }
  {
    const t = mkT(() => Promise.resolve({ status: 200, text: '' }));
    api.mt.setTransport(t);
    const r = await S.testConn({ baseUrl: 'https://a.com/v1', timeout: 5000 });
    eq('空响应判失败', r.ok, false);
  }
  {
    const t = mkT(() => Promise.resolve({ status: 200, text: '{"choices":[{"message":{"content":"你好"}}]}' }));
    api.mt.setTransport(t);
    const r = await S.testConn({ baseUrl: 'https://a.com/v1', promptMode: 'plain', timeout: 5000 });
    eq('纯文本模式成功', r.ok, true);
    eq('纯文本模式不带编号行', t.calls[0].body.messages[1].content, 'Hello');
    eq('纯文本模式系统提示要求逐行', t.calls[0].sys.indexOf('逐行') >= 0, true);
  }
  {
    const t = mkT(() => Promise.resolve({ status: 200, text: '{"choices":[{"message":{"content":"[[0]]\\n你好"}}]}' }));
    api.mt.setTransport(t);
    const r = await S.testConn({ baseUrl: 'abc', timeout: 5000 });
    eq('非法地址直接失败', r.ok, false);
    eq('非法地址不发请求', t.calls.length, 0);
  }
  {
    api.mt.setTransport(null);
    const t = mkT(() => Promise.resolve({ status: 200, text: '{"choices":[{"message":{"content":"[[0]]\\n你好"}}]}' }));
    api.mt.setTransport(t);
    const r = await S.testConn({ baseUrl: '', timeout: 5000 });
    eq('空地址直接失败', r.ok, false);
    eq('空地址不发请求', t.calls.length, 0);
  }

  /* ---------------- 9. 面板未开时的 API 安全性 ---------------- */
  console.log('9. 面板 API');
  {
    eq('isOpen 初始 false', S.isOpen(), false);
    eq('未开面板 close 不抛错', (() => { try { S.close(); return 'ok'; } catch (e) { return 'throw'; } })(), 'ok');
    eq('无 body 时 open 返回 false', S.open(), false);
    eq('readValues 无 DOM 返回空对象', Object.keys(S.readValues()).length, 0);
    eq('refill 无 DOM 不抛错', (() => { try { S.refill(); return 'ok'; } catch (e) { return 'throw'; } })(), 'ok');
  }

  /* ---------------- 10. 顶层开关持久化 ---------------- */
  console.log('10. 顶层开关');
  {
    S.apply({ mt: {}, top: { autoEnableCC: false } });
    eq('CFG 立即生效', CFG.autoEnableCC, false);
    ok('写入 ysub.cfg', sb.gm.has('ysub.cfg'), [...sb.gm.keys()].join(','));
    eq('存储值正确', JSON.parse(sb.gm.get('ysub.cfg')).autoEnableCC, false);
    eq('空 mt 组不触发队列', api.mt.stats().reqs, 0);
    S.apply({ mt: {}, top: { autoEnableCC: true } });
    eq('可改回 true', CFG.autoEnableCC, true);
  }

  /* ---------------- 11. 保存即生效（队列重跑） ---------------- */
  console.log('11. 保存即生效');
  {
    const b = mkBox();
    const calls = [];
    b.api.mt.configure({ baseUrl: 'https://a.test/v1', items: 4, retry: 0, concurrency: 1 });
    b.api.mt.setTransport((url) => {
      calls.push(url);
      return Promise.resolve({ status: 200, text: '{"choices":[{"message":{"content":"格式不对"}}]}' });
    });
    b.api.state.cues = [
      { st: 1, en: 2, text: 'alpha' },
      { st: 3, en: 4, text: 'beta' },
    ];
    const waitIdle = async () => {
      for (let i = 0; i < 100; i++) {
        const s = b.api.mt.stats();
        if (!s.running && s.pending === 0) return s;
        await new Promise((r) => setTimeout(r, 10));
      }
      return b.api.mt.stats();
    };
    b.api.mt.retry();
    await waitIdle();
    ok('retry 后确实发了请求', calls.length > 0, calls.length);
    ok('先打到旧地址', calls.length > 0 && calls[0].indexOf('a.test') > 0, calls[0]);
    eq('两句都失败未写回', b.api.state.cues.filter((c) => c.trans).length, 0);
    const before = calls.length;
    b.api.mt.configure({ baseUrl: 'https://b.test/v1' });      // 等价于面板「保存」
    await waitIdle();
    ok('保存后自动重跑队列', calls.length > before, before + '→' + calls.length);
    ok('新请求走新地址', calls[calls.length - 1].indexOf('b.test') > 0, calls[calls.length - 1]);
  }

  console.log('\n==============================================');
  console.log('Step 4 设置面板：通过 ' + pass + ' / 失败 ' + fails.length);
  if (fails.length) {
    console.log('\n失败项：');
    fails.forEach((f) => console.log('  - ' + f));
    process.exitCode = 1;
  }
})();

/* Step 1 集成断言：在 vm 沙箱里模拟 YouTube 页面，用假 XHR/fetch 验证劫持、去重与 tlang 策略。 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'yt-sub.user.js'), 'utf8');
const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'auto_en.json3'), 'utf8');

const TT_URL = 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&kind=asr&fmt=json3';
const TL_URL = TT_URL + '&tlang=zh-Hans';

function makeXHRClass() {
  return class FakeXHR {
    constructor() {
      this.responseType = '';
      this.responseText = '';
      this.listeners = {};
      this.method = '';
      this.url = '';
      this.opened = false;
      this.sent = false;
    }
    open(m, u) { this.method = m; this.url = u; this.opened = true; }
    send() { this.sent = true; }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    emit(type) { (this.listeners[type] || []).forEach((fn) => fn.call(this)); }
  };
}

function makeSandbox(opts) {
  const o = opts || {};
  const XHR = makeXHRClass();
  const box = {
    window: {},
    document: { querySelector: () => null, addEventListener: () => {}, readyState: 'complete' },
    location: {
      hostname: 'www.youtube.com',
      href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      origin: 'https://www.youtube.com',
    },
    navigator: {},
    console: o.quiet ? { log: () => {}, error: console.error, warn: () => {} } : console,
    URL,
    URLSearchParams,
    AbortController,
    XMLHttpRequest: XHR,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    // Step 2 渲染层在无播放器的页面上应为惰性：只提供最小桩，mount() 会因找不到宿主而返回 false
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    getComputedStyle: () => ({ position: 'relative' }),
    fetch: o.fetch || (() => Promise.reject(new Error('offline'))),
  };
  box.window.window = box.window;
  box.window.addEventListener = () => {};
  box.window.fetch = box.fetch;
  box.globalThis = box;
  vm.createContext(box);
  vm.runInContext(SRC, box, { filename: 'yt-sub.user.js' });
  box.fetch = box.window.fetch;   // 浏览器里 window.fetch === fetch，脚本内部自取同样会走劫持
  return { api: box.window.__YSUB__, XHR, box };
}

function fire(sb, url, body) {
  const x = new sb.XHR();
  x.open('GET', url);
  x.send();
  x.responseText = body;
  x.emit('load');
  return x;
}

let pass = 0;
let fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail ? '  → ' + detail : '')); }
}

(async () => {
  console.log('1. 安装');
  const sb = makeSandbox();
  const api = sb.api;
  ok('hook 标记已写入', sb.box.window.__YSUB_HOOK__ === api.version, String(sb.box.window.__YSUB_HOOK__));
  ok('API 已导出', !!api);
  ok('boot 在 youtube 域执行（videoId 已解析）', api.state.videoId === 'dQw4w9WgXcQ', api.state.videoId);

  console.log('\n2. XHR 劫持');
  const x = new sb.XHR();
  x.open('GET', TT_URL);
  ok('open 不改原行为', x.method === 'GET' && x.url === TT_URL && x.opened);
  ok('记录 URL 供劫持判断', x.__ysubUrl === TT_URL);
  x.send();
  ok('send 不改原行为', x.sent);
  x.responseText = FIXTURE;
  x.emit('load');
  ok('捕获到字幕', api.cues().length === 4, 'cues=' + api.cues().length);
  ok('响应计数 +1', api.stats().responses === 1, String(api.stats().responses));
  ok('解析计数 +1', api.stats().parsed === 1);
  ok('语言识别为 en', api.state.lang === 'en', api.state.lang);
  ok('videoId 来自 URL', api.state.videoId === 'dQw4w9WgXcQ');
  ok('降级标记为 false', api.capture().degraded === false);
  ok('capture 记录 videoId', api.capture().videoId === 'dQw4w9WgXcQ');

  console.log('\n3. 重复响应去重');
  fire(sb, TT_URL, FIXTURE);
  ok('同 URL 同长度不重复解析', api.stats().parsed === 1, 'parsed=' + api.stats().parsed);
  ok('响应仍计数', api.stats().responses === 2);

  console.log('\n4. 无关请求不误抓');
  fire(sb, 'https://www.youtube.com/youtubei/v1/player?key=x', '{"events":[]}');
  ok('非 timedtext 不计数', api.stats().responses === 2, 'responses=' + api.stats().responses);

  console.log('\n5. fetch 劫持');
  const body2 = FIXTURE.replace('"Let us begin."', '"Second video line."');
  const makeRes = (txt) => ({ clone: () => ({ text: () => Promise.resolve(txt) }) });
  const fetchStub = () => Promise.resolve(makeRes(body2));
  const sb2 = makeSandbox({ fetch: fetchStub, quiet: true });
  await sb2.box.window.fetch(TT_URL);
  await new Promise((r) => setTimeout(r, 20));
  ok('fetch 响应被捕获', sb2.api.stats().responses === 1, 'responses=' + sb2.api.stats().responses);
  ok('fetch 路径同样产出 4 句', sb2.api.cues().length === 4, 'cues=' + sb2.api.cues().length);
  ok('fetch 路径文本正确', (sb2.api.cues()[3] || {}).text === 'Second video line.', (sb2.api.cues()[3] || {}).text);
  ok('fetch 仍返回 Promise', sb2.box.window.fetch(TT_URL) instanceof Promise);

  console.log('\n6. tlang 轨策略（无 pot 不空跑）');
  const sb3 = makeSandbox({ quiet: true });
  const a3 = sb3.api;
  fire(sb3, TL_URL, FIXTURE);
  ok('tlang 轨仍可暂存（4 句）', a3.cues().length === 4);
  ok('无 pot 时不发起重取', a3.stats().refetch === 0, 'refetch=' + a3.stats().refetch);
  ok('记录跳过次数', a3.stats().refetchSkipped === 1, 'skipped=' + a3.stats().refetchSkipped);
  ok('标记 degraded', a3.capture().degraded === true);
  ok('未误记失败', a3.stats().refetchFail === 0);

  fire(sb3, TT_URL, FIXTURE);
  ok('原文轨到达后覆盖 tlang 结果', a3.capture().url === TT_URL && a3.capture().degraded === false);
  fire(sb3, TL_URL, FIXTURE);
  ok('后续 tlang 不覆盖原文轨', a3.capture().url === TT_URL);
  ok('记录忽略次数', a3.stats().tlangIgnored === 1, 'ignored=' + a3.stats().tlangIgnored);

  console.log('\n7. 空体与坏包（真实网络特征：无 pot → 200 空体）');
  const sb4 = makeSandbox({ quiet: true });
  fire(sb4, TT_URL, '');
  ok('空体不产生字幕', sb4.api.cues().length === 0);
  ok('空体单独计数（不混入 rejected）', sb4.api.stats().emptyBody === 1, 'emptyBody=' + sb4.api.stats().emptyBody);
  ok('空体不进入解析', sb4.api.stats().rejected === 0, 'rejected=' + sb4.api.stats().rejected);
  fire(sb4, TT_URL, '<html>429</html>');
  ok('非 JSON 不崩且计入 rejected', sb4.api.stats().rejected === 1, 'rejected=' + sb4.api.stats().rejected);
  ok('非 JSON 不影响已有字幕', sb4.api.cues().length === 0);

  console.log('\n8. 真实样本回归（真机捕获的 dQw4w9WgXcQ ASR 轨）');
  const REAL = fs.readFileSync(path.join(__dirname, 'fixtures', 'real-dQw4w9WgXcQ-en-manual.json3'), 'utf8');
  const REAL_URL = 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&caps=asr&pot=REALPOT&fmt=json3';
  const sb5 = makeSandbox({ quiet: true });
  fire(sb5, REAL_URL, REAL);
  const rc = sb5.api.cues();
  ok('61 事件 → 59 句', rc.length === 59, 'cues=' + rc.length);
  ok('首句与真机一致', rc[0].text === "♪ We're no strangers to love ♪", rc[0].text);
  ok('丢弃 [♪♪♪] 纯符号行', rc[0].st === 18.64, String(rc[0].st));
  ok('无非法区间', rc.every((c) => c.en > c.st && c.st >= 0));
  ok('无相邻重叠', rc.every((c, i) => i === 0 || c.st >= rc[i - 1].en - 0.002));
  ok('换行已转空格', rc[1].text === "♪ You know the rules and so do I ♪", rc[1].text);
  ok('记录 pot', sb5.api.capture().info.pot === 'REALPOT');
  ok('ASR 轨 kind 为空（caps=asr 但无 kind 参数）', sb5.api.capture().info.kind === '', JSON.stringify(sb5.api.capture().info.kind));

  console.log('\n9. 有 pot 时重取原文轨（并验证不被自己的劫持重复计数）');
  const sb6 = makeSandbox({ quiet: true, fetch: () => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(REAL), clone: () => ({ text: () => Promise.resolve(REAL) }) }) });
  fire(sb6, TT_URL + '&pot=POT123&tlang=zh-Hans', REAL);
  ok('有 pot 时立刻发起重取', sb6.api.stats().refetch === 1, 'refetch=' + sb6.api.stats().refetch);
  ok('未记为跳过', sb6.api.stats().refetchSkipped === 0);
  await new Promise((r) => setTimeout(r, 60));
  ok('自取请求不被自身劫持重复计数', sb6.api.stats().responses === 1, 'responses=' + sb6.api.stats().responses);
  ok('重取成功后 degraded 复位', sb6.api.capture().degraded === false);
  ok('capture.via 标记为 refetch', sb6.api.capture().via === 'refetch', sb6.api.capture().via);
  ok('重取结果句数正确', sb6.api.cues().length === 59, 'cues=' + sb6.api.cues().length);
  ok('重取未记失败', sb6.api.stats().refetchFail === 0);

  console.log('\n10. 人工轨样本回归（真机捕获的 fLeJJPxua3E 人工 CC）');
  const MAN = fs.readFileSync(path.join(__dirname, 'fixtures', 'real-fLeJJPxua3E-en-manual.json3'), 'utf8');
  const sb7 = makeSandbox({ quiet: true });
  fire(sb7, 'https://www.youtube.com/api/timedtext?v=fLeJJPxua3E&caps=asr&pot=MPOT&fmt=json3', MAN);
  const mc = sb7.api.cues();
  ok('27 事件 → 27 句（人工轨无重叠可并）', mc.length === 27, 'cues=' + mc.length);
  ok('软换行转空格', mc[1].text === 'your success is dependent upon how you use the 24.', mc[1].text);
  ok('保留人工轨标点', mc[3].text.indexOf('Oprah Winfrey,') > -1 && mc[3].text.indexOf('Buffett.') > -1, mc[3].text);
  ok('保留 SPEAKER 前缀（决策：有信息量，不清洗）', mc[0].text.startsWith('SPEAKER:'), mc[0].text);
  ok('无非法区间', mc.every((c) => c.en > c.st && c.st >= 0));
  ok('无相邻重叠', mc.every((c, i) => i === 0 || c.st >= mc[i - 1].en - 0.002));
  ok('最长句 ≤ 80 字', Math.max(...mc.map((c) => c.text.length)) <= 80, String(Math.max(...mc.map((c) => c.text.length))));
  ok('capture 标记非 degraded', sb7.api.capture().degraded === false);

  console.log('\n11. 非拉丁人工轨（阿拉伯语，验证实体解码与 CJK 判定不越界）');
  const AR = fs.readFileSync(path.join(__dirname, 'fixtures', 'real-fLeJJPxua3E-aa-manual.json3'), 'utf8');
  const sb8 = makeSandbox({ quiet: true });
  fire(sb8, 'https://www.youtube.com/api/timedtext?v=fLeJJPxua3E&lang=aa&caps=asr&pot=APOT&fmt=json3', AR);
  const ac = sb8.api.cues();
  ok('32 事件 → 32 句', ac.length === 32, 'cues=' + ac.length);
  ok('阿拉伯文原样保留', ac[0].text === 'اذا كنت تملك ٢٤ ساعة في اليوم', ac[0].text);
  ok('阿拉伯-印度数字未被破坏', ac[0].text.indexOf('٢٤') > -1);
  ok('aa 不按 CJK 处理（仍以空格分词）', ac[0].text.indexOf(' ') > -1);
  ok('lang 记录为 aa', sb8.api.state.lang === 'aa', sb8.api.state.lang);

  console.log('\n' + '='.repeat(46));
  console.log(`通过 ${pass} / 失败 ${fail}`);
  if (fail) process.exit(1);
})();

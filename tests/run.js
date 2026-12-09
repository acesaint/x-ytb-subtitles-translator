/* Step 1 离线断言：把 userscript 放进 vm 沙箱，只测纯函数层，不触网、不碰 DOM。 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'yt-sub.user.js'), 'utf8');

const sandbox = {
  window: {},
  document: { querySelector: () => null, addEventListener: () => {}, readyState: 'loading' },
  location: { hostname: 'example.com', href: 'https://example.com/', origin: 'https://example.com' },
  navigator: {},
  console,
  URL,
  URLSearchParams,
  AbortController,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  fetch: () => Promise.reject(new Error('offline')),
};
sandbox.window.window = sandbox.window;
sandbox.globalThis = sandbox;

vm.createContext(sandbox);
vm.runInContext(SRC, sandbox, { filename: 'yt-sub.user.js' });

const api = sandbox.window.__YSUB__;
if (!api) {
  console.error('FATAL: 脚本未导出 __YSUB__（可能加载即抛错）');
  process.exit(1);
}
const C = api.core;

const readJson = (n) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', n), 'utf8'));

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) {
    pass++;
    console.log('  ✓ ' + name);
  } else {
    fail++;
    failures.push(name + (detail ? '  → ' + detail : ''));
    console.log('  ✗ ' + name + (detail ? '  → ' + detail : ''));
  }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), 'got ' + JSON.stringify(actual) + ', want ' + JSON.stringify(expected));
}
function near(name, actual, expected, tol) {
  ok(name, Math.abs(actual - expected) <= (tol || 0.001), 'got ' + actual + ', want ' + expected);
}
function section(t) { console.log('\n' + t); }

/* ---------- 1. 基础解析 ---------- */
section('1. 解析与转义');
eq('非法输入返回 null', C.parseTimedText('not json'), null);
eq('无 events 返回 null', C.parseTimedText('{"foo":1}'), null);
eq('正常输入返回数组', C.parseTimedText('{"events":[{"tStartMs":0}]}').length, 1);
eq('单次转义', C.decodeEntities('a&amp;b'), 'a&b');
eq('双重转义', C.decodeEntities('we&amp;#39;re'), "we're");
eq('nbsp 与数字实体', C.decodeEntities('a&nbsp;&#160;&#x41;'), 'a  A');

/* ---------- 2. URL 元信息 ---------- */
section('2. URL 元信息');
const ttUrl = 'https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&kind=asr&fmt=json3&pot=abc123&expire=1799999999&signature=XYZ';
const li = C.extractLabel(ttUrl);
eq('videoId', li.videoId, 'dQw4w9WgXcQ');
eq('baseLang', li.baseLang, 'en');
eq('kind=asr', li.kind, 'asr');
eq('无 tlang 时为空', li.tlang, '');
const lt = C.extractLabel(ttUrl + '&tlang=zh-Hans');
eq('tlang 识别', lt.tlang, 'zh-Hans');
eq('含 tlang 时 lang 取原文', lt.lang, 'en');
eq('相对 URL 不抛错', C.extractLabel('/api/timedtext?v=abc&lang=ja').lang, 'ja');
const noPotUrl = ttUrl.replace('&pot=abc123', '');
eq('无 pot 时 pot 为空', C.extractLabel(noPotUrl).pot, '');
eq('有 pot 时记录 pot', C.extractLabel(ttUrl).pot, 'abc123');

/* ---------- 3. 净化 ---------- */
section('3. 净化（fixture: auto_en）');
const en = readJson('auto_en.json3');
const items = C.normalizeEvents(en.events);
eq('事件数 10 → 有效 6（去 aAppend/空/环境音）', items.length, 6);
eq('首条合并 segs', items[0].text, 'Hey guys,');
eq('换行转空格', items[1].text, 'welcome back');
eq('实体解码', items[2].text, "today we're going to");
eq('无环境音残留', items.some((i) => /\[Music\]|>>/.test(i.text)), false);
eq('无空文本', items.some((i) => !i.text.trim()), false);
ok('按时间升序', items.every((it, i) => i === 0 || it.st >= items[i - 1].st));
ok('全部字段为有限数', items.every((it) => Number.isFinite(it.st) && Number.isFinite(it.en)));

/* ---------- 4. 合并成句 ---------- */
section('4. 合并成句（重叠才并）');
const cues = C.toCues(en.events, 'en');
eq('6 → 4 句', cues.length, 4);
eq('第 1 句', cues[0].text, 'Hey guys, welcome back');
near('第 1 句起点', cues[0].st, 0);
near('第 1 句终点取重叠较大者', cues[0].en, 3.4);
eq('第 2 句', cues[1].text, "today we're going to build a");
near('第 2 句终点', cues[1].en, 8.5);
eq('相邻不重叠不合并', cues[2].text, 'Okay.');
eq('末句', cues[3].text, 'Let us begin.');
ok('无 end > 下一条 start', cues.every((c, i) => !cues[i + 1] || c.en <= cues[i + 1].st + 1e-9));
ok('每条 end > start', cues.every((c) => c.en > c.st));

section('5. CJK 不加空格（fixture: manual_zh）');
const zh = readJson('manual_zh.json3');
const zc = C.toCues(zh.events, 'zh-Hans');
eq('3 句（重叠合并 + 零时长补足）', zc.length, 3);
eq('中文拼接无空格', zc[0].text, '我们今天开始吧');
near('零时长按 minDur 补足', zc[2].en - zc[2].st, 0.3, 1e-9);
ok('CJK 判定', C.isCJK('zh-Hans') && C.isCJK('ja') && !C.isCJK('en'));

section('6. 时间修正');
const raw = [
  { st: 0, en: 5, text: 'A' },
  { st: 1, en: 2, text: 'BB' },
];
const fixed = C.fixTiming(JSON.parse(JSON.stringify(raw)), 0.3);
ok('超长 end 截到下一句前', fixed[0].en <= 1 - 0.0001);
ok('截断后仍 end > start', fixed[0].en > fixed[0].st);
const tiny = C.fixTiming([{ st: 3, en: 3, text: 'x' }], 0.4);
near('零时长补 minDur', tiny[0].en, 3.4);

const noMerge = C.mergeCues([{ st: 0, en: 5, text: 'AAAA' }, { st: 1, en: 2, text: 'BBBB' }], { maxChars: 6 });
eq('超 maxChars 不合并', noMerge.length, 2);
const dup = C.mergeCues([{ st: 0, en: 1, text: 'Same' }, { st: 0.5, en: 1.5, text: 'Same' }], {});
eq('重复文本不重复拼接', dup.length, 1);
eq('重复文本取较晚终点', dup[0].en, 1.5);
eq('重复文本内容不变', dup[0].text, 'Same');

const grow = C.mergeCues([{ st: 0, en: 2, text: 'hello wor' }, { st: 1, en: 3, text: 'hello world' }], {});
eq('ASR 滚动轨合并为 1 条', grow.length, 1);
eq('滚动轨取延长后的文本', grow[0].text, 'hello world');
eq('滚动轨终点取较晚者', grow[0].en, 3);

const dupStart = C.dedupeStarts([{ st: 1, en: 2, text: '短' }, { st: 1, en: 2.5, text: '更长的一句' }]);
eq('同起点只留一条', dupStart.length, 1);
eq('同起点留更长的文本', dupStart[0].text, '更长的一句');
const dupStart2 = C.dedupeStarts([{ st: 1, en: 2, text: '更长的一句' }, { st: 1, en: 2.5, text: '短' }]);
eq('同起点保留原条并延长终点', dupStart2[0].en, 2.5);
const dupFlow = C.toCues([
  { tStartMs: 1000, dDurationMs: 1000, segs: [{ utf8: 'A' }] },
  { tStartMs: 1000, dDurationMs: 3000, segs: [{ utf8: 'B longer' }] },
], 'en');
eq('同起点经全流程后仍 1 条', dupFlow.length, 1);
ok('同起点不产生 en > next.st', dupFlow.every((c, i) => !dupFlow[i + 1] || c.en <= dupFlow[i + 1].st));

/* ---------- 7. 切批 ---------- */
section('7. 切批');
const mk = (n, len) => Array.from({ length: n }, (_, i) => ({ st: i, en: i + 1, text: 'x'.repeat(len) }));
const batches = C.chunkCues(mk(30, 10), { items: 12, chars: 1200 });
eq('30 条 → 12/12/6', batches.map((b) => b.length), [12, 12, 6]);
eq('总数守恒', batches.reduce((a, b) => a + b.length, 0), 30);
ok('顺序守恒', batches.flat().every((c, i) => c.st === i));
ok('条数上限生效', batches.every((b) => b.length <= 12));
const big = C.chunkCues(mk(5, 300), { items: 12, chars: 500 });
eq('单条超预算时独立成批', big.length, 5);
eq('空输入不产生空批', C.chunkCues([], {}).length, 0);

/* ---------- 8. 播放定位 ---------- */
section('8. 播放定位（二分）');
const scan = [{ st: 0, en: 1 }, { st: 1, en: 2 }, { st: 5, en: 6 }];
eq('t=0.5 → 0', C.syncIndex(scan, 0.5), 0);
eq('t=1.0 边界归后一条', C.syncIndex(scan, 1.0), 1);
eq('t=5.5 → 2', C.syncIndex(scan, 5.5), 2);
eq('t=6.1 宽限内仍显示', C.syncIndex(scan, 6.1), 2);
eq('t=6.5 超宽限隐藏', C.syncIndex(scan, 6.5), -1);
eq('t=-1 返回 -1', C.syncIndex(scan, -1), -1);
eq('空表返回 -1', C.syncIndex([], 1), -1);
eq('t 超过末条宽限返回 -1', C.syncIndex(scan, 999), -1);

/* ---------- 9. 页面 ID ---------- */
section('9. 页面 videoId');
eq('watch', C.pageVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10'), 'dQw4w9WgXcQ');
eq('shorts', C.pageVideoId('https://www.youtube.com/shorts/abc123XYZ_-'), 'abc123XYZ_-');
eq('live', C.pageVideoId('https://www.youtube.com/live/abc123XYZ_-?feature=share'), 'abc123XYZ_-');
eq('embed', C.pageVideoId('https://www.youtube-nocookie.com/embed/abc123XYZ_-'), 'abc123XYZ_-');
eq('youtu.be', C.pageVideoId('https://youtu.be/abc123XYZ_-?t=3'), 'abc123XYZ_-');
eq('首页无 ID', C.pageVideoId('https://www.youtube.com/'), '');

/* ---------- 10. 调试 API ---------- */
section('10. 调试 API');
ok('版本是语义化三段式', /^\d+\.\d+\.\d+$/.test(api.version), api.version);
{
  // 发版时最容易漏的一处：脚本头 @version 与运行时 VERSION 各改一次，漏一个就出现"装的是新的、报的是旧的"
  const headVer = (SRC.match(/^\/\/\s*@version\s+(\S+)/m) || [])[1];
  eq('脚本头 @version 与运行时 VERSION 一致', headVer, api.version);
  const dl = (SRC.match(/^\/\/\s*@downloadURL\s+(\S+)/m) || [])[1] || '';
  const up = (SRC.match(/^\/\/\s*@updateURL\s+(\S+)/m) || [])[1] || '';
  ok('@downloadURL 指向 .user.js', /\/yt-sub\.user\.js$/.test(dl), dl);
  eq('@updateURL 与 @downloadURL 同址', up, dl);
}
ok('dump 可序列化', typeof api.dump() === 'string' && api.dump().includes('"cues"'));
ok('stats 是副本', api.stats() !== api.state.stats);
ok('capture 初始为空', api.capture() === null);

/* ---------- 汇总 ---------- */
console.log('\n' + '='.repeat(46));
console.log(`通过 ${pass} / 失败 ${fail}`);
if (fail) {
  console.log('\n失败项：');
  failures.forEach((f) => console.log('  - ' + f));
  process.exit(1);
}
console.log('Step 1 纯函数层：全部通过');

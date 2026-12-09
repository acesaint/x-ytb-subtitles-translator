/* Step 2 渲染层离线断言：用最小 DOM 桩验证注入、双行、同步、藏原生、广告/切视频自愈。 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { makePage, addPlayer } = require('./dom');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'yt-sub.user.js'), 'utf8');

let pass = 0;
const fails = [];
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fails.push(name + (extra ? '  → ' + extra : '')); console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}
function fmt(v) {
  try { return JSON.stringify(v); } catch (e) { return String(v); }
}
function eq(name, got, want) {
  ok(name, got === want, 'got ' + fmt(got) + ', want ' + fmt(want));
}

function boot(page) {
  vm.createContext(page.box);
  vm.runInContext(SRC, page.box, { filename: 'yt-sub.user.js' });
  return page.box.window.__YSUB__;
}

console.log('\n1. 注入与藏原生');
{
  const page = makePage();
  const api = boot(page);
  ok('启动后已注册一帧（rAF 循环在跑）', page.pending() === 1, 'pending=' + page.pending());
  ok('无播放器时不崩', api.view().errors === 0);
  ok('无播放器时未挂载', api.view().mounted === false);

  const { player, video } = addPlayer(page);
  page.runFrames(1);
  const ov = page.doc.getElementById('ysub-overlay');
  ok('覆盖层已创建', !!ov);
  ok('覆盖层父节点是 #movie_player', ov && ov.parentElement === player);
  eq('宿主被设为定位上下文', player.style.position, 'relative');
  eq('初始不显示', ov.getAttribute('data-show'), '0');
  // 没抓到字幕前不能藏原生 CC，否则解析失败时用户连 YouTube 字幕都没了
  eq('无字幕时不藏原生', page.doc.documentElement.getAttribute('data-ysub'), null);

  const style = page.doc.getElementById('ysub-style');
  ok('样式表已注入', !!style);
  ok('藏原生字幕规则存在', style.textContent.indexOf('html[data-ysub="on"] .caption-window{display:none!important}') > -1);
  ok('覆盖层 pointer-events:none', style.textContent.indexOf('pointer-events:none') > -1);

  eq('字号按 495px 高换算', ov.style.fontSize, '19px');
  eq('底边距来自 CFG', ov.style.bottom, '2.5%');
  eq('宽度来自 CFG', ov.style.width, '88%');

  const orig = page.doc.getElementById('ysub-orig');
  const trans = page.doc.getElementById('ysub-trans');
  eq('原文行 dir=auto', orig.getAttribute('dir'), 'auto');
  eq('译文行 dir=auto', trans.getAttribute('dir'), 'auto');
  eq('译文行初始隐藏', trans.hasAttribute('hidden'), true);
  api.state.cues = [{ st: 0, en: 5, text: 'A' }];
  video.currentTime = 1;
  api.render();
  eq('拿到字幕后才接管原生', page.doc.documentElement.getAttribute('data-ysub'), 'on');
  ok('无字幕时不报错', api.view().errors === 0);
}

console.log('\n2. 时间同步（二分命中 / 空档隐藏 / 容差）');
{
  const page = makePage();
  const api = boot(page);
  const { video } = addPlayer(page);
  api.state.cues = [
    { st: 1, en: 3, text: 'Hello' },
    { st: 3.5, en: 6, text: 'World' },
  ];
  video.currentTime = 1.5;
  eq('命中第 1 句', api.render(), 0);
  const ov = page.doc.getElementById('ysub-overlay');
  const orig = page.doc.getElementById('ysub-orig');
  eq('显示原文', orig.textContent, 'Hello');
  eq('置为可见', ov.getAttribute('data-show'), '1');

  video.currentTime = 4;
  eq('命中第 2 句', api.render(), 1);
  eq('文本切换', orig.textContent, 'World');

  video.currentTime = 2.95;
  eq('句尾容差内仍显示上句', api.render(), 0);

  video.currentTime = 3.3;
  eq('空档隐藏', api.render(), -1);
  eq('空档时 opacity 关掉', ov.getAttribute('data-show'), '0');

  video.currentTime = 100;
  eq('超出末尾隐藏', api.render(), -1);

  video.currentTime = 0;
  eq('开头无字幕', api.render(), -1);
}

console.log('\n3. 幂等：索引不变不碰 DOM');
{
  const page = makePage();
  const api = boot(page);
  const { video } = addPlayer(page);
  api.state.cues = [{ st: 0, en: 5, text: 'A' }];
  video.currentTime = 1;
  api.render();
  const p1 = api.view().paints;
  api.render();
  api.render();
  eq('同一句重复渲染不增绘制次数', api.view().paints, p1);
}

console.log('\n4. 双行与三种模式');
{
  const page = makePage();
  const api = boot(page);
  const { video } = addPlayer(page);
  api.state.cues = [{ st: 0, en: 5, text: 'Hello', trans: '你好' }];
  video.currentTime = 1;
  api.render();
  const orig = page.doc.getElementById('ysub-orig');
  const trans = page.doc.getElementById('ysub-trans');
  eq('双语：原文可见', orig.textContent, 'Hello');
  eq('双语：译文可见', trans.textContent, '你好');
  eq('双语：译文行不隐藏', trans.hasAttribute('hidden'), false);

  api.setMode('orig');
  eq('仅原文：译文行隐藏', trans.hasAttribute('hidden'), true);
  eq('仅原文：原文仍在', orig.textContent, 'Hello');

  api.setMode('trans');
  eq('仅译文：原文行隐藏', orig.hasAttribute('hidden'), true);
  eq('仅译文：译文可见', trans.textContent, '你好');

  api.state.cues = [{ st: 0, en: 5, text: 'OnlySrc' }];
  api.setMode('bilingual');
  api.render();
  eq('无译文时退回原文（不空屏）', orig.textContent, 'OnlySrc');
  eq('无译文时译文行隐藏', trans.hasAttribute('hidden'), true);
  eq('非法模式回落双语', api.setMode('xxx'), 'bilingual');
}

console.log('\n4b. 原地改译文后强制重绘（Step 3 写回译文的入口）');
{
  const page = makePage();
  const api = boot(page);
  const { video } = addPlayer(page);
  api.state.cues = [{ st: 0, en: 5, text: 'Hi' }];
  video.currentTime = 1;
  api.render();
  const trans = page.doc.getElementById('ysub-trans');
  eq('初始无译文', trans.hasAttribute('hidden'), true);

  api.state.cues[0].trans = '嗨';          // 原地改，数组引用不变
  api.invalidate();
  api.render();
  eq('强制重绘后译文出现', trans.textContent, '嗨');
  eq('译文行显示', trans.hasAttribute('hidden'), false);
}

console.log('\n5. 广告期隐藏');
{
  const page = makePage();
  const api = boot(page);
  const { player, video } = addPlayer(page);
  api.state.cues = [{ st: 0, en: 9, text: 'Line' }];
  video.currentTime = 1;
  api.render();
  const ov = page.doc.getElementById('ysub-overlay');
  eq('正常播放可见', ov.getAttribute('data-show'), '1');
  player.classList.add('ad-showing');
  api.render();
  eq('广告期隐藏', ov.getAttribute('data-show'), '0');
  player.classList.remove('ad-showing');
  api.render();
  eq('广告结束恢复', ov.getAttribute('data-show'), '1');
}

console.log('\n6. SPA 切视频：宿主被替换后自愈');
{
  const page = makePage();
  const api = boot(page);
  const first = addPlayer(page);
  api.state.cues = [{ st: 0, en: 9, text: 'Old' }];
  first.video.currentTime = 1;
  api.render();
  const ov = page.doc.getElementById('ysub-overlay');
  ok('挂在旧宿主', ov.parentElement === first.player);
  const remount0 = api.view().remounts;

  // 模拟 YouTube 换播放器：旧宿主连同旧 video 一起销毁，新的另起一套
  page.doc.body.removeChild(first.player);
  const next = addPlayer(page);
  api.state.cues = [{ st: 0, en: 9, text: 'New' }];
  next.video.currentTime = 2;
  api.render();

  ok('覆盖层迁到新宿主', ov.parentElement === next.player);
  ok('记一次重挂载', api.view().remounts > remount0, 'remounts=' + api.view().remounts);
  eq('新视频文本生效', page.doc.getElementById('ysub-orig').textContent, 'New');
  eq('旧文本未残留', page.doc.getElementById('ysub-orig').textContent.indexOf('Old'), -1);
}

console.log('\n7. 降级提示（YouTube 译轨）');
{
  const page = makePage();
  const api = boot(page);
  const { video } = addPlayer(page);
  api.state.cues = [{ st: 0, en: 9, text: 'X' }];
  video.currentTime = 1;
  api.state.capture = { degraded: true };
  api.render();
  const note = page.doc.getElementById('ysub-note');
  ok('提示文案非空', note.textContent.length > 0, note.textContent);
  eq('提示可见', note.hasAttribute('hidden'), false);
  api.state.capture = { degraded: false };
  api.render();
  eq('非降级时提示隐藏', note.hasAttribute('hidden'), true);
}

console.log('\n8. 开关：关闭即还原原生字幕');
{
  const page = makePage();
  const api = boot(page);
  const { video } = addPlayer(page);
  api.state.cues = [{ st: 0, en: 5, text: 'A' }];
  video.currentTime = 1;
  api.render();
  api.setEnabled(false);
  eq('关闭后 <html> 开关移除', page.doc.documentElement.getAttribute('data-ysub'), null);
  eq('关闭后覆盖层隐藏', page.doc.getElementById('ysub-overlay').getAttribute('data-show'), '0');
  eq('关闭后 rAF 停止', page.pending(), 0);
  api.setEnabled(true);
  eq('重开后开关恢复', page.doc.documentElement.getAttribute('data-ysub'), 'on');
  eq('重开后 rAF 恢复', page.pending(), 1);
}

console.log('\n9. 无视频页面不产生开销与异常');
{
  const page = makePage();
  const api = boot(page);
  page.runFrames(5);
  eq('未挂载', api.view().mounted, false);
  eq('无异常', api.view().errors, 0);
  ok('未注入样式（宿主不存在就不碰 DOM）', page.doc.getElementById('ysub-style') === null);
}

console.log('\n10. 控制条可见时抬高字幕（不压进度条）');
{
  const page = makePage();
  const api = boot(page);
  const { player, video } = addPlayer(page);
  const cb = page.doc.createElement('div');
  cb.className = 'ytp-chrome-bottom';
  cb.clientHeight = 59;
  cb.offsetHeight = 59;
  player.appendChild(cb);
  api.state.cues = [{ st: 0, en: 9, text: 'L' }];
  video.currentTime = 1;
  api.render();
  const ov = page.doc.getElementById('ysub-overlay');
  eq('控制条可见时抬到 59+6=65px', ov.style.bottom, '65px');

  cb.style.opacity = '0';
  for (let i = 0; i < 6; i++) api.render();
  eq('控制条隐藏时回到底边距', ov.style.bottom, '2.5%');

  cb.style.opacity = '1';
  for (let i = 0; i < 6; i++) api.render();
  eq('再次显示时重新抬高', ov.style.bottom, '65px');
  eq('抬高过程无异常', api.view().errors, 0);
}

console.log('\n' + '='.repeat(46));
if (fails.length) {
  console.log('失败项：');
  fails.forEach((f) => console.log('  - ' + f));
  process.exitCode = 1;
} else {
  console.log('Step 2 渲染层：通过 ' + pass + ' / 失败 0');
}

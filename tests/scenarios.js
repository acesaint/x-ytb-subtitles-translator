/**
 * scenarios.js —— Step 5 真机多场景验收
 *
 * 与 live.js 同一套零依赖 CDP 驱动，按"场景"组织，一次会话跑完：
 *   A 基线  B 剧场  C 全屏  D 广告模拟  E 内存/缓存  F 后台标签  G Shorts  H 冷启动
 *
 * 用法：node tests/scenarios.js [videoId] [--mt] [--only=A,C]
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = Number(process.env.CDP_PORT || 9342);
const SRC = fs.readFileSync(path.join(__dirname, '..', 'yt-sub.user.js'), 'utf8');
const argOf = (k) => {
  const a = process.argv.find((x) => x.indexOf('--' + k + '=') === 0);
  return a ? a.slice(k.length + 3) : '';
};
const MT_ON = process.argv.includes('--mt');
const SHOT = process.argv.includes('--shot');
const HEADFUL = process.argv.includes('--headful');   // 全屏 API 在无头下被拒，需要真窗口
const MT_URL = argOf('mt') || 'https://index-translate.bilibili.com/v1';
const MT_MODEL = argOf('mtmodel') || 'Index-Translate-35B-A3B';
const ONLY = (argOf('only') || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const WANT = (k) => !ONLY.length || ONLY.indexOf(k) >= 0;
const VIDEO = (process.argv[2] && !process.argv[2].startsWith('--')) ? process.argv[2] : 'dQw4w9WgXcQ';
const URL_ = `https://www.youtube.com/watch?v=${VIDEO}`;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[scen]', ...a);

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Set();
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message + ' (' + msg.error.code + ')'));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const h of this.handlers) { try { h(msg); } catch (e) { /* ignore */ } }
      }
    });
  }
  send(method, params, timeoutMs) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('CDP timeout: ' + method)); }
      }, timeoutMs || 30000);
    });
  }
  on(fn) { this.handlers.add(fn); }
  close() { try { this.ws.close(); } catch (e) { /* ignore */ } }
}

async function findPageTarget() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await r.json();
      const page = list.find((t) => t.type === 'page');
      if (page && page.webSocketDebuggerUrl) return page;
    } catch (e) { /* not ready */ }
    await sleep(250);
  }
  throw new Error('无法获取页面目标');
}

function launchChrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ysub-scen-'));
  const args = [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--remote-allow-origins=*',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-software-rasterizer',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
    '--window-size=1280,860',
    '--lang=en-US',
    '--disable-features=Translate,MediaRouter',
    `--user-agent=${UA}`,
    'about:blank',
  ];
  if (!HEADFUL) args.unshift('--headless=new');
  const proc = spawn(CHROME, args, { stdio: 'ignore' });
  return { proc, profile };
}

(async () => {
  const report = { video: VIDEO, startedAt: new Date().toISOString(), scenarios: {} };
  const { proc, profile } = launchChrome();
  let cdp;
  let mainTargetId = '';
  const pageErrors = [];

  const cleanup = () => {
    try { cdp && cdp.close(); } catch (e) { /* ignore */ }
    try { proc.kill('SIGKILL'); } catch (e) { /* ignore */ }
    setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ } }, 400);
  };

  try {
    const target = await findPageTarget();
    mainTargetId = target.id;
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', () => rej(new Error('WS 连接失败')), { once: true });
    });
    cdp = new CDP(ws);
    cdp.on((m) => {
      if (m.method === 'Runtime.exceptionThrown') {
        pageErrors.push(((m.params.exceptionDetails || {}).text || '').slice(0, 160));
      }
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');

    const ev = async (expr, awaitPromise, userGesture) => {
      const r = await cdp.send('Runtime.evaluate', {
        expression: expr, returnByValue: true, awaitPromise: !!awaitPromise, userGesture: !!userGesture,
      }, 25000);
      if (r.exceptionDetails) {
        return { __error: r.exceptionDetails.text + ' ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || '') };
      }
      return r.result.value;
    };

    const front = async () => { await cdp.send('Page.bringToFront').catch(() => {}); await sleep(300); };
    const clickCenter = async () => {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await cdp.send('Input.dispatchMouseEvent', { type, x: 420, y: 300, button: 'left', clickCount: 1 });
      }
      await sleep(120);
    };

    const pressKey = async (key, code, vk) => {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    };

    // 聚焦播放器（不用点击：点击会切换播放/暂停，污染后续测量）
    const focusPlayer = () => ev(`(() => {
      const p = document.getElementById('movie_player');
      if (!p) return 'no player';
      try { p.focus(); } catch (e) {}
      const v = document.querySelector('video');
      if (v) { v.muted = true; if (v.paused) { const r = v.play(); if (r && r.catch) r.catch(() => {}); } }
      return document.activeElement === p ? 'player' : (document.activeElement && document.activeElement.tagName);
    })()`);

    // 跳到有译文的那句并等一帧稳定，确保 data-show=1（否则量的是空 overlay）
    const seekCue = () => ev(`(async () => {
      const api = window.__YSUB__;
      const v = document.querySelector('video');
      const cs = api ? api.cues() : [];
      const idx = cs.findIndex((c) => c.trans);
      if (idx < 0 || !v) return { err: 'no cue', cues: cs.length };
      v.muted = true;
      v.currentTime = cs[idx].st + 0.35;
      if (v.paused) { const p = v.play(); if (p && p.catch) p.catch(() => {}); }
      await new Promise((r) => setTimeout(r, 750));
      const ov = document.getElementById('ysub-overlay');
      const t = document.getElementById('ysub-trans');
      const o = document.getElementById('ysub-orig');
      return {
        idx, show: ov && ov.getAttribute('data-show'),
        orig: o ? o.textContent.slice(0, 40) : null,
        trans: t ? t.textContent.slice(0, 40) : null,
        cueOrig: (cs[idx].text || '').slice(0, 40),
        match: !!(t && o && t.textContent === cs[idx].trans && o.textContent === cs[idx].text),
        t: Math.round(v.currentTime * 10) / 10,
      };
    })()`, true);

    const measure = (tag) => ev(`(() => {
      const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height), bottom: Math.round(b.bottom), right: Math.round(b.right) }; };
      const panel = document.getElementById('ysub-panel');
      const ov = document.getElementById('ysub-overlay');
      const cb = document.querySelector('.ytp-chrome-bottom');
      const pl = document.getElementById('movie_player');
      const pb = panel ? panel.getBoundingClientRect() : null;
      const ob = ov ? ov.getBoundingClientRect() : null;
      const cbb = cb ? cb.getBoundingClientRect() : null;
      return {
        tag: '${tag}',
        vw: window.innerWidth, vh: window.innerHeight,
        fsEl: document.fullscreenElement ? (document.fullscreenElement.id || document.fullscreenElement.tagName) : '',
        panel: r(panel), chrome: r(cb), overlay: r(ov), player: r(pl),
        panelParent: panel && panel.parentElement ? (panel.parentElement.id || panel.parentElement.tagName) : null,
        panelInFs: !!(panel && document.fullscreenElement && panel.parentElement === document.fullscreenElement),
        panelOverChrome: !!(pb && cbb && pb.bottom > cbb.top + 1),
        panelOverOverlay: !!(pb && ob && ob.width > 0 && pb.left < ob.right && pb.bottom > ob.top && pb.top < ob.bottom),
        show: ov ? ov.getAttribute('data-show') : null,
        vis: document.visibilityState,
        fsClass: !!(pl && pl.classList.contains('ytp-fullscreen')),
        theater: !!(pl && pl.classList.contains('ytp-large-width-mode')),
      };
    })()`);

    /* ---------- 启动 + 注入 ---------- */
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `Object.defineProperty(navigator,'webdriver',{get:()=>false});` });
    // 菜单桩：TM 的 GM_registerMenuCommand 在普通页面不存在，用桩验证"注册被调用且能开面板"
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.GM_registerMenuCommand=function(n,f){window.__YSUB_MENU__=n;window.__YSUB_MENU_FN__=f;};`,
    });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: SRC });
    if (MT_ON) {
      const cfg = JSON.stringify({ baseUrl: MT_URL, model: MT_MODEL, targetLang: '简体中文', promptMode: 'id' });
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `try{window.__YSUB__&&window.__YSUB__.mt.configure(${cfg});}catch(e){}`,
      });
    }

    const waitFor = async (expr, ms, label) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        if (await ev(expr)) return Date.now() - t0;
        await sleep(200);
      }
      log('等待超时：' + (label || expr));
      return -1;
    };

    await cdp.send('Page.navigate', { url: URL_ });
    report.mountMs = await waitFor('typeof window.__YSUB__ !== "undefined"', 15000, 'script mount');
    log('脚本挂载', report.mountMs, 'ms');

    await waitFor(`(() => { const v = document.querySelector('video'); return !!v && v.readyState >= 1 && v.duration > 0; })()`, 30000, 'player');
    await focusPlayer();

    const opt = await ev(`(() => {
      const p = document.getElementById('movie_player');
      if (!p) return 'no player';
      try { if (p.loadModule) p.loadModule('captions'); } catch (e) {}
      let list = [];
      try { list = p.getOption('captions','tracklist') || []; } catch (e) {}
      if (!list.length) return 'no tracklist';
      const t = list[0];
      try { p.setOption('captions','track',{ languageCode: t.languageCode, kind: t.kind, vss_id: t.vss_id }); return 'set ' + t.languageCode; } catch (e) { return 'err ' + String(e).slice(0, 50); }
    })()`);
    log('开字幕', opt);
    await waitFor('window.__YSUB__ && window.__YSUB__.cues().length > 0', 20000, 'cues');
    const cueTotal = await ev('window.__YSUB__ ? window.__YSUB__.cues().length : -1');
    log('字幕', cueTotal, '句');

    if (MT_ON) {
      for (let i = 0; i < 120; i++) {
        const s = await ev('window.__YSUB__.mt.stats()');
        if (s && !s.running && s.pending === 0) break;
        await sleep(500);
      }
      report.mt = await ev('window.__YSUB__.mt.stats()');
      report.coverage = await ev(`(() => { const c = window.__YSUB__.cues(); const n = c.filter(x => x.trans).length; return { total: c.length, translated: n }; })()`);
      log('翻译', JSON.stringify(report.mt), JSON.stringify(report.coverage));
    }

    /* ---------- A 基线 ---------- */
    if (WANT('A')) {
      const s = await seekCue();
      const m = await measure('A-baseline');
      report.scenarios.A = { seek: s, geo: m, render: await ev('window.__YSUB__.view()') };
      log('A 基线', JSON.stringify({ seek: s, show: m.show, chrome: m.chrome, overlay: m.overlay }));
    }

    /* ---------- B 剧场 ---------- */
    if (WANT('B')) {
      await front();
      await focusPlayer();
      await pressKey('t', 'KeyT', 84);
      await sleep(1400);
      const s = await seekCue();
      const m = await measure('B-theater');
      const base = report.scenarios.A && report.scenarios.A.geo;
      const out = { seek: s, geo: m, widened: base && m.player ? m.player.w > base.player.w + 40 : null };
      // 剧场下开面板：面板与字幕/控制条的关系
      await ev('window.__YSUB__.openSettings()');
      await sleep(600);
      out.panel = await measure('B-theater+panel');
      if (SHOT) {
        const sh = await cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(__dirname, '..', 'shot-theater-panel.png'), Buffer.from(sh.data, 'base64'));
      }
      await ev('window.__YSUB__.settings.close()');
      report.scenarios.B = out;
      log('B 剧场', JSON.stringify({ widened: out.widened, show: s.show, panelOverChrome: out.panel.panelOverChrome, panelOverOverlay: out.panel.panelOverOverlay }));
      await focusPlayer();
      await pressKey('t', 'KeyT', 84);
      await sleep(1000);
    }

    /* ---------- C 全屏 ---------- */
    if (WANT('C')) {
      await front();
      await clickCenter();                       // 真实点击给出用户激活，requestFullscreen 才可能被允许
      const fsTry = await ev(`(async () => {
        const p = document.getElementById('movie_player');
        if (!p) return 'no player';
        try { await p.requestFullscreen(); } catch (e) { return 'err ' + String(e.message).slice(0, 60); }
        return document.fullscreenElement ? 'ok' : 'none';
      })()`, true, true);
      if (fsTry !== 'ok') { await focusPlayer(); await pressKey('f', 'KeyF', 70); }
      await sleep(1800);
      const s = await seekCue();
      const m = await measure('C-fullscreen');
      const opened = await ev('window.__YSUB__.openSettings()');
      await sleep(700);
      const mp = await measure('C-fullscreen+panel');
      if (SHOT) {
        const sh = await cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(__dirname, '..', 'shot-fullscreen-panel.png'), Buffer.from(sh.data, 'base64'));
      }
      const escBefore = await ev('!!document.fullscreenElement || (document.getElementById("movie_player") || {}).classList.contains("ytp-fullscreen")');
      // ① 合成事件：只验我们的监听器（浏览器默认行为不会触发）
      await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await sleep(500);
      const escAfter = await ev('!!document.fullscreenElement || (document.getElementById("movie_player") || {}).classList.contains("ytp-fullscreen")');
      const panelGone = !(await ev('!!document.getElementById("ysub-panel")'));
      // ② 真实按键：验浏览器级行为（Esc 退全屏是否被我们的 preventDefault 拦住）
      await ev('window.__YSUB__.openSettings()');
      await sleep(500);
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
      await sleep(900);
      const realEsc = {
        panelGone: !(await ev('!!document.getElementById("ysub-panel")')),
        fsAfter: !!(await ev('!!document.fullscreenElement || (document.getElementById("movie_player") || {}).classList.contains("ytp-fullscreen")')),
        panelParent: await ev('(function(){var p=document.getElementById("ysub-panel");return p&&p.parentElement?(p.parentElement.id||p.parentElement.tagName):null;})()'),
      };
      if (!(await ev('!!document.getElementById("ysub-panel")'))) {
        // 已关闭则无需再处理
      } else {
        await ev('window.__YSUB__.settings.close()');
      }
      const back = await seekCue();
      report.scenarios.C = {
        seek: s, geo: m, opened, fsTry,
        panel: mp,
        esc: { fsBefore: escBefore, fsAfter: escAfter, panelGone, realEsc },
        restore: back,
      };
      log('C 全屏', JSON.stringify({
        fs: m.fsEl || m.fsClass, vw: m.vw, vh: m.vh, show: s.show,
        panelOverChrome: mp.panelOverChrome, panelOverOverlay: mp.panelOverOverlay,
        panelRect: mp.panel, chrome: mp.chrome,
        escClosed: panelGone, fsAfterEsc: escAfter, restoreShow: back.show,
      }));
      // 退出全屏
      await ev(`(async () => { if (document.fullscreenElement) { try { await document.exitFullscreen(); } catch (e) {} } return true; })()`, true);
      await pressKey('f', 'KeyF', 70).catch(() => {});
      await sleep(1200);
    }

    /* ---------- D 广告模拟 ---------- */
    if (WANT('D')) {
      await front();
      const s = await seekCue();
      const dbg = await ev(`(() => {
        const api = window.__YSUB__;
        const p = document.getElementById('movie_player');
        const ov = document.getElementById('ysub-overlay');
        return {
          hostId: api.view().host,
          overlayParentId: ov && ov.parentElement ? (ov.parentElement.id || ov.parentElement.tagName) : null,
          pClass: p ? p.className.slice(0, 60) : null,
          frames: api.view().frames,
          idx: api.view().idx,
          errors: api.view().errors,
          parentIsP: !!(ov && ov.parentElement === p),
          parentCls: ov && ov.parentElement ? ov.parentElement.className.slice(0, 60) : null,
          pAd: p.classList.contains('ad-showing'),
          ovCount: document.querySelectorAll('#ysub-overlay').length,
          ovs: Array.prototype.map.call(document.querySelectorAll('#ysub-overlay'), (o) => ({ show: o.getAttribute('data-show'), parent: o.parentElement ? (o.parentElement.id || o.parentElement.tagName) : null, conn: o.isConnected, html: (o.innerHTML || '').length })),
          pCount: document.querySelectorAll('#movie_player').length,
        };
      })()`);
      const rafProbe = await ev(`(async () => {
        const f0 = window.__YSUB__.view().frames;
        const rafOk = await Promise.race([
          new Promise((r) => requestAnimationFrame(() => r(true))),
          new Promise((r) => setTimeout(() => r(false), 1500)),
        ]);
        const f1 = window.__YSUB__.view().frames;
        const manual = window.__YSUB__.render();
        return { f0, f1, delta: f1 - f0, rafOk, vis: document.visibilityState, hidden: document.hidden, manualIdx: manual };
      })()`, true);
      const during = await ev(`(async () => {
        const p = document.getElementById('movie_player');
        p.classList.add('ad-showing');
        const samples = [];
        for (let i = 0; i < 4; i++) {
          await new Promise(r => setTimeout(r, 150));
          const ov = document.getElementById('ysub-overlay');
          const vw = window.__YSUB__.view();
          samples.push({ ms: (i + 1) * 150, show: ov && ov.getAttribute('data-show'), hasAd: p.classList.contains('ad-showing'), parentAd: ov && ov.parentElement ? ov.parentElement.classList.contains('ad-showing') : null, idx: vw.idx, err: vw.errors, vAd: vw.ad, hostConn: vw.hostConnected, hostIsParent: vw.hostIsParent, host: vw.host, mounted: vw.mounted, frames: vw.frames, enabled: vw.enabled, paused: document.querySelector('video') ? document.querySelector('video').paused : null, ct: document.querySelector('video') ? Math.round(document.querySelector('video').currentTime*10)/10 : null });
        }
        const ov = document.getElementById('ysub-overlay');
        return { show: ov && ov.getAttribute('data-show'), display: ov ? getComputedStyle(ov).display : null, op: ov ? getComputedStyle(ov).opacity : null, samples };
      })()`, true);
      const after = await ev(`(async () => {
        const p = document.getElementById('movie_player');
        p.classList.remove('ad-showing');
        await new Promise(r => setTimeout(r, 550));
        const ov = document.getElementById('ysub-overlay');
        const t = document.getElementById('ysub-trans');
        return { show: ov && ov.getAttribute('data-show'), display: ov ? getComputedStyle(ov).display : null, text: t ? t.textContent.slice(0, 30) : null };
      })()`, true);
      report.scenarios.D = { seek: s, dbg, rafProbe, during, after };
      log('D 广告模拟', JSON.stringify(report.scenarios.D));
    }

    /* ---------- E 内存 / 缓存 ---------- */
    if (WANT('E')) {
      const heap1 = await cdp.send('Runtime.getHeapUsage').catch(() => null);
      const st = await ev(`(() => {
        let bytes = 0, keys = 0, videos = 0;
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (!k || k.indexOf('ysub') !== 0) continue;
          keys++;
          bytes += k.length + (localStorage.getItem(k) || '').length;
          if (k.indexOf('ysub:v1:') === 0) videos++;
        }
        const c = window.__YSUB__.cues();
        return {
          lsKeys: keys, lsBytes: bytes, cacheVideos: videos,
          cues: c.length, withTrans: c.filter(x => x.trans).length,
          dupStarts: c.length - new Set(c.map(x => Math.round(x.st * 100))).size,
          remounts: window.__YSUB__.view().remounts,
          frames: window.__YSUB__.view().frames,
        };
      })()`);
      report.scenarios.E = { heapUsedKB: heap1 ? Math.round(heap1.usedSize / 1024) : null, ...st };
      log('E 内存', JSON.stringify(report.scenarios.E));
    }

    /* ---------- F 后台标签 ---------- */
    if (WANT('F')) {
      await front();
      const s = await seekCue();
      const before = await ev('window.__YSUB__.mt.stats()');
      const vBefore = await ev('document.querySelector("video").currentTime');
      const nt = await cdp.send('Target.createTarget', { url: 'about:blank' });
      await cdp.send('Target.activateTarget', { targetId: nt.targetId });
      await sleep(20000);
      await cdp.send('Target.activateTarget', { targetId: mainTargetId });
      await sleep(1600);
      const after = await ev('window.__YSUB__.mt.stats()');
      const vAfter = await ev('document.querySelector("video").currentTime');
      const shown = await ev(`(() => {
        const ov = document.getElementById('ysub-overlay');
        const t = document.getElementById('ysub-trans');
        const v = document.querySelector('video');
        return { show: ov && ov.getAttribute('data-show'), text: t ? t.textContent.slice(0, 30) : null, paused: v ? v.paused : null, t: v ? Math.round(v.currentTime * 10) / 10 : null };
      })()`);
      await cdp.send('Target.closeTarget', { targetId: nt.targetId }).catch(() => {});
      report.scenarios.F = {
        seekAt: s.t,
        reqsBefore: before.reqs, reqsAfter: after.reqs, dupReqs: after.reqs - before.reqs,
        advanced: Math.round(((vAfter || 0) - (vBefore || 0)) * 10) / 10,
        shown,
      };
      log('F 后台', JSON.stringify(report.scenarios.F));
    }

    /* ---------- G Shorts 冒烟 ---------- */
    if (WANT('G')) {
      const g = { tried: [] };
      await front();
      const targets = ['https://www.youtube.com/shorts/', 'https://www.youtube.com/shorts/5qap5aO4i9A'];
      for (const u of targets) {
        await cdp.send('Page.navigate', { url: u });
        const ok = await waitFor('typeof window.__YSUB__ !== "undefined"', 12000, 'shorts mount');
        await sleep(3000);
        const s = await ev(`(() => ({
          href: location.href.slice(0, 70),
          mounted: typeof window.__YSUB__ !== 'undefined',
          video: !!document.querySelector('video'),
          host: window.__YSUB__ ? window.__YSUB__.view().host : null,
          mounted0: window.__YSUB__ ? window.__YSUB__.view().mounted : null,
          cues: window.__YSUB__ ? window.__YSUB__.cues().length : -1,
          withTrans: window.__YSUB__ ? window.__YSUB__.cues().filter((c) => c.trans).length : -1,
          overlay: !!document.getElementById('ysub-overlay'),
          playerEl: !!document.getElementById('movie_player'),
          menu: window.__YSUB_MENU__ || '',
          shortsApi: (() => { const p = document.querySelector('#shorts-player'); if (!p) return null; return { getOption: typeof p.getOption, setOption: typeof p.setOption, list: p.getOption ? (p.getOption('captions','tracklist') || []).length : -1 }; })(),
        }))()`);
        s.mountMs = ok;
        s.url = u;
        g.tried.push(s);
        log('G Shorts', JSON.stringify(s));
      }
      g.stayedOnShorts = g.tried.some((x) => /\/shorts\//.test(x.href));
      report.scenarios.G = g;
      await cdp.send('Page.navigate', { url: URL_ });
      await sleep(2500);
    }

    /* ---------- H 冷启动重复加载 ---------- */
    if (WANT('H')) {
      await front();
      const runs = [];
      for (let i = 0; i < 8; i++) {
        await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
        await cdp.send('Page.navigate', { url: URL_ + '&r=' + i });
        const t0 = Date.now();
        let ok = false;
        for (let k = 0; k < 50; k++) {
          if (await ev('typeof window.__YSUB__ !== "undefined"')) { ok = true; break; }
          await sleep(200);
        }
        runs.push({ ok, ms: Date.now() - t0 });
        log('H 冷启动', i + 1, ok, runs[i].ms + 'ms');
        await sleep(700);
      }
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: false });
      report.scenarios.H = { runs, okCount: runs.filter((r) => r.ok).length, total: runs.length };
    }

    /* ---------- I 菜单项（桩环境） ---------- */
    if (WANT('I')) {
      await front();
      const m = await ev(`(async () => {
        const name = window.__YSUB_MENU__ || '';
        const fn = window.__YSUB_MENU_FN__;
        let opened = null;
        if (typeof fn === 'function') { fn(); opened = !!document.getElementById('ysub-panel'); }
        if (opened) window.__YSUB__.settings.close();
        return { name, hasFn: typeof fn === 'function', opened };
      })()`, true);
      report.scenarios.I = m;
      log('I 菜单', JSON.stringify(m));
    }

    report.pageErrors = pageErrors.slice(0, 10);
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(__dirname, '..', 'step5-report.json'), JSON.stringify(report, null, 2));

    console.log('\n===== Step 5 场景验收 =====');
    console.log(JSON.stringify({
      mountMs: report.mountMs,
      cues: cueTotal,
      mt: report.mt || null,
      coverage: report.coverage || null,
      A: report.scenarios.A ? { show: report.scenarios.A.seek.show, match: report.scenarios.A.seek.match } : null,
      B: report.scenarios.B ? { widened: report.scenarios.B.widened, show: report.scenarios.B.seek.show, overChrome: report.scenarios.B.panel.panelOverChrome, overOverlay: report.scenarios.B.panel.panelOverOverlay } : null,
      C: report.scenarios.C ? {
        fs: report.scenarios.C.geo.fsEl || report.scenarios.C.geo.fsClass,
        show: report.scenarios.C.seek.show,
        overChrome: report.scenarios.C.panel.panelOverChrome,
        overOverlay: report.scenarios.C.panel.panelOverOverlay,
        escClosed: report.scenarios.C.esc.panelGone,
        fsAfterEsc: report.scenarios.C.esc.fsAfter,
        restoreShow: report.scenarios.C.restore.show,
      } : null,
      D: report.scenarios.D ? { during: report.scenarios.D.during, after: report.scenarios.D.after } : null,
      E: report.scenarios.E || null,
      F: report.scenarios.F || null,
      G: report.scenarios.G || null,
      H: report.scenarios.H || null,
      I: report.scenarios.I || null,
      pageErrors: report.pageErrors,
    }, null, 2));
  } catch (e) {
    console.error('[scen] 失败：', e && e.stack || e);
    process.exitCode = 1;
  } finally {
    cleanup();
  }
})();

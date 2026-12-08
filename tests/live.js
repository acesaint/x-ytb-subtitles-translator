/**
 * live.js —— 真机（真实 YouTube）验证驱动
 *
 * 用本机 Chrome 的独立临时配置目录启动无头浏览器，在 document-start 注入
 * yt-sub.user.js，打开真实 watch 页，通过 CDP 收集真实 /api/timedtext 响应体，
 * 并读取 __YSUB__ 运行时数据。
 *
 * 零依赖（Node 22 自带 WebSocket / fetch）。
 * 用法：node tests/live.js [videoId] [--headful]
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = Number(process.env.CDP_PORT || 9341);
const SRC = fs.readFileSync(path.join(__dirname, '..', 'yt-sub.user.js'), 'utf8');
const OUT_DIR = path.join(__dirname, 'fixtures');
const HEADFUL = process.argv.includes('--headful');
const LOOSE = process.argv.includes('--loose');   // A/B 用：恢复"元素存在即触发"的旧判据，并关掉重试
const PROBE_CTL = process.argv.includes('--probe-controls');  // 采样控制条显隐信号
const argOf = (k) => {
  const a = process.argv.find((x) => x.indexOf('--' + k + '=') === 0);
  return a ? a.slice(k.length + 3) : '';
};
const MT_ON = process.argv.includes('--mt') || !!argOf('mt');   // 真机跑翻译层
const MT_URL = argOf('mt') || 'https://index-translate.bilibili.com/v1';
const MT_MODEL = argOf('mtmodel') || 'Index-Translate-35B-A3B';
const MT_TARGET = argOf('mttarget') || '简体中文';
const MT_MODE = argOf('mtmode') || 'id';
const SHOT = process.argv.includes('--shot');     // 截一张当前画面，用于人工核对观感
const SETTINGS = process.argv.includes('--settings');  // 真 DOM 验设置面板
const TRACK_ARG = process.argv.find((a) => a.startsWith('--track='));
const TRACK = TRACK_ARG ? TRACK_ARG.slice(8) : '';  // 强制源字幕语言（播放器默认取 captionTracks 第一条）
const VIDEO = (process.argv[2] && !process.argv[2].startsWith('--')) ? process.argv[2] : 'dQw4w9WgXcQ';
const URL_ = `https://www.youtube.com/watch?v=${VIDEO}`;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[live]', ...a);

/* ---------------- 极简 CDP 客户端（页面级） ---------------- */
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
        for (const h of this.handlers) {
          try { h(msg); } catch (e) { /* 单个 handler 异常不影响其他 */ }
        }
      }
    });
  }
  send(method, params, timeoutMs) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error('CDP timeout: ' + method));
        }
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
  throw new Error('无法获取页面目标（端口 ' + PORT + '）');
}

function launchChrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ysub-live-'));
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
  ];
  if (!HEADFUL) args.unshift('--headless=new');
  args.push('about:blank');
  log('启动浏览器', HEADFUL ? '(有界面)' : '(无头)');
  const proc = spawn(CHROME, args, { stdio: 'ignore' });
  return { proc, profile };
}

/* ---------------- 主流程 ---------------- */
(async () => {
  const report = {
    video: VIDEO, url: URL_, loose: LOOSE, startedAt: new Date().toISOString(),
    steps: {}, timedtext: [], dom: {}, runtime: {}, page: {},
  };
  const { proc, profile } = launchChrome();
  let cdp;

  const cleanup = () => {
    try { cdp && cdp.close(); } catch (e) { /* ignore */ }
    try { proc.kill('SIGKILL'); } catch (e) { /* ignore */ }
    setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ } }, 500);
  };

  try {
    const target = await findPageTarget();
    log('页面目标就绪');
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', () => rej(new Error('WS 连接失败')), { once: true });
    });
    cdp = new CDP(ws);

    /* --- 控制台/异常收集（诊断无头环境不加载用） --- */
    const consoleMsgs = [];
    const pageErrors = [];
    cdp.on((msg) => {
      if (msg.method === 'Runtime.consoleAPICalled') {
        const t = msg.params.type;
        if (t === 'error' || t === 'warning') {
          const txt = (msg.params.args || []).map((a) => a.value || a.description || a.type).join(' ').slice(0, 200);
          consoleMsgs.push(t + ': ' + txt);
        }
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        pageErrors.push(((msg.params.exceptionDetails || {}).text || '').slice(0, 200));
      }
    });

    /* --- 网络收集 --- */
    const ttReqs = new Map();
    cdp.on((msg) => {
      if (msg.method === 'Network.responseReceived') {
        const u = msg.params.response.url || '';
        if (/\/api\/timedtext/i.test(u)) {
          ttReqs.set(msg.params.requestId, {
            url: u, status: msg.params.response.status,
            mime: msg.params.response.mimeType, body: null,
          });
          log('捕获 timedtext', msg.params.response.status, u.slice(0, 90) + '…');
        }
      }
      if (msg.method === 'Network.loadingFinished' && ttReqs.has(msg.params.requestId)) {
        const rec = ttReqs.get(msg.params.requestId);
        cdp.send('Network.getResponseBody', { requestId: msg.params.requestId }, 10000)
          .then((b) => { rec.body = b.base64Encoded ? Buffer.from(b.body, 'base64').toString('utf8') : b.body; })
          .catch((e) => { rec.bodyError = e.message; });
      }
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable', { maxResourceBufferSize: 64 * 1024 * 1024, maxTotalBufferSize: 128 * 1024 * 1024 });

    const evaluate = async (expr, awaitPromise) => {
      const r = await cdp.send('Runtime.evaluate', {
        expression: expr, returnByValue: true, awaitPromise: !!awaitPromise,
      }, 20000);
      if (r.exceptionDetails) {
        return { __error: r.exceptionDetails.text + ' ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || '') };
      }
      return r.result.value;
    };

    /* --- 注入（document-start） --- */
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `Object.defineProperty(navigator,'webdriver',{get:()=>false});`,
    });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: SRC });
    if (MT_ON) {
      const cfg = JSON.stringify({ baseUrl: MT_URL, model: MT_MODEL, targetLang: MT_TARGET, promptMode: MT_MODE });
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `try{window.__YSUB__&&window.__YSUB__.mt.configure(${cfg});}catch(e){}`,
      });
    }

    const t0 = Date.now();
    await cdp.send('Page.navigate', { url: URL_ });
    log('导航', URL_);

    /* --- 1. 脚本是否挂载 --- */
    let ready = false;
    for (let i = 0; i < 100; i++) {
      if ((await evaluate('typeof window.__YSUB__ !== "undefined"')) === true) { ready = true; break; }
      await sleep(250);
    }
    report.steps.scriptMounted = ready;
    report.steps.mountMs = Date.now() - t0;
    log('脚本挂载', ready, report.steps.mountMs + 'ms');

    /* --- 2. 播放器就绪（不能只等元素存在：duration=0 时点击会被吞） --- */
    let player = false;
    let lastState = null;
    for (let i = 0; i < 120; i++) {
      lastState = await evaluate(`(() => {
        const v = document.querySelector('video');
        const p = document.getElementById('movie_player');
        return {
          hasEl: !!p, hasVideo: !!v,
          readyState: v ? v.readyState : -1,
          duration: v ? Math.round((v.duration || 0) * 10) / 10 : -1,
          playerState: p && p.getPlayerState ? p.getPlayerState() : null,
        };
      })()`);
      const gateOk = LOOSE
        ? (lastState && lastState.hasEl)
        : (lastState && lastState.hasVideo && lastState.readyState >= 1 && lastState.duration > 0);
      if (gateOk) { player = true; break; }
      await sleep(250);
    }
    report.steps.playerFound = player;
    report.steps.playerStateAtReady = lastState;
    report.steps.playerMs = Date.now() - t0;
    log('播放器就绪', player, report.steps.playerMs + 'ms', JSON.stringify(lastState));

    report.page.title = await evaluate('document.title');
    report.page.consentWall = await evaluate('!!document.querySelector("form[action*=consent]")');
    report.page.blockedText = await evaluate(`(() => {
      const t = (document.body && document.body.innerText) || '';
      const m = t.match(/Sign in to confirm[^\\n]{0,80}|Before you continue[^\\n]{0,60}|This video is unavailable[^\\n]{0,40}|not a bot[^\\n]{0,40}|Video unavailable[^\\n]{0,40}/i);
      return m ? m[0] : '';
    })()`);
    log('页面', report.page.title, '| blocked:', report.page.blockedText || '(无)');

    /* --- 2b. 设置面板（--settings）：真 DOM 验字段/预览/保存/导入导出/Esc --- */
    if (SETTINGS) {
      report.settings = await evaluate(`(async () => {
        const api = window.__YSUB__;
        const out = { steps: {}, panel: {}, preview: {}, test: {}, save: {}, io: {}, esc: {} };
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const panel = () => document.getElementById('ysub-panel');
        const btn = (t) => Array.from(panel().querySelectorAll('button')).find((b) => b.textContent === t);
        const field = (k) => document.getElementById('ysub-f-' + k);
        const status = () => document.querySelector('#ysub-panel .yp-status');

        out.steps.open = api.openSettings();
        out.steps.isOpen = api.settings.isOpen();
        const p = panel();
        out.panel.exists = !!p;
        const inputs = p ? Array.from(p.querySelectorAll('input,select')) : [];
        out.panel.inputCount = inputs.length;
        out.panel.keys = inputs.map((e) => e.id.replace('ysub-f-', '')).sort();
        out.panel.parent = p && p.parentElement ? p.parentElement.tagName : '';

        const cb = document.querySelector('.ytp-chrome-bottom');
        if (p && cb) {
          const a = p.getBoundingClientRect();
          const b = cb.getBoundingClientRect();
          out.panel.rect = { top: Math.round(a.top), bottom: Math.round(a.bottom), w: Math.round(a.width) };
          out.panel.chromeTop = Math.round(b.top);
          out.panel.overlapsChrome = a.bottom > b.top + 1;
        }

        const f = field('baseUrl');
        const hint = p.querySelector('.yp-hint');
        f.value = 'https://index-translate.bilibili.com/v1';
        f.dispatchEvent(new Event('input', { bubbles: true }));
        out.preview.ok = { text: hint.textContent, ok: hint.getAttribute('data-ok') };
        f.value = 'abc';
        f.dispatchEvent(new Event('input', { bubbles: true }));
        out.preview.bad = { text: hint.textContent, ok: hint.getAttribute('data-ok') };

        btn('测试连接').click();
        await sleep(250);
        out.test.invalid = status().textContent;
        out.test.invalidOk = status().getAttribute('data-ok');

        f.value = 'https://index-translate.bilibili.com/v1';
        f.dispatchEvent(new Event('input', { bubbles: true }));
        field('model').value = 'PanelModel';
        field('items').value = '6';
        field('context').value = '0';
        btn('保存').click();
        await sleep(200);
        out.save.status = status().textContent;
        out.save.cfg = api.mt.config();

        btn('导出配置').click();
        const ta = document.getElementById('ysub-f-io');
        out.io.text = ta.value.slice(0, 50);
        let parsed = null;
        try { parsed = JSON.parse(ta.value); } catch (e) { parsed = null; }
        out.io.validJson = !!parsed;
        out.io.mtKeys = parsed && parsed.mt ? Object.keys(parsed.mt).length : 0;

        ta.value = '{"mt":{"items":3,"context":0,"targetLang":"English"}}';
        btn('导入配置').click();
        await sleep(200);
        out.io.status = status().textContent;
        out.io.after = api.mt.config();
        out.io.fieldItems = field('items').value;
        out.io.fieldLang = field('targetLang').value;

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await sleep(150);
        out.esc.closed = !document.getElementById('ysub-panel');
        out.esc.isOpen = api.settings.isOpen();

        // 还原成命令行给的配置，避免影响后续字幕/翻译验证
        api.mt.configure({ items: 12, context: 2, targetLang: '${MT_TARGET}', model: '${MT_MODEL}', baseUrl: '${MT_URL}' });
        return out;
      })()`, true);
      log('设置面板', JSON.stringify(report.settings));

      // 成功路径要真发一次请求：只有给了 --mt 才跑，避免默认流程依赖外网
      if (MT_ON) {
        report.settings.realTest = await evaluate(
          `window.__YSUB__.settings.testConn({ baseUrl: '${MT_URL}', model: '${MT_MODEL}', targetLang: '${MT_TARGET}', timeout: 20000 })`,
          true
        );
        log('测试连接（真实端点）', JSON.stringify(report.settings.realTest));
      }

      if (SHOT) {
        await evaluate('window.__YSUB__.openSettings()');
        await sleep(450);
        const s = await cdp.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(__dirname, '..', 'shot-panel.png'), Buffer.from(s.data, 'base64'));
        report.settingsShot = 'shot-panel.png';
        log('面板截图已保存 shot-panel.png');
        await evaluate('window.__YSUB__.settings.close()');
      }
    }

    /* --- 3. 触发播放 + 开字幕 --- */
    report.steps.trigger = await evaluate(`(() => {
      const out = {};
      const v = document.querySelector('video');
      if (v) { v.muted = true; const p = v.play(); out.play = p ? 'called' : 'none'; }
      const p = document.getElementById('movie_player');
      out.hasPlayer = !!p;
      if (p && p.getOption) {
        try { out.tracklist = (p.getOption('captions','tracklist') || []).map(t => (t.languageCode||'') + (t.kind ? '/' + t.kind : '')); } catch (e) { out.tracklistErr = String(e).slice(0,60); }
      }
      const btn = document.querySelector('.ytp-subtitles-button');
      out.ccBtn = !!btn;
      out.ccPressedBefore = btn ? btn.getAttribute('aria-pressed') : null;
      return out;
    })()`);
    log('触发', JSON.stringify(report.steps.trigger));

    /* --- 4. 主动 setOption 开字幕（不依赖按钮点击） --- */
    report.steps.setOption = await evaluate(`(() => {
      const p = document.getElementById('movie_player');
      if (!p) return 'no player';
      let list = [];
      try { if (p.loadModule) p.loadModule('captions'); } catch (e) {}
      try { list = p.getOption('captions','tracklist') || []; } catch (e) {}
      if (!list.length) return 'no tracklist';
      const t = list[0];
      try {
        p.setOption('captions','track',{ languageCode: t.languageCode, kind: t.kind, vss_id: t.vss_id });
        return 'set ' + t.languageCode + (t.kind ? '/' + t.kind : '');
      } catch (e) { return 'err ' + String(e).slice(0,60); }
    })()`);
    log('setOption:', report.steps.setOption);

    /* --- 4b. 强制选轨（--track=en）：播放器默认取 captionTracks 第一条，未必是英语 --- */
    if (TRACK) {
      report.steps.forceTrack = await evaluate(`(() => {
        const p = document.getElementById('movie_player');
        if (!p || !p.setOption) return 'no player';
        const tries = [
          { languageCode: '${TRACK}', vss_id: '.${TRACK}' },
          { languageCode: '${TRACK}' },
          { languageCode: '${TRACK}', kind: 'asr' },
        ];
        const res = [];
        for (const t of tries) {
          try { p.setOption('captions', 'track', t); res.push('ok'); } catch (e) { res.push('err'); }
        }
        return 'forced ${TRACK} ' + res.join(',');
      })()`);
      log('强制选轨', report.steps.forceTrack);
      await sleep(1200);
    }

    /* --- 5. 等 timedtext（无响应则重载重试一次，无头环境偶发视频不加载） --- */
    let stats = null;
    const maxRounds = LOOSE ? 1 : 2;
    for (let round = 0; round < maxRounds; round++) {
      for (let i = 0; i < 80; i++) {
        stats = await evaluate('window.__YSUB__ ? window.__YSUB__.stats() : null');
        const langNow = await evaluate('window.__YSUB__ && window.__YSUB__.capture() ? window.__YSUB__.capture().info.baseLang : ""');
        const langOk = !TRACK || langNow === TRACK;
        if (stats && stats.responses > 0 && langOk) break;
        if (TRACK && stats && stats.responses > 0 && !langOk) {
          // 已抓到但语言不对，再强制一次
          await evaluate(`(() => { const p = document.getElementById('movie_player'); if (p && p.setOption) p.setOption('captions','track',{languageCode:'${TRACK}', vss_id:'.${TRACK}'}); })()`);
        }
        if (i === 20) {
          await evaluate(`(() => {
            const b = document.querySelector('.ytp-subtitles-button');
            if (b && b.getAttribute('aria-pressed') !== 'true') b.click();
          })()`);
        }
        await sleep(500);
      }
      if (stats && stats.responses > 0) break;
      report.steps.retried = (report.steps.retried || 0) + 1;
      log('本轮无字幕响应，重载页面重试');
      await cdp.send('Page.navigate', { url: URL_ });
      await sleep(4000);
      await evaluate(`(() => {
        const v = document.querySelector('video');
        if (v) { v.muted = true; v.play && v.play(); }
        const b = document.querySelector('.ytp-subtitles-button');
        if (b && b.getAttribute('aria-pressed') !== 'true') b.click();
      })()`);
    }
    report.steps.waitMs = Date.now() - t0;
    log('stats', JSON.stringify(stats));

    /* --- 5b. 无响应时做失败诊断 --- */
    if (!stats || stats.responses === 0) {
      report.diagnose = await evaluate(`(() => {
        const v = document.querySelector('video');
        const p = document.getElementById('movie_player');
        const err = document.querySelector('.ytp-error, #error-screen, yt-playability-error-supported-renderers');
        const googlevideo = performance.getEntriesByType('resource')
          .filter((e) => /googlevideo\.com/.test(e.name))
          .map((e) => ({ host: new URL(e.name).hostname, bytes: e.transferSize, dur: Math.round(e.duration) }));
        return {
          video: v ? {
            error: v.error ? { code: v.error.code, message: (v.error.message || '').slice(0, 120) } : null,
            readyState: v.readyState, networkState: v.networkState,
            paused: v.paused, currentTime: Math.round(v.currentTime * 10) / 10,
            duration: v.duration, src: (v.currentSrc || v.src || '').slice(0, 120),
          } : null,
          playerState: p && p.getPlayerState ? p.getPlayerState() : null,
          playerDuration: p && p.getDuration ? p.getDuration() : null,
          errorText: err ? (err.innerText || '').replace(/\s+/g, ' ').slice(0, 200) : null,
          googlevideoReqs: googlevideo.length,
          googlevideoHosts: [...new Set(googlevideo.map((g) => g.host))].slice(0, 4),
          googlevideoBytes: googlevideo.reduce((a, g) => a + (g.bytes || 0), 0),
          bodyText: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 200),
        };
      })()`);
      report.diagnose.consoleErrors = consoleMsgs.slice(0, 8);
      report.diagnose.pageErrors = pageErrors.slice(0, 5);
      log('诊断', JSON.stringify(report.diagnose));
    }

    /* --- 6. 四项验证数据 --- */
    report.runtime.stats = stats;
    report.runtime.capture = await evaluate(`(() => {
      if (!window.__YSUB__) return null;
      const c = window.__YSUB__.capture();
      if (!c) return null;
      return { url: c.url.slice(0, 260), via: c.via, info: c.info, eventCount: c.count, cueCount: c.cues.length, degraded: c.degraded };
    })()`);
    report.runtime.cues3 = await evaluate('window.__YSUB__ ? window.__YSUB__.cues().slice(0, 3) : null');
    report.runtime.cueTotal = await evaluate('window.__YSUB__ ? window.__YSUB__.cues().length : -1');
    report.runtime.dumpHead = await evaluate('window.__YSUB__ ? window.__YSUB__.dump().slice(0, 800) : ""');

    /* --- 6b. 翻译层（--mt）：等队列跑完，取统计、样本与 DOM 实际显示 --- */
    if (MT_ON) {
      const tmt = Date.now();
      let ms = null;
      for (let i = 0; i < 160; i++) {                 // 最多等 120s
        ms = await evaluate('window.__YSUB__ ? window.__YSUB__.mt.stats() : null');
        if (ms && !ms.running && ms.pending === 0) break;
        await sleep(750);
      }
      report.mt = {
        waitMs: Date.now() - tmt,
        config: await evaluate('window.__YSUB__.mt.config()'),
        stats: ms,
        sample: await evaluate(`(() => {
          const cs = window.__YSUB__.cues();
          const out = [];
          for (let i = 0; i < cs.length && out.length < 6; i++) {
            if (cs[i].trans) out.push({ i, st: cs[i].st, text: (cs[i].text || '').slice(0, 70), trans: cs[i].trans.slice(0, 70) });
          }
          return out;
        })()`),
        coverage: await evaluate(`(() => {
          const cs = window.__YSUB__.cues();
          const n = cs.filter((c) => c.trans).length;
          return { total: cs.length, translated: n, ratio: cs.length ? Math.round((n / cs.length) * 1000) / 1000 : 0 };
        })()`),
      };
      report.mt.dom = await evaluate(`(async () => {
        const v = document.querySelector('video');
        const cs = window.__YSUB__.cues();
        const idx = cs.findIndex((c) => c.trans);
        if (idx < 0 || !v) return null;
        v.muted = true;
        v.currentTime = cs[idx].st + 0.4;
        if (v.play) v.play();
        await new Promise((r) => setTimeout(r, 900));
        const t = document.getElementById('ysub-trans');
        const o = document.getElementById('ysub-orig');
        const ov = document.getElementById('ysub-overlay');
        return {
          cueOrig: cs[idx].text,
          cueTrans: cs[idx].trans,
          shownOrig: o ? o.textContent : null,
          shownTrans: t ? t.textContent : null,
          transMatch: !!(t && t.textContent === cs[idx].trans),
          origMatch: !!(o && o.textContent === cs[idx].text),
          show: ov ? ov.getAttribute('data-show') : null,
        };
      })()`, true);
      log('mt', JSON.stringify({ stats: report.mt.stats, coverage: report.mt.coverage, sample0: (report.mt.sample || [])[0], dom: report.mt.dom }));
    }

    /* --- 7. DOM 选择器核对 --- */
    report.dom = await evaluate(`(() => {
      const q = (s) => !!document.querySelector(s);
      const v = document.querySelector('video');
      const p = document.querySelector('#movie_player');
      const chain = [];
      let n = p;
      for (let i = 0; i < 5 && n; i++) {
        chain.push(n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + (n.className && typeof n.className === 'string' ? '.' + n.className.trim().split(/\\s+/).slice(0, 3).join('.') : ''));
        n = n.parentElement;
      }
      const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
      return {
        playerContainerId: q('#player-container-id'),
        moviePlayer: q('#movie_player'),
        html5VideoPlayer: q('.html5-video-player'),
        ccButton: q('.ytp-subtitles-button'),
        ccPressed: (document.querySelector('.ytp-subtitles-button') || { getAttribute: () => null }).getAttribute('aria-pressed'),
        captionWindowContainer: q('.ytp-caption-window-container'),
        captionWindow: q('.caption-window'),
        captionWindowCount: document.querySelectorAll('.caption-window').length,
        videoDur: v ? Math.round(v.duration || 0) : 0,
        videoTime: v ? Math.round(v.currentTime * 10) / 10 : 0,
        paused: v ? v.paused : null,
        readyState: v ? v.readyState : null,
        parentChain: chain,
        playerRect: rect(p),
        videoRect: rect(v),
      };
    })()`);
    log('dom', JSON.stringify(report.dom));

    /* --- 7a. 原生字幕节点结构（Step 2 藏原生字幕的依据） --- */
    report.captionDom = await evaluate(`(async () => {
      const v = document.querySelector('video');
      if (v) { v.muted = true; v.currentTime = 20; if (v.play) v.play(); }
      await new Promise((r) => setTimeout(r, 1800));
      const c = document.querySelector('.ytp-caption-window-container');
      const seg = document.querySelector('.ytp-caption-segment');
      const win = document.querySelector('.caption-window');
      const kids = c ? Array.from(c.children).map((n) => n.tagName.toLowerCase() + '.' + (typeof n.className === 'string' ? n.className.trim().replace(/\s+/g, '.') : '')) : null;
      return {
        containerExists: !!c,
        containerChildren: kids,
        winExists: !!win,
        winClassName: win ? win.className : null,
        winStyle: win ? win.getAttribute('style') : null,
        segCount: document.querySelectorAll('.ytp-caption-segment').length,
        segText: seg ? seg.textContent : null,
        html: c ? c.innerHTML.replace(/\s+/g, ' ').slice(0, 500) : null,
      };
    })()`, true);
    log('captionDom', JSON.stringify(report.captionDom).slice(0, 400));

    /* --- 7c. 渲染层（Step 2）：注入位置 / 藏原生 / 时间同步 / 无布局抖动 --- */
    report.render = await evaluate(`(async () => {
      const api = window.__YSUB__;
      const ov = document.getElementById('ysub-overlay');
      const host = document.getElementById('movie_player');
      const v = document.querySelector('video');
      const rect = (el) => { const b = el.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height), bottom: Math.round(b.bottom), right: Math.round(b.right) }; };
      const out = {
        exists: !!ov,
        hostOk: !!(ov && host && ov.parentElement === host),
        hostTag: host ? host.id : null,
        htmlAttr: document.documentElement.getAttribute('data-ysub'),
        styleInjected: !!document.getElementById('ysub-style'),
        view: api.view(),
        playerClass: host ? host.className : null,
        autohide: host ? host.classList.contains('ytp-autohide') : null,
        chromeH: (() => { const c = host && host.querySelector('.ytp-chrome-bottom'); return c ? Math.round(c.getBoundingClientRect().height) : 0; })(),
        origDir: (document.getElementById('ysub-orig') || {}).getAttribute ? document.getElementById('ysub-orig').getAttribute('dir') : null,
        transDir: (document.getElementById('ysub-trans') || {}).getAttribute ? document.getElementById('ysub-trans').getAttribute('dir') : null,
      };
      if (ov) {
        const cs = getComputedStyle(ov);
        out.pointerEvents = cs.pointerEvents;
        out.zIndex = cs.zIndex;
        out.fontSize = cs.fontSize;
        out.opacity = cs.opacity;
      }
      if (ov && host) {
        const a = rect(ov);
        const b = rect(host);
        out.rect = {
          overlay: a,
          host: b,
          bottomGap: Math.round((b.bottom - a.bottom) * 10) / 10,
          widthRatio: Math.round((a.w / b.w) * 1000) / 1000,
        };
      }
      if (v) {
        v.muted = true;
        const samples = [];
        for (const t of [20, 30, 45]) {
          v.currentTime = t;
          if (v.play) v.play();
          await new Promise((res) => setTimeout(res, 900));
          const idx = api.view().idx;
          const cues = api.cues();
          const c = idx >= 0 ? cues[idx] : null;
          const w = document.querySelector('.caption-window');
          const origEl = document.getElementById('ysub-orig');
          samples.push({
            t: Math.round(v.currentTime * 100) / 100,
            idx,
            cueText: c ? c.text.slice(0, 60) : null,
            shownText: origEl ? (origEl.textContent || '').slice(0, 60) : null,
            shown: ov ? ov.getAttribute('data-show') : null,
            inRange: c ? (v.currentTime >= c.st - 0.25 && v.currentTime <= c.en + 0.4) : null,
            textMatch: c && origEl ? origEl.textContent === c.text : null,
            nativeCaption: w ? getComputedStyle(w).display : 'absent',
          });
        }
        out.samples = samples;
        out.videoRect = rect(v);
        out.playerRect = host ? rect(host) : null;

        // 控制条显隐 → 字幕抬升（geometry 真实，仅用 opacity 触发检测分支）
        const cbEl = host && host.querySelector('.ytp-chrome-bottom');
        if (cbEl && ov) {
          cbEl.style.opacity = '1';
          for (let i = 0; i < 8; i++) api.render();
          await new Promise((res) => setTimeout(res, 80));
          const o1 = ov.getBoundingClientRect();
          const c1 = cbEl.getBoundingClientRect();
          out.lift = {
            bottom: ov.style.bottom,
            overlayBottom: Math.round(o1.bottom),
            chromeTop: Math.round(c1.top),
            gap: Math.round(c1.top - o1.bottom),
          };
          cbEl.style.opacity = '';
          for (let i = 0; i < 8; i++) api.render();
          out.lift.afterRestore = ov.style.bottom;
        }
      }
      return out;
    })()`, true);
    log('render', JSON.stringify({
      exists: report.render.exists,
      hostOk: report.render.hostOk,
      htmlAttr: report.render.htmlAttr,
      pointerEvents: report.render.pointerEvents,
      zIndex: report.render.zIndex,
      fontSize: report.render.fontSize,
      rect: report.render.rect,
      view: report.render.view,
      samples: report.render.samples,
    }));

    /* --- 7e. 控制条信号探针（--probe-controls） --- */
    if (PROBE_CTL) {
      const series = [];
      for (let i = 0; i < 26; i++) {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 300 + (i % 7), y: 200 + (i % 5), button: 'none' });
        await sleep(160);
        series.push(await evaluate(`(() => {
          const h = document.getElementById('movie_player');
          const c = document.querySelector('.ytp-chrome-bottom');
          const ov = document.getElementById('ysub-overlay');
          const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return Math.round(b.top) + '-' + Math.round(b.bottom); };
          return {
            autohide: h ? h.classList.contains('ytp-autohide') : null,
            op: c ? getComputedStyle(c).opacity : null,
            chrome: r(c), ov: r(ov), bottom: ov ? ov.style.bottom : null,
          };
        })()`));
      }
      report.ctlSeries = series;
      const uniq = {};
      series.forEach((x) => { uniq[x.autohide + '|' + x.op] = (uniq[x.autohide + '|' + x.op] || 0) + 1; });
      log('控制条信号分布', JSON.stringify(uniq));
      log('序列', JSON.stringify(series.slice(0, 8)));
    }

    /* --- 7d. 截图（--shot）：把当前字幕画面存盘，供人工核对观感 --- */
    if (SHOT) {
      try {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
        const f = path.join(OUT_DIR, '..', `shot-${VIDEO}${TRACK ? '-' + TRACK : ''}.png`);
        fs.writeFileSync(f, Buffer.from(shot.data, 'base64'));
        report.shot = path.basename(f);
        log('截图已保存', report.shot);

        // 再截一张"控制条可见"的：把鼠标移到播放器中心触发控制条，检查字幕是否压进度条
        for (let i = 0; i < 3; i++) {
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 450 + i, y: 300, button: 'none' });
          await sleep(120);
        }
        await sleep(250);
        report.controls = await evaluate(`(() => {
          const b = document.querySelector('.ytp-chrome-bottom');
          const ov = document.getElementById('ysub-overlay');
          const r = (el) => { if (!el) return null; const x = el.getBoundingClientRect(); return { top: Math.round(x.top), bottom: Math.round(x.bottom), h: Math.round(x.height) }; };
          return { chromeBottom: r(b), overlay: r(ov), chromeVisible: b ? getComputedStyle(b).opacity : null };
        })()`);
        log('控制条对照', JSON.stringify(report.controls));
        const shot2 = await cdp.send('Page.captureScreenshot', { format: 'png' });
        const f2 = path.join(OUT_DIR, '..', `shot-${VIDEO}${TRACK ? '-' + TRACK : ''}-controls.png`);
        fs.writeFileSync(f2, Buffer.from(shot2.data, 'base64'));
        report.shotControls = path.basename(f2);
        log('截图已保存', report.shotControls);
      } catch (e) { log('截图失败', e.message); }
    }

    /* --- 7b. pot 关键性实验：带 pot / 去 pot 各取一次原文轨 --- */
    report.potProbe = await evaluate(`(async () => {
      const api = window.__YSUB__;
      const c = api && api.capture();
      if (!c) return { skipped: 'no capture' };
      const build = (keepPot) => {
        const u = new URL(c.url);
        u.searchParams.delete('tlang');
        u.searchParams.set('fmt', 'json3');
        if (!keepPot) u.searchParams.delete('pot');
        return u.toString();
      };
      const out = { hasPot: !!c.info.pot, potLen: (c.info.pot || '').length, trials: [] };
      for (const keep of [true, false]) {
        const url = build(keep);
        const t0 = performance.now();
        try {
          const r = await fetch(url, { credentials: 'include' });
          const txt = await r.text();
          let ev = 0;
          try { ev = (JSON.parse(txt).events || []).length; } catch (e) { ev = -1; }
          out.trials.push({ keepPot: keep, status: r.status, bytes: txt.length, events: ev, ms: Math.round(performance.now() - t0) });
        } catch (e) {
          out.trials.push({ keepPot: keep, error: String(e).slice(0, 80) });
        }
      }
      return out;
    })()`, true);
    log('pot 实验', JSON.stringify(report.potProbe));

    /* --- 7c. 保存真实样本 --- */
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const recs = [...ttReqs.values()];
    report.timedtext = recs.map((r) => ({
      url: r.url.slice(0, 320), status: r.status, mime: r.mime,
      bytes: r.body ? r.body.length : 0,
      hasPot: /[?&]pot=/.test(r.url), hasTlang: /[?&]tlang=/.test(r.url),
      hasFmt: /[?&]fmt=/.test(r.url), bodyError: r.bodyError || null,
    }));
    const seen = new Set();
    recs.forEach((r) => {
      if (!r.body || r.body.length < 20) return;
      const hash = require('crypto').createHash('sha1').update(r.body).digest('hex').slice(0, 8);
      if (seen.has(hash)) return;              // 同一响应被多次捕获，只留一份
      seen.add(hash);
      const lang = (/[?&]lang=([\w-]+)/.exec(r.url) || [])[1] || 'unk';
      const tag = /[?&]tlang=/.test(r.url) ? 'tlang' : 'manual';
      const f = path.join(OUT_DIR, `real-${VIDEO}-${lang}-${tag}.json3`);
      if (fs.existsSync(f) && fs.readFileSync(f, 'utf8') === r.body) { log('样本已存在，跳过', path.basename(f)); return; }
      fs.writeFileSync(f, r.body);
      log('保存真实样本', path.basename(f), r.body.length + 'B');
    });

    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(path.join(__dirname, '..', 'live-report.json'), JSON.stringify(report, null, 2));

    console.log('\n===== 真机验证结果 =====');
    console.log(JSON.stringify({
      scriptMounted: report.steps.scriptMounted,
      playerFound: report.steps.playerFound,
      setOption: report.steps.setOption,
      stats: report.runtime.stats,
      cueTotal: report.runtime.cueTotal,
      cues3: report.runtime.cues3,
      capture: report.runtime.capture,
      dom: report.dom,
      render: report.render,
      settings: report.settings || null,
      mt: report.mt || null,
      timedtext: report.timedtext,
      pageTitle: report.page.title,
      blocked: report.page.blockedText,
    }, null, 2));
  } catch (e) {
    console.error('[live] 失败：', e && e.message);
    process.exitCode = 1;
  } finally {
    cleanup();
  }
})();

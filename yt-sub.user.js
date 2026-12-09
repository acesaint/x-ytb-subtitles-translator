// ==UserScript==
// @name         YouTube 双语字幕（极简）
// @name:en      Minimal YouTube Bilingual Subtitles
// @namespace    https://github.com/acesaint/x-ytb-subtitles-translator
// @version      1.1.0
// @description  给 YouTube 加双语字幕：劫持播放器自带的字幕请求，自绘双语字幕层，用你自己的 OpenAI 兼容大模型（本地或在线）批量翻译。无需 API Key 的公共端点也能用。
// @author       acesaint
// @license      MIT
// @homepageURL  https://github.com/acesaint/x-ytb-subtitles-translator
// @supportURL   https://github.com/acesaint/x-ytb-subtitles-translator/issues
// @downloadURL  https://raw.githubusercontent.com/acesaint/x-ytb-subtitles-translator/main/yt-sub.user.js
// @updateURL    https://raw.githubusercontent.com/acesaint/x-ytb-subtitles-translator/main/yt-sub.user.js
// @match        *://youtube.com/*
// @match        *://*.youtube.com/*
// @match        *://*.youtube-nocookie.com/*
// @match        *://youtu.be/*
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      *
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  const VERSION = '1.1.0';

  const CFG = {
    autoEnableCC: true,
    merge: { maxChars: 160, minDur: 0.3 },
    batch: { items: 12, chars: 1200 },
    render: { bottom: '2.5%', width: '88%', grace: 0.12, baseFont: 0.038, minFont: 12, maxFont: 48, controlGap: 6, bg: false },
    mt: {
      enabled: true,
      baseUrl: '',                 // 例：https://index-translate.bilibili.com/v1 或 http://127.0.0.1:11434
      model: '',                   // 例：Index-Translate-35B-A3B / hy-mt3-1.8b-8q
      key: '',                     // 留空则不发送 Authorization 头
      targetLang: '简体中文',
      promptMode: 'id',            // 'id' = [[n]] 编号协议；'plain' = 逐行纯文本（给专用翻译模型）
      items: 12,                   // 每批最多几条
      chars: 1200,                 // 每批最多字符
      concurrency: 2,
      timeout: 20000,
      retry: 2,                    // 单条兜底重试次数
      context: 2,                  // 带前 N 条已译句作参考
      cacheItems: 600,             // 单视频缓存条目上限
      cacheVideos: 30,             // 最多保留多少个视频的缓存
    },
    debug: false,                  // 需要排查时在菜单/控制台执行 __YSUB__.config.debug = true
  };

  const SEL = {
    cc: '.ytp-subtitles-button',
    video: 'video',
    player: '#movie_player',
    playerAlt: '.html5-video-player',
    playerOuter: '#player-container',
    adClass: 'ad-showing',
  };

  const RE_TT = /\/api\/timedtext/i;
  const RE_CJK = /^(zh|ja|ko|yue|wuu)/i;

  const log = (...a) => {
    if (CFG.debug) console.log('%c[ysub]', 'color:#3ea6ff;font-weight:600', ...a);
  };

  /* ---------------- 纯函数层（可离线测试） ---------------- */

  function safeChar(n) {
    try { return String.fromCodePoint(n); } catch (e) { return ''; }
  }

  function decodeEntities(s) {
    let out = String(s == null ? '' : s);
    // 两轮：YouTube 偶发双重转义（&amp;#39;）
    for (let i = 0; i < 2; i++) {
      out = out
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeChar(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => safeChar(parseInt(d, 10)))
        .replace(/&nbsp;/gi, ' ')
        .replace(/&quot;/gi, '"')
        .replace(/&apos;/gi, "'")
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&amp;/gi, '&');
    }
    return out.replace(/\u00a0/g, ' ');
  }

  function parseTimedText(text) {
    try {
      const j = typeof text === 'string' ? JSON.parse(text) : text;
      if (!j || !Array.isArray(j.events)) return null;
      return j.events;
    } catch (e) {
      return null;
    }
  }

  // srv1/srv3/xml 兜底：播放器偶尔不用 json3，缺了这条整条链路会静默失效
  function parseTimedTextXml(text) {
    const s = String(text == null ? '' : text);
    if (s.indexOf('<text') < 0 || typeof DOMParser !== 'function') return null;
    try {
      const doc = new DOMParser().parseFromString(s, 'text/xml');
      const nodes = doc.getElementsByTagName('text');
      const out = [];
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const st = parseFloat(n.getAttribute('start'));
        if (!Number.isFinite(st)) continue;
        const du = parseFloat(n.getAttribute('dur'));
        out.push({
          tStartMs: Math.round(st * 1000),
          dDurationMs: Math.round((Number.isFinite(du) ? du : 0) * 1000),
          segs: [{ utf8: n.textContent || '' }],
        });
      }
      return out.length ? out : null;
    } catch (e) {
      return null;
    }
  }

  function parseAnyTimedText(text) {
    return parseTimedText(text) || parseTimedTextXml(text);
  }

  function extractLabel(url) {
    const empty = { videoId: '', lang: '', baseLang: '', kind: '', tlang: '', pot: '', host: '', path: '' };
    try {
      const u = new URL(url, 'https://www.youtube.com');
      const q = u.searchParams;
      const tlang = (q.get('tlang') || '').trim();
      const baseLang = (q.get('lang') || '').trim();
      return {
        videoId: (q.get('v') || '').trim(),
        lang: baseLang || tlang,
        baseLang,
        kind: (q.get('kind') || '').trim(),
        tlang,
        pot: (q.get('pot') || '').trim(),
        host: u.hostname,
        path: u.pathname,
      };
    } catch (e) {
      return empty;
    }
  }

  function isCJK(lang) {
    return RE_CJK.test(String(lang || ''));
  }

  function normalizeEvents(events) {
    const out = [];
    for (const ev of events || []) {
      if (!ev || ev.aAppend === 1) continue;         // 滚动/追加事件只用于直播
      const st = Number(ev.tStartMs);
      if (!Number.isFinite(st) || st < 0) continue;
      let dur = Number(ev.dDurationMs);
      if (!Number.isFinite(dur) || dur < 0) dur = 0;
      const raw = Array.isArray(ev.segs) ? ev.segs.map((s) => (s && s.utf8) || '').join('') : '';
      if (!raw) continue;
      let text = decodeEntities(raw)
        .replace(/[\r\n]+/g, ' ')
        .replace(/\u200b/g, '');
      text = text
        .replace(/\[[^\]]{0,40}\]/g, ' ')            // [Music] / [Applause]
        .replace(/>>/g, ' ')                          // 说话人切换标记
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) continue;
      out.push({ st: st / 1000, en: (st + dur) / 1000, text });
    }
    out.sort((a, b) => a.st - b.st);
    return out;
  }

  function mergeCues(items, opt) {
    const o = Object.assign({ maxChars: 160, cjk: false }, opt || {});
    const sep = o.cjk ? '' : ' ';
    const out = [];
    for (const it of items) {
      const prev = out[out.length - 1];
      const duplicate = prev && it.text === prev.text;
      // ASR 滚动轨：后一条是前一条的延长（"hello wor" → "hello world"），用长的替换，别拼出重复前缀
      const extending = !!prev
        && !duplicate
        && it.st < prev.en + 0.25
        && it.text.length > prev.text.length
        && it.text.indexOf(prev.text) === 0;
      // 只合并"真实重叠"的事件（子片段时序交叠），相邻不重叠的保持独立，避免整句提前显示
      const joinable = !!prev
        && it.st < prev.en - 0.001
        && it.st >= prev.st
        && (prev.text.length + sep.length + it.text.length) <= o.maxChars
        && !duplicate && !extending;
      if (extending) {
        prev.text = it.text;
        prev.en = Math.max(prev.en, it.en);
      } else if (joinable) {
        prev.text = (prev.text + sep + it.text).replace(/\s+/g, ' ').trim();
        prev.en = Math.max(prev.en, it.en);
      } else if (duplicate) {
        prev.en = Math.max(prev.en, it.en);
      } else {
        out.push({ st: it.st, en: it.en, text: it.text });
      }
    }
    return out;
  }

  function dedupeStarts(items) {
    const out = [];
    for (const it of items) {
      const last = out[out.length - 1];
      if (last && it.st - last.st < 0.002) {
        if (it.text.length > last.text.length) out[out.length - 1] = it;
        else last.en = Math.max(last.en, it.en);
        continue;
      }
      out.push(it);
    }
    return out;
  }

  function fixTiming(cues, minDur) {
    const min = Number.isFinite(minDur) ? minDur : 0.3;
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      const n = cues[i + 1];
      if (!(c.en > c.st)) c.en = c.st + min;
      if (c.en < c.st + min) c.en = c.st + min;
      if (n && c.en > n.st) c.en = Math.max(c.st + 0.001, n.st - 0.001);
    }
    return cues;
  }

  function toCues(events, lang, opt) {
    const o = Object.assign({}, CFG.merge, opt || {});
    const items = normalizeEvents(events);
    const merged = mergeCues(items, {
      maxChars: o.maxChars,
      cjk: isCJK(lang),
    });
    return fixTiming(dedupeStarts(merged), o.minDur);
  }

  function chunkCues(cues, opt) {
    const o = Object.assign({}, CFG.batch, opt || {});
    const out = [];
    let cur = [];
    let chars = 0;
    for (const c of cues) {
      const add = c.text.length + 8;               // 预留 id 行开销
      if (cur.length && (cur.length >= o.items || chars + add > o.chars)) {
        out.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push(c);
      chars += add;
    }
    if (cur.length) out.push(cur);
    return out;
  }

  function syncIndex(cues, t, grace) {
    if (!cues || !cues.length) return -1;
    const g = Number.isFinite(grace) ? grace : 0.15;
    let lo = 0;
    let hi = cues.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].st <= t) lo = mid + 1;
      else hi = mid - 1;
    }
    const i = hi;
    if (i < 0) return -1;
    return t <= cues[i].en + g ? i : -1;
  }

  /* ---- 翻译层纯函数（离线可测） ---- */

  // 地址归一：用户可能只写域名、写 /v1、写完整 endpoint
  function normEndpoint(raw) {
    let s = String(raw == null ? '' : raw).trim().replace(/\s+/g, '');
    if (!s) return '';
    s = s.replace(/[?#].*$/, '');                         // 粘贴带 query/hash 的地址会拼出畸形路径
    if (!/^https?:\/\//i.test(s)) s = 'http://' + s;      // 本地模型常只写 127.0.0.1:11434
    s = s.replace(/\/+$/, '');
    if (/\/chat\/completions$/i.test(s)) return s;
    if (/\/v1$/i.test(s)) return s + '/chat/completions';
    return s + '/v1/chat/completions';
  }

  // 解析 [[0]] / 【0】 / "0." / "0:" 四种编号写法；编号超出范围或重复的忽略
  function parseNumbered(text, count) {
    const out = new Array(count).fill('');
    const s = String(text == null ? '' : text);
    const re = /\[\[\s*(\d{1,3})\s*\]\]|【\s*(\d{1,3})\s*】|(?:^|\n)[ \t]*\[\s*(\d{1,3})\s*\][ \t:：.、)]*|(?:^|\n)[ \t]*(\d{1,3})[ \t]*[.、:：)][ \t]*/g;
    const marks = [];
    let m;
    while ((m = re.exec(s)) !== null) {
      const n = parseInt(m[1] || m[2] || m[3] || m[4], 10);
      if (Number.isFinite(n)) marks.push({ n, at: m.index, end: re.lastIndex });
      if (marks.length > count * 4 + 16) break;           // 防御：模型刷屏
      if (re.lastIndex === m.index) re.lastIndex++;
    }
    for (let k = 0; k < marks.length; k++) {
      const cur = marks[k];
      const to = k + 1 < marks.length ? marks[k + 1].at : s.length;
      let body = s.slice(cur.end, to).replace(/\s+/g, ' ').trim();
      body = body.replace(/^```[a-z]*\s*/i, '').replace(/\s*```$/, '').trim();
      if (cur.n >= 0 && cur.n < count && !out[cur.n] && body) out[cur.n] = body;
    }
    return out;
  }

  // 纯文本模式：按行对齐，行数必须完全一致，否则判失败（交给单条重试）
  function parsePlain(text, count) {
    const raw = String(text == null ? '' : text).replace(/\r/g, '').trim();
    if (!raw) return null;
    const body = raw.replace(/^```[a-z]*\s*/i, '').replace(/\s*```$/, '').trim();
    if (!body) return null;
    if (count === 1) {
      const one = body.replace(/^["']+|["']+$/g, '').replace(/\s*\n\s*/g, ' ').trim();
      return one ? [one] : null;
    }
    const lines = body.split('\n').map((x) => x.trim()).filter(Boolean);
    return lines.length === count ? lines : null;
  }

  // 兼容 OpenAI / vLLM / 纯文本三种返回体
  function extractContent(text) {
    const s = String(text == null ? '' : text);
    let j;
    try { j = JSON.parse(s); } catch (e) { return s.trim(); }
    if (!j || typeof j !== 'object') return s.trim();
    const ch = Array.isArray(j.choices) ? j.choices[0] : null;
    if (ch) {
      if (ch.message && typeof ch.message.content === 'string') return ch.message.content;
      if (ch.delta && typeof ch.delta.content === 'string') return ch.delta.content;
      if (typeof ch.text === 'string') return ch.text;
    }
    if (typeof j.output_text === 'string') return j.output_text;
    if (typeof j.content === 'string') return j.content;
    return '';
  }

  function apiErrorOf(text) {
    try {
      const j = JSON.parse(String(text || ''));
      if (j && j.error) return String((j.error && j.error.message) || j.error).slice(0, 160);
      if (j && j.message && !j.choices) return String(j.message).slice(0, 160);
    } catch (e) { /* 非 JSON */ }
    return '';
  }

  // 失败必须说清原因并给出可执行出路
  function failOf(status, err) {
    const kind = (err && err.kind) || '';
    if (status === 401 || status === 403) return { kind: 'auth', msg: '密钥无效或无权限（HTTP ' + status + '），检查设置里的密钥' };
    if (status === 404) return { kind: 'url', msg: '接口不存在（HTTP 404），地址应指向 /v1 或 /chat/completions' };
    if (status === 429) return { kind: 'rate', msg: '请求过于频繁（HTTP 429），稍后重试' };
    if (status >= 500) return { kind: 'server', msg: '模型服务异常（HTTP ' + status + '）' };
    if (status) return { kind: 'http', msg: '请求失败（HTTP ' + status + '）' };
    if (kind === 'timeout') return { kind: 'timeout', msg: '请求超时，模型未在时限内响应' };
    if (kind === 'network') return { kind: 'network', msg: '无法连接模型地址，检查网络与地址' };
    return { kind: 'unknown', msg: '翻译请求失败' };
  }

  // 缓存键必须包含"会改变译文"的所有输入：换协议模式/改提示词后旧译文不能再用
  function cacheKeyOf(vid, src, dst, model, mode) {
    return 'ysub:v2:' + [vid || '-', src || '-', dst || '-', model || '-', mode || '-'].join('|');
  }

  function isTargetLang(lang) {
    const t = String(CFG.mt.targetLang || '');
    const l = String(lang || '');
    if (!l) return false;
    if (/中文|汉语|chinese/i.test(t)) return /^zh/i.test(l);
    if (/英文|英语|english/i.test(t)) return /^en/i.test(l);
    if (/日文|日语|japanese/i.test(t)) return /^ja/i.test(l);
    if (/韩文|韩语|korean/i.test(t)) return /^ko/i.test(l);
    return false;
  }

  function buildBody(items, ctx, cfg) {
    const c = cfg || CFG.mt;
    const sys = [
      '你是字幕翻译引擎。把每条字幕翻译成' + c.targetLang + '。',
      '规则：',
      '1) 必须保留每条的 [[编号]] 行，编号与输入完全一致，不得改写或省略；',
      '2) 逐条一一对应，不合并不拆分，不增删条目；',
      '3) 译文口语化、简洁，不解释、不加注、不扩写；',
      '4) 只输出 [[编号]] 与译文，不要输出任何其他内容。',
    ].join('\n');
    const parts = [];
    if (ctx && ctx.length) {
      parts.push('【上文参考，仅用于理解语境，不要输出、不要翻译】');
      for (const x of ctx) parts.push('原文：' + x.text + '\n译文：' + x.trans);
      parts.push('');
    }
    parts.push('【待译】');
    for (let k = 0; k < items.length; k++) parts.push('[[' + k + ']]\n' + items[k].text);
    return {
      model: c.model || undefined,
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: parts.join('\n') },
      ],
      temperature: 0,
      stream: false,
    };
  }

  function buildPlainBody(items, cfg) {
    const c = cfg || CFG.mt;
    return {
      model: c.model || undefined,
      messages: [
        { role: 'system', content: '你是翻译引擎。把用户给出的每一行字幕逐行翻译成' + c.targetLang + '，行数与顺序必须完全一致，不合并不拆分，不解释，只输出译文。' },
        { role: 'user', content: items.map((x) => x.text).join('\n') },
      ],
      temperature: 0,
      stream: false,
    };
  }

  /* ---------------- 运行时状态 ---------------- */

  const state = {
    version: VERSION,
    href: '',
    videoId: '',
    lang: '',
    cues: [],
    capture: null,
    refetching: '',
    selfUrls: new Set(),
    stats: { responses: 0, parsed: 0, rejected: 0, refetch: 0, refetchFail: 0, refetchSkipped: 0, tlangIgnored: 0, emptyBody: 0, ccClicks: 0 },
  };

  function pageVideoId(href) {
    const s = href || location.href;
    try {
      const u = new URL(s);
      if (u.hostname === 'youtu.be') return u.pathname.slice(1).split('/')[0] || '';
      const v = u.searchParams.get('v');
      if (v) return v;
      const m = u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})/);
      return m ? m[1] : '';
    } catch (e) {
      return '';
    }
  }

  function fetchWithTimeout(url, ms) {
    if (typeof AbortController === 'function') {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), ms || 15000);
      return fetch(url, { credentials: 'include', signal: ac.signal }).finally(() => clearTimeout(timer));
    }
    return fetch(url, { credentials: 'include' });
  }

  function onTimedText(url, text, via) {
    state.stats.responses++;
    const events = parseAnyTimedText(text);
    if (!events) { state.stats.rejected++; return null; }
    const info = extractLabel(url);
    const cues = toCues(events, info.baseLang || info.lang);
    if (!cues.length) { state.stats.rejected++; return null; }

    const vid = info.videoId || pageVideoId();
    const prev = state.capture;
    if (prev && prev.url === url && prev.count === events.length) return prev;

    // tlang 轨是 YouTube 自己翻过的，绝不能覆盖已经拿到手的原文轨
    if (info.tlang && prev && !prev.info.tlang && prev.videoId === (vid || prev.videoId)) {
      state.stats.tlangIgnored++;
      log('ignore tlang capture: 已有原文轨');
      return prev;
    }

    const degraded = !!info.tlang;                 // 原文轨不可得时为 true
    state.stats.parsed++;
    state.videoId = vid || state.videoId;
    state.lang = info.baseLang || info.lang;
    state.cues = cues;
    view.idx = -1;
    state.capture = {
      url, via, info, cues, count: events.length, videoId: state.videoId,
      at: Date.now(), degraded,
    };
    log('capture', {
      via, vid: state.videoId, lang: state.lang, tlang: info.tlang || '-',
      pot: info.pot ? 'yes' : 'no', events: events.length, cues: cues.length, degraded,
    });

    if (info.tlang && info.pot) {
      // 真机实测（2026-12-09）：pot 是唯一开关——同签名 URL 带 pot 得 8079B/61 事件，
      // 去掉 pot 立刻变 200+0 字节。播放器自己发的请求带 pot，故可原样复用重取原文轨。
      refetchOriginal(url, state.videoId);         // 等原文轨到手再翻译
    } else {
      if (info.tlang) { state.stats.refetchSkipped++; log('tlang 且无 pot：保留译轨，标记 degraded'); }
      mtOnCapture();
    }
    return state.capture;
  }

  async function refetchOriginal(url, vid) {
    const info0 = extractLabel(url);
    const key = (vid || '') + '|' + info0.baseLang;
    if (state.refetching === key) return;
    state.refetching = key;
    let selfUrl = '';
    try {
      const u = new URL(url, location.origin);
      u.searchParams.delete('tlang');                // 只取原文轨；pot 等参数原样保留
      u.searchParams.set('fmt', 'json3');
      selfUrl = u.toString();
      state.selfUrls.add(selfUrl);                   // 自己发起的请求不计入捕获统计
      state.stats.refetch++;
      const res = await fetchWithTimeout(selfUrl, 15000);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const txt = await res.text();
      if (!txt || !txt.trim()) throw new Error('empty body (no pot)');
      const ev = parseAnyTimedText(txt);
      if (!ev) throw new Error('bad payload');
      const info = extractLabel(u.toString());
      const cues = toCues(ev, info.baseLang);
      if (!cues.length) throw new Error('empty cues');
      if (vid && pageVideoId() && pageVideoId() !== vid) return;
      state.cues = cues;
      state.lang = info.baseLang;
      view.idx = -1;
      state.capture = {
        url: u.toString(), via: 'refetch', info, cues, count: ev.length, videoId: vid,
        at: Date.now(), degraded: false,
      };
      log('refetch original ok', { lang: info.baseLang, cues: cues.length });
      mtOnCapture();
    } catch (e) {
      state.stats.refetchFail++;
      if (state.capture && state.capture.videoId === vid) state.capture.degraded = true;
      log('refetch original failed:', e.message);
      mtOnCapture();                                // 退回译轨：degraded 会拦住二次翻译
    } finally {
      if (selfUrl) state.selfUrls.delete(selfUrl);
      state.refetching = '';
    }
  }

  /* ---------------- 翻译层（Step 3） ---------------- */

  const MT_PREFIX = 'ysub:v2:';

  const STORAGE = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } },
    keys() {
      const out = [];
      try { for (let i = 0; i < localStorage.length; i++) out.push(localStorage.key(i)); } catch (e) { /* ignore */ }
      return out;
    },
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 油猴下用 GM_xmlhttpRequest 绕 CORS（本地模型/第三方接口必需），否则退回 fetch
  function httpPost(url, headers, data, timeout) {
    const ms = timeout || CFG.mt.timeout;
    if (typeof GM_xmlhttpRequest === 'function') {
      return new Promise((resolve, reject) => {
        let done = false;
        let req = null;
        const fin = (fn, v) => {
          if (done) return;
          done = true;
          if (req) mt.open.delete(req);
          fn(v);
        };
        try {
          req = GM_xmlhttpRequest({
            method: 'POST', url, headers, data, timeout: ms,
            onload: (r) => fin(resolve, { status: r.status, text: r.responseText || '' }),
            onerror: () => fin(reject, Object.assign(new Error('network'), { kind: 'network' })),
            ontimeout: () => fin(reject, Object.assign(new Error('timeout'), { kind: 'timeout' })),
            onabort: () => fin(reject, Object.assign(new Error('abort'), { kind: 'network' })),
          });
          if (req && typeof req.abort === 'function') mt.open.add(req);   // 换页时能主动掐断
        } catch (e) {
          fin(reject, Object.assign(new Error('gm-fail'), { kind: 'network' }));
        }
      });
    }
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ac ? setTimeout(() => { try { ac.abort(); } catch (e) { /* ignore */ } }, ms) : 0;
    return fetch(url, { method: 'POST', headers, body: data, signal: ac ? ac.signal : undefined })
      .then((r) => r.text().then((t) => ({ status: r.status, text: t })))
      .catch((e) => {
        const to = !!(e && (e.name === 'AbortError' || e.kind === 'timeout'));
        throw Object.assign(new Error(to ? 'timeout' : 'network'), { kind: to ? 'timeout' : 'network' });
      })
      .finally(() => { if (timer) clearTimeout(timer); });
  }

  let TRANSPORT = httpPost;

  const mt = {
    gen: 0, pending: new Set(),
    reqs: 0, batches: 0, done: 0, fail: 0, parseFail: 0, hits: 0,
    breakCount: 0, stopped: false, autoRetried: false, lastError: null,
    running: false, startedAt: 0, finishedAt: 0,
    cache: null, cacheKey: '', dirty: 0,
    byText: null, inflight: new Set(),
    tries: new Map(), open: new Set(), warmed: false, rounds: 0,
  };

  function abortOpen() {
    for (const req of mt.open) {
      try { if (req && typeof req.abort === 'function') req.abort(); } catch (e) { /* ignore */ }
    }
    mt.open.clear();
  }

  let queueGen = -1;

  function headersFor(c) {
    const h = { 'Content-Type': 'application/json' };
    const k = String((c && c.key) || '').trim();
    if (k) h.Authorization = 'Bearer ' + k;      // 空密钥不发头（实测该端点不带也能用）
    return h;
  }

  function ctxFor(i) {
    const n = Math.max(0, CFG.mt.context | 0);
    if (!n) return [];
    const out = [];
    for (let k = Math.max(0, i - n); k < i; k++) {
      const c = state.cues[k];
      if (c && c.text && c.trans) out.push({ text: c.text, trans: c.trans });
    }
    return out;
  }

  function loadCache() {
    const key = cacheKeyOf(state.videoId, state.lang, CFG.mt.targetLang, CFG.mt.model, CFG.mt.promptMode);
    mt.cacheKey = key;
    let map = null;
    const raw = STORAGE.get(key);
    if (raw) {
      try {
        const j = JSON.parse(raw);
        if (j && j.map && typeof j.map === 'object') map = j.map;
      } catch (e) { /* 坏数据当空 */ }
    }
    mt.cache = map || {};
    mt.dirty = 0;
    return Object.keys(mt.cache).length;
  }

  function trimVideos() {
    const max = Math.max(1, CFG.mt.cacheVideos | 0) - 1;
    const list = [];
    for (const k of STORAGE.keys()) {
      if (k.indexOf(MT_PREFIX) !== 0 || k === mt.cacheKey) continue;
      let at = 0;
      try { at = (JSON.parse(STORAGE.get(k)) || {}).at || 0; } catch (e) { at = 0; }
      list.push({ k, at });
    }
    if (list.length <= max) return 0;
    list.sort((a, b) => a.at - b.at);
    const drop = list.length - max;
    for (let i = 0; i < drop; i++) STORAGE.del(list[i].k);
    return drop;
  }

  function saveCache() {
    if (!mt.cacheKey || !mt.cache) return false;
    const keys = Object.keys(mt.cache);
    if (!keys.length) return false;
    const max = Math.max(1, CFG.mt.cacheItems | 0);
    if (keys.length > max) {
      const kept = {};
      for (const k of keys.slice(keys.length - max)) kept[k] = mt.cache[k];
      mt.cache = kept;
    }
    const payload = JSON.stringify({ v: 1, at: Date.now(), map: mt.cache });
    let ok = STORAGE.set(mt.cacheKey, payload);
    if (!ok) { trimVideos(); ok = STORAGE.set(mt.cacheKey, payload); }   // 配额满：清最旧视频再试一次
    mt.dirty = 0;
    if (ok) trimVideos();
    return ok;
  }

  function applyCache() {
    if (!mt.cache) return 0;
    let hit = 0;
    for (const c of state.cues) {
      if (c.trans) continue;
      const v = mt.cache[c.text];
      if (typeof v === 'string' && v) { c.trans = v; hit++; }
    }
    mt.hits += hit;
    if (hit) view.idx = -1;
    return hit;
  }

  function buildPending() {
    mt.pending.clear();
    mt.inflight.clear();
    mt.byText = new Map();
    const c = CFG.mt;
    if (!c.enabled || !normEndpoint(c.baseUrl)) return 0;
    if (!state.cues.length) return 0;
    if (state.capture && state.capture.degraded) return 0;   // 已经在看 YouTube 译轨，不再二次翻译
    if (isTargetLang(state.lang)) return 0;
    for (let i = 0; i < state.cues.length; i++) {
      const cu = state.cues[i];
      if (!cu || !cu.text) continue;
      const same = mt.byText.get(cu.text);
      if (same) same.push(i); else mt.byText.set(cu.text, [i]);
      if (!cu.trans) mt.pending.add(i);
    }
    return mt.pending.size;
  }

  // 取一批：从"离当前播放点最近"的那句开始，向后收集连续的待译句
  function takeBatch() {
    if (mt.stopped || !mt.pending.size) return null;
    const cues = state.cues;
    const v = view.video;
    const t = v && Number.isFinite(v.currentTime) ? v.currentTime : 0;
    let best = -1;
    let bestScore = Infinity;
    for (const i of mt.pending) {
      const c = cues[i];
      if (!c) { mt.pending.delete(i); continue; }
      if (mt.inflight.has(c.text)) continue;      // 另一路已在译同一句，别重复请求
      // 前方未播的按距离升序；已播过的排到后面（补最近看过的）
      const score = c.st >= t - 1 ? (c.st - t) : (1e6 + (t - c.en));
      if (score < bestScore) { bestScore = score; best = i; }
    }
    if (best < 0) return null;
    const list = [best];
    const seen = new Set([cues[best].text]);
    let chars = (cues[best].text || '').length;
    const maxItems = Math.max(1, CFG.mt.items | 0);
    // 首批只取 4 条：首句译文不必等一整批，冷启动能早 1–3 秒出双语
    const cap = mt.warmed ? maxItems : Math.min(4, maxItems);
    const maxChars = Math.max(80, CFG.mt.chars | 0);
    for (let j = best + 1; j < cues.length && list.length < cap; j++) {
      if (!mt.pending.has(j)) continue;
      const cj = cues[j];
      if (!cj) continue;
      if (seen.has(cj.text)) continue;            // 同批重复文本只译一次，回写时自动同步
      if (mt.inflight.has(cj.text)) continue;     // 另一路正在译同一句，别拉进本批
      if (cj.st - cues[list[list.length - 1]].en > 8) break;      // 间隔过大，语境断裂就另起一批
      if (chars + (cj.text || '').length > maxChars) break;
      list.push(j);
      seen.add(cj.text);
      chars += (cj.text || '').length;
    }
    const texts = [];
    for (const i of list) {
      mt.pending.delete(i);
      const t = cues[i].text;
      mt.inflight.add(t);
      texts.push(t);
    }
    mt.warmed = true;
    return { list, texts };
  }

  // 失败的句子必须放回队列：否则一次超时/429 就让这几十秒永久没有译文，且界面上毫无提示
  const MAX_TRIES = 3;
  function requeue(items, gen) {
    if (gen !== mt.gen) return;
    for (const it of items) {
      const n = (mt.tries.get(it.text) || 0) + 1;
      mt.tries.set(it.text, n);
      if (n > MAX_TRIES) continue;
      const c = state.cues[it.i];
      if (c && !c.trans) mt.pending.add(it.i);
    }
  }

  function writeBack(i, trans, gen) {
    if (gen !== mt.gen) return;
    const c = state.cues[i];
    if (!c) return;
    const t = String(trans == null ? '' : trans).trim();
    if (!t) { mt.fail++; return; }
    mt.tries.delete(c.text);
    const had = !!c.trans;
    c.trans = t;
    if (!had) mt.done++;                        // 已被同文本传播填过就不重复计数
    if (mt.cache) { mt.cache[c.text] = t; mt.dirty++; }
    // 同文本的重复句（副歌、ASR 复读）一次译完全部同步，不再重复请求
    const same = mt.byText && mt.byText.get(c.text);
    if (same) {
      for (const j of same) {
        if (j === i) continue;
        const cj = state.cues[j];
        if (!cj || cj.trans) continue;
        cj.trans = t;
        mt.done++;
        mt.pending.delete(j);
        if (view.idx === j) view.idx = -1;
      }
    }
    if (view.idx === i) view.idx = -1;          // 当前这句立刻重绘
    if (mt.dirty >= 24) saveCache();
  }

  function tripBreaker() {
    mt.breakCount++;
    if (mt.breakCount < 3 || mt.stopped) return;
    mt.stopped = true;
    const e = mt.lastError || {};
    log('mt stopped:', e.msg);
    const transient = e.kind === 'rate' || e.kind === 'timeout' || e.kind === 'network' || e.kind === 'server';
    if (transient && !mt.autoRetried) {
      mt.autoRetried = true;
      setTimeout(() => { if (mt.stopped) { log('mt auto retry'); mtRetry(); } }, 10000);
    }
  }

  async function retryOneByOne(items, gen) {
    const c = CFG.mt;
    const tries = Math.max(0, c.retry | 0);
    const plain = c.promptMode === 'plain';
    // 12 条 × 3 次 × 20s 串行 = 十几分钟卡死队列；批量格式失败只补前 6 条
    const list = items.slice(0, 6);
    if (items.length > list.length) requeue(items.slice(list.length), gen);   // 超出的回填，别丢
    for (const it of list) {
      if (gen !== mt.gen || mt.stopped) return;
      let ok = '';
      for (let k = 0; k <= tries && !ok; k++) {
        if (k) await sleep(400 * k);
        if (gen !== mt.gen) return;
        const one = [{ i: it.i, text: it.text }];
        try {
          mt.reqs++;
          const body = plain ? buildPlainBody(one, c) : buildBody(one, [], c);
          const res = await TRANSPORT(normEndpoint(c.baseUrl), headersFor(c), JSON.stringify(body), c.timeout);
          if (!res || res.status < 200 || res.status >= 300) {
            mt.lastError = failOf((res && res.status) || 0, null);
            continue;
          }
          const got = plain ? parsePlain(extractContent(res.text), 1) : parseNumbered(extractContent(res.text), 1);
          if (got && got[0]) ok = got[0];
          else mt.parseFail++;
        } catch (e) {
          mt.lastError = failOf(0, e);
        }
      }
      if (ok) writeBack(it.i, ok, gen);
      else { mt.fail++; log('mt item failed', { i: it.i, text: (it.text || '').slice(0, 40) }); }
    }
  }

  async function translateBatch(idxs, gen) {
    const c = CFG.mt;
    const cues = state.cues;
    const items = [];
    for (const i of idxs) {
      const cu = cues[i];
      if (cu && cu.text) items.push({ i, text: cu.text });
    }
    if (!items.length) return;
    const plain = c.promptMode === 'plain';
    const body = plain ? buildPlainBody(items, c) : buildBody(items, ctxFor(idxs[0]), c);
    mt.reqs++;
    mt.batches++;
    let res;
    try {
      res = await TRANSPORT(normEndpoint(c.baseUrl), headersFor(c), JSON.stringify(body), c.timeout);
    } catch (e) {
      if (gen !== mt.gen) return;                 // 换轨/换页时主动 abort，不能算进新一代的熔断
      mt.fail += items.length;
      mt.lastError = failOf(0, e);
      requeue(items, gen);
      tripBreaker();
      return;
    }
    if (gen !== mt.gen) return;
    if (!res || res.status < 200 || res.status >= 300) {
      const st = (res && res.status) || 0;
      mt.fail += items.length;
      mt.lastError = failOf(st, null);
      const apiMsg = res ? apiErrorOf(res.text) : '';
      if (apiMsg) mt.lastError.detail = apiMsg;
      requeue(items, gen);
      tripBreaker();
      return;
    }
    const raw = extractContent(res.text);
    if (!raw) {
      mt.fail += items.length;
      mt.lastError = { kind: 'empty', msg: '模型返回空内容' };
      requeue(items, gen);
      tripBreaker();
      return;
    }
    let got = plain ? parsePlain(raw, items.length) : parseNumbered(raw, items.length);
    if (!got) got = new Array(items.length).fill('');
    if (!got.some((x) => x)) {
      // 一条都没解析出来 = 整批格式失败；行数恰好对得上就按行兜底（小模型常丢编号）
      mt.parseFail++;
      const lines = raw.replace(/\r/g, '').split('\n').map((x) => x.trim()).filter(Boolean);
      if (items.length > 1 && lines.length === items.length) got = lines;
    }
    mt.breakCount = 0;
    const miss = [];
    for (let k = 0; k < items.length; k++) {
      if (got[k]) writeBack(items[k].i, got[k], gen);
      else miss.push(items[k]);
    }
    if (miss.length) await retryOneByOne(miss, gen);
  }

  async function worker(gen) {
    while (gen === mt.gen && !mt.stopped) {
      const b = takeBatch();
      if (!b) return;
      try { await translateBatch(b.list, gen); }
      catch (e) {
        mt.fail += b.list.length;
        log('mt batch error', e && e.message);
        requeue(b.list.map((i) => ({ i, text: (state.cues[i] || {}).text || '' })), gen);
      }
      finally { for (const t of b.texts) mt.inflight.delete(t); }
    }
  }

  async function runQueue(force) {
    const gen = mt.gen;
    if (!force && queueGen === gen) return;
    if (!mt.pending.size) return;
    queueGen = gen;
    mt.running = true;
    mt.stopped = false;
    if (!mt.startedAt) mt.startedAt = Date.now();
    const n = Math.max(1, Math.min(6, (CFG.mt.concurrency | 0) || 2));
    const jobs = [];
    for (let w = 0; w < n; w++) jobs.push(worker(gen));
    try { await Promise.all(jobs); } finally {
      if (queueGen === gen) {
        mt.running = false;
        // 所有 worker 都退出后若还有残留（多路 inflight 竞态），再扫一轮，别留空洞
        if (!mt.stopped && mt.pending.size && mt.rounds < 2) {
          mt.rounds++;
          queueGen = -1;
          runQueue(true);
        } else {
          mt.finishedAt = Date.now();
          saveCache();
          log('mt done', mtStats());
        }
      }
    }
  }

  function mtStats() {
    return {
      pending: mt.pending.size,
      reqs: mt.reqs, batches: mt.batches, done: mt.done, fail: mt.fail,
      hits: mt.hits, parseFail: mt.parseFail,
      cached: mt.cache ? Object.keys(mt.cache).length : 0,
      running: mt.running, stopped: mt.stopped,
      lastError: mt.lastError,
      ms: mt.startedAt ? (mt.finishedAt || Date.now()) - mt.startedAt : 0,
    };
  }

  function mtOnCapture() {
    mt.gen++;
    abortOpen();
    mt.stopped = false;
    mt.autoRetried = false;
    mt.breakCount = 0;
    mt.lastError = null;
    mt.reqs = 0; mt.batches = 0; mt.done = 0; mt.fail = 0; mt.parseFail = 0; mt.hits = 0;
    mt.startedAt = 0; mt.finishedAt = 0;
    mt.tries.clear();
    mt.warmed = false;
    mt.rounds = 0;
    loadCache();
    const hit = applyCache();
    const n = buildPending();
    log('mt capture', { lang: state.lang, cues: state.cues.length, cacheHit: hit, pending: n, key: mt.cacheKey });
    if (n) runQueue();
    return n;
  }

  function mtRetry() {
    mt.stopped = false;
    mt.breakCount = 0;
    mt.lastError = null;
    mt.tries.clear();
    mt.rounds = 0;
    buildPending();
    if (mt.pending.size) runQueue(true);
    return mt.pending.size;
  }

  function mtClearCache() {
    let n = 0;
    for (const k of STORAGE.keys()) {
      if (k.indexOf(MT_PREFIX) === 0) { STORAGE.del(k); n++; }
    }
    mt.cache = {}; mt.cacheKey = ''; mt.dirty = 0;
    return n;
  }

  function mtConfigure(patch) {
    if (!patch || typeof patch !== 'object') return mtPublic();
    for (const k of Object.keys(patch)) {
      if (!Object.prototype.hasOwnProperty.call(CFG.mt, k)) continue;
      const cur = CFG.mt[k];
      const v = patch[k];
      if (typeof cur === 'number') {
        const n = Number(v);
        if (!Number.isFinite(n)) continue;          // 0 是合法值（上文条数/重试次数），不能被 || 吞掉
        const f = fieldOf(k);
        CFG.mt[k] = f && f.min != null ? Math.max(f.min, Math.min(f.max, Math.round(n))) : n;
      } else if (typeof cur === 'boolean') CFG.mt[k] = !!v;
      else CFG.mt[k] = String(v == null ? '' : v);
    }
    if (typeof GM_setValue === 'function') {
      try { GM_setValue('ysub.mt', JSON.stringify(CFG.mt)); } catch (e) { /* ignore */ }
    }
    if (state.cues.length) mtOnCapture();
    return mtPublic();
  }

  function mtPublic() {
    return JSON.parse(JSON.stringify({
      enabled: CFG.mt.enabled,
      baseUrl: CFG.mt.baseUrl,
      endpoint: normEndpoint(CFG.mt.baseUrl),
      model: CFG.mt.model,
      hasKey: !!String(CFG.mt.key || '').trim(),
      targetLang: CFG.mt.targetLang,
      promptMode: CFG.mt.promptMode,
      items: CFG.mt.items,
      concurrency: CFG.mt.concurrency,
    }));
  }

  function mtLoadStored() {
    if (typeof GM_getValue !== 'function') return;
    try {
      const raw = GM_getValue('ysub.mt', '');
      if (!raw) return;
      const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (j && typeof j === 'object') {
        for (const k of Object.keys(j)) {
          if (!Object.prototype.hasOwnProperty.call(CFG.mt, k)) continue;
          const cur = CFG.mt[k];
          if (typeof cur === 'number') {
            const n = Number(j[k]);
            if (!Number.isFinite(n)) continue;
            const f = fieldOf(k);
            CFG.mt[k] = f && f.min != null ? Math.max(f.min, Math.min(f.max, Math.round(n))) : n;
          } else if (typeof cur === 'boolean') CFG.mt[k] = !!j[k];
          else CFG.mt[k] = String(j[k] == null ? '' : j[k]);
        }
      }
    } catch (e) { /* 忽略坏配置 */ }
  }

  /* ---------------- 设置面板（Step 4） ---------------- */

  const STORE_TOP = 'ysub.cfg';

  // 字段表 = 唯一事实来源：CFG.mt 的 14 个键全部在此，另加顶层 autoEnableCC。
  // 新增配置项时先加字段再加 CFG，测试会断言"无死键/无遗漏"。
  const FIELDS = [
    { k: 'baseUrl', label: '接口地址', kind: 'text', group: 'model', ph: 'https://xxx.com/v1 或 127.0.0.1:11434' },
    { k: 'model', label: '模型名', kind: 'text', group: 'model', ph: '留空则不发送 model 字段' },
    { k: 'key', label: '密钥', kind: 'password', group: 'model', ph: '留空则不发送 Authorization' },
    { k: 'targetLang', label: '目标语言', kind: 'text', group: 'mt', ph: '简体中文 / 繁體中文 / English / 日本語 / 한국어' },
    { k: 'promptMode', label: '协议模式', kind: 'select', group: 'mt', opts: [['id', '编号 [[n]]（通用模型）'], ['plain', '纯文本逐行（专用翻译模型）']] },
    { k: 'items', label: '每批条数', kind: 'num', group: 'mt', min: 2, max: 40 },
    { k: 'chars', label: '每批字符', kind: 'num', group: 'mt', min: 200, max: 4000, step: 100 },
    { k: 'concurrency', label: '并发', kind: 'num', group: 'mt', min: 1, max: 6 },
    { k: 'context', label: '上文条数', kind: 'num', group: 'mt', min: 0, max: 4 },
    { k: 'enabled', label: '翻译开关', kind: 'bool', group: 'beh' },
    { k: 'autoEnableCC', label: '自动开 CC', kind: 'bool', group: 'beh', top: true },
    { k: 'timeout', label: '超时(ms)', kind: 'num', group: 'adv', min: 3000, max: 120000, step: 1000 },
    { k: 'retry', label: '单条重试', kind: 'num', group: 'adv', min: 0, max: 5 },
    { k: 'cacheItems', label: '单视频缓存', kind: 'num', group: 'adv', min: 100, max: 5000, step: 100 },
    { k: 'cacheVideos', label: '缓存视频数', kind: 'num', group: 'adv', min: 1, max: 200 },
  ];

  function fieldOf(k) {
    for (const f of FIELDS) if (f.k === k) return f;
    return null;
  }

  function clampNum(raw, def, min, max) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return def;                                  // 空输入 = 保持原值，不静默变 0
    const n = Math.round(Number(s));
    if (!Number.isFinite(n)) return def;
    const lo = Number.isFinite(min) ? min : -Infinity;
    const hi = Number.isFinite(max) ? max : Infinity;
    return Math.max(lo, Math.min(hi, n));
  }

  function coerceField(f, raw, def) {
    if (f.kind === 'bool') return !!raw;
    if (f.kind === 'num') {
      const d = def != null ? def : (f.top ? CFG.autoEnableCC : CFG.mt[f.k]);
      return clampNum(raw, d, f.min, f.max);
    }
    if (f.kind === 'select') {
      const v = String(raw == null ? '' : raw);
      return f.opts.some((o) => o[0] === v) ? v : f.opts[0][0];
    }
    return String(raw == null ? '' : raw).trim();
  }

  function patchOfValues(vals) {
    const out = { mt: {}, top: {} };
    for (const f of FIELDS) {
      if (!vals || !Object.prototype.hasOwnProperty.call(vals, f.k)) continue;
      const v = coerceField(f, vals[f.k]);
      if (f.top) out.top[f.k] = v; else out.mt[f.k] = v;
    }
    return out;
  }

  function valuesOf(cfgMt, topCfg) {
    const out = {};
    for (const f of FIELDS) out[f.k] = f.top ? !!(topCfg && topCfg[f.k]) : (cfgMt || {})[f.k];
    return out;
  }

  // 地址归一预览：既要给出结果，也要把"为什么不能用"说清楚
  function endpointInfo(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (!s) return { ok: false, url: '', msg: '未填地址：只显示原文，不发起翻译' };
    if (s.length > 400) return { ok: false, url: '', msg: '地址过长（' + s.length + ' 字符），检查是否多粘贴了内容' };
    const spaced = /\s/.test(s);
    const url = normEndpoint(s);
    let u = null;
    try { u = new URL(url); } catch (e) { return { ok: false, url: '', msg: '无法解析为合法地址' }; }
    const host = u.hostname || '';
    if (!host) return { ok: false, url: '', msg: '地址缺少主机名（例如只写了 http://）' };
    const local = host === 'localhost' || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.charAt(0) === '[';
    if (!local && host.indexOf('.') < 0) {
      return { ok: false, url: '', msg: '主机名「' + host + '」不像有效域名；局域网主机请改填 IP' };
    }
    const notes = [];
    if (spaced) notes.push('已自动去除空格');
    if (u.protocol === 'http:') notes.push('明文 HTTP');
    return { ok: true, url, msg: url + (notes.length ? '（' + notes.join('，') + '）' : '') };
  }

  function exportConfig() {
    return JSON.stringify({ v: 1, mt: CFG.mt, autoEnableCC: !!CFG.autoEnableCC }, null, 2);
  }

  function parseConfig(text) {
    let j;
    try { j = JSON.parse(String(text == null ? '' : text)); } catch (e) { return { ok: false, msg: '不是合法 JSON', vals: null }; }
    if (!j || typeof j !== 'object' || Array.isArray(j)) return { ok: false, msg: '内容不是配置对象', vals: null };
    const mtIn = j.mt && typeof j.mt === 'object' ? j.mt : j;      // 兼容只贴 mt 段
    const vals = {};
    let n = 0;
    for (const f of FIELDS) {
      if (f.top) {
        if (typeof j.autoEnableCC === 'boolean') { vals[f.k] = j.autoEnableCC; n++; }
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(mtIn, f.k)) { vals[f.k] = mtIn[f.k]; n++; }
    }
    if (!n) return { ok: false, msg: '没找到可识别的配置项', vals: null };
    return { ok: true, msg: '识别到 ' + n + ' 项', vals };
  }

  function applyPatch(p) {
    if (p && p.mt && Object.keys(p.mt).length) mtConfigure(p.mt);
    if (p && p.top && typeof p.top.autoEnableCC === 'boolean') {
      CFG.autoEnableCC = p.top.autoEnableCC;
      saveTopConfig();
    }
    return mtPublic();
  }

  function loadTopConfig() {
    if (typeof GM_getValue !== 'function') return;
    try {
      const raw = GM_getValue(STORE_TOP, '');
      if (!raw) return;
      const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (j && typeof j.autoEnableCC === 'boolean') CFG.autoEnableCC = j.autoEnableCC;
    } catch (e) { /* 坏配置忽略 */ }
  }

  function saveTopConfig() {
    if (typeof GM_setValue !== 'function') return;
    try { GM_setValue(STORE_TOP, JSON.stringify({ autoEnableCC: !!CFG.autoEnableCC })); } catch (e) { /* ignore */ }
  }

  // 测试连接：用"当前表单值"发 1 条 Hello，回显状态码、耗时与首句译文
  async function testConn(c) {
    const cm = Object.assign({}, CFG.mt, c || {});
    const info = endpointInfo(cm.baseUrl);
    if (!info.ok) return { ok: false, msg: info.msg, ms: 0, status: 0 };
    const plain = cm.promptMode === 'plain';
    const items = [{ i: 0, text: 'Hello' }];
    const body = plain ? buildPlainBody(items, cm) : buildBody(items, [], cm);
    const t0 = Date.now();
    let res;
    try {
      res = await TRANSPORT(info.url, headersFor(cm), JSON.stringify(body), Math.min(cm.timeout || 20000, 30000));
    } catch (e) {
      return { ok: false, msg: failOf(0, e).msg, ms: Date.now() - t0, status: 0 };
    }
    const ms = Date.now() - t0;
    const st = (res && res.status) || 0;
    if (st < 200 || st >= 300) {
      const f = failOf(st, null);
      const d = res ? apiErrorOf(res.text) : '';
      return { ok: false, msg: f.msg + (d ? '（' + d + '）' : ''), ms, status: st };
    }
    const raw = extractContent(res.text);
    const got = plain ? parsePlain(raw, 1) : parseNumbered(raw, 1);
    const line = (got && got[0]) || '';
    if (!line) return { ok: false, msg: '返回内容无法解析，可切换「协议模式」再试', ms, status: st, raw: String(raw).slice(0, 120) };
    return { ok: true, msg: 'HTTP ' + st + ' · ' + ms + ' ms · 译文「' + line.slice(0, 40) + '」', ms, status: st, text: line };
  }

  const ui = { panel: null, inputs: {}, preview: null, testBtn: null, status: null, io: null, open: false };

  function setStatus(msg, ok) {
    if (!ui.status) return;
    ui.status.textContent = msg || '';
    if (msg) ui.status.setAttribute('data-ok', ok ? '1' : '0');
    else ui.status.removeAttribute('data-ok');
  }

  function mkEl(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  const PANEL_CSS = [
    '#ysub-panel{position:fixed;top:56px;right:12px;bottom:76px;width:318px;z-index:2147483000;',
    'display:flex;flex-direction:column;background:#1c1c1f;color:#e8e8ea;border:1px solid #3a3a40;',
    'border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.55);overflow:hidden;text-align:left;',
    'font:12px/1.45 "Roboto","PingFang SC","Microsoft YaHei",system-ui,sans-serif}',
    '#ysub-panel *{box-sizing:border-box}',
    '#ysub-panel .yp-head{display:flex;align-items:center;gap:7px;padding:9px 11px;background:#26262b;',
    'border-bottom:1px solid #3a3a40;font-size:13px;font-weight:600;flex:0 0 auto}',
    '#ysub-panel .yp-v{font-weight:400;color:#8a8a92;font-size:11px}',
    '#ysub-panel .yp-x{margin-left:auto;background:none;border:0;color:#9a9aa2;font-size:15px;',
    'cursor:pointer;padding:0 2px;line-height:1}',
    '#ysub-panel .yp-body{flex:1 1 auto;overflow:auto;padding:2px 11px 10px}',
    '#ysub-panel h4{margin:11px 0 5px;font-size:11px;font-weight:600;color:#9ab7d3;letter-spacing:.06em}',
    '#ysub-panel .yp-row{display:grid;grid-template-columns:72px 1fr;gap:8px;align-items:center;margin:5px 0}',
    '#ysub-panel .yp-row>label{color:#b6b6bd;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '#ysub-panel input[type=text],#ysub-panel input[type=password],#ysub-panel input[type=number],#ysub-panel select{',
    'width:100%;height:25px;padding:0 7px;background:#101013;color:#f0f0f2;border:1px solid #3d3d44;',
    'border-radius:5px;font:inherit;outline:none}',
    '#ysub-panel input:focus,#ysub-panel select:focus{border-color:#3ea6ff}',
    '#ysub-panel input[type=checkbox]{width:15px;height:15px;accent-color:#3ea6ff;margin:0}',
    '#ysub-panel .yp-hint{margin:1px 0 5px;color:#8a8a92;font-size:11px;word-break:break-all;line-height:1.35}',
    '#ysub-panel .yp-hint[data-ok="0"]{color:#ff8f7a}',
    '#ysub-panel .yp-hint[data-ok="1"]{color:#7fd18a}',
    '#ysub-panel .yp-btns{display:flex;gap:6px;flex-wrap:wrap;margin:5px 0}',
    '#ysub-panel button.yp-b{padding:4px 9px;background:#33333a;color:#e8e8ea;border:1px solid #47474f;',
    'border-radius:5px;font:inherit;cursor:pointer}',
    '#ysub-panel button.yp-b:hover{background:#3d3d46}',
    '#ysub-panel button.yp-b[data-pri="1"]{background:#2b6cb0;border-color:#2b6cb0}',
    '#ysub-panel button.yp-b:disabled{opacity:.55;cursor:default}',
    '#ysub-panel .yp-foot{display:flex;align-items:center;gap:6px;padding:8px 11px;border-top:1px solid #3a3a40;',
    'background:#202024;flex:0 0 auto}',
    '#ysub-panel .yp-status{flex:1 1 auto;color:#9a9aa2;font-size:11px;line-height:1.35;word-break:break-word;',
    'max-height:34px;overflow:hidden}',
    '#ysub-panel .yp-status[data-ok="1"]{color:#7fd18a}',
    '#ysub-panel .yp-status[data-ok="0"]{color:#ff8f7a}',
    '#ysub-panel textarea{width:100%;height:58px;background:#101013;color:#cfcfd6;border:1px solid #3d3d44;',
    'border-radius:5px;font:11px/1.4 ui-monospace,Menlo,monospace;padding:5px;resize:vertical;outline:none}',
  ].join('');

  function cssPanel() {
    if (document.getElementById('ysub-panel-style')) return;
    const s = document.createElement('style');
    s.id = 'ysub-panel-style';
    s.textContent = PANEL_CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  function buildRow(f) {
    const row = mkEl('div', 'yp-row');
    const lb = mkEl('label', '', f.label);
    lb.setAttribute('for', 'ysub-f-' + f.k);
    row.appendChild(lb);
    const val = f.top ? CFG.autoEnableCC : CFG.mt[f.k];
    let inp;
    if (f.kind === 'bool') {
      inp = document.createElement('input');
      inp.type = 'checkbox';
      inp.checked = !!val;
    } else if (f.kind === 'select') {
      inp = document.createElement('select');
      for (const o of f.opts) {
        const op = document.createElement('option');
        op.value = o[0];
        op.textContent = o[1];
        inp.appendChild(op);
      }
      inp.value = String(val == null ? '' : val);
    } else {
      inp = document.createElement('input');
      inp.type = f.kind === 'num' ? 'number' : (f.kind === 'password' ? 'password' : 'text');
      if (f.kind === 'num') {
        if (f.min != null) inp.min = String(f.min);
        if (f.max != null) inp.max = String(f.max);
        if (f.step) inp.step = String(f.step);
      }
      inp.value = String(val == null ? '' : val);
      if (f.ph) inp.placeholder = f.ph;
    }
    inp.id = 'ysub-f-' + f.k;
    inp.setAttribute('spellcheck', 'false');
    if (f.k === 'baseUrl') {
      inp.addEventListener('input', updatePreview);
      inp.addEventListener('change', updatePreview);
    }
    ui.inputs[f.k] = inp;
    row.appendChild(inp);
    return row;
  }

  function updatePreview() {
    if (!ui.preview) return;
    const el = ui.inputs.baseUrl;
    const info = endpointInfo(el ? el.value : CFG.mt.baseUrl);
    ui.preview.textContent = info.msg;
    ui.preview.setAttribute('data-ok', info.ok ? '1' : '0');
  }

  function readValues() {
    const v = {};
    for (const f of FIELDS) {
      const el = ui.inputs[f.k];
      if (!el) continue;
      v[f.k] = f.kind === 'bool' ? !!el.checked : el.value;
    }
    return v;
  }

  function refill() {
    for (const f of FIELDS) {
      const el = ui.inputs[f.k];
      if (!el) continue;
      const val = f.top ? CFG.autoEnableCC : CFG.mt[f.k];
      if (f.kind === 'bool') el.checked = !!val;
      else el.value = String(val == null ? '' : val);
    }
    updatePreview();
  }

  function saveSettings() {
    applyPatch(patchOfValues(readValues()));
    const info = endpointInfo(CFG.mt.baseUrl);
    setStatus('已保存并生效' + (info.ok ? '' : '；' + info.msg), info.ok ? 1 : 0);
    updatePreview();
    return mtPublic();
  }

  async function onTest() {
    const p = patchOfValues(readValues());
    const c = Object.assign({}, CFG.mt, p.mt);
    const info = endpointInfo(c.baseUrl);
    if (!info.ok) { setStatus(info.msg, 0); return info; }
    ui.testBtn.disabled = true;
    setStatus('测试中…（发送 1 条 Hello）', 1);
    let r;
    try { r = await testConn(c); } finally { ui.testBtn.disabled = false; }
    setStatus((r.ok ? '连接成功 · ' : '连接失败 · ') + r.msg, r.ok ? 1 : 0);
    return r;
  }

  function buildMaint() {
    const wrap = document.createElement('div');
    const b1 = mkEl('div', 'yp-btns');
    const clear = mkEl('button', 'yp-b', '清空翻译缓存');
    clear.addEventListener('click', () => {
      const n = mtClearCache();
      setStatus(n ? '已清除 ' + n + ' 个视频的缓存' : '没有可清除的缓存', 1);
    });
    const again = mkEl('button', 'yp-b', '重试翻译');
    again.addEventListener('click', () => {
      const n = mtRetry();
      setStatus(n ? '已重新排队 ' + n + ' 句' : '没有待译内容', n ? 1 : 0);
    });
    b1.appendChild(clear);
    b1.appendChild(again);
    wrap.appendChild(b1);

    const ta = document.createElement('textarea');
    ta.id = 'ysub-f-io';
    ta.setAttribute('spellcheck', 'false');
    ta.placeholder = '点「导出配置」把 JSON 填到这里；粘贴 JSON 后点「导入配置」';
    ui.io = ta;
    wrap.appendChild(ta);

    const b2 = mkEl('div', 'yp-btns');
    const ex = mkEl('button', 'yp-b', '导出配置');
    ex.addEventListener('click', () => {
      ta.value = exportConfig();
      setStatus('已导出到下方文本框，可复制保存', 1);
    });
    const im = mkEl('button', 'yp-b', '导入配置');
    im.addEventListener('click', () => {
      const r = parseConfig(ta.value);
      if (!r.ok) { setStatus(r.msg, 0); return; }
      applyPatch(patchOfValues(r.vals));
      refill();
      setStatus(r.msg + '，已生效', 1);
    });
    b2.appendChild(ex);
    b2.appendChild(im);
    wrap.appendChild(b2);
    return wrap;
  }

  function buildPanel() {
    const root = document.createElement('div');
    root.id = 'ysub-panel';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'YSUB 设置');

    const head = mkEl('div', 'yp-head');
    head.appendChild(mkEl('span', '', '双语字幕设置'));
    head.appendChild(mkEl('span', 'yp-v', 'v' + VERSION));
    const x = mkEl('button', 'yp-x', '✕');
    x.setAttribute('title', '关闭（Esc）');
    x.addEventListener('click', closeSettings);
    head.appendChild(x);
    root.appendChild(head);

    const body = mkEl('div', 'yp-body');
    ui.inputs = {};
    const groups = [['model', '模型'], ['mt', '翻译'], ['beh', '行为'], ['adv', '高级（一般不用改）']];
    for (const g of groups) {
      body.appendChild(mkEl('h4', '', g[1]));
      for (const f of FIELDS) {
        if (f.group !== g[0]) continue;
        body.appendChild(buildRow(f));
        if (f.k === 'baseUrl') {
          ui.preview = mkEl('div', 'yp-hint', '');
          body.appendChild(ui.preview);
        }
      }
      if (g[0] === 'model') {
        const bar = mkEl('div', 'yp-btns');
        ui.testBtn = mkEl('button', 'yp-b', '测试连接');
        ui.testBtn.addEventListener('click', onTest);
        bar.appendChild(ui.testBtn);
        body.appendChild(bar);
      }
    }
    body.appendChild(mkEl('h4', '', '字幕样式'));
    const styleRow = mkEl('div', 'yp-row');
    styleRow.appendChild(mkEl('label', '', '显示模式'));
    const modeSel = document.createElement('select');
    for (const o of [['bilingual', '双语'], ['orig', '仅原文'], ['trans', '仅译文']]) {
      const op = document.createElement('option');
      op.value = o[0];
      op.textContent = o[1];
      modeSel.appendChild(op);
    }
    modeSel.value = view.mode;
    modeSel.addEventListener('change', () => setMode(modeSel.value));
    styleRow.appendChild(modeSel);
    body.appendChild(styleRow);

    const bgRow = mkEl('div', 'yp-row');
    bgRow.appendChild(mkEl('label', '', '字幕背板'));
    const bgBox = document.createElement('input');
    bgBox.type = 'checkbox';
    bgBox.checked = !!view.bg;
    bgBox.addEventListener('change', () => setBg(bgBox.checked));
    bgRow.appendChild(bgBox);
    body.appendChild(bgRow);

    body.appendChild(mkEl('h4', '', '维护'));
    body.appendChild(buildMaint());
    root.appendChild(body);

    const foot = mkEl('div', 'yp-foot');
    const save = mkEl('button', 'yp-b', '保存');
    save.setAttribute('data-pri', '1');
    save.addEventListener('click', saveSettings);
    const close = mkEl('button', 'yp-b', '关闭');
    close.addEventListener('click', closeSettings);
    ui.status = mkEl('span', 'yp-status', '');
    foot.appendChild(save);
    foot.appendChild(close);
    foot.appendChild(ui.status);
    root.appendChild(foot);
    return root;
  }

  function onKey(e) {
    if (!ui.open) return;
    if (e.key === 'Escape' || e.key === 'Esc' || e.keyCode === 27) {
      e.preventDefault();
      e.stopPropagation();
      closeSettings();
    }
  }

  // 面板底边贴着控制条上沿：普通模式在播放器右下方，全屏时整体上移，绝不压进度条
  function placePanel() {
    if (!ui.panel) return;
    let b = 76;
    try {
      const cb = document.querySelector('.ytp-chrome-bottom');
      if (cb) {
        const r = cb.getBoundingClientRect();
        if (r.top > 0 && r.top < window.innerHeight) b = Math.max(16, Math.round(window.innerHeight - r.top + 8));
      }
    } catch (e) { /* ignore */ }
    ui.panel.style.bottom = b + 'px';
  }

  function onResize() { placePanel(); }

  // 全屏元素在 top layer，会盖住 body 下的任何内容；面板必须搬进全屏元素里才看得见
  function onFsChange() {
    if (!ui.panel) return;
    const target = document.fullscreenElement || document.body;
    if (ui.panel.parentElement !== target) {
      try { target.appendChild(ui.panel); } catch (e) { /* ignore */ }
    }
    placePanel();
  }

  function closeSettings() {
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('fullscreenchange', onFsChange, true);
    window.removeEventListener('resize', onResize);
    if (ui.panel && ui.panel.parentNode) ui.panel.parentNode.removeChild(ui.panel);
    ui.panel = null;
    ui.inputs = {};
    ui.preview = null;
    ui.testBtn = null;
    ui.status = null;
    ui.io = null;
    ui.open = false;
    return true;
  }

  function openSettings() {
    if (!document.body) return false;
    cssPanel();
    if (ui.panel && ui.panel.parentNode) ui.panel.parentNode.removeChild(ui.panel);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', onResize);
    ui.panel = buildPanel();
    document.body.appendChild(ui.panel);
    ui.open = true;
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('fullscreenchange', onFsChange, true);
    window.addEventListener('resize', onResize);
    onFsChange();
    updatePreview();
    setStatus('改动点「保存」即生效，无需刷新', 1);
    try { if (ui.inputs.baseUrl && ui.inputs.baseUrl.focus) ui.inputs.baseUrl.focus(); } catch (e) { /* ignore */ }
    return true;
  }

  /* ---------------- 渲染层（Step 2） ---------------- */

  const CSS_TEXT = [
    // 藏原生：用 <html> 属性做开关，不碰原生元素的内联样式（.caption-window 只在该句有字幕时才存在）
    'html[data-ysub="on"] .caption-window{display:none!important}',
    '#ysub-overlay{position:absolute;left:0;right:0;margin:0 auto;display:flex;flex-direction:column;',
    'align-items:center;gap:.16em;pointer-events:none;z-index:40;text-align:center;opacity:0;',
    'transition:opacity .12s linear,bottom .12s ease;will-change:opacity,bottom;line-height:1.3;-webkit-font-smoothing:antialiased;',
    'font-family:"YouTube Sans","Roboto","PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif}',
    '#ysub-overlay[data-show="1"]{opacity:1}',
    '#ysub-overlay .ysub-line{max-width:100%;white-space:pre-line;word-break:break-word;',
    'text-shadow:0 0 2px rgba(0,0,0,.92),0 1px 3px rgba(0,0,0,.85),0 0 9px rgba(0,0,0,.6)}',
    '#ysub-orig{color:rgba(255,255,255,.82);font-size:1em;font-weight:500}',
    '#ysub-trans{color:#fff;font-size:1.22em;font-weight:600}',
    // 双语模式下给译文行留位：译文逐条到达时不会把原文顶得上下跳
    '#ysub-overlay[data-mode="bilingual"] #ysub-trans{min-height:1.3em}',
    '#ysub-overlay[data-mode="bilingual"] #ysub-trans[hidden]{display:block;visibility:hidden}',
    // 可选背板：亮场景下纯描边仍会糊，底板才是稳定可读的解
    '#ysub-overlay[data-bg="1"] .ysub-line{background:rgba(8,8,10,.62);padding:.06em .38em;',
    'border-radius:.22em;-webkit-box-decoration-break:clone;box-decoration-break:clone;text-shadow:none}',
    '#ysub-note{color:#ffd479;font-size:.76em;font-weight:600;text-shadow:0 1px 2px rgba(0,0,0,.9)}',
    '#ysub-note[data-act="1"]{pointer-events:auto;cursor:pointer;text-decoration:underline}',
    '#ysub-orig[hidden],#ysub-trans[hidden],#ysub-note[hidden]{display:none}',
  ].join('');

  const view = {
    el: null, orig: null, trans: null, note: null,
    host: null, video: null, ro: null, mo: null, cuesRef: null, bottomNow: '',
    idx: -1, raf: 0, running: false,
    enabled: true, mode: 'bilingual', noteText: '', bg: false,
    dirtyBottom: true,
    frames: 0, paints: 0, remounts: 0, errors: 0,
  };

  function ensureCSS() {
    if (document.getElementById('ysub-style')) return;
    const s = document.createElement('style');
    s.id = 'ysub-style';
    s.textContent = CSS_TEXT;
    (document.head || document.documentElement).appendChild(s);
  }

  function pickHost() {
    const v = view.video && view.video.isConnected ? view.video : document.querySelector(SEL.video);
    if (v && v.closest) {
      const p = v.closest(SEL.playerAlt) || v.closest(SEL.player);
      if (p) return p;
    }
    const list = [SEL.player, SEL.playerAlt, SEL.playerOuter];
    for (const s of list) {
      const el = document.querySelector(s);
      if (el) return el;
    }
    return null;
  }

  function mkLine(id, cls) {
    const d = document.createElement('div');
    d.id = id;
    if (cls) d.className = cls;
    d.setAttribute('dir', 'auto');                 // 阿拉伯文/希伯来文由浏览器自判 RTL
    return d;
  }

  function buildOverlay() {
    const el = document.createElement('div');
    el.id = 'ysub-overlay';
    el.setAttribute('data-show', '0');
    el.setAttribute('data-mode', view.mode);
    el.setAttribute('data-bg', view.bg || CFG.render.bg ? '1' : '0');
    el.setAttribute('aria-hidden', 'true');
    el.style.bottom = CFG.render.bottom;
    el.style.width = CFG.render.width;

    const note = mkLine('ysub-note');
    note.setAttribute('hidden', '');
    // 中断提示可点重试：错误文案要给用户一个出路，而不是内部 API 名
    if (note.addEventListener) {
      note.addEventListener('click', () => { if (note.getAttribute('data-act') === '1') mtRetry(); });
    }
    const orig = mkLine('ysub-orig', 'ysub-line');
    const trans = mkLine('ysub-trans', 'ysub-line');
    trans.setAttribute('hidden', '');

    el.appendChild(note);
    el.appendChild(orig);
    el.appendChild(trans);
    view.el = el; view.orig = orig; view.trans = trans; view.note = note;
  }

  function measure() {
    try {
      const h = (view.host && view.host.clientHeight) || 0;
      if (!h || !view.el) return;
      const r = CFG.render;
      const fs = Math.max(r.minFont, Math.min(r.maxFont, Math.round(h * r.baseFont)));
      view.el.style.fontSize = fs + 'px';
    } catch (e) { view.errors++; }
  }

  function updateBottom() {
    const host = view.host;
    if (!host || !view.el) return;
    let b = CFG.render.bottom;
    const cb = host.querySelector ? host.querySelector('.ytp-chrome-bottom') : null;
    if (cb) {
      try {
        // 本版 YouTube 的 ytp-autohide 不可靠（隐藏时也可能不存在），改用控制条自身 opacity 判定
        const op = parseFloat(getComputedStyle(cb).opacity);
        if (isFinite(op) && op > 0.05) {
          let h = cb.offsetHeight || 0;
          if (!h && typeof cb.getBoundingClientRect === 'function') {
            h = Math.round(cb.getBoundingClientRect().height || 0);
          }
          if (h > 0) b = Math.round(h + CFG.render.controlGap) + 'px';
        }
      } catch (e) { view.errors++; }
    }
    if (b !== view.bottomNow) {
      view.bottomNow = b;
      view.el.style.bottom = b;
    }
  }

  function mount() {
    if (!view.enabled) return false;
    const host = pickHost();
    if (!host) return false;
    if (!view.el) buildOverlay();
    if (view.el.parentElement !== host) {
      if (view.el.parentElement) view.el.parentElement.removeChild(view.el);
      host.appendChild(view.el);
      view.remounts++;
    }
    if (view.host !== host) {
      view.host = host;
      view.bottomNow = '';
      view.dirtyBottom = true;
      measure();
      updateBottom();
      if (typeof ResizeObserver === 'function') {
        try {
          if (view.ro) view.ro.disconnect();
          view.ro = new ResizeObserver(() => measure());
          view.ro.observe(host);
        } catch (e) { view.errors++; }
      }
      // 控制条显隐只改 class，用 MutationObserver 打脏标记，别每 6 帧强制一次样式计算
      if (typeof MutationObserver === 'function') {
        try {
          if (view.mo) view.mo.disconnect();
          view.mo = new MutationObserver(() => { view.dirtyBottom = true; });
          view.mo.observe(host, { attributes: true, subtree: true, attributeFilter: ['class'] });
        } catch (e) { view.mo = null; view.errors++; }
      } else {
        view.mo = null;
      }
    }
    try {
      const cs = getComputedStyle(host);
      if (cs && cs.position === 'static') host.style.position = 'relative';
    } catch (e) { view.errors++; }
    ensureCSS();
    syncNativeHidden();
    return true;
  }

  // 只有真的拿到字幕才隐藏原生 CC；解析失败/空响应时把画面还给 YouTube
  function syncNativeHidden() {
    const on = view.enabled && state.cues.length > 0;
    const root = document.documentElement;
    if (on === (root.getAttribute('data-ysub') === 'on')) return;
    try {
      if (on) root.setAttribute('data-ysub', 'on');
      else root.removeAttribute('data-ysub');
    } catch (e) { view.errors++; }
  }

  function setLine(node, text) {
    if (!node) return;
    if (node.textContent !== text) node.textContent = text;
    if (text) node.removeAttribute('hidden');
    else node.setAttribute('hidden', '');
  }

  function paint(i) {
    if (!view.el) return;
    // 索引相同也要比一次 cues 引用：换视频/换轨时数组会被整体替换，索引却可能碰巧不变
    const sameCues = view.cuesRef === state.cues;
    if (i === view.idx && sameCues) return;
    view.cuesRef = state.cues;
    view.idx = i;
    const c = i >= 0 ? state.cues[i] : null;
    if (!c || (!c.text && !c.trans)) {
      view.el.setAttribute('data-show', '0');
      return;
    }
    const orig = (c.text || '').trim();
    const trans = (c.trans || '').trim();
    let a = '';
    let b = '';
    if (view.mode === 'orig') {
      a = orig;
    } else if (view.mode === 'trans') {
      b = trans || orig;                            // 还没译就退回原文，绝不空屏
    } else {
      a = orig;
      b = trans;
    }
    if (view.el.getAttribute('data-mode') !== view.mode) view.el.setAttribute('data-mode', view.mode);
    setLine(view.orig, a);
    setLine(view.trans, b);
    view.paints++;
    view.el.setAttribute('data-show', '1');
  }

  function updateNote() {
    const cap = state.capture;
    let want = '';
    let act = false;
    if (view.enabled) {
      if (cap && cap.degraded) want = '当前是 YouTube 机器译轨，建议在播放器里选原始语言字幕';
      else if (mt.stopped && mt.lastError) {
        const e = mt.lastError;
        want = '翻译中断：' + (e.msg || '') + (e.detail ? '（' + e.detail + '）' : '') + ' · 点击重试';
        act = true;
      }
    }
    if (want === view.noteText) return;
    view.noteText = want;
    if (act) view.note.setAttribute('data-act', '1');
    else view.note.removeAttribute('data-act');
    setLine(view.note, want);
  }

  function tickOnce() {
    if (!view.enabled) return;
    view.frames++;
    if (!view.video || !view.video.isConnected) {
      if (view.frames % 15 === 0 || !view.video) view.video = document.querySelector(SEL.video);
    }
    if (!view.el || !view.el.isConnected || !view.host || !view.host.isConnected) {
      if (!mount()) { if (view.el) view.el.setAttribute('data-show', '0'); return; }
    } else if (view.el.parentElement !== view.host) {
      mount();
    }
    syncNativeHidden();
    const host = view.host;
    const ad = !!(host && host.classList && host.classList.contains(SEL.adClass));
    if (ad) { paint(-1); return; }                  // 广告期不挡画面
    if (view.mo ? view.dirtyBottom : view.frames % 6 === 0) {
      view.dirtyBottom = false;
      updateBottom();                               // 控制条显隐时抬高字幕，避免压进度条
    }
    const v = view.video;
    if (!v) { paint(-1); return; }
    paint(syncIndex(state.cues, v.currentTime, CFG.render.grace));
    updateNote();
  }

  function startLoop() {
    if (view.running) return;
    view.running = true;
    const step = () => {
      if (!view.running) return;
      view.raf = requestAnimationFrame(step);
      try { tickOnce(); } catch (e) { view.errors++; log('render error', e); }
    };
    view.raf = requestAnimationFrame(step);
  }

  function stopLoop() {
    view.running = false;
    if (view.raf) {
      try { cancelAnimationFrame(view.raf); } catch (e) { view.errors++; }
      view.raf = 0;
    }
  }

  function setMode(m) {
    const v = m === 'orig' || m === 'trans' ? m : 'bilingual';
    if (v === view.mode) return view.mode;
    view.mode = v;
    view.idx = -1;
    saveViewState();
    tickOnce();
    return view.mode;
  }

  function setBg(on) {
    view.bg = !!on;
    if (view.el) view.el.setAttribute('data-bg', view.bg ? '1' : '0');
    saveViewState();
    return view.bg;
  }

  function setEnabled(on) {
    view.enabled = !!on;
    if (view.enabled) {
      startLoop();
      mount();
      view.idx = -1;
      tickOnce();
    } else {
      stopLoop();
      if (view.el) view.el.setAttribute('data-show', '0');
      try { document.documentElement.removeAttribute('data-ysub'); } catch (e) { view.errors++; }
    }
    return view.enabled;
  }

  function viewReset() {
    if (view.mo) { try { view.mo.disconnect(); } catch (e) { /* ignore */ } view.mo = null; }
    view.idx = -1;
    view.cuesRef = null;
    view.bottomNow = '';
    view.video = null;
    view.noteText = '';
  }

  // 显示偏好要活过刷新：模式/背板以前全在内存里，一刷新就回默认
  const STORE_VIEW = 'ysub.view';
  function loadViewState() {
    if (typeof GM_getValue !== 'function') return;
    try {
      const raw = GM_getValue(STORE_VIEW, '');
      if (!raw) return;
      const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (!j || typeof j !== 'object') return;
      if (j.mode === 'orig' || j.mode === 'trans' || j.mode === 'bilingual') view.mode = j.mode;
      if (typeof j.bg === 'boolean') view.bg = j.bg;
    } catch (e) { /* 坏配置忽略 */ }
  }
  function saveViewState() {
    if (typeof GM_setValue !== 'function') return;
    try { GM_setValue(STORE_VIEW, JSON.stringify({ mode: view.mode, bg: view.bg })); } catch (e) { /* ignore */ }
  }

  /* ---------------- 抓取层 ---------------- */

  function installHook() {
    if (window.__YSUB_HOOK__) return;
    window.__YSUB_HOOK__ = VERSION;

    const XO = XMLHttpRequest.prototype.open;
    const XS = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (m, u) {
      try {
        this.__ysubUrl = typeof u === 'string' ? u : (u && u.href) || '';
      } catch (e) { /* 保底：不影响原逻辑 */ }
      return XO.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      const u = this.__ysubUrl;
      if (u && RE_TT.test(u)) {
        this.addEventListener('load', () => {
          try {
            let t = '';
            if (this.responseType === '' || this.responseType === 'text') t = this.responseText;
            else if (this.responseType === 'json') t = JSON.stringify(this.response);
            if (!t) { state.stats.emptyBody++; log('empty timedtext body (xhr)'); return; }
            onTimedText(u, t, 'xhr');
          } catch (e) { log('xhr handler error', e); }
        });
      }
      return XS.apply(this, arguments);
    };

    if (typeof window.fetch === 'function') {
      const OF = window.fetch;
      window.fetch = function (input) {
        let u = '';
        try {
          u = typeof input === 'string' ? input : (input && input.url) || '';
        } catch (e) { /* ignore */ }
        const p = OF.apply(this, arguments);
        if (u && RE_TT.test(u) && !state.selfUrls.has(u)) {
          p.then((r) => {
            try {
              r.clone().text().then((t) => {
                if (!t) { state.stats.emptyBody++; log('empty timedtext body (fetch)'); return; }
                onTimedText(u, t, 'fetch');
              }).catch(() => {});
            } catch (e) { /* ignore */ }
          }).catch(() => {});
        }
        return p;
      };
    }
    log('hook installed');
  }

  function enableCC() {
    if (!CFG.autoEnableCC) return false;
    const btn = document.querySelector(SEL.cc);
    if (!btn) return false;
    if (btn.getAttribute('aria-pressed') === 'true') return true;
    btn.click();
    state.stats.ccClicks++;
    log('cc clicked');
    return true;
  }

  // 判断成功与否只看"有没有抓到字幕"：点一次就永久放弃，会漏掉播放器还没就绪的那一下
  const ccTry = { vid: '', n: 0, at: 0 };
  function ensureCC() {
    if (!CFG.autoEnableCC) return;
    const vid = pageVideoId();
    if (!vid) return;
    if (state.capture && state.capture.videoId === vid && state.cues.length) return;
    if (ccTry.vid !== vid) { ccTry.vid = vid; ccTry.n = 0; ccTry.at = 0; }
    if (ccTry.n >= 6 || Date.now() - ccTry.at < 2000) return;
    const btn = document.querySelector(SEL.cc);
    if (!btn) return;
    if (btn.getAttribute('aria-pressed') === 'true') return;
    ccTry.n++;
    ccTry.at = Date.now();
    enableCC();
  }

  function onNavigate() {
    const href = location.href;
    const vid = pageVideoId(href);
    if (href === state.href && vid === state.videoId) return;
    state.href = href;
    state.videoId = vid;
    state.capture = null;
    state.cues = [];
    state.lang = '';
    state.refetching = '';
    // 翻译层：换代并清空，旧队列的写回会因 gen 不符被丢弃
    mt.gen++;
    abortOpen();                                   // 旧视频的在途请求立刻掐断，不占端点也不等超时
    mt.pending.clear();
    mt.inflight.clear();
    mt.cache = null;
    mt.cacheKey = '';
    mt.dirty = 0;
    mt.stopped = false;
    mt.autoRetried = false;
    mt.breakCount = 0;
    mt.lastError = null;
    mt.running = false;
    mt.tries.clear();
    mt.warmed = false;
    mt.rounds = 0;
    viewReset();
    log('nav reset', vid || '(no id)');
  }

  function boot() {
    // 菜单先注册：解析失败/播放器不存在时也要有入口
    try {
      if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand('YSUB 设置', openSettings);
        GM_registerMenuCommand('YSUB 切换字幕模式（双语/原文/译文）', () => {
          const order = ['bilingual', 'orig', 'trans'];
          setMode(order[(order.indexOf(view.mode) + 1) % order.length]);
          log('mode →', view.mode);
        });
        GM_registerMenuCommand('YSUB 字幕背景板 开/关', () => setBg(!view.bg));
      }
    } catch (e) { log('menu register failed', e); }
    state.href = location.href;
    state.videoId = pageVideoId();
    mtLoadStored();
    loadTopConfig();
    loadViewState();
    installHook();
    document.addEventListener('yt-navigate-finish', onNavigate, true);
    document.addEventListener('yt-navigate-start', onNavigate, true);
    window.addEventListener('yt-page-data-updated', onNavigate, true);
    // 关标签页时把最后不足 24 条的译文补存，别让尾巴蒸发
    window.addEventListener('pagehide', () => {
      if (mt.dirty) saveCache();
    });

    // 渲染层：先挂载再起 rAF（document-start 时播放器还不存在，挂载会自然失败并在后续帧重试）
    mount();
    startLoop();

    let ticks = 0;
    const timer = setInterval(() => {
      ticks++;
      onNavigate();
      if (document.querySelector(SEL.video)) ensureCC();
      if (ticks > 120) clearInterval(timer);       // 约 60s 后停止轮询（导航事件仍会触发）
    }, 500);
  }

  /* ---------------- 调试 API ---------------- */

  const core = {
    decodeEntities, parseTimedText, parseTimedTextXml, parseAnyTimedText, extractLabel, isCJK,
    normalizeEvents, mergeCues, dedupeStarts, fixTiming, toCues, chunkCues, syncIndex, pageVideoId,
    normEndpoint, parseNumbered, parsePlain, extractContent, apiErrorOf, failOf,
    cacheKeyOf, isTargetLang, buildBody, buildPlainBody, endpointInfo,
  };

  const api = {
    version: VERSION,
    config: CFG,
    state,
    core,
    cues: () => state.cues,
    capture: () => state.capture,
    stats: () => JSON.parse(JSON.stringify(state.stats)),
    dump: () => JSON.stringify({
      video: state.videoId,
      lang: state.lang,
      degraded: !!(state.capture && state.capture.degraded),
      cues: state.cues,
    }, null, 2),
    copy: () => {
      const s = api.dump();
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(s);
      } catch (e) { /* ignore */ }
      return s;
    },
    enableCC,
    view: () => ({
      enabled: view.enabled,
      mode: view.mode,
      bg: view.bg,
      idx: view.idx,
      mounted: !!(view.el && view.el.isConnected),
      host: view.host ? (view.host.id || view.host.className || 'player') : '',
      fontSize: view.el ? view.el.style.fontSize : '',
      note: view.noteText,
      frames: view.frames,
      paints: view.paints,
      remounts: view.remounts,
      errors: view.errors,
      hostConnected: !!(view.host && view.host.isConnected),
      hostIsParent: !!(view.host && view.el && view.host === view.el.parentElement),
      ad: !!(view.host && view.host.classList && view.host.classList.contains(SEL.adClass)),
    }),
    render: () => { tickOnce(); return view.idx; },
    invalidate: () => { view.idx = -1; },     // 原地改 state.cues[i].trans 后调用，强制重绘
    mt: {
      stats: mtStats,
      config: mtPublic,
      configure: mtConfigure,
      endpoint: () => normEndpoint(CFG.mt.baseUrl),
      retry: mtRetry,
      clearCache: mtClearCache,
      pending: () => Array.from(mt.pending),
      setTransport: (fn) => { TRANSPORT = typeof fn === 'function' ? fn : httpPost; },
      saveCache,
      loadCache,
    },
    setMode,
    setBg,
    setEnabled,
    toggle: () => setEnabled(!view.enabled),
    openSettings,
    settings: {
      open: openSettings,
      close: closeSettings,
      isOpen: () => ui.open,
      fields: FIELDS,
      coerce: (k, raw) => {
        const f = fieldOf(k);
        return f ? coerceField(f, raw) : null;
      },
      patchOf: patchOfValues,
      valuesOf,
      readValues,
      refill,
      save: saveSettings,
      test: onTest,
      exportConfig,
      parseConfig,
      apply: applyPatch,
      endpointInfo,
      testConn,
    },
  };

  try {
    window.__YSUB_CORE__ = core;
    window.__YSUB__ = api;
  } catch (e) { /* ignore */ }

  if (/^(.+\.)?youtube(-nocookie)?\.com$|^youtu\.be$/.test(location.hostname)) {
    boot();
  }
})();

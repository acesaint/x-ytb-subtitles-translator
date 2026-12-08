/* 最小 DOM 桩：只实现脚本用到的 API，用于离线断言渲染层。不追求标准完整性。 */
'use strict';

function parseSel(sel) {
  const s = String(sel).trim();
  if (s[0] === '#') return { id: s.slice(1) };
  if (s[0] === '.') return { cls: s.slice(1) };
  return { tag: s.toLowerCase() };
}

function matches(el, sel) {
  const p = parseSel(sel);
  if (p.id != null) return el.attrs.id === p.id;
  if (p.cls != null) return el._classes.indexOf(p.cls) > -1;
  return el.tagName.toLowerCase() === p.tag;
}

function splitSels(sel) {
  return String(sel).split(',').map((x) => x.trim()).filter(Boolean);
}

class El {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.doc = doc;
    this.children = [];
    this.parentElement = null;
    this.attrs = Object.create(null);
    this.style = {};
    this._text = '';
    this._classes = [];
    this.clientHeight = 0;
    this.clientWidth = 0;
    this.offsetHeight = 0;
    this.offsetWidth = 0;
    const self = this;
    this.classList = {
      add() { for (const c of arguments) if (self._classes.indexOf(c) < 0) self._classes.push(c); },
      remove() {
        const rm = Array.prototype.slice.call(arguments);
        self._classes = self._classes.filter((c) => rm.indexOf(c) < 0);
      },
      contains(c) { return self._classes.indexOf(c) > -1; },
      toggle(c) { if (self.classList.contains(c)) self.classList.remove(c); else self.classList.add(c); },
    };
  }

  get id() { return this.attrs.id || ''; }
  set id(v) { this.attrs.id = String(v); }
  get className() { return this._classes.join(' '); }
  set className(v) { this._classes = String(v).split(/\s+/).filter(Boolean); }

  setAttribute(k, v) {
    if (k === 'class') { this.className = v; return; }
    if (k === 'id') { this.id = v; return; }
    this.attrs[k] = String(v);
  }
  getAttribute(k) {
    if (k === 'class') return this.className || null;
    return k in this.attrs ? this.attrs[k] : null;
  }
  hasAttribute(k) {
    if (k === 'class') return this._classes.length > 0;
    return k in this.attrs;
  }
  removeAttribute(k) {
    if (k === 'class') { this._classes = []; return; }
    delete this.attrs[k];
  }

  appendChild(c) {
    if (c.parentElement) c.parentElement.removeChild(c);
    c.parentElement = this;
    this.children.push(c);
    return c;
  }
  removeChild(c) {
    const i = this.children.indexOf(c);
    if (i >= 0) this.children.splice(i, 1);
    if (c.parentElement === this) c.parentElement = null;
    return c;
  }

  get textContent() {
    if (this.children.length) return this._text + this.children.map((c) => c.textContent).join('');
    return this._text;
  }
  set textContent(v) {
    for (const c of this.children) c.parentElement = null;
    this.children = [];
    this._text = String(v);
  }

  getBoundingClientRect() {
    return {
      x: 0, y: 0, top: 0, left: 0,
      width: this.clientWidth, height: this.clientHeight,
      right: this.clientWidth, bottom: this.clientHeight,
    };
  }

  get isConnected() {
    let n = this;
    while (n.parentElement) n = n.parentElement;
    return n === this.doc.documentElement;
  }

  closest(sel) {
    let n = this;
    while (n) {
      if (matches(n, sel)) return n;
      n = n.parentElement;
    }
    return null;
  }

  querySelector(sel) {
    const sels = splitSels(sel);
    const walk = (node) => {
      for (const c of node.children) {
        if (sels.some((s) => matches(c, s))) return c;
        const r = walk(c);
        if (r) return r;
      }
      return null;
    };
    return walk(this);
  }

  querySelectorAll(sel) {
    const sels = splitSels(sel);
    const out = [];
    const walk = (node) => {
      for (const c of node.children) {
        if (sels.some((s) => matches(c, s))) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
}

class Doc {
  constructor() {
    this.listeners = {};
    this.readyState = 'complete';
    this.documentElement = new El('html', this);
    this.head = new El('head', this);
    this.body = new El('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }
  createElement(t) { return new El(t, this); }
  getElementById(id) { return this.documentElement.querySelector('#' + id); }
  querySelector(sel) { return this.documentElement.querySelector(sel); }
  querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  fire(t, ev) { (this.listeners[t] || []).forEach((fn) => fn(ev || {})); }
}

class XHRStub {
  open() {}
  send() {}
  addEventListener() {}
}

/* 建一个页面：document + 可控 rAF + getComputedStyle */
function makePage() {
  const doc = new Doc();
  const frames = [];
  let seq = 0;
  const page = { doc, frames };

  page.runFrames = (n) => {
    for (let k = 0; k < n; k++) {
      const batch = frames.splice(0, frames.length);
      if (!batch.length) return k;
      for (const f of batch) f.fn();
    }
    return n;
  };
  page.pending = () => frames.length;

  const box = {
    window: {},
    document: doc,
    location: {
      hostname: 'www.youtube.com',
      href: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      origin: 'https://www.youtube.com',
    },
    navigator: {},
    console: { log: () => {}, warn: () => {}, error: () => {} },
    URL,
    URLSearchParams,
    AbortController,
    XMLHttpRequest: XHRStub,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame(fn) { seq += 1; frames.push({ id: seq, fn }); return seq; },
    cancelAnimationFrame(id) {
      const i = frames.findIndex((f) => f.id === id);
      if (i >= 0) frames.splice(i, 1);
    },
    getComputedStyle(el) {
      const st = (el && el.style) || {};
      return {
        position: st.position || 'static',
        opacity: st.opacity === undefined ? '1' : String(st.opacity),
      };
    },
  };
  box.window.window = box.window;
  box.window.addEventListener = () => {};
  box.globalThis = box;

  page.box = box;
  return page;
}

/* 造一个 #movie_player + <video>，rect 880x495 */
function addPlayer(page, opts) {
  const o = opts || {};
  const player = page.doc.createElement('div');
  player.id = o.id || 'movie_player';
  player.className = 'html5-video-player';
  player.clientHeight = o.h || 495;
  player.clientWidth = o.w || 880;
  const video = page.doc.createElement('video');
  video.currentTime = 0;
  player.appendChild(video);
  page.doc.body.appendChild(player);
  return { player, video };
}

module.exports = { El, Doc, makePage, addPlayer };

# YouTube 双语字幕（极简）

一个约 1,950 行的用户脚本（Tampermonkey / Violentmonkey）。它把 YouTube 播放器自己拉下来的字幕抓过来，用**你自己的**大模型翻成双语，叠在画面上。

不依赖任何第三方字幕站，不注入广告，不上传你的观看记录。翻译请求只发往你填的那一个地址。

![全屏下的双语字幕](docs/fullscreen.jpg)

---

## 它做什么，不做什么

**做**：给 YouTube 视频加双语字幕。原文轨来自 YouTube 自带的 CC，译文来自你配置的 OpenAI 兼容端点。

**不做**：不翻译网页正文，不做 PDF / 电子书，不做全站替换。这是一个从沉浸式翻译里**只抠出 YouTube 字幕这一块**、然后重写的实现——因为原版 6.6 MB，而这个功能只需要其中的一小部分。

---

## 为什么必须"劫持"而不是"自己拼 URL"

这是整个项目唯一的关键判断，值得单独说清楚。

YouTube 的字幕接口是 `/api/timedtext?v=...&lang=...&fmt=json3`。看上去参数齐全就能取，实际不行：**缺 `pot` 参数时，接口一律返回 HTTP 200 + 0 字节**。`pot` 由播放器在运行时生成，脚本无法自行构造。

所以做法反过来：不去猜 URL，而是在页面里**劫持播放器自己发出的那个请求**（同时挂 `XMLHttpRequest` 和 `fetch`），把响应体截下来自己解析。

- 代价：必须等播放器请求字幕（通常是打开 CC 那一刻）。
- 收益：拿到的永远是当前视频**真实可用**的轨道，不用维护语言列表、不用处理地区限制。

副作用是：脚本必须先于页面脚本运行，所以 `@run-at document-start`。

---

## 安装

1. 浏览器装 [Tampermonkey](https://www.tampermonkey.net/)（Violentmonkey 同样可用）。
2. 点这里安装：**[yt-sub.user.js](https://raw.githubusercontent.com/acesaint/x-ytb-subtitles-translator/main/yt-sub.user.js)**
   （如果浏览器直接显示了源码而不是弹出安装框，改用 [jsDelivr 地址](https://cdn.jsdelivr.net/gh/acesaint/x-ytb-subtitles-translator@main/yt-sub.user.js)）
3. 打开任意有 CC 的 YouTube 视频，点播放器右下角 **CC**。
4. 打开油猴菜单 → **YSUB 设置**，填接口地址与模型名，点**测试连接**。

第一次安装时 `接口地址` 是空的——此时脚本**不翻译**，只接管字幕显示（原文单语）。填了地址才开始出译文。

---

## 配置

面板共 17 项（15 项配置 + 2 项显示），分六组。以下只列需要理解的：

| 项 | 说明 |
|---|---|
| **接口地址** | OpenAI 兼容的 base，例如 `https://xxx.com/v1`、`http://127.0.0.1:11434`、`http://192.168.1.9:8000/v1`。填 `127.0.0.1:11434` 这种不带协议的也能识别（会按本机补 `http://`）。 |
| **模型名** | 例如 `Index-Translate-35B-A3B`、`hy-mt3-1.8b-8q`。留空则不发送 `model` 字段。 |
| **密钥** | 留空则**不发送** `Authorization` 头。不需要密钥的公共端点就该留空。 |
| **目标语言** | 自由文本：`简体中文` / `繁體中文` / `English` / `日本語` / `한국어`。 |
| **协议模式** | `编号 [[n]]`：通用对话模型用（脚本按编号对齐，容忍模型多说废话）。`纯文本逐行`：专用翻译模型用（要求输出行数与输入严格相等）。 |
| **每批条数 / 字符** | 默认 12 条 / 1200 字符。太大容易超时，太小请求数暴涨。 |
| **上文条数** | 带前 N 条已译句作为参考，改善指代与语气连贯。0 表示不带。 |
| **单视频缓存 / 缓存视频数** | 译文按 `视频ID + 源语言 + 目标语言 + 模型 + 协议模式` 做键缓存，重看不重复请求。 |
| **显示模式 / 字幕背板** | 双语、仅原文、仅译文；背板给亮场景一个半透明底。两项都会记住，也可用油猴菜单切换。 |

设置面板：

![设置面板](docs/panel.jpg)

---

## 支持的端点

任何实现 `POST {baseUrl}/chat/completions` 的服务：

- **公共端点**（无需密钥）：如 B 站 `Index-Translate`，`https://index-translate.bilibili.com/v1` + 模型 `Index-Translate-35B-A3B`，密钥留空。
- **本地推理**：llama.cpp / Ollama / LM Studio / vLLM 的 OpenAI 兼容层。
- **专用翻译模型**：如 `HY-MT3-1.8B-8Q`，切到「纯文本逐行」模式效果更好。

「测试连接」发一条 `Hello`，回显 `HTTP 码 · 耗时 · 译文`，用的是**当前表单里的值**——没保存也能先试。

---

## 实测数据

在 Chrome 157 + 真实 YouTube 页面（CDP 驱动，非模拟）下测得：

| 场景 | 结果 |
|---|---|
| 自动生成英文字幕（59 句） | 59/59 译出，**3 次请求**，3.8–5.4 s |
| 人工上传英文字幕（27 句） | 27/27，6.0 s |
| 阿拉伯语源（32 句） | 32/32，6.9 s |
| 测试连接 | HTTP 200 · 472 ms |
| 后台标签播放 20 s | 请求数保持 3，无重复请求 |
| 缓存体积 | 1 个视频 1,256 B；30 个视频上界约 38 KB |

关键优化：同一视频里大量句子是重复的（59 句只有 21 句唯一），所以批次构建时先按文本去重，命中缓存的不再发包——这是请求数从 5 降到 3 的原因。

---

## 已知限制（实测得出，不是猜测）

1. **全屏时按 Esc，浏览器会先退出全屏**，脚本拦不住，所以面板不会同时关闭。再按一次 Esc 才关面板。这是浏览器的默认行为，`preventDefault` 无效。
2. **Shorts 不自动开 CC**。`#shorts-player` 支持 `setOption`，但 Shorts 界面没有 CC 按钮，脚本无法替你打开字幕轨。只有 Short 本身带 CC 时才可能有字幕。
3. **剧场 / 全屏下打开设置面板会盖住字幕右端**。面板固定在播放器右侧 320 px，这是有意的取舍——关掉面板立即恢复，字幕布局不做让步。
4. 只处理**当前已选中的字幕轨**。要换语言，用 YouTube 自己的 CC 菜单。

---

## 开发与测试

```
tests/run.js       79 项  纯函数（解析 / 合并 / 对齐 / 分块 / 元数据）
tests/hook.js      61 项  劫持集成（含真实样本回归）
tests/view.js      66 项  渲染与同步（最小 DOM 桩）
tests/mt.js       130 项  翻译层（协议解析 / 重试 / 回填 / 缓存 / 并发）
tests/settings.js 119 项  设置面板（字段一致性 / 类型夹取 / 导入导出）
                 ─────
                 455 项
```

纯逻辑测试零依赖，`node tests/run.js` 直接跑：

```bash
for f in run hook view mt settings; do node tests/$f.js; done
```

两个真机驱动需要本机 Chrome，通过 CDP 直连，不需要 Playwright：

```bash
node tests/live.js --track=en --mt          # 单视频：劫持 → 渲染 → 翻译全链路
node tests/live.js --mt --shot              # 顺带截图
node tests/scenarios.js --mt --headful      # 8 场景验收：剧场/全屏/广告/后台/Shorts/冷启动
```

`--headful` 是必须的：无头 Chrome 会拒绝 `requestFullscreen`，且失败后页面转为 `hidden`、`requestAnimationFrame` 停摆，会制造假失败。

脚本体积预算 88 KB，当前约 83 KB。测试里有一条断言会检查 `FIELDS` 与 `CFG.mt` 的键**双向一致**——新增配置项时漏加字段或留下死键都会直接失败。

---

## 许可

MIT，见 [LICENSE](LICENSE)。

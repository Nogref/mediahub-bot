/**
 * The card app: an MCP App (https://modelcontextprotocol.io/extensions/apps)
 * that Open WebUI shows in the chat for the bot's command tools. It draws the
 * bot's Discord messages as cards (embeds, fields, posters, buttons, menus),
 * presses their buttons, and keeps them live by reading them again on the
 * schedule the bot gives (fast while something downloads, stopping once a
 * request is done).
 *
 * Talks to Open WebUI over postMessage (JSON-RPC, MCP Apps 2026-01-26):
 * ui/initialize → tool result → resources/read for every refresh and tap.
 * Everything is in this one page; it loads nothing but poster images.
 */

export const CARD_URI = "ui://mediahub-bot/card.html";
export const CARD_APP_MIME = "text/html;profile=mcp-app";
/** Where card pictures come from (posters, artwork, Discord emoji). */
export const CARD_CSP = {
  resourceDomains: [
    "https://image.tmdb.org",
    "https://artworks.thetvdb.com",
    "https://assets.fanart.tv",
    "https://coverartarchive.org",
    "https://*.archive.org",
    "https://lastfm.freetls.fastly.net",
    "https://cdn.discordapp.com",
  ],
};

export function cardAppHtml(): string {
  return HTML;
}

// No backticks or template placeholders below: it's one String.raw literal.
const HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Card</title>
<style>
:root{--card:#fff;--border:rgba(17,24,39,.10);--text:#111827;--muted:#6b7280;--faint:#9ca3af;--soft:#f4f4f5;--code:#f4f4f5;--track:#e4e4e7;
  --sec:#e4e4e7;--sec-text:#18181b;--sec-hover:#d4d4d8;--link:#2563eb;--shadow:0 1px 2px rgba(0,0,0,.04),0 6px 16px -8px rgba(0,0,0,.08);--danger-text:#b91c1c;--danger-soft:#fef2f2;--ok:#16a34a}
:root.dark{--card:#1f1f1f;--border:rgba(255,255,255,.08);--text:#ececec;--muted:#a1a1aa;--faint:#71717a;--soft:#2a2a2a;--code:#2a2a2a;--track:#3f3f46;
  --sec:#303033;--sec-text:#ececec;--sec-hover:#3b3b40;--link:#7aa7ff;--shadow:none;--danger-text:#fca5a5;--danger-soft:rgba(220,38,38,.12);--ok:#4ade80}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:transparent}
body{font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,"Noto Sans",sans-serif;color:var(--text);-webkit-font-smoothing:antialiased;padding:2px 1px 4px}
a{color:var(--link);text-decoration:none}
a:hover{text-decoration:underline}
.msg{margin:0 0 10px}
.msg:last-child{margin-bottom:0}
.content{margin:0 0 6px;white-space:normal;word-wrap:break-word}
.embed{position:relative;display:flex;flex-direction:column;gap:8px;background:var(--card);border:1px solid var(--border);border-left:4px solid var(--accent,#a1a1aa);
  border-radius:12px;padding:12px 14px 12px 14px;box-shadow:var(--shadow);max-width:560px}
.embed+.embed{margin-top:8px}
.embed-main{display:flex;gap:14px;align-items:flex-start}
.embed-text{flex:1;min-width:0;display:flex;flex-direction:column;gap:6px}
.author{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600}
.author img{width:20px;height:20px;border-radius:50%}
.title{font-size:15px;font-weight:650;line-height:1.35;letter-spacing:-.005em}
.title a{color:var(--text)}
.desc{word-wrap:break-word}
.thumb{width:84px;flex:0 0 84px;border-radius:8px;object-fit:cover;aspect-ratio:2/3;background:var(--soft)}
.image{width:100%;max-height:340px;object-fit:cover;border-radius:8px;background:var(--soft)}
.fields{display:grid;gap:8px 16px;margin-top:2px}
.field{min-width:0}
.fname{font-size:12px;font-weight:650;color:var(--muted);margin-bottom:1px}
.fval{word-wrap:break-word}
.footer{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--muted)}
.footer img{width:18px;height:18px;border-radius:50%}
.rows{display:flex;flex-direction:column;gap:8px;margin-top:8px;max-width:560px}
.row{display:flex;flex-wrap:wrap;gap:8px}
.btn{appearance:none;border:0;border-radius:8px;height:32px;padding:0 14px;font:inherit;font-size:13.5px;font-weight:550;cursor:pointer;display:inline-flex;align-items:center;gap:6px;
  background:var(--sec);color:var(--sec-text);transition:background-color .12s,opacity .12s,transform .06s;max-width:100%}
.btn span.label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.btn:hover{background:var(--sec-hover)}
.btn:active{transform:translateY(1px)}
.btn.s1{background:#5865f2;color:#fff}.btn.s1:hover{background:#4752c4}
.btn.s3{background:#248046;color:#fff}.btn.s3:hover{background:#1a6334}
.btn.s4{background:#da373c;color:#fff}.btn.s4:hover{background:#a12828}
.btn:disabled{opacity:.5;cursor:default;transform:none}
.btn .ext{opacity:.7;font-size:12px}
.btn .emoji{font-size:15px;line-height:1}
.btn img.emoji{width:18px;height:18px}
.spin{width:14px;height:14px;border-radius:50%;border:2px solid currentColor;border-right-color:transparent;animation:spin .7s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
select{appearance:none;width:100%;max-width:560px;height:38px;border-radius:8px;border:1px solid var(--border);background:var(--card);color:var(--text);font:inherit;padding:0 34px 0 12px;
  background-image:linear-gradient(45deg,transparent 50%,var(--muted) 50%),linear-gradient(135deg,var(--muted) 50%,transparent 50%);background-position:calc(100% - 18px) 16px,calc(100% - 13px) 16px;background-size:5px 5px;background-repeat:no-repeat;cursor:pointer}
select:disabled{opacity:.5;cursor:default}
/* Only the menu follows the theme: a color-scheme on the page itself makes Chrome paint the frame opaque. */
.dark select{color-scheme:dark}
.status{display:flex;align-items:center;gap:6px;margin-top:6px;font-size:12px;color:var(--faint)}
.dot{width:7px;height:7px;border-radius:50%;background:var(--ok);box-shadow:0 0 0 0 rgba(74,222,128,.6);animation:pulse 2s infinite}
@keyframes pulse{0%{box-shadow:0 0 0 0 rgba(74,222,128,.55)}70%{box-shadow:0 0 0 6px rgba(74,222,128,0)}100%{box-shadow:0 0 0 0 rgba(74,222,128,0)}}
.note{margin-top:8px;padding:8px 12px;border-radius:8px;background:var(--soft);font-size:13px;max-width:560px}
.note.error{background:var(--danger-soft);color:var(--danger-text)}
.children{margin-top:10px;padding-left:12px;border-left:2px solid var(--border)}
.children .msg{margin-bottom:8px}
.bar{display:inline-block;vertical-align:middle;width:96px;max-width:40%;height:7px;border-radius:99px;background:var(--track);overflow:hidden;margin-right:6px}
.bar>span{display:block;height:100%;border-radius:99px;background:linear-gradient(90deg,#5865f2,#7c86ff);transition:width .6s ease}
code{font:12.5px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--code);padding:1px 5px;border-radius:5px}
pre{margin:4px 0;padding:8px 10px;background:var(--code);border-radius:8px;overflow:auto}
pre code{padding:0;background:none}
blockquote{margin:2px 0;padding-left:10px;border-left:3px solid var(--border);color:var(--muted)}
.h1{font-size:17px;font-weight:700}.h2{font-size:15.5px;font-weight:700}.h3{font-size:14.5px;font-weight:700}
.sub{font-size:12px;color:var(--muted)}
.spoiler{background:var(--track);color:transparent;border-radius:4px;cursor:pointer}
.spoiler.shown{color:inherit;background:var(--soft)}
img.emoji{width:20px;height:20px;vertical-align:-4px;object-fit:contain}
.muted{color:var(--muted)}
.loading{color:var(--faint);font-size:13px;padding:8px 2px}
@media (max-width:440px){.thumb{width:64px;flex-basis:64px}.fields{grid-template-columns:1fr 1fr !important}}
</style>
</head>
<body>
<div id="root"><div class="loading">Loading…</div></div>
<script>
(function () {
  "use strict";
  var root = document.getElementById("root");
  var nextId = 1;
  var pending = {};
  var cards = [];          // [{ id, read, etag, poll, timer, busy, note, gone }]
  var fallbackText = "";
  var started = false;

  // ---- talking to Open WebUI (JSON-RPC over postMessage) ----------------------
  function send(m) { window.parent.postMessage(m, "*"); }
  function request(method, params) {
    var id = nextId++;
    send({ jsonrpc: "2.0", id: id, method: method, params: params });
    return new Promise(function (resolve, reject) {
      pending[id] = { resolve: resolve, reject: reject };
      setTimeout(function () { if (pending[id]) { delete pending[id]; reject(new Error("The bot didn't answer in time.")); } }, 75000);
    });
  }
  function notify(method, params) { send({ jsonrpc: "2.0", method: method, params: params || {} }); }
  window.addEventListener("message", function (ev) {
    if (ev.source !== window.parent) return;
    var m = ev.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.method === undefined && m.id !== undefined) {
      var p = pending[m.id];
      if (!p) return;
      delete pending[m.id];
      if (m.error) p.reject(new Error(m.error.message || "Request failed")); else p.resolve(m.result);
      return;
    }
    if (m.method === "ui/notifications/tool-result") onResult(m.params || {});
    else if (m.method === "ui/notifications/host-context-changed") applyContext(m.params || {});
    else if (m.method === "ui/resource-teardown") { stopAll(); if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} }); }
    else if (m.method === "ping" && m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} });
    else if (m.id !== undefined && m.method && m.method.indexOf("notifications/") !== 0) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
  });

  function applyContext(ctx) {
    if (ctx.theme) document.documentElement.classList.toggle("dark", ctx.theme === "dark");
  }

  async function readJson(uri) {
    var res = await request("resources/read", { uri: uri });
    var c = res && res.contents && res.contents[0];
    if (!c || typeof c.text !== "string") throw new Error("The bot sent something unexpected.");
    return JSON.parse(c.text);
  }

  // ---- the tool result: which cards to show ------------------------------------
  function onResult(result) {
    var meta = (result && result._meta && result._meta["mediahub/cards"]) || null;
    var list = (meta && meta.cards) || [];
    var texts = ((result && result.content) || []).filter(function (b) { return b.type === "text"; }).map(function (b) { return b.text; });
    fallbackText = texts.join("\n").replace(/^Shown to them[^\n]*\n?/, "").slice(0, 600);
    cards = list.map(function (r) { return { id: r.card.id, read: r, etag: r.etag, poll: r.poll, timer: 0, busy: null, note: null, gone: false }; });
    render();
    // The snapshot may be old (the chat was reopened): look right away.
    cards.forEach(function (c) { schedule(c, 50); });
  }

  // ---- live updates ---------------------------------------------------------------
  function schedule(c, ms) {
    clearTimeout(c.timer);
    if (!ms || c.gone) return;
    c.timer = setTimeout(function () { refresh(c); }, ms);
  }
  async function refresh(c) {
    if (document.visibilityState === "hidden") { c.waiting = true; return; }
    try {
      var r = await readJson("mediahub://card/" + c.id + "?v=" + encodeURIComponent(c.etag || ""));
      apply(c, r);
    } catch (e) {
      schedule(c, Math.min(60000, Math.max(5000, (c.poll || 5000) * 2)));
      return;
    }
    schedule(c, c.poll);
  }
  function apply(c, r) {
    if (r.gone) { c.gone = true; c.note = { text: r.error || "This card isn't live any more.", error: false }; c.poll = 0; render(); return; }
    if (r.poll !== undefined) c.poll = r.poll;
    if (!r.unchanged && r.card) { c.read = r; c.etag = r.etag; render(); }
    else if (r.unchanged) { c.checked = Date.now(); updateStatus(); }
    c.checked = Date.now();
  }
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState !== "visible") return;
    cards.forEach(function (c) { if (c.waiting) { c.waiting = false; schedule(c, 50); } });
  });
  function stopAll() { cards.forEach(function (c) { clearTimeout(c.timer); c.gone = true; }); }

  // ---- taps ------------------------------------------------------------------------
  function nonce() {
    var a = new Uint8Array(12);
    crypto.getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
  }
  async function tap(c, button, choice) {
    if (c.busy || c.gone) return;
    c.busy = button;
    c.note = null;
    render();
    var uri = "mediahub://press/" + c.id + "?button=" + encodeURIComponent(button) + (choice != null ? "&choice=" + encodeURIComponent(choice) : "") + "&n=" + nonce();
    try {
      var r = await readJson(uri);
      c.busy = null;
      if (r.error) c.note = { text: r.error, error: !r.gone };
      apply(c, r);
      if (!r.gone) c.poll = Math.min(c.poll || 3000, 3000);
    } catch (e) {
      c.busy = null;
      c.note = { text: "Couldn't reach the bot: " + e.message, error: true };
    }
    render();
    schedule(c, 1500);
  }

  // ---- Discord-style text -----------------------------------------------------------
  function esc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function safeUrl(u) { return /^https?:\/\//i.test(u) ? u : null; }
  function md(src) {
    if (!src) return "";
    var keep = [];
    var hold = function (html) { keep.push(html); return "\u0000" + (keep.length - 1) + "\u0000"; };
    var s = String(src);
    s = s.replace(/\x60\x60\x60(?:[a-z0-9_+-]*\n)?([\s\S]*?)\x60\x60\x60/gi, function (_, code) { return hold("<pre><code>" + esc(code.replace(/\n$/, "")) + "</code></pre>"); });
    s = s.replace(/\x60([^\x60\n]+)\x60/g, function (_, code) { return hold("<code>" + esc(code) + "</code>"); });
    s = esc(s);
    // links, timestamps, custom emoji
    s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, function (_, t, u) { return hold('<a href="' + u + '">' + t + "</a>"); });
    s = s.replace(/&lt;t:(-?\d+)(?::([tTdDfFR]))?&gt;/g, function (_, t, f) { return hold('<time data-t="' + t + '" data-f="' + (f || "f") + '">' + fmtTime(Number(t), f || "f") + "</time>"); });
    s = s.replace(/&lt;(a?):([A-Za-z0-9_]+):(\d+)&gt;/g, function (_, a, n, id) { return hold('<img class="emoji" alt=":' + n + ':" title=":' + n + ':" src="https://cdn.discordapp.com/emojis/' + id + "." + (a ? "gif" : "png") + '?size=48">'); });
    s = s.replace(/&lt;@[!&]?\d+&gt;/g, "@someone").replace(/&lt;#\d+&gt;/g, "#channel");
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<]+[^\s<.,:;"')\]])/g, function (_, pre, u) { return pre + hold('<a href="' + u + '">' + u + "</a>"); });
    // download bars: ▰▰▰▱▱▱▱▱▱▱ 30%
    s = s.replace(/([▰▱]{4,})\s*(\d{1,3})%/g, function (_, b, p) { return hold('<span class="bar" role="progressbar" aria-valuenow="' + p + '"><span style="width:' + Math.min(100, Number(p)) + '%"></span></span><b>' + p + "%</b>"); });
    // inline styles
    s = s.replace(/\|\|([\s\S]+?)\|\|/g, '<span class="spoiler">$1</span>');
    s = s.replace(/\*\*\*([\s\S]+?)\*\*\*/g, "<b><i>$1</i></b>");
    s = s.replace(/\*\*([\s\S]+?)\*\*/g, "<b>$1</b>");
    s = s.replace(/__([\s\S]+?)__/g, "<u>$1</u>");
    s = s.replace(/(^|[^*\w])\*(?!\s)([^*\n]+?)\*(?!\w)/g, "$1<i>$2</i>");
    s = s.replace(/(^|[^_\w])_(?!\s)([^_\n]+?)_(?!\w)/g, "$1<i>$2</i>");
    s = s.replace(/~~([\s\S]+?)~~/g, "<s>$1</s>");
    // line by line: headings, subtext, quotes, bullets
    s = s.split("\n").map(function (line) {
      var m;
      if ((m = /^### (.*)$/.exec(line))) return '<div class="h3">' + m[1] + "</div>";
      if ((m = /^## (.*)$/.exec(line))) return '<div class="h2">' + m[1] + "</div>";
      if ((m = /^# (.*)$/.exec(line))) return '<div class="h1">' + m[1] + "</div>";
      if ((m = /^-# (.*)$/.exec(line))) return '<div class="sub">' + m[1] + "</div>";
      if ((m = /^&gt; ?(.*)$/.exec(line))) return "<blockquote>" + m[1] + "</blockquote>";
      if ((m = /^\s*[-*•] (.*)$/.exec(line))) return "<div>• " + m[1] + "</div>";
      return line + "<br>";
    }).join("").replace(/(<br>)+$/, "");
    s = s.replace(/<\/(div|blockquote)><br>/g, "</$1>");
    return s.replace(/\u0000(\d+)\u0000/g, function (_, i) { return keep[Number(i)]; });
  }

  function fmtTime(sec, f) {
    var d = new Date(sec * 1000);
    if (f === "R") {
      var diff = (d.getTime() - Date.now()) / 1000;
      var a = Math.abs(diff);
      var units = [[60, "second", 1], [3600, "minute", 60], [86400, "hour", 3600], [2592000, "day", 86400], [31536000, "month", 2592000], [Infinity, "year", 31536000]];
      for (var i = 0; i < units.length; i++) {
        if (a < units[i][0]) {
          var n = Math.max(1, Math.round(a / units[i][2]));
          var w = n + " " + units[i][1] + (n === 1 ? "" : "s");
          return a < 45 && i === 0 ? (diff > 0 ? "in a few seconds" : "just now") : diff > 0 ? "in " + w : w + " ago";
        }
      }
    }
    var opts = { t: { timeStyle: "short" }, T: { timeStyle: "medium" }, d: { dateStyle: "short" }, D: { dateStyle: "long" }, f: { dateStyle: "long", timeStyle: "short" }, F: { dateStyle: "full", timeStyle: "short" } }[f] || { dateStyle: "long", timeStyle: "short" };
    try { return new Intl.DateTimeFormat(undefined, opts).format(d); } catch (e) { return d.toLocaleString(); }
  }
  setInterval(function () {
    document.querySelectorAll("time[data-f=R]").forEach(function (el) { el.textContent = fmtTime(Number(el.getAttribute("data-t")), "R"); });
    updateStatus();
  }, 15000);

  // ---- drawing -------------------------------------------------------------------------
  function color(n) { return typeof n === "number" ? "#" + ("000000" + n.toString(16)).slice(-6) : ""; }
  function emoji(e) {
    if (!e) return "";
    if (e.url) return '<img class="emoji" alt=":' + esc(e.name || "") + ':" src="' + esc(e.url) + '">';
    return '<span class="emoji">' + esc(e.text) + "</span>";
  }
  function embedHtml(e) {
    var h = '<article class="embed"' + (color(e.color) ? ' style="--accent:' + color(e.color) + '"' : "") + ">";
    h += '<div class="embed-main"><div class="embed-text">';
    if (e.author && e.author.name) {
      var an = esc(e.author.name);
      h += '<div class="author">' + (e.author.icon ? '<img alt="" src="' + esc(e.author.icon) + '">' : "") + (safeUrl(e.author.url || "") ? '<a href="' + esc(e.author.url) + '">' + an + "</a>" : "<span>" + an + "</span>") + "</div>";
    }
    if (e.title) h += '<div class="title">' + (safeUrl(e.url || "") ? '<a href="' + esc(e.url) + '">' + md(e.title) + "</a>" : md(e.title)) + "</div>";
    if (e.description) h += '<div class="desc">' + md(e.description) + "</div>";
    if (e.fields && e.fields.length) h += fieldsHtml(e.fields, Boolean(e.thumbnail));
    h += "</div>";
    if (e.thumbnail) h += '<img class="thumb" alt="" loading="lazy" src="' + esc(e.thumbnail) + '">';
    h += "</div>";
    if (e.image) h += '<img class="image" alt="" loading="lazy" src="' + esc(e.image) + '">';
    var foot = [];
    if (e.footer && e.footer.text) foot.push(md(e.footer.text));
    if (e.timestamp) foot.push('<time data-t="' + Math.floor(Date.parse(e.timestamp) / 1000) + '" data-f="R">' + fmtTime(Math.floor(Date.parse(e.timestamp) / 1000), "R") + "</time>");
    if (foot.length) h += '<div class="footer">' + (e.footer && e.footer.icon ? '<img alt="" src="' + esc(e.footer.icon) + '">' : "") + "<span>" + foot.join(" · ") + "</span></div>";
    return h + "</article>";
  }
  // Inline fields sit side by side (up to 3, or 2 next to a poster), like Discord.
  function fieldsHtml(fields, narrow) {
    var per = narrow ? 2 : 3;
    var out = "";
    var run = [];
    var flush = function () {
      if (!run.length) return;
      out += '<div class="fields" style="grid-template-columns:repeat(' + Math.min(per, run.length) + ',minmax(0,1fr))">' + run.join("") + "</div>";
      run = [];
    };
    fields.forEach(function (f) {
      var cell = '<div class="field"><div class="fname">' + md(f.name) + '</div><div class="fval">' + md(f.value) + "</div></div>";
      if (!f.inline) { flush(); run.push(cell); flush(); return; }
      run.push(cell);
      if (run.length === per) flush();
    });
    flush();
    return out;
  }
  function rowsHtml(c, card) {
    if (!card.rows || !card.rows.length) return "";
    var h = '<div class="rows">';
    card.rows.forEach(function (row, ri) {
      if (row.kind === "select") {
        h += '<select data-select="' + esc(row.id) + '"' + (row.disabled || c.busy || c.gone ? " disabled" : "") + "><option value=\"\" disabled selected>" + esc(row.placeholder) + "</option>";
        row.options.forEach(function (o) { h += '<option value="' + esc(o.value) + '">' + esc((o.emoji && o.emoji.text ? o.emoji.text + " " : "") + o.label + (o.description ? " — " + o.description : "")) + "</option>"; });
        h += "</select>";
        return;
      }
      h += '<div class="row">';
      row.buttons.forEach(function (b) {
        var label = (b.emoji ? emoji(b.emoji) : "") + (b.label ? '<span class="label">' + esc(b.label) + "</span>" : "");
        if (b.url) { h += '<button class="btn" data-url="' + esc(b.url) + '"' + (b.disabled ? " disabled" : "") + ">" + label + '<span class="ext">↗</span></button>'; return; }
        var busy = c.busy === b.id;
        h += '<button class="btn s' + b.style + '" data-button="' + esc(b.id) + '"' + (b.disabled || c.busy || c.gone ? " disabled" : "") + ">" + (busy ? '<span class="spin"></span>' : "") + label + "</button>";
      });
      h += "</div>";
    });
    return h + "</div>";
  }
  function msgHtml(c, card, isChild) {
    if (card.deleted) return '<div class="msg"><div class="note muted">This message was removed.</div></div>';
    var h = '<div class="msg">';
    var plain = !card.embeds.length && !card.rows.length;
    if (card.content) h += plain && isChild ? '<div class="note">' + md(card.content) + "</div>" : '<div class="content">' + md(card.content) + "</div>";
    card.embeds.forEach(function (e) { h += embedHtml(e); });
    h += rowsHtml(c, card);
    if (!isChild && card.tracker && !card.tracker.final && !c.gone) h += '<div class="status" data-status><span class="dot"></span><span>Live</span><span data-checked></span></div>';
    if (!isChild && c.note) h += '<div class="note' + (c.note.error ? " error" : "") + '">' + esc(c.note.text) + "</div>";
    if (!isChild && card.children && card.children.length) h += '<div class="children">' + card.children.map(function (k) { return msgHtml(c, k, true); }).join("") + "</div>";
    return h + "</div>";
  }
  function render() {
    if (!cards.length) {
      root.innerHTML = fallbackText ? '<div class="note">' + md(fallbackText) + "</div>" : '<div class="loading">Done.</div>';
    } else {
      root.innerHTML = cards.map(function (c, i) { return '<div data-card="' + i + '">' + msgHtml(c, c.read.card, false) + "</div>"; }).join("");
    }
    updateStatus();
    sizeChanged();
  }
  function updateStatus() {
    document.querySelectorAll("[data-card]").forEach(function (el) {
      var c = cards[Number(el.getAttribute("data-card"))];
      var span = el.querySelector("[data-checked]");
      if (!c || !span) return;
      if (!c.checked) { span.textContent = ""; return; }
      var s = Math.round((Date.now() - c.checked) / 1000);
      span.textContent = " · checked " + (s < 10 ? "just now" : s < 60 ? s + "s ago" : Math.round(s / 60) + " min ago");
    });
  }

  root.addEventListener("click", function (ev) {
    var t = ev.target;
    var a = t.closest && t.closest("a[href]");
    if (a) { ev.preventDefault(); openLink(a.getAttribute("href")); return; }
    var sp = t.closest && t.closest(".spoiler");
    if (sp) { sp.classList.add("shown"); return; }
    var b = t.closest && t.closest("button");
    if (!b || b.disabled) return;
    var holder = b.closest("[data-card]");
    var c = holder && cards[Number(holder.getAttribute("data-card"))];
    if (b.hasAttribute("data-url")) { openLink(b.getAttribute("data-url")); return; }
    if (c && b.hasAttribute("data-button")) tap(c, b.getAttribute("data-button"), null);
  });
  root.addEventListener("change", function (ev) {
    var sel = ev.target;
    if (!sel || !sel.hasAttribute || !sel.hasAttribute("data-select") || !sel.value) return;
    var holder = sel.closest("[data-card]");
    var c = holder && cards[Number(holder.getAttribute("data-card"))];
    if (c) tap(c, sel.getAttribute("data-select"), sel.value);
  });
  root.addEventListener("load", function () { sizeChanged(); }, true);
  function openLink(url) { if (safeUrl(url || "")) request("ui/open-link", { url: url }).catch(function () {}); }

  var lastHeight = 0;
  function sizeChanged() {
    var h = Math.ceil(document.documentElement.getBoundingClientRect().height);
    if (Math.abs(h - lastHeight) < 2) return;
    lastHeight = h;
    notify("ui/notifications/size-changed", { height: h });
  }
  if (window.ResizeObserver) new ResizeObserver(sizeChanged).observe(document.body);

  // ---- hello -----------------------------------------------------------------------------
  request("ui/initialize", { appInfo: { name: "mediahub-card", version: "1.0.0" }, appCapabilities: { availableDisplayModes: ["inline"] }, protocolVersion: "2026-01-26" })
    .then(function (init) {
      applyContext((init && init.hostContext) || {});
      started = true;
      notify("ui/notifications/initialized", {});
      sizeChanged();
    })
    .catch(function (e) { root.innerHTML = '<div class="note error">' + esc("The card couldn't start: " + e.message) + "</div>"; sizeChanged(); });
})();
</script>
</body>
</html>`;

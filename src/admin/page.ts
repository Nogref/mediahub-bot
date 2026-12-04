/**
 * The admin page's HTML: one self-contained page (styles and script inline, no
 * outside requests), plus the sign-in page. The script talks to
 * /admin/api/* (modules/adminPage.ts). Light and dark follow the device.
 *
 * Note: this is a template string, so the script inside must not use backticks
 * or dollar-brace; it builds strings with + instead.
 */
import { escapeHtml } from "../core/util.js";

const STYLE = `
:root{--bg:#f6f7f9;--card:#fff;--text:#14171c;--muted:#68707c;--line:#e3e6ea;--accent:#e5a00d;--good:#1f9d55;--warn:#c98a04;--bad:#d64545;--code:#f0f2f5}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#171a20;--text:#e7e9ee;--muted:#9aa3af;--line:#272b33;--code:#1e222a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.45 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif}
header{position:sticky;top:0;z-index:5;background:var(--card);border-bottom:1px solid var(--line);padding:10px 16px;display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header h1{font-size:17px;margin:0;font-weight:650}header .sp{flex:1}
nav{display:flex;gap:4px}nav button{border:0;background:none;color:var(--muted);padding:7px 12px;border-radius:8px;font:inherit;cursor:pointer}
nav button.on{background:var(--code);color:var(--text);font-weight:600}
main{max-width:1100px;margin:0 auto;padding:16px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px}
.card h2{font-size:13px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);margin:0 0 10px;font-weight:650}
.row{display:flex;align-items:flex-start;gap:10px;padding:6px 0;border-top:1px solid var(--line)}.row:first-of-type{border-top:0}
.row .grow{flex:1;min-width:0}.muted{color:var(--muted)}.small{font-size:13px}
.dot{width:9px;height:9px;border-radius:50%;margin-top:6px;flex:none;background:var(--muted)}.dot.good{background:var(--good)}.dot.warn{background:var(--warn)}.dot.bad{background:var(--bad)}
button.btn{border:1px solid var(--line);background:var(--card);color:var(--text);border-radius:8px;padding:5px 10px;font:inherit;font-size:13px;cursor:pointer}
button.btn.primary{background:var(--accent);border-color:var(--accent);color:#14171c;font-weight:600}button.btn.danger{color:var(--bad)}
button.btn:disabled{opacity:.5;cursor:default}
.switch{position:relative;width:40px;height:23px;flex:none;margin-top:1px}.switch input{opacity:0;width:0;height:0}
.switch span{position:absolute;inset:0;background:var(--line);border-radius:23px;transition:.15s;cursor:pointer}
.switch span:before{content:"";position:absolute;width:17px;height:17px;left:3px;top:3px;background:#fff;border-radius:50%;transition:.15s}
.switch input:checked+span{background:var(--good)}.switch input:checked+span:before{transform:translateX(17px)}
select,input[type=text],input[type=search],input[type=password]{background:var(--card);color:var(--text);border:1px solid var(--line);border-radius:8px;padding:6px 9px;font:inherit;font-size:14px}
.filters{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;align-items:center}
#logs{background:var(--card);border:1px solid var(--line);border-radius:12px;font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;height:calc(100vh - 190px);min-height:300px;overflow:auto;padding:8px 0}
.ln{padding:1px 12px;white-space:pre-wrap;word-break:break-word}.ln .t{color:var(--muted)}.ln .a{display:inline-block;min-width:76px;color:var(--accent)}
.ln.warn{background:color-mix(in srgb,var(--warn) 9%,transparent)}.ln.error{background:color-mix(in srgb,var(--bad) 12%,transparent)}.ln.debug{opacity:.65}
pre.cfg{background:var(--code);border-radius:8px;padding:10px;overflow:auto;font-size:12px;max-height:420px}
.toast{position:fixed;bottom:16px;left:50%;transform:translateX(-50%);background:var(--text);color:var(--bg);padding:9px 14px;border-radius:10px;font-size:14px;max-width:90vw;white-space:pre-wrap;display:none;z-index:9}
.pill{font-size:12px;padding:2px 8px;border-radius:20px;background:var(--code);color:var(--muted)}
a{color:var(--accent)}
`;

export function loginHtml(name: string, state?: "off"): string {
  const n = escapeHtml(name);
  const body =
    state === "off"
      ? `<p>The admin page is off. Set <code>ADMIN_PASSWORD</code> in the container settings (or <code>bot.env</code>) and restart the bot to turn it on.</p>`
      : `<form id="f"><input type="password" id="p" placeholder="Admin password" autocomplete="current-password" autofocus style="width:100%;margin:8px 0 10px">
<button class="btn primary" style="width:100%;padding:9px">Sign in</button><p id="e" class="small" style="color:var(--bad);min-height:1em"></p></form>
<script>
document.getElementById("f").onsubmit=async function(ev){ev.preventDefault();
var r=await fetch("/admin/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({password:document.getElementById("p").value})});
if(r.ok){location.reload();return}var j=await r.json().catch(function(){return{}});document.getElementById("e").textContent=j.error||"Couldn't sign in."};
</script>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${n} · admin</title><style>${STYLE}</style></head>
<body><main style="max-width:380px;padding-top:12vh"><div class="card"><h1 style="font-size:19px;margin:0 0 4px">${n}</h1><div class="muted small">Bot admin</div>${body}</div></main></body></html>`;
}

export function adminHtml(name: string): string {
  const n = escapeHtml(name);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${n} · admin</title><style>${STYLE}</style></head>
<body>
<header><h1>${n}</h1><span id="pill" class="pill">…</span><span class="sp"></span>
<nav><button data-tab="overview" class="on">Overview</button><button data-tab="logs">Logs</button><button data-tab="settings">Settings</button></nav>
<button class="btn" id="out">Sign out</button></header>
<main>
<section id="overview"><div class="grid" id="ov"></div></section>
<section id="logs-tab" hidden>
<div class="filters">
<select id="area"><option value="">Everything</option><option value="ai">AI</option><option value="discord">Discord</option><option value="auto">Automations</option></select>
<select id="level"><option value="">All levels</option><option value="info" selected>Info and up</option><option value="warn">Warnings and errors</option><option value="error">Errors</option><option value="debug">Debug and up</option></select>
<input type="search" id="q" placeholder="Search">
<label class="small muted"><input type="checkbox" id="follow" checked> Follow</label>
<span class="small muted" id="live"></span></div>
<div id="logs"></div></section>
<section id="settings" hidden><div class="grid" id="st"></div></section>
</main>
<div class="toast" id="toast"></div>
<script>
var $=function(id){return document.getElementById(id)};
function esc(s){return String(s==null?"":s).replace(/[&<>"]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;"}[c]})}
function toast(t){var el=$("toast");el.textContent=t;el.style.display="block";clearTimeout(el._t);el._t=setTimeout(function(){el.style.display="none"},4500)}
async function api(path,body){var r=await fetch("/admin/api/"+path,body?{method:"POST",headers:{"Content-Type":"application/json","X-Admin":"1"},body:JSON.stringify(body)}:{});
if(r.status===401){location.reload();throw new Error("signed out")}var j=await r.json();if(!r.ok)throw new Error(j.error||"Failed");return j}
function ago(ms){var s=Math.round((Date.now()-ms)/1000);if(s<90)return s+"s ago";var m=Math.round(s/60);if(m<90)return m+" min ago";var h=Math.round(m/60);if(h<36)return h+" h ago";return Math.round(h/24)+" days ago"}
function since(ms){var s=Math.round((Date.now()-ms)/1000),d=Math.floor(s/86400),h=Math.floor(s%86400/3600),m=Math.floor(s%3600/60);return(d?d+"d ":"")+(d||h?h+"h ":"")+m+"m"}
function row(dot,main,sub,right){return'<div class="row">'+(dot?'<span class="dot '+dot+'"></span>':"")+'<div class="grow">'+main+(sub?'<div class="small muted">'+sub+"</div>":"")+"</div>"+(right||"")+"</div>"}
function card(title,inner){return'<div class="card"><h2>'+esc(title)+"</h2>"+inner+"</div>"}

document.querySelectorAll("nav button").forEach(function(b){b.onclick=function(){document.querySelectorAll("nav button").forEach(function(x){x.classList.toggle("on",x===b)});
$("overview").hidden=b.dataset.tab!=="overview";$("logs-tab").hidden=b.dataset.tab!=="logs";$("settings").hidden=b.dataset.tab!=="settings";
if(b.dataset.tab==="overview")loadOverview();if(b.dataset.tab==="settings")loadSettings();if(b.dataset.tab==="logs")startLogs()}});
$("out").onclick=async function(){await fetch("/admin/logout",{method:"POST"});location.reload()};

async function loadOverview(){var o=await api("overview");var h="";
var dc=o.discord;$("pill").textContent="up "+since(o.bot.startedAt)+" · v"+o.bot.version;
h+=card("Bot",row("good","Up for "+since(o.bot.startedAt),"Version "+esc(o.bot.version)+" · Node "+esc(o.bot.node)+" · memory "+esc(o.bot.memory))+
row(dc.state==="connected"?"good":dc.state==="off"?"":"warn","Discord: "+esc(dc.state)+(dc.as?" as "+esc(dc.as):""),dc.state==="off"?"Running without Discord":(dc.server?"Server: "+esc(dc.server):"")+(dc.commands?(dc.commands.ok?" · "+(dc.count||0)+" commands":" · commands: "+esc(dc.commands.error||"")):""))+
row(o.ai?"good":"","AI helper: "+(o.ai?esc(o.ai.model):"off"),o.ai?"Website tools "+esc(o.ai.website)+" · website access: "+esc(o.ai.access)+' · <a href="'+esc(o.ai.url)+'" target="_blank" rel="noreferrer">Open WebUI</a>':"Needs OPENWEBUI_URL, _API_KEY and _MODEL")+
row("","Admin alerts go to",esc(o.alerts.join(", ")||"the log only"),'<button class="btn" onclick="act(\\'test-alerts\\',{})">Test</button>')+
row("","Features: "+o.modules.on+" of "+o.modules.all+" on","See Settings for which and why"));
h+=card("Services",o.services.length?o.services.map(function(s){return row(s.ok?"good":"bad",esc(s.name),s.ok?s.ms+" ms":esc(s.error||"down"))}).join(""):'<div class="muted small">None set up.</div>');
h+=card("Automations",o.automations.length?o.automations.map(function(a){var dot=a.missing?"":a.error?"bad":a.on?"good":"";
return row(dot,esc(a.name)+(a.on?"":' <span class="muted small">(off)</span>'),a.missing?"Can't run: "+esc(a.missing):(a.lastRun?"Last run "+ago(a.lastRun)+": "+esc(a.error?"failed: "+a.error:a.summary||""):"Not run yet"),
a.missing?"":'<button class="btn" onclick="act(\\'run\\',{key:\\''+a.key+'\\'})">Run now</button>')}).join(""):'<div class="muted small">Off (needs Radarr/Sonarr API keys, Lidarr or Plex).</div>');
h+=card("Waiting for your OK",o.approvals.length?o.approvals.map(function(a){return row("warn","<b>"+esc(a.label)+"</b>",esc(a.problems.join("; "))+"<br>"+esc(a.release||"")+" · "+esc(a.size)+" · "+ago(a.at),
'<div style="display:flex;gap:6px;flex-direction:column"><button class="btn danger" onclick="approve(\\''+a.id+'\\',true)">Replace</button><button class="btn" onclick="approve(\\''+a.id+'\\',false)">Keep</button></div>')}).join(""):'<div class="muted small">Nothing waiting. 👍</div>');
$("ov").innerHTML=h}
async function act(path,body){try{var j=await api(path,body);toast(j.said||"Done.");loadOverview()}catch(e){toast(e.message)}}
async function approve(id,yes){if(yes&&!confirm("Replace this file? It's deleted, its release blocklisted, and a better copy searched for."))return;act("approval",{id:id,yes:yes})}

var lastId=0,es=null,want={area:"",level:"info",q:""},order={debug:10,info:20,warn:30,error:40};
function lineHtml(e){var t=new Date(e.at);return'<div class="ln '+e.level+'"><span class="t">'+t.toLocaleTimeString()+"</span> <span class=\\"a\\">"+esc(e.area)+"</span> "+(e.level==="info"?"":"<b>"+e.level.toUpperCase()+"</b> ")+linkify(esc(e.text.indexOf(e.area+": ")===0?e.text.slice(e.area.length+2):e.text))+"</div>"}
var owui="";function linkify(s){return owui?s.replace(/chat ([0-9a-f-]{20,})/g,'chat <a target="_blank" rel="noreferrer" href="'+owui+'/c/$1">$1</a>'):s}
function matches(e){return(!want.area||e.area===want.area)&&order[e.level]>=(want.level?order[want.level]:0)&&(!want.q||e.text.toLowerCase().indexOf(want.q.toLowerCase())>=0)}
function add(entries){var box=$("logs");var html=entries.filter(matches).map(lineHtml).join("");if(!html)return;box.insertAdjacentHTML("beforeend",html);
while(box.children.length>2000)box.removeChild(box.firstChild);if($("follow").checked)box.scrollTop=box.scrollHeight}
async function reloadLogs(){want={area:$("area").value,level:$("level").value,q:$("q").value.trim()};
var p=new URLSearchParams();if(want.area)p.set("area",want.area);if(want.level)p.set("level",want.level);if(want.q)p.set("q",want.q);
var j=await api("logs?"+p.toString());$("logs").innerHTML="";add(j.entries);if(j.entries.length)lastId=j.entries[j.entries.length-1].id;
var sel=$("area"),have={};for(var i=0;i<sel.options.length;i++)have[sel.options[i].value]=1;j.areas.forEach(function(a){if(!have[a]){var o=document.createElement("option");o.value=a;o.textContent=a;sel.appendChild(o)}})}
function startLogs(){if(es)return;reloadLogs();es=new EventSource("/admin/api/logs/stream");es.onopen=function(){$("live").textContent="● live"};
es.onerror=function(){$("live").textContent="reconnecting…"};es.onmessage=function(m){var e=JSON.parse(m.data);if(e.id>lastId){lastId=e.id;add([e])}}}
["area","level"].forEach(function(id){$(id).onchange=reloadLogs});var qt;$("q").oninput=function(){clearTimeout(qt);qt=setTimeout(reloadLogs,300)};

async function loadSettings(){var s=await api("settings");var groups={};s.toggles.forEach(function(t){(groups[t.group]=groups[t.group]||[]).push(t)});var h="";
Object.keys(groups).forEach(function(g){h+=card(g,groups[g].map(function(t){var ctl=t.options?'<select onchange="tog(\\''+t.key+'\\',this.value)">'+t.options.map(function(o){return'<option value="'+esc(o.value)+'"'+(o.value===t.value?" selected":"")+">"+esc(o.label)+"</option>"}).join("")+"</select>":
'<label class="switch"><input type="checkbox"'+(t.value?" checked":"")+' onchange="tog(\\''+t.key+'\\',this.checked)"><span></span></label>';return row("",esc(t.label),esc(t.help||""),ctl)}).join(""))});
var off={};s.disabled.forEach(function(n){off[n]=1});
h+=card("Features",'<div class="small muted" style="margin-bottom:6px">Switching a feature on or off applies after you restart the container.</div>'+s.modules.map(function(m){var will=!off[m.name];
return row(m.on?"good":"",esc(m.label),(m.on?"On":"Off: "+esc(m.why||""))+(off[m.name]&&m.on?" · off after restart":"")+(!off[m.name]&&m.why==="switched off on the admin page"?" · on after restart":""),
m.name==="adminPage"||(!m.on&&!off[m.name])?"":'<label class="switch" title="Applies after a restart"><input type="checkbox"'+(will?" checked":"")+' onchange="mod(\\''+m.name+'\\',this.checked)"><span></span></label>')}).join(""));
h+=card("Settings in use",'<div class="small muted" style="margin-bottom:6px">From the container settings and bot.env (secrets hidden). Change them there and restart. Full list: docs/configuration.md.</div><pre class="cfg">'+esc(JSON.stringify(s.config,null,2))+"</pre>");
$("st").innerHTML=h}
async function tog(key,value){try{var j=await api("toggle",{key:key,value:value});toast(j.said||"Saved.")}catch(e){toast(e.message);loadSettings()}}
async function mod(name,on){try{var j=await api("module",{name:name,on:on});toast(j.said);loadSettings()}catch(e){toast(e.message);loadSettings()}}

api("overview").then(function(o){if(o.ai)owui=o.ai.url.replace(/\\/$/,"")}).catch(function(){});
loadOverview();setInterval(function(){if(!$("overview").hidden)loadOverview()},30000);
</script></body></html>`;
}

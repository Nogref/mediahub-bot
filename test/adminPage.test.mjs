// The admin page: sign-in, what it shows, its switches, and the log buffer behind it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../dist/core/db.js";
import { adminPage } from "../dist/modules/adminPage.js";
import { announcementsOn } from "../dist/notify/announce.js";
import { areaOf, log, recentLogs } from "../dist/core/logger.js";
import { fakeClient, fakeConfig, tmpDir } from "./helpers.mjs";

function env(password = "s3cret-admin") {
  const cfg = fakeConfig({ adminPassword: password, serverName: "Test Plex" });
  const store = new Store(tmpDir());
  const moduleStates = [
    { name: "mediaRequests", label: "Movie and show requests (/request)", on: true },
    { name: "invites", label: "Invites (/invite)", on: false, why: "needs Wizarr" },
  ];
  const mod = adminPage(
    { cfg, store, client: fakeClient(), services: {}, hooks: {} },
    { modules: [], moduleStates, registry: () => undefined, startedAt: Date.now() },
  );
  const routes = {};
  mod.routes({ get: (p, fn) => (routes[`GET ${p}`] = fn), post: (p, fn) => (routes[`POST ${p}`] = fn) });
  let cookie = "";
  const call = async (method, path, { body, headers = {}, ip = "10.0.0.5", query = {} } = {}) => {
    const res = { code: 200, headers: {}, body: undefined };
    res.status = (c) => ((res.code = c), res);
    res.type = () => res;
    res.set = (k, v) => ((res.headers[k] = v), res);
    res.send = (b) => ((res.body = b), res);
    res.json = (b) => ((res.body = b), res);
    const req = { method, path, query, body: body ? JSON.stringify(body) : "", headers: { cookie, ...headers }, socket: { remoteAddress: ip }, secure: false };
    await routes[`${method} ${path}`](req, res);
    if (res.headers["Set-Cookie"]) cookie = res.headers["Set-Cookie"].split(";")[0];
    return res;
  };
  return { cfg, store, mod, call, setCookie: (c) => (cookie = c) };
}

test("admin page: password sign-in, limited wrong tries, signed cookie, changes only from the page", async () => {
  const e = env();
  assert.match((await e.call("GET", "/admin")).body, /Admin password/);
  assert.equal((await e.call("GET", "/admin/api/overview")).code, 401);
  for (let n = 0; n < 5; n++) assert.equal((await e.call("POST", "/admin/login", { body: { password: "wrong" } })).code, 401);
  assert.equal((await e.call("POST", "/admin/login", { body: { password: "s3cret-admin" } })).code, 429, "too many tries from that address");
  const ok = await e.call("POST", "/admin/login", { body: { password: "s3cret-admin" }, ip: "10.0.0.6" });
  assert.equal(ok.code, 200);
  assert.match(ok.headers["Set-Cookie"], /^mh_admin=\d+\.[\w-]+; Path=\/admin; Max-Age=2592000; HttpOnly; SameSite=Strict$/);
  assert.match((await e.call("GET", "/admin")).body, /Overview<\/button>/);
  const o = (await e.call("GET", "/admin/api/overview")).body;
  assert.equal(o.bot.name, "Test Plex");
  assert.deepEqual(o.modules, { on: 1, all: 2 });
  // Changes need the page's own header.
  assert.equal((await e.call("POST", "/admin/api/toggle", { body: { key: "announcements", value: true } })).code, 403);
  const t = await e.call("POST", "/admin/api/toggle", { body: { key: "announcements", value: true }, headers: { "x-admin": "1" } });
  assert.equal(t.body.said, "Announcements are on.");
  assert.equal(announcementsOn(e.store), true);
  // A forged or old cookie doesn't work.
  e.setCookie("mh_admin=9999999999.forged");
  assert.equal((await e.call("GET", "/admin/api/overview")).code, 401);
});

test("admin page: features switch off from the next start; settings hide secrets; off without a password", async () => {
  const e = env();
  await e.call("POST", "/admin/login", { body: { password: "s3cret-admin" } });
  const m = await e.call("POST", "/admin/api/module", { body: { name: "mediaRequests", on: false }, headers: { "x-admin": "1" } });
  assert.match(m.body.said, /Restart/);
  assert.deepEqual(e.store.kvGet("admin.disabledModules"), ["mediaRequests"]);
  const s = (await e.call("GET", "/admin/api/settings")).body;
  assert.deepEqual(s.disabled, ["mediaRequests"]);
  assert.equal(s.config.adminPassword, "••••••");
  assert.equal(s.config.discordToken, "••••••");
  assert.ok(s.toggles.some((t) => t.key === "announcements"));
  // Without ADMIN_PASSWORD the page says how to turn it on, and the API isn't there.
  const off = env("");
  const page = await off.call("GET", "/admin");
  assert.equal(page.code, 404);
  assert.match(page.body, /Set <code>ADMIN_PASSWORD<\/code>/);
  assert.equal((await off.call("GET", "/admin/api/overview")).code, 404);
});

test("logs: kept for the page with their area, filtered by level, area and text", async () => {
  assert.equal(areaOf("ai: answered Bob"), "ai");
  assert.equal(areaOf("Something without an area"), "bot");
  log.info("discord: alice ran /request movie");
  log.warn("auto: queue doctor couldn't fix Dune");
  log.debug("ai: hidden at the default level");
  const all = recentLogs({ limit: 50 });
  const mine = all.filter((x) => /alice ran|couldn't fix Dune|hidden at/.test(x.text));
  assert.deepEqual(
    mine.map((x) => [x.level, x.area]),
    [
      ["info", "discord"],
      ["warn", "auto"],
    ],
  );
  assert.deepEqual(
    recentLogs({ area: "auto", q: "dune" })
      .map((x) => x.text)
      .at(-1),
    "auto: queue doctor couldn't fix Dune",
  );
  assert.ok(recentLogs({ level: "warn" }).every((x) => x.level === "warn" || x.level === "error"));
  const last = all.at(-1).id;
  log.info("ai: one more");
  assert.deepEqual(
    recentLogs({ after: last }).map((x) => x.text),
    ["ai: one more"],
  );
});

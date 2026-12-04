// Website cards: saved like Discord messages (edits replace fields), pictures kept as data:
// URIs, replies nested under the card they answer, trackers drawn live, and how often to poll.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpDir } from "./helpers.mjs";
import { Store } from "../dist/core/db.js";
import { WebCards, rowsOf, hasControl } from "../dist/ai/webCards.js";
import { cardAppHtml, CARD_CSP } from "../dist/ai/cardApp.js";

const at = { conv: "web:chat-1", owner: "w1", discordId: "u1" };
const embed = (title, extra = {}) => ({ toJSON: () => ({ title, color: 0x5865f2, ...extra }) });
const buttons = (...ids) => [{ toJSON: () => ({ type: 1, components: ids.map((id, k) => ({ type: 2, custom_id: id, label: `B${k}`, style: 1 })) }) }];

test("cards: saved like Discord messages; edits replace only the fields given", () => {
  const cards = new WebCards({ store: new Store(tmpDir()) });
  const c = cards.create(at, {
    content: "hi",
    embeds: [embed("Dune", { thumbnail: { url: "attachment://poster.jpg" } })],
    components: buttons("a:1"),
    files: [{ attachment: Buffer.from([0xff, 0xd8, 0xff]), name: "poster.jpg" }],
  });
  assert.match(c.id, /^c_[A-Za-z0-9_-]{20,}$/);
  const v = cards.view(cards.get(c.id));
  assert.equal(v.embeds[0].thumbnail, "data:image/jpeg;base64,/9j/");
  assert.equal(v.embeds[0].title, "Dune");
  cards.edit(c.id, { content: "edited" });
  const after = cards.view(cards.get(c.id));
  assert.equal(after.content, "edited");
  assert.equal(after.embeds[0].title, "Dune", "embeds stay when only content changes");
  cards.edit(c.id, { components: [] });
  assert.deepEqual(cards.view(cards.get(c.id)).rows, []);
  assert.equal(cards.get("../etc/passwd"), undefined);
  assert.equal(cards.get("c_nope"), undefined);
});

test("cards: replies nest under the card (one level), deleted ones drop out", () => {
  const cards = new WebCards({ store: new Store(tmpDir()) });
  const top = cards.create(at, { content: "results", components: buttons("x") });
  const reply = cards.create({ ...at, parent: top.id }, { content: "Picked!" });
  const deeper = cards.create({ ...at, parent: reply.id }, { content: "and then" });
  assert.equal(cards.get(deeper.id).parent, top.id);
  assert.deepEqual(
    cards.view(cards.get(top.id)).children.map((k) => k.content),
    ["Picked!", "and then"],
  );
  cards.delete(reply.id);
  assert.deepEqual(
    cards.view(cards.get(top.id)).children.map((k) => k.content),
    ["and then"],
  );
  assert.equal(cards.findButton("web:chat-1", "x").id, top.id);
  assert.equal(cards.findButton("web:other", "x"), undefined);
});

test("cards: a tracker card is drawn from the tracker, and polled while it's moving", () => {
  let state = "downloading";
  const cards = new WebCards({
    store: new Store(tmpDir()),
    tracker: () => ({
      payload: { content: "intro", embeds: [embed("Heat", { description: "▰▰▰▱▱▱▱▱▱▱ 30%" })], components: buttons("rqt:refresh:1") },
      state,
      final: state === "done",
    }),
  });
  const c = cards.create(at, { content: "results" });
  const fresh = cards.read(cards.get(c.id));
  assert.equal(fresh.poll, 3000, "fresh cards are polled quickly");
  cards.bindTracker(c.id, 1, "✅ Requested!");
  let r = cards.read(cards.get(c.id));
  assert.equal(r.card.content, "✅ Requested!");
  assert.equal(r.card.embeds[0].description, "▰▰▰▱▱▱▱▱▱▱ 30%");
  assert.deepEqual(r.card.tracker, { state: "downloading", final: false });
  assert.equal(r.poll, 5000);
  const etag = r.etag;
  state = "done";
  r = cards.read(cards.get(c.id));
  assert.notEqual(r.etag, etag);
  assert.equal(r.poll, 0, "done: stop polling");
  assert.equal(r.card.content, "", "the header goes once it's done");
});

test("rows: buttons (with link and custom emoji) and menus", () => {
  const rows = rowsOf([
    {
      type: 1,
      components: [
        { type: 2, custom_id: "a", label: "Go", style: 3, emoji: { name: "✅" } },
        { type: 2, url: "https://x.test", label: "Open", style: 5 },
        { type: 2, custom_id: "e", style: 2, emoji: { id: "123", name: "plex" } },
      ],
    },
    { type: 1, components: [{ type: 3, custom_id: "pick", placeholder: "Pick one", options: [{ label: "One", value: "1" }] }] },
  ]);
  assert.equal(rows[0].kind, "buttons");
  assert.deepEqual(
    rows[0].buttons.map((b) => [b.id, b.url, b.style]),
    [
      ["a", undefined, 3],
      [undefined, "https://x.test", 5],
      ["e", undefined, 2],
    ],
  );
  assert.deepEqual(rows[0].buttons[2].emoji, { url: "https://cdn.discordapp.com/emojis/123.png?size=48", name: "plex" });
  assert.deepEqual(rows[1], {
    kind: "select",
    id: "pick",
    placeholder: "Pick one",
    disabled: false,
    options: [{ label: "One", value: "1", description: undefined, emoji: undefined, default: undefined }],
  });
  assert.equal(hasControl([{ components: [{ custom_id: "a" }, { custom_id: "b", disabled: true }] }], "a"), true);
  assert.equal(hasControl([{ components: [{ custom_id: "b", disabled: true }] }], "b"), false);
});

test("the card app: one self-contained page that only loads pictures", () => {
  const html = cardAppHtml();
  assert.match(html, /^<!doctype html>/);
  assert.doesNotMatch(html, /<script[^>]+src=/, "no outside scripts");
  assert.doesNotMatch(html, /<link[^>]+href=/, "no outside styles");
  assert.match(html, /"ui\/initialize"/);
  assert.match(html, /resources\/read/);
  assert.match(html, /ui\/notifications\/size-changed/);
  for (const d of CARD_CSP.resourceDomains) assert.match(d, /^https:\/\/(\*\.)?[a-z0-9.-]+$/);
  // The script parses.
  const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
  assert.doesNotThrow(() => new Function(script));
});

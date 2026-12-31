const assert = require("node:assert/strict");
const test = require("node:test");
const { createHarness } = require("./frontend-harness.cjs");

const windows = { platform: "Win32" };
const uuid = (end) => `00000000-0000-4000-8000-00000000000${end}`;
const clone = value => JSON.parse(JSON.stringify(value));
const row = (name, url, options = {}) => ({ name, url, votes: 0, ...options });
const page = (stations, offered = stations.length, hasMore = false, limited = false) => ({
  stations, offered, hasMore, limited,
});

function browseTest(reply, { navigator = windows, disk = { stations: [], alarms: [], settings: {} } } = {}) {
  const h = createHarness({ navigator, invoke(command, args) {
    if (command === "browse_stations") return reply(args.query);
    if (command === "browse_countries" || command === "browse_tags") return [];
    if (command === "browse_facets") return { countries: [], tags: [], codecs: [], bitrates: [], sampled: false };
    if (command === "save_stations") { disk.stations = clone(args.stations); return null; }
    if (command === "get_state") return clone(disk);
  } });
  h.evaluate("wire()");
  return h;
}

const rows = h => h.el("#browse-list").children.filter(row => row.classList.contains("browse-row"));
const save = row => row.querySelector(".browse-save");

test("Windows Browse keeps distinct schemes, slashes, case and queries playable and separately saveable", async () => {
  const broadId = `v2:${"a".repeat(64)}`;
  const first = row("One", "https://radio.test/Mount", { uuid: uuid(1), favicon: "https://logos.test/one.png", directoryStreamId: broadId });
  const second = row("Two", "https://radio.test/Mount/", { uuid: uuid(2), favicon: "https://logos.test/two.png", directoryStreamId: broadId });
  const third = row("Three", "http://radio.test/Mount", { uuid: uuid(3), directoryStreamId: broadId });
  const fourth = row("Lower", "https://radio.test/mount", { uuid: uuid(4) });
  const fifth = row("Query", "https://radio.test/Mount?channel=ONE", { uuid: uuid(5) });
  const sixth = row("Other query", "https://radio.test/Mount?channel=one", { uuid: uuid(6) });
  const stations = [first, second, third, fourth, fifth, sixth];
  const disk = { stations: [], alarms: [], settings: {} };
  const h = browseTest(() => page(stations), { disk });
  await h.evaluate("browseSearch(false)");
  const elements = rows(h);
  assert.equal(elements.length, 6);
  const listed = station => elements.find(element => element.dataset.url === station.url);
  for (const station of [first, second]) {
    assert.equal(listed(station)._browseStation.favicon, station.favicon);
    assert.deepEqual(clone(listed(station)._browseStation.artworkUrls), []);
  }
  for (const station of stations) {
    await listed(station).querySelector(".browse-listen").dispatch("click");
    assert.equal(h.evaluate("player.source.url"), station.url);
  }
  await save(listed(first)).dispatch("click");
  assert.equal(save(listed(first)).textContent, "Saved");
  assert.equal(save(listed(second)).textContent, "+ Save");
  assert.equal(save(listed(third)).textContent, "+ Save");
  await save(listed(second)).dispatch("click");
  await save(listed(sixth)).dispatch("click");
  assert.deepEqual(disk.stations.map(({ url }) => url), [first.url, second.url, sixth.url]);
  assert.equal(h.evaluate('sameStream("HTTPS://Radio.Test?x=X", "https://radio.test/?x=X")'), true);
});

test("Windows remembers corroborated aliases from later pages without replacing the tune URL or favorite", async () => {
  const first = row("First", "https://radio.test/first", { uuid: uuid(1), resolvedUrl: "https://radio.test/bridge-a" });
  const bridge = row("Bridge", "https://radio.test/bridge-a", { uuid: uuid(2), resolvedUrl: "https://radio.test/bridge-b", votes: 10 });
  const final = row("Final", "https://radio.test/bridge-b", { uuid: uuid(3), resolvedUrl: "https://radio.test/feed?temporary=one", votes: 20 });
  const disk = { stations: [], alarms: [], settings: {} };
  const reply = ({ name, offset }) => name ? page([final]) : offset === 0 ? page([first], 40, true)
    : offset === 40 ? page([bridge], 40, true) : page([final]);
  const h = browseTest(reply, { disk });
  await h.evaluate("browseSearch(false)");
  await save(rows(h)[0]).dispatch("click");
  const stationId = disk.stations[0].id;
  h.context.favoritePatch = { id: stationId, changes: { favorite: true } };
  await h.evaluate("saveStations({ patch: favoritePatch })");
  await h.evaluate("browseSearch(true)");
  await h.evaluate("browseSearch(true)");
  await h.evaluate("stationSaveTail");

  assert.equal(rows(h).length, 1);
  assert.equal(rows(h)[0].dataset.url, final.url);
  assert.equal(save(rows(h)[0]).textContent, "Saved");
  assert.equal(disk.stations.length, 1);
  assert.equal(disk.stations[0].url, first.url);
  assert.equal(disk.stations[0].favorite, true);
  assert.deepEqual(disk.stations[0].directoryUuids, [uuid(1), uuid(2), uuid(3)]);
  assert.equal(disk.stations[0].resolvedUrl, undefined);
  assert.equal(disk.stations[0].aliases, undefined);

  const reopened = browseTest(reply, { disk });
  await reopened.evaluate("loadState()");
  await reopened.evaluate('browseSearch(false, "Final")');
  assert.equal(save(rows(reopened)[0]).textContent, "Saved");
  assert.equal(save(rows(reopened)[0]).disabled, true);
  assert.equal(disk.stations.length, 1);
});

test("Windows recognizes a listing UUID after the directory changes its submitted URL", async () => {
  const saved = { id: "saved", name: "Mine", url: "https://old.test/stream", favorite: true, directoryUuids: [uuid(1)] };
  const changed = row("Updated", "https://new.test/stream", { uuid: uuid(1) });
  const disk = { stations: [saved], alarms: [], settings: {} };
  const h = browseTest(() => page([changed]), { disk });
  await h.evaluate("loadState()");
  await h.evaluate("browseSearch(false)");
  assert.equal(save(rows(h)[0]).textContent, "Saved");
  assert.equal(h.calls.some(({ command }) => command === "save_stations"), false);
  await rows(h)[0].querySelector(".browse-listen").dispatch("click");
  assert.equal(h.evaluate("player.source.url"), changed.url);
  h.evaluate("rememberPlayedStation()");
  assert.equal(h.evaluate("recentStations()[0].id"), saved.id);
  assert.equal(h.evaluate("recentStations()[0].url"), saved.url);
  assert.deepEqual(clone(h.evaluate("recentStations()[0].directoryUuids")), [uuid(1)]);
});

test("Windows retains Recent UUIDs for a discovery and drops them when the user retunes a saved station", async () => {
  const found = row("Found", "https://radio.test/live", { uuid: uuid(7), aliasUuids: [uuid(8)] });
  const disk = { stations: [], alarms: [], settings: {} };
  const h = browseTest(() => page([found]), { disk });
  await h.evaluate("browseSearch(false)");
  await rows(h)[0].querySelector(".browse-listen").dispatch("click");
  h.evaluate("rememberPlayedStation()");
  assert.deepEqual(clone(h.evaluate("recentStations()[0].directoryUuids")), [uuid(7), uuid(8)]);
  await h.evaluate("saveRecentStation(recentStations()[0])");
  assert.deepEqual(disk.stations[0].directoryUuids, [uuid(7), uuid(8)]);

  h.evaluate("openStationEditor(state.stations[0])");
  h.el("#st-url").value = "https://elsewhere.test/stream";
  await h.el("#station-editor").dispatch("submit");
  assert.equal(disk.stations[0].url, "https://elsewhere.test/stream");
  assert.deepEqual(disk.stations[0].directoryUuids, []);
  assert.equal(save(rows(h)[0]).textContent, "+ Save");
});

test("Windows separates rejected pages, network errors, and the directory cap", async () => {
  let failed = false;
  const h = browseTest(({ offset }) => {
    if (offset === 0) return page([], 40, true);
    if (offset === 40 && !failed) { failed = true; throw new Error("directory unavailable"); }
    if (offset === 40) return page([row("Available", "https://radio.test/live")]);
    throw new Error(`Unexpected offset ${offset}`);
  });
  await h.evaluate("browseSearch(false)");
  assert.equal(h.el("#browse-count").textContent, "No usable stations on this page");
  await h.el("#browse-list").querySelector(".browse-more").dispatch("click");
  assert.equal(h.el("#browse-count").textContent, "Search unavailable");
  assert.equal(h.el("#browse-list").querySelector(".browse-more"), null);
  await h.el("#browse-list").querySelector(".browse-retry").dispatch("click");
  assert.equal(h.el("#browse-count").textContent, "1 station loaded");
  assert.deepEqual(h.calls.filter(({ command }) => command === "browse_stations").map(({ args }) => args.query.offset), [0, 40, 40]);

  const capped = browseTest(() => page([], 40, false, true));
  await capped.evaluate("browseSearch(false)");
  assert.equal(capped.el("#browse-count").textContent, "Directory limit reached");
  assert.equal(capped.el("#browse-list").querySelector(".browse-more"), null);
  const empty = browseTest(() => page([]));
  await empty.evaluate("browseSearch(false)");
  assert.equal(empty.el("#browse-count").textContent, "No matches");
});

test("Linux and Android keep the legacy directory match and save flow", async () => {
  const first = row("First", "https://radio.test/Mount", { uuid: uuid(1) });
  const second = row("Second", "http://radio.test/Mount/", { uuid: uuid(2), votes: 9 });
  for (const navigator of [{ platform: "Linux x86_64" }, { userAgent: "Mozilla/5.0 (Linux; Android 15; Mobile)" }]) {
    const disk = { stations: [], alarms: [], settings: {} };
    const h = browseTest(() => page([first, second]), { navigator, disk });
    await h.evaluate("browseSearch(false)");
    assert.equal(rows(h).length, 1);
    assert.equal(rows(h)[0].dataset.url, second.url);
    await save(rows(h)[0]).dispatch("click");
    assert.equal(disk.stations[0].directoryUuids, undefined);
  }
});

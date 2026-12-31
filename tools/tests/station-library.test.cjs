const assert = require("node:assert/strict");
const test = require("node:test");
const { createHarness, deferred, flush } = require("./frontend-harness.cjs");

const androidNavigator = { userAgent: "Mozilla/5.0 (Linux; Android 15; Mobile)" };

function station(id, name, overrides = {}) {
  return {
    id,
    name,
    url: `https://radio.test/${id}`,
    tag: "",
    favorite: false,
    ...overrides,
  };
}

function libraryHarness({ stations = [], recentStations = [], navigator, invoke, performance } = {}) {
  const h = createHarness({ navigator, invoke, performance });
  h.context.fixture = {
    stations,
    alarms: [],
    settings: { volume: 0.8, recentStations },
  };
  h.evaluate("state=fixture; renderStations(); wire()");
  return h;
}

function rows(h) {
  return h.el("#station-list").children.filter((row) => row.classList.contains("station-row"));
}

function rowIds(h) {
  return rows(h).map((row) => row.dataset.id);
}

function rowNames(h) {
  return rows(h).map((row) => row.querySelector(".station-play").getAttribute("aria-label").replace(/^Listen to /, ""));
}

function jsonClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function savedIds(h) {
  return jsonClone(h.evaluate("state.stations.map((item) => item.id)"));
}

function stationWrites(h) {
  return h.calls.filter((call) => call.command === "save_stations");
}

test("loadedmetadata and non-ready timeupdates do not count as listening; advancing ready audio does", async () => {
  const saved = station("saved", "Saved station");
  const h = libraryHarness({ stations: [saved] });
  h.context.source = { kind: "station", stationId: saved.id, url: saved.url, title: saved.name };
  h.evaluate("player.source=source; player.paused=false; lastMediaTime=0");
  const audio = h.audios[0];
  audio.paused = false;

  audio.currentTime = 1;
  await audio.dispatch("loadedmetadata");
  assert.equal(h.evaluate("recentStations().length"), 0);

  audio.readyState = 2;
  audio.currentTime = 2;
  await audio.dispatch("timeupdate");
  audio.readyState = 3;
  audio.seeking = true;
  audio.currentTime = 3;
  await audio.dispatch("timeupdate");
  audio.seeking = false;
  audio.paused = true;
  audio.currentTime = 4;
  await audio.dispatch("timeupdate");
  assert.equal(h.evaluate("recentStations().length"), 0);

  audio.paused = false;
  audio.currentTime = 5;
  await audio.dispatch("timeupdate");
  assert.equal(h.evaluate("recentStations().length"), 1);
  assert.equal(h.evaluate("recentStations()[0].id"), saved.id);
  assert.equal(h.evaluate("recentStations()[0].name"), saved.name);
  assert.equal(h.calls.some((call) => call.command === "save_stations"), false);
});

test("folder playback and a ringing alarm do not enter station history", async () => {
  const h = libraryHarness();
  const audio = h.audios[0];
  audio.readyState = 3;
  audio.paused = false;
  h.evaluate('player.source={kind:"folder",url:"asset:///music/track.mp3",path:"/music/track.mp3"}; lastMediaTime=0');
  audio.currentTime = 1;
  await audio.dispatch("timeupdate");

  h.evaluate('player.source={kind:"station",url:"https://radio.test/live",title:"Live station"}; ringing={trigger:"scheduled"}');
  audio.currentTime = 2;
  await audio.dispatch("timeupdate");
  assert.equal(h.evaluate("recentStations().length"), 0);
});

test("Android records a station only after native playback position advances", () => {
  const saved = station("android", "Android station");
  const h = libraryHarness({ navigator: androidNavigator, stations: [saved] });
  h.context.source = { kind: "station", stationId: saved.id, url: saved.url, title: saved.name };
  h.evaluate(`player.source=source; player.nativeGeneration=41;
    applyAndroidPlaybackState({status:"buffering",generation:41,positionMs:0});`);
  assert.equal(h.evaluate("recentStations().length"), 0);

  h.evaluate('applyAndroidPlaybackState({status:"playing",generation:41,positionMs:1000})');
  assert.equal(h.evaluate("recentStations().length"), 0);
  h.evaluate('applyAndroidPlaybackState({status:"playing",generation:41,positionMs:1500})');
  assert.equal(h.evaluate("recentStations().length"), 1);
  assert.equal(h.evaluate("recentStations()[0].id"), saved.id);
});

test("recent history is a deduplicated most-recent-first list capped at twenty", () => {
  const all = Array.from({ length: 22 }, (_, index) => station(`s${index}`, `Station ${index}`));
  const h = libraryHarness({ stations: all });
  for (let index = 0; index < all.length; index++) {
    h.context.source = { kind: "station", stationId: all[index].id, url: all[index].url, title: all[index].name };
    h.evaluate("player.source=source; rememberPlayedStation()");
  }
  let history = jsonClone(h.evaluate("recentStations()"));
  assert.equal(history.length, 20);
  assert.equal(history[0].id, "s21");
  assert.equal(history.at(-1).id, "s2");

  h.context.source = { kind: "station", stationId: "s5", url: all[5].url, title: all[5].name };
  h.evaluate("player.source=source; rememberPlayedStation()");
  history = jsonClone(h.evaluate("recentStations()"));
  assert.equal(history.length, 20);
  assert.equal(history[0].id, "s5");
  assert.equal(new Set(history.map((item) => item.url)).size, 20);
});

test("Recent stays newest-first while name sorting and search filter its results", async () => {
  const news = station("news", "Daily News", { tag: "news" });
  const zulu = station("zulu", "Zulu Jazz", { tag: "jazz" });
  const alpha = station("alpha", "Alpha Jazz", { tag: "jazz" });
  const h = libraryHarness({ stations: [alpha, news, zulu], recentStations: [news, zulu, alpha] });
  h.el("#station-sort").value = "name";

  await h.el("#station-recent").dispatch("click");
  assert.deepEqual(rowNames(h), ["Daily News", "Zulu Jazz", "Alpha Jazz"]);
  assert.equal(h.el("#station-sort").hidden, true);
  assert.match(h.el("#station-count").textContent, /newest first/);

  h.el("#station-filter").value = "jazz";
  await h.el("#station-filter").dispatch("input");
  assert.deepEqual(rowNames(h), ["Zulu Jazz", "Alpha Jazz"]);
});

test("Recent transport follows the starting order while actual playback promotes each station", async () => {
  const stations = ["a", "b", "c", "d"].map(id => station(id, `Station ${id}`));
  const h = libraryHarness({ stations, recentStations: stations });
  const audio = h.audios[0];
  audio.readyState = 3;
  const hear = async (button, id) => {
    await button.dispatch("click");
    await flush();
    assert.equal(h.evaluate("player.source.stationId"), id);
    audio.currentTime++;
    await audio.dispatch("timeupdate");
    assert.equal(rowIds(h)[0], id);
  };
  const playRow = id => rows(h).find(row => row.dataset.id === id).querySelector(".station-play");

  await h.el("#station-recent").dispatch("click");
  await hear(playRow("a"), "a");
  await hear(h.el("#btn-next"), "b");
  await hear(h.el("#btn-next"), "c");
  await hear(h.el("#btn-prev"), "b");

  await hear(playRow("d"), "d");
  assert.deepEqual(rowIds(h), ["d", "b", "c", "a"]);
  await hear(h.el("#btn-next"), "b");
  h.el("#station-filter").value = "Station";
  await h.el("#station-filter").dispatch("input");
  assert.deepEqual(rowIds(h), ["b", "d", "c", "a"]);
  await hear(h.el("#btn-next"), "d");

  h.el("#station-filter").value = "no such station";
  await h.el("#station-filter").dispatch("input");
  await h.el("#btn-next").dispatch("click");
  assert.equal(h.evaluate("player.source.stationId"), "d");
});

test("Recent records and highlights the exact saved ID for case-sensitive mounts", async () => {
  const upper = station("upper", "Uppercase", { url: "https://radio.test/Live", directoryStreamId: "shared" });
  const lower = station("lower", "Lowercase", { url: "https://radio.test/live", directoryStreamId: "shared" });
  const h = libraryHarness({ stations: [upper, lower] });
  const audio = h.audios[0];
  audio.readyState = 3;
  for (const saved of [upper, lower]) {
    await rows(h).find(row => row.dataset.id === saved.id).querySelector(".station-play").dispatch("click");
    await flush();
    audio.currentTime++;
    await audio.dispatch("timeupdate");
  }
  assert.deepEqual(jsonClone(h.evaluate("recentStations().map(station => station.id)")), ["lower", "upper"]);
  await h.el("#station-recent").dispatch("click");
  assert.deepEqual(rowIds(h), ["lower", "upper"]);
  assert.deepEqual(rows(h).filter(row => row.classList.contains("on")).map(row => row.dataset.id), ["lower"]);

  await h.el("#btn-next").dispatch("click");
  await flush();
  assert.equal(h.evaluate("player.source.url"), upper.url);
  assert.deepEqual(rows(h).filter(row => row.classList.contains("on")).map(row => row.dataset.id), ["upper"]);
});

test("an unsaved case-sensitive mount keeps its playback URL through Recent and Save", async () => {
  const lower = station("lower", "Lowercase", { url: "https://radio.test/live", directoryStreamId: "shared" });
  const h = libraryHarness({ stations: [lower], recentStations: [lower] });
  h.evaluate(`previewBrowse({name:"Uppercase",url:"https://radio.test/LIVE",directoryStreamId:"shared"})`);
  await flush();
  h.audios[0].readyState = 4;
  h.audios[0].currentTime = 1;
  await h.audios[0].dispatch("timeupdate");
  await h.el("#station-recent").dispatch("click");
  assert.deepEqual(rowNames(h), ["Uppercase", "Lowercase"]);
  await rows(h)[0].querySelector(".station-play").dispatch("click");
  await flush();
  assert.equal(h.evaluate("player.source.url"), "https://radio.test/LIVE");
  await rows(h)[0].querySelector(".station-save-recent").dispatch("click");
  await h.evaluate("stationSaveTail");
  assert.deepEqual(jsonClone(stationWrites(h).at(-1).args.stations).map(s => s.url), [lower.url, "https://radio.test/LIVE"]);
});

test("a new Browse preview does not inherit the saved ID for a previously retuned mount", async () => {
  const saved = station("saved", "Retuned station", { url: "https://radio.test/mount" });
  const old = { ...saved, name: "Old station", url: "https://radio.test/Mount" };
  const h = libraryHarness({ stations: [saved], recentStations: [old] });
  h.context.directoryRow = { name: "Upper mount", url: old.url };
  h.evaluate("previewBrowse(directoryRow)");
  await flush();
  h.audios[0].readyState = 4;
  h.audios[0].currentTime = 1;
  await h.audios[0].dispatch("timeupdate");
  await h.el("#station-recent").dispatch("click");
  assert.deepEqual(rowNames(h), ["Upper mount", saved.name]);
  assert.notEqual(rowIds(h)[0], saved.id);
  assert.ok(rows(h)[0].querySelector(".station-save-recent"));
});

for (const address of ["resolvedUrl", "alias"]) {
  test(`Browse preview uses a saved ${address} match in Recent while tuning the selected URL`, async () => {
    const directoryRow = { name: "Directory name", url: "HTTP://Radio.test/Listen.pls",
      resolvedUrl: "https://cdn.test/Mount?check=one", aliases: ["https://alias.test/Listen/"] };
    const saved = station("saved", "My station", {
      url: address === "resolvedUrl" ? directoryRow.resolvedUrl : directoryRow.aliases[0],
    });
    const duplicate = station("earlier", "Older discovery", { url: directoryRow.url });
    const h = libraryHarness({ stations: [saved], recentStations: [duplicate, saved] });
    h.context.directoryRow = directoryRow;
    h.evaluate("browseResults = [directoryRow]; renderBrowse()");
    const browse = h.el("#browse-list").querySelector(".browse-row");
    assert.equal(browse.querySelector(".browse-save").textContent, "Saved");
    await browse.querySelector(".browse-listen").dispatch("click");
    await flush();
    assert.equal(h.evaluate("player.source.url"), directoryRow.url);
    assert.ok(h.calls.some(({ command, args }) => command === "probe_stream" && args.url === directoryRow.url));

    h.audios[0].readyState = 4;
    h.audios[0].currentTime = 1;
    await h.audios[0].dispatch("timeupdate");
    await h.el("#station-recent").dispatch("click");
    assert.deepEqual(rowNames(h), [saved.name]);
    assert.deepEqual(jsonClone(h.evaluate("recentStations()")), [saved]);
    assert.equal(rows(h)[0].classList.contains("on"), true);
    assert.equal(rows(h)[0].querySelector(".station-save-recent"), null);
    assert.equal(stationWrites(h).length, 0);
  });
}

test("saving from Browse links a prior unsaved alias in Recent without persisting checked URLs", async () => {
  const old = station("earlier", "Older discovery", { url: "https://alias.test/Listen" });
  const h = libraryHarness({ recentStations: [old] });
  h.context.directoryRow = { name: "Directory name", url: "https://radio.test/Listen.pls",
    resolvedUrl: "https://cdn.test/Mount?check=one", aliases: [old.url], directoryStreamId: `v2:${"a".repeat(64)}` };
  await h.evaluate("addBrowseStation(directoryRow)");
  const [saved] = jsonClone(stationWrites(h).at(-1).args.stations);
  assert.equal(saved.recentId, old.id);
  assert.equal(saved.url, h.context.directoryRow.url);
  assert.equal(saved.directoryStreamId, h.context.directoryRow.directoryStreamId);
  assert.equal(saved.resolvedUrl, undefined);
  assert.equal(saved.aliases, undefined);

  const reopened = libraryHarness({ stations: [saved], recentStations: [old] });
  await reopened.el("#station-recent").dispatch("click");
  assert.deepEqual(rowIds(reopened), [saved.id]);
  assert.equal(rows(reopened)[0].querySelector(".station-save-recent"), null);
});

test("Recent Save links an alias saved while it waits in the station write queue", async () => {
  const write = deferred();
  const discovery = station("heard", "Discovery", { url: "https://radio.test/Listen.pls" });
  const saved = station("saved", "My station", { url: "https://alias.test/Listen" });
  const h = libraryHarness({ recentStations: [discovery], invoke(command) {
    if (command === "save_stations") return write.promise;
  } });
  h.context.saved = saved;
  h.context.directoryRow = { name: discovery.name, url: discovery.url, aliases: [saved.url] };
  h.evaluate("browseResults = [directoryRow]");
  const adding = h.evaluate("saveStations({ extraStation: saved })");
  await flush();
  await h.el("#station-recent").dispatch("click");
  await rows(h)[0].querySelector(".station-save-recent").dispatch("click");
  write.resolve();
  await adding;
  await h.evaluate("stationSaveTail");
  await flush();
  const [linked] = jsonClone(stationWrites(h).at(-1).args.stations);
  assert.equal(linked.id, saved.id);
  assert.equal(linked.recentId, discovery.id);
  assert.equal(h.evaluate("state.stations.length"), 1);
  assert.deepEqual(rowIds(h), [saved.id]);
});

test("saving older Recent discoveries converts an oversized genre list to an editor tag", async () => {
  const old = station("listened", "Earlier discovery", { tag: "classical,world music,jazz,ambient,live performances" });
  const h = libraryHarness({ recentStations: [old] });
  await h.el("#station-recent").dispatch("click");
  await rows(h)[0].querySelector(".station-save-recent").dispatch("click");
  await h.evaluate("stationSaveTail");
  assert.equal(stationWrites(h).at(-1).args.stations[0].tag, "classical");
});

test("continued listening retries a failed history write after storage recovers", async () => {
  let now = 1000;
  let writes = 0;
  let stored = [];
  const h = libraryHarness({ performance: { now: () => now }, invoke(command, args) {
    if (command === "save_settings") {
      if (++writes === 1) throw new Error("temporary write failure");
      stored = jsonClone(args.settings.recentStations);
    }
    if (command === "get_state") return { stations: [], alarms: [], settings: { recentStations: stored } };
  } });
  h.evaluate('player.source={kind:"station",url:"https://radio.test/listen",title:"Heard"}');
  const progress = async time => {
    Object.assign(h.audios[0], { paused: false, readyState: 4, currentTime: time });
    await h.audios[0].dispatch("timeupdate");
  };
  await progress(1);
  assert.equal(await h.evaluate("flushSettings()"), false);
  await progress(2);
  await h.evaluate("flushSettings()");
  assert.equal(writes, 1);
  assert.equal(h.evaluate("recentStations().length"), 0);
  now += 15000;
  await progress(17);
  assert.equal(await h.evaluate("flushSettings()"), true);
  assert.deepEqual(stored.map(s => s.name), ["Heard"]);
  await progress(18);
  await h.evaluate("flushSettings()");
  assert.equal(writes, 2);
});

test("saved transport enters at the correct end and respects an empty filtered list", async () => {
  const h = libraryHarness({ stations: ["A", "B", "C", "D"].map(id => station(id, id)) });
  await h.el("#btn-prev").dispatch("click");
  assert.equal(h.evaluate("player.source.stationId"), "D");
  h.evaluate("stopPlayback()");
  await h.el("#btn-next").dispatch("click");
  assert.equal(h.evaluate("player.source.stationId"), "A");
  h.el("#station-filter").value = "no match";
  await h.el("#station-filter").dispatch("input");
  await h.el("#btn-next").dispatch("click");
  assert.equal(h.evaluate("player.source.stationId"), "A");
  h.evaluate("stopPlayback()");
  await h.el("#btn-prev").dispatch("click");
  assert.equal(h.evaluate("player.source"), null);
});

test("Recent plays the current saved station after its stream URL changes", async () => {
  const old = station("saved", "Before edit", { url: "https://radio.test/old" });
  const h = libraryHarness({
    stations: [{ ...old, name: "After edit", url: "https://radio.test/new" },
      station("different", "Another saved station", { url: old.url })],
    recentStations: [old],
  });
  await h.el("#station-recent").dispatch("click");
  assert.deepEqual(rowNames(h), ["After edit"]);
  assert.equal(rows(h)[0].dataset.url, "https://radio.test/new");
  await rows(h)[0].querySelector(".station-play").dispatch("click");
  await flush();
  assert.equal(h.evaluate("player.source.stationId"), "saved");
  assert.equal(h.evaluate("player.source.url"), "https://radio.test/new");
});

test("editing a Recent tag cannot overwrite a saved station's newer URL", async () => {
  const old = station("saved", "Saved", { url: "https://radio.test/old" });
  const h = libraryHarness({ stations: [{ ...old }], recentStations: [{ ...old }] });
  h.evaluate("openStationEditor(state.stations[0])");
  h.el("#st-url").value = "https://radio.test/new";
  await h.el("#station-editor").dispatch("submit");
  await h.el("#station-recent").dispatch("click");
  await rows(h)[0].querySelector(".station-edit").dispatch("click");
  h.el("#st-tag").value = "ambient";
  await h.el("#station-editor").dispatch("submit");

  assert.equal(h.evaluate("state.stations[0].url"), "https://radio.test/new");
  assert.equal(stationWrites(h).at(-1).args.stations[0].url, "https://radio.test/new");
  assert.equal(h.evaluate("state.stations[0].tag"), "ambient");
});

for (const savedNewStream of [false, true]) {
  test(`Recent collapses ${savedNewStream ? "saved" : "discovered"} streams that converge after an edit without rewriting history`, async () => {
    const old = station("retuned", "Before edit", { url: "https://radio.test/old" });
    const other = station("other", "New stream", { url: "https://radio.test/new" });
    const h = libraryHarness({ stations: [old, station("oldest", "Oldest"),
      station("middle", "Middle"), station("newest", "Newest"), ...(savedNewStream ? [other] : [])] });
    const hear = async code => {
      h.evaluate(code);
      await flush();
      h.audios[0].readyState = 3;
      h.audios[0].currentTime += 1;
      await h.audios[0].dispatch("timeupdate");
    };
    await hear("playStation(stationById('oldest'))");
    await hear("playStation(stationById('retuned'))");
    await hear("playStation(stationById('middle'))");
    await hear(savedNewStream ? "playStation(stationById('other'))"
      : "previewBrowse({name:'Discovery',url:'https://radio.test/new'})");
    await hear("playStation(stationById('newest'))");
    await h.evaluate("flushSettings()");
    const history = jsonClone(h.evaluate("state.settings.recentStations"));
    const settingsWrites = h.calls.filter(call => call.command === "save_settings");
    assert.deepEqual(history.map(item => item.url), ["https://radio.test/newest", "https://radio.test/new",
      "https://radio.test/middle", "https://radio.test/old", "https://radio.test/oldest"]);

    h.evaluate("openStationEditor(stationById('retuned'))");
    h.el("#st-url").value = "https://radio.test/new";
    h.el("#st-name").value = "After edit";
    await h.el("#station-editor").dispatch("submit");
    await h.el("#station-recent").dispatch("click");
    const currentId = savedNewStream ? "other" : "retuned";
    assert.deepEqual(rowIds(h), ["newest", currentId, "middle", "oldest"]);
    assert.deepEqual(rowNames(h), ["Newest", savedNewStream ? "New stream" : "After edit", "Middle", "Oldest"]);
    assert.equal(h.el("#station-count").textContent, "4 recently played · newest first");
    assert.equal(rows(h)[1].dataset.url, "https://radio.test/new");
    assert.ok(rows(h)[1].querySelector(".station-edit"));

    h.el("#station-filter").value = savedNewStream ? "New stream" : "After edit";
    await h.el("#station-filter").dispatch("input");
    assert.deepEqual(rowIds(h), [currentId]);
    assert.equal(h.el("#station-count").textContent, "1 recently played · newest first");
    h.el("#station-filter").value = "no matching station";
    await h.el("#station-filter").dispatch("input");
    assert.equal(rows(h).length, 0);
    assert.equal(h.el("#station-count").textContent, "0 recently played · newest first");
    assert.equal(h.el("#station-list").children[0].querySelector("b").textContent, "No matching stations");
    h.el("#station-filter").value = "";
    await h.el("#station-filter").dispatch("input");
    assert.deepEqual(rowIds(h), ["newest", currentId, "middle", "oldest"]);
    await h.evaluate("flushSettings()");
    assert.deepEqual(jsonClone(h.evaluate("state.settings.recentStations")), history);
    assert.equal(h.calls.filter(call => call.command === "save_settings").length, settingsWrites.length);
    assert.deepEqual(jsonClone(settingsWrites.at(-1).args.settings.recentStations), history);
  });
}

test("Android quick access resolves a Recent station's current saved identity", async () => {
  const old = station("saved", "Before edit", { url: "https://radio.test/old" });
  const h = libraryHarness({ navigator: androidNavigator,
    stations: [{ ...old, name: "After edit", url: "https://radio.test/new" }], recentStations: [old] });
  const quick = h.el("#android-quick-list").children[0];
  assert.equal(quick.dataset.url, "https://radio.test/new");
  assert.equal(quick.getAttribute("aria-label"), "Play After edit");
});

test("Android quick access fills its recent slots after resolving duplicate historical streams", () => {
  const old = station("retuned", "Before edit", { url: "https://radio.test/old" });
  const current = { ...old, name: "After edit", url: "https://radio.test/new" };
  const middle = station("middle", "Middle"), oldest = station("oldest", "Oldest"), fourth = station("fourth", "Fourth");
  const favorite = station("favorite", "Favourite", { favorite: true });
  const h = libraryHarness({ navigator: androidNavigator, stations: [current, middle, oldest, fourth, favorite],
    recentStations: [station("discovery", "Discovery", { url: current.url }), middle, old, oldest, fourth] });
  assert.deepEqual(h.el("#android-quick-list").children.map(item => item.dataset.url), [
    "https://radio.test/new", "https://radio.test/middle", "https://radio.test/oldest",
    "https://radio.test/fourth", "https://radio.test/favorite",
  ]);
});

test("a deleted station kept in Recent can be saved again with a new identity", async () => {
  const old = station("deleted", "Deleted station");
  const h = libraryHarness({ stations: [{ ...old }], recentStations: [{ ...old }] });
  await h.evaluate("saveStations({removeId:'deleted'})");
  await h.el("#station-recent").dispatch("click");
  assert.equal(rows(h)[0].querySelector(".station-edit"), null);
  const save = rows(h)[0].querySelector(".station-save-recent");
  assert.ok(save);
  await save.dispatch("click");
  await h.evaluate("stationSaveTail");
  await flush();
  assert.equal(h.evaluate("state.stations.length"), 1);
  assert.equal(h.evaluate("state.stations[0].url"), old.url);
  assert.notEqual(h.evaluate("state.stations[0].id"), "deleted");
});

test("saving from Recent keeps the new station linked after retuning and reopening", async () => {
  const discovery = station("discovered", "Heard in Browse");
  const h = libraryHarness({ recentStations: [discovery] });
  await h.el("#station-recent").dispatch("click");
  await rows(h)[0].querySelector(".station-save-recent").dispatch("click");
  await h.evaluate("stationSaveTail");
  await flush();

  await rows(h)[0].querySelector(".station-edit").dispatch("click");
  h.el("#st-name").value = "Retuned station";
  h.el("#st-url").value = "https://radio.test/retuned";
  await h.el("#station-editor").dispatch("submit");
  const saved = jsonClone(stationWrites(h).at(-1).args.stations);
  const reopened = libraryHarness({ stations: [station("other", "Other"), ...saved], recentStations: [discovery] });
  reopened.evaluate('state.settings.lastStation = "discovered"');
  await reopened.el("#station-recent").dispatch("click");
  assert.deepEqual(rowNames(reopened), ["Retuned station"]);
  reopened.evaluate("togglePlay()");
  await flush();
  assert.equal(reopened.calls.find(({ command }) => command === "probe_stream").args.url, "https://radio.test/retuned");
});

test("retuning a previously promoted station links its legacy Recent entry after saving", async () => {
  const discovery = station("legacy-history-id", "Old discovery");
  const saved = station("saved-station-id", "Saved discovery", { url: discovery.url });
  let fail = true;
  const h = libraryHarness({ stations: [saved], recentStations: [discovery], invoke(command) {
    if (command === "save_stations" && fail) throw new Error("temporary failure");
  } });
  await h.el("#station-recent").dispatch("click");
  assert.deepEqual(rowNames(h), ["Saved discovery"]);
  await rows(h)[0].querySelector(".station-edit").dispatch("click");
  h.el("#st-name").value = "Retuned discovery";
  h.el("#st-url").value = "https://radio.test/retuned";
  await h.el("#station-editor").dispatch("submit");
  assert.equal(h.evaluate("state.stations[0].recentId"), undefined);
  assert.equal(h.evaluate("state.stations[0].url"), discovery.url);

  fail = false;
  await h.el("#station-editor").dispatch("submit");
  assert.deepEqual(rowNames(h), ["Retuned discovery"]);
  assert.equal(h.evaluate('stationById("legacy-history-id")'), null);
  const persisted = jsonClone(stationWrites(h).at(-1).args.stations);
  assert.equal(persisted[0].id, saved.id);
  const reopened = libraryHarness({ stations: persisted, recentStations: [discovery] });
  await reopened.el("#station-recent").dispatch("click");
  assert.deepEqual(rowNames(reopened), ["Retuned discovery"]);
});

test("a newly played retuned station replaces its Recent discovery while a settings save is pending", async () => {
  const discovery = station("discovered", "Heard in Browse");
  const pending = deferred();
  const h = libraryHarness({ recentStations: [discovery], invoke(command) {
    if (command === "save_settings") return pending.promise;
  } });
  h.evaluate('state.settings.volume=0.5; saveSettings(null, "volume")');
  const savingSettings = h.evaluate("flushSettings()");
  await flush();
  await h.el("#station-recent").dispatch("click");
  await rows(h)[0].querySelector(".station-save-recent").dispatch("click");
  await h.evaluate("stationSaveTail");
  await flush();
  await rows(h)[0].querySelector(".station-edit").dispatch("click");
  h.el("#st-url").value = "https://radio.test/retuned";
  await h.el("#station-editor").dispatch("submit");

  h.evaluate('player.source={kind:"station", url:state.stations[0].url, stationId:state.stations[0].id}; rememberPlayedStation()');
  pending.resolve(null);
  await savingSettings;
  assert.deepEqual(jsonClone(h.evaluate("recentStations().map(station => station.url)")), ["https://radio.test/retuned"]);
  assert.deepEqual(jsonClone(h.calls.filter(({ command }) => command === "save_settings").at(-1).args.settings.recentStations.map(station => station.url)), ["https://radio.test/retuned"]);
});

test("saving an unsaved recent station waits in the station write queue and uses the latest library", async () => {
  const firstWrite = deferred();
  const secondWrite = deferred();
  const existing = station("existing", "Existing");
  const staged = station("staged", "Queued station");
  const discovered = station("discovered", "Heard in Browse", { tag: "ambient" });
  let writes = 0;
  const h = libraryHarness({ stations: [existing], recentStations: [discovered], invoke: (command, args) => {
    if (command !== "save_stations") return undefined;
    if (++writes === 1) return firstWrite.promise;
    if (writes === 2) return secondWrite.promise;
    return undefined;
  } });
  h.context.staged = staged;
  await h.el("#station-recent").dispatch("click");
  const first = h.evaluate("saveStations({extraStation:staged})");
  await flush();
  assert.equal(h.calls.filter((call) => call.command === "save_stations").length, 1);

  const save = rows(h)[0].querySelector(".station-save-recent");
  assert.ok(save);
  await save.dispatch("click");
  const queued = h.evaluate("stationSaveTail");
  assert.equal(rows(h)[0].querySelector(".station-save-recent").textContent, "Saving…");
  firstWrite.resolve(null);
  await first;
  await flush();
  const writesAfterFirst = h.calls.filter((call) => call.command === "save_stations");
  assert.equal(writesAfterFirst.length, 2);
  const latest = jsonClone(writesAfterFirst[1].args.stations);
  assert.deepEqual(latest.map((item) => item.id).slice(0, 2), [existing.id, staged.id]);
  assert.ok(latest.some((item) => item.url === discovered.url));

  secondWrite.resolve(null);
  await queued;
  await flush();
  const persisted = jsonClone(h.evaluate("state.stations"));
  assert.deepEqual(persisted.map((item) => item.id).slice(0, 2), [existing.id, staged.id]);
  assert.equal(persisted.filter((item) => item.url === discovered.url).length, 1);
  assert.equal(rows(h)[0].querySelector(".station-save-recent"), null);
});

test("a station moves directly before or after a nonadjacent target", async () => {
  const items = ["one", "two", "three", "four"].map((id) => station(id, id));
  const h = libraryHarness({ stations: items });

  await h.evaluate('moveStation("four", "one")');
  assert.deepEqual(savedIds(h), ["four", "one", "two", "three"]);
  await h.evaluate('moveStation("four", "three", true)');
  assert.deepEqual(savedIds(h), ["one", "two", "three", "four"]);
  assert.deepEqual(stationWrites(h).map((call) => jsonClone(call.args.stations.map((item) => item.id))), [
    ["four", "one", "two", "three"],
    ["one", "two", "three", "four"],
  ]);
  assert.deepEqual(rowIds(h), savedIds(h));
  assert.equal(rows(h).some((row) => row.querySelector(".station-up, .station-down")), false);
});

test("a failed reorder preserves order, keeps play focus, and a retry does not leak it", async () => {
  let attempts = 0;
  const items = [station("one", "One"), station("two", "Two"), station("three", "Three")];
  const h = libraryHarness({ stations: items, invoke: (command) => {
    if (command === "save_stations" && ++attempts === 1) throw new Error("disk unavailable");
  } });
  rows(h).find((row) => row.dataset.id === "two").querySelector(".station-play").focus();

  await h.evaluate('moveStation("two", "one")');
  assert.deepEqual(savedIds(h), ["one", "two", "three"]);
  assert.deepEqual(rowIds(h), ["one", "two", "three"]);
  assert.equal(h.document.activeElement, rows(h).find((row) => row.dataset.id === "two").querySelector(".station-play"));

  await h.evaluate('moveStation("two", "one")');
  assert.deepEqual(savedIds(h), ["two", "one", "three"]);
  assert.deepEqual(stationWrites(h).map((call) => jsonClone(call.args.stations.map((item) => item.id))), [
    ["two", "one", "three"],
    ["two", "one", "three"],
  ]);
});

test("a queued reorder uses the latest library and preserves a concurrent addition", async () => {
  const firstWrite = deferred();
  let writes = 0;
  const items = [station("one", "One"), station("two", "Two"), station("three", "Three")];
  const staged = station("staged", "Staged");
  const h = libraryHarness({ stations: items, invoke: (command) => {
    if (command === "save_stations" && ++writes === 1) return firstWrite.promise;
  } });
  h.context.staged = staged;
  const queuedSave = h.evaluate("saveStations({extraStation:staged})");
  await flush();
  rows(h).find((row) => row.dataset.id === "two").querySelector(".station-play").focus();
  const move = h.evaluate('moveStation("two", "one")');
  await flush();
  assert.equal(stationWrites(h).length, 1);
  assert.deepEqual(savedIds(h), ["one", "two", "three"]);

  firstWrite.resolve(null);
  await Promise.all([queuedSave, move]);
  const calls = stationWrites(h);
  assert.equal(calls.length, 2);
  assert.deepEqual(jsonClone(calls[1].args.stations.map((item)=>item.id)), ["two", "one", "three", "staged"]);
  assert.deepEqual(savedIds(h), ["two", "one", "three", "staged"]);
  const moved = rows(h).find((row) => row.dataset.id === "two");
  assert.equal(h.document.activeElement, moved.querySelector(".station-play"));
});

test("self, missing, and already positioned moves do not write", async () => {
  const h = libraryHarness({ stations: [station("one", "One"), station("two", "Two"), station("three", "Three")] });
  for (const expression of [
    'moveStation("one", "one")',
    'moveStation("absent", "one")',
    'moveStation("one", "absent")',
    'moveStation("one", "two")',
    'moveStation("two", "one", true)',
  ]) await h.evaluate(expression);
  assert.deepEqual(savedIds(h), ["one", "two", "three"]);
  assert.equal(stationWrites(h).length, 0);
});

test("a pending move rejects a duplicate and changes the live order only after the write succeeds", async () => {
  const pending = deferred();
  const h = libraryHarness({ stations: [station("one", "One"), station("two", "Two"), station("three", "Three")],
    invoke: (command) => command === "save_stations" ? pending.promise : undefined });
  const move = h.evaluate('moveStation("three", "one")');
  await flush();
  assert.deepEqual(savedIds(h), ["one", "two", "three"]);
  assert.deepEqual(rowIds(h), ["one", "two", "three"]);
  await h.evaluate('moveStation("two", "one")');
  assert.equal(stationWrites(h).length, 1);
  pending.resolve(null);
  await move;
  assert.deepEqual(savedIds(h), ["three", "one", "two"]);
});

test("a queued move is skipped if its target was deleted before the queue reaches it", async () => {
  const firstWrite = deferred();
  let writes = 0;
  const h = libraryHarness({ stations: [station("one", "One"), station("two", "Two"), station("three", "Three")],
    invoke: (command) => command === "save_stations" && ++writes === 1 ? firstWrite.promise : undefined });
  const first = h.evaluate("saveStations()");
  await flush();
  const removal = h.evaluate('saveStations({removeId:"two"})');
  const move = h.evaluate('moveStation("three", "two")');
  firstWrite.resolve(null);
  await Promise.all([first, removal, move]);
  assert.deepEqual(savedIds(h), ["one", "three"]);
  assert.deepEqual(stationWrites(h).map((call) => jsonClone(call.args.stations.map((item) => item.id))), [
    ["one", "two", "three"],
    ["one", "three"],
  ]);
});

test("filtered saved-order moves preserve the relative order of hidden stations", async () => {
  const items = [
    station("one", "One", { tag: "jazz", favorite: true }),
    station("two", "Two", { tag: "pop" }),
    station("three", "Three", { tag: "jazz", favorite: true }),
    station("four", "Four", { tag: "pop" }),
    station("five", "Five", { tag: "jazz", favorite: true }),
  ];
  const h = libraryHarness({ stations: items });
  h.el("#station-filter").value = "jazz";
  await h.el("#station-filter").dispatch("input");
  assert.deepEqual(rowIds(h), ["one", "three", "five"]);
  await h.evaluate('moveStation("five", "one")');
  assert.deepEqual(savedIds(h), ["five", "one", "two", "three", "four"]);
  assert.deepEqual(rowIds(h), ["five", "one", "three"]);

  h.el("#station-filter").value = "";
  await h.el("#station-filter").dispatch("input");
  await h.el("#station-favorites").dispatch("click");
  assert.deepEqual(rowIds(h), ["five", "one", "three"]);
  await h.evaluate('moveStation("one", "three", true)');
  assert.deepEqual(savedIds(h), ["five", "two", "three", "one", "four"]);
  assert.deepEqual(rowIds(h), ["five", "three", "one"]);
  assert.equal(stationWrites(h).length, 2);
});

test("Recent, name sort, a single visible row, and setup restore block reordering", async () => {
  const h = libraryHarness({ stations: [station("one", "One"), station("two", "Two"), station("three", "Three")],
    recentStations: [station("three", "Three"), station("two", "Two")] });
  h.el("#station-sort").value = "name";
  await h.el("#station-sort").dispatch("change");
  await h.evaluate('moveStation("three", "one")');
  h.el("#station-sort").value = "saved";
  await h.el("#station-sort").dispatch("change");
  await h.el("#station-recent").dispatch("click");
  await h.evaluate('moveStation("three", "two")');
  await h.el("#station-all").dispatch("click");
  h.el("#station-filter").value = "One";
  await h.el("#station-filter").dispatch("input");
  await h.evaluate('moveStation("one", "two")');
  h.el("#station-filter").value = "";
  await h.el("#station-filter").dispatch("input");
  h.evaluate("setupRestorePending = true");
  await h.evaluate('moveStation("three", "one")');
  assert.deepEqual(savedIds(h), ["one", "two", "three"]);
  assert.equal(stationWrites(h).length, 0);
});

test("mouse dragging a play row past the movement threshold drops it before another row", async () => {
  const h = libraryHarness({ stations: [station("one", "One"), station("two", "Two"), station("three", "Three")] });
  const list = h.el("#station-list");
  let captured = null;
  list.setPointerCapture = (id) => { captured = id; };
  list.hasPointerCapture = (id) => captured === id;
  list.releasePointerCapture = () => { captured = null; };
  list.getBoundingClientRect = () => ({ left: 0, right: 200, top: 0, bottom: 120, height: 120 });
  rows(h).forEach((row, index) => {
    row.getBoundingClientRect = () => ({ top: index * 40, bottom: (index + 1) * 40, height: 40 });
  });
  const play = rows(h)[2].querySelector(".station-play");
  const pointer = { pointerType: "mouse", button: 0, buttons: 1, pointerId: 7, clientX: 10 };
  await play.dispatch("pointerdown", { ...pointer, clientY: 100 });
  await list.dispatch("pointermove", { ...pointer, clientY: 96 });
  await list.dispatch("pointerup", { ...pointer, clientY: 96 });
  assert.equal(stationWrites(h).length, 0);

  await play.dispatch("pointerdown", { ...pointer, clientY: 100 });
  await list.dispatch("pointermove", { ...pointer, clientY: 10 });
  assert.equal(captured, 7);
  assert.equal(stationWrites(h).length, 0);
  await list.dispatch("pointerup", { ...pointer, clientY: 10 });
  await flush();
  assert.equal(captured, null);
  assert.deepEqual(savedIds(h), ["three", "one", "two"]);
  assert.equal(stationWrites(h).length, 1);
  assert.equal(h.evaluate("player.source"), null);
});

test("Escape stops edge scrolling and blocks the drag's delayed mouse click", async () => {
  const h = libraryHarness({ stations: [station("one", "One"), station("two", "Two")] });
  const list = h.el("#station-list");
  const frames = new Map();
  let frameId = 0;
  h.context.requestAnimationFrame = (fn) => { frames.set(++frameId, fn); return frameId; };
  h.context.cancelAnimationFrame = (id) => frames.delete(id);
  list.scrollTop = 30;
  let captured = null;
  list.setPointerCapture = (id) => { captured = id; };
  list.hasPointerCapture = (id) => captured === id;
  list.releasePointerCapture = () => { captured = null; };
  list.getBoundingClientRect = () => ({ left: 0, right: 200, top: 0, bottom: 80, height: 80 });
  const [first, second] = rows(h);
  [first, second].forEach((row, index) => {
    row.getBoundingClientRect = () => ({ top: index * 40 - list.scrollTop, bottom: (index + 1) * 40 - list.scrollTop, height: 40 });
  });
  const play = second.querySelector(".station-play");
  const pointer = { pointerType: "mouse", button: 0, buttons: 1, pointerId: 8, clientX: 10 };
  await play.dispatch("pointerdown", { ...pointer, clientY: 40 });
  await list.dispatch("pointermove", { ...pointer, clientY: 10 });
  assert.equal(captured, 8);
  assert.equal(first.classList.contains("station-drop-after"), false);
  assert.equal(frames.size, 1);
  const [[id, frame]] = frames;
  frames.delete(id);
  frame(16);
  assert.equal(list.scrollTop, 27);
  assert.equal(first.classList.contains("station-drop-after"), true);
  assert.equal(frames.size, 1);
  const escape = await h.document.dispatch("keydown", { key: "Escape" });
  assert.equal(escape.defaultPrevented, true);
  assert.equal(captured, null);
  assert.equal(frames.size, 0);
  for (const [id, timer] of h.timers) if (!timer.interval && timer.ms === 0) await h.fireTimer(id);
  await list.dispatch("pointerup", { ...pointer, clientY: 10 });
  const mouse = await play.dispatch("click", { detail: 1 });
  assert.equal(mouse.defaultPrevented, true);
  assert.equal(h.evaluate("player.source"), null);
  assert.equal(h.calls.some(({ command }) => command === "probe_stream"), false);
  assert.equal(stationWrites(h).length, 0);
  const keyboard = await play.dispatch("click", { detail: 0 });
  assert.equal(keyboard.defaultPrevented, false);
  assert.equal(h.evaluate("player.source.url"), "https://radio.test/two");
  await play.dispatch("pointerdown", { ...pointer, clientY: 40 });
  assert.equal((await play.dispatch("click", { detail: 1 })).defaultPrevented, false);
});

test("Alt+Arrow moves a focused play row without starting playback", async () => {
  const h = libraryHarness({ stations: [station("one", "One"), station("two", "Two"), station("three", "Three")] });
  const play = rows(h).find((row) => row.dataset.id === "three").querySelector(".station-play");
  play.focus();
  const up = await play.dispatch("keydown", { key: "ArrowUp", altKey: true });
  await flush();
  assert.equal(up.defaultPrevented, true);
  assert.deepEqual(savedIds(h), ["one", "three", "two"]);
  assert.equal(h.evaluate("player.source"), null);
  assert.equal(h.document.activeElement, rows(h).find((row) => row.dataset.id === "three").querySelector(".station-play"));

  const movedPlay = rows(h).find((row) => row.dataset.id === "three").querySelector(".station-play");
  const down = await movedPlay.dispatch("keydown", { key: "ArrowDown", altKey: true });
  await flush();
  assert.equal(down.defaultPrevented, true);
  assert.deepEqual(savedIds(h), ["one", "two", "three"]);
  assert.equal(stationWrites(h).length, 2);
});

test("station drag ignores pointercancel and lostpointercapture from another pointerId", async () => {
  const h = libraryHarness({ stations: [station("one", "One"), station("two", "Two")] });
  const list = h.el("#station-list");
  let captured = null;
  list.setPointerCapture = (id) => { captured = id; };
  list.hasPointerCapture = (id) => captured === id;
  list.releasePointerCapture = () => { captured = null; };
  list.getBoundingClientRect = () => ({ left: 0, right: 200, top: 0, bottom: 80, height: 80 });
  rows(h).forEach((row, index) => {
    row.getBoundingClientRect = () => ({ top: index * 40, bottom: (index + 1) * 40, height: 40 });
  });
  const play = rows(h)[1].querySelector(".station-play");
  const primary = { pointerType: "mouse", button: 0, buttons: 1, pointerId: 10, clientX: 10 };
  await play.dispatch("pointerdown", { ...primary, clientY: 60 });
  await list.dispatch("pointermove", { ...primary, clientY: 10 });
  assert.equal(captured, 10);

  await list.dispatch("pointercancel", { pointerId: 99 });
  await list.dispatch("lostpointercapture", { pointerId: 99 });
  assert.equal(captured, 10);
  assert.equal(list.classList.contains("reordering"), true);

  await list.dispatch("pointerup", { ...primary, clientY: 10 });
  await flush();
  assert.deepEqual(savedIds(h), ["two", "one"]);
});

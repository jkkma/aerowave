const assert = require("node:assert/strict");
const test = require("node:test");
const { createHarness, deferred, flush, option } = require("./frontend-harness.cjs");

function seedSelects(h) {
  h.el("#browse-country").append(option("", "Any country"));
  h.el("#browse-tag").append(option("", "Any genre"));
  h.el("#browse-codec").append(
    option("", "Any format"), option("MP3", "MP3"), option("FLAC", "FLAC")
  );
  h.el("#browse-bitrate").append(
    option("", "Any bitrate"), option("128", "128k"), option("320", "320k")
  );
}

function directoryStation(name, url, votes = 0) {
  return { name, url, votes, country: "", tags: "", favicon: "", tag: "" };
}

function browseHarness(stationReply) {
  return createHarness({ invoke(command, args) {
    if (command === "browse_countries" || command === "browse_tags") return [];
    if (command === "browse_stations") return stationReply(args);
    return undefined;
  } });
}

test("Browse renders rows before logos resolve and keeps letter fallbacks on missing or failed art", async () => {
  const pending = deferred();
  const logoUrls = [];
  const { h, png } = thumbnailHarness((command, args) => {
    if (command !== "station_logo") return undefined;
    logoUrls.push(args.url);
    return args.url.endsWith("good.png") ? pending.promise : Promise.reject(new Error("missing logo"));
  });
  h.evaluate(`browseResults = [
    { name: "Good", url: "https://radio.test/good", favicon: "https://art.test/good.png" },
    { name: "Failed", url: "https://radio.test/failed", favicon: "https://art.test/fail.png" },
    { name: "Plain", url: "https://radio.test/plain", favicon: "" }
  ]; renderBrowse()`);
  const rows = h.el("#browse-list").children;
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(row => row.children[0].children[0].textContent), ["GO", "FA", "PL"]);
  assert.equal(rows[0].children[0].children[1].hidden, true);
  assert.deepEqual(logoUrls, ["https://art.test/good.png", "https://art.test/fail.png"]);

  pending.resolve(png);
  await flush();
  const good = rows[0].children[0];
  assert.equal(good.children[1].src, png);
  await good.children[1].dispatch("load");
  assert.equal(good.children[1].hidden, false);
  assert.equal(good.children[0].hidden, true);
  const failed = rows[1].children[0];
  assert.equal(failed.children[1].hidden, true);
  assert.equal(failed.children[0].hidden, false);
  assert.equal(rows[2].children[0].children[1].src, undefined);

  h.evaluate('renderBrowse()');
  assert.equal(h.el("#browse-list").children[0].children[0].children[1].src, png);
  assert.deepEqual(logoUrls, ["https://art.test/good.png", "https://art.test/fail.png"]);
});

test("a new Browse search skips queued logos whose old rows were replaced", async () => {
  const pending = deferred();
  const requested = [];
  const h = createHarness({ invoke(command, args) {
    if (command !== "station_logo") return undefined;
    requested.push(args.url);
    return args.url.endsWith("new.png") ? null : pending.promise;
  } });
  h.evaluate(`browseResults = Array.from({ length: 5 }, (_, n) => ({
    name: "Old " + n, url: "https://radio.test/old/" + n,
    favicon: "https://art.test/old" + n + ".png"
  })); renderBrowse()`);
  assert.equal(requested.length, 4);
  h.evaluate(`browseResults = [{ name: "New", url: "https://radio.test/new",
    favicon: "https://art.test/new.png" }]; renderBrowse()`);
  pending.resolve(null);
  await flush();
  assert.equal(requested.includes("https://art.test/old4.png"), false);
  assert.equal(requested.includes("https://art.test/new.png"), true);
  assert.equal(h.el("#browse-list").children[0].children[0].children[0].textContent, "NE");
});

function thumbnailHarness(invoke) {
  const png = "data:image/png;base64,aW1hZ2U=";
  const h = createHarness({ invoke });
  h.context.Image = class {
    naturalWidth = 128;
    naturalHeight = 128;
    async decode() { if (this.src.includes("Y29ycnVwdA==")) throw new Error("Corrupt image"); }
  };
  const create = h.document.createElement;
  h.document.createElement = tag => tag === "canvas" ? {
    getContext: () => ({ drawImage() {} }), toDataURL: () => png,
  } : create(tag);
  return { h, png };
}

for (const favicon of ["", "https://art.test/dead.png"]) {
  test(`Browse recovers ${favicon ? "failed" : "missing"} artwork before playback, only when its row is visible`, async () => {
    const artwork = deferred();
    let observer;
    const observed = new Set();
    const { h, png } = thumbnailHarness((command) => {
      if (command === "station_logo") throw new Error("HTTP 404");
      if (command === "station_art") return artwork.promise;
    });
    h.context.IntersectionObserver = class {
      constructor(callback) { this.callback = callback; observer = this; }
      observe(target) { observed.add(target); }
      unobserve(target) { observed.delete(target); }
    };
    h.context.favicon = favicon;
    h.evaluate(`browseResults = [{ name: "Radio", url: "https://radio.test/live", favicon }]; renderBrowse()`);
    const mark = h.el("#browse-list").children[0].children[0];
    assert.equal(h.calls.some(({ command }) => command === "station_art" || command === "station_logo"), false);
    assert.ok(observed.has(mark), "the row registers its actual mark for lazy artwork loading");
    observer.callback([{ target: mark, isIntersecting: true }]);
    await flush();
    const lookup = h.calls.find(({ command }) => command === "station_art");
    assert.ok(lookup, "visible results recover artwork without pressing Listen");
    assert.equal(lookup.args.url, "https://radio.test/live");
    assert.equal(lookup.args.resolvedUrl, null);
    assert.deepEqual([...lookup.args.excludedUrls], favicon ? [favicon] : []);
    artwork.resolve({ url: "https://art.test/good.png", picture: png });
    await flush();
    assert.equal(mark.children[1].src, png);
    await mark.children[1].dispatch("load");
    assert.equal(mark.children[1].hidden, false);
    assert.equal(mark.children[0].hidden, true);
    assert.equal(h.evaluate("player.source"), null);
    assert.equal(h.calls.some(({ command }) => ["probe_stream", "relay_url", "save_stations"].includes(command)), false);

    const lookups = h.calls.length;
    h.evaluate("renderBrowse()");
    assert.equal(h.el("#browse-list").children[0].children[0].children[1].src, png);
    assert.equal(h.calls.length, lookups, "recovered artwork stays cached across renders");
  });
}

test("Browse excludes decode-rejected fallback artwork before trying another matching submission", async () => {
  const corrupt = "data:image/png;base64,Y29ycnVwdA==";
  let attempts = 0;
  const { h, png } = thumbnailHarness((command) => {
    if (command === "station_logo") return corrupt;
    if (command === "station_art") return ++attempts === 1
      ? { url: "https://art.test/corrupt.png", picture: corrupt }
      : { url: "https://art.test/good.png", picture: png };
  });
  h.evaluate(`browseResults = [{ name: "Radio", url: "https://radio.test/live", favicon: "https://art.test/dead.png" }]; renderBrowse()`);
  await flush();
  assert.equal(h.el("#browse-list").children[0].children[0].children[1].src, png);
  const lookups = h.calls.filter(({ command }) => command === "station_art");
  assert.equal(lookups.length, 2);
  assert.deepEqual([...lookups[1].args.excludedUrls], ["https://art.test/dead.png", "https://art.test/corrupt.png"]);
});

test("Browse bounds corrupt fallback attempts and caches failed recoveries", async () => {
  let attempts = 0;
  const { h } = thumbnailHarness((command) => command === "station_art"
    ? { url: `https://art.test/corrupt${++attempts}.png`, picture: "data:image/png;base64,Y29ycnVwdA==" }
    : undefined);
  h.evaluate(`browseResults = [{ name: "Radio", url: "https://radio.test/live", favicon: "" }]; renderBrowse()`);
  await flush();
  assert.equal(attempts, 4);
  assert.equal(h.el("#browse-list").children[0].children[0].children[1].src, undefined);
  h.evaluate("renderBrowse()");
  await flush();
  assert.equal(attempts, 4);
});

test("late recovered artwork cannot repaint a row replaced by a new Browse query", async () => {
  const old = deferred();
  const { h, png } = thumbnailHarness((command, args) => {
    if (command === "station_art") return args.url.endsWith("old")
      ? old.promise : { url: "https://art.test/new.png", picture: png };
  });
  h.evaluate(`browseResults = [{ name: "Old", url: "https://radio.test/old", favicon: "" }]; renderBrowse()`);
  const oldMark = h.el("#browse-list").children[0].children[0];
  const lookup = h.calls.find(({ command }) => command === "station_art");
  assert.equal(lookup?.args.url, "https://radio.test/old");
  h.evaluate(`browseResults = [{ name: "New", url: "https://radio.test/new", favicon: "" }]; renderBrowse()`);
  assert.deepEqual(h.calls.filter(({ command }) => command === "cancel_station_thumbnail")
    .map(({ args }) => args.thumbnailId), [lookup.args.thumbnailId]);
  old.resolve({ url: "https://art.test/old.png", picture: png });
  await flush();
  assert.equal(oldMark.children[1].src, undefined);
  assert.equal(h.el("#browse-list").children[0].children[0].children[1].src, png);
});

test("a disposed incomplete artwork lookup cannot cache a miss for a later query", async () => {
  const old = deferred();
  let attempts = 0;
  const { h, png } = thumbnailHarness((command) => {
    if (command === "station_art") return ++attempts === 1
      ? old.promise : { url: "https://art.test/good.png", picture: png };
  });
  const results = `browseResults = [{ name: "Radio", url: "https://radio.test/live", favicon: "" }]; renderBrowse()`;
  h.evaluate(results);
  h.evaluate("browseResults = []; renderBrowse()");
  old.resolve({ url: "https://art.test/corrupt.png", picture: "data:image/png;base64,Y29ycnVwdA==" });
  await flush();
  h.evaluate(results);
  await flush();
  assert.equal(attempts, 2);
  assert.equal(h.el("#browse-list").children[0].children[0].children[1].src, png);
});

test("playback recovery fills a missing Browse thumbnail while preserving other streams and chosen logos", async () => {
  let attempts = 0;
  const { h, png } = thumbnailHarness((command) => {
    if (command === "station_logo") throw new Error("HTTP 404");
    if (command === "station_art") return ++attempts === 1
      ? null : { url: "https://art.test/recovered.png", picture: png };
  });
  h.evaluate(`browseResults = [{ name: "Radio", url: "https://radio.test/live", favicon: "https://art.test/dead.png" }]; renderBrowse()`);
  await flush();
  const row = h.el("#browse-list").children[0];
  const mark = row.children[0];
  assert.equal(mark.children[1].src, undefined);
  const chosen = h.document.createElement("span");
  const unrelated = h.document.createElement("span");
  const populated = h.document.createElement("span");
  h.context.chosen = chosen;
  h.context.unrelated = unrelated;
  h.context.populated = populated;
  h.evaluate(`stationLogoArt.set("https://art.test/other.png", { url: "https://art.test/other.png", picture: "existing-picture" });
    stationThumbnail(chosen, { url: "https://radio.test/live", logo: "https://art.test/custom.png" }, "C");
    stationThumbnail(unrelated, { url: "https://other.test/live" }, "U");
    stationThumbnail(populated, { url: "https://radio.test/live", favicon: "https://art.test/other.png" }, "P", { recoverArtwork: true })`);
  h.queries.set(".station-thumbnail-mark", [mark, chosen, unrelated, populated]);
  h.evaluate("previewBrowse(browseResults[0])");
  await flush();
  assert.equal(h.evaluate("player.source.logo"), "https://art.test/recovered.png");
  assert.equal(h.el("#browse-list").children[0], row, "recovery does not require another search or render");
  assert.equal(mark.children[1].src, png);
  assert.equal(chosen.children[1].src, undefined);
  assert.equal(unrelated.children[1].src, undefined);
  assert.equal(populated.children[1].src, "existing-picture");
});

for (const pending of ["favicon", "fallback"]) {
  test(`a late Browse ${pending} lookup cannot replace artwork recovered by playback`, async () => {
    const old = deferred();
    let logoAttempts = 0;
    let artAttempts = 0;
    const { h, png } = thumbnailHarness((command) => {
      if (command === "station_logo") {
        if (pending === "favicon" && ++logoAttempts === 1) return old.promise;
        throw new Error("HTTP 404");
      }
      if (command === "station_art") return pending === "fallback" && ++artAttempts === 1
        ? old.promise : { url: "https://art.test/current.png", picture: png };
    });
    const create = h.document.createElement;
    h.document.createElement = tag => {
      if (tag !== "canvas") return create(tag);
      let picture;
      return { getContext: () => ({ drawImage(image) { picture = image.src; } }), toDataURL: () => picture };
    };
    h.evaluate(`browseResults = [{ name: "Radio", url: "https://radio.test/live", favicon: "https://art.test/dead.png" }]; renderBrowse()`);
    await flush();
    const mark = h.el("#browse-list").children[0].children[0];
    h.queries.set(".station-thumbnail-mark", [mark]);
    h.evaluate("previewBrowse(browseResults[0])");
    await flush();
    assert.equal(mark.children[1].src, png);
    const oldPicture = "data:image/png;base64,b2xk";
    old.resolve(pending === "favicon" ? oldPicture : { url: "https://art.test/old.png", picture: oldPicture });
    await flush();
    assert.equal(mark.children[1].src, png);
  });
}

test("a new Browse query disposes fallback artwork work and keeps at most four requests active", async () => {
  const primary = deferred();
  const inflight = new Map();
  let active = 0;
  let peak = 0;
  const { h, png } = thumbnailHarness(async (command, { thumbnailId }) => {
    if (command === "cancel_station_thumbnail") {
      inflight.get(thumbnailId)?.();
      return;
    }
    if (command !== "station_logo" && command !== "station_art") return undefined;
    peak = Math.max(peak, ++active);
    try {
      if (command === "station_logo") {
        const retired = deferred();
        inflight.set(thumbnailId, () => {
          if (inflight.delete(thumbnailId)) active--;
          retired.resolve();
        });
        await Promise.race([primary.promise, retired.promise]);
        return null;
      }
      return { url: "https://art.test/new.png", picture: png };
    } finally {
      if (command === "station_art" || inflight.delete(thumbnailId)) active--;
    }
  });
  h.evaluate(`browseResults = Array.from({ length: 36 }, (_, n) => ({ name: "Old " + n,
    url: "https://radio.test/old/" + n, favicon: "https://art.test/old" + n + ".png" })); renderBrowse()`);
  assert.equal(active, 4);
  assert.equal(h.evaluate("thumbnailQueue.length"), 32);
  h.evaluate(`browseResults = [{ name: "New", url: "https://radio.test/new", favicon: "" }]; renderBrowse()`);
  assert.equal(h.calls.filter(({ command }) => command === "cancel_station_thumbnail").length, 4);
  await flush();
  assert.ok(peak <= 4);
  assert.deepEqual(h.calls.filter(({ command }) => command === "station_art").map(({ args }) => args.url), ["https://radio.test/new"]);
  assert.equal(h.el("#browse-list").children[0].children[0].children[1].src, png);
  primary.resolve();
});

test("a Browse logo retries after HTTP 503 while its row stays visible", async () => {
  let calls = 0;
  const { h, png } = thumbnailHarness(command => {
    if (command === "station_logo") {
      if (++calls === 1) throw { message: "the logo host answered 503", retryable: true };
      return png;
    }
    if (command === "station_art") return null;
  });
  h.evaluate(`browseResults = [{ name: "Radio", url: "https://radio.test/live", favicon: "https://art.test/retry.png" }]; renderBrowse()`);
  await flush();
  const mark = h.el("#browse-list").children[0].children[0];
  const [timer] = [...h.timers].find(([, timer]) => timer.ms === 15000);
  assert.equal(mark.children[1].src, undefined);
  await h.fireTimer(timer);
  await flush();
  assert.equal(calls, 2);
  assert.equal(mark.children[1].src, png);
});

test("an offscreen Browse thumbnail only retries on returning to view", async () => {
  let calls = 0;
  let observer;
  const { h, png } = thumbnailHarness(command => {
    if (command === "station_art" && ++calls > 1) {
      return { url: "https://art.test/retry.png", picture: png };
    }
    if (command === "station_art") throw new Error("Temporary failure");
  });
  h.context.IntersectionObserver = class {
    constructor(callback) { observer = callback; }
    observe() {}
    unobserve() {}
  };
  h.evaluate(`browseResults = [{ name: "Radio", url: "https://radio.test/live" }]; renderBrowse()`);
  const mark = h.el("#browse-list").children[0].children[0];
  observer([{ target: mark, isIntersecting: true }]);
  await flush();
  const [first] = [...h.timers].find(([, timer]) => timer.ms === 15000);
  observer([{ target: mark, isIntersecting: false }]);
  assert.equal(h.timers.has(first), false);
  observer([{ target: mark, isIntersecting: true }]);
  const [second] = [...h.timers].find(([, timer]) => timer.ms === 15000);
  await h.fireTimer(second);
  await flush();
  assert.equal(calls, 2);
  assert.equal(mark.children[1].src, png);
});

test("Browse merges alias favicons across pages and retains the decoded choice on Listen and Save", async () => {
  const failed = "https://art.test/dead.png";
  const good = "https://art.test/retained.png";
  const { h, png } = thumbnailHarness((command, args) => {
    if (command === "station_logo") {
      if (args.url === good) return png;
      throw { message: "HTTP 404", retryable: false };
    }
  });
  h.context.aliases = [
    { name: "Popular", url: "https://radio.test/wrapper", resolvedUrl: "https://cdn.test/mount", favicon: failed, votes: 4 },
    { name: "Alias", url: "https://radio.test/alias", resolvedUrl: "https://cdn.test/mount", favicon: good, votes: 1 },
  ];
  h.evaluate("mergeBrowseResults(aliases.slice(0, 1)); mergeBrowseResults(aliases.slice(1)); renderBrowse()");
  await flush();
  assert.equal(h.evaluate("browseResults.length"), 1);
  assert.equal(h.el("#browse-list").children[0].children[0].children[1].src, png);
  assert.equal(h.calls.some(call => call.command === "station_art"), false);
  h.evaluate("previewBrowse(browseResults[0])");
  await flush();
  assert.equal(h.evaluate("player.source.logo"), good);
  assert.equal(h.evaluate("player.artwork"), png);
  await h.evaluate("addBrowseStation(browseResults[0])");
  const save = h.calls.find(call => call.command === "save_stations");
  assert.equal(save.args.stations[0].logo, good);
  assert.deepEqual([...save.args.stations[0].artworkUrls], [failed, good]);
});

for (const [favicon, playbackFills, failedFavicon] of [[true, false], [false, false], [true, true], [false, true], [true, false, true]]) {
  test(`rapidly viewing more than 36 Browse rows loads their ${failedFavicon ? "artwork after failed favicons" : favicon ? "favicons" : "fallback artwork"}${playbackFills ? " and skips a wait filled by playback" : " without another scroll"}`, async () => {
    const pending = deferred();
    let active = 0;
    let peak = 0;
    let observer;
    const { h, png } = thumbnailHarness(async (command) => {
      if (command !== "station_logo" && command !== "station_art") return undefined;
      peak = Math.max(peak, ++active);
      try {
        await pending.promise;
        return command === "station_logo" ? failedFavicon ? null : png : { url: "https://art.test/matching.png", picture: png };
      } finally { active--; }
    });
    h.context.IntersectionObserver = class {
      observed = new Set();
      constructor(callback) { this.callback = callback; observer = this; }
      observe(mark) { this.observed.add(mark); }
      unobserve(mark) { this.observed.delete(mark); }
    };
    h.context.withFavicon = favicon;
    h.evaluate(`browseResults = Array.from({ length: 41 }, (_, n) => ({ name: "Radio " + n,
      url: "https://radio.test/" + n, favicon: withFavicon ? "https://art.test/" + n + ".png" : "" })); renderBrowse()`);
    const marks = h.el("#browse-list").children.map(row => row.children[0]);
    h.queries.set(".station-thumbnail-mark", marks);
    for (const mark of marks.slice(0, 40)) observer.callback([{ target: mark, isIntersecting: true }]);
    await flush();
    assert.equal(active, 4);
    assert.equal(h.evaluate("thumbnailQueue.length"), 32);
    const command = favicon ? "station_logo" : "station_art";
    assert.equal(h.calls.filter(call => call.command === command).length, 4);
    assert.equal(observer.observed.has(marks[40]), true, "a row never viewed remains lazy");
    if (playbackFills) {
      h.context.picture = png;
      h.evaluate('refreshPlayingStationThumbnails({ kind: "station", url: "https://radio.test/39", logo: "https://art.test/recovered.png" }, picture)');
      assert.equal(marks[39].children[1].src, png);
    }
    pending.resolve();
    await flush();
    assert.equal(h.calls.filter(call => call.command === command).length, playbackFills ? 39 : 40);
    if (failedFavicon) assert.equal(h.calls.filter(call => call.command === "station_art").length, 40);
    assert.equal(h.evaluate("thumbnailQueue.length"), 0);
    assert.equal(active, 0);
    assert.ok(peak <= 4);
    assert.equal(marks.slice(0, 40).every(mark => mark.children[1].src === png), true);
    assert.equal(marks[40].children[1].src, undefined);
    assert.equal(h.calls.some(call => ["probe_stream", "relay_url"].includes(call.command)), false);
  });
}

test("replacing a Browse query cancels capacity-blocked artwork admissions", async () => {
  const pending = deferred();
  let observer;
  const { h, png } = thumbnailHarness(async (command) => {
    if (command === "station_logo") { await pending.promise; return png; }
    if (command === "station_art") return { url: "https://art.test/new.png", picture: png };
  });
  h.context.IntersectionObserver = class {
    constructor(callback) { this.callback = callback; observer = this; }
    observe() {}
    unobserve() {}
  };
  h.evaluate(`browseResults = Array.from({ length: 40 }, (_, n) => ({ name: "Old " + n,
    url: "https://radio.test/old/" + n, favicon: "https://art.test/" + n + ".png" })); renderBrowse()`);
  const oldMarks = h.el("#browse-list").children.map(row => row.children[0]);
  h.queries.set(".station-thumbnail-mark", oldMarks);
  oldMarks.forEach(mark => observer.callback([{ target: mark, isIntersecting: true }]));
  h.evaluate(`browseResults = [{ name: "New", url: "https://radio.test/new", favicon: "" }]; renderBrowse()`);
  const mark = h.el("#browse-list").children[0].children[0];
  h.queries.set(".station-thumbnail-mark", [mark]);
  observer.callback([{ target: mark, isIntersecting: true }]);
  pending.resolve();
  await flush();
  assert.equal(h.calls.filter(call => call.command === "station_logo").length, 4);
  assert.deepEqual(h.calls.filter(call => call.command === "station_art").map(call => call.args.url), ["https://radio.test/new"]);
  assert.equal(oldMarks.every(mark => mark.children[1].src === undefined), true);
  assert.equal(mark.children[1].src, png);
  assert.equal(h.evaluate("thumbnailQueue.length"), 0);
  assert.equal(h.evaluate("thumbnailActive"), 0);
});

test("More pages the submitted text query rather than an unsubmitted edit", async () => {
  const requests = [];
  const h = browseHarness(({ query }) => {
    requests.push({ name: query.name, offset: query.offset });
    return requests.length === 1
      ? { offered: 40, hasMore: true, stations: [directoryStation("A one", "https://a.test/1")] }
      : { offered: 1, hasMore: false, stations: [directoryStation("A two", "https://a.test/2")] };
  });
  seedSelects(h);
  h.el("#browse-query").value = "A";
  await h.evaluate("browseSearch(false)");
  h.el("#browse-query").value = "B";
  await h.el("#browse-list").children.at(-1).children[0].dispatch("click");

  assert.deepEqual(requests, [{ name: "A", offset: 0 }, { name: "A", offset: 40 }]);
  assert.equal(h.evaluate("JSON.stringify(browseResults.map(station => station.name))"), '["A one","A two"]');
});

test("a cleaned-empty page retains More when the backend says another page exists", async () => {
  let request = 0;
  const h = browseHarness(() => ++request === 1
    ? { offered: 40, hasMore: true, stations: [] }
    : { offered: 1, hasMore: false, stations: [directoryStation("Later", "https://later.test/live")] });
  seedSelects(h);
  await h.evaluate("browseSearch(false)");

  assert.equal(h.evaluate("browseMore"), true);
  assert.equal(h.el("#browse-note").textContent, "Nothing usable was on this page — try More stations.");
  const more = h.el("#browse-list").children.at(-1).children[0];
  assert.equal(more.textContent, "More stations");
  await more.dispatch("click");
  assert.equal(h.evaluate("browseResults[0].name"), "Later");
});

test("the native page flags allow the last offset and stop further paging", async () => {
  const offsets = [];
  const h = browseHarness(({ query }) => {
    offsets.push(query.offset);
    return query.offset === 960
      ? { offered: 40, hasMore: true, limited: false, stations: [] }
      : { offered: 40, hasMore: false, limited: true, stations: [directoryStation("Cap", "https://cap.test/live")] };
  });
  seedSelects(h);
  h.evaluate('browseName = "cap"; browseOffset = 960; browseMore = true');
  await h.evaluate("browseSearch(true)");
  assert.equal(h.evaluate("browseMore"), true);
  await h.el("#browse-list").querySelector(".browse-more").dispatch("click");
  assert.equal(h.evaluate("browseMore"), false);
  assert.equal(h.el("#browse-list").querySelector(".browse-more"), null);
  await h.evaluate("browseSearch(true)");
  assert.deepEqual(offsets, [960, 1000]);
});

test("Browse explains a reached directory cap after keeping rows loaded so far", async () => {
  const h = browseHarness(({ query }) => query.offset === 0
    ? { offered: 40, hasMore: true, stations: [directoryStation("First", "https://first.test/live")] }
    : { offered: 40, hasMore: false, limited: true, stations: [directoryStation("Last", "https://last.test/live")] });
  seedSelects(h);
  await h.evaluate("browseSearch(false)");
  await h.el("#browse-list").querySelector(".browse-more").dispatch("click");

  assert.equal(h.el("#browse-count").textContent, "2 stations loaded");
  assert.match(h.el("#browse-note").textContent, /directory limit reached/i);
  assert.equal(h.el("#browse-list").querySelector(".browse-more"), null);
});

test("later pages replace duplicate streams only when their submission has more votes", async () => {
  let request = 0;
  const h = browseHarness(() => ++request === 1
    ? { offered: 40, hasMore: true, stations: [directoryStation("Low vote", "https://same.test/live", 1)] }
    : { offered: 40, hasMore: false, stations: [directoryStation("Popular", "http://same.test/live/", 11)] });
  seedSelects(h);
  await h.evaluate("browseSearch(false)");
  await h.el("#browse-list").children.at(-1).children[0].dispatch("click");

  assert.equal(h.evaluate("browseResults.length"), 1);
  assert.equal(h.evaluate("browseResults[0].name"), "Popular");
  assert.equal(h.evaluate("browseResults[0].votes"), 11);
});

test("a failed More request keeps its retry and offset", async () => {
  let request = 0;
  const h = browseHarness(() => {
    request += 1;
    if (request === 1) return {
      offered: 40, hasMore: true, stations: [directoryStation("First", "https://first.test/live")],
    };
    if (request === 2) throw new Error("temporary outage");
    return { offered: 1, hasMore: false, stations: [directoryStation("Second", "https://second.test/live")] };
  });
  seedSelects(h);
  await h.evaluate("browseSearch(false)");
  await h.el("#browse-list").children.at(-1).children[0].dispatch("click");

  assert.equal(h.evaluate("browseOffset"), 40);
  assert.equal(h.evaluate("browseMore"), true);
  const retry = h.el("#browse-list").children.at(-1).children[0];
  assert.equal(retry.textContent, "More stations");
  await retry.dispatch("click");
  assert.equal(h.evaluate("browseResults.length"), 2);
});

test("retrying a failed More from an empty page keeps its offset and submitted name", async () => {
  const requests = [];
  const h = browseHarness(({ query }) => {
    requests.push({ name: query.name, offset: query.offset });
    if (requests.length === 1) return { offered: 40, hasMore: true, stations: [] };
    if (requests.length === 2) throw new Error("temporary page outage");
    return {
      offered: 1, hasMore: false,
      stations: [directoryStation("Later", "https://later.test/live")],
    };
  });
  seedSelects(h);
  h.el("#browse-query").value = "ambient radio";
  await h.evaluate("browseSearch(false)");
  assert.equal(h.evaluate("browseOffset"), 40);
  assert.equal(h.evaluate("browseMore"), true);
  assert.equal(h.el("#browse-list").children[0].textContent, "Nothing usable was on this page.");

  await h.el("#browse-list").children.at(-1).children[0].dispatch("click");
  assert.equal(h.evaluate("browseOffset"), 40);
  assert.equal(h.evaluate("browseMore"), true);
  const retry = h.el("#browse-list").querySelector(".browse-retry");
  assert.ok(retry);
  h.el("#browse-query").value = "unsubmitted draft";
  await retry.dispatch("click");

  assert.deepEqual(requests, [
    { name: "ambient radio", offset: 0 },
    { name: "ambient radio", offset: 40 },
    { name: "ambient radio", offset: 40 },
  ]);
  assert.equal(h.evaluate("browseOffset"), 41);
  assert.equal(h.evaluate("browseResults[0].name"), "Later");
  assert.equal(h.el("#browse-query").value, "unsubmitted draft");
});

test("More appends new rows without moving the old countryless tail", async () => {
  const requests = [];
  const station = (name, url, country, votes = 0) => ({ ...directoryStation(name, url, votes), country });
  const h = browseHarness(({ query }) => {
    requests.push(query.offset);
    if (query.offset === 0) return {
      offered: 40, hasMore: true, stations: [
        station("Avant", "https://avant.test/live", ""),
        station("Bitlis", "https://bitlis.test/live", "Türkiye", 1),
      ],
    };
    if (query.offset === 40) return {
      offered: 40, hasMore: true, stations: [
        station("Drone", "https://drone.test/live", ""),
        station("France", "https://france.test/live", "France"),
        station("Bitlis updated", "http://bitlis.test/live/", "Türkiye", 10),
        station("Avant", "http://avant.test/live/", ""),
      ],
    };
    return {
      offered: 1, hasMore: false, stations: [
        station("Australia", "https://australia.test/live", "Australia"),
      ],
    };
  });
  seedSelects(h);
  await h.evaluate("browseSearch(false)");
  assert.equal(h.evaluate("JSON.stringify(browseResults.map(s => s.name))"), '["Bitlis","Avant"]');
  await h.el("#browse-list").children.at(-1).children[0].dispatch("click");
  assert.equal(h.evaluate("JSON.stringify(browseResults.map(s => s.name))"), '["Bitlis updated","Avant","France","Drone"]');
  await h.el("#browse-list").children.at(-1).children[0].dispatch("click");
  assert.equal(h.evaluate("JSON.stringify(browseResults.map(s => s.name))"), '["Bitlis updated","Avant","France","Drone","Australia"]');
  assert.deepEqual(requests, [0, 40, 80]);
});

test("Clear all supersedes pending search and facet replies with one unfiltered request", async () => {
  const stalePage = deferred();
  const staleFacets = deferred();
  const stationQueries = [];
  const h = createHarness({ invoke(command, args) {
    if (command === "browse_countries") return [];
    if (command === "browse_tags") return [];
    if (command === "browse_facets") {
      return args.query.countryCode ? staleFacets.promise : {
        countries: [], tags: [], codecs: [], bitrates: [], sampled: false,
      };
    }
    if (command === "browse_stations") {
      stationQueries.push(JSON.parse(JSON.stringify(args.query)));
      return stationQueries.length === 1
        ? stalePage.promise
        : { offered: 0, hasMore: false, stations: [] };
    }
    return undefined;
  } });
  seedSelects(h);
  h.evaluate(`browseCountries = []; browseTags = [];
    browseCountry = "FR"; browseCountryLabel = "France";
    browseTag = "jazz"; browseTagLabel = "Jazz"; browseCodec = "MP3"; browseBitrate = "128"`);
  h.el("#browse-query").value = "stale query";
  h.evaluate("wire()");
  const oldSearch = h.evaluate("browseSearch(false)");
  await flush();

  await h.el("#browse-reset").dispatch("click");
  assert.equal(stationQueries.length, 2);
  assert.deepEqual(stationQueries[1], {
    name: "", tag: "", countryCode: "", codec: "", bitrate: "", limit: 40, offset: 0,
  });
  assert.equal(h.el("#browse-query").value, "");

  stalePage.resolve({ offered: 40, hasMore: true, stations: [directoryStation("Stale", "https://stale.test/live")] });
  staleFacets.resolve({
    countries: [{ code: "FR", name: "France", stations: 20 }],
    tags: [{ value: "jazz", name: "Jazz", stations: 20 }],
    codecs: [{ key: "MP3", stations: 20 }], bitrates: [{ key: "128", stations: 20 }], sampled: false,
  });
  await oldSearch;
  await flush();
  assert.equal(h.evaluate("browseResults.length"), 0);
  assert.equal(h.evaluate("browseMore"), false);
  assert.equal(h.el("#browse-active-filters").children.length, 0);
  assert.deepEqual(h.el("#browse-country").options.map((entry) => entry.value), [""]);
  assert.equal(h.el("#browse-codec").options.find((entry) => entry.value === "MP3").textContent, "MP3");
  assert.equal(stationQueries.length, 2);
});

test("removing one filter preserves the submitted query, its draft, and other filters", async () => {
  const stationQueries = [];
  const h = createHarness({ invoke(command, args) {
    if (command === "browse_countries" || command === "browse_tags") return [];
    if (command === "browse_facets") return {
      countries: [], tags: [], codecs: [], bitrates: [], sampled: false,
    };
    if (command === "browse_stations") {
      stationQueries.push(JSON.parse(JSON.stringify(args.query)));
      return { offered: 0, hasMore: false, stations: [] };
    }
    return undefined;
  } });
  seedSelects(h);
  h.el("#browse-country").append(option("FR", "France"));
  h.el("#browse-tag").append(option("jazz", "Jazz"));
  h.el("#browse-country").options[1].dataset.label = "France";
  h.el("#browse-tag").options[1].dataset.label = "Jazz";
  h.el("#browse-country").value = "FR";
  h.el("#browse-tag").value = "jazz";
  h.el("#browse-codec").value = "MP3";
  h.el("#browse-bitrate").value = "128";
  h.el("#browse-query").value = "draft text";
  h.evaluate(`browseCountries = []; browseTags = []; browseName = "submitted";
    browseCountry = "FR"; browseCountryLabel = "France";
    browseTag = "jazz"; browseTagLabel = "Jazz"; browseCodec = "MP3"; browseBitrate = "128";
    renderBrowseFilters()`);
  h.evaluate("wire()");

  const codecChip = h.el("#browse-active-filters").children.find((chip) => chip.dataset.filter === "codec");
  assert.ok(codecChip);
  await codecChip.dispatch("click");

  assert.equal(stationQueries.length, 1);
  assert.equal(stationQueries[0].name, "submitted");
  assert.equal(stationQueries[0].countryCode, "FR");
  assert.equal(stationQueries[0].tag, "jazz");
  assert.equal(stationQueries[0].codec, "");
  assert.equal(stationQueries[0].bitrate, "128");
  assert.equal(h.el("#browse-query").value, "draft text");
  assert.equal(h.evaluate("browseName"), "submitted");
});

test("a failed first search offers a retry for the submitted query", async () => {
  const stationQueries = [];
  const h = createHarness({ invoke(command, args) {
    if (command === "browse_countries" || command === "browse_tags") return [];
    if (command === "browse_facets") return {
      countries: [], tags: [], codecs: [], bitrates: [], sampled: false,
    };
    if (command === "browse_stations") {
      stationQueries.push(JSON.parse(JSON.stringify(args.query)));
      if (stationQueries.length === 1) throw new Error("directory unavailable");
      return { offered: 1, hasMore: false, stations: [directoryStation("Jazz FM", "https://jazz.test/live")] };
    }
    return undefined;
  } });
  seedSelects(h);
  h.evaluate("browseCountries = []; browseTags = []");
  h.el("#browse-query").value = "jazz";
  h.evaluate("wire()");
  await h.evaluate("browseSearch(false)");

  const retry = h.el("#browse-list").querySelector(".browse-retry");
  assert.ok(retry);
  assert.match(h.evaluate("browseError"), /directory unavailable/);
  h.el("#browse-query").value = "unsubmitted draft";
  await retry.dispatch("click");

  assert.deepEqual(stationQueries.map((query) => query.name), ["jazz", "jazz"]);
  assert.equal(h.evaluate("browseError"), "");
  assert.equal(h.evaluate("browseResults[0].name"), "Jazz FM");
  assert.equal(h.el("#browse-query").value, "unsubmitted draft");
});

test("Browse count reports loaded rows rather than stations offered by the directory", async () => {
  const nextPage = deferred();
  let requests = 0;
  const h = createHarness({ invoke(command) {
    if (command === "browse_countries" || command === "browse_tags") return [];
    if (command === "browse_facets") return {
      countries: [], tags: [], codecs: [], bitrates: [], sampled: false,
    };
    if (command === "browse_stations") {
      requests += 1;
      if (requests === 1) return {
        offered: 40, hasMore: true, stations: [directoryStation("First", "https://first.test/live")],
      };
      return nextPage.promise;
    }
    return undefined;
  } });
  seedSelects(h);
  h.evaluate("browseCountries = []; browseTags = []");
  await h.evaluate("browseSearch(false)");
  assert.equal(h.el("#browse-count").textContent, "1 station loaded");

  const more = h.el("#browse-list").children.at(-1).children[0];
  const pending = more.dispatch("click");
  await flush();
  assert.equal(requests, 2);
  const loadingMore = h.el("#browse-list").children.at(-1).children[0];
  assert.equal(loadingMore.disabled, true);
  assert.match(loadingMore.textContent, /Loading/);
  await loadingMore.dispatch("click");
  assert.equal(requests, 2);

  nextPage.resolve({ offered: 40, hasMore: false, stations: [directoryStation("Second", "https://second.test/live")] });
  await pending;
  assert.equal(h.el("#browse-count").textContent, "2 stations loaded");
});

test("More restores focus to a new Listen button unless the user moved away", async () => {
  const secondPage = deferred();
  const thirdPage = deferred();
  const offsets = [];
  const h = browseHarness(({ query }) => {
    offsets.push(query.offset);
    if (offsets.length === 1) return {
      offered: 40, hasMore: true, stations: [directoryStation("First", "https://first.test/live")],
    };
    return offsets.length === 2 ? secondPage.promise : thirdPage.promise;
  });
  seedSelects(h);
  await h.evaluate("browseSearch(false)");

  const more = h.el("#browse-list").querySelector(".browse-more");
  more.focus();
  const loadingSecond = more.dispatch("click");
  await flush();
  assert.deepEqual(offsets, [0, 40]);
  secondPage.resolve({
    offered: 40, hasMore: true, stations: [directoryStation("Second", "https://second.test/live")],
  });
  await loadingSecond;

  const rows = h.el("#browse-list").children.filter((entry) => entry.classList.contains("browse-row"));
  assert.equal(rows.length, 2);
  assert.equal(rows[1].querySelector(".name").querySelector("b").textContent, "Second");
  assert.equal(h.document.activeElement, rows[1].querySelector(".browse-listen"));

  const moreAgain = h.el("#browse-list").querySelector(".browse-more");
  moreAgain.focus();
  const loadingThird = moreAgain.dispatch("click");
  await flush();
  h.el("#browse-query").focus();
  thirdPage.resolve({
    offered: 1, hasMore: false, stations: [directoryStation("Third", "https://third.test/live")],
  });
  await loadingThird;

  assert.deepEqual(offsets, [0, 40, 80]);
  assert.equal(h.document.activeElement, h.el("#browse-query"));
});

test("More keeps keyboard focus on a stream whose higher-voted representative changes", async () => {
  const secondPage = deferred();
  const first = { ...directoryStation("First", "https://first.test/listen", 1), resolvedUrl: "https://cdn.test?station=A" };
  const winner = { ...directoryStation("Winner", "https://winner.test/listen", 9), resolvedUrl: "https://cdn.test/?station=A" };
  const h = browseHarness(({ query }) => query.offset === 0
    ? { offered: 40, hasMore: true, stations: [first] }
    : secondPage.promise);
  seedSelects(h);
  await h.evaluate("browseSearch(false)");
  const list = h.el("#browse-list");

  const more = list.querySelector(".browse-more");
  more.focus();
  const loading = more.dispatch("click");
  list.querySelector(".browse-listen").focus();
  secondPage.resolve({ offered: 1, hasMore: false, stations: [winner] });
  await loading;

  assert.equal(list.querySelectorAll(".browse-row").length, 1);
  assert.equal(list.querySelector(".browse-row").dataset.url, winner.url);
  assert.equal(h.document.activeElement, list.querySelector(".browse-listen"));
});

test("submitted name and selected filters produce matching counts and empty state", async () => {
  const facetQueries = [];
  const stationQueries = [];
  const h = createHarness({ invoke(command, args) {
    if (command === "browse_facets") {
      const query = JSON.parse(JSON.stringify(args.query));
      facetQueries.push(query);
      const codecIsOmitted = query.countryCode === "DE" && !query.codec;
      return {
        countries: query.codec ? [] : [{ code: "DE", name: "Germany", stations: 111 }],
        tags: query.codec ? [] : [{ value: "techno", name: "Techno", stations: 111 }],
        codecs: codecIsOmitted
          ? [{ key: "MP3", stations: 103 }, { key: "OGG", stations: 0 }]
          : [],
        bitrates: [],
        sampled: false,
      };
    }
    if (command === "browse_stations") {
      stationQueries.push(JSON.parse(JSON.stringify(args.query)));
      return { offered: 0, hasMore: false, stations: [] };
    }
    return undefined;
  } });
  seedSelects(h);
  h.el("#browse-codec").append(option("OGG", "OGG"));
  h.el("#browse-country").value = "DE";
  h.el("#browse-codec").value = "OGG";
  h.el("#browse-query").value = "techno";
  h.evaluate(`browseCountries = [{code:"DE",name:"Germany",stations:50}];
    browseTags = [{value:"techno",name:"Techno",stations:80}];
    browseCountry = "DE"; browseCountryLabel = "Germany"; browseCodec = "OGG"`);

  await h.evaluate("browseSearch(false)");
  await h.evaluate("loadBrowseFilters()");

  assert.equal(facetQueries.every((query) => query.name === "techno"), true);
  assert.equal(facetQueries.some((query) => query.countryCode === "DE" && !query.codec), true);
  assert.equal(facetQueries.some((query) => query.codec === "OGG" && !query.countryCode), true);
  assert.equal(facetQueries.some((query) => query.countryCode === "DE" && query.codec === "OGG"), true);
  assert.equal(h.el("#browse-country").selectedOptions[0].textContent, "Germany (0)");
  assert.equal(h.el("#browse-country").selectedOptions[0].disabled, false);
  assert.equal(h.el("#browse-codec").selectedOptions[0].textContent, "OGG (0)");
  assert.equal(h.el("#browse-codec").selectedOptions[0].disabled, false);
  assert.equal(h.el("#browse-list").children[0].textContent, "No stations match this search.");
  assert.equal(h.el("#browse-note").textContent, "Nothing in the directory matches that.");
  assert.equal(stationQueries[0].name, "techno");
  assert.equal(stationQueries[0].countryCode, "DE");
  assert.equal(stationQueries[0].codec, "OGG");
});

test("submitted name reaches every facet with AAC and 192k selected", async () => {
  const facetQueries = [];
  const h = createHarness({ invoke(command, args) {
    if (command === "browse_facets") {
      const query = JSON.parse(JSON.stringify(args.query));
      facetQueries.push(query);
      return {
        countries: [],
        tags: [],
        codecs: query.codec ? [] : [{ key: "AAC", stations: 0 }],
        bitrates: query.bitrate ? [] : [{ key: "192", stations: 0 }],
        sampled: false,
      };
    }
    if (command === "browse_stations") return { offered: 0, hasMore: false, stations: [] };
    return undefined;
  } });
  seedSelects(h);
  h.el("#browse-codec").append(option("AAC", "AAC"));
  h.el("#browse-bitrate").append(option("192", "192k"));
  h.el("#browse-country").value = "DE";
  h.el("#browse-codec").value = "AAC";
  h.el("#browse-bitrate").value = "192";
  h.el("#browse-query").value = "techno";
  h.evaluate(`browseCountries = [{code:"DE",name:"Germany",stations:50}]; browseTags = [];
    browseCountry = "DE"; browseCountryLabel = "Germany";
    browseCodec = "AAC"; browseBitrate = "192"`);

  await h.evaluate("browseSearch(false)");
  await h.evaluate("loadBrowseFilters()");

  assert.equal(facetQueries.every((query) => query.name === "techno"), true);
  assert.equal(facetQueries.some((query) => !query.countryCode && query.codec === "AAC" && query.bitrate === "192"), true);
  assert.equal(facetQueries.some((query) => query.countryCode === "DE" && !query.codec && query.bitrate === "192"), true);
  assert.equal(facetQueries.some((query) => query.countryCode === "DE" && query.codec === "AAC" && !query.bitrate), true);
  assert.equal(h.el("#browse-country").selectedOptions[0].textContent, "Germany (0)");
  assert.equal(h.el("#browse-codec").selectedOptions[0].textContent, "AAC (0)");
  assert.equal(h.el("#browse-bitrate").selectedOptions[0].textContent, "192k (0)");
  assert.equal(h.el("#browse-country").selectedOptions[0].disabled, false);
  assert.equal(h.el("#browse-codec").selectedOptions[0].disabled, false);
  assert.equal(h.el("#browse-bitrate").selectedOptions[0].disabled, false);
  assert.equal(h.el("#browse-list").children[0].textContent, "No stations match this search.");
});

test("a filter change commits the edited name before it refreshes counts", async () => {
  const facetQueries = [];
  const h = createHarness({ invoke(command, args) {
    if (command === "browse_facets") {
      facetQueries.push(JSON.parse(JSON.stringify(args.query)));
      return { countries: [], tags: [], codecs: [], bitrates: [], sampled: false };
    }
    if (command === "browse_stations") return { offered: 0, hasMore: false, stations: [] };
    return undefined;
  } });
  seedSelects(h);
  h.el("#browse-country").append(option("DE", "Germany"));
  h.el("#browse-country").value = "DE";
  h.el("#browse-query").value = "techno";
  h.evaluate(`browseName = "old";
    browseCountries = [{code:"DE",name:"Germany",stations:50}]; browseTags = [];
    wire()`);

  await h.el("#browse-country").dispatch("change");
  await h.fireTimer(h.evaluate("browseFilterTimer"));
  await h.evaluate("loadBrowseFilters()");

  assert.equal(facetQueries.length > 0, true);
  assert.equal(facetQueries.every((query) => query.name === "techno"), true);
});

test("a name-only search narrows every filter from one shared facet tally", async () => {
  const facetQueries = [];
  const h = createHarness({ invoke(command, args) {
    if (command === "browse_facets") {
      facetQueries.push(JSON.parse(JSON.stringify(args.query)));
      return {
        countries: [{ code: "DE", name: "Germany", stations: 111 }],
        tags: [{ value: "techno", name: "Techno", stations: 111 }],
        codecs: [{ key: "MP3", stations: 103 }, { key: "FLAC", stations: 0 }],
        bitrates: [{ key: "128", stations: 17 }, { key: "320", stations: 2 }],
        sampled: false,
      };
    }
    if (command === "browse_stations") return { offered: 0, hasMore: false, stations: [] };
    return undefined;
  } });
  seedSelects(h);
  h.el("#browse-query").value = "techno";

  await h.evaluate("browseSearch(false)");
  await h.evaluate("loadBrowseFilters()");

  assert.deepEqual(facetQueries, [{ name: "techno" }]);
  assert.equal(h.el("#browse-country").options[1].textContent, "Germany (111)");
  assert.equal(h.el("#browse-tag").options[1].textContent, "Techno (111)");
  assert.equal(h.el("#browse-codec").options[1].textContent, "MP3 (103)");
  assert.equal(h.el("#browse-codec").options[2].textContent, "FLAC (0)");
  assert.equal(h.el("#browse-bitrate").options[1].textContent, "128k (17)");
  assert.equal(h.el("#browse-bitrate").options[2].textContent, "320k (2)");
});

test("explicit searches refresh completed facets and share an in-flight tally", async () => {
  const first = deferred();
  const refreshed = deferred();
  let facetCalls = 0;
  const h = createHarness({ invoke(command) {
    if (command === "browse_facets") return ++facetCalls === 1 ? first.promise : refreshed.promise;
    if (command === "browse_stations") return { offered: 0, hasMore: false, stations: [] };
  } });
  const tally = (stations) => ({ countries: [], tags: [], codecs: [{ key: "FLAC", stations }], bitrates: [] });
  seedSelects(h);
  h.evaluate("browseCountries = []; browseTags = []; wire()");
  const input = h.el("#browse-query");
  const search = h.el("#btn-browse");
  input.value = "radio";

  await search.dispatch("click");
  await input.dispatch("keydown", { key: "Enter" });
  assert.equal(facetCalls, 1);
  first.resolve(tally(0));
  await flush();
  const flac = h.el("#browse-codec").options[2];
  assert.equal(flac.textContent, "FLAC (0)");
  assert.equal(flac.disabled, true);

  await input.dispatch("keydown", { key: "Enter" });
  await search.dispatch("click");
  assert.equal(facetCalls, 2);
  assert.equal(flac.textContent, "FLAC");
  refreshed.resolve(tally(1));
  await flush();
  assert.equal(flac.textContent, "FLAC (1)");
  assert.equal(flac.disabled, false);
});

test("unsubmitted name edits leave counts and More alone, while clearing restores globals", async () => {
  const facetQueries = [];
  const stationQueries = [];
  const h = createHarness({ invoke(command, args) {
    if (command === "browse_facets") {
      facetQueries.push(JSON.parse(JSON.stringify(args.query)));
      return {
        countries: [{ code: "DE", name: "Germany", stations: 111 }],
        tags: [{ value: "techno", name: "Techno", stations: 111 }],
        codecs: [{ key: "MP3", stations: 103 }],
        bitrates: [{ key: "128", stations: 17 }], sampled: false,
      };
    }
    if (command === "browse_stations") {
      stationQueries.push({ name: args.query.name, offset: args.query.offset });
      return args.query.offset === 0 && args.query.name
        ? { offered: 40, hasMore: true, stations: [directoryStation("Techno", "https://techno.test/live")] }
        : { offered: 0, hasMore: false, stations: [] };
    }
    return undefined;
  } });
  seedSelects(h);
  h.evaluate(`browseCountries = [{code:"DE",name:"Germany",stations:50}];
    browseTags = [{value:"techno",name:"Techno",stations:80}]`);
  h.el("#browse-query").value = "techno";
  await h.evaluate("browseSearch(false)");
  await h.evaluate("loadBrowseFilters()");
  assert.equal(h.el("#browse-country").options[1].textContent, "Germany (111)");

  h.el("#browse-query").value = "house";
  await h.evaluate("browseSearch(true)");
  assert.deepEqual(stationQueries.slice(0, 2), [
    { name: "techno", offset: 0 }, { name: "techno", offset: 40 },
  ]);
  assert.deepEqual(facetQueries, [{ name: "techno" }]);
  assert.equal(h.el("#browse-country").options[1].textContent, "Germany (111)");

  h.el("#browse-query").value = "";
  await h.evaluate("browseSearch(false)");
  await h.evaluate("loadBrowseFilters()");
  assert.deepEqual(stationQueries.at(-1), { name: "", offset: 0 });
  assert.deepEqual(facetQueries, [{ name: "techno" }]);
  assert.equal(h.el("#browse-country").options[1].textContent, "Germany (50)");
  assert.equal(h.el("#browse-tag").options[1].textContent, "Techno (80)");
  assert.equal(h.el("#browse-codec").options[1].textContent, "MP3");
  assert.equal(h.el("#browse-bitrate").options[1].textContent, "128k");
});

test("changed queries clear stale counts and reject delayed facets while global lists load", async () => {
  const countries = deferred();
  const tags = deferred();
  const oldFacets = deferred();
  const newFacets = deferred();
  const h = createHarness({ invoke(command, args) {
    if (command === "browse_countries") return countries.promise;
    if (command === "browse_tags") return tags.promise;
    if (command === "browse_facets") {
      if (args.query.name === "old") return oldFacets.promise;
      if (args.query.name === "new") return newFacets.promise;
    }
    return undefined;
  } });
  seedSelects(h);
  const loading = h.evaluate('browseName = "old"; loadBrowseFilters()');
  oldFacets.resolve({
    countries: [{ code: "OLD", name: "Old count", stations: 9 }],
    tags: [{ value: "old", name: "Old tag", stations: 9 }],
    codecs: [{ key: "MP3", stations: 9 }],
    bitrates: [{ key: "128", stations: 9 }], sampled: false,
  });
  await flush();
  assert.equal(h.el("#browse-country").options[1].textContent, "Old count (9)");
  assert.equal(h.el("#browse-codec").options[1].textContent, "MP3 (9)");

  h.evaluate('browseName = "new"; loadBrowseFilters()');
  assert.deepEqual(h.el("#browse-country").options.map((entry) => entry.textContent), ["Any country"]);
  assert.equal(h.el("#browse-country").disabled, true);
  assert.equal(h.el("#browse-codec").options[1].textContent, "MP3");
  assert.equal(h.el("#browse-codec").disabled, true);

  h.evaluate('browseName = ""; loadBrowseFilters()');
  assert.deepEqual(h.el("#browse-country").options.map((entry) => entry.textContent), ["Any country"]);
  assert.equal(h.el("#browse-country").disabled, true);
  assert.equal(h.el("#browse-codec").disabled, false);
  newFacets.resolve({
    countries: [{ code: "NEW", name: "New count", stations: 7 }],
    tags: [{ value: "new", name: "New tag", stations: 7 }],
    codecs: [{ key: "MP3", stations: 7 }],
    bitrates: [{ key: "128", stations: 7 }], sampled: false,
  });
  await flush();
  assert.deepEqual(h.el("#browse-country").options.map((entry) => entry.textContent), ["Any country"]);
  assert.equal(h.el("#browse-codec").options[1].textContent, "MP3");

  countries.resolve([{ code: "DE", name: "Germany", stations: 50 }]);
  tags.resolve([{ value: "techno", name: "Techno", stations: 80 }]);
  await loading;
  assert.deepEqual(h.el("#browse-country").options.map((entry) => entry.textContent), ["Any country", "Germany (50)"]);
  assert.deepEqual(h.el("#browse-tag").options.map((entry) => entry.textContent), ["Any genre", "Techno (80)"]);
});

for (const sampled of [false, true]) {
  test(`a selected genre beyond the busiest 200 keeps its ${sampled ? "sampled floor" : "true count"} without self-filtering`, async () => {
    const queries = [];
    const popular = Array.from({ length: 200 }, (_, index) => ({
      value: `popular-${index}`, name: `Popular ${index}`, stations: 50,
    }));
    const h = createHarness({ invoke(command, args) {
      if (command !== "browse_facets") return undefined;
      const query = JSON.parse(JSON.stringify(args.query));
      queries.push(query);
      return { countries: [], codecs: [], bitrates: [], sampled,
        tags: query.retainTag === "rare genre"
          ? [...popular, { value: "rare genre", name: "Rare genre", stations: 7 }] : popular };
    } });
    seedSelects(h);
    h.evaluate(`browseCountry='DE'; browseCountryLabel='Germany'; browseCodec='MP3';
      browseTag='rare genre'; browseTagLabel='Rare genre'; browseCountries=[]; browseTags=[]`);
    await h.evaluate("refreshBrowseFilters()");

    assert.deepEqual(queries.find(query => !query.tag && query.countryCode === "DE"), {
      countryCode: "DE", codec: "MP3", retainTag: "rare genre",
    });
    assert.equal(queries.filter(query => query.retainTag).length, 1);
    assert.equal(h.el("#browse-tag").selectedOptions[0].textContent, sampled ? "Rare genre (7+)" : "Rare genre (7)");
    assert.equal(h.el("#browse-tag").options.length, 202);
  });
}

test("changing the retained genre uses its own cached facet response and ignores older replies", async () => {
  const rare = deferred(), other = deferred();
  const genreQueries = [];
  const h = createHarness({ invoke(command, args) {
    if (command !== "browse_facets") return undefined;
    if (!args.query.tag && args.query.countryCode === "DE") {
      genreQueries.push(JSON.parse(JSON.stringify(args.query)));
      return args.query.retainTag === "other" ? other.promise : rare.promise;
    }
    return { countries: [], tags: [], codecs: [], bitrates: [], sampled: false };
  } });
  seedSelects(h);
  h.evaluate("browseCountry='DE'; browseCountries=[]; browseTags=[]; browseTag='rare'; browseTagLabel='Rare'");
  const first = h.evaluate("refreshBrowseFilters()");
  h.evaluate("browseTag='other'; browseTagLabel='Other'");
  const second = h.evaluate("refreshBrowseFilters()");
  assert.equal(genreQueries.length, 2);
  other.resolve({ countries: [], tags: [{ value: "other", name: "Other", stations: 9 }], codecs: [], bitrates: [], sampled: false });
  await second;
  rare.resolve({ countries: [], tags: [{ value: "rare", name: "Rare", stations: 7 }], codecs: [], bitrates: [], sampled: false });
  await first;
  assert.equal(h.el("#browse-tag").selectedOptions[0].textContent, "Other (9)");

  h.evaluate("browseTag='rare'; browseTagLabel='Rare'");
  await h.evaluate("refreshBrowseFilters()");
  assert.equal(h.el("#browse-tag").selectedOptions[0].textContent, "Rare (7)");
  assert.equal(genreQueries.length, 2);
});

test("a retained genre absent from the filtered directory still displays zero", async () => {
  const h = createHarness({ invoke: command => command === "browse_facets"
    ? { countries: [], tags: [{ value: "jazz", name: "Jazz", stations: 8 }], codecs: [], bitrates: [], sampled: false } : undefined });
  seedSelects(h);
  h.evaluate("browseCountry='DE'; browseCountries=[]; browseTags=[]; browseTag='absent'; browseTagLabel='Absent'");
  await h.evaluate("refreshBrowseFilters()");
  assert.equal(h.el("#browse-tag").selectedOptions[0].textContent, "Absent (0)");
  assert.equal(h.el("#browse-tag").selectedOptions[0].disabled, false);
});

test("a retained genre omitted from the global list has no invented zero", async () => {
  const station = directoryStation("Deep Earth", "https://deep-earth.test/live");
  const h = createHarness({ invoke(command) {
    if (command === "browse_facets") return {
      countries: [{ code: "FR", name: "France", stations: 1 }],
      tags: [{ value: "ambient drone", name: "Ambient Drone", stations: 1 }],
      codecs: [], bitrates: [],
    };
    if (command === "browse_stations") return { offered: 1, hasMore: false, stations: [station] };
  } });
  seedSelects(h);
  h.evaluate(`browseCountry = "FR"; browseCountryLabel = "France";
    browseTag = "ambient drone"; browseTagLabel = "Ambient Drone";
    browseCountries = [{code:"FR",name:"France",stations:100}];
    browseTags = [{value:"rock",name:"Rock",stations:5000}]`);
  await h.evaluate("browseSearch(false)");
  const tag = h.el("#browse-tag");
  assert.equal(tag.selectedOptions[0].textContent, "Ambient Drone (1)");

  const country = h.el("#browse-active-filters").children.find((chip) => chip.dataset.filter === "country");
  await country.dispatch("click");
  assert.equal(tag.value, "ambient drone");
  assert.equal(tag.selectedOptions[0].textContent, "Ambient Drone");
  assert.equal(h.el("#browse-count").textContent, "1 station loaded");
});

test("sampled zero format, bitrate and selected dynamic buckets remain selectable", () => {
  const h = createHarness();
  seedSelects(h);
  h.evaluate(`annotateFixed("#browse-codec", [{key:"MP3",stations:5000}], true);
    annotateFixed("#browse-bitrate", [{key:"128",stations:5000}], true)`);
  assert.equal(h.el("#browse-codec").options[2].disabled, false);
  assert.equal(h.el("#browse-bitrate").options[2].disabled, false);
  assert.equal(h.el("#browse-codec").options[2].textContent, "FLAC (0+)");
  assert.equal(h.el("#browse-bitrate").options[2].textContent, "320k (0+)");

  h.evaluate(`annotateFixed("#browse-codec", [{key:"MP3",stations:10}], false);
    annotateFixed("#browse-bitrate", [{key:"128",stations:10}], false)`);
  assert.equal(h.el("#browse-codec").options[2].disabled, true);
  assert.equal(h.el("#browse-bitrate").options[2].disabled, true);

  h.evaluate(`setBrowseOptions("#browse-country", [], asCountry, "DE", "Germany", { sampled: true })`);
  assert.equal(h.el("#browse-country").selectedOptions[0].textContent, "Germany");
  assert.equal(h.el("#browse-country").selectedOptions[0].disabled, false);
});

test("sampled country and genre lists keep uncounted global choices and new sample buckets", async () => {
  const h = createHarness({ invoke(command) {
    if (command !== "browse_facets") return;
    return { countries: [{ code: "US", name: "United States", stations: 3 }],
      tags: [{ value: "rare", name: "Rare", stations: 1 }], codecs: [], bitrates: [], sampled: true };
  } });
  seedSelects(h);
  h.evaluate(`browseCodec = "MP3";
    browseCountries = [{code:"AD",name:"Andorra",stations:5},{code:"US",name:"United States",stations:500}];
    browseTags = [{value:"jazz",name:"Jazz",stations:99}];
    browseTag = "ambient"; browseTagLabel = "Ambient"`);
  await h.evaluate("refreshBrowseFilters()");
  const list = selector => h.el(selector).options.map(option => [option.value, option.textContent, option.disabled]);
  assert.deepEqual(list("#browse-country"), [
    ["", "Any country", false], ["AD", "Andorra", false], ["US", "United States (3+)", false],
  ]);
  assert.deepEqual(list("#browse-tag"), [
    ["", "Any genre", false], ["ambient", "Ambient", false], ["jazz", "Jazz", false], ["rare", "Rare (1+)", false],
  ]);
  assert.equal(h.el("#browse-tag").value, "ambient");
});

test("a failed facet update replaces stale counts with uncounted global choices", async () => {
  const h = createHarness({ invoke(command, args) {
    if (command !== "browse_facets") return undefined;
    if (args.query.countryCode === "FR") return {
      tags: [{ value: "jazz", name: "Jazz", stations: 10 }], countries: [],
      codecs: [{ key: "MP3", stations: 10 }], bitrates: [{ key: "128", stations: 10 }], sampled: false,
    };
    if (args.query.countryCode === "US") throw new Error("temporary facet outage");
    return { tags: [], countries: [], codecs: [], bitrates: [], sampled: false };
  } });
  seedSelects(h);
  h.evaluate(`browseTags = [{value:"jazz",name:"Jazz",stations:50},{value:"rock",name:"Rock",stations:40}];
    browseCountries = [{code:"FR",name:"France",stations:100},{code:"US",name:"United States",stations:100}];
    browseCountry = "FR"`);
  await h.evaluate("refreshBrowseFilters()");
  assert.equal(h.el("#browse-tag").options[1].textContent, "Jazz (10)");

  h.evaluate('browseCountry = "US"');
  await h.evaluate("refreshBrowseFilters()");
  assert.deepEqual(h.el("#browse-tag").options.map((entry) => entry.textContent), ["Any genre", "Jazz", "Rock"]);
  assert.equal(h.el("#browse-tag").disabled, false);
});

test("missing initial lists retry independently and concurrent entry points coalesce", async () => {
  const retry = deferred();
  let countryCalls = 0;
  let tagCalls = 0;
  const h = createHarness({ invoke(command) {
    if (command === "browse_countries") {
      countryCalls += 1;
      if (countryCalls === 1) throw new Error("first country failure");
      return retry.promise;
    }
    if (command === "browse_tags") {
      tagCalls += 1;
      return [{ value: "jazz", name: "Jazz", stations: 4 }];
    }
    if (command === "browse_stations") return { offered: 0, hasMore: false, stations: [] };
    return undefined;
  } });
  seedSelects(h);
  await h.evaluate("loadBrowseFilters()");
  assert.equal(countryCalls, 1);
  assert.equal(tagCalls, 1);

  h.evaluate("browseLooked = true; browseFirstLook()");
  const search = h.evaluate("browseSearch(false)");
  assert.equal(countryCalls, 2);
  assert.equal(tagCalls, 1);
  retry.resolve([{ code: "US", name: "United States", stations: 5 }]);
  await search;
  await flush();
  assert.equal(countryCalls, 2);
  assert.deepEqual(h.el("#browse-country").options.map((entry) => entry.value), ["", "US"]);
});

test("Browse shows countries as soon as they arrive while the genre list is pending", async () => {
  const countries = deferred();
  const genres = deferred();
  const h = createHarness({ invoke(command) {
    if (command === "browse_countries") return countries.promise;
    if (command === "browse_tags") return genres.promise;
    if (command === "browse_stations") return { offered: 0, hasMore: false, stations: [] };
  } });
  seedSelects(h);
  h.evaluate("browseFirstLook()");
  assert.equal(h.el("#browse-country").disabled, true);
  assert.equal(h.el("#browse-tag").disabled, true);

  countries.resolve([{ code: "FR", name: "France", stations: 5 }]);
  await flush();
  assert.equal(h.el("#browse-country").disabled, false);
  assert.deepEqual(h.el("#browse-country").options.map((entry) => entry.textContent), ["Any country", "France (5)"]);
  assert.equal(h.el("#browse-tag").disabled, true);

  genres.resolve([{ value: "jazz", name: "Jazz", stations: 6 }]);
  await flush();
  assert.equal(h.el("#browse-tag").disabled, false);
  assert.deepEqual(h.el("#browse-tag").options.map((entry) => entry.textContent), ["Any genre", "Jazz (6)"]);
});

test("clearing a fixed filter removes a narrowed subset when its global list is unavailable", async () => {
  const h = createHarness({ invoke(command) {
    if (command === "browse_facets") return {
      tags: [{ value: "jazz", name: "Jazz", stations: 3 }],
      countries: [{ code: "US", name: "United States", stations: 3 }],
      codecs: [{ key: "MP3", stations: 3 }], bitrates: [], sampled: false,
    };
    return undefined;
  } });
  seedSelects(h);
  h.evaluate('browseTags = null; browseCountries = null; browseCodec = "MP3"');
  await h.evaluate("refreshBrowseFilters()");
  assert.deepEqual(h.el("#browse-country").options.map((entry) => entry.value), ["", "US"]);

  h.evaluate('browseCodec = ""');
  await h.evaluate("refreshBrowseFilters()");
  assert.deepEqual(h.el("#browse-country").options.map((entry) => entry.value), [""]);
  assert.deepEqual(h.el("#browse-tag").options.map((entry) => entry.value), [""]);
});

test("Browse Save stays pending until persistence and becomes retryable after failure", async () => {
  const first = deferred();
  let saves = 0;
  const h = createHarness({ invoke(command) {
    if (command === "save_stations") return ++saves === 1 ? first.promise : null;
    return undefined;
  } });
  h.evaluate(`browseResults = [{name:"Candidate",url:"https://candidate.test/live",country:"",tags:"",tag:""}]; renderBrowse()`);
  const pending = h.evaluate("addBrowseStation(browseResults[0])");
  await flush();
  let add = h.el("#browse-list").children[0].querySelector(".browse-save");
  assert.equal(h.evaluate("state.stations.length"), 0);
  assert.equal(add.textContent, "Saving…");
  assert.equal(add.disabled, true);
  assert.equal(h.evaluate("addBrowseStation(browseResults[0])"), undefined);
  assert.equal(saves, 1);

  first.reject(new Error("disk full"));
  assert.equal(await pending, false);
  add = h.el("#browse-list").children[0].querySelector(".browse-save");
  assert.equal(h.evaluate("state.stations.length"), 0);
  assert.equal(add.textContent, "+ Save");
  assert.equal(add.disabled, false);

  assert.equal(await h.evaluate("addBrowseStation(browseResults[0])"), true);
  add = h.el("#browse-list").children[0].querySelector(".browse-save");
  assert.equal(h.evaluate("state.stations.length"), 1);
  assert.equal(add.textContent, "Saved");
  assert.equal(saves, 2);
});

for (const recoveryFails of [false, true]) {
  test(`Browse Save rejected during settings recovery remains retryable after recovery ${recoveryFails ? "fails" : "succeeds"}`, async () => {
    const recovery = deferred();
    const write = deferred();
    const healthy = { error: null, writesBlocked: false, pendingCompletions: false, restartSafe: true };
    const recovered = { stations: [], alarms: [], settings: {} };
    let blocked = true;
    let retries = 0;
    const h = createHarness({ invoke(command) {
      if (command === "retry_settings_storage") {
        if (++retries === 1) return recovery.promise;
        blocked = false;
        return structuredClone(recovered);
      }
      if (command === "get_storage_status") return { ...healthy, writesBlocked: blocked, error: blocked ? "Locked" : null };
      if (command === "config_location") return { path: "/settings/aerowave.json", portable: true, loadError: blocked ? "Locked" : null };
      if (command === "save_stations") {
        if (blocked) throw new Error("Settings are protected");
        return write.promise;
      }
      return undefined;
    } });
    h.evaluate(`applyStorageStatus({ error: "Locked", writesBlocked: true, pendingCompletions: false, restartSafe: true });
      browseResults = [{ name: "Candidate", url: "https://candidate.test/live", favicon: "" }]; renderBrowse()`);
    const recovering = h.evaluate("retrySettingsStorage()");
    await flush();
    assert.equal(h.evaluate("setupRestorePending"), true);
    const add = h.el("#browse-list").children[0].querySelector(".browse-save");
    await add.dispatch("click");
    assert.equal(h.calls.some(({ command }) => command === "save_stations"), false);
    assert.equal(h.evaluate("pendingBrowseAdds.size"), 0);
    assert.equal(h.evaluate("state.stations.length"), 0);
    assert.equal(add.textContent, "+ Save");
    assert.equal(add.disabled, false);
    assert.match(h.el("#status-msg").textContent, /finish.*again/);

    if (recoveryFails) recovery.reject(new Error("Still locked"));
    else { blocked = false; recovery.resolve(structuredClone(recovered)); }
    await recovering;
    assert.equal(h.evaluate("setupRestorePending"), false);
    assert.equal(h.evaluate("pendingBrowseAdds.size"), 0);
    assert.equal(h.evaluate("state.stations.length"), 0);
    assert.equal(add.textContent, "+ Save");
    if (recoveryFails) {
      assert.equal(await h.evaluate("addBrowseStation(browseResults[0])"), false);
      assert.equal(h.evaluate("pendingBrowseAdds.size"), 0);
      assert.equal(add.textContent, "+ Save");
      await h.evaluate("retrySettingsStorage()");
    }

    const saving = h.evaluate("addBrowseStation(browseResults[0])");
    await flush();
    assert.equal(add.textContent, "Saving…");
    assert.equal(add.disabled, true);
    assert.equal(h.evaluate("state.stations.length"), 0);
    assert.equal(h.evaluate("addBrowseStation(browseResults[0])"), undefined);
    write.resolve(null);
    assert.equal(await saving, true);
    assert.equal(h.evaluate("pendingBrowseAdds.size"), 0);
    assert.equal(h.evaluate("state.stations.length"), 1);
    assert.equal(add.textContent, "Saved");
    assert.equal(h.evaluate("addBrowseStation(browseResults[0])"), undefined);
    assert.equal(h.calls.filter(({ command }) => command === "save_stations").length, recoveryFails ? 2 : 1);
  });
}

test("settings recovery drains an accepted Browse Save while rejecting a new addition without losing its retry", async () => {
  const firstWrite = deferred();
  const recovery = deferred();
  const h = createHarness({ invoke(command) {
    if (command === "save_stations") return firstWrite.promise;
    if (command === "retry_settings_storage") return recovery.promise;
    if (command === "get_storage_status") return { error: null, writesBlocked: false, pendingCompletions: false, restartSafe: true };
    if (command === "config_location") return { path: "/settings/aerowave.json", portable: true, loadError: null };
    return undefined;
  } });
  h.evaluate(`browseResults = [
    { name: "One", url: "https://one.test/live", favicon: "" },
    { name: "Two", url: "https://two.test/live", favicon: "" }
  ]; renderBrowse()`);
  const one = h.evaluate("addBrowseStation(browseResults[0])");
  await flush();
  const recovering = h.evaluate("retrySettingsStorage()");
  await flush();
  assert.equal(h.evaluate("setupRestorePending"), true);
  assert.equal(h.calls.some(({ command }) => command === "retry_settings_storage"), false);
  assert.equal(await h.evaluate("addBrowseStation(browseResults[1])"), false);
  assert.equal(h.evaluate("pendingBrowseAdds.size"), 1);
  assert.equal(h.el("#browse-list").children[0].querySelector(".browse-save").textContent, "Saving…");
  assert.equal(h.el("#browse-list").children[1].querySelector(".browse-save").textContent, "+ Save");
  firstWrite.resolve(null);
  assert.equal(await one, true);
  await flush();
  assert.equal(h.calls.filter(({ command }) => command === "save_stations").length, 1);
  assert.equal(h.calls.filter(({ command }) => command === "retry_settings_storage").length, 1);
  recovery.resolve(JSON.parse(h.evaluate("JSON.stringify(state)")));
  await recovering;
  assert.equal(h.evaluate("pendingBrowseAdds.size"), 0);
  assert.equal(await h.evaluate("addBrowseStation(browseResults[1])"), true);
  assert.equal(h.evaluate("JSON.stringify(state.stations.map(station => station.name))"), '["One","Two"]');
  assert.equal(h.calls.filter(({ command }) => command === "save_stations").length, 2);
});

test("a failed pending Add cannot leak into an ordinary queued station save", async () => {
  const addWrite = deferred();
  let saves = 0;
  const h = createHarness({ invoke(command) {
    if (command !== "save_stations") return undefined;
    saves += 1;
    return saves === 1 ? addWrite.promise : null;
  } });
  h.evaluate(`state.stations = [{id:"existing",name:"Existing",url:"https://existing.test/live",favorite:false}];
    browseResults = [{name:"Candidate",url:"https://candidate.test/live",country:"",tags:"",tag:""}]; renderBrowse()`);
  const add = h.evaluate("addBrowseStation(browseResults[0])");
  await flush();
  const ordinary = h.evaluate("state.stations[0].favorite = true; saveStations()");
  addWrite.reject(new Error("first write failed"));
  assert.equal(await add, false);
  assert.equal(await ordinary, true);

  const writes = h.calls.filter(({ command }) => command === "save_stations");
  assert.equal(writes.length, 2);
  assert.equal(writes[0].args.stations.some(({ url }) => url.includes("candidate")), true);
  assert.equal(writes[1].args.stations.some(({ url }) => url.includes("candidate")), false);
  assert.equal(writes[1].args.stations[0].favorite, true);
});

test("two pending Adds serialize and a failed second Add does not undo the first", async () => {
  const first = deferred();
  const second = deferred();
  let saves = 0;
  const h = createHarness({ invoke(command) {
    if (command !== "save_stations") return undefined;
    saves += 1;
    if (saves === 1) return first.promise;
    if (saves === 2) return second.promise;
    return null;
  } });
  h.evaluate(`browseResults = [
    {name:"One",url:"https://one.test/live",country:"",tags:"",tag:""},
    {name:"Two",url:"https://two.test/live",country:"",tags:"",tag:""}
  ]; renderBrowse()`);
  const one = h.evaluate("addBrowseStation(browseResults[0])");
  const two = h.evaluate("addBrowseStation(browseResults[1])");
  await flush();
  assert.equal(saves, 1);
  assert.equal(h.evaluate("state.stations.length"), 0);

  first.resolve(null);
  assert.equal(await one, true);
  await flush();
  assert.equal(saves, 2);
  second.reject(new Error("second write failed"));
  assert.equal(await two, false);
  assert.equal(h.evaluate("JSON.stringify(state.stations.map(station => station.name))"), '["One"]');

  const writes = h.calls.filter(({ command }) => command === "save_stations");
  assert.equal(JSON.stringify(writes[0].args.stations.map(({ name }) => name)), '["One"]');
  assert.equal(JSON.stringify(writes[1].args.stations.map(({ name }) => name)), '["One","Two"]');
  assert.equal(await h.evaluate("addBrowseStation(browseResults[1])"), true);
  assert.equal(h.evaluate("JSON.stringify(state.stations.map(station => station.name))"), '["One","Two"]');
});

test("stop, state reload and station deletion immediately refresh Browse indicators", async () => {
  const h = createHarness({ invoke(command) {
    if (command === "get_state") return {
      stations: [{ id: "saved", name: "Saved", url: "https://radio.test/live", favorite: false }],
      alarms: [], settings: {},
    };
    return undefined;
  } });
  h.evaluate(`browseResults = [{name:"Candidate",url:"https://radio.test/live",country:"",tags:""}];
    player.source = {kind:"station",url:"https://radio.test/live"}; renderBrowse()`);
  const row = h.el("#browse-list").children[0];
  const listen = row.querySelector(".browse-listen");
  listen.focus();
  assert.equal(row.classList.contains("on"), true);
  h.evaluate("stopPlayback(true)");
  assert.equal(h.el("#browse-list").children[0], row);
  assert.equal(row.classList.contains("on"), false);
  assert.equal(h.document.activeElement, listen);

  await h.evaluate("loadState()");
  let add = h.el("#browse-list").children[0].querySelector(".browse-save");
  assert.equal(add.textContent, "Saved");
  add.focus();

  h.evaluate("wire(); editingStation = state.stations[0]");
  await h.el("#st-delete").dispatch("click");
  assert.equal(h.el("#browse-list").children[0], row);
  assert.equal(add.textContent, "+ Save");
  assert.equal(h.document.activeElement, add);
});

test("a station saved under its old resolved address, or a resolved address that moved, still shows Saved", () => {
  const h = createHarness();
  h.evaluate(`state.stations = [
      { id: "legacy", name: "Radio Eins", url: "http://cdn.test/radioeins.mp3?token=old" },
      { id: "laut", name: "Laut", url: "https://laut.test/live" },
    ];
    browseResults = [
      { name: "Radio Eins", url: "http://radioeins.test/stream",
        resolvedUrl: "http://cdn.test/radioeins.mp3?token=old", country: "", tags: "" },
      { name: "Laut", url: "https://laut.test/live",
        resolvedUrl: "https://live.laut.test/live?t302=today", country: "", tags: "" },
    ]; renderBrowse()`);
  assert.deepEqual(
    h.el("#browse-list").children.map((row) => row.querySelector(".browse-save").textContent),
    ["Saved", "Saved"]
  );
});

test("Listen plays the submitted address and leaves a redirected HLS stream to the probe", async () => {
  const h = createHarness();
  h.evaluate(`browseResults = [
    { name: "Wrapped", url: "https://radio.test/listen", resolvedUrl: "https://cdn.test/live.m3u8?token=expired",
      hls: true, country: "", tags: "" },
    { name: "Direct", url: "https://hls.test/live.m3u8", resolvedUrl: "https://hls.test/live.m3u8",
      hls: true, country: "", tags: "" },
  ]; renderBrowse()`);

  h.evaluate("previewBrowse(browseResults[0])");
  assert.equal(h.evaluate("player.source.url"), "https://radio.test/listen");
  await flush();
  assert.deepEqual(
    h.calls.filter((call) => call.command === "probe_stream").map((call) => call.args.url),
    ["https://radio.test/listen"]
  );

  h.evaluate("previewBrowse(browseResults[1])");
  assert.equal(h.evaluate("player.source.hls"), true);
});

test("later pages collapse two submissions the directory resolved to one stream", async () => {
  let request = 0;
  const station = (name, url, resolvedUrl, votes) => ({ ...directoryStation(name, url, votes), resolvedUrl });
  const h = browseHarness(() => ++request === 1
    ? { offered: 40, hasMore: true, stations: [station("Playlist", "https://a.test/listen.pls", "https://cdn.test/live", 1)] }
    : { offered: 40, hasMore: false, stations: [station("Direct", "https://b.test/other.m3u", "http://cdn.test/live/", 9)] });
  seedSelects(h);
  await h.evaluate("browseSearch(false)");
  await h.el("#browse-list").children.at(-1).children[0].dispatch("click");

  assert.equal(h.evaluate("browseResults.length"), 1);
  assert.equal(h.evaluate("browseResults[0].name"), "Direct");
});

test("Browse retains case-distinct mounts and folds host case across pages", async () => {
  const upper = directoryStation("Upper", "https://radio.test/Mount", 2);
  const lower = directoryStation("Lower", "https://radio.test/mount", 1);
  const alias = { ...directoryStation("Top submission", "https://elsewhere.test/listen.pls", 9),
    resolvedUrl: "HTTP://RADIO.test/Mount/" };
  const h = browseHarness(({ query }) => query.offset === 0
    ? { offered: 40, hasMore: true, stations: [upper, lower] }
    : { offered: 1, hasMore: false, stations: [alias] });
  seedSelects(h);
  await h.evaluate("browseSearch(false)");
  const list = h.el("#browse-list");
  await list.querySelector(".browse-more").dispatch("click");
  const rows = list.querySelectorAll(".browse-row");
  assert.deepEqual(rows.map(row => row.dataset.url).sort(), [alias.url, lower.url]);
  await rows.find(row => row.dataset.url === alias.url).querySelector(".browse-save").dispatch("click");
  assert.equal(rows.find(row => row.dataset.url === lower.url).querySelector(".browse-save").textContent, "+ Save");
  await rows.find(row => row.dataset.url === lower.url).querySelector(".browse-save").dispatch("click");
  assert.equal(h.evaluate("state.stations.length"), 2);
  assert.equal(h.evaluate('sameStream("HTTP://DJ:Pass@RADIO.test/Mount/", "https://DJ:Pass@radio.test/Mount")'), true);
  assert.equal(h.evaluate('sameStream("https://DJ:Pass@radio.test/Mount", "https://dj:Pass@radio.test/Mount")'), false);
  assert.equal(h.evaluate('sameStream("https://DJ:Pass@radio.test/Mount", "https://DJ:pass@radio.test/Mount")'), false);
});

test("a later submission bridges changing checked URLs without trapping Next", async () => {
  const submitted = "https://radio.test/live";
  const checkedOne = "https://cdn.test/live?check=one";
  const checkedTwo = "https://cdn.test/live?check=two";
  const first = { ...directoryStation("A first", submitted, 1), resolvedUrl: checkedOne };
  const alias = { ...directoryStation("B alias", "https://other.test/listen", 2), resolvedUrl: checkedTwo };
  const bridge = { ...directoryStation("A winner", submitted, 9), resolvedUrl: checkedTwo };
  const last = directoryStation("C next", "https://final.test/live");
  const h = browseHarness(({ query }) => query.offset === 0
    ? { offered: 40, hasMore: true, stations: [first, alias, last] }
    : { offered: 1, hasMore: false, stations: [bridge] });
  seedSelects(h);
  await h.evaluate("browseSearch(false)");
  const list = h.el("#browse-list");
  await list.querySelectorAll(".browse-listen")[1].dispatch("click");
  await list.querySelector(".browse-more").dispatch("click");

  const buttons = list.querySelectorAll(".browse-listen");
  assert.equal(buttons.length, 2);
  assert.deepEqual(buttons.map(button => button.getAttribute("aria-pressed")), ["true", "false"]);
  h.evaluate("stepBrowse(1)");
  assert.equal(h.evaluate("player.source.title"), "C next");
  h.evaluate("stepBrowse(1)");
  assert.equal(h.evaluate("player.source.title"), "A winner");
});

test("a higher-voted Browse submission keeps a prior submission marked Saved", async () => {
  let request = 0;
  const first = { ...directoryStation("First", "https://a.test/listen.pls", 1), resolvedUrl: "https://cdn.test/live" };
  const winner = { ...directoryStation("Winner", "https://b.test/other.m3u", 9), resolvedUrl: "http://cdn.test/live/" };
  const h = browseHarness(() => ++request === 1
    ? { offered: 40, hasMore: true, stations: [first] }
    : { offered: 40, hasMore: false, stations: [winner] });
  seedSelects(h);
  await h.evaluate("browseSearch(false)");
  await h.el("#browse-list").children[0].querySelector(".browse-save").dispatch("click");
  await h.el("#browse-list").children.at(-1).children[0].dispatch("click");

  const row = h.el("#browse-list").children[0];
  assert.equal(row.dataset.url, winner.url);
  assert.equal(row.querySelector(".browse-save").textContent, "Saved");
  assert.equal(h.evaluate("state.stations[0].url"), first.url);
});

test("a directory match across separate searches survives a pending save and reopening", async () => {
  const directoryStreamId = `v2:${"a".repeat(64)}`;
  const resolvedUrl = "https://cdn.test/live?station=First";
  const first = { ...directoryStation("First", "https://one.test/listen.pls?channel=1"), directoryStreamId, resolvedUrl };
  const second = { ...directoryStation("Second", "https://two.test/listen.m3u"), directoryStreamId, resolvedUrl };
  const write = deferred();
  let stored = [];
  const restart = () => {
    const h = createHarness({ invoke(command, args) {
      if (command === "get_state") return { stations: structuredClone(stored), alarms: [], settings: {} };
      if (command === "browse_countries" || command === "browse_tags") return [];
      if (command === "browse_facets") return { countries: [], tags: [], codecs: [], bitrates: [] };
      if (command === "browse_stations") return {
        offered: 1, hasMore: false, stations: [args.query.name === "First" ? first : second],
      };
      if (command === "save_stations") return write.promise.then(() => {
        stored = JSON.parse(JSON.stringify(args.stations));
      });
    } });
    seedSelects(h);
    return h;
  };
  const add = h => h.el("#browse-list").querySelector(".browse-save");
  const h = restart();
  await h.evaluate('browseSearch(false, "First")');
  const saving = add(h).dispatch("click");
  await h.evaluate('browseSearch(false, "Second")');
  assert.equal(add(h).textContent, "Saving…");
  write.resolve();
  await saving;
  assert.equal(add(h).textContent, "Saved");
  assert.equal(stored.length, 1);
  assert.equal(stored[0].url, first.url);
  assert.equal(stored[0].directoryStreamId, directoryStreamId);
  assert.equal(stored[0].resolvedUrl, undefined);

  const reopened = restart();
  await reopened.evaluate("loadState()");
  await reopened.evaluate('browseSearch(false, "Second")');
  assert.equal(add(reopened).textContent, "Saved");
  assert.equal(add(reopened).disabled, true);
});

test("a Browse result recognizes a stored directory ID from before root query normalization", () => {
  const legacy = "a".repeat(64);
  const h = createHarness();
  h.evaluate(`state.stations = [{ id: "old", name: "Old", url: "https://old.test/listen",
    directoryStreamId: "${legacy}" }];
    browseResults = [{ name: "New", url: "https://new.test/listen",
      resolvedUrl: "https://cdn.test?station=A", directoryStreamId: "v2:${"b".repeat(64)}",
      legacyDirectoryStreamIds: ["${legacy}"] }];
    renderBrowse()`);

  const save = h.el("#browse-list").querySelector(".browse-save");
  assert.equal(save.textContent, "Saved");
  assert.equal(save.disabled, true);
  assert.equal(h.evaluate("addBrowseStation(browseResults[0])"), undefined);
  h.evaluate("previewBrowse(browseResults[0])");
  assert.equal(h.evaluate("sameSavedStream(state.stations[0], player.source)"), true);
  assert.equal(h.evaluate("state.stations[0].directoryStreamId"), legacy);
});

function filterHarness(stationQueries, reply = () => ({ offered: 0, hasMore: false, stations: [] })) {
  const h = createHarness({ invoke(command, args) {
    if (command === "browse_countries" || command === "browse_tags") return [];
    if (command === "browse_facets") return { countries: [], tags: [], codecs: [], bitrates: [], sampled: false };
    if (command === "browse_stations") {
      stationQueries.push(JSON.parse(JSON.stringify(args.query)));
      return reply(args.query);
    }
    return undefined;
  } });
  seedSelects(h);
  h.el("#browse-country").append(option("FR", "France"), option("DE", "Germany"));
  h.el("#browse-tag").append(option("jazz", "Jazz"), option("rock", "Rock"));
  for (const select of ["#browse-country", "#browse-tag"]) {
    h.el(select).options.forEach((entry) => { if (entry.value) entry.dataset.label = entry.textContent; });
  }
  h.evaluate("browseCountries = []; browseTags = []; wire()");
  return h;
}

test("arrowing through a dropdown searches once, for the choice it settles on", async () => {
  const stationQueries = [];
  const h = filterHarness(stationQueries);
  const country = h.el("#browse-country");
  for (const code of ["FR", "DE"]) {
    country.value = code;
    await country.dispatch("change");
  }

  assert.equal(stationQueries.length, 0);
  const settle = h.evaluate("BROWSE_FILTER_SETTLE_MS");
  assert.equal([...h.timers.values()].filter((timer) => timer.ms === settle).length, 1);
  await h.fireTimer(h.evaluate("browseFilterTimer"));
  assert.deepEqual(stationQueries.map((query) => query.countryCode), ["DE"]);
});

test("More during a settling filter change searches the new filters instead of paging the old ones", async () => {
  const stationQueries = [];
  const h = filterHarness(stationQueries, () => ({
    offered: 40, hasMore: true, stations: [directoryStation("Row", "https://row.test/" + stationQueries.length)],
  }));
  await h.evaluate("browseSearch(false)");
  const codec = h.el("#browse-codec");
  codec.value = "FLAC";
  await codec.dispatch("change");
  await h.el("#browse-list").children.at(-1).children[0].dispatch("click");

  assert.deepEqual(stationQueries.map((query) => [query.codec, query.offset]), [["", 0], ["FLAC", 0]]);
  assert.equal(h.evaluate("browseFilterTimer"), null);
});

test("Save files a row under the genre its search used, not a dropdown change still settling", async () => {
  const stationQueries = [];
  const h = filterHarness(stationQueries, () => ({
    offered: 1, hasMore: false, stations: [directoryStation("Blue Note", "https://blue.test/live")],
  }));
  const genre = h.el("#browse-tag");
  genre.value = "jazz";
  await genre.dispatch("change");
  await h.fireTimer(h.evaluate("browseFilterTimer"));
  genre.value = "rock";
  await genre.dispatch("change");

  assert.equal(await h.evaluate("addBrowseStation(browseResults[0])"), true);
  assert.equal(h.evaluate("state.stations[0].tag"), "Jazz");
});

test("a long searched genre is saved within the station editor's 24-character tag", async () => {
  const h = createHarness({ invoke(command) {
    if (command === "browse_stations") return {
      offered: 1, hasMore: false, stations: [directoryStation("Deep Space", "https://space.test/live")],
    };
    if (command === "browse_facets") return { countries: [], tags: [], codecs: [], bitrates: [], sampled: false };
    return undefined;
  } });
  seedSelects(h);
  h.evaluate(`browseCountries = []; browseTags = [];
    browseTag = "progressive psychedelic space rock"; browseTagLabel = browseTag`);
  await h.evaluate("browseSearch(false)");

  assert.equal(await h.evaluate("addBrowseStation(browseResults[0])"), true);
  assert.equal(h.evaluate("state.stations[0].tag"), "progressive psychedelic");
});

test("a Browse preview promoted from Recent uses the same chosen tag as direct Save", async () => {
  const row = { ...directoryStation("Deep Space", "https://space.test/live"), tag: "Station Tag", tags: "Station Tag,Other Tag" };
  const h = browseHarness(() => ({ offered: 1, hasMore: false, stations: [row] }));
  seedSelects(h);
  h.evaluate(`browseCountries = []; browseTags = [];
    browseTag = "progressive psychedelic space rock"; browseTagLabel = browseTag`);
  await h.evaluate("browseSearch(false)");
  h.evaluate(`browseTagLabel = "New filter";
    previewBrowse(browseResults[0]); rememberPlayedStation()`);
  assert.equal(h.evaluate("recentStations()[0].tag"), "progressive psychedelic");
  await h.evaluate("saveRecentStation(recentStations()[0])");
  assert.equal(h.evaluate("state.stations[0].tag"), "progressive psychedelic");
});

test("facet cache evicts old successes and shares pending refreshes under pressure", async () => {
  const pending = deferred();
  const requests = [];
  const result = { countries: [], tags: [], codecs: [], bitrates: [] };
  const h = createHarness({ invoke(command, args) {
    if (command !== "browse_facets") return undefined;
    requests.push(args.query.name);
    return args.query.name === "pending" ? pending.promise : result;
  } });
  const maximum = h.evaluate("BROWSE_FACET_CACHE_LIMIT");
  const inflight = h.evaluate('facetsFor({ name: "pending" }, false)');
  for (let n = 0; n < maximum; n++) await h.evaluate(`facetsFor({ name: "${n}" }, false)`);
  await h.evaluate('facetsFor({ name: "0" }, false)');
  await h.evaluate('facetsFor({ name: "new" }, false)');
  assert.strictEqual(h.evaluate('facetsFor({ name: "pending" }, true)'), inflight);
  await h.evaluate('facetsFor({ name: "0" }, false)');
  await h.evaluate('facetsFor({ name: "1" }, false)');

  pending.resolve(result);
  await inflight;
  assert.equal(h.evaluate("browseFacets.size"), maximum);
  assert.equal(h.evaluate("browseFacetRequests.size"), 0);
  assert.equal(requests.filter(name => name === "0").length, 1);
  assert.equal(requests.filter(name => name === "1").length, 2);
  assert.equal(requests.filter(name => name === "pending").length, 1);
});

test("a dropdown in use stays enabled and focused while its counts load", async () => {
  const tally = deferred();
  const h = createHarness({ invoke: (command) => command === "browse_facets" ? tally.promise : undefined });
  seedSelects(h);
  h.evaluate('browseCountries = []; browseTags = []; browseCountry = "DE"; browseCountryLabel = "Germany"');
  const codec = h.el("#browse-codec");
  codec.focus();
  const refresh = h.evaluate("refreshBrowseFilters()");

  assert.equal(codec.disabled, false);
  assert.equal(codec.getAttribute("aria-busy"), "true");
  assert.equal(h.document.activeElement, codec);
  assert.equal(h.el("#browse-bitrate").disabled, true);

  tally.resolve({ countries: [], tags: [], codecs: [{ key: "MP3", stations: 4 }], bitrates: [], sampled: false });
  await refresh;
  assert.equal(codec.getAttribute("aria-busy"), "false");
  assert.equal(h.el("#browse-bitrate").disabled, false);
  assert.equal(codec.options[1].textContent, "MP3 (4)");
});

test("filter lists sort in the reader's alphabet, with a leading The set aside", () => {
  const h = createHarness();
  seedSelects(h);
  // The order Rust hands over: by bytes, which files Türkiye after Tuvalu.
  const byteOrder = JSON.stringify([
    { code: "GM", name: "The Gambia", stations: 3 }, { code: "DE", name: "Germany", stations: 9 },
    { code: "TN", name: "Tunisia", stations: 4 }, { code: "TV", name: "Tuvalu", stations: 1 },
    { code: "TR", name: "Türkiye", stations: 7 },
  ]);
  const expected = ["", "GM", "DE", "TN", "TR", "TV"];

  h.evaluate(`setBrowseOptions("#browse-country", ${byteOrder}, asCountry, "", "")`);
  assert.deepEqual(h.el("#browse-country").options.map((entry) => entry.value), expected);
  h.evaluate(`setBrowseFallback("#browse-country", ${byteOrder}, asCountry, "", "")`);
  assert.deepEqual(h.el("#browse-country").options.map((entry) => entry.value), expected);
});

test("stream comparison normalizes host and escape case while preserving path and query selectors", () => {
  const h = createHarness();
  assert.equal(h.evaluate('sameStream("HTTP://Radio.Test/Live/", "https://radio.test/Live")'), true);
  assert.equal(h.evaluate('sameStream("https://radio.test/%C3%96", "https://radio.test/%c3%96")'), true);
  assert.equal(h.evaluate('sameStream("https://radio.test/Ö", "https://radio.test/ö")'), false);
  assert.equal(h.evaluate('sameStream("https://radio.test/Live?station=A", "http://radio.test/live?station=A")'), false);
  assert.equal(h.evaluate('sameStream("https://radio.test/live?station=A", "https://radio.test/live?station=a")'), false);
  assert.equal(h.evaluate('sameStream("https://radio.test/live?station=A/", "https://radio.test/live?station=A")'), false);
  assert.equal(h.evaluate('sameStream("https://radio.test?station=A", "https://radio.test/?station=A")'), true);
  assert.equal(h.evaluate('sameStream("https://radio.test?station=A", "https://radio.test//?station=A")'), false);
});

test("Browse More preserves existing row nodes while loading and appending new stations", async () => {
  const secondPage = deferred();
  let page = 0;
  const h = browseHarness(() => ++page === 1
    ? { offered: 40, hasMore: true, stations: [directoryStation("Alpha", "https://alpha.test/live")] }
    : secondPage.promise);
  seedSelects(h);
  await h.evaluate("browseSearch(false)");

  const list = h.el("#browse-list");
  const firstRow = list.children.find(row => row.classList.contains("browse-row"));
  const loading = list.querySelector(".browse-more").dispatch("click");
  await flush();
  assert.strictEqual(list.children.find(row => row.classList.contains("browse-row")), firstRow);
  assert.equal(list.querySelector(".browse-more").disabled, true);

  secondPage.resolve({
    offered: 1,
    hasMore: false,
    stations: [directoryStation("Beta", "https://beta.test/live")],
  });
  await loading;
  const rows = list.children.filter(row => row.classList.contains("browse-row"));
  assert.equal(rows.length, 2);
  assert.strictEqual(rows[0], firstRow);
  assert.equal(rows[1].querySelector("b").textContent, "Beta");
});

const assert = require("node:assert/strict");
const test = require("node:test");
const { createHarness, deferred, flush } = require("./frontend-harness.cjs");

const picture = "data:image/png;base64,cGljdHVyZQ==";
const station = {
  id: "saved",
  name: "Station with artwork",
  url: "https://radio.test/live",
  logo: "https://images.test/live.png",
  favorite: true,
};

const pngSignature = "data:image/png;base64,iVBORw0KGgo=";
const truncatedPng = "data:image/png;base64,iVBORw0KGgoAAAA=";
const validCover = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQI12P4z8DwHwAFAAH/cpxSZwAAAABJRU5ErkJggg==";

function artworkHarness(invoke, { width = 32, height = 32, platform = "Win32", canvasDataUrl = () => picture } = {}) {
  const h = createHarness({ invoke, navigator: { platform, mediaSession: {} } });
  h.context.window.MediaMetadata = class { constructor(metadata) { Object.assign(this, metadata); } };
  h.context.station = station;
  h.context.artTime = 1000000;
  h.evaluate("Date.now = () => artTime; nativeRenderVisible = true; syncVisualVisibility()");
  h.context.Image = class {
    naturalWidth = width;
    naturalHeight = height;
    async decode() {
      if (this.src.includes("YmFk")) throw new Error("Image decode failed");
    }
  };
  h.context.IntersectionObserver = class {
    constructor(visible) { this.visible = visible; h.observer = this; }
    observe() {}
    unobserve() {}
  };
  h.setVisible = (target, isIntersecting) => h.observer.visible([{ target, isIntersecting }]);
  h.canvases = [];
  const create = h.document.createElement;
  h.document.createElement = tag => {
    if (tag !== "canvas") return create(tag);
    const canvas = {
      draw: null,
      getContext: () => ({
        drawImage: (image, ...positions) => { canvas.source = image.src; canvas.draw = positions; },
        fillRect() {},
      }),
      toDataURL: () => canvasDataUrl(canvas.source),
    };
    h.canvases.push(canvas);
    return canvas;
  };
  return h;
}

for (const [name, candidates, expectedAttempts, expectedArtwork] of [
  ["tries the back cover after a corrupt front", [pngSignature, validCover], [pngSignature, validCover], picture],
  ["keeps a valid front cover", [validCover, pngSignature], [validCover], picture],
  ["clears a track with no decodable covers", [pngSignature, truncatedPng], [pngSignature, truncatedPng], null],
]) {
  test(`local artwork ${name}`, async () => {
    const attempts = [];
    const h = artworkHarness(command => command === "track_artwork" ? candidates : undefined);
    h.context.Image = class {
      naturalWidth = 1;
      naturalHeight = 1;
      async decode() {
        attempts.push(this.src);
        if (this.src !== validCover) throw new Error("Image decode failed");
      }
    };
    h.evaluate(`player.source = { kind: 'folder', path: '/music/cover.mp3' }; showOrbArt(player.source, 'old')`);
    await h.evaluate("setOrbArt(player.source)");

    assert.equal(h.calls.find(call => call.command === "track_artwork").args.path, "/music/cover.mp3");
    assert.deepEqual(attempts, expectedAttempts);
    assert.equal(h.evaluate("player.artwork"), expectedArtwork);
    assert.equal(h.evaluate("trackArt.size"), expectedArtwork ? 1 : 0);
  });
}

test("local artwork stops trying covers after changing tracks during a failed decode", async () => {
  const decode = deferred();
  const attempts = [];
  const h = artworkHarness((command, args) => {
    if (command === "track_artwork") return args.path.endsWith("old.mp3") ? [pngSignature, validCover] : [];
  });
  h.context.Image = class {
    decode() {
      attempts.push(this.src);
      return decode.promise;
    }
  };
  const pending = h.evaluate("player.source = { kind: 'folder', path: '/music/old.mp3' }; setOrbArt(player.source)");
  await flush();
  await h.evaluate("player.source = { kind: 'folder', path: '/music/new.mp3' }; setOrbArt(player.source)");
  decode.reject(new Error("Image decode failed"));
  await pending;

  assert.deepEqual(attempts, [pngSignature]);
  assert.equal(h.evaluate("player.artwork"), null);
  assert.equal(h.evaluate("trackArt.size"), 0);
});

test("Windows All, Favorites and Recent paint only visible artwork and retain their play button", async () => {
  const h = artworkHarness(command => command === "station_logo" ? picture : undefined);
  h.evaluate(`state.stations = [station, {
    id: "offscreen", name: "Offscreen", url: "https://radio.test/offscreen", logo: "https://images.test/offscreen.png"
  }];
  state.settings.recentStations = [station];
  playStation = item => { window.lastStationPressed = item.id; };
  renderStations()`);
  const list = h.el("#station-list");
  const marks = list.querySelectorAll(".station-mark");
  assert.equal(marks.length, 2);
  assert.equal(h.calls.filter(call => call.command === "station_logo").length, 0);
  h.setVisible(marks[0], true);
  await flush();
  assert.equal(marks[0].querySelector("img").src, picture);
  assert.equal(marks[1].querySelector("img").src, undefined);
  assert.equal(h.calls.filter(call => call.command === "station_logo").length, 1);

  for (const view of ["stationFavoritesOnly=true", "stationFavoritesOnly=false; stationRecentOnly=true"]) {
    h.evaluate(view + "; renderStations()");
    const playButton = list.querySelector(".station-play");
    const mark = playButton.querySelector(".station-mark");
    assert.equal(playButton.tagName, "BUTTON");
    assert.equal(playButton.getAttribute("aria-label"), "Listen to Station with artwork");
    assert.equal(mark.getAttribute("aria-hidden"), "true");
    assert.equal(mark.querySelector(".station-thumbnail-letter").textContent, "▶");
    const img = mark.querySelector("img");
    assert.equal(img.src, picture);
    await img.dispatch("load");
    assert.equal(mark.querySelector(".station-thumbnail-letter").hidden, true);
    await playButton.dispatch("click");
    assert.equal(h.context.window.lastStationPressed, station.id);
  }
  assert.equal(h.calls.filter(call => call.command === "station_logo").length, 1);
});

test("Windows saved rows release artwork when replaced and other platforms keep their play glyph", async () => {
  const response = deferred();
  const h = artworkHarness(command => command === "station_logo" ? response.promise : undefined);
  h.evaluate("state.stations = [station]; renderStations()");
  const mark = h.el("#station-list").querySelector(".station-mark");
  h.setVisible(mark, true);
  const request = h.calls.find(call => call.command === "station_logo");
  h.evaluate("state.stations = []; renderStations()");
  assert.equal(mark.dataset.thumbnailDisposed, "true");
  assert.equal(h.calls.find(call => call.command === "cancel_station_thumbnail").args.thumbnailId, request.args.thumbnailId);
  response.resolve(picture);
  await flush();
  assert.equal(mark.querySelector("img").src, undefined);

  const linux = artworkHarness(undefined, { platform: "Linux" });
  linux.evaluate("state.stations = [station]; renderStations()");
  assert.equal(linux.el("#station-list").querySelector(".station-mark").textContent, "▶");
  assert.equal(linux.el("#station-list").querySelector("img"), null);
});

test("Windows Browse retries an expired artwork miss when the same row becomes visible again", async () => {
  let attempts = 0;
  const h = artworkHarness(command => {
    if (command !== "station_logo") return null;
    if (++attempts === 1) throw { retryable: false };
    return picture;
  });
  h.evaluate("browseResults = [{ ...station, favicon: station.logo }]; renderBrowse()");
  const mark = h.el("#browse-list").querySelector(".station-thumbnail-mark");
  h.setVisible(mark, true);
  await flush();
  h.setVisible(mark, false);
  h.setVisible(mark, true);
  await flush();
  assert.equal(attempts, 1);
  assert.equal(mark.querySelector("img").src, undefined);
  h.context.artTime += 60001;
  h.setVisible(mark, false);
  h.setVisible(mark, true);
  await flush();
  assert.equal(attempts, 2);
  assert.equal(mark.querySelector("img").src, picture);
});

for (const recovers of [true, false]) {
  test(`Windows leaves a visible row mounted for a bounded cooldown retry that ${recovers ? "recovers" : "stops on failure"}`, async () => {
    let attempts = 0;
    const h = artworkHarness(command => {
      if (command !== "station_logo") return null;
      if (++attempts === 4 && recovers) return picture;
      throw { retryable: true };
    });
    h.evaluate("browseResults = [{ ...station, favicon: station.logo }]; renderBrowse()");
    const mark = h.el("#browse-list").querySelector(".station-thumbnail-mark");
    h.setVisible(mark, true);
    await flush();
    for (const delay of [15000, 30000, 60000]) {
      const timer = mark._stationThumbnail.retryTimer;
      assert.equal(h.timers.get(timer).ms, delay);
      h.context.artTime += delay;
      await h.fireTimer(timer);
      await flush();
    }
    assert.equal(attempts, 4);
    assert.equal(mark.querySelector("img").src, recovers ? picture : undefined);
    assert.equal(mark._stationThumbnail.retryTimer, null);
  });
}

test("Windows suspends a visible row's retry when the native window is hidden and resumes it on restore", async () => {
  let attempts = 0;
  const h = artworkHarness(command => {
    if (command !== "station_logo") return undefined;
    if (++attempts === 1) throw { retryable: true };
    return picture;
  });
  await h.evaluate("watchVisualVisibility()");
  h.evaluate("browseResults = [{ ...station, favicon: station.logo }]; renderBrowse()");
  const mark = h.el("#browse-list").querySelector(".station-thumbnail-mark");
  h.queries.set(".station-thumbnail-mark", [mark]);
  h.setVisible(mark, true);
  await flush();
  const retry = mark._stationThumbnail.retryTimer;
  assert.equal(h.timers.get(retry).ms, 15000);
  await h.emit("window-render-visibility", false);
  assert.equal(h.timers.has(retry), false);
  h.context.artTime += 60001;
  h.setVisible(mark, false);
  h.setVisible(mark, true);
  await flush();
  assert.equal(attempts, 1);
  await h.emit("window-render-visibility", true);
  await flush();
  assert.equal(attempts, 2);
  assert.equal(mark.querySelector("img").src, picture);
});

test("Windows retries a transient orb miss on a later visit after its retry budget is spent", async () => {
  let attempts = 0;
  const h = artworkHarness(command => {
    if (command === "station_art") return null;
    if (command !== "station_logo") return undefined;
    if (++attempts <= 3) throw { retryable: true };
    return picture;
  });
  await h.evaluate("player.source = { ...station, kind: 'station' }; setOrbArt(player.source)");
  for (let n = 0; n < 2; n++) {
    await h.fireTimer(h.evaluate("orbArtTimer"));
    await flush();
  }
  h.evaluate("revisitPlayingArtwork()");
  assert.equal(attempts, 3);
  await h.evaluate("watchVisualVisibility()");
  await h.emit("window-render-visibility", false);
  h.context.artTime += 15001;
  await h.emit("window-render-visibility", true);
  await flush();
  assert.equal(attempts, 4);
  assert.equal(h.evaluate("player.artwork"), picture);
});

test("Windows cancels old station artwork and keeps the newer result through A→B→A", async () => {
  const first = deferred();
  const oldImage = "data:image/png;base64,b2xk";
  const newImage = "data:image/png;base64,bmV3";
  const decoded = new Map([[oldImage, "data:image/png;base64,b2xkLWRlY29kZWQ="], [newImage, picture]]);
  let attempts = 0;
  const h = artworkHarness((command, args) => {
    if (command !== "station_logo" || args.url !== station.logo) return null;
    return ++attempts === 1 ? first.promise : newImage;
  }, { canvasDataUrl: (source) => decoded.get(source) });
  const waiting = h.evaluate("player.source = { ...station, kind: 'station' }; setOrbArt(player.source)");
  const request = h.calls.find(call => call.command === "station_logo");
  assert.match(request.args.thumbnailId, /^playback/);
  await h.evaluate("player.source = { kind: 'station', url: 'https://radio.test/another' }; setOrbArt(player.source)");
  assert.equal(h.calls.find(call => call.command === "cancel_station_thumbnail").args.thumbnailId, request.args.thumbnailId);
  await h.evaluate("player.source = { ...station, kind: 'station' }; setOrbArt(player.source)");
  assert.equal(h.evaluate("player.artwork"), picture);
  const decodedBeforeFirstReturned = h.canvases.length;
  first.resolve(oldImage);
  await waiting;
  assert.equal(h.evaluate("player.artwork"), picture);
  assert.equal(h.evaluate("stationLogoArt.size"), 1);
  assert.equal(h.canvases.length, decodedBeforeFirstReturned);
});

test("Windows uses a pending saved row's artwork for the active station and cancels its duplicate download", async () => {
  const playerRequest = deferred();
  const rowRequest = deferred();
  const h = artworkHarness((command, args) => {
    if (command === "station_logo") return args.thumbnailId.startsWith("playback") ? playerRequest.promise : rowRequest.promise;
  });
  h.evaluate("state.stations = [station]; renderStations()");
  const mark = h.el("#station-list").querySelector(".station-thumbnail-mark");
  h.setVisible(mark, true);
  const pending = h.evaluate("player.source = { ...station, kind: 'station' }; setOrbArt(player.source)");
  const playerId = h.calls.find(call => call.command === "station_logo" && call.args.thumbnailId.startsWith("playback")).args.thumbnailId;
  rowRequest.resolve(picture);
  await flush();
  assert.equal(mark.querySelector("img").src, picture);
  assert.equal(h.evaluate("player.artwork"), picture);
  assert.equal(h.calls.find(call => call.command === "cancel_station_thumbnail").args.thumbnailId, playerId);
  playerRequest.resolve(picture);
  await pending;
  assert.equal(h.canvases.length, 2);
});

for (const [width, height, drawing] of [[32, 32, [8, 8, 134, 134]], [640, 160, [8, 58, 134, 34]]]) {
  test(`Windows publishes padded media artwork for a ${width}x${height} station logo`, async () => {
    const h = artworkHarness(command => command === "station_logo" ? picture : undefined, { width, height });
    await h.evaluate(`player.source = { ...station, kind: "station", title: station.name };
      showNowPlaying(station.name); setOrbArt(player.source)`);
    assert.deepEqual(h.canvases.map(canvas => [canvas.width, canvas.height]), [
      [Math.min(width, 256), Math.min(height, Math.round(height * 256 / width))], [150, 150],
    ]);
    assert.deepEqual(h.canvases[1].draw, drawing);
    const media = h.context.navigator.mediaSession;
    h.evaluate("setTrackTitle('A track')");
    assert.equal(media.metadata.title, "A track");
    assert.equal(media.metadata.artist, station.name);
    assert.equal(media.metadata.artwork[0].sizes, "150x150");
    assert.equal(media.metadata.artwork[0].src, picture);
    h.evaluate("stopPlayback(true)");
    assert.equal(media.metadata, null);
  });
}

test("Windows tries a later logo when WebView2 rejects the candidate image", async () => {
  const good = "https://images.test/replacement.webp";
  const h = artworkHarness((command, args) => {
    if (command === "station_logo") return args.url === good ? picture : "data:image/avif;base64,YmFk";
  });
  h.context.good = good;
  await h.evaluate("player.source = { ...station, kind: 'station', artworkUrls: [good] }; setOrbArt(player.source)");
  assert.deepEqual(h.calls.filter(call => call.command === "station_logo").map(call => call.args.url), [station.logo, good]);
  assert.equal(h.evaluate("player.source.logo"), good);
});

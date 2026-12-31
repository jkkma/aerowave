const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createHarness, deferred, flush } = require("./frontend-harness.cjs");

const synchsafe = n => [(n >>> 21) & 127, (n >>> 14) & 127, (n >>> 7) & 127, n & 127];
const bigEndian = n => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const escape = bytes => Uint8Array.from([...bytes].flatMap((b, i) =>
  b === 255 && (bytes[i + 1] === 0 || bytes[i + 1] >= 224) ? [255, 0] : [b]));
function frame(id, body, version = 4, flags = 0) {
  return Buffer.from([...Buffer.from(id), ...(version === 4 ? synchsafe(body.length) : bigEndian(body.length)), 0, flags, ...body]);
}
function tag(frames, version = 4, flags = 0) {
  const body = Buffer.concat(frames.map(b => Buffer.from(b)));
  return Uint8Array.from([...Buffer.from("ID3"), version, 0, flags, ...synchsafe(body.length), ...body]);
}
const textFrame = (title, version = 4) => frame("TIT2", [3, ...Buffer.from(title)], version);
function parse(bytes) {
  const h = createHarness();
  h.context.bytes = bytes;
  return JSON.parse(JSON.stringify(h.evaluate("readId3(bytes)")));
}

for (const [name, body, expected] of [
  ["UTF-8", [3, ...Buffer.from("Björk — Jóga")], "Björk — Jóga"],
  ["Latin-1", [0, 66, 106, 246, 114, 107], "Björk"],
  ["UTF-16LE BOM", [1, 255, 254, 65, 0, 66, 0], "AB"],
  ["UTF-16BE BOM", [1, 254, 255, 0, 65, 0, 66], "AB"],
  ["UTF-16BE", [2, 0, 65, 0, 66], "AB"],
]) {
  test(`ID3 titles honor ${name}`, () => assert.equal(parse(tag([frame("TIT2", body)])).TIT2, expected));
}

test("ID3v2.3 big-endian frame lengths preserve following artist frames", () => {
  assert.deepEqual(parse(tag([textFrame("T".repeat(160), 3), frame("TPE1", [3, 65], 3)], 3)),
    { TIT2: "T".repeat(160), TPE1: "A" });
});

test("ID3v2.3 tag escaping is removed before walking frame sizes", () => {
  const frames = Buffer.concat([frame("TIT2", [1, 255, 254, 65, 0], 3), frame("TPE1", [0, 66], 3)]);
  assert.deepEqual(parse(tag([escape(frames)], 3, 128)), { TIT2: "A", TPE1: "B" });
});

test("ID3v2.4 handles frame escaping, grouping and a data-length indicator", () => {
  const body = [1, 255, 254, 65, 0, 66, 0];
  const payload = escape(Uint8Array.from([17, ...synchsafe(body.length), ...body]));
  assert.deepEqual(parse(tag([frame("TIT2", payload, 4, 0x43)])), { TIT2: "AB" });
});

test("ID3 skips compressed/encrypted frames instead of displaying their bytes", () => {
  for (const [version, flags] of [[3, 0x80], [3, 0x40], [4, 8], [4, 4]]) {
    assert.deepEqual(parse(tag([frame("TIT2", [3, 65], version, flags), frame("TPE1", [3, 66], version)], version)), { TPE1: "B" });
  }
});

test("ID3 rejects truncated tags, invalid synchsafe sizes and oversized extended headers", () => {
  const complete = tag([textFrame("Title")]);
  assert.deepEqual(parse(complete.subarray(0, complete.length - 1)), {});
  complete[6] = 255;
  assert.deepEqual(parse(complete), {});
  assert.deepEqual(parse(tag([Buffer.from(synchsafe(999)), textFrame("Title")], 4, 0x40)), {});
});

test("ID3 supports v2.2 text frames and consecutive tags", () => {
  const v22 = tag([Buffer.from([84, 84, 50, 0, 0, 3, 0, 65, 66])], 2);
  const artist = tag([frame("TPE1", [3, 67])]);
  assert.deepEqual(parse(Uint8Array.from([...v22, ...artist])), { TIT2: "AB", TPE1: "C" });
});

function mediaHarness(options = {}) {
  const h = createHarness({ navigator: { mediaSession: {} }, ...options });
  h.context.window.MediaMetadata = class { constructor(value) { Object.assign(this, value); } };
  return h;
}

test("relay song changes and explicit clears update both page and system media metadata", async () => {
  const h = mediaHarness();
  await h.evaluate("play({kind:'station',url:'https://radio.test/live',title:'Station',subtitle:'…'})");
  h.evaluate("onStreamTitle({relayUrl: mediaLoad?.relayUrl, url:'https://radio.test/live',title:'Artist - Song'})");
  assert.equal(h.el("#np-track").textContent, "Artist - Song");
  assert.equal(h.context.navigator.mediaSession.metadata.title, "Artist - Song");
  h.evaluate("onStreamTitle({relayUrl: mediaLoad?.relayUrl, url:'https://radio.test/live',title:''})");
  assert.equal(h.el("#np-track").textContent, "");
  assert.equal(h.context.navigator.mediaSession.metadata.title, "Station");
  h.evaluate("onStreamTitle({relayUrl: 'http://127.0.0.1/older', url:'https://radio.test/live',title:'Stale'})");
  assert.equal(h.context.navigator.mediaSession.metadata.title, "Station");
  h.evaluate("stopPlayback(false)");
  assert.equal(h.context.navigator.mediaSession.metadata, null);
});

test("HLS titles follow playback time, honor the preference, and clear a previous title", async () => {
  const h = mediaHarness();
  await h.evaluate("play({kind:'station',url:'https://radio.test/live.m3u8',title:'HLS',subtitle:'…',hls:true})");
  h.hlsInstances[0].emit("FRAG_PARSING_METADATA", { samples: [{ pts: 10, data: tag([textFrame("Song")]) }] });
  await h.audios[0].dispatch("timeupdate");
  assert.equal(h.el("#np-track").textContent, "…");
  h.audios[0].currentTime = 10;
  h.evaluate("state.settings.showMetadata = false; refreshMetadataPreference()");
  await h.audios[0].dispatch("timeupdate");
  assert.equal(h.el("#np-track").textContent, "https://radio.test/live.m3u8");
  assert.equal(h.context.navigator.mediaSession.metadata.title, "HLS");
  h.evaluate("state.settings.showMetadata = true; refreshMetadataPreference()");
  assert.equal(h.el("#np-track").textContent, "Song");
  h.hlsInstances[0].emit("FRAG_PARSING_METADATA", { samples: [{ pts: 11, data: tag([textFrame("")]) }] });
  h.audios[0].currentTime = 11;
  await h.audios[0].dispatch("timeupdate");
  assert.equal(h.el("#np-track").textContent, "");
  assert.equal(h.context.navigator.mediaSession.metadata.title, "HLS");
});

test("long track titles remain available in the tooltip and media session, then clear together", async () => {
  const h = mediaHarness();
  await h.evaluate("play({kind:'station',url:'https://radio.test/live',title:'Station',subtitle:'…'})");
  const title = "Artist — " + "A long song title ".repeat(40).trim();
  h.context.incomingTitle = title;
  h.evaluate("onStreamTitle({relayUrl: mediaLoad?.relayUrl, url:'https://radio.test/live',title:incomingTitle})");
  assert.equal(h.el("#np-track").textContent, title);
  assert.equal(h.el("#np-track").title, title);
  assert.equal(h.context.navigator.mediaSession.metadata.title, title);
  h.evaluate("onStreamTitle({relayUrl: mediaLoad?.relayUrl, url:'https://radio.test/live',title:''})");
  assert.equal(h.el("#np-track").title, "");
  assert.equal(h.context.navigator.mediaSession.metadata.title, "Station");
  h.evaluate("showNowPlaying('Next station', 'Waiting for track information')");
  assert.equal(h.el("#np-track").title, "Waiting for track information");
});

test("a pending title probe cannot replace the same stream's newer relay title", async () => {
  const probe = deferred();
  const h = mediaHarness({ invoke: (command, args) => command === "probe_stream" && args.wantTitle ? probe.promise : undefined });
  await h.evaluate("play({kind:'station',url:'https://radio.test/live',title:'Station'})");
  const poll = h.fireTimer(h.evaluate("player.metaTimer"));
  assert.deepEqual(h.calls.filter(({ command, args }) => command === "probe_stream" && args.wantTitle)
    .map(({ args }) => args.url), ["https://radio.test/live"]);
  h.evaluate("onStreamTitle({relayUrl: mediaLoad?.relayUrl, url:'https://radio.test/live',title:'Current'})");
  assert.equal(h.el("#np-track").textContent, "Current");
  probe.resolve({ title: "Older" });
  await poll;
  assert.equal(h.el("#np-track").textContent, "Current");
});

test("an ordinary station's pending metadata cannot overwrite its HLS replacement", async () => {
  const pending = deferred();
  let probes = 0;
  const h = mediaHarness({ invoke: (command, args) => {
    if (command !== "probe_stream") return;
    if (args.wantTitle) return pending.promise;
    return ++probes === 1 ? { url: "https://radio.test/live", hls: false }
      : { url: "https://radio.test/live.m3u8", hls: true };
  } });
  await h.evaluate("play({kind:'station',url:'https://radio.test/listen',title:'Station'})");
  h.evaluate("failure('first drop')");
  await h.fireTimer(h.evaluate("player.retryTimer"));
  await flush();
  const oldPoll = h.fireTimer(h.evaluate("player.metaTimer"));
  h.evaluate("failure('second drop')");
  await h.fireTimer(h.evaluate("player.retryTimer"));

  const decoder = h.hlsInstances[0];
  decoder.levels = [{ bitrate: 96000 }];
  decoder.emit("MANIFEST_PARSED");
  decoder.emit("FRAG_PARSING_METADATA", { samples: [{ pts: 0, data: tag([textFrame("Current HLS song")]) }] });
  await h.audios[0].dispatch("timeupdate");
  pending.resolve({ title: "Old relay song", bitrate: 128 });
  await oldPoll;
  assert.equal(h.el("#np-track").textContent, "Current HLS song");
  assert.equal(h.el("#np-meta").textContent, "96 kbps  ·  HLS");
});

test("media controls use the station name until there is an actual song title", async () => {
  const h = mediaHarness();
  await h.evaluate("play({kind:'station',url:'https://radio.test/live',title:'Station',subtitle:'Germany · Jazz'})");
  assert.equal(h.el("#np-track").textContent, "Germany · Jazz");
  assert.equal(h.context.navigator.mediaSession.metadata.title, "Station");
  assert.equal(h.context.navigator.mediaSession.metadata.artist, "");
  h.evaluate("onStreamTitle({relayUrl: mediaLoad.relayUrl, title:'Song'})");
  assert.equal(h.context.navigator.mediaSession.metadata.title, "Song");
  assert.equal(h.context.navigator.mediaSession.metadata.artist, "Station");
});

test("metadata follows the active relay token and underlying connection after a reopen", async () => {
  const pending = deferred();
  const h = mediaHarness({ invoke: (command, args) => {
    if (command !== "probe_stream") return;
    if (args.wantTitle && args.url.endsWith("/first")) return pending.promise;
    if (!args.wantTitle) return { url: "https://edge.test/first", relayUrl: "http://127.0.0.1/active", bitrate: "64" };
  } });
  await h.evaluate("play({kind:'station',url:'https://radio.test/listen',title:'Radio'})");
  const oldPoll = h.fireTimer(h.evaluate("player.metaTimer"));
  h.evaluate(`onRelaySource({relayUrl:'http://127.0.0.1/active', connectionId:2, url:'https://edge.test/second', bitrate:'128'});
    onStreamTitle({relayUrl:'http://127.0.0.1/active', connectionId:2, title:'Current'});
    onStreamTitle({relayUrl:'http://127.0.0.1/active', connectionId:1, title:'Older socket'});
    onStreamTitle({relayUrl:'http://127.0.0.1/old-token', connectionId:3, title:'Older route'});
    onRelaySource({relayUrl:'http://127.0.0.1/active', connectionId:1, url:'https://edge.test/first', bitrate:'32'});`);
  pending.resolve({ url: "https://edge.test/first", title: "Old mount", bitrate: "32" });
  await oldPoll;
  assert.equal(h.evaluate("player.resolved"), "https://edge.test/second");
  assert.equal(h.el("#np-meta").textContent, "128 kbps");
  assert.equal(h.context.navigator.mediaSession.metadata.title, "Current");
});

test("recovery from HLS to a titleless ordinary stream clears track and format metadata", async () => {
  const h = mediaHarness({ invoke: (command) => command === "probe_stream" ? {
    url: "https://edge.test/ordinary", relayUrl: "http://127.0.0.1/next",
  } : undefined });
  await h.evaluate("play({kind:'station',url:'https://radio.test/live.m3u8',title:'Station',hls:true})");
  h.hlsInstances[0].emit("MANIFEST_PARSED");
  h.hlsInstances[0].emit("FRAG_PARSING_METADATA", { samples: [{ pts: 0, data: tag([textFrame("Old song")]) }] });
  await h.audios[0].dispatch("timeupdate");
  assert.equal(h.el("#np-track").textContent, "Old song");
  assert.equal(h.el("#np-meta").textContent, "HLS");
  for (let attempt = 0; attempt < 2; attempt++) {
    h.hlsInstances.at(-1).emit("ERROR", { fatal: true, details: "fragLoadError" });
    await h.fireTimer(h.evaluate("player.retryTimer"));
  }
  assert.equal(h.evaluate("player.hls"), false);
  assert.equal(h.el("#np-track").textContent, "");
  assert.equal(h.el("#np-meta").textContent, "");
  assert.equal(h.context.navigator.mediaSession.metadata.title, "Station");
});

test("a rejected metadata probe counts toward the three titleless polls", async () => {
  const h = mediaHarness({ invoke: (command, args) => {
    if (command === "probe_stream" && args.wantTitle) throw new Error("metadata connection declined");
  } });
  await h.evaluate("play({kind:'station',url:'https://radio.test/live',title:'Station'})");
  const timer = h.evaluate("player.metaTimer");
  for (let attempt = 0; attempt < 3; attempt++) await h.fireTimer(timer);
  assert.equal(h.calls.filter(({ command, args }) => command === "probe_stream" && args.wantTitle).length, 3);
  assert.equal(h.timers.has(timer), false);
  assert.equal(h.evaluate("player.metaTimer"), null);
  assert.equal(h.audios[0].paused, false);
});

test("a relay title received during buffering prevents redundant periodic polling", async () => {
  const h = mediaHarness();
  await h.evaluate("play({kind:'station',url:'https://radio.test/live',title:'Station'})");
  h.evaluate("onStreamTitle({relayUrl: mediaLoad?.relayUrl, url:'https://radio.test/live',title:'Current'}); startMetadata(player.source, {bitrate:'128'})");
  assert.equal(h.evaluate("player.metaTimer"), null);
  assert.equal(h.el("#np-track").textContent, "Current");
  assert.equal(h.el("#np-meta").textContent, "128 kbps");
});

const png = "data:image/png;base64,aW1hZ2U=";
function artHarness(invoke, options = {}) {
  const h = mediaHarness({ invoke, ...options });
  h.context.Image = class {
    naturalWidth = 640;
    naturalHeight = 320;
    async decode() { if (this.src.includes("Y29ycnVwdA==")) throw new Error("Corrupt image"); }
  };
  const create = h.document.createElement;
  h.document.createElement = tag => tag === "canvas" ? {
    getContext: () => ({ drawImage() {} }), toDataURL: () => png,
  } : create(tag);
  h.evaluate("state.stations=[{id:'saved',name:'Station',url:'https://radio.test/live',logo:'https://art.test/dead.png'}]; player.source={kind:'station',stationId:'saved',title:'Station',url:'https://radio.test/live',logo:'https://art.test/dead.png'}; showNowPlaying('Station','', ''); player.resolved='https://radio.test/resolved'");
  return h;
}

test("dead saved artwork falls back using stream identity and saves only decoded artwork", async () => {
  const h = artHarness((command) => {
    if (command === "station_logo") throw new Error("HTTP 404");
    if (command === "station_art") return { url: "https://art.test/good.png", picture: png };
  });
  await h.evaluate("setOrbArt(player.source)");
  await h.evaluate("stationSaveTail");
  const args = h.calls.find(c => c.command === "station_art").args;
  assert.equal(args.url, "https://radio.test/live");
  assert.equal(args.resolvedUrl, "https://radio.test/resolved");
  assert.deepEqual([...args.excludedUrls], ["https://art.test/dead.png"]);
  assert.equal(h.evaluate("state.stations[0].logo"), "https://art.test/good.png");
  assert.equal(h.context.navigator.mediaSession.metadata.artwork[0].src, png);
});

test("a corrupt candidate is excluded before trying the next matching logo", async () => {
  let attempt = 0;
  const h = artHarness(command => {
    if (command === "station_logo") return "data:image/png;base64,Y29ycnVwdA==";
    if (command === "station_art") return ++attempt === 1
      ? { url: "https://art.test/corrupt.png", picture: "data:image/png;base64,Y29ycnVwdA==" }
      : { url: "https://art.test/good.png", picture: png };
  });
  await h.evaluate("setOrbArt(player.source)");
  await h.evaluate("stationSaveTail");
  assert.equal(h.evaluate("state.stations[0].logo"), "https://art.test/good.png");
  assert.equal(attempt, 2);
  const last = h.calls.filter(c => c.command === "station_art").at(-1);
  assert.deepEqual([...last.args.excludedUrls], ["https://art.test/dead.png", "https://art.test/corrupt.png"]);
});

test("late relay resolution retries artwork after a negative lookup and keeps it on the next reconnect", async () => {
  const h = artHarness((command, args) => {
    if (command !== "station_art") return;
    return args.resolvedUrl === "https://cdn.test/reachable"
      ? { url: "https://art.test/good.png", picture: png } : null;
  });
  await h.evaluate("play({kind:'station',url:'https://radio.test/listen',title:'Station'})");
  await flush();
  assert.equal(h.evaluate("player.artwork"), null);
  assert.equal(h.evaluate("orbArtMisses.size"), 1);
  h.evaluate(`onRelaySource({relayUrl:mediaLoad.relayUrl, connectionId:1,
    url:'https://cdn.test/reachable', candidateUrl:'https://cdn.test/reachable'})`);
  await flush();
  assert.equal(h.evaluate("player.artwork"), png);
  h.evaluate(`onRelaySource({relayUrl:mediaLoad.relayUrl, connectionId:2, url:'https://cdn.test/later'})`);
  assert.equal(h.evaluate("player.artwork"), png);
  assert.deepEqual(h.calls.filter(call => call.command === "station_art").map(call => call.args.resolvedUrl),
    [null, "https://cdn.test/reachable"]);
});

test("retrying a failed route loads artwork using the newly resolved stream", async () => {
  let probes = 0;
  const h = artHarness((command, args) => {
    if (command === "probe_stream" && !args.wantTitle) {
      return { url: ++probes === 1 ? "https://cdn.test/initial" : "https://cdn.test/recovered",
        relayUrl: "http://127.0.0.1/relay/" + probes, hasAlternates: true };
    }
    if (command === "station_art") return args.resolvedUrl.endsWith("/recovered")
      ? { url: "https://art.test/good.png", picture: png } : null;
  });
  await h.evaluate("play({kind:'station',url:'https://radio.test/listen',title:'Station'})");
  await flush();
  assert.equal(h.evaluate("player.artwork"), null);
  await h.audios[0].dispatch("ended");
  await h.fireTimer(h.evaluate("player.retryTimer"));
  await flush();
  assert.equal(h.evaluate("player.resolved"), "https://cdn.test/recovered");
  assert.equal(h.evaluate("player.artwork"), png);
});

test("late artwork rewrites the first Recent snapshot and survives saving the history row", async () => {
  const pending = deferred();
  const recovered = "https://art.test/recovered.png";
  const candidate = "https://art.test/discarded.png";
  const h = artHarness((command) => {
    if (command === "station_logo") throw { message: "Gone", retryable: false };
    if (command === "station_art") return pending.promise;
  });
  h.context.candidate = candidate;
  h.evaluate("state.stations=[]; previewBrowse({name:'Directory Radio',url:'https://radio.test/listen',favicon:candidate})");
  await flush();
  h.audios[0].readyState = 3;
  h.audios[0].currentTime = 1;
  await h.audios[0].dispatch("timeupdate");
  await h.evaluate("flushSettings()");
  const firstSnapshot = h.calls.findLast(call => call.command === "save_settings");
  assert.equal(firstSnapshot.args.settings.recentStations[0].logo, "");
  assert.deepEqual([...firstSnapshot.args.settings.recentStations[0].artworkUrls], [candidate]);
  const id = h.evaluate("recentStations()[0].id");
  pending.resolve({ url: recovered, picture: png });
  await flush();
  await h.evaluate("flushSettings()");
  const laterSnapshot = h.calls.findLast(call => call.command === "save_settings");
  assert.equal(firstSnapshot.args.settings.recentStations[0].logo, "");
  assert.equal(laterSnapshot.args.settings.recentStations[0].id, id);
  assert.equal(laterSnapshot.args.settings.recentStations[0].logo, recovered);
  await h.evaluate("saveRecentStation(recentStations()[0])");
  const save = h.calls.findLast(call => call.command === "save_stations");
  assert.equal(save.args.stations[0].logo, recovered);
  assert.equal(save.args.stations[0].recentId, id);
});

test("art that finishes during a Recent promotion follows the accepted add into storage", async () => {
  const pending = deferred();
  const saving = deferred();
  const logo = "https://art.test/late.png";
  let writes = 0;
  const h = artHarness((command) => {
    if (command === "station_art") return pending.promise;
    if (command === "save_stations" && ++writes === 1) return saving.promise;
  });
  await h.evaluate("state.stations=[]; play({kind:'station',url:'https://radio.test/new',title:'Station'})");
  h.audios[0].readyState = 3;
  h.audios[0].currentTime = 1;
  await h.audios[0].dispatch("timeupdate");
  const save = h.evaluate("saveRecentStation(recentStations()[0])");
  await flush();
  assert.equal(writes, 1);
  assert.equal(h.calls.find(call => call.command === "save_stations").args.stations[0].logo, "");
  pending.resolve({ url: logo, picture: png });
  await flush();
  saving.resolve();
  await save;
  await h.evaluate("stationSaveTail");
  assert.equal(writes, 2);
  assert.equal(h.calls.findLast(call => call.command === "save_stations").args.stations[0].logo, logo);
  assert.equal(h.evaluate("state.stations[0].logo"), logo);
});

test("a station alarm starts with the saved station ID and logo from the fired snapshot", async () => {
  const h = artHarness(command => command === "station_logo" ? png : undefined);
  h.evaluate(`onAlarmFire({occurrenceId:'1', alarmId:'alarm', label:'Wake', kind:'station', trigger:'scheduled',
    hour:8, minute:0, url:'https://radio.test/live', stationId:'saved', title:'Station',
    logo:'https://art.test/sample.png', snoozeMins:5, volume:0.8})`);
  await flush();
  assert.equal(h.evaluate("player.source.stationId"), "saved");
  assert.equal(h.evaluate("player.artwork"), png);
  const logo = h.calls.find(call => call.command === "station_logo");
  assert.equal(logo.args.url, "https://art.test/sample.png");
  assert.equal(h.calls.some(call => call.command === "station_art"), false);
});

test("the orb fits the entire wide wordmark inside its square texture", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../src/orb3d.js"), "utf8");
  const setup = source.match(/^const LOGO_(?:SIZE|BACKING) = .*;$/gm).join("\n");
  const fixture = source.match(/^function logoCanvas\(image\) \{[\s\S]+?^\}/m)[0];
  const calls = [];
  const canvas = { getContext: () => ({
    fillRect: (...args) => calls.push(args),
    drawImage: (image, ...args) => calls.push(args),
  }) };
  vm.runInNewContext(setup + "\n" + fixture + "\nlogoCanvas({ width: 1024, height: 256 });",
    { document: { createElement: () => canvas } });
  assert.equal(canvas.width, 128);
  assert.equal(canvas.height, 128);
  assert.deepEqual(calls, [[0, 0, 128, 128], [0, 48, 128, 32]]);
});

test("the current shuffle track supplies orb and system media artwork", async () => {
  const h = artHarness((command, args) => {
    if (command === "random_track") return { path: "/music/song.flac", name: "Song.flac", total: 3 };
    if (command === "track_artwork") return args.path === "/music/song.flac" ? png : null;
  });
  h.context.window.aerowaveOrb = { ok: true, setImage: picture => { h.lastArt = picture; } };
  await h.evaluate("playRandomFromFolder('/music')");
  await flush();
  await flush();
  assert.equal(h.calls.find(c => c.command === "track_artwork").args.path, "/music/song.flac");
  assert.equal(h.evaluate("player.source.path"), "/music/song.flac");
  assert.equal(h.evaluate("player.artwork"), png);
  assert.equal(h.lastArt, png);
  assert.equal(h.context.navigator.mediaSession.metadata.artwork[0].src, png);
});

test("track artwork extraction does not hold up local playback", async () => {
  const artwork = deferred();
  const h = artHarness(command => command === "track_artwork" ? artwork.promise : undefined);
  let finished = false;
  const playback = h.evaluate("play({kind:'folder',path:'/music/slow.flac',url:'asset://slow.flac',title:'Slow'})")
    .then(() => { finished = true; });
  await flush();
  await flush();
  assert.equal(finished, true);
  assert.equal(h.audios[0].paused, false);
  assert.equal(h.calls.some(c => c.command === "track_artwork"), true);
  artwork.resolve(null);
  await playback;
});

for (const replacement of ["track", "stop", "station"]) {
  test(`late track artwork cannot replace a newer ${replacement}`, async () => {
    const oldArtwork = deferred();
    const h = artHarness((command, args) => {
      if (command === "track_artwork" && args.path === "/music/old.flac") return oldArtwork.promise;
      if (command === "track_artwork") return null;
    });
    h.evaluate("player.source={kind:'folder',path:'/music/old.flac',title:'Old'}");
    const pending = h.evaluate("setOrbArt(player.source)");
    if (replacement === "track") {
      await h.evaluate("player.source={kind:'folder',path:'/music/new.flac',title:'New'}; setOrbArt(player.source)");
    } else if (replacement === "stop") {
      h.evaluate("stopPlayback(true)");
    } else {
      h.evaluate("player.source={kind:'station',url:'https://radio.test/new',title:'New'}; setOrbArt(player.source); showOrbArt(player.source,'station-cover')");
    }
    oldArtwork.resolve(png);
    await pending;
    await flush();
    assert.equal(h.evaluate("player.artwork"), replacement === "station" ? "station-cover" : null);
  });
}

test("a track switch during image decoding discards the decoded result", async () => {
  const decode = deferred();
  let decodeStarted = false;
  const h = artHarness((command, args) => command === "track_artwork" && args.path === "/music/old.flac" ? png : null);
  h.context.Image = class {
    naturalWidth = 640;
    naturalHeight = 320;
    decode() { decodeStarted = true; return decode.promise; }
  };
  h.evaluate("player.source={kind:'folder',path:'/music/old.flac',title:'Old'}");
  const pending = h.evaluate("setOrbArt(player.source)");
  await flush();
  assert.equal(decodeStarted, true);
  await h.evaluate("player.source={kind:'folder',path:'/music/new.flac',title:'New'}; setOrbArt(player.source)");
  decode.resolve();
  await pending;
  assert.equal(h.evaluate("player.artwork"), null);
  assert.equal(h.evaluate("trackArt.size"), 0);
});

for (const [name, embedded] of [["missing", null], ["corrupt", "data:image/png;base64,Y29ycnVwdA=="]]) {
  test(`${name} embedded artwork clears the previous cover and media metadata`, async () => {
    const h = artHarness(command => command === "track_artwork" ? embedded : undefined);
    h.context.window.aerowaveOrb = { ok: true, setImage: picture => { h.lastArt = picture; } };
    h.evaluate(`showOrbArt(player.source, ${JSON.stringify(png)}); player.source={kind:'folder',path:'/music/plain.mp3',title:'Plain'}`);
    await h.evaluate("setOrbArt(player.source)");
    assert.equal(h.evaluate("player.artwork"), null);
    assert.equal(h.lastArt, null);
    assert.equal(h.context.navigator.mediaSession.metadata.artwork.length, 0);
  });
}

test("track art accepts the backend limit without raising the station logo limit", async () => {
  const large = "data:image/png;base64," + "A".repeat(710000);
  const h = artHarness(command => command === "track_artwork" ? large : undefined);
  h.context.large = large;
  await assert.rejects(h.evaluate("decodedOrbArt(large)"), /Invalid station artwork/);
  h.evaluate("player.source={kind:'folder',path:'/music/cover.flac',title:'Cover'}");
  await h.evaluate("setOrbArt(player.source)");
  assert.equal(h.evaluate("player.artwork"), png);
});

test("decoded track artwork cache stays bounded", async () => {
  const h = artHarness(command => command === "track_artwork" ? png : undefined);
  for (let i = 0; i < 9; i++) {
    h.context.trackIndex = i;
    await h.evaluate("player.source={kind:'folder',path:`/music/${trackIndex}.flac`,title:String(trackIndex)}; setOrbArt(player.source)");
  }
  assert.equal(h.evaluate("trackArt.size"), 8);
  assert.equal(h.evaluate("trackArt.has(JSON.stringify(['folder','/music/0.flac']))"), false);
});

test("Android content URI tracks do not call the desktop artwork extractor", async () => {
  const h = artHarness(command => {
    if (command === "track_artwork") throw new Error("desktop command must not run");
  }, { navigator: { userAgent: "Android" } });
  h.evaluate(`showOrbArt(player.source, ${JSON.stringify(png)}); player.source={kind:'folder',path:'content://provider/song',title:'Song'}`);
  await h.evaluate("setOrbArt(player.source)");
  assert.equal(h.calls.some(c => c.command === "track_artwork"), false);
  assert.equal(h.evaluate("player.artwork"), null);
});

test("temporary art failure retries while playing and can recover", async () => {
  let attempt = 0;
  const h = artHarness(command => {
    if (command === "station_art") {
      if (++attempt === 1) throw new Error("temporary outage");
      return { url: "https://art.test/good.png", picture: png };
    }
  });
  h.evaluate("player.source.logo=''; state.stations[0].logo=''");
  await h.evaluate("setOrbArt(player.source)");
  const retry = [...h.timers].find(([, timer]) => timer.ms === 15000)[0];
  await h.fireTimer(retry);
  await flush();
  assert.equal(attempt, 2);
  assert.equal(h.evaluate("player.artwork"), png);
});

test("permanent saved-logo failure is cached while temporary failure is retried", async () => {
  for (const retryable of [false, true]) {
    const h = artHarness(command => {
      if (command === "station_logo") throw { message: "HTTP failure", retryable };
      if (command === "station_art") return null;
    });
    await h.evaluate("setOrbArt(player.source)");
    assert.equal(h.evaluate("orbArtMisses.size"), retryable ? 0 : 1);
    assert.equal([...h.timers.values()].some(timer => timer.ms === 15000), retryable);
  }
});

test("a quiet stop clears artwork and cancels pending artwork retries", async () => {
  const h = artHarness(command => {
    if (command === "station_logo") throw { message: "Unavailable", retryable: true };
    if (command === "station_art") return null;
  });
  h.context.window.aerowaveOrb = { ok: true, setImage: picture => { h.lastArt = picture; } };
  await h.evaluate("setOrbArt(player.source)");
  const retry = h.evaluate("orbArtTimer");
  h.evaluate(`showOrbArt(player.source, ${JSON.stringify(png)}); stopPlayback(true)`);
  assert.equal(h.lastArt, null);
  assert.equal(h.evaluate("player.artwork"), null);
  assert.equal(h.evaluate("orbArtTimer"), null);
  assert.equal(h.timers.has(retry), false);
});

test("Android restoration reuses the saved logo and updates native artwork", async () => {
  const h = artHarness(command => command === "station_logo" ? png : undefined,
    { navigator: { userAgent: "Android" } });
  h.evaluate("restoreAndroidSource({status:'playing',generation:4,stationId:'saved',sourceUrl:'https://radio.test/resolved',title:'Station'})");
  await flush();
  assert.equal(h.evaluate("player.source.logo"), "https://art.test/dead.png");
  assert.equal(h.calls.filter(c => c.command === "station_logo").length, 1);
  assert.equal(h.calls.filter(c => c.command === "station_art").length, 0);
  const call = h.calls.find(c => c.command.endsWith("|update_artwork"));
  assert.equal(call.args.payload.generation, 4);
  assert.equal(call.args.payload.sourceUrl, "https://radio.test/resolved");
  assert.equal(call.args.payload.artworkDataUrl, png);
});

test("a late artwork response cannot overwrite a station edit or a newer source", async () => {
  const art = deferred();
  const h = artHarness(command => command === "station_logo" ? art.promise : undefined);
  const pending = h.evaluate("setOrbArt(player.source)");
  h.evaluate("state.stations[0].url='https://radio.test/new'; state.stations[0].logo=''; player.source={kind:'station',url:'https://radio.test/new',title:'New'}; setOrbArt(null)");
  art.resolve(png);
  await pending;
  assert.equal(h.evaluate("state.stations[0].logo"), "");
  assert.equal(h.evaluate("player.artwork"), null);
});

test("changing a saved stream persists the new URL and clears its derived logo and HLS hint", async () => {
  const h = artHarness((command) => command === "save_stations" ? null : undefined);
  h.evaluate("wire(); openStationEditor(state.stations[0]); editingStation.hls=true");
  h.el("#st-name").value = "New station";
  h.el("#st-url").value = "https://radio.test/new";
  await h.el("#station-editor").dispatch("submit");
  const writes = h.calls.filter(({ command }) => command === "save_stations");
  assert.deepEqual(writes.map(({ args }) => {
    const { id, url, logo, hls } = args.stations.find((station) => station.id === "saved");
    return { id, url, logo, hls };
  }), [{ id: "saved", url: "https://radio.test/new", logo: "", hls: false }]);
  assert.equal(h.evaluate("state.stations[0].logo"), "");
  assert.equal(h.evaluate("state.stations[0].hls"), false);
});

test("Android native null titles clear old display text and preference changes are session-scoped", async () => {
  const h = createHarness({ navigator: { userAgent: "Android" } });
  h.evaluate("restoreAndroidSource({status:'playing',generation:4,sourceUrl:'https://radio.test/live',title:'Station',trackTitle:'Old'})");
  h.evaluate("applyAndroidPlaybackState({status:'playing',generation:4,trackTitle:null})");
  assert.equal(h.el("#np-track").textContent, "");
  h.evaluate("state.settings.showMetadata=false; refreshMetadataPreference()");
  const call = h.calls.find(c => c.command.endsWith("|set_metadata_enabled"));
  assert.equal(call.args.payload.generation, 4);
  assert.equal(call.args.payload.enabled, false);
});

test("Linux publishes cover art through the relay and retires it on stop", async () => {
  const url = "http://127.0.0.1:34567/art/0123456789abcdef0123456789abcdef";
  const h = artHarness((command, args) => command === "media_artwork_url" && args.picture ? url : undefined,
    { navigator: { userAgent: "Linux", mediaSession: {} } });
  h.context.cover = png;
  h.evaluate("showOrbArt(player.source, cover)");
  await flush();
  assert.equal(h.context.window.aerowaveOrbArt, png);
  assert.equal(h.context.navigator.mediaSession.metadata.artwork[0].src, url);
  h.evaluate("setTrackTitle('Next song')");
  assert.equal(h.context.navigator.mediaSession.metadata.title, "Next song");
  assert.equal(h.context.navigator.mediaSession.metadata.artwork[0].src, url);
  assert.equal(h.calls.filter(call => call.command === "media_artwork_url").length, 1);
  h.evaluate("stopPlayback(true)");
  await flush();
  assert.equal(h.context.navigator.mediaSession.metadata, null);
  assert.deepEqual(h.calls.filter(call => call.command === "media_artwork_url")
    .map(call => call.args.picture), [png, null]);
});

test("Linux ignores an old artwork reply for the same playback source", async () => {
  const oldCover = deferred();
  const newCover = deferred();
  const replacement = "data:image/png;base64,bmV3";
  const h = artHarness((command, args) => command === "media_artwork_url"
    ? (args.picture === png ? oldCover.promise : newCover.promise) : undefined,
    { navigator: { userAgent: "Linux", mediaSession: {} } });
  h.context.cover = png;
  h.context.replacement = replacement;
  h.evaluate("showOrbArt(player.source, cover)");
  await flush();
  h.evaluate("showOrbArt(player.source, replacement)");
  oldCover.resolve("http://127.0.0.1:34567/art/11111111111111111111111111111111");
  await flush();
  assert.equal(h.context.navigator.mediaSession.metadata.artwork.length, 0);
  assert.deepEqual(h.calls.filter(call => call.command === "media_artwork_url")
    .map(call => call.args.picture), [png, replacement]);
  const url = "http://127.0.0.1:34567/art/22222222222222222222222222222222";
  newCover.resolve(url);
  await flush();
  assert.equal(h.context.navigator.mediaSession.metadata.artwork[0].src, url);
});

const test = require("node:test");
const assert = require("node:assert/strict");
const { createHarness, deferred, flush } = require("./frontend-harness.cjs");

function folderHarness(pick) {
  return createHarness({ invoke: (command) => command === "random_track" ? pick.promise : undefined });
}

test("muting while a station connects controls the volume when audio starts", async () => {
  const probe = deferred();
  const volumes = [];
  const h = createHarness({
    invoke: command => command === "probe_stream" ? probe.promise : undefined,
    onPlay: audio => volumes.push(audio.volume),
  });
  h.evaluate("wire(); state.settings.volume = 0.8");
  const starting = h.evaluate("play({ kind: 'station', url: 'https://radio.test/live', title: 'Live' })");
  h.el("#volume").value = 0;
  await h.el("#volume").dispatch("input");
  probe.resolve({ url: "https://radio.test/live", hls: false });
  await starting;
  assert.deepEqual(volumes, [0]);
});

test("an HLS retry after a failed initial probe starts muted at a saved zero volume", async () => {
  let probes = 0;
  const volumes = [];
  const h = createHarness({
    invoke: command => command === "probe_stream" ? (++probes === 1
      ? Promise.reject(new Error("initial timeout"))
      : { url: "https://radio.test/live.m3u8", hls: true }) : undefined,
    onPlay: audio => volumes.push(audio.volume),
  });
  h.evaluate("state.settings.volume = 0");
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/radio.m3u8', title: 'Radio' })");
  assert.deepEqual(volumes, []);
  await fireRetry(h);
  assert.equal(h.evaluate("player.hls"), true);
  assert.deepEqual(volumes, [0]);
});

test("the volume slider overrides an alarm fade before audio begins", async () => {
  const pending = deferred();
  const h = createHarness({ onPlay: () => pending.promise });
  h.evaluate("wire()");
  const starting = h.evaluate("play({ kind: 'station', url: 'https://radio.test/live', title: 'Radio' }, { volume: 0.8, fadeSecs: 20 })");
  await flush();
  assert.equal(h.audios[0].volume, 0.02);
  h.el("#volume").value = 0;
  await h.el("#volume").dispatch("input");
  pending.resolve();
  await starting;
  assert.equal(h.audios[0].volume, 0);
  assert.equal(h.evaluate("player.fadeTimer"), null);
});

test("a station retry during the final sleep fade retains the faded volume", async () => {
  let probeAttempts = 0;
  let now = 0;
  const volumes = [];
  const h = createHarness({
    performance: { now: () => now },
    invoke: (command, args) => command === "probe_stream" && args.url.endsWith(".m3u8")
      ? (++probeAttempts === 1 ? Promise.reject(new Error("initial timeout")) : { url: args.url, hls: true })
      : undefined,
    onPlay: audio => volumes.push(audio.volume),
  });
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/old', title: 'Old' })");
  h.evaluate(`applySleepSnapshot({ revision: 1, timer: {minutes: 15, action: 'stop',
    remainingMs: 10000, executeAtMs: null} })`);
  now = 5000;
  await h.fireTimer(h.evaluate("player.fadeTimer"));
  const faded = h.audios[0].volume;
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/new.m3u8', title: 'New' })");
  await fireRetry(h);
  assert.deepEqual(volumes, [0.8, faded]);
  assert.ok(h.evaluate("player.fadeTimer"));
  now = 8000;
  await h.fireTimer(h.evaluate("player.fadeTimer"));
  assert.ok(h.audios[0].volume < faded);
});

test("Pause cancels a scheduled station reconnect and Resume rejoins the station", async () => {
  let plays = 0;
  const h = createHarness({
    onPlay: () => { plays++; },
    onPause: audio => { void audio.dispatch("pause"); },
  });
  await h.evaluate("play({kind:'station',url:'https://radio.test/live',title:'Live'})");
  await h.audios[0].dispatch("playing");
  h.evaluate("failure('network dropped')");
  const retryId = h.evaluate("player.retryTimer");
  const queuedRetry = h.timers.get(retryId).fn;
  h.evaluate("pausePlayback()");

  assert.equal(h.timers.has(retryId), false);
  await queuedRetry();
  assert.equal(plays, 1);
  assert.equal(h.audios[0].paused, true);
  assert.equal(h.evaluate("player.paused"), true);
  assert.equal(h.el("#statusline").textContent, "Paused");

  await h.evaluate("resumePlayback()");
  await flush();
  assert.equal(plays, 2);
  assert.equal(h.audios[0].paused, false);
  assert.equal(h.evaluate("player.paused"), false);
  assert.equal(h.evaluate("player.source.url"), "https://radio.test/live");
});

for (const stage of ["probe", "relay", "HLS session"]) {
  for (const rejects of [false, true]) {
    test(`Pause discards an awaited reconnect ${stage} ${rejects ? "failure" : "reply"}`, async () => {
      const pending = deferred();
      let probes = 0, routes = 0, sessions = 0, plays = 0;
      const h = createHarness({
        onPlay: () => { plays++; },
        invoke: (command) => {
          if (stage === "probe" && command === "probe_stream") {
            return ++probes === 1 ? Promise.reject(new Error("initial timeout")) : pending.promise;
          }
          if (stage === "relay" && command === "relay_url" && ++routes === 2) return pending.promise;
          if (stage === "HLS session" && command === "hls_session" && ++sessions === 2) return pending.promise;
          return undefined;
        },
      });
      h.evaluate("state.settings.showMetadata=false");
      await h.evaluate(`play({kind:'station',url:'https://radio.test/live',title:'Live',hls:${stage === "HLS session"}})`);
      h.evaluate(stage === "probe" ? "failure('first drop'); failure('second drop')" : "failure('network dropped')");
      const retry = h.fireTimer(h.evaluate("player.retryTimer"));
      await flush();
      h.evaluate("pausePlayback()");
      if (rejects) pending.reject(new Error("late connection failure"));
      else pending.resolve(stage === "probe" ? { url: "https://radio.test/resolved", hls: false }
        : stage === "relay" ? "http://127.0.0.1/relay/reconnected" : "http://hls.localhost/late-session");
      await retry;
      await flush();

      assert.equal(plays, 1);
      assert.equal(h.audios[0].paused, true);
      assert.equal(h.evaluate("player.paused"), true);
      assert.equal(h.evaluate("player.retryTimer"), null);
      assert.equal(h.calls.some(({ command }) => command === "backup_track"), false);
      assert.equal(h.el("#statusline").textContent, "Paused");
      if (stage === "HLS session") {
        assert.equal(h.hlsInstances.length, 1);
        if (!rejects) assert.ok(h.calls.some(({ command, args }) => command === "hls_close" && args.session === "late-session"));
      }
    });
  }
}

test("a reconnect play rejection after Pause cannot schedule another attempt", async () => {
  const pending = deferred();
  let plays = 0;
  const h = createHarness({ onPlay: () => ++plays === 2 ? pending.promise : undefined });
  await h.evaluate("play({kind:'station',url:'https://radio.test/live',title:'Live'})");
  h.evaluate("failure('network dropped')");
  await h.fireTimer(h.evaluate("player.retryTimer"));
  h.evaluate("pausePlayback()");
  pending.reject(new Error("decoder failed after pause"));
  await flush();

  assert.equal(h.evaluate("player.retryTimer"), null);
  assert.equal(h.audios[0].paused, true);
  assert.equal(h.el("#statusline").textContent, "Paused");
});

test("late media errors cannot reconnect or start direct fallback while a station is paused", async () => {
  let plays = 0;
  const h = createHarness({ onPlay: () => { plays++; } });
  await h.evaluate("play({kind:'station',url:'https://radio.test/live',title:'Live'})");
  h.evaluate("pausePlayback()");
  for (const code of [2, 4]) {
    h.audios[0].error = { code };
    await h.audios[0].dispatch("error");
    await flush();
  }
  assert.equal(plays, 1);
  assert.equal(h.audios[0].paused, true);
  assert.equal(h.evaluate("player.retryTimer"), null);
  assert.equal(h.calls.some(({ command }) => command === "backup_track"), false);
  assert.equal(h.el("#statusline").textContent, "Paused");
});

test("brief reconnects consume the retry budget before backup takes over", async () => {
  const h = createHarness();
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/live', title: 'Flaky' })");
  for (let attempt = 1; attempt <= 4; attempt++) {
    await h.audios[0].dispatch("playing");
    h.evaluate("failure('network dropped')");
    assert.equal(h.evaluate("player.retries"), attempt);
    assert.equal(h.evaluate("lastMediaTime"), 0);
    await h.fireTimer(h.evaluate("player.retryTimer"));
    await flush();
  }
  await h.audios[0].dispatch("playing");
  h.evaluate("failure('network dropped')");
  await flush();
  assert.equal(h.calls.filter(({ command }) => command === "backup_track").length, 1);
});

test("terminal station failure retains the broadcaster error after the relay retries", async () => {
  const h = createHarness({
    invoke: command => {
      if (command === "probe_stream") throw new Error("HTTP 403 Forbidden from the broadcaster");
      if (command === "backup_track") throw new Error("Choose a backup folder in Settings");
    },
    onPlay: () => Promise.reject(Object.assign(new Error("No supported source"), { name: "NotSupportedError" })),
  });
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/live', title: 'Blocked station' })");
  for (let attempt = 0; attempt < 4; attempt++) {
    await h.fireTimer(h.evaluate("player.retryTimer"));
    await flush();
  }
  assert.equal(h.el("#statusline").textContent, "Station unavailable");
  assert.match(h.el("#np-track").textContent, /HTTP 403 Forbidden/);
  assert.equal(h.calls.filter(({ command }) => command === "relay_url").length, 5);
});

test("decoded playback discards an earlier informational probe error", async () => {
  const h = createHarness({
    invoke: command => {
      if (command === "probe_stream") throw new Error("initial probe failed");
      if (command === "backup_track") throw new Error("Choose a backup folder in Settings");
    },
  });
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/live', title: 'Recovered station' })");
  h.evaluate("failure('connection lost after playback', { fatal: true })");
  await flush();
  assert.match(h.el("#np-track").textContent, /connection lost after playback/);
});

test("sustained decoded progress restores the reconnect budget", async () => {
  const h = createHarness();
  h.evaluate("globalThis.testNow = 1000; Date.now = () => testNow");
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/live', title: 'Recovering' })");
  h.evaluate("failure('network dropped')");
  await h.fireTimer(h.evaluate("player.retryTimer"));
  await flush();
  await h.audios[0].dispatch("playing");
  h.audios[0].readyState = 3;
  h.audios[0].currentTime = 1;
  await h.audios[0].dispatch("timeupdate");
  assert.equal(h.evaluate("player.retries"), 1);
  h.evaluate("testNow = 16001");
  h.audios[0].currentTime = 2;
  await h.audios[0].dispatch("timeupdate");
  assert.equal(h.evaluate("player.retries"), 1);
  for (let second = 3; second <= 15; second++) {
    h.audios[0].currentTime = second;
    await h.audios[0].dispatch("timeupdate");
  }
  assert.equal(h.evaluate("player.retries"), 0);
  h.evaluate("failure('another network drop')");
  assert.equal(h.evaluate("player.retries"), 1);
});

test("a recovered relay load starts metadata polling after its initial play failed", async () => {
  let plays = 0;
  const h = createHarness({
    onPlay: () => { if (++plays === 1) throw new Error("temporary decoder failure"); },
    invoke: (command, args) => command === "probe_stream" && args.wantTitle
      ? { url: args.url, hls: false, title: "Recovered song" } : undefined,
  });
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/live', title: 'Live' })");
  await h.fireTimer(h.evaluate("player.retryTimer"));
  await flush();
  assert.equal(plays, 2);
  assert.equal(h.evaluate("!!player.metaTimer"), true);
  assert.equal(h.calls.filter(({ command, args }) => command === "probe_stream" && args.wantTitle).length, 1);
  assert.equal(h.el("#np-track").textContent, "Recovered song");
});

test("a direct fallback starts metadata polling after the relayed load failed", async () => {
  const firstPlay = deferred();
  let plays = 0;
  const h = createHarness({
    onPlay: () => ++plays === 1 ? firstPlay.promise : undefined,
    invoke: (command, args) => command === "probe_stream"
      ? { url: args.url, hls: false, directFallbackAllowed: true, title: args.wantTitle ? "Recovered song" : null } : undefined,
  });
  const first = h.evaluate("play({ kind: 'station', url: 'http://192.168.1.22/live', title: 'Live' })");
  await flush();
  h.audios[0].error = { code: 4 };
  await h.audios[0].dispatch("error");
  firstPlay.reject(Object.assign(new Error("interrupted by a new load request"), { name: "AbortError" }));
  await first;
  await flush();
  assert.equal(plays, 2);
  assert.equal(h.audios[0].src, "http://192.168.1.22/live");
  assert.equal(h.evaluate("!!player.metaTimer"), true);
  assert.equal(h.calls.filter(({ command, args }) => command === "probe_stream" && args.wantTitle).length, 1);
  assert.equal(h.el("#np-track").textContent, "Recovered song");
});

test("a station alarm fades in after a successful LAN direct fallback", async () => {
  let attempts = 0;
  const h = createHarness({
    onPlay: () => attempts++ === 0 ? Promise.reject(Object.assign(new Error("relay failed"), { name: "NotSupportedError" })) : undefined,
    invoke: (command, args) => command === "probe_stream"
      ? { url: args.url, hls: false, directFallbackAllowed: true } : undefined,
  });
  h.evaluate("onAlarmFire({alarmId:'wake',occurrenceId:'1',kind:'station',url:'http://192.168.1.22/live',title:'Radio',volume:0.9,fadeSecs:5,snoozeMins:5})");
  await flush();
  assert.equal(h.audios[0].src, "http://192.168.1.22/live");
  h.audios[0].readyState = 4;
  h.audios[0].currentTime = 1;
  await h.audios[0].dispatch("timeupdate");
  assert.ok(h.evaluate("player.fadeTimer"), "the advancing direct stream must fade in");
  h.evaluate("const afterFade = Date.now() + 6000; Date.now = () => afterFade;");
  await h.fireTimer(h.evaluate("player.fadeTimer"));
  assert.equal(h.audios[0].volume, 0.9);
});

for (const started of [false, true]) {
  test(`ordinary radio reconnects when audio ${started ? "stops advancing" : "never starts"} without a media error`, async () => {
    const pending = deferred();
    let elapsed = 0;
    const h = createHarness({
      onPlay: () => started ? undefined : pending.promise,
      performance: { now: () => elapsed },
    });
    h.evaluate("state.settings.showMetadata = false; let wallClock = 0; Date.now = () => wallClock");
    const play = h.evaluate("play({ kind: 'station', url: 'https://radio.test/live', title: 'Radio' })");
    await flush();
    h.evaluate("wallClock = 600_000");
    await h.fireTimer(h.evaluate("mediaLoad.progressWatchdog"));
    assert.equal(h.evaluate("player.retries"), 0);
    if (started) {
      await h.audios[0].dispatch("playing");
      h.audios[0].readyState = 4;
      h.audios[0].currentTime = 3;
      elapsed = 29_000;
      await h.audios[0].dispatch("timeupdate");
      elapsed = 32_000;
      for (const id of [...h.timers.keys()]) await h.fireTimer(id);
      assert.equal(h.evaluate("player.retries"), 0);
    }
    await h.audios[0].dispatch("waiting");
    h.evaluate("wallClock = -600_000");
    elapsed = 120_000;
    for (const id of [...h.timers.keys()]) await h.fireTimer(id);
    assert.equal(h.evaluate("player.retries"), 1);
    assert.equal(h.audios[0].paused, true);
    assert.match(h.el("#statusline").textContent, /Reconnecting/);
    pending.resolve();
    await play;
  });
}

test("ordinary playback and editor TEST use the exact prepared mount without resolving twice", async () => {
  const submitted = "http://listener:secret@192.168.1.22/listen";
  const resolved = "http://listener:secret@192.168.1.22/live";
  const playing = "http://127.0.0.1/active";
  const testing = "http://127.0.0.1/quiet";
  const h = createHarness({ invoke: (command, args) => command === "probe_stream"
    ? { url: resolved, hls: false, directFallbackAllowed: true, relayUrl: args.quiet ? testing : playing } : undefined });
  h.context.submitted = submitted;
  await h.evaluate("play({ kind: 'station', url: submitted, title: 'Radio' })");
  const playbackRoute = h.calls.find(call => call.command === "probe_stream");
  assert.equal(playbackRoute.args.url, submitted);
  assert.equal(playbackRoute.args.prepareRelay, true);
  assert.notEqual(playbackRoute.args.quiet, true);
  assert.equal(h.audios[0].src, playing);
  h.evaluate("onStreamTitle({relayUrl: mediaLoad?.relayUrl,  url: submitted, title: 'Current song' })");
  assert.equal(h.el("#np-track").textContent, "Current song");

  h.evaluate("wire()");
  h.el("#st-url").value = submitted;
  const testPending = h.el("#st-test").dispatch("click");
  await flush();
  const testRoute = h.calls.filter(call => call.command === "probe_stream").at(-1);
  assert.equal(testRoute.args.url, submitted);
  assert.equal(testRoute.args.quiet, true);
  assert.equal(h.audios[1].src, testing);
  assert.equal(h.calls.some(call => call.command === "relay_url"), false);
  h.audios[1].error = { code: 4 };
  await h.audios[1].dispatch("error");
  assert.equal(h.audios[1].src, resolved);
  await h.audios[1].dispatch("canplay");
  await testPending;
  assert.match(h.el("#st-note").textContent, /playable/);
  assert.ok(h.calls.some(call => call.command === "relay_close" && call.args.relayUrl === testing));
  assert.doesNotMatch(h.el("#st-note").textContent, /secret/);
});

test("a superseded relay play rejection leaves the direct attempt alone", async () => {
  const relayPlay = deferred();
  const directPlay = deferred();
  let plays = 0;
  const h = createHarness({
    onPlay: () => [relayPlay.promise, directPlay.promise][plays++],
    invoke: (command, args) => command === "probe_stream"
      ? { url: args.url, hls: false, directFallbackAllowed: true } : undefined,
  });
  const starting = h.evaluate("play({ kind: 'station', url: 'http://192.168.1.22/live', title: 'Live' })");
  await flush();
  h.audios[0].error = { code: 4 };
  await h.audios[0].dispatch("error");
  assert.equal(h.audios[0].src, "http://192.168.1.22/live");

  relayPlay.reject(new Error("relay decode failed"));
  await starting;
  assert.equal(h.evaluate("player.retryTimer"), null);
  assert.equal(h.evaluate("player.retries"), 0);

  h.audios[0].error = { code: 2 };
  await h.audios[0].dispatch("error");
  directPlay.reject(new Error("direct connection dropped"));
  await flush();
  assert.equal(h.evaluate("player.retries"), 1);
  await h.fireTimer(h.evaluate("player.retryTimer"));
  await flush();
  assert.equal(plays, 3);
  assert.equal(h.audios[0].src, "http://192.168.1.22/live");
});

test("a public relay media error never loads the public URL in the audio element", async () => {
  let plays = 0;
  const h = createHarness({ onPlay: () => { plays++; } });
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/live', title: 'Public radio' })");
  h.audios[0].error = { code: 4 };
  await h.audios[0].dispatch("error");
  await flush();
  assert.equal(plays, 1);
  assert.notEqual(h.audios[0].src, "https://radio.test/live");
});

for (const relayReply of ["missing", "rejected"]) {
  test(`a ${relayReply} relay route does not bypass the public station guard`, async () => {
    let plays = 0;
    const h = createHarness({
      onPlay: () => { plays++; },
      invoke: command => {
        if (command === "probe_stream") throw new Error("destination could not be verified");
        if (command === "relay_url") {
          if (relayReply === "rejected") throw new Error("relay unavailable");
          return null;
        }
      },
    });
    await h.evaluate("play({ kind: 'station', url: 'https://radio.test/live', title: 'Public radio' })");
    assert.equal(plays, 0);
    assert.notEqual(h.audios[0].src, "https://radio.test/live");
    await h.fireTimer(h.evaluate("player.retryTimer"));
    assert.equal(plays, 0);
    assert.notEqual(h.audios[0].src, "https://radio.test/live");
  });
}

test("an approved local station still plays if relay registration is unavailable", async () => {
  const h = createHarness({ invoke: (command, args) => {
    if (command === "probe_stream") return { url: args.url, hls: false, directFallbackAllowed: true };
    if (command === "relay_url") return null;
  } });
  await h.evaluate("play({ kind: 'station', url: 'http://192.168.1.22/live', title: 'Local radio' })");
  assert.equal(h.audios[0].src, "http://192.168.1.22/live");
  assert.equal(h.audios[0].paused, false);
});

test("a reconnect uses the original relay route after resolving a public destination for a local station", async () => {
  let probes = 0;
  const h = createHarness({ invoke: (command, args) => {
    if (command === "probe_stream") return ++probes === 1
      ? { url: args.url, hls: false, directFallbackAllowed: true }
      : { url: "https://radio.test/new", hls: false, directFallbackAllowed: false };
  } });
  h.evaluate("state.settings.showMetadata=false");
  await h.evaluate("play({ kind: 'station', url: 'http://192.168.1.22/live', title: 'Local radio' })");
  h.audios[0].error = { code: 4 };
  await h.audios[0].dispatch("error");
  assert.equal(h.audios[0].src, "http://192.168.1.22/live");
  for (let retry = 0; retry < 2; retry++) {
    h.audios[0].error = { code: 2 };
    await h.audios[0].dispatch("error");
    await h.fireTimer(h.evaluate("player.retryTimer"));
  }
  assert.match(h.audios[0].src, /^http:\/\/127\.0\.0\.1\/relay\//);
  assert.equal(h.calls.filter(({ command }) => command === "relay_url").at(-1).args.url, "http://192.168.1.22/live");
  assert.equal(h.evaluate("player.resolved"), "https://radio.test/new");
});

test("a direct fallback resumes polling after a relay title and ignores late relay titles", async () => {
  const h = createHarness({ invoke: (command, args) => command === "probe_stream"
    ? { url: args.url, hls: false, directFallbackAllowed: true, title: args.wantTitle ? "Direct song" : null } : undefined });
  await h.evaluate("play({ kind: 'station', url: 'http://192.168.1.22/live', title: 'Live' })");
  h.context.relayUrl = h.audios[0].src;
  h.evaluate("onStreamTitle({relayUrl, url: 'http://192.168.1.22/live', title: 'Relay song' })");
  assert.equal(h.el("#np-track").textContent, "Relay song");
  assert.equal(h.evaluate("player.metaTimer"), null);
  h.audios[0].error = { code: 4 };
  await h.audios[0].dispatch("error");
  await flush();
  assert.equal(h.audios[0].src, "http://192.168.1.22/live");
  assert.equal(h.calls.filter(({ command, args }) => command === "probe_stream" && args.wantTitle).length, 1);
  assert.equal(h.el("#np-track").textContent, "Direct song");
  h.evaluate("onStreamTitle({relayUrl, url: 'http://192.168.1.22/live', title: 'Late relay song' })");
  assert.equal(h.el("#np-track").textContent, "Direct song");
});

test("a direct fallback does not restart polling after three titleless polls", async () => {
  const h = createHarness({ invoke: (command, args) => command === "probe_stream"
    ? { url: args.url, hls: false, directFallbackAllowed: true } : undefined });
  await h.evaluate("play({ kind: 'station', url: 'http://192.168.1.22/live', title: 'Live' })");
  const pollTimer = h.evaluate("player.metaTimer");
  for (let i = 0; i < 3; i++) await h.fireTimer(pollTimer);
  assert.equal(h.evaluate("player.metaTimer"), null);
  h.audios[0].error = { code: 4 };
  await h.audios[0].dispatch("error");
  await flush();
  assert.equal(h.audios[0].src, "http://192.168.1.22/live");
  assert.equal(h.evaluate("player.metaTimer"), null);
  assert.equal(h.calls.filter(({ command, args }) => command === "probe_stream" && args.wantTitle).length, 3);
});

test("direct fallback clears a relay song even if the replacement never reports a title", async () => {
  const h = createHarness({ invoke: (command, args) => command === "probe_stream"
    ? { url: args.url, directFallbackAllowed: true } : undefined });
  await h.evaluate("play({kind:'station',url:'http://192.168.1.22/live',title:'Radio'})");
  h.evaluate("onStreamTitle({relayUrl:mediaLoad.relayUrl,title:'Old relay song'})");
  assert.equal(h.el("#np-track").textContent, "Old relay song");
  h.audios[0].error = { code: 4 };
  await h.audios[0].dispatch("error");
  await flush();
  assert.equal(h.audios[0].src, "http://192.168.1.22/live");
  assert.equal(h.el("#np-track").textContent, "");
  const newPoll = h.evaluate("player.metaTimer");
  for (let i = 0; i < 2; i++) await h.fireTimer(newPoll);
  assert.equal(h.evaluate("player.metaTimer"), null);
  assert.equal(h.el("#np-track").textContent, "");
});

test("direct fallback transfers an active titleless poll to the new media load", async () => {
  const h = createHarness({ invoke: (command, args) => command === "probe_stream"
    ? { url: args.url, directFallbackAllowed: true, title: args.wantTitle ? "Now on air" : null } : undefined });
  await h.evaluate("play({kind:'station',url:'http://192.168.1.22/live',title:'Radio'})");
  const oldPoll = h.evaluate("player.metaTimer");
  h.audios[0].error = { code: 4 };
  await h.audios[0].dispatch("error");
  await flush();
  const currentPoll = h.evaluate("player.metaTimer");
  assert.notEqual(currentPoll, oldPoll);
  assert.equal(h.timers.has(oldPoll), false);
  await h.fireTimer(currentPoll);
  assert.equal(h.calls.filter(call => call.command === "probe_stream" && call.args.wantTitle).length, 2);
  assert.equal(h.el("#np-track").textContent, "Now on air");
});

test("ICY titles received in a startup burst follow media time and retire with their connection", async () => {
  const h = createHarness({ navigator: { mediaSession: {} } });
  h.context.window.MediaMetadata = class { constructor(value) { Object.assign(this, value); } };
  await h.evaluate("play({kind:'station',url:'https://station.example/live',title:'Radio'})");
  h.evaluate(`const mount = { url:player.source.url, relayUrl:mediaLoad.relayUrl, connectionId:1 };
    onRelaySource(mount);
    onStreamTitle({...mount, title:'First', position:{seconds:1, bytes:16000}});
    onStreamTitle({...mount, title:'Second', position:{seconds:12, bytes:192000}});
    onStreamTitle({...mount, title:'Old clear', position:{seconds:22, bytes:352000}});`);
  const advance = async (seconds) => {
    h.audios[0].readyState = 4;
    h.audios[0].currentTime = seconds;
    await h.audios[0].dispatch("timeupdate");
    return h.context.navigator.mediaSession.metadata.title;
  };
  assert.equal(await advance(0.07), "Radio");
  assert.equal(await advance(1.1), "First");
  assert.equal(await advance(11.8), "First");
  assert.equal(await advance(12.05), "Second");
  h.evaluate(`onRelaySource({...mount, connectionId:2});
    onStreamTitle({...mount, connectionId:2, title:'Reopened', position:{seconds:1, bytes:16000}})`);
  assert.equal(await advance(12.1), "Radio");
  assert.equal(await advance(13.2), "Reopened");
  assert.equal(await advance(23), "Reopened");
});

for (const decoded of [undefined, 350000]) {
  test(`ICY startup waits for estimated playback time with ${decoded ? "predecoded bytes" : "no decoder counter or buffer"}`, async () => {
    const h = createHarness();
    await h.evaluate("play({kind:'station',url:'https://station.example/live',title:'Radio'})");
    const audio = h.audios[0];
    audio.webkitAudioDecodedByteCount = decoded;
    h.evaluate(`const mount = {url:player.source.url,relayUrl:mediaLoad.relayUrl,connectionId:1};
      onRelaySource(mount);
      onStreamTitle({...mount,title:'First',position:{seconds:null,bytes:16000}});
      onStreamTitle({...mount,title:'Future',position:{seconds:null,bytes:192000}});`);
    const advance = async (time) => {
      audio.readyState = 4;
      audio.currentTime = time;
      await audio.dispatch("timeupdate");
      return h.el("#np-track").textContent;
    };
    assert.equal(h.el("#np-track").textContent, "");
    assert.equal(await advance(0.1), "");
    assert.equal(await advance(1.1), "First");
    assert.equal(await advance(11.9), "First");
    assert.equal(await advance(12.1), "Future");
  });
}

test("sustained decoder byte progress refines only ICY cues without known timing", async () => {
  const h = createHarness();
  await h.evaluate("play({kind:'station',url:'https://station.example/live',title:'Radio'})");
  const audio = h.audios[0];
  h.evaluate(`const mount = {url:player.source.url,relayUrl:mediaLoad.relayUrl,connectionId:1};
    onRelaySource(mount);
    onStreamTitle({...mount,title:'Estimated',position:{seconds:null,bytes:160000}});
    onStreamTitle({...mount,title:'Known',position:{seconds:7,bytes:800000}});`);
  const advance = async (time, bytes) => {
    audio.readyState = 4;
    audio.currentTime = time;
    audio.webkitAudioDecodedByteCount = bytes;
    await audio.dispatch("timeupdate");
    return h.el("#np-track").textContent;
  };
  assert.equal(await advance(0.2, 350000), "");
  assert.equal(await advance(2.3, 417200), "");
  assert.equal(await advance(4.4, 484400), "");
  assert.equal(await advance(4.9, 500400), "");
  assert.equal(await advance(5.1, 506800), "Estimated");
  assert.equal(await advance(6.9, 564400), "Estimated");
  assert.equal(await advance(7.1, 570800), "Known");
});

for (const mode of ["append", "rewind before source", "rewind after source"]) {
  test(`ICY known and estimated timing rebase on same-token ${mode}`, async () => {
    const h = createHarness();
    await h.evaluate("play({kind:'station',url:'https://station.example/live',title:'Radio'})");
    const audio = h.audios[0];
    audio.buffered = { length: 1, end: () => 10 };
    const advance = async (time) => {
      audio.readyState = 4;
      audio.currentTime = time;
      await audio.dispatch("timeupdate");
      return h.el("#np-track").textContent;
    };
    h.evaluate(`const mount = {url:player.source.url,relayUrl:mediaLoad.relayUrl,connectionId:1};
      onRelaySource(mount);
      onStreamTitle({...mount,title:'Old Exact',position:{seconds:2,bytes:32000}});
      onStreamTitle({...mount,title:'Retired cue',position:{seconds:25,bytes:400000}});`);
    assert.equal(await advance(5), "Old Exact");
    h.evaluate("mediaLoad.relayByteRate = 32000");
    if (mode === "rewind before source") await advance(0);
    h.evaluate(`onRelaySource({...mount,connectionId:2});
      onStreamTitle({...mount,connectionId:2,title:'New exact',position:{seconds:1,bytes:16000}});
      onStreamTitle({...mount,connectionId:2,title:'New estimated',position:{seconds:null,bytes:48000}});`);
    if (mode === "rewind after source") await advance(0);
    const base = mode === "append" ? 10 : 0;
    assert.equal(await advance(base + 0.9), "");
    assert.equal(await advance(base + 1.1), "New exact");
    assert.equal(await advance(base + 2.9), "New exact");
    assert.equal(await advance(base + 3.1), "New estimated");
    assert.equal(await advance(30), "New estimated");
  });
}

for (const routed of [null, "http://127.0.0.1:1234/f/private-token"]) {
  test(`local files use ${routed ? "the scoped media route" : "the platform asset URL"}`, async () => {
    const h = createHarness({ invoke: (command) => command === "local_file_url" ? routed : undefined });
    await h.evaluate("play({ kind: 'folder', path: '/music/track.wav', url: 'asset://track.wav', title: 'Track' })");
    assert.equal(h.audios[0].src, routed || "asset://track.wav");
    assert.equal(h.calls.find(({ command }) => command === "local_file_url").args.path, "/music/track.wav");
    assert.equal(h.calls.some(({ command }) => command === "relay_url"), false);
  });
}

for (const rejects of [false, true]) {
  test(`a late local-file route ${rejects ? "failure" : "reply"} cannot replace a newer station`, async () => {
    const route = deferred();
    const h = createHarness({ invoke: (command) => command === "local_file_url" ? route.promise : undefined });
    const old = h.evaluate("play({ kind: 'folder', path: '/music/old.wav', url: 'asset://old.wav', title: 'Old' })");
    await h.evaluate("play({ kind: 'station', url: 'https://radio.test/live', title: 'Live' })");
    const current = h.audios[0].src;
    if (rejects) route.reject(new Error("old file disappeared"));
    else route.resolve("http://127.0.0.1:1234/f/old");
    await old;
    assert.equal(h.evaluate("player.source.title"), "Live");
    assert.equal(h.audios[0].src, current);
    assert.equal(h.calls.some(({ command }) => command === "backup_track"), false);
  });
}

test("a delayed local route cannot restart an alarm that is fading out", async () => {
  const route = deferred();
  const h = createHarness({ invoke: (command) => command === "local_file_url" ? route.promise : undefined });
  h.evaluate("ringing = { alarmId: 'wake' }");
  const pending = h.evaluate("play({ kind: 'folder', path: '/music/alarm.wav', url: 'asset://alarm.wav', title: 'Alarm' }, { fadeSecs: 20 })");
  h.evaluate("giveUp()");
  const fade = h.evaluate("player.fadeTimer");
  route.resolve("http://127.0.0.1:1234/f/alarm");
  await pending;
  assert.equal(h.audios[0].src, "");
  assert.equal(h.evaluate("givingUp"), true);
  assert.equal(h.evaluate("player.fadeTimer"), fade);
});

test("pause while a local route is pending keeps the file paused until resume", async () => {
  const route = deferred();
  const h = createHarness({ invoke: (command) => command === "local_file_url" ? route.promise : undefined });
  const pending = h.evaluate("play({ kind: 'folder', path: '/music/track.wav', url: 'asset://track.wav', title: 'Track' })");
  h.evaluate("pausePlayback()");
  route.resolve("http://127.0.0.1:1234/f/track");
  await pending;
  assert.equal(h.audios[0].paused, true);
  assert.equal(h.evaluate("player.paused"), true);
  h.evaluate("resumePlayback()");
  await flush();
  assert.equal(h.audios[0].src, "http://127.0.0.1:1234/f/track");
  assert.equal(h.audios[0].paused, false);
});

test("a folder pick cannot restart playback after Stop", async () => {
  const pick = deferred();
  const h = folderHarness(pick);
  const pending = h.evaluate("playRandomFromFolder('music')");
  h.evaluate("stopPlayback()");
  pick.resolve({ path: "old.mp3", name: "old.mp3", total: 1 });
  await pending;
  assert.equal(h.evaluate("player.source"), null);
  assert.equal(h.audios[0].src, "");
});

for (const fails of [false, true]) {
  test(`a ${fails ? "failed" : "successful"} old folder scan cannot replace a newer alarm`, async () => {
    const pick = deferred();
    const h = folderHarness(pick);
    const pending = h.evaluate("playRandomFromFolder('music')");
    h.evaluate("ringing = { alarmId: 'wake' }");
    await h.evaluate("play({ kind: 'folder', url: 'asset://alarm.mp3', title: 'Alarm' })");
    if (fails) pick.reject(new Error("old folder is gone"));
    else pick.resolve({ path: "old.mp3", name: "old.mp3", total: 1 });
    await pending;
    assert.equal(h.evaluate("player.source.title"), "Alarm");
    assert.equal(h.audios[0].src, "asset://alarm.mp3");
  });
}

test("the newest folder request wins even when both began in one playback generation", async () => {
  const first = deferred(), second = deferred();
  const h = createHarness({ invoke: (command, args) => command === "random_track" ? (args.path === "first" ? first : second).promise : undefined });
  const a = h.evaluate("playRandomFromFolder('first')");
  const b = h.evaluate("playRandomFromFolder('second')");
  first.resolve({ path: "first.mp3", name: "first.mp3", total: 1 });
  await a;
  assert.equal(h.evaluate("player.source"), null);
  second.resolve({ path: "second.mp3", name: "second.mp3", total: 1 });
  await b;
  await flush();
  assert.equal(h.evaluate("player.source.folder"), "second");
});

test("a late playlist probe cannot overwrite a newer station's resolved URL", async () => {
  const first = deferred();
  const h = createHarness({ invoke: (command, args) => command === "probe_stream" && args.url.endsWith("a.pls") ? first.promise : undefined });
  const a = h.evaluate("play({ kind: 'station', url: 'https://radio.test/a.pls', title: 'A' })");
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/b', title: 'B' })");
  first.resolve({ url: "https://radio.test/old", hls: true, warning: "old warning" });
  await a;
  assert.equal(h.evaluate("player.source.title"), "B");
  assert.equal(h.evaluate("player.resolved"), "https://radio.test/b");
  assert.equal(h.evaluate("player.hls"), false);
  assert.notEqual(h.el("#status-msg").textContent, "old warning");
});

test("extensionless HLS discovered by resolution uses hls.js without a relay", async () => {
  const h = createHarness({ invoke: (command) => command === "probe_stream" ? { url: "https://cdn.test/live.m3u8", hls: true } : undefined });
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/listen', title: 'Live' })");
  assert.equal(h.evaluate("player.hls"), true);
  assert.equal(h.hlsInstances[0].url, "https://cdn.test/live.m3u8");
  assert.equal(h.calls.some(({ command }) => command === "relay_url"), false);
});

test("Windows HLS playback and reconnect reuse the prepared session and the returned redirect base", async () => {
  const manifest = "https://cdn.test/signed/master.m3u8?token=1";
  const final = "https://cdn.test/signed/master.m3u8?token=2";
  let prepares = 0;
  const h = createHarness({ navigator: { platform: "Win32" }, invoke: (command, args) => {
    if (command !== "probe_stream" || !args.prepareRelay) return;
    prepares += 1;
    return {
      url: prepares === 1 ? manifest : final, hls: true,
      hlsBase: `http://awhls.localhost/prepared-${prepares}`,
    };
  } });
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/listen', title: 'Prepared' })");
  assert.equal(h.hlsInstances[0].url, manifest);
  const loader = new h.hlsInstances[0].config.loader();
  let base;
  loader.load({ url: manifest }, {}, { onSuccess: response => { base = response.url; } });
  const request = new URL(loader.request.context.url);
  assert.equal(request.pathname, "/prepared-1");
  assert.equal(Buffer.from(request.searchParams.get("u"), "base64url").toString(), manifest);
  loader.request.callbacks.onSuccess({ url: request.href }, {}, loader.request.context, {
    getResponseHeader: (name) => name.toLowerCase() === "x-aerowave-final" ? "https://edge.test/redirected/live.m3u8" : null,
  });
  assert.equal(new URL("audio/live.m3u8", base).href, "https://edge.test/redirected/audio/live.m3u8");
  // A prepared manifest may have spent its token, so recovery resolves again.
  h.hlsInstances[0].emit("ERROR", { fatal: true });
  await h.fireTimer(h.evaluate("player.retryTimer"));
  await flush();
  assert.equal(h.hlsInstances[1].url, final);
  assert.equal(h.evaluate("hlsBase"), "http://awhls.localhost/prepared-2");
  assert.equal(h.calls.some(({ command }) => command === "hls_session"), false);
  h.evaluate("stopPlayback()");
  assert.equal(h.calls.filter(({ command }) => command === "hls_close").at(-1).args.session, "prepared-2");
});

test("Windows retires a prepared HLS session returned after Stop", async () => {
  const prepared = deferred();
  const h = createHarness({ navigator: { platform: "Win32" }, invoke: command => command === "probe_stream" ? prepared.promise : undefined });
  const playback = h.evaluate("play({ kind: 'station', url: 'https://radio.test/listen', title: 'Live' })");
  h.evaluate("stopPlayback()");
  prepared.resolve({ url: "https://cdn.test/live.m3u8", hls: true, hlsBase: "http://awhls.localhost/superseded" });
  await playback;
  assert.equal(h.hlsInstances.length, 0);
  assert.equal(h.calls.find(({ command }) => command === "hls_close").args.session, "superseded");
});

test("browse's known HLS flag selects its decoder immediately", async () => {
  const h = createHarness();
  h.evaluate("previewBrowse({ url: 'https://radio.test/listen', name: 'Live', hls: true })");
  await flush();
  assert.equal(h.evaluate("player.hls"), true);
  assert.equal(h.calls.some(({ command }) => command === "probe_stream" || command === "relay_url"), false);
});

for (const wrapper of ["station.pls", "station.m3u", "listen"]) {
  test(`HLS reached through ${wrapper} refreshes a signed manifest when resumed`, async () => {
    let probes = 0;
    const h = createHarness({ invoke: (command) => command === "probe_stream"
      ? { url: "https://cdn.test/live.m3u8?signature=" + (++probes), hls: true } : undefined });
    h.context.wrapper = "https://radio.test/" + wrapper;
    await h.evaluate("play({ kind: 'station', url: wrapper, title: 'Live' })");
    await h.audios[0].dispatch("playing");
    h.evaluate("pausePlayback(); resumePlayback()");
    await flush();
    assert.equal(h.hlsInstances.length, 2);
    assert.equal(h.hlsInstances[0].destroyed, true);
    assert.equal(h.hlsInstances[1].url, "https://cdn.test/live.m3u8?signature=2");
    assert.equal(h.evaluate("player.source.url"), "https://radio.test/" + wrapper);
    assert.equal(h.evaluate("player.resolved"), "https://cdn.test/live.m3u8?signature=2");
    assert.deepEqual(h.calls.filter(({ command }) => command === "probe_stream").map(({ args }) => args.url),
      [h.context.wrapper, h.context.wrapper]);
  });
}

test("a known directory HLS hint still resolves an explicit playlist wrapper", async () => {
  const h = createHarness({ invoke: (command) => command === "probe_stream" ? { url: "https://cdn.test/live.m3u8", hls: true } : undefined });
  h.evaluate("previewBrowse({ url: 'https://radio.test/station.pls', name: 'Live', hls: true })");
  await flush();
  assert.equal(h.hlsInstances[0].url, "https://cdn.test/live.m3u8");
});

test("ordinary discovery headers replace the extra initial metadata request", async () => {
  const h = createHarness({ invoke: (command, args) => command === "probe_stream" ? { url: args.url, hls: false, bitrate: "128", genre: "Jazz" } : undefined });
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/live', title: 'Live' })");
  assert.equal(h.calls.filter(({ command }) => command === "probe_stream").length, 1);
  assert.equal(h.el("#np-meta").textContent, "128 kbps  ·  Jazz");
  assert.match(h.audios[0].src, /^http:\/\/127\.0\.0\.1\/relay\//);
});

test("HLS discovered after the initial probe fails still avoids a direct media load", async () => {
  let probes = 0;
  const h = createHarness({ invoke: (command) => {
    if (command !== "probe_stream") return undefined;
    if (++probes === 1) return Promise.reject(new Error("temporary timeout"));
    return { url: "https://radio.test/live.m3u8", hls: true };
  } });
  h.evaluate("state.settings.showMetadata = false");
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/listen', title: 'Live' })");
  h.audios[0].error = { code: 4 };
  await h.audios[0].dispatch("error");
  await h.fireTimer(h.evaluate("player.retryTimer"));
  assert.equal(h.evaluate("player.hls"), true);
  assert.equal(h.hlsInstances[0].url, "https://radio.test/live.m3u8");
  assert.notEqual(h.audios[0].src, "https://radio.test/live.m3u8");
});

for (const firstHls of [true, false]) {
  test(`decoder failure switches from ${firstHls ? "HLS to ordinary audio" : "ordinary audio to HLS"} in a station wrapper`, async () => {
    const wrapper = "https://radio.test/station.pls";
    const candidateUrl = "https://radio.test/primary";
    const first = firstHls ? "https://edge.test/broken.m3u8" : "https://edge.test/broken.mp3";
    const second = firstHls ? "https://edge.test/live.mp3" : "https://edge.test/live.m3u8";
    let primaryRequests = 0;
    const h = createHarness({ invoke: (command, args) => {
      if (command !== "probe_stream" || !args.prepareRelay) return;
      assert.equal(args.url, wrapper);
      if (!args.skipUrls.includes(candidateUrl)) {
        return {
          url: first + "?signature=" + (++primaryRequests), candidateUrl, hls: firstHls,
          hasAlternates: true, relayUrl: firstHls ? null : "http://127.0.0.1/broken",
        };
      }
      assert.deepEqual(Array.from(args.skipUrls), [candidateUrl]);
      return { url: second, hls: !firstHls, relayUrl: firstHls ? "http://127.0.0.1/working" : null };
    } });
    h.context.wrapper = wrapper;
    await h.evaluate("play({kind:'station',url:wrapper,title:'Radio'})");
    if (firstHls) h.hlsInstances[0].emit("ERROR", { fatal: true, details: "fragLoadError" });
    else {
      h.audios[0].error = { code: 4 };
      await h.audios[0].dispatch("error");
    }
    await h.fireTimer(h.evaluate("player.retryTimer"));
    assert.equal(primaryRequests, 1);
    assert.equal(h.evaluate("player.resolved"), second);
    assert.equal(h.evaluate("player.hls"), !firstHls);
    if (firstHls) assert.equal(h.audios[0].src, "http://127.0.0.1/working");
    else assert.equal(h.hlsInstances[0].url, second);
    assert.equal(h.calls.some(call => call.command === "relay_url"), false);
  });
}

test("editor TEST skips a failed HLS entry that redirects to rotating signed manifests", async () => {
  const candidateUrl = "https://radio.test/primary";
  const manifest = "https://edge.test/broken.m3u8";
  const prepared = "http://127.0.0.1/quiet";
  let primaryRequests = 0;
  const h = createHarness({ invoke: (command, args) => {
    if (command !== "probe_stream") return;
    assert.equal(args.quiet, true);
    assert.equal(args.prepareRelay, true);
    return args.skipUrls.includes(candidateUrl)
      ? { url: "https://edge.test/live.mp3", relayUrl: prepared, name: "Working mount" }
      : { url: manifest + "?signature=" + (++primaryRequests), candidateUrl, hls: true, hasAlternates: true, name: "Broken mount" };
  } });
  h.evaluate("wire(); openStationEditor(null)");
  h.el("#st-url").value = "https://radio.test/station.pls";
  const pending = h.el("#st-test").dispatch("click");
  await flush();
  h.hlsInstances[0].emit("ERROR", { fatal: true, details: "fragLoadError" });
  await flush();
  assert.equal(h.audios[2].src, prepared);
  await h.audios[2].dispatch("canplay");
  await pending;
  assert.equal(primaryRequests, 1);
  assert.equal(h.el("#st-name").value, "Working mount");
  assert.match(h.el("#st-note").textContent, /live and playable/);
  assert.ok(h.calls.some(call => call.command === "relay_close" && call.args.relayUrl === prepared));
});

test("a relay reopen records which stable candidate to skip on decoder failure", async () => {
  const candidate = "https://radio.test/next-preset";
  const relayUrl = "http://127.0.0.1/active";
  const replacement = "https://edge.test/backup.m3u8";
  const h = createHarness({ invoke: (command, args) => {
    if (command !== "probe_stream" || !args.prepareRelay) return;
    if (!args.skipUrls.length) {
      return { url: "https://edge.test/original.mp3", candidateUrl: "https://radio.test/old-preset", relayUrl };
    }
    assert.deepEqual(Array.from(args.skipUrls), [candidate]);
    return { url: replacement, hls: true };
  } });
  h.context.routeUpdate = {
    relayUrl, connectionId: 2, url: "https://edge.test/next.mp3?signature=71", candidateUrl: candidate, hasAlternates: true,
  };
  await h.evaluate("play({kind:'station',url:'https://radio.test/station.pls',title:'Radio'})");
  h.evaluate(`onRelaySource(routeUpdate);
    onRelaySource({...routeUpdate, connectionId: 1, candidateUrl: 'https://radio.test/old-preset'});`);
  h.audios[0].error = { code: 4 };
  await h.audios[0].dispatch("error");
  await h.fireTimer(h.evaluate("player.retryTimer"));
  assert.equal(h.hlsInstances.length, 1);
  assert.equal(h.hlsInstances[0].url, replacement);
});

test("a failed superseded retry probe cannot tear down a newer HLS station", async () => {
  const retryInfo = deferred();
  let probes = 0;
  const h = createHarness({ invoke: (command) => {
    if (command !== "probe_stream") return undefined;
    return ++probes === 1 ? Promise.reject(new Error("initial timeout")) : retryInfo.promise;
  } });
  h.evaluate("state.settings.showMetadata = false");
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/old', title: 'Old' })");
  h.evaluate("failure('first failure'); failure('second failure')");
  const retryId = [...h.timers].find(([, timer]) => timer.ms === 3000)[0];
  const retry = h.fireTimer(retryId);
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/new', title: 'New', hls: true })");
  retryInfo.reject(new Error("late timeout"));
  await retry;
  assert.equal(h.evaluate("player.source.title"), "New");
  assert.equal(h.evaluate("player.hls"), true);
  assert.equal(h.hlsInstances[0].destroyed, undefined);
});

test("HLS byte ranges and per-session loader URLs survive concurrent playback and TEST", () => {
  const h = createHarness();
  h.evaluate("globalThis.LoaderA = relayLoader(Hls.DefaultConfig.loader, 'http://hls.localhost/a'); globalThis.LoaderB = relayLoader(Hls.DefaultConfig.loader, 'http://hls.localhost/b')");
  const loader = h.evaluate("new LoaderA()");
  const context = { url: "https://cdn.test/audio.aac", rangeStart: 100, rangeEnd: 200 };
  let received;
  loader.load(context, {}, { onSuccess: (...args) => { received = args; } });
  const proxied = new URL(loader.request.context.url);
  assert.equal(proxied.pathname, "/a");
  assert.equal(proxied.searchParams.get("r"), "100-199");
  assert.equal(Buffer.from(proxied.searchParams.get("u"), "base64url").toString(), context.url);
  assert.equal(context.url, "https://cdn.test/audio.aac");
  loader.request.callbacks.onSuccess({ url: proxied.href }, {}, loader.request.context, {
    getResponseHeader: (name) => name.toLowerCase() === "x-aerowave-final" ? "https://cdn.test/final.aac" : null,
  });
  assert.equal(received[0].url, "https://cdn.test/final.aac");
  assert.equal(received[2], context);
  const other = h.evaluate("new LoaderB()");
  other.load({ url: "https://cdn.test/list.m3u8" }, {}, { onSuccess: (...args) => { received = args; } });
  assert.equal(new URL(other.request.context.url).searchParams.has("r"), false);
  assert.equal(new URL(other.request.context.url).pathname, "/b");
  other.request.callbacks.onSuccess({ url: other.request.context.url }, {}, other.request.context, { getResponseHeader: () => null });
  assert.equal(received[0].url, "https://cdn.test/list.m3u8");
});

test("station decode waits past metadata and succeeds only when playable", async () => {
  const h = createHarness();
  const result = h.evaluate("canDecode('https://radio.test/live')");
  let finished = false;
  result.then(() => { finished = true; });
  await flush();
  const probe = h.audios[1];
  assert.match(probe.src, /^http:\/\/127\.0\.0\.1\/relay\//);
  probe.readyState = 1;
  await probe.dispatch("loadedmetadata");
  await flush();
  assert.equal(finished, false);
  probe.readyState = 3;
  await probe.dispatch("canplay");
  assert.equal((await result).ok, true);
  assert.equal(probe.src, "");
  assert.equal(probe.paused, true);
  assert.equal([...h.timers.values()].some((timer) => timer.ms === 9000), false);
});

test("metadata-only station decode times out", async () => {
  const h = createHarness();
  const result = h.evaluate("canDecode('https://radio.test/live', 500)");
  await flush();
  await h.audios[1].dispatch("loadedmetadata");
  const timer = [...h.timers].find(([, timer]) => timer.ms === 500)[0];
  await h.fireTimer(timer);
  assert.equal((await result).ok, false);
});

test("ordinary station TEST tries direct once for an approved local route", async () => {
  const h = createHarness();
  const result = h.evaluate("canDecode('http://192.168.1.22/live', 9000, { directFallbackAllowed: true })");
  await flush();
  const probe = h.audios[1];
  probe.error = { code: 4 };
  await probe.dispatch("error");
  assert.equal(probe.src, "http://192.168.1.22/live");
  await probe.dispatch("canplay");
  assert.equal((await result).ok, true);
});

test("ordinary station TEST cannot fall back to an unapproved route", async () => {
  const h = createHarness();
  const result = h.evaluate("canDecode('https://radio.test/live')");
  await flush();
  const probe = h.audios[1];
  probe.error = { code: 4 };
  await probe.dispatch("error");
  assert.notEqual(probe.src, "https://radio.test/live");
  assert.equal((await result).ok, false);
});

test("HLS TEST checks decoder readiness and closes its own session", async () => {
  const h = createHarness();
  const result = h.evaluate("canDecode('https://radio.test/listen', 1000, { hls: true })");
  await flush();
  const decoder = h.hlsInstances[0];
  decoder.emit("MANIFEST_PARSED", {});
  await h.audios[1].dispatch("loadedmetadata");
  assert.equal(decoder.destroyed, undefined);
  await h.audios[1].dispatch("canplay");
  assert.equal((await result).ok, true);
  assert.equal(decoder.destroyed, true);
  assert.equal(h.calls.filter(({ command }) => command === "hls_close").length, 1);
  assert.equal(h.calls.some(({ command }) => command === "relay_url"), false);
});

test("Windows station editor TEST uses and closes its prepared HLS session", async () => {
  const h = createHarness({ navigator: { platform: "Win32" }, invoke: (command, args) => {
    if (command === "probe_stream" && args.quiet) {
      return { url: "https://cdn.test/live.m3u8", hls: true, hlsBase: "http://awhls.localhost/editor" };
    }
  } });
  h.evaluate("wire(); openStationEditor(null)");
  h.el("#st-url").value = "https://radio.test/listen";
  const test = h.el("#st-test").dispatch("click");
  await flush();
  const decoder = h.hlsInstances[0];
  assert.equal(decoder.url, "https://cdn.test/live.m3u8");
  assert.equal(h.calls.some(({ command }) => command === "hls_session"), false);
  await h.audios[1].dispatch("canplay");
  await test;
  assert.match(h.el("#st-note").textContent, /live and playable/);
  assert.equal(h.calls.find(({ command }) => command === "hls_close").args.session, "editor");
});

test("a cancelled decode closes an HLS session that arrives after cancellation", async () => {
  const session = deferred();
  const h = createHarness({ invoke: (command) => command === "hls_session" ? session.promise : undefined });
  h.evaluate("globalThis.cancel = new AbortController()");
  const result = h.evaluate("canDecode('https://radio.test/listen', 1000, { hls: true, signal: cancel.signal })");
  h.evaluate("cancel.abort()");
  assert.equal((await result).cancelled, true);
  session.resolve("http://hls.localhost/late");
  await flush();
  assert.equal(h.hlsInstances.length, 0);
  assert.equal(h.calls.find(({ command }) => command === "hls_close").args.session, "late");
});

test("station editor changes cancel a pending TEST without stale name or status updates", async () => {
  const info = deferred();
  const h = createHarness({ invoke: (command) => command === "probe_stream" ? info.promise : undefined });
  h.evaluate("wire(); openStationEditor(null)");
  h.el("#st-url").value = "https://radio.test/old";
  const pending = h.el("#st-test").dispatch("click");
  h.el("#st-url").value = "https://radio.test/new";
  await h.el("#st-url").dispatch("input");
  const relayUrl = "http://127.0.0.1/late";
  info.resolve({ url: "https://radio.test/old", name: "Old station", relayUrl });
  await pending;
  assert.equal(h.el("#st-name").value, "");
  assert.equal(h.el("#st-note").textContent, "");
  assert.equal(h.hlsInstances.length, 0);
  assert.equal(h.audios.length, 1);
  assert.ok(h.calls.some(call => call.command === "relay_close" && call.args.relayUrl === relayUrl));
});

test("editor TEST deadline includes resolving and reclaims any late prepared connection", async () => {
  const probe = deferred();
  const h = createHarness({ invoke: (command) => command === "probe_stream" ? probe.promise : undefined });
  h.evaluate("wire(); openStationEditor(null)");
  h.el("#st-url").value = "https://radio.test/slow";
  const pending = h.el("#st-test").dispatch("click");
  const deadline = [...h.timers].find(([, timer]) => timer.ms === 27000)[0];
  await h.fireTimer(deadline);
  assert.match(h.el("#st-note").textContent, /within 27s/);
  probe.resolve({ url: "https://edge.test/late", relayUrl: "http://127.0.0.1/late" });
  await pending;
  assert.equal(h.audios.length, 1);
  assert.ok(h.calls.some(call => call.command === "relay_close" && call.args.relayUrl === "http://127.0.0.1/late"));
  assert.match(h.el("#st-note").textContent, /within 27s/);
});

test("HLS teardown pause events do not stop the replacement attempt", async () => {
  const session = deferred();
  let sessions = 0;
  const h = createHarness({
    invoke: (command) => command === "hls_session" ? (++sessions === 1 ? "http://hls.localhost/old" : session.promise) : undefined,
    onDestroy: (decoder) => { decoder.media?.dispatch("pause"); },
  });
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/live', title: 'Live', hls: true })");
  await h.audios[0].dispatch("playing");
  h.evaluate("failure('temporary disconnect')");
  const retryId = [...h.timers].find(([, timer]) => timer.ms === 1500)[0];
  const retry = h.fireTimer(retryId);
  await flush();
  await h.audios[0].dispatch("pause");
  assert.equal(h.evaluate("player.source.title"), "Live");
  session.resolve("http://hls.localhost/new");
  await retry;
  assert.equal(h.evaluate("player.hls"), true);
  await h.audios[0].dispatch("playing");
  await h.audios[0].dispatch("pause");
  assert.equal(h.evaluate("player.source"), null);
});

test("superseded playback closes an HLS session returned after Stop", async () => {
  const session = deferred();
  const h = createHarness({ invoke: (command) => command === "hls_session" ? session.promise : undefined });
  const playback = h.evaluate("play({ kind: 'station', url: 'https://radio.test/live', title: 'Live', hls: true })");
  h.evaluate("stopPlayback()");
  session.resolve("http://hls.localhost/unused");
  await playback;
  assert.equal(h.hlsInstances.length, 0);
  assert.equal(h.calls.find(({ command }) => command === "hls_close").args.session, "unused");
});

const androidNavigator = { userAgent: "Mozilla/5.0 (Linux; Android 15; Mobile) AppleWebKit/537.36" };

test("Android sends a known or probed HLS manifest to Media3 without hls.js or the relay", async () => {
  const manifest = "https://cdn.test/live.m3u8";
  const submitted = "https://radio.test/live";
  const h = createHarness({
    navigator: androidNavigator,
    invoke: (command, args) => {
      if (command === "probe_stream" && args.url === submitted) return { url: manifest, hls: true };
      if (command === "plugin:android-audio|play") {
        return { status: "buffering", generation: args.payload.generation, sourceUrl: args.payload.sourceUrl, title: args.payload.title, stationId: null, positionMs: 0, volume: 0.8, error: null, trackTitle: null };
      }
      return undefined;
    },
  });

  await h.evaluate(`play({ kind: "station", url: ${JSON.stringify(manifest)}, title: "Known HLS", hls: true })`);
  await h.evaluate(`play({ kind: "station", url: ${JSON.stringify(submitted)}, title: "Probed HLS" })`);
  assert.deepEqual(h.calls.filter(({ command }) => command === "plugin:android-audio|play")
    .map(({ args: { payload } }) => [payload.url, payload.sourceUrl, payload.stationUrl, payload.isHls]), [
    [manifest, manifest, manifest, true], [manifest, manifest, submitted, true],
  ]);
  assert.equal(h.calls.some(({ command }) => command === "relay_url"), false);
  assert.equal(h.hlsInstances.length, 0);
  assert.equal(h.audios[0].src, "");
});

test("a stale Android play reply cannot replace a newer station", async () => {
  const first = deferred();
  let plays = 0;
  const h = createHarness({
    navigator: androidNavigator,
    invoke: (command, args) => {
      if (command === "plugin:android-audio|play") {
        if (++plays === 1) return first.promise;
        return { status: "playing", generation: args.payload.generation, sourceUrl: args.payload.sourceUrl, title: args.payload.title, stationId: null, positionMs: 1000, volume: 0.8, error: null, trackTitle: "New track" };
      }
      return undefined;
    },
  });

  const old = h.evaluate("play({ kind: 'station', url: 'https://radio.test/old', title: 'Old' })");
  await flush();
  const newer = h.evaluate("play({ kind: 'station', url: 'https://radio.test/new', title: 'New' })");
  await newer;
  const oldGeneration = h.calls.filter(({ command }) => command === "plugin:android-audio|play")[0].args.payload.generation;
  first.resolve({ status: "playing", generation: oldGeneration, sourceUrl: "https://radio.test/old", title: "Old", stationId: null, positionMs: 9000, volume: 0.8, error: null, trackTitle: "Old track" });
  await old;

  assert.equal(h.evaluate("player.source.title"), "New");
  assert.equal(h.el("#np-track").textContent, "New track");
  assert.equal(h.evaluate("player.nativeGeneration"), h.calls.filter(({ command }) => command === "plugin:android-audio|play")[1].args.payload.generation);
});

test("Android restores background playback and follows native pause and stop", async () => {
  let nativeState = {
    status: "playing", generation: 41, sourceUrl: "https://radio.test/live", title: "Restored radio",
    stationId: "saved", positionMs: 4000, volume: 0.65, error: null, trackTitle: "First track",
  };
  const h = createHarness({
    navigator: androidNavigator,
    invoke: (command) => command === "plugin:android-audio|get_state" ? { ...nativeState } : undefined,
  });
  h.evaluate("state = { stations: [{ id: 'saved', name: 'Saved station', url: 'https://radio.test/original' }], alarms: [], settings: { volume: 0.8 } }");

  await h.evaluate("refreshAndroidPlayback({ allowRestore: true })");
  assert.equal(h.evaluate("player.source.stationId"), "saved");
  assert.equal(h.evaluate("player.source.url"), "https://radio.test/original");
  assert.equal(h.el("#np-track").textContent, "First track");
  assert.equal(h.calls.some(({ command }) => command === "plugin:android-audio|play" || command === "plugin:android-audio|stop"), false);
  assert.equal(h.el("#statusline").textContent, "Starting audio");

  nativeState.positionMs = 5200;
  await h.evaluate("refreshAndroidPlayback()");
  assert.equal(h.el("#statusline").textContent, "Live radio");
  assert.equal(h.evaluate("player.lastProgress > 0"), true);

  nativeState.status = "paused";
  await h.evaluate("refreshAndroidPlayback()");
  assert.equal(h.evaluate("player.paused"), true);
  assert.equal(h.el("#statusline").textContent, "Paused");

  nativeState.status = "idle";
  await h.evaluate("refreshAndroidPlayback()");
  assert.equal(h.evaluate("player.source"), null);
  assert.equal(h.el("#statusline").textContent, "Stopped");
});

test("Android keeps live status when an HLS sliding window resets its native position", async () => {
  const nativeState = {
    status: "playing", generation: 52, sourceUrl: "https://radio.test/live.m3u8", title: "France Inter",
    stationId: null, positionMs: 1501, volume: 0.7, error: null, trackTitle: null,
  };
  const h = createHarness({
    navigator: androidNavigator,
    invoke: (command) => command === "plugin:android-audio|get_state" ? { ...nativeState } : undefined,
  });
  const statuses = [];

  await h.evaluate("refreshAndroidPlayback({ allowRestore: true })");
  statuses.push(h.el("#statusline").textContent);
  for (const position of [0, 0, 585, 1603, 0, 0, 685]) {
    nativeState.positionMs = position;
    await h.evaluate("refreshAndroidPlayback()");
    statuses.push(h.el("#statusline").textContent);
  }

  assert.deepEqual(statuses, [
    "Starting audio", "Starting audio", "Starting audio", "Live radio",
    "Live radio", "Live radio", "Live radio", "Live radio",
  ]);

  nativeState.status = "paused";
  await h.evaluate("refreshAndroidPlayback()");
  nativeState.status = "playing";
  nativeState.positionMs = 900;
  await h.evaluate("refreshAndroidPlayback()");
  assert.equal(h.el("#statusline").textContent, "Starting audio");
  nativeState.positionMs = 901;
  await h.evaluate("refreshAndroidPlayback()");
  assert.equal(h.el("#statusline").textContent, "Live radio");
});

test("Android rebuilds a restored paused station when the user resumes after process death", async () => {
  const restored = {
    status: "paused", generation: 41, sourceUrl: "https://radio.test/stale-upstream", title: "Restored radio",
    stationId: "saved", positionMs: 1200, volume: 0.65, error: null, trackTitle: "Last track",
  };
  const h = createHarness({
    navigator: androidNavigator,
    invoke: (command, args) => {
      if (command === "plugin:android-audio|get_state") return { ...restored };
      if (command === "probe_stream") {
        return { url: "https://radio.test/fresh-upstream", hls: false };
      }
      if (command === "plugin:android-audio|play") {
        return {
          status: "buffering", generation: args.payload.generation, sourceUrl: args.payload.sourceUrl,
          title: args.payload.title, stationId: args.payload.stationId, positionMs: 0,
          volume: args.payload.volume, error: null, trackTitle: null,
        };
      }
      return undefined;
    },
  });
  h.evaluate("state = { stations: [{ id: 'saved', name: 'Saved station', url: 'https://radio.test/original' }], alarms: [], settings: { volume: 0.8 } }");

  await h.evaluate("refreshAndroidPlayback({ allowRestore: true })");
  assert.equal(h.evaluate("player.paused"), true);
  assert.equal(h.evaluate("player.source.subtitle"), "Paused — press Play to resume");
  assert.equal(h.calls.some(({ command }) => command === "plugin:android-audio|play" || command === "plugin:android-audio|stop"), false);

  h.evaluate("resumePlayback()");
  await flush();

  assert.equal(h.calls.some(({ command }) => command === "plugin:android-audio|resume"), false);
  assert.equal(h.calls.filter(({ command }) => command === "plugin:android-audio|pause").length, 1);
  assert.equal(h.calls.some(({ command }) => command === "plugin:android-audio|stop"), false);
  assert.equal(h.calls.find(({ command }) => command === "probe_stream").args.url, "https://radio.test/original");
  assert.equal(h.calls.find(({ command }) => command === "relay_url").args.url, "https://radio.test/original");
  const replay = h.calls.find(({ command }) => command === "plugin:android-audio|play");
  assert.equal(replay.args.payload.url, "http://127.0.0.1/relay/https%3A%2F%2Fradio.test%2Foriginal");
  assert.equal(replay.args.payload.sourceUrl, "https://radio.test/original");
  assert.equal(replay.args.payload.stationId, "saved");
  assert.equal(h.evaluate("player.source.nativeRestored"), false);
});
/** The next of `names`, shaped like the reply from random_track or backup_track. */
function pickFrom(folder, names) {
  const name = names.shift();
  if (!name) throw new Error("the test ran out of tracks in " + folder);
  return { path: `/${folder}/${name}`, name, total: 3 };
}

/** Fire the pending reconnect, if failure() scheduled one. */
async function fireRetry(h) {
  const retry = h.evaluate("player.retryTimer");
  if (retry && h.timers.has(retry)) await h.fireTimer(retry);
  await flush();
}

test("Next during a station's backup-folder fallback plays another backup track", async () => {
  const backup = ["one.mp3", "two.mp3"];
  const h = createHarness({ invoke: (command) => {
    if (command === "backup_track") return pickFrom("backup", backup);
    if (command === "random_track") return Promise.reject(new Error("no playable audio files in that folder"));
    return undefined;
  } });
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/live', title: 'Gone' })");
  h.evaluate("failure('station is down', { fatal: true })");
  await flush();
  assert.equal(h.evaluate("player.source.title"), "one");
  h.evaluate("step(1)");
  await flush();
  assert.equal(h.evaluate("player.source?.title"), "two");
});

test("Prev during a backup fallback returns to the previous backup track, not an older shuffle", async () => {
  const music = ["m1.mp3", "m2.mp3"], backup = ["b1.mp3", "b2.mp3"];
  const h = createHarness({ invoke: (command, args) => {
    if (command === "random_track") return pickFrom(args.path, music);
    if (command === "backup_track") return pickFrom("backup", backup);
    return undefined;
  } });
  await h.evaluate("playRandomFromFolder('music')");
  await h.evaluate("playRandomFromFolder('music')");
  await flush();
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/live', title: 'Gone' })");
  h.evaluate("failure('station is down', { fatal: true })");
  await flush();
  await h.audios[0].dispatch("ended");
  await flush();
  assert.equal(h.evaluate("player.source.title"), "b2");
  h.evaluate("step(-1)");
  await flush();
  assert.equal(h.evaluate("player.source.title"), "b1");
});

test("later reconnects resolve the station's own URL again", async () => {
  let probes = 0;
  const h = createHarness({ invoke: (command, args) => command === "probe_stream" && !args.wantTitle
    ? { url: ++probes === 1 ? "https://node1.radio.test/live" : "https://node2.radio.test/live", hls: false }
    : undefined });
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/live', title: 'Balanced' })");
  for (let attempt = 1; attempt <= 2; attempt++) {
    h.evaluate("failure('node went away')");
    await fireRetry(h);
  }
  assert.deepEqual(
    h.calls.filter(({ command, args }) => command === "probe_stream" && !args.wantTitle).map(({ args }) => args.url),
    ["https://radio.test/live", "https://radio.test/live"]);
  assert.deepEqual(
    h.calls.filter(({ command }) => command === "relay_url").map(({ args }) => args.url),
    ["https://radio.test/live", "https://radio.test/live", "https://radio.test/live"]);
  assert.equal(h.evaluate("player.resolved"), "https://node2.radio.test/live");
});

test("a reconnect that finds the station is no longer HLS leaves hls.js", async () => {
  let probes = 0;
  const h = createHarness({ invoke: (command, args) => command === "probe_stream" && !args.wantTitle
    ? (++probes === 1 ? { url: "https://cdn.test/live.m3u8", hls: true } : { url: "https://radio.test/live.mp3", hls: false })
    : undefined });
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/listen', title: 'Changed' })");
  for (let attempt = 1; attempt <= 2; attempt++) {
    h.evaluate("failure('stream changed')");
    await fireRetry(h);
  }
  assert.equal(h.evaluate("player.hls"), false);
  assert.equal(h.hlsInstances.at(-1).destroyed, true);
  assert.equal(h.calls.filter(({ command }) => command === "relay_url").at(-1).args.url, "https://radio.test/listen");
});

test("an Android reconnect that finds the station is no longer HLS plays it through the relay", async () => {
  let probes = 0;
  const h = createHarness({
    navigator: androidNavigator,
    invoke: (command, args) => {
      if (command === "probe_stream" && !args.wantTitle) {
        return ++probes === 1 ? { url: "https://cdn.test/live.m3u8", hls: true } : { url: "https://radio.test/live.mp3", hls: false };
      }
      if (command === "plugin:android-audio|play") {
        return { status: "buffering", generation: args.payload.generation, sourceUrl: args.payload.sourceUrl, title: args.payload.title, stationId: null, positionMs: 0, volume: 0.8, error: null, trackTitle: null };
      }
      return undefined;
    },
  });
  await h.evaluate("play({ kind: 'station', url: 'https://radio.test/listen', title: 'Changed' })");
  for (let attempt = 1; attempt <= 2; attempt++) {
    h.evaluate("failure('stream changed')");
    await fireRetry(h);
  }
  const plays = h.calls.filter(({ command }) => command === "plugin:android-audio|play");
  assert.equal(plays.length, 3);
  assert.equal(plays.at(-1).args.payload.isHls, false);
  assert.equal(plays.at(-1).args.payload.url, "http://127.0.0.1/relay/" + encodeURIComponent("https://radio.test/listen"));
});

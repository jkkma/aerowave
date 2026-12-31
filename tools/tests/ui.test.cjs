const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { createHarness, deferred, flush, Element, option, seedTabs } = require("./frontend-harness.cjs");

test("only Linux webviews receive the reduced-compositing class", () => {
  const linux = createHarness({ navigator: {
    platform: "Linux x86_64",
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15",
  } });
  const windows = createHarness({ navigator: {
    platform: "Win32",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
  } });
  const android = createHarness({ navigator: {
    platform: "Linux aarch64",
    userAgent: "Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36",
  } });

  assert.equal(linux.document.body.classList.contains("linux"), true);
  assert.equal(windows.document.body.classList.contains("linux"), false);
  assert.equal(android.document.body.classList.contains("android"), true);
  assert.equal(android.document.body.classList.contains("linux"), false);
});

test("the Linux reduced-compositing backdrop is present and referenced", () => {
  const root = path.resolve(__dirname, "../..");
  const styles = fs.readFileSync(path.join(root, "src/styles.css"), "utf8");
  const backdrop = fs.readFileSync(path.join(root, "src/linux-backdrop.png"));

  assert.match(styles, /body\.linux \.sky \{[^}]*linux-backdrop\.png/s);
  assert.equal(backdrop.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
});

test("clearing a country invalidates its pending dynamic and fixed facet responses", async () => {
  const facets = deferred();
  const h = createHarness({ invoke: command => command === "browse_facets" ? facets.promise : undefined });
  h.el("#browse-tag").append(option("", "Any genre"));
  h.el("#browse-country").append(option("", "Any country"));
  h.el("#browse-codec").append(option("", "Any format"), option("MP3", "MP3"), option("FLAC", "FLAC"));
  h.el("#browse-bitrate").append(option("", "Any bitrate"), option("128", "128k"));
  h.evaluate(`browseTags = [{value:"jazz",name:"Jazz",stations:50},{value:"rock",name:"Rock",stations:50}];
    browseCountries = [{code:"FR",name:"France",stations:100}]; browseCountry = "FR";`);
  const old = h.evaluate("refreshBrowseFilters()");
  await h.evaluate('browseCountry = ""; refreshBrowseFilters()');
  assert.equal(h.el("#browse-tag").disabled, false);
  facets.resolve({ tags: [{value:"jazz",name:"Jazz",stations:10}], countries: [],
    codecs: [{key:"MP3",stations:10}], bitrates: [{key:"128",stations:10}], sampled:false });
  await old;
  assert.deepEqual(h.el("#browse-tag").options.map(o => o.value), ["", "jazz", "rock"]);
  assert.equal(h.el("#browse-codec").options[2].disabled, false);
  assert.equal(h.el("#browse-codec").options[2].textContent, "FLAC");
});

test("station actions are separate native buttons and only Play starts playback", async () => {
  const h = createHarness();
  h.evaluate('state.stations = [{id:"one",name:"Station",url:"https://example.test/radio",favorite:false}]; renderStations()');
  const row = h.el("#station-list").children[0];
  const play = row.querySelector(".station-play");
  const star = row.querySelector(".star");
  const edit = row.querySelector(".station-edit");
  assert.equal(row.tagName, "LI");
  assert.equal(row.getAttribute("role"), null);
  assert.equal(row.tabIndex, undefined);
  assert.equal(play.tagName, "BUTTON");
  assert.equal(star.tagName, "BUTTON");
  assert.equal(edit.tagName, "BUTTON");
  assert.match(play.getAttribute("aria-label"), /Station/);
  assert.match(star.getAttribute("aria-label"), /Station/);
  assert.equal(star.getAttribute("aria-pressed"), "false");
  assert.match(edit.getAttribute("aria-label"), /Station/);

  const rowKey = await row.dispatch("keydown", {key:"Enter", code:"Enter"});
  assert.equal(rowKey.defaultPrevented, false);
  assert.equal(h.evaluate("player.source"), null);

  for (const button of [star, edit]) {
    for (const key of ["Enter", "Space"]) {
      const event = await button.dispatch("keydown", {key:key === "Space" ? " " : key, code:key});
      assert.equal(event.defaultPrevented, false);
      assert.equal(h.evaluate("player.source"), null);
    }
  }
  await star.dispatch("click");
  assert.equal(h.evaluate("state.stations[0].favorite"), true);
  assert.equal(h.calls.filter(c => c.command === "save_stations").length, 1);

  await h.el("#station-list").children[0].querySelector(".station-play").dispatch("click");
  assert.equal(h.evaluate("player.source.stationId"), "one");
});

test("Browse Listen and Save are separate native controls and Save does not play", async () => {
  const h = createHarness();
  h.evaluate('browseResults = [{name:"Candidate",url:"https://example.test/live",country:"",tags:""}]; renderBrowse()');
  const row = h.el("#browse-list").children[0];
  const listen = row.querySelector(".browse-listen");
  const save = row.querySelector(".browse-save");
  assert.equal(row.tagName, "LI");
  assert.equal(row.getAttribute("role"), null);
  assert.equal(row.tabIndex, undefined);
  assert.equal(listen.tagName, "BUTTON");
  assert.equal(save.tagName, "BUTTON");

  listen.focus();
  assert.equal(h.document.activeElement, listen);
  await listen.dispatch("click");
  assert.equal(h.evaluate("player.source.url"), "https://example.test/live");

  h.evaluate("stopPlayback(true)");
  const event = await save.dispatch("keydown", {key:"Enter", code:"Enter"});
  assert.equal(event.defaultPrevented, false);
  assert.equal(h.evaluate("player.source"), null);
  assert.equal(save.textContent, "+ Save");
  await save.dispatch("click");
  assert.equal(h.evaluate("state.stations.length"), 1);
  assert.equal(h.evaluate("player.source"), null);
  assert.equal(save.textContent, "Saved");
  assert.equal(h.calls.filter(c => c.command === "save_stations").length, 1);
});

test("test rings cannot schedule a snooze or dismiss a real pending occurrence", async () => {
  const h = createHarness();
  h.evaluate('onAlarmFire({alarmId:"saved",trigger:"test",kind:"none",snoozeMins:10,hour:7,minute:0})');
  assert.equal(h.el("#ring-snooze").disabled, true);
  await h.evaluate("snoozeRing()");
  assert.equal(h.el("#ringing").open, true);
  await h.evaluate("dismissRing()");
  assert.equal(h.calls.some(c => c.command === "snooze_alarm" || c.command === "dismiss_alarm"), false);
  h.evaluate('onAlarmFire({alarmId:"saved",trigger:"scheduled",kind:"none",snoozeMins:10,hour:7,minute:0})');
  assert.equal(h.el("#ring-snooze").disabled, false);
});

function ringFixture(h, title = "Wake up") {
  h.context.ringTitle = title;
  h.evaluate(`onAlarmFire({alarmId:"saved",trigger:"scheduled",kind:"folder",path:"wake.mp3",
    folder:"music",title:ringTitle,snoozeMins:10,hour:7,minute:0,volume:0.8,fadeSecs:0})`);
}

for (const [action, command, verb] of [["snoozeRing", "snooze_alarm", "snooze"], ["dismissRing", "dismiss_alarm", "dismiss"]]) {
  test(`a rejected ${verb} keeps the ring visible and playing, and allows retry`, async () => {
    const request = deferred();
    let attempts = 0;
    const h = createHarness({ invoke: (cmd) => {
      if (cmd !== command) return undefined;
      return ++attempts === 1 ? request.promise : null;
    } });
    ringFixture(h);
    await flush();
    const active = h.evaluate("ringing");
    const pending = h.evaluate(`${action}()`);
    assert.equal(h.el("#ringing").open, true);
    assert.equal(h.audios[0].paused, false);
    request.reject(new Error("backend refused the action"));
    await pending;
    assert.equal(h.evaluate("ringing"), active);
    assert.equal(h.el("#ringing").open, true);
    assert.equal(h.audios[0].paused, false);
    assert.match(h.el("#ring-note").textContent, new RegExp("Could not " + verb));
    await h.evaluate(`${action}()`);
    assert.equal(h.evaluate("ringing"), null);
    assert.equal(h.el("#ringing").open, false);
    assert.equal(h.audios[0].paused, true);
  });

  for (const rejects of [false, true]) {
    test(`a stale ${verb} ${rejects ? "rejection" : "success"} cannot change a newer occurrence of the same alarm`, async () => {
      const request = deferred();
      const h = createHarness({ invoke: (cmd) => cmd === command ? request.promise : undefined });
      ringFixture(h, "First ring");
      await flush();
      const pending = h.evaluate(`${action}()`);
      ringFixture(h, "New ring");
      await flush();
      const current = h.evaluate("ringing");
      if (rejects) request.reject(new Error("old action failed"));
      else request.resolve(null);
      await pending;
      assert.equal(h.evaluate("ringing"), current);
      assert.equal(h.evaluate("player.source.title"), "New ring");
      assert.equal(h.el("#ringing").open, true);
      assert.equal(h.el("#ring-note").textContent, "");
      assert.equal(h.audios[0].paused, false);
      assert.doesNotMatch(h.el("#status-msg").textContent, /snoozed|old action failed/i);
    });
  }
}

test("repeated ring controls do not send competing actions while one is pending", async () => {
  const request = deferred();
  const h = createHarness({ invoke: (cmd) => cmd === "snooze_alarm" ? request.promise : undefined });
  h.evaluate("wire()");
  ringFixture(h);
  const snooze = h.el("#ring-snooze");
  const first = snooze.dispatch("click");
  await snooze.dispatch("click");
  await h.el("#ring-dismiss").dispatch("click");
  assert.deepEqual(h.calls.filter(({ command }) => command === "snooze_alarm")
    .map(({ args }) => ({ ...args })), [{ alarmId: "saved", automatic: false, minutes: 10 }]);
  assert.equal(h.calls.some(({ command }) => command === "dismiss_alarm"), false);
  request.resolve(null);
  await first;
  assert.equal(h.evaluate("ringing"), null);
});

test("a debounced volume save retains the latest explicit startup choice", async () => {
  const h = createHarness();
  h.evaluate('state.settings = {startWithWindows:false}; saveSettings(true); state.settings.volume = 0.4; saveSettings()');
  await h.fireTimer(h.evaluate("settingsSaveTimer"));
  await flush();
  const first = h.calls.find(c => c.command === "save_settings");
  assert.equal(first.args.explicitAutostart, true);
  assert.equal(first.args.settings.startWithWindows, true);
  h.evaluate("saveSettings()");
  await h.fireTimer(h.evaluate("settingsSaveTimer"));
  assert.equal(h.calls.filter(c => c.command === "save_settings")[1].args.explicitAutostart, null);
});

test("settings saves serialize snapshots and retain the explicit startup intent", async () => {
  const first = deferred();
  let writes = 0;
  const h = createHarness({ invoke: command => command === "save_settings" && ++writes === 1
    ? first.promise : undefined });
  h.evaluate("state.settings = { volume: 0.2 }; saveSettings(true)");
  await h.fireTimer(h.evaluate("settingsSaveTimer"));
  await flush();
  h.evaluate("state.settings.volume = 0.4; saveSettings()");
  const draining = h.evaluate("flushSettings()");
  await flush();
  assert.equal(h.calls.filter(c => c.command === "save_settings").length, 1);
  first.resolve(null);
  assert.equal(await draining, true);
  const saves = h.calls.filter(c => c.command === "save_settings");
  assert.equal(saves.length, 2);
  assert.equal(saves[0].args.settings.volume, 0.2);
  assert.equal(saves[0].args.explicitAutostart, true);
  assert.equal(saves[1].args.settings.volume, 0.4);
  assert.equal(saves[1].args.explicitAutostart, null);
  assert.equal(saves[1].args.settings.startWithWindows, true);
});

test("window action acknowledges before flushing a pending settings save", async () => {
  const saving = deferred();
  const h = createHarness({ invoke: command => {
    if (command === "acknowledge_window_action") return true;
    if (command === "save_settings") return saving.promise;
  } });
  h.evaluate("state.settings.volume = 0.3; saveSettings()");
  const pending = h.evaluate("handleWindowAction({requestId: '7', action: 'quit'})");
  await flush();
  assert.equal(h.document.body.inert, true);
  assert.equal(h.calls[0].command, "acknowledge_window_action");
  assert.equal(h.calls.filter(c => c.command === "save_settings").length, 1);
  assert.equal(h.calls.some(c => c.command === "complete_window_action"), false);
  assert.equal(h.evaluate("settingsSaveTimer"), null);
  saving.resolve(null);
  await pending;
  assert.equal(h.document.body.inert, false);
  const complete = h.calls.find(c => c.command === "complete_window_action");
  assert.equal(complete.args.requestId, "7");
  assert.equal(complete.args.saved, true);
});

test("a failed settings flush cancels the close request and reports the error", async () => {
  const h = createHarness({ invoke: command => {
    if (command === "acknowledge_window_action") return true;
    if (command === "save_settings") throw new Error("disk unavailable");
    if (command === "get_state") return { stations: [], alarms: [], settings: { volume: 0.7 } };
  } });
  h.evaluate("state.settings.volume = 0.3; saveSettings()");
  await h.evaluate("handleWindowAction({requestId: '8', action: 'close'})");
  await flush();
  assert.equal(h.document.body.inert, false);
  assert.match(h.el("#status-msg").textContent, /disk unavailable/);
  assert.equal(h.calls.find(c => c.command === "complete_window_action").args.saved, false);
  assert.equal(h.evaluate("state.settings.volume"), 0.7);
  // The failed attempt has completed and the readback is visible. A later
  // close with no new edit must not be held open by that old result forever.
  await h.evaluate("handleWindowAction({requestId: '9', action: 'close'})");
  assert.equal(h.calls.filter(c => c.command === "complete_window_action")[1].args.saved, true);
});

for (const rejected of [false, true]) {
  test(`a ${rejected ? "rejected" : "stale"} native acknowledgement restores prior inert state`, async () => {
    const h = createHarness({ invoke: command => {
      if (command === "acknowledge_window_action") {
        if (rejected) throw new Error("ack failed");
        return false;
      }
    } });
    h.document.body.inert = rejected;
    await h.evaluate("handleWindowAction({requestId: '13', action: 'close'})");
    assert.equal(h.document.body.inert, rejected);
    assert.equal(h.evaluate("activeWindowActions.size"), 0);
    assert.equal(h.calls.some(c => c.command === "complete_window_action"), false);
  });
}

test("overlapping window actions keep controls inert until both complete", async () => {
  const saving = deferred();
  const secondComplete = deferred();
  const h = createHarness({ invoke: (command, args) => {
    if (command === "acknowledge_window_action") return true;
    if (command === "save_settings") return saving.promise;
    if (command === "complete_window_action" && args.requestId === "15") {
      return secondComplete.promise;
    }
  } });
  h.el("#app-content").inert = true;
  h.evaluate("state.settings.volume = 0.3; saveSettings()");
  const first = h.evaluate("handleWindowAction({requestId: '14', action: 'close'})");
  const second = h.evaluate("handleWindowAction({requestId: '15', action: 'quit'})");
  await flush();
  assert.equal(h.document.body.inert, true);
  assert.equal(h.evaluate("activeWindowActions.size"), 2);
  saving.resolve(null);
  await first;
  assert.equal(h.document.body.inert, true);
  assert.equal(h.evaluate("activeWindowActions.size"), 1);
  secondComplete.resolve(null);
  await second;
  assert.equal(h.document.body.inert, false);
  assert.equal(h.el("#app-content").inert, true);
  assert.equal(h.evaluate("activeWindowActions.size"), 0);
});

test("keyboard and volume controls cannot change playback or settings during close", async () => {
  const saving = deferred();
  const mediaHandlers = {};
  const h = createHarness({
    navigator: { mediaSession: { setActionHandler: (name, handler) => { mediaHandlers[name] = handler; } } },
    invoke: command => {
      if (command === "acknowledge_window_action") return true;
      if (command === "save_settings") return saving.promise;
    },
  });
  h.evaluate("wire()");
  ringFixture(h);
  h.evaluate("state.settings.volume = 0.3; saveSettings()");
  const pending = h.evaluate("handleWindowAction({requestId: '16', action: 'quit'})");
  await flush();
  h.el("#volume").value = "10";
  await h.el("#volume").dispatch("input");
  await h.document.dispatch("keydown", { code: "Space", key: " " });
  mediaHandlers.stop();
  assert.equal(h.evaluate("state.settings.volume"), 0.3);
  assert.equal(h.calls.some(c => c.command === "dismiss_alarm"), false);
  assert.equal(h.evaluate("player.source?.title"), "Wake up");
  saving.resolve(null);
  await pending;
  assert.equal(h.document.body.inert, false);
});

test("a failed older save cannot reload over a newer settings edit", async () => {
  const first = deferred();
  let writes = 0;
  const h = createHarness({ invoke: command => command === "save_settings" && ++writes === 1
    ? first.promise : undefined });
  h.evaluate("state.settings.volume = 0.2; saveSettings(true)");
  await h.fireTimer(h.evaluate("settingsSaveTimer"));
  await flush();
  h.evaluate("state.settings.volume = 0.4; saveSettings()");
  const draining = h.evaluate("flushSettings()");
  first.reject(new Error("older save failed"));
  assert.equal(await draining, false);
  assert.equal(h.evaluate("state.settings.volume"), 0.4);
  const saves = h.calls.filter(c => c.command === "save_settings");
  assert.equal(saves.length, 2);
  assert.equal(saves[0].args.explicitAutostart, true);
  assert.equal(saves[1].args.explicitAutostart, null);
  assert.equal(saves[1].args.settings.startWithWindows, true);
  assert.equal(h.calls.some(c => c.command === "get_state"), false);
});

test("a delayed settings readback cannot erase a newer saved station", async () => {
  const oldRead = deferred();
  const h = createHarness({ invoke: command => {
    if (command === "save_settings") throw new Error("disk unavailable");
    if (command === "get_state") return oldRead.promise;
  } });
  h.context.oldState = {
    stations: [{ id: "saved", name: "Saved", url: "https://radio.test/saved" }],
    alarms: [], settings: { volume: 0.8 },
  };
  h.evaluate("state=JSON.parse(JSON.stringify(oldState)); state.settings.volume=0.3; saveSettings()");
  await h.fireTimer(h.evaluate("settingsSaveTimer"));
  await flush();
  h.context.added = { id: "new", name: "New", url: "https://radio.test/new" };
  await h.evaluate("saveStations({ patch: { id: 'new', changes: added, create: true } })");
  assert.equal(h.evaluate("state.stations.map(station => station.id).join(',')"), "saved,new");
  oldRead.resolve(h.context.oldState);
  await flush();
  assert.equal(h.evaluate("state.stations.map(station => station.id).join(',')"), "saved,new");
  await h.evaluate("saveStations()");
  const saved = h.calls.filter(({ command }) => command === "save_stations").at(-1).args.stations;
  assert.equal(saved.map(station => station.id).join(","), "saved,new");
});

test("a save reflecting disabled startup preserves and persists a newer volume edit", async () => {
  const first = deferred();
  let writes = 0;
  const h = createHarness({ invoke: command => command === "save_settings" && ++writes === 1
    ? first.promise : undefined });
  h.evaluate("state.settings.startWithWindows=true; wire()");
  h.el("#volume").value = "41";
  await h.el("#volume").dispatch("input");
  await h.fireTimer(h.evaluate("settingsSaveTimer"));
  await flush();
  h.el("#volume").value = "83";
  await h.el("#volume").dispatch("input");
  const saving = h.evaluate("flushSettings()");
  first.resolve(false);
  assert.equal(await saving, true);
  const saves = h.calls.filter(({ command }) => command === "save_settings");
  assert.equal(saves[1].args.settings.volume, 0.83);
  assert.equal(saves[1].args.settings.startWithWindows, false);
  assert.equal(h.evaluate("state.settings.startWithWindows"), false);
  assert.equal(h.audios[0].volume, 0.83);
});

test("a delayed settings refresh preserves a newer debounced input", async () => {
  const oldRead = deferred();
  const h = createHarness({ invoke: command => command === "get_state" ? oldRead.promise : undefined });
  h.evaluate("wire()");
  const loading = h.evaluate("loadState()");
  h.el("#volume").value = "83";
  await h.el("#volume").dispatch("input");
  oldRead.resolve({ stations: [], alarms: [], settings: { volume: 0.41, clock24h: false } });
  await loading;
  assert.equal(h.el("#volume").value, 83);
  assert.equal(await h.evaluate("flushSettings()"), true);
  const saved = h.calls.find(({ command }) => command === "save_settings").args.settings;
  assert.equal(saved.volume, 0.83);
  assert.equal(saved.clock24h, false);
});

test("a queued settings save takes refreshed untouched fields and respects a later startup choice", async () => {
  const first = deferred();
  const read = deferred();
  let writes = 0;
  const h = createHarness({ invoke: command => {
    if (command === "save_settings" && ++writes === 1) return first.promise;
    if (command === "get_state") return read.promise;
  } });
  h.evaluate("state.settings.startWithWindows=true; state.settings.clock24h=true; wire()");
  h.el("#volume").value = "41";
  await h.el("#volume").dispatch("input");
  await h.fireTimer(h.evaluate("settingsSaveTimer"));
  await flush();
  h.el("#volume").value = "83";
  await h.el("#volume").dispatch("input");
  const draining = h.evaluate("flushSettings()");
  const refreshing = h.evaluate("loadState()");
  read.resolve({ stations: [], alarms: [], settings: { clock24h: false, volume: 0.41, startWithWindows: false } });
  await refreshing;
  h.evaluate("saveSettings(true)");
  first.resolve(false);
  assert.equal(await draining, true);

  const saves = h.calls.filter(({ command }) => command === "save_settings").map(({ args }) =>
    [args.settings.volume, args.settings.clock24h, args.explicitAutostart]);
  assert.deepEqual(saves, [[0.41, true, null], [0.83, false, null], [0.83, false, true]]);
  assert.equal(h.evaluate("state.settings.startWithWindows"), true);
});

test("a delayed failed-save readback cannot erase a newer slider edit", async () => {
  const oldRead = deferred();
  let writes = 0;
  const h = createHarness({ invoke: command => {
    if (command === "save_settings" && ++writes === 1) throw new Error("disk unavailable");
    if (command === "get_state") return oldRead.promise;
  } });
  h.evaluate("wire()");
  h.el("#volume").value = "41";
  await h.el("#volume").dispatch("input");
  await h.fireTimer(h.evaluate("settingsSaveTimer"));
  await flush();
  h.el("#volume").value = "83";
  await h.el("#volume").dispatch("input");
  const saving = h.evaluate("flushSettings()");
  oldRead.resolve({ stations: [], alarms: [], settings: { volume: 0.8 } });
  await saving;
  assert.equal(h.calls.filter(({ command }) => command === "save_settings").at(-1).args.settings.volume, 0.83);
  assert.equal(h.evaluate("state.settings.volume"), 0.83);
  assert.equal(h.audios[0].volume, 0.83);
});

test("an old backup scan cannot replace the status for a new selection", async () => {
  const oldScan = deferred();
  const h = createHarness({ invoke: command => {
    if (command === "folder_info") return oldScan.promise;
    if (command === "pick_folder") return { path: "C:/new", count: 7 };
  } });
  h.evaluate("state.settings.backupFolder='C:/old'; wire()");
  const refreshing = h.evaluate("refreshFolderLabels()");
  await h.el("#btn-pick-backup").dispatch("click");
  oldScan.resolve({ path: "C:/old", count: 0 });
  await refreshing;
  assert.equal(h.el("#backup-path").title, "C:/new");
  assert.match(h.el("#backup-path").textContent, /7 playable files/);
  assert.equal(h.el("#backup-path").classList.contains("warn"), false);
});

test("a cancelled alarm draft cannot receive an earlier folder selection", async () => {
  const oldPick = deferred();
  const h = createHarness({ invoke: command => command === "pick_folder" ? oldPick.promise : undefined });
  h.evaluate(`wire();
    openAlarmEditor({ id: "old", hour: 7, minute: 0, source: { kind: "folder", path: "C:/old" } });`);
  const picking = h.el("#al-folderbtn").dispatch("click");
  h.evaluate(`closeAlarmEditor();
    openAlarmEditor({ id: "new", hour: 8, minute: 0, source: { kind: "folder", path: "C:/new" } });`);
  oldPick.resolve({ path: "C:/stale", name: "stale", count: 0 });
  await picking;
  assert.equal(h.el("#al-folderpath").title, "C:/new");
  assert.doesNotMatch(h.el("#al-sourcenote").textContent, /No playable audio/);
});
test("a failed close waits for settings readback before it is cancelled", async () => {
  const readback = deferred();
  const h = createHarness({ invoke: command => {
    if (command === "acknowledge_window_action") return true;
    if (command === "save_settings") throw new Error("disk unavailable");
    if (command === "get_state") return readback.promise;
  } });
  h.evaluate("state.settings.volume = 0.3; saveSettings()");
  const pending = h.evaluate("handleWindowAction({requestId: '12', action: 'quit'})");
  await flush();
  assert.equal(h.calls.some(c => c.command === "complete_window_action"), false);
  readback.resolve({ stations: [], alarms: [], settings: { volume: 0.7 } });
  await pending;
  assert.equal(h.evaluate("state.settings.volume"), 0.7);
  assert.equal(h.calls.find(c => c.command === "complete_window_action").args.saved, false);
});

test("a second edit during a slow flush is saved before the window action completes", async () => {
  const first = deferred();
  let writes = 0;
  const h = createHarness({ invoke: command => {
    if (command === "acknowledge_window_action") return true;
    if (command === "save_settings" && ++writes === 1) return first.promise;
  } });
  h.evaluate("state.settings.volume = 0.2; saveSettings()");
  const pending = h.evaluate("handleWindowAction({requestId: '10', action: 'quit'})");
  await flush();
  h.evaluate("state.settings.volume = 0.5; saveSettings()");
  first.resolve(null);
  await pending;
  const saves = h.calls.filter(c => c.command === "save_settings");
  assert.equal(saves.length, 2);
  assert.equal(saves[1].args.settings.volume, 0.5);
  assert.equal(h.calls.find(c => c.command === "complete_window_action").args.saved, true);
});

test("close and quit controls use the native window-action gate", async () => {
  const h = createHarness();
  h.evaluate("wire()");
  await h.el("#btn-close").dispatch("click");
  await h.el("#btn-quit").dispatch("click");
  await flush();
  assert.deepEqual(h.calls.filter(c => c.command === "request_window_action")
    .map(c => c.args.action), ["close", "quit"]);
});

test("maximize button tooltip and name track native window state", async () => {
  let maximized = true;
  let onResize;
  let pendingRead;
  let toggleCount = 0;
  const h = createHarness({ appWindow: {
    async isMaximized() {
      const read = pendingRead;
      pendingRead = null;
      return read ? read.promise : maximized;
    },
    async onResized(handler) {
      onResize = handler;
      return () => {};
    },
    async toggleMaximize() {
      toggleCount++;
      maximized = !maximized;
    },
  } });
  const button = h.el("#btn-max");
  const checkLabel = label => {
    assert.equal(button.title, label);
    assert.equal(button.getAttribute("aria-label"), label);
  };

  h.evaluate("wire()");
  await flush();
  checkLabel("Restore");
  await button.dispatch("click");
  checkLabel("Maximise");
  await button.dispatch("click");
  checkLabel("Restore");
  assert.equal(toggleCount, 2);

  maximized = false;
  await onResize();
  checkLabel("Maximise");
  const staleRead = deferred();
  pendingRead = staleRead;
  const previousResize = onResize();
  maximized = true;
  await onResize();
  checkLabel("Restore");
  staleRead.resolve(false);
  await previousResize;
  checkLabel("Restore");
});

test("Space on a settings disclosure belongs to the disclosure, not playback", async () => {
  const h = createHarness();
  h.evaluate("wire()");
  h.document.activeElement = new Element("summary");
  const event = await h.document.dispatch("keydown", { code: "Space", key: " " });
  assert.equal(event.defaultPrevented, false);
  assert.equal(h.calls.length, 0);
});

test("settings storage expands when configuration loading failed", async () => {
  const h = createHarness({ invoke: command => command === "config_location"
    ? { portable: true, path: "data/aerowave.json", loadError: "Could not read settings" }
    : undefined });
  await h.evaluate("showConfigLocation()");
  assert.equal(h.el("#config-details").open, true);
  assert.equal(h.el("#storage-status").textContent, "Could not read settings");
  assert.equal(h.el("#storage-status").hidden, false);
});

test("choosing backup music clears or restores the empty-folder warning", () => {
  const h = createHarness();
  h.el("#backup-path").classList.add("warn");
  h.evaluate('showFolderCounts({ path: "Music", count: 3 }, "#backup-path")');
  assert.equal(h.el("#backup-path").classList.contains("warn"), false);
  assert.match(h.el("#backup-path").textContent, /3 playable files/);
  h.evaluate('showFolderCounts({ path: "Empty", count: 0 }, "#backup-path")');
  assert.equal(h.el("#backup-path").classList.contains("warn"), true);
});

test("boot listens for native window actions before loading settings", async () => {
  let h;
  h = createHarness({ invoke: command => {
    if (command === "get_state") {
      assert.equal(h.listeners.get("window-action-requested")?.length, 1);
      return { stations: [], alarms: [], settings: {} };
    }
    if (command === "acknowledge_window_action") return true;
  } });
  await h.evaluate("boot()");
  await h.emit("window-action-requested", { requestId: "11", action: "close" });
  assert.equal(h.calls.some(c => c.command === "save_settings"), false);
  assert.equal(h.calls.find(c => c.command === "complete_window_action").args.saved, true);
});


test("HTML and CSS adopt modern color-scheme, text-scale, cascade layers, switches, and modal dialog", () => {
  const root = path.resolve(__dirname, "../..");
  const html = fs.readFileSync(path.join(root, "src/index.html"), "utf8");
  const css = fs.readFileSync(path.join(root, "src/styles.css"), "utf8");
  const preview = fs.readFileSync(path.join(root, "tools/orb-preview.html"), "utf8");

  assert.match(html, /<meta\s+name="color-scheme"\s+content="dark">/);
  assert.match(html, /<meta\s+name="text-scale"\s+content="scale">/);
  assert.match(html, /<dialog[^>]+id="ringing"[^>]+closedby="none"/);
  assert.match(html, /id="ring-dismiss"[^>]*autofocus/);
  assert.match(html, /<h1[^>]+id="ring-label"/);
  assert.match(html, /<h1[^>]+id="backup-title"/);
  assert.match(html, /<h1[^>]+id="power-title"/);
  assert.match(html, /<h1[^>]+id="al-name-dialog-title"/);
  assert.match(html, /<input[^>]+type="checkbox"[^>]+switch[^>]+role="switch"[^>]+id="setting-clock"/);
  assert.doesNotMatch(html, /vendor\/hls\.min\.js/);
  assert.match(css, /@layer\s+base,\s*layout,\s*components,\s*platform,\s*utilities;/);

  // Android-only visibility must only be suppressed when body is not .android,
  // and utility .hidden must hide controls everywhere without overlapping footers.
  assert.doesNotMatch(css, /(?:^|\s)\.android-only\s*\{\s*display:\s*none\s*;/m);
  assert.match(css, /body:not\(\.android\)\s+\.android-only\s*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.match(css, /\[hidden\],\s*\.hidden\s*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.doesNotMatch(css, /\.editor-test-row\s*\{[^}]*position:\s*absolute/);
  assert.doesNotMatch(css, /\.settings-category:not\(\[open\]\)\s*>\s*\.settings-category-body/);
  assert.doesNotMatch(css, /\.orbwrap\s*\{[^}]*content-visibility:\s*auto/);
  assert.match(css, /body\.playing\s+\.orb:not\(\.gl\)/);
  assert.match(css, /dialog::backdrop\s*\{[^}]*overflow:\s*hidden/);
  assert.match(css, /transition-behavior:\s*allow-discrete;/);
  assert.match(css, /select\.field\s*\{\s*appearance:\s*auto;\s*\}/);
  assert.doesNotMatch(css, /\.slider::-webkit-slider-[^,{]+,\s*\.slider::-moz-range-/);
  assert.match(css, /@supports\s+not\s*\(scrollbar-color:\s*auto\)\s*\{[^}]*scrollbar-width:\s*auto;/s);
  assert.doesNotMatch(css, /\[aria-invalid="true"\]\s*,\s*[^\{]*:user-invalid/);

  assert.match(preview, /<meta\s+name="text-scale"\s+content="scale">/);
  assert.match(preview, /<div[^>]+id="orb"[^>]+role="img"/);
  assert.match(preview, /<div[^>]+class="preview-toggle"[^>]+role="group"/);
});

test("say() applies mood classes without inline color and clears on reset", async () => {
  const h = createHarness();
  let setColor = false;
  h.el("#status-msg").style = {
    set color(_v) { setColor = true; },
    setProperty() {},
  };
  h.evaluate("say('Stream unavailable', 'bad')");
  assert.equal(setColor, false);
  assert.equal(h.el("#status-msg").classList.contains("bad"), true);
  assert.equal(h.el("#status-msg").classList.contains("good"), false);
  await h.fireTimer(h.evaluate("statusMsgTimer"));
  assert.equal(h.el("#status-msg").textContent, "Ready");
  assert.equal(h.el("#status-msg").classList.contains("bad"), false);
});

test("syncSlider computes --fill percentage from actual min and max", () => {
  const h = createHarness();
  let volumeFill = "";
  let alarmFill = "";
  const vol = h.el("#volume");
  vol.min = "0";
  vol.max = "100";
  vol.value = "50";
  vol.style = { setProperty: (k, v) => { if (k === "--fill") volumeFill = v; } };
  const alarmVol = h.el("#al-volume");
  alarmVol.min = "10";
  alarmVol.max = "";
  alarmVol.value = "55";
  alarmVol.style = { setProperty: (k, v) => { if (k === "--fill") alarmFill = v; } };

  h.evaluate('syncSlider($("#volume"), $("#volval"))');
  h.evaluate('syncSlider($("#al-volume"), $("#al-volval"), "%")');
  assert.equal(volumeFill, "50%");
  assert.equal(vol.getAttribute("aria-valuetext"), "50%");
  assert.equal(alarmFill, "50%");
  assert.equal(alarmVol.getAttribute("aria-valuetext"), "55%");
  assert.equal(h.el("#al-volval").textContent, "55%");
});

test("plain Enter submits Browse search while IME Enter leaves it untouched", async () => {
  const h = createHarness({
    invoke(command) {
      if (command === "browse_countries" || command === "browse_tags") return [];
      if (command === "browse_stations") return { stations: [], offered: 0, hasMore: false };
    },
  });
  h.evaluate("wire()");
  const query = h.el("#browse-query");
  query.focus();
  query.value = "  late jazz  ";
  const searches = () => h.calls.filter(({ command }) => command === "browse_stations");
  for (const ime of [{ key: "Enter", isComposing: true }, { key: "Enter", keyCode: 229 }]) {
    assert.equal((await query.dispatch("keydown", ime)).defaultPrevented, false);
  }
  assert.equal(searches().length, 0);
  const enter = await query.dispatch("keydown", { key: "Enter" });
  assert.equal(enter.defaultPrevented, true);
  assert.deepEqual(searches().map(({ args }) => args.query.name), ["late jazz"]);
});

test("Android keeps station filter focus and alarm name editing during IME Enter", async () => {
  const h = createHarness({ navigator: { userAgent: "Android 13" } });
  h.evaluate("wire()");
  const filter = h.el("#station-filter");
  filter.tagName = "INPUT";
  filter.focus();
  const filterEvent = await filter.dispatch("keydown", { key: "Enter", isComposing: true });
  assert.equal(filterEvent.defaultPrevented, false);
  assert.equal(h.document.activeElement, filter);
  assert.equal((await filter.dispatch("keydown", { key: "Enter" })).defaultPrevented, true);
  assert.equal(h.document.activeElement, h.document.body);

  h.el("#al-name-dialog").open = true;
  h.el("#al-name-input").focus();
  const nameEvent = await h.el("#al-name-input").dispatch("keydown", { key: "Enter", keyCode: 229 });
  assert.equal(nameEvent.defaultPrevented, false);
  assert.equal(h.el("#al-name-dialog").open, true);
  assert.equal((await h.el("#al-name-input").dispatch("keydown", { key: "Enter" })).defaultPrevented, true);
  assert.equal(h.el("#al-name-dialog").open, false);
});

test("ensureHls lazily loads vendor/hls.min.js only when Hls is absent", async () => {
  const h = createHarness();
  const originalHls = h.context.Hls;
  h.evaluate("delete globalThis.Hls");
  let appended = null;
  h.document.head.append = (node) => { appended = node; };
  const pending = h.evaluate("ensureHls()");
  assert.equal(appended?.src, "vendor/hls.min.js");
  h.context.Hls = originalHls;
  await appended.dispatch("load");
  const resolved = await pending;
  assert.equal(resolved, originalHls);
});

test("Space stays with the focused Snooze button and dismisses when the background has focus", async () => {
  const h = createHarness();
  h.evaluate("wire()");
  ringFixture(h);
  await flush();

  const snooze = h.el("#ring-snooze");
  snooze.focus();
  const onSnooze = await h.document.dispatch("keydown", { code: "Space", key: " " });
  assert.equal(onSnooze.defaultPrevented, false);
  assert.equal(h.calls.some(c => c.command === "dismiss_alarm"), false);

  h.document.body.focus();
  const onBody = await h.document.dispatch("keydown", { code: "Space", key: " " });
  assert.equal(onBody.defaultPrevented, true);
  assert.equal(h.calls.some(c => c.command === "dismiss_alarm"), true);
});

test("global Escape ignores IME/prevented events and only closes editors in the active pane", async () => {
  const h = createHarness();
  seedTabs(h, ["radio", "browse"]);
  const [radio, browse] = h.queries.get(".pane");
  const querySelector = h.document.querySelector;
  h.document.querySelector = (selector) => selector === ".pane.on"
    ? [radio, browse].find((pane) => pane.classList.contains("on")) : querySelector(selector);
  h.el("#alarm-editor").classList.add("hidden");
  h.evaluate("wire()");
  h.evaluate("openStationEditor(null)");
  assert.equal(h.el("#station-editor").classList.contains("hidden"), false);

  const imeEscape = await h.document.dispatch("keydown", { key: "Escape", isComposing: true });
  assert.equal(imeEscape.defaultPrevented, false);
  assert.equal(h.el("#station-editor").classList.contains("hidden"), false);

  radio.classList.remove("on");
  browse.classList.add("on");
  const inactiveEscape = await h.document.dispatch("keydown", { key: "Escape" });
  assert.equal(inactiveEscape.defaultPrevented, false);
  assert.equal(h.el("#station-editor").classList.contains("hidden"), false);

  browse.classList.remove("on");
  radio.classList.add("on");
  await h.document.dispatch("keydown", { key: "Escape", defaultPrevented: true });
  assert.equal(h.el("#station-editor").classList.contains("hidden"), false);
  const closeEscape = await h.document.dispatch("keydown", { key: "Escape" });
  assert.equal(closeEscape.defaultPrevented, true);
  assert.equal(h.el("#station-editor").classList.contains("hidden"), true);
});

test("close button accessible name and artwork replay reflect state changes", () => {
  const h = createHarness();
  h.evaluate("state.settings.minimizeToTray = true; renderSettings()");
  assert.equal(h.el("#btn-close").getAttribute("aria-label"), "Close to tray");
  assert.equal(h.el("#btn-close").title, "Close to tray");

  h.evaluate("state.settings.minimizeToTray = false; renderSettings()");
  assert.equal(h.el("#btn-close").getAttribute("aria-label"), "Close Aerowave");
  assert.equal(h.el("#btn-close").title, "Close Aerowave");

  h.evaluate("showOrbArt(null, 'data:image/png;base64,abc')");
  assert.equal(h.evaluate("window.aerowaveOrbArt"), "data:image/png;base64,abc");
});

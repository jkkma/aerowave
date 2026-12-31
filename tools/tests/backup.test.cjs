const assert = require("node:assert/strict");
const test = require("node:test");
const { createHarness, deferred, flush } = require("./frontend-harness.cjs");

const androidNavigator = { userAgent: "Mozilla/5.0 (Linux; Android 15; Mobile)" };

function jsonClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function appData(overrides = {}) {
  return {
    stations: [{ id: "current", name: "Current station", url: "https://radio.test/current" }],
    alarms: [{ id: "current-alarm", label: "Current alarm", hour: 7, minute: 0, days: [], enabled: true,
      source: { kind: "station", stationId: "current" } }],
    settings: { volume: 0.4, backupFolder: null, shuffleFolder: null },
    ...overrides,
  };
}

function backupHarness(options = {}) {
  const h = createHarness(options);
  h.context.initialState = appData();
  h.evaluate("state=initialState; wire()");
  return h;
}

function stateSnapshot(h) {
  return JSON.stringify(h.evaluate("state"));
}

test("desktop export waits for pending settings writes before creating and saving its backup", async () => {
  const settingsWrite = deferred();
  let backupContent = null;
  const h = backupHarness({ invoke: (command, args) => {
    if (command === "save_settings") return settingsWrite.promise;
    if (command === "create_backup") { backupContent = "canonical desktop backup"; return backupContent; }
    if (command === "save_backup_file") return "C:/Backups/aerowave.json";
  } });
  h.evaluate("state.settings.volume=0.63; saveSettings() ");

  const exporting = h.el("#backup-export").dispatch("click");
  await flush();
  assert.equal(h.evaluate("backupBusy"), true);
  assert.equal(h.el("#backup-export").disabled, true);
  assert.equal(h.el("#backup-import").disabled, true);
  assert.equal(h.calls.some((call) => call.command === "create_backup"), false);

  settingsWrite.resolve(null);
  await exporting;
  const commands = h.calls.map((call) => call.command).filter((command) =>
    ["save_settings", "create_backup", "save_backup_file"].includes(command));
  assert.deepEqual(commands, ["save_settings", "create_backup", "save_backup_file"]);
  const create = h.calls.find((call) => call.command === "create_backup");
  assert.equal(create.args, undefined);
  const save = h.calls.find((call) => call.command === "save_backup_file");
  assert.equal(save.args.content, backupContent);
  assert.equal(h.evaluate("backupBusy"), false);
});

test("export refuses a failed pending station draft and succeeds after retry", async () => {
  const firstWrite = deferred();
  let stationWrites = 0;
  const h = backupHarness({ invoke: (command) => {
    if (command === "save_stations") return ++stationWrites === 1 ? firstWrite.promise : null;
    if (command === "create_backup") return "saved backup";
    if (command === "save_backup_file") return "C:/Backups/aerowave.json";
  } });
  h.evaluate("openStationEditor(null)");
  h.el("#st-name").value = "Draft";
  h.el("#st-url").value = "https://radio.test/draft";
  const saving = h.el("#station-editor").dispatch("submit");
  await flush();
  const exporting = h.evaluate("exportSetup()");
  firstWrite.reject(new Error("disk full"));
  await saving;
  await exporting;
  assert.equal(h.calls.some(({ command }) => command === "create_backup"), false);
  assert.match(h.el("#backup-status").textContent, /station/i);
  assert.equal(h.el("#station-editor").classList.contains("hidden"), false);

  await h.el("#station-editor").dispatch("submit");
  await h.evaluate("exportSetup()");
  assert.equal(h.calls.filter(({ command }) => command === "create_backup").length, 1);
});

test("restore refuses a failed station draft before replacing the setup", async () => {
  const h = backupHarness({ invoke: (command) => {
    if (command === "save_stations") throw new Error("disk full");
    if (command === "read_backup_file") return "valid backup";
    if (command === "inspect_backup") return { stationCount: 1, alarmCount: 0, warnings: [] };
    if (command === "restore_backup") return appData();
  } });
  h.evaluate("openStationEditor(null)");
  h.el("#st-name").value = "Draft";
  h.el("#st-url").value = "https://radio.test/draft";
  await h.el("#station-editor").dispatch("submit");
  await h.evaluate("previewSetupRestore()");
  await h.evaluate("restoreSetup()");
  assert.equal(h.calls.some(({ command }) => command === "restore_backup"), false);
  assert.match(h.el("#backup-error").textContent, /station/i);
  assert.equal(h.el("#backup-preview").open, true);
});

test("Android export uses the canonical backend snapshot and unified file commands", async () => {
  const h = backupHarness({ navigator: androidNavigator, invoke: (command) => {
    if (command === "create_backup") return "android-backup-content";
    if (command === "save_backup_file") return "/storage/emulated/0/Download/aerowave.json";
    if (command === "read_backup_file") return "android-backup-content";
    if (command === "inspect_backup") return { stationCount: 1, alarmCount: 1, warnings: [] };
  } });
  h.evaluate('state.alarms=[{id:"stale-webview-copy",enabled:true}]');

  await h.evaluate("exportSetup()");
  const create = h.calls.find((call) => call.command === "create_backup");
  assert.equal(create.args, undefined);
  const fileSave = h.calls.find((call) => call.command === "save_backup_file");
  assert.ok(fileSave);
  assert.deepEqual(jsonClone(fileSave.args), { content: "android-backup-content" });
  assert.equal(h.el("#backup-status").textContent, "Backup exported. Keep the file somewhere safe.");

  await h.evaluate("previewSetupRestore()");
  assert.equal(h.calls.filter((call) => call.command === "read_backup_file").length, 1);
  assert.equal(h.evaluate("backupRestoreContent"), "android-backup-content");
});

test("unreadable Android alarms stop export before opening the document picker", async () => {
  const h = backupHarness({ navigator: androidNavigator, invoke: (command) => {
    if (command === "create_backup") throw new Error("Could not read saved Android alarms");
  } });
  const before = stateSnapshot(h);
  await h.el("#backup-export").dispatch("click");
  assert.match(h.el("#backup-status").textContent, /could not read saved Android alarms/i);
  assert.equal(h.calls.some(({ command }) => command === "save_backup_file"), false);
  assert.equal(stateSnapshot(h), before);
  assert.equal(h.el("#backup-export").disabled, false);
});

test("a valid backup preview shows its summary and warnings without changing current setup", async () => {
  const content = '{"version":1,"stations":[],"alarms":[]}';
  const h = backupHarness({ invoke: (command) => {
    if (command === "read_backup_file") return content;
    if (command === "inspect_backup") return { stationCount: 2, alarmCount: 3, warnings: ["Folders may need attention."] };
  } });
  h.evaluate('state.stations.push({id:"extra",name:"Extra station",url:"https://radio.test/extra"}); state.alarms.push({id:"extra-alarm",hour:8,minute:0,days:[],enabled:false,source:{kind:"station",stationId:"extra"}})');
  const before = stateSnapshot(h);

  await h.el("#backup-import").dispatch("click");
  assert.deepEqual(h.calls.filter(({ command }) => command === "inspect_backup")
    .map(({ args }) => args.content), [content]);
  assert.equal(h.el("#backup-preview").open, true);
  assert.match(h.el("#backup-summary").textContent, /2 stations · 3 alarms/);
  assert.match(h.el("#backup-summary").textContent, /current setup has 2 stations and 2 alarms/);
  assert.equal(h.el("#backup-error").textContent, "Folders may need attention.");
  assert.equal(h.evaluate("backupRestoreContent"), content);
  assert.equal(stateSnapshot(h), before);
  assert.equal(h.calls.some((call) => call.command === "restore_backup"), false);
});

test("backup validation failure never opens the preview or changes setup", async () => {
  const content = "not a valid backup";
  const h = backupHarness({ invoke: (command) => {
    if (command === "read_backup_file") return content;
    if (command === "inspect_backup") throw new Error("Backup data is invalid");
  } });
  const before = stateSnapshot(h);

  await h.evaluate("previewSetupRestore()");
  assert.notEqual(h.el("#backup-preview").open, true);
  assert.equal(h.evaluate("backupRestoreContent"), null);
  assert.equal(stateSnapshot(h), before);
  assert.match(h.el("#backup-status").textContent, /Backup data is invalid/);
  assert.equal(h.calls.some((call) => call.command === "restore_backup"), false);
});

test("cancelling a preview clears its pending restore without mutating setup", async () => {
  const content = "validated backup";
  const h = backupHarness({ invoke: (command) => {
    if (command === "read_backup_file") return content;
    if (command === "inspect_backup") return { stationCount: 1, alarmCount: 0, warnings: [] };
  } });
  const before = stateSnapshot(h);
  await h.evaluate("previewSetupRestore()");
  assert.equal(h.el("#backup-preview").open, true);
  await h.el("#backup-cancel").dispatch("click");
  assert.equal(h.el("#backup-preview").open, false);
  assert.equal(h.evaluate("backupRestoreContent"), null);
  assert.equal(h.document.activeElement, h.el("#backup-import"));
  assert.equal(stateSnapshot(h), before);
  assert.equal(h.calls.some((call) => call.command === "restore_backup"), false);
});

test("restore changes setup only after the backend returns the restored data", async () => {
  const restoreReply = deferred();
  const restored = appData({
    stations: [{ id: "imported", name: "Imported station", url: "https://radio.test/imported" }],
    alarms: [{ id: "imported-alarm", label: "Imported alarm", hour: 9, minute: 5, days: [0], enabled: false,
      source: { kind: "station", stationId: "imported" } }],
    settings: { volume: 0.8, backupFolder: null, shuffleFolder: null },
  });
  const h = backupHarness({ invoke: (command) => {
    if (command === "read_backup_file") return "restorable backup";
    if (command === "inspect_backup") return { stationCount: 1, alarmCount: 1, warnings: [] };
    if (command === "restore_backup") return restoreReply.promise;
  } });
  const before = stateSnapshot(h);
  await h.evaluate("previewSetupRestore()");
  const restoring = h.el("#backup-restore").dispatch("click");
  await flush();
  assert.equal(h.evaluate("backupBusy"), true);
  assert.equal(stateSnapshot(h), before);

  restoreReply.resolve(restored);
  await restoring;
  assert.deepEqual(jsonClone(h.evaluate("state")), restored);
  assert.equal(h.el("#backup-preview").open, false);
  assert.equal(h.evaluate("backupRestoreContent"), null);
  assert.match(h.el("#backup-status").textContent, /Backup restored/);
});

test("successful Restore invalidates the old station draft and pending stream test", async () => {
  const probe = deferred();
  const restoreReply = deferred();
  const before = appData().stations[0];
  const restoredStation = { ...before, name: "Restored name", url: "https://radio.test/Restored",
    directoryStreamId: `v2:${"a".repeat(64)}`, logo: "https://radio.test/icon.png" };
  const restored = appData({ stations: [restoredStation] });
  const h = backupHarness({ invoke: command => {
    if (command === "probe_stream") return probe.promise;
    if (command === "restore_backup") return restoreReply.promise;
  } });
  h.evaluate("openStationEditor(state.stations[0]); backupRestoreContent = 'validated backup'");
  h.el("#st-tag").value = "Old draft";
  const testing = h.el("#st-test").dispatch("click");
  const restoring = h.evaluate("restoreSetup()");
  await flush();
  assert.equal(h.el("#station-editor").hidden, false);
  restoreReply.resolve(restored);
  await restoring;

  assert.equal(h.el("#station-editor").hidden, true);
  assert.equal(h.evaluate("editingStation"), null);
  assert.equal(h.evaluate("stationTest"), null);
  await h.el("#station-editor").dispatch("submit");
  assert.equal(h.calls.some(({ command }) => command === "save_stations"), false);

  h.evaluate("openStationEditor(state.stations[0])");
  probe.resolve({ url: before.url, name: "Old probe" });
  await testing;
  assert.equal(h.el("#st-note").textContent, "");
  assert.equal(h.el("#st-name").value, restoredStation.name);
  assert.equal(h.el("#st-url").value, restoredStation.url);
  h.el("#st-tag").value = "New tag";
  await h.el("#station-editor").dispatch("submit");
  const writes = h.calls.filter(({ command }) => command === "save_stations");
  assert.equal(writes.length, 1);
  assert.deepEqual(jsonClone(writes[0].args.stations), [{ ...restoredStation, tag: "New tag" }]);
});

test("restore reports the path of an original setup that required a raw recovery copy", async () => {
  const restored = appData({ stations: [] });
  const rawRecoveryPath = "C:/Aerowave/data/aerowave.before-restore-raw-20261111-100000-0.json";
  const h = backupHarness({ invoke: command => {
    if (command === "read_backup_file") return "restorable backup";
    if (command === "inspect_backup") return { stationCount: 0, alarmCount: 1, warnings: [] };
    if (command === "restore_backup") return { ...restored, rawRecoveryPath };
  } });
  await h.evaluate("previewSetupRestore()");
  await h.evaluate("restoreSetup()");
  assert.deepEqual(jsonClone(h.evaluate("state")), restored);
  assert.ok(h.el("#backup-status").textContent.includes(rawRecoveryPath));
});

test("Android Previous setup handles saving and cancelling a raw recovery copy", async () => {
  const restored = appData({ stations: [], alarms: [] });
  const rawRecoveryPath = "/data/user/0/com.aerowave.radio/aerowave.before-restore-raw-20261231-100000-0.json";
  let previousReads = 0;
  const h = backupHarness({ navigator: androidNavigator, invoke: (command) => {
    if (command === "read_backup_file") return "small restorable backup";
    if (command === "inspect_backup") return { stationCount: 0, alarmCount: 0, warnings: [] };
    if (command === "restore_backup") return { ...restored, rawRecoveryPath };
    if (command === "get_state") return restored;
    if (command === "read_recovery_backup") {
      return { rawRecoverySaved: previousReads++ === 0 ? null : "aerowave-recovery.json" };
    }
  } });
  await h.el("#backup-import").dispatch("click");
  await h.el("#backup-restore").dispatch("click");
  assert.match(h.el("#backup-status").textContent, /use Previous setup to save the recovery copy/i);
  const before = stateSnapshot(h);

  await h.el("#backup-previous").dispatch("click");
  assert.match(h.el("#backup-status").textContent, /save cancelled.*still available/i);
  assert.equal(h.el("#backup-preview").open, false);
  await h.el("#backup-previous").dispatch("click");
  assert.match(h.el("#backup-status").textContent, /recovery copy saved.*2 MiB/i);
  assert.equal(h.el("#backup-preview").open, false);
  assert.equal(h.evaluate("backupRestoreContent"), null);
  assert.equal(stateSnapshot(h), before);
  assert.equal(h.calls.filter(({ command }) => command === "inspect_backup").length, 1);
  assert.equal(h.calls.filter(({ command }) => command === "restore_backup").length, 1);
});

test("Android restore reports preserved unreadable alarm data and how to recover it", async () => {
  const restored = appData({ alarms: [] });
  const h = backupHarness({ navigator: androidNavigator, invoke: (command) => {
    if (command === "read_backup_file") return "restorable backup";
    if (command === "inspect_backup") return { stationCount: 1, alarmCount: 0, warnings: [] };
    if (command === "restore_backup") return {
      ...restored,
      rawRecoveryPath: "aerowave.before-restore-raw-20261231-100000-0.json",
      unreadableNativeRecovery: true,
    };
    if (command === "read_recovery_backup") return {
      rawRecoverySaved: "recovery.zip", includesUnreadableAlarms: true,
    };
  } });
  await h.el("#backup-import").dispatch("click");
  await h.el("#backup-restore").dispatch("click");
  assert.match(h.el("#backup-status").textContent, /previous Android alarms were unreadable.*save an archive/i);
  await h.el("#backup-previous").dispatch("click");
  assert.match(h.el("#backup-status").textContent, /archive saved.*extract.*repair the JSON/i);
  assert.equal(h.el("#backup-preview").open, false);
});

test("a rejected restore retains current setup and the validated preview for retry", async () => {
  let attempts = 0;
  const restored = appData({ stations: [{ id: "imported", name: "Imported", url: "https://radio.test/imported" }] });
  const h = backupHarness({ invoke: (command, args) => {
    if (command === "read_backup_file") return "backup with active alarm";
    if (command === "inspect_backup") return { stationCount: 1, alarmCount: 1, warnings: [] };
    if (command === "restore_backup") {
      assert.equal(args.content, "backup with active alarm");
      if (++attempts === 1) throw new Error("An alarm is active; finish it before restoring.");
      return restored;
    }
  } });
  const before = stateSnapshot(h);
  await h.evaluate("previewSetupRestore()");
  await h.evaluate("restoreSetup()");
  assert.equal(stateSnapshot(h), before);
  assert.equal(h.el("#backup-preview").open, true);
  assert.equal(h.evaluate("backupRestoreContent"), "backup with active alarm");
  assert.match(h.el("#backup-error").textContent, /alarm is active/);

  await h.evaluate("restoreSetup()");
  assert.equal(attempts, 2);
  assert.equal(h.el("#backup-preview").open, false);
  assert.equal(h.evaluate("backupRestoreContent"), null);
  assert.deepEqual(jsonClone(h.evaluate("state.stations")), restored.stations);
});

test("busy preview and restore actions ignore repeated clicks and cancellation", async () => {
  const fileRead = deferred();
  const restoreReply = deferred();
  const restored = appData({ stations: [{ id: "imported", name: "Imported", url: "https://radio.test/imported" }] });
  const h = backupHarness({ invoke: (command) => {
    if (command === "read_backup_file") return fileRead.promise;
    if (command === "inspect_backup") return { stationCount: 1, alarmCount: 1, warnings: [] };
    if (command === "restore_backup") return restoreReply.promise;
  } });

  const previewing = h.el("#backup-import").dispatch("click");
  await flush();
  assert.equal(h.evaluate("backupBusy"), true);
  assert.equal(h.el("#backup-export").disabled, true);
  assert.equal(h.el("#backup-import").disabled, true);
  assert.equal(h.el("#backup-restore").disabled, true);
  assert.equal(h.el("#backup-cancel").disabled, true);
  await h.el("#backup-export").dispatch("click");
  assert.equal(h.calls.some((call) => call.command === "create_backup"), false);
  await h.el("#backup-import").dispatch("click");
  assert.equal(h.calls.filter((call) => call.command === "read_backup_file").length, 1);
  fileRead.resolve("busy-guard backup");
  await previewing;
  assert.equal(h.el("#backup-preview").open, true);

  const restoring = h.el("#backup-restore").dispatch("click");
  await flush();
  assert.equal(h.evaluate("backupBusy"), true);
  await h.el("#backup-restore").dispatch("click");
  await h.el("#backup-cancel").dispatch("click");
  assert.equal(h.calls.filter((call) => call.command === "restore_backup").length, 1);
  assert.equal(h.el("#backup-preview").open, true);
  assert.equal(h.evaluate("backupRestoreContent"), "busy-guard backup");

  restoreReply.resolve(restored);
  await restoring;
  assert.equal(h.evaluate("backupBusy"), false);
  assert.equal(h.el("#backup-preview").open, false);
});

test("Previous setup previews the recovery copy and cancel leaves the live setup untouched", async () => {
  const h = backupHarness({ invoke: (command) => {
    if (command === "read_recovery_backup") return "previous setup content";
    if (command === "inspect_backup") return { stationCount: 4, alarmCount: 2, warnings: ["This is the previous setup."] };
  } });
  const before = stateSnapshot(h);

  await h.el("#backup-previous").dispatch("click");
  assert.equal(h.calls.filter((call) => call.command === "read_recovery_backup").length, 1);
  assert.equal(h.calls.some((call) => call.command === "read_backup_file"), false);
  assert.deepEqual(h.calls.filter(({ command }) => command === "inspect_backup")
    .map(({ args }) => args.content), ["previous setup content"]);
  assert.equal(h.el("#backup-preview").open, true);
  assert.equal(h.evaluate("backupRestoreContent"), "previous setup content");
  assert.match(h.el("#backup-summary").textContent, /4 stations · 2 alarms/);
  assert.equal(h.el("#backup-error").textContent, "This is the previous setup.");

  await h.el("#backup-cancel").dispatch("click");
  assert.equal(h.evaluate("backupRestoreContent"), null);
  assert.equal(h.el("#backup-preview").open, false);
  assert.equal(h.document.activeElement, h.el("#backup-previous"));
  assert.equal(stateSnapshot(h), before);
  assert.equal(h.calls.some((call) => call.command === "restore_backup"), false);
});

test("Previous setup reports clearly when no recovery copy exists", async () => {
  const h = backupHarness({ invoke: (command) => {
    if (command === "read_recovery_backup") return null;
  } });
  const before = stateSnapshot(h);

  await h.el("#backup-previous").dispatch("click");
  assert.equal(h.calls.filter((call) => call.command === "read_recovery_backup").length, 1);
  assert.equal(h.calls.some((call) => call.command === "read_backup_file" || call.command === "inspect_backup"), false);
  assert.notEqual(h.el("#backup-preview").open, true);
  assert.equal(h.evaluate("backupRestoreContent"), null);
  assert.equal(h.el("#backup-status").textContent, "No previous setup yet. A recovery copy is kept when you restore a backup.");
  assert.equal(stateSnapshot(h), before);
});

test("restore drains writes already in flight and blocks new persistence and playback until it finishes", async () => {
  const settingsWrite = deferred();
  const stationWrite = deferred();
  const restoreReply = deferred();
  const restored = appData({
    stations: [{ id: "restored", name: "Restored station", url: "https://radio.test/restored" }],
    settings: { volume: 0.72, backupFolder: null, shuffleFolder: null },
  });
  const h = backupHarness({ invoke: (command) => {
    if (command === "read_backup_file") return "restore while playing";
    if (command === "inspect_backup") return { stationCount: 1, alarmCount: 1, warnings: [] };
    if (command === "save_settings") return settingsWrite.promise;
    if (command === "save_stations") return stationWrite.promise;
    if (command === "restore_backup") return restoreReply.promise;
  } });

  h.evaluate('state.settings.volume=0.55; saveSettings()');
  const oldStationWrite = h.evaluate("saveStations()");
  await flush();
  assert.equal(h.calls.some((call) => call.command === "save_stations"), true);

  await h.evaluate("previewSetupRestore()");
  const restoring = h.evaluate("restoreSetup()");
  assert.equal(h.evaluate("setupRestorePending"), true);

  // These are the same paths used by settings controls, station edits,
  // direct playback, and an advancing audio element during the restore.
  h.evaluate('state.settings.volume=0.99; saveSettings(); saveStations(); playStation(state.stations[0]); player.source={kind:"station",url:"https://radio.test/current",stationId:"current",title:"Current station"}; audio.paused=false; audio.readyState=3; audio.currentTime=1');
  await h.audios[0].dispatch("timeupdate");
  await flush();
  assert.equal(h.calls.filter((call) => call.command === "save_settings").length, 1);
  assert.equal(h.calls.filter((call) => call.command === "save_stations").length, 1);
  assert.equal(h.calls.some((call) => call.command === "probe_stream" || call.command === "relay_url"), false);
  assert.equal(h.evaluate("recentStations().length"), 0);
  assert.equal(h.calls.some((call) => call.command === "restore_backup"), false);

  stationWrite.resolve(null);
  settingsWrite.resolve(null);
  await oldStationWrite;
  await flush();
  assert.equal(h.calls.filter((call) => call.command === "save_settings").length, 1);
  assert.equal(h.calls.filter((call) => call.command === "save_stations").length, 1);
  assert.equal(h.calls.filter((call) => call.command === "restore_backup").length, 1);

  restoreReply.resolve(restored);
  await restoring;
  assert.equal(h.evaluate("setupRestorePending"), false);
  assert.deepEqual(jsonClone(h.evaluate("state")), restored);
  assert.equal(h.calls.filter((call) => call.command === "save_settings").length, 1);
  assert.equal(h.calls.filter((call) => call.command === "save_stations").length, 1);
});

test("get_state reads started before or during restore cannot replace restored setup", async () => {
  const beforeRead = deferred();
  const duringRead = deferred();
  const restoreReply = deferred();
  const restored = appData({
    stations: [{ id: "restored", name: "Restored station", url: "https://radio.test/restored" }],
    alarms: [{ id: "restored-alarm", label: "Restored alarm", hour: 10, minute: 30, days: [1], enabled: false,
      source: { kind: "station", stationId: "restored" } }],
    settings: { volume: 0.21, backupFolder: null, shuffleFolder: null },
  });
  const h = backupHarness({ invoke: (command) => {
    if (command === "get_state") {
      const reads = h.calls.filter((call) => call.command === "get_state").length;
      return reads === 1 ? beforeRead.promise : duringRead.promise;
    }
    if (command === "read_backup_file") return "restore with stale reads";
    if (command === "inspect_backup") return { stationCount: 1, alarmCount: 1, warnings: [] };
    if (command === "restore_backup") return restoreReply.promise;
  } });

  const readStartedBefore = h.evaluate("loadState()");
  await flush();
  assert.equal(h.calls.filter((call) => call.command === "get_state").length, 1);

  await h.evaluate("previewSetupRestore()");
  const restoring = h.evaluate("restoreSetup()");
  await flush();
  assert.equal(h.evaluate("setupRestorePending"), true);
  const readStartedDuring = h.evaluate("loadState()");
  await flush();
  assert.equal(h.calls.filter((call) => call.command === "get_state").length, 2);

  restoreReply.resolve(restored);
  await restoring;
  assert.deepEqual(jsonClone(h.evaluate("state")), restored);

  beforeRead.resolve(appData({
    stations: [{ id: "stale-before", name: "Stale before", url: "https://radio.test/stale-before" }],
    settings: { volume: 0.91, backupFolder: null, shuffleFolder: null },
  }));
  duringRead.resolve(appData({
    stations: [{ id: "stale-during", name: "Stale during", url: "https://radio.test/stale-during" }],
    settings: { volume: 0.88, backupFolder: null, shuffleFolder: null },
  }));
  await Promise.all([readStartedBefore, readStartedDuring]);
  assert.deepEqual(jsonClone(h.evaluate("state")), restored);
});

test("successful restore from Previous setup focuses enabled Previous button", async () => {
  const restored = appData({ stations: [{ id: "prev", name: "Previous", url: "https://radio.test/prev" }] });
  const h = backupHarness({ invoke: command => {
    if (command === "read_recovery_backup") return "previous setup content";
    if (command === "inspect_backup") return { stationCount: 1, alarmCount: 0, warnings: [] };
    if (command === "restore_backup") return restored;
  } });
  const previous = h.el("#backup-previous");
  const baseFocus = previous.focus.bind(previous);
  let focusWhileEnabled = false;
  previous.focus = () => {
    focusWhileEnabled = !previous.disabled;
    if (!previous.disabled) baseFocus();
    else h.document.activeElement = h.document.body;
  };
  previous.focus();
  await previous.dispatch("click");
  await h.el("#backup-restore").dispatch("click");
  assert.equal(focusWhileEnabled, true);
  assert.equal(h.document.activeElement, previous);
});

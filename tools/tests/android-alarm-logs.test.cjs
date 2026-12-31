const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { createHarness, deferred } = require("./frontend-harness.cjs");

const command = "plugin:android-audio|export_alarm_logs";
const saved = (extra = {}) => ({
  name: "Aerowave-alarm-logs-20260930-070000.jsonl", mimeType: "application/x-ndjson",
  bytes: 1024, partial: false, droppedRecords: 0, writeFailures: 0,
  historyTruncated: false, recoveredIncompleteData: false, ...extra,
});
const android = (invoke) => createHarness({ navigator: { userAgent: "Android 13" }, invoke });

test("alarm log export suppresses duplicate requests and leaves setup and playback alone", async () => {
  const pending = deferred();
  const h = android((name) => name === command ? pending.promise : undefined);
  const before = h.evaluate("JSON.stringify(state)");
  const first = h.evaluate("exportAndroidAlarmLogs()");
  assert.equal(h.el("#android-alarm-log-export").disabled, true);
  await h.evaluate("exportAndroidAlarmLogs()");
  assert.equal(h.calls.filter(({ command: name }) => name === command).length, 1);
  pending.resolve(saved());
  await first;
  assert.equal(h.el("#android-alarm-log-export").disabled, false);
  assert.equal(h.el("#android-alarm-log-export").textContent, "Export alarm logs");
  assert.match(h.el("#android-alarm-log-status").textContent, /Saved alarm logs/);
  assert.equal(h.evaluate("JSON.stringify(state)"), before);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].args, undefined);
});

test("cancelling log export permits a later save", async () => {
  let count = 0;
  const h = android(() => ++count === 1 ? null : saved());
  await h.evaluate("exportAndroidAlarmLogs()");
  assert.equal(h.el("#android-alarm-log-status").textContent, "Export cancelled.");
  assert.equal(h.el("#android-alarm-log-export").disabled, false);
  await h.evaluate("exportAndroidAlarmLogs()");
  assert.match(h.el("#android-alarm-log-status").textContent, /Saved/);
  assert.equal(count, 2);
});

for (const [scenario, failures] of [
  ["save refusal", ["Document provider refused the write"]],
  ["timeout then unfinished provider", [
    "Alarm log export timed out. Android may still be finishing the selected file.",
    "An earlier alarm log export is still finishing. Try again later.",
  ]],
]) {
  test(`alarm log export clears failure after ${scenario} and a successful retry`, async () => {
    let count = 0;
    const h = android(() => {
      if (count < failures.length) throw new Error(failures[count++]);
      return saved();
    });
    const button = h.el("#android-alarm-log-export");
    const status = h.el("#android-alarm-log-status");
    for (const failure of failures) {
      await h.evaluate("exportAndroidAlarmLogs()");
      assert.equal(button.disabled, false);
      assert.equal(button.textContent, "Export alarm logs");
      assert.equal(status.classList.contains("bad"), true);
      assert.ok(status.textContent.includes(failure));
      assert.match(status.textContent, /Try again\.$/);
    }
    await h.evaluate("exportAndroidAlarmLogs()");
    assert.equal(status.textContent, "Saved alarm logs.");
    assert.equal(status.classList.contains("bad"), false);
  });
}

test("saved logs report dropped, unwritten and recovered incomplete entries", async () => {
  for (const [extra, details] of [
    [{ partial: true }, ""], [{ droppedRecords: 4 }, " (4 dropped)"],
    [{ writeFailures: 2 }, " (2 write failures)"], [{ recoveredIncompleteData: true }, " (incomplete entries recovered)"],
  ]) {
    const h = android(() => saved(extra));
    await h.evaluate("exportAndroidAlarmLogs()");
    const message = h.el("#android-alarm-log-status");
    assert.equal(message.textContent, `Saved alarm logs. Some log entries were unavailable${details}.`);
    assert.equal(message.classList.contains("warn"), true);
  }
});

test("normal bounded-history rotation is shown as a neutral note", async () => {
  const h = android(() => saved({ historyTruncated: true }));
  await h.evaluate("exportAndroidAlarmLogs()");
  const message = h.el("#android-alarm-log-status");
  assert.match(message.textContent, /Older entries were rotated out/);
  assert.doesNotMatch(message.textContent, /unavailable|failures/);
  assert.equal(message.classList.contains("warn"), false);
});

test("Android export wiring uses its plugin command and desktop has no export action", async () => {
  const h = android(() => saved());
  h.evaluate("wire()");
  await h.el("#android-alarm-log-export").dispatch("click");
  assert.equal(h.calls.filter(({ command: name }) => name === command).length, 1);
  const desktop = createHarness();
  desktop.evaluate("wire()");
  await desktop.evaluate("exportAndroidAlarmLogs()");
  assert.equal(desktop.calls.length, 0);
  assert.equal(desktop.el("#android-alarm-log-export").handlers.has("click"), false);
});

test("alarm log export declarations connect the Android capability, command and document callback", () => {
  const tauri = path.resolve(__dirname, "../../src-tauri");
  const plugin = path.join(tauri, "plugins/tauri-plugin-android-audio");
  const read = (relative) => fs.readFileSync(path.join(plugin, relative), "utf8")
    .replace(/\/\*[\s\S]*?\*\/|^[\t ]*\/\/.*$/gm, "");
  const capability = JSON.parse(fs.readFileSync(path.join(tauri, "capabilities/android.json"), "utf8"));
  assert.ok(capability.permissions.includes("android-audio:default"));
  const handler = read("src/lib.rs").match(/generate_handler!\[([^\]]*)\]/)?.[1];
  assert.match(handler ?? "", /^\s*commands::export_alarm_logs\s*,/m);
  const commands = read("build.rs").match(/COMMANDS:[^=]*=\s*&\[([^\]]*)\]/)?.[1];
  assert.match(commands ?? "", /^\s*"export_alarm_logs"\s*,/m);
  const defaults = read("permissions/default.toml").match(/^\[default\]\s*[^\[]*?\bpermissions\s*=\s*\[([^\]]*)\]/m)?.[1];
  assert.match(defaults ?? "", /^\s*"allow-export-alarm-logs"\s*,?\s*$/m);
  const grant = read("permissions/autogenerated/commands/export_alarm_logs.toml").split(/^\[\[permission\]\]/m)
    .find(entry => /^identifier\s*=\s*"allow-export-alarm-logs"\s*$/m.test(entry));
  assert.match(grant ?? "", /^commands\.allow\s*=\s*\[\s*"export_alarm_logs"\s*\]/m);
  const bridge = read("src/mobile.rs").match(/^pub\(super\) fn export_alarm_logs\b[\s\S]*?^}/m)?.[0];
  assert.match(bridge ?? "", /\.run_mobile_plugin\("exportAlarmLogs", \(\)\)/);
  const kotlin = read("android/src/main/java/com/aerowave/audio/AndroidAudioPlugin.kt");
  const execute = kotlin.match(/@Command\s+fun exportAlarmLogs\([\s\S]*?^  }/m)?.[0];
  const callback = execute?.match(/startActivityForResult\(invoke, intent, "(\w+)"\)/)?.[1];
  assert.ok(callback);
  const method = kotlin.match(new RegExp(`@ActivityCallback\\s+fun ${callback}\\([\\s\\S]*?^  }`, "m"))?.[0];
  assert.match(method ?? "", /AlarmLogDocuments\.writeResult\(activity, result, alarmLogExportName, request\)/);
});

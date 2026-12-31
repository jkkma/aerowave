const assert = require("node:assert/strict");
const test = require("node:test");
const { createHarness, deferred, Element } = require("./frontend-harness.cjs");

function editorHarness(options) {
  const h = createHarness(options);
  const days = Array.from({ length: 7 }, (_, day) => {
    const button = new Element("button");
    button.dataset.day = String(day);
    return button;
  });
  const presets = ["once", "weekdays", "weekends", "daily"].map((repeat) => {
    const button = new Element("button");
    button.dataset.repeat = repeat;
    return button;
  });
  h.queries.set("#al-days button", days);
  h.queries.set("#al-repeat-presets .chip", presets);
  h.evaluate('clockNow = {hour:6, minute:0}; state.stations = [{id:"radio",name:"Morning radio"}]; wire()');
  return { h, days, presets };
}

test("repeat presets, custom days and Ring in keep the saved repeat and accessible state in sync", async () => {
  const { h, days, presets } = editorHarness({ invoke: command => command === "local_time" ? { hour: 8, minute: 15 } : undefined });
  h.evaluate("openAlarmEditor(null)");
  h.el("#al-station").value = "radio";
  await presets[1].dispatch("click");
  assert.deepEqual(Array.from(h.evaluate("editorDays")), [0, 1, 2, 3, 4]);
  assert.equal(presets[1].getAttribute("aria-pressed"), "true");
  await days[4].dispatch("click");
  assert.deepEqual(Array.from(h.evaluate("editorDays")), [0, 1, 2, 3]);
  assert.equal(presets.every(button => button.getAttribute("aria-pressed") === "false"), true);
  assert.match(h.el("#al-dayhint").textContent, /Mon, Tue, Wed, Thu/);
  await h.evaluate("setEditorTimeIn(15)");
  assert.equal(days.every(button => button.getAttribute("aria-pressed") === "false"), true);
  assert.equal(presets[0].getAttribute("aria-pressed"), "true");
  assert.equal(h.evaluate("editorDays.length"), 0);
  assert.match(h.el("#al-dayhint").textContent, /Once.*08:15/);
});

test("a repeat choice supersedes an unresolved Ring in without resetting the chosen schedule", async () => {
  const local = deferred();
  const { h, presets } = editorHarness({ invoke: command => command === "local_time" ? local.promise : undefined });
  h.evaluate("openAlarmEditor(null)");
  h.el("#al-station").value = "radio";
  const pending = h.evaluate("setEditorTimeIn(30)");
  await presets[2].dispatch("click");
  local.resolve({ hour: 8, minute: 30 });
  await pending;
  assert.deepEqual(Array.from(h.evaluate("editorDays")), [5, 6]);
  assert.equal(h.el("#al-hour").value, "07");
  assert.equal(h.evaluate("editorQuickMins"), 0);
});

test("cancel closes the focused editor and restores its trigger without saving draft changes", async () => {
  const { h, presets } = editorHarness();
  const trigger = h.el("#btn-add-alarm");
  trigger.focus();
  await trigger.dispatch("click");
  assert.equal(h.document.activeElement, h.el("#al-hour"));
  assert.equal(h.el("#pane-alarms").classList.contains("editing"), true);
  h.el("#al-label").value = "Unsaved";
  await presets[3].dispatch("click");
  await h.el("#al-cancel").dispatch("click");
  assert.equal(h.document.activeElement, trigger);
  assert.equal(h.el("#pane-alarms").classList.contains("editing"), false);
  assert.equal(h.evaluate("state.alarms.length"), 0);
  assert.equal(h.calls.some(call => call.command === "save_alarms"), false);
});

test("collapsed snooze options retain custom values and summarize their actual behavior", () => {
  const { h } = editorHarness();
  h.evaluate(`openAlarmEditor({id:"saved",hour:7,minute:30,days:[0,2,4],enabled:false,
    source:{kind:"folder",path:"C:/Music/Morning"},volume:0.67,fadeSecs:13,
    snoozeMins:12,autoStopMins:17,autoSnoozes:4})`);
  assert.equal(h.el("#al-options").open, false);
  assert.match(h.el("#al-options-summary").textContent, /Snooze 12 min · Ring 17 min · Auto-snooze 4×/);
  const alarm = h.evaluate("readAlarmEditor().alarm");
  assert.equal(alarm.snoozeMins, 12);
  assert.equal(alarm.autoStopMins, 17);
  assert.equal(alarm.autoSnoozes, 4);
  assert.equal(alarm.fadeSecs, 13);
  assert.equal(alarm.volume, 0.67);
  assert.equal(alarm.enabled, false);
  assert.equal(h.el("#al-folderpath").textContent, "Morning");
  assert.equal(h.el("#al-folderpath").title, "C:/Music/Morning");
  h.el("#al-autostop").value = "0";
  h.evaluate("syncAutoSnooze()");
  assert.equal(h.el("#al-autosnooze").disabled, true);
  assert.match(h.el("#al-options-summary").textContent, /Ring until dismissed/);
  assert.doesNotMatch(h.el("#al-options-summary").textContent, /Auto-snooze/);
});

test("alarm enable and edit are independent button controls, and labels stay plain text", async () => {
  let native = [{id:"saved",hour:7,minute:30,days:[0,2],enabled:true,
    label:"<img src=x>",source:{kind:"station",stationId:"radio"}}];
  const { h } = editorHarness({ invoke: (command, args) => {
    if (command === "save_alarms") native = args.alarms;
    if (command === "get_state") return { alarms: native };
  } });
  h.context.initial = native;
  h.evaluate("state.alarms = initial; renderAlarms()");
  const row = h.el("#alarm-list").children[0];
  const [edit, toggle] = row.children;
  const sw = toggle.children[1];
  assert.equal(edit.tagName, "BUTTON");
  assert.equal(edit.children[1].textContent, "<img src=x>");
  assert.equal(edit.children[2].textContent, "Mon, Wed");
  sw.checked = false;
  await sw.dispatch("change");
  assert.equal(h.evaluate("state.alarms[0].enabled"), false);
  assert.equal(h.evaluate("editingAlarm"), null);
  assert.equal(h.calls.filter(call => call.command === "save_alarms").length, 1);
  await h.el("#alarm-list").children[0].children[0].dispatch("click");
  assert.equal(h.evaluate("editingAlarm.id"), "saved");
});

for (const enabled of [true, false]) {
  test(`a failed alarm ${enabled ? "disable" : "enable"} leaves the confirmed schedule intact`, async () => {
    const clone = (value) => JSON.parse(JSON.stringify(value));
    const wake = { id: "wake", label: "Wake", hour: 7, minute: 0, days: [0, 1, 2, 3, 4],
      enabled, source: { kind: "station", stationId: "radio" } };
    const other = { ...wake, id: "other", label: "Other", hour: 20 };
    let native = clone([wake, other]);
    let saves = 0;
    const { h } = editorHarness({ invoke: (command, args) => {
      if (command === "save_alarms" && ++saves === 1) return Promise.reject(new Error("disk full"));
      if (command === "save_alarms") native = clone(args.alarms);
      if (command === "get_state") return { alarms: clone(native) };
    } });
    h.context.initial = clone(native);
    h.evaluate("state.alarms = initial; renderAlarms()");

    const row = h.el("#alarm-list").children.find((item) => item.dataset.id === "wake");
    const sw = row.children[1].children[1];
    sw.checked = !enabled;
    await sw.dispatch("change");
    assert.equal(h.evaluate("state.alarms.find(a => a.id === 'wake').enabled"), enabled);
    assert.equal(native[0].enabled, enabled);
    assert.equal(h.el("#alarm-list").children.find((item) => item.dataset.id === "wake")
      .children[1].children[1].checked, enabled);

    await h.evaluate("saveAlarms(state.alarms.map(a => a.id === 'other' ? {...a, label: 'Changed'} : a))");
    assert.equal(native.find((alarm) => alarm.id === "wake").enabled, enabled);
    assert.equal(native.find((alarm) => alarm.id === "other").label, "Changed");
  });
}

test("a failed alarm deletion leaves the row and later saves preserve it", async () => {
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const wake = { id: "wake", label: "Wake", hour: 7, minute: 0, days: [0], enabled: true,
    source: { kind: "station", stationId: "radio" } };
  const other = { ...wake, id: "other", label: "Other", hour: 20 };
  let native = clone([wake, other]);
  let saves = 0;
  const { h } = editorHarness({ invoke: (command, args) => {
    if (command === "save_alarms" && ++saves === 1) return Promise.reject(new Error("disk full"));
    if (command === "save_alarms") native = clone(args.alarms);
    if (command === "get_state") return { alarms: clone(native) };
  } });
  h.context.initial = clone(native);
  h.evaluate("state.alarms = initial; renderAlarms(); openAlarmEditor(state.alarms[0])");

  await h.el("#al-delete").dispatch("click");
  assert.deepEqual(Array.from(h.evaluate("state.alarms.map(a => a.id)")), ["wake", "other"]);
  assert.equal(h.evaluate("editingAlarm.id"), "wake");
  assert.equal(h.evaluate("alarmEditorSaving"), false);
  assert.equal(h.el("#alarm-editor").getAttribute("aria-busy"), null);

  await h.evaluate("saveAlarms(state.alarms.map(a => a.id === 'other' ? {...a, label: 'Changed'} : a))");
  assert.deepEqual(native.map((alarm) => alarm.id), ["wake", "other"]);
  assert.equal(native[1].label, "Changed");
});

test("a successful deletion with failed readback cannot be revived by a stale alarm list", async () => {
  const wake = { id: "wake", label: "Wake", hour: 7, minute: 0, days: [0], enabled: true,
    source: { kind: "station", stationId: "radio" } };
  let native = [wake];
  let readbackFails = true;
  const { h } = editorHarness({ invoke: (command, args) => {
    if (command === "save_alarms") native = args.alarms;
    if (command === "get_state") return readbackFails
      ? Promise.reject(new Error("readback unavailable")) : { alarms: native };
  } });
  h.context.initial = [wake];
  h.evaluate("state.alarms = initial; renderAlarms(); openAlarmEditor(state.alarms[0])");

  await h.el("#al-delete").dispatch("click");
  assert.deepEqual(native, []);
  assert.equal(h.evaluate("state.alarms.length"), 1);
  assert.equal(h.evaluate("alarmReadbackPending"), true);
  assert.match(h.el("#al-sourcenote").textContent, /may have saved/);

  assert.equal(await h.evaluate("saveAlarms()"), false);
  assert.equal(h.calls.filter((call) => call.command === "save_alarms").length, 1);
  assert.deepEqual(native, []);

  readbackFails = false;
  assert.equal(await h.evaluate("saveAlarms()"), false);
  assert.equal(h.evaluate("state.alarms.length"), 0);
  assert.equal(h.evaluate("alarmReadbackPending"), false);
  assert.equal(h.calls.filter((call) => call.command === "save_alarms").length, 1);
  assert.equal(await h.evaluate("saveAlarms()"), true);
  assert.deepEqual(native, []);
});

test("alarm controls ignore another action while their save is pending", async () => {
  const pending = deferred();
  const wake = { id: "wake", label: "Wake", hour: 7, minute: 0, days: [0], enabled: true,
    source: { kind: "station", stationId: "radio" } };
  let native = [wake];
  const { h } = editorHarness({ invoke: (command, args) => {
    if (command === "save_alarms") return pending.promise.then(() => { native = args.alarms; });
    if (command === "get_state") return { alarms: native };
  } });
  h.context.initial = [wake];
  h.evaluate("state.alarms = initial; renderAlarms()");
  const switchButton = h.el("#alarm-list").children[0].children[1].children[1];
  switchButton.checked = false;
  const saving = switchButton.dispatch("change");
  assert.equal(h.el("#alarm-list").children[0].children[1].children[1].disabled, true);
  switchButton.checked = false;
  await switchButton.dispatch("change");
  assert.equal(h.calls.filter((call) => call.command === "save_alarms").length, 1);
  pending.resolve();
  await saving;
  assert.equal(h.evaluate("state.alarms[0].enabled"), false);
});

test("invalid alarm time fails without clamping or misattributing to the station select", async () => {
  const { h } = editorHarness();
  h.evaluate("openAlarmEditor(null)");
  h.el("#al-station").value = "radio";
  h.el("#al-hour").value = "2x";
  h.el("#al-minute").value = "60";

  await h.el("#al-hour").dispatch("blur");
  assert.equal(h.el("#al-hour").value, "2x");
  assert.equal(h.el("#al-hour").getAttribute("aria-invalid"), "true");
  assert.equal(h.el("#al-hour").getAttribute("aria-describedby"), "al-time-note");
  assert.equal(h.el("#al-station").getAttribute("aria-invalid"), "false");
  assert.equal(h.el("#al-time-note").hidden, false);
  assert.match(h.el("#al-time-note").textContent, /hour from 0 to 23/i);

  await h.el("#alarm-editor").dispatch("submit");
  assert.equal(h.document.activeElement, h.el("#al-hour"));
  assert.equal(h.el("#al-station").getAttribute("aria-invalid"), "false");
  assert.equal(h.calls.some(c => c.command === "save_alarms"), false);

  h.el("#al-hour").value = "08";
  await h.el("#al-hour").dispatch("input");
  assert.equal(h.el("#al-hour").getAttribute("aria-invalid"), "false");

  await h.el("#alarm-editor").dispatch("submit");
  assert.equal(h.el("#al-minute").getAttribute("aria-invalid"), "true");
  assert.equal(h.el("#al-minute").getAttribute("aria-describedby"), "al-time-note");
  assert.equal(h.document.activeElement, h.el("#al-minute"));
  assert.match(h.el("#al-time-note").textContent, /minute from 00 to 59/i);
});

test("alarm switch toggle retains focus after async save completes", async () => {
  const pending = deferred();
  const wake = { id: "wake", label: "Wake", hour: 7, minute: 0, days: [], enabled: true,
    source: { kind: "station", stationId: "radio" } };
  let native = [wake];
  const { h } = editorHarness({ invoke: (command, args) => {
    if (command === "save_alarms") return pending.promise.then(() => { native = args.alarms; });
    if (command === "get_state") return { alarms: native };
  } });
  const pane = h.el("#pane-alarms");
  pane.id = "pane-alarms";
  pane.classList.add("on");
  h.context.initial = [wake];
  h.evaluate("state.alarms = initial; renderAlarms()");
  const sw = h.el("#alarm-list").children[0].children[1].children[1];
  sw.focus();
  sw.checked = false;
  const saving = sw.dispatch("change");
  // Simulate Chromium dropping focus from a disabled switch during save.
  h.document.body.focus();
  pending.resolve();
  await saving;
  const rebuilt = h.el("#alarm-list").children[0].children[1].children[1];
  assert.equal(rebuilt.disabled, false);
  assert.equal(h.document.activeElement, rebuilt);
});

test("alarm list and repeat sorting fall back safely without Array.prototype.toSorted", () => {
  const { h } = editorHarness();
  h.evaluate("Array.prototype.toSorted = undefined");
  h.context.initial = [
    { id: "late", hour: 9, minute: 30, days: [], enabled: true, source: { kind: "station", stationId: "radio" } },
    { id: "early", hour: 6, minute: 15, days: [4, 1], enabled: true, source: { kind: "station", stationId: "radio" } },
  ];
  h.evaluate("state.alarms = initial; renderAlarms()");
  assert.deepEqual(Array.from(h.el("#alarm-list").children.map(row => row.dataset.id)), ["early", "late"]);
  h.evaluate("openAlarmEditor(state.alarms[1])");
  h.el("#al-station").value = "radio";
  h.evaluate("editorDays = [5, 1, 3]");
  assert.deepEqual(Array.from(h.evaluate("readAlarmEditor().alarm.days")), [1, 3, 5]);
});

test("12-hour meridiem and stepper clicks never coerce invalid time text and time errors stay separate from source errors", async () => {
  const h = createHarness();
  const meridiem = ["am", "pm"].map((ampm) => {
    const button = new Element("button");
    button.dataset.ampm = ampm;
    return button;
  });
  const steppers = [
    Object.assign(new Element("button"), { dataset: { step: "hour", dir: "1" }, ownerDocument: h.document }),
    Object.assign(new Element("button"), { dataset: { step: "minute", dir: "1" }, ownerDocument: h.document }),
  ];
  h.queries.set("#al-meridiem .chip", meridiem);
  h.queries.set(".stepper", steppers);
  h.queries.set("#al-days button", Array.from({ length: 7 }, (_, d) => Object.assign(new Element("button"), { dataset: { day: String(d) } })));
  h.queries.set("#al-repeat-presets .chip", ["once", "weekdays", "weekends", "daily"].map(r => Object.assign(new Element("button"), { dataset: { repeat: r } })));
  h.evaluate('clockNow = {hour: 6, minute: 0}; state.stations = []; state.settings.clock24h = false; wire()');

  h.evaluate("openAlarmEditor(null)");
  await h.el("#alarm-editor").dispatch("submit");
  assert.equal(h.el("#al-station").getAttribute("aria-invalid"), "true");
  assert.equal(h.el("#al-station").getAttribute("aria-describedby"), "al-sourcenote");
  const stationError = h.el("#al-sourcenote").textContent;
  assert.match(stationError, /add a station/i);

  h.el("#al-hour").value = "2x";
  await h.el("#al-hour").dispatch("blur");
  assert.equal(h.el("#al-hour").getAttribute("aria-invalid"), "true");
  assert.equal(h.el("#al-hour").getAttribute("aria-describedby"), "al-time-note");
  assert.match(h.el("#al-time-note").textContent, /1 to 12/);
  assert.equal(h.el("#al-sourcenote").textContent, stationError);
  assert.equal(h.el("#al-station").getAttribute("aria-invalid"), "true");

  await meridiem[1].dispatch("click");
  assert.equal(h.el("#al-hour").value, "2x");
  assert.equal(meridiem[1].getAttribute("aria-pressed"), "true");
  await steppers[0].dispatch("click");
  assert.equal(h.el("#al-hour").value, "2x");
  await h.el("#alarm-editor").dispatch("submit");
  assert.equal(h.calls.some(c => c.command === "save_alarms"), false);
});

test("clock24h toggle validates drafts in the old format before converting or revalidating", async () => {
  const afternoon = {
    id: "afternoon",
    label: "Afternoon",
    hour: 14,
    minute: 30,
    days: [],
    enabled: true,
    source: { kind: "station", stationId: "radio" },
  };
  let nativeAlarms = [{ ...afternoon }];
  let nativeSettings = { clock24h: true };
  const savedPayloads = [];
  const { h } = editorHarness({
    invoke: (command, args) => {
      if (command === "save_alarms") {
        nativeAlarms = args.alarms.map((alarm) => ({ ...alarm }));
        savedPayloads.push(nativeAlarms);
        return true;
      }
      if (command === "save_settings") {
        nativeSettings = { ...args.settings };
        return true;
      }
      if (command === "get_state") {
        return {
          stations: [{ id: "radio", name: "Morning radio" }],
          alarms: nativeAlarms,
          settings: nativeSettings,
        };
      }
    },
  });
  const meridiem = ["am", "pm"].map((ampm) => {
    const button = new Element("button");
    button.dataset.ampm = ampm;
    return button;
  });
  const clockRow = new Element("div");
  clockRow.dataset.setting = "clock24h";
  const clockLabel = new Element("span");
  clockLabel.textContent = "24-hour clock";
  const clockSwitch = new Element("input");
  clockSwitch.classList.add("sw");
  clockSwitch.checked = true;
  clockRow.append(clockLabel, clockSwitch);
  h.queries.set("#al-meridiem .chip", meridiem);
  h.queries.set(".settings .row", [clockRow]);
  h.context.initialAlarms = nativeAlarms;
  h.evaluate("state.alarms = initialAlarms; state.settings.clock24h = true; wire()");

  h.evaluate("openAlarmEditor(null)");
  h.el("#al-station").value = "radio";
  h.el("#al-hour").value = "2x";
  clockSwitch.checked = false;
  await clockSwitch.dispatch("change");
  assert.equal(h.el("#al-hour").value, "2x");
  assert.equal(h.el("#al-meridiem").hidden, false);
  assert.equal(h.el("#al-hour").getAttribute("aria-invalid"), "true");
  assert.match(h.el("#al-time-note").textContent, /1 to 12/);
  await h.el("#alarm-editor").dispatch("submit");
  assert.equal(savedPayloads.length, 0);

  h.el("#al-hour").value = "13";
  clockSwitch.checked = true;
  await clockSwitch.dispatch("change");
  assert.equal(h.el("#al-hour").value, "13");
  assert.equal(h.el("#al-meridiem").hidden, true);
  assert.equal(h.el("#al-hour").getAttribute("aria-invalid"), "false");
  assert.equal(h.el("#al-time-note").textContent, "");

  h.el("#al-hour").value = "14";
  h.el("#al-minute").value = "60";
  clockSwitch.checked = false;
  await clockSwitch.dispatch("change");
  assert.equal(h.el("#al-hour").value, "2");
  assert.equal(h.el("#al-minute").value, "60");
  assert.equal(meridiem[1].getAttribute("aria-pressed"), "true");
  assert.equal(h.el("#al-minute").getAttribute("aria-invalid"), "true");
  assert.equal(h.el("#al-hour").getAttribute("aria-invalid"), "false");

  h.el("#al-minute").value = "05";
  await h.el("#alarm-editor").dispatch("submit");
  assert.equal(savedPayloads.length, 1);
  assert.equal(savedPayloads[0][1].hour, 14);
  assert.equal(savedPayloads[0][1].minute, 5);

  // Settings-switch path: 14:30 in 12h (2:30 PM) -> minute 60 -> switch to 24h -> fix minute 05 -> Save 14:05.
  await h.evaluate("flushSettings()");
  h.evaluate("openAlarmEditor(state.alarms[0])");
  h.el("#al-station").value = "radio";
  assert.equal(h.el("#al-hour").value, "2");
  assert.equal(meridiem[1].getAttribute("aria-pressed"), "true");
  h.el("#al-minute").value = "60";
  clockSwitch.checked = true;
  await clockSwitch.dispatch("change");
  assert.equal(h.el("#al-hour").value, "14");
  assert.equal(h.el("#al-minute").value, "60");
  assert.equal(h.el("#al-minute").getAttribute("aria-invalid"), "true");
  await h.el("#alarm-editor").dispatch("submit");
  assert.equal(savedPayloads.length, 1);
  h.el("#al-minute").value = "05";
  await h.el("#alarm-editor").dispatch("submit");
  assert.equal(savedPayloads.length, 2);
  assert.equal(savedPayloads[1][0].id, "afternoon");
  assert.equal(savedPayloads[1][0].hour, 14);
  assert.equal(savedPayloads[1][0].minute, 5);

  // settings-updated -> loadState() path: 14:05 in 12h -> minute 60 -> remote toggle to 24h -> fix minute 07 -> Save 14:07.
  await h.evaluate("flushSettings()");
  clockSwitch.checked = false;
  await clockSwitch.dispatch("change");
  await h.evaluate("flushSettings()");
  h.evaluate("openAlarmEditor(state.alarms[0])");
  h.el("#al-station").value = "radio";
  assert.equal(h.el("#al-hour").value, "2");
  assert.equal(meridiem[1].getAttribute("aria-pressed"), "true");
  h.el("#al-minute").value = "60";
  nativeSettings = { clock24h: true };
  await h.evaluate("loadState()");
  assert.equal(h.el("#al-hour").value, "14");
  assert.equal(h.el("#al-minute").value, "60");
  assert.equal(h.el("#al-minute").getAttribute("aria-invalid"), "true");
  h.el("#al-minute").value = "07";
  await h.el("#alarm-editor").dispatch("submit");
  assert.equal(savedPayloads.length, 3);
  assert.equal(savedPayloads[2][0].id, "afternoon");
  assert.equal(savedPayloads[2][0].hour, 14);
  assert.equal(savedPayloads[2][0].minute, 7);
});

test("Android keeps the alarm draft and native payload time after switching clock format in Settings", async (t) => {
  for (const clock24h of [false, true]) {
    for (const hour of [0, 12, 15]) {
      await t.test(`${clock24h ? "24h to 12h" : "12h to 24h"}, hour ${hour}`, async () => {
        const saved = {
          id: "wake", label: "Saved alarm", hour: hour === 15 ? 14 : hour, minute: 30, days: [],
          enabled: true, source: { kind: "station", stationId: "radio" },
        };
        let snapshot = { initialized: true, revision: 1, alarms: [saved], next: null };
        const h = createHarness({
          navigator: { userAgent: "Android 13" },
          invoke: (command, args) => {
            if (command.endsWith("|get_alarm_state") || command.endsWith("|test_alarm")) return snapshot;
            if (command.endsWith("|sync_alarms")) {
              snapshot = { ...snapshot, revision: snapshot.revision + 1, alarms: args.payload.alarms };
              return snapshot;
            }
          },
        });
        const tabs = ["alarms", "settings"].map(name => {
          const tab = h.el(`#tab-${name}`);
          tab.dataset.pane = name;
          return tab;
        });
        const panes = ["alarms", "settings"].map(name => {
          const pane = h.el(`#pane-${name}`);
          pane.id = `pane-${name}`;
          return pane;
        });
        const clockRow = new Element("div");
        clockRow.dataset.setting = "clock24h";
        const clockSwitch = new Element("input");
        clockSwitch.className = "sw";
        clockSwitch.checked = clock24h;
        clockRow.append(clockSwitch);
        const steppers = ["hour", "minute"].map(step => {
          const button = new Element("button");
          button.dataset = { step, dir: "1" };
          return button;
        });
        const meridiem = ["am", "pm"].map(ampm => {
          const button = new Element("button");
          button.dataset.ampm = ampm;
          return button;
        });
        h.queries.set(".tab", tabs);
        h.queries.set(".pane", panes);
        h.queries.set(".settings .row", [clockRow]);
        h.queries.set(".stepper", steppers);
        h.queries.set("#al-meridiem .chip", meridiem);
        h.context.snapshot = snapshot;
        h.context.initialClock24h = clock24h;
        h.evaluate(`state.stations = [{ id: "radio", name: "Morning radio" }];
          state.settings.clock24h = initialClock24h; wire(); applyAndroidAlarmState(snapshot)`);

        await tabs[0].dispatch("click");
        await h.el("#alarm-list").querySelector(".alarm-card-main").dispatch("click");
        // The fixture does not apply the browser's option selection to the select value.
        h.el("#al-station").value = h.el("#al-station").options.find(option => option.selected).value;
        if (hour === 15) await steppers[0].dispatch("click");
        await steppers[1].dispatch("click");
        await h.el("#al-name-edit").dispatch("click");
        h.el("#al-name-input").value = "Unsaved label";
        await h.el("#al-name-done").dispatch("click");

        await tabs[1].dispatch("click");
        assert.equal(panes[0].hidden, true);
        clockSwitch.checked = !clock24h;
        await clockSwitch.dispatch("change");
        await tabs[0].dispatch("click");
        assert.equal(h.el("#alarm-editor").hidden, false);
        assert.equal(h.el("#al-hour").value, clock24h ? String(hour % 12 || 12) : String(hour).padStart(2, "0"));
        assert.equal(h.el("#al-minute").value, "31");
        assert.equal(h.el("#al-meridiem").hidden, !clock24h);
        if (clock24h) assert.equal(meridiem[hour >= 12 ? 1 : 0].getAttribute("aria-pressed"), "true");

        await h.el("#al-test").dispatch("click");
        const testCall = h.calls.find(call => call.command.endsWith("|test_alarm"));
        assert.ok(testCall, h.el("#al-sourcenote").textContent);
        const testAlarm = testCall.args.payload.alarm;
        assert.deepEqual([testAlarm.hour, testAlarm.minute, testAlarm.label], [hour, 31, "Unsaved label"]);
        assert.equal(snapshot.alarms[0], saved);

        await h.el("#alarm-editor").dispatch("submit");
        const saveCall = h.calls.find(call => call.command.endsWith("|sync_alarms"));
        assert.ok(saveCall, h.el("#al-sourcenote").textContent);
        const saveAlarm = saveCall.args.payload.alarms[0];
        assert.deepEqual([saveAlarm.hour, saveAlarm.minute, saveAlarm.label], [hour, 31, "Unsaved label"]);
        assert.equal(h.el("#alarm-editor").hidden, true);
      });
    }
  }
});

test("invalid alarm time fields focus without preventScroll and scroll into view", async () => {
  const { h } = editorHarness();
  const focusCalls = [];
  const scrollCalls = [];
  const hour = h.el("#al-hour");
  const baseFocus = hour.focus.bind(hour);
  hour.focus = (options) => {
    focusCalls.push(options ?? null);
    baseFocus(options);
  };
  hour.scrollIntoView = (options) => {
    scrollCalls.push(options ?? null);
  };

  h.evaluate("openAlarmEditor(null)");
  h.el("#al-station").value = "radio";
  focusCalls.length = 0;
  scrollCalls.length = 0;
  hour.value = "2x";
  await h.el("#alarm-editor").dispatch("submit");
  assert.equal(h.document.activeElement, hour);
  assert.deepEqual(Array.from(focusCalls), [null]);
  assert.deepEqual(JSON.parse(JSON.stringify(scrollCalls)), [{ block: "nearest" }]);
});

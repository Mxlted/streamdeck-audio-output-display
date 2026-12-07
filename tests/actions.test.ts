import assert from "node:assert/strict";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import streamDeck, {
    type DidReceiveSettingsEvent, type KeyAction, type KeyDownEvent, type WillAppearEvent,
    type WillDisappearEvent,
} from "@elgato/streamdeck";
import type { JsonObject } from "@elgato/utils";
import { AudioDeviceAction, type AudioDeviceSettings } from "../src/actions/audio-device.js";
import { SetDefaultDevicesAction, SetDefaultInputDeviceAction, SetDefaultOutputDeviceAction, type SetDefaultDeviceSettings } from "../src/actions/set-default-device.js";
import type { DetectionResult } from "../src/audio/detector.js";
import type { AudioDefaultDeviceSetter, DeviceSelection, PairSwitchOptions, RoleScope, SetDefaultDeviceRequest, SetDefaultDeviceResult } from "../src/audio/default-device-setter.js";
import { getLogger, initLogger, LogLevel } from "../src/utils/logger.js";

initLogger({ logDir: ".test-dist/logs", minLevel: LogLevel.ERROR });

function fakeSetter(overrides: Partial<Pick<AudioDefaultDeviceSetter, "setDefault" | "setPair" | "listDevices">> = {}) {
    return {
        listDevices: async () => [],
        setDefault: () => assert.fail("unexpected single switch"),
        setPair: () => assert.fail("unexpected paired switch"),
        ...overrides,
    };
}

function switchResult(device: DeviceSelection, id = device.id): SetDefaultDeviceResult {
    return { name: device.name, deviceId: id, matchedBy: id === device.id ? "endpoint-id" : "exact-name" };
}

function deckKey<T extends JsonObject>(id: string, settings: T) {
    const titles: string[] = [];
    const saved: T[] = [];
    const feedback: string[] = [];
    const state = { settings };
    const key = {
        id,
        isKey: () => true,
        setTitle: async (title: string) => { titles.push(title); },
        getSettings: async () => state.settings,
        setSettings: async (value: T) => { saved.push(value); state.settings = value; },
        showOk: async () => { feedback.push("ok"); },
        showAlert: async () => { feedback.push("alert"); },
    } as unknown as KeyAction<T>;
    const event = () => ({
        action: key,
        payload: {
            settings: state.settings, controller: "Keypad" as const, isInMultiAction: false as const,
            coordinates: { row: 0, column: 0 }, resources: {},
        },
    });
    return { state, titles, saved, feedback, event };
}

function stubCache(t: TestContext, load: () => Promise<JsonObject> = async () => ({})) {
    t.mock.method(streamDeck.settings, "getGlobalSettings", load);
    return t.mock.method(streamDeck.settings, "setGlobalSettings", async () => undefined);
}

test("automatic keys share reads, use current settings and skip unchanged titles and fixed labels", async (t) => {
    const saved = stubCache(t);
    const read = Promise.withResolvers<DetectionResult>();
    const detect = t.mock.fn(() => read.promise);
    const action = new AudioDeviceAction({ detector: { detect } });
    const a = deckKey<AudioDeviceSettings>("a", {});
    const b = deckKey<AudioDeviceSettings>("b", {});
    const fixed = deckKey<AudioDeviceSettings>("c", { customLabel: "Studio" });
    for (const key of [a, b, fixed]) action.onWillAppear(key.event() as WillAppearEvent<AudioDeviceSettings>);
    b.state.settings = { nameStyle: "model" };
    action.onDidReceiveSettings(b.event() as DidReceiveSettingsEvent<AudioDeviceSettings>);
    read.resolve({ name: "Speakers (Focusrite)", source: "watcher" });
    await tick();
    assert.equal(detect.mock.callCount(), 1);
    assert.deepEqual(a.titles, ["…", "Speakers"]);
    assert.deepEqual(b.titles, ["…", "Focusrite"]);

    await action.onKeyDown(a.event() as KeyDownEvent<AudioDeviceSettings>);
    await action.onKeyDown(fixed.event() as KeyDownEvent<AudioDeviceSettings>);
    assert.equal(detect.mock.callCount(), 2);
    assert.equal(saved.mock.callCount(), 1);
    assert.deepEqual(a.titles, ["…", "Speakers"]);
    assert.deepEqual(b.titles, ["…", "Focusrite"]);
    assert.deepEqual(fixed.titles, ["Studio"]);
});

test("a slow cache reply cannot block a live read or replace a newer output", async (t) => {
    const cached = Promise.withResolvers<JsonObject>();
    stubCache(t, () => cached.promise);
    const action = new AudioDeviceAction({ detector: { detect: async () => ({ name: "TV", source: "watcher" }) } });
    const key = deckKey<AudioDeviceSettings>("a", {});
    action.onWillAppear(key.event() as WillAppearEvent<AudioDeviceSettings>);
    await tick();
    assert.equal(key.titles.at(-1), "TV");
    cached.resolve({ lastDefaultOutputName: "Old", lastDefaultOutputUpdatedAt: Date.now() });
    await tick();
    assert.deepEqual(key.titles, ["…", "TV"]);
});

test("an endpoint event burst triggers one fresh read and zero redraws for an unchanged output", async (t) => {
    stubCache(t);
    const detect = t.mock.fn(async (): Promise<DetectionResult> => ({ name: "TV", source: "watcher" }));
    const action = new AudioDeviceAction({ detector: { detect } });
    const key = deckKey<AudioDeviceSettings>("display", {});
    action.onWillAppear(key.event() as WillAppearEvent<AudioDeviceSettings>);
    await tick();
    for (let i = 0; i < 10; i++) action.scheduleRefreshAll();
    await delay(300);
    assert.equal(detect.mock.callCount(), 2);
    assert.deepEqual(key.titles, ["…", "TV"]);
});

test("clearing a fixed label after idle detects a new device even inside the memory cache window", async (t) => {
    stubCache(t);
    let name = "Speakers";
    const counts: number[] = [];
    const action = new AudioDeviceAction({
        detector: { detect: async () => ({ name, source: "watcher" }) },
        onActiveDetectionCountChanged: (n) => counts.push(n),
    });
    const key = deckKey<AudioDeviceSettings>("a", {});
    action.onWillAppear(key.event() as WillAppearEvent<AudioDeviceSettings>);
    await tick();
    key.state.settings = { customLabel: "Desk" };
    action.onDidReceiveSettings(key.event() as DidReceiveSettingsEvent<AudioDeviceSettings>);
    name = "Headset";
    key.state.settings = {};
    action.onDidReceiveSettings(key.event() as DidReceiveSettingsEvent<AudioDeviceSettings>);
    await tick();
    assert.equal(key.titles.at(-1), "Headset");
    assert.deepEqual(counts, [1, 0, 1]);
});

test("invalidating a failed in-flight read retries once and renders only currently visible keys", async (t) => {
    stubCache(t);
    const first = Promise.withResolvers<DetectionResult>();
    const detect = t.mock.fn(async (): Promise<DetectionResult> => ({ name: "Headset", source: "watcher" }));
    detect.mock.mockImplementationOnce(() => first.promise);
    const action = new AudioDeviceAction({ detector: { detect } });
    const a = deckKey<AudioDeviceSettings>("a", {});
    const b = deckKey<AudioDeviceSettings>("b", {});
    action.onWillAppear(a.event() as WillAppearEvent<AudioDeviceSettings>);
    action.onWillAppear(b.event() as WillAppearEvent<AudioDeviceSettings>);
    const press = action.onKeyDown(a.event() as KeyDownEvent<AudioDeviceSettings>);
    action.onWillDisappear({ ...b.event(), type: "willDisappear" } as WillDisappearEvent<AudioDeviceSettings>);
    first.reject(new Error("endpoint unplugged"));
    await press;
    assert.equal(detect.mock.callCount(), 2);
    assert.deepEqual(a.titles, ["…", "Headset"]);
    assert.deepEqual(b.titles, ["…"]);
    assert.deepEqual(a.feedback, []);
});

test("switches run in press order, suppress duplicate presses and retain key labels on failure", async (t) => {
    const logFailure = t.mock.method(getLogger(), "error", () => undefined);
    const first = Promise.withResolvers<SetDefaultDeviceResult>();
    const calls: SetDefaultDeviceRequest[] = [];
    const action = new SetDefaultOutputDeviceAction(fakeSetter({
        setDefault: async (request) => {
            calls.push(request);
            if (calls.length === 1) return first.promise;
            return { deviceId: request.fallbackDeviceId!, name: request.targetName!, matchedBy: "endpoint-id" };
        },
    }));
    const a = deckKey<SetDefaultDeviceSettings>("a", { selectedDeviceId: "1", selectedDeviceName: "Speakers" });
    const b = deckKey<SetDefaultDeviceSettings>("b", {
        selectedDeviceId: "2", selectedDeviceName: "Headset", roleScope: "communications",
    });
    await action.onWillAppear(a.event() as WillAppearEvent<SetDefaultDeviceSettings>);
    const presses = [a, a, b, a].map((key) => action.onKeyDown(key.event() as KeyDownEvent<SetDefaultDeviceSettings>));
    await tick();
    assert.equal(calls.length, 1);
    first.reject(new Error("device disconnected"));
    await Promise.all(presses);
    assert.deepEqual(calls.map((c) => [c.fallbackDeviceId, c.roleScope]), [
        ["1", "all"], ["2", "communications"], ["1", "all"],
    ]);
    assert.deepEqual(a.titles, ["Speakers"]);
    assert.deepEqual(a.feedback, ["alert", "ok"]);
    assert.deepEqual(b.feedback, ["ok"]);
    assert.deepEqual(a.saved, []);
    assert.equal(logFailure.mock.callCount(), 1);
});

test("device ID recovery preserves inspector edits and never overwrites a new selection", async () => {
    for (const changedDevice of [false, true]) {
        const result = Promise.withResolvers<SetDefaultDeviceResult>();
        const action = new SetDefaultOutputDeviceAction(fakeSetter({ setDefault: () => result.promise }));
        const key = deckKey<SetDefaultDeviceSettings>("a", { fallbackDeviceId: "old", targetName: "Headset" });
        const press = action.onKeyDown(key.event() as KeyDownEvent<SetDefaultDeviceSettings>);
        key.state.settings = {
            ...key.state.settings, roleScope: "standard", extra: "retain",
            ...(changedDevice ? { selectedDeviceName: "TV", selectedDeviceId: "tv" } : {}),
        };
        result.resolve({ deviceId: "new", name: "Headset", matchedBy: "exact-name" });
        await press;
        assert.deepEqual(key.saved, changedDevice ? [] : [{
            selectedDeviceId: "new", selectedDeviceName: "Headset", roleScope: "standard", extra: "retain",
        }]);
    }
});

test("a paired key identifies a missing selection before requesting any switch", async () => {
    const action = new SetDefaultDevicesAction(fakeSetter());
    const device = { id: "id", name: "USB" };
    const cases: [SetDefaultDeviceSettings, string][] = [
        [{}, "Pick\nDevices"], [{ output: device }, "Pick\nInput"], [{ input: device }, "Pick\nOutput"],
    ];
    for (const [settings, title] of cases) {
        const key = deckKey("pair", settings);
        await action.onKeyDown(key.event() as KeyDownEvent<SetDefaultDeviceSettings>);
        assert.deepEqual(key.titles, [title]);
        assert.deepEqual(key.feedback, ["alert"]);
    }
});

test("a paired press uses one scope for both devices and recovers only selections that still match", async () => {
    const completed = Promise.withResolvers<[SetDefaultDeviceResult, SetDefaultDeviceResult]>();
    const output = { id: "old-out", name: "Speakers (Desk)" };
    const input = { id: "old-in", name: "Microphone (USB)" };
    const key = deckKey<SetDefaultDeviceSettings>("pair", { output, input, roleScope: "communications" });
    let calls = 0;
    const action = new SetDefaultDevicesAction(fakeSetter({
        setPair: (out, mic, scope) => {
            calls++;
            assert.deepEqual([out, mic, scope], [output, input, "communications"]);
            return completed.promise;
        },
    }));
    await action.onWillAppear(key.event() as WillAppearEvent<SetDefaultDeviceSettings>);
    assert.deepEqual(key.titles, ["Desk\n+\nUSB"]);
    const press = action.onKeyDown(key.event() as KeyDownEvent<SetDefaultDeviceSettings>);
    await action.onKeyDown(key.event() as KeyDownEvent<SetDefaultDeviceSettings>);
    const newInput = { id: "other", name: "Boom mic" };
    key.state.settings = { output, input: newInput, roleScope: "standard", extra: "keep" };
    completed.resolve([
        { deviceId: "new-out", name: output.name, matchedBy: "exact-name" },
        { deviceId: "new-in", name: input.name, matchedBy: "exact-name" },
    ]);
    await press;
    assert.equal(calls, 1);
    assert.deepEqual(key.saved, [{
        output: { id: "new-out", name: output.name }, input: newInput, roleScope: "standard", extra: "keep",
    }]);
    assert.deepEqual(key.feedback, ["ok"]);
});

test("paired keys use only the visible optional devices and recover IDs into the matching role", async () => {
    const output = { id: "speakers", name: "Desk" };
    const input = { id: "mic", name: "Desk mic" };
    const headset = { id: "headphones", name: "Headset" };
    const boom = { id: "boom", name: "Headset mic" };
    const cases: [RoleScope, SetDefaultDeviceSettings, PairSwitchOptions][] = [
        ["standard", { communicationsOutput: headset, communicationsInput: boom }, { otherOutput: headset, otherInput: boom }],
        ["communications", { standardInput: boom }, { otherInput: boom }],
        ["communications", { standardOutput: headset, communicationsInput: boom }, { otherOutput: headset }],
        ["all", { standardInput: boom, communicationsOutput: headset }, {}],
        ["standard", {}, {}],
    ];
    for (const [scope, optional, expected] of cases) {
        const key = deckKey<SetDefaultDeviceSettings>("pair", { output, input, roleScope: scope, ...optional });
        const action = new SetDefaultDevicesAction(fakeSetter({
            setPair: async (out, mic, role, options) => {
                assert.deepEqual([out, mic, role, options], [output, input, scope, expected]);
                const other = [expected.otherOutput, expected.otherInput].flatMap((d) => d ? [switchResult(d, d.id + "-new")] : []);
                return [switchResult(out), switchResult(mic), ...other];
            },
        }));
        await action.onKeyDown(key.event() as KeyDownEvent<SetDefaultDeviceSettings>);
        assert.deepEqual(key.feedback, ["ok"]);
        const updated = { ...optional };
        if (expected.otherOutput) updated[scope === "standard" ? "communicationsOutput" : "standardOutput"] = { ...headset, id: "headphones-new" };
        if (expected.otherInput) updated[scope === "standard" ? "communicationsInput" : "standardInput"] = { ...boom, id: "boom-new" };
        assert.deepEqual(key.state.settings, { output, input, roleScope: scope, ...updated });
    }
});

test("a changed optional device queues another press and a late ID recovery keeps the new choice", async () => {
    const output = { id: "out", name: "Out" };
    const input = { id: "in", name: "In" };
    const oldMic = { id: "old", name: "First mic" };
    const newMic = { id: "new", name: "Second mic" };
    const key = deckKey<SetDefaultDeviceSettings>("split", { output, input, roleScope: "standard", communicationsInput: oldMic });
    const gate = Promise.withResolvers<void>();
    const calls: string[] = [];
    const action = new SetDefaultDevicesAction(fakeSetter({
        setPair: async (out, mic, _scope, options) => {
            assert.ok(typeof options === "object" && options.otherInput);
            const other = options.otherInput;
            calls.push(other.id);
            if (other.id === "old") await gate.promise;
            return [switchResult(out), switchResult(mic), switchResult(other, other.id === "old" ? "recovered" : other.id)];
        },
    }));
    const first = action.onKeyDown(key.event() as KeyDownEvent<SetDefaultDeviceSettings>);
    key.state.settings = { ...key.state.settings, communicationsInput: newMic };
    const second = action.onKeyDown(key.event() as KeyDownEvent<SetDefaultDeviceSettings>);
    await tick();
    assert.deepEqual(calls, ["old"]);
    gate.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(calls, ["old", "new"]);
    assert.deepEqual(key.feedback, ["ok", "ok"]);
    assert.deepEqual(key.saved, []);
});

test("a paired switch waits for earlier input and output writes and finishes before a later single switch", async () => {
    const render = Promise.withResolvers<SetDefaultDeviceResult>();
    const capture = Promise.withResolvers<SetDefaultDeviceResult>();
    const pair = Promise.withResolvers<[SetDefaultDeviceResult, SetDefaultDeviceResult]>();
    const calls: string[] = [];
    const setter = fakeSetter({
        setDefault: (request) => {
            calls.push(request.flow);
            return request.flow === "render" ? render.promise : capture.promise;
        },
        setPair: () => { calls.push("both"); return pair.promise; },
    });
    const out = new SetDefaultOutputDeviceAction(setter);
    const mic = new SetDefaultInputDeviceAction(setter);
    const both = new SetDefaultDevicesAction(setter);
    const singleSettings = { selectedDeviceId: "usb", selectedDeviceName: "USB" };
    const outKey = deckKey("out", singleSettings);
    const micKey = deckKey("mic", singleSettings);
    const device = { id: "usb", name: "USB" };
    const pairKey = deckKey("pair", { input: device, output: device });
    const first = out.onKeyDown(outKey.event() as KeyDownEvent<SetDefaultDeviceSettings>);
    const second = mic.onKeyDown(micKey.event() as KeyDownEvent<SetDefaultDeviceSettings>);
    const third = both.onKeyDown(pairKey.event() as KeyDownEvent<SetDefaultDeviceSettings>);
    const fourth = mic.onKeyDown(micKey.event() as KeyDownEvent<SetDefaultDeviceSettings>);
    await tick();
    assert.deepEqual(calls, ["render", "capture"]);
    const result = { name: "USB", deviceId: "usb", matchedBy: "endpoint-id" };
    render.resolve(result);
    await first;
    assert.deepEqual(calls, ["render", "capture"]);
    capture.resolve(result);
    await second;
    await tick();
    assert.deepEqual(calls, ["render", "capture", "both"]);
    pair.resolve([result, result]);
    await Promise.all([third, fourth]);
    assert.deepEqual(calls, ["render", "capture", "both", "capture"]);
});

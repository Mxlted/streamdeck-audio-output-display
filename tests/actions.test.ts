import assert from "node:assert/strict";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import streamDeck, {
    type DidReceiveSettingsEvent, type KeyAction, type KeyDownEvent, type WillAppearEvent,
    type WillDisappearEvent,
} from "@elgato/streamdeck";
import type { JsonObject } from "@elgato/utils";
import { AudioDeviceAction, type AudioDeviceSettings } from "../src/actions/audio-device.js";
import { SetDefaultOutputDeviceAction, type SetDefaultDeviceSettings } from "../src/actions/set-default-device.js";
import type { DetectionResult } from "../src/audio/detector.js";
import type { SetDefaultDeviceRequest, SetDefaultDeviceResult } from "../src/audio/default-device-setter.js";
import { getLogger, initLogger, LogLevel } from "../src/utils/logger.js";

initLogger({ logDir: ".test-dist/logs", minLevel: LogLevel.ERROR });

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
    const action = new SetDefaultOutputDeviceAction({
        listDevices: async () => [],
        setDefault: async (request) => {
            calls.push(request);
            if (calls.length === 1) return first.promise;
            return { deviceId: request.fallbackDeviceId!, name: request.targetName!, matchedBy: "endpoint-id" };
        },
    });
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
        const action = new SetDefaultOutputDeviceAction({ listDevices: async () => [], setDefault: () => result.promise });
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

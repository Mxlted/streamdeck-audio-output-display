import streamDeck from "@elgato/streamdeck";
import * as path from "node:path";
import * as url from "node:url";

import { AudioDeviceAction } from "./actions/audio-device.js";
import {
    SetDefaultDevicesAction,
    SetDefaultInputDeviceAction,
    SetDefaultOutputDeviceAction,
} from "./actions/set-default-device.js";
import { AudioDetector } from "./audio/detector.js";
import { AudioDefaultDeviceSetter, type AudioDeviceGroup } from "./audio/default-device-setter.js";
import { AudioWatcher } from "./audio/watcher.js";
import { initLogger, LogLevel as FileLogLevel } from "./utils/logger.js";

const WATCHER_IDLE_STOP_MS = 30000;
const debugLogging = process.env.DEFAULT_AUDIO_DEBUG === "1";

const here = path.dirname(url.fileURLToPath(import.meta.url));
const log = initLogger({
    logDir: path.resolve(here, "..", "logs"),
    minLevel: debugLogging ? FileLogLevel.DEBUG : FileLogLevel.INFO,
});
streamDeck.logger.setLevel(debugLogging ? "trace" : "info");
streamDeck.settings.useExperimentalMessageIdentifiers = true;

let watcherIdleTimer: NodeJS.Timeout | null = null;
let audioAction!: AudioDeviceAction;
let shuttingDown = false;
let needsWatcher = false;

const watcher = new AudioWatcher((ev) => {
    if (ev.type === "default-changed" && (ev.flow !== 0 || ev.role === 2)) return;
    audioAction.scheduleRefreshAll();
});

const detector = new AudioDetector((timeoutMs) =>
    watcher.getDefaultRenderName(timeoutMs),
);

audioAction = new AudioDeviceAction({
    detector,
    onActiveDetectionCountChanged: (activeCount) => {
        if (shuttingDown || needsWatcher === (activeCount > 0)) return;
        needsWatcher = activeCount > 0;
        if (needsWatcher) {
            if (watcherIdleTimer) {
                clearTimeout(watcherIdleTimer);
                watcherIdleTimer = null;
            }
            void watcher.start().catch((err) => {
                log.warn("plugin", "watcher unavailable; one-shot fallback remains active", err);
            });
            return;
        }

        if (watcherIdleTimer) clearTimeout(watcherIdleTimer);
        watcherIdleTimer = setTimeout(() => {
            watcherIdleTimer = null;
            watcher.stop();
        }, WATCHER_IDLE_STOP_MS);
        watcherIdleTimer.unref();
    },
});

streamDeck.actions.registerAction(audioAction);
const setter = new AudioDefaultDeviceSetter();
const switchActions = [
    new SetDefaultOutputDeviceAction(setter, refreshDevicePickers),
    new SetDefaultInputDeviceAction(setter, refreshDevicePickers),
    new SetDefaultDevicesAction(setter, refreshDevicePickers),
];
for (const action of switchActions) streamDeck.actions.registerAction(action);

function refreshDevicePickers(changed: AudioDeviceGroup): void {
    for (const action of switchActions) action.refreshDeviceList(changed);
}

function shutdown(reason: string, exitCode: number): void {
    if (shuttingDown) return;
    shuttingDown = true;
    process.exitCode = exitCode;
    log.info("plugin", `${reason}; shutting down with code ${exitCode}`);

    if (watcherIdleTimer) {
        clearTimeout(watcherIdleTimer);
        watcherIdleTimer = null;
    }
    watcher.stop();

    void log.flushAndWait(500);
    setTimeout(() => process.exit(exitCode), 750);
}

process.once("uncaughtException", (err) => {
    log.error("process", "uncaughtException", err);
    shutdown("fatal uncaught exception", 1);
});
process.once("unhandledRejection", (reason) => {
    log.error("process", "unhandledRejection", reason);
    shutdown("fatal unhandled rejection", 1);
});
process.once("SIGTERM", () => shutdown("received SIGTERM", 0));
process.once("SIGINT", () => shutdown("received SIGINT", 0));

async function main(): Promise<void> {
    log.info("plugin", `boot · node=${process.version} · cwd=${process.cwd()}`);
    try {
        await streamDeck.connect();
    } catch (err) {
        log.error("plugin", "failed to connect to Stream Deck", err);
        shutdown("startup failed", 1);
        return;
    }

    log.info("plugin", "connected to Stream Deck");
}

void main();

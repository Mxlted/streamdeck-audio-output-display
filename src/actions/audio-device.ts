import streamDeck, {
    action,
    SingletonAction,
    type DidReceiveSettingsEvent,
    type KeyAction,
    type KeyDownEvent,
    type WillAppearEvent,
    type WillDisappearEvent,
} from "@elgato/streamdeck";
import type { JsonObject } from "@elgato/utils";

import { AudioDetector, DetectionError, type DetectionResult } from "../audio/detector.js";
import { shortenDeviceName, wrapForKey } from "../utils/name-shortener.js";
import { getLogger } from "../utils/logger.js";

const REFRESH_DEBOUNCE_MS = 250;
const MEMORY_CACHE_MS = 750;
const PERSISTED_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const PERSIST_MIN_INTERVAL_MS = 60 * 1000;

export interface AudioDeviceSettings extends JsonObject {
    customLabel?: string;
    maxLength?: number;
    aggressiveShorten?: boolean;
    nameStyle?: "role" | "model" | "full";
}

interface GlobalAudioSettings extends JsonObject {
    lastDefaultOutputName?: string;
    lastDefaultOutputUpdatedAt?: number;
}

interface VisibleKey {
    action: KeyAction<AudioDeviceSettings>;
    settings: AudioDeviceSettings;
    title?: string;
}

export interface AudioDeviceActionOptions {
    detector?: Pick<AudioDetector, "detect">;
    onActiveDetectionCountChanged?: (activeCount: number) => void;
}

@action({ UUID: "com.nathan.defaultaudio.show" })
export class AudioDeviceAction extends SingletonAction<AudioDeviceSettings> {
    private readonly detector: Pick<AudioDetector, "detect">;
    private readonly visible = new Map<string, VisibleKey>();
    private readonly automatic = new Set<string>();
    private refreshTimer?: NodeJS.Timeout;

    private lastDetection?: DetectionResult;
    private lastDetectionAt = 0;
    private detectionFailed = false;
    private invalidation = 0;
    private completedInvalidation = -1;
    private detectionInFlight?: Promise<boolean>;

    private globalSettings: GlobalAudioSettings = {};
    private globalSettingsLoad?: Promise<void>;
    private persistingCache = false;

    constructor(private readonly options: AudioDeviceActionOptions = {}) {
        super();
        this.detector = options.detector ?? new AudioDetector();
    }

    override onWillAppear(ev: WillAppearEvent<AudioDeviceSettings>): void {
        if (!ev.action.isKey()) return;
        const key = { action: ev.action, settings: ev.payload.settings ?? {} };
        this.visible.set(key.action.id, key);
        this.updateKey(key);
    }

    override onWillDisappear(ev: WillDisappearEvent<AudioDeviceSettings>): void {
        this.visible.delete(ev.action.id);
        this.setAutomatic(ev.action.id, false);
    }

    override onDidReceiveSettings(ev: DidReceiveSettingsEvent<AudioDeviceSettings>): void {
        const key = this.visible.get(ev.action.id);
        if (!key || key.action !== ev.action) return;
        key.settings = ev.payload.settings ?? {};
        this.updateKey(key);
    }

    override async onKeyDown(ev: KeyDownEvent<AudioDeviceSettings>): Promise<void> {
        const key = this.visible.get(ev.action.id);
        if (!key || key.action !== ev.action || !this.automatic.has(ev.action.id)) return;
        this.invalidation++;
        const success = await this.refreshAll();
        if (!success && this.visible.get(ev.action.id) === key && this.automatic.has(ev.action.id)) {
            await key.action.showAlert().catch(() => undefined);
        }
    }

    private updateKey(key: VisibleKey): void {
        const id = key.action.id;
        const wasAutomatic = this.automatic.has(id);
        const automatic = !customLabel(key.settings);
        this.setAutomatic(id, automatic);
        void this.render(key);
        if (automatic && !wasAutomatic) {
            void this.hydrateCachedDevice();
            void this.refreshAll();
        }
    }

    private setAutomatic(id: string, active: boolean): void {
        if (this.automatic.has(id) === active) return;
        if (active) {
            // The default may have changed while the watcher was idle.
            if (this.automatic.size === 0) this.invalidation++;
            this.automatic.add(id);
        } else {
            this.automatic.delete(id);
        }
        this.options.onActiveDetectionCountChanged?.(this.automatic.size);
    }

    scheduleRefreshAll(): void {
        if (!this.automatic.size) return;
        clearTimeout(this.refreshTimer);
        this.refreshTimer = setTimeout(() => {
            this.refreshTimer = undefined;
            this.invalidation++;
            void this.refreshAll();
        }, REFRESH_DEBOUNCE_MS);
        this.refreshTimer.unref();
    }

    private async refreshAll(): Promise<boolean> {
        if (!this.automatic.size) return true;
        if (this.detectionInFlight) return this.detectionInFlight;
        if (this.completedInvalidation === this.invalidation &&
            Date.now() - this.lastDetectionAt <= MEMORY_CACHE_MS) return true;

        this.detectionInFlight = this.detectAndRender();
        return this.detectionInFlight;
    }

    private async detectAndRender(): Promise<boolean> {
        try {
            while (this.automatic.size) {
                const version = this.invalidation;
                try {
                    const result = await this.detector.detect();
                    if (version !== this.invalidation) continue;
                    this.lastDetection = result;
                    this.lastDetectionAt = Date.now();
                    this.completedInvalidation = version;
                    this.detectionFailed = false;
                    void this.persistCache();
                } catch (err) {
                    if (version !== this.invalidation) continue;
                    this.detectionFailed = true;
                    const detail = err instanceof DetectionError ? err.causes.join(" | ") : err;
                    getLogger().warn("Action", "default output detection failed", detail);
                }

                await this.renderAutomaticKeys();
                if (version === this.invalidation) return !this.detectionFailed;
            }
            return true;
        } finally {
            this.detectionInFlight = undefined;
        }
    }

    private async renderAutomaticKeys(): Promise<void> {
        await Promise.all(Array.from(this.automatic, (id) => this.render(this.visible.get(id)!)));
    }

    private async render(key: VisibleKey): Promise<void> {
        const { settings } = key;
        const label = customLabel(settings);
        let title = this.detectionFailed ? "Unknown" : "…";
        if (label) {
            title = wrapForKey(label);
        } else if (this.lastDetection) {
            title = wrapForKey(shortenDeviceName(this.lastDetection.name, {
                maxLength: settings.maxLength,
                aggressive: settings.aggressiveShorten ?? true,
                style: settings.nameStyle ?? "role",
            }));
        }

        if (key.title === title) return;
        key.title = title;
        try {
            await key.action.setTitle(title);
        } catch (err) {
            if (key.title === title) key.title = undefined;
            getLogger().warn("Action", `setTitle failed for ${key.action.id}`, err);
        }
    }

    private hydrateCachedDevice(): Promise<void> {
        return this.globalSettingsLoad ??= this.loadCache();
    }

    private async loadCache(): Promise<void> {
        try {
            this.globalSettings = await streamDeck.settings.getGlobalSettings<GlobalAudioSettings>();
            const name = this.globalSettings.lastDefaultOutputName;
            const age = Date.now() - Number(this.globalSettings.lastDefaultOutputUpdatedAt);
            if (!this.lastDetection && typeof name === "string" && name.trim() &&
                age >= 0 && age <= PERSISTED_CACHE_MAX_AGE_MS) {
                this.lastDetection = { name: name.trim(), source: "cache" };
                await this.renderAutomaticKeys();
            }
        } catch (err) {
            getLogger().warn("Action", "failed to load cached device name", err);
        }
    }

    private async persistCache(): Promise<void> {
        if (this.persistingCache) return;
        this.persistingCache = true;
        try {
            await this.hydrateCachedDevice();
            // A slow settings response only needs the most recent live result.
            while (this.lastDetection) {
                const name = this.lastDetection.name;
                const updatedAt = this.lastDetectionAt;
                const elapsed = updatedAt - Number(this.globalSettings.lastDefaultOutputUpdatedAt);
                if (this.globalSettings.lastDefaultOutputName === name &&
                    elapsed >= 0 && elapsed < PERSIST_MIN_INTERVAL_MS) return;
                const settings = {
                    ...this.globalSettings,
                    lastDefaultOutputName: name,
                    lastDefaultOutputUpdatedAt: updatedAt,
                };
                await streamDeck.settings.setGlobalSettings(settings);
                this.globalSettings = settings;
            }
        } catch (err) {
            getLogger().warn("Action", "failed to persist cached device name", err);
        } finally {
            this.persistingCache = false;
        }
    }
}

function customLabel(settings: AudioDeviceSettings): string {
    return typeof settings.customLabel === "string" ? settings.customLabel.trim() : "";
}

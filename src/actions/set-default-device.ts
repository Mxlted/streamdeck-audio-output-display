/**
 * SetDefaultDeviceAction - Stream Deck key actions that switch defaults.
 *
 * The input and output variants share implementation, but have separate UUIDs
 * so they appear as distinct actions in Stream Deck.
 */

import {
    default as streamDeck,
    action,
    SingletonAction,
    type Action,
    type DidReceiveSettingsEvent,
    type KeyAction,
    type KeyDownEvent,
    type PropertyInspectorDidAppearEvent,
    type SendToPluginEvent,
    type WillAppearEvent,
} from "@elgato/streamdeck";
import type { JsonObject, JsonValue } from "@elgato/utils";

import {
    AudioDefaultDeviceSetter,
    type AudioEndpointFlow,
    type AudioEndpointDevice,
    type SetDefaultDeviceResult,
    type RoleScope,
} from "../audio/default-device-setter.js";
import { wrapForKey } from "../utils/name-shortener.js";
import { getLogger } from "../utils/logger.js";

export interface SetDefaultDeviceSettings extends JsonObject {
    /** Friendly device name chosen from the property inspector. */
    selectedDeviceName?: string;
    /** Endpoint ID chosen from the property inspector; authoritative while active. */
    selectedDeviceId?: string;
    /** Which Windows default roles this key changes. Older keys switch all three. */
    roleScope?: RoleScope;
    /** Older settings retained for migration from the previous text-field PI. */
    targetName?: string;
    fallbackDeviceId?: string;
}

interface DeviceListErrorPayload extends JsonObject {
    type: "device-list-error";
    message: string;
}

interface DeviceListItemPayload extends JsonObject {
    id: string;
    name: string;
    defaultRoles: number[];
}

interface DeviceListPayload extends JsonObject {
    type: "device-list";
    devices: DeviceListItemPayload[];
}

interface ListDevicesRequest extends JsonObject {
    type: "list-devices";
    force?: boolean;
}

const DEVICE_LIST_CACHE_MS = 2000;

abstract class SetDefaultDeviceActionBase extends SingletonAction<SetDefaultDeviceSettings> {
    protected abstract readonly flow: AudioEndpointFlow;
    protected abstract readonly idleTitle: string;
    protected abstract readonly logScope: string;

    private switchQueue: Promise<void> = Promise.resolve();
    private inspectorRequest = 0;
    private lastPress?: { context: string; name: string; id: string; scope: RoleScope };
    private deviceListCache: { devices: AudioEndpointDevice[]; updatedAt: number } | null = null;
    private deviceListInFlight: Promise<AudioEndpointDevice[]> | null = null;

    constructor(private readonly setter: Pick<AudioDefaultDeviceSetter, "setDefault" | "listDevices"> = new AudioDefaultDeviceSetter()) {
        super();
    }

    override async onWillAppear(
        ev: WillAppearEvent<SetDefaultDeviceSettings>,
    ): Promise<void> {
        getLogger().info(this.logScope, `willAppear · context=${ev.action.id}`);
        if (!ev.action.isKey()) return;
        await this.renderIdle(ev.action, ev.payload.settings);
    }

    override async onDidReceiveSettings(
        ev: DidReceiveSettingsEvent<SetDefaultDeviceSettings>,
    ): Promise<void> {
        getLogger().info(
            this.logScope,
            `didReceiveSettings · context=${ev.action.id}`,
            ev.payload.settings,
        );
        if (!ev.action.isKey()) return;
        await this.renderIdle(ev.action, ev.payload.settings);
    }

    override async onPropertyInspectorDidAppear(
        ev: PropertyInspectorDidAppearEvent<SetDefaultDeviceSettings>,
    ): Promise<void> {
        await this.sendDeviceListToInspector(ev.action);
    }

    override async onSendToPlugin(
        ev: SendToPluginEvent<JsonValue, SetDefaultDeviceSettings>,
    ): Promise<void> {
        if (!isListDevicesRequest(ev.payload)) return;
        await this.sendDeviceListToInspector(ev.action, ev.payload.force === true);
    }

    override async onKeyDown(
        ev: KeyDownEvent<SetDefaultDeviceSettings>,
    ): Promise<void> {
        const log = getLogger();
        const settings = ev.payload.settings;
        const targetName = getSelectedDeviceName(settings);
        const fallbackDeviceId = getSelectedDeviceId(settings);

        log.info(
            this.logScope,
            `keyDown · context=${ev.action.id} · targetName="${targetName}"`,
        );

        const press = {
            context: ev.action.id, name: targetName, id: fallbackDeviceId, scope: settings.roleScope ?? "all",
        };
        const last = this.lastPress;
        if (last && last.context === press.context && last.name === press.name &&
            last.id === press.id && last.scope === press.scope) {
            log.warn(this.logScope, `ignored duplicate keyDown for ${ev.action.id}`);
            return;
        }

        if (!targetName && !fallbackDeviceId) {
            try {
                await ev.action.setTitle("Pick\nDevice");
                await ev.action.showAlert();
            } catch {
                /* ignore */
            }
            return;
        }

        // Preserve press order across keys for the same flow. Input and output
        // use separate action instances and can switch independently.
        const switchDevice = this.switchQueue.then(() => this.setter.setDefault({
            flow: this.flow, targetName, fallbackDeviceId, roleScope: press.scope,
        }));
        this.switchQueue = switchDevice.then(() => undefined, () => undefined);
        this.lastPress = press;
        try {
            const result = await switchDevice;
            this.deviceListCache = null;
            this.deviceListInFlight = null;
            log.info(this.logScope, `set default succeeded · device="${result.name}" · matchedBy=${result.matchedBy}`);
            await ev.action.showOk().catch(() => undefined);
            if (settings.selectedDeviceName !== result.name || settings.selectedDeviceId !== result.deviceId) {
                await this.saveRecoveredDevice(ev.action, settings, result).catch((err) => {
                    log.warn(this.logScope, "device switched but settings persistence failed", err);
                });
            }
            const inspector = streamDeck.ui.action;
            if (inspector) void this.sendDeviceListToInspector(inspector).catch((err) => {
                log.warn(this.logScope, "unable to refresh the device picker", err);
            });
        } catch (err) {
            log.error(this.logScope, "set default failed", err);
            await ev.action.showAlert().catch(() => undefined);
        } finally {
            if (this.lastPress === press) this.lastPress = undefined;
        }
    }

    private async saveRecoveredDevice(
        key: KeyAction<SetDefaultDeviceSettings>,
        original: SetDefaultDeviceSettings,
        result: SetDefaultDeviceResult,
    ): Promise<void> {
        const latest = await key.getSettings();
        // The inspector can select another device while Windows is switching.
        if (getSelectedDeviceId(latest) !== getSelectedDeviceId(original) ||
            getSelectedDeviceName(latest) !== getSelectedDeviceName(original)) return;
        const updated = { ...latest, selectedDeviceName: result.name, selectedDeviceId: result.deviceId };
        delete updated.fallbackDeviceId;
        delete updated.targetName;
        await key.setSettings(updated);
        await this.renderIdle(key, updated);
    }

    private async renderIdle(
        key: KeyAction<SetDefaultDeviceSettings>,
        settings: SetDefaultDeviceSettings | undefined,
    ): Promise<void> {
        const title = this.formatTitle(getSelectedDeviceName(settings), this.idleTitle);
        try {
            await key.setTitle(title);
        } catch (err) {
            getLogger().warn(this.logScope, `setTitle failed for ${key.id}`, err);
        }
    }

    private formatTitle(deviceName: string | undefined, fallbackTitle: string): string {
        if (deviceName && deviceName.trim().length > 0) {
            return wrapForKey(deviceName.trim());
        }

        return fallbackTitle;
    }

    private async sendDeviceListToInspector(
        actionInstance: Pick<Action, "id" | "manifestId">,
        force = false,
    ): Promise<void> {
        const log = getLogger();
        const inspectorAction = streamDeck.ui.action;
        if (
            !inspectorAction ||
            inspectorAction.id !== actionInstance.id ||
            actionInstance.manifestId !== this.manifestId
        ) {
            return;
        }

        const request = ++this.inspectorRequest;
        let payload: DeviceListPayload | DeviceListErrorPayload;
        try {
            const devices = await this.getDeviceList(force);
            payload = {
                type: "device-list",
                devices: devices.map(({ id, name, defaultRoles }) => ({ id, name, defaultRoles })),
            };
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            log.error(this.logScope, `device list failed: ${message}`, err);
            payload = {
                type: "device-list-error",
                message,
            };
        }

        if (request !== this.inspectorRequest || streamDeck.ui.action?.id !== actionInstance.id) return;

        try {
            await streamDeck.ui.sendToPropertyInspector(payload);
        } catch (err) {
            log.warn(this.logScope, "sendToPropertyInspector failed", err);
        }
    }

    private async getDeviceList(force: boolean): Promise<AudioEndpointDevice[]> {
        if (this.deviceListInFlight) return this.deviceListInFlight;
        const now = Date.now();
        if (
            !force && this.deviceListCache &&
            now - this.deviceListCache.updatedAt <= DEVICE_LIST_CACHE_MS
        ) {
            return this.deviceListCache.devices;
        }
        const operation = this.setter.listDevices(this.flow).then((devices) => {
            const sorted = [...devices].sort(
                (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
            );
            if (this.deviceListInFlight === operation) {
                this.deviceListCache = { devices: sorted, updatedAt: Date.now() };
            }
            return sorted;
        });
        this.deviceListInFlight = operation;
        try {
            return await operation;
        } finally {
            if (this.deviceListInFlight === operation) this.deviceListInFlight = null;
        }
    }
}

@action({ UUID: "com.nathan.defaultaudio.set-output" })
export class SetDefaultOutputDeviceAction extends SetDefaultDeviceActionBase {
    protected readonly flow = "render";
    protected readonly idleTitle = "Set\nOutput";
    protected readonly logScope = "SetDefaultOutput";
}

@action({ UUID: "com.nathan.defaultaudio.set-input" })
export class SetDefaultInputDeviceAction extends SetDefaultDeviceActionBase {
    protected readonly flow = "capture";
    protected readonly idleTitle = "Set\nInput";
    protected readonly logScope = "SetDefaultInput";
}

function getSelectedDeviceName(
    settings: SetDefaultDeviceSettings | undefined,
): string {
    return (
        settings?.selectedDeviceName?.trim() ||
        settings?.targetName?.trim() ||
        ""
    );
}

function getSelectedDeviceId(settings: SetDefaultDeviceSettings | undefined): string {
    return (
        settings?.selectedDeviceId?.trim() ||
        settings?.fallbackDeviceId?.trim() ||
        ""
    );
}

function isListDevicesRequest(payload: JsonValue): payload is ListDevicesRequest {
    return (
        typeof payload === "object" &&
        payload !== null &&
        !Array.isArray(payload) &&
        "type" in payload &&
        payload.type === "list-devices"
    );
}

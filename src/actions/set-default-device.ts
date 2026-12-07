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
    type AudioDeviceGroup,
    type DeviceSelection,
    type PairSwitchOptions,
    type SetDefaultDeviceResult,
    type RoleScope,
} from "../audio/default-device-setter.js";
import { shortenDeviceName, wrapForKey } from "../utils/name-shortener.js";
import { getLogger } from "../utils/logger.js";

export interface SetDefaultDeviceSettings extends JsonObject {
    /** Friendly device name chosen from the property inspector. */
    selectedDeviceName?: string;
    /** Endpoint ID chosen from the property inspector; authoritative while active. */
    selectedDeviceId?: string;
    /** Independent selections on the paired input/output action. */
    output?: DeviceSelection;
    input?: DeviceSelection;
    /** Optional devices for the role complementary to the primary pair. */
    standardOutput?: DeviceSelection;
    standardInput?: DeviceSelection;
    communicationsOutput?: DeviceSelection;
    communicationsInput?: DeviceSelection;
    /** Roles for the primary selection. An unspecified scope uses all three Windows roles. */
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
    flow: AudioEndpointFlow;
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
    protected abstract readonly flow: AudioDeviceGroup;
    protected abstract readonly idleTitle: string;
    protected abstract readonly logScope: string;

    private inspectorRequest = 0;
    private deviceListCache: { devices: AudioEndpointDevice[]; updatedAt: number } | null = null;
    private deviceListInFlight: Promise<AudioEndpointDevice[]> | null = null;

    constructor(
        private readonly setter: Pick<AudioDefaultDeviceSetter, "setDefault" | "setPair" | "listDevices"> = new AudioDefaultDeviceSetter(),
        private readonly onSwitch?: (flow: AudioDeviceGroup) => void,
    ) {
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
        const slots: SelectionSlot[] = this.flow === "both" ? ["output", "input"] : ["device"];
        const selections = slots.map((slot) => readSelection(settings, slot));
        const scope = settings.roleScope ?? "all";
        if (selections.some((device) => !device.id && !device.name)) {
            const title = this.flow === "both" ? this.title(settings) : "Pick\nDevice";
            await ev.action.setTitle(title).catch(() => undefined);
            await ev.action.showAlert().catch(() => undefined);
            return;
        }

        const other: PairSwitchOptions = {};
        if (this.flow === "both" && (scope === "standard" || scope === "communications")) {
            for (const [slot, option] of optionalSlots[scope]) {
                const device = readSelection(settings, slot);
                if (!device.id && !device.name) continue;
                other[option] = device;
                slots.push(slot);
            }
        }
        const flows: AudioEndpointFlow[] = this.flow === "both" ? ["render", "capture"] : [this.flow];
        const signature = JSON.stringify([ev.action.id, scope, selections, other]);
        const operation = queueSwitch(flows, signature, async () => {
            if (this.flow === "both") return this.setter.setPair(selections[0], selections[1], scope, other);
            const device = selections[0];
            return [await this.setter.setDefault({
                flow: this.flow, targetName: device.name, fallbackDeviceId: device.id, roleScope: scope,
            })];
        });
        if (!operation) return;

        let results: SetDefaultDeviceResult[];
        try {
            results = await operation;
        } catch (err) {
            log.error(this.logScope, "set default failed", err);
            await ev.action.showAlert().catch(() => undefined);
            return;
        }

        log.info(this.logScope, "set default succeeded", results);
        await ev.action.showOk().catch(() => undefined);
        if (this.onSwitch) this.onSwitch(this.flow);
        else this.refreshDeviceList(this.flow);
        if (slots.some((slot, i) => needsRecovery(settings, slot, results[i]))) {
            await this.saveRecoveredDevices(ev.action, settings, slots, results).catch((err) => {
                log.warn(this.logScope, "device switched but settings persistence failed", err);
            });
        }
    }

    private async saveRecoveredDevices(
        key: KeyAction<SetDefaultDeviceSettings>,
        original: SetDefaultDeviceSettings,
        slots: readonly SelectionSlot[],
        results: SetDefaultDeviceResult[],
    ): Promise<void> {
        const latest = await key.getSettings();
        const updated = { ...latest };
        let changed = false;
        for (const [i, slot] of slots.entries()) {
            const before = readSelection(original, slot);
            const now = readSelection(latest, slot);
            const result = results[i];
            if (before.id !== now.id || before.name !== now.name || !needsRecovery(latest, slot, result)) continue;
            if (slot === "device") {
                updated.selectedDeviceId = result.deviceId;
                updated.selectedDeviceName = result.name;
                delete updated.fallbackDeviceId;
                delete updated.targetName;
            } else {
                updated[slot] = { ...latest[slot], id: result.deviceId, name: result.name };
            }
            changed = true;
        }
        if (changed) {
            await key.setSettings(updated);
            await this.renderIdle(key, updated);
        }
    }

    private title(settings: SetDefaultDeviceSettings): string {
        if (this.flow !== "both") {
            const { name } = readSelection(settings, "device");
            return name ? wrapForKey(name) : this.idleTitle;
        }
        const output = readSelection(settings, "output");
        const input = readSelection(settings, "input");
        const hasOutput = Boolean(output.id || output.name);
        const hasInput = Boolean(input.id || input.name);
        if (!hasOutput && !hasInput) return this.idleTitle;
        if (!hasOutput) return "Pick\nOutput";
        if (!hasInput) return "Pick\nInput";
        const options = { style: "model", maxLength: 12 } as const;
        return [shortenDeviceName(output.name || "Output", options), "+", shortenDeviceName(input.name || "Input", options)].join("\n");
    }

    private async renderIdle(key: KeyAction<SetDefaultDeviceSettings>, settings: SetDefaultDeviceSettings): Promise<void> {
        await key.setTitle(this.title(settings)).catch((err) => {
            getLogger().warn(this.logScope, `setTitle failed for ${key.id}`, err);
        });
    }

    refreshDeviceList(changed: AudioDeviceGroup): void {
        if (changed !== "both" && this.flow !== "both" && changed !== this.flow) return;
        this.deviceListCache = null;
        this.deviceListInFlight = null;
        const inspector = streamDeck.ui.action;
        if (inspector) void this.sendDeviceListToInspector(inspector).catch((err) => {
            getLogger().warn(this.logScope, "unable to refresh the device picker", err);
        });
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
                devices: devices.map(({ flow, id, name, defaultRoles }) => ({ flow, id, name, defaultRoles })),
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

@action({ UUID: "com.nathan.defaultaudio.set-devices" })
export class SetDefaultDevicesAction extends SetDefaultDeviceActionBase {
    protected readonly flow = "both";
    protected readonly idleTitle = "Pick\nDevices";
    protected readonly logScope = "SetDefaultDevices";
}

const optionalSlots = {
    standard: [["communicationsOutput", "otherOutput"], ["communicationsInput", "otherInput"]],
    communications: [["standardOutput", "otherOutput"], ["standardInput", "otherInput"]],
} as const;

type SelectionSlot = "device" | "output" | "input"
    | "standardOutput" | "standardInput" | "communicationsOutput" | "communicationsInput";

function readSelection(settings: SetDefaultDeviceSettings, slot: SelectionSlot): DeviceSelection {
    if (slot === "device") return {
        id: settings.selectedDeviceId?.trim() || settings.fallbackDeviceId?.trim() || "",
        name: settings.selectedDeviceName?.trim() || settings.targetName?.trim() || "",
    };
    return { id: settings[slot]?.id?.trim() || "", name: settings[slot]?.name?.trim() || "" };
}

function needsRecovery(settings: SetDefaultDeviceSettings, slot: SelectionSlot, result: SetDefaultDeviceResult): boolean {
    if (slot === "device") {
        return settings.selectedDeviceId !== result.deviceId || settings.selectedDeviceName !== result.name;
    }
    return settings[slot]?.id !== result.deviceId || settings[slot]?.name !== result.name;
}

// A paired press waits for both flows and reserves both until Windows finishes.
// Two independent single-device presses can still run at the same time.
const pendingSwitches = new Map<AudioEndpointFlow, { signature: string; finished: Promise<void> }>();

function queueSwitch(
    flows: AudioEndpointFlow[], signature: string, switchDevices: () => Promise<SetDefaultDeviceResult[]>,
): Promise<SetDefaultDeviceResult[]> | undefined {
    const previous = flows.map((flow) => pendingSwitches.get(flow));
    if (previous.every((entry) => entry?.signature === signature)) return;
    const operation = Promise.all(previous.map((entry) => entry?.finished)).then(switchDevices);
    const entry = { signature, finished: operation.then(() => undefined, () => undefined) };
    for (const flow of flows) pendingSwitches.set(flow, entry);
    void entry.finished.then(() => {
        for (const flow of flows) {
            if (pendingSwitches.get(flow) === entry) pendingSwitches.delete(flow);
        }
    });
    return operation;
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

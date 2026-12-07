import { POWERSHELL_SET_DEFAULT_SCRIPT } from "./set-default-script.js";
import { POWERSHELL_EXE, runProcess } from "./process-runner.js";
import { stagePowerShellScript } from "./script-stager.js";
import type { JsonObject } from "@elgato/utils";

export type AudioEndpointFlow = "render" | "capture";
export type AudioDeviceGroup = AudioEndpointFlow | "both";
export type RoleScope = "all" | "standard" | "communications";

export interface DeviceSelection extends JsonObject {
    id: string;
    name: string;
}

export interface PairSwitchOptions {
    otherOutput?: DeviceSelection;
    otherInput?: DeviceSelection;
    timeoutMs?: number;
}

export interface SetDefaultDeviceRequest {
    flow: AudioEndpointFlow;
    roleScope?: RoleScope;
    targetName?: string;
    fallbackDeviceId?: string;
}

export interface AudioEndpointDevice {
    flow: AudioEndpointFlow;
    id: string;
    name: string;
    defaultRoles: number[];
}

export interface SetDefaultDeviceResult {
    name: string;
    deviceId: string;
    matchedBy: string;
}

export class SetDefaultDeviceError extends Error {}

const DEFAULT_TIMEOUT_MS = 7000;

export class AudioDefaultDeviceSetter {
    async listDevices(flow: AudioDeviceGroup, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<AudioEndpointDevice[]> {
        const devices = await this.run(["-Mode", "List", "-Flow", flow], timeoutMs);
        if (!Array.isArray(devices) || !devices.every(isEndpointDevice)) {
            throw new SetDefaultDeviceError("Invalid device list from PowerShell");
        }
        return devices;
    }

    async setDefault(request: SetDefaultDeviceRequest, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<SetDefaultDeviceResult> {
        const name = request.targetName?.trim() ?? "";
        const id = request.fallbackDeviceId?.trim() ?? "";
        if (!name && !id) throw new SetDefaultDeviceError("Choose a device first");

        const result = await this.run([
            "-Mode", "Set", "-Flow", request.flow, "-RoleScope", request.roleScope ?? "all",
            "-TargetName", name, "-FallbackId", id,
        ], timeoutMs);
        if (!isSwitchResult(result)) {
            throw new SetDefaultDeviceError("Invalid switch result from PowerShell");
        }
        return result;
    }

    /** Returns the primary output and input, followed by configured opposite-role devices in the same order. */
    async setPair(
        output: DeviceSelection, input: DeviceSelection, scope: RoleScope, options: PairSwitchOptions | number = {},
    ): Promise<[SetDefaultDeviceResult, SetDefaultDeviceResult, ...SetDefaultDeviceResult[]]> {
        if (!(output.id || output.name) || !(input.id || input.name)) {
            throw new SetDefaultDeviceError("Choose an output and an input first");
        }
        const { otherOutput, otherInput, timeoutMs = DEFAULT_TIMEOUT_MS } =
            typeof options === "number" ? { timeoutMs: options } : options;
        const args = [
            "-Mode", "Set", "-Flow", "both", "-RoleScope", scope,
            "-TargetName", output.name, "-FallbackId", output.id,
            "-InputName", input.name, "-InputId", input.id,
        ];
        let expectedResults = 2;
        if (scope !== "all") {
            for (const [prefix, device] of [["OtherOutput", otherOutput], ["OtherInput", otherInput]] as const) {
                if (!device?.id.trim() && !device?.name.trim()) continue;
                args.push(`-${prefix}Name`, device.name, `-${prefix}Id`, device.id);
                expectedResults++;
            }
        }
        const result = await this.run(args, timeoutMs);
        if (!Array.isArray(result) || result.length !== expectedResults || !result.every(isSwitchResult)) {
            throw new SetDefaultDeviceError("Invalid input/output switch result from PowerShell");
        }
        const [primaryOutput, primaryInput, ...other] = result;
        return [primaryOutput, primaryInput, ...other];
    }

    private async run(args: string[], timeoutMs: number): Promise<unknown> {
        try {
            const script = await stagePowerShellScript("set-default-audio.ps1", POWERSHELL_SET_DEFAULT_SCRIPT);
            const stdout = await runProcess(POWERSHELL_EXE, [
                "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, ...args,
            ], { timeoutMs });
            const line = stdout.replace(/^\uFEFF/, "").split(/\r?\n/).find((s) => /^(OK|ERR)\t/.test(s));
            if (!line) throw new Error("No device response from PowerShell");
            if (line.startsWith("ERR\t")) throw new Error(line.slice(4));
            return JSON.parse(line.slice(3));
        } catch (err) {
            throw new SetDefaultDeviceError(err instanceof Error ? err.message : String(err));
        }
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function isEndpointDevice(value: unknown): value is AudioEndpointDevice {
    return isRecord(value) && (value.flow === "render" || value.flow === "capture") &&
        typeof value.id === "string" && typeof value.name === "string" &&
        Array.isArray(value.defaultRoles) && value.defaultRoles.every((role) => role === 0 || role === 1 || role === 2);
}

function isSwitchResult(value: unknown): value is SetDefaultDeviceResult {
    return isRecord(value) && typeof value.name === "string" && value.name.length > 0 &&
        typeof value.deviceId === "string" && value.deviceId.length > 0 && typeof value.matchedBy === "string";
}

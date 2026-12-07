/**
 * AudioDetector - Detects the current default Windows audio output device.
 *
 * Detection strategy (in order):
 *   1. Persistent watcher/broker Core Audio query.
 *   2. One-shot PowerShell + embedded C# Core Audio COM fallback.
 *   3. Registry fallback - reads HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion
 *      \MMDevices\Audio\Render to identify the default render endpoint and
 *      pull its FriendlyName property. Useful if PowerShell execution policy
 *      blocks Add-Type.
 *
 * The complete operation has one hard deadline and all child output is bounded.
 */

import { POWERSHELL_DETECT_SCRIPT } from "./powershell-script.js";
import { detectRegistryOutput } from "./registry-output.js";
import { POWERSHELL_EXE, runProcess } from "./process-runner.js";
import { stagePowerShellScript } from "./script-stager.js";
import { getLogger } from "../utils/logger.js";

export interface DetectionResult {
    /** The raw device name as reported by Windows, e.g. "Speakers (Realtek(R) Audio)". */
    name: string;
    /** Which detection path produced the result. */
    source: "watcher" | "powershell" | "registry" | "cache";
}

export class DetectionError extends Error {
    constructor(message: string, public readonly causes: string[] = []) {
        super(message);
        this.name = "DetectionError";
    }
}

/** Default deadline for the complete detection operation. */
const DEFAULT_TIMEOUT_MS = 5000;

export type DefaultDeviceNameResolver = (timeoutMs: number) => Promise<string>;

export class AudioDetector {
    constructor(private readonly preferredResolver?: DefaultDeviceNameResolver) {}

    /**
     * Detect the current default audio output device.
     * Tries the persistent watcher first, then one-shot PowerShell, and finally
     * the best-effort registry fallback. The timeout covers the whole operation.
     */
    async detect(timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<DetectionResult> {
        const log = getLogger();
        const causes: string[] = [];
        const deadline = Date.now() + Math.max(1, timeoutMs);

        if (this.preferredResolver) {
            try {
                log.debug("AudioDetector", "attempt 1: persistent watcher");
                const name = await this.preferredResolver(Math.ceil(remainingMs(deadline) / 2));
                if (!name.trim()) throw new Error("watcher returned an empty device name");
                log.info("AudioDetector", `Watcher detection succeeded: "${name}"`);
                return { name, source: "watcher" };
            } catch (err) {
                const msg = errorMessage(err);
                log.warn("AudioDetector", `Watcher detection failed: ${msg}`);
                causes.push(`watcher: ${msg}`);
            }
        }

        // One-shot fallback. A second identical retry adds startup pressure and
        // does not help permanent failures such as policy-blocked Add-Type.
        try {
            log.debug("AudioDetector", "attempt 2: one-shot PowerShell Core Audio");
            const registryBudget = Math.min(1000, Math.floor(remainingMs(deadline) / 3));
            const name = await this.detectViaPowerShell(deadline - registryBudget);
            log.info("AudioDetector", `PowerShell detection succeeded: "${name}"`);
            return { name, source: "powershell" };
        } catch (err) {
            const msg = errorMessage(err);
            log.warn("AudioDetector", `PowerShell fallback failed: ${msg}`);
            causes.push(`powershell: ${msg}`);
        }

        // Final approximate fallback, bounded by the same overall deadline.
        try {
            log.debug("AudioDetector", "attempt 3: bounded registry fallback");
            const name = await detectRegistryOutput(deadline);
            log.info("AudioDetector", `Registry detection succeeded: "${name}"`);
            return { name, source: "registry" };
        } catch (err) {
            const msg = errorMessage(err);
            log.error("AudioDetector", `Registry attempt failed: ${msg}`);
            causes.push(`registry: ${msg}`);
        }

        throw new DetectionError("All detection methods failed", causes);
    }

    // ---------- PowerShell path ----------

    private async detectViaPowerShell(deadline: number): Promise<string> {
        const scriptPath = await stagePowerShellScript(
            "detect-default-audio.ps1",
            POWERSHELL_DETECT_SCRIPT,
        );

        const stdout = await runProcess(
            POWERSHELL_EXE,
            [
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                scriptPath,
            ],
            { timeoutMs: remainingMs(deadline) },
        );

        return this.parsePsOutput(stdout);
    }

    private parsePsOutput(stdout: string): string {
        // The script writes one line: "OK\t<name>" or "ERR\t<reason>".
        // Tolerate trailing newlines, stray BOMs, and incidental host output.
        const line = this.findProtocolLine(stdout);
        if (!line) throw new Error("empty PowerShell output");

        const tabIdx = line.indexOf("\t");
        if (tabIdx === -1) throw new Error(`malformed PowerShell output: ${line}`);

        const status = line.slice(0, tabIdx);
        const payload = line.slice(tabIdx + 1).trim();

        if (status === "OK") {
            if (!payload) throw new Error("PowerShell returned OK with empty name");
            return payload;
        }

        throw new Error(`PowerShell error: ${payload || "unknown"}`);
    }

    private findProtocolLine(stdout: string): string | undefined {
        return stdout
            .replace(/^\uFEFF/, "")
            .split(/\r?\n/)
            .find((line) => line.startsWith("OK\t") || line.startsWith("ERR\t"));
    }

}

function remainingMs(deadline: number): number {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("detection deadline exceeded");
    return remaining;
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

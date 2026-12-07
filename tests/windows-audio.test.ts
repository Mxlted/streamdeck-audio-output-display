import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AudioDefaultDeviceSetter } from "../src/audio/default-device-setter.js";
import { POWERSHELL_DETECT_SCRIPT } from "../src/audio/powershell-script.js";
import { POWERSHELL_EXE, runProcess } from "../src/audio/process-runner.js";
import { selectRegistryEndpoint } from "../src/audio/registry-output.js";
import { POWERSHELL_SET_DEFAULT_SCRIPT } from "../src/audio/set-default-script.js";
import { stagePowerShellScript } from "../src/audio/script-stager.js";
import { AudioWatcher } from "../src/audio/watcher.js";
import { initLogger, LogLevel } from "../src/utils/logger.js";

const windows = { skip: process.platform !== "win32", timeout: 20000 };
initLogger({ logDir: ".test-dist/logs", minLevel: LogLevel.ERROR });

test("registry fallback parses Windows key paths, skips inactive endpoints and handles 64-bit priorities and ties", () => {
    const root = "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\MMDevices\\Audio\\Render";
    const states = ["a", "b", "c"].map((id) =>
        `${root}\\{${id}}\r\n    DeviceState    REG_DWORD    0x${id === "c" ? "4" : "1"}`
    ).join("\r\n\r\n");
    const level = (id: string, hex: string) => `${root}\\{${id}}\n    Level:0    REG_QWORD    0x${hex}\n`;
    const levels = level("c", "ffffffffffffffff") + level("b", "20000000000001") + level("a", "20000000000000");
    assert.equal(selectRegistryEndpoint(states, levels), "{b}");
    assert.throws(() => selectRegistryEndpoint(states, ""), /ambiguous/);
    assert.equal(selectRegistryEndpoint(states.replace("0x1", "0x4"), ""), "{b}");
});

test("Windows lists input and output roles and the one-shot reader agrees with the output list", windows, async () => {
    const setter = new AudioDefaultDeviceSetter();
    const [outputs, inputs] = await Promise.all([setter.listDevices("render"), setter.listDevices("capture")]);
    for (const devices of [outputs, inputs]) {
        const roles = devices.flatMap((d) => d.defaultRoles);
        assert.equal(new Set(roles).size, roles.length);
        assert.ok(devices.every((d) => d.id && d.name));
    }
    const expected = outputs.find((d) => d.defaultRoles.includes(0)) ?? outputs.find((d) => d.defaultRoles.includes(1));
    const file = await stagePowerShellScript("detect-default-audio.ps1", POWERSHELL_DETECT_SCRIPT);
    const output = await runProcess(POWERSHELL_EXE, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], { timeoutMs: 7000 });
    if (expected) assert.equal(output.trim(), "OK\t" + expected.name);
    else assert.match(output.trim(), /^ERR\t.+/);
});

test("an immediate watcher stop and restart leaves the replacement able to serve requests", windows, async (t) => {
    const events: string[] = [];
    const watcher = new AudioWatcher((event) => events.push(event.type));
    t.after(() => watcher.stop());
    const staging = watcher.start();
    watcher.stop();
    const replacement = watcher.start();
    const earlyRead = assert.rejects(watcher.getDefaultRenderName(25), /deadline/);
    await assert.rejects(staging, /cancelled|stop/);
    await earlyRead;
    await replacement;
    assert.ok(events.includes("resync"), "catch up a display that timed out during startup");
    watcher.stop();
    await watcher.start();
    assert.equal(watcher.state, "ready");
    try {
        assert.ok((await watcher.getDefaultRenderName(3000)).trim());
    } catch (err) {
        // Headless CI can have a working broker with no default endpoint.
        assert.match(String(err), /0x80070490|Element not found/i);
    }
});

test("the Windows switcher applies each scope, skips no-op writes and restores prior roles on failure", windows, async (t) => {
    const probe = String.raw`
namespace DefaultAudioPlugin {
    public static class RoleProbe {
        public static string Run(string scope, bool failMedia) {
            string[] defaults = { "speakers", "music", "calls" };
            var calls = new System.Collections.Generic.List<int>();
            try {
                Setter.ApplyRoles("headset", scope, role => defaults[role], (id, role) => {
                    calls.Add(role);
                    if (failMedia && role == 1) throw new Exception("device unplugged");
                    defaults[role] = id;
                });
                Setter.ApplyRoles("headset", scope, role => defaults[role], (id, role) => {
                    throw new Exception("unexpected second write");
                });
            } catch (Exception e) {
                if (!failMedia || e.Message != "device unplugged") throw;
            }
            return String.Join(",", defaults) + "/" + String.Join(",", calls);
        }
    }
}`;
    const start = POWERSHELL_SET_DEFAULT_SCRIPT.indexOf("using System;");
    const end = POWERSHELL_SET_DEFAULT_SCRIPT.indexOf("\n'@ -ReferencedAssemblies");
    assert.ok(start >= 0 && end > start);
    const dir = await mkdtemp(join(tmpdir(), "streamdeck-audio-roles-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, "roles.ps1");
    await writeFile(file, `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
${POWERSHELL_SET_DEFAULT_SCRIPT.slice(start, end)}
${probe}
'@ -ReferencedAssemblies 'System.Core'
foreach ($scope in 'all','standard','communications') { [DefaultAudioPlugin.RoleProbe]::Run($scope, $false) }
[DefaultAudioPlugin.RoleProbe]::Run('all', $true)`);
    const result = await runProcess(POWERSHELL_EXE, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], { timeoutMs: 7000 });
    assert.deepEqual(result.trim().split(/\r?\n/), [
        "headset,headset,headset/0,1,2", "headset,headset,calls/0,1", "speakers,music,headset/2", "speakers,music,calls/0,1,0",
    ]);
});

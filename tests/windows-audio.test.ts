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
    // Each scan compiles its Core Audio helper in a fresh PowerShell process.
    const outputs = await setter.listDevices("render");
    const inputs = await setter.listDevices("capture");
    const both = await setter.listDevices("both");
    assert.deepEqual(both.filter((d) => d.flow === "render"), outputs);
    assert.deepEqual(both.filter((d) => d.flow === "capture"), inputs);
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

test("single and paired Windows switches honor role scopes and roll back across flows on failure", windows, async (t) => {
    const probe = String.raw`
namespace DefaultAudioPlugin {
    public static class RoleProbe {
        public static string Run(string scope, bool failMedia) {
            string[] defaults = { "speakers", "music", "calls" };
            Endpoint[] targets = { new Endpoint { Id = "headset" }, null };
            var calls = new System.Collections.Generic.List<int>();
            try {
                Setter.ApplyRoles(targets, scope, (flow, role) => defaults[role], (flow, role, id) => {
                    calls.Add(role);
                    if (failMedia && role == 1) throw new Exception("device unplugged");
                    defaults[role] = id;
                });
                Setter.ApplyRoles(targets, scope, (flow, role) => defaults[role], (flow, role, id) => {
                    throw new Exception("unexpected second write");
                });
            } catch (Exception e) {
                if (!failMedia || e.Message != "device unplugged") throw;
            }
            return String.Join(",", defaults) + "/" + String.Join(",", calls);
        }

        public static string Pair(string scope, string failure, bool otherOutput, bool otherInput) {
            string[][] defaults = { new string[] { "a", "b", "c" }, new string[] { "d", "e", "f" } };
            Endpoint[] targets = { new Endpoint { Id = "speakers" }, new Endpoint { Id = "mic" } };
            Endpoint[] other = {
                otherOutput ? new Endpoint { Id = "headphones" } : null,
                otherInput ? new Endpoint { Id = "boom" } : null
            };
            var calls = new System.Collections.Generic.List<string>();
            try {
                Setter.ApplyRoles(targets, scope, (flow, role) => {
                    if (failure == "read" && flow == 1) throw new Exception("unavailable");
                    return defaults[flow][role];
                }, (flow, role, id) => {
                    if (failure == "write" && flow == 1 && role == 1) {
                        defaults[0][2] = "external";
                        throw new Exception("unavailable");
                    }
                    if (failure == "last" && flow == 1 && role == 2) throw new Exception("unavailable");
                    calls.Add(flow + "." + role);
                    defaults[flow][role] = id;
                }, other);
            } catch (Exception e) {
                if (failure == "" || e.Message != "unavailable") throw;
            }
            return String.Join(",", defaults[0]) + "/" + String.Join(",", defaults[1]) + "/" + String.Join(",", calls);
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
[DefaultAudioPlugin.RoleProbe]::Run('all', $true)
foreach ($scope in 'all','standard','communications') { [DefaultAudioPlugin.RoleProbe]::Pair($scope, '', $false, $false) }
[DefaultAudioPlugin.RoleProbe]::Pair('all', 'read', $false, $false)
[DefaultAudioPlugin.RoleProbe]::Pair('all', 'write', $false, $false)
[DefaultAudioPlugin.RoleProbe]::Pair('standard', '', $true, $true)
[DefaultAudioPlugin.RoleProbe]::Pair('communications', '', $true, $true)
[DefaultAudioPlugin.RoleProbe]::Pair('standard', '', $false, $true)
[DefaultAudioPlugin.RoleProbe]::Pair('communications', '', $true, $false)
[DefaultAudioPlugin.RoleProbe]::Pair('all', '', $true, $true)
[DefaultAudioPlugin.RoleProbe]::Pair('standard', 'last', $true, $true)`);
    const result = await runProcess(POWERSHELL_EXE, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], { timeoutMs: 7000 });
    assert.deepEqual(result.trim().split(/\r?\n/), [
        "headset,headset,headset/0,1,2", "headset,headset,calls/0,1", "speakers,music,headset/2", "speakers,music,calls/0,1,0",
        "speakers,speakers,speakers/mic,mic,mic/0.0,0.1,0.2,1.0,1.1,1.2",
        "speakers,speakers,c/mic,mic,f/0.0,0.1,1.0,1.1",
        "a,b,speakers/d,e,mic/0.2,1.2",
        "a,b,c/d,e,f/",
        "a,b,external/d,e,f/0.0,0.1,0.2,1.0,1.0,0.1,0.0",
        "speakers,speakers,headphones/mic,mic,boom/0.0,0.1,0.2,1.0,1.1,1.2",
        "headphones,headphones,speakers/boom,boom,mic/0.0,0.1,0.2,1.0,1.1,1.2",
        "speakers,speakers,c/mic,mic,boom/0.0,0.1,1.0,1.1,1.2",
        "headphones,headphones,speakers/d,e,mic/0.0,0.1,0.2,1.2",
        "speakers,speakers,speakers/mic,mic,mic/0.0,0.1,0.2,1.0,1.1,1.2",
        "a,b,c/d,e,f/0.0,0.1,0.2,1.0,1.1,1.1,1.0,0.2,0.1,0.0",
    ]);
});

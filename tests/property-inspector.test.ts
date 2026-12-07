import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { runProcess } from "../src/audio/process-runner.js";

const pluginRoot = path.resolve(process.cwd(), "com.nathan.defaultaudio.sdPlugin");

test("the paired inspector reveals, saves, swaps and clears devices for the opposite role", async (t) => {
    const browser = [
        path.join(process.env.ProgramFiles ?? "", "Google/Chrome/Application/chrome.exe"),
        path.join(process.env["ProgramFiles(x86)"] ?? "", "Microsoft/Edge/Application/msedge.exe"),
    ].find(existsSync);
    if (!browser) return t.skip("Chrome or Edge is required for the property inspector browser test");
    const profile = await fs.mkdtemp(path.join(tmpdir(), "streamdeck-inspector-"));
    t.after(() => fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const fixture = pathToFileURL(path.resolve("tests/fixtures/paired-inspector.html"));
    fixture.searchParams.set("inspector", pathToFileURL(path.join(pluginRoot, "ui/set-default-device.html")).href);
    const html = await runProcess(browser, [
        "--headless", "--disable-gpu", "--no-first-run", "--disable-background-networking", "--allow-file-access-from-files",
        "--virtual-time-budget=5000", "--dump-dom", "--user-data-dir=" + profile, fixture.href,
    ], { timeoutMs: 20000 });
    assert.equal(html.match(/<pre id="result">([^<]*)<\/pre>/)?.[1], "Passed");
});

test("existing display keys keep their UUID and the paired switch has its own assets and inspector", async () => {
    const manifest = JSON.parse(await fs.readFile(path.join(pluginRoot, "manifest.json"), "utf8")) as {
        Actions: { Name: string; UUID: string; Icon: string; States: { Image: string }[]; PropertyInspectorPath: string }[];
    };
    const actions = new Map(manifest.Actions.map((action) => [action.UUID, action]));
    assert.equal(actions.get("com.nathan.defaultaudio.show")?.Name, "Display Default Audio");
    const pair = actions.get("com.nathan.defaultaudio.set-devices");
    assert.equal(pair?.Name, "Set Default Audio Devices");
    assert.ok(pair);
    for (const file of [pair.Icon + ".svg", pair.States[0].Image + ".svg", pair.PropertyInspectorPath]) {
        await fs.access(path.join(pluginRoot, file));
    }
});

test("property inspectors are self-contained and expose the Stream Deck callback", async () => {
    for (const fileName of ["audio-device.html", "set-default-device.html"]) {
        const htmlPath = path.join(pluginRoot, "ui", fileName);
        const html = await fs.readFile(htmlPath, "utf8");

        assert.match(html, /default-src 'none'/);
        assert.match(html, /script-src 'self'/);
        assert.doesNotMatch(html, /https?:\/\//i);

        const localReferences = Array.from(
            html.matchAll(/(?:src|href)="([^"]+)"/g),
            (match) => match[1],
        );
        assert.ok(localReferences.length > 0);
        for (const reference of localReferences) {
            await fs.access(path.resolve(path.dirname(htmlPath), reference));
        }
    }

    const sharedConnection = await fs.readFile(
        path.join(pluginRoot, "ui", "pi-connection.js"),
        "utf8",
    );
    const displayInspector = await fs.readFile(
        path.join(pluginRoot, "ui", "audio-device.js"),
        "utf8",
    );
    const setterInspector = await fs.readFile(
        path.join(pluginRoot, "ui", "set-default-device.js"),
        "utf8",
    );

    assert.match(sharedConnection, /ws:\/\/127\.0\.0\.1:/);
    assert.match(displayInspector, /connectElgatoStreamDeckSocket/);
    assert.match(setterInspector, /connectElgatoStreamDeckSocket/);
});

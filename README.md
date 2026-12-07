# Default Audio Device for Stream Deck

See which speakers or headphones Windows is using, and switch your playback and recording devices with a key press. You can use one headset for everything or give music and calls their own devices.

## Installation

You need Windows 10 or newer and Stream Deck 7.1 or newer.

1. [Download the latest Stream Deck installer](https://github.com/Mxlted/streamdeck-audio-output-display/releases/latest/download/com.nathan.defaultaudio.streamDeckPlugin).
2. Double-click the `.streamDeckPlugin` file and confirm the installation in Stream Deck.
3. In the Stream Deck app, expand **Default Audio Device** in the actions list and drag an action onto a key.

## Choose an action

| Action | What the key does |
| --- | --- |
| **Display Default Audio** | Shows the current Windows output and updates when it changes. Press the key to refresh it. |
| **Set Default Output** | Switches playback to the speakers or headphones you choose. |
| **Set Default Input** | Switches recording to the microphone you choose. |
| **Set Default Audio Devices** | Switches an output and input together, with optional separate devices for calls. |

On a display key, use **Show** to choose the role (`Speakers`), model (`Realtek Audio`), or both. **Max chars** and **Shorten** help longer names fit. Enter a **Custom label** if you prefer a fixed title.

## Use speakers for music and a headset for calls

The **Change** setting controls which Windows defaults a key sets. **Standard** covers system audio and media. **Communications** applies to apps that use the Windows communications default.

1. Add **Set Default Audio Devices** to a key and set **Change** to **Standard only**.
2. Under **Standard**, choose your speakers for **Output** and your desk microphone for **Input**.
3. Under **Communications (optional)**, choose your headset for **Output**. Choose its microphone for **Input**, or select **Leave unchanged** to keep your current call microphone.
4. Press the key to apply the saved selections.

Choose **Communications only** to set up calls first. The optional dropdowns then control standard audio. Choose **Standard + communications** to use the same output and input for both.

## Troubleshooting

- **A device is missing.** Connect it, check that Windows lists it in Sound settings, then click **Refresh devices** in Stream Deck. If two devices share a name, select the one you want again.
- **A call still uses the old device.** Check the calling app’s audio settings. If it offers a **Default communications device** option, select it so the app follows your key.
- **The display shows an old name or `Unknown`.** Clear **Custom label** if you want automatic updates, then press the display key for a fresh reading. The plugin writes diagnostic messages to `logs/plugin.log` inside its installed `com.nathan.defaultaudio.sdPlugin` folder.

## How it works

The plugin uses TypeScript and Elgato’s Stream Deck SDK. A PowerShell helper listens for Windows Core Audio notifications so visible display keys can share one device reading. If the listener is unavailable, the plugin can read Core Audio directly or fall back to the Windows Registry.

Switch keys save each device’s Windows endpoint ID and name. If a driver update changes the ID, the plugin can recover the device from a unique matching name. A paired switch checks every selected device before making changes. If Windows rejects a change partway through, the plugin tries to restore the defaults it already changed.

## Build from source

With Node.js 24 or newer and npm installed, run these commands from the repository folder.

```sh
npm ci
npm run check
npm run package
```

`npm run check` type-checks the code, runs the tests, builds the plugin, and validates it with Elgato’s CLI. `npm run package` creates `com.nathan.defaultaudio.streamDeckPlugin`. For local development, run `npm run link` once, then `npm run watch` to rebuild and restart the plugin as you edit.

## License

[MIT License](LICENSE)

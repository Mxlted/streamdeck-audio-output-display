(() => {
    "use strict";

    const select = document.getElementById("deviceSelect");
    const inputSelect = document.getElementById("inputSelect");
    const roleScope = document.getElementById("roleScope");
    const refreshButton = document.getElementById("refreshDevices");
    const status = document.getElementById("status");
    let settings = {};
    let devices;
    let paired = false;

    const connection = new window.StreamDeckPIConnection({
        onOpen: (initialSettings) => {
            paired = connection.action === "com.nathan.defaultaudio.set-devices";
            document.getElementById("deviceLabel").textContent = paired ? "Output" : "Device";
            document.getElementById("inputRow").hidden = !paired;
            if (paired) document.title = "Set Default Audio Devices";
            applySettings(initialSettings);
            roleScope.disabled = false;
            requestDevices();
        },
        onMessage: handleMessage,
        onStatus: setStatus,
    });

    window.connectElgatoStreamDeckSocket = (
        port,
        propertyInspectorUUID,
        registerEvent,
        _info,
        actionInfo,
    ) => connection.connect(port, propertyInspectorUUID, registerEvent, actionInfo);

    refreshButton.addEventListener("click", () => requestDevices(true));
    roleScope.addEventListener("change", () => {
        save({ ...settings, roleScope: roleScope.value });
    });
    select.addEventListener("change", () => selectDevice(select, "output"));
    inputSelect.addEventListener("change", () => selectDevice(inputSelect, "input"));

    function selectDevice(picker, slot) {
        const option = picker.selectedOptions[0];
        if (!option?.value) return;
        const name = option.dataset.name || "";
        if (paired) {
            save({ ...settings, [slot]: { id: option.value, name } });
            return;
        }
        const updated = {
            ...settings,
            selectedDeviceId: option.value,
            selectedDeviceName: name,
        };
        delete updated.fallbackDeviceId;
        delete updated.targetName;
        save(updated);
    }

    function save(updated) {
        if (connection.setSettings(updated)) {
            settings = updated;
            setStatus("Selection saved", "ok");
        } else {
            applySettings(settings);
            setStatus("Disconnected from Stream Deck", "error");
        }
    }

    function applySettings(next) {
        settings = next;
        roleScope.value = ["standard", "communications"].includes(settings.roleScope) ? settings.roleScope : "all";
        if (devices) renderDevices();
    }

    function requestDevices(force = false) {
        devices = undefined;
        select.disabled = true;
        inputSelect.disabled = true;
        refreshButton.disabled = true;
        setStatus("Loading devices…", "");
        if (!connection.sendToPlugin({ type: "list-devices", force })) {
            setStatus("Not connected to Stream Deck", "error");
        }
    }

    function handleMessage(message) {
        if (message.event === "didReceiveSettings") {
            applySettings(message.payload?.settings ?? {});
            return;
        }
        if (message.event !== "sendToPropertyInspector") return;

        const payload = message.payload;
        if (payload?.type === "device-list") {
            devices = Array.isArray(payload.devices) ? payload.devices : [];
            renderDevices();
        } else if (payload?.type === "device-list-error") {
            devices = undefined;
            for (const picker of [select, inputSelect]) {
                picker.disabled = true;
                picker.replaceChildren(new Option("Unable to load devices", ""));
            }
            refreshButton.disabled = false;
            setStatus(payload.message || "Unable to load devices", "error");
        }
    }

    function renderDevices() {
        refreshButton.disabled = false;
        if (paired) {
            const outputs = devices.filter((device) => device.flow === "render");
            const inputs = devices.filter((device) => device.flow === "capture");
            renderPicker(select, outputs, settings.output);
            renderPicker(inputSelect, inputs, settings.input);
            setStatus(`${countLabel(outputs.length, "output")} · ${countLabel(inputs.length, "input")}`, "ok");
        } else {
            renderPicker(select, devices, {
                id: settings.selectedDeviceId || settings.fallbackDeviceId,
                name: settings.selectedDeviceName || settings.targetName,
            });
            setStatus(countLabel(devices.length, "active device"), "ok");
        }
    }

    function countLabel(count, noun) {
        return `${count} ${noun}${count === 1 ? "" : "s"}`;
    }

    function renderPicker(select, devices, saved) {
        select.replaceChildren();
        const selectedId = saved?.id || "";
        const selectedName = saved?.name || "";
        const nameCounts = new Map();
        for (const device of devices) {
            const name = device.name.toLowerCase();
            nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
        }

        const nameIndexes = new Map();
        select.append(new Option(devices.length ? "Choose a device" : "No active devices", ""));
        const name = selectedName.toLowerCase();
        const selected = devices.find((d) => d.id.toLowerCase() === selectedId.toLowerCase()) ||
            (nameCounts.get(name) === 1 && devices.find((d) => d.name.toLowerCase() === name));

        for (const device of devices) {
            const name = device.name.toLowerCase();
            const nextIndex = (nameIndexes.get(name) || 0) + 1;
            nameIndexes.set(name, nextIndex);
            const label = nameCounts.get(name) > 1 ? `${device.name} #${nextIndex}` : device.name;
            const defaults = describeDefaults(device.defaultRoles || []);
            const option = new Option(defaults ? `${label} (${defaults})` : label, device.id);
            option.dataset.name = device.name;
            option.selected = device === selected;
            select.append(option);
        }

        if (!selected && (selectedName || selectedId)) {
            const reason = nameCounts.get(name) > 1 ? "choose a matching device" : "disconnected";
            const missing = new Option(`${selectedName || "Saved device"} (${reason})`, selectedId, true, true);
            missing.disabled = true;
            select.append(missing);
        }
        select.disabled = devices.length === 0;
    }

    function describeDefaults(roles) {
        const labels = [];
        if (roles.includes(0) && roles.includes(1)) labels.push("standard");
        else if (roles.includes(0)) labels.push("system");
        else if (roles.includes(1)) labels.push("media");
        if (roles.includes(2)) labels.push("communications");
        return labels.length ? `default: ${labels.join(" + ")}` : "";
    }

    function setStatus(message, kind) {
        status.textContent = message;
        status.dataset.kind = kind;
        if (kind === "error") refreshButton.disabled = false;
    }
})();

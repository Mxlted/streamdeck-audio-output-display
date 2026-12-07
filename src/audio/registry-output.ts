import { REG_EXE, runProcess } from "./process-runner.js";

const RENDER_ROOT = "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\MMDevices\\Audio\\Render";
const FRIENDLY_NAME = "{a45c254e-df1c-4efd-8020-67d146a850e0},14";
const DESCRIPTION = "{a45c254e-df1c-4efd-8020-67d146a850e0},2";
const INTERFACE_NAME = "{b3f8fa53-0004-438e-9003-51a46e139bfc},6";

/** Windows stores per-role preference levels. Core Audio remains authoritative. */
export async function detectRegistryOutput(deadline: number): Promise<string> {
    const query = (key: string, ...args: string[]) => {
        const timeoutMs = deadline - Date.now();
        if (timeoutMs <= 0) throw new Error("registry detection deadline exceeded");
        return runProcess(REG_EXE, ["query", key, ...args], { timeoutMs });
    };
    const [states, levels] = await Promise.all([
        query(RENDER_ROOT, "/s", "/v", "DeviceState"),
        query(RENDER_ROOT, "/s", "/v", "Level:0").catch(() => ""),
    ]);
    const key = `${RENDER_ROOT}\\${selectRegistryEndpoint(states, levels)}\\Properties`;
    const readString = async (value: string): Promise<string> => {
        const output = await query(key, "/v", value).catch(() => "");
        return output.match(/^\s*\S+\s+REG_SZ\s+(.+)$/im)?.[1].trim() ?? "";
    };

    const friendly = await readString(FRIENDLY_NAME);
    if (friendly) return friendly;
    // Many drivers expose the two pieces of the friendly name separately.
    const [role, model] = await Promise.all([readString(DESCRIPTION), readString(INTERFACE_NAME)]);
    if (role && model && role !== model) return `${role} (${model})`;
    if (role || model) return role || model;
    throw new Error("No friendly name for the preferred render endpoint");
}

export function selectRegistryEndpoint(states: string, levels: string): string {
    const active = [...endpointValues(states)].filter(([, state]) => state === 1n);
    if (!active.length) throw new Error("No active render endpoints in registry");
    if (active.length === 1) return active[0][0];

    const priority = endpointValues(levels);
    const ranked = active.map(([id]) => ({ id, level: priority.get(id) ?? 0n }));
    ranked.sort((a, b) => a.level > b.level ? -1 : a.level < b.level ? 1 : 0);
    if (ranked[0].level === ranked[1].level) throw new Error("Registry default is ambiguous");
    return ranked[0].id;
}

function endpointValues(output: string): Map<string, bigint> {
    const values = new Map<string, bigint>();
    let id: string | undefined;
    for (const line of output.split(/\r?\n/)) {
        if (/^HKEY_/i.test(line)) {
            id = line.trimEnd().match(/\\Audio\\Render\\(\{[0-9a-f-]+\})$/i)?.[1].toLowerCase();
        } else if (id) {
            const value = line.match(/^\s*(?:DeviceState|Level:0)\s+REG_(?:D|Q)WORD\s+(0x[0-9a-f]+)\s*$/i);
            if (value) values.set(id, BigInt(value[1]));
        }
    }
    return values;
}

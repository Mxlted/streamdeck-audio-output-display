import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";

const stagedScripts = new Map<string, Promise<string>>();

/**
 * Stages an embedded PowerShell payload and coalesces concurrent callers.
 * Existing content is verified on every operation so cleanup tools or partial
 * writes self-heal.
 */
export function stagePowerShellScript(fileName: string, content: string): Promise<string> {
    const digest = createHash("sha256").update(content).digest("hex").slice(0, 16);
    const file = path.join(os.tmpdir(), "com.nathan.defaultaudio", `${digest}-${fileName}`);
    const existing = stagedScripts.get(file);
    if (existing) return existing;

    const operation = stage(file, content).finally(() => stagedScripts.delete(file));
    stagedScripts.set(file, operation);
    return operation;
}

async function stage(file: string, content: string): Promise<string> {
    try {
        const current = await fs.readFile(file, "utf8");
        if (current === content) return file;
    } catch {
        /* Missing or unreadable scripts are rewritten below. */
    }

    // A running release and a development build can stage helpers concurrently.
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
        await fs.writeFile(temporary, content, "utf8");
        await fs.rename(temporary, file);
    } finally {
        await fs.rm(temporary, { force: true });
    }
    return file;
}

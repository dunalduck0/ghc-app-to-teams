import { joinSession } from "@microsoft/copilot-sdk/extension";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { observe, parseSettings, scope } from "./policy.mjs";

const session = await joinSession({});
const directory = fileURLToPath(new URL(".", import.meta.url));
const root = process.platform === "win32" && process.env.LOCALAPPDATA &&
    join(process.env.LOCALAPPDATA, "GhcAppToTeams");

function loadConfig() {
    try {
        const bytes = readFileSync(join(root, "config.json"));
        return { settings: parseSettings(bytes.toString("utf8")), digest: createHash("sha256").update(bytes).digest("hex") };
    } catch (error) {
        if (error.code !== "ENOENT") console.error("ghc-app-to-teams: invalid or inaccessible config; off.");
    }
}

function enabled(digest) {
    try {
        const value = readFileSync(join(root, "enabled"), "ascii");
        return /^\d{13}:[a-f0-9]{64}$/.test(value) && value.slice(14) === digest ? Number(value.slice(0, 13)) : 0;
    } catch (error) {
        if (error.code !== "ENOENT") console.error("ghc-app-to-teams: cannot check activation.");
        return 0;
    }
}

function deliver(text, epoch) {
    return new Promise((resolve, reject) => {
        const child = spawn(join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
            ["-NoProfile", "-NonInteractive", "-File", join(directory, "alerts.ps1"), "Deliver"], {
                cwd: directory, windowsHide: true, timeout: 20000, stdio: ["pipe", "ignore", "ignore"],
            });
        child.once("error", reject);
        child.once("close", code => code === 0 ? resolve() : reject(new Error("Delivery failed")));
        child.stdin.once("error", reject);
        child.stdin.end(JSON.stringify({ text, epoch }), "utf8");
    });
}

const config = root && loadConfig();
if (config) {
    const currentScope = () => scope(session.sessionId, session.rpc.metadata, config.settings);
    const handle = observe(() => enabled(config.digest), currentScope, deliver, session.sessionId, config.settings);
    for (const type of ["user.message", "assistant.turn_start", "assistant.message", "assistant.turn_end",
        "tool.execution_start", "tool.execution_complete", "session.task_complete",
        "system.notification", "assistant.idle", "session.idle", "session.context_changed", "session.context_cleared", "abort"]) {
        session.on(type, handle);
    }
}

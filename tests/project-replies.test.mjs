import { test } from "node:test";
import assert from "node:assert/strict";
import { observe, scope } from "../policy.mjs";

import { settings } from "./settings.mjs";

const project = settings.project.sessionId;
const cwd = settings.project.directory;
const markerId = "12345678-1234-4123-8123-123456789abc";
const marker = `<app_user_message_source_json>{"id":"${markerId}","revision":6}</app_user_message_source_json>`;
const notification = "<system_notification>Synthetic host context</system_notification>";
const direct = {
    content: "Private synthetic input", transformedContent: `${notification}\n${marker}\nPrivate synthetic input`,
    parentAgentTaskId: "parent-task", hasSubmittedTask: true, interactionId: "interaction",
    messageId: "human", delivery: "idle", turnId: "0",
};

async function simulate(play, { id = project, path = cwd, remote = false, diagnostics = [], fail = false } = {}) {
    const workspace = id === project ? null : {
        id, cwd: path, repository: "example-owner/sample", git_root: path, host_type: "github",
    };
    const metadata = {
        snapshot: async () => ({ sessionId: id, isRemote: remote, workingDirectory: path, workspace }),
        getWorkingDirectoryContext: async () => ({
            cwd: path, gitRoot: path, repository: workspace.repository, hostType: "github", repositoryHost: "github.com",
        }),
    };
    const output = [];
    const handle = observe(() => 1, () => scope(id, metadata, settings), async text => {
        if (fail) throw new Error("Synthetic private exception");
        output.push(text);
    }, id, settings, code => diagnostics.push(code));
    const timestamp = new Date(Date.now() + 1).toISOString();
    let n = 0;
    const event = (type, data, extra) => handle({ type, data, timestamp, id: `e${++n}`, ...extra });
    const message = (turnId, data = {}, extra) => event("assistant.message", {
        messageId: `reply${n}`, originatingMessageId: "human", turnId,
        content: "Visible answer.", reasoningText: "Private reasoning", phase: "final_answer", ...data,
    }, extra);
    play(event, message);
    await new Promise(resolve => setImmediate(resolve));
    return output;
}

test("a direct Project kickoff stays correlated through tools, public commentary and final answer", async () => {
    const output = await simulate((event, message) => {
        event("user.message", direct);
        for (const turnId of ["0", "1"]) {
            event("assistant.turn_start", { turnId });
            const call = { name: "view", toolCallId: `call${turnId}` };
            message(turnId, { phase: "commentary", content: turnId === "1" ? "Checking progress." : "", toolRequests: [call] });
            event("tool.execution_start", { turnId, toolName: call.name, toolCallId: call.toolCallId, arguments: { message: "Private data" } });
            event("tool.execution_complete", { turnId, toolCallId: call.toolCallId, success: true, result: { content: "Private output" } });
            event("assistant.turn_end", { turnId });
        }
        event("assistant.turn_start", { turnId: "2" });
        message("2", { content: "Work started." });
        message("2", { content: "Work started." });
    });
    assert.deepEqual(output, ["example-owner/demo: Checking progress.", "example-owner/demo: Work started."]);
});

test("parented agent, forwarded, typed-marker and incomplete provenance never qualify", async () => {
    for (const override of [
        { source: "agent-child" }, { source: "system" }, { source: "user" }, { causalDependencies: [] },
        { hasSubmittedTask: false }, { isAutopilotContinuation: true }, { delivery: "steering" },
        { interactionId: undefined }, { messageId: undefined }, { turnId: undefined },
        { transformedContent: undefined }, { transformedContent: "Private synthetic input" },
        { transformedContent: notification }, { content: notification }, { content: " " },
        { transformedContent: `${marker}\n${marker}` }, { transformedContent: marker.replace(markerId, "invalid") },
        { transformedContent: marker.replace(',"revision":6', "") },
        { transformedContent: marker.replace('"revision":6', '"revision":-1') },
        { transformedContent: `${notification}<cross_session_message>Report</cross_session_message>${marker}` },
        { transformedContent: `${notification}<forwarded_user_message_source_json>{}</forwarded_user_message_source_json>${marker}` },
        { content: marker }, { content: marker, parentAgentTaskId: undefined }, { content: `<cross_session_message>${marker}` },
        { transformedContent: `<forwarded_user_message_json>{}</forwarded_user_message_json>${marker}` },
        { transformedContent: "<app_user_message_source_json>invalid</app_user_message_source_json>" },
    ]) {
        assert.deepEqual(await simulate((event, message) => {
            event("user.message", { ...direct, ...override });
            event("assistant.turn_start", { turnId: "0" });
            message("0");
        }), []);
    }
});

test("gate and transport diagnostics contain only fixed codes, including on failure", async () => {
    const play = (event, message) => {
        event("user.message", { ...direct, transformedContent: notification });
        event("user.message", { ...direct, transformedContent: `${marker}\n${direct.content}` });
        event("assistant.turn_start", { turnId: "0" });
        message("0", { originatingMessageId: "wrong" });
        message("0", { content: "<system_notification>Not chat</system_notification>" });
        message("0");
        message("0");
    };
    for (const fail of [false, true]) {
        const diagnostics = [];
        const output = await simulate(play, { diagnostics, fail });
        assert.deepEqual(output, fail ? [] : ["example-owner/demo: Visible answer."]);
        assert.deepEqual(diagnostics, ["skip-provenance", "direct-input", "skip-origin", "skip-content",
            "skip-duplicate", fail ? "delivery-failed" : "delivery-helper-ok"]);
    }
});

test("parented direct replies require matching origin and exact live Project scope", async () => {
    const play = (event, message) => {
        event("assistant.turn_start", { turnId: "0" });
        event("user.message", direct);
        message("0", { originatingMessageId: undefined, content: "No origin." });
        message("0", { originatingMessageId: "other", content: "Wrong origin." });
        message("1", { content: "Wrong turn." });
        message("0", {}, { agentId: "child" });
        message("0", {}, { checkpoint: true });
        message("0", { content: "<assistant_reasoning>Not chat</assistant_reasoning>" });
        message("0");
        event("system.notification", { content: "Child finished." });
        message("0", { content: "Internal report." });
    };
    assert.deepEqual(await simulate(play), ["example-owner/demo: Visible answer."]);
    for (const options of [{ remote: true }, { path: `${cwd}-copy` }, { id: "repo", path: "X:\\example\\repo" }]) {
        assert.deepEqual(await simulate(play, options), []);
    }
});

test("a wakeup still permits only a confirmed public Project publication", async () => {
    assert.deepEqual(await simulate((event, message) => {
        event("user.message", { ...direct, source: "agent-child", transformedContent: undefined });
        event("assistant.turn_start", { turnId: "0" });
        message("0");
        for (const success of [false, true]) {
            const name = "publish_chat_update";
            const toolCallId = String(success);
            message("0", { phase: "commentary", toolRequests: [{ name, toolCallId }] });
            event("tool.execution_start", { toolName: name, toolCallId, arguments: { message: success ? "Merged." : "Never published." } });
            event("tool.execution_complete", { toolCallId, success, result: { content: "Never forward." } });
        }
    }), ["example-owner/demo: Merged."]);
});

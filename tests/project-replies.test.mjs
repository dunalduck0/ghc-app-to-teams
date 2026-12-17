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

test("ordinary agent messages still permit only a confirmed public Project publication", async () => {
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

test("a phase label alone cannot authorize an unattended final answer", async () => {
    for (const input of [
        { type: "system.notification", data: { kind: { type: "unclassified" }, content: notification } },
        { type: "user.message", data: { ...direct, source: "agent-peer", content: "<cross_session_message>Peer</cross_session_message>" } },
        { type: "user.message", data: { ...direct, source: "automation-synthetic" } },
        { type: "user.message", data: { ...direct, source: "system", content: notification } },
    ]) {
        assert.deepEqual(await simulate((event, message) => {
            event(input.type, input.data);
            event("assistant.turn_start", { turnId: "0" });
            message("0", { phase: "final_answer", content: "Internal report." });
        }), []);
    }
});

const child = "22222222-2222-4222-8222-222222222222";
const envelope = `<cross_session_message>
from_session_id: ${child}
source_tool_call_id: call_report
assignment_id: assignment:${project}:call_assignment
</cross_session_message>`;
const host = `${notification}<system_reminder>Context</system_reminder>`;
const handoff = { ...direct, messageId: "initial", source: `agent-${child}`, transformedContent: host + envelope };
const results = { ...handoff, source: "agent-coordinator-results", content: notification, transformedContent: host };
const steering = { ...results, source: `agent-chat-${child}`, messageId: "next", delivery: "steering", turnId: "1" };
const origin = { interactionId: direct.interactionId, originatingMessageId: "initial" };

function wakeSequence(input, steer, publish, final = {}) {
    return (event, message) => {
        event("user.message", { content: "", hasSubmittedTask: false });
        event("user.message", input);
        event("assistant.turn_start", { turnId: "0", interactionId: direct.interactionId });
        const name = publish ? "publish_chat_update" : "view";
        const toolCallId = "work";
        message("0", { ...origin, phase: "commentary", toolRequests: [{ name, toolCallId }], content: "Not a final." });
        event("tool.execution_start", { toolName: name, toolCallId, arguments: { message: "Finished." } });
        event("tool.execution_complete", { toolCallId, success: true, result: { content: "Do not send." } });
        event("assistant.turn_end", { turnId: "0" });
        event("assistant.turn_start", { turnId: "1", interactionId: direct.interactionId });
        if (steer) event("user.message", steer);
        message("1", { ...origin, phase: "commentary", content: "Not public." });
        message("1", { ...origin, content: "Finished.", ...final });
        event("assistant.idle", {});
        message("1", { ...origin, content: "Too late." });
    };
}

test("Project finals follow the initiating handoff or results wake, not steering metadata", async () => {
    for (const input of [handoff, results]) {
        for (const steer of [undefined, steering]) {
            assert.deepEqual(await simulate(wakeSequence(input, steer, false)), ["example-owner/demo: Finished."]);
            assert.deepEqual(await simulate(wakeSequence(input, steer, true)), ["example-owner/demo: Finished."]);
        }
    }
    assert.deepEqual(await simulate(wakeSequence(results, steering, true, { content: "More detail." })),
        ["example-owner/demo: Finished.", "example-owner/demo: More detail."]);
    assert.deepEqual(await simulate(wakeSequence(handoff, steering, true, { content: "**Finished.**" })),
        ["example-owner/demo: Finished."]);
});

test("steered Project handoff can finish later without a publication or visible intermediate tool", async () => {
    const output = await simulate((event, message) => {
        for (const turnId of ["0", "1", "2", "3"]) {
            event("assistant.turn_start", { turnId, interactionId: direct.interactionId });
            if (turnId === "0") event("user.message", handoff);
            if (turnId === "1") event("user.message", steering);
            if (turnId === "3") message(turnId, { ...origin, content: "Result ready.\npassword: synthetic" });
            else message(turnId, { ...origin, phase: "commentary", content: "Not a public final." });
            event("assistant.turn_end", { turnId });
        }
    });
    assert.deepEqual(output, ["example-owner/demo: Result ready.\npassword: [redacted]"]);
});

test("Project wake authorization fails closed on mismatched sources, scope, steering or replies", async () => {
    for (const input of [
        { ...handoff, content: envelope }, { ...handoff, source: "agent-peer" },
        { ...handoff, transformedContent: host + envelope.replace(project, child) },
        { ...handoff, transformedContent: host + envelope.replace(child, project) },
        { ...handoff, transformedContent: host + envelope + marker },
        { ...results, source: "agent-other" }, { ...results, content: "No envelope." },
    ]) assert.deepEqual(await simulate(wakeSequence(input)), []);
    for (const override of [{ interactionId: "other" }, { parentAgentTaskId: "other" }, { source: "agent-peer" }]) {
        assert.deepEqual(await simulate(wakeSequence(results, { ...steering, ...override })), []);
    }
    for (const override of [{ originatingMessageId: "next" }, { originatingMessageId: undefined },
        { interactionId: "other" }, { phase: "response" }, { turnId: undefined }, { toolRequests: [{ name: "view" }] },
        { content: notification }, { hidden: true }, { agentId: "child" }]) {
        assert.deepEqual(await simulate(wakeSequence(handoff, steering, false, override)), []);
    }
    for (const options of [{ remote: true }, { path: `${cwd}-other` }, { id: "repo", path: "X:\\example" }]) {
        assert.deepEqual(await simulate(wakeSequence(results, steering), options), []);
    }
});

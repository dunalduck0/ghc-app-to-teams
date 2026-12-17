import { test } from "node:test";
import assert from "node:assert/strict";
import { observe, parseSettings, scope } from "../policy.mjs";
import { settings } from "./settings.mjs";

const project = settings.project.sessionId;
const projectDir = "\\\\?\\" + settings.project.directory;

async function simulate(text, { coordinator = false, publish = false, remote = false,
    host = "github.com", repo = "example-owner/Hello_World", changeRepo = false, config = settings } = {}) {
    const id = coordinator ? project : "local";
    const cwd = coordinator ? projectDir : String.raw`X:\example\checkout`;
    const workspace = { id, cwd, git_root: cwd, host_type: "github", repository: repo };
    const metadata = {
        snapshot: async () => ({ sessionId: id, isRemote: remote, workingDirectory: cwd,
            workspace: coordinator ? null : workspace }),
        getWorkingDirectoryContext: async () => ({ cwd, gitRoot: cwd, hostType: "github",
            repositoryHost: host, repository: workspace.repository }),
    };
    const output = [];
    const emit = observe(() => 1, () => scope(id, metadata, config), async part => {
        output.push(part);
        if (changeRepo) workspace.repository = "example-owner/other";
    }, id, config);
    const timestamp = new Date(Date.now() + 1).toISOString();
    const event = (type, data) => emit({ type, timestamp, id: type, data });
    if (!publish) event("user.message", { source: "user", messageId: "user", content: "Input" });
    event("assistant.turn_start", { turnId: "1" });
    if (publish) {
        const name = "publish_chat_update";
        const toolCallId = "tool";
        event("assistant.message", { messageId: "msg", toolRequests: [{ name, toolCallId }] });
        event("tool.execution_start", { toolName: name, toolCallId, arguments: { message: text } });
        event("tool.execution_complete", { toolCallId, success: true });
    } else {
        event("assistant.message", { messageId: "msg", content: text });
    }
    await new Promise(resolve => setImmediate(resolve));
    return output;
}

test("verified scope wins over old, repeated and misleading labels", async () => {
    assert.deepEqual(await simulate("GHC app: example-owner/other: GHC app: Ready."), ["example-owner/Hello_World: Ready."]);
    assert.deepEqual(await simulate("example-owner/demo: Merged.", { coordinator: true, publish: true }),
        ["example-owner/demo: Merged."]);
    assert.deepEqual(await simulate("Ready.", { coordinator: true }), ["example-owner/demo: Ready."]);
});

test("the prefix counts toward the limit on every chunk, including at a surrogate boundary", async () => {
    const repo = "example-owner/" + "A".repeat(100);
    const prefix = `${repo}: `;
    const limit = 3500 - prefix.length;
    const exact = "日".repeat(limit);
    assert.deepEqual(await simulate(exact, { repo }), [prefix + exact]);
    const text = exact.slice(1) + "🙂" + exact + " Done.";
    const chunks = await simulate(text, { repo });
    assert.equal(chunks.length, 3);
    assert.ok(chunks.every(part => part.length <= 3500 && part.isWellFormed() && part.startsWith(prefix)));
    assert.equal(chunks.map(part => part.slice(prefix.length)).join(""), text);
    assert.deepEqual(await simulate(exact + "example-owner/old: Done.", { repo }), [prefix + exact, prefix + "Done."]);
    assert.deepEqual(await simulate(exact + "A".repeat(100), { repo }), []);
    assert.equal((await simulate(text, { repo, changeRepo: true })).length, 1);
});

test("scope and sensitive-content gates still apply", async () => {
    for (const options of [{ remote: true }, { host: "github.com.example" }, { repo: "other/repo" }, { publish: true }]) {
        assert.deepEqual(await simulate("example-owner/demo: Ready.", options), []);
    }
    assert.deepEqual(await simulate("GHC app: example-owner/other: password: example"), []);
    assert.deepEqual(await simulate("example-owner/Hello_World: ```js\ncode\n```"), []);
});

test("local settings require explicit, valid scope selections", async () => {
    for (const override of [{ owner: "*" }, { repositories: "false" }, { repositories: false, project: null },
        { environmentId: "invalid" }, { project: { ...settings.project, directory: "." } }]) {
        assert.throws(() => parseSettings(JSON.stringify({ ...settings, ...override })));
    }
    assert.deepEqual(await simulate("Off.", { config: { ...settings, repositories: false } }), []);
    assert.deepEqual(await simulate("Off.", { coordinator: true, config: { ...settings, project: null } }), []);
    const config = parseSettings(JSON.stringify({ ...settings, project: null, owner: "another-owner" }));
    assert.deepEqual(await simulate("Ready.", { repo: "Another-Owner/Example", config }), ["another-owner/Example: Ready."]);
});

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
    }, id, config, () => {});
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
    assert.deepEqual(await simulate(exact + "A".repeat(100), { repo }), [prefix + exact, prefix + "A".repeat(100)]);
    assert.equal((await simulate(text, { repo, changeRepo: true })).length, 1);
});

test("scope and sensitive-content gates still apply", async () => {
    for (const options of [{ remote: true }, { host: "github.com.example" }, { repo: "other/repo" }, { publish: true }]) {
        assert.deepEqual(await simulate("example-owner/demo: Ready.", options), []);
    }
    assert.deepEqual(await simulate("GHC app: example-owner/other: password: example"), ["example-owner/Hello_World: password: [redacted]"]);
    assert.deepEqual(await simulate("example-owner/Hello_World: ```js\ncode\n```"), ["example-owner/Hello_World: ```js\ncode\n```"]);
});

test("ordinary visible Markdown, code, links, identifiers and discussion survive every send path", async () => {
    const examples = [
        "> Hello!\n\n**Ready** < 5 & 7 > 2; `x = y`",
        "```js\nconst ok = (a, b) => a < b && b > 0;\nconsole.log(ok(1, 2));\n```",
        "[Docs](https://example.invalid/guide?q=help&page=2) and https://example.invalid/path",
        "Discuss confidential topics, passwords, API keys, authorization, credentials and token rotation.",
        "Use the `password` setting. Bearer tokens expire. An API token is required.",
        "Revision " + "abcdef0123456789".repeat(4), "!!!",
    ];
    for (const text of examples) {
        assert.deepEqual(await simulate(text, { coordinator: true }), [`example-owner/demo: ${text}`]);
        assert.deepEqual(await simulate(text, { coordinator: true, publish: true }), [`example-owner/demo: ${text}`]);
    }
});

test("credential masking runs before splitting and never passes synthetic secrets to the sink", async () => {
    const secret = "SyntheticOnly" + "7".repeat(24);
    const callback = "https://example.invalid/run?sv=1&sig=" + secret;
    for (const value of [
        callback, `WEBHOOK_URL=${callback}`, `Authorization: Bearer ${secret}`, `Basic ${secret}`, `--password '${secret}'`,
        `const apiKey = "${secret}";`, `{"access_token":"${secret}"}`, `password is ${secret}`,
        `**Password**: ${secret}`, `MY_CLIENT_SECRET=${secret}`, `Cookie: sid=${secret}`, `dbPassword="${secret}"`,
        `https://demo:${secret}@example.invalid/path`, `https://example.invalid/?%74oken=${secret}`,
        "ghp" + "_" + secret, "eyJ" + secret + ".eyJ" + secret + "." + secret,
        `-----BEGIN PRIVATE KEY-----\n${secret}\n-----END PRIVATE KEY-----`,
    ]) {
        const output = await simulate(`Before\n${value}\nAfter`, { coordinator: true });
        assert.equal(output.length, 1);
        assert.ok(output[0].includes("Before") && output[0].includes("[redacted]") && output[0].endsWith("After"));
        assert.ok(!output[0].includes("SyntheticOnly"));
    }
    const long = "x".repeat(3465) + " " + callback;
    const result = await simulate(long, { coordinator: true, publish: true });
    assert.deepEqual(result, [`example-owner/demo: ${"x".repeat(3465)} [redacted]`]);
    for (const text of [`password:\n${secret}`, `token is\n${secret}`, `<password>${secret}</password>`,
        `-----BEGIN PRIVATE KEY-----\n${secret}`,
        `<system_notification>${secret}</system_notification>`, `token\u200b=${secret}`]) {
        assert.deepEqual(await simulate(text), []);
    }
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

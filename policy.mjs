import { win32 } from "node:path";
import { createHash } from "node:crypto";

const namePattern = /^(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i;
const existingLabels = /^(?:(?:GHC app|[a-z0-9-]{1,39}\/[a-z0-9_.-]{1,100}):\s*)+/i;

function localPath(value) {
    if (typeof value !== "string") return "";
    const path = value.replace(/^\\\\\?\\/, "");
    return /^[a-z]:[\\/]/i.test(path) ? win32.normalize(path).toLowerCase() : "";
}

export function parseSettings(text) {
    const cfg = JSON.parse(text.replace(/^\uFEFF/, ""));
    const p = cfg.project;
    if (typeof cfg.owner !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(cfg.owner) ||
        typeof cfg.repositories !== "boolean" || (!cfg.repositories && !p) ||
        typeof cfg.environmentId !== "string" || !/^(?:Default-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(cfg.environmentId) ||
        (p !== null && (typeof p?.sessionId !== "string" ||
            !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(p.sessionId) ||
            !localPath(p.directory) || typeof p.name !== "string" || !namePattern.test(p.name)))) {
        throw new Error("Invalid scope settings");
    }
    return cfg;
}

export async function scope(id, metadata, settings) {
    const s = await metadata.snapshot();
    const w = s.workspace;
    const cwd = localPath(s.workingDirectory);
    if (!id || s.sessionId !== id || s.isRemote !== false || s.remoteMetadata || !cwd ||
        (s.executionWorkingDirectory !== undefined && localPath(s.executionWorkingDirectory) !== cwd) ||
        (w && (w.id !== id || (w.cwd !== undefined && localPath(w.cwd) !== cwd)))) return null;
    const { owner, project, repositories } = settings;
    if (id === project?.sessionId) {
        return cwd === localPath(project.directory) && !w?.repository && !w?.git_root && !w?.host_type
            ? { key: id, slug: `${owner}/${project.name}` } : null;
    }
    if (!repositories || !w || w.host_type !== "github" || typeof w.repository !== "string") return null;
    const [org, name, extra] = w.repository.split("/");
    if (org.toLowerCase() !== owner.toLowerCase() || !name || !namePattern.test(name) || extra !== undefined) return null;
    const root = localPath(w.git_root);
    if (!root || !(cwd === root || cwd.startsWith(root + "\\"))) return null;
    const git = await metadata.getWorkingDirectoryContext({ cwd: s.workingDirectory });
    if (localPath(git.cwd) !== cwd || localPath(git.gitRoot) !== root ||
        git.hostType !== "github" || git.repositoryHost?.toLowerCase() !== "github.com" ||
        git.repository?.toLowerCase() !== w.repository.toLowerCase()) return null;
    return { key: `${id}:${root}`, slug: `${owner}/${name}` };
}

// Reject the entire reply for suspect content, before splitting or removing formatting.
const unsafe = [
    /[\p{Cc}\p{Cf}]/u,
    /(?:~~~|```|[<>]|^\s*(?:user|assistant|system|developer|agent|tool|reasoning)\s*:)/im,
    /(?:^|[^a-z0-9])(?:passwords?|passphrases?|passwd|pwd|credentials?|(?:client)?secrets?|(?:access|refresh|id)?tokens?|bearer|authorization|cookie|private[ _-]?key|api[ _-]?key|access[ _-]?key|connection[ _-]?string|signature|webhook|otp|verification code|recovery code|confidential|internal only|do not share)(?![a-z0-9])/i,
    /(?:gh[pousr]_|github_pat_|AKIA|ASIA[A-Z0-9]|sk-|xox[baprs]-|eyJ[A-Za-z0-9_-]+\.|-----BEGIN|[a-z0-9_+/=-]{32,}|(?:\d[ -]?){12,})/i,
    /(?:https?:|ftp:|file:|www\.|@|[?&]\w+=|[a-z]:[\\/]|\\\\|\/(?:home|users|mnt|etc|var)\/)/i,
    /(?:[{};=]|\$\w|\w+\([^)]*\)|^\s*(?:import|export|def|class|function|const|let|var|return|SELECT|INSERT|UPDATE|git|npm|pip|curl|python|powershell|pwsh|echo|node|docker|sudo|bash|ssh)\s|^\s{4}\S|^\s*[-+]{3})/im,
];

function plain(value, owner) {
    if (typeof value !== "string" || value.length > 70000 || !value.isWellFormed()) return "";
    const normalized = value.replace(/\r\n?/g, "\n").replace(existingLabels, "")
        .replace(/\[([^\]\n]+)\]\(https:\/\/github\.com\/([\w-]+)\/[\w.-]+\/(?:issues|pull)\/\d+\)/gi,
            (link, label, org) => org.toLowerCase() === owner.toLowerCase() ? label : link);
    const canonical = normalized.normalize("NFKC");
    const scan = canonical.replace(/\n/g, " ");
    if (unsafe[0].test(scan) || unsafe.slice(1).some(re => re.test(canonical) || re.test(scan))) return "";
    const text = normalized.replace(/`[^`\n]+`/g, "[omitted]").replace(/\*\*/g, "").trim();
    if (text.includes("`") || !/[\p{L}\p{N}]/u.test(text.replaceAll("[omitted]", ""))) return "";
    return text.replace(existingLabels, "");
}

function split(text, slug) {
    const prefix = `${slug}: `;
    const limit = 3500 - prefix.length;
    const result = [];
    while (text) {
        text = text.replace(existingLabels, "");
        if (!text) break;
        let n = text.length;
        if (n > limit) {
            n = text.lastIndexOf(" ", limit - 1) + 1;
            if (n < limit / 2) n = limit;
            if (/[\uD800-\uDBFF]/.test(text[n - 1])) n--;
        }
        result.push(prefix + text.slice(0, n));
        text = text.slice(n);
    }
    return result;
}

function native(event) {
    return !event.mcpServerName && !event.mcpToolName && !event.mcpConfigServerName &&
        !event.programToolCallId && !event.caller && !event.fusion;
}

// The desktop Project also stamps direct human turns with a telemetry parent.
// A system_notification can accompany the host envelope in transformed input.
// Displayed notifications and actual wakeup events are rejected separately.
function directProjectInput(sessionId, d, project) {
    if (!project || sessionId !== project || d.source !== undefined || d.hasSubmittedTask !== true ||
        d.delivery !== "idle" || d.turnId !== "0" || d.parentAgentTaskId === project ||
        ![d.parentAgentTaskId, d.interactionId, d.messageId].every(id => typeof id === "string" && id.trim()) ||
        typeof d.transformedContent !== "string" || !d.content.trim() || /app_user_message_source_json/i.test(d.content) ||
        /<(?:cross_session_message|forwarded_user_message(?:_source)?_json)\b/i.test(d.transformedContent)) return false;
    const marker = /<app_user_message_source_json>([^<]+)<\/app_user_message_source_json>/.exec(d.transformedContent);
    if (!marker || d.transformedContent.match(/<\/?app_user_message_source_json\b/gi)?.length !== 2) return false;
    try {
        const source = JSON.parse(marker[1]);
        return typeof source?.id === "string" &&
            /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(source.id) &&
            Number.isSafeInteger(source.revision) && source.revision >= 0;
    } catch (error) {
        if (error instanceof SyntaxError) return false;
        throw error;
    }
}

export function observe(enabled, checkScope, deliver, sessionId, settings,
    diagnostic = code => console.error(`ghc-app-to-teams: ${code}`)) {
    const project = settings.project?.sessionId;
    const joined = Date.now();
    let run;
    let turn;
    let queue = Promise.resolve();
    const seen = new Set();
    function note(code) {
        if (sessionId === project) diagnostic(code);
    }
    const warn = () => diagnostic("delivery-failed");

    function sourceFor(id, time, publicationOnly = false) {
        const epoch = enabled();
        if (!epoch || time <= epoch) return note("skip-inactive");
        return { id, epoch, publicationOnly, scope: checkScope().catch(() => { diagnostic("scope-failed"); return null; }) };
    }

    function send(source, text, time) {
        if (!text) return note("skip-content");
        const key = createHash("sha256").update(source.id).update("\0").update(text).digest("hex");
        if (seen.has(key)) return note("skip-duplicate");
        seen.add(key);
        if (seen.size > 512) seen.delete(seen.values().next().value);
        queue = queue.then(async () => {
            const allowed = await source.scope;
            if (!allowed || ((source.publicationOnly || source.parentedProject) && allowed.key !== project)) return note("skip-scope");
            for (const part of split(text, allowed.slug)) {
                if (enabled() !== source.epoch || Date.now() - time > 120000) return note("skip-inactive");
                const current = await checkScope();
                if (!current || current.key !== allowed.key || current.slug !== allowed.slug) return note("skip-scope");
                await deliver(part, source.epoch);
                note("delivery-helper-ok");
            }
        }).catch(warn);
    }

    return event => {
        const d = event.data;
        if (!d || event.agentId !== undefined || d.parentToolCallId !== undefined ||
            event.checkpoint || event.occurredAt !== undefined || d.agentId !== undefined) return;
        const time = Date.parse(event.timestamp);
        if (!event.id || !Number.isFinite(time) || time <= joined || time > Date.now() + 1000) return;
        if (["assistant.idle", "session.idle", "session.context_changed", "session.context_cleared", "abort"].includes(event.type)) {
            run = turn = undefined;
            return;
        }
        // A wakeup is not user authority. Only the Project's explicit publication path survives.
        if (event.type === "system.notification" && run) note("reset-notification");
        if (event.type === "system.notification" || event.type === "user.message") run = undefined;
        if (event.hidden || d.hidden || event.system || d.isHidden) return;
        if (event.type === "user.message") {
            if (event.ephemeral || (d.messageId !== undefined && (typeof d.messageId !== "string" || !d.messageId)) ||
                (d.source !== "user" && !(d.source === undefined && d.hasSubmittedTask === true)) ||
                d.causalDependencies || d.isAutopilotContinuation || d.hasSubmittedTask === false ||
                typeof d.content !== "string" || /<\/?(?:cross_session_message|system_notification|system_reminder|app_user_message_source_json|forwarded_user_message(?:_source)?_json)\b/i.test(d.content)) return note("skip-input");
            const parentedProject = d.parentAgentTaskId !== undefined;
            if (parentedProject && !directProjectInput(sessionId, d, project)) return note("skip-provenance");
            run = sourceFor(d.messageId ?? event.id, time);
            if (run) {
                note("direct-input");
                run.parentedProject = parentedProject;
                run.messageId = d.messageId;
                run.firstTurn = d.turnId;
            }
            if (turn && (d.turnId === undefined || d.turnId === turn.id)) {
                turn.direct = run;
                turn.completion = undefined;
                if (run) run.firstTurn = undefined;
            }
            return;
        }
        if (event.type === "assistant.turn_start") {
            if (run?.firstTurn !== undefined && run.firstTurn !== d.turnId) {
                note("skip-turn");
                run = undefined;
            }
            if (run) run.firstTurn = undefined;
            turn = d.turnId
                ? { id: d.turnId, eventId: event.id, time, direct: run, calls: new Map() } : undefined;
            return;
        }
        if (!turn || time < turn.time || (d.turnId !== undefined && d.turnId !== turn.id)) {
            if (run && event.type === "assistant.message") note("skip-turn");
            return;
        }
        if (event.type === "assistant.turn_end") {
            if (run === turn.direct && !turn.continues) run = undefined;
            turn = undefined;
            return;
        }
        if (event.ephemeral || d.fusion) return;
        // Optional identifiers narrow a live root turn, never override a mismatch.
        const direct = run && run === turn.direct;
        if (event.type === "assistant.message" && d.messageId &&
            [undefined, "final", "final_answer", "commentary", "response"].includes(d.phase)) {
            if (direct && (run.parentedProject || d.originatingMessageId !== undefined) &&
                d.originatingMessageId !== run.messageId) return note("skip-origin");
            if (d.toolRequests !== undefined && !Array.isArray(d.toolRequests)) return;
            if (direct && d.toolRequests?.length) turn.continues = true;
            for (const tool of d.toolRequests ?? []) {
                if (!tool?.toolCallId || !native(tool) || turn.calls.has(tool.toolCallId)) continue;
                if (tool.name !== "publish_chat_update" && !(direct && tool.name === "task_complete")) continue;
                const source = direct ? run : sessionId === project && sourceFor(turn.eventId, turn.time, true);
                if (source) turn.calls.set(tool.toolCallId, { name: tool.name, source, time });
            }
            if (direct && (!d.toolRequests?.length || d.phase === "commentary")) send(run, plain(d.content, settings.owner), time);
        } else if (event.type === "tool.execution_start") {
            const call = turn.calls.get(d.toolCallId);
            if (!call || call.started || time < call.time || call.name !== d.toolName || !native(d)) {
                turn.calls.delete(d.toolCallId);
                return;
            }
            call.started = time;
            if (call.name === "publish_chat_update") call.text = plain(d.arguments?.message, settings.owner);
            else if (direct && call.source === run) turn.completion = d.toolCallId;
        } else if (event.type === "tool.execution_complete") {
            const call = turn.calls.get(d.toolCallId);
            turn.calls.delete(d.toolCallId);
            if (call?.started && time >= call.started && d.success === true && !d.error && !d.isUserRequested && native(d)) {
                if (call.name === "publish_chat_update") send(call.source, call.text, time);
            } else if (turn.completion === d.toolCallId) turn.completion = undefined;
        } else if (event.type === "session.task_complete" && direct && turn.completion && d.success === true) {
            turn.completion = undefined;
            send(run, plain(d.summary, settings.owner), time);
        }
    };
}

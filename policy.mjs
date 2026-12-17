import { win32 } from "node:path";
import { createHash } from "node:crypto";
import { visibleText } from "./visible-text.mjs";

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

function plain(value) {
    return visibleText(value).replace(existingLabels, "");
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

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function coordinatorInput(d, project, run) {
    const host = d.transformedContent;
    if (!project || typeof host !== "string" || typeof d.content !== "string" ||
        ![d.messageId, d.interactionId, d.parentAgentTaskId].every(id => typeof id === "string" && id.trim()) ||
        d.isAutopilotContinuation || !host.includes("<system_notification>") ||
        /(?:app_user_message_source_json|forwarded_user_message(?:_source)?_json)/i.test(host) ||
        /(?:cross_session_message|app_user_message_source_json|forwarded_user_message(?:_source)?_json)/i.test(d.content)) return;
    if (d.delivery === "steering") {
        if (run?.coordinated && run.interactionId === d.interactionId && run.parent === d.parentAgentTaskId &&
            run.messageId !== d.messageId && /^agent-chat-/.test(d.source) && uuid.test(d.source.slice(11)) &&
            host.includes("<system_reminder>") && !host.includes("<cross_session_message>")) return "continue";
        return;
    }
    if (d.delivery !== "idle" || d.turnId !== "0" || d.hasSubmittedTask !== true) return;
    if (d.source === "agent-coordinator-results") {
        if (d.content.includes("<system_notification>") && !host.includes("<cross_session_message>")) return "start";
        return;
    }
    const child = d.source.slice(6);
    if (!d.source.startsWith("agent-") || !uuid.test(child) || child === project || d.content.includes("<system_notification>") ||
        !host.includes("<system_reminder>") || host.match(/<\/?cross_session_message\b/gi)?.length !== 2) return;
    const header = /<cross_session_message>([^<]+)<\/cross_session_message>/.exec(host)?.[1];
    if (header && /^from_session_id:\s*(\S+)\s*$/m.exec(header)?.[1] === child &&
        /^source_tool_call_id:\s*\S+\s*$/m.test(header) &&
        /^assignment_id:\s*assignment:([^:\s]+):call_\S+\s*$/m.exec(header)?.[1] === project) return "start";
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

    function sourceFor(id, time, projectOnly = false) {
        const epoch = enabled();
        if (!epoch || time <= epoch) return note("skip-inactive");
        return { id, epoch, projectOnly, scope: checkScope().catch(() => { diagnostic("scope-failed"); return null; }) };
    }

    function send(source, text, time) {
        if (!text) return note("skip-content");
        const comparable = source.coordinated && !text.includes("`")
            ? text.trim().replace(/\*\*([^*\n]+)\*\*/g, "$1").replace(/\s+/g, " ") : text;
        const key = createHash("sha256").update(source.id).update("\0").update(comparable).digest("hex");
        if (seen.has(key)) return note("skip-duplicate");
        seen.add(key);
        if (seen.size > 512) seen.delete(seen.values().next().value);
        queue = queue.then(async () => {
            const allowed = await source.scope;
            if (!allowed || ((source.projectOnly || source.parentedProject) && allowed.key !== project)) return note("skip-scope");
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
        // Steering does not replace the initiating message identity in the SDK.
        if (sessionId === project && event.type === "user.message" && !event.ephemeral &&
            !event.hidden && !d.hidden && !event.system && !d.isHidden && typeof d.source === "string") {
            const action = coordinatorInput(d, project, run);
            if (action === "continue") return;
            if (action === "start") {
                run = sourceFor(d.messageId, time, true);
                if (run) {
                    Object.assign(run, { coordinated: true, messageId: d.messageId, interactionId: d.interactionId,
                        parent: d.parentAgentTaskId, firstTurn: d.turnId });
                    if (turn?.id === d.turnId && turn.interactionId === d.interactionId) {
                        turn.run = run;
                        run.firstTurn = undefined;
                    }
                    note("project-results");
                }
                return;
            }
        }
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
                turn.run = run;
                turn.completion = undefined;
                if (run) run.firstTurn = undefined;
            }
            return;
        }
        if (event.type === "assistant.turn_start") {
            if ((run?.firstTurn !== undefined && run.firstTurn !== d.turnId) ||
                (run?.coordinated && run.interactionId !== d.interactionId)) {
                note("skip-turn");
                run = undefined;
            }
            if (run) run.firstTurn = undefined;
            turn = d.turnId
                ? { id: d.turnId, eventId: event.id, time, interactionId: d.interactionId, run, calls: new Map() } : undefined;
            return;
        }
        if (!turn || time < turn.time || (d.turnId !== undefined && d.turnId !== turn.id)) {
            if (run && event.type === "assistant.message") note("skip-turn");
            return;
        }
        if (event.type === "assistant.turn_end") {
            if (run && run === turn.run && (run.coordinated ? turn.answered : !turn.continues)) run = undefined;
            turn = undefined;
            return;
        }
        if (event.ephemeral || d.fusion) return;
        // Optional identifiers narrow a live root turn, never override a mismatch.
        const active = run && run === turn.run;
        const direct = active && !run.coordinated;
        if (event.type === "assistant.message" && d.messageId &&
            [undefined, "final", "final_answer", "commentary", "response"].includes(d.phase)) {
            if (direct && (run.parentedProject || d.originatingMessageId !== undefined) &&
                d.originatingMessageId !== run.messageId) return note("skip-origin");
            if (d.toolRequests !== undefined && !Array.isArray(d.toolRequests)) return;
            const coordinated = active && run.coordinated && d.turnId === turn.id &&
                d.interactionId === run.interactionId && d.originatingMessageId === run.messageId;
            if (direct && d.toolRequests?.length) turn.continues = true;
            for (const tool of d.toolRequests ?? []) {
                if (!tool?.toolCallId || !native(tool) || turn.calls.has(tool.toolCallId)) continue;
                if (tool.name !== "publish_chat_update" && !(direct && tool.name === "task_complete")) continue;
                const source = active ? run : sessionId === project && sourceFor(turn.eventId, turn.time, true);
                if (source) turn.calls.set(tool.toolCallId, { name: tool.name, source, time });
            }
            if (direct && (!d.toolRequests?.length || d.phase === "commentary")) send(run, plain(d.content), time);
            if (coordinated && d.phase === "final_answer" && !d.toolRequests?.length && !d.serverTools?.items?.length) {
                turn.answered = true;
                send(run, plain(d.content), time);
            }
        } else if (event.type === "tool.execution_start") {
            const call = turn.calls.get(d.toolCallId);
            if (!call || call.started || time < call.time || call.name !== d.toolName || !native(d)) {
                turn.calls.delete(d.toolCallId);
                return;
            }
            call.started = time;
            if (call.name === "publish_chat_update") call.text = plain(d.arguments?.message);
            else if (direct && call.source === run) turn.completion = d.toolCallId;
        } else if (event.type === "tool.execution_complete") {
            const call = turn.calls.get(d.toolCallId);
            turn.calls.delete(d.toolCallId);
            if (call?.started && time >= call.started && d.success === true && !d.error && !d.isUserRequested && native(d)) {
                if (call.name === "publish_chat_update") send(call.source, call.text, time);
            } else if (turn.completion === d.toolCallId) turn.completion = undefined;
        } else if (event.type === "session.task_complete" && direct && turn.completion && d.success === true) {
            turn.completion = undefined;
            send(run, plain(d.summary), time);
        }
    };
}

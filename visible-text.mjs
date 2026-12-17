const mask = "[redacted]";
const internal = /<\/?(?:analysis|think|reasoning|assistant_reasoning|tool_call|tool_result|system_notification|system_reminder|cross_session_message|app_user_message_source_json|forwarded_user_message(?:_source)?_json|coordinator_instructions_json)\b|^\s*(?:user|assistant|developer|system|reasoning|tool)\s*:/im;
const privateKey = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?-----END \1-----/gi;
const keyFragment = /-----\s*(?:BEGIN|END)\b[^\n-]*PRIVATE KEY|<RSAKeyValue\b/i;
const url = /\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s<>"'`]+/gi;
const sensitiveUrl = /:\/\/[^/?#\s]*@|[?&#;](?:amp;)?(?:sig(?:nature)?|(?:x-amz-|x-goog-)signature|(?:access_|refresh_|id_|auth_)?token|api[_-]?key|key|code|auth|password|secret|client_secret|jwt|samlresponse|sharedaccesssignature)=|\/(?:hooks\.slack\.com\/services|webhookb2|incomingwebhook)\/|\.environment\.api\.powerplatform\.com(?::443)?\/powerautomate\/automations\/direct\//i;
const token = /\b(?:(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-|sk-(?:proj-)?|AIza|AKIA|ASIA|npm_|pypi-|ya29\.)[a-z0-9_./+=-]{8,}|eyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+|bearer[ \t]+(?!tokens?\b|auth(?:entication)?\b)[a-z0-9_./+=~-]+|basic[ \t]+[a-z0-9+/]{16,}={0,2})/gi;
const labels = [
    "password|passphrase|passwd|pwd|credentials?|bearer|auth(?:orization)?|jwt|pat|otp|session[ _-]?id",
    "(?:(?:client|consumer|signing|app)[ _-]?)?secret(?:[ _-]?(?:key|value))?",
    "(?:(?:access|personal[ _-]?access|refresh|session|id|auth|api|github|private)[ _-]?)?token",
    "(?:api|account|access|secret[ _-]?access|private|shared[ _-]?access|subscription|signing)[ _-]?key",
    "[a-z0-9]{1,64}(?:password|passphrase|token|secret|apikey|privatekey)|key(?=[\"'`* \\t]*[:=])",
    "access[ _-]?key[ _-]?id|(?:set-)?cookie|connection[ _-]?string|signature|sig|sharedaccesssignature",
    "(?:verification|recovery)[ _-]?code|webhook[ _-]?url",
].join("|");
const field = new RegExp("(?<![a-z0-9])(?:" + labels + ")(?:[\"'`*]*[ \\t]*(?::=|[:=])|[ \\t]+(?:(?:is|was)[ \\t]+|(?=[`\"'])))", "i");
const option = new RegExp("(?:--(?:" + labels + ")|sshpass[ \\t]+-p|curl[ \\t]+-u)[ \\t]+", "i");
const ambiguous = new RegExp("(?:<(?:" + labels + ")\\b|\\b(?:" + labels + ")\\s*(?:</\\w+>|>|(?:is|was)\\s*$))", "i");

// Inspect encoded separators and compatibility characters without changing visible text.
function probe(text) {
    let result = text.normalize("NFKC");
    for (let i = 0; i < 3 && result.includes("%"); i++) {
        result = result.replace(/%([0-7][0-9a-f])/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    }
    return result;
}

function unsafeRemainder(text) {
    const decoded = probe(text);
    return field.test(decoded) || option.test(decoded) || sensitiveUrl.test(decoded) ||
        decoded.replace(token, mask) !== decoded;
}

function redactLine(line) {
    const safeLinks = line.replace(url, link => sensitiveUrl.test(probe(link)) ? mask : link);
    const match = option.exec(safeLinks) ?? field.exec(safeLinks);
    if (match) {
        // An unquoted value may contain spaces, so mask through the end of its line.
        const end = match.index + match[0].length;
        const value = safeLinks.slice(end).trim();
        if (!value || (/^[|>{\[]/.test(value) && !value.startsWith(mask)) || /\\$/.test(value) ||
            (/^["'`]/.test(value) && !value.slice(1).includes(value[0]))) return null;
        const before = safeLinks.slice(0, match.index).replace(token, mask);
        if (unsafeRemainder(before)) return null;
        if (/\bis\s+$/i.test(match[0]) && /^(?:required|optional|missing|expired|invalid|redacted|not set)[.!]?$/i.test(value)) {
            return before + safeLinks.slice(match.index);
        }
        return before + match[0].trimEnd() + " " + mask;
    }
    const clean = safeLinks.replace(token, mask);
    if (unsafeRemainder(clean) || ambiguous.test(clean) || /(?:--(?:password|token|secret|api-key)|\bbearer)\s*$/i.test(clean)) return null;
    return clean;
}

export function visibleText(value) {
    if (typeof value !== "string" || value.length > 70000 || !value.isWellFormed()) return "";
    const text = value.replace(/\r\n?/g, "\n").replace(privateKey, mask);
    const canonical = probe(text);
    if (internal.test(canonical) || keyFragment.test(canonical) ||
        /[\p{Cc}\p{Cf}]/u.test(text.replace(/[\n\t]/g, ""))) return "";
    const lines = text.split("\n").map(redactLine);
    if (lines.includes(null)) return "";
    return lines.join("\n").trimEnd();
}

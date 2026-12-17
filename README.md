# GitHub Copilot app to Teams

A personal Windows extension that forwards **new, eligible Copilot replies** to one Microsoft Teams channel through Power Automate. It is off by default. An ordinary message looks like `example-owner/Hello_World: Build complete.` The extension adds the label; the flow does not.

This is one-way. It does not read Teams, accept commands, poll transcripts, or backfill missed messages. It needs a running local Copilot session with personal extensions allowed, a compatible `@microsoft/copilot-sdk` supplied by the host, Windows PowerShell 5.1, and permission to create and use the flow. No npm install is needed.

**Review the audience first.** The owner-wide repository option includes private repositories. Even short replies and repository names can disclose confidential information. Filtering is heuristic, not a data-loss prevention guarantee. Check your organization's policy, Teams membership, Power Automate run history access and retention before opting in. Do not use this if your data may not be sent to the selected channel.

## 1. Create the Power Automate flow

1. Open [Power Automate](https://make.powerautomate.com/) and choose **Teams and SharePoint Workflows** or another environment you are permitted to use. Note its environment ID from the environment selector or details page. Use the environment ID, not the flow or tenant ID.
2. Choose **Create → Instant cloud flow**, give it a name, and select the Microsoft Teams trigger **When a Teams webhook request is received**. This helper supports **Anyone** with a signed callback only. Use it only if permitted. If policy requires a signed-in caller or disallows this trigger, stop; this helper does not implement OAuth.
3. Under the trigger's **Settings → Trigger conditions**, add the expression below, including `@`. It checks the message envelope and first Adaptive Card TextBlock, requiring nonblank text of at most 3,500 characters. It is a shape check, not authentication.

```text
@and(equals(triggerBody()?['type'],'message'),equals(triggerBody()?['attachments']?[0]?['contentType'],'application/vnd.microsoft.card.adaptive'),equals(triggerBody()?['attachments']?[0]?['content']?['body']?[0]?['type'],'TextBlock'),not(empty(trim(string(triggerBody()?['attachments']?[0]?['content']?['body']?[0]?['text'])))),lessOrEquals(length(string(triggerBody()?['attachments']?[0]?['content']?['body']?[0]?['text'])),3500))
```

4. Add Microsoft Teams **Post message in a chat or channel**. Set **Post as → Flow bot** and **Post in → Channel**. Select the intended team and channel. In **Message → Insert expression** (fx), paste only this expression, without a leading `@`. It escapes HTML and converts line breaks. Do not prepend a label, insert the entire trigger body, or select a card-posting action.

```text
replace(replace(replace(replace(string(triggerBody()?['attachments']?[0]?['content']?['body']?[0]?['text']),'&','&amp;'),'<','&lt;'),'>','&gt;'),decodeUriComponent('%0A'),'<br>')
```

5. Save the flow, check the Teams connection and make sure the flow is on. Reopen the trigger to find its generated HTTP POST URL. **Treat the entire signed URL as a secret.** Anyone with it could post through this flow. Never put it in the repository, configuration JSON, a shell command, chat, screenshots or logs. Copy it only when ready for the hidden prompt below. The designer's manual **Test** waits for an incoming request; it does not send one.

## 2. Configure local scope and install

From a reviewed copy of this repository, run these commands in your own Windows PowerShell window. The settings and protected callback stay in `%LOCALAPPDATA%\GhcAppToTeams`, separate from the source and installation. The commands intentionally refuse to replace existing settings or an installation.

```powershell
$state = Join-Path $env:LOCALAPPDATA 'GhcAppToTeams'
$config = Join-Path $state 'config.json'
if (Test-Path -LiteralPath $config) { throw 'Review the existing configuration instead of overwriting it.' }
New-Item -ItemType Directory -Path $state -Force | Out-Null
Copy-Item -LiteralPath .\config.example.json -Destination $config
notepad.exe $config
```

Edit and save as UTF-8. Replace the empty `environmentId` with the environment GUID (including `Default-` if present). Set `owner` to one exact GitHub login or organization, not a URL or wildcard. Choose at least one scope:

- **Repositories:** set `repositories` to `true` to allow all local `github.com` repositories under that owner. The session workspace and live Git context must agree on the repository and root. The repo name keeps its case. Leave `project` as `null` for repositories only.
- **One non-repository Project:** set `project` to the object below. Use the persistent Project's own local session UUID and absolute working directory, **not** a child session, display name or repository directory. Confirm them using the app's session details and local working directory. Use a normal drive path, escaping backslashes in JSON. `name` is the repository-style label for this Project under `owner`; it does not grant repository access. Leave `repositories` false for Project only.

```json
{
  "sessionId": "11111111-1111-1111-1111-111111111111",
  "directory": "X:\\example\\project",
  "name": "demo"
}
```

The example is synthetic. Replace **all** three values. Team and channel are set in the flow, never in the JSON. Install just the four runtime files in the personal extensions directory (adjust the base directory if your host uses a custom Copilot config location):

```powershell
$extension = Join-Path $HOME '.copilot\extensions\ghc-app-to-teams'
if (Test-Path -LiteralPath $extension) { throw 'Review the existing installation first.' }
New-Item -ItemType Directory -Path $extension | Out-Null
Copy-Item -LiteralPath .\extension.mjs, .\visible-text.mjs, .\policy.mjs, .\alerts.ps1 -Destination $extension
$helper = Join-Path $extension 'alerts.ps1'
& $helper Status
```

Do not install a second copy under another name. Respect the app's extension approval, filesystem and network policies. Do not bypass execution policy if the helper is blocked.

## 3. Test once, then opt in

In the same PowerShell window:

```powershell
& $helper Setup
```

Paste the signed URL **only at the hidden prompt**. The helper validates the configured Power Platform environment, HTTPS, direct workflow invocation path (including the optional `cu/<number>/` route), trigger scope and signature format. It pins the original callback with current-user Windows DPAPI. It does not follow redirects or verify the signature cryptographically; Power Automate authenticates the request. DPAPI protects stored data, not access by other processes running as you.

Type `TEST` to authorize **one attempt**. Alternatively, `& $helper Configure` saves without sending and `& $helper Test` submits that one test directly. The expected channel message is `Test alert from Power Automate.` It intentionally has no repo label. A successful HTTP response only means acceptance, not that the channel post succeeded. Verify the message in the intended channel before enabling.

```powershell
& $helper Enable   # type ENABLE only after verifying the channel
& $helper Status
```

Reload personal extensions in each already-open eligible session, or restart the app. Confirm `ghc-app-to-teams` is running. Only new eligible turns after activation and loading are observed. To stop future forwarding:

```powershell
& $helper Disable
```

Disable does not recall an in-flight request or delete protected settings. To change scopes, disable first, edit the local JSON, review it, enable again and reload. Activation is tied to the exact config file bytes. Do not change the environment of an existing pinned callback. To retire or replace a callback, disable forwarding and revoke the old callback in Power Automate first. Only after resolving any uncertain attempt, remove the dedicated local state files and repeat setup for the new callback.

## Troubleshooting and limits

- **Rejected before TEST:** `& $helper Diagnose` prompts privately and returns only fixed route labels, segment classes and flags. It does not store input, read the clipboard or make a request. Share only that diagnostic line, never the callback. A malformed, unsigned, legacy or unsupported endpoint is rejected rather than redirected.
- **Attempted but no message:** check `& $helper Status`, the flow's run history, trigger condition and Teams action. An interrupted or rejected test consumes its attempt. Do not retry an uncertain request. Do not share run inputs or outputs.
- **Missing replies:** check the extension is running, local config is valid, the scope matches, and the session was reloaded. Remote sessions, ambiguous metadata, subagents, notifications, user prompts, tool results, attachments and hidden reasoning are excluded. Direct Project turns with a telemetry parent require a host-added app marker, idle submission and matching reply origin IDs. SDK event differences can cause messages to be skipped.
- **Unattended Project replies:** the configured Project can forward a confirmed top-level `publish_chat_update` or a tool-free `final_answer` following a verified child handoff or coordinator results wakeup. The final must match the active turn, interaction and original initiating message. A matching completion notification can continue that interaction but cannot start one. Only the visible reply text is forwarded, not the handoff or notification. Equivalent updates and finals within the same run are deduplicated.
- **Visible text:** blockquotes, code, links, punctuation, long identifiers and discussion of sensitive topics can reach the channel as plain text. The flow escapes HTML; it does not render Markdown. Review the channel audience before enabling or updating, especially if replies contain private code or links.
- **Credential filtering:** before splitting, the extension replaces recognized signed links, authorization material, common tokens, password assignments and private key blocks with `[redacted]`. It may mask the rest of a line when the end of a value is uncertain, or skip the reply for ambiguous multiline credentials or internal markers. It can miss unlabeled or unfamiliar secrets and can redact harmless examples. Never rely on it to make private information safe to share.
- **Delivery:** inputs above 70,000 UTF-16 units are skipped. Other long messages split into TextBlocks of at most 3,500 units including the `<owner>/<repo>: ` prefix. Deduplication is in memory per run. There is no durable queue, retry or delivery guarantee. Session shutdown, timeouts and permission denials can drop alerts.

## Change history

- **Coordinated Project finals:** Fixed missing answers after child work completes, including multi-turn replies interrupted by completion notifications. An explicit publication is no longer required for these verified finals. If you already have `visible-text.mjs`, replace `policy.mjs` and reload extensions.
- **Visible reply filtering:** Replaced blanket formatting and keyword exclusions with credential redaction before chunking. To upgrade from either earlier version, review the expanded content scope, copy `visible-text.mjs` first and then replace `policy.mjs` in your existing installation. Reload extensions. The flow and stored settings need no changes.
- **Direct Project reply fix:** A host-added notification in transformed input no longer suppresses an otherwise verified direct reply. The extension requires one app marker with a UUID and revision for these parented turns. Typed markers, actual notification events and forwarded prompts still do not qualify. Fixed diagnostic codes distinguish skipped replies from helper failures without logging content or IDs. `delivery-helper-ok` indicates helper success, not Teams receipt.
- **Initial release:** Included support for parented Project input and multi-turn correlation, confirmed unattended Project publications, per-chunk repository labels and signed Power Automate callbacks with or without a numeric CU route.

## Offline tests

Use Node.js 22 or newer and Windows PowerShell 5.1. PowerShell 7 on Windows is also supported. Run from the repository root; no config, installation, SDK download, Teams credentials or network requests are needed. The JS tests use synthetic metadata and a mock sink; the PowerShell tests load selected helper functions, use temporary synthetic DPAPI state and substitute a fake sender.

```powershell
node --test .\tests\prefix.test.mjs .\tests\project-replies.test.mjs
powershell.exe -NoProfile -NonInteractive -File .\tests\route.tests.ps1
pwsh.exe -NoProfile -NonInteractive -File .\tests\route.tests.ps1  # optional
```

[CmdletBinding()]
param(
    [ValidateSet('Setup','Configure','Test','Enable','Disable','Status','Deliver','Diagnose')]
    [string]$Action = 'Status'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$script:failure = 'Action failed or blocked. Check Status. Do not retry an attempted test.'

function Read-Settings([string]$Root) {
    $previous = $script:failure
    $script:failure = 'Configuration: review the local config file, environment and selected scopes. No request sent.'
    $bytes = [IO.File]::ReadAllBytes((Join-Path $Root 'config.json'))
    $cfg = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString($bytes).TrimStart([char]0xfeff))
    $guid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
    if ($cfg.owner -isnot [string] -or $cfg.owner -notmatch '^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\z' -or
        $cfg.environmentId -isnot [string] -or $cfg.environmentId -notmatch "^(?:Default-)?$guid\z" -or
        $cfg.repositories -isnot [bool] -or (-not $cfg.repositories -and $null -eq $cfg.project)) { throw 'Settings' }
    $p = $cfg.project
    if ($null -ne $p -and ($p.sessionId -isnot [string] -or $p.sessionId -notmatch "^$guid\z" -or
        $p.directory -isnot [string] -or $p.directory -notmatch '^[a-z]:[\\/]' -or
        $p.name -isnot [string] -or $p.name -notmatch '^(?!\.{1,2}$)[a-z0-9_.-]{1,100}\z')) { throw 'Project' }
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $digest = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
    } finally { $sha.Dispose() }
    $script:failure = $previous
    return @{ environment = $cfg.environmentId.Replace('-', ''); digest = $digest }
}

function Show-RouteShape {
    $secret = Read-Host 'Paste the callback for local diagnosis only (hidden; nothing saved or sent)' -AsSecureString
    try {
        $value = [Net.NetworkCredential]::new('', $secret).Password.Trim()
        if ($value.Length -gt 4096 -or $value -notmatch '^https://[^/?#\s]+/([^?#\s]*)(?:\?([^#\s]*))?\z') {
            return 'diagnosis=unrecognized'
        }
        $path = $Matches[1]
        $query = [string]$Matches[2]
        $encoded = $path -match '%(?:25)*(?:2f|5c)'
        $single = -not $encoded -and $path -notmatch '^/|//|\\'
        $parts = [Uri]::UnescapeDataString($path).Split('/')
        if ($parts.Count -gt 32) { return 'diagnosis=unrecognized' }
        $keywords = @('powerautomate','automations','direct','cu','workflows','triggers','paths','invoke',
            'manual','teams','webhooks','environments','providers','microsoft.processsimple',
            'flows','api','logic','runtime','run','requests','shared','operations','callback')
        # Select only literal labels from this list, never even a matching input string.
        $labels = foreach ($part in $parts) {
            $index = [Array]::IndexOf($keywords, $part.ToLowerInvariant())
            if ($index -ge 0) { $keywords[$index] }
            elseif ($part.Length -eq 0) { 'empty' }
            elseif ($part -match '^(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\z') { 'guid' }
            else { 'opaque' }
        }
        $keys = @('api-version','sp','sv','sig','tenantid','environmentname')
        $present = @{}
        $scopes = @()
        foreach ($field in $query.Split('&')) {
            $pair = $field.Split('=', 2)
            if ($pair.Count -ne 2 -or $keys -notcontains $pair[0]) { continue }
            $present[$pair[0]] = $true
            if ($pair[0] -eq 'sp') { $scopes += [Uri]::UnescapeDataString($pair[1]) }
        }
        $flags = foreach ($key in $keys) { $key + '=' + $present.ContainsKey($key) }
        $scopeShape = $scopes.Count -eq 1 -and $scopes[0] -cmatch '^/triggers/[^/]+/run\z'
        $i = [Array]::IndexOf(@($labels), 'triggers')
        $scopeMatch = $scopeShape -and $i -ge 0 -and $i + 1 -lt $parts.Count -and
            [string]::Equals($scopes[0], '/triggers/' + $parts[$i+1] + '/run', [StringComparison]::Ordinal)
        return "path=$($labels -join '/') single=$single encoded=$encoded $($flags -join ' ') scopeShape=$scopeShape scopeMatch=$scopeMatch"
    } finally { $secret.Dispose() }
}

function Assert-Callback([string]$Value, [string]$EnvironmentId) {
    # Diagnostics are fixed strings only. Never print parsed values or exceptions.
    $previous = $script:failure
    $script:failure = 'Input: use the trigger copy button and paste the full value on one line without quotes.'
    if (-not $Value -or $Value.Length -gt 4096 -or $Value -match '[^\x21-\x7e]|["''<>#\\]') { throw 'Input' }
    $script:failure = 'Transport: use the secure trigger from Power Automate, not a designer or sharing link.'
    if ($Value -notmatch '^https://([a-z0-9.-]+)(?::443)?(/[^?]*)(?:\?([^?]*))?\z') { throw 'Transport' }
    $domain = $Matches[1]
    $route = $Matches[2]
    $query = $Matches[3]
    $script:failure = 'Environment: copy the trigger from the selected Power Automate environment. Other environments and legacy endpoints are blocked.'
    if ($domain -notmatch '^((?:default)?[a-f0-9]{1,32}(?:\.[a-f0-9]{1,4})?)\.environment\.api\.powerplatform\.com\z' -or
        $Matches[1].Replace('.', '') -ne $EnvironmentId) { throw 'Environment' }
    $script:failure = 'Route shape: copy the direct invocation address from the saved Teams trigger, not the designer or a sharing link.'
    if ($route -notmatch '^/powerautomate/automations/direct/(?:cu/[0-9]{1,10}/)?workflows/([^/]*)/triggers/([^/]*)(.*)\z') { throw 'Route shape' }
    $workflow = [Uri]::UnescapeDataString($Matches[1])
    $trigger = [Uri]::UnescapeDataString($Matches[2])
    $suffix = $Matches[3]
    # Decode each identifier once. No separators, dot segments or secondary escapes.
    $script:failure = 'Route identifier: the workflow or trigger identifier is missing or unsupported. Recopy the unedited trigger address.'
    if ($workflow -notmatch '^(?=.*[a-z0-9])[a-z0-9_.~-]{1,256}\z' -or
        $trigger -notmatch '^(?=.*[\p{L}\p{Nd}])[\p{L}\p{M}\p{Nd}_.~() -]{1,256}\z' -or
        $trigger.Trim() -cne $trigger) { throw 'Route identifier' }
    $script:failure = 'Route suffix: use the complete generated invocation address without extra path segments.'
    if ($suffix -notmatch '^/paths/invoke/?\z') { throw 'Route suffix' }
    $script:failure = 'Signing: a complete signed trigger is required. An unsigned or sign-in-only trigger is not supported.'
    if (-not $query -or $query -notmatch '^[a-z0-9%_.~()=&+/-]+\z' -or $query -match '%(?![a-f0-9]{2})') { throw 'Signing' }
    $fields = @{}
    foreach ($part in $query.Split('&')) {
        $pair = $part.Split('=', 2)
        if ($pair.Count -ne 2 -or $fields.ContainsKey($pair[0])) { throw 'Signing' }
        $fields[$pair[0]] = [Uri]::UnescapeDataString($pair[1])
    }
    if ($fields['sig'] -notmatch '^[a-z0-9_+/-]{32,128}={0,2}\z') { throw 'Signing' }
    $script:failure = 'Signing options: unsupported trigger permissions or format. Recopy the original trigger without editing it.'
    if ($fields.Count -ne 4 -or $fields['api-version'] -notin @('1','2016-06-01','2016-10-01') -or
        -not [string]::Equals($fields['sp'], "/triggers/$trigger/run", [StringComparison]::Ordinal) -or
        $fields['sv'] -cne '1.0') { throw 'Signing options' }
    $script:failure = $previous
}

function New-Card([string]$Text) {
    if ([string]::IsNullOrWhiteSpace($Text) -or $Text.Length -gt 3500) { throw 'Invalid text' }
    $payload = @{
        type = 'message'
        attachments = @(@{
            contentType = 'application/vnd.microsoft.card.adaptive'
            contentUrl = $null
            content = @{
                type = 'AdaptiveCard'
                version = '1.2'
                body = @(@{ type = 'TextBlock'; text = $Text })
            }
        })
    }
    return ConvertTo-Json -InputObject $payload -Depth 8 -Compress
}

function Send-Card([string]$Path, [string]$Text, [string]$EnvironmentId) {
    $body = New-Card $Text
    $secret = ConvertTo-SecureString -String ([IO.File]::ReadAllText($Path))
    try {
        $callback = [Net.NetworkCredential]::new('', $secret).Password.Trim()
        Assert-Callback $callback $EnvironmentId
        Add-Type -AssemblyName System.Net.Http
        $handler = [Net.Http.HttpClientHandler]::new()
        $handler.AllowAutoRedirect = $false
        $handler.UseCookies = $false
        $handler.UseDefaultCredentials = $false
        $client = [Net.Http.HttpClient]::new($handler)
        $client.Timeout = [TimeSpan]::FromSeconds(12)
        $content = [Net.Http.StringContent]::new($body, [Text.Encoding]::UTF8, 'application/json')
        try {
            $response = $client.PostAsync($callback, $content).GetAwaiter().GetResult()
            try {
                if (-not $response.IsSuccessStatusCode) { throw 'Callback rejected' }
            } finally { $response.Dispose() }
        } finally {
            $content.Dispose()
            $client.Dispose()
        }
    } finally { $secret.Dispose() }
}

function Invoke-Alerts([string]$Root, [string]$Action) {
    $configured = Join-Path $Root 'configured.dpapi'
    $attempted = Join-Path $Root 'attempted.dpapi'
    $accepted = Join-Path $Root 'accepted.dpapi'
    $marker = Join-Path $Root 'enabled'
    if ($Action -eq 'Setup') {
        if (-not [IO.File]::Exists($configured)) { Invoke-Alerts $Root 'Configure' }
        $confirm = Read-Host 'Type TEST to send one test to the configured Teams flow, leaving forwarding off'
        if ($confirm -ceq 'TEST') { Invoke-Alerts $Root 'Test' }
        else { 'No test sent; forwarding off.' }
        return
    }
    if ($Action -eq 'Status') {
        if ([IO.File]::Exists($marker) -and [IO.File]::Exists($accepted)) {
            $settings = Read-Settings $Root
            if ([IO.File]::ReadAllText($marker) -cmatch ('^[0-9]{13}:' + $settings.digest + '\z')) { 'Enabled' }
            else { 'Configuration changed; forwarding off. Disable, review settings and enable again.' }
        }
        elseif ([IO.File]::Exists($accepted)) { 'Test accepted; forwarding off' }
        elseif ([IO.File]::Exists($attempted)) { 'Test attempted; no retry; forwarding off' }
        elseif ([IO.File]::Exists($configured)) { 'Configured; test not sent; forwarding off' }
        else { 'Not configured; forwarding off' }
        return
    }
    if ($Action -eq 'Disable') {
        if ([IO.File]::Exists($marker)) { [IO.File]::Delete($marker) }
        'Forwarding off'
        return
    }
    $settings = Read-Settings $Root
    if ($Action -eq 'Configure') {
        $script:failure = 'Storage: check write access to your Windows local application data. No test requested.'
        [void][IO.Directory]::CreateDirectory($Root)
        if ([IO.File]::Exists($attempted) -or [IO.File]::Exists($accepted)) {
            $script:failure = 'Test already attempted. Check Status and the Teams channel. Do not retry.'
            throw 'Already tested'
        }
        $script:failure = 'Private input failed. Use an interactive Windows PowerShell window and paste only at the hidden prompt.'
        $inputSecret = Read-Host 'Paste the signed URL from your verified Teams flow trigger only (hidden)' -AsSecureString
        try {
            Assert-Callback ([Net.NetworkCredential]::new('', $inputSecret).Password.Trim()) $settings.environment
            $script:failure = 'Protection: Windows could not protect the input. Use your own signed-in Windows account. No test requested.'
            $protected = ConvertFrom-SecureString -SecureString $inputSecret
            $script:failure = 'Storage: could not save the protected setting. Check Status and local write access. No test requested.'
            $stream = [IO.File]::Open($configured, 'CreateNew', 'Write', 'None')
            try {
                $bytes = [Text.Encoding]::ASCII.GetBytes($protected)
                $stream.Write($bytes, 0, $bytes.Length)
            } finally { $stream.Dispose() }
        } finally { $inputSecret.Dispose() }
        $script:failure = 'Setup stopped. Check Status. Do not retry an attempted test.'
        'Saved for this Windows user. No test sent; forwarding off.'
        return
    }
    if ($Action -eq 'Test') {
        if ([IO.File]::Exists($accepted) -or [IO.File]::Exists($attempted)) { throw 'Already tested' }
        # Claim before sending. An interrupted request is never retried, even across processes.
        [IO.File]::Move($configured, $attempted)
        Send-Card $attempted 'Test alert from Power Automate.' $settings.environment
        [IO.File]::Move($attempted, $accepted)
        'Test accepted by Power Automate. Check Teams before enabling; forwarding off.'
        return
    }
    if (-not [IO.File]::Exists($accepted)) { throw 'Test not accepted' }
    if ($Action -eq 'Enable') {
        $answer = Read-Host 'After verifying the test channel and reviewing the selected scopes (including private repositories), type ENABLE'
        if ($answer -cne 'ENABLE') { throw 'Not confirmed' }
        $epoch = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        [IO.File]::WriteAllText($marker, ([string]$epoch + ':' + $settings.digest), [Text.Encoding]::ASCII)
        'Forwarding enabled for new eligible turns.'
        return
    }
    if ($Action -eq 'Deliver' -and [IO.File]::Exists($marker)) {
        [Console]::InputEncoding = [Text.UTF8Encoding]::new($false, $true)
        $item = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
        $expected = [string]$item.epoch + ':' + $settings.digest
        if ($item.text -isnot [string] -or $expected -cne [IO.File]::ReadAllText($marker)) { throw 'Inactive' }
        Send-Card $accepted $item.text $settings.environment
    }
}

try {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Windows required' }
    if ($Action -eq 'Diagnose') {
        $script:failure = 'diagnosis=unavailable'
        Show-RouteShape
        return
    }
    Invoke-Alerts (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'GhcAppToTeams') $Action
} catch {
    [Console]::Error.WriteLine('GHC Teams alerts: ' + $script:failure)
    exit 1
}

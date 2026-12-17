Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Load only the functions under test, never the HTTP transport or live entrypoint.
$file = Join-Path $PSScriptRoot '..\alerts.ps1'
$ast = [Management.Automation.Language.Parser]::ParseFile($file, [ref]$null, [ref]$null)
foreach ($item in $ast.EndBlock.Statements) {
    if ($item -is [Management.Automation.Language.FunctionDefinitionAst] -and
        $item.Name -in @('Assert-Callback','Invoke-Alerts','Read-Settings','Show-RouteShape','New-Card')) {
        . ([scriptblock]::Create($item.Extent.Text))
    }
}
$root = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
$script:failure = 'Test'
$environment = '0' * 32
$sample = 'https://' + ('0' * 30) + '.00.environment.api.powerplatform.com:443/powerautomate/automations/direct/cu/0123/workflows/' +
    ('0' * 32) + '/triggers/manual/paths/invoke?api-version=1&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=' + ('Z' * 43)
$script:sent = 0
$script:answer = 'TEST'
function Read-Host([string]$Prompt, [switch]$AsSecureString) {
    if ($AsSecureString) { return ConvertTo-SecureString $sample -AsPlainText -Force }
    return $script:answer
}
function Send-Card([string]$Path, [string]$Text, [string]$EnvironmentId) {
    if ($Path -cne (Join-Path $root 'attempted.dpapi')) { throw 'Unexpected storage location' }
    $protected = ConvertTo-SecureString ([IO.File]::ReadAllText($Path))
    try {
        $value = [Net.NetworkCredential]::new('', $protected).Password
        Assert-Callback $value $EnvironmentId
        if ($value -cne $sample -or $Text -cne 'Test alert from Power Automate.') { throw 'Unexpected test payload' }
        $script:sent++
    } finally { $protected.Dispose() }
}
try {
    $diagnostic = Show-RouteShape
    if ($diagnostic -cne 'path=powerautomate/automations/direct/cu/opaque/workflows/guid/triggers/manual/paths/invoke single=True encoded=False api-version=True sp=True sv=True sig=True tenantid=False environmentname=False scopeShape=True scopeMatch=True') {
        throw 'Unexpected diagnostic output'
    }
    [void][IO.Directory]::CreateDirectory($root)
    $cfg = Join-Path $root 'config.json'
    [IO.File]::WriteAllText($cfg, '{"owner":"example-owner","environmentId":"00000000-0000-0000-0000-000000000000","repositories":true,"project":null}')
    Invoke-Alerts $root Setup | Out-Null
    if ($script:sent -ne 1 -or (Invoke-Alerts $root Status) -cne 'Test accepted; forwarding off') { throw 'Setup failed' }
    $blocked = $false
    try { Invoke-Alerts $root Test } catch { $blocked = $true }
    if (-not $blocked -or $script:sent -ne 1) { throw 'Second test not blocked' }
    $script:answer = 'ENABLE'
    Invoke-Alerts $root Enable | Out-Null
    if ((Invoke-Alerts $root Status) -cne 'Enabled') { throw 'Enable failed' }
    [IO.File]::AppendAllText($cfg, ' ')
    if ((Invoke-Alerts $root Status) -ceq 'Enabled') { throw 'Changed scope still active' }
    Invoke-Alerts $root Disable | Out-Null
    $text = 'example-owner/demo: Ready.'
    $card = ConvertFrom-Json (New-Card $text)
    if ($card.attachments[0].content.body[0].text -cne $text) { throw 'TextBlock mismatch' }
    Assert-Callback ($sample.Replace('/cu/0123/', '/')) $environment
    $invalid = foreach ($route in @('cu/', 'cu/12345678901', 'cu/abc', 'cu/%2F', 'cu/..', 'cu/3/4', 'other/0123')) {
        $sample.Replace('cu/0123', $route)
    }
    $invalid += @($sample.Replace('https:', 'http:'), $sample.Replace('.00.', '.11.'),
        $sample.Replace('/invoke', '/other'), $sample.Replace('manual%', 'other%'), $sample.Split('?')[0])
    foreach ($url in $invalid) {
        try { Assert-Callback $url $environment } catch { continue }
        throw 'Unsafe route accepted'
    }
    "PowerShell $($PSVersionTable.PSVersion): isolated CU Setup, unchanged callback, original route and rejection cases passed."
} finally {
    if ([IO.Directory]::Exists($root)) {
        foreach ($name in @('config.json','enabled','configured.dpapi','attempted.dpapi','accepted.dpapi')) {
            [IO.File]::Delete((Join-Path $root $name))
        }
        [IO.Directory]::Delete($root)
    }
}

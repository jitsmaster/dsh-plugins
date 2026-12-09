# Sends one RingCentral direct message to the person with the given email. Called by the PR chase tab with the env file path and the recipient; the message arrives on stdin as {"text": "..."}.
# The env file holds RC_CLIENT_ID, RC_CLIENT_SECRET, RC_SERVER, RC_JWT. Secrets are never printed: every failure is one fixed line and exit 1. On success it prints {"ok":true}.
param([Parameter(Mandatory = $true)][string]$EnvFile, [Parameter(Mandatory = $true)][string]$To)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Fail([string]$Message) { [Console]::Error.WriteLine('pr-chase dm: ' + $Message); exit 1 }
function StatusOf($err) { try { return [int]$err.Exception.Response.StatusCode } catch { return 0 } }

# The recipient is only ever used as this validated value (the first character must be alphanumeric, so it can never look like an option; \z, not $, so a trailing newline is refused).
if ($To -notmatch '^[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@[A-Za-z0-9.-]{1,120}\.[A-Za-z]{2,24}\z') { Fail 'bad recipient' }

# Stdin as raw bytes decoded as UTF-8, so the console code page cannot garble the text.
$stdin = [Console]::OpenStandardInput()
$buffer = New-Object System.IO.MemoryStream
$stdin.CopyTo($buffer)
try { $text = [string](([System.Text.Encoding]::UTF8.GetString($buffer.ToArray()) | ConvertFrom-Json).text) } catch { Fail 'the message on stdin is not valid JSON' }
if ([string]::IsNullOrWhiteSpace($text)) { Fail 'the message is empty' }

$cfg = @{}
try {
	foreach ($line in Get-Content -LiteralPath $EnvFile -Encoding UTF8) {
		if ($line -match '^\s*(RC_[A-Z_]+)\s*=\s*(.*?)\s*$') { $cfg[$Matches[1]] = $Matches[2].Trim('"', "'") }
	}
} catch { Fail 'the env file cannot be read' }
foreach ($key in 'RC_CLIENT_ID', 'RC_CLIENT_SECRET', 'RC_SERVER', 'RC_JWT') {
	if (-not $cfg[$key]) { Fail ('the env file has no ' + $key) }
}
# Secrets (client secret, JWT) go in the token request: refuse a plain-http or malformed server before anything is sent.
if ($cfg['RC_SERVER'] -notmatch '^https://') { Fail 'RC_SERVER must be an https:// URL' }
$server = $cfg['RC_SERVER'].TrimEnd('/')

# JWT-bearer token exchange, client credentials as Basic auth.
$basic = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($cfg['RC_CLIENT_ID'] + ':' + $cfg['RC_CLIENT_SECRET']))
try {
	$auth = Invoke-RestMethod -Method Post -Uri ($server + '/restapi/oauth/token') -TimeoutSec 15 -Headers @{ Authorization = 'Basic ' + $basic } `
		-ContentType 'application/x-www-form-urlencoded' -Body @{ grant_type = 'urn:ietf:params:oauth:grant-type:jwt-bearer'; assertion = $cfg['RC_JWT'] }
} catch { Fail ('the sign-in request failed (HTTP ' + (StatusOf $_) + ')') }
if (-not $auth.access_token) { Fail 'the sign-in answer had no access token' }
$headers = @{ Authorization = 'Bearer ' + $auth.access_token }

# Find or create the direct conversation with the recipient (the call returns the existing one when there is one).
$convBody = [System.Text.Encoding]::UTF8.GetBytes((@{ members = @(@{ email = $To }) } | ConvertTo-Json -Compress -Depth 4))
try {
	$conv = Invoke-RestMethod -Method Post -Uri ($server + '/team-messaging/v1/conversations') -TimeoutSec 15 -Headers $headers `
		-ContentType 'application/json; charset=utf-8' -Body $convBody
} catch { Fail ('the conversation request failed (HTTP ' + (StatusOf $_) + ')') }
if (-not $conv.id) { Fail 'the conversation answer had no id' }

# The post body is sent as UTF-8 bytes so accents and dashes survive.
$body = [System.Text.Encoding]::UTF8.GetBytes((@{ text = $text } | ConvertTo-Json -Compress))
try {
	Invoke-RestMethod -Method Post -Uri ($server + '/team-messaging/v1/chats/' + [Uri]::EscapeDataString([string]$conv.id) + '/posts') -TimeoutSec 15 `
		-Headers $headers -ContentType 'application/json; charset=utf-8' -Body $body | Out-Null
} catch { Fail ('the post request failed (HTTP ' + (StatusOf $_) + ')') }
[Console]::Out.WriteLine('{"ok":true}')
exit 0

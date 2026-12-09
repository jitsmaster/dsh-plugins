# Completes (merges) ONE PR through a normal completion. Run ONLY after the user confirmed this exact PR id.
# Never edits branch policies; there is no policy-bypass option, a blocked PR just stays active.
# Pinned to the commit the user saw: -Commit is the PR's lastMergeSourceCommit at scan time. When the live PR has a
# different source commit (the branch moved) nothing is patched and the answer is error='source-moved'.
# Prints ONE JSON object { id, status, mergeCommit, mergeStatus, error } (plus detail when a call was rejected).
# error is null, 'source-moved', 'patch-rejected' (the lookup or the PATCH failed: nothing was completed) or
# 'poll-failed' (the PATCH went through but the final status could not be read: check the PR).
# Exits 0 whenever JSON was produced; the plugin judges `status`.
# Usage: pwsh -NoProfile -File complete.ps1 -PrId 6914 -Commit <40 hex characters>
param([Parameter(Mandatory)][int]$PrId, [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$Commit)
$ErrorActionPreference = 'Stop'
$org = 'https://ingeniuxdev.visualstudio.com/DefaultCollection'
$project = 'Ingeniux'
$pat = [string]$env:AZURE_DEVOPS_EXT_PAT
$h = @{ Authorization = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes(":$pat")) }

function New-Answer([string]$Status, [string]$MergeCommit, [string]$MergeStatus, $Error, $Err) {
    $o = [ordered]@{ id = $PrId; status = $Status; mergeCommit = $MergeCommit; mergeStatus = $MergeStatus; error = $Error }
    if ($Err) {
        $detail = [string]$Err.ErrorDetails.Message
        if ($pat) { $detail = $detail.Replace($pat, '***') }
        if ($detail.Length -gt 200) { $detail = $detail.Substring(0, 200) }
        $o.detail = $detail
    }
    [pscustomobject]$o
}

# $Commit is a lowercase 40-hex value (ValidatePattern is case-insensitive and lets a trailing newline through, so check again).
if ($Commit -cnotmatch '^[0-9a-f]{40}\z') { New-Answer 'active' '' '' 'bad-commit' $null | ConvertTo-Json -Compress; exit 0 }

$out = $null
$sent = $false
$url = $null
try {
    # Look the PR up at project level, then PATCH through its repository-scoped URL with a UTF-8 byte
    # body and an explicit charset. The project-level PATCH returned 401 on this org (seen 2026-12-04).
    $pr = Invoke-RestMethod -Headers $h -TimeoutSec 20 -Uri "$org/$project/_apis/git/pullrequests/$($PrId)?api-version=7.1"
    if (([string]$pr.lastMergeSourceCommit.commitId) -cne $Commit) {
        $out = New-Answer 'active' '' ([string]$pr.mergeStatus) 'source-moved' $null
    }
    else {
        $url = "$org/$project/_apis/git/repositories/$($pr.repository.id)/pullrequests/$($PrId)?api-version=7.1"
        $opts = @{ deleteSourceBranch = $true; transitionWorkItems = $true; mergeStrategy = 'rebase' }
        if ($pr.completionOptions.mergeStrategy) { $opts.mergeStrategy = $pr.completionOptions.mergeStrategy }
        if ($null -ne $pr.completionOptions.deleteSourceBranch) { $opts.deleteSourceBranch = $pr.completionOptions.deleteSourceBranch }
        $body = @{ status = 'completed'; lastMergeSourceCommit = @{ commitId = $Commit }; completionOptions = $opts } | ConvertTo-Json -Depth 5
        try {
            Invoke-WebRequest -Method Patch -Headers $h -TimeoutSec 20 -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -Uri $url -UseBasicParsing | Out-Null
            $sent = $true
        }
        catch { $out = New-Answer 'active' '' '' 'patch-rejected' $_ }
    }
}
catch { $out = New-Answer 'active' '' '' 'patch-rejected' $_ }

if ($sent) {
    try {
        # the merge finishes asynchronously, so poll for the final status
        $status = ''
        $chk = $null
        for ($i = 0; $i -lt 8; $i++) {
            Start-Sleep -Seconds 4
            $chk = Invoke-RestMethod -Headers $h -TimeoutSec 20 -Uri $url
            $status = $chk.status
            if ($status -ne 'active') { break }
        }
        $out = New-Answer ([string]$status) ([string]$chk.lastMergeCommit.commitId) ([string]$chk.mergeStatus) $null $null
    }
    catch { $out = New-Answer 'active' '' '' 'poll-failed' $_ }
}
$out | ConvertTo-Json -Compress

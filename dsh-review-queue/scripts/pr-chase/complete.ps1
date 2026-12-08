# Completes (merges) ONE PR through a normal completion. Run ONLY after the user confirmed this exact PR id.
# Never edits branch policies; there is no policy-bypass option, a blocked PR just stays active.
# Prints ONE JSON object { id, status, mergeCommit, mergeStatus, error } (plus detail when the PATCH was rejected).
# Exits 0 whenever JSON was produced; the plugin judges `status`.
# Usage: pwsh -NoProfile -File complete.ps1 -PrId 6914
param([Parameter(Mandatory)][int]$PrId)
$ErrorActionPreference = 'Stop'
$org = 'https://ingeniuxdev.visualstudio.com/DefaultCollection'
$project = 'Ingeniux'
$pat = [string]$env:AZURE_DEVOPS_EXT_PAT
$h = @{ Authorization = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes(":$pat")) }

try {
    # Look the PR up at project level, then PATCH through its repository-scoped URL with a UTF-8 byte
    # body and an explicit charset. The project-level PATCH returned 401 on this org (seen 2026-12-04).
    $pr = Invoke-RestMethod -Headers $h -Uri "$org/$project/_apis/git/pullrequests/$($PrId)?api-version=7.1"
    $url = "$org/$project/_apis/git/repositories/$($pr.repository.id)/pullrequests/$($PrId)?api-version=7.1"
    $opts = @{ deleteSourceBranch = $true; transitionWorkItems = $true; mergeStrategy = 'rebase' }
    if ($pr.completionOptions.mergeStrategy) { $opts.mergeStrategy = $pr.completionOptions.mergeStrategy }
    if ($null -ne $pr.completionOptions.deleteSourceBranch) { $opts.deleteSourceBranch = $pr.completionOptions.deleteSourceBranch }
    $body = @{ status = 'completed'; lastMergeSourceCommit = @{ commitId = $pr.lastMergeSourceCommit.commitId }; completionOptions = $opts } | ConvertTo-Json -Depth 5
    Invoke-WebRequest -Method Patch -Headers $h -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -Uri $url -UseBasicParsing | Out-Null
    # the merge finishes asynchronously, so poll for the final status
    $status = ''
    $chk = $null
    for ($i = 0; $i -lt 8; $i++) {
        Start-Sleep -Seconds 4
        $chk = Invoke-RestMethod -Headers $h -Uri $url
        $status = $chk.status
        if ($status -ne 'active') { break }
    }
    $out = [pscustomobject]@{ id = $PrId; status = $status; mergeCommit = [string]$chk.lastMergeCommit.commitId; mergeStatus = [string]$chk.mergeStatus; error = $null }
}
catch {
    $detail = [string]$_.ErrorDetails.Message
    if ($pat) { $detail = $detail.Replace($pat, '***') }
    if ($detail.Length -gt 200) { $detail = $detail.Substring(0, 200) }
    $out = [pscustomobject]@{ id = $PrId; status = 'active'; mergeCommit = ''; mergeStatus = ''; error = 'patch-rejected'; detail = $detail }
}
$out | ConvertTo-Json -Compress

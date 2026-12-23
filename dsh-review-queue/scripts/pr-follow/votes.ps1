# Read-only vote lookup for the PRs that have a "Review PR <id>" session (Ingeniux project).
# -Ids is a comma separated list of PR ids (integers only, at most 30). One list call reads the active PRs the user reviews (the votes of the asked ids are taken from it); only an asked id missing there (a completed or abandoned PR) costs its own GET.
# Prints ONE JSON array [{ id, myVote }]: myVote is the signed-in user's vote (null when the user is no reviewer). A PR that cannot be read is left out. After a 60 second wall-clock budget no further GET is started (and none is retried): the rows read so far are printed, so a slow run still answers before the caller's own time limit.
# Any failure writes one fixed line to stderr and exits 1, so no exception text (which could carry a URL) is printed.
# Usage: pwsh -NoProfile -File votes.ps1 -Ids 12,34
# Auth: Basic auth with $env:AZURE_DEVOPS_EXT_PAT (az login is not needed).
param([string]$Ids)
$ErrorActionPreference = 'Stop'
try {
    # The ids are checked before anything is built from them: digits only, 1 to 30 of them.
    $list = @($Ids -split ',')
    if ($list.Count -lt 1 -or $list.Count -gt 30) { throw 'bad ids' }
    foreach ($i in $list) { if ($i -notmatch '^\d+$' -or $i.Length -gt 9) { throw 'bad ids' } }

    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $org = 'https://ingeniuxdev.visualstudio.com/DefaultCollection'
    $project = 'Ingeniux'
    if (-not $env:AZURE_DEVOPS_EXT_PAT) { throw 'AZURE_DEVOPS_EXT_PAT is not set' }
    $h = @{ Authorization = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes(":$($env:AZURE_DEVOPS_EXT_PAT)")) }
    # Time budget: once it is used up no GET is started and none is retried, so the rows read so far are printed before the caller's time limit kills the run.
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    # Transient failures (timeouts, 429, 5xx, dropped connections) are retried up to 3 times (within the budget); a 4xx other than 429 is a real error and is not.
    function Get-Ado([string]$Url) {
        for ($try = 1; ; $try++) {
            try { return Invoke-RestMethod -Headers $h -TimeoutSec 20 -MaximumRedirection 0 -Uri $Url }
            catch {
                $code = 0
                try { $code = [int]$_.Exception.Response.StatusCode } catch { }
                $transient = ($code -eq 0) -or ($code -eq 429) -or ($code -ge 500)
                if ($try -ge 3 -or -not $transient -or [DateTime]::UtcNow -ge $deadline) { throw }
                Start-Sleep -Seconds (2 * $try)
            }
        }
    }
    # The signed-in user's vote on a PR (null when the user is no reviewer).
    function Get-MyVote($pr) {
        $mine = @($pr.reviewers | Where-Object { -not $_.isContainer -and $_.id -eq $me.id }) | Select-Object -First 1
        if ($mine) { return [int]$mine.vote }
        return $null
    }

    $me = (Get-Ado "$org/_apis/connectionData?api-version=7.1-preview").authenticatedUser

    # One list call: the active PRs the user reviews, with their reviewers. A failed call only means every id needs its own GET below.
    $votes = @{}
    try {
        $reviewer = [Uri]::EscapeDataString([string]$me.id)
        $active = Get-Ado "$org/$project/_apis/git/pullrequests?searchCriteria.status=active&searchCriteria.reviewerId=$reviewer&`$top=100&api-version=7.1"
        foreach ($pr in @($active.value)) { $votes[[int]$pr.pullRequestId] = Get-MyVote $pr }
    } catch { $votes = @{} }

    $rows = @()
    foreach ($n in $list) {
        $id = [int]$n
        if ($votes.ContainsKey($id)) { $rows += [pscustomobject]@{ id = $id; myVote = $votes[$id] }; continue }
        # Not in the active list (a completed or abandoned PR): read it on its own.
        if ([DateTime]::UtcNow -ge $deadline) { break }
        try { $pr = Get-Ado "$org/$project/_apis/git/pullrequests/$($id)?api-version=7.1" } catch { continue }
        $rows += [pscustomobject]@{ id = $id; myVote = Get-MyVote $pr }
    }

    ConvertTo-Json -InputObject @($rows) -Depth 3 -Compress
}
catch {
    # Only the exception type and HTTP status are printed (never the message, which can carry a URL).
    $code = 0
    try { $code = [int]$_.Exception.Response.StatusCode } catch { }
    [Console]::Error.WriteLine('pr-follow votes: failed (' + $_.Exception.GetType().Name + ', http ' + $code + ')')
    exit 1
}

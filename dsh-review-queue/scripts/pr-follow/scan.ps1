# Read-only scan of the active Azure DevOps PRs (Ingeniux project) that the signed-in user is asked to review and has not approved.
# A row is kept when the PR is active, not a draft, written by someone else, the user is a reviewer (required or optional, not through a group) and the user's vote is 0 (no vote) or -5 (waiting for the author).
# Prints ONE JSON array of rows to stdout; the plugin (pr-follow-run.js) validates and sorts them.
# Any failure writes one fixed line to stderr and exits 1, so no exception text (which could carry a URL) is printed.
# The scan is one list call of the 100 newest active PRs that list the user as a reviewer (Azure DevOps lists newest first); older ones are not seen.
# Usage: pwsh -NoProfile -File scan.ps1
# Auth: Basic auth with $env:AZURE_DEVOPS_EXT_PAT (az login is not needed).
$ErrorActionPreference = 'Stop'
try {
    # UTF-8 without BOM, so non-ASCII PR titles survive the pipe to Node
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    $org = 'https://ingeniuxdev.visualstudio.com/DefaultCollection'
    $project = 'Ingeniux'
    if (-not $env:AZURE_DEVOPS_EXT_PAT) { throw 'AZURE_DEVOPS_EXT_PAT is not set' }
    $h = @{ Authorization = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes(":$($env:AZURE_DEVOPS_EXT_PAT)")) }
    # Transient failures (timeouts, 429, 5xx, dropped connections) are retried up to 3 times; a 4xx other than 429 is a real error and is not.
    function Get-Ado([string]$Url) {
        for ($try = 1; ; $try++) {
            try { return Invoke-RestMethod -Headers $h -TimeoutSec 20 -MaximumRedirection 0 -Uri $Url }
            catch {
                $code = 0
                try { $code = [int]$_.Exception.Response.StatusCode } catch { }
                $transient = ($code -eq 0) -or ($code -eq 429) -or ($code -ge 500)
                if ($try -ge 3 -or -not $transient) { throw }
                Start-Sleep -Seconds (2 * $try)
            }
        }
    }

    $me = (Get-Ado "$org/_apis/connectionData?api-version=7.1-preview").authenticatedUser
    # The id comes from the server's answer: it is URL-encoded before it goes into the query string.
    $prs = (Get-Ado "$org/$project/_apis/git/pullrequests?searchCriteria.status=active&searchCriteria.reviewerId=$([uri]::EscapeDataString([string]$me.id))&`$top=100&api-version=7.1").value
    $rows = @()

    foreach ($p in $prs) {
        if ($p.isDraft) { continue }
        if ($p.createdBy.id -eq $me.id) { continue }
        # Only the user's own reviewer entry counts: a group entry is a container and has another id.
        $people = @($p.reviewers | Where-Object { -not $_.isContainer })
        $mine = $people | Where-Object { $_.id -eq $me.id } | Select-Object -First 1
        if (-not $mine) { continue }
        $vote = [int]$mine.vote
        if ($vote -notin 0, -5) { continue }

        $rows += [pscustomobject]@{
            id = [int]$p.pullRequestId; repo = [string]$p.repository.name; title = [string]$p.title
            author = [pscustomobject]@{ name = [string]$p.createdBy.displayName }
            created = ([datetime]$p.creationDate).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
            required = [bool]$mine.isRequired; myVote = $vote
        }
    }

    ConvertTo-Json -InputObject @($rows) -Depth 4 -Compress
}
catch {
    # Only the exception type and HTTP status are printed (never the message, which can carry a URL).
    $code = 0
    try { $code = [int]$_.Exception.Response.StatusCode } catch { }
    [Console]::Error.WriteLine('pr-follow scan: failed (' + $_.Exception.GetType().Name + ', http ' + $code + ')')
    exit 1
}

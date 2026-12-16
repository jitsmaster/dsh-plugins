# Read-only scan of the signed-in user's active Azure DevOps PRs (Ingeniux project).
# Prints ONE JSON array of rows to stdout; the plugin (pr-chase.js) classifies them.
# Any failure writes one fixed line to stderr and exits 1, so no exception text (which could carry a URL) is printed.
# The scan lists up to 100 active PRs. Each row carries sourceCommit (the PR's lastMergeSourceCommit), which Merge is pinned to.
# Usage: pwsh -NoProfile -File scan.ps1 [-StuckMinutes 60]
# Auth: Basic auth with $env:AZURE_DEVOPS_EXT_PAT (az login is not needed).
param([int]$StuckMinutes = 60)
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
            try { return Invoke-RestMethod -Headers $h -TimeoutSec 20 -Uri $Url }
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
    $projId = (Get-Ado "$org/_apis/projects/$($project)?api-version=7.1").id
    $prs = (Get-Ado "$org/$project/_apis/git/pullrequests?searchCriteria.status=active&searchCriteria.creatorId=$($me.id)&`$top=100&api-version=7.1").value
    $now = [datetime]::UtcNow
    $rows = @()

    foreach ($p in $prs) {
        $n = $p.pullRequestId
        $repoId = $p.repository.id
        $pr = Get-Ado "$org/$project/_apis/git/pullrequests/$($n)?api-version=7.1"
        $humans = @($pr.reviewers | Where-Object { -not $_.isContainer -and $_.displayName -notmatch 'Build Service' })

        $builds = @((Get-Ado "$org/$project/_apis/build/builds?repositoryId=$repoId&repositoryType=TfsGit&branchName=refs/pull/$n/merge&queryOrder=queueTimeDescending&`$top=30&api-version=7.1").value |
            Where-Object { $_.definition.name -like '*AI PR Review*' })
        $ciRounds = @($builds | Where-Object { $_.status -eq 'completed' -and $_.result -in 'succeeded', 'partiallySucceeded', 'failed' }).Count
        $newest = $builds | Select-Object -First 1

        $evals = @((Get-Ado "$org/$project/_apis/policy/evaluations?artifactId=vstfs:///CodeReview/CodeReviewId/$projId/$n&api-version=7.1-preview.1").value)
        $buildEval = $evals | Where-Object { $_.configuration.type.displayName -eq 'Build' } | Select-Object -First 1
        $blockingFailing = @($evals | Where-Object { $_.configuration.isBlocking -and $_.status -ne 'approved' } |
            ForEach-Object { $_.configuration.type.displayName })

        $threads = (Get-Ado "$org/$project/_apis/git/repositories/$repoId/pullrequests/$n/threads?api-version=7.1").value
        $active = @($threads | Where-Object { -not $_.isDeleted -and $_.status -in 'active', 'pending' -and $_.comments.Count -gt 0 -and $_.comments[0].commentType -ne 'system' }).Count

        # stuck = newest CI build never started/still running past the threshold, or the policy still says
        # queued/running although the newest build already finished that long ago
        $stuck = $null
        if ($buildEval -and $buildEval.status -in 'queued', 'running') {
            if ($newest -and $newest.status -in 'notStarted', 'inProgress') {
                $age = ($now - ([datetime]$newest.queueTime).ToUniversalTime()).TotalMinutes
                if ($age -ge $StuckMinutes) { $stuck = "build #$($newest.id) $($newest.status) for $([int]$age) min" }
            }
            elseif ($newest -and $newest.status -eq 'completed' -and $newest.finishTime) {
                $age = ($now - ([datetime]$newest.finishTime).ToUniversalTime()).TotalMinutes
                if ($age -ge $StuckMinutes) { $stuck = "policy still $($buildEval.status) $([int]$age) min after build #$($newest.id) $($newest.result)" }
            }
        }

        if (-not $stuck -and $buildEval -and $buildEval.status -eq 'rejected' -and $newest -and $newest.status -eq 'completed' -and $newest.result -in 'canceled', 'failed') {
            $stuck = "policy rejected after build #$($newest.id) $($newest.result)"
        }

        $rows += [pscustomobject]@{
            id = $n; repo = $pr.repository.name; repoId = $repoId; title = [string]$pr.title; sourceBranch = ([string]$pr.sourceRefName) -replace '^refs/heads/', ''; sourceCommit = if ($pr.lastMergeSourceCommit.commitId) { [string]$pr.lastMergeSourceCommit.commitId } else { $null }
            mergeStatus = $pr.mergeStatus; autoComplete = [bool]$pr.autoCompleteSetBy; isDraft = [bool]$pr.isDraft
            reviewers = @($humans | ForEach-Object { [pscustomobject]@{ name = $_.displayName; email = $_.uniqueName; vote = [int]$_.vote; required = [bool]$_.isRequired } })
            ciRounds = $ciRounds
            newestBuild = if ($newest) { [pscustomobject]@{ status = $newest.status; result = $newest.result; ageMin = [int](($now - ([datetime]$newest.queueTime).ToUniversalTime()).TotalMinutes) } } else { $null }
            buildPolicy = if ($buildEval) { [pscustomobject]@{ status = $buildEval.status; blocking = [bool]$buildEval.configuration.isBlocking } } else { $null }
            blockingFailing = @($blockingFailing); activeThreads = $active; stuck = $stuck
        }
    }

    ConvertTo-Json -InputObject @($rows) -Depth 6 -Compress
}
catch {
    # Only the exception type and HTTP status are printed (never the message, which can carry a URL).
    $code = 0
    try { $code = [int]$_.Exception.Response.StatusCode } catch { }
    [Console]::Error.WriteLine('pr-chase scan: failed (' + $_.Exception.GetType().Name + ', http ' + $code + ')')
    exit 1
}

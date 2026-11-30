[CmdletBinding()]
param(
    [switch]$RefreshAll,
    # Skip downloading root orchestration binlogs for repository timelines.
    [switch]$SkipRepoTimelines,
    # Attempt repository timelines for every retained build that lacks them, not just recent builds.
    [switch]$BackfillRepoTimelines
)

$ErrorActionPreference = 'Stop'

$dataPath = Join-Path $PSScriptRoot 'data.js'
$apiRoot = 'https://dev.azure.com/dnceng-public/public/_apis'
$definitionId = 278
$branch = 'refs/heads/main'
# Jobs absent from this many consecutive fully succeeded builds are pruned with their history.
$retiredJobWindow = 7

function Get-Median([double[]]$Values) {
    if ($Values.Count -eq 0) {
        return 0
    }

    $sorted = @($Values | Sort-Object)
    $middle = [int][Math]::Floor($sorted.Count / 2)
    if ($sorted.Count % 2 -eq 1) {
        return [double]$sorted[$middle]
    }

    return ([double]$sorted[$middle - 1] + [double]$sorted[$middle]) / 2
}

function Get-DurationMinutes($Record) {
    if (-not $Record.startTime -or -not $Record.finishTime) {
        return $null
    }

    return [Math]::Round(
        (([DateTimeOffset]$Record.finishTime) - ([DateTimeOffset]$Record.startTime)).TotalMinutes,
        3)
}

function ConvertTo-IsoTime($Value) {
    if ($null -eq $Value -or [string]::IsNullOrWhiteSpace([string]$Value)) {
        return $null
    }

    return ([DateTimeOffset]$Value).ToUniversalTime().ToString('o')
}

function Read-ExistingData {
    if (-not (Test-Path $dataPath)) {
        return @{
            builds = @()
            signals = @()
            investigations = @()
        }
    }

    $content = Get-Content -Raw $dataPath
    $match = [regex]::Match(
        $content,
        '^\s*globalThis\.vmrBuildTimeData\s*=\s*(?<json>\{.*\})\s*;\s*$',
        [Text.RegularExpressions.RegexOptions]::Singleline)
    if (-not $match.Success) {
        throw "Unable to parse $dataPath. Expected a globalThis.vmrBuildTimeData JSON assignment."
    }

    $data = $match.Groups['json'].Value | ConvertFrom-Json -AsHashtable -DateKind String
    if (-not $data.ContainsKey('builds')) {
        $data.builds = @()
    }
    if (-not $data.ContainsKey('signals')) {
        $data.signals = @()
    }
    if (-not $data.ContainsKey('investigations')) {
        $data.investigations = @()
    }

    foreach ($build in @($data.builds)) {
        $build.queueTime = ConvertTo-IsoTime $build.queueTime
        $build.startTime = ConvertTo-IsoTime $build.startTime
        $build.finishTime = ConvertTo-IsoTime $build.finishTime
        foreach ($job in @($build.jobs)) {
            $job.startTime = ConvertTo-IsoTime $job.startTime
            $job.finishTime = ConvertTo-IsoTime $job.finishTime
            foreach ($task in @($job.tasks)) {
                $task.startTime = ConvertTo-IsoTime $task.startTime
                $task.finishTime = ConvertTo-IsoTime $task.finishTime
            }
        }
    }

    return $data
}

function Get-JobAncestorId($Record, [hashtable]$RecordsById) {
    $current = $Record
    while ($current -and $current.parentId) {
        $parent = $RecordsById[[string]$current.parentId]
        if (-not $parent) {
            return $null
        }
        if ($parent.type -eq 'Job') {
            return [string]$parent.id
        }
        $current = $parent
    }

    return $null
}

function Get-BuildRecord($Build) {
    $timelineUrl = "$apiRoot/build/builds/$($Build.id)/timeline?api-version=7.1"
    $timeline = Invoke-RestMethod -Uri $timelineUrl
    $recordsById = @{}
    foreach ($record in $timeline.records) {
        $recordsById[[string]$record.id] = $record
    }

    $jobRecords = @($timeline.records | Where-Object {
        $_.type -eq 'Job' -and $_.startTime -and $_.finishTime
    })
    $passedJobs = @($jobRecords | Where-Object {
        $_.result -in @('succeeded', 'succeededWithIssues')
    }).Count
    $passRate = if ($jobRecords.Count -eq 0) { 0 } else { $passedJobs / $jobRecords.Count }
    $eligible = $Build.result -eq 'succeeded' -or (
        $Build.result -eq 'failed' -and $passRate -ge 0.95)
    if (-not $eligible) {
        Write-Host "Skipping build $($Build.id): result=$($Build.result), job pass rate=$([Math]::Round($passRate * 100, 1))%"
        return $null
    }

    $tasksByJob = @{}
    foreach ($task in @($timeline.records | Where-Object {
        $_.type -eq 'Task' -and $_.startTime -and $_.finishTime
    })) {
        $jobId = Get-JobAncestorId $task $recordsById
        if (-not $jobId) {
            continue
        }
        if (-not $tasksByJob.ContainsKey($jobId)) {
            $tasksByJob[$jobId] = [Collections.Generic.List[object]]::new()
        }

        $tasksByJob[$jobId].Add([ordered]@{
            name = [string]$task.name
            result = [string]$task.result
            startTime = ([DateTimeOffset]$task.startTime).ToUniversalTime().ToString('o')
            finishTime = ([DateTimeOffset]$task.finishTime).ToUniversalTime().ToString('o')
            durationMinutes = Get-DurationMinutes $task
        })
    }

    $jobs = foreach ($job in $jobRecords) {
        $jobId = [string]$job.id
        $tasks = if ($tasksByJob.ContainsKey($jobId)) {
            @($tasksByJob[$jobId] | Sort-Object { $_.startTime }, { $_.name })
        } else {
            @()
        }
        $buildTasks = @($tasks | Where-Object { $_.name -eq 'Build' })
        $buildMinutes = if ($buildTasks.Count -eq 0) {
            $null
        } else {
            [Math]::Round(
                ($buildTasks | ForEach-Object { [double]$_.durationMinutes } | Measure-Object -Sum).Sum,
                3)
        }

        [ordered]@{
            jobName = [string]$job.name
            agentName = if ($job.workerName) { [string]$job.workerName } else { $null }
            result = [string]$job.result
            startTime = ([DateTimeOffset]$job.startTime).ToUniversalTime().ToString('o')
            finishTime = ([DateTimeOffset]$job.finishTime).ToUniversalTime().ToString('o')
            durationMinutes = Get-DurationMinutes $job
            buildMinutes = $buildMinutes
            tasks = $tasks
        }
    }

    return [ordered]@{
        buildId = [int]$Build.id
        buildNumber = [string]$Build.buildNumber
        result = [string]$Build.result
        sourceVersion = [string]$Build.sourceVersion
        queueTime = ([DateTimeOffset]$Build.queueTime).ToUniversalTime().ToString('o')
        startTime = ([DateTimeOffset]$Build.startTime).ToUniversalTime().ToString('o')
        finishTime = ([DateTimeOffset]$Build.finishTime).ToUniversalTime().ToString('o')
        passedJobs = $passedJobs
        totalJobs = $jobRecords.Count
        jobPassRate = [Math]::Round($passRate, 4)
        jobs = @($jobs | Sort-Object { $_.jobName })
    }
}

function Test-PassingJob($Job) {
    return $Job.result -in @('succeeded', 'succeededWithIssues')
}

function Get-SignalPersistence([object[]]$FollowUps, [double]$BaselineMedian, [double]$Threshold) {
    # A spike that the next run does not repeat is transient. A step change shows up either as the
    # next run also exceeding the threshold or as the median of the next three runs exceeding it.
    if ($FollowUps.Count -eq 0) {
        return 'pending'
    }

    $impacts = [double[]]@($FollowUps | ForEach-Object { [double]$_.durationMinutes - $BaselineMedian })
    if ($impacts[0] -gt $Threshold -or (Get-Median $impacts) -gt $Threshold) {
        return 'sustained'
    }

    return 'transient'
}

function Get-RepoComparison($Job, [object[]]$BaselineJobs, $BuildImpact) {
    $timeline = $Job.repoTimeline
    if ($null -eq $timeline) {
        return [ordered]@{ pattern = 'no-timeline' }
    }

    $baselineTimelines = @($BaselineJobs | Where-Object { $null -ne $_.repoTimeline } | ForEach-Object { $_.repoTimeline })
    if ($baselineTimelines.Count -lt 3) {
        return [ordered]@{ pattern = 'insufficient-baseline'; baselineTimelineCount = $baselineTimelines.Count }
    }

    $baselineDurations = @{}
    foreach ($baselineTimeline in $baselineTimelines) {
        foreach ($repo in @($baselineTimeline.repos)) {
            if (-not $baselineDurations.ContainsKey($repo.repository)) {
                $baselineDurations[$repo.repository] = [Collections.Generic.List[double]]::new()
            }
            $baselineDurations[$repo.repository].Add([double]$repo.durationMinutes)
        }
    }
    $baselineMedians = @{}
    foreach ($repository in $baselineDurations.Keys) {
        $baselineMedians[$repository] = Get-Median ([double[]]$baselineDurations[$repository].ToArray())
    }

    $selectedDurations = @{}
    foreach ($repo in @($timeline.repos)) {
        $selectedDurations[$repo.repository] = [double]$repo.durationMinutes
    }

    $criticalPath = @(foreach ($repository in @($timeline.criticalPath)) {
        $selected = $selectedDurations[$repository]
        $baselineMinutes = $baselineMedians[$repository]
        [ordered]@{
            repository = [string]$repository
            selectedMinutes = [Math]::Round($selected, 3)
            baselineMinutes = if ($null -eq $baselineMinutes) { $null } else { [Math]::Round($baselineMinutes, 3) }
            impactMinutes = if ($null -eq $baselineMinutes) { $null } else { [Math]::Round($selected - $baselineMinutes, 3) }
        }
    })
    $comparable = @($criticalPath | Where-Object { $null -ne $_.impactMinutes })
    $pathImpact = [Math]::Round((@($comparable | ForEach-Object { [double]$_.impactMinutes }) | Measure-Object -Sum).Sum, 3)
    $dominant = $comparable | Sort-Object { [double]$_.impactMinutes } -Descending | Select-Object -First 1

    $result = [ordered]@{
        pattern = $null
        baselineTimelineCount = $baselineTimelines.Count
        criticalPath = $criticalPath
        criticalPathImpactMinutes = $pathImpact
        dominantRepository = if ($dominant) { $dominant.repository } else { $null }
        dominantRatio = $null
        otherRepoCount = 0
        otherMedianRatio = $null
    }

    if ($null -eq $dominant -or ($null -ne $BuildImpact -and $BuildImpact -gt 0 -and $pathImpact -lt 0.5 * $BuildImpact)) {
        $result.pattern = 'outside-repo-builds'
        return $result
    }

    $dominantBaseline = [double]$baselineMedians[$dominant.repository]
    $dominantRatio = if ($dominantBaseline -gt 0) { [double]$dominant.selectedMinutes / $dominantBaseline } else { $null }
    $otherRatios = [double[]]@(foreach ($repository in $selectedDurations.Keys) {
        if ($repository -eq $dominant.repository -or -not $baselineMedians.ContainsKey($repository)) {
            continue
        }
        # Very short repositories are dominated by fixed overhead and are too noisy to compare.
        if ($baselineMedians[$repository] -lt 0.5) {
            continue
        }
        $selectedDurations[$repository] / $baselineMedians[$repository]
    })

    $result.dominantRatio = if ($null -eq $dominantRatio) { $null } else { [Math]::Round($dominantRatio, 3) }
    $result.otherRepoCount = $otherRatios.Count
    if ($otherRatios.Count -lt 2 -or $null -eq $dominantRatio) {
        $result.pattern = 'insufficient-parallel-evidence'
        return $result
    }

    $otherMedianRatio = Get-Median $otherRatios
    $result.otherMedianRatio = [Math]::Round($otherMedianRatio, 3)
    $result.pattern = if ($otherMedianRatio -ge 1.2 -and ($otherMedianRatio - 1) -ge 0.5 * ($dominantRatio - 1)) {
        # Unrelated repositories slowed by a comparable factor: points at the agent, not one repo.
        'uniform'
    } elseif ($otherMedianRatio -le 1.1) {
        'localized'
    } else {
        'mixed'
    }

    return $result
}

function Get-AnalysisRecommendation([double]$Impact, $BuildImpact, [string]$Persistence, [string]$Pattern) {
    if ($null -eq $BuildImpact -or $BuildImpact -lt 0.5 * $Impact) {
        return 'pipeline-tasks'
    }
    if ($Persistence -eq 'pending') {
        return 'await-next-run'
    }
    if ($Persistence -eq 'transient') {
        return 'transient-skip'
    }
    if ($Pattern -eq 'uniform') {
        return 'machine-wide'
    }
    if ($Pattern -in @('localized', 'mixed', 'insufficient-parallel-evidence')) {
        # Without a clean uniform slowdown, only the dominant repository's inner binlog can show
        # whether its intrinsic work changed.
        return 'inner-binlog'
    }

    return 'root-binlog-review'
}

function Get-VarianceSignals($Builds) {
    $runsByJob = @{}
    foreach ($build in @($Builds | Sort-Object { $_.finishTime })) {
        foreach ($job in @($build.jobs)) {
            if (-not (Test-PassingJob $job)) {
                continue
            }

            $jobName = [string]$job.jobName
            if (-not $runsByJob.ContainsKey($jobName)) {
                $runsByJob[$jobName] = [Collections.Generic.List[object]]::new()
            }
            $runsByJob[$jobName].Add([pscustomobject]@{ build = $build; job = $job })
        }
    }

    $signals = [Collections.Generic.List[object]]::new()
    foreach ($jobName in $runsByJob.Keys) {
        $runs = $runsByJob[$jobName]
        for ($index = 12; $index -lt $runs.Count; $index++) {
            $build = $runs[$index].build
            $job = $runs[$index].job
            $baseline = @($runs.GetRange([Math]::Max(0, $index - 28), [Math]::Min(28, $index)) | ForEach-Object { $_.job })
            $durations = [double[]]@($baseline | ForEach-Object { [double]$_.durationMinutes })
            $median = Get-Median $durations
            $absoluteDeviations = [double[]]@($durations | ForEach-Object { [Math]::Abs($_ - $median) })
            $robustSigma = 1.4826 * (Get-Median $absoluteDeviations)
            $isIosSimulator = $jobName -match 'iOSSimulator'
            $absoluteFloor = if ($isIosSimulator) { 12.0 } else { 5.0 }
            $relativeFloor = $median * $(if ($isIosSimulator) { 0.20 } else { 0.10 })
            $sigmaMultiplier = if ($isIosSimulator) { 3.5 } else { 3.0 }
            $threshold = [Math]::Max(
                $absoluteFloor,
                [Math]::Max($relativeFloor, $sigmaMultiplier * $robustSigma))
            $impact = [double]$job.durationMinutes - $median
            if ($impact -le $threshold) {
                continue
            }

            $baselineBuildDurations = [double[]]@(
                $baseline |
                    Where-Object { $null -ne $_.buildMinutes } |
                    ForEach-Object { [double]$_.buildMinutes })
            $baselineBuildMedian = if ($baselineBuildDurations.Count -eq 0) {
                $null
            } else {
                Get-Median $baselineBuildDurations
            }
            $buildImpact = if ($null -eq $job.buildMinutes -or $null -eq $baselineBuildMedian) {
                $null
            } else {
                [double]$job.buildMinutes - $baselineBuildMedian
            }

            $followUps = @($runs.GetRange($index + 1, [Math]::Min(3, $runs.Count - $index - 1)) | ForEach-Object { $_.job })
            $persistence = Get-SignalPersistence $followUps $median $threshold
            $repoComparison = Get-RepoComparison $job $baseline $buildImpact

            $signals.Add([ordered]@{
                buildId = [int]$build.buildId
                buildNumber = [string]$build.buildNumber
                finishTime = [string]$build.finishTime
                jobName = $jobName
                agentName = $job.agentName
                selectedMinutes = [Math]::Round([double]$job.durationMinutes, 3)
                baselineMinutes = [Math]::Round($median, 3)
                impactMinutes = [Math]::Round($impact, 3)
                thresholdMinutes = [Math]::Round($threshold, 3)
                robustSigmaMinutes = [Math]::Round($robustSigma, 3)
                baselineRunCount = $baseline.Count
                buildSelectedMinutes = if ($null -eq $job.buildMinutes) { $null } else { [Math]::Round([double]$job.buildMinutes, 3) }
                buildBaselineMinutes = if ($null -eq $baselineBuildMedian) { $null } else { [Math]::Round($baselineBuildMedian, 3) }
                buildImpactMinutes = if ($null -eq $buildImpact) { $null } else { [Math]::Round($buildImpact, 3) }
                iosSimulatorNoiseAdjusted = $isIosSimulator
                persistence = $persistence
                followUpImpactMinutes = @($followUps | ForEach-Object { [Math]::Round([double]$_.durationMinutes - $median, 3) })
                repoComparison = $repoComparison
                analysisRecommendation = Get-AnalysisRecommendation $impact $buildImpact $persistence $repoComparison.pattern
            })
        }
    }

    return @($signals | Sort-Object { $_.finishTime }, { $_.jobName })
}

# A job counts as removed from the pipeline when none of the most recent fully
# succeeded builds ran it. Partial and failed builds are ignored because they can omit jobs.
function Get-RetiredJobNames($Builds) {
    $recentSucceeded = @($Builds |
        Where-Object { $_.result -eq 'succeeded' } |
        Sort-Object { $_.finishTime } -Descending |
        Select-Object -First $retiredJobWindow)
    if ($recentSucceeded.Count -lt $retiredJobWindow) {
        return @()
    }
    $activeJobs = @{}
    foreach ($build in $recentSucceeded) {
        foreach ($job in @($build.jobs)) {
            $activeJobs[[string]$job.jobName] = $true
        }
    }
    return @($Builds |
        ForEach-Object { @($_.jobs) } |
        ForEach-Object { [string]$_.jobName } |
        Where-Object { -not $activeJobs.ContainsKey($_) } |
        Sort-Object -Unique)
}

function Get-StatusCode($ErrorRecord) {
    $response = $ErrorRecord.Exception.Response
    if ($null -eq $response) {
        return $null
    }

    return [int]$response.StatusCode
}

function Add-AgentNames($Builds) {
    foreach ($build in $Builds) {
        $missing = @($build.jobs | Where-Object { -not $_.Contains('agentName') })
        if ($missing.Count -eq 0) {
            continue
        }

        $workers = @{}
        try {
            $timeline = Invoke-RestMethod -Uri "$apiRoot/build/builds/$($build.buildId)/timeline?api-version=7.1"
            foreach ($record in @($timeline.records | Where-Object { $_.type -eq 'Job' -and $_.workerName })) {
                $workers[[string]$record.name] = [string]$record.workerName
            }
        } catch {
            if ((Get-StatusCode $_) -ne 404) {
                Write-Warning "Unable to read agent names for build $($build.buildId): $($_.Exception.Message)"
                continue
            }
        }

        foreach ($job in $missing) {
            $job.agentName = $workers[[string]$job.jobName]
        }
    }
}

function Add-RepoTimelines($Builds, [hashtable]$TargetBuildIds) {
    # Downloads only the root orchestration binlog from each job's BuildLogs pipeline artifact and
    # extracts RepoBuild intervals plus the RepositoryReference critical path. A job's repoTimeline
    # is set to $null when the data is permanently unavailable; it stays absent after transient
    # failures so that a later run retries.
    $work = [Collections.Generic.List[object]]::new()
    $tempRoot = Join-Path ([IO.Path]::GetTempPath()) "vmr-telemetry-$([Guid]::NewGuid().ToString('N'))"
    foreach ($build in $Builds) {
        if (-not $TargetBuildIds.ContainsKey([string]$build.buildId)) {
            continue
        }

        $pending = @($build.jobs | Where-Object {
            -not $_.Contains('repoTimeline') -and (Test-PassingJob $_) -and $null -ne $_.buildMinutes
        })
        if ($pending.Count -eq 0) {
            continue
        }

        try {
            $artifacts = @((Invoke-RestMethod -Uri "$apiRoot/build/builds/$($build.buildId)/artifacts?api-version=7.1").value)
        } catch {
            if ((Get-StatusCode $_) -eq 404) {
                foreach ($job in $pending) {
                    $job.repoTimeline = $null
                }
            } else {
                Write-Warning "Unable to list artifacts for build $($build.buildId): $($_.Exception.Message)"
            }
            continue
        }

        foreach ($job in $pending) {
            $pattern = "^$([regex]::Escape([string]$job.jobName))_BuildLogs_Attempt(\d+)$"
            $artifact = $artifacts |
                Where-Object { $_.name -match $pattern } |
                Sort-Object { [int]([regex]::Match($_.name, $pattern).Groups[1].Value) } -Descending |
                Select-Object -First 1
            if (-not $artifact) {
                $job.repoTimeline = $null
                continue
            }

            $work.Add([pscustomobject]@{
                key = "$($build.buildId)|$($job.jobName)"
                downloadUrl = [string]$artifact.resource.downloadUrl
                path = Join-Path $tempRoot "$($build.buildId)-$($work.Count).binlog"
                job = $job
            })
        }
    }

    if ($work.Count -eq 0) {
        return
    }

    New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null
    # Chunk the work so a backfill does not hold every binlog on disk at once.
    $chunkSize = 150
    try {
        for ($offset = 0; $offset -lt $work.Count; $offset += $chunkSize) {
            $chunk = $work.GetRange($offset, [Math]::Min($chunkSize, $work.Count - $offset))
            Write-Host "Downloading root orchestration binlogs $($offset + 1)-$($offset + $chunk.Count) of $($work.Count)"
            $downloads = $chunk | ForEach-Object -ThrottleLimit 8 -Parallel {
                $item = $_
                $status = 'missing'
                foreach ($configuration in @('Release', 'Debug')) {
                    $subPath = [Uri]::EscapeDataString("/artifacts/log/$configuration/Build.binlog")
                    $url = $item.downloadUrl -replace 'format=zip', "format=file&subPath=$subPath"
                    for ($attempt = 1; $attempt -le 3; $attempt++) {
                        try {
                            Invoke-WebRequest -Uri $url -OutFile $item.path -ErrorAction Stop
                            $status = 'downloaded'
                            break
                        } catch {
                            $response = $_.Exception.Response
                            if ($null -ne $response -and [int]$response.StatusCode -eq 404) {
                                break
                            }
                            $status = 'failed'
                            Start-Sleep -Seconds (2 * $attempt)
                        }
                    }
                    if ($status -ne 'missing') {
                        break
                    }
                }
                [pscustomobject]@{ key = $item.key; status = $status }
            }

            $statusByKey = @{}
            foreach ($download in $downloads) {
                $statusByKey[$download.key] = $download.status
            }

            $downloaded = @($chunk | Where-Object { $statusByKey[$_.key] -eq 'downloaded' })
            foreach ($item in @($chunk | Where-Object { $statusByKey[$_.key] -eq 'missing' })) {
                $item.job.repoTimeline = $null
            }
            $failedCount = @($chunk | Where-Object { $statusByKey[$_.key] -eq 'failed' }).Count
            if ($failedCount -gt 0) {
                Write-Warning "$failedCount binlog downloads failed transiently; they will be retried next run."
            }
            if ($downloaded.Count -eq 0) {
                continue
            }

            $manifestPath = Join-Path $tempRoot 'manifest.json'
            $outputPath = Join-Path $tempRoot 'timelines.json'
            ConvertTo-Json -InputObject @($downloaded | ForEach-Object { @{ key = $_.key; path = $_.path } }) |
                Set-Content -Path $manifestPath -Encoding utf8
            Write-Host "Extracting repository timelines from $($downloaded.Count) binlogs"
            & dotnet run (Join-Path $PSScriptRoot 'tools/RepoTimeline.cs') -- $manifestPath $outputPath | Out-Host
            if ($LASTEXITCODE -ne 0) {
                throw "RepoTimeline extraction failed with exit code $LASTEXITCODE."
            }

            $timelines = Get-Content -Raw $outputPath | ConvertFrom-Json -AsHashtable
            foreach ($item in $downloaded) {
                $timeline = $timelines[$item.key]
                if ($null -eq $timeline -or $timeline.ContainsKey('error')) {
                    $item.job.repoTimeline = $null
                    continue
                }
                $item.job.repoTimeline = [ordered]@{
                    wallMinutes = $timeline.wallMinutes
                    repos = @($timeline.repos | ForEach-Object {
                        [ordered]@{
                            repository = $_.repository
                            startMinute = $_.startMinute
                            durationMinutes = $_.durationMinutes
                        }
                    })
                    criticalPath = @($timeline.criticalPath)
                }
            }
            Get-ChildItem -Path $tempRoot -File | Remove-Item -Force -ErrorAction SilentlyContinue
        }
    } finally {
        Remove-Item -Recurse -Force -Path $tempRoot -ErrorAction SilentlyContinue
    }
}

$data = Read-ExistingData
$existingById = @{}
foreach ($build in @($data.builds)) {
    $existingById[[string]$build.buildId] = $build
}

$buildsUrl = "$apiRoot/build/builds?definitions=$definitionId&branchName=$([Uri]::EscapeDataString($branch))&statusFilter=completed&reasonFilter=schedule&queryOrder=finishTimeDescending&%24top=500&api-version=7.1"
if (-not $RefreshAll -and $data.builds.Count -gt 0) {
    $latestFinishTime = @($data.builds | Sort-Object { $_.finishTime } -Descending | Select-Object -First 1).finishTime
    $buildsUrl += "&minTime=$([Uri]::EscapeDataString($latestFinishTime))"
}

$response = Invoke-RestMethod -Uri $buildsUrl
$queriedBuilds = @($response.value | Where-Object {
    $_.reason -eq 'schedule' -and
    $_.sourceBranch -eq $branch -and
    $_.status -eq 'completed'
})

$collectedBuildIds = @{}
foreach ($build in $queriedBuilds) {
    Write-Host "Collecting build $($build.id) ($($build.buildNumber))"
    $record = Get-BuildRecord $build
    if ($null -ne $record) {
        $previous = $existingById[[string]$record.buildId]
        if ($null -ne $previous) {
            $previousJobs = @{}
            foreach ($previousJob in @($previous.jobs)) {
                $previousJobs[[string]$previousJob.jobName] = $previousJob
            }
            foreach ($job in @($record.jobs)) {
                $previousJob = $previousJobs[[string]$job.jobName]
                if ($null -eq $previousJob) {
                    continue
                }
                if ($previousJob.Contains('repoTimeline') -and $previousJob.finishTime -eq $job.finishTime) {
                    $job.repoTimeline = $previousJob.repoTimeline
                }
                if ($null -eq $job.agentName -and $previousJob.Contains('agentName')) {
                    $job.agentName = $previousJob.agentName
                }
            }
        }
        $existingById[[string]$record.buildId] = $record
        $collectedBuildIds[[string]$record.buildId] = $true
    } elseif ($existingById.ContainsKey([string]$build.id)) {
        $existingById.Remove([string]$build.id)
    }
}

$mergedBuilds = @($existingById.Values | Sort-Object { $_.finishTime })
foreach ($mergedBuild in $mergedBuilds) {
    foreach ($mergedJob in @($mergedBuild.jobs)) {
        $storedBuildTasks = @($mergedJob.tasks | Where-Object { $_.name -eq 'Build' })
        $mergedJob.buildMinutes = if ($storedBuildTasks.Count -eq 0) {
            $null
        } else {
            [Math]::Round(
                ($storedBuildTasks | ForEach-Object { [double]$_.durationMinutes } | Measure-Object -Sum).Sum,
                3)
        }
    }
}

$retiredJobs = @(Get-RetiredJobNames $mergedBuilds)
$investigations = @($data.investigations)
if ($retiredJobs.Count -gt 0) {
    $retiredSet = [Collections.Generic.HashSet[string]]::new([string[]]$retiredJobs)
    Write-Host "Removing retired jobs and their history: $($retiredJobs -join ', ')"
    foreach ($mergedBuild in $mergedBuilds) {
        $mergedBuild.jobs = @($mergedBuild.jobs | Where-Object { -not $retiredSet.Contains([string]$_.jobName) })
    }
    $investigations = @($investigations | Where-Object { -not $retiredSet.Contains([string]$_.jobName) })
}

Add-AgentNames $mergedBuilds

if (-not $SkipRepoTimelines) {
    $recentCutoff = [DateTimeOffset]::UtcNow.AddDays(-7)
    $timelineBuildIds = @{}
    foreach ($mergedBuild in $mergedBuilds) {
        $id = [string]$mergedBuild.buildId
        if ($BackfillRepoTimelines -or $collectedBuildIds.ContainsKey($id) -or
            ([DateTimeOffset]$mergedBuild.finishTime) -ge $recentCutoff) {
            $timelineBuildIds[$id] = $true
        }
    }
    Add-RepoTimelines $mergedBuilds $timelineBuildIds
}

$output = [ordered]@{
    generatedAt = [DateTimeOffset]::UtcNow.ToString('o')
    pipeline = [ordered]@{
        organization = 'dnceng-public'
        project = 'public'
        definitionId = $definitionId
        definitionName = 'dotnet-unified-build'
        branch = $branch
        reason = 'schedule'
    }
    builds = $mergedBuilds
    signals = Get-VarianceSignals $mergedBuilds
    investigations = $investigations
}

$json = $output | ConvertTo-Json -Depth 100
$content = "globalThis.vmrBuildTimeData = $json;`n"
[IO.File]::WriteAllText($dataPath, $content, [Text.UTF8Encoding]::new($false))

Write-Host "Wrote $($mergedBuilds.Count) builds, $($output.signals.Count) signals, and $($output.investigations.Count) investigations to $dataPath"

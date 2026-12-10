[CmdletBinding()]
param(
    [switch]$RefreshAll,
    # Skip downloading root orchestration binlogs for repository timelines.
    [switch]$SkipRepoTimelines,
    # Attempt repository timelines for every retained build that lacks them, not just recent builds.
    [switch]$BackfillRepoTimelines,
    # Skip downloading the critical-path repositories' own binlogs (about 250 MB per job) that
    # attribute underused critical-path windows and expensive tasks.
    [switch]$SkipInnerBinlogs,
    # Analyze critical-path repository binlogs for every build that gets repository timelines in this
    # run, not just the most recent builds.
    [switch]$BackfillInnerBinlogs,
    # Include completed builds of the configured branch outside the query for the configured reason,
    # such as a manually queued run that used the same job matrix. The normal success or 95%-passing
    # eligibility rule applies.
    [int[]]$IncludeBuildId,
    # Comparison mode: extract this build (any build of the pipeline definition, including PR
    # validation and manual runs) and compare it with a baseline instead of updating the data store.
    [int]$BuildId,
    # The comparison baseline. Defaults to the latest collected build that did not fail.
    [int]$BaselineBuildId,
    # Where comparison mode writes its markdown and JSON reports. Defaults to a comparisons directory
    # next to the pipelines file.
    [string]$OutputDirectory,
    # The pipeline registry. A private repository that includes this one as a submodule passes its own.
    [string]$PipelinesFile = (Join-Path $PSScriptRoot 'pipelines.json'),
    # The pipeline id in the registry. Defaults to the registry's defaultPipeline.
    [string]$Pipeline
)

$ErrorActionPreference = 'Stop'

Import-Module (Join-Path $PSScriptRoot 'tools/TelemetryStore.psm1') -Force
$pipelineConfig = Get-TelemetryPipeline -PipelinesFile $PipelinesFile -Id $Pipeline
if (-not $PSBoundParameters.ContainsKey('OutputDirectory')) {
    $OutputDirectory = Join-Path $pipelineConfig.baseDirectory 'comparisons'
}
Assert-TelemetryPipelineLocation -Pipeline $pipelineConfig -PublicRoot $PSScriptRoot -OutputPaths @($OutputDirectory)

$dataDirectory = $pipelineConfig.dataDirectory
$apiRoot = "https://dev.azure.com/$([Uri]::EscapeDataString($pipelineConfig.organization))/$([Uri]::EscapeDataString($pipelineConfig.project))/_apis"
$definitionId = $pipelineConfig.definitionId
$definitionName = $pipelineConfig.definitionName
$branch = $pipelineConfig.branch
$buildReason = $pipelineConfig.reason
# Jobs absent from this many consecutive fully succeeded builds are pruned with their history.
$retiredJobWindow = 7
# The most recent builds whose critical-path repository binlogs are analyzed by default. Older
# builds keep the underused windows without task attribution unless -BackfillInnerBinlogs is used.
$innerBinlogBuildCount = 3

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
    $data = Read-TelemetryStore -DataDirectory $dataDirectory
    if ($null -eq $data) {
        return @{
            builds = @()
            signals = @()
            investigations = @()
        }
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

function Get-BuildRecord($Build, [switch]$AnyResult) {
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
    $eligible = $AnyResult -or $Build.result -eq 'succeeded' -or (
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

function Get-RepoResourceEntry($Job, [string]$Repository) {
    if ($null -eq $Job.resourceUsage) {
        return $null
    }

    return @($Job.resourceUsage.repos) | Where-Object { $_.repository -eq $Repository } | Select-Object -First 1
}

function Get-ResourceEvidence($Job, [object[]]$BaselineJobs, [string]$Repository, $WallRatio) {
    # Compares the repository's own CPU time and the CPU used by everything else on the agent during
    # its RepoBuild interval with the baseline runs. More CPU time means the repository did more
    # work. The same CPU time while other work took more cores means it was slowed by contention.
    $selected = Get-RepoResourceEntry $Job $Repository
    if ($null -eq $selected) {
        return [ordered]@{ verdict = 'no-resource-data' }
    }

    # Schema 3 moved each repository's compiler server share out of otherCores, so only compare runs
    # extracted with the same schema.
    $schema = $Job.resourceUsage.schemaVersion
    $baseline = @($BaselineJobs |
        Where-Object { $null -ne $_.resourceUsage -and $_.resourceUsage.schemaVersion -eq $schema } |
        ForEach-Object { Get-RepoResourceEntry $_ $Repository } |
        Where-Object { $null -ne $_ })
    # Windows per-repository Job Object CPU (monitor v2) also counts short-lived processes the sampler
    # misses, so prefer it when the selected run and enough baseline runs have it. The repository's
    # share of the shared compiler server is its own compile work, so it counts in both measures.
    $withJobCpu = @($baseline | Where-Object { $null -ne $_.jobCpuMinutes })
    $useJobCpu = $null -ne $selected.jobCpuMinutes -and $withJobCpu.Count -ge 3
    if ($useJobCpu) {
        $baseline = $withJobCpu
    }
    $work = {
        param($Entry)
        $own = if ($useJobCpu) { [double]$Entry.jobCpuMinutes } else { [double]$Entry.cpuMinutes }
        $own + [double]($Entry.compilerServerCpuMinutes ?? 0)
    }
    $baselineCpu = Get-Median ([double[]]@($baseline | ForEach-Object { & $work $_ }))
    if ($baseline.Count -lt 3 -or $baselineCpu -le 0) {
        return [ordered]@{ verdict = 'insufficient-resource-baseline'; baselineCount = $baseline.Count }
    }

    $withOther = @($baseline | Where-Object { $null -ne $_.otherCores })
    $baselineOther = if ($withOther.Count -eq 0) { $null } else { Get-Median ([double[]]@($withOther | ForEach-Object { [double]$_.otherCores })) }
    $otherDelta = if ($null -eq $baselineOther -or $null -eq $selected.otherCores) { $null } else { [double]$selected.otherCores - $baselineOther }
    $withBusy = @($baseline | Where-Object { $null -ne $_.machineBusyPct })
    $baselineBusy = if ($withBusy.Count -eq 0) { $null } else { Get-Median ([double[]]@($withBusy | ForEach-Object { [double]$_.machineBusyPct })) }
    $selectedCpu = & $work $selected
    $cpuRatio = $selectedCpu / $baselineCpu
    $cpuCount = [double]$Job.resourceUsage.cpuCount

    $increasedContenders = @(foreach ($name in @(if ($null -ne $selected.contenders) { $selected.contenders.Keys })) {
        $selectedCores = [double]$selected.contenders[$name]
        $baselineCores = Get-Median ([double[]]@($baseline | ForEach-Object {
            if ($null -ne $_.contenders -and $_.contenders.Contains($name)) { [double]$_.contenders[$name] } else { 0.0 }
        }))
        if ($selectedCores - $baselineCores -ge 0.5) {
            [ordered]@{
                name = [string]$name
                selectedCores = [Math]::Round($selectedCores, 2)
                baselineCores = [Math]::Round($baselineCores, 2)
            }
        }
    }) | Sort-Object { $_.selectedCores - $_.baselineCores } -Descending | Select-Object -First 3

    $verdict = if ($cpuRatio -ge 1.15 -and ($null -eq $WallRatio -or ($cpuRatio - 1) -ge 0.5 * ($WallRatio - 1))) {
        'repo-work'
    } elseif ($cpuRatio -le 1.1 -and $null -ne $otherDelta -and $otherDelta -ge [Math]::Max(1, 0.15 * $cpuCount)) {
        'contention'
    } elseif ($cpuRatio -le 1.1) {
        # Same work, no extra load from others: the time went to waiting (I/O, network, serialization).
        'waiting'
    } else {
        'mixed'
    }

    return [ordered]@{
        verdict = $verdict
        repository = $Repository
        baselineCount = $baseline.Count
        cpuMeasure = if ($useJobCpu) { 'job-cpu+compiler-share' } else { 'sampled-cpu+compiler-share' }
        selectedCpuMinutes = [Math]::Round($selectedCpu, 2)
        baselineCpuMinutes = [Math]::Round($baselineCpu, 2)
        cpuRatio = [Math]::Round($cpuRatio, 3)
        selectedOtherCores = $selected.otherCores
        baselineOtherCores = if ($null -eq $baselineOther) { $null } else { [Math]::Round($baselineOther, 2) }
        selectedMachineBusyPct = $selected.machineBusyPct
        baselineMachineBusyPct = if ($null -eq $baselineBusy) { $null } else { [Math]::Round($baselineBusy, 1) }
        increasedContenders = @($increasedContenders)
    }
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
        resourceEvidence = $null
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
    $result.resourceEvidence = Get-ResourceEvidence $Job $BaselineJobs $dominant.repository $dominantRatio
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

function Get-AnalysisRecommendation([double]$Impact, $BuildImpact, [string]$Persistence, [string]$Pattern, [string]$ResourceVerdict) {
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
        # Resource samples show the dominant repository did the same CPU work while other work on
        # the agent took more cores, so the slowdown is contention rather than repository work.
        if ($ResourceVerdict -eq 'contention') {
            return 'resource-contention'
        }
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
                analysisRecommendation = Get-AnalysisRecommendation $impact $buildImpact $persistence $repoComparison.pattern $repoComparison.resourceEvidence.verdict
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

function Get-ArtifactFile([string]$DownloadUrl, [string]$SubPath, [string]$OutFile) {
    $url = $DownloadUrl -replace 'format=zip', "format=file&subPath=$([Uri]::EscapeDataString($SubPath))"
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            Invoke-WebRequest -Uri $url -OutFile $OutFile -TimeoutSec 300 -ErrorAction Stop
            return 'downloaded'
        } catch {
            $response = $_.Exception.Response
            if ($null -ne $response -and [int]$response.StatusCode -eq 404) {
                return 'missing'
            }
            Start-Sleep -Seconds (2 * $attempt)
        }
    }
    return 'failed'
}

function Test-NeedsInnerBinlogs($Job) {
    return $null -ne $Job.criticalPathInsights -and -not $Job.criticalPathInsights.Contains('innerBinlogs')
}

function Invoke-RepoTimelineExtractor([object[]]$Entries, [string]$WorkDirectory) {
    $manifestPath = Join-Path $WorkDirectory 'manifest.json'
    $outputPath = Join-Path $WorkDirectory 'timelines.json'
    $artifactsPath = Join-Path $WorkDirectory 'dotnet-artifacts'
    ConvertTo-Json -InputObject @($Entries) -Depth 5 | Set-Content -Path $manifestPath -Encoding utf8
    & dotnet run --project (Join-Path $PSScriptRoot 'tools/RepoTimeline.csproj') --artifacts-path $artifactsPath -- $manifestPath $outputPath | Out-Host
    if ($LASTEXITCODE -ne 0) {
        throw "RepoTimeline extraction failed with exit code $LASTEXITCODE."
    }

    return Get-Content -Raw $outputPath | ConvertFrom-Json -AsHashtable
}

function Add-RepoTimelines($Builds, [hashtable]$TargetBuildIds, [hashtable]$InnerBuildIds = @{}) {
    # Downloads only the root orchestration binlog and the resource monitor's resource-usage.jsonl
    # from each job's BuildLogs pipeline artifact. It extracts RepoBuild intervals, the
    # RepositoryReference critical path, per-repository resource usage and the underused
    # critical-path windows. A job's repoTimeline, resourceUsage or criticalPathInsights is set to
    # $null when the data is permanently unavailable; it stays absent after transient failures so
    # that a later run retries. Older resource schemas are refreshed while their artifacts are still
    # retained.
    #
    # For builds in $InnerBuildIds, it also downloads the critical-path repositories' own binlogs
    # (about 250 MB per job) to attribute the underused windows to tasks and to find the most
    # expensive critical-path tasks. They are processed a few jobs at a time and deleted afterwards.
    $work = [Collections.Generic.List[object]]::new()
    $tempRoot = Join-Path ([IO.Path]::GetTempPath()) "vmr-telemetry-$([Guid]::NewGuid().ToString('N'))"
    foreach ($build in $Builds) {
        $buildId = [string]$build.buildId
        if (-not $TargetBuildIds.ContainsKey($buildId)) {
            continue
        }

        $wantsInner = $InnerBuildIds.ContainsKey($buildId)
        $pending = @($build.jobs | Where-Object {
            (Test-PassingJob $_) -and $null -ne $_.buildMinutes -and (
                -not $_.Contains('repoTimeline') -or
                ($null -ne $_.repoTimeline -and (
                    -not $_.Contains('resourceUsage') -or
                    ($null -ne $_.resourceUsage -and (
                        [int]($_.resourceUsage.schemaVersion ?? 0) -lt 4 -or
                        -not $_.Contains('criticalPathInsights') -or
                        ($wantsInner -and (Test-NeedsInnerBinlogs $_)))))))
        })
        if ($pending.Count -eq 0) {
            continue
        }

        try {
            $artifacts = @((Invoke-RestMethod -Uri "$apiRoot/build/builds/$buildId/artifacts?api-version=7.1").value)
        } catch {
            if ((Get-StatusCode $_) -eq 404) {
                foreach ($job in $pending) {
                    if (-not $job.Contains('repoTimeline')) {
                        $job.repoTimeline = $null
                    }
                    $job.resourceUsage = $null
                    $job.criticalPathInsights = $null
                }
            } else {
                Write-Warning "Unable to list artifacts for build ${buildId}: $($_.Exception.Message)"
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
                if (-not $job.Contains('repoTimeline')) {
                    $job.repoTimeline = $null
                }
                $job.resourceUsage = $null
                $job.criticalPathInsights = $null
                continue
            }

            $work.Add([pscustomobject]@{
                key = "$buildId|$($job.jobName)"
                downloadUrl = [string]$artifact.resource.downloadUrl
                path = Join-Path $tempRoot "$buildId-$($work.Count).binlog"
                resourcePath = Join-Path $tempRoot "$buildId-$($work.Count).jsonl"
                job = $job
                inner = $wantsInner
            })
        }
    }

    if ($work.Count -eq 0) {
        return
    }

    New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null
    $getArtifactFile = ${function:Get-ArtifactFile}.ToString()
    # Chunk the work so a backfill does not hold every binlog on disk at once.
    $chunkSize = 150
    $innerChunkSize = 6
    try {
        for ($offset = 0; $offset -lt $work.Count; $offset += $chunkSize) {
            $chunk = $work.GetRange($offset, [Math]::Min($chunkSize, $work.Count - $offset))
            Write-Host "Downloading root orchestration binlogs $($offset + 1)-$($offset + $chunk.Count) of $($work.Count)"
            $downloads = $chunk | ForEach-Object -ThrottleLimit 8 -Parallel {
                ${function:Get-ArtifactFile} = $using:getArtifactFile
                $item = $_
                $status = 'missing'
                $resourceStatus = 'missing'
                $foundConfiguration = $null
                foreach ($configuration in @('Release', 'Debug')) {
                    $status = Get-ArtifactFile $item.downloadUrl "/artifacts/log/$configuration/Build.binlog" $item.path
                    if ($status -eq 'downloaded') {
                        $foundConfiguration = $configuration
                        $resourceStatus = Get-ArtifactFile $item.downloadUrl "/artifacts/log/$configuration/resource-usage.jsonl" $item.resourcePath
                    }
                    if ($status -ne 'missing') {
                        break
                    }
                }
                [pscustomobject]@{ key = $item.key; status = $status; resourceStatus = $resourceStatus; configuration = $foundConfiguration }
            }

            $statusByKey = @{}
            $resourceStatusByKey = @{}
            $configurationByKey = @{}
            foreach ($download in $downloads) {
                $statusByKey[$download.key] = $download.status
                $resourceStatusByKey[$download.key] = $download.resourceStatus
                $configurationByKey[$download.key] = $download.configuration
            }

            $downloaded = @($chunk | Where-Object { $statusByKey[$_.key] -eq 'downloaded' })
            foreach ($item in @($chunk | Where-Object { $statusByKey[$_.key] -eq 'missing' })) {
                if (-not $item.job.Contains('repoTimeline')) {
                    $item.job.repoTimeline = $null
                }
                $item.job.resourceUsage = $null
                $item.job.criticalPathInsights = $null
            }
            $failedCount = @($chunk | Where-Object {
                $statusByKey[$_.key] -eq 'failed' -or $resourceStatusByKey[$_.key] -eq 'failed'
            }).Count
            if ($failedCount -gt 0) {
                Write-Warning "$failedCount binlog or resource-usage downloads failed transiently; they will be retried next run."
            }
            if ($downloaded.Count -eq 0) {
                continue
            }

            Write-Host "Extracting repository timelines and resource usage from $($downloaded.Count) binlogs"
            $timelines = Invoke-RepoTimelineExtractor @($downloaded | ForEach-Object {
                $entry = @{ key = $_.key; path = $_.path }
                if ($resourceStatusByKey[$_.key] -eq 'downloaded') {
                    $entry.resourcePath = $_.resourcePath
                }
                $entry
            }) $tempRoot

            $innerWork = [Collections.Generic.List[object]]::new()
            foreach ($item in $downloaded) {
                $timeline = $timelines[$item.key]
                if ($null -eq $timeline -or $timeline.ContainsKey('error')) {
                    $errorMessage = if ($null -eq $timeline) {
                        'The extractor returned no result.'
                    } else {
                        [string]$timeline.error
                    }
                    Write-Warning "Unable to extract repository timeline for $($item.key): $errorMessage"
                    $item.job.Remove('repoTimeline') | Out-Null
                    $item.job.Remove('resourceUsage') | Out-Null
                    $item.job.Remove('criticalPathInsights') | Out-Null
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
                switch ($resourceStatusByKey[$item.key]) {
                    'downloaded' {
                        if ($timeline.ContainsKey('resourceUsageError')) {
                            Write-Warning "Unable to analyze resource usage for $($item.key): $($timeline.resourceUsageError)"
                        }
                        $item.job.resourceUsage = $timeline.resourceUsage
                        # A job that already has inner-binlog insights keeps them; the root-only
                        # extraction would only drop the task attribution.
                        if (-not ($item.job.criticalPathInsights -is [Collections.IDictionary] -and
                            $item.job.criticalPathInsights.Contains('innerBinlogs'))) {
                            $item.job.criticalPathInsights = $timeline.criticalPathInsights
                        }
                    }
                    # Jobs built before the resource monitor was enabled have no resource-usage.jsonl.
                    'missing' {
                        $item.job.resourceUsage = $null
                        $item.job.criticalPathInsights = $null
                    }
                }

                if ($item.inner -and (Test-NeedsInnerBinlogs $item.job)) {
                    $candidates = @($timeline.innerBinlogCandidates)
                    if ($candidates.Count -eq 0) {
                        $item.job.criticalPathInsights.innerBinlogs = @()
                        $item.job.criticalPathInsights.expensiveTasks = @()
                        continue
                    }
                    $innerWork.Add([pscustomobject]@{
                        item = $item
                        files = @(for ($index = 0; $index -lt $candidates.Count; $index++) {
                            [pscustomobject]@{
                                repository = [string]$candidates[$index].repository
                                file = [string]$candidates[$index].file
                                subPath = "/artifacts/log/$($configurationByKey[$item.key])/$($candidates[$index].repository)/$(([string]$candidates[$index].file).Replace('\', '/'))"
                                path = Join-Path $tempRoot "$([IO.Path]::GetFileNameWithoutExtension($item.path))-inner-$index.binlog"
                                downloadUrl = $item.downloadUrl
                            }
                        })
                    })
                }
            }

            for ($innerOffset = 0; $innerOffset -lt $innerWork.Count; $innerOffset += $innerChunkSize) {
                $innerChunk = $innerWork.GetRange($innerOffset, [Math]::Min($innerChunkSize, $innerWork.Count - $innerOffset))
                $files = @($innerChunk | ForEach-Object { $_.files })
                Write-Host "Downloading $($files.Count) critical-path repository binlogs for jobs $($innerOffset + 1)-$($innerOffset + $innerChunk.Count) of $($innerWork.Count)"
                $fileStatus = @{}
                $files | ForEach-Object -ThrottleLimit 8 -Parallel {
                    ${function:Get-ArtifactFile} = $using:getArtifactFile
                    [pscustomobject]@{ path = $_.path; status = Get-ArtifactFile $_.downloadUrl $_.subPath $_.path }
                } | ForEach-Object { $fileStatus[$_.path] = $_.status }

                $entries = [Collections.Generic.List[object]]::new()
                foreach ($innerItem in $innerChunk) {
                    $statuses = @($innerItem.files | ForEach-Object { $fileStatus[$_.path] })
                    if ($statuses -contains 'failed') {
                        Write-Warning "Critical-path repository binlog downloads for $($innerItem.item.key) failed transiently; they will be retried next run."
                        continue
                    }
                    $entries.Add(@{
                        key = $innerItem.item.key
                        path = $innerItem.item.path
                        resourcePath = $innerItem.item.resourcePath
                        innerBinlogs = @($innerItem.files | Where-Object { $fileStatus[$_.path] -eq 'downloaded' } | ForEach-Object {
                            @{ repository = $_.repository; file = $_.file; path = $_.path }
                        })
                    })
                }

                if ($entries.Count -gt 0) {
                    Write-Host "Attributing underused critical-path windows for $($entries.Count) jobs"
                    $insightResults = Invoke-RepoTimelineExtractor $entries.ToArray() $tempRoot
                    foreach ($innerItem in $innerChunk) {
                        $result = $insightResults[$innerItem.item.key]
                        if ($null -eq $result -or $result.ContainsKey('error') -or $null -eq $result.criticalPathInsights) {
                            continue
                        }
                        $insights = $result.criticalPathInsights
                        foreach ($missing in @($innerItem.files | Where-Object { $fileStatus[$_.path] -eq 'missing' })) {
                            $insights.innerBinlogs = @($insights.innerBinlogs) + @([ordered]@{
                                repository = $missing.repository
                                file = $missing.file
                                error = 'Not found in the BuildLogs artifact.'
                            })
                        }
                        $innerItem.item.job.criticalPathInsights = $insights
                    }
                }
                foreach ($file in $files) {
                    Remove-Item -Force -Path $file.path -ErrorAction SilentlyContinue
                }
            }
            Get-ChildItem -Path $tempRoot -File | Remove-Item -Force -ErrorAction SilentlyContinue
        }
    } finally {
        Remove-Item -Recurse -Force -Path $tempRoot -ErrorAction SilentlyContinue
    }
}

function Get-ComparisonBuild([int]$Id, [hashtable]$ExistingById) {
    $existing = $ExistingById[[string]$Id]
    if ($null -ne $existing) {
        return $existing
    }

    $build = Invoke-RestMethod -Uri "$apiRoot/build/builds/${Id}?api-version=7.1"
    if ([int]$build.definition.id -ne $definitionId) {
        throw "Build $Id belongs to definition $($build.definition.id), not $definitionName ($definitionId)."
    }
    if ($build.status -ne 'completed') {
        throw "Build $Id has not completed yet (status: $($build.status))."
    }

    Write-Host "Collecting build $Id ($($build.buildNumber), $($build.reason) on $($build.sourceBranch))"
    $record = Get-BuildRecord $build -AnyResult
    $record.reason = [string]$build.reason
    $record.sourceBranch = [string]$build.sourceBranch
    # A PR build's queue parameters name its target branch.
    $targetBranch = $null
    try {
        $targetBranch = ($build.parameters | ConvertFrom-Json -AsHashtable)['system.pullRequest.targetBranch']
    } catch {
    }
    if ($targetBranch) {
        $record.targetBranch = [string]$targetBranch
    }
    # Comparisons only need the root binlogs; the inner binlogs would add about 250 MB per job.
    Add-RepoTimelines @($record) @{ ([string]$Id) = $true }
    return $record
}

function Invoke-BuildComparison($Data, [hashtable]$ExistingById) {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        throw 'Comparison mode needs Node.js (node) on PATH to run comparison.js.'
    }

    $selected = Get-ComparisonBuild $BuildId $ExistingById
    $baselineId = $BaselineBuildId
    if (-not $baselineId) {
        # The latest collected build that did not fail and finished before the compared one, or
        # simply the latest such build for a build that has not been collected.
        $baselineBuild = @($Data.builds |
            Where-Object { [int]$_.buildId -ne $BuildId -and $_.result -ne 'failed' -and ($_.finishTime -le $selected.finishTime -or -not $ExistingById.ContainsKey([string]$BuildId)) } |
            Sort-Object { $_.finishTime } -Descending |
            Select-Object -First 1)
        if ($baselineBuild.Count -eq 0) {
            throw "No baseline build found in $dataDirectory; pass -BaselineBuildId."
        }
        $baselineId = [int]$baselineBuild[0].buildId
    }
    $baseline = Get-ComparisonBuild $baselineId $ExistingById

    New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
    $selectedPath = Join-Path $OutputDirectory "build-$BuildId.json"
    $baselinePath = Join-Path $OutputDirectory "build-$baselineId.json"
    $selected | ConvertTo-Json -Depth 100 | Set-Content -Path $selectedPath -Encoding utf8
    $baseline | ConvertTo-Json -Depth 100 | Set-Content -Path $baselinePath -Encoding utf8
    $markdownPath = Join-Path $OutputDirectory "comparison-$BuildId-vs-$baselineId.md"
    $jsonPath = Join-Path $OutputDirectory "comparison-$BuildId-vs-$baselineId.json"
    & node (Join-Path $PSScriptRoot 'comparison.js') --data $dataDirectory --selected $selectedPath --baseline $baselinePath --markdown $markdownPath --json $jsonPath
    if ($LASTEXITCODE -ne 0) {
        throw "comparison.js failed with exit code $LASTEXITCODE."
    }

    Get-Content -Raw $markdownPath | Write-Host
    Write-Host "Wrote $markdownPath and $jsonPath"
}

$data = Read-ExistingData
$existingById = @{}
foreach ($build in @($data.builds)) {
    $existingById[[string]$build.buildId] = $build
}

if ($BuildId) {
    Invoke-BuildComparison $data $existingById
    return
}

$buildsUrl = "$apiRoot/build/builds?definitions=$definitionId&branchName=$([Uri]::EscapeDataString($branch))&statusFilter=completed&reasonFilter=$([Uri]::EscapeDataString($buildReason))&queryOrder=finishTimeDescending&%24top=500&api-version=7.1"
if (-not $RefreshAll -and $data.builds.Count -gt 0) {
    $latestFinishTime = @($data.builds | Sort-Object { $_.finishTime } -Descending | Select-Object -First 1).finishTime
    $buildsUrl += "&minTime=$([Uri]::EscapeDataString($latestFinishTime))"
}

$response = Invoke-RestMethod -Uri $buildsUrl
$queriedBuilds = @($response.value | Where-Object {
    $_.reason -eq $buildReason -and
    $_.sourceBranch -eq $branch -and
    $_.status -eq 'completed'
})
$includedBuildIds = @{}
foreach ($id in @($IncludeBuildId)) {
    $build = Invoke-RestMethod -Uri "$apiRoot/build/builds/${id}?api-version=7.1"
    if ([int]$build.definition.id -ne $definitionId) {
        throw "Build $id belongs to definition $($build.definition.id), not $definitionName ($definitionId)."
    }
    if ($build.sourceBranch -ne $branch) {
        throw "Build $id ran on $($build.sourceBranch), not $branch."
    }
    if ($build.status -ne 'completed') {
        throw "Build $id has not completed yet (status: $($build.status))."
    }

    $includedBuildIds[[string]$id] = $true
    if (-not ($queriedBuilds | Where-Object { [int]$_.id -eq $id })) {
        $queriedBuilds += $build
    }
}
$queriedBuilds = @($queriedBuilds | Sort-Object { $_.finishTime } -Descending)

$collectedBuildIds = @{}
foreach ($build in $queriedBuilds) {
    Write-Host "Collecting build $($build.id) ($($build.buildNumber), $($build.reason))"
    $record = Get-BuildRecord $build
    if ($null -ne $record) {
        if ($includedBuildIds.ContainsKey([string]$record.buildId)) {
            $record.reason = [string]$build.reason
            $record.sourceBranch = [string]$build.sourceBranch
        }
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
                if ($previousJob.Contains('repoTimeline') -and $null -ne $previousJob.repoTimeline -and
                    $previousJob.finishTime -eq $job.finishTime) {
                    $job.repoTimeline = $previousJob.repoTimeline
                    if ($previousJob.Contains('resourceUsage')) {
                        $job.resourceUsage = $previousJob.resourceUsage
                    }
                    if ($previousJob.Contains('criticalPathInsights')) {
                        $job.criticalPathInsights = $previousJob.criticalPathInsights
                    }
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
    $innerBuildIds = @{}
    if (-not $SkipInnerBinlogs) {
        $innerCandidates = if ($BackfillInnerBinlogs) {
            $mergedBuilds
        } else {
            @($mergedBuilds | Sort-Object { $_.finishTime } -Descending | Select-Object -First $innerBinlogBuildCount)
        }
        foreach ($innerBuild in $innerCandidates) {
            if ($timelineBuildIds.ContainsKey([string]$innerBuild.buildId)) {
                $innerBuildIds[[string]$innerBuild.buildId] = $true
            }
        }
    }
    Add-RepoTimelines $mergedBuilds $timelineBuildIds $innerBuildIds
}

$signals = @(Get-VarianceSignals $mergedBuilds)
$pipelineInfo = [ordered]@{
    organization = $pipelineConfig.organization
    project = $pipelineConfig.project
    definitionId = $definitionId
    definitionName = $definitionName
    branch = $branch
    reason = $buildReason
}
$result = Write-TelemetryStore -DataDirectory $dataDirectory -Pipeline $pipelineInfo -Builds @($mergedBuilds) -Signals $signals -Investigations @($investigations)

Write-Host "Stored $($mergedBuilds.Count) builds, $($signals.Count) signals, and $($investigations.Count) investigations in $dataDirectory ($($result.ChangedFiles.Count) files written, $($result.RemovedFiles.Count) removed)"

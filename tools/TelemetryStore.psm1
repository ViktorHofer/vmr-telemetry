# Reads and writes the split telemetry store used by collect.ps1 and the dashboard.
#
# <dataDirectory>/index.json           build and job summaries plus a machine/image environment table
# <dataDirectory>/signals.json         variance signals
# <dataDirectory>/investigations.json  retained regression investigations
# <dataDirectory>/builds/YYYY/MM/<buildId>.json
#                                      per-build job details: compact tasks, repoTimeline,
#                                      resourceUsage and criticalPathInsights
#
# In memory, builds keep the shape the collector has always used: full build records whose jobs hold
# their tasks and details. Only the on-disk layout is split.

Set-StrictMode -Version 3.0

$script:StoreSchemaVersion = 1
# Job fields that always live in the per-build file, even when null (null records that extraction was
# attempted). Any other non-scalar job field is also stored there; scalar fields go to the index.
$script:DetailJobFields = @('tasks', 'repoTimeline', 'resourceUsage', 'criticalPathInsights')
# resourceUsage fields that identify the machine/image. Agent names are pool slot labels, not identities.
$script:EnvironmentFields = @('cpuModel', 'processArch', 'cpuLimitCores', 'image', 'container')
$script:Utf8NoBom = [Text.UTF8Encoding]::new($false)

function ConvertTo-StoreJson($Value) {
    return ConvertTo-Json -InputObject $Value -Depth 100 -Compress
}

function Test-ScalarValue($Value) {
    return $null -eq $Value -or $Value -is [string] -or $Value -is [ValueType]
}

function Get-TelemetryPipeline {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$PipelinesFile,
        [string]$Id
    )

    $resolvedFile = (Resolve-Path -LiteralPath $PipelinesFile).Path
    $registry = Get-Content -Raw -LiteralPath $resolvedFile | ConvertFrom-Json -AsHashtable -DateKind String
    $pipelineId = if ($Id) { $Id } else { [string]$registry.defaultPipeline }
    $entry = @($registry.pipelines | Where-Object { $_.id -eq $pipelineId })
    if ($entry.Count -ne 1) {
        throw "Pipeline '$pipelineId' is not defined in $resolvedFile."
    }

    $pipeline = $entry[0]
    foreach ($field in 'organization', 'project', 'definitionId', 'definitionName', 'branch', 'reason', 'visibility', 'dataPath') {
        if (-not $pipeline.Contains($field) -or [string]::IsNullOrWhiteSpace([string]$pipeline[$field])) {
            throw "Pipeline '$pipelineId' in $resolvedFile has no '$field'."
        }
    }

    $baseDirectory = Split-Path -Parent $resolvedFile
    return [ordered]@{
        id = [string]$pipeline.id
        organization = [string]$pipeline.organization
        project = [string]$pipeline.project
        definitionId = [int]$pipeline.definitionId
        definitionName = [string]$pipeline.definitionName
        branch = [string]$pipeline.branch
        reason = [string]$pipeline.reason
        visibility = [string]$pipeline.visibility
        pipelinesFile = $resolvedFile
        baseDirectory = $baseDirectory
        dataDirectory = [IO.Path]::GetFullPath((Join-Path $baseDirectory ([string]$pipeline.dataPath)))
        allPipelines = @($registry.pipelines)
    }
}

function Test-PathUnder([string]$Path, [string]$Root) {
    $fullPath = [IO.Path]::GetFullPath($Path).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    $fullRoot = [IO.Path]::GetFullPath($Root).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    return $fullPath.StartsWith($fullRoot, [StringComparison]::OrdinalIgnoreCase)
}

# The public repository must never hold non-public pipeline definitions or data. A private repository
# that includes this one as a submodule keeps its own pipelines.json and data outside the submodule.
function Assert-TelemetryPipelineLocation {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]$Pipeline,
        [Parameter(Mandatory)][string]$PublicRoot,
        [string[]]$OutputPaths = @()
    )

    if (Test-PathUnder $Pipeline.pipelinesFile $PublicRoot) {
        $nonPublic = @($Pipeline.allPipelines | Where-Object { $_.visibility -ne 'public' })
        if ($nonPublic.Count -gt 0) {
            throw "$($Pipeline.pipelinesFile) is in the public repository but defines non-public pipelines ($(@($nonPublic | ForEach-Object { $_.id }) -join ', ')). Keep them in a private repository's pipelines.json."
        }
    }

    if ($Pipeline.visibility -ne 'public') {
        foreach ($path in @($Pipeline.dataDirectory) + @($OutputPaths)) {
            if ($path -and (Test-PathUnder $path $PublicRoot)) {
                throw "Pipeline '$($Pipeline.id)' is $($Pipeline.visibility), but $path is inside the public repository ($PublicRoot)."
            }
        }
    }
}

function Get-EnvironmentFields($Job) {
    if (-not $Job.Contains('resourceUsage') -or $Job.resourceUsage -isnot [Collections.IDictionary]) {
        return $null
    }

    $fields = [ordered]@{}
    $any = $false
    foreach ($name in $script:EnvironmentFields) {
        $value = if ($Job.resourceUsage.Contains($name)) { $Job.resourceUsage[$name] } else { $null }
        $fields[$name] = $value
        if ($null -ne $value) {
            $any = $true
        }
    }

    if ($any) {
        return $fields
    }
    return $null
}

function Get-BuildDetailPath($Build) {
    $time = ([DateTimeOffset]$Build.queueTime).ToUniversalTime()
    return 'builds/{0:yyyy}/{0:MM}/{1}.json' -f $time, $Build.buildId
}

function ConvertTo-UtcTicks([string]$Value) {
    return [DateTimeOffset]::Parse($Value, [Globalization.CultureInfo]::InvariantCulture).UtcTicks
}

function ConvertFrom-UtcTicks([long]$Ticks) {
    return [DateTimeOffset]::new($Ticks, [TimeSpan]::Zero).ToString('o')
}

# One JSON object whose listed array properties are written one compact item per line, so the files
# stay compact while diffs show which build or job changed.
function Format-StoreDocument($Document, [string[]]$LineArrays) {
    $lines = [Collections.Generic.List[string]]::new()
    $lines.Add('{')
    $keys = @($Document.Keys)
    for ($index = 0; $index -lt $keys.Count; $index++) {
        $key = [string]$keys[$index]
        $comma = if ($index -lt $keys.Count - 1) { ',' } else { '' }
        $name = ConvertTo-StoreJson $key
        $items = @($Document[$key])
        if ($LineArrays -contains $key -and $items.Count -gt 0) {
            $lines.Add("  ${name}: [")
            for ($item = 0; $item -lt $items.Count; $item++) {
                $itemComma = if ($item -lt $items.Count - 1) { ',' } else { '' }
                $lines.Add('    ' + (ConvertTo-StoreJson $items[$item]) + $itemComma)
            }
            $lines.Add("  ]$comma")
        } else {
            $lines.Add("  ${name}: $(ConvertTo-StoreJson $Document[$key])$comma")
        }
    }
    $lines.Add('}')
    return ($lines -join "`n") + "`n"
}

function Format-PrettyArray($Items) {
    return (ConvertTo-Json -InputObject @($Items) -Depth 100) + "`n"
}

function ConvertTo-BuildDetailDocument($Build) {
    $taskNames = [Collections.Generic.List[string]]::new()
    $taskNameIndex = @{}
    $jobs = [Collections.Generic.List[object]]::new()
    foreach ($job in @($Build.jobs)) {
        $jobStartTicks = ConvertTo-UtcTicks $job.startTime
        $tasks = [Collections.Generic.List[object]]::new()
        foreach ($task in @($job.tasks)) {
            $name = [string]$task.name
            if (-not $taskNameIndex.ContainsKey($name)) {
                $taskNameIndex[$name] = $taskNames.Count
                $taskNames.Add($name)
            }
            $startTicks = ConvertTo-UtcTicks $task.startTime
            # [name index, result, start offset from the job start, duration] in 100 ns ticks, plus the
            # collector's rounded minutes, which cannot be recomputed exactly from the ticks.
            $tasks.Add(@(
                $taskNameIndex[$name],
                $task.result,
                ($startTicks - $jobStartTicks),
                ((ConvertTo-UtcTicks $task.finishTime) - $startTicks),
                $task.durationMinutes))
        }

        $entry = [ordered]@{
            jobName = [string]$job.jobName
            tasks = $tasks.ToArray()
        }
        foreach ($key in @($job.Keys)) {
            if ($key -eq 'tasks' -or $key -eq 'jobName') {
                continue
            }
            if ($script:DetailJobFields -contains $key -or -not (Test-ScalarValue $job[$key])) {
                $entry[$key] = $job[$key]
            }
        }
        $jobs.Add($entry)
    }

    return [ordered]@{
        schemaVersion = $script:StoreSchemaVersion
        buildId = $Build.buildId
        taskNames = $taskNames.ToArray()
        jobs = $jobs.ToArray()
    }
}

function ConvertTo-IndexBuild($Build, [string]$DetailPath, [Collections.Generic.List[object]]$Environments, [hashtable]$EnvironmentIndex) {
    $entry = [ordered]@{}
    foreach ($key in @($Build.Keys)) {
        if ($key -ne 'jobs') {
            $entry[$key] = $Build[$key]
        }
    }
    $entry.detail = $DetailPath
    $entry.jobs = @(foreach ($job in @($Build.jobs)) {
        $summary = [ordered]@{}
        foreach ($key in @($job.Keys)) {
            if ($script:DetailJobFields -notcontains $key -and (Test-ScalarValue $job[$key])) {
                $summary[$key] = $job[$key]
            }
        }
        $fields = Get-EnvironmentFields $job
        if ($null -ne $fields) {
            $environmentKey = ConvertTo-StoreJson $fields
            if (-not $EnvironmentIndex.ContainsKey($environmentKey)) {
                $EnvironmentIndex[$environmentKey] = $Environments.Count
                $Environments.Add($fields)
            }
            $summary.environment = $EnvironmentIndex[$environmentKey]
        }
        $summary
    })
    return $entry
}

function Read-JsonFile([string]$Path) {
    return Get-Content -Raw -LiteralPath $Path | ConvertFrom-Json -AsHashtable -DateKind String
}

function Read-TelemetryStore {
    [CmdletBinding()]
    param([Parameter(Mandatory)][string]$DataDirectory)

    $indexPath = Join-Path $DataDirectory 'index.json'
    if (-not (Test-Path -LiteralPath $indexPath)) {
        return $null
    }

    $index = Read-JsonFile $indexPath
    $builds = @(foreach ($build in @($index.builds)) {
        $detailPath = Join-Path $DataDirectory ([string]$build.detail)
        if (-not (Test-Path -LiteralPath $detailPath)) {
            throw "Build $($build.buildId) refers to missing detail file $detailPath."
        }
        $detail = Read-JsonFile $detailPath
        if ([string]$detail.buildId -ne [string]$build.buildId) {
            throw "$detailPath holds build $($detail.buildId), not $($build.buildId)."
        }
        $detailJobs = @{}
        foreach ($detailJob in @($detail.jobs)) {
            $detailJobs[[string]$detailJob.jobName] = $detailJob
        }
        $taskNames = @($detail.taskNames)

        $build.Remove('detail')
        foreach ($job in @($build.jobs)) {
            $job.Remove('environment')
            $detailJob = $detailJobs[[string]$job.jobName]
            if ($null -eq $detailJob) {
                throw "$detailPath has no details for job $($job.jobName)."
            }
            $jobStartTicks = ConvertTo-UtcTicks $job.startTime
            $job.tasks = @(foreach ($task in @($detailJob.tasks)) {
                $startTicks = $jobStartTicks + [long]$task[2]
                [ordered]@{
                    name = [string]$taskNames[[int]$task[0]]
                    result = $task[1]
                    startTime = ConvertFrom-UtcTicks $startTicks
                    finishTime = ConvertFrom-UtcTicks ($startTicks + [long]$task[3])
                    durationMinutes = $task[4]
                }
            })
            foreach ($key in @($detailJob.Keys)) {
                if ($key -ne 'jobName' -and $key -ne 'tasks') {
                    $job[$key] = $detailJob[$key]
                }
            }
        }
        $build
    })

    $signalsPath = Join-Path $DataDirectory 'signals.json'
    $investigationsPath = Join-Path $DataDirectory 'investigations.json'
    return @{
        generatedAt = [string]$index.generatedAt
        pipeline = $index.pipeline
        builds = $builds
        signals = if (Test-Path -LiteralPath $signalsPath) { @(Read-JsonFile $signalsPath) } else { @() }
        investigations = if (Test-Path -LiteralPath $investigationsPath) { @(Read-JsonFile $investigationsPath) } else { @() }
    }
}

# Writes only files whose content changed and removes build files that no build refers to. generatedAt
# records when the data last changed, so a run that collects nothing new leaves every file untouched.
function Write-TelemetryStore {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$DataDirectory,
        [Parameter(Mandatory)]$Pipeline,
        [Parameter(Mandatory)][AllowEmptyCollection()][object[]]$Builds,
        [Parameter(Mandatory)][AllowEmptyCollection()][object[]]$Signals,
        [Parameter(Mandatory)][AllowEmptyCollection()][object[]]$Investigations,
        # The timestamp recorded when any file changes. Defaults to now.
        [string]$GeneratedAt
    )

    $files = [ordered]@{}
    $environments = [Collections.Generic.List[object]]::new()
    $environmentIndex = @{}
    $indexBuilds = @(foreach ($build in @($Builds | Sort-Object { $_.finishTime }, { [long]$_.buildId })) {
        $detailPath = Get-BuildDetailPath $build
        if ($files.Contains($detailPath)) {
            throw "Build $($build.buildId) appears more than once."
        }
        $files[$detailPath] = Format-StoreDocument (ConvertTo-BuildDetailDocument $build) @('jobs')
        ConvertTo-IndexBuild $build $detailPath $environments $environmentIndex
    })
    $files['signals.json'] = Format-PrettyArray $Signals
    $files['investigations.json'] = Format-PrettyArray $Investigations

    $indexPath = Join-Path $DataDirectory 'index.json'
    $formatIndex = {
        param([string]$Timestamp)
        Format-StoreDocument ([ordered]@{
            schemaVersion = $script:StoreSchemaVersion
            generatedAt = $Timestamp
            pipeline = $Pipeline
            environments = $environments.ToArray()
            builds = $indexBuilds
        }) @('environments', 'builds')
    }

    $existingContent = @{}
    $changed = [Collections.Generic.List[string]]::new()
    foreach ($relativePath in @($files.Keys) + @('index.json')) {
        $path = Join-Path $DataDirectory $relativePath
        # Checkouts with core.autocrlf have CRLF line endings; git normalizes them, so they are not changes.
        $existingContent[$relativePath] = if (Test-Path -LiteralPath $path) {
            [IO.File]::ReadAllText($path, $script:Utf8NoBom).Replace("`r`n", "`n")
        } else {
            $null
        }
    }
    foreach ($relativePath in @($files.Keys)) {
        if ($existingContent[$relativePath] -cne $files[$relativePath]) {
            $changed.Add($relativePath)
        }
    }

    $buildsRoot = Join-Path $DataDirectory 'builds'
    $orphans = @()
    if (Test-Path -LiteralPath $buildsRoot) {
        $orphans = @(Get-ChildItem -LiteralPath $buildsRoot -Recurse -File -Filter '*.json' | Where-Object {
            $relative = [IO.Path]::GetRelativePath($DataDirectory, $_.FullName).Replace('\', '/')
            -not $files.Contains($relative)
        })
    }

    $previousGeneratedAt = $null
    if ($existingContent['index.json']) {
        $previousGeneratedAt = [string]($existingContent['index.json'] | ConvertFrom-Json -AsHashtable -DateKind String).generatedAt
    }
    $indexContent = if ($previousGeneratedAt) { & $formatIndex $previousGeneratedAt } else { $null }
    $resultGeneratedAt = $previousGeneratedAt
    if ($changed.Count -gt 0 -or $orphans.Count -gt 0 -or $null -eq $indexContent -or $existingContent['index.json'] -cne $indexContent) {
        $resultGeneratedAt = if ($GeneratedAt) { $GeneratedAt } else { [DateTimeOffset]::UtcNow.ToString('o') }
        $files['index.json'] = & $formatIndex $resultGeneratedAt
        $changed.Add('index.json')
    }

    foreach ($relativePath in $changed) {
        $path = Join-Path $DataDirectory $relativePath
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $path) | Out-Null
        [IO.File]::WriteAllText($path, $files[$relativePath], $script:Utf8NoBom)
    }
    foreach ($orphan in $orphans) {
        Remove-Item -LiteralPath $orphan.FullName
    }
    if (Test-Path -LiteralPath $buildsRoot) {
        Get-ChildItem -LiteralPath $buildsRoot -Recurse -Directory |
            Sort-Object { $_.FullName.Length } -Descending |
            Where-Object { -not (Get-ChildItem -LiteralPath $_.FullName -Force) } |
            Remove-Item
    }

    return [pscustomobject]@{
        GeneratedAt = $resultGeneratedAt
        ChangedFiles = @($changed)
        RemovedFiles = @($orphans | ForEach-Object { [IO.Path]::GetRelativePath($DataDirectory, $_.FullName).Replace('\', '/') })
        Environments = $environments.Count
    }
}

Export-ModuleMember -Function Get-TelemetryPipeline, Assert-TelemetryPipelineLocation, Read-TelemetryStore, Write-TelemetryStore, Get-BuildDetailPath

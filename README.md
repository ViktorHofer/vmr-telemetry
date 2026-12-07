<div align="center">

# VMR build-time dashboard

**Build-duration trends and variance investigations for scheduled `dotnet/dotnet` VMR builds.**

[![Open the live dashboard](https://img.shields.io/badge/Open_live_dashboard-0969DA?style=for-the-badge&logo=githubpages&logoColor=white)](https://viktorhofer.github.io/vmr-telemetry/)

[![Data refresh](https://img.shields.io/badge/data_refresh-daily-2EA44F?style=flat-square)](https://viktorhofer.github.io/vmr-telemetry/data.js)
[![Pipeline source](https://img.shields.io/badge/source-Azure_DevOps-0078D4?style=flat-square&logo=azuredevops&logoColor=white)](https://dev.azure.com/dnceng-public/public/_build?definitionId=278&_a=summary)

</div>

## Live dashboard

Explore the [live VMR build-time dashboard](https://viktorhofer.github.io/vmr-telemetry/). The default view selects the `Windows_x64` job and the `Build task` metric.

To open a specific view, pass a job and metric in the query string:

- Whole-job duration: `?job=<job-name>&metric=durationMinutes`
- Build-task duration: `?job=<job-name>&metric=buildMinutes`
- Dashboard section: `?tab=resources`, `?tab=optimization`, or `?tab=variance` (`selected` is the default)

For local use, serve this repository with a static web server and open `index.html`.

## What it shows

- Job and Build-task duration trends
- Variance signals against the rolling baseline, with automatic triage (persistence, repository pattern, recommended next step)
- Optimization opportunities: longest jobs (Build versus other-task time), the repository that most often dominates the critical path, and per-job critical-path timelines with parallelism
- A time-range selector (last 7, 14, 30, 60 or 90 days, or all data; default 30 days) that filters every section. The selection is stored in the URL as `?days=7` (or `?days=all`). The range ends at the newest build. Signal baselines and the chart's 28-run median always use the full history.
- Agents with repeated variance signals
- Retained investigations for explained regressions
- Per-point build and agent details on hover
- URL-selectable jobs, builds, metrics, and tabs for shareable views

## Data source

The dashboard reads the canonical accumulated dataset from [`data.js`](data.js). Its data comes from scheduled `refs/heads/main` builds in the public Azure DevOps [`dotnet-unified-build` pipeline (definition 278)](https://dev.azure.com/dnceng-public/public/_build?definitionId=278&_a=summary).

Each passing job also records `agentName` and, while the BuildLogs artifact is retained (about four weeks), a `repoTimeline`. The timeline comes from the root orchestration binlog (`artifacts/log/Release/Build.binlog`). It holds the wall-clock `RepoBuild` interval for each repository and the critical path, which follows `RepositoryReference` edges back from the repository that finished last. [`tools/RepoTimeline.cs`](tools/RepoTimeline.cs) extracts it. The collector downloads only that file from the artifact.

Jobs built with the VMR resource monitor (`eng/resource-monitor`, enabled in CI with `resourceMonitor`) also publish `artifacts/log/Release/resource-usage.jsonl`, sampled every 15 seconds. The collector downloads it alongside the binlog. `tools/RepoTimeline.cs` summarizes it into the job's `resourceUsage`:

- Job-level fields cover CPU utilization, saturation, oversubscription, I/O wait and steal; memory, swap traffic and major faults; disk throughput, queueing and free space; Linux PSI and cgroup throttling; and the CPU minutes of the shared compiler server, unattributed processes, and other processes.
- Resource monitor v2 adds, where the platform reports them: machine identity (`cpuModel`, `processArch`, `cpuLimitCores`, `container`, `filesystem`, `image`); Windows commit charge (`commitPeakGB`, `commitLimitGB`); macOS memory pressure (`memPressurePeakLevel` 1 normal, 2 warning, 4 critical; `memPressureWarnPct`; `memCompressedPeakGB`); network traffic (`netRxGB`, `netTxGB`); `processStarts`; and Windows build Job Object totals (`buildCpuMinutes`, `buildUnattributedCpuMinutes`, `buildProcessStarts`, `buildCommitPeakGB`, `buildReadGB`, `buildWriteGB`). With build Job Object totals, `unattributedCpuMinutes` excludes Job Object CPU (`buildUnattributedCpuMinutes` and the groups' `jobCpuMinutes`), so it is only busy CPU outside any sampled or accounted process; without them it is the monitor's busy CPU not seen in a sampled process. `monitorVersion` is the JSONL schema version.
- `majorFaultsKind` labels what `majorFaults` counts: `major-faults` on Linux, `hard-faults` on Windows (including file-backed reads), `page-ins` on macOS. Compare faults only between runs of the same job.
- `groups` retains aggregate CPU minutes, peak memory, active time, process starts, and I/O totals for repositories and shared process groups. On Windows, `jobCpuMinutes` is the repository's Job Object CPU, which also counts processes that started and exited between samples. `externalProcesses` lists the processes outside the build with the most CPU minutes (monitor v2) or the highest peak cores. `compilerServers` lists each compiler server instance with its toolset path relative to the VMR, the repository that owns the toolset (for example roslyn's bootstrap compiler), CPU minutes, peak memory, and the repositories with the largest estimated share.
- `repos` has one entry per repository covering its `RepoBuild` window: CPU minutes (`jobCpuMinutes` on Windows), its estimated `compilerServerCpuMinutes`, `soloPct` (the share of the window with no other repository building), peak memory, I/O and network, average machine utilization, `otherCores` used by concurrent work, Linux CPU PSI, and the top `contenders` by cores.

`resourceUsage` is `null` for jobs whose artifact has no samples, such as builds from before the monitor existed. Binlog timestamps use the agent's local clock (UTC on Linux and Windows, Pacific time on macOS). The extractor aligns them to the UTC samples by rounding the difference to 15 minutes. `schemaVersion` is the extractor's output version; the collector re-extracts retained runs from older versions.

Per-repository CPU excludes the shared compiler server (`_compiler-server`), which runs most C# compilation. The extractor estimates each repository's share of it in every sample: a compiler server running from a repository's own toolset (`src/<repo>/`) goes to that repository while it builds, and the rest is split among the repositories building at the time in proportion to their own CPU. The estimate is exact while a repository builds alone (see `soloPct`). That share counts as the repository's work in `compilerServerCpuMinutes` and is excluded from its `otherCores` and its `_compiler-server` contender. On Windows, per-repository Job Objects count short-lived processes; the build Job Object's remaining short-lived processes appear as the `_build-unattributed` contender, and busy CPU outside any sampled process as `_unattributed`. Compare a repository's CPU only with the same job in other runs.

The trend panel shows resource history, process-group attribution, compiler servers, and top external processes for its selected job. The separate **Resource pressure across jobs** section shows range coverage and the latest pressure state for every monitored job. Repository critical-path tooltips include resource use, the compiler share, and concurrent contenders. The raw 15-second samples are not embedded in `data.js`; the extractor reads the complete JSONL and retains the aggregates useful for cross-run comparison and causality analysis.

## Updating the data

1. Start from the latest repository worktree so the existing `data.js` is present.
2. Run `.\collect.ps1` incrementally, without `-RefreshAll`. Timelines are attached for new builds and builds from the last 7 days. Use `-BackfillRepoTimelines` once to fill every retained build. Use `-SkipRepoTimelines` to skip binlog and resource-usage downloads.
3. Confirm that prior retained build history and investigations remain in `data.js`.
4. Review the dashboard, then commit and push the data update to this repository.

Do not regenerate, truncate, or replace the existing dataset before collecting new builds.

The only history the collector removes is for jobs deleted from the pipeline. A job missing from all of the 7 most recent fully succeeded builds is treated as removed. Its records are dropped from every build, along with its signals and investigations. Failed and partially succeeded builds are ignored for this check because they can omit jobs.

## Triaging variance signals

Each signal records these triage fields:

- `persistence`: `pending` until a later passing run exists. Otherwise `sustained` when the next run, or the median of the next three runs, still exceeds the frozen threshold, and `transient` when they do not.
- `repoComparison`: compares the critical path with the baseline timelines and copies the critical path in the investigation shape (`repository`, `selectedMinutes`, `baselineMinutes`, `impactMinutes`). Its `pattern` is one of:
  - `uniform`: unrelated repositories slowed by a comparable factor.
  - `localized`: the dominant critical-path repository slowed and the others did not.
  - `mixed`: neither of the above clearly applies.
  - `outside-repo-builds`: the critical path does not explain the Build-task increase.
  - Or a reason the comparison could not be made.
- `repoComparison.resourceEvidence`: compares the dominant repository's `resourceUsage.repos` entry with the same job's baseline runs extracted with the same `schemaVersion`. Its work measure, recorded in `cpuMeasure`, is the repository's CPU plus its estimated compiler server share; it uses Job Object CPU (`jobCpuMinutes`) when the selected run and at least three baseline runs have it. Its `verdict` is one of:
  - `repo-work`: the repository used at least 15% more CPU, enough to explain at least half of its wall-clock growth. Its own work grew.
  - `contention`: its CPU stayed within 10% while the rest of the agent used at least max(1, 15% of cores) more cores. `increasedContenders` names the groups that grew.
  - `waiting`: its CPU stayed flat without more contention. Look for I/O, network, or serialization waits.
  - `mixed`: CPU grew, but too little to explain the slowdown.
  - `no-resource-data`: the selected job has no resource entry for the repository. `insufficient-resource-baseline`: fewer than three baseline runs have one.
- `analysisRecommendation`: the next step:
  - `pipeline-tasks`: the movement is outside the Build task.
  - `transient-skip`: a one-off spike.
  - `await-next-run`: wait for a follow-up run.
  - `machine-wide`: a uniform slowdown. Report it as agent or shared-resource contention, not a repository regression.
  - `resource-contention`: a `localized`, `mixed`, or under-compared slowdown whose resource verdict is `contention`. Report it as contention from `increasedContenders` or the agent, not a regression of the dominant repository.
  - `inner-binlog`: the slowdown is `localized`, `mixed`, or has too few parallel repositories to compare, and resource data does not show contention. Compare the dominant repository's inner binlog work with a baseline. A `repo-work` verdict supports, but does not replace, that comparison. Only this step can establish repository-owned causality.
  - `root-binlog-review`: review the root binlog manually.

Reserve deep inner-binlog analysis for `inner-binlog` signals.

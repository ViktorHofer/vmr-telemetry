<div align="center">

# VMR build-time dashboard

**Build-duration trends and variance investigations for scheduled, rolling and explicitly included equivalent `dotnet/dotnet` VMR builds.**

[![Open the live dashboard](https://img.shields.io/badge/Open_live_dashboard-0969DA?style=for-the-badge&logo=githubpages&logoColor=white)](https://viktorhofer.github.io/vmr-telemetry/)

[![Data refresh](https://img.shields.io/badge/data_refresh-daily-2EA44F?style=flat-square)](https://viktorhofer.github.io/vmr-telemetry/data/main/index.json)
[![Pipeline source](https://img.shields.io/badge/source-Azure_DevOps-0078D4?style=flat-square&logo=azuredevops&logoColor=white)](https://dev.azure.com/dnceng-public/public/_build?definitionId=278&_a=summary)

</div>

## Live dashboard

Explore the [live VMR build-time dashboard](https://viktorhofer.github.io/vmr-telemetry/). The default view selects the `Windows_x64` job and the `Build task` metric.

To open a specific view, pass a job and metric in the query string:

- Whole-job duration: `?job=<job-name>&metric=durationMinutes`
- Build-task duration: `?job=<job-name>&metric=buildMinutes`
- Dashboard section: `?tab=resources`, `?tab=optimization`, `?tab=variance`, or `?tab=compare` (`selected` is the default)
- Build comparison: `?tab=compare&compare=<buildId>&base=<buildId>`
- Branch: `?branch=<name>`, one of the pipeline's branches in `pipelines.json` (for example `?branch=release/10.0.1xx`). Without it, the dashboard shows the pipeline's `defaultBranch`. The **Branch** picker at the top switches branches; it keeps the job, metric, time range and tab, and drops build selections, which belong to one branch's series.
- Pipeline: `?pipeline=<id>` from `pipelines.json`, when a registry lists more than one. Each site normally registers one pipeline, so the dashboard has no pipeline picker.

For local use, run `dotnet tools/serve.cs` and open http://localhost:8080/ (`--port <port>` changes the port). It serves `site/` together with `pipelines.json` and each branch's data directory, the same layout as the published site. The dashboard fetches its data files, so opening `site/index.html` from `file://` does not work.

## Repository layout

- [`site/`](site): the static dashboard (`index.html`, `styles.css`, `favicon.svg`, `dashboard.js`, `data-loader.js`, and `comparison.js`).
- [`pipelines.json`](pipelines.json) and [`data/`](data): the pipeline registry and the telemetry data.
- [`tools/`](tools): C# [file-based apps](https://learn.microsoft.com/dotnet/core/sdk/file-based-apps) that run with `dotnet tools/<name>.cs` and need no project file. `collect.cs` collects the data, `check-data.cs` validates it, `RepoTimeline.cs` extracts binlogs and resource usage for the collector, and `serve.cs` serves the dashboard locally. They share code from `tools/shared/` through `#:include`, which needs the .NET SDK 10.0.300 or later. `RepoTimeline.cs` targets `net10.0`, so it also needs the .NET 10 runtime: .NET 11 changed `Math.Round(double, digits)` midpoint results, and pinning keeps extracted values comparable across SDKs. The collector also runs `site/comparison.js` with Node.js.
- [`.github/workflows/pages.yml`](.github/workflows/pages.yml): on every push to `main`, publishes `site/` with `pipelines.json` and `data/` next to it to GitHub Pages, so the dashboard URLs match the local server's.

## What it shows

- Job and Build-task duration trends
- Variance signals against the rolling baseline, with automatic triage (persistence, repository pattern, recommended next step), plotted on an impact timeline (color by persistence, next step or repo pattern; click a point to open the job)
- Optimization opportunities: a summary of the most frequent last job with its resource-data coverage and the largest non-Build overhead with its largest task; an interactive longest-jobs chart (median job time stacked by step category with a p10-p90 whisker, sortable by build, non-build, setup, test, spread or last-to-finish count; click a bar to open Job insights); the repository that most often dominates the critical path (click to highlight it across jobs); and an interactive per-job critical-path chart on a shared minute scale with a repositories-building strip and an expandable latest-run timeline
- Resource pressure across jobs, including a metric-switchable chart of recurring external processes aggregated across monitored runs. Build-owned MSBuild processes stay in run attribution rather than external contenders. External contenders are evidence of shared-agent work to correlate with slow runs, not proof that they caused a regression.
- The latest pipeline-wall summary sparkline opens a larger timeline without occupying permanent dashboard space. Selecting a build shows its result, pass rate and signals, with a shortcut to compare it against the preceding passing build.
- A time-range selector (last 7, 14, 30, 60 or 90 days, or all data; default 14 days) that filters every section. The selection is stored in the URL as `?days=7` (or `?days=all`). The range ends at the newest build. Signal baselines and the chart's 28-run median always use the full history.
- Initial, branch, time-range and comparison data loads show a blocking loading screen so stale controls cannot be used while the dashboard is updating.
- Noise bands: each point's p10-p90 range over the job's 14 previous passing runs is shaded in the trend chart. The **Compare builds** tab marks whole-job, Build-task and critical-path segment times against their bands, and the **Variance & investigations** tab plots every job's band (whole job, Build task or repo wall; minutes or % of median).
- Repository timeline on **Job insights**: a lane per repository for the selected build, with critical-path repositories colored and a critical-path lane on top. Hovering shows which repositories were building at that minute. Clicking a repository lists what built in parallel with it (start, end and overlap), how long it built alone and its resource details; Escape or Close clears the selection.
- Underused critical-path windows: stretches where only one critical-path repository was building and machine CPU stayed at or below 30%. They are hatched in red on the timeline's critical-path lane; clicking one shows the repository's binlog tasks that overlapped it most. The **Optimization** tab sums the overlapping tasks across jobs and shows each job's windows on its repo-wall timeline.
- **Compare builds**: per-job wall-time, critical-path segment and resource deltas between two collected builds, marked against the noise bands, shown as charts: a slower/noise/faster summary bar (click to filter), each job's and critical-path segment's bar from its band median to the selected time over the shaded band with a baseline marker (hover for details, click to open the job), and repository CPU deltas stacked by repository with peak memory and CPU busy dumbbells. Each chart keeps its table under **Table**, and **Copy markdown** copies the report. Comparing a build with itself shows a notice instead, because the slower/faster marks compare the selected build with its noise band, not with the baseline
- Agents with repeated variance signals
- Retained investigations for explained regressions, as cards with wall/Build/critical-path deltas, a per-repository waterfall and the full analysis under **Details**
- Per-point build and agent details on hover
- Compact **?** help beside technical headings and resource metrics, available on hover, keyboard focus or tap (Escape dismisses). Help explains critical paths, CPU utilization versus contention, memory pressure, noise bands and heuristic thresholds without expanding the dashboard. Favor shorter comparable build times, not a universal CPU or memory percentage; high utilization alone is not a fault.
- Each build's reason (Scheduled, Rolling, Manual or PR) in the build pickers and trend tooltips, because rolling and scheduled runs of a branch share one series
- URL-selectable branches, jobs, builds, metrics, and tabs for shareable views

## Data source

The canonical accumulated dataset is the [`data/main`](data/main) directory. Its data comes from scheduled and rolling (`individualCI` and `batchedCI`) `refs/heads/main` builds in the public Azure DevOps [`dotnet-unified-build` pipeline (definition 278)](https://dev.azure.com/dnceng-public/public/_build?definitionId=278&_a=summary), plus explicitly requested completed `main` builds that use the equivalent job matrix. The public pipeline runs only scheduled and manual builds of `main`; release branches build in the internal pipeline (see [Private pipelines](#private-pipelines)).

### Data layout

[`pipelines.json`](pipelines.json) registers each collected pipeline: its id, `displayName`, Azure DevOps `organization`, `project`, `definitionId`, `definitionName`, `visibility`, the collected build `reasons` (Azure DevOps reason names such as `schedule`, `individualCI` and `batchedCI`), `branches`, and `defaultBranch`. Each branch has a `name` (such as `main` or `release/10.0.1xx`, without `refs/heads/`), a `dataPath` relative to the registry, and optionally its own `reasons`. `defaultPipeline` names the pipeline the dashboard and collector use without `?pipeline=` or `--pipeline`, and `defaultBranch` the branch the dashboard shows without `?branch=`.

Each branch is a separate series with its own data directory, baselines, signals, investigations and job pruning; its scheduled and rolling builds share that series. Every build records its Azure DevOps `reason`. Builds are grouped by the UTC month of their queue time, so a branch's data grows by month rather than in one file. Each branch's data directory holds:

- `index.json`: the manifest (`schemaVersion` 2): the pipeline with the branch ref and collected reasons, the sorted names of every collected job, and one entry per month with its `path`, number of `builds`, `minBuildId` and `maxBuildId`, and `firstFinish` and `lastFinish`. It is small and loads first.
- `builds/<yyyy>/<mm>/index.json`: the month's machine/image fingerprints (`environments`) and its builds, sorted by finish time, with their jobs' whole-job and Build-task times, result, agent, and fingerprint id. Each build names its `detail` file. A build queued late in a month can finish after the first builds of the next month, so readers that combine months sort them again.
- `builds/<yyyy>/<mm>/signals.json` and `investigations.json`: the variance signals and retained investigations of the month's builds.
- `builds/<yyyy>/<mm>/<buildId>.json`: one file per build with each job's pipeline-task times (`tasks`, keyed by the build's `taskNames`), `repoTimeline`, `resourceUsage`, and `criticalPathInsights`.

The dashboard ([`site/data-loader.js`](site/data-loader.js)) loads the manifest, then only the months the current view needs: the months of the selected time range plus earlier months until each job has the runs behind its noise band and 28-run median, and for **Compare builds** the months of the compared builds and their noise history. The compare pickers list the loaded builds and a **Load** option for each older month. Within those months it fetches only the build files that the view reads (the builds in the selected time range and the baseline runs it compares them with, a compared build, or a resource build) and caches them. Data in a build file is not duplicated in the month index. The collector rewrites only files whose content changed, so a daily refresh changes the manifest, the current month's index, signals and investigations, and the new or re-extracted build files. There is no retention policy: history stays in git and is loaded on demand. The collector reads the earlier single-file layout (`schemaVersion` 1, with top-level `signals.json` and `investigations.json`) and writes it back in the monthly layout.

Run `dotnet tools/check-data.cs` after changing data files. It validates the registry; checks that the manifest, month files and build files agree (no missing, orphaned, or duplicated builds or jobs; each build stored in its queue month and in finish-time order; month entries that match their builds; signals and investigations stored with their build's month; and fingerprints that match `resourceUsage`); and checks that the public repository contains only public pipelines and no internal Azure DevOps organization.

Each passing job also records `agentName` and, while the BuildLogs artifact is retained (about four weeks), a `repoTimeline`. The timeline comes from the root orchestration binlog (`artifacts/log/Release/Build.binlog`). It holds the wall-clock `RepoBuild` interval for each repository and the critical path, which follows `RepositoryReference` edges back from the repository that finished last. [`tools/RepoTimeline.cs`](tools/RepoTimeline.cs) extracts it. The collector downloads only that file from the artifact.

Jobs built with the VMR resource monitor (`eng/resource-monitor`, enabled in CI with `resourceMonitor`) also publish `artifacts/log/Release/resource-usage.jsonl`, sampled every 15 seconds. The collector downloads it alongside the binlog. `tools/RepoTimeline.cs` summarizes it into the job's `resourceUsage`:

- Job-level fields cover CPU utilization, saturation, oversubscription, I/O wait and steal; memory, swap traffic and major faults; disk throughput, queueing and free space; Linux PSI and cgroup throttling; and the CPU minutes of the shared compiler server, unattributed processes, and other processes.
- Resource monitor v2 adds, where the platform reports them: machine identity (`cpuModel`, `processArch`, `cpuLimitCores`, `container`, `filesystem`, `image`); Windows commit charge (`commitPeakGB`, `commitLimitGB`); macOS memory pressure (`memPressurePeakLevel` 1 normal, 2 warning, 4 critical; `memPressureWarnPct`; `memCompressedPeakGB`); network traffic (`netRxGB`, `netTxGB`); `processStarts`; and Windows build Job Object totals (`buildCpuMinutes`, `buildUnattributedCpuMinutes`, `buildProcessStarts`, `buildCommitPeakGB`, `buildReadGB`, `buildWriteGB`). With build Job Object totals, `unattributedCpuMinutes` excludes Job Object CPU (`buildUnattributedCpuMinutes` and the groups' `jobCpuMinutes`), so it is only busy CPU outside any sampled or accounted process; without them it is the monitor's busy CPU not seen in a sampled process. `monitorVersion` is the JSONL schema version.
- `majorFaultsKind` labels what `majorFaults` counts: `major-faults` on Linux, `hard-faults` on Windows (including file-backed reads), `page-ins` on macOS. Compare faults only between runs of the same job.
- Monitors that also read memory between samples (since dotnet/dotnet#11579) set `peakIntervalSeconds` (2). Their job and repository memory peaks (`memUsedPeakGB`, `memAvailableMinGB`, the groups' and repos' `peakMemoryGB`) include short spikes that 15-second samples miss, so these peaks can be higher than in earlier runs of the same job. The same monitors bucket CPU by process priority: `loweredPriorityPct` (job level, per group, per repo) is the share of priority-bucketed CPU that ran below normal priority on Windows or at positive nice on Unix (`priorityScale`). Source-only builds do not lower priority, so they report 0.
- `groups` retains aggregate CPU minutes, peak memory, active time, process starts, and I/O totals for repositories and shared process groups. On Windows, `jobCpuMinutes` is the repository's Job Object CPU, which also counts processes that started and exited between samples. MSBuild processes that older monitors reported under `_other` are moved to the build-owned `_msbuild` group and removed from `externalProcesses`; historical schema versions are repaired the same way by the dashboard. `externalProcesses` therefore lists only processes outside the build with the most CPU minutes (monitor v2) or the highest peak cores. `compilerServers` lists each compiler server instance with its toolset path relative to the VMR, the repository that owns the toolset (for example roslyn's bootstrap compiler), CPU minutes, peak memory, and the repositories with the largest estimated share.
- `repos` has one entry per repository covering its `RepoBuild` window: CPU minutes (`jobCpuMinutes` on Windows), its estimated `compilerServerCpuMinutes`, `soloPct` (the share of the window with no other repository building), peak memory, I/O and network, average machine utilization, `otherCores` used by concurrent work, Linux CPU PSI, and the top `contenders` by cores.

`resourceUsage` is `null` for jobs whose artifact has no samples, such as builds from before the monitor existed. Binlog timestamps use the agent's local clock (UTC on Linux and Windows, Pacific time on macOS). The extractor aligns them to the UTC samples by rounding the difference to 15 minutes. `schemaVersion` is the extractor's output version; the collector re-extracts retained runs from older versions.

Per-repository CPU excludes the shared compiler server (`_compiler-server`), which runs most C# compilation. The extractor estimates each repository's share of it in every sample: a compiler server running from a repository's own toolset (`src/<repo>/`) goes to that repository while it builds, and the rest is split among the repositories building at the time in proportion to their own CPU. The estimate is exact while a repository builds alone (see `soloPct`). That share counts as the repository's work in `compilerServerCpuMinutes` and is excluded from its `otherCores` and its `_compiler-server` contender. On Windows, per-repository Job Objects count short-lived processes; the build Job Object's remaining short-lived processes appear as the `_build-unattributed` contender, and busy CPU outside any sampled process as `_unattributed`. Compare a repository's CPU only with the same job in other runs.

The trend panel shows its selected job's resource details as grouped cards (CPU, memory, disk, scheduler/PSI, build job, machine) with pressure gauges, an interactive process-group attribution chart with a metric selector, compiler servers, top external processes, and per-metric resource-history sparklines (click a run to select that build). On the duration trend, a dashed point marks a change in the recorded machine/image fingerprint (`cpuModel`, `processArch`, `cpuLimitCores`, `image`, and `container`), with the transition shown in its tooltip. Agent names are excluded because they are pool slot labels, not hardware identities. The compiler server table numbers each server and runs a check on it. A warning badge marks a server whose toolset path is not normalized (for example `binfx/../bincore`, which gets its own pipe; see dotnet/roslyn#86732), and a server that ran alongside an earlier server for the same normalized toolset. The heading counts the flagged servers, and a summary gives their CPU and memory cost and the peak number of concurrent servers. A server restarted from the same path after the earlier one exited, or a concurrent server from a different toolset (such as wpf's toolset package), is labeled but not flagged. The separate **Resource pressure across jobs** section (Resources tab) shows KPI cards with coverage and CPU, memory, swap and I/O pressure distributions (click one to sort by it), a bubble chart of two selectable pressure metrics per job colored by platform, and a sortable job heatmap with platform filter chips; by default it shows the latest run of every monitored job, with the old table kept under **Table**; its build picker switches it to the jobs of one build (`resourceBuild` URL parameter). Clicking a job opens Job insights on that run. Repository critical-path tooltips include resource use, the compiler share, and concurrent contenders. The raw 15-second samples are not stored in the data files; the extractor reads the complete JSONL and retains the aggregates useful for cross-run comparison and causality analysis.

### Critical-path insights

Jobs with resource data also get `criticalPathInsights`, extracted by `tools/RepoTimeline.cs` from the same root binlog and samples (`schemaVersion` 1, separate from `resourceUsage.schemaVersion`):

- `underusedWindows` (with `cpuThresholdPct` and their total `underusedMinutes`): the longest (up to 8) windows of at least one minute where exactly one repository was building, that repository is on the critical path, and machine CPU busy stayed at or below 30%. A single busier sample is bridged if the window's average stays below the threshold. `startMinute` uses the same origin as `repoTimeline.repos`. When inner binlogs were analyzed, each window lists up to 5 `activities`: the repository's tasks (task, target, top project, longest Exec command) with the most minutes of overlap, and `untrackedMinutes` not covered by any task.
- `expensiveTasks`: the 10 task groups (task, target and repository; `MSBuild` and `CallTarget` excluded) with the most wall time, as a union of their intervals, across critical-path repositories that built for at least two minutes. Each has the average and peak machine CPU busy %, the peak machine memory used, and the repository's peak resident memory during the task's intervals (`cpuBusyAvgPct`, `cpuBusyPeakPct`, `memUsedPeakGB`, `repoRssPeakGB`). The dashboard does not show them, because a task's wall time does not tell how much it lengthened the critical path; their presence marks builds whose inner binlogs were analyzed.
- `innerBinlogs`: the repository binlogs analyzed, with their task count or an error.

The windows need only the root binlog and samples, so they are filled for every build whose timeline is extracted. Task attribution and `expensiveTasks` need each critical-path repository's own binlog (`artifacts/log/<config>/<repo>/*.binlog`, about 250 MB per job), so the collector downloads them only for the 3 newest builds; older builds have windows without `activities` and no `expensiveTasks`. Inner binlogs are processed six jobs at a time and deleted afterwards. Binlog timestamps are marked local but hold the agent's UTC clock on Linux and Windows, so the extractor treats them as UTC (`DateTime.SpecifyKind`) and applies the same 15-minute-rounded offset as the resource analysis.

### Noise bands

[`site/comparison.js`](site/comparison.js) computes a job's noise band from its last 14 passing collected runs of the branch (at least 5 are needed): median, p10 and p90 of the whole-job time, the Build task, the repository wall time and every repository segment. A value is slower or faster than normal only when it is outside p10-p90 and also at least 1 minute (0.5 minutes for a repository segment) from the median. The dashboard and the comparison command share this module.

Build comparisons also compare the recorded machine/image fingerprint for each job. A warning, per-job badge, filter, and details table identify jobs whose hardware or VM image differs between the baseline and selected builds. Those time and resource deltas remain visible, but should not be attributed to code without additional evidence. Older runs without resource-monitor v2 identity fields are reported as unavailable rather than assumed equivalent.

## Comparing builds

To compare any build of the pipeline definition with a baseline, for example a PR validation run (`/azp run dotnet-unified-build` on a `dotnet/dotnet` PR), run:

```powershell
dotnet tools/collect.cs --build-id <buildId> [--baseline-build-id <buildId>] [--output-directory <path>]
```

The build may be collected or not, and it may be a PR, manual or failed build. Without `--baseline-build-id`, the baseline is the latest collected build that did not fail and finished before the selected build (the latest such build for a build that is not collected). The comparison uses the data of the configured branch that the build targets (a PR build's target branch), or the default branch; `--branch <name>` overrides it. The command extracts repository timelines, resource usage and underused windows for builds that are not collected (root binlogs only). It writes `comparison-<id>-vs-<baselineId>.md` and `.json` to `comparisons/` (ignored by git) and prints the markdown, which is sized for a PR comment: a summary with 🔴 slower / 🟢 faster / ⚪ normal counts, a Mermaid bar chart and table of the jobs outside their noise band, and collapsible sections for all jobs, critical-path segments and resources. Noise bands come from the collected runs through the baseline. Comparison mode does not modify the data files.

Collected builds can also be compared without the collector:

```powershell
node site/comparison.js --data data/main --selected <buildId|build.json> --baseline <buildId|build.json> [--markdown out.md] [--json out.json]
```

## Updating the data

1. Start from the latest repository worktree so the existing data files are present.
2. Run `dotnet tools/collect.cs` incrementally, without `--refresh-all`. It collects every configured branch; `--branch <name>` collects only one. To retain a completed equivalent run outside the configured reasons, such as a manual build, pass `--include-build-id <buildId>` (repeatable); it is stored with the branch it ran on, which must be configured, and the normal successful-build or 95%-passing failed-build rule still applies. Timelines are attached for new builds and builds from the last 7 days. Use `--backfill-repo-timelines` once to fill every retained build. Use `--skip-repo-timelines` to skip binlog and resource-usage downloads. Inner repository binlogs are analyzed for the 3 newest builds; use `--skip-inner-binlogs` to skip them, or `--backfill-inner-binlogs` to analyze every retained build (about 12 GB of downloads per build). `--pipeline <id>` selects a pipeline other than the registry's default, and `--pipelines-file <path>` selects another registry.
3. Run `dotnet tools/check-data.cs`, and confirm that prior retained build history and investigations remain. To add or edit an investigation, edit `builds/<yyyy>/<mm>/investigations.json` in the month directory that holds the build (its queue month, the directory of its `detail` file); the collector preserves it.
4. Review the dashboard, then commit and push the data update to this repository.

Do not regenerate, truncate, or replace the existing dataset before collecting new builds.

The only history the collector removes is for jobs deleted from the pipeline. A job missing from all of the 7 most recent fully succeeded builds is treated as removed. Its records are dropped from every build, along with its signals and investigations. Failed and partially succeeded builds are ignored for this check because they can omit jobs.

## Private pipelines

Data from internal pipelines must never be committed to this public repository. To publish it, use a private repository that includes this one as a git submodule, so the dashboard and collector have a single source:

```text
private-repo/
  public/              # this repository as a submodule
  pipelines.json       # registry with the internal pipeline (and optionally the public one, with dataPath public/data/main)
  data/                # data for each internal pipeline branch, for example data/main
```

- In the private registry, set `visibility` to `internal` and list the branches with a `dataPath` in the private repository each, for example:

  ```json
  "reasons": ["schedule", "individualCI", "batchedCI"],
  "defaultBranch": "main",
  "branches": [
    { "name": "main", "dataPath": "data/main" },
    { "name": "release/11.0.2xx-preview", "dataPath": "data/release-11.0.2xx-preview" },
    { "name": "release/11.0.1xx", "dataPath": "data/release-11.0.1xx" },
    { "name": "release/10.0.4xx", "dataPath": "data/release-10.0.4xx" },
    { "name": "release/10.0.1xx", "dataPath": "data/release-10.0.1xx" }
  ]
  ```

  The private site is separate from the public one; it shows its registry's `defaultPipeline`, with a branch picker for the pipeline's branches. A branch without collected data shows a notice instead of the dashboard.
- Collect with `dotnet public/tools/collect.cs --pipelines-file pipelines.json --pipeline <id>`.
- Preview with `dotnet public/tools/serve.cs --registry pipelines.json`. To publish, copy the submodule's `site/` directory next to the private `pipelines.json` and the data directories, then serve that directory privately (the public repository's [Pages workflow](.github/workflows/pages.yml) shows the layout). The dashboard reads `pipelines.json` from its own directory and resolves each `dataPath` relative to it.
- Check with `dotnet public/tools/check-data.cs --pipelines pipelines.json`.

The collector and `tools/check-data.cs` reject a registry inside this repository that lists a non-public pipeline, and a non-public pipeline whose data (or, for the collector, comparison output) would be inside this repository. `tools/check-data.cs` also rejects public pipeline data that mentions the internal Azure DevOps organization. The collector reads Azure DevOps anonymously, so internal pipelines also need authenticated requests before they can be collected.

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

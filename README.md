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

For local use, serve this repository with a static web server and open `index.html`.

## What it shows

- Job and Build-task duration trends
- Variance signals against the rolling baseline, with automatic triage (persistence, repository pattern, recommended next step)
- Optimization opportunities: longest jobs (Build versus other-task time), the repository that most often dominates the critical path, and per-job critical-path timelines with parallelism
- A time-range selector (last 7, 14, 30, 60 or 90 days, or all data; default 30 days) that filters every section. The selection is stored in the URL as `?days=7` (or `?days=all`). The range ends at the newest build. Signal baselines and the chart's 28-run median always use the full history.
- Agents with repeated variance signals
- Retained investigations for explained regressions
- Per-point build and agent details on hover
- URL-selectable jobs and metrics for shareable views

## Data source

The dashboard reads the canonical accumulated dataset from [`data.js`](data.js). Its data comes from scheduled `refs/heads/main` builds in the public Azure DevOps [`dotnet-unified-build` pipeline (definition 278)](https://dev.azure.com/dnceng-public/public/_build?definitionId=278&_a=summary).

Each passing job also records `agentName` and, while the BuildLogs artifact is retained (about four weeks), a `repoTimeline`. The timeline comes from the root orchestration binlog (`artifacts/log/Release/Build.binlog`). It holds the wall-clock `RepoBuild` interval for each repository and the critical path, which follows `RepositoryReference` edges back from the repository that finished last. [`tools/RepoTimeline.cs`](tools/RepoTimeline.cs) extracts it. The collector downloads only that file from the artifact.

## Updating the data

1. Start from the latest repository worktree so the existing `data.js` is present.
2. Run `.\collect.ps1` incrementally, without `-RefreshAll`. Timelines are attached for new builds and builds from the last 7 days. Use `-BackfillRepoTimelines` once to fill every retained build. Use `-SkipRepoTimelines` to skip binlog downloads.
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
- `analysisRecommendation`: the next step:
  - `pipeline-tasks`: the movement is outside the Build task.
  - `transient-skip`: a one-off spike.
  - `await-next-run`: wait for a follow-up run.
  - `machine-wide`: a uniform slowdown. Report it as agent or shared-resource contention, not a repository regression.
  - `inner-binlog`: the slowdown is `localized`, `mixed`, or has too few parallel repositories to compare. Compare the dominant repository's inner binlog work with a baseline. Only this step can establish repository-owned causality.
  - `root-binlog-review`: review the root binlog manually.

Reserve deep inner-binlog analysis for `inner-binlog` signals.

// Build comparison and noise bands for the VMR build-time dashboard.
//
// The dashboard uses this as globalThis.vmrComparison. From the command line it compares two builds
// and writes a markdown report suitable for a PR comment plus the same comparison as JSON:
//
//   node site/comparison.js --data data/public/main --selected <build.json|buildId> --baseline <build.json|buildId>
//     [--markdown comparison.md] [--json comparison.json]
//
// --data is a telemetry data directory (see data-loader.js). A build is either the ID of a build in
// that directory or a JSON file holding one collector build record (tools/collect.cs --build-id writes
// these for builds that are not collected).
(function (root, factory) {
  const api = factory();
  root.vmrComparison = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
    if (typeof require === "function" && require.main === module) {
      process.exitCode = api.main(process.argv.slice(2));
    }
  }
})(globalThis, () => {
  // Each job's noise band covers its last NOISE_RUNS passing collected runs of the branch.
  const NOISE_RUNS = 14;
  const MIN_NOISE_RUNS = 5;
  // A value outside the p10-p90 band only counts as a change when it also differs from the band's
  // median by at least this much; very stable jobs otherwise flag sub-minute differences.
  const MIN_JOB_CHANGE_MINUTES = 1;
  const MIN_SEGMENT_CHANGE_MINUTES = 0.5;
  const RESULTS_URL = "https://dev.azure.com/dnceng-public/public/_build/results?buildId=";
  const REASON_LABELS = { schedule: "Scheduled", individualCI: "Rolling", batchedCI: "Rolling", manual: "Manual", pullRequest: "PR" };

  // Azure DevOps build reasons as the dashboard shows them; unknown reasons stay as they are.
  function reasonLabel(reason) {
    return reason ? REASON_LABELS[reason] ?? reason : "";
  }

  function isPassing(job) {
    return job != null && ["succeeded", "succeededWithIssues"].includes(job.result);
  }

  function isNumber(value) {
    return typeof value === "number" && Number.isFinite(value);
  }

  function round(value, digits = 2) {
    return isNumber(value) ? Number(value.toFixed(digits)) : null;
  }

  function quantile(sorted, fraction) {
    const position = (sorted.length - 1) * fraction;
    const lower = Math.floor(position);
    const upper = Math.ceil(position);
    return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
  }

  function band(values) {
    const sorted = values.filter(isNumber).sort((left, right) => left - right);
    if (sorted.length < MIN_NOISE_RUNS) {
      return { runs: sorted.length, insufficient: true };
    }
    return {
      runs: sorted.length,
      median: round(quantile(sorted, 0.5), 3),
      p10: round(quantile(sorted, 0.1), 3),
      p90: round(quantile(sorted, 0.9), 3),
    };
  }

  function time(value) {
    return value == null ? null : new Date(value).getTime();
  }

  // The job's last passing runs that finished at or before `before` (and after `after`), oldest first,
  // with their builds.
  function jobRunEntries(builds, jobName, { before = null, after = null, excludeBuildId = null, count = NOISE_RUNS } = {}) {
    const limit = time(before);
    const floor = time(after);
    return builds
      .filter((build) =>
        (limit == null || time(build.finishTime) <= limit) &&
        (floor == null || time(build.finishTime) > floor) &&
        (excludeBuildId == null || String(build.buildId) !== String(excludeBuildId)))
      .sort((left, right) => time(left.finishTime) - time(right.finishTime))
      .map((build) => ({ build, job: build.jobs.find((job) => job.jobName === jobName) }))
      .filter((entry) => isPassing(entry.job))
      .slice(-count);
  }

  function jobRuns(builds, jobName, options = {}) {
    return jobRunEntries(builds, jobName, options).map((entry) => entry.job);
  }

  // IDs of the builds noiseBands reads for these jobs, so a lazy loader can fetch their details first.
  function noiseBuildIds(builds, jobNames, options = {}) {
    const ids = new Set();
    for (const jobName of jobNames) {
      for (const { build } of jobRunEntries(builds, jobName, options)) ids.add(build.buildId);
    }
    return [...ids];
  }

  // IDs of every build compareBuilds reads for this pair.
  function comparisonBuildIds(selected, baseline, history, options = {}) {
    const names = new Set([...selected.jobs, ...baseline.jobs].map((job) => job.jobName));
    return [...new Set([selected.buildId, baseline.buildId, ...noiseBuildIds(history, names, {
      before: options.before ?? baseline.finishTime,
      excludeBuildId: selected.buildId,
      count: options.count ?? NOISE_RUNS,
    })])];
  }

  // The normal run-to-run variation of a job's wall time, Build task time and repository segment
  // durations: median and p10-p90 of its recent passing collected runs.
  function noiseBands(builds, jobName, options = {}) {
    const runs = jobRuns(builds, jobName, options);
    const segmentValues = new Map();
    for (const job of runs) {
      for (const repo of job.repoTimeline?.repos ?? []) {
        if (!segmentValues.has(repo.repository)) segmentValues.set(repo.repository, []);
        segmentValues.get(repo.repository).push(repo.durationMinutes);
      }
    }
    return {
      jobName,
      runs: runs.length,
      durationMinutes: band(runs.map((job) => job.durationMinutes)),
      buildMinutes: band(runs.map((job) => job.buildMinutes)),
      wallMinutes: band(runs.map((job) => job.repoTimeline?.wallMinutes)),
      segments: Object.fromEntries([...segmentValues.entries()].map(([repository, values]) => [repository, band(values)])),
    };
  }

  // Where a value falls relative to a noise band: "above" p90, "below" p10, "within", or "unknown".
  function classify(value, noise, minimumChange = MIN_JOB_CHANGE_MINUTES) {
    if (!isNumber(value) || noise == null || noise.insufficient) return "unknown";
    if (value > noise.p90 && value - noise.median >= minimumChange) return "above";
    if (value < noise.p10 && noise.median - value >= minimumChange) return "below";
    return "within";
  }

  function metric(selected, baseline, noise = null, minimumChange = MIN_JOB_CHANGE_MINUTES) {
    const delta = isNumber(selected) && isNumber(baseline) ? selected - baseline : null;
    const entry = {
      selected: round(selected, 3),
      baseline: round(baseline, 3),
      delta: round(delta, 3),
      deltaPct: delta != null && baseline ? round(100 * delta / baseline, 1) : null,
    };
    if (noise) {
      entry.noise = noise;
      entry.vsMedian = isNumber(selected) && !noise.insufficient ? round(selected - noise.median, 3) : null;
      entry.position = classify(selected, noise, minimumChange);
    }
    return entry;
  }

  // A stable description of the machine/image properties emitted by resource-monitor v2. Agent
  // names are deliberately excluded because they are pool slot labels, not hardware identities.
  // `job.environment` is the same fingerprint from the data index, for jobs whose details are not loaded.
  function environment(job) {
    const usage = job?.resourceUsage ?? job?.environment;
    if (!usage) return null;
    const fields = {
      cpuModel: usage.cpuModel ?? null,
      processArch: usage.processArch ?? null,
      cpuLimitCores: usage.cpuLimitCores ?? null,
      image: usage.image ?? null,
      container: usage.container ?? null,
    };
    if (Object.values(fields).every((value) => value == null)) return null;
    const label = [
      fields.cpuModel,
      fields.processArch ? `arch ${fields.processArch}` : null,
      fields.cpuLimitCores != null ? `${fields.cpuLimitCores} CPU limit` : null,
      fields.image ? `image ${fields.image}` : null,
      fields.container === true ? "container" : fields.container === false ? "host" : null,
    ].filter(Boolean).join(" · ");
    return { ...fields, key: JSON.stringify(fields), label };
  }

  function compareEnvironment(selectedJob, baselineJob) {
    const selected = environment(selectedJob);
    const baseline = environment(baselineJob);
    return {
      selected,
      baseline,
      comparable: selected != null && baseline != null,
      changed: selected != null && baseline != null && selected.key !== baseline.key,
    };
  }

  function repoCpu(entry, useJobCpu) {
    if (!entry) return null;
    const own = useJobCpu ? entry.jobCpuMinutes : entry.cpuMinutes;
    return isNumber(own) ? own + (entry.compilerServerCpuMinutes ?? 0) : null;
  }

  function compareResources(selected, baseline) {
    const selectedUsage = selected?.resourceUsage;
    const baselineUsage = baseline?.resourceUsage;
    if (!selectedUsage || !baselineUsage) return null;

    const selectedRepos = new Map((selectedUsage.repos ?? []).map((repo) => [repo.repository, repo]));
    const baselineRepos = new Map((baselineUsage.repos ?? []).map((repo) => [repo.repository, repo]));
    const names = [...new Set([...selectedRepos.keys(), ...baselineRepos.keys()])];
    // Windows job-object CPU also counts short-lived processes, so only use it when both runs have it.
    const useJobCpu = names.some((name) => isNumber(selectedRepos.get(name)?.jobCpuMinutes)) &&
      names.some((name) => isNumber(baselineRepos.get(name)?.jobCpuMinutes));
    const repos = names
      .map((repository) => {
        const left = selectedRepos.get(repository);
        const right = baselineRepos.get(repository);
        return {
          repository,
          cpuMinutes: metric(repoCpu(left, useJobCpu), repoCpu(right, useJobCpu)),
          peakMemoryGB: metric(left?.peakMemoryGB, right?.peakMemoryGB),
        };
      })
      .sort((left, right) => Math.abs(right.cpuMinutes.delta ?? 0) - Math.abs(left.cpuMinutes.delta ?? 0));
    const total = (repos) => {
      const values = [...repos.values()].map((repo) => repoCpu(repo, useJobCpu)).filter(isNumber);
      return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0);
    };
    return {
      sameSchema: selectedUsage.schemaVersion === baselineUsage.schemaVersion,
      cpuMeasure: useJobCpu ? "job-cpu+compiler-share" : "sampled-cpu+compiler-share",
      memUsedPeakGB: metric(selectedUsage.memUsedPeakGB, baselineUsage.memUsedPeakGB),
      cpuBusyAvgPct: metric(selectedUsage.cpuBusyAvgPct, baselineUsage.cpuBusyAvgPct),
      buildCpuMinutes: metric(selectedUsage.buildCpuMinutes, baselineUsage.buildCpuMinutes),
      repoCpuMinutes: metric(total(selectedRepos), total(baselineRepos)),
      underusedMinutes: metric(
        selected.criticalPathInsights?.underusedMinutes,
        baseline.criticalPathInsights?.underusedMinutes),
      repos,
    };
  }

  function compareJob(jobName, selected, baseline, noise) {
    const selectedJob = selected.jobs.find((job) => job.jobName === jobName);
    const baselineJob = baseline.jobs.find((job) => job.jobName === jobName);
    const passing = isPassing(selectedJob) && isPassing(baselineJob);
    const entry = {
      jobName,
      selectedResult: selectedJob?.result ?? null,
      baselineResult: baselineJob?.result ?? null,
      comparable: passing,
      environment: compareEnvironment(selectedJob, baselineJob),
      duration: metric(
        isPassing(selectedJob) ? selectedJob.durationMinutes : null,
        isPassing(baselineJob) ? baselineJob.durationMinutes : null,
        noise.durationMinutes),
      build: metric(
        isPassing(selectedJob) ? selectedJob.buildMinutes : null,
        isPassing(baselineJob) ? baselineJob.buildMinutes : null,
        noise.buildMinutes),
    };

    const selectedTimeline = isPassing(selectedJob) ? selectedJob.repoTimeline : null;
    const baselineTimeline = isPassing(baselineJob) ? baselineJob.repoTimeline : null;
    if (selectedTimeline || baselineTimeline) {
      const selectedPath = selectedTimeline?.criticalPath ?? [];
      const baselinePath = baselineTimeline?.criticalPath ?? [];
      const duration = (timeline, repository) =>
        timeline?.repos.find((repo) => repo.repository === repository)?.durationMinutes;
      entry.wall = metric(selectedTimeline?.wallMinutes, baselineTimeline?.wallMinutes, noise.wallMinutes);
      entry.pathChanged = selectedTimeline != null && baselineTimeline != null &&
        selectedPath.join(">") !== baselinePath.join(">");
      entry.criticalPath = [...new Set([...selectedPath, ...baselinePath])].map((repository) => ({
        repository,
        onSelectedPath: selectedPath.includes(repository),
        onBaselinePath: baselinePath.includes(repository),
        ...metric(
          duration(selectedTimeline, repository),
          duration(baselineTimeline, repository),
          noise.segments[repository] ?? { runs: 0, insufficient: true },
          MIN_SEGMENT_CHANGE_MINUTES),
      }));
    }

    entry.resources = compareResources(
      isPassing(selectedJob) ? selectedJob : null,
      isPassing(baselineJob) ? baselineJob : null);
    return entry;
  }

  function buildInfo(build, resultsUrl = RESULTS_URL, branch = "refs/heads/main") {
    return {
      buildId: build.buildId,
      buildNumber: build.buildNumber,
      result: build.result,
      reason: build.reason ?? "schedule",
      sourceBranch: build.sourceBranch ?? branch ?? "refs/heads/main",
      targetBranch: build.targetBranch ?? null,
      hasResourceData: build.jobs.some((job) => job.resourceUsage),
      sourceVersion: build.sourceVersion,
      finishTime: build.finishTime,
      url: `${resultsUrl}${build.buildId}`,
    };
  }

  // Compares two builds job by job. The noise bands come from `history` (collected builds): each job's
  // last passing collected runs that finished by the baseline, never including the selected build.
  // With lazily loaded data, load the details of comparisonBuildIds() first.
  function compareBuilds(selected, baseline, history, options = {}) {
    const before = options.before ?? baseline.finishTime;
    const names = [...new Set([...selected.jobs, ...baseline.jobs].map((job) => job.jobName))].sort();
    const jobs = names.map((jobName) => compareJob(
      jobName,
      selected,
      baseline,
      noiseBands(history, jobName, { before, excludeBuildId: selected.buildId, count: options.count ?? NOISE_RUNS })));
    const comparable = jobs.filter((job) => job.comparable);
    const deltas = comparable.map((job) => job.duration.delta).filter(isNumber).sort((left, right) => left - right);
    return {
      generatedAt: new Date().toISOString(),
      // Positions compare the selected build with its normal range, not with the baseline, so comparing a
      // build with itself would still report it as slower or faster.
      sameBuild: String(selected.buildId) === String(baseline.buildId),
      selected: buildInfo(selected, options.resultsUrl, options.branch),
      baseline: buildInfo(baseline, options.resultsUrl, options.branch),
      noise: {
        runs: options.count ?? NOISE_RUNS,
        branch: options.branch ?? null,
        minimumRuns: MIN_NOISE_RUNS,
        minimumJobChangeMinutes: MIN_JOB_CHANGE_MINUTES,
        minimumSegmentChangeMinutes: MIN_SEGMENT_CHANGE_MINUTES,
        through: before,
      },
      summary: {
        jobs: jobs.length,
        comparable: comparable.length,
        above: comparable.filter((job) => job.duration.position === "above").length,
        below: comparable.filter((job) => job.duration.position === "below").length,
        within: comparable.filter((job) => job.duration.position === "within").length,
        unknown: comparable.filter((job) => job.duration.position === "unknown").length,
        medianDeltaMinutes: deltas.length === 0 ? null : round(quantile(deltas, 0.5), 2),
        onlyInSelected: jobs.filter((job) => job.selectedResult && !job.baselineResult).map((job) => job.jobName),
        onlyInBaseline: jobs.filter((job) => job.baselineResult && !job.selectedResult).map((job) => job.jobName),
        notPassing: jobs
          .filter((job) => job.selectedResult && job.baselineResult && !job.comparable)
          .map((job) => ({ jobName: job.jobName, selected: job.selectedResult, baseline: job.baselineResult })),
        environmentChanged: comparable
          .filter((job) => job.environment.changed)
          .map((job) => job.jobName),
        environmentUnavailable: comparable.filter((job) => !job.environment.comparable).length,
      },
      jobs,
    };
  }

  const positionMarks = { above: "▲ slower", below: "▼ faster", within: "≈ noise", unknown: "? no band" };
  // Markdown has no text colors, so PR comments mark positions with colored emoji.
  const markdownMarks = { above: "🔴 slower", below: "🟢 faster", within: "⚪ noise", unknown: "❔ no band" };
  const MAX_CHART_BARS = 15;

  function fixed(value, digits = 1) {
    return isNumber(value) ? value.toFixed(digits) : "n/a";
  }

  function signedText(value, digits = 1, suffix = "") {
    if (!isNumber(value)) return "n/a";
    const text = value.toFixed(digits);
    if (Number(text) === 0) return `${(0).toFixed(digits)}${suffix}`;
    return `${value > 0 ? "+" : ""}${text}${suffix}`;
  }

  function deltaText(entry, digits = 1) {
    if (!isNumber(entry.delta)) return "n/a";
    return entry.deltaPct == null
      ? signedText(entry.delta, digits)
      : `${signedText(entry.delta, digits)} (${signedText(entry.deltaPct, 0, "%")})`;
  }

  function bandText(noise) {
    if (!noise || noise.insufficient) return `n/a (${noise?.runs ?? 0} runs)`;
    return `${fixed(noise.p10)}–${fixed(noise.p90)} (${fixed(noise.median)})`;
  }

  function cell(value) {
    return String(value).replaceAll("|", "\\|").replaceAll("\n", " ");
  }

  function markdownTable(headers, rows) {
    return [
      `| ${headers.join(" | ")} |`,
      `| ${headers.map(() => "---").join(" | ")} |`,
      ...rows.map((row) => `| ${row.map(cell).join(" | ")} |`),
    ].join("\n");
  }

  // The largest `{ label, value }` items for a delta chart, slowest first. Slower values matter most, so
  // they keep up to half of the bars even when faster ones are bigger.
  function chartBars(items, maximum = MAX_CHART_BARS) {
    const byMagnitude = (left, right) => Math.abs(right.value) - Math.abs(left.value);
    const slower = items.filter((item) => isNumber(item.value) && item.value > 0).sort(byMagnitude);
    const faster = items.filter((item) => isNumber(item.value) && item.value < 0).sort(byMagnitude);
    const slowerCount = Math.min(slower.length, Math.max(maximum - faster.length, Math.ceil(maximum / 2)));
    return [...slower.slice(0, slowerCount), ...faster.slice(0, maximum - slowerCount)]
      .sort((left, right) => right.value - left.value);
  }

  // A horizontal Mermaid bar chart of minutes slower (red) or faster (green) than normal. GitHub's Mermaid cannot
  // color single bars or reliably draw negative ones, so slower and faster are two overlaid series of magnitudes.
  function deltaChart(title, items) {
    const bars = chartBars(items);
    if (bars.length === 0) return [];
    const maximum = Math.max(...bars.map((item) => Math.abs(item.value)));
    // GitHub's Mermaid fails to render quoted text containing parentheses.
    const label = (text) => `"${String(text).replaceAll('"', "'").replace(/[()]/g, "")}"`;
    const series = (keep) => `[${bars.map((item) => (keep(item.value) ? Math.abs(item.value).toFixed(1) : "0")).join(", ")}]`;
    // GitHub cannot render chart sizes set in front matter, so the configuration uses an init directive.
    const init = {
      xyChart: { width: 900, height: 100 + 32 * bars.length },
      themeVariables: { xyChart: { plotColorPalette: "#d1242f, #1a7f37" } },
    };
    return [
      "```mermaid",
      `%%{init: ${JSON.stringify(init)}}%%`,
      "xychart-beta horizontal",
      `  title ${label(title)}`,
      `  x-axis [${bars.map((item) => label(item.label)).join(", ")}]`,
      `  y-axis "Minutes" 0 --> ${Math.max(1, Math.ceil(maximum))}`,
      `  bar ${series((value) => value > 0)}`,
      `  bar ${series((value) => value < 0)}`,
      "```",
      "",
    ];
  }

  function buildLabel(info) {
    const branch = info.sourceBranch.replace(/^refs\/heads\//, "").replace(/^refs\/pull\/(\d+)\/merge$/, "PR #$1");
    const target = info.targetBranch ? ` → ${info.targetBranch.replace(/^refs\/heads\//, "")}` : "";
    return `[${info.buildNumber}](${info.url}) (${info.buildId}) · ${reasonLabel(info.reason)} · ${branch}${target} · ${String(info.sourceVersion ?? "").slice(0, 9)} · ${info.result}`;
  }

  function effectiveBranch(info) {
    return (info.targetBranch ?? info.sourceBranch).replace(/^refs\/heads\//, "").replace(/^refs\/pull\/\d+\/merge$/, "an unknown PR target branch");
  }

  function toMarkdown(comparison) {
    if (comparison.sameBuild) {
      return [
        `### VMR build-time comparison: ${comparison.selected.buildNumber}`,
        "",
        `${buildLabel(comparison.selected)} is both the selected build and the baseline. Pick a different baseline to compare.`,
        "",
      ].join("\n");
    }
    const { summary } = comparison;
    const comparable = comparison.jobs.filter((job) => job.comparable);
    const changed = comparable
      .filter((job) => ["above", "below"].includes(job.duration.position))
      .sort((left, right) => (right.duration.vsMedian ?? 0) - (left.duration.vsMedian ?? 0));
    const lines = [
      `### VMR build-time comparison: ${comparison.selected.buildNumber} vs ${comparison.baseline.buildNumber}`,
      "",
      `🔴 **${summary.above} slower** · 🟢 **${summary.below} faster** · ⚪ ${summary.within} normal${summary.unknown ? ` · ❔ ${summary.unknown} without enough history` : ""} — ${summary.comparable} of ${summary.jobs} jobs compared. Median job Δ vs baseline ${signedText(summary.medianDeltaMinutes)} min.`,
      "",
      `- **Selected:** ${buildLabel(comparison.selected)}`,
      `- **Baseline:** ${buildLabel(comparison.baseline)}`,
      "",
      `Times are minutes. Each value is compared with its normal range: the p10–p90 of the job's last ${comparison.noise.runs} passing collected ${comparison.noise.branch ? `\`${comparison.noise.branch.replace(/^refs\/heads\//, "")}\` ` : ""}runs through the baseline (median in parentheses). 🔴/🟢 mean outside that range and at least ${comparison.noise.minimumJobChangeMinutes} min (${comparison.noise.minimumSegmentChangeMinutes} min for repository segments) from the median; ⚪ means normal variation. Δ vs baseline compares only the two builds and can be noise.`,
      "",
    ];

    const selectedBranch = effectiveBranch(comparison.selected);
    const baselineBranch = effectiveBranch(comparison.baseline);
    if (selectedBranch !== baselineBranch) {
      lines.push(`> [!WARNING]`, `> The selected build is for \`${selectedBranch}\` but the baseline and noise bands come from \`${baselineBranch}\`; differences can come from the branches, not the change.`, "");
    }

    const environmentChanged = comparable.filter((job) => job.environment.changed);
    if (environmentChanged.length > 0) {
      lines.push(
        "> [!WARNING]",
        `> The recorded machine/image fingerprint changed in ${environmentChanged.length} compared ${environmentChanged.length === 1 ? "job" : "jobs"}. Time and resource deltas for those jobs may reflect different hardware or VM images, not a code change.`,
        "",
        `<details><summary>Machine/image differences (${environmentChanged.length})</summary>`,
        "",
        markdownTable(
          ["Job", "Baseline environment", "Selected environment"],
          environmentChanged.map((job) => [
            job.jobName,
            job.environment.baseline.label,
            job.environment.selected.label,
          ])),
        "",
        "</details>",
        "",
      );
    }

    if (changed.length > 0) {
      lines.push("#### Jobs outside their normal range", "", "Red bars are slower than the median, green bars faster.", "");
      lines.push(...deltaChart(
        changed.length > MAX_CHART_BARS
          ? `Minutes vs median, top ${MAX_CHART_BARS}`
          : "Minutes vs median",
        changed.map((job) => ({ label: job.jobName, value: job.duration.vsMedian }))));
      lines.push(markdownTable(
        ["", "Job", "Δ vs median", "Normal range (median)", "Baseline → Selected", "Δ vs baseline"],
        changed.map((job) => [
          markdownMarks[job.duration.position],
          job.jobName,
          `**${signedText(job.duration.vsMedian)}**`,
          bandText(job.duration.noise),
          `${fixed(job.duration.baseline)} → ${fixed(job.duration.selected)}`,
          deltaText(job.duration),
        ])), "");
    } else {
      lines.push("⚪ No job is outside its normal range.", "");
    }

    const notes = [
      ...summary.notPassing.map((job) => `${job.jobName} (selected ${job.selected}, baseline ${job.baseline})`),
      ...summary.onlyInSelected.map((name) => `${name} (selected only)`),
    ];
    if (summary.onlyInBaseline.length > 0 && summary.onlyInBaseline.length <= 5) {
      notes.push(...summary.onlyInBaseline.map((name) => `${name} (baseline only)`));
    }
    if (notes.length > 0) {
      lines.push(`**Not compared:** ${notes.join(", ")}`, "");
    }
    // PR validation runs build a subset of the jobs.
    if (summary.onlyInBaseline.length > 5) {
      lines.push(`<details><summary>${summary.onlyInBaseline.length} baseline jobs did not run in the selected build</summary>`, "", summary.onlyInBaseline.join(", "), "", "</details>", "");
    }

    lines.push(`<details><summary>All jobs (${comparable.length})</summary>`, "", markdownTable(
      ["Job", "Baseline → Selected", "Δ vs baseline", "Normal range (median)", "", "Build task Δ", "Build task normal range", ""],
      [...comparable]
        .sort((left, right) => (right.duration.delta ?? 0) - (left.duration.delta ?? 0))
        .map((job) => {
          // Validation jobs have no Build task.
          const hasBuild = job.build.selected != null || job.build.baseline != null;
          return [
            job.jobName,
            `${fixed(job.duration.baseline)} → ${fixed(job.duration.selected)}`,
            deltaText(job.duration),
            bandText(job.duration.noise),
            markdownMarks[job.duration.position],
            hasBuild ? deltaText(job.build) : "–",
            hasBuild ? bandText(job.build.noise) : "–",
            hasBuild ? markdownMarks[job.build.position] : "",
          ];
        })), "", "</details>", "");

    const segments = comparable.flatMap((job) => (job.criticalPath ?? [])
      .filter((segment) => ["above", "below"].includes(segment.position) || Math.abs(segment.delta ?? 0) >= 2)
      .map((segment) => ({ job, segment })))
      .sort((left, right) => Math.abs(right.segment.delta ?? 0) - Math.abs(left.segment.delta ?? 0));
    const pathChanges = comparable.filter((job) => job.pathChanged);
    lines.push(`<details><summary>Critical-path repository segments outside their normal range or changed by 2+ min (${segments.length})</summary>`, "");
    lines.push(segments.length === 0 ? "None." : markdownTable(
      ["", "Job", "Repository", "Baseline → Selected", "Δ vs baseline", "Normal range (median)"],
      segments.map(({ job, segment }) => [
        markdownMarks[segment.position],
        job.jobName,
        `${segment.repository}${segment.onSelectedPath && segment.onBaselinePath ? "" : segment.onSelectedPath ? " (selected path only)" : " (baseline path only)"}`,
        `${fixed(segment.baseline)} → ${fixed(segment.selected)}`,
        deltaText(segment),
        bandText(segment.noise),
      ])));
    if (pathChanges.length > 0) {
      lines.push("", `Critical path changed in: ${pathChanges.map((job) => job.jobName).join(", ")}.`);
    }
    lines.push("", "</details>", "");

    const withResources = comparable.filter((job) => job.resources);
    lines.push(`<details><summary>Resources (${withResources.length} jobs with resource-monitor data in both builds)</summary>`, "");
    const missingResources = [comparison.selected, comparison.baseline]
      .filter((info) => !info.hasResourceData)
      .map((info) => info.buildNumber);
    lines.push(withResources.length === 0
      ? `No job has resource-monitor data in both builds${missingResources.length > 0 ? `; ${missingResources.join(" and ")} has none (only builds of branches that include the VMR resource monitor publish resource-usage.jsonl)` : ""}.`
      : markdownTable(
      ["Job", "Peak memory GB", "CPU busy %", "Repository CPU min", "Underused critical path min", "Largest repository CPU changes (min)"],
      [...withResources]
        .sort((left, right) => Math.abs(right.resources.repoCpuMinutes.delta ?? 0) - Math.abs(left.resources.repoCpuMinutes.delta ?? 0))
        .map((job) => {
          const resources = job.resources;
          return [
            job.jobName,
            `${fixed(resources.memUsedPeakGB.baseline)} → ${fixed(resources.memUsedPeakGB.selected)}`,
            `${fixed(resources.cpuBusyAvgPct.baseline)} → ${fixed(resources.cpuBusyAvgPct.selected)}`,
            `${fixed(resources.repoCpuMinutes.baseline)} → ${fixed(resources.repoCpuMinutes.selected)} (${signedText(resources.repoCpuMinutes.delta)})`,
            `${fixed(resources.underusedMinutes.baseline)} → ${fixed(resources.underusedMinutes.selected)}`,
            resources.repos
              .filter((repo) => isNumber(repo.cpuMinutes.delta) && Math.abs(repo.cpuMinutes.delta) >= 0.5)
              .slice(0, 3)
              .map((repo) => `${repo.repository} ${deltaText(repo.cpuMinutes)}`)
              .join(", ") || "none ≥ 0.5",
          ];
        })));
    lines.push("", "Repository CPU is each repository's own CPU time plus its share of the shared compiler server, summed for the job; Windows uses job-object CPU when both builds have it. Underused critical path is the time only one critical-path repository was building while machine CPU stayed at or below 30%.", "", "</details>", "");
    return lines.join("\n");
  }

  // Reads --data: a telemetry data directory, or a legacy single-file data.js.
  function loadData(dataPath) {
    const fs = require("fs");
    if (fs.statSync(dataPath).isDirectory()) {
      const store = require("./data-loader.js").loadDirectorySync(dataPath);
      return {
        builds: store.data.builds,
        ensureDetails: (ids) => store.ensureDetailsSync(ids),
        resultsUrl: store.urls.results,
        branch: store.data.pipeline?.branch,
      };
    }
    const vm = require("vm");
    const context = {};
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(dataPath, "utf8"), context);
    return {
      builds: context.vmrBuildTimeData.builds,
      ensureDetails: () => {},
      resultsUrl: RESULTS_URL,
      branch: context.vmrBuildTimeData.pipeline?.branch,
    };
  }

  function main(argv) {
    const fs = require("fs");
    const options = {};
    for (let index = 0; index < argv.length; index += 2) {
      if (!argv[index].startsWith("--") || index + 1 >= argv.length) {
        console.error(`Unexpected argument ${argv[index]}`);
        return 2;
      }
      options[argv[index].slice(2)] = argv[index + 1];
    }
    if (!options.data || !options.selected || !options.baseline) {
      console.error("Usage: node site/comparison.js --data data/public/main --selected <build.json|buildId> --baseline <build.json|buildId> [--markdown out.md] [--json out.json]");
      return 2;
    }

    try {
      const data = loadData(options.data);
      const load = (value) => {
        if (fs.existsSync(value)) {
          return JSON.parse(fs.readFileSync(value, "utf8").replace(/^\uFEFF/, ""));
        }
        const build = data.builds.find((candidate) => String(candidate.buildId) === String(value));
        if (!build) throw new Error(`Build ${value} is neither a file nor a build in ${options.data}.`);
        return build;
      };
      const selected = load(options.selected);
      const baseline = load(options.baseline);
      data.ensureDetails(comparisonBuildIds(selected, baseline, data.builds));
      const comparison = compareBuilds(selected, baseline, data.builds, { resultsUrl: data.resultsUrl, branch: data.branch });
      if (comparison.sameBuild) {
        console.error(`Build ${comparison.selected.buildId} is both the selected build and the baseline.`);
        return 2;
      }
      const markdown = toMarkdown(comparison);
      if (options.markdown) fs.writeFileSync(options.markdown, markdown);
      if (options.json) fs.writeFileSync(options.json, JSON.stringify(comparison, null, 2));
      if (!options.markdown) process.stdout.write(markdown);
      return 0;
    } catch (error) {
      console.error(error.message);
      return 1;
    }
  }

  return {
    NOISE_RUNS,
    MIN_NOISE_RUNS,
    MAX_CHART_BARS,
    chartBars,
    noiseBand: band,
    noiseBands,
    noiseBuildIds,
    jobRuns,
    comparisonBuildIds,
    classify,
    compareBuilds,
    compareEnvironment,
    environment,
    reasonLabel,
    toMarkdown,
    positionMarks,
    bandText,
    deltaText,
    signedText,
    main,
  };
});

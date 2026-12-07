// Build comparison and noise bands for the VMR build-time dashboard.
//
// The dashboard uses this as globalThis.vmrComparison. From the command line it compares two builds
// and writes a markdown report suitable for a PR comment plus the same comparison as JSON:
//
//   node comparison.js --data data.js --selected <build.json|buildId> --baseline <build.json|buildId>
//     [--markdown comparison.md] [--json comparison.json]
//
// A build is either the ID of a build in data.js or a JSON file holding one build record in the
// data.js format (collect.ps1 -BuildId writes these for builds that are not in data.js).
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
  // Each job's noise band covers its last NOISE_RUNS passing scheduled runs.
  const NOISE_RUNS = 14;
  const MIN_NOISE_RUNS = 5;
  // A value outside the p10-p90 band only counts as a change when it also differs from the band's
  // median by at least this much; very stable jobs otherwise flag sub-minute differences.
  const MIN_JOB_CHANGE_MINUTES = 1;
  const MIN_SEGMENT_CHANGE_MINUTES = 0.5;
  const PIPELINE_URL = "https://dev.azure.com/dnceng-public/public/_build/results?buildId=";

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

  // The job's last passing runs that finished at or before `before`, oldest first.
  function jobRuns(builds, jobName, { before = null, excludeBuildId = null, count = NOISE_RUNS } = {}) {
    const limit = time(before);
    return builds
      .filter((build) =>
        (limit == null || time(build.finishTime) <= limit) &&
        (excludeBuildId == null || String(build.buildId) !== String(excludeBuildId)))
      .sort((left, right) => time(left.finishTime) - time(right.finishTime))
      .map((build) => build.jobs.find((job) => job.jobName === jobName))
      .filter(isPassing)
      .slice(-count);
  }

  // The normal run-to-run variation of a job's wall time, Build task time and repository segment
  // durations: median and p10-p90 of its recent passing scheduled runs.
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

  function buildInfo(build) {
    return {
      buildId: build.buildId,
      buildNumber: build.buildNumber,
      result: build.result,
      reason: build.reason ?? "schedule",
      sourceBranch: build.sourceBranch ?? "refs/heads/main",
      targetBranch: build.targetBranch ?? null,
      hasResourceData: build.jobs.some((job) => job.resourceUsage),
      sourceVersion: build.sourceVersion,
      finishTime: build.finishTime,
      url: `${PIPELINE_URL}${build.buildId}`,
    };
  }

  // Compares two builds job by job. The noise bands come from `history` (data.js builds): each job's
  // last passing scheduled runs that finished by the baseline, never including the selected build.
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
      selected: buildInfo(selected),
      baseline: buildInfo(baseline),
      noise: {
        runs: options.count ?? NOISE_RUNS,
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
      },
      jobs,
    };
  }

  const positionMarks = { above: "▲ slower", below: "▼ faster", within: "≈ noise", unknown: "? no band" };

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

  function buildLabel(info) {
    const branch = info.sourceBranch.replace(/^refs\/heads\//, "").replace(/^refs\/pull\/(\d+)\/merge$/, "PR #$1");
    const target = info.targetBranch ? ` → ${info.targetBranch.replace(/^refs\/heads\//, "")}` : "";
    return `[${info.buildNumber}](${info.url}) (${info.buildId}) · ${info.reason} · ${branch}${target} · ${String(info.sourceVersion ?? "").slice(0, 9)} · ${info.result}`;
  }

  function effectiveBranch(info) {
    return (info.targetBranch ?? info.sourceBranch).replace(/^refs\/heads\//, "").replace(/^refs\/pull\/\d+\/merge$/, "an unknown PR target branch");
  }

  function toMarkdown(comparison) {
    const { summary } = comparison;
    const comparable = comparison.jobs.filter((job) => job.comparable);
    const changed = comparable
      .filter((job) => ["above", "below"].includes(job.duration.position))
      .sort((left, right) => (right.duration.vsMedian ?? 0) - (left.duration.vsMedian ?? 0));
    const lines = [
      `### VMR build-time comparison: ${comparison.selected.buildNumber} vs ${comparison.baseline.buildNumber}`,
      "",
      `- **Selected:** ${buildLabel(comparison.selected)}`,
      `- **Baseline:** ${buildLabel(comparison.baseline)}`,
      `- **Summary:** ${summary.comparable} of ${summary.jobs} jobs compared; **${summary.above} slower** and **${summary.below} faster** than their noise band, ${summary.within} within it${summary.unknown ? `, ${summary.unknown} without enough history` : ""}. Median job delta ${signedText(summary.medianDeltaMinutes)} min.`,
      "",
      `Times are minutes. The noise band is the p10–p90 range (median in parentheses) of each job's last ${comparison.noise.runs} passing scheduled \`main\` runs through the baseline. ▲/▼ mark a selected value above p90 or below p10 that also differs from the median by at least ${comparison.noise.minimumJobChangeMinutes} min (${comparison.noise.minimumSegmentChangeMinutes} min for repository segments); ≈ means it is inside the normal variation.`,
      "",
    ];

    const selectedBranch = effectiveBranch(comparison.selected);
    const baselineBranch = effectiveBranch(comparison.baseline);
    if (selectedBranch !== baselineBranch) {
      lines.push(`> [!WARNING]`, `> The selected build is for \`${selectedBranch}\` but the baseline and noise bands come from \`${baselineBranch}\`; differences can come from the branches, not the change.`, "");
    }

    if (changed.length > 0) {
      lines.push("#### Jobs outside the noise band", "", markdownTable(
        ["Job", "Baseline", "Selected", "Δ vs baseline", "Δ vs median", "Noise band", ""],
        changed.map((job) => [
          job.jobName,
          fixed(job.duration.baseline),
          fixed(job.duration.selected),
          deltaText(job.duration),
          signedText(job.duration.vsMedian),
          bandText(job.duration.noise),
          positionMarks[job.duration.position],
        ])), "");
    } else {
      lines.push("No job is outside its noise band.", "");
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
      ["Job", "Baseline", "Selected", "Δ", "Noise band", "", "Build task Δ", "Build band", ""],
      [...comparable]
        .sort((left, right) => (right.duration.delta ?? 0) - (left.duration.delta ?? 0))
        .map((job) => {
          // Validation jobs have no Build task.
          const hasBuild = job.build.selected != null || job.build.baseline != null;
          return [
            job.jobName,
            fixed(job.duration.baseline),
            fixed(job.duration.selected),
            deltaText(job.duration),
            bandText(job.duration.noise),
            positionMarks[job.duration.position],
            hasBuild ? deltaText(job.build) : "–",
            hasBuild ? bandText(job.build.noise) : "–",
            hasBuild ? positionMarks[job.build.position] : "",
          ];
        })), "", "</details>", "");

    const segments = comparable.flatMap((job) => (job.criticalPath ?? [])
      .filter((segment) => ["above", "below"].includes(segment.position) || Math.abs(segment.delta ?? 0) >= 2)
      .map((segment) => ({ job, segment })))
      .sort((left, right) => Math.abs(right.segment.delta ?? 0) - Math.abs(left.segment.delta ?? 0));
    const pathChanges = comparable.filter((job) => job.pathChanged);
    lines.push(`<details><summary>Critical-path repository segments outside the noise band or changed by 2+ min (${segments.length})</summary>`, "");
    lines.push(segments.length === 0 ? "None." : markdownTable(
      ["Job", "Repository", "Baseline", "Selected", "Δ", "Noise band", ""],
      segments.map(({ job, segment }) => [
        job.jobName,
        `${segment.repository}${segment.onSelectedPath && segment.onBaselinePath ? "" : segment.onSelectedPath ? " (selected path only)" : " (baseline path only)"}`,
        fixed(segment.baseline),
        fixed(segment.selected),
        deltaText(segment),
        bandText(segment.noise),
        positionMarks[segment.position],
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

  function main(argv) {
    const fs = require("fs");
    const vm = require("vm");
    const options = {};
    for (let index = 0; index < argv.length; index += 2) {
      if (!argv[index].startsWith("--") || index + 1 >= argv.length) {
        console.error(`Unexpected argument ${argv[index]}`);
        return 2;
      }
      options[argv[index].slice(2)] = argv[index + 1];
    }
    if (!options.data || !options.selected || !options.baseline) {
      console.error("Usage: node comparison.js --data data.js --selected <build.json|buildId> --baseline <build.json|buildId> [--markdown out.md] [--json out.json]");
      return 2;
    }

    const context = {};
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(options.data, "utf8"), context);
    const data = context.vmrBuildTimeData;
    const load = (value) => {
      if (fs.existsSync(value)) {
        return JSON.parse(fs.readFileSync(value, "utf8").replace(/^\uFEFF/, ""));
      }
      const build = data.builds.find((candidate) => String(candidate.buildId) === String(value));
      if (!build) throw new Error(`Build ${value} is neither a file nor a build in ${options.data}.`);
      return build;
    };

    try {
      const comparison = compareBuilds(load(options.selected), load(options.baseline), data.builds);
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
    noiseBand: band,
    noiseBands,
    classify,
    compareBuilds,
    toMarkdown,
    positionMarks,
    bandText,
    deltaText,
    signedText,
    main,
  };
});

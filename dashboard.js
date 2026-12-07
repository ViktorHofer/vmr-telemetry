(() => {
  const data = globalThis.vmrBuildTimeData;
  const comparisonApi = globalThis.vmrComparison;
  const jobSelect = document.querySelector("#job-select");
  const metricSelect = document.querySelector("#metric-select");
  const rangeSelect = document.querySelector("#range-select");
  const resourceBuildSelect = document.querySelector("#resource-build-select");
  const resourceRangeBuildSelect = document.querySelector("#resource-range-build-select");
  const chart = document.querySelector("#trend-chart");
  const chartTooltip = document.querySelector("#chart-tooltip");
  const stats = document.querySelector("#job-stats");
  const investigations = document.querySelector("#investigations");
  const tabButtons = [...document.querySelectorAll("[role='tab'][data-tab]")];
  const tabPanels = new Map(
    tabButtons.map((button) => [button.dataset.tab, document.querySelector(`#${button.getAttribute("aria-controls")}`)]),
  );
  const signalByKey = new Map(
    data.signals.map((signal) => [`${signal.buildId}|${signal.jobName}`, signal]),
  );
  const recommendationLabels = {
    "pipeline-tasks": "Check non-Build tasks",
    "transient-skip": "Transient, skip",
    "await-next-run": "Await next run",
    "machine-wide": "Machine-wide, no repo blame",
    "resource-contention": "Agent contention (resource data)",
    "inner-binlog": "Inner binlog analysis",
    "root-binlog-review": "Root binlog review",
  };

  const jobs = [...new Set(
    data.builds.flatMap((build) => build.jobs.map((job) => job.jobName)),
  )].sort();

  const parameters = new URLSearchParams(globalThis.location.search);
  const requestedJob = parameters.get("job");
  const requestedBuild = parameters.get("build");
  const requestedMetric = parameters.get("metric");
  const requestedDays = parameters.get("days");
  const requestedTab = parameters.get("tab");
  let preferredResourceBuildId = parameters.get("resourceBuild") ?? "";
  const defaultJob = requestedJob && jobs.includes(requestedJob)
    ? requestedJob
    : jobs.includes("Windows_x64")
      ? "Windows_x64"
      : jobs[0];
  const defaultTab = tabPanels.has(requestedTab) ? requestedTab : "selected";
  let preferredBuildId = requestedBuild;
  if (["durationMinutes", "buildMinutes"].includes(requestedMetric)) {
    metricSelect.value = requestedMetric;
  }
  if ([...rangeSelect.options].some((option) => option.value === requestedDays)) {
    rangeSelect.value = requestedDays;
  }

  document.querySelector("#generated").textContent =
    `Generated ${new Date(data.generatedAt).toLocaleString()} from pipeline definition ${data.pipeline.definitionId}.`;

  // The range is anchored to the newest build so it stays meaningful when the data is stale.
  const view = { builds: [], signals: [], investigations: [], start: null, end: null, label: "" };
  function applyRange() {
    const end = new Date(data.builds.at(-1).finishTime).getTime();
    const days = rangeSelect.value === "all" ? null : Number(rangeSelect.value);
    const start = days == null ? null : end - days * 24 * 60 * 60 * 1000;
    view.builds = data.builds.filter((build) => start == null || new Date(build.finishTime).getTime() >= start);
    const buildIds = new Set(view.builds.map((build) => String(build.buildId)));
    view.signals = data.signals.filter((signal) => buildIds.has(String(signal.buildId)));
    view.investigations = data.investigations.filter((item) => buildIds.has(String(item.buildId)));
    view.start = start;
    view.end = end;
    view.label = days == null ? "All data" : `Last ${days} days`;
    view.dateRange = `${formatDate(view.builds[0].finishTime)} - ${formatDate(view.builds.at(-1).finishTime)}`;
    view.inRange = (finishTime) => start == null || new Date(finishTime).getTime() >= start;
  }

  function renderSummary() {
    const failedIncluded = view.builds.filter((build) => build.result === "failed").length;
    const jobsInRange = new Set(view.builds.flatMap((build) => build.jobs.map((job) => job.jobName))).size;
    document.querySelector("#summary").innerHTML = [
      summaryCard(view.builds.length, "builds in range"),
      summaryCard(jobsInRange, "job series"),
      summaryCard(view.signals.length, "variance signals"),
      summaryCard(failedIncluded, "near-green failed builds"),
    ].join("");
  }

  for (const job of jobs) {
    const option = document.createElement("option");
    option.value = job;
    option.textContent = job;
    option.selected = job === defaultJob;
    jobSelect.append(option);
  }

  function getSeries(jobName, metric) {
    return data.builds
      .map((build) => {
        const job = build.jobs.find((candidate) => candidate.jobName === jobName);
        if (!job || !["succeeded", "succeededWithIssues"].includes(job.result)) {
          return null;
        }
        const value = job[metric];
        if (value == null) {
          return null;
        }
        return {
          buildId: build.buildId,
          buildNumber: build.buildNumber,
          finishTime: build.finishTime,
          value,
          agentName: job.agentName,
          signal: signalByKey.get(`${build.buildId}|${jobName}`),
        };
      })
      .filter(Boolean);
  }

  // Show only the legend entries for marks the trend chart actually draws.
  function updateTrendLegend(shown) {
    const legend = document.querySelector("#trend-legend");
    for (const entry of legend.querySelectorAll("[data-legend]")) {
      entry.hidden = !shown[entry.dataset.legend];
    }
    legend.hidden = !Object.values(shown).some(Boolean);
  }

  function renderChart() {
    const jobName = jobSelect.value;
    const metric = metricSelect.value;
    const metricLabel = metric === "buildMinutes" ? "Build task" : "Whole job";
    const allSeries = getSeries(jobName, metric);
    const series = allSeries.filter((point) => view.inRange(point.finishTime));
    document.querySelector("#chart-title").textContent = `${jobName} - ${metricLabel}`;

    if (series.length === 0) {
      chart.innerHTML = '<text x="550" y="215" text-anchor="middle" class="axis-label">No passing data for this metric in the selected range.</text>';
      stats.innerHTML = "";
      updateTrendLegend({});
      return;
    }

    const values = series.map((point) => point.value);
    // The median always uses the latest 28 passing runs, even when the visible range is shorter.
    const medianValue = median(allSeries.slice(-28).map((point) => point.value));
    // Each point's noise band is the p10-p90 of the 14 passing runs before it. The visible series is
    // a suffix of the full series, so earlier runs outside the range still contribute.
    const offset = allSeries.length - series.length;
    const bands = series.map((point, index) => trailingBand(allSeries, offset + index));
    const bandValues = bands.filter(Boolean).flatMap((band) => [band.p10, band.p90]);
    const min = Math.min(...values, medianValue, ...bandValues);
    const max = Math.max(...values, medianValue, ...bandValues);
    const padding = Math.max(2, (max - min) * 0.14);
    const yMin = Math.max(0, min - padding);
    const yMax = max + padding;
    const plot = { left: 76, right: 1075, top: 24, bottom: 360 };
    const width = plot.right - plot.left;
    const height = plot.bottom - plot.top;
    const x = (index) =>
      plot.left + (series.length === 1 ? width / 2 : index * width / (series.length - 1));
    const y = (value) => plot.bottom - ((value - yMin) / (yMax - yMin)) * height;

    const grid = [];
    for (let index = 0; index <= 5; index += 1) {
      const value = yMin + (yMax - yMin) * index / 5;
      const yPosition = y(value);
      grid.push(
        `<line class="grid-line" x1="${plot.left}" x2="${plot.right}" y1="${yPosition}" y2="${yPosition}"></line>`,
        `<text class="tick-label" x="${plot.left - 12}" y="${yPosition + 4}" text-anchor="end">${value.toFixed(0)}</text>`,
      );
    }

    const xTicks = [];
    const tickCount = Math.min(7, series.length);
    for (let index = 0; index < tickCount; index += 1) {
      const pointIndex = Math.round(index * (series.length - 1) / Math.max(1, tickCount - 1));
      const point = series[pointIndex];
      xTicks.push(
        `<text class="tick-label" x="${x(pointIndex)}" y="392" text-anchor="middle">${formatDate(point.finishTime)}</text>`,
      );
    }

    const linePath = series
      .map((point, index) => `${index === 0 ? "M" : "L"} ${x(index).toFixed(2)} ${y(point.value).toFixed(2)}`)
      .join(" ");
    const points = series.map((point, index) => {
      const classes = ["point"];
      if (point.signal) classes.push("signal");
      if (index === series.length - 1) classes.push("latest");
      const signalText = point.signal
        ? `; signal +${point.signal.impactMinutes.toFixed(1)} min`
        : "";
      return `<circle class="${classes.join(" ")}" cx="${x(index)}" cy="${y(point.value)}" r="${point.signal ? 6 : 4}"
        data-build-id="${point.buildId}"
        data-build-number="${escapeHtml(point.buildNumber)}"
        data-finish-time="${escapeHtml(point.finishTime)}"
        data-value="${point.value.toFixed(3)}"
        data-agent="${escapeHtml(point.agentName ?? "")}"
        data-signal="${point.signal ? escapeHtml(`Signal ${signed1(point.signal.impactMinutes)}, ${point.signal.persistence ?? "n/a"}, ${recommendationLabels[point.signal.analysisRecommendation] ?? "n/a"}`) : ""}"
        data-metric="${escapeHtml(metricLabel)}">
        <title>${point.buildNumber}: ${point.value.toFixed(1)} min${signalText}</title>
      </circle>`;
    }).join("");

    const bandPaths = [];
    let run = [];
    for (const [index, band] of [...bands, null].entries()) {
      if (band) {
        run.push({ index, band });
        continue;
      }
      if (run.length > 0) {
        const upper = run.map(({ index: pointIndex, band: pointBand }) => `${x(pointIndex).toFixed(2)} ${y(pointBand.p90).toFixed(2)}`);
        const lower = run.slice().reverse().map(({ index: pointIndex, band: pointBand }) => `${x(pointIndex).toFixed(2)} ${y(pointBand.p10).toFixed(2)}`);
        // A single point still gets a visible sliver.
        if (run.length === 1) {
          const { index: pointIndex, band: pointBand } = run[0];
          bandPaths.push(`<rect class="noise-band" x="${(x(pointIndex) - 3).toFixed(2)}" width="6" y="${y(pointBand.p90).toFixed(2)}" height="${Math.max(1, y(pointBand.p10) - y(pointBand.p90)).toFixed(2)}"></rect>`);
        } else {
          bandPaths.push(`<path class="noise-band" d="M ${upper.join(" L ")} L ${lower.join(" L ")} Z"></path>`);
        }
        run = [];
      }
    }

    chart.innerHTML = [
      ...grid,
      ...bandPaths,
      `<line class="median-line" x1="${plot.left}" x2="${plot.right}" y1="${y(medianValue)}" y2="${y(medianValue)}"></line>`,
      `<text class="tick-label" x="${plot.right}" y="${y(medianValue) - 8}" text-anchor="end">28-run median ${medianValue.toFixed(1)} min</text>`,
      `<path class="trend-line" d="${linePath}"></path>`,
      points,
      ...xTicks,
      `<text class="axis-label" transform="translate(20 210) rotate(-90)" text-anchor="middle">Minutes</text>`,
      `<text class="axis-label" x="575" y="424" text-anchor="middle">${view.label}: ${view.dateRange}</text>`,
    ].join("");

    const latest = series.at(-1);
    const delta = latest.value - medianValue;
    const signalCount = series.filter((point) => point.signal).length;
    const latestBand = bands.at(-1);
    updateTrendLegend({
      normal: signalCount < series.length,
      signal: signalCount > 0,
      median: true,
      band: bandPaths.length > 0,
    });
    stats.innerHTML = [
      stat("Latest", `${latest.value.toFixed(1)} min`),
      stat("Latest passing sample", formatDate(latest.finishTime)),
      stat("Dataset through", formatDate(data.builds.at(-1).finishTime)),
      stat("28-run median", `${medianValue.toFixed(1)} min`),
      stat("Latest vs median", `${delta >= 0 ? "+" : ""}${delta.toFixed(1)} min`),
      stat("Noise band before latest", latestBand
        ? `${latestBand.p10.toFixed(1)}-${latestBand.p90.toFixed(1)} min (${noisePosition(latest.value, latestBand)})`
        : "n/a"),
      stat("Signals in range", signalCount),
      stat("Passing samples in range", series.length),
    ].join("");
    enablePointTooltips();
  }

  function trailingBand(points, index) {
    if (!comparisonApi) return null;
    const band = comparisonApi.noiseBand(points
      .slice(Math.max(0, index - comparisonApi.NOISE_RUNS), index)
      .map((point) => point.value));
    return band.insufficient ? null : band;
  }

  const positionLabels = { above: "above band", below: "below band", within: "within band", unknown: "no band" };

  function noisePosition(value, band, minimumChange) {
    return positionLabels[comparisonApi?.classify(value, band, minimumChange) ?? "unknown"];
  }

  function noiseBadge(position) {
    const label = { above: "slower", below: "faster", within: "noise", unknown: "no band" }[position ?? "unknown"];
    return `<span class="badge badge-noise-${escapeHtml(position ?? "unknown")}">${label}</span>`;
  }

  function bandCell(band) {
    return !band || band.insufficient
      ? `<span class="muted">n/a (${band?.runs ?? 0} runs)</span>`
      : `${band.p10.toFixed(1)}-${band.p90.toFixed(1)} <span class="muted">(${band.median.toFixed(1)})</span>`;
  }

  function renderResources() {
    const passingJobs = view.builds.flatMap((build) =>
      build.jobs.filter(isPassing).map((job) => ({ build, job })),
    );
    const monitored = passingJobs.filter(({ job }) => job.resourceUsage);
    const resourceBuild = updateResourceRangeBuildSelector(monitored);
    const scopeJobs = resourceBuild ? passingJobs.filter(({ build }) => build === resourceBuild) : passingJobs;
    const scopeMonitored = scopeJobs.filter(({ job }) => job.resourceUsage);
    const latestByJob = new Map();
    for (const entry of scopeMonitored) {
      latestByJob.set(entry.job.jobName, entry);
    }
    const latestRuns = [...latestByJob.values()];
    const passingJobNames = new Set(scopeJobs.map(({ job }) => job.jobName));
    const runsLabel = resourceBuild ? "runs" : "latest runs";
    const peakSaturation = [...latestRuns]
      .filter(({ job }) => job.resourceUsage.cpuSaturatedPct != null)
      .sort((left, right) => right.job.resourceUsage.cpuSaturatedPct - left.job.resourceUsage.cpuSaturatedPct)[0];
    const swapping = latestRuns.filter(({ job }) => (job.resourceUsage.swapUsedPeakGB ?? 0) > 0.05);
    const memoryPressure = latestRuns.filter(({ job }) => memoryUtilization(job.resourceUsage) >= 85);
    const ioPressure = latestRuns.filter(({ job }) =>
      (job.resourceUsage.psiIoFullPeakPct ?? 0) >= 10 ||
      (job.resourceUsage.diskBusyPeakPct ?? 0) >= 80);

    document.querySelector("#resource-eyebrow").textContent = resourceBuild
      ? `Build ${resourceBuild.buildNumber} · ${formatDate(resourceBuild.finishTime)}`
      : view.label;
    document.querySelector("#resource-coverage").textContent =
      `${latestRuns.length}/${passingJobNames.size} jobs monitored`;
    document.querySelector("#resource-summary").innerHTML = [
      stat("Monitored runs", `${scopeMonitored.length}/${scopeJobs.length}`),
      stat("Highest CPU saturation", peakSaturation
        ? `${escapeHtml(peakSaturation.job.jobName)} ${formatPercent(peakSaturation.job.resourceUsage.cpuSaturatedPct)}`
        : "n/a"),
      stat("Memory pressure", `${memoryPressure.length} ${runsLabel} at 85%+`),
      stat("Swap active", `${swapping.length} ${runsLabel}`),
      stat("I/O pressure", `${ioPressure.length} ${runsLabel}`),
    ].join("");
    document.querySelector("#resource-jobs-description").textContent =
      `${resourceBuild ? `Every monitored passing job of build ${resourceBuild.buildId}.` : "Latest monitored passing run of each job in the selected range; pick a build to see one run."} Color emphasizes pressure, not duration; compare repeated runs of the same job before assigning causality.`;

    const selectedJobRuns = passingJobs.filter(({ job }) => job.jobName === jobSelect.value);
    const selectedResourceRuns = selectedJobRuns.filter(({ job }) => job.resourceUsage);
    const selected = updateResourceBuildSelector(selectedJobRuns);
    if (!selected) {
      document.querySelector("#resource-job-summary").innerHTML =
        '<span class="muted small">No repository timeline or resource-monitor data for this job in the selected range.</span>';
      document.querySelector("#resource-history").innerHTML = "";
      document.querySelector("#resource-attribution").innerHTML =
        '<p class="muted small">No attribution data for the selected job.</p>';
      document.querySelector("#resource-external").innerHTML = "";
      document.querySelector("#resource-compiler-servers").innerHTML = "";
    } else {
      renderSelectedResourceJob(selectedResourceRuns, selected);
    }

    document.querySelector("#resource-jobs").innerHTML = table(
      ["Job", "Run", "Pressure", "CPU", "Memory", "Swap", "I/O", "Agent"],
      latestRuns
        .sort((left, right) => resourcePressureScore(right.job.resourceUsage) - resourcePressureScore(left.job.resourceUsage))
        .map(({ build, job }) => {
          const usage = job.resourceUsage;
          const memoryPct = memoryUtilization(usage);
          const ioValues = [usage.diskBusyPeakPct, usage.psiIoFullPeakPct]
            .filter((value) => value != null && Number.isFinite(value));
          const ioValue = ioValues.length === 0 ? null : Math.max(...ioValues);
          return [
            `${jobButton(job.jobName, build.buildId)}<span class="muted resource-platform">${escapeHtml(usage.os ?? "")}${usage.arch ? ` / ${escapeHtml(usage.arch)}` : ""}</span>`,
            `${formatDate(build.finishTime)}<br><span class="muted">${build.buildId}</span>`,
            resourcePressureBadges(usage),
            `${pressureCell(usage.cpuBusyAvgPct)}<span class="muted resource-metric-detail">sat ${formatPercent(usage.cpuSaturatedPct)}, over ${formatPercent(usage.cpuOversubscribedPct)}</span>`,
            `${pressureCell(memoryPct, 75, 90)}<span class="muted resource-metric-detail">${formatGB(usage.memUsedPeakGB)} / ${formatGB(usage.memTotalGB)}</span>`,
            pressureCell(usage.swapUsedPeakGB == null ? null : Math.min(100, usage.swapUsedPeakGB * 25), 1, 10, formatGB(usage.swapUsedPeakGB)),
            `${pressureCell(ioValue, 50, 80)}<span class="muted resource-metric-detail">disk ${formatPercent(usage.diskBusyPeakPct)}, PSI ${formatPercent(usage.psiIoFullPeakPct)}</span>`,
            escapeHtml(job.agentName ?? "n/a"),
          ];
        }),
    );
    wireJobButtons(document.querySelector("#resource-jobs"));
  }

  // "" shows the latest monitored run of each job in the range; a build ID shows that build's runs.
  function updateResourceRangeBuildSelector(monitored) {
    const builds = [...new Set(monitored.map(({ build }) => build))];
    const counts = new Map(builds.map((build) => [build, monitored.filter((entry) => entry.build === build).length]));
    const latest = document.createElement("option");
    latest.value = "";
    latest.textContent = "Latest run per job";
    resourceRangeBuildSelect.replaceChildren(latest, ...builds
      .slice()
      .reverse()
      .map((build) => {
        const option = document.createElement("option");
        option.value = String(build.buildId);
        option.textContent = `${formatDate(build.finishTime)} · ${build.buildNumber} · ${build.buildId} (${counts.get(build)} jobs)`;
        return option;
      }));
    const selected = builds.find((build) => String(build.buildId) === String(preferredResourceBuildId)) ?? null;
    resourceRangeBuildSelect.value = selected ? String(selected.buildId) : "";
    return selected;
  }

  function updateResourceRangeUrl() {
    const url = new URL(globalThis.location.href);
    if (resourceRangeBuildSelect.value) {
      url.searchParams.set("resourceBuild", resourceRangeBuildSelect.value);
    } else {
      url.searchParams.delete("resourceBuild");
    }
    globalThis.history.replaceState(null, "", url);
  }

  function updateResourceBuildSelector(selectedJobRuns) {
    const selectable = selectedJobRuns.filter(({ job }) => job.resourceUsage || job.repoTimeline);
    const selected = selectable.find(({ build }) => String(build.buildId) === String(preferredBuildId))
      ?? selectable.at(-1);

    resourceBuildSelect.replaceChildren(...selectable
      .slice()
      .reverse()
      .map(({ build }) => {
        const option = document.createElement("option");
        option.value = String(build.buildId);
        option.textContent = `${formatDate(build.finishTime)} · ${build.buildNumber} · ${build.buildId}`;
        return option;
      }));
    resourceBuildSelect.disabled = selectable.length === 0;
    if (selected) {
      resourceBuildSelect.value = String(selected.build.buildId);
      preferredBuildId = resourceBuildSelect.value;
    } else {
      preferredBuildId = null;
    }
    return selected;
  }

  function renderSelectedResourceJob(selectedRuns, selected) {
    renderResourceHistory(selectedRuns);
    const { build, job } = selected;
    const usage = job.resourceUsage;
    if (!usage) {
      document.querySelector("#resource-job-summary").innerHTML =
        `<span class="muted small">No resource-monitor data is available for build ${build.buildId}; repository timings are shown below when available.</span>`;
      document.querySelector("#resource-attribution").innerHTML =
        '<p class="muted small">No attribution data for the selected build.</p>';
      document.querySelector("#resource-external").innerHTML = "";
      document.querySelector("#resource-compiler-servers").innerHTML = "";
      return;
    }

    document.querySelector("#resource-job-summary").innerHTML = [
      stat("Agent", escapeHtml(job.agentName ?? "n/a")),
      stat("CPU", `${formatPercent(usage.cpuBusyAvgPct)} busy / ${formatPercent(usage.cpuSaturatedPct)} saturated / ${formatPercent(usage.cpuOversubscribedPct)} oversubscribed`),
      stat("Scheduler", `${usage.cpuCount ?? "n/a"} cores / load ${formatNumber(usage.load1mPeak)} / runnable ${formatNumber(usage.runnablePeak)} / blocked ${formatNumber(usage.blockedPeak)}`),
      stat("CPU waits", `${formatPercent(usage.cpuIowaitAvgPct)} I/O wait / ${formatPercent(usage.cpuStealAvgPct)} steal / ${formatPercent(usage.cgroupCpuThrottledPeakPct)} throttled`),
      stat("Memory", `${formatGB(usage.memUsedPeakGB)} / ${formatGB(usage.memTotalGB)} peak / ${formatGB(usage.memAvailableMinGB)} minimum available`),
      stat("Memory details", `${formatGB(usage.memDirtyPeakGB)} dirty / ${formatGB(usage.cgroupMemoryPeakGB)} cgroup peak`),
      stat("Swap", `${formatGB(usage.swapUsedPeakGB)} peak / ${formatGB(usage.swapInGB)} in / ${formatGB(usage.swapOutGB)} out`),
      stat("Disk", `${formatGB(usage.diskReadGB)} read / ${formatGB(usage.diskWriteGB)} write / ${formatPercent(usage.diskBusyPeakPct)} busy / queue ${formatNumber(usage.diskQueuePeak)}`),
      stat("Disk headroom", `${formatGB(usage.diskFreeMinGB)} minimum free`),
      stat("PSI some", `CPU ${formatPercent(usage.psiCpuSomePeakPct)} / memory ${formatPercent(usage.psiMemorySomePeakPct)} / I/O ${formatPercent(usage.psiIoSomePeakPct)}`),
      stat("PSI full", `memory ${formatPercent(usage.psiMemoryFullPeakPct)} / I/O ${formatPercent(usage.psiIoFullPeakPct)}`),
      stat("Faults", faultsDescription(usage)),
      stat("CPU attribution", `${minutesOrNA(usage.compilerServerCpuMinutes)} compiler / ${usage.buildUnattributedCpuMinutes == null ? "" : `${minutesOrNA(usage.buildUnattributedCpuMinutes)} build unattributed / `}${minutesOrNA(usage.unattributedCpuMinutes)} unattributed / ${minutesOrNA(usage.otherProcessesCpuMinutes)} other`),
      ...optionalResourceStats(usage),
    ].join("");

    renderResourceAttribution(usage);
  }

  function renderResourceHistory(selectedRuns) {
    const history = selectedRuns.slice(-12).reverse();
    document.querySelector("#resource-history").innerHTML =
      `<div class="resource-history-grid">
        ${["Run", "CPU busy", "Saturated", "Oversubscribed", "Memory", "Swap", "I/O PSI", "I/O wait"].map((header) =>
          `<span class="resource-header">${header}</span>`).join("")}
        ${history.map(({ build: runBuild, job: runJob }) => {
          const run = runJob.resourceUsage;
          return [
            `<span>${formatDate(runBuild.finishTime)}<br><span class="muted">${runBuild.buildId}</span></span>`,
            pressureCell(run.cpuBusyAvgPct),
            pressureCell(run.cpuSaturatedPct),
            pressureCell(run.cpuOversubscribedPct),
            pressureCell(memoryUtilization(run), 75, 90, `${formatPercent(memoryUtilization(run))}<br><span class="muted">${formatGB(run.memUsedPeakGB)}</span>`),
            pressureCell(run.swapUsedPeakGB == null ? null : Math.min(100, run.swapUsedPeakGB * 25), 1, 10, formatGB(run.swapUsedPeakGB)),
            pressureCell(run.psiIoFullPeakPct, 10, 30),
            pressureCell(run.cpuIowaitAvgPct, 5, 15),
          ].join("");
        }).join("")}
      </div>`;
  }

  function normalizeToolsetPath(path) {
    const parts = [];
    for (const part of String(path ?? "").replace(/\\/g, "/").split("/")) {
      if (part === ".") {
        continue;
      }
      if (part === ".." && parts.length > 0 && parts[parts.length - 1] !== "..") {
        parts.pop();
        continue;
      }
      parts.push(part);
    }
    return parts.join("/");
  }

  // Clients of one toolset path share a single server, so concurrent servers for the same normalized
  // toolset mean some clients reached it through a different (non-normalized) path and got their own pipe.
  function compilerServerFindings(servers) {
    const items = servers.map((server, index) => {
      const raw = String(server.toolset ?? "").replace(/\\/g, "/");
      const normalized = normalizeToolsetPath(raw);
      return {
        server,
        index,
        raw,
        key: normalized.toLowerCase(),
        nonNormalized: raw !== "" && raw !== normalized,
        duplicateOf: null,
        restartOf: null,
        alongside: [],
      };
    });
    const known = (item) => item.server.firstMinute != null && item.server.lastMinute != null;
    const overlaps = (left, right) => known(left) && known(right)
      && left.server.firstMinute <= right.server.lastMinute && right.server.firstMinute <= left.server.lastMinute;
    // Prefer the normalized path, then the earlier start, as the server that should have been shared.
    const rank = (item) => [item.nonNormalized ? 1 : 0, item.server.firstMinute ?? Infinity, item.index];
    const before = (left, right) => {
      const [a, b] = [rank(left), rank(right)];
      for (let position = 0; position < a.length; position++) {
        if (a[position] !== b[position]) {
          return a[position] < b[position];
        }
      }
      return false;
    };

    for (const item of items) {
      for (const other of items) {
        if (other === item) {
          continue;
        }
        if (overlaps(item, other)) {
          if (item.key !== "" && other.key === item.key) {
            if (before(other, item) && (!item.duplicateOf || before(other, item.duplicateOf))) {
              item.duplicateOf = other;
            }
          } else {
            item.alongside.push(other);
          }
        } else if (item.key !== "" && other.raw === item.raw && known(item) && known(other)
          && other.server.lastMinute < item.server.firstMinute
          && (!item.restartOf || other.server.lastMinute > item.restartOf.server.lastMinute)) {
          item.restartOf = other;
        }
      }
    }

    const events = items.filter(known).flatMap((item) => [
      [item.server.firstMinute, 1],
      [item.server.lastMinute, -1],
    ]).sort((left, right) => left[0] - right[0] || right[1] - left[1]);
    let running = 0;
    let peak = items.length > 0 ? 1 : 0;
    for (const [, delta] of events) {
      running += delta;
      peak = Math.max(peak, running);
    }
    return { items, peak };
  }

  function renderResourceAttribution(usage) {
    const groups = usage.groups ?? [];
    document.querySelector("#resource-attribution").innerHTML = table(
      ["Group", "CPU", "Job CPU", "Peak memory", "Active", "Starts", "Read", "Write"],
      groups.map((group) => [
        `<strong>${escapeHtml(group.name)}</strong>`,
        minutesOrNA(group.cpuMinutes),
        minutesOrNA(group.jobCpuMinutes),
        formatGB(group.peakMemoryGB),
        minutesOrNA(group.activeMinutes),
        formatInteger(group.processStarts),
        formatGB(group.readGB),
        formatGB(group.writeGB),
      ]),
    );
    const servers = usage.compilerServers ?? [];
    const findings = compilerServerFindings(servers);
    const serverNumber = (item) => findings.items.indexOf(item) + 1;
    const span = (server) => server.firstMinute == null ? "" : ` (${formatNumber(server.firstMinute)}-${formatNumber(server.lastMinute)} min)`;
    const flagged = findings.items.filter((item) => item.nonNormalized || item.duplicateOf);
    const duplicates = findings.items.filter((item) => item.duplicateOf);
    const nonNormalized = findings.items.filter((item) => item.nonNormalized);
    const problems = [
      duplicates.length > 0
        ? `${duplicates.length} redundant ${duplicates.length === 1 ? "server" : "servers"} ran alongside a server of the same toolset (${minutesOrNA(duplicates.reduce((sum, item) => sum + (item.server.cpuMinutes ?? 0), 0))} CPU, ${formatGB(duplicates.reduce((sum, item) => sum + (item.server.peakMemoryGB ?? 0), 0))} peak memory, separate caches)`
        : null,
      nonNormalized.length > 0
        ? `${nonNormalized.length} ${nonNormalized.length === 1 ? "server was" : "servers were"} started from a non-normalized toolset path, which gets its own pipe (dotnet/roslyn#86732)`
        : null,
    ].filter(Boolean);
    const summary = problems.length > 0
      ? `<p class="compiler-warning">⚠ ${problems.join("; ")}. Up to ${findings.peak} servers ran at once.</p>`
      : `<p class="muted small">${findings.peak > 1 ? `Up to ${findings.peak} servers ran at once, each from a different toolset.` : "At most one server ran at a time."}</p>`;
    document.querySelector("#resource-compiler-servers").innerHTML = servers.length === 0
      ? ""
      : `<h3>Compiler servers${flagged.length > 0 ? ` <span class="badge badge-warn">⚠ ${flagged.length}</span>` : ""}</h3>${summary}${table(
        ["#", "Toolset", "CPU", "Peak memory", "Seen", "Largest users (estimated)", "Checks"],
        findings.items.slice(0, 8).map((item) => {
          const { server } = item;
          const checks = [];
          if (item.nonNormalized) {
            checks.push(`<span class="badge badge-warn" title="The toolset path is not normalized. Roslyn derives the server's pipe name from the path as given, so clients using this path start their own server instead of sharing the one for the normalized path (dotnet/roslyn#86732).">⚠ non-normalized path</span>`);
          }
          if (item.duplicateOf) {
            checks.push(`<span class="badge badge-warn" title="Server #${serverNumber(item.duplicateOf)}${escapeHtml(span(item.duplicateOf.server))} runs the same toolset and was already running. Clients of one toolset normally share a single server.">⚠ duplicates #${serverNumber(item.duplicateOf)}</span>`);
          }
          if (item.restartOf) {
            checks.push(`<span class="badge" title="Same toolset path as server #${serverNumber(item.restartOf)}, which had already exited. This is usually a restart after the idle timeout.">restart of #${serverNumber(item.restartOf)}</span>`);
          }
          if (checks.length === 0 && item.alongside.length > 0) {
            checks.push(`<span class="badge" title="Servers from a different toolset ran at the same time. That is expected for a repository's own toolset, such as roslyn's bootstrap compiler, but each server holds its own memory.">alongside ${item.alongside.map((other) => `#${serverNumber(other)}`).join(", ")}</span>`);
          }
          return [
            serverNumber(item),
            `<code>${escapeHtml(server.toolset ?? "unknown")}</code>${server.owner ? ` <span class="muted">(${escapeHtml(server.owner)})</span>` : ""}`,
            minutesOrNA(server.cpuMinutes),
            formatGB(server.peakMemoryGB),
            server.firstMinute == null ? "n/a" : `${formatNumber(server.firstMinute)}-${formatNumber(server.lastMinute)} min`,
            Object.entries(server.repos ?? {})
              .map(([repository, cpu]) => `${escapeHtml(repository)} ${minutesOrNA(cpu)}`)
              .join(", ") || '<span class="muted">n/a</span>',
            checks.join(" ") || '<span class="muted">ok</span>',
          ];
        }),
      )}`;
    const external = usage.externalProcesses ?? [];
    document.querySelector("#resource-external").innerHTML = external.length === 0
      ? ""
      : `<span class="muted small">Top external processes:</span>${external
        .map((process) => badge("external", [
          process.name,
          process.cpuMinutes == null ? null : `${process.cpuMinutes.toFixed(1)} min`,
          process.peakCores == null ? null : `peak ${process.peakCores.toFixed(2)} cores`,
        ].filter(Boolean).join(" ")))
        .join("")}`;
  }

  // Fields from resource monitor v2 that older runs or other platforms do not report.
  function optionalResourceStats(usage) {
    const stats = [];
    const machine = machineDescription(usage);
    if (machine) stats.push(stat("Machine", machine));
    if (usage.commitPeakGB != null) {
      stats.push(stat("Commit", `${formatGB(usage.commitPeakGB)} / ${formatGB(usage.commitLimitGB)} peak${usage.buildCommitPeakGB == null ? "" : ` / ${formatGB(usage.buildCommitPeakGB)} build peak`}`));
    }
    if (usage.memPressurePeakLevel != null || usage.memCompressedPeakGB != null) {
      const levels = { 1: "normal", 2: "warning", 4: "critical" };
      stats.push(stat("Memory pressure", `${levels[usage.memPressurePeakLevel] ?? "n/a"} peak / ${formatPercent(usage.memPressureWarnPct)} at warning+ / ${formatGB(usage.memCompressedPeakGB)} compressed`));
    }
    if (usage.buildCpuMinutes != null) {
      stats.push(stat("Build job", `${minutesOrNA(usage.buildCpuMinutes)} CPU / ${formatInteger(usage.buildProcessStarts)} process starts / ${formatGB(usage.buildReadGB)} read / ${formatGB(usage.buildWriteGB)} write`));
    }
    if (usage.netRxGB != null || usage.processStarts != null) {
      stats.push(stat("Network / processes", `${formatGB(usage.netRxGB)} received / ${formatGB(usage.netTxGB)} sent / ${formatInteger(usage.processStarts)} process starts`));
    }
    return stats;
  }

  function resourcePressureBadges(usage) {
    const labels = [];
    if ((usage.cpuSaturatedPct ?? 0) >= 50) labels.push(["hot", "CPU saturated"]);
    if ((usage.cpuOversubscribedPct ?? 0) >= 25) labels.push(["warn", "Oversubscribed"]);
    if (memoryUtilization(usage) >= 85) labels.push(["hot", "Memory"]);
    if ((commitUtilization(usage) ?? 0) >= 90) labels.push(["hot", "Commit"]);
    if ((usage.memPressurePeakLevel ?? 0) >= 4) labels.push(["hot", "Memory pressure"]);
    else if ((usage.memPressurePeakLevel ?? 0) >= 2) labels.push(["warn", "Memory pressure"]);
    if ((usage.swapUsedPeakGB ?? 0) > 0.05) labels.push(["warn", "Swap"]);
    if ((usage.psiIoFullPeakPct ?? 0) >= 10 || (usage.diskBusyPeakPct ?? 0) >= 80) labels.push(["warn", "I/O"]);
    if ((usage.cgroupCpuThrottledPeakPct ?? 0) >= 5) labels.push(["hot", "Throttled"]);
    return labels.length === 0
      ? badge("transient", "Low")
      : labels.map(([kind, label]) => badge(kind, label)).join(" ");
  }

  function resourcePressureScore(usage) {
    return Math.max(
      usage.cpuSaturatedPct ?? 0,
      usage.cpuOversubscribedPct ?? 0,
      memoryUtilization(usage),
      commitUtilization(usage) ?? 0,
      (usage.memPressurePeakLevel ?? 0) >= 4 ? 90 : (usage.memPressurePeakLevel ?? 0) >= 2 ? 70 : 0,
      (usage.swapUsedPeakGB ?? 0) > 0.05 ? 70 : 0,
      usage.diskBusyPeakPct ?? 0,
      (usage.psiIoFullPeakPct ?? 0) * 3,
      (usage.cgroupCpuThrottledPeakPct ?? 0) * 3,
    );
  }

  function memoryUtilization(usage) {
    return usage.memUsedPeakGB != null && usage.memTotalGB
      ? 100 * usage.memUsedPeakGB / usage.memTotalGB
      : null;
  }

  function commitUtilization(usage) {
    return usage.commitPeakGB != null && usage.commitLimitGB
      ? 100 * usage.commitPeakGB / usage.commitLimitGB
      : null;
  }

  function machineDescription(usage) {
    return [
      usage.cpuModel,
      usage.processArch ? `${usage.processArch} process` : null,
      usage.cpuLimitCores != null ? `${formatNumber(usage.cpuLimitCores)} core limit` : null,
      usage.container ? "container" : null,
      usage.filesystem,
      usage.image,
    ].filter(Boolean).map(escapeHtml).join(" / ");
  }

  function faultsDescription(usage) {
    const kinds = { "hard-faults": "hard faults", "page-ins": "page-ins", "major-faults": "major faults" };
    return usage.majorFaults == null
      ? "n/a"
      : `${formatInteger(usage.majorFaults)} ${kinds[usage.majorFaultsKind] ?? ""}`.trim();
  }

  function pressureCell(value, warning = 50, hot = 75, content = null) {
    if (value == null || !Number.isFinite(value)) {
      return '<span class="muted">n/a</span>';
    }
    const level = value >= hot ? "hot" : value >= warning ? "warn" : "";
    const pressure = Math.max(0, Math.min(100, value));
    return `<span class="pressure-cell ${level}" style="--pressure: ${pressure.toFixed(1)}%">${content ?? formatPercent(value)}</span>`;
  }

  function renderInvestigations() {
    const signalLookup = new Map(
      data.signals.map((signal) => [`${signal.buildId}|${signal.jobName}`, signal]),
    );
    document.querySelector("#investigation-count").textContent =
      `${view.investigations.length} explained signals`;
    investigations.innerHTML = view.investigations.length === 0
      ? '<p class="muted small">No investigations in the selected range.</p>'
      : [...view.investigations]
      .sort((left, right) => right.buildId - left.buildId)
      .map((investigation) => {
        const signal = signalLookup.get(`${investigation.buildId}|${investigation.jobName}`);
        const pathText = investigation.criticalPath
          .map((entry) => `${entry.repository} ${signed(entry.impactMinutes)} min`)
          .join(" -> ");
        return `<article class="investigation">
          <div class="investigation-top">
            <button type="button" data-job="${escapeHtml(investigation.jobName)}">
              ${escapeHtml(investigation.jobName)}
              <span class="muted"> / build ${investigation.buildId}</span>
            </button>
            <span class="impact">${signal ? signed(signal.impactMinutes) : ""} min</span>
          </div>
          <p>${escapeHtml(investigation.summary)}</p>
          <p class="cause">${escapeHtml(investigation.causeSummary)}</p>
          <div class="path">${escapeHtml(pathText)}</div>
        </article>`;
      })
      .join("");

    wireJobButtons(investigations);
  }

  function getCriticalPathRow(jobName, runs) {
    const timelineRuns = runs.filter((job) => job.repoTimeline);
    if (timelineRuns.length === 0) return null;

    const pathCounts = new Map();
    for (const { repoTimeline: timeline } of timelineRuns) {
      const key = timeline.criticalPath.join(">");
      pathCounts.set(key, (pathCounts.get(key) ?? 0) + 1);
    }
    const [pathKey, pathRuns] = [...pathCounts.entries()].sort((left, right) => right[1] - left[1])[0];
    const path = pathKey ? pathKey.split(">") : [];
    const matching = timelineRuns.filter((job) => job.repoTimeline.criticalPath.join(">") === pathKey);
    const wall = median(timelineRuns.map((job) => job.repoTimeline.wallMinutes));
    const segments = path.map((repository) => {
      const entries = matching
        .map((job) => {
          const interval = job.repoTimeline.repos.find((repo) => repo.repository === repository);
          const resources = job.resourceUsage?.repos?.find((repo) => repo.repository === repository);
          return interval ? { interval, resources } : null;
        })
        .filter(Boolean);
      const resourceEntries = entries.map((entry) => entry.resources).filter(Boolean);
      const latestResources = resourceEntries.at(-1);
      return {
        repository,
        start: median(entries.map((entry) => entry.interval.startMinute ?? 0)),
        duration: median(entries.map((entry) => entry.interval.durationMinutes)),
        cpuMinutes: medianOrNull(resourceEntries.map((entry) => entry.cpuMinutes)),
        jobCpuMinutes: medianOrNull(resourceEntries.map((entry) => entry.jobCpuMinutes)),
        compilerServerCpuMinutes: medianOrNull(resourceEntries.map((entry) => entry.compilerServerCpuMinutes)),
        soloPct: medianOrNull(resourceEntries.map((entry) => entry.soloPct)),
        peakMemoryGB: medianOrNull(resourceEntries.map((entry) => entry.peakMemoryGB)),
        readGB: medianOrNull(resourceEntries.map((entry) => entry.readGB)),
        writeGB: medianOrNull(resourceEntries.map((entry) => entry.writeGB)),
        machineBusyPct: medianOrNull(resourceEntries.map((entry) => entry.machineBusyPct)),
        otherCores: medianOrNull(resourceEntries.map((entry) => entry.otherCores)),
        contenders: latestResources?.contenders ?? {},
      };
    });
    const repoTotal = median(timelineRuns.map((job) =>
      job.repoTimeline.repos.reduce((sum, repo) => sum + repo.durationMinutes, 0)));
    return {
      jobName,
      wall,
      repoTotal,
      repoCount: timelineRuns.at(-1).repoTimeline.repos.length,
      runs: timelineRuns.length,
      pathRuns,
      segments,
      dominant: segments.reduce((best, segment) =>
        !best || segment.duration > best.duration ? segment : best, null),
    };
  }

  function getCriticalPathRunRow(jobName, job) {
    const timeline = job.repoTimeline;
    if (!timeline) return null;

    const segments = timeline.criticalPath
      .map((repository) => {
        const interval = timeline.repos.find((repo) => repo.repository === repository);
        if (!interval) return null;
        const resources = job.resourceUsage?.repos?.find((repo) => repo.repository === repository);
        return {
          repository,
          start: interval.startMinute ?? 0,
          duration: interval.durationMinutes,
          cpuMinutes: resources?.cpuMinutes ?? null,
          jobCpuMinutes: resources?.jobCpuMinutes ?? null,
          compilerServerCpuMinutes: resources?.compilerServerCpuMinutes ?? null,
          soloPct: resources?.soloPct ?? null,
          peakMemoryGB: resources?.peakMemoryGB ?? null,
          readGB: resources?.readGB ?? null,
          writeGB: resources?.writeGB ?? null,
          machineBusyPct: resources?.machineBusyPct ?? null,
          otherCores: resources?.otherCores ?? null,
          contenders: resources?.contenders ?? {},
        };
      })
      .filter(Boolean);
    const repoTotal = timeline.repos.reduce((sum, repo) => sum + repo.durationMinutes, 0);
    return {
      jobName,
      wall: timeline.wallMinutes,
      repoTotal,
      repoCount: timeline.repos.length,
      runs: 1,
      pathRuns: 1,
      segments,
      dominant: segments.reduce((best, segment) =>
        !best || segment.duration > best.duration ? segment : best, null),
    };
  }

  // State of the selected build's repository timeline, shared by the hover readout and the click handlers.
  let selectedTimeline = null;
  let timelineWired = false;

  function renderSelectedJobPath() {
    const build = view.builds.find((candidate) =>
      String(candidate.buildId) === resourceBuildSelect.value);
    const job = build?.jobs.find((candidate) =>
      candidate.jobName === jobSelect.value && isPassing(candidate));
    const row = job ? getCriticalPathRunRow(jobSelect.value, job) : null;
    const container = document.querySelector("#selected-parallelism");
    wireTimeline(container);
    if (!row) {
      selectedTimeline = null;
      container.innerHTML = '<p class="muted small">No repository timeline is available for the selected job and build.</p>';
      renderTimelineDetail();
      return;
    }

    selectedTimeline = timelineState(job, row);
    container.innerHTML =
      `<p class="muted small">${minutes(row.wall)} repo wall · ${(row.repoTotal / row.wall).toFixed(2)}x parallelism · ${row.repoCount} repos</p>` +
      timelineChart(selectedTimeline);
    renderTimelineDetail();
  }

  function timelineState(job, row, includeWindows = true) {
    const repos = job.repoTimeline.repos
      .map((repo) => {
        const start = repo.startMinute ?? 0;
        return { repository: repo.repository, start, end: start + repo.durationMinutes, duration: repo.durationMinutes };
      })
      .sort((left, right) => left.start - right.start || left.repository.localeCompare(right.repository));
    return {
      job,
      row,
      repos,
      scale: Math.max(row.wall, ...repos.map((repo) => repo.end), 1),
      critical: new Set(row.segments.map((segment) => segment.repository)),
      windows: includeWindows ? job.criticalPathInsights?.underusedWindows ?? [] : [],
      selection: null,
    };
  }

  function timelinePercent(minute) {
    return `${(100 * minute / selectedTimeline.scale).toFixed(3)}%`;
  }

  function timelineChart(state) {
    const { row, repos, scale, critical, windows } = state;
    const pct = (minute) => `${(100 * minute / scale).toFixed(3)}%`;
    const step = [1, 2, 5, 10, 15, 20, 30, 60].find((candidate) => scale / candidate <= 10) ?? 120;
    const ticks = [];
    for (let minute = 0; minute <= scale; minute += step) ticks.push(minute);

    const axis = ticks.map((minute) => `<span class="gantt-tick" style="left: ${pct(minute)}">${minute}</span>`).join("");
    const grid = ticks.map((minute) => `<span class="gantt-gridline" style="left: ${pct(minute)}"></span>`).join("");
    const pathBars = row.segments.map((segment) => `<span class="gantt-bar critical" data-repo="${escapeHtml(segment.repository)}"
        style="left: ${pct(segment.start)}; width: max(2px, ${pct(segment.duration)}); --repo-color: ${repoColor(segment.repository)}">${segment.duration / scale >= 0.08 ? escapeHtml(segment.repository) : ""}</span>`).join("");
    const windowMarks = windows.map((window, index) => `<button type="button" class="gantt-window" data-window="${index}"
        style="left: ${pct(window.startMinute)}; width: max(5px, ${pct(window.durationMinutes)})"
        aria-label="Underused window: ${escapeHtml(window.repository)} at ${window.startMinute.toFixed(1)} min"></button>`).join("");
    const windowBands = windows.map((window) =>
      `<span class="gantt-window-band" style="left: ${pct(window.startMinute)}; width: ${pct(window.durationMinutes)}"></span>`).join("");
    const lanes = repos.map((repo) => {
      const criticalClass = critical.has(repo.repository) ? " critical" : "";
      return `<div class="gantt-row gantt-lane${criticalClass}" data-repo="${escapeHtml(repo.repository)}">
          <span class="gantt-label">${escapeHtml(repo.repository)}</span>
          <div class="gantt-track"><span class="gantt-bar${criticalClass}"
            style="left: ${pct(repo.start)}; width: max(2px, ${pct(repo.duration)}); --repo-color: ${repoColor(repo.repository)}"></span></div>
        </div>`;
    }).join("");

    return `<div class="gantt">
        <div class="gantt-row gantt-axis"><span class="gantt-label"></span><div class="gantt-track">${axis}</div></div>
        <div class="gantt-body">
          <div class="gantt-row gantt-path"><span class="gantt-label">Critical path</span><div class="gantt-track">${pathBars}${windowMarks}</div></div>
          ${lanes}
          <div class="gantt-overlay">${grid}${windowBands}<span class="gantt-range" hidden></span><span class="gantt-cursor" hidden></span></div>
        </div>
        <div class="gantt-row gantt-axis-label"><span class="gantt-label"></span><div class="gantt-track">Minutes since the first repository started</div></div>
      </div>
      <div class="chart-tooltip gantt-readout" hidden></div>`;
  }

  function wireTimeline(container) {
    if (timelineWired) return;
    timelineWired = true;
    const detail = document.querySelector("#selected-path-detail");

    container.addEventListener("mousemove", (event) => {
      const state = selectedTimeline;
      const body = container.querySelector(".gantt-body");
      const readout = container.querySelector(".gantt-readout");
      const cursor = container.querySelector(".gantt-cursor");
      if (!state || !body || !readout || !cursor) return;
      const track = body.querySelector(".gantt-path .gantt-track").getBoundingClientRect();
      const bounds = body.getBoundingClientRect();
      if (event.clientX < track.left || event.clientX > track.right || event.clientY < bounds.top || event.clientY > bounds.bottom) {
        readout.hidden = true;
        cursor.hidden = true;
        return;
      }
      const minute = (event.clientX - track.left) / track.width * state.scale;
      cursor.style.left = timelinePercent(minute);
      cursor.hidden = false;
      readout.innerHTML = timelineReadout(state, minute, event.target);
      readout.hidden = false;
      const x = event.clientX + 16 + readout.offsetWidth > window.innerWidth ? event.clientX - 16 - readout.offsetWidth : event.clientX + 16;
      readout.style.left = `${Math.max(4, x)}px`;
      readout.style.top = `${Math.min(event.clientY + 16, window.innerHeight - readout.offsetHeight - 4)}px`;
    });
    container.addEventListener("mouseleave", () => {
      container.querySelector(".gantt-readout")?.setAttribute("hidden", "");
      container.querySelector(".gantt-cursor")?.setAttribute("hidden", "");
    });

    const onClick = (event) => {
      if (!selectedTimeline) return;
      const windowMark = event.target.closest("[data-window]");
      const repo = event.target.closest("[data-repo]");
      let selection = null;
      if (windowMark) selection = { type: "window", index: Number(windowMark.dataset.window) };
      else if (repo) selection = { type: "repo", repository: repo.dataset.repo };
      else if (!event.target.closest("[data-clear]")) return;
      const current = selectedTimeline.selection;
      const same = current && selection && current.type === selection.type &&
        current.index === selection.index && current.repository === selection.repository;
      selectTimeline(same ? null : selection);
    };
    container.addEventListener("click", onClick);
    detail.addEventListener("click", onClick);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && selectedTimeline?.selection) selectTimeline(null);
    });
  }

  function timelineReadout(state, minute, target) {
    const building = state.repos.filter((repo) => repo.start <= minute && minute < repo.end);
    const window = state.windows.find((candidate) =>
      candidate.startMinute <= minute && minute < candidate.startMinute + candidate.durationMinutes);
    const lines = building.map((repo) =>
      `<div><i class="repo-dot" style="--repo-color: ${repoColor(repo.repository)}"></i>${state.critical.has(repo.repository) ? `<b>${escapeHtml(repo.repository)}</b>` : escapeHtml(repo.repository)} <small>${repo.start.toFixed(1)}-${repo.end.toFixed(1)} min</small></div>`);
    const underused = window
      ? `<div class="tooltip-signal">Underused: CPU ${formatPercent(window.cpuBusyAvgPct)} average${target.closest("[data-window]") ? "; click for tasks" : ""}</div>`
      : "";
    return `<strong>${minute.toFixed(1)} min · ${building.length} building</strong>${lines.join("")}${underused}`;
  }

  function selectTimeline(selection) {
    const state = selectedTimeline;
    const container = document.querySelector("#selected-parallelism");
    state.selection = selection;
    let range = null;
    if (selection?.type === "window") {
      const window = state.windows[selection.index];
      range = { start: window.startMinute, end: window.startMinute + window.durationMinutes };
    } else if (selection?.type === "repo") {
      range = state.repos.find((repo) => repo.repository === selection.repository);
    }

    const rangeMark = container.querySelector(".gantt-range");
    rangeMark.hidden = !range;
    if (range) {
      rangeMark.style.left = timelinePercent(range.start);
      rangeMark.style.width = timelinePercent(range.end - range.start);
    }
    for (const lane of container.querySelectorAll(".gantt-lane")) {
      const repo = state.repos.find((candidate) => candidate.repository === lane.dataset.repo);
      lane.classList.toggle("dimmed", Boolean(range) && overlapMinutes(repo, range) < 0.05);
      lane.classList.toggle("selected", selection?.type === "repo" && selection.repository === repo.repository);
    }
    for (const mark of container.querySelectorAll("[data-window]")) {
      mark.classList.toggle("selected", selection?.type === "window" && selection.index === Number(mark.dataset.window));
    }
    renderTimelineDetail();
    if (selection) document.querySelector("#selected-path-detail").scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  function overlapMinutes(left, right) {
    return Math.max(0, Math.min(left.end, right.end) - Math.max(left.start, right.start));
  }

  function underusedSummary(insights) {
    if (!insights) {
      return "Underused windows are not available for this build: critical-path insights are extracted from root binlogs collected since that feature was added.";
    }
    const windows = insights.underusedWindows ?? [];
    if (windows.length === 0) {
      return `No underused window: the critical path never ran alone at ${insights.cpuThresholdPct ?? 30}% CPU or less for a minute or more.`;
    }
    return `${minutes(insights.underusedMinutes ?? 0)} underused in ${windows.length} ${windows.length === 1 ? "window" : "windows"}: only one critical-path repository was building and machine CPU stayed at or below ${insights.cpuThresholdPct ?? 30}%.`;
  }

  function renderTimelineDetail() {
    const detail = document.querySelector("#selected-path-detail");
    const state = selectedTimeline;
    if (!state) {
      detail.innerHTML = "";
      return;
    }
    const insights = state.job.criticalPathInsights;
    const selection = state.selection;
    if (!selection) {
      detail.innerHTML = `<p class="muted small">${escapeHtml(underusedSummary(insights))}</p>`;
      return;
    }
    const close = '<button type="button" class="link-button gantt-detail-close" data-clear>Close</button>';

    if (selection.type === "window") {
      const window = state.windows[selection.index];
      // expensiveTasks is only collected when inner repository binlogs were analyzed.
      const hasInner = insights.expensiveTasks != null;
      const inner = [...new Set((insights.innerBinlogs ?? [])
        .map((binlog) => `${escapeHtml(binlog.repository)}${binlog.error ? " (failed)" : ""}`))]
        .join(", ");
      const activities = window.activities ?? [];
      detail.innerHTML = `<div class="gantt-detail">
          <div class="gantt-detail-header">
            <h4>Underused window ${selection.index + 1} of ${state.windows.length}</h4>
            <span class="muted small"><i class="repo-dot" style="--repo-color: ${repoColor(window.repository)}"></i>${escapeHtml(window.repository)} alone · ${window.startMinute.toFixed(1)}-${(window.startMinute + window.durationMinutes).toFixed(1)} min · ${minutes(window.durationMinutes)} · CPU ${formatPercent(window.cpuBusyAvgPct)} average, ${formatPercent(window.cpuBusyPeakPct)} peak</span>
            ${close}
          </div>
          <p class="muted small">${hasInner
            ? `The repository's binlog tasks that overlapped this window most, from the inner binlogs of ${inner || "no repository"}.`
            : "Inner binlogs were not analyzed for this build (only the 3 newest builds have them), so tasks are not attributed."}</p>
          ${activities.length === 0
            ? `<p class="muted small">${hasInner ? "No task in the repository's binlog overlapped this window." : ""}</p>`
            : table(["Task", "Overlap"], activities.map((activity) => [activityText(activity), `${activity.minutes.toFixed(1)} min`]))}
          ${window.untrackedMinutes > 0.1 ? `<p class="muted small">${window.untrackedMinutes.toFixed(1)} min of the window had no task.</p>` : ""}
        </div>`;
      return;
    }

    const repo = state.repos.find((candidate) => candidate.repository === selection.repository);
    const others = state.repos
      .filter((candidate) => candidate !== repo)
      .map((candidate) => ({ ...candidate, overlap: overlapMinutes(candidate, repo) }))
      .filter((candidate) => candidate.overlap >= 0.05)
      .sort((left, right) => right.overlap - left.overlap);
    // Minutes of the repository's interval during which no other repository was building.
    const intervals = others
      .map((candidate) => [Math.max(candidate.start, repo.start), Math.min(candidate.end, repo.end)])
      .sort((left, right) => left[0] - right[0]);
    let covered = 0;
    let coveredEnd = repo.start;
    for (const [start, end] of intervals) {
      if (end <= coveredEnd) continue;
      covered += end - Math.max(start, coveredEnd);
      coveredEnd = end;
    }
    const alone = Math.max(0, repo.duration - covered);
    const resources = resourceDetailsText(state.job.resourceUsage?.repos?.find((candidate) => candidate.repository === repo.repository) ?? {});
    const windows = state.windows
      .map((window, index) => ({ window, index }))
      .filter(({ window }) => window.repository === repo.repository);
    const isCritical = state.critical.has(repo.repository);
    detail.innerHTML = `<div class="gantt-detail">
        <div class="gantt-detail-header">
          <h4><i class="repo-dot" style="--repo-color: ${repoColor(repo.repository)}"></i>${escapeHtml(repo.repository)}</h4>
          <span class="muted small">${isCritical ? "critical path · " : ""}${repo.start.toFixed(1)}-${repo.end.toFixed(1)} min · ${minutes(repo.duration)} · alone for ${minutes(alone)} (${formatPercent(repo.duration > 0 ? 100 * alone / repo.duration : 0)})</span>
          ${close}
        </div>
        ${resources ? `<p class="muted small">${escapeHtml(resources)}</p>` : ""}
        ${windows.length === 0 ? "" : `<p class="small">Underused windows: ${windows.map(({ window, index }) =>
          `<button type="button" class="link-button" data-window="${index}">${window.startMinute.toFixed(1)} min (${minutes(window.durationMinutes)})</button>`).join(", ")}</p>`}
        ${others.length === 0
          ? '<p class="muted small">No other repository built at the same time.</p>'
          : table(
            ["Built in parallel", "Start", "End", "Overlap", `Share of ${escapeHtml(repo.repository)}`],
            others.map((other) => [
              `<button type="button" class="link-button" data-repo="${escapeHtml(other.repository)}"><i class="repo-dot" style="--repo-color: ${repoColor(other.repository)}"></i>${escapeHtml(other.repository)}</button>${state.critical.has(other.repository) ? ' <span class="muted">critical path</span>' : ""}`,
              `${other.start.toFixed(1)} min`,
              `${other.end.toFixed(1)} min`,
              minutes(other.overlap),
              formatPercent(repo.duration > 0 ? 100 * other.overlap / repo.duration : 0),
            ]),
          )}
      </div>`;
  }

  function activityText(activity) {
    const target = activity.target ? ` <span class="muted">(${escapeHtml(activity.target)})</span>` : "";
    const project = activity.project
      ? ` <span class="muted">in ${escapeHtml(activity.project)}${activity.projects ? ` +${activity.projects - 1} more` : ""}</span>`
      : "";
    const command = activity.command
      ? `<br><code class="command" title="${escapeHtml(activity.command)}">${escapeHtml(activity.command)}</code>`
      : "";
    return `<strong>${escapeHtml(activity.task)}</strong>${target}${project}${command}`;
  }

  function renderUnderusedJobs() {
    const latestByJob = new Map();
    for (const build of view.builds) {
      for (const job of build.jobs) {
        if (isPassing(job) && job.criticalPathInsights) latestByJob.set(job.jobName, { build, job });
      }
    }
    const rows = [...latestByJob.values()]
      .map(({ build, job }) => {
        const insights = job.criticalPathInsights;
        const windows = insights.underusedWindows ?? [];
        const topActivity = windows
          .flatMap((window) => window.activities ?? [])
          .reduce((best, activity) => !best || activity.minutes > best.minutes ? activity : best, null);
        return { build, job, insights, windows, topActivity };
      })
      .filter((row) => (row.insights.underusedMinutes ?? 0) > 0)
      .sort((left, right) => right.insights.underusedMinutes - left.insights.underusedMinutes);
    document.querySelector("#underused-jobs").innerHTML = latestByJob.size === 0
      ? '<p class="muted small">No build in the selected range has critical-path insights yet.</p>'
      : table(
        ["Job", "Run", "Underused", "Share of repo wall", "Windows", "Longest window", "Largest overlapping task"],
        rows.map(({ build, job, insights, windows, topActivity }) => {
          const longest = windows.reduce((best, window) =>
            !best || window.durationMinutes > best.durationMinutes ? window : best, null);
          return [
            jobButton(job.jobName),
            `${formatDate(build.finishTime)}<br><span class="muted">${build.buildId}</span>`,
            minutes(insights.underusedMinutes),
            job.repoTimeline?.wallMinutes ? formatPercent(100 * insights.underusedMinutes / job.repoTimeline.wallMinutes) : "n/a",
            windows.length,
            longest ? `${escapeHtml(longest.repository)} ${minutes(longest.durationMinutes)} <span class="muted">at ${longest.startMinute.toFixed(0)} min, CPU ${formatPercent(longest.cpuBusyAvgPct)}</span>` : "",
            topActivity ? `${activityText(topActivity)} <span class="muted">${topActivity.minutes.toFixed(1)} min</span>` : '<span class="muted">Not attributed</span>',
          ];
        }),
      );
    wireJobButtons(document.querySelector("#underused-jobs"));
  }

  function renderNoiseBands() {
    const container = document.querySelector("#noise-bands");
    if (!comparisonApi) {
      container.innerHTML = "";
      return;
    }
    const through = view.builds.at(-1).finishTime;
    const rows = jobs
      .map((jobName) => comparisonApi.noiseBands(data.builds, jobName, { before: through }))
      .filter((noise) => !noise.durationMinutes.insufficient)
      .map((noise) => ({ noise, width: noise.durationMinutes.p90 - noise.durationMinutes.p10 }))
      .sort((left, right) => right.width - left.width);
    document.querySelector("#noise-count").textContent = `${rows.length} jobs through ${formatDate(through)}`;
    container.innerHTML = table(
      ["Job", "Runs", "Whole job band (median)", "Width", "Width % of median", "Build task band", "Repository wall band", "Widest critical-path segment band"],
      rows.map(({ noise, width }) => {
        const widest = Object.entries(noise.segments)
          .filter(([, band]) => !band.insufficient)
          .map(([repository, band]) => ({ repository, band, width: band.p90 - band.p10 }))
          .sort((left, right) => right.width - left.width)[0];
        return [
          jobButton(noise.jobName),
          noise.runs,
          bandCell(noise.durationMinutes),
          minutes(width),
          formatPercent(100 * width / noise.durationMinutes.median),
          bandCell(noise.buildMinutes),
          bandCell(noise.wallMinutes),
          widest ? `${escapeHtml(widest.repository)} ${bandCell(widest.band)}` : '<span class="muted">n/a</span>',
        ];
      }),
    );
    wireJobButtons(container);
  }

  const compareSelected = document.querySelector("#compare-selected");
  const compareBaseline = document.querySelector("#compare-baseline");
  const compareCopy = document.querySelector("#compare-copy");
  let currentComparison = null;

  function initializeCompareSelectors() {
    const options = data.builds
      .slice()
      .reverse()
      .map((build) => [String(build.buildId), `${formatDate(build.finishTime)} · ${build.buildNumber} · ${build.buildId}${build.result === "failed" ? " (failed)" : ""}`]);
    for (const select of [compareSelected, compareBaseline]) {
      select.replaceChildren(...options.map(([value, label]) => {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        return option;
      }));
    }
    const ids = options.map(([value]) => value);
    const selectedId = ids.includes(parameters.get("compare")) ? parameters.get("compare") : ids[0];
    const selectedIndex = ids.indexOf(selectedId);
    const baselineId = ids.includes(parameters.get("base"))
      ? parameters.get("base")
      : ids[Math.min(selectedIndex + 1, ids.length - 1)];
    compareSelected.value = selectedId;
    compareBaseline.value = baselineId;
  }

  function comparisonRow(job, metric, extra = []) {
    return [
      jobButton(job.jobName),
      ...extra,
      metric.baseline == null ? "n/a" : metric.baseline.toFixed(1),
      metric.selected == null ? "n/a" : metric.selected.toFixed(1),
      comparisonApi.deltaText(metric),
      bandCell(metric.noise),
      noiseBadge(metric.position),
    ];
  }

  // A diverging bar chart of the jobs outside their noise band: minutes vs median, slower to the right.
  function comparisonChart(jobs) {
    const bars = comparisonApi.chartBars(jobs.map((job) => ({ label: job.jobName, value: job.duration.vsMedian, job })));
    if (bars.length === 0) return "";
    const rowHeight = 26;
    const top = 34;
    const plot = { labelRight: 420, left: 432, right: 1070, bottom: top + bars.length * rowHeight };
    const values = bars.map((bar) => bar.value);
    const rawMin = Math.min(0, ...values);
    const rawMax = Math.max(0, ...values);
    // Leave room for the value labels beyond the bar ends.
    const padding = (rawMax - rawMin) * 0.06;
    const step = [0.5, 1, 2, 5, 10, 20, 50].find((candidate) => (rawMax - rawMin + 2 * padding) / candidate <= 8) ?? 100;
    const min = rawMin < 0 ? Math.floor((rawMin - padding) / step) * step : 0;
    const max = rawMax > 0 ? Math.ceil((rawMax + padding) / step) * step : 0;
    const x = (value) => plot.left + (value - min) / (max - min) * (plot.right - plot.left);
    const ticks = [];
    for (let value = min; value <= max + step / 2; value += step) {
      ticks.push(
        `<line class="grid-line" x1="${x(value)}" x2="${x(value)}" y1="${top - 6}" y2="${plot.bottom}"></line>`,
        `<text class="tick-label" x="${x(value)}" y="${plot.bottom + 18}" text-anchor="middle">${comparisonApi.signedText(value, step < 1 ? 1 : 0)}</text>`,
      );
    }
    const rows = bars.map((bar, index) => {
      const { job, value } = bar;
      const y = top + index * rowHeight;
      const slower = value > 0;
      const band = job.duration.noise;
      const tooltip = `${job.jobName}: ${comparisonApi.signedText(value, 1, " min")} vs median ${band.median.toFixed(1)} `
        + `(noise band ${band.p10.toFixed(1)}-${band.p90.toFixed(1)}); baseline ${job.duration.baseline?.toFixed(1) ?? "n/a"} → selected ${job.duration.selected?.toFixed(1) ?? "n/a"} min`;
      return `<g class="compare-bar-row" data-job="${escapeHtml(job.jobName)}">
        <title>${escapeHtml(tooltip)}</title>
        <rect class="compare-bar-hit" x="0" y="${y}" width="${plot.right}" height="${rowHeight}"></rect>
        <text class="compare-bar-label" x="${plot.labelRight}" y="${y + rowHeight / 2 + 4}" text-anchor="end">${escapeHtml(job.jobName)}</text>
        <rect class="${slower ? "compare-bar-slower" : "compare-bar-faster"}" x="${x(Math.min(0, value))}" y="${y + 5}" width="${Math.max(1, Math.abs(x(value) - x(0)))}" height="${rowHeight - 10}" rx="2"></rect>
        <text class="tick-label" x="${x(value) + (slower ? 6 : -6)}" y="${y + rowHeight / 2 + 4}" text-anchor="${slower ? "start" : "end"}">${comparisonApi.signedText(value)}</text>
      </g>`;
    }).join("");
    const shown = bars.length < jobs.length ? ` · largest ${bars.length} of ${jobs.length}` : "";
    return `<svg viewBox="0 0 1100 ${plot.bottom + 30}" role="img" aria-label="Minutes vs median of the jobs outside their noise band">
      <text class="axis-label" x="${plot.left}" y="16">Minutes vs median · <tspan class="compare-legend-slower">■ slower</tspan> <tspan class="compare-legend-faster">■ faster</tspan>${shown}</text>
      ${ticks.join("")}
      ${rows}
      <line class="zero-line" x1="${x(0)}" x2="${x(0)}" y1="${top - 6}" y2="${plot.bottom}"></line>
    </svg>`;
  }

  function renderComparison() {
    if (!comparisonApi || data.builds.length === 0) return;
    const selected = data.builds.find((build) => String(build.buildId) === compareSelected.value);
    const baseline = data.builds.find((build) => String(build.buildId) === compareBaseline.value);
    if (!selected || !baseline) return;
    const comparison = comparisonApi.compareBuilds(selected, baseline, data.builds);
    const sections = ["#compare-chart", "#compare-changed", "#compare-jobs", "#compare-segments", "#compare-resources"];
    compareCopy.disabled = comparison.sameBuild;
    document.querySelector("#compare-results").hidden = comparison.sameBuild;
    if (comparison.sameBuild) {
      currentComparison = null;
      document.querySelector("#compare-summary").innerHTML =
        stat("Same build", "Selected and baseline are the same build. Pick a different baseline to compare.");
      for (const id of sections) document.querySelector(id).innerHTML = "";
      return;
    }
    currentComparison = comparison;
    const { summary } = comparison;
    const comparable = comparison.jobs.filter((job) => job.comparable);
    document.querySelector("#compare-summary").innerHTML = [
      stat("Compared jobs", `${summary.comparable}/${summary.jobs}`),
      stat("Slower than band", summary.above),
      stat("Faster than band", summary.below),
      stat("Within noise", summary.within),
      stat("Median job delta", summary.medianDeltaMinutes == null ? "n/a" : comparisonApi.signedText(summary.medianDeltaMinutes, 1, " min")),
      ...(summary.notPassing.length > 0 ? [stat("Not passing", escapeHtml(summary.notPassing.map((job) => job.jobName).join(", ")))] : []),
    ].join("");

    const headers = ["Job", "Baseline", "Selected", "Delta", "Noise band (median)", ""];
    const changed = comparable
      .filter((job) => ["above", "below"].includes(job.duration.position))
      .sort((left, right) => (right.duration.vsMedian ?? 0) - (left.duration.vsMedian ?? 0));
    document.querySelector("#compare-chart").innerHTML = comparisonChart(changed);
    document.querySelector("#compare-changed").innerHTML = changed.length === 0
      ? '<p class="muted small">No job is outside its noise band.</p>'
      : table(headers, changed.map((job) => comparisonRow(job, job.duration)));
    document.querySelector("#compare-jobs").innerHTML = table(
      [...headers, "Build task delta", "Build task band", ""],
      [...comparable]
        .sort((left, right) => (right.duration.delta ?? 0) - (left.duration.delta ?? 0))
        .map((job) => {
          const hasBuild = job.build.selected != null || job.build.baseline != null;
          return [
            ...comparisonRow(job, job.duration),
            hasBuild ? comparisonApi.deltaText(job.build) : "–",
            hasBuild ? bandCell(job.build.noise) : "–",
            hasBuild ? noiseBadge(job.build.position) : "",
          ];
        }),
    );

    const segments = comparable
      .flatMap((job) => (job.criticalPath ?? [])
        .filter((segment) => ["above", "below"].includes(segment.position) || Math.abs(segment.delta ?? 0) >= 2)
        .map((segment) => ({ job, segment })))
      .sort((left, right) => Math.abs(right.segment.delta ?? 0) - Math.abs(left.segment.delta ?? 0));
    const pathChanges = comparable.filter((job) => job.pathChanged).map((job) => job.jobName);
    document.querySelector("#compare-segments").innerHTML = (segments.length === 0
      ? '<p class="muted small">No critical-path segment is outside its noise band or changed by 2 minutes or more.</p>'
      : table(
        ["Job", "Repository", ...headers.slice(1)],
        segments.map(({ job, segment }) => comparisonRow(job, segment, [
          `${escapeHtml(segment.repository)}${segment.onSelectedPath && segment.onBaselinePath ? "" : ` <span class="muted">(${segment.onSelectedPath ? "selected" : "baseline"} path only)</span>`}`,
        ])),
      )) + (pathChanges.length > 0
      ? `<p class="muted small">Critical path changed in ${escapeHtml(pathChanges.join(", "))}.</p>`
      : "");

    const withResources = comparable.filter((job) => job.resources);
    const arrow = (metric, digits = 1) =>
      `${metric.baseline == null ? "n/a" : metric.baseline.toFixed(digits)} → ${metric.selected == null ? "n/a" : metric.selected.toFixed(digits)}`;
    document.querySelector("#compare-resources").innerHTML = withResources.length === 0
      ? '<p class="muted small">No job has resource-monitor data in both builds.</p>'
      : table(
        ["Job", "Peak memory GB", "CPU busy %", "Repository CPU min", "Underused critical path min", "Largest repository CPU changes (min)"],
        [...withResources]
          .sort((left, right) => Math.abs(right.resources.repoCpuMinutes.delta ?? 0) - Math.abs(left.resources.repoCpuMinutes.delta ?? 0))
          .map((job) => {
            const resources = job.resources;
            return [
              jobButton(job.jobName),
              `${arrow(resources.memUsedPeakGB)} <span class="muted">(${comparisonApi.signedText(resources.memUsedPeakGB.delta)})</span>`,
              `${arrow(resources.cpuBusyAvgPct)} <span class="muted">(${comparisonApi.signedText(resources.cpuBusyAvgPct.delta)})</span>`,
              `${arrow(resources.repoCpuMinutes)} <span class="muted">(${comparisonApi.signedText(resources.repoCpuMinutes.delta)})</span>`,
              arrow(resources.underusedMinutes),
              resources.repos
                .filter((repo) => repo.cpuMinutes.delta != null && Math.abs(repo.cpuMinutes.delta) >= 0.5)
                .slice(0, 3)
                .map((repo) => `${escapeHtml(repo.repository)} ${comparisonApi.deltaText(repo.cpuMinutes)}`)
                .join(", ") || '<span class="muted">none ≥ 0.5</span>',
            ];
          }),
      );
    for (const id of sections) {
      wireJobButtons(document.querySelector(id));
    }
  }

  function updateCompareUrl() {
    const url = new URL(globalThis.location.href);
    url.searchParams.set("compare", compareSelected.value);
    url.searchParams.set("base", compareBaseline.value);
    globalThis.history.replaceState(null, "", url);
  }

  async function copyComparisonMarkdown() {
    if (!currentComparison) return;
    const markdown = comparisonApi.toMarkdown(currentComparison);
    const original = compareCopy.textContent;
    try {
      await navigator.clipboard.writeText(markdown);
      compareCopy.textContent = "Copied";
    } catch {
      // Clipboard access needs a secure context; fall back to a selectable prompt.
      globalThis.prompt("Copy the comparison markdown:", markdown);
    }
    setTimeout(() => { compareCopy.textContent = original; }, 1500);
  }

  function renderOpportunities() {
    const windowEnd = view.end;
    const windowStart = view.start ?? new Date(view.builds[0].finishTime).getTime();
    const recent = view.builds;
    document.querySelector("#opportunity-eyebrow").textContent = view.label;
    document.querySelector("#opportunity-window").textContent =
      `${recent.length} builds, ${formatDate(new Date(windowStart).toISOString())} - ${formatDate(new Date(windowEnd).toISOString())}`;

    const gatingCounts = new Map();
    const runsByJob = new Map();
    const jobBuildIds = new Map();
    for (const build of recent) {
      const gating = build.jobs.reduce((latest, job) =>
        !latest || job.finishTime > latest.finishTime ? job : latest, null);
      if (gating) {
        gatingCounts.set(gating.jobName, (gatingCounts.get(gating.jobName) ?? 0) + 1);
      }
      for (const job of build.jobs) {
        if (!isPassing(job)) continue;
        if (!runsByJob.has(job.jobName)) runsByJob.set(job.jobName, []);
        runsByJob.get(job.jobName).push(job);
        jobBuildIds.set(job, build.buildId);
      }
    }

    const pipelineWall = median(recent.map((build) => minutesBetween(build.startTime, build.finishTime)));
    const [topGating, topGatingCount] = [...gatingCounts.entries()].sort((left, right) => right[1] - left[1])[0] ?? ["n/a", 0];
    document.querySelector("#opportunity-summary").innerHTML = [
      stat("Median pipeline wall", `${pipelineWall.toFixed(1)} min`),
      stat("Most frequent last job", `${escapeHtml(topGating)} (${topGatingCount}/${recent.length})`),
      stat("Jobs with repo timelines", [...runsByJob.values()].filter((runs) => runs.some((job) => job.repoTimeline)).length),
    ].join("");

    const jobRows = [...runsByJob.entries()].map(([jobName, runs]) => {
      const taskRuns = runs.filter((job) => job.tasks?.length);
      const phaseValues = Object.fromEntries(jobPhases.map((phase) => [phase.key, []]));
      const taskValues = new Map();
      for (const job of taskRuns) {
        const perPhase = Object.fromEntries(jobPhases.map((phase) => [phase.key, 0]));
        const perTask = new Map();
        for (const task of job.tasks) {
          perPhase[jobPhase(task.name)] += task.durationMinutes;
          if (task.name !== "Build") perTask.set(task.name, (perTask.get(task.name) ?? 0) + task.durationMinutes);
        }
        for (const phase of jobPhases) phaseValues[phase.key].push(perPhase[phase.key]);
        for (const [name, value] of perTask) {
          if (!taskValues.has(name)) taskValues.set(name, []);
          taskValues.get(name).push(value);
        }
      }
      // Tasks missing from a run count as zero so occasional steps don't look like fixed overhead.
      const topTasks = [...taskValues.entries()]
        .map(([name, values]) => [name, median([...values, ...Array(taskRuns.length - values.length).fill(0)])])
        .filter(([, value]) => value >= 0.05)
        .sort((left, right) => right[1] - left[1])
        .slice(0, 3);
      const durations = runs.map((job) => job.durationMinutes);
      const buildValues = runs.map((job) => job.buildMinutes).filter((value) => value != null);
      return {
        jobName,
        runs: runs.length,
        wholeMedian: median(durations),
        p10: quantile(durations, 0.1),
        p90: quantile(durations, 0.9),
        buildMedian: buildValues.length ? median(buildValues) : null,
        overheadMedian: median(runs.map((job) => job.durationMinutes - (job.buildMinutes ?? 0))),
        phases: taskRuns.length
          ? Object.fromEntries(jobPhases.map((phase) => [phase.key, median(phaseValues[phase.key])]))
          : null,
        topTasks,
        gating: gatingCounts.get(jobName) ?? 0,
      };
    });

    longestJobs.rows = jobRows;
    longestJobs.buildCount = recent.length;
    renderLongestJobs();

    const pathRows = [];
    for (const [jobName, runs] of runsByJob) {
      const row = getCriticalPathRow(jobName, runs);
      if (!row) continue;
      const timelineRuns = runs.filter((job) => job.repoTimeline);
      const latest = timelineRuns.at(-1);
      row.concurrency = medianConcurrency(timelineRuns);
      row.latest = { job: latest, buildId: jobBuildIds.get(latest) };
      pathRows.push(row);
    }

    const dominantStats = new Map();
    for (const row of pathRows) {
      if (!row.dominant || row.wall <= 0) continue;
      const { repository, duration } = row.dominant;
      if (!dominantStats.has(repository)) dominantStats.set(repository, { jobs: 0, shares: [], minutes: [] });
      const entry = dominantStats.get(repository);
      entry.jobs += 1;
      entry.shares.push(duration / row.wall);
      entry.minutes.push(duration);
    }
    criticalPaths.rows = pathRows;
    criticalPaths.dominantStats = dominantStats;
    if (criticalPaths.highlight && !pathRows.some((row) => row.segments.some((segment) => segment.repository === criticalPaths.highlight))) {
      criticalPaths.highlight = null;
    }
    renderCriticalPaths();
  }

  // Median number of repositories building in each one-minute bucket across the given runs.
  function medianConcurrency(runs) {
    const perRun = runs.map((job) => {
      const repos = job.repoTimeline.repos;
      const length = Math.ceil(Math.max(job.repoTimeline.wallMinutes,
        ...repos.map((repo) => (repo.startMinute ?? 0) + repo.durationMinutes)));
      return Array.from({ length }, (_, minute) => repos.filter((repo) => {
        const start = repo.startMinute ?? 0;
        return start <= minute + 0.5 && minute + 0.5 < start + repo.durationMinutes;
      }).length);
    });
    const length = Math.max(0, ...perRun.map((values) => values.length));
    return Array.from({ length }, (_, minute) => median(perRun.map((values) => values[minute] ?? 0)));
  }

  const criticalPathSorts = [
    { key: "wall", label: "Repo wall time", value: (row) => row.wall },
    { key: "parallelism", label: "Lowest parallelism", value: (row) => -row.repoTotal / row.wall },
    { key: "share", label: "Largest segment share", value: (row) => (row.dominant?.duration ?? 0) / row.wall },
    { key: "highlight", label: "Highlighted repository time", value: (row) => criticalPathMinutes(row, criticalPaths.highlight) },
  ];
  const criticalPathsTop = 15;
  const criticalPaths = {
    rows: [], visible: [], dominantStats: new Map(), scale: 1,
    sort: "wall", showAll: false, highlight: null, expanded: null, expandedState: null, wired: false,
  };

  function criticalPathMinutes(row, repository) {
    return row.segments.filter((segment) => segment.repository === repository).reduce((total, segment) => total + segment.duration, 0);
  }

  function renderCriticalPaths() {
    const { rows, dominantStats, highlight } = criticalPaths;
    const chips = document.querySelector("#critical-repos");
    const container = document.querySelector("#parallelism");
    wireCriticalPaths(chips, container);

    chips.innerHTML = dominantStats.size === 0
      ? '<p class="muted small">No repository timelines in the selected range.</p>'
      : `<span class="bottlenecks-label">Largest critical-path segment</span>` +
        [...dominantStats.entries()]
          .sort((left, right) => right[1].jobs - left[1].jobs || median(right[1].minutes) - median(left[1].minutes))
          .map(([repository, entry]) => `<button type="button" class="bottleneck" data-highlight-repo="${escapeHtml(repository)}"
              aria-pressed="${repository === highlight}" style="--repo-color: ${repoColor(repository)}"
              title="${escapeHtml(repository)} is the longest repository on the critical path in ${entry.jobs} of ${rows.length} jobs; median ${minutes(median(entry.minutes))}, ${Math.round(median(entry.shares) * 100)}% of repo wall. Click to highlight it in every job.">
              <strong>${escapeHtml(repository)}</strong>
              ${entry.jobs} ${entry.jobs === 1 ? "job" : "jobs"}
              <span class="muted">· ${Math.round(median(entry.shares) * 100)}% of wall</span>
            </button>`)
          .join("") +
        (highlight && !dominantStats.has(highlight)
          ? `<button type="button" class="bottleneck" data-highlight-repo="${escapeHtml(highlight)}" aria-pressed="true" style="--repo-color: ${repoColor(highlight)}"><strong>${escapeHtml(highlight)}</strong></button>`
          : "");

    if (rows.length === 0) {
      container.innerHTML = "";
      return;
    }
    const sortKey = criticalPaths.sort === "highlight" && !highlight ? "wall" : criticalPaths.sort;
    const sort = criticalPathSorts.find((candidate) => candidate.key === sortKey) ?? criticalPathSorts[0];
    const sorted = [...rows].sort((left, right) => sort.value(right) - sort.value(left) || right.wall - left.wall);
    const visible = criticalPaths.showAll ? sorted : sorted.slice(0, criticalPathsTop);
    criticalPaths.visible = visible;
    const scale = Math.max(1, ...visible.map((row) => Math.max(row.wall, ...row.segments.map((segment) => segment.start + segment.duration))));
    criticalPaths.scale = scale;
    const step = [5, 10, 15, 20, 30, 60].find((candidate) => scale / candidate <= 8) ?? 120;
    const pct = (value) => `${(Math.max(0, value) / scale * 100).toFixed(3)}%`;
    const ticks = [];
    for (let minute = 0; minute <= scale; minute += step) ticks.push(minute);
    const peak = Math.max(1, ...visible.flatMap((row) => row.concurrency));

    const barRows = visible.map((row, index) => {
      const hasHighlight = highlight && row.segments.some((segment) => segment.repository === highlight);
      const segments = row.segments.map((segment, segmentIndex) => {
        const dimmed = highlight && segment.repository !== highlight ? " dimmed" : "";
        const label = segment.duration / scale >= 0.07 ? escapeHtml(segment.repository) : "";
        return `<span class="cp-segment${dimmed}" data-segment="${segmentIndex}"
            style="left: ${pct(segment.start)}; width: max(2px, ${pct(segment.duration)}); --repo-color: ${repoColor(segment.repository)}">${label}</span>`;
      }).join("");
      const area = row.concurrency.map((value, minute) => `L${minute},${peak - value}L${minute + 1},${peak - value}`).join("");
      const expanded = criticalPaths.expanded === row.jobName;
      const frequency = row.pathRuns === row.runs
        ? ""
        : `<span class="badge" title="The most common critical path occurred in ${row.pathRuns} of ${row.runs} runs">${row.pathRuns}/${row.runs}</span>`;
      const rowHtml = `<div class="jobbar-row cp-row${expanded ? " expanded" : ""}${highlight && !hasHighlight ? " dimmed" : ""}" data-row="${index}">
          <span class="jobbar-label" title="${escapeHtml(row.jobName)}">${jobButton(row.jobName)}</span>
          <button type="button" class="jobbar-track cp-track" data-expand="${escapeHtml(row.jobName)}" aria-expanded="${expanded}"
            style="--tick: ${pct(step)}" aria-label="${escapeHtml(row.jobName)}: ${minutes(row.wall)} repo wall; show the latest run's timeline">
            ${segments}
            <svg class="cp-concurrency" viewBox="0 0 ${scale} ${peak}" preserveAspectRatio="none" aria-hidden="true">
              <path d="M0,${peak}${area}L${row.concurrency.length},${peak}Z"></path>
            </svg>
            <span class="cp-cursor" hidden></span>
          </button>
          <span class="jobbar-value">${minutes(row.wall)} · ${(row.repoTotal / row.wall).toFixed(2)}x${frequency}</span>
        </div>`;
      return expanded ? rowHtml + criticalPathExpansion(row) : rowHtml;
    }).join("");

    container.innerHTML = `<div class="jobbar-controls">
        <label>Sort by
          <select data-cp-sort>${criticalPathSorts
            .filter((candidate) => candidate.key !== "highlight" || highlight)
            .map((candidate) => `<option value="${candidate.key}"${candidate.key === sort.key ? " selected" : ""}>${candidate.label}${candidate.key === "highlight" ? ` (${escapeHtml(highlight)})` : ""}</option>`)
            .join("")}</select>
        </label>
        <div class="legend jobbar-legend">
          <span><i class="cp-legend-path"></i>Critical-path repository, median start and duration</span>
          <span><i class="cp-legend-concurrency"></i>Repositories building, median (peak ${peak})</span>
          ${visible.some((row) => row.pathRuns !== row.runs) ? '<span><span class="badge">7/13</span>Runs that took the shown path</span>' : ""}
        </div>
        ${rows.length > criticalPathsTop
          ? `<button type="button" class="link-button" data-cp-toggle>${criticalPaths.showAll ? `Show top ${criticalPathsTop}` : `Show all ${rows.length} jobs`}</button>`
          : ""}
      </div>
      <div class="jobbars">
        <div class="jobbar-row jobbar-axis"><span></span><div class="jobbar-axis-track">${ticks.map((minute) =>
          `<span class="gantt-tick" style="left: ${pct(minute)}">${minute}</span>`).join("")}</div><span></span></div>
        ${barRows}
        <div class="jobbar-row jobbar-axis-label"><span></span><span>Minutes since the first repository started</span><span></span></div>
      </div>
      <div class="chart-tooltip jobbar-tooltip cp-tooltip" hidden></div>`;
    wireJobButtons(container);
  }

  function criticalPathExpansion(row) {
    const { job, buildId } = row.latest;
    const runRow = getCriticalPathRunRow(row.jobName, job);
    criticalPaths.expandedState = timelineState(job, runRow, false);
    return `<div class="cp-expansion">
        <div class="cp-expansion-header">
          <span><strong>Latest run</strong> <span class="muted">· ${formatFullDate(job.finishTime)} · build ${escapeHtml(buildId)} · ${minutes(runRow.wall)} repo wall · ${(runRow.repoTotal / runRow.wall).toFixed(2)}x parallelism · ${runRow.repoCount} repos</span></span>
          <span class="cp-expansion-actions">
            <button type="button" class="link-button" data-job="${escapeHtml(row.jobName)}" data-build="${escapeHtml(buildId)}">Open in Job insights</button>
            <button type="button" class="gantt-detail-close" data-expand="${escapeHtml(row.jobName)}" aria-label="Close timeline">×</button>
          </span>
        </div>
        ${timelineChart(criticalPaths.expandedState)}
      </div>`;
  }

  function wireCriticalPaths(chips, container) {
    if (criticalPaths.wired) return;
    criticalPaths.wired = true;
    chips.addEventListener("click", (event) => {
      const chip = event.target.closest("[data-highlight-repo]");
      if (!chip) return;
      const repository = chip.dataset.highlightRepo;
      criticalPaths.highlight = criticalPaths.highlight === repository ? null : repository;
      renderCriticalPaths();
    });
    container.addEventListener("change", (event) => {
      if (!event.target.matches("[data-cp-sort]")) return;
      criticalPaths.sort = event.target.value;
      renderCriticalPaths();
    });
    container.addEventListener("click", (event) => {
      if (event.target.closest("[data-cp-toggle]")) {
        criticalPaths.showAll = !criticalPaths.showAll;
        renderCriticalPaths();
        return;
      }
      const expand = event.target.closest("[data-expand]");
      if (expand) {
        criticalPaths.expanded = criticalPaths.expanded === expand.dataset.expand ? null : expand.dataset.expand;
        renderCriticalPaths();
        return;
      }
      const lane = event.target.closest(".cp-expansion [data-repo]");
      if (lane) {
        criticalPaths.highlight = criticalPaths.highlight === lane.dataset.repo ? null : lane.dataset.repo;
        renderCriticalPaths();
      }
    });
    container.addEventListener("pointermove", (event) => {
      const tooltip = container.querySelector(".cp-tooltip");
      if (!tooltip) return;
      hideCriticalPathCursors(container, event.target.closest(".cp-row"));
      container.querySelector(".cp-expansion .gantt-readout")?.setAttribute("hidden", "");
      container.querySelector(".cp-expansion .gantt-cursor")?.setAttribute("hidden", "");

      const expansionBody = event.target.closest(".cp-expansion .gantt-body");
      if (expansionBody && criticalPaths.expandedState) {
        tooltip.hidden = true;
        const state = criticalPaths.expandedState;
        const track = expansionBody.querySelector(".gantt-path .gantt-track").getBoundingClientRect();
        if (event.clientX < track.left || event.clientX > track.right) return;
        const minute = (event.clientX - track.left) / track.width * state.scale;
        const readout = container.querySelector(".cp-expansion .gantt-readout");
        const cursor = container.querySelector(".cp-expansion .gantt-cursor");
        cursor.style.left = `${(100 * minute / state.scale).toFixed(3)}%`;
        cursor.hidden = false;
        readout.innerHTML = timelineReadout(state, minute, event.target);
        readout.hidden = false;
        placeTooltip(readout, event, 16);
        return;
      }

      const rowElement = event.target.closest(".cp-row");
      const track = rowElement?.querySelector(".cp-track").getBoundingClientRect();
      if (!rowElement || event.clientX < track.left || event.clientX > track.right) {
        tooltip.hidden = true;
        return;
      }
      rowElement.classList.add("active");
      const row = criticalPaths.visible[Number(rowElement.dataset.row)];
      const minute = (event.clientX - track.left) / track.width * criticalPaths.scale;
      const cursor = rowElement.querySelector(".cp-cursor");
      cursor.style.left = `${(100 * minute / criticalPaths.scale).toFixed(3)}%`;
      cursor.hidden = false;
      tooltip.innerHTML = criticalPathTooltip(row, minute);
      tooltip.hidden = false;
      placeTooltip(tooltip, event, 0);
    });
    container.addEventListener("pointerleave", () => {
      container.querySelector(".cp-tooltip")?.setAttribute("hidden", "");
      container.querySelector(".cp-expansion .gantt-readout")?.setAttribute("hidden", "");
      container.querySelector(".cp-expansion .gantt-cursor")?.setAttribute("hidden", "");
      hideCriticalPathCursors(container, null);
    });
  }

  function hideCriticalPathCursors(container, keep) {
    container.querySelectorAll(".cp-row.active").forEach((element) => {
      if (element === keep) return;
      element.classList.remove("active");
      element.querySelector(".cp-cursor")?.setAttribute("hidden", "");
    });
  }

  // chart-tooltip is translated by 12px; flip to the left of the pointer near the right edge.
  function placeTooltip(tooltip, event, offset) {
    const flip = event.clientX + tooltip.offsetWidth + 24 > window.innerWidth;
    tooltip.style.left = `${flip ? event.clientX - tooltip.offsetWidth - 24 : event.clientX + offset}px`;
    tooltip.style.top = `${Math.min(event.clientY + offset, window.innerHeight - tooltip.offsetHeight - 24)}px`;
  }

  function criticalPathTooltip(row, minute) {
    const segment = row.segments.find((candidate) => candidate.start <= minute && minute < candidate.start + candidate.duration);
    const building = row.concurrency[Math.floor(minute)];
    const resources = segment ? resourceDetailsText(segment) : "";
    return [
      `<strong>${escapeHtml(row.jobName)} · ${minute.toFixed(1)} min</strong>`,
      segment
        ? `<div><i class="repo-dot" style="--repo-color: ${repoColor(segment.repository)}"></i><b>${escapeHtml(segment.repository)}</b> ${segment.start.toFixed(1)}-${(segment.start + segment.duration).toFixed(1)} min (${minutes(segment.duration)})</div>`
        : '<div class="muted">No critical-path repository at this minute</div>',
      resources ? `<span>${escapeHtml(resources)}</span>` : "",
      building == null ? "" : `<span>${building} ${building === 1 ? "repository" : "repositories"} building (median)</span>`,
      `<span>${minutes(row.wall)} repo wall · ${(row.repoTotal / row.wall).toFixed(2)}x parallelism · ${row.repoCount} repos</span>`,
      `<span>Path: ${row.segments.map((candidate) => `${escapeHtml(candidate.repository)} ${candidate.duration.toFixed(1)}`).join(" › ")}${row.pathRuns === row.runs ? "" : ` (${row.pathRuns}/${row.runs} runs)`}</span>`,
      `<span>Click to ${criticalPaths.expanded === row.jobName ? "hide" : "show"} the latest run's timeline</span>`,
    ].join("");
  }

  const jobPhases = [
    { key: "build", label: "Build task", color: "var(--accent-strong)" },
    { key: "setup", label: "Setup & downloads", color: "#9b8cff" },
    { key: "tests", label: "Tests", color: "var(--success)" },
    { key: "publish", label: "Publish & sign", color: "var(--warning)" },
    { key: "scan", label: "Scanning", color: "#7f8ea3" },
  ];
  const jobSorts = [
    { key: "whole", label: "Median job time", value: (row) => row.wholeMedian },
    { key: "build", label: "Build task", value: (row) => row.phases?.build ?? row.buildMedian ?? 0 },
    { key: "other", label: "Non-build time", value: (row) => row.overheadMedian },
    { key: "setup", label: "Setup & downloads", value: (row) => row.phases?.setup ?? 0 },
    { key: "tests", label: "Tests", value: (row) => row.phases?.tests ?? 0 },
    { key: "spread", label: "Spread (p90 - p10)", value: (row) => row.p90 - row.p10 },
    { key: "gating", label: "Times last to finish", value: (row) => row.gating },
  ];
  const longestJobsTop = 12;
  const longestJobs = { rows: [], visible: [], buildCount: 0, sort: "whole", showAll: false, wired: false };

  function jobPhase(taskName) {
    if (taskName === "Build") return "build";
    if (/test/i.test(taskName)) return "tests";
    if (/codeql|component detection/i.test(taskName)) return "scan";
    if (/^(publish|sign)\b|^copy (logs|unmerged)/i.test(taskName)) return "publish";
    return "setup";
  }

  function renderLongestJobs() {
    const container = document.querySelector("#longest-jobs");
    const { rows } = longestJobs;
    if (rows.length === 0) {
      container.innerHTML = '<p class="muted small">No passing jobs in this window yet.</p>';
      return;
    }
    const sort = jobSorts.find((candidate) => candidate.key === longestJobs.sort) ?? jobSorts[0];
    const sorted = [...rows].sort((left, right) => sort.value(right) - sort.value(left) || right.wholeMedian - left.wholeMedian);
    const visible = longestJobs.showAll ? sorted : sorted.slice(0, longestJobsTop);
    longestJobs.visible = visible;

    const scale = Math.max(1, ...visible.map((row) => Math.max(row.p90, row.wholeMedian, phaseTotal(row))));
    const step = [5, 10, 15, 20, 30, 60].find((candidate) => scale / candidate <= 8) ?? 120;
    const pct = (value) => `${(Math.max(0, value) / scale * 100).toFixed(3)}%`;
    const ticks = [];
    for (let minute = 0; minute <= scale; minute += step) ticks.push(minute);

    const shownPhases = jobPhases.filter((phase) => visible.some((row) => (row.phases?.[phase.key] ?? 0) > 0));
    const legend = [
      ...shownPhases.map((phase) => `<span><i class="repo-dot" style="--repo-color: ${phase.color}"></i>${phase.label}</span>`),
      '<span><i class="jobbar-legend-median"></i>Median job time</span>',
      '<span><i class="jobbar-legend-whisker"></i>p10-p90 job time</span>',
    ].join("");

    const barRows = visible.map((row, index) => {
      let offset = 0;
      const segments = row.phases
        ? jobPhases.filter((phase) => row.phases[phase.key] > 0).map((phase) => {
          const value = row.phases[phase.key];
          const left = offset;
          offset += value;
          const label = phase.key === "build" && value / scale >= 0.12 ? minutes(value) : "";
          return `<span class="jobbar-segment" data-phase="${phase.key}"
              style="left: ${pct(left)}; width: max(2px, ${pct(value)}); --segment-color: ${phase.color}">${label}</span>`;
        }).join("")
        : `<span class="jobbar-segment" style="left: 0; width: ${pct(row.wholeMedian)}; --segment-color: var(--muted)"></span>`;
      const gating = row.gating
        ? `<span class="badge badge-gating" title="Last job to finish in ${row.gating} of ${longestJobs.buildCount} builds">last ${row.gating}/${longestJobs.buildCount}</span>`
        : "";
      return `<div class="jobbar-row" data-row="${index}">
          <span class="jobbar-label" title="${escapeHtml(row.jobName)}">${jobButton(row.jobName)}</span>
          <button type="button" class="jobbar-track" data-job="${escapeHtml(row.jobName)}" style="--tick: ${pct(step)}"
            aria-label="${escapeHtml(row.jobName)}: median ${minutes(row.wholeMedian)}; open in Job insights">
            ${segments}
            <span class="jobbar-whisker" style="left: ${pct(row.p10)}; width: ${pct(row.p90 - row.p10)}"></span>
            <span class="jobbar-median" style="left: ${pct(row.wholeMedian)}"></span>
          </button>
          <span class="jobbar-value">${minutes(row.wholeMedian)}${gating}</span>
        </div>`;
    }).join("");

    const tableOpen = container.querySelector(".jobbar-table")?.open ? " open" : "";
    const tableHtml = table(
      ["Job", "Runs", "Median", "p10-p90", "Build", "Other", "Largest other tasks", "Last job"],
      visible.map((row) => [
        jobButton(row.jobName),
        row.runs,
        minutes(row.wholeMedian),
        `${row.p10.toFixed(1)}-${row.p90.toFixed(1)} min`,
        minutesOrNA(row.buildMedian),
        minutes(row.overheadMedian),
        escapeHtml(row.topTasks.map(([name, value]) => `${name} (${minutes(value)})`).join(", ")),
        row.gating,
      ]),
    );

    container.innerHTML = `<div class="jobbar-controls">
        <label>Sort by
          <select data-jobbar-sort>${jobSorts.map((candidate) =>
            `<option value="${candidate.key}"${candidate.key === sort.key ? " selected" : ""}>${candidate.label}</option>`).join("")}</select>
        </label>
        <div class="legend jobbar-legend">${legend}</div>
        ${rows.length > longestJobsTop
          ? `<button type="button" class="link-button" data-jobbar-toggle>${longestJobs.showAll ? `Show top ${longestJobsTop}` : `Show all ${rows.length} jobs`}</button>`
          : ""}
      </div>
      <div class="jobbars">
        <div class="jobbar-row jobbar-axis"><span></span><div class="jobbar-axis-track">${ticks.map((minute) =>
          `<span class="gantt-tick" style="left: ${pct(minute)}">${minute}</span>`).join("")}</div><span></span></div>
        ${barRows}
        <div class="jobbar-row jobbar-axis-label"><span></span><span>Minutes, passing runs in the selected range</span><span></span></div>
      </div>
      <details class="jobbar-table"${tableOpen}><summary>Table</summary>${tableHtml}</details>
      <div class="chart-tooltip jobbar-tooltip" hidden></div>`;

    if (!longestJobs.wired) {
      longestJobs.wired = true;
      container.addEventListener("change", (event) => {
        if (!event.target.matches("[data-jobbar-sort]")) return;
        longestJobs.sort = event.target.value;
        renderLongestJobs();
      });
      container.addEventListener("click", (event) => {
        if (!event.target.closest("[data-jobbar-toggle]")) return;
        longestJobs.showAll = !longestJobs.showAll;
        renderLongestJobs();
      });
      container.addEventListener("pointermove", (event) => {
        const tooltip = container.querySelector(".jobbar-tooltip");
        const rowElement = event.target.closest(".jobbar-row[data-row]");
        container.querySelectorAll(".jobbar-row.active").forEach((element) => {
          if (element !== rowElement) element.classList.remove("active");
        });
        if (!rowElement) {
          tooltip.hidden = true;
          return;
        }
        rowElement.classList.add("active");
        tooltip.innerHTML = jobBarTooltip(longestJobs.visible[Number(rowElement.dataset.row)], event.target.closest("[data-phase]")?.dataset.phase);
        tooltip.hidden = false;
        const flip = event.clientX + tooltip.offsetWidth + 24 > window.innerWidth;
        tooltip.style.left = `${flip ? event.clientX - tooltip.offsetWidth - 24 : event.clientX}px`;
        tooltip.style.top = `${Math.min(event.clientY, window.innerHeight - tooltip.offsetHeight - 24)}px`;
      });
      container.addEventListener("pointerleave", () => {
        container.querySelector(".jobbar-tooltip")?.setAttribute("hidden", "");
        container.querySelectorAll(".jobbar-row.active").forEach((element) => element.classList.remove("active"));
      });
    }
    wireJobButtons(container);
  }

  function phaseTotal(row) {
    return row.phases ? jobPhases.reduce((total, phase) => total + row.phases[phase.key], 0) : row.wholeMedian;
  }

  function jobBarTooltip(row, hoveredPhase) {
    const phases = row.phases
      ? jobPhases.filter((phase) => row.phases[phase.key] > 0).map((phase) => {
        const text = `<i class="repo-dot" style="--repo-color: ${phase.color}"></i>${phase.label} ${minutes(row.phases[phase.key])}`;
        return `<div>${phase.key === hoveredPhase ? `<b>${text}</b>` : text}</div>`;
      }).join("")
      : '<div class="muted">No task breakdown</div>';
    return [
      `<strong>${escapeHtml(row.jobName)}</strong>`,
      `<span>Median ${minutes(row.wholeMedian)} over ${row.runs} passing ${row.runs === 1 ? "run" : "runs"}; p10-p90 ${row.p10.toFixed(1)}-${row.p90.toFixed(1)} min</span>`,
      phases,
      row.topTasks.length
        ? `<span>Largest non-build: ${row.topTasks.map(([name, value]) => `${escapeHtml(name)} ${minutes(value)}`).join(", ")}</span>`
        : "",
      row.gating ? `<div class="tooltip-signal">Last job to finish in ${row.gating} of ${longestJobs.buildCount} builds</div>` : "",
      '<span>Click to open in Job insights</span>',
    ].join("");
  }

  function resourceDetailsText(resources) {
    return [
      resources.cpuMinutes == null ? "" : `CPU ${resources.cpuMinutes.toFixed(1)} min`,
      resources.jobCpuMinutes == null ? "" : `job CPU ${resources.jobCpuMinutes.toFixed(1)} min`,
      resources.compilerServerCpuMinutes == null ? "" : `compiler share ${resources.compilerServerCpuMinutes.toFixed(1)} min`,
      resources.soloPct == null ? "" : `building alone ${resources.soloPct.toFixed(0)}%`,
      resources.machineBusyPct == null ? "" : `machine ${resources.machineBusyPct.toFixed(1)}% busy`,
      resources.otherCores == null ? "" : `other work ${resources.otherCores.toFixed(2)} cores`,
      resources.peakMemoryGB == null ? "" : `peak memory ${resources.peakMemoryGB.toFixed(2)} GB`,
      resources.readGB == null ? "" : `read ${resources.readGB.toFixed(2)} GB`,
      resources.writeGB == null ? "" : `write ${resources.writeGB.toFixed(2)} GB`,
      Object.keys(resources.contenders ?? {}).length === 0
        ? ""
        : `contenders ${Object.entries(resources.contenders).map(([name, cores]) => `${name} ${cores.toFixed(2)}`).join(", ")}`,
    ].filter(Boolean).join("; ");
  }

  const repoColors = {
    runtime: "#67b7ff",
    aspnetcore: "#ff6b9a",
    sdk: "#f3c969",
    roslyn: "#c792ea",
    "source-build-assets": "#ff9e64",
    efcore: "#5dd39e",
    msbuild: "#7dcfff",
    "windowsdesktop": "#b4e06b",
    winforms: "#e0a3ff",
    wpf: "#9ccfd8",
    fsharp: "#f7768e",
    razor: "#e6c384",
    templating: "#73daca",
    "nuget-client": "#bb9af7",
    arcade: "#d5c4a1",
    "command-line-api": "#2ac3de",
  };

  function repoColor(repository) {
    return repoColors[repository] ?? "#5c6b82";
  }

  function renderSignalTriage() {
    const recentSignals = [...view.signals]
      .sort((left, right) => right.finishTime.localeCompare(left.finishTime))
      .slice(0, 25);
    const investigated = new Set(data.investigations.map((item) => `${item.buildId}|${item.jobName}`));
    document.querySelector("#signal-count").textContent =
      `${view.signals.filter((signal) => signal.persistence === "sustained").length} sustained of ${view.signals.length}`;

    document.querySelector("#signals").innerHTML = table(
      ["Finished", "Job", "Impact", "Build task", "Persistence", "Repo pattern", "Next step", "Agent"],
      recentSignals.map((signal) => {
        const comparison = signal.repoComparison ?? {};
        const pattern = comparison.pattern
          ? `${escapeHtml(comparison.pattern)}${comparison.dominantRepository ? ` <span class="muted">(${escapeHtml(comparison.dominantRepository)} ${ratio(comparison.dominantRatio)}, others ${ratio(comparison.otherMedianRatio)})</span>` : ""}`
          : "n/a";
        const evidence = comparison.resourceEvidence;
        const resources = evidence && evidence.verdict !== "no-resource-data"
          ? `<br><span class="muted">resources: ${escapeHtml(evidence.verdict)}${evidence.cpuRatio != null ? `, ${evidence.cpuMeasure?.startsWith("job-cpu") ? "job CPU" : "CPU"} ${ratio(evidence.cpuRatio)}` : ""}</span>`
          : "";
        return [
          formatDate(signal.finishTime),
          `${jobButton(signal.jobName)} <span class="muted">${signal.buildId}${investigated.has(`${signal.buildId}|${signal.jobName}`) ? " / investigated" : ""}</span>`,
          `<span class="impact">${signed1(signal.impactMinutes)}</span>`,
          signal.buildImpactMinutes == null ? "n/a" : signed1(signal.buildImpactMinutes),
          badge(signal.persistence ?? "n/a"),
          pattern + resources,
          badge(signal.analysisRecommendation ?? "n/a", recommendationLabels[signal.analysisRecommendation]),
          escapeHtml(signal.agentName ?? "n/a"),
        ];
      }),
    );

    const runsByAgent = new Map();
    for (const build of view.builds) {
      for (const job of build.jobs) {
        if (!isPassing(job) || !job.agentName) continue;
        runsByAgent.set(job.agentName, (runsByAgent.get(job.agentName) ?? 0) + 1);
      }
    }
    const signalsByAgent = new Map();
    for (const signal of view.signals) {
      if (!signal.agentName) continue;
      if (!signalsByAgent.has(signal.agentName)) signalsByAgent.set(signal.agentName, []);
      signalsByAgent.get(signal.agentName).push(signal);
    }
    const agentRows = [...signalsByAgent.entries()]
      .filter(([, signals]) => signals.length >= 2)
      .map(([agentName, signals]) => ({
        agentName,
        signals,
        runs: runsByAgent.get(agentName) ?? 0,
      }))
      .sort((left, right) => right.signals.length / Math.max(1, right.runs) - left.signals.length / Math.max(1, left.runs));
    document.querySelector("#agents").innerHTML = agentRows.length === 0
      ? '<p class="muted small">No agent has two or more signals yet.</p>'
      : table(
        ["Agent", "Signals", "Passing runs", "Signal rate", "Jobs"],
        agentRows.map((row) => [
          escapeHtml(row.agentName),
          row.signals.length,
          row.runs,
          `${(100 * row.signals.length / Math.max(1, row.runs)).toFixed(1)}%`,
          escapeHtml([...new Set(row.signals.map((signal) => signal.jobName))].join(", ")),
        ]),
      );
  }

  function wireJobButtons(root) {
    root.querySelectorAll("[data-job]").forEach((button) => {
      button.addEventListener("click", () => {
        jobSelect.value = button.dataset.job;
        if (button.dataset.build) {
          preferredBuildId = button.dataset.build;
        }
        activateTab("selected");
        renderChart();
        renderResources();
        renderSelectedJobPath();
        updateSelectionUrl();
        document.querySelector(".chart-panel").scrollIntoView({ behavior: "smooth" });
      });
    });
  }

  function activateTab(tabName, updateUrl = true) {
    const selectedTab = tabPanels.has(tabName) ? tabName : "selected";
    for (const button of tabButtons) {
      const selected = button.dataset.tab === selectedTab;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
    }
    for (const [name, panel] of tabPanels) {
      panel.hidden = name !== selectedTab;
    }
    if (updateUrl) {
      const url = new URL(globalThis.location.href);
      if (selectedTab === "selected") {
        url.searchParams.delete("tab");
      } else {
        url.searchParams.set("tab", selectedTab);
      }
      globalThis.history.replaceState(null, "", url);
    }
  }

  for (const [index, button] of tabButtons.entries()) {
    button.addEventListener("click", () => activateTab(button.dataset.tab));
    button.addEventListener("keydown", (event) => {
      const direction = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
      let nextIndex = index;
      if (direction !== 0) {
        nextIndex = (index + direction + tabButtons.length) % tabButtons.length;
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = tabButtons.length - 1;
      } else {
        return;
      }
      event.preventDefault();
      const nextButton = tabButtons[nextIndex];
      activateTab(nextButton.dataset.tab);
      nextButton.focus();
    });
  }

  function enablePointTooltips() {
    chart.querySelectorAll(".point").forEach((point) => {
      point.addEventListener("pointerenter", showPointTooltip);
      point.addEventListener("pointermove", movePointTooltip);
      point.addEventListener("pointerleave", hidePointTooltip);
    });
  }

  function showPointTooltip(event) {
    const point = event.currentTarget;
    chartTooltip.innerHTML = [
      `<strong>${escapeHtml(point.dataset.buildNumber)} - ${escapeHtml(point.dataset.metric)}</strong>`,
      `<span>${Number(point.dataset.value).toFixed(3)} minutes</span>`,
      `<span>${formatFullDate(point.dataset.finishTime)} / build ${escapeHtml(point.dataset.buildId)}</span>`,
      point.dataset.agent ? `<span>Agent ${escapeHtml(point.dataset.agent)}</span>` : "",
      point.dataset.signal ? `<span class="tooltip-signal">${escapeHtml(point.dataset.signal)}</span>` : "",
    ].join("");
    chartTooltip.hidden = false;
    movePointTooltip(event);
  }

  function movePointTooltip(event) {
    chartTooltip.style.left = `${event.clientX}px`;
    chartTooltip.style.top = `${event.clientY}px`;
  }

  function hidePointTooltip() {
    chartTooltip.hidden = true;
  }

  function summaryCard(value, label) {
    return `<div class="summary-card"><strong>${value}</strong><span>${label}</span></div>`;
  }

  function table(headers, rows) {
    if (rows.length === 0) {
      return '<p class="muted small">No data in this window yet.</p>';
    }
    return `<table><thead><tr>${headers.map((header) => `<th>${header}</th>`).join("")}</tr></thead>
      <tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
  }

  function jobButton(jobName, buildId) {
    return `<button type="button" class="link-button" data-job="${escapeHtml(jobName)}"${buildId == null ? "" : ` data-build="${escapeHtml(buildId)}"`}>${escapeHtml(jobName)}</button>`;
  }

  function badge(value, label) {
    return `<span class="badge badge-${escapeHtml(value)}">${escapeHtml(label ?? value)}</span>`;
  }

  function isPassing(job) {
    return ["succeeded", "succeededWithIssues"].includes(job.result);
  }

  function minutesBetween(start, finish) {
    return (new Date(finish).getTime() - new Date(start).getTime()) / 60000;
  }

  function minutes(value) {
    return `${value.toFixed(1)} min`;
  }

  function minutesOrNA(value) {
    return value == null ? "n/a" : minutes(value);
  }

  function formatPercent(value) {
    return value == null || !Number.isFinite(value) ? "n/a" : `${value.toFixed(1)}%`;
  }

  function formatGB(value) {
    return value == null || !Number.isFinite(value) ? "n/a" : `${value.toFixed(2)} GB`;
  }

  function formatInteger(value) {
    return value == null || !Number.isFinite(value) ? "n/a" : Math.round(value).toLocaleString();
  }

  function formatNumber(value) {
    return value == null || !Number.isFinite(value) ? "n/a" : value.toFixed(1);
  }

  function ratio(value) {
    return value == null ? "n/a" : `${value.toFixed(2)}x`;
  }

  function signed1(value) {
    return `${value >= 0 ? "+" : ""}${value.toFixed(1)} min`;
  }

  function stat(label, value) {
    return `<span class="stat">${label}: <strong>${value}</strong></span>`;
  }

  function median(values) {
    const sorted = [...values].sort((left, right) => left - right);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1
      ? sorted[middle]
      : (sorted[middle - 1] + sorted[middle]) / 2;
  }

  function quantile(values, q) {
    const sorted = [...values].sort((left, right) => left - right);
    const position = (sorted.length - 1) * q;
    const lower = Math.floor(position);
    return sorted[lower] + (sorted[Math.min(lower + 1, sorted.length - 1)] - sorted[lower]) * (position - lower);
  }

  function medianOrNull(values) {
    const available = values.filter((value) => value != null && Number.isFinite(value));
    return available.length === 0 ? null : median(available);
  }

  function signed(value) {
    return `${value >= 0 ? "+" : ""}${value.toFixed(3)}`;
  }

  function formatDate(value) {
    return new Date(value).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
    });
  }

  function formatFullDate(value) {
    return new Date(value).toLocaleString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function escapeHtml(value) {
    return String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  function renderAll() {
    applyRange();
    renderSummary();
    renderChart();
    renderResources();
    renderSelectedJobPath();
    renderOpportunities();
    renderUnderusedJobs();
    renderSignalTriage();
    renderInvestigations();
    renderNoiseBands();
    wireJobButtons(document.querySelector("#signals"));
  }

  function updateSelectionUrl() {
    const url = new URL(globalThis.location.href);
    url.searchParams.set("job", jobSelect.value);
    if (resourceBuildSelect.value) {
      url.searchParams.set("build", resourceBuildSelect.value);
    } else {
      url.searchParams.delete("build");
    }
    globalThis.history.replaceState(null, "", url);
  }

  jobSelect.addEventListener("change", () => {
    renderChart();
    renderResources();
    renderSelectedJobPath();
    updateSelectionUrl();
  });
  resourceBuildSelect.addEventListener("change", () => {
    preferredBuildId = resourceBuildSelect.value;
    renderResources();
    renderSelectedJobPath();
    updateSelectionUrl();
  });
  resourceRangeBuildSelect.addEventListener("change", () => {
    preferredResourceBuildId = resourceRangeBuildSelect.value;
    renderResources();
    updateResourceRangeUrl();
  });
  metricSelect.addEventListener("change", renderChart);
  rangeSelect.addEventListener("change", () => {
    const url = new URL(globalThis.location.href);
    url.searchParams.set("days", rangeSelect.value);
    globalThis.history.replaceState(null, "", url);
    renderAll();
    updateSelectionUrl();
    updateResourceRangeUrl();
  });
  compareSelected.addEventListener("change", () => {
    renderComparison();
    updateCompareUrl();
  });
  compareBaseline.addEventListener("change", () => {
    renderComparison();
    updateCompareUrl();
  });
  compareCopy.addEventListener("click", copyComparisonMarkdown);
  if (!comparisonApi) compareCopy.disabled = true;
  initializeCompareSelectors();
  activateTab(defaultTab, false);
  renderAll();
  renderComparison();
  if (requestedBuild) updateSelectionUrl();
})();

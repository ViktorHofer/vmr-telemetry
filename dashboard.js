(() => {
  const data = globalThis.vmrBuildTimeData;
  const jobSelect = document.querySelector("#job-select");
  const metricSelect = document.querySelector("#metric-select");
  const rangeSelect = document.querySelector("#range-select");
  const resourceBuildSelect = document.querySelector("#resource-build-select");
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
      return;
    }

    const values = series.map((point) => point.value);
    // The median always uses the latest 28 passing runs, even when the visible range is shorter.
    const medianValue = median(allSeries.slice(-28).map((point) => point.value));
    const min = Math.min(...values, medianValue);
    const max = Math.max(...values, medianValue);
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

    chart.innerHTML = [
      ...grid,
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
    stats.innerHTML = [
      stat("Latest", `${latest.value.toFixed(1)} min`),
      stat("Latest passing sample", formatDate(latest.finishTime)),
      stat("Dataset through", formatDate(data.builds.at(-1).finishTime)),
      stat("28-run median", `${medianValue.toFixed(1)} min`),
      stat("Latest vs median", `${delta >= 0 ? "+" : ""}${delta.toFixed(1)} min`),
      stat("Signals in range", signalCount),
      stat("Passing samples in range", series.length),
    ].join("");
    enablePointTooltips();
  }

  function renderResources() {
    const passingJobs = view.builds.flatMap((build) =>
      build.jobs.filter(isPassing).map((job) => ({ build, job })),
    );
    const monitored = passingJobs.filter(({ job }) => job.resourceUsage);
    const latestByJob = new Map();
    for (const entry of monitored) {
      latestByJob.set(entry.job.jobName, entry);
    }
    const latestRuns = [...latestByJob.values()];
    const passingJobNames = new Set(passingJobs.map(({ job }) => job.jobName));
    const peakSaturation = [...latestRuns]
      .filter(({ job }) => job.resourceUsage.cpuSaturatedPct != null)
      .sort((left, right) => right.job.resourceUsage.cpuSaturatedPct - left.job.resourceUsage.cpuSaturatedPct)[0];
    const swapping = latestRuns.filter(({ job }) => (job.resourceUsage.swapUsedPeakGB ?? 0) > 0.05);
    const memoryPressure = latestRuns.filter(({ job }) => memoryUtilization(job.resourceUsage) >= 85);
    const ioPressure = latestRuns.filter(({ job }) =>
      (job.resourceUsage.psiIoFullPeakPct ?? 0) >= 10 ||
      (job.resourceUsage.diskBusyPeakPct ?? 0) >= 80);

    document.querySelector("#resource-eyebrow").textContent = view.label;
    document.querySelector("#resource-coverage").textContent =
      `${latestRuns.length}/${passingJobNames.size} jobs monitored`;
    document.querySelector("#resource-summary").innerHTML = [
      stat("Monitored runs", `${monitored.length}/${passingJobs.length}`),
      stat("Highest CPU saturation", peakSaturation
        ? `${escapeHtml(peakSaturation.job.jobName)} ${formatPercent(peakSaturation.job.resourceUsage.cpuSaturatedPct)}`
        : "n/a"),
      stat("Memory pressure", `${memoryPressure.length} latest runs at 85%+`),
      stat("Swap active", `${swapping.length} latest runs`),
      stat("I/O pressure", `${ioPressure.length} latest runs`),
    ].join("");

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
            `${jobButton(job.jobName)}<span class="muted resource-platform">${escapeHtml(usage.os ?? "")}${usage.arch ? ` / ${escapeHtml(usage.arch)}` : ""}</span>`,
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
      stat("Selected monitored run", `${formatDate(build.finishTime)} / ${build.buildId}`),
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
    document.querySelector("#resource-compiler-servers").innerHTML = servers.length === 0
      ? ""
      : `<h3>Compiler servers</h3>${table(
        ["Toolset", "CPU", "Peak memory", "Seen", "Largest users (estimated)"],
        servers.slice(0, 8).map((server) => [
          `<code>${escapeHtml(server.toolset ?? "unknown")}</code>${server.owner ? ` <span class="muted">(${escapeHtml(server.owner)})</span>` : ""}`,
          minutesOrNA(server.cpuMinutes),
          formatGB(server.peakMemoryGB),
          server.firstMinute == null ? "n/a" : `${formatNumber(server.firstMinute)}-${formatNumber(server.lastMinute)} min`,
          Object.entries(server.repos ?? {})
            .map(([repository, cpu]) => `${escapeHtml(repository)} ${minutesOrNA(cpu)}`)
            .join(", ") || '<span class="muted">n/a</span>',
        ]),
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

  function renderSelectedJobPath() {
    const build = view.builds.find((candidate) =>
      String(candidate.buildId) === resourceBuildSelect.value);
    const job = build?.jobs.find((candidate) =>
      candidate.jobName === jobSelect.value && isPassing(candidate));
    const row = job ? getCriticalPathRunRow(jobSelect.value, job) : null;
    const coverage = document.querySelector("#selected-path-coverage");
    const container = document.querySelector("#selected-parallelism");
    if (!row) {
      coverage.textContent = build ? `Build ${build.buildId}` : "No build";
      container.innerHTML = '<p class="muted small">No repository timeline is available for the selected job and build.</p>';
      return;
    }

    coverage.textContent = `Build ${build.buildId}`;
    container.innerHTML = `<div class="path-row selected-path-row">
      <div class="path-job">
        <span class="muted small">${minutes(row.wall)} repo wall · ${(row.repoTotal / row.wall).toFixed(2)}x parallelism · ${row.repoCount} repos</span>
      </div>
      <div>${criticalPathCell(row)}</div>
    </div>`;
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
      const overheadByTask = new Map();
      for (const job of runs) {
        const perRun = new Map();
        for (const task of job.tasks ?? []) {
          if (task.name === "Build") continue;
          perRun.set(task.name, (perRun.get(task.name) ?? 0) + task.durationMinutes);
        }
        for (const [name, minutes] of perRun) {
          if (!overheadByTask.has(name)) overheadByTask.set(name, []);
          overheadByTask.get(name).push(minutes);
        }
      }
      const [topTask, topTaskMinutes] = [...overheadByTask.entries()]
        .map(([name, values]) => [name, median(values)])
        .sort((left, right) => right[1] - left[1])[0] ?? ["", 0];
      const buildValues = runs.map((job) => job.buildMinutes).filter((value) => value != null);
      const wholeMedian = median(runs.map((job) => job.durationMinutes));
      const buildMedian = buildValues.length ? median(buildValues) : null;
      return {
        jobName,
        runs: runs.length,
        wholeMedian,
        buildMedian,
        overheadMedian: median(runs.map((job) => job.durationMinutes - (job.buildMinutes ?? 0))),
        topTask,
        topTaskMinutes,
        gating: gatingCounts.get(jobName) ?? 0,
      };
    }).sort((left, right) => right.wholeMedian - left.wholeMedian);

    document.querySelector("#longest-jobs").innerHTML = table(
      ["Job", "Runs", "Whole", "Build", "Other", "Largest other task", "Last job"],
      jobRows.slice(0, 12).map((row) => [
        jobButton(row.jobName),
        row.runs,
        minutes(row.wholeMedian),
        row.buildMedian == null ? "n/a" : minutes(row.buildMedian),
        minutes(row.overheadMedian),
        row.topTask ? `${escapeHtml(row.topTask)} (${minutes(row.topTaskMinutes)})` : "",
        row.gating,
      ]),
    );

    const pathRows = [];
    for (const [jobName, runs] of runsByJob) {
      const row = getCriticalPathRow(jobName, runs);
      if (row) pathRows.push(row);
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
    document.querySelector("#critical-repos").innerHTML = dominantStats.size === 0
      ? '<p class="muted small">No repository timelines in the selected range.</p>'
      : `<span class="bottlenecks-label">Largest critical-path segment</span>` +
        [...dominantStats.entries()]
          .sort((left, right) => right[1].jobs - left[1].jobs || median(right[1].minutes) - median(left[1].minutes))
          .map(([repository, entry]) => `<span class="bottleneck" style="--repo-color: ${repoColor(repository)}"
              title="${escapeHtml(repository)} is the longest repository on the critical path in ${entry.jobs} of ${pathRows.length} jobs; median ${minutes(median(entry.minutes))}, ${Math.round(median(entry.shares) * 100)}% of repo wall">
              <strong>${escapeHtml(repository)}</strong>
              ${entry.jobs} ${entry.jobs === 1 ? "job" : "jobs"}
              <span class="muted">· ${Math.round(median(entry.shares) * 100)}% of wall</span>
            </span>`)
          .join("");

    const rows = pathRows
      .sort((left, right) => right.wall - left.wall)
      .slice(0, 15);
    document.querySelector("#parallelism").innerHTML = rows.length === 0 ? "" : rows
      .map((row) => `<div class="path-row">
          <div class="path-job">
            ${jobButton(row.jobName)}
            <span class="muted small">${minutes(row.wall)} repo wall · ${(row.repoTotal / row.wall).toFixed(2)}x parallelism · ${row.repoCount} repos</span>
          </div>
          <div>${criticalPathCell(row)}</div>
        </div>`)
      .join("");
  }

  function criticalPathCell(row) {
    const scale = Math.max(row.wall, ...row.segments.map((segment) => segment.start + segment.duration));
    const bars = row.segments.map((segment) => {
      const left = (segment.start / scale) * 100;
      const width = Math.max((segment.duration / scale) * 100, 0.4);
      const label = width >= 9 ? escapeHtml(segment.repository) : "";
      const resourceDetails = [
        segment.cpuMinutes == null ? "" : `CPU ${segment.cpuMinutes.toFixed(1)} min`,
        segment.jobCpuMinutes == null ? "" : `job CPU ${segment.jobCpuMinutes.toFixed(1)} min`,
        segment.compilerServerCpuMinutes == null ? "" : `compiler share ${segment.compilerServerCpuMinutes.toFixed(1)} min`,
        segment.soloPct == null ? "" : `building alone ${segment.soloPct.toFixed(0)}%`,
        segment.machineBusyPct == null ? "" : `machine ${segment.machineBusyPct.toFixed(1)}% busy`,
        segment.otherCores == null ? "" : `other work ${segment.otherCores.toFixed(2)} cores`,
        segment.peakMemoryGB == null ? "" : `peak memory ${segment.peakMemoryGB.toFixed(2)} GB`,
        segment.readGB == null ? "" : `read ${segment.readGB.toFixed(2)} GB`,
        segment.writeGB == null ? "" : `write ${segment.writeGB.toFixed(2)} GB`,
        Object.keys(segment.contenders).length === 0
          ? ""
          : `contenders ${Object.entries(segment.contenders).map(([name, cores]) => `${name} ${cores.toFixed(2)}`).join(", ")}`,
      ].filter(Boolean).join("; ");
      return `<span class="path-segment" style="left: ${left.toFixed(2)}%; width: ${width.toFixed(2)}%; --repo-color: ${repoColor(segment.repository)}"
        title="${escapeHtml(segment.repository)}: starts ${segment.start.toFixed(1)} min, runs ${segment.duration.toFixed(1)} min${resourceDetails ? `; ${escapeHtml(resourceDetails)}` : ""}">${label}</span>`;
    }).join("");
    const text = row.segments
      .map((segment) => `${escapeHtml(segment.repository)} ${segment.duration.toFixed(1)}`)
      .join(" › ");
    const frequency = row.pathRuns === row.runs ? "" : ` <span class="muted">(path in ${row.pathRuns}/${row.runs} runs)</span>`;
    return `<div class="path-bar">${bars}</div><div class="chain small">${text}${frequency}</div>`;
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
    root.querySelectorAll("button[data-job]").forEach((button) => {
      button.addEventListener("click", () => {
        jobSelect.value = button.dataset.job;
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

  function jobButton(jobName) {
    return `<button type="button" class="link-button" data-job="${escapeHtml(jobName)}">${escapeHtml(jobName)}</button>`;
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
    renderSignalTriage();
    renderInvestigations();
    wireJobButtons(document.querySelector("#longest-jobs"));
    wireJobButtons(document.querySelector("#parallelism"));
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
  metricSelect.addEventListener("change", renderChart);
  rangeSelect.addEventListener("change", () => {
    const url = new URL(globalThis.location.href);
    url.searchParams.set("days", rangeSelect.value);
    globalThis.history.replaceState(null, "", url);
    renderAll();
    updateSelectionUrl();
  });
  activateTab(defaultTab, false);
  renderAll();
  if (requestedBuild) updateSelectionUrl();
})();

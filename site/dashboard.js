(async () => {
  const comparisonApi = globalThis.vmrComparison;
  const generated = document.querySelector("#generated");
  const loadStatus = document.querySelector("#load-status");
  const branchSelect = document.querySelector("#branch-select");
  const shell = document.querySelector(".shell");
  const loadingOverlay = document.querySelector("#loading-overlay");
  const loadingOverlayLabel = document.querySelector("#loading-overlay-label");
  const blockingLoads = new Map([["initial", "Loading telemetry data…"]]);
  const reasonLabel = comparisonApi?.reasonLabel ?? ((reason) => reason ?? "");
  const startParameters = new URLSearchParams(globalThis.location.search);
  function updateLoadingOverlay() {
    const active = blockingLoads.size > 0;
    loadingOverlay.hidden = !active;
    shell.inert = active;
    document.body.classList.toggle("dashboard-loading", active);
    if (active) loadingOverlayLabel.textContent = [...blockingLoads.values()].at(-1);
  }
  function beginBlockingLoad(key, label) {
    blockingLoads.set(key, label);
    updateLoadingOverlay();
  }
  function endBlockingLoad(key) {
    blockingLoads.delete(key);
    updateLoadingOverlay();
  }
  async function withLoadingScreen(key, label, action) {
    beginBlockingLoad(key, label);
    try {
      return await action();
    } finally {
      endBlockingLoad(key);
    }
  }
  updateLoadingOverlay();
  let store;
  try {
    const selection = await globalThis.vmrTelemetry.resolve({
      pipeline: startParameters.get("pipeline"),
      branch: startParameters.get("branch"),
    });
    renderBranchPicker(selection);
    store = await globalThis.vmrTelemetry.loadSelection(selection);
  } catch (error) {
    endBlockingLoad("initial");
    generated.textContent = `Could not load the telemetry data. ${error.message}`;
    generated.classList.add("load-error");
    return;
  }

  // Switching branches reloads the page: build selections belong to one branch's series, so only the
  // job, metric, range, tab and pipeline carry over.
  function renderBranchPicker({ pipeline, branches, branch, branchName }) {
    document.querySelector("#pipeline-eyebrow").textContent = [pipeline.definitionName ?? pipeline.displayName, branchName]
      .filter(Boolean)
      .join(" / ");
    branchSelect.replaceChildren(...branches.map((entry) => new Option(entry.name, entry.name)));
    if (!branch) branchSelect.prepend(new Option(`${branchName} (unknown)`, ""));
    branchSelect.value = branch?.name ?? "";
    branchSelect.disabled = branches.length < 2 && branch != null;
    branchSelect.title = branchSelect.disabled ? `Only ${branch.name} is configured for this pipeline.` : "";
    branchSelect.addEventListener("change", () => {
      if (!branchSelect.value) return;
      const url = new URL(globalThis.location.href);
      for (const name of ["build", "resourceBuild", "compare", "base"]) url.searchParams.delete(name);
      if (branchSelect.value === pipeline.defaultBranch) url.searchParams.delete("branch");
      else url.searchParams.set("branch", branchSelect.value);
      beginBlockingLoad("branch", `Loading ${branchSelect.value} telemetry…`);
      requestAnimationFrame(() => globalThis.location.assign(url));
    });
  }
  const data = store.data;
  const buildReason = (build) => reasonLabel(build.reason ?? data.pipeline.reason) || "Unknown reason";
  if (data.months.length === 0) {
    generated.textContent = `No builds have been collected for ${store.branch?.name ?? "this branch"} yet.`;
    return;
  }
  const jobSelect = document.querySelector("#job-select");
  const metricSelect = document.querySelector("#metric-select");
  const rangeSelect = document.querySelector("#range-select");
  const resourceBuildSelect = document.querySelector("#resource-build-select");
  const resourceRangeBuildSelect = document.querySelector("#resource-range-build-select");
  const summary = document.querySelector("#summary");
  const pipelineDetailDialog = document.querySelector("#pipeline-detail-dialog");
  const pipelineDetailChart = document.querySelector("#pipeline-detail-chart");
  const pipelineDetailSelection = document.querySelector("#pipeline-detail-selection");
  const chart = document.querySelector("#trend-chart");
  const chartTooltip = document.querySelector("#chart-tooltip");
  const stats = document.querySelector("#job-stats");
  const investigations = document.querySelector("#investigations");
  const tabButtons = [...document.querySelectorAll("[role='tab'][data-tab]")];
  const tabPanels = new Map(
    tabButtons.map((button) => [button.dataset.tab, document.querySelector(`#${button.getAttribute("aria-controls")}`)]),
  );
  // Rebuilt by syncLoadedData whenever a month loads.
  const signalByKey = new Map();
  // Runs behind the trend chart's median line.
  const MEDIAN_RUNS = 28;
  const recommendationLabels = {
    "pipeline-tasks": "Check non-Build tasks",
    "transient-skip": "Transient, skip",
    "await-next-run": "Await next run",
    "machine-wide": "Machine-wide, no repo blame",
    "resource-contention": "Agent contention (resource data)",
    "inner-binlog": "Inner binlog analysis",
    "root-binlog-review": "Root binlog review",
  };
  const metricHelp = {
    resources: "Start with whole-job and critical-path time: for comparable builds, faster is the goal. High CPU busy can mean useful parallel work; low CPU can mean a serial step or waiting. Pair CPU with memory pressure, swap traffic and I/O stalls. Averages and peaks can come from different moments, so these summaries cannot prove the cause of a slowdown.",
    thresholds: "Colors and pressure marks are investigation thresholds, not pass/fail grades or universal targets. High CPU use is not inherently bad, and high memory use alone does not prove a shortage. Compare the same job on similar machines and monitor versions; missing data is unknown, not zero.",
    criticalPath: "The repository dependency chain traced back from the last repository to finish in the root orchestration build. Work on this chain controls repository build completion; making an unrelated parallel repository faster may not shorten the job. A critical-path repository is not necessarily inefficient, and setup, tests and other job steps are outside this path.",
    parallelism: "Total repository build minutes divided by elapsed repository-build time: 2x means two repositories were building on average, not two CPU cores in use. A repository can use many cores itself. Low repository parallelism is a lead to inspect dependencies, not proof of wasted CPU.",
    underused: "Reported windows of at least one minute with exactly one repository building, on the critical path, and machine CPU at or below 30%. One busier sample can be bridged if the window average stays below the threshold; only the eight longest windows are retained. These are investigation leads, not guaranteed time savings: serial work, disk or network waits and memory pressure can keep CPU low. Overlapping task times must not be added as potential savings.",
    noise: "p10-p90 spans the 10th to 90th percentiles of recent passing runs, roughly the middle 80% of observed times; it is not a confidence interval. Build comparisons use up to 14 runs through the baseline, require at least five, and flag times outside the band only when also at least 1 minute from the median (0.5 minutes for a repository). Faster or slower describes time, not a proven code regression.",
    signals: "A variance signal means a run exceeded its baseline threshold, not that a repository caused a regression. Check follow-up runs, the critical path and resource evidence; agent contention and changes outside the Build task can also explain it.",
    cpuBusy: "Average machine CPU utilization across all cores during monitoring, including work outside the build. High can be healthy when it shortens the build without memory or scheduler pressure. Low can mean limited parallelism or waiting. There is no universal good percentage: judge it with elapsed time, memory pressure and I/O stalls; an average can hide bursts.",
    cpuSat: "Percentage of monitored time with machine CPU at least 90% busy. This is time near CPU capacity, not average CPU use and not proof of a problem. High saturation with a faster build and little memory or scheduler pressure can be healthy; high saturation with CPU queues and no speedup suggests contention.",
    cpuOver: "Percentage of monitored time with more runnable threads than logical CPU cores. Runnable threads are ready to execute, so some must wait for CPU. For example, 50% means oversubscribed for half the measured time, not 50% more threads. Persistent oversubscription can hurt latency; lower is generally less contention, but only reducing build time without shifting pressure elsewhere is an improvement.",
    memory: "Peak machine memory used as a share of physical RAM, not an average and not just the build's memory. Lower is not automatically better: spare RAM may be unused capacity or useful cache. Sustained memory pressure, low available RAM and active swapping are stronger shortage signals. Pair them with CPU and elapsed time before increasing build parallelism; CPU averages and memory peaks need not coincide.",
    commit: "Peak committed memory relative to the OS commit limit, rather than physical RAM used. Near the limit, allocations can fail even if CPU is low. Leave headroom and check physical memory pressure and paging as well.",
    swap: "Peak swap space used. Low or zero is usually preferable for build latency, but allocated swap alone does not prove active paging: it may hold cold pages. Growing swap traffic together with memory pressure and a slower build is stronger evidence of a bottleneck.",
    disk: "Peak sampled disk busy percentage. A brief high value can be normal; sustained busy time plus queueing, I/O stalls and a slower build suggests a storage bottleneck. Low disk busy is not itself a performance goal, and a peak does not describe the whole run.",
    ioWait: "Average CPU time reported as waiting for I/O. Lower is generally preferable, but this is not total time that build tasks waited and cannot alone identify a slow disk. Correlate with disk busy, queue depth, I/O stalls and elapsed time.",
    steal: "CPU time the virtual machine reports as taken by the host rather than available to the guest. Lower is preferable; elevated steal can indicate host contention rather than extra build work.",
    throttle: "Peak reported CPU throttling by a container control group (cgroup). Lower is generally preferable; throttling suggests a configured CPU quota is restricting work, even if the host has idle cores. Compare with the machine's CPU limit and elapsed time.",
    psi: "Linux Pressure Stall Information (PSI) measures time tasks could not make progress because a resource was unavailable. 'Some' means at least one task stalled; 'full' means all non-idle tasks stalled together. Cards show peak reported percentages, not whole-job averages. Lower is generally better; use the CPU, memory or I/O category to narrow the investigation.",
    scheduler: "Runnable threads are ready to use CPU; blocked tasks are waiting. On Linux, load average includes runnable and uninterruptible tasks, so load divided by core count is not CPU utilization. A ratio above 1x is a queueing lead, not proof that CPU alone is the bottleneck; check CPU busy and PSI stalls.",
    cpuMinutes: "CPU minutes add execution time across cores, unlike elapsed wall time: four cores busy for one minute use four CPU minutes. More CPU time can mean more work, not a slower build; compare it with wall time for the same job. Repository compiler-server shares are estimates and are most reliable when a repository builds alone.",
    score: "A ranking heuristic, not a utilization percentage or health grade. It takes the maximum of CPU saturation, oversubscription, memory and commit use, platform memory-pressure flags (70/90), a swap-use flag (70 above 0.05 GB), disk busy, and three times I/O PSI full or CPU throttling. It can exceed 100 and mixes peaks with time shares; inspect the contributing metrics, not just the score.",
    duration: "Elapsed time covered by the resource monitor, not necessarily whole-job or Build-task time. Less is better only for comparable work and complete monitoring; use the duration trend and critical path to judge build performance.",
  };
  const metricHelpKeys = {
    CPU: "cpuBusy", Memory: "memory", "Disk / I/O": "disk", "Scheduler / PSI": "scheduler",
    "Build job": "cpuMinutes", "Busy (average)": "cpuBusy", Saturated: "cpuSat", Oversubscribed: "cpuOver",
    "Used (peak)": "memory", "Commit (peak)": "commit", "Swap used (peak)": "swap",
    "I/O wait (average)": "ioWait", "Steal (average)": "steal", "cgroup throttled (peak)": "throttle",
    "Disk busy (peak)": "disk", "Load / cores (peak)": "scheduler", "Runnable / cores (peak)": "scheduler",
    "PSI CPU some": "psi", "PSI memory some": "psi", "PSI memory full": "psi",
    "PSI I/O some": "psi", "PSI I/O full": "psi", "Compiler server CPU": "cpuMinutes", "MSBuild CPU": "cpuMinutes",
    "Other processes CPU": "cpuMinutes", "Unattributed CPU": "cpuMinutes",
    "CPU busy (avg)": "cpuBusy", "CPU saturated": "cpuSat", "Memory (peak)": "memory",
    "Swap (peak)": "swap", "I/O PSI full (peak)": "psi", "I/O wait (avg)": "ioWait",
    busy: "cpuBusy", saturated: "cpuSat", oversubscribed: "cpuOver",
    cpuBusy: "cpuBusy", cpuSat: "cpuSat", cpuOver: "cpuOver", mem: "memory", commit: "commit",
    swap: "swap", disk: "disk", psiIo: "psi", throttle: "throttle", score: "score", duration: "duration",
  };

  function helpIcon(label, key = metricHelpKeys[label], detail = "") {
    if (!metricHelp[key] && !detail) return "";
    return ` <button type="button" class="metric-help" aria-label="${escapeHtml(`About ${label}`)}"
      data-help="${escapeHtml(key ?? "")}" data-help-detail="${escapeHtml(detail)}">?</button>`;
  }

  function initializeMetricHelp() {
    for (const heading of document.querySelectorAll("[data-help-heading]")) {
      heading.insertAdjacentHTML("beforeend", helpIcon(heading.textContent.trim(), heading.dataset.helpHeading));
    }
    const tooltip = document.createElement("div");
    tooltip.id = "metric-help-tooltip";
    tooltip.className = "metric-help-tooltip";
    tooltip.setAttribute("role", "tooltip");
    tooltip.hidden = true;
    document.body.append(tooltip);
    let active = null;
    let hideTimer;
    function hide() {
      clearTimeout(hideTimer);
      active?.removeAttribute("aria-describedby");
      active = null;
      tooltip.hidden = true;
    }
    function position() {
      if (!active) return;
      const rect = active.getBoundingClientRect();
      if (!active.isConnected || rect.bottom < 0 || rect.top > window.innerHeight || !active.getClientRects().length) {
        hide();
        return;
      }
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - tooltip.offsetWidth - 8));
      const below = rect.bottom + 8;
      const top = below + tooltip.offsetHeight <= window.innerHeight - 8 ? below : rect.top - tooltip.offsetHeight - 8;
      tooltip.style.left = `${left}px`;
      tooltip.style.top = `${Math.max(8, top)}px`;
    }
    function show(button) {
      hide();
      active = button;
      tooltip.textContent = [metricHelp[button.dataset.help], button.dataset.helpDetail].filter(Boolean).join(" ");
      tooltip.hidden = false;
      button.setAttribute("aria-describedby", tooltip.id);
      position();
    }
    function scheduleHide() {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        if (document.activeElement !== active && !active?.matches(":hover") && !tooltip.matches(":hover")) hide();
      }, 120);
    }
    document.addEventListener("pointerover", (event) => {
      const button = event.target.closest(".metric-help");
      if (button && button !== active) show(button);
      if (button || tooltip.contains(event.target)) clearTimeout(hideTimer);
    });
    document.addEventListener("pointerout", (event) => {
      if (event.target.closest(".metric-help") || tooltip.contains(event.target)) scheduleHide();
    });
    document.addEventListener("focusin", (event) => {
      if (event.target.matches(".metric-help")) show(event.target);
      else hide();
    });
    document.addEventListener("focusout", (event) => {
      if (event.target.matches(".metric-help")) scheduleHide();
    });
    document.addEventListener("click", (event) => {
      const button = event.target.closest(".metric-help");
      if (button) show(button);
      else hide();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && active) {
        hide();
        event.stopPropagation();
      }
    }, true);
    document.addEventListener("scroll", (event) => {
      if (!tooltip.contains(event.target)) position();
    }, true);
    window.addEventListener("resize", hide);
  }

  const jobs = [...data.jobs].sort();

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

  const pipelineEntry = store.pipeline ?? {};
  const pipelineInfo = { ...data.pipeline, ...pipelineEntry };
  const collectedReasons = [...new Set((data.pipeline.reasons ?? [data.pipeline.reason]).map(reasonLabel).filter(Boolean))];
  document.querySelector("#pipeline-eyebrow").textContent = [
    pipelineInfo.definitionName,
    store.branch?.name ?? data.pipeline.branch?.replace(/^refs\/heads\//, ""),
    collectedReasons.join(" + "),
  ].filter(Boolean).join(" / ");
  document.querySelector("#pipeline-link").href = store.urls.summary;
  generated.textContent =
    `Generated ${new Date(data.generatedAt).toLocaleString()} from pipeline definition ${data.pipeline.definitionId}.`;

  // Month summaries and build details (tasks, repository timelines, resource usage) load on demand.
  // Each refresh renders only after the months and builds it reads are loaded, and only if no newer
  // refresh started.
  const loading = new Map();
  function showLoadProgress(key, label, done, total) {
    if (done >= total) loading.delete(key);
    else loading.set(key, { label, done, total });
    const pending = [...loading.values()];
    loadStatus.hidden = pending.length === 0;
    loadStatus.classList.remove("load-error");
    if (pending.length > 0) {
      const byLabel = new Map();
      for (const entry of pending) {
        const sum = byLabel.get(entry.label) ?? { done: 0, total: 0 };
        byLabel.set(entry.label, { done: sum.done + entry.done, total: sum.total + entry.total });
      }
      loadStatus.textContent = `Loading ${[...byLabel].map(([name, sum]) => `${name} ${sum.done}/${sum.total}`).join(", ")}…`;
    }
  }

  async function trackLoad(key, label, load) {
    try {
      await load((done, total) => showLoadProgress(key, label, done, total));
      return true;
    } catch (error) {
      loading.delete(key);
      loadStatus.hidden = false;
      loadStatus.classList.add("load-error");
      loadStatus.textContent = `Could not load ${label}. ${error.message}`;
      return false;
    }
  }

  function ensureDetails(ids, key) {
    return trackLoad(`${key}:details`, "build details", (onProgress) => store.ensureDetails(ids, onProgress));
  }

  async function ensureMonths(months, key) {
    const loaded = await trackLoad(`${key}:months`, "month summaries", (onProgress) => store.ensureMonths(months, onProgress));
    syncLoadedData();
    return loaded;
  }

  // Lookups derived from the loaded months, rebuilt when a month loads.
  let syncedRevision = -1;
  function syncLoadedData() {
    if (store.revision === syncedRevision) return;
    syncedRevision = store.revision;
    signalByKey.clear();
    for (const signal of data.signals) signalByKey.set(`${signal.buildId}|${signal.jobName}`, signal);
    if (compareSelected.options.length > 0) populateCompareSelectors();
  }

  // Loads earlier months, newest first, until each job has `count` passing runs by `before` for every
  // requirement, or no month that finished by the latest `before` remains. Only runs newer than every
  // unloaded month count, so months loaded concurrently by other views cannot leave a gap inside the
  // counted window. A job whose passing runs did not grow with a loaded month has no older history
  // (for example a new job) and no longer extends the lookback.
  async function ensureHistory(jobNames, requirements, key) {
    if (!comparisonApi) return true;
    const passingRuns = (jobName) => comparisonApi.jobRuns(data.builds, jobName, { count: Infinity }).length;
    const satisfied = (jobName) => requirements.every(({ before, count, excludeBuildId = null }) =>
      comparisonApi.jobRuns(data.builds, jobName, {
        before,
        after: store.unloadedThrough(before),
        excludeBuildId,
        count: Infinity,
      }).length >= count);
    const before = Math.max(...requirements.map((requirement) => new Date(requirement.before).getTime()));
    let waiting = [...jobNames].filter((jobName) => !satisfied(jobName));
    while (waiting.length > 0) {
      const month = store.previousMonth(before);
      if (!month) return true;
      const counts = new Map(waiting.map((jobName) => [jobName, passingRuns(jobName)]));
      if (!await ensureMonths([month], key)) return false;
      waiting = waiting.filter((jobName) => passingRuns(jobName) > counts.get(jobName) && !satisfied(jobName));
    }
    return true;
  }

  // The range is anchored to the newest build so it stays meaningful when the data is stale.
  const view = { builds: [], signals: [], investigations: [], start: null, end: null, label: "" };
  function rangeBounds() {
    const end = new Date(store.latestFinish()).getTime();
    const days = rangeSelect.value === "all" ? null : Number(rangeSelect.value);
    return { end, days, start: days == null ? null : end - days * 24 * 60 * 60 * 1000 };
  }

  function computeRange() {
    const { end, days, start } = rangeBounds();
    const builds = data.builds.filter((build) => start == null || new Date(build.finishTime).getTime() >= start);
    const buildIds = new Set(builds.map((build) => String(build.buildId)));
    return {
      builds,
      signals: data.signals.filter((signal) => buildIds.has(String(signal.buildId))),
      investigations: data.investigations.filter((item) => buildIds.has(String(item.buildId))),
      start,
      end,
      label: days == null ? "All data" : `Last ${days} days`,
      dateRange: `${formatDate(builds[0].finishTime)} - ${formatDate(builds.at(-1).finishTime)}`,
      inRange: (finishTime) => start == null || new Date(finishTime).getTime() >= start,
    };
  }

  // Loads the months of the range plus the history its views read: each job's trailing noise band
  // before the first build in range and the runs behind the trend chart's median.
  async function ensureRangeMonths(key) {
    const { start } = rangeBounds();
    if (!await ensureMonths(store.monthsSince(start), key)) return false;
    if (start == null || !comparisonApi) return true;
    return ensureHistory(jobs, [
      { before: start - 1, count: comparisonApi.NOISE_RUNS },
      { before: store.latestFinish(), count: MEDIAN_RUNS },
    ], key);
  }

  // Every build the range views read: the range itself plus the runs behind each job's noise band.
  function rangeBuildIds(range) {
    const ids = range.builds.map((build) => build.buildId);
    if (comparisonApi) {
      ids.push(...comparisonApi.noiseBuildIds(data.builds, jobs, { before: range.builds.at(-1).finishTime }));
    }
    return ids;
  }

  function renderSummary() {
    const builds = view.builds;
    const failedIncluded = builds.filter((build) => build.result === "failed").length;
    const jobsInRange = new Set(builds.flatMap((build) => build.jobs.map((job) => job.jobName))).size;
    const walls = builds.map((build) => minutesBetween(build.startTime, build.finishTime));
    const latestWall = walls.at(-1);
    const medianWall = median(walls.filter((value) => value != null));
    const wallDelta = latestWall != null && medianWall != null ? latestWall - medianWall : null;
    const signalsByBuild = new Map();
    for (const signal of view.signals) {
      signalsByBuild.set(String(signal.buildId), (signalsByBuild.get(String(signal.buildId)) ?? 0) + 1);
    }
    const latest = builds.at(-1);
    const buildLabel = (build) =>
      `${formatDate(build.finishTime)} · ${build.buildNumber} · ${buildReason(build)}`;
    summary.innerHTML = [
      summaryCard(
        latestWall == null ? "n/a" : `${formatNumber(latestWall)}<small> min</small>`,
        "latest pipeline wall",
        wallDelta == null ? "" : `<em class="${wallDelta > 0 ? "summary-up" : "summary-down"}">${signed1(wallDelta)} vs median ${formatNumber(medianWall)}</em>`,
        summarySparkline(builds.map((build, index) => ({
          value: walls[index],
          failed: build.result === "failed",
          title: `${buildLabel(build)}: ${walls[index] == null ? "n/a" : `${formatNumber(walls[index])} min`}${build.result === "failed" ? " (failed)" : ""}`,
        })), medianWall),
        { interactive: true, label: "Open the pipeline wall timeline" },
      ),
      summaryCard(
        builds.length,
        "builds in range",
        failedIncluded ? `<em class="summary-up">${failedIncluded} near-green failed</em>` : `<em class="summary-down">all succeeded</em>`,
        summaryStrip(builds.map((build) => ({
          className: build.result === "failed" ? "failed" : "ok",
          height: 1,
          title: `${buildLabel(build)}: ${build.result}, ${build.passedJobs}/${build.totalJobs} jobs passed`,
        }))),
      ),
      summaryCard(
        jobsInRange,
        "job series",
        latest ? `<em>${latest.passedJobs}/${latest.totalJobs} passed in the latest build</em>` : "",
        summaryStrip((() => {
          const failedJobs = builds.map((build) => Math.max(0, build.totalJobs - build.passedJobs));
          const maxFailed = Math.max(1, ...failedJobs);
          return builds.map((build, index) => ({
            className: failedJobs[index] ? "failed" : "empty",
            height: failedJobs[index] ? 0.3 + 0.7 * failedJobs[index] / maxFailed : 0.08,
            title: `${buildLabel(build)}: ${failedJobs[index]} failed job${failedJobs[index] === 1 ? "" : "s"} (${build.passedJobs}/${build.totalJobs} passed)`,
          }));
        })()),
      ),
      summaryCard(
        view.signals.length,
        "variance signals",
        `<em>${view.investigations.length} investigated</em>`,
        summaryStrip(builds.map((build) => {
          const count = signalsByBuild.get(String(build.buildId)) ?? 0;
          return {
            className: count ? "signal" : "empty",
            height: count ? Math.min(1, 0.35 + count * 0.25) : 0.08,
            title: `${buildLabel(build)}: ${count} signal${count === 1 ? "" : "s"}`,
          };
        })),
      ),
    ].join("");
    renderPipelineDetail(builds, walls, medianWall);
  }

  const pipelineDetail = { builds: [], walls: [], median: null, selectedBuildId: null, wired: false };

  function renderPipelineDetail(builds, walls, medianWall) {
    pipelineDetail.builds = builds;
    pipelineDetail.walls = walls;
    pipelineDetail.median = medianWall;
    if (!builds.some((build) => String(build.buildId) === pipelineDetail.selectedBuildId)) {
      pipelineDetail.selectedBuildId = String(builds.at(-1)?.buildId ?? "");
    }
    document.querySelector("#pipeline-detail-eyebrow").textContent = view.label;
    if (builds.length === 0 || walls.every((wall) => wall == null)) {
      pipelineDetailChart.innerHTML = '<p class="muted small">No pipeline wall data in this range.</p>';
      pipelineDetailSelection.innerHTML = "";
      return;
    }

    const width = 960;
    const height = 330;
    const margin = { left: 58, right: 24, top: 24, bottom: 46 };
    const values = walls.filter((wall) => wall != null);
    const rawMin = Math.min(...values);
    const rawMax = Math.max(...values);
    const spread = Math.max(10, rawMax - rawMin);
    const yMin = Math.max(0, Math.floor((rawMin - spread * 0.15) / 10) * 10);
    const yMax = Math.ceil((rawMax + spread * 0.15) / 10) * 10;
    const times = builds.map((build) => new Date(build.finishTime).getTime());
    const start = Math.min(...times);
    const end = Math.max(...times);
    const timeSpread = Math.max(1, end - start);
    const plotWidth = width - margin.left - margin.right;
    const plotHeight = height - margin.top - margin.bottom;
    const x = (time) => margin.left + (time - start) / timeSpread * plotWidth;
    const y = (value) => margin.top + (yMax - value) / Math.max(1, yMax - yMin) * plotHeight;
    const points = builds.map((build, index) => ({ build, wall: walls[index], x: x(times[index]) }));
    const path = points.filter((point) => point.wall != null)
      .map((point) => `${point.x.toFixed(1)},${y(point.wall).toFixed(1)}`).join(" ");
    const yTicks = Array.from({ length: 5 }, (_, index) => yMin + (yMax - yMin) * index / 4);
    const xTickIndexes = [...new Set(Array.from({ length: Math.min(6, builds.length) }, (_, index) =>
      Math.round(index * (builds.length - 1) / Math.max(1, Math.min(6, builds.length) - 1))))];
    const medianLine = medianWall == null ? "" : `
      <line class="pipeline-median" x1="${margin.left}" x2="${width - margin.right}" y1="${y(medianWall).toFixed(1)}" y2="${y(medianWall).toFixed(1)}"></line>
      <text class="pipeline-median-label" x="${width - margin.right}" y="${(y(medianWall) - 6).toFixed(1)}" text-anchor="end">median ${formatNumber(medianWall)} min</text>`;
    const circles = points.map((point) => {
      if (point.wall == null) return "";
      const selected = String(point.build.buildId) === pipelineDetail.selectedBuildId;
      const classes = ["pipeline-point", point.build.result === "failed" ? "failed" : "", selected ? "selected" : ""].filter(Boolean).join(" ");
      const label = `${formatDate(point.build.finishTime)}, ${point.build.buildNumber}, ${buildReason(point.build)}: ${formatNumber(point.wall)} minutes, ${point.build.passedJobs}/${point.build.totalJobs} jobs passed`;
      return `<circle class="${classes}" data-pipeline-build="${point.build.buildId}" tabindex="0" role="button"
        aria-label="${escapeHtml(label)}" cx="${point.x.toFixed(1)}" cy="${y(point.wall).toFixed(1)}" r="${selected ? 6 : 4}"></circle>`;
    }).join("");

    pipelineDetailChart.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Pipeline wall time by build">
        ${yTicks.map((tick) => `<line class="grid-line" x1="${margin.left}" x2="${width - margin.right}" y1="${y(tick).toFixed(1)}" y2="${y(tick).toFixed(1)}"></line>
          <text class="tick-label" x="${margin.left - 10}" y="${(y(tick) + 4).toFixed(1)}" text-anchor="end">${formatNumber(tick)}</text>`).join("")}
        ${xTickIndexes.map((index) => `<text class="tick-label" x="${points[index].x.toFixed(1)}" y="${height - 16}" text-anchor="middle">${formatDate(builds[index].finishTime)}</text>`).join("")}
        ${medianLine}
        <polyline class="pipeline-line" points="${path}"></polyline>
        ${circles}
        <text class="pipeline-axis-label" x="16" y="${margin.top + plotHeight / 2}" text-anchor="middle" transform="rotate(-90 16 ${margin.top + plotHeight / 2})">Pipeline wall (min)</text>
      </svg>
      <div class="pipeline-legend"><span><i class="pipeline-dot"></i>Passed</span><span><i class="pipeline-dot failed"></i>Near-green failed</span><span>Select a point for details</span></div>
      <div class="chart-tooltip pipeline-tooltip" hidden></div>`;
    renderPipelineSelection();
    wirePipelineDetail();
  }

  function pipelineBuildDetails(buildId) {
    const index = pipelineDetail.builds.findIndex((build) => String(build.buildId) === String(buildId));
    if (index < 0) return null;
    const build = pipelineDetail.builds[index];
    const wall = pipelineDetail.walls[index];
    const dataIndex = data.builds.findIndex((candidate) => String(candidate.buildId) === String(build.buildId));
    const previousPassing = data.builds.slice(0, dataIndex).reverse().find((candidate) => candidate.result !== "failed");
    const signalCount = view.signals.filter((signal) => String(signal.buildId) === String(build.buildId)).length;
    return { build, wall, previousPassing, signalCount };
  }

  function renderPipelineSelection() {
    const details = pipelineBuildDetails(pipelineDetail.selectedBuildId);
    if (!details) {
      pipelineDetailSelection.innerHTML = "";
      return;
    }
    const { build, wall, previousPassing, signalCount } = details;
    const delta = wall != null && pipelineDetail.median != null ? wall - pipelineDetail.median : null;
    pipelineDetailSelection.innerHTML = `<div class="pipeline-selection-summary">
        <div><span>Build</span><strong>${escapeHtml(build.buildNumber)}</strong><small>${formatDate(build.finishTime)} · ${escapeHtml(buildReason(build))}</small></div>
        <div><span>Pipeline wall</span><strong>${wall == null ? "n/a" : minutes(wall)}</strong><small>${delta == null ? "No range median" : `${signed1(delta)} vs range median`}</small></div>
        <div><span>Result</span><strong class="${build.result === "failed" ? "up" : "down"}">${build.passedJobs}/${build.totalJobs} passed</strong><small>${escapeHtml(build.result)}${signalCount ? ` · ${signalCount} signal${signalCount === 1 ? "" : "s"}` : " · no signals"}</small></div>
      </div>
      <div class="pipeline-selection-actions">
        <button type="button" class="action-button" data-pipeline-compare="${build.buildId}"${previousPassing ? "" : " disabled"}>Compare with previous passing build</button>
        <a class="pipeline-link" href="${store.urls.results}${build.buildId}" target="_blank" rel="noreferrer">Open build in Azure DevOps</a>
      </div>`;
  }

  function selectPipelineBuild(buildId) {
    if (!pipelineBuildDetails(buildId)) return;
    pipelineDetail.selectedBuildId = String(buildId);
    pipelineDetailChart.querySelectorAll("[data-pipeline-build]").forEach((point) => {
      const selected = point.dataset.pipelineBuild === pipelineDetail.selectedBuildId;
      point.classList.toggle("selected", selected);
      point.setAttribute("r", selected ? "6" : "4");
    });
    renderPipelineSelection();
  }

  function openPipelineComparison(buildId) {
    const details = pipelineBuildDetails(buildId);
    if (!details?.previousPassing) return;
    populateCompareSelectors();
    compareSelected.value = String(details.build.buildId);
    compareBaseline.value = String(details.previousPassing.buildId);
    if (!compareSelected.value || !compareBaseline.value) return;
    compareSelected.dataset.current = compareSelected.value;
    compareBaseline.dataset.current = compareBaseline.value;
    updateCompareUrl();
    pipelineDetailDialog.close();
    activateTab("compare");
    refreshComparison();
    document.querySelector("#panel-compare").scrollIntoView({ behavior: "smooth" });
  }

  function wirePipelineDetail() {
    if (pipelineDetail.wired) return;
    pipelineDetail.wired = true;
    summary.addEventListener("click", (event) => {
      if (!event.target.closest("[data-summary-pipeline]")) return;
      pipelineDetailDialog.showModal();
    });
    summary.addEventListener("keydown", (event) => {
      if (!event.target.closest("[data-summary-pipeline]") || !["Enter", " "].includes(event.key)) return;
      event.preventDefault();
      pipelineDetailDialog.showModal();
    });
    pipelineDetailDialog.addEventListener("click", (event) => {
      if (event.target === pipelineDetailDialog || event.target.closest("[data-pipeline-close]")) {
        pipelineDetailDialog.close();
        return;
      }
      const point = event.target.closest("[data-pipeline-build]");
      if (point) selectPipelineBuild(point.dataset.pipelineBuild);
      const compare = event.target.closest("[data-pipeline-compare]");
      if (compare) openPipelineComparison(compare.dataset.pipelineCompare);
    });
    pipelineDetailDialog.addEventListener("keydown", (event) => {
      const point = event.target.closest("[data-pipeline-build]");
      if (point && ["Enter", " "].includes(event.key)) {
        event.preventDefault();
        selectPipelineBuild(point.dataset.pipelineBuild);
      }
    });
    pipelineDetailChart.addEventListener("pointermove", (event) => {
      const point = event.target.closest("[data-pipeline-build]");
      const tooltip = pipelineDetailChart.querySelector(".pipeline-tooltip");
      if (!tooltip) return;
      if (!point) {
        tooltip.hidden = true;
        return;
      }
      const details = pipelineBuildDetails(point.dataset.pipelineBuild);
      if (!details) return;
      tooltip.innerHTML = `<strong>${escapeHtml(details.build.buildNumber)} · ${formatDate(details.build.finishTime)}</strong>
        <span>${escapeHtml(buildReason(details.build))} · ${details.wall == null ? "n/a" : minutes(details.wall)}</span>
        <span>${details.build.passedJobs}/${details.build.totalJobs} jobs passed${details.signalCount ? ` · ${details.signalCount} signal${details.signalCount === 1 ? "" : "s"}` : ""}</span>
        <span>Click for details</span>`;
      tooltip.hidden = false;
      placeTooltip(tooltip, event, 0);
    });
    pipelineDetailChart.addEventListener("pointerleave", () => {
      pipelineDetailChart.querySelector(".pipeline-tooltip")?.setAttribute("hidden", "");
    });
  }

  function summarySparkline(points, reference) {
    const values = points.map((point) => point.value).filter((value) => value != null);
    if (values.length < 2) {
      return "";
    }
    const width = 160;
    const height = 36;
    const min = Math.min(...values);
    const max = Math.max(...values);
    const spread = max - min || 1;
    const x = (index) => 3 + index / (points.length - 1) * (width - 6);
    const y = (value) => height - 4 - (value - min) / spread * (height - 8);
    const path = points
      .map((point, index) => point.value == null ? null : `${x(index).toFixed(1)},${y(point.value).toFixed(1)}`)
      .filter(Boolean)
      .join(" ");
    const referenceLine = reference == null
      ? ""
      : `<line class="summary-reference" x1="0" x2="${width}" y1="${y(reference).toFixed(1)}" y2="${y(reference).toFixed(1)}"></line>`;
    const dots = points.map((point, index) => point.value == null ? "" : `
      <circle class="${point.failed ? "failed" : index === points.length - 1 ? "latest" : ""}" cx="${x(index).toFixed(1)}" cy="${y(point.value).toFixed(1)}" r="${index === points.length - 1 ? 3 : 2}"><title>${escapeHtml(point.title)}</title></circle>`).join("");
    return `<svg class="summary-spark" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">${referenceLine}<polyline points="${path}"></polyline>${dots}</svg>`;
  }

  function summaryStrip(items) {
    return `<div class="summary-strip${items.length > 30 ? " dense" : ""}" aria-hidden="true">${items.map((item) =>
      `<i class="${item.className}" style="height:${Math.max(8, Math.round(item.height * 100))}%" title="${escapeHtml(item.title)}"></i>`).join("")}</div>`;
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
          reason: buildReason(build),
          finishTime: build.finishTime,
          value,
          agentName: job.agentName,
          environment: comparisonApi?.environment(job) ?? null,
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
    const medianValue = median(allSeries.slice(-MEDIAN_RUNS).map((point) => point.value));
    // Each point's noise band is the p10-p90 of the 14 passing runs before it. The visible series is
    // a suffix of the full series, so earlier runs outside the range still contribute.
    const offset = allSeries.length - series.length;
    const bands = series.map((point, index) => trailingBand(allSeries, offset + index));
    const environmentChanges = series.map((point, index) => {
      const previous = allSeries[offset + index - 1];
      return previous?.environment && point.environment && previous.environment.key !== point.environment.key
        ? previous.environment
        : null;
    });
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
      if (environmentChanges[index]) classes.push("environment-change");
      const signalText = point.signal
        ? `; signal +${point.signal.impactMinutes.toFixed(1)} min`
        : "";
      const environmentText = environmentChanges[index]
        ? `; machine/image changed from ${environmentChanges[index].label} to ${point.environment.label}`
        : "";
      return `<circle class="${classes.join(" ")}" cx="${x(index)}" cy="${y(point.value)}" r="${point.signal ? 6 : 4}"
        data-build-id="${point.buildId}"
        data-build-number="${escapeHtml(point.buildNumber)}"
        data-reason="${escapeHtml(point.reason)}"
        data-finish-time="${escapeHtml(point.finishTime)}"
        data-value="${point.value.toFixed(3)}"
        data-agent="${escapeHtml(point.agentName ?? "")}"
        data-environment="${escapeHtml(point.environment?.label ?? "")}"
        data-environment-change="${environmentChanges[index] ? escapeHtml(`${environmentChanges[index].label} → ${point.environment.label}`) : ""}"
        data-signal="${point.signal ? escapeHtml(`Signal ${signed1(point.signal.impactMinutes)}, ${point.signal.persistence ?? "n/a"}, ${recommendationLabels[point.signal.analysisRecommendation] ?? "n/a"}`) : ""}"
        data-metric="${escapeHtml(metricLabel)}">
        <title>${point.buildNumber}: ${point.value.toFixed(1)} min${signalText}${environmentText}</title>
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
      environment: environmentChanges.some(Boolean),
    });
    const position = latestBand ? noisePosition(latest.value, latestBand) : null;
    const gauge = (() => {
      if (!latestBand) return "";
      const lo = Math.min(latestBand.p10, latest.value, medianValue);
      const hi = Math.max(latestBand.p90, latest.value, medianValue);
      const pad = Math.max(1, (hi - lo) * 0.15);
      const pct = (value) => `${((value - lo + pad) / (hi - lo + 2 * pad) * 100).toFixed(2)}%`;
      return `<div class="trend-gauge" aria-hidden="true">
        <span class="trend-gauge-band" style="left:${pct(latestBand.p10)};width:calc(${pct(latestBand.p90)} - ${pct(latestBand.p10)})"></span>
        <span class="trend-gauge-median" style="left:${pct(medianValue)}" title="28-run median ${medianValue.toFixed(1)} min"></span>
        <span class="trend-gauge-latest ${escapeHtml(position?.split(" ")[0] ?? "")}" style="left:${pct(latest.value)}" title="Latest ${latest.value.toFixed(1)} min"></span>
      </div>`;
    })();
    const deltaClass = latestBand && position !== "within band" ? (delta > 0 ? "up" : "down") : "";
    stats.innerHTML = `<div class="trend-kpis">
      <div class="trend-kpi">
        <span>Latest passing run</span>
        <strong>${latest.value.toFixed(1)}<small> min</small></strong>
        <em>${formatDate(latest.finishTime)} · build ${escapeHtml(latest.buildNumber)}${latest.finishTime !== data.builds.at(-1).finishTime ? ` · data through ${formatDate(data.builds.at(-1).finishTime)}` : ""}</em>
      </div>
      <div class="trend-kpi">
        <span>Vs 28-run median</span>
        <strong class="${deltaClass}">${delta >= 0 ? "+" : ""}${delta.toFixed(1)}<small> min</small></strong>
        <em>median ${medianValue.toFixed(1)} min (${delta >= 0 ? "+" : ""}${(delta / medianValue * 100).toFixed(1)}%)</em>
      </div>
      <div class="trend-kpi">
        <span>Noise band before latest</span>
        <strong>${latestBand ? `${latestBand.p10.toFixed(1)}–${latestBand.p90.toFixed(1)}<small> min</small>` : "n/a"}</strong>
        ${gauge}
        <em>${latestBand ? `latest is ${escapeHtml(position)}` : "needs more passing runs"}</em>
      </div>
      <div class="trend-kpi">
        <span>Passing samples in range</span>
        <strong>${series.length}</strong>
        <em>${signalCount ? `<b class="trend-signal">${signalCount} variance signal${signalCount === 1 ? "" : "s"}</b>` : "no variance signals"}</em>
      </div>
    </div>`;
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

  const resourceContenderMetrics = [
    { key: "cpu", label: "Total CPU", value: (contender) => contender.cpuMinutes, format: minutes },
    { key: "average", label: "Average CPU / job run", value: (contender) => contender.cpuMinutes / contender.jobRuns, format: minutes },
    { key: "runs", label: "Job-run appearances", value: (contender) => contender.jobRuns, format: (value) => formatInteger(value) },
    { key: "builds", label: "Build appearances", value: (contender) => contender.builds.size, format: (value) => formatInteger(value) },
    { key: "peak", label: "Peak cores", value: (contender) => contender.peakCores, format: (value) => value.toFixed(2) },
  ];
  const resourceContenders = { metric: "cpu", runs: [], selectedBuild: null, wired: false };

  function isBuildOwnedProcess(name) {
    return /^msbuild(?:\.exe)?$/i.test(name?.trim() ?? "");
  }

  function msbuildCpuMinutes(usage) {
    const attributed = (usage.groups ?? []).find((group) => group.name === "_msbuild")?.cpuMinutes;
    if (Number.isFinite(attributed)) return attributed;
    const total = (usage.externalProcesses ?? [])
      .filter((process) => isBuildOwnedProcess(process.name))
      .reduce((total, process) => total + (Number(process.cpuMinutes) || 0), 0);
    return total > 0 ? total : null;
  }

  function attributedResourceGroups(usage) {
    const groups = (usage.groups ?? []).map((group) => ({ ...group }));
    if (groups.some((group) => group.name === "_msbuild")) return groups;
    const cpuMinutes = msbuildCpuMinutes(usage) ?? 0;
    if (cpuMinutes <= 0) return groups;
    const other = groups.find((group) => group.name === "_other");
    if (Number.isFinite(other?.cpuMinutes)) other.cpuMinutes = Math.max(0, other.cpuMinutes - cpuMinutes);
    groups.push({ name: "_msbuild", cpuMinutes });
    return groups;
  }

  function externalResourceProcesses(usage) {
    return (usage.externalProcesses ?? []).filter((process) => !isBuildOwnedProcess(process.name));
  }

  function otherProcessesCpuMinutes(usage) {
    if ((usage.groups ?? []).some((group) => group.name === "_msbuild")) return usage.otherProcessesCpuMinutes;
    if (usage.otherProcessesCpuMinutes == null) return null;
    return Math.max(0, usage.otherProcessesCpuMinutes - (msbuildCpuMinutes(usage) ?? 0));
  }

  function renderResourceContenders(runs, selectedBuild) {
    const container = document.querySelector("#resource-contenders");
    resourceContenders.runs = runs;
    resourceContenders.selectedBuild = selectedBuild;
    const contenders = new Map();
    for (const { build, job } of runs) {
      for (const process of externalResourceProcesses(job.resourceUsage ?? {})) {
        const cpuMinutes = Number(process.cpuMinutes);
        const peakCores = Number(process.peakCores);
        if (!process.name || isBuildOwnedProcess(process.name) || !Number.isFinite(cpuMinutes) || cpuMinutes <= 0) continue;
        const contender = contenders.get(process.name) ?? {
          name: process.name,
          cpuMinutes: 0,
          jobRuns: 0,
          builds: new Set(),
          peakCores: 0,
        };
        contender.cpuMinutes += cpuMinutes;
        contender.jobRuns += 1;
        contender.builds.add(build.buildId);
        if (Number.isFinite(peakCores)) contender.peakCores = Math.max(contender.peakCores, peakCores);
        contenders.set(process.name, contender);
      }
    }

    const recurring = [...contenders.values()]
      .filter((contender) => contender.cpuMinutes >= 5
        && (selectedBuild ? contender.jobRuns >= 3 : contender.builds.size >= 3));
    if (recurring.length === 0) {
      container.innerHTML = '<p class="muted small">No external process met the recurrence threshold in this selection.</p>';
      return;
    }

    const metric = resourceContenderMetrics.find((candidate) => candidate.key === resourceContenders.metric) ?? resourceContenderMetrics[0];
    const visible = recurring
      .sort((left, right) => metric.value(right) - metric.value(left))
      .slice(0, 12);
    const max = Math.max(...visible.map(metric.value), 1);
    const totalBuilds = new Set(runs.map(({ build }) => build.buildId)).size;
    const tableHtml = table(
      ["Process", "Total CPU", "Job runs", "Builds", "Average / run", "Peak cores"],
      recurring.sort((left, right) => right.cpuMinutes - left.cpuMinutes).map((contender) => [
        escapeHtml(contender.name),
        minutes(contender.cpuMinutes),
        contender.jobRuns,
        contender.builds.size,
        minutes(contender.cpuMinutes / contender.jobRuns),
        contender.peakCores.toFixed(2),
      ]),
    );
    container.innerHTML = `<div class="resource-contender-controls">
        <label>Rank by <select data-contender-metric>${resourceContenderMetrics.map((candidate) =>
          `<option value="${candidate.key}"${candidate.key === metric.key ? " selected" : ""}>${escapeHtml(candidate.label)}</option>`).join("")}</select></label>
        <span class="muted small">${recurring.length} recurring processes · ${runs.length} monitored job runs</span>
      </div>
      <div class="resource-contender-chart">
        ${visible.map((contender, index) => {
          const value = metric.value(contender);
          const coverage = totalBuilds === 0 ? 0 : contender.builds.size / totalBuilds;
          const label = `${contender.name}: ${metric.label} ${metric.format(value)}; ${contender.jobRuns} job runs in ${contender.builds.size} builds; ${minutes(contender.cpuMinutes)} total CPU; ${contender.peakCores.toFixed(2)} peak cores`;
          return `<div class="resource-contender-row" data-contender-row="${index}" tabindex="0" aria-label="${escapeHtml(label)}">
              <span class="resource-contender-name" title="${escapeHtml(contender.name)}">${escapeHtml(contender.name)}</span>
              <span class="resource-contender-track"><i style="width: ${(100 * value / max).toFixed(2)}%; --contender-opacity: ${(0.45 + 0.55 * coverage).toFixed(2)}"></i></span>
              <span class="resource-contender-value"><strong>${metric.format(value)}</strong><small>${contender.jobRuns} runs · ${contender.builds.size}/${totalBuilds} builds</small></span>
            </div>`;
        }).join("")}
        <div class="resource-contender-axis"><span></span><span>0</span><span>${escapeHtml(metric.label)} · ${metric.format(max)}</span></div>
      </div>
      <details class="resource-contender-table"><summary>Table</summary><div class="table-wrap">${tableHtml}</div></details>
      <p class="muted small">Showing the top ${visible.length} processes with at least 5 CPU minutes and appearances in ${selectedBuild ? "3 jobs" : "3 builds"}. Bar opacity increases with build recurrence.</p>`;
    if (resourceContenders.wired) return;
    resourceContenders.wired = true;
    container.addEventListener("change", (event) => {
      const select = event.target.closest("[data-contender-metric]");
      if (!select) return;
      resourceContenders.metric = select.value;
      renderResourceContenders(resourceContenders.runs, resourceContenders.selectedBuild);
    });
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

    document.querySelector("#resource-eyebrow").textContent = resourceBuild
      ? `Build ${resourceBuild.buildNumber} · ${formatDate(resourceBuild.finishTime)}`
      : view.label;
    document.querySelector("#resource-coverage").textContent =
      `${latestRuns.length}/${passingJobNames.size} jobs monitored`;
    renderResourceKpis(latestRuns, {
      monitoredRuns: scopeMonitored.length,
      passingRuns: scopeJobs.length,
      jobs: passingJobNames.size,
      runsLabel,
    });
    renderResourceContenders(scopeMonitored, resourceBuild);
    document.querySelector("#resource-jobs-description").textContent =
      `${resourceBuild ? `Every monitored passing job of build ${resourceBuild.buildId}.` : "Latest monitored passing run of each job; pick a build to see one run."} Compare repeated runs of a job before assigning causality.`;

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

    resourceViz.runs = latestRuns.map(({ build, job }) => ({ build, job, usage: job.resourceUsage, family: resourceFamily(job.jobName) }));
    renderResourceMap();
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
        option.textContent = `${formatDate(build.finishTime)} · ${build.buildNumber} · ${build.buildId} · ${buildReason(build)} (${counts.get(build)} jobs)`;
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
        option.textContent = `${formatDate(build.finishTime)} · ${build.buildNumber} · ${build.buildId} · ${buildReason(build)}`;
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
    renderResourceHistory(selectedRuns, selected);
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

    document.querySelector("#resource-job-summary").innerHTML = resourceDetailCards(job, usage);

    renderResourceAttribution(usage);
  }

  function renderResourceHistory(selectedRuns, selected) {
    const container = document.querySelector("#resource-history");
    const runs = selectedRuns.slice(-resourceHistoryMaxRuns);
    const metrics = resourceHistoryMetrics.filter((metric) =>
      runs.some(({ job: runJob }) => Number.isFinite(metric.value(runJob.resourceUsage) ?? NaN)));
    resourceHistory.runs = runs;
    resourceHistory.metrics = metrics;
    if (runs.length === 0 || metrics.length === 0) {
      container.innerHTML = '<p class="muted small">No resource-monitor runs for this job in the selected range.</p>';
      return;
    }
    const selectedId = String(selected?.build.buildId ?? "");
    const selectedIndex = runs.findIndex(({ build: runBuild }) => String(runBuild.buildId) === selectedId);
    const tableOpen = container.querySelector(".rhist-table")?.open ? " open" : "";
    container.innerHTML = `<div class="rhist-grid">${metrics.map((metric) =>
      resourceHistoryChart(metric, runs, selectedIndex)).join("")}</div>
      <p class="muted small rhist-axis-note">${runs.length} monitored ${runs.length === 1 ? "run" : "runs"}, oldest to newest${selectedRuns.length > runs.length ? ` (latest ${runs.length} of ${selectedRuns.length})` : ""}. Dashed lines mark the pressure threshold; the outlined point is the selected build.</p>
      <details class="rhist-table"${tableOpen}><summary>Table</summary><div class="resource-history">${resourceHistoryTable(runs)}</div></details>
      <div class="chart-tooltip rhist-tooltip" hidden></div>`;
    wireResourceHistory(container);
  }

  function resourceHistoryTable(runs) {
    const history = runs.slice(-12).reverse();
    return `<div class="resource-history-grid">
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
    resourceAttribution.groups = attributedResourceGroups(usage);
    renderResourceAttributionChart();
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
    const external = externalResourceProcesses(usage);
    document.querySelector("#resource-external").innerHTML = resourceExternalBars(external);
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
    if (view.investigations.length === 0) {
      investigations.innerHTML = '<p class="muted small">No investigations in the selected range.</p>';
      return;
    }
    wireInvestigations(investigations);
    const sort = investigationSorts.find((candidate) => candidate.key === investigationState.sort) ?? investigationSorts[0];
    const filter = investigationFilters.find((candidate) => candidate.key === investigationState.filter) ?? investigationFilters[0];
    const rows = view.investigations
      .map((investigation) => investigationRow(investigation, signalLookup.get(`${investigation.buildId}|${investigation.jobName}`)))
      .filter(filter.test)
      .sort((left, right) => sort.value(right) - sort.value(left) || right.investigation.buildId - left.investigation.buildId);
    const visible = investigationState.showAll ? rows : rows.slice(0, investigationTop);
    investigationState.cards = visible.map((row) => ({ row, steps: investigationSteps(row.investigation.criticalPath ?? []) }));
    const repositories = [...new Set(investigationState.cards.flatMap((card) => card.steps.filter((step) => !step.others).map((step) => step.repository)))];

    investigations.innerHTML = `<div class="jobbar-controls">
        <label>Sort by
          <select data-inv-sort>${investigationSorts.map((candidate) =>
            `<option value="${candidate.key}"${candidate === sort ? " selected" : ""}>${candidate.label}</option>`).join("")}</select>
        </label>
        <label>Show
          <select data-inv-filter>${investigationFilters.map((candidate) =>
            `<option value="${candidate.key}"${candidate === filter ? " selected" : ""}>${candidate.label}</option>`).join("")}</select>
        </label>
        <div class="legend jobbar-legend">${repositories.map((repository) =>
          `<span><i class="repo-dot" style="--repo-color: ${repoColor(repository)}"></i>${escapeHtml(repository)}</span>`).join("")}</div>
        <span class="inv-actions">
          ${visible.length ? `<button type="button" class="link-button" data-inv-expand>${visible.every((row) => investigationState.open.has(row.key)) ? "Collapse" : "Expand"} all details</button>` : ""}
          ${rows.length > investigationTop
            ? `<button type="button" class="link-button" data-inv-toggle>${investigationState.showAll ? `Show top ${investigationTop}` : `Show all ${rows.length}`}</button>`
            : ""}
        </span>
      </div>
      ${visible.length === 0
        ? '<p class="muted small">No investigations match this filter.</p>'
        : `<div class="inv-grid">${visible.map((row, index) => investigationCard(row, index)).join("")}</div>`}
      <div class="chart-tooltip jobbar-tooltip inv-tooltip" hidden></div>`;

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
      `<p class="muted small">${minutes(row.wall)} repo wall · ${(row.repoTotal / row.wall).toFixed(2)}x parallelism${helpIcon("Repository parallelism", "parallelism")} · ${row.repoCount} repos</p>` +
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
    const container = document.querySelector("#underused-jobs");
    wireUnderused(container);
    underusedChart.rows = underusedRows();
    underusedChart.tasks = underusedTaskRows(underusedChart.rows);
    if (underusedChart.highlight && !underusedChart.tasks.some((task) => task.key === underusedChart.highlight)) {
      underusedChart.highlight = null;
    }
    const { rows, tasks, highlight } = underusedChart;
    if (underusedChart.jobCount === 0) {
      container.innerHTML = '<p class="muted small">No build in the selected range has critical-path insights yet.</p>';
      return;
    }
    if (rows.length === 0) {
      container.innerHTML = `<p class="muted small">None of the ${underusedChart.jobCount} jobs with critical-path insights had underused critical-path time in its latest run.</p>`;
      return;
    }
    const tableOpen = container.querySelector(".jobbar-table")?.open ? " open" : "";
    container.innerHTML = `${underusedStats()}
      ${underusedTasksHtml()}
      ${underusedJobsHtml()}
      <details class="jobbar-table"${tableOpen}><summary>Tables</summary>
        ${table(
          ["Job", "Run", "Underused", "Share of repo wall", "Windows", "Longest window", "Largest overlapping task"],
          underusedChart.visibleAll.map((row) => [
            jobButton(row.jobName, row.build.buildId),
            `${formatDate(row.build.finishTime)}<br><span class="muted">${row.build.buildId}</span>`,
            minutes(row.underused),
            formatPercent(row.share),
            row.windows.length,
            row.longest ? `${escapeHtml(row.longest.repository)} ${minutes(row.longest.durationMinutes)} <span class="muted">at ${row.longest.startMinute.toFixed(0)} min, CPU ${formatPercent(row.longest.cpuBusyAvgPct)}</span>` : "",
            row.topActivity ? `${activityText(row.topActivity)} <span class="muted">${row.topActivity.minutes.toFixed(1)} min</span>` : '<span class="muted">Not attributed</span>',
          ]),
        )}
        ${tasks.length === 0 ? "" : table(
          ["Task", "Overlap", "Jobs", "Repositories", "Largest projects"],
          tasks.map((task) => [
            `<strong>${escapeHtml(task.key)}</strong>${highlight === task.key ? ' <span class="muted">highlighted</span>' : ""}`,
            minutes(task.minutes),
            task.jobs.size,
            escapeHtml(topEntries(task.repos, 4).map(([name, value]) => `${name} ${value.toFixed(1)}`).join(", ")),
            escapeHtml(topEntries(task.projects, 3).map(([name, value]) => `${name} ${value.toFixed(1)}`).join(", ")),
          ]),
        )}
      </details>
      <div class="chart-tooltip jobbar-tooltip uu-tooltip" hidden></div>`;
    wireJobButtons(container);
  }

  function renderNoiseBands() {
    const container = document.querySelector("#noise-bands");
    if (!comparisonApi) {
      container.innerHTML = "";
      return;
    }
    const through = view.builds.at(-1).finishTime;
    const metric = noiseMetrics.find((candidate) => candidate.key === noiseState.metric) ?? noiseMetrics[0];
    const scaleMode = noiseScales.find((candidate) => candidate.key === noiseState.scale) ?? noiseScales[0];
    const sort = noiseSorts.find((candidate) => candidate.key === noiseState.sort) ?? noiseSorts[0];
    const allNoise = jobs.map((jobName) => comparisonApi.noiseBands(data.builds, jobName, { before: through }));
    const rows = allNoise
      .filter((noise) => noise[metric.key] && !noise[metric.key].insufficient && noise[metric.key].median > 0)
      .map((noise) => {
        const band = noise[metric.key];
        const width = band.p90 - band.p10;
        return { noise, band, width, widthPct: 100 * width / band.median };
      })
      .sort((left, right) => sort.value(right) - sort.value(left) || right.width - left.width);
    noiseState.rows = rows;
    document.querySelector("#noise-count").textContent = `${rows.length} jobs through ${formatDate(through)}`;
    wireNoiseBands(container);
    const tableOpen = container.querySelector(".noise-table")?.open ? " open" : "";
    const tableRows = allNoise
      .filter((noise) => !noise.durationMinutes.insufficient)
      .map((noise) => ({ noise, width: noise.durationMinutes.p90 - noise.durationMinutes.p10 }))
      .sort((left, right) => right.width - left.width);
    const tableHtml = table(
      ["Job", "Runs", "Whole job band (median)", "Width", "Width %", "Build task band", "Repo wall band", "Widest segment band"],
      tableRows.map(({ noise, width }) => {
        const widest = widestNoiseSegment(noise);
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
    const visible = noiseState.showAll ? rows : rows.slice(0, noiseTop);
    noiseState.visible = visible;
    const controls = `<div class="jobbar-controls">
        <label>Measure
          <select data-noise="metric">${noiseMetrics.map((candidate) =>
            `<option value="${candidate.key}"${candidate === metric ? " selected" : ""}>${candidate.label}</option>`).join("")}</select>
        </label>
        <label>Scale
          <select data-noise="scale">${noiseScales.map((candidate) =>
            `<option value="${candidate.key}"${candidate === scaleMode ? " selected" : ""}>${candidate.label}</option>`).join("")}</select>
        </label>
        <label>Sort by
          <select data-noise="sort">${noiseSorts.map((candidate) =>
            `<option value="${candidate.key}"${candidate === sort ? " selected" : ""}>${candidate.label}</option>`).join("")}</select>
        </label>
        <div class="legend jobbar-legend">
          <span><i class="noise-legend-band"></i>p10-p90 band</span>
          <span><i class="jobbar-legend-median"></i>Median</span>
        </div>
        ${rows.length > noiseTop
          ? `<button type="button" class="link-button" data-noise-toggle>${noiseState.showAll ? `Show top ${noiseTop}` : `Show all ${rows.length} jobs`}</button>`
          : ""}
      </div>`;
    if (rows.length === 0) {
      container.innerHTML = `${controls}<p class="muted small">No job has enough passing runs for a ${escapeHtml(metric.label.toLowerCase())} band.</p>
        <details class="jobbar-table noise-table"${tableOpen}><summary>Table</summary><div class="table-wrap">${tableHtml}</div></details>`;
      wireJobButtons(container);
      return;
    }

    const position = (row, value) => scaleMode.key === "absolute"
      ? value
      : scaleMode.key === "pct" ? 100 * (value - row.band.median) / row.band.median : value - row.band.median;
    const extent = Math.max(1e-6, ...visible.flatMap((row) => [Math.abs(position(row, row.band.p10)), Math.abs(position(row, row.band.p90))]));
    const step = [0.5, 1, 2, 5, 10, 15, 20, 30, 60, 120].find((candidate) => extent / candidate <= (scaleMode.key === "absolute" ? 8 : 4)) ?? 240;
    const high = Math.ceil(extent / step) * step;
    const low = scaleMode.key === "absolute" ? 0 : -high;
    const pct = (value) => `${((value - low) / (high - low) * 100).toFixed(3)}%`;
    const ticks = [];
    for (let value = low; value <= high + 1e-9; value += step) ticks.push(value);
    const tickLabel = (value) => {
      const text = Number.isInteger(value) ? String(value) : value.toFixed(1);
      return scaleMode.key === "absolute" ? text : `${value > 0 ? "+" : ""}${text}${scaleMode.key === "pct" ? "%" : ""}`;
    };
    const barRows = visible.map((row, index) => {
      const left = position(row, row.band.p10);
      const right = position(row, row.band.p90);
      const color = row.widthPct >= 20 ? "var(--signal)" : row.widthPct >= 10 ? "var(--warning)" : "var(--accent)";
      return `<div class="jobbar-row" data-row="${index}">
          <span class="jobbar-label" title="${escapeHtml(row.noise.jobName)}">${jobButton(row.noise.jobName)}</span>
          <button type="button" class="jobbar-track noise-track${scaleMode.key === "absolute" ? "" : " centered"}" data-job="${escapeHtml(row.noise.jobName)}"
            style="--tick: ${pct(low + step)}"
            aria-label="${escapeHtml(row.noise.jobName)}: ${escapeHtml(metric.label)} p10-p90 ${row.band.p10.toFixed(1)}-${row.band.p90.toFixed(1)} min, median ${row.band.median.toFixed(1)}; open in Job insights">
            <span class="noise-band" style="left: ${pct(left)}; width: max(3px, ${pct(low + right - left)}); --band-color: ${color}"></span>
            <span class="jobbar-median" style="left: ${pct(position(row, row.band.median))}"></span>
          </button>
          <span class="jobbar-value"><b>${row.width.toFixed(1)} min</b><span class="muted">${row.widthPct.toFixed(0)}% of ${row.band.median.toFixed(0)} min</span></span>
        </div>`;
    }).join("");
    const axisLabel = {
      delta: `${metric.label} minutes relative to each job's median`,
      pct: `${metric.label} deviation from each job's median, % of median`,
      absolute: `${metric.label} minutes`,
    }[scaleMode.key];

    container.innerHTML = `${controls}
      <div class="jobbars noise-bars">
        <div class="jobbar-row jobbar-axis"><span></span><div class="jobbar-axis-track">${ticks.map((value) =>
          `<span class="gantt-tick" style="left: ${pct(value)}">${tickLabel(value)}</span>`).join("")}</div><span></span></div>
        ${barRows}
        <div class="jobbar-row jobbar-axis-label"><span></span><span>${escapeHtml(axisLabel)}. Band color: width under 10%, 10-20%, 20%+ of median.</span><span></span></div>
      </div>
      <details class="jobbar-table noise-table"${tableOpen}><summary>Table</summary><div class="table-wrap">${tableHtml}</div></details>
      <div class="chart-tooltip jobbar-tooltip noise-tooltip" hidden></div>`;
    wireJobButtons(container);
  }

  const compareSelected = document.querySelector("#compare-selected");
  const compareBaseline = document.querySelector("#compare-baseline");
  const compareCopy = document.querySelector("#compare-copy");
  const MONTH_OPTION = "month:";
  let currentComparison = null;

  function monthLabel(month) {
    return new Date(`${month}-01T00:00:00Z`).toLocaleDateString(undefined, { month: "short", year: "numeric", timeZone: "UTC" });
  }

  // Lists the loaded builds, newest first, with an option to load each month that is not loaded yet
  // where its builds would appear.
  function populateCompareSelectors() {
    const items = [
      ...data.builds.slice().reverse().map((build) => ({
        time: build.finishTime,
        value: String(build.buildId),
        label: `${formatDate(build.finishTime)} · ${build.buildNumber} · ${build.buildId} · ${buildReason(build)}${build.result === "failed" ? " (failed)" : ""}`,
      })),
      ...data.months.filter((entry) => !store.isMonthLoaded(entry.month)).map((entry) => ({
        time: entry.lastFinish,
        value: `${MONTH_OPTION}${entry.month}`,
        label: `Load ${monthLabel(entry.month)} (${entry.builds} build${entry.builds === 1 ? "" : "s"})…`,
      })),
    ].sort((left, right) => new Date(right.time) - new Date(left.time));
    for (const select of [compareSelected, compareBaseline]) {
      const value = select.value;
      select.replaceChildren(...items.map((item) => new Option(item.label, item.value)));
      if (items.some((item) => item.value === value)) select.value = value;
    }
  }

  // Loads the months of the builds requested in the URL (or the newest builds) before choosing them.
  async function initializeCompareSelectors() {
    const requestedSelected = parameters.get("compare");
    const requestedBaseline = parameters.get("base");
    const latestMonth = data.months.at(-1);
    const months = [...store.monthsForBuildIds([requestedSelected, requestedBaseline].filter(Boolean)), latestMonth];
    if (!await ensureMonths(months, "comparison")) return false;
    const loadedIds = () => data.builds.map((build) => String(build.buildId)).reverse();
    const buildById = (id) => data.builds.find((build) => String(build.buildId) === id);
    let ids = loadedIds();
    const selectedId = ids.includes(requestedSelected) ? requestedSelected : ids[0];
    // Without a requested baseline, the default is the build before the selected one: load any month
    // that could hold a build between the two.
    while (!ids.includes(requestedBaseline)) {
      const selected = buildById(selectedId);
      const older = buildById(ids[ids.indexOf(selectedId) + 1]);
      const gap = data.months.filter((entry) => !store.isMonthLoaded(entry.month) &&
        new Date(entry.firstFinish) <= new Date(selected.finishTime) &&
        (!older || new Date(entry.lastFinish) >= new Date(older.finishTime))).at(-1);
      if (!gap) break;
      if (!await ensureMonths([gap], "comparison")) return false;
      ids = loadedIds();
    }
    const selectedIndex = ids.indexOf(selectedId);
    const baselineId = ids.includes(requestedBaseline)
      ? requestedBaseline
      : ids[Math.min(selectedIndex + 1, ids.length - 1)];
    populateCompareSelectors();
    compareSelected.value = selectedId;
    compareBaseline.value = baselineId;
    for (const select of [compareSelected, compareBaseline]) select.dataset.current = select.value;
    return true;
  }

  // Choosing a "Load month" option loads that month and selects its newest build.
  async function changeCompareBuild(select) {
    await withLoadingScreen("comparison-change", "Loading comparison data…", async () => {
      if (select.value.startsWith(MONTH_OPTION)) {
        const month = select.value.slice(MONTH_OPTION.length);
        select.value = select.dataset.current;
        if (!await ensureMonths([month], "comparison")) return;
        const newest = store.monthBuilds(month).at(-1);
        if (!newest) return;
        select.value = String(newest.buildId);
      }
      select.dataset.current = select.value;
      updateCompareUrl();
      await refreshComparison();
    });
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

  function environmentComparisonText(job) {
    return job.environment?.changed
      ? `${job.environment.baseline.label} → ${job.environment.selected.label}`
      : "";
  }

  function renderCompareEnvironment() {
    const container = document.querySelector("#compare-environment");
    const comparable = currentComparison.jobs.filter((job) => job.comparable);
    const changed = comparable.filter((job) => job.environment.changed);
    const unavailable = comparable.filter((job) => !job.environment.comparable).length;
    if (changed.length === 0) {
      const observed = comparable.length - unavailable;
      container.innerHTML = `<div class="environment-note">
          <span class="badge badge-environment">Machine/image</span>
          <span>${observed === 0
            ? `Identity is unavailable for all ${unavailable} compared job${unavailable === 1 ? "" : "s"}; environment equivalence cannot be confirmed.`
            : `No recorded fingerprint differences across ${observed} comparable job${observed === 1 ? "" : "s"}${unavailable ? `; identity is unavailable for ${unavailable} additional job${unavailable === 1 ? "" : "s"}` : ""}.`}</span>
        </div>`;
      return;
    }
    container.innerHTML = `<div class="environment-note environment-changed">
        <span class="badge badge-environment">Machine/image changed</span>
        <strong>${changed.length} job${changed.length === 1 ? "" : "s"}</strong>
        <span>Time and resource deltas for these jobs may reflect different hardware or VM images, not a code change.${unavailable ? ` Identity is unavailable for ${unavailable} additional job${unavailable === 1 ? "" : "s"}.` : ""}</span>
      </div>
      <details class="environment-details"><summary>Show machine/image differences</summary>
        <div class="table-wrap">${table(
          ["Job", "Baseline environment", "Selected environment"],
          changed.map((job) => [
            jobButton(job.jobName),
            escapeHtml(job.environment.baseline.label),
            escapeHtml(job.environment.selected.label),
          ]),
        )}</div>
      </details>`;
    wireJobButtons(container);
  }

  function renderComparison() {
    if (!comparisonApi || data.builds.length === 0) return;
    const selected = data.builds.find((build) => String(build.buildId) === compareSelected.value);
    const baseline = data.builds.find((build) => String(build.buildId) === compareBaseline.value);
    if (!selected || !baseline) return;
    const comparison = comparisonApi.compareBuilds(selected, baseline, data.builds, { resultsUrl: store.urls.results, branch: data.pipeline.branch });
    const sections = ["#compare-strip", "#compare-chart", "#compare-segments", "#compare-resources"];
    compareCopy.disabled = comparison.sameBuild;
    document.querySelector("#compare-results").hidden = comparison.sameBuild;
    if (comparison.sameBuild) {
      currentComparison = null;
      document.querySelector("#compare-summary").innerHTML =
        stat("Same build", "Selected and baseline are the same build. Pick a different baseline to compare.");
      document.querySelector("#compare-environment").innerHTML = "";
      for (const id of sections) document.querySelector(id).innerHTML = "";
      return;
    }
    currentComparison = comparison;
    const { summary } = comparison;
    const pathChanges = comparison.jobs.filter((job) => job.comparable && job.pathChanged).length;
    document.querySelector("#compare-summary").innerHTML = [
      stat("Compared jobs", `${summary.comparable}/${summary.jobs}`),
      stat("Median job delta", summary.medianDeltaMinutes == null ? "n/a" : comparisonApi.signedText(summary.medianDeltaMinutes, 1, " min")),
      stat("Critical path changed", `${pathChanges} ${pathChanges === 1 ? "job" : "jobs"}`),
      stat("Machine/image changed", `${summary.environmentChanged.length} ${summary.environmentChanged.length === 1 ? "job" : "jobs"}`),
      ...(summary.notPassing.length > 0 ? [stat("Not passing", escapeHtml(summary.notPassing.map((job) => job.jobName).join(", ")))] : []),
      ...[["Only in selected", summary.onlyInSelected], ["Only in baseline", summary.onlyInBaseline]]
        .filter(([, names]) => names.length > 0)
        .map(([label, names]) => stat(label, names.length <= 2
          ? escapeHtml(names.join(", "))
          : `<span title="${escapeHtml(names.join(", "))}">${names.length} jobs</span>`)),
    ].join("");
    renderCompareEnvironment();
    wireCompareCharts();
    renderCompareStrip();
    renderCompareJobs();
    renderCompareSegments();
    renderCompareResources();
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
    const topGatingRuns = runsByJob.get(topGating) ?? [];
    const topGatingBuildRuns = topGatingRuns.filter((job) => job.buildMinutes != null);
    const topGatingCoverage = topGatingRuns.length === 0
      ? ""
      : topGatingBuildRuns.length === 0
        ? ` · no Build task in ${topGatingRuns.length}/${topGatingRuns.length} runs`
        : ` · resource data ${topGatingBuildRuns.filter((job) => job.resourceUsage).length}/${topGatingBuildRuns.length} Build runs`;
    const topOverhead = [...jobRows].sort((left, right) => right.overheadMedian - left.overheadMedian)[0];
    const [topOverheadTaskName, topOverheadTaskMinutes] = topOverhead?.topTasks[0] ?? [];
    document.querySelector("#opportunity-summary").innerHTML = [
      stat("Median pipeline wall", `${pipelineWall.toFixed(1)} min`),
      stat("Most frequent last job",
        `${escapeHtml(topGating)} (${topGatingCount}/${recent.length})${topGatingCoverage}`),
      stat("Largest non-Build overhead", topOverhead
        ? `${escapeHtml(topOverhead.jobName)} · ${minutes(topOverhead.overheadMedian)}${topOverheadTaskName
          ? `; ${escapeHtml(topOverheadTaskName)} ${minutes(topOverheadTaskMinutes)}`
          : ""}`
        : "n/a"),
      stat("Jobs with repo timelines", [...runsByJob.values()].filter((runs) => runs.some((job) => job.repoTimeline)).length),
    ].join("");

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
      resources.loweredPriorityPct == null || resources.loweredPriorityPct < 1 ? "" : `lowered priority ${resources.loweredPriorityPct.toFixed(0)}%`,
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
      .sort((left, right) => right.finishTime.localeCompare(left.finishTime));
    const investigated = new Set(data.investigations.map((item) => `${item.buildId}|${item.jobName}`));
    document.querySelector("#signal-count").textContent =
      `${view.signals.filter((signal) => signal.persistence === "sustained").length} sustained of ${view.signals.length}`;

    const signalsContainer = document.querySelector("#signals");
    const signalTableOpen = signalsContainer.querySelector(".sig-table")?.open ? " open" : "";
    const signalTable = table(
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
    signalsContainer.innerHTML = recentSignals.length === 0
      ? '<p class="muted small">No variance signals in the selected range.</p>'
      : `${signalTimeline(recentSignals, investigated)}
        <details class="jobbar-table sig-table"${signalTableOpen}><summary>Table</summary><div class="table-wrap">${signalTable}</div></details>`;
    wireSignalTimeline(signalsContainer);
    wireJobButtons(signalsContainer);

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
      `<span>${formatFullDate(point.dataset.finishTime)} / build ${escapeHtml(point.dataset.buildId)} / ${escapeHtml(point.dataset.reason)}</span>`,
      point.dataset.agent ? `<span>Agent ${escapeHtml(point.dataset.agent)}</span>` : "",
      point.dataset.environment ? `<span>Machine/image ${escapeHtml(point.dataset.environment)}</span>` : "",
      point.dataset.environmentChange ? `<span class="tooltip-environment">Changed: ${escapeHtml(point.dataset.environmentChange)}</span>` : "",
      point.dataset.signal ? `<span class="tooltip-signal">${escapeHtml(point.dataset.signal)}</span>` : "",
    ].join("");
    chartTooltip.hidden = false;
    movePointTooltip(event);
  }

  function movePointTooltip(event) {
    placeTooltip(chartTooltip, event, 0);
  }

  function hidePointTooltip() {
    chartTooltip.hidden = true;
  }

  function summaryCard(value, label, note = "", visual = "", options = {}) {
    const className = `summary-card${options.interactive ? " summary-card-interactive" : ""}`;
    const attributes = options.interactive
      ? ` data-summary-pipeline role="button" tabindex="0" aria-label="${escapeHtml(options.label ?? label)}"`
      : "";
    return `<div class="${className}"${attributes}><div class="summary-head"><strong>${value}</strong>${visual}</div><span>${label}</span>${note}</div>`;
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

  const resourceGroupInfo = {
    "_compiler-server": "Shared compiler server processes (not attributed to one repository)",
    _msbuild: "Build-owned MSBuild processes whose repository could not be identified",
    _vmr: "VMR orchestration outside the repository builds",
    _other: "Processes outside the build, such as agent services and scanners",
  };
  const resourceNeutralColor = "#8b96a8";

  function resourceLevel(value, warning, hot) {
    if (value == null || !Number.isFinite(value)) return "";
    return value >= hot ? "hot" : value >= warning ? "warn" : "";
  }

  function resourceHasValue(value) {
    return value != null && value !== "" && (typeof value !== "number" || Number.isFinite(value));
  }

  function resourceGauge(label, value, options = {}) {
    if (!resourceHasValue(value)) return null;
    const { warning = Infinity, hot = Infinity, text = formatPercent(value), title = "", scale = 100 } = options;
    const level = resourceLevel(value, warning, hot);
    const fill = Math.max(0, Math.min(100, value / scale * 100));
    const mark = warning / scale * 100;
    return {
      kind: "gauge",
      level,
      html: `<div class="rcard-gauge ${level}">
          <span class="rcard-gauge-label">${label}${helpIcon(label, metricHelpKeys[label], title)}</span>
          <span class="rcard-gauge-value">${text}</span>
          <span class="rcard-gauge-track"><i style="width: ${fill.toFixed(1)}%"></i>${mark > 0 && mark < 100 ? `<b style="left: ${mark.toFixed(1)}%"></b>` : ""}</span>
        </div>`,
    };
  }

  function resourceFact(label, value, format = escapeHtml, options = {}) {
    if (!resourceHasValue(value)) return null;
    const { level = "", title = "" } = options;
    return {
      kind: "fact",
      level,
      html: `<div class="rcard-fact ${level}"><span>${label}${helpIcon(label, metricHelpKeys[label], title)}</span><strong>${format(value)}</strong></div>`,
    };
  }

  function resourceCard(title, headline, items) {
    const shown = items.filter(Boolean);
    if (shown.length === 0) return "";
    const level = shown.some((item) => item.level === "hot") ? "hot" : shown.some((item) => item.level === "warn") ? "warn" : "";
    const gauges = shown.filter((item) => item.kind === "gauge");
    const facts = shown.filter((item) => item.kind === "fact");
    return `<article class="rcard ${level}">
        <header><h4>${title}${helpIcon(title)}</h4>${level === "hot" ? badge("hot", "High") : level === "warn" ? badge("warn", "Elevated") : ""}</header>
        ${headline ? `<div class="rcard-headline">${headline}</div>` : ""}
        ${gauges.length ? `<div class="rcard-gauges">${gauges.map((item) => item.html).join("")}</div>` : ""}
        ${facts.length ? `<div class="rcard-facts">${facts.map((item) => item.html).join("")}</div>` : ""}
      </article>`;
  }

  function resourceHeadline(value, caption) {
    return value == null ? "" : `<strong>${value}</strong><span>${caption}</span>`;
  }

  function resourceDetailCards(job, usage) {
    const cores = usage.cpuCount;
    const memoryPct = memoryUtilization(usage);
    const commitPct = commitUtilization(usage);
    const loadPct = usage.load1mPeak != null && cores ? 100 * usage.load1mPeak / cores : null;
    const runnablePct = usage.runnablePeak != null && cores ? 100 * usage.runnablePeak / cores : null;
    const pressureLevels = { 1: "normal", 2: "warning", 4: "critical" };
    const gb = (value) => formatGB(value);
    const min = (value) => minutesOrNA(value);
    const cardsHtml = [
      resourceCard("CPU", usage.cpuBusyAvgPct == null ? "" : resourceHeadline(formatPercent(usage.cpuBusyAvgPct), `busy on average${cores ? ` · ${cores} cores` : ""}`), [
        resourceGauge("Busy (average)", usage.cpuBusyAvgPct),
        resourceGauge("Saturated", usage.cpuSaturatedPct, { warning: 50, hot: 75 }),
        resourceGauge("Oversubscribed", usage.cpuOversubscribedPct, { warning: 25, hot: 50 }),
        resourceGauge("I/O wait (average)", usage.cpuIowaitAvgPct, { warning: 5, hot: 15 }),
        resourceGauge("Steal (average)", usage.cpuStealAvgPct, { warning: 5, hot: 15 }),
        resourceGauge("cgroup throttled (peak)", usage.cgroupCpuThrottledPeakPct, { warning: 5, hot: 20 }),
        resourceFact("Compiler server CPU", usage.compilerServerCpuMinutes, min),
        resourceFact("MSBuild CPU", msbuildCpuMinutes(usage), min),
        resourceFact("Other processes CPU", otherProcessesCpuMinutes(usage), min),
        resourceFact("Unattributed CPU", usage.unattributedCpuMinutes, min),
        resourceFact("Monitor overhead", usage.samplerCpuMinutes, min),
        resourceFact("Lowered priority", usage.loweredPriorityPct, formatPercent,
          { title: `Share of sampled build CPU that ran at ${usage.priorityScale === "nice" ? "positive nice" : "below-normal priority"}` }),
        usage.buildCpuMinutes == null ? resourceFact("Process starts", usage.processStarts, formatInteger) : null,
      ]),
      resourceCard("Memory", usage.memUsedPeakGB == null ? "" : resourceHeadline(formatGB(usage.memUsedPeakGB), `peak used${usage.memTotalGB ? ` of ${formatGB(usage.memTotalGB)}` : ""}`), [
        resourceGauge("Used (peak)", memoryPct, { warning: 75, hot: 90, text: `${formatPercent(memoryPct)} · ${formatGB(usage.memUsedPeakGB)}`,
          title: usage.peakIntervalSeconds ? `Includes memory readings taken every ${usage.peakIntervalSeconds} s between samples` : "Highest sampled value" }),
        resourceGauge("Commit (peak)", commitPct, { warning: 75, hot: 90, text: `${formatPercent(commitPct)} · ${formatGB(usage.commitPeakGB)} / ${formatGB(usage.commitLimitGB)}` }),
        resourceGauge("Pressure warning+", usage.memPressureWarnPct, { warning: 1, hot: 25, title: "Share of samples at memory pressure warning or critical" }),
        resourceFact("Minimum available", usage.memAvailableMinGB, gb),
        resourceFact("Pressure level (peak)", usage.memPressurePeakLevel, (value) => escapeHtml(pressureLevels[value] ?? value),
          { level: usage.memPressurePeakLevel >= 4 ? "hot" : usage.memPressurePeakLevel >= 2 ? "warn" : "" }),
        resourceFact("Compressed (peak)", usage.memCompressedPeakGB, gb),
        resourceFact("cgroup (peak)", usage.cgroupMemoryPeakGB, gb),
        resourceFact("Dirty (peak)", usage.memDirtyPeakGB, gb),
        resourceFact("Swap used (peak)", usage.swapUsedPeakGB, gb, { level: usage.swapUsedPeakGB > 0.05 ? "warn" : "" }),
        usage.swapInGB || usage.swapOutGB ? resourceFact("Swap in / out", usage.swapInGB, () => `${formatGB(usage.swapInGB)} / ${formatGB(usage.swapOutGB)}`) : null,
        resourceFact(usage.majorFaultsKind === "hard-faults" ? "Hard faults" : usage.majorFaultsKind === "page-ins" ? "Page-ins" : "Major faults",
          usage.majorFaults, formatInteger),
      ]),
      resourceCard("Disk / I/O", usage.diskReadGB == null && usage.diskWriteGB == null ? ""
        : resourceHeadline(formatGB((usage.diskReadGB ?? 0) + (usage.diskWriteGB ?? 0)), "read + written"), [
        resourceGauge("Disk busy (peak)", usage.diskBusyPeakPct, { warning: 50, hot: 80 }),
        resourceFact("Read", usage.diskReadGB, gb),
        resourceFact("Written", usage.diskWriteGB, gb),
        resourceFact("Queue depth (peak)", usage.diskQueuePeak, formatNumber),
        resourceFact("Minimum free disk", usage.diskFreeMinGB, gb, { level: usage.diskFreeMinGB < 10 ? "hot" : usage.diskFreeMinGB < 20 ? "warn" : "" }),
        resourceFact("Network in / out", usage.netRxGB ?? usage.netTxGB, () => `${formatGB(usage.netRxGB)} / ${formatGB(usage.netTxGB)}`),
      ]),
      resourceCard("Scheduler / PSI", usage.load1mPeak == null ? (usage.runnablePeak == null ? "" : resourceHeadline(formatInteger(usage.runnablePeak), `runnable threads (peak)${cores ? ` on ${cores} cores` : ""}`))
        : resourceHeadline(formatNumber(usage.load1mPeak), `peak 1-minute load${cores ? ` on ${cores} cores` : ""}`), [
        resourceGauge("Load / cores (peak)", loadPct, { warning: 100, hot: 200, scale: 300, text: `${formatNumber(usage.load1mPeak)} · ${(usage.load1mPeak / cores).toFixed(2)}x`, title: "Peak 1-minute load average divided by cores; the mark is 1x" }),
        resourceGauge("Runnable / cores (peak)", runnablePct, { warning: 100, hot: 200, scale: 300, text: `${formatInteger(usage.runnablePeak)} · ${(usage.runnablePeak / cores).toFixed(2)}x`, title: "Peak runnable threads divided by cores; the mark is 1x" }),
        resourceGauge("PSI CPU some", usage.psiCpuSomePeakPct, { warning: 50, hot: 80, title: "Peak share of time some tasks waited for CPU" }),
        resourceGauge("PSI memory some", usage.psiMemorySomePeakPct, { warning: 10, hot: 25 }),
        resourceGauge("PSI memory full", usage.psiMemoryFullPeakPct, { warning: 5, hot: 15 }),
        resourceGauge("PSI I/O some", usage.psiIoSomePeakPct, { warning: 25, hot: 50 }),
        resourceGauge("PSI I/O full", usage.psiIoFullPeakPct, { warning: 10, hot: 30, title: "Peak share of time all non-idle tasks waited for I/O" }),
        resourceFact("Blocked (peak)", usage.blockedPeak, formatInteger),
      ]),
      resourceCard("Build job", usage.buildCpuMinutes == null ? "" : resourceHeadline(minutesOrNA(usage.buildCpuMinutes), "build process-tree CPU"), [
        resourceFact("Build unattributed CPU", usage.buildUnattributedCpuMinutes, min),
        resourceFact("Build process starts", usage.buildProcessStarts, formatInteger),
        resourceFact("Build read / written", usage.buildReadGB ?? usage.buildWriteGB, () => `${formatGB(usage.buildReadGB)} / ${formatGB(usage.buildWriteGB)}`),
        resourceFact("Build commit (peak)", usage.buildCommitPeakGB, gb),
        usage.buildCpuMinutes == null ? null : resourceFact("Process starts (all)", usage.processStarts, formatInteger),
      ]),
      resourceCard("Machine / agent", job.agentName ? `<strong class="rcard-agent">${escapeHtml(job.agentName)}</strong><span>agent</span>` : "", [
        resourceFact("OS", usage.os),
        resourceFact("Architecture", usage.arch, () => escapeHtml(usage.processArch && usage.processArch !== usage.arch ? `${usage.arch} (${usage.processArch} process)` : usage.arch)),
        resourceFact("CPU", usage.cpuModel),
        resourceFact("Cores", cores, () => `${cores}${usage.cpuLimitCores != null ? ` (limit ${formatNumber(usage.cpuLimitCores)})` : ""}`),
        usage.container ? resourceFact("Container", "yes") : null,
        resourceFact("Filesystem", usage.filesystem),
        resourceFact("Image", usage.image),
        resourceFact("Monitor", usage.samples, () => `${formatInteger(usage.samples)} samples × ${usage.intervalSeconds ?? "?"} s${usage.peakIntervalSeconds ? ` · memory peaks every ${usage.peakIntervalSeconds} s` : ""} · ${minutesOrNA(usage.durationMinutes)}${usage.complete === false ? " · incomplete" : ""}`,
          { level: usage.complete === false ? "warn" : "" }),
      ]),
    ].filter(Boolean);
    return cardsHtml.length === 0
      ? '<span class="muted small">The resource monitor reported no measurements for this run.</span>'
      : cardsHtml.join("");
  }

  const resourceAttributionMetrics = [
    { key: "cpu", label: "CPU", axis: "CPU minutes", value: (group) => group.cpuMinutes, format: minutesOrNA },
    { key: "jobCpu", label: "Job CPU", axis: "Job CPU minutes", value: (group) => group.jobCpuMinutes, format: minutesOrNA },
    { key: "memory", label: "Peak memory", axis: "GB peak memory", value: (group) => group.peakMemoryGB, format: formatGB },
    { key: "active", label: "Active time", axis: "Active minutes", value: (group) => group.activeMinutes, format: minutesOrNA },
    { key: "starts", label: "Process starts", axis: "Process starts", value: (group) => group.processStarts, format: formatInteger },
    {
      key: "io",
      label: "Disk I/O",
      axis: "GB read (solid) + written (light)",
      value: (group) => group.readGB == null && group.writeGB == null ? null : (group.readGB ?? 0) + (group.writeGB ?? 0),
      format: formatGB,
    },
  ];
  const resourceAttributionTop = 12;
  const resourceAttribution = { groups: [], visible: [], metric: "cpu", showAll: false, wired: false };

  function resourceGroupColor(name) {
    return String(name).startsWith("_") ? resourceNeutralColor : repoColor(name);
  }

  function resourceNiceStep(scale, targetTicks = 6) {
    const raw = scale / targetTicks;
    const power = 10 ** Math.floor(Math.log10(raw));
    return [1, 2, 2.5, 5, 10].map((factor) => factor * power).find((step) => scale / step <= targetTicks) ?? power * 10;
  }

  function renderResourceAttributionChart() {
    const container = document.querySelector("#resource-attribution");
    const { groups } = resourceAttribution;
    if (groups.length === 0) {
      container.innerHTML = '<p class="muted small">No process-group attribution for the selected build.</p>';
      return;
    }
    const metrics = resourceAttributionMetrics.filter((metric) => groups.some((group) => Number.isFinite(metric.value(group) ?? NaN)));
    const metric = metrics.find((candidate) => candidate.key === resourceAttribution.metric) ?? metrics[0];
    const valueOf = (group) => metric.value(group) ?? -1;
    const sorted = [...groups].sort((left, right) => valueOf(right) - valueOf(left) || String(left.name).localeCompare(String(right.name)));
    const visible = resourceAttribution.showAll ? sorted : sorted.slice(0, resourceAttributionTop);
    resourceAttribution.visible = visible;
    const total = groups.reduce((sum, group) => sum + Math.max(0, metric.value(group) ?? 0), 0);
    const maxValue = Math.max(0, ...visible.map((group) => metric.value(group) ?? 0));
    const step = maxValue > 0 ? resourceNiceStep(maxValue) : 1;
    const scale = maxValue > 0 ? Math.ceil(maxValue / step) * step : 1;
    const pct = (value) => `${(Math.max(0, value) / scale * 100).toFixed(3)}%`;
    const ticks = [];
    for (let tick = 0; tick <= scale + step / 1000; tick += step) ticks.push(tick);
    const tickLabel = (tick) => Number.isInteger(tick) ? tick.toLocaleString() : tick.toFixed(1);
    const hasNeutral = visible.some((group) => String(group.name).startsWith("_"));
    const legend = [
      metric.key === "io" ? '<span><i class="rattr-swatch"></i>Read</span><span><i class="rattr-swatch rattr-swatch-write"></i>Written</span>' : "",
      hasNeutral ? `<span><i class="repo-dot" style="--repo-color: ${resourceNeutralColor}"></i>Non-repository group</span>` : "",
    ].join("");

    const rows = visible.map((group, index) => {
      const value = metric.value(group);
      const color = resourceGroupColor(group.name);
      const bar = value == null
        ? ""
        : metric.key === "io"
          ? `<span class="rattr-bar" style="left: 0; width: ${pct(group.readGB ?? 0)}; --bar-color: ${color}"></span><span class="rattr-bar rattr-bar-write" style="left: ${pct(group.readGB ?? 0)}; width: ${pct(group.writeGB ?? 0)}; --bar-color: ${color}"></span>`
          : `<span class="rattr-bar" style="left: 0; width: max(2px, ${pct(value)}); --bar-color: ${color}"></span>`;
      const sharePct = value != null && total > 0 && metric.key !== "memory" && metric.key !== "active" ? 100 * value / total : null;
      const share = sharePct == null ? "" : ` <span class="rattr-share">${sharePct > 0 && sharePct < 0.5 ? "&lt;1" : sharePct.toFixed(0)}%</span>`;
      return `<div class="rattr-row${String(group.name).startsWith("_") ? " neutral" : ""}" data-row="${index}">
          <span class="rattr-label" title="${escapeHtml(group.name)}"><i class="repo-dot" style="--repo-color: ${color}"></i>${escapeHtml(group.name)}</span>
          <span class="rattr-track" style="--tick: ${pct(step)}">${bar}</span>
          <span class="rattr-value">${value == null ? '<span class="muted">n/a</span>' : metric.format(value)}${share}</span>
        </div>`;
    }).join("");

    const tableOpen = container.querySelector(".rattr-table")?.open ? " open" : "";
    container.innerHTML = `<div class="jobbar-controls rattr-controls">
        <label>Metric
          <select data-rattr-metric>${metrics.map((candidate) =>
            `<option value="${candidate.key}"${candidate === metric ? " selected" : ""}>${candidate.label}</option>`).join("")}</select>
        </label>
        ${legend ? `<div class="legend rattr-legend">${legend}</div>` : ""}
        ${groups.length > resourceAttributionTop
          ? `<button type="button" class="link-button" data-rattr-toggle>${resourceAttribution.showAll ? `Show top ${resourceAttributionTop}` : `Show all ${groups.length} groups`}</button>`
          : ""}
      </div>
      <div class="rattr-chart">
        <div class="rattr-row rattr-axis"><span></span><div class="rattr-axis-track">${ticks.map((tick) =>
          `<span class="rattr-tick" style="left: ${pct(tick)}">${tickLabel(tick)}</span>`).join("")}</div><span></span></div>
        ${rows}
        <div class="rattr-row rattr-axis-label"><span></span><span>${metric.axis}${total > 0 && !["memory", "active"].includes(metric.key) ? ` · total ${metric.format(total)}` : ""}</span><span></span></div>
      </div>
      <details class="rattr-table"${tableOpen}><summary>Table</summary><div class="table-wrap">${table(
        ["Group", "CPU", "Job CPU", "Peak memory", "Active", "Starts", "Read", "Write"],
        sorted.map((group) => [
          `<strong>${escapeHtml(group.name)}</strong>`,
          minutesOrNA(group.cpuMinutes),
          minutesOrNA(group.jobCpuMinutes),
          formatGB(group.peakMemoryGB),
          minutesOrNA(group.activeMinutes),
          formatInteger(group.processStarts),
          formatGB(group.readGB),
          formatGB(group.writeGB),
        ]),
      )}</div></details>
      <div class="chart-tooltip rattr-tooltip" hidden></div>`;

    if (!resourceAttribution.wired) {
      resourceAttribution.wired = true;
      container.addEventListener("change", (event) => {
        if (!event.target.matches("[data-rattr-metric]")) return;
        resourceAttribution.metric = event.target.value;
        renderResourceAttributionChart();
      });
      container.addEventListener("click", (event) => {
        if (!event.target.closest("[data-rattr-toggle]")) return;
        resourceAttribution.showAll = !resourceAttribution.showAll;
        renderResourceAttributionChart();
      });
      container.addEventListener("pointermove", (event) => {
        const tooltip = container.querySelector(".rattr-tooltip");
        const rowElement = event.target.closest(".rattr-row[data-row]");
        container.querySelectorAll(".rattr-row.active").forEach((element) => {
          if (element !== rowElement) element.classList.remove("active");
        });
        if (!tooltip) return;
        if (!rowElement) {
          tooltip.hidden = true;
          return;
        }
        rowElement.classList.add("active");
        tooltip.innerHTML = resourceAttributionTooltip(resourceAttribution.visible[Number(rowElement.dataset.row)]);
        tooltip.hidden = false;
        placeTooltip(tooltip, event, 0);
      });
      container.addEventListener("pointerleave", () => {
        container.querySelector(".rattr-tooltip")?.setAttribute("hidden", "");
        container.querySelectorAll(".rattr-row.active").forEach((element) => element.classList.remove("active"));
      });
    }
  }

  function resourceAttributionTooltip(group) {
    if (!group) return "";
    const current = resourceAttribution.metric;
    const line = (key, label, text) => `<div class="rattr-tip-line${key === current ? " current" : ""}"><span>${label}</span><b>${text}</b></div>`;
    const shareOf = (metricKey) => {
      const metric = resourceAttributionMetrics.find((candidate) => candidate.key === metricKey);
      const value = metric.value(group);
      const total = resourceAttribution.groups.reduce((sum, candidate) => sum + Math.max(0, metric.value(candidate) ?? 0), 0);
      return value == null || total <= 0 ? "" : ` (${(100 * value / total).toFixed(0)}%)`;
    };
    return [
      `<strong><i class="repo-dot" style="--repo-color: ${resourceGroupColor(group.name)}"></i>${escapeHtml(group.name)}</strong>`,
      resourceGroupInfo[group.name] ? `<span>${resourceGroupInfo[group.name]}</span>` : "",
      line("cpu", "CPU", `${minutesOrNA(group.cpuMinutes)}${shareOf("cpu")}`),
      group.jobCpuMinutes == null ? "" : line("jobCpu", "Job CPU", `${minutesOrNA(group.jobCpuMinutes)}${shareOf("jobCpu")}`),
      line("memory", "Peak memory", formatGB(group.peakMemoryGB)),
      group.loweredPriorityPct == null ? "" : line("priority", "Lowered priority", formatPercent(group.loweredPriorityPct)),
      line("active", "Active", minutesOrNA(group.activeMinutes)),
      line("starts", "Process starts", `${formatInteger(group.processStarts)}${shareOf("starts")}`),
      line("io", "Read / written", `${formatGB(group.readGB)} / ${formatGB(group.writeGB)}`),
    ].join("");
  }

  function resourceExternalBars(external) {
    if (external.length === 0) return "";
    const maxCpu = Math.max(0.0001, ...external.map((process) => process.cpuMinutes ?? 0));
    return `<div class="rext">
        <h4>Top external processes</h4>
        ${external.slice(0, 10).map((process) => `<div class="rext-row" title="${escapeHtml(process.name)}">
            <span class="rext-name">${escapeHtml(process.name)}</span>
            <span class="rext-track"><i style="width: ${process.cpuMinutes == null ? 0 : Math.max(1, 100 * process.cpuMinutes / maxCpu).toFixed(1)}%"></i></span>
            <span class="rext-value">${process.cpuMinutes == null ? "n/a" : `${process.cpuMinutes.toFixed(2)} min`}${process.peakCores == null ? "" : `<span class="muted"> · peak ${process.peakCores.toFixed(2)} cores</span>`}</span>
          </div>`).join("")}
      </div>`;
  }

  const resourceHistoryMaxRuns = 60;
  const resourceHistoryMetrics = [
    { key: "busy", label: "CPU busy (avg)", value: (usage) => usage.cpuBusyAvgPct, warning: 50, hot: 75 },
    { key: "saturated", label: "CPU saturated", value: (usage) => usage.cpuSaturatedPct, warning: 50, hot: 75 },
    { key: "oversubscribed", label: "Oversubscribed", value: (usage) => usage.cpuOversubscribedPct, warning: 50, hot: 75 },
    {
      key: "memory",
      label: "Memory (peak)",
      value: (usage) => memoryUtilization(usage),
      warning: 75,
      hot: 90,
      detail: (usage) => formatGB(usage.memUsedPeakGB),
    },
    { key: "swap", label: "Swap (peak)", value: (usage) => usage.swapUsedPeakGB, warning: 0.05, hot: 0.4, unit: "GB" },
    { key: "ioPsi", label: "I/O PSI full (peak)", value: (usage) => usage.psiIoFullPeakPct, warning: 10, hot: 30 },
    { key: "iowait", label: "I/O wait (avg)", value: (usage) => usage.cpuIowaitAvgPct, warning: 5, hot: 15 },
    { key: "disk", label: "Disk busy (peak)", value: (usage) => usage.diskBusyPeakPct, warning: 50, hot: 80 },
  ];
  const resourceHistory = { runs: [], metrics: [], wired: false };

  function resourceHistoryFormat(metric, value) {
    return metric.unit === "GB" ? formatGB(value) : formatPercent(value);
  }

  function resourceHistoryChart(metric, runs, selectedIndex) {
    const values = runs.map(({ job: runJob }) => {
      const value = metric.value(runJob.resourceUsage);
      return value == null || !Number.isFinite(value) ? null : value;
    });
    const available = values.filter((value) => value != null);
    const top = metric.unit === "GB"
      ? Math.max(metric.hot, ...available) * 1.1
      : 100;
    const count = runs.length;
    const x = (index) => count === 1 ? 50 : 3 + 94 * index / (count - 1);
    const y = (value) => 100 - Math.max(0, Math.min(100, value / top * 100));
    const segments = [];
    let current = [];
    values.forEach((value, index) => {
      if (value == null) {
        if (current.length) segments.push(current);
        current = [];
      } else {
        current.push(`${x(index).toFixed(2)},${y(value).toFixed(2)}`);
      }
    });
    if (current.length) segments.push(current);
    const lines = segments.map((points) => `<polyline points="${points.join(" ")}"></polyline>`).join("");
    const areas = segments.filter((points) => points.length > 1).map((points) =>
      `<polygon points="${points[0].split(",")[0]},100 ${points.join(" ")} ${points.at(-1).split(",")[0]},100"></polygon>`).join("");
    const shownIndex = selectedIndex >= 0 ? selectedIndex : count - 1;
    const shownValue = values[shownIndex];
    const typical = medianOrNull(available);
    const level = resourceLevel(shownValue, metric.warning, metric.hot);
    const threshold = metric.warning < top ? `<span class="rhist-threshold" style="top: ${y(metric.warning).toFixed(2)}%"></span>` : "";
    const detail = metric.detail && shownValue != null ? ` <span class="muted">${metric.detail(runs[shownIndex].job.resourceUsage)}</span>` : "";
    return `<div class="rhist-card" data-metric="${metric.key}">
        <div class="rhist-head">
          <span class="rhist-title">${metric.label}${helpIcon(metric.label)}</span>
          <span class="rhist-current ${level}" title="${selectedIndex >= 0 ? "Selected build" : "Latest run"}">${resourceHistoryFormat(metric, shownValue)}${detail}</span>
        </div>
        <div class="rhist-plot" data-count="${count}">
          <span class="rhist-gridline" style="top: 50%"></span>
          ${threshold}
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><g class="rhist-area">${areas}</g><g class="rhist-line">${lines}</g></svg>
          ${selectedIndex >= 0 ? `<span class="rhist-selected" style="left: ${x(selectedIndex).toFixed(2)}%"></span>` : ""}
          <span class="rhist-cursor" style="left: 0" hidden></span>
          ${values.map((value, index) => value == null ? "" : `<span class="rhist-dot ${resourceLevel(value, metric.warning, metric.hot)}${index === selectedIndex ? " selected" : ""}" data-i="${index}" style="left: ${x(index).toFixed(2)}%; top: ${y(value).toFixed(2)}%"></span>`).join("")}
          <span class="rhist-scale">${metric.unit === "GB" ? formatGB(top) : "100%"}</span>
        </div>
        <div class="rhist-foot"><span>${formatDate(runs[0].build.finishTime)}</span><span>median ${resourceHistoryFormat(metric, typical)}</span><span>${formatDate(runs.at(-1).build.finishTime)}</span></div>
      </div>`;
  }

  function resourceHistoryIndex(plot, event) {
    const rect = plot.getBoundingClientRect();
    const count = resourceHistory.runs.length;
    if (count <= 1) return 0;
    const fraction = ((event.clientX - rect.left) / rect.width * 100 - 3) / 94;
    return Math.max(0, Math.min(count - 1, Math.round(fraction * (count - 1))));
  }

  function resourceHistoryTooltip(index) {
    const { build: runBuild, job: runJob } = resourceHistory.runs[index];
    const usage = runJob.resourceUsage;
    const selected = String(runBuild.buildId) === resourceBuildSelect.value;
    return [
      `<strong>${escapeHtml(formatFullDate(runBuild.finishTime))}</strong>`,
      `<span>Build ${escapeHtml(runBuild.buildNumber ?? "")} · ${runBuild.buildId}${runJob.agentName ? ` · ${escapeHtml(runJob.agentName)}` : ""}</span>`,
      ...resourceHistory.metrics.map((metric) => {
        const value = metric.value(usage);
        const level = resourceLevel(value, metric.warning, metric.hot);
        return `<div class="rattr-tip-line ${level}"><span>${metric.label}</span><b>${resourceHistoryFormat(metric, value)}${metric.detail && value != null ? ` · ${metric.detail(usage)}` : ""}</b></div>`;
      }),
      `<span>${selected ? "Selected build" : "Click to inspect this build"}</span>`,
    ].join("");
  }

  function wireResourceHistory(container) {
    if (resourceHistory.wired) return;
    resourceHistory.wired = true;
    const clear = () => {
      container.querySelector(".rhist-tooltip")?.setAttribute("hidden", "");
      container.querySelectorAll(".rhist-cursor").forEach((cursor) => cursor.setAttribute("hidden", ""));
      container.querySelectorAll(".rhist-dot.hover").forEach((dot) => dot.classList.remove("hover"));
    };
    container.addEventListener("pointermove", (event) => {
      const plot = event.target.closest(".rhist-plot");
      const tooltip = container.querySelector(".rhist-tooltip");
      if (!plot || !tooltip || resourceHistory.runs.length === 0) {
        clear();
        return;
      }
      const index = resourceHistoryIndex(plot, event);
      const count = resourceHistory.runs.length;
      const left = `${(count === 1 ? 50 : 3 + 94 * index / (count - 1)).toFixed(2)}%`;
      container.querySelectorAll(".rhist-cursor").forEach((cursor) => {
        cursor.style.left = left;
        cursor.hidden = false;
      });
      container.querySelectorAll(".rhist-dot").forEach((dot) => dot.classList.toggle("hover", Number(dot.dataset.i) === index));
      tooltip.innerHTML = resourceHistoryTooltip(index);
      tooltip.hidden = false;
      placeTooltip(tooltip, event, 0);
    });
    container.addEventListener("pointerleave", clear);
    container.addEventListener("click", (event) => {
      const plot = event.target.closest(".rhist-plot");
      if (!plot || resourceHistory.runs.length === 0) return;
      const buildId = String(resourceHistory.runs[resourceHistoryIndex(plot, event)].build.buildId);
      if (buildId === resourceBuildSelect.value) return;
      resourceBuildSelect.value = buildId;
      if (resourceBuildSelect.value !== buildId) return;
      resourceBuildSelect.dispatchEvent(new Event("change"));
    });
  }

  const resourceFamilies = [
    { key: "windows", label: "Windows", color: "#67b7ff" },
    { key: "linux", label: "Linux", color: "#5dd39e" },
    { key: "macos", label: "macOS", color: "#c792ea" },
    { key: "source-build", label: "Source-build", color: "#ff9e64" },
    { key: "shortstack", label: "Shortstack", color: "#e6c384" },
  ];

  function resourceFamily(jobName) {
    if (/^SB_/i.test(jobName)) return resourceFamilies[3];
    if (/shortstack/i.test(jobName)) return resourceFamilies[4];
    if (/^windows/i.test(jobName)) return resourceFamilies[0];
    if (/^(osx|macos)/i.test(jobName)) return resourceFamilies[2];
    return resourceFamilies[1];
  }

  const resourceMetrics = [
    { key: "score", label: "Pressure index", short: "Score", unit: "", warn: 50, hot: 75, max: 150, value: (usage) => resourcePressureScore(usage) },
    { key: "cpuBusy", label: "CPU busy (average)", short: "CPU busy", unit: "%", warn: 75, hot: 90, value: (usage) => usage.cpuBusyAvgPct },
    { key: "cpuSat", label: "CPU saturated (90%+ busy)", short: "CPU sat", unit: "%", warn: 25, hot: 50, value: (usage) => usage.cpuSaturatedPct },
    { key: "cpuOver", label: "CPU oversubscribed", short: "Oversub", unit: "%", warn: 25, hot: 50, value: (usage) => usage.cpuOversubscribedPct },
    { key: "mem", label: "Memory peak", short: "Memory", unit: "%", warn: 75, hot: 85, value: (usage) => memoryUtilization(usage),
      detail: (usage) => `${formatGB(usage.memUsedPeakGB)} / ${formatGB(usage.memTotalGB)}` },
    { key: "commit", label: "Commit peak", short: "Commit", unit: "%", warn: 75, hot: 90, value: (usage) => commitUtilization(usage),
      detail: (usage) => `${formatGB(usage.commitPeakGB)} / ${formatGB(usage.commitLimitGB)}` },
    { key: "swap", label: "Swap peak", short: "Swap", unit: "GB", warn: 0.05, hot: 1, max: 4, value: (usage) => usage.swapUsedPeakGB },
    { key: "disk", label: "Disk busy peak", short: "Disk", unit: "%", warn: 50, hot: 80, value: (usage) => usage.diskBusyPeakPct },
    { key: "psiIo", label: "I/O stall peak (PSI full)", short: "I/O stall", unit: "%", warn: 5, hot: 10, max: 50, value: (usage) => usage.psiIoFullPeakPct },
    { key: "throttle", label: "CPU throttled peak (cgroup)", short: "Throttled", unit: "%", warn: 1, hot: 5, max: 25, value: (usage) => usage.cgroupCpuThrottledPeakPct },
    { key: "duration", label: "Monitored duration", short: "Duration", unit: "min", neutral: true, value: (usage) => usage.durationMinutes },
  ];
  const resourceAxisKeys = ["cpuSat", "cpuBusy", "cpuOver", "mem", "commit", "disk", "psiIo", "score"];
  const resourceSizeKeys = ["duration", "disk", "swap", "psiIo", "none"];
  const resourceKpis = [
    { metric: "cpuSat", label: "CPU saturated", kind: "hot", rule: "90%+ busy for 50%+ of the time", caption: "time at 90%+ busy",
      match: (usage) => (usage.cpuSaturatedPct ?? 0) >= 50 },
    { metric: "mem", label: "Memory pressure", kind: "hot", rule: "peak memory at 85%+", caption: "peak memory used",
      match: (usage) => (memoryUtilization(usage) ?? 0) >= 85 },
    { metric: "swap", label: "Swap active", kind: "warn", rule: "swap used during the job", caption: "peak swap",
      edges: [0, 0.05, 0.5, 1, 2, 4, Infinity], match: (usage) => (usage.swapUsedPeakGB ?? 0) > 0.05 },
    { metric: "disk", label: "I/O pressure", kind: "warn", rule: "disk busy 80%+ or I/O stall 10%+", caption: "disk busy peak",
      match: (usage) => (usage.psiIoFullPeakPct ?? 0) >= 10 || (usage.diskBusyPeakPct ?? 0) >= 80 },
  ];
  const resourceMapTop = 20;
  const resourceViz = {
    runs: [], filtered: [], ordered: [], families: new Set(), sort: "score", sortDir: -1, showAll: false, group: false,
    x: "cpuSat", y: "mem", size: "duration", kpiBins: [], width: 0, wired: false, kpiWired: false,
  };

  function resourceMetricByKey(key) {
    return resourceMetrics.find((metric) => metric.key === key) ?? resourceMetrics[0];
  }

  function resourceMetricValue(metric, usage) {
    const value = usage ? metric.value(usage) : null;
    return value == null || !Number.isFinite(value) ? null : value;
  }

  function resourceSeverity(metric, value) {
    if (value == null) return "na";
    if (metric.neutral) return "neutral";
    return value >= metric.hot ? "hot" : value >= metric.warn ? "warn" : "ok";
  }

  function resourceHeatColor(metric, value, neutralMax = 1) {
    if (value == null) return "transparent";
    if (metric.neutral) {
      return `rgba(152, 166, 186, ${(0.05 + 0.3 * Math.min(1, value / Math.max(1e-6, neutralMax))).toFixed(3)})`;
    }
    const top = metric.max ?? (metric.unit === "%" ? 100 : metric.hot * 3);
    if (value >= metric.hot) {
      return `rgba(255, 107, 120, ${(0.4 + 0.38 * Math.min(1, (value - metric.hot) / Math.max(1e-6, top - metric.hot))).toFixed(3)})`;
    }
    if (value >= metric.warn) {
      return `rgba(243, 201, 105, ${(0.2 + 0.22 * (value - metric.warn) / (metric.hot - metric.warn)).toFixed(3)})`;
    }
    return `rgba(103, 183, 255, ${(0.04 + 0.2 * Math.max(0, value) / metric.warn).toFixed(3)})`;
  }

  function resourceCompact(metric, value) {
    if (value == null) return "·";
    if (metric.unit === "GB") return value < 0.05 ? "0" : value.toFixed(value < 10 ? 1 : 0);
    if (metric.unit === "min" || metric.unit === "") return value.toFixed(0);
    return value > 0 && value < 10 ? value.toFixed(1) : value.toFixed(0);
  }

  function resourceFull(metric, value) {
    if (value == null) return "n/a";
    if (metric.unit === "GB") return formatGB(value);
    if (metric.unit === "min") return minutes(value);
    if (metric.unit === "") return value.toFixed(0);
    return formatPercent(value);
  }

  function resourceUnit(metric) {
    return metric.unit === "%" || metric.unit === "" ? metric.unit : ` ${metric.unit}`;
  }

  function resourceRunTooltip(run, metricKey) {
    const { usage, job, build, family } = run;
    const lines = resourceMetrics.map((metric) => {
      const value = resourceMetricValue(metric, usage);
      if (value == null) return "";
      const text = `${metric.label}: ${resourceFull(metric, value)}${metric.detail ? ` (${metric.detail(usage)})` : ""}`;
      return `<div class="rp-tip-line rp-${resourceSeverity(metric, value)}">${metric.key === metricKey ? `<b>${text}</b>` : text}</div>`;
    }).join("");
    return [
      `<strong>${escapeHtml(job.jobName)}</strong>`,
      `<span><i class="repo-dot" style="--repo-color: ${family.color}"></i>${family.label} · ${escapeHtml(usage.os ?? "n/a")}${usage.arch ? ` / ${escapeHtml(usage.arch)}` : ""}${usage.cpuCount ? ` · ${usage.cpuCount} cores` : ""}</span>`,
      `<span>Build ${escapeHtml(build.buildNumber)} (${build.buildId}) · ${formatDate(build.finishTime)} · ${escapeHtml(job.agentName ?? "n/a")}</span>`,
      `<div class="rp-tip-badges">${resourcePressureBadges(usage)}</div>`,
      lines,
      "<span>Click to open in Job insights</span>",
    ].join("");
  }

  function resourceBinLabel(metric, edges, index) {
    const low = edges[index];
    const high = edges[index + 1];
    const unit = resourceUnit(metric);
    if (high === Infinity) return `${low}${unit}+`;
    if (metric.unit === "GB" && low === 0) return `none (< ${high} GB)`;
    return `${low}-${high}${unit}`;
  }

  function renderResourceKpis(runs, counts) {
    const container = document.querySelector("#resource-summary");
    resourceViz.kpiBins = [];
    if (counts.passingRuns === 0) {
      container.innerHTML = '<p class="muted small">No passing jobs in this window yet.</p>';
      return;
    }
    const entries = runs.map(({ build, job }) => ({ build, job, usage: job.resourceUsage, family: resourceFamily(job.jobName) }));
    const familyGroups = resourceFamilies
      .map((family) => ({ family, entries: entries.filter((entry) => entry.family === family) }))
      .filter((group) => group.entries.length > 0);
    resourceViz.kpiBins.push(familyGroups.map((group) => ({
      title: `${group.family.label}: ${group.entries.length} ${group.entries.length === 1 ? "job" : "jobs"}`,
      items: group.entries.map((entry) => ({ entry, text: "" })),
    })));
    const coverage = `<div class="rk-card rk-coverage">
        <span class="rk-label">Monitored runs</span>
        <span class="rk-value"><strong>${counts.monitoredRuns}</strong><small>/ ${counts.passingRuns} passing ${counts.passingRuns === 1 ? "run" : "runs"}</small></span>
        <span class="rk-sub">${runs.length}/${counts.jobs} jobs with resource data</span>
        <div class="rk-families">${familyGroups.map((group, index) =>
          `<span class="rk-family" data-rk-card="0" data-rk-bin="${index}" style="flex: ${group.entries.length}; --repo-color: ${group.family.color}"></span>`).join("")
          || '<span class="rk-family rk-empty"></span>'}</div>
        <div class="rk-family-legend">${familyGroups.map((group) =>
          `<span><i class="repo-dot" style="--repo-color: ${group.family.color}"></i>${group.family.label} ${group.entries.length}</span>`).join("")}</div>
      </div>`;

    const cards = resourceKpis.map((kpi, kpiIndex) => {
      const metric = resourceMetricByKey(kpi.metric);
      const edges = kpi.edges ?? [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
      const valued = entries
        .map((entry) => ({ entry, value: resourceMetricValue(metric, entry.usage) }))
        .filter((item) => item.value != null);
      const bins = edges.slice(0, -1).map((_, index) => ({ title: resourceBinLabel(metric, edges, index), items: [] }));
      for (const item of valued) {
        let index = edges.findIndex((edge, edgeIndex) => edgeIndex > 0 && item.value < edge) - 1;
        if (index < 0) index = item.value < 0 ? 0 : bins.length - 1;
        bins[index].items.push({ entry: item.entry, value: item.value, text: resourceFull(metric, item.value) });
      }
      bins.forEach((bin) => bin.items.sort((left, right) => right.value - left.value));
      resourceViz.kpiBins.push(bins);
      const matched = entries.filter((entry) => kpi.match(entry.usage)).length;
      const peak = valued.sort((left, right) => right.value - left.value)[0];
      const maxCount = Math.max(1, ...bins.map((bin) => bin.items.length));
      const threshold = kpi.metric === "disk" ? 80 : kpi.metric === "swap" ? 0.05 : metric.hot;
      const thresholdEdge = edges.findIndex((edge, edgeIndex) => edgeIndex > 0 && threshold < edge) - 1;
      const thresholdPos = thresholdEdge < 0 ? null
        : 100 * (thresholdEdge + (threshold - edges[thresholdEdge]) / (edges[thresholdEdge + 1] - edges[thresholdEdge])) / bins.length;
      const binHtml = bins.map((bin, index) => {
        const middle = edges[index + 1] === Infinity ? edges[index] : (edges[index] + edges[index + 1]) / 2;
        const color = { hot: "var(--signal)", warn: "var(--warning)" }[resourceSeverity(metric, middle)] ?? "var(--accent-strong)";
        const height = bin.items.length === 0 ? 0 : Math.max(8, 100 * bin.items.length / maxCount);
        return `<span class="rk-bin" data-rk-card="${kpiIndex + 1}" data-rk-bin="${index}"><i style="height: ${height.toFixed(1)}%; --bin-color: ${color}"></i></span>`;
      }).join("");
      const last = edges.at(-2);
      const level = matched === 0 ? "ok" : kpi.kind;
      return `<div class="rk-card rk-${level}" role="button" tabindex="0" data-rk-sort="${kpi.metric}"
          aria-label="${kpi.label}: ${matched} of ${runs.length} runs; sort the job heatmap by ${escapeHtml(metric.label)}">
        <span class="rk-label">${kpi.label}</span>
        <span class="rk-value"><strong>${matched}</strong><small>/ ${runs.length} ${counts.runsLabel}</small></span>
        <span class="rk-sub" title="${escapeHtml(kpi.rule)}">${kpi.rule}</span>
        <span class="rk-peak">${peak ? `max ${resourceFull(metric, peak.value)} · ${escapeHtml(peak.entry.job.jobName)}` : "no data"}</span>
        <div class="rk-hist">${binHtml}${thresholdPos == null ? "" : `<span class="rk-threshold" style="left: ${thresholdPos.toFixed(2)}%"></span>`}</div>
        <div class="rk-axis"><span>0</span><span>${kpi.caption}</span><span>${metric.unit === "%" ? `${last}%+` : `${last} ${metric.unit}+`}</span></div>
      </div>`;
    });

    container.innerHTML = coverage + cards.join("") + '<div class="chart-tooltip rk-tooltip" hidden></div>';
    if (resourceViz.kpiWired) return;
    resourceViz.kpiWired = true;
    const sortFromCard = (card) => {
      resourceViz.sort = card.dataset.rkSort;
      resourceViz.sortDir = -1;
      renderResourceMap();
      const heatmap = document.querySelector("#resource-jobs .rp-heatmap-block");
      if (heatmap) {
        globalThis.scrollTo({ top: heatmap.getBoundingClientRect().top + globalThis.scrollY - 100, behavior: "smooth" });
      }
    };
    container.addEventListener("click", (event) => {
      const card = event.target.closest("[data-rk-sort]");
      if (card) sortFromCard(card);
    });
    container.addEventListener("keydown", (event) => {
      const card = event.target.closest("[data-rk-sort]");
      if (!card || !["Enter", " "].includes(event.key)) return;
      event.preventDefault();
      sortFromCard(card);
    });
    container.addEventListener("pointermove", (event) => {
      const tooltip = container.querySelector(".rk-tooltip");
      const target = event.target.closest("[data-rk-bin]");
      if (!tooltip) return;
      if (!target) {
        tooltip.hidden = true;
        return;
      }
      const bin = resourceViz.kpiBins[Number(target.dataset.rkCard)]?.[Number(target.dataset.rkBin)];
      if (!bin) return;
      const shown = bin.items.slice(0, 10);
      tooltip.innerHTML = [
        `<strong>${escapeHtml(bin.title)}${target.dataset.rkCard === "0" ? "" : ` · ${bin.items.length} ${bin.items.length === 1 ? "run" : "runs"}`}</strong>`,
        ...shown.map((item) =>
          `<div><i class="repo-dot" style="--repo-color: ${item.entry.family.color}"></i>${escapeHtml(item.entry.job.jobName)}${item.text ? ` <span class="rk-tip-value">${item.text}</span>` : ""}</div>`),
        bin.items.length > shown.length ? `<span>+${bin.items.length - shown.length} more</span>` : "",
        target.dataset.rkCard === "0" ? "" : "<span>Click the card to sort the job heatmap by this metric</span>",
      ].join("");
      tooltip.hidden = false;
      placeTooltip(tooltip, event, 0);
    });
    container.addEventListener("pointerleave", () => {
      container.querySelector(".rk-tooltip")?.setAttribute("hidden", "");
    });
  }

  function resourceAxisMax(metric, values) {
    const peak = Math.max(metric.neutral ? 1 : metric.hot * 1.15, ...values);
    const step = peak <= 20 ? 5 : peak <= 60 ? 10 : 20;
    return Math.ceil(peak / step) * step;
  }

  function resourceTicks(max) {
    const step = [1, 2, 5, 10, 20, 25, 50, 100, 200].find((candidate) => max / candidate <= 6) ?? max;
    const ticks = [];
    for (let value = 0; value <= max + 1e-9; value += step) ticks.push(value);
    return ticks;
  }

  function resourceScatter(runs, width) {
    const xMetric = resourceMetricByKey(resourceViz.x);
    const yMetric = resourceMetricByKey(resourceViz.y);
    const sizeMetric = resourceViz.size === "none" ? null : resourceMetricByKey(resourceViz.size);
    const points = runs
      .map((run, index) => ({
        run,
        index,
        x: resourceMetricValue(xMetric, run.usage),
        y: resourceMetricValue(yMetric, run.usage),
        s: sizeMetric ? resourceMetricValue(sizeMetric, run.usage) : null,
      }))
      .filter((point) => point.x != null && point.y != null);
    if (points.length === 0) {
      return `<p class="muted small rp-empty">No shown job reports both ${escapeHtml(xMetric.label)} and ${escapeHtml(yMetric.label)}.</p>`;
    }
    const W = Math.max(320, width);
    const H = Math.round(Math.min(420, Math.max(280, W * 0.3)));
    const margin = { left: 54, right: 20, top: 14, bottom: 46 };
    const plotW = W - margin.left - margin.right;
    const plotH = H - margin.top - margin.bottom;
    const xMax = resourceAxisMax(xMetric, points.map((point) => point.x));
    const yMax = resourceAxisMax(yMetric, points.map((point) => point.y));
    const sx = (value) => margin.left + Math.min(value, xMax) / xMax * plotW;
    const sy = (value) => margin.top + plotH - Math.min(value, yMax) / yMax * plotH;
    const sizeMax = Math.max(1e-6, ...points.map((point) => point.s ?? 0));
    const maxRadius = Math.max(10, Math.min(20, W / 60));
    const radius = (point) => sizeMetric == null ? 7 : point.s == null ? 4 : 4 + (maxRadius - 4) * Math.sqrt(Math.max(0, point.s) / sizeMax);
    const unit = resourceUnit;

    const zones = [];
    if (!xMetric.neutral) {
      zones.push(`<rect class="rp-zone warn" x="${sx(xMetric.warn)}" y="${margin.top}" width="${Math.max(0, sx(xMetric.hot) - sx(xMetric.warn))}" height="${plotH}"></rect>`);
      zones.push(`<rect class="rp-zone hot" x="${sx(xMetric.hot)}" y="${margin.top}" width="${Math.max(0, margin.left + plotW - sx(xMetric.hot))}" height="${plotH}"></rect>`);
      zones.push(`<line class="rp-threshold" x1="${sx(xMetric.hot)}" x2="${sx(xMetric.hot)}" y1="${margin.top}" y2="${margin.top + plotH}"></line>`);
      zones.push(`<text class="rp-threshold-label" x="${sx(xMetric.hot) + 4}" y="${margin.top + 12}">${xMetric.short} ${xMetric.hot}${unit(xMetric)}</text>`);
    }
    if (!yMetric.neutral) {
      zones.push(`<rect class="rp-zone warn" x="${margin.left}" y="${sy(yMetric.hot)}" width="${plotW}" height="${Math.max(0, sy(yMetric.warn) - sy(yMetric.hot))}"></rect>`);
      zones.push(`<rect class="rp-zone hot" x="${margin.left}" y="${margin.top}" width="${plotW}" height="${Math.max(0, sy(yMetric.hot) - margin.top)}"></rect>`);
      zones.push(`<line class="rp-threshold" x1="${margin.left}" x2="${margin.left + plotW}" y1="${sy(yMetric.hot)}" y2="${sy(yMetric.hot)}"></line>`);
      zones.push(`<text class="rp-threshold-label" x="${margin.left + 6}" y="${sy(yMetric.hot) - 5}">${yMetric.short} ${yMetric.hot}${unit(yMetric)}</text>`);
    }
    const xTicks = resourceTicks(xMax).map((value) =>
      `<line class="grid-line" x1="${sx(value)}" x2="${sx(value)}" y1="${margin.top}" y2="${margin.top + plotH}"></line>
       <text class="tick-label" x="${sx(value)}" y="${margin.top + plotH + 17}" text-anchor="middle">${value}</text>`).join("");
    const yTicks = resourceTicks(yMax).map((value) =>
      `<line class="grid-line" x1="${margin.left}" x2="${margin.left + plotW}" y1="${sy(value)}" y2="${sy(value)}"></line>
       <text class="tick-label" x="${margin.left - 8}" y="${sy(value) + 4}" text-anchor="end">${value}</text>`).join("");

    const ranked = points
      .map((point) => ({ point, rank: point.x / (xMetric.hot || 1) + point.y / (yMetric.hot || 1) }))
      .filter(({ point }) => resourceSeverity(xMetric, point.x) !== "ok" || resourceSeverity(yMetric, point.y) !== "ok")
      .sort((left, right) => right.rank - left.rank)
      .map(({ point }) => point);
    const bubbles = [...points].sort((left, right) => radius(right) - radius(left)).map((point) => {
      const { run } = point;
      return `<circle class="rp-bubble" data-run="${point.index}" data-job="${escapeHtml(run.job.jobName)}" data-build="${run.build.buildId}"
        cx="${sx(point.x).toFixed(1)}" cy="${sy(point.y).toFixed(1)}" r="${radius(point).toFixed(1)}" style="--family-color: ${run.family.color}"></circle>`;
    }).join("");
    // Label the most pressured bubbles, skipping any label that would overlap one already placed.
    const placed = [];
    const labels = [];
    for (const point of ranked) {
      if (placed.length >= 5) break;
      const name = point.run.job.jobName.length > 30 ? `${point.run.job.jobName.slice(0, 29)}…` : point.run.job.jobName;
      const x = sx(point.x);
      const y = sy(point.y) + 4;
      const r = radius(point);
      const textWidth = name.length * 6.1;
      const sides = x + r + 4 + textWidth > margin.left + plotW ? ["left"] : ["right", "left"];
      for (const side of sides) {
        const x1 = side === "right" ? x + r + 4 : x - r - 4 - textWidth;
        const box = { x1, x2: x1 + textWidth, y1: y - 11, y2: y + 3 };
        if (box.x1 < margin.left || placed.some((other) => box.x1 < other.x2 && other.x1 < box.x2 && box.y1 < other.y2 && other.y1 < box.y2)) continue;
        placed.push(box);
        labels.push(`<text class="rp-bubble-label" x="${(side === "right" ? box.x1 : box.x2).toFixed(1)}" y="${y.toFixed(1)}"
          text-anchor="${side === "right" ? "start" : "end"}">${escapeHtml(name)}</text>`);
        break;
      }
    }
    const missing = runs.length - points.length;
    const sizeNote = sizeMetric
      ? `Bubble area: ${escapeHtml(sizeMetric.label.toLowerCase())} (largest ${resourceFull(sizeMetric, sizeMax)})`
      : "Equal bubble size";
    return `<svg class="rp-scatter" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(xMetric.label)} versus ${escapeHtml(yMetric.label)} per job">
        ${zones.join("")}${xTicks}${yTicks}
        <line class="rp-axis-line" x1="${margin.left}" x2="${margin.left + plotW}" y1="${margin.top + plotH}" y2="${margin.top + plotH}"></line>
        <line class="rp-axis-line" x1="${margin.left}" x2="${margin.left}" y1="${margin.top}" y2="${margin.top + plotH}"></line>
        <text class="axis-label" x="${margin.left + plotW / 2}" y="${H - 6}" text-anchor="middle">${escapeHtml(xMetric.label)}${xMetric.unit ? ` (${xMetric.unit})` : ""}</text>
        <text class="axis-label" transform="translate(14 ${margin.top + plotH / 2}) rotate(-90)" text-anchor="middle">${escapeHtml(yMetric.label)}${yMetric.unit ? ` (${yMetric.unit})` : ""}</text>
        ${bubbles}${labels.join("")}
      </svg>
      <div class="legend rp-scatter-legend">
        <span><i class="rp-legend-zone warn"></i>Warning zone</span>
        <span><i class="rp-legend-zone hot"></i>Hot zone</span>
        <span>${sizeNote}</span>
        ${missing > 0 ? `<span>${missing} ${missing === 1 ? "job lacks" : "jobs lack"} data for these axes</span>` : ""}
      </div>`;
  }

  function resourceHeatmap(runs) {
    const columns = resourceMetrics.filter((metric) => runs.some((run) => resourceMetricValue(metric, run.usage) != null));
    if (runs.length === 0 || columns.length === 0) {
      return '<p class="muted small rp-empty">No monitored jobs match the platform filter.</p>';
    }
    if (resourceViz.sort !== "job" && !columns.some((metric) => metric.key === resourceViz.sort)) {
      resourceViz.sort = "score";
      resourceViz.sortDir = -1;
    }
    const direction = resourceViz.sortDir;
    const sortMetric = resourceViz.sort === "job" ? null : resourceMetricByKey(resourceViz.sort);
    const indexed = runs.map((run, index) => ({ run, index, value: sortMetric ? resourceMetricValue(sortMetric, run.usage) : null }));
    indexed.sort((left, right) => {
      if (!sortMetric) return direction * right.run.job.jobName.localeCompare(left.run.job.jobName);
      if (left.value == null || right.value == null) return (left.value == null) - (right.value == null);
      return direction * (left.value - right.value) || left.run.job.jobName.localeCompare(right.run.job.jobName);
    });
    const ordered = resourceViz.group
      ? resourceFamilies.flatMap((family) => indexed.filter((entry) => entry.run.family === family))
      : indexed;
    resourceViz.ordered = ordered.map((entry) => entry.run);
    const truncate = !resourceViz.group && !resourceViz.showAll && ordered.length > resourceMapTop;
    const visible = truncate ? ordered.slice(0, resourceMapTop) : ordered;
    const neutralMax = Object.fromEntries(columns.filter((metric) => metric.neutral).map((metric) =>
      [metric.key, Math.max(1e-6, ...runs.map((run) => resourceMetricValue(metric, run.usage) ?? 0))]));
    const arrow = (key) => resourceViz.sort === key ? (direction < 0 ? " ▼" : " ▲") : "";
    const header = `<div class="rp-row rp-header">
        <button type="button" class="rp-head rp-head-job${resourceViz.sort === "job" ? " active" : ""}" data-rp-sort="job">Job${arrow("job")}</button>
        ${columns.map((metric) => `<div class="rp-head-cell"><button type="button" class="rp-head${resourceViz.sort === metric.key ? " active" : ""}" data-rp-sort="${metric.key}"
          title="${escapeHtml(metric.label)}${metric.neutral ? "" : `; warning at ${metric.warn}${resourceUnit(metric)}, hot at ${metric.hot}${resourceUnit(metric)}`}. Click to sort.">${metric.short}<small>${metric.unit === "%" ? "%" : metric.unit}</small>${arrow(metric.key)}</button>${helpIcon(metric.label, metricHelpKeys[metric.key])}</div>`).join("")}
      </div>`;
    let previousFamily = null;
    const rows = visible.map(({ run, index }) => {
      let groupRow = "";
      if (resourceViz.group && run.family !== previousFamily) {
        previousFamily = run.family;
        const count = ordered.filter((entry) => entry.run.family === run.family).length;
        groupRow = `<div class="rp-group" style="--repo-color: ${run.family.color}"><i class="repo-dot"></i>${run.family.label} <span>${count} ${count === 1 ? "job" : "jobs"}</span></div>`;
      }
      const cells = columns.map((metric) => {
        const value = resourceMetricValue(metric, run.usage);
        return `<span class="rp-cell rp-${resourceSeverity(metric, value)}" data-metric="${metric.key}"
          style="background: ${resourceHeatColor(metric, value, neutralMax[metric.key])}">${resourceCompact(metric, value)}</span>`;
      }).join("");
      return `${groupRow}<div class="rp-row" data-run="${index}">
          <span class="rp-label"><i class="repo-dot" style="--repo-color: ${run.family.color}"></i>${jobButton(run.job.jobName, run.build.buildId)}</span>
          ${cells}
        </div>`;
    }).join("");
    const template = `fit-content(340px) repeat(${columns.length}, minmax(50px, 1fr))`;
    return `<div class="rp-heatmap-scroll">
        <div class="rp-heatmap" style="grid-template-columns: ${template}; min-width: ${170 + columns.length * 50}px">${header}${rows}</div>
      </div>
      <div class="rp-heatmap-footer">
        <div class="legend">
          <span><i class="rp-swatch" style="background: rgba(103, 183, 255, 0.2)"></i>Below warning</span>
          <span><i class="rp-swatch" style="background: rgba(243, 201, 105, 0.38)"></i>Warning</span>
          <span><i class="rp-swatch" style="background: rgba(255, 107, 120, 0.65)"></i>Hot</span>
          ${neutralMax.duration ? '<span><i class="rp-swatch" style="background: rgba(152, 166, 186, 0.3)"></i>Duration (relative)</span>' : ""}
          <span><i class="rp-swatch rp-swatch-na">·</i>Not reported</span>
        </div>
        ${!resourceViz.group && ordered.length > resourceMapTop
          ? `<button type="button" class="link-button" data-rp-toggle>${resourceViz.showAll ? `Show top ${resourceMapTop}` : `Show all ${ordered.length} jobs`}</button>`
          : ""}
      </div>`;
  }

  function resourceJobsTable(runs) {
    return table(
      ["Job", "Run", "Pressure", "CPU", "Memory", "Swap", "I/O", "Agent"],
      runs.map(({ build, job }) => {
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
  }

  function renderResourceMap() {
    const container = document.querySelector("#resource-jobs");
    const { runs } = resourceViz;
    const tableOpen = container.querySelector(".rp-table")?.open ? " open" : "";
    if (runs.length === 0) {
      resourceViz.filtered = [];
      container.innerHTML = '<p class="muted small">No resource-monitor data for passing jobs in this window.</p>';
      return;
    }
    const present = resourceFamilies.filter((family) => runs.some((run) => run.family === family));
    for (const key of [...resourceViz.families]) {
      if (!present.some((family) => family.key === key)) resourceViz.families.delete(key);
    }
    const filtered = resourceViz.families.size === 0
      ? runs
      : runs.filter((run) => resourceViz.families.has(run.family.key));
    resourceViz.filtered = filtered;
    const measured = Math.round(container.clientWidth);
    resourceViz.width = measured;
    const options = (keys, selected) => keys.map((key) => {
      const label = key === "none" ? "Equal size" : resourceMetricByKey(key).label;
      return `<option value="${key}"${key === selected ? " selected" : ""}>${escapeHtml(label)}</option>`;
    }).join("");
    const chips = [
      `<button type="button" class="rp-chip" data-rp-family="" aria-pressed="${resourceViz.families.size === 0}">All <span>${runs.length}</span></button>`,
      ...present.map((family) => `<button type="button" class="rp-chip" data-rp-family="${family.key}" style="--repo-color: ${family.color}"
          aria-pressed="${resourceViz.families.has(family.key)}"><i class="repo-dot"></i>${family.label} <span>${runs.filter((run) => run.family === family).length}</span></button>`),
    ].join("");
    resourceViz.ordered = filtered;
    const heatmap = resourceHeatmap(filtered);
    const tableRuns = resourceViz.ordered;
    container.innerHTML = `<div class="rp-toolbar">
        <div class="rp-chips" role="group" aria-label="Platform filter"><span class="rp-toolbar-label">Platform</span>${chips}</div>
      </div>
      <div class="rp-block">
        <div class="rp-block-header">
          <h4>Pressure map${helpIcon("Pressure map", "thresholds")}</h4>
          <div class="rp-axis-controls">
            <label>X <select data-rp-axis="x">${options(resourceAxisKeys, resourceViz.x)}</select></label>${helpIcon(resourceMetricByKey(resourceViz.x).label, metricHelpKeys[resourceViz.x])}
            <label>Y <select data-rp-axis="y">${options(resourceAxisKeys, resourceViz.y)}</select></label>${helpIcon(resourceMetricByKey(resourceViz.y).label, metricHelpKeys[resourceViz.y])}
            <label>Size <select data-rp-axis="size">${options(resourceSizeKeys, resourceViz.size)}</select></label>${resourceViz.size === "none" ? "" : helpIcon(resourceMetricByKey(resourceViz.size).label, metricHelpKeys[resourceViz.size])}
          </div>
        </div>
        <p class="muted small">One bubble per job, colored by platform. Top right means higher values on both axes, not necessarily a bottleneck; hover for details, click to open Job insights.</p>
        <div class="rp-scatter-wrap">${resourceScatter(filtered, measured > 0 ? measured : 1100)}</div>
      </div>
      <div class="rp-block rp-heatmap-block">
        <div class="rp-block-header">
          <h4>Job heatmap${helpIcon("Job heatmap", "thresholds")}</h4>
          <label class="rp-group-toggle"><input type="checkbox" data-rp-group${resourceViz.group ? " checked" : ""}> Group by platform</label>
        </div>
        <p class="muted small">Cells are colored by severity against each metric's warning and hot thresholds. Click a column to sort; hover a cell for the run's details.</p>
        ${heatmap}
      </div>
      <details class="rp-table"${tableOpen}><summary>Table</summary><div class="table-wrap">${resourceJobsTable(tableRuns)}</div></details>
      <div class="chart-tooltip rp-tooltip" hidden></div>`;
    wireJobButtons(container);

    if (resourceViz.wired) return;
    resourceViz.wired = true;
    const highlight = (index) => {
      container.querySelectorAll("[data-run].active").forEach((element) => {
        if (element.dataset.run !== index) element.classList.remove("active");
      });
      if (index != null) container.querySelectorAll(`[data-run="${index}"]`).forEach((element) => element.classList.add("active"));
    };
    container.addEventListener("change", (event) => {
      const axis = event.target.closest("[data-rp-axis]");
      if (axis) {
        resourceViz[axis.dataset.rpAxis] = axis.value;
        renderResourceMap();
      } else if (event.target.matches("[data-rp-group]")) {
        resourceViz.group = event.target.checked;
        renderResourceMap();
      }
    });
    container.addEventListener("click", (event) => {
      const chip = event.target.closest("[data-rp-family]");
      if (chip) {
        const key = chip.dataset.rpFamily;
        if (!key) {
          resourceViz.families.clear();
        } else if (resourceViz.families.has(key)) {
          resourceViz.families.delete(key);
        } else {
          resourceViz.families.add(key);
        }
        if (resourceViz.families.size > 0 && resourceViz.runs.every((run) => resourceViz.families.has(run.family.key))) {
          resourceViz.families.clear();
        }
        renderResourceMap();
        return;
      }
      const head = event.target.closest("[data-rp-sort]");
      if (head) {
        const key = head.dataset.rpSort;
        resourceViz.sortDir = resourceViz.sort === key ? -resourceViz.sortDir : key === "job" ? 1 : -1;
        resourceViz.sort = key;
        renderResourceMap();
        return;
      }
      if (event.target.closest("[data-rp-toggle]")) {
        resourceViz.showAll = !resourceViz.showAll;
        renderResourceMap();
        return;
      }
      const cell = event.target.closest(".rp-cell");
      if (cell) cell.closest(".rp-row")?.querySelector("[data-job]")?.click();
    });
    container.addEventListener("pointermove", (event) => {
      const tooltip = container.querySelector(".rp-tooltip");
      const target = event.target.closest("[data-run]");
      if (!tooltip) return;
      if (!target || event.target.closest(".rp-table")) {
        tooltip.hidden = true;
        highlight(null);
        return;
      }
      const run = resourceViz.filtered[Number(target.dataset.run)];
      if (!run) return;
      highlight(target.dataset.run);
      const metricKey = event.target.closest("[data-metric]")?.dataset.metric
        ?? (target.matches(".rp-bubble") ? resourceViz.y : null);
      tooltip.innerHTML = resourceRunTooltip(run, metricKey);
      tooltip.hidden = false;
      placeTooltip(tooltip, event, 0);
    });
    container.addEventListener("pointerleave", () => {
      container.querySelector(".rp-tooltip")?.setAttribute("hidden", "");
      highlight(null);
    });
    if (globalThis.ResizeObserver) {
      // Re-render in the next frame: rendering inside the observer callback can resize the container
      // again in the same frame, which makes the browser report a ResizeObserver loop.
      let frame = 0;
      new ResizeObserver(() => {
        if (frame) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          const width = Math.round(container.clientWidth);
          if (width > 0 && Math.abs(width - resourceViz.width) > 30) renderResourceMap();
        });
      }).observe(container);
    }
  }

  const underusedSorts = [
    { key: "minutes", label: "Underused minutes", value: (row) => row.underused },
    { key: "share", label: "Share of repo wall", value: (row) => row.share ?? 0 },
    { key: "windows", label: "Number of windows", value: (row) => row.windows.length },
    { key: "longest", label: "Longest window", value: (row) => row.longest?.durationMinutes ?? 0 },
    { key: "highlight", label: "Highlighted task", value: (row) => underusedRowTaskMinutes(row, underusedChart.highlight) },
  ];
  const underusedJobsTop = 12;
  const underusedTasksTop = 8;
  const underusedChart = {
    rows: [], visible: [], visibleAll: [], tasks: [], visibleTasks: [], jobCount: 0, scale: 1,
    sort: "minutes", showAll: false, showAllTasks: false, highlight: null, wired: false,
  };

  // Exec-like tasks are only meaningful together with their target (BuildRuntime, PublishToDisk, ...).
  function underusedTaskKey(activity) {
    const name = String(activity.task).split(".").at(-1);
    return /^Exec/.test(name) && activity.target ? `${name} (${activity.target})` : name;
  }

  function underusedWindowTaskMinutes(window, key) {
    return (window.activities ?? [])
      .filter((activity) => underusedTaskKey(activity) === key)
      .reduce((total, activity) => total + (activity.minutes ?? 0), 0);
  }

  function underusedRowTaskMinutes(row, key) {
    return key ? row.windows.reduce((total, window) => total + underusedWindowTaskMinutes(window, key), 0) : 0;
  }

  function topEntries(map, count) {
    return [...map.entries()].sort((left, right) => right[1] - left[1]).slice(0, count);
  }

  function addToMap(map, key, value) {
    map.set(key, (map.get(key) ?? 0) + value);
  }

  function underusedRows() {
    const latestByJob = new Map();
    for (const build of view.builds) {
      for (const job of build.jobs) {
        if (isPassing(job) && job.criticalPathInsights) latestByJob.set(job.jobName, { build, job });
      }
    }
    underusedChart.jobCount = latestByJob.size;
    return [...latestByJob.values()]
      .map(({ build, job }) => {
        const insights = job.criticalPathInsights;
        const windows = [...(insights.underusedWindows ?? [])]
          .filter((window) => Number.isFinite(window.startMinute) && Number.isFinite(window.durationMinutes))
          .sort((left, right) => left.startMinute - right.startMinute);
        const total = insights.underusedMinutes ?? windows.reduce((sum, window) => sum + window.durationMinutes, 0);
        const wall = job.repoTimeline?.wallMinutes || null;
        return {
          jobName: job.jobName,
          build,
          job,
          windows,
          underused: total,
          wall,
          share: wall ? 100 * total / wall : null,
          longest: windows.reduce((best, window) => !best || window.durationMinutes > best.durationMinutes ? window : best, null),
          topActivity: windows
            .flatMap((window) => window.activities ?? [])
            .reduce((best, activity) => !best || activity.minutes > best.minutes ? activity : best, null),
          attributed: insights.expensiveTasks != null,
          segments: job.repoTimeline?.criticalPath ? getCriticalPathRunRow(job.jobName, job)?.segments ?? [] : [],
        };
      })
      .filter((row) => row.underused > 0);
  }

  function underusedTaskRows(rows) {
    const byKey = new Map();
    for (const row of rows) {
      for (const window of row.windows) {
        for (const activity of window.activities ?? []) {
          if (!(activity.minutes > 0)) continue;
          const key = underusedTaskKey(activity);
          if (!byKey.has(key)) {
            byKey.set(key, { key, task: activity.task, minutes: 0, repos: new Map(), jobs: new Map(), projects: new Map(), targets: new Map() });
          }
          const entry = byKey.get(key);
          entry.minutes += activity.minutes;
          addToMap(entry.repos, window.repository, activity.minutes);
          addToMap(entry.jobs, row.jobName, activity.minutes);
          if (activity.project) addToMap(entry.projects, activity.project, activity.minutes);
          if (activity.target) addToMap(entry.targets, activity.target, activity.minutes);
        }
      }
    }
    return [...byKey.values()]
      .filter((entry) => entry.minutes >= 0.05)
      .sort((left, right) => right.minutes - left.minutes);
  }

  function underusedStats() {
    const { rows, jobCount } = underusedChart;
    const shares = rows.map((row) => row.share).filter((value) => value != null);
    const attributed = rows.filter((row) => row.attributed).length;
    return `<div class="job-stats uu-stats">
        ${stat("Underused", minutes(rows.reduce((sum, row) => sum + row.underused, 0)))}
        ${stat("Jobs affected", `${rows.length} of ${jobCount}`)}
        ${stat("Windows", rows.reduce((sum, row) => sum + row.windows.length, 0))}
        ${stat("Median share of repo wall", shares.length ? formatPercent(median(shares)) : "n/a")}
        ${stat("Tasks attributed", `${attributed} of ${rows.length} jobs`)}
      </div>`;
  }

  function underusedTasksHtml() {
    const { tasks, highlight } = underusedChart;
    const heading = '<h4 class="uu-subhead">Tasks overlapping underused windows <span class="muted">· summed across jobs, colored by repository; click one to highlight it below</span></h4>';
    if (tasks.length === 0) {
      return `${heading}<p class="muted small">No latest run in this range has task attribution: tasks come from inner repository binlogs, which are only analyzed for the newest builds.</p>`;
    }
    const visible = underusedChart.showAllTasks ? tasks : tasks.slice(0, underusedTasksTop);
    underusedChart.visibleTasks = visible;
    const scale = Math.max(...visible.map((task) => task.minutes), 0.1);
    const pct = (value) => `${(Math.max(0, value) / scale * 100).toFixed(3)}%`;
    const taskRows = visible.map((task, index) => {
      let offset = 0;
      const segments = topEntries(task.repos, task.repos.size).map(([repository, value]) => {
        const left = offset;
        offset += value;
        const label = value / scale >= 0.14 ? escapeHtml(repository) : "";
        return `<span class="jobbar-segment uu-task-segment" style="left: ${pct(left)}; width: max(2px, ${pct(value)}); --segment-color: ${repoColor(repository)}">${label}</span>`;
      }).join("");
      const state = highlight === task.key ? " selected" : highlight ? " dimmed" : "";
      return `<div class="jobbar-row uu-task-row${state}" data-task-row="${index}">
          <span class="jobbar-label" title="${escapeHtml(task.key)}"><button type="button" class="link-button uu-task-name" data-uu-task="${escapeHtml(task.key)}">${escapeHtml(task.key)}</button></span>
          <button type="button" class="jobbar-track uu-task-track" data-uu-task="${escapeHtml(task.key)}" aria-pressed="${highlight === task.key}"
            aria-label="${escapeHtml(task.key)}: ${minutes(task.minutes)} in ${task.jobs.size} jobs; highlight in the job bars">${segments}</button>
          <span class="jobbar-value">${minutes(task.minutes)} <span class="muted uu-share">· ${task.jobs.size} ${task.jobs.size === 1 ? "job" : "jobs"}</span></span>
        </div>`;
    }).join("");
    const toggle = tasks.length > underusedTasksTop
      ? `<button type="button" class="link-button uu-more" data-uu-tasks-toggle>${underusedChart.showAllTasks ? `Show top ${underusedTasksTop} tasks` : `Show all ${tasks.length} tasks`}</button>`
      : "";
    return `${heading}<div class="jobbars uu-tasks">${taskRows}</div>${toggle}`;
  }

  function underusedJobsHtml() {
    const { rows, highlight } = underusedChart;
    const sortKey = underusedChart.sort === "highlight" && !highlight ? "minutes" : underusedChart.sort;
    const sort = underusedSorts.find((candidate) => candidate.key === sortKey) ?? underusedSorts[0];
    const sorted = [...rows].sort((left, right) => sort.value(right) - sort.value(left) || right.underused - left.underused);
    const visible = underusedChart.showAll ? sorted : sorted.slice(0, underusedJobsTop);
    underusedChart.visibleAll = sorted;
    underusedChart.visible = visible;
    const scale = Math.max(1, ...visible.map((row) => Math.max(row.wall ?? 0,
      ...row.windows.map((window) => window.startMinute + window.durationMinutes),
      ...row.segments.map((segment) => segment.start + segment.duration))));
    underusedChart.scale = scale;
    const step = [5, 10, 15, 20, 30, 60].find((candidate) => scale / candidate <= 8) ?? 120;
    const pct = (value) => `${(Math.max(0, value) / scale * 100).toFixed(3)}%`;
    const ticks = [];
    for (let minute = 0; minute <= scale; minute += step) ticks.push(minute);

    const barRows = visible.map((row, index) => {
      const taskMinutes = underusedRowTaskMinutes(row, highlight);
      const path = row.segments.map((segment) => `<span class="uu-path" style="left: ${pct(segment.start)}; width: max(1px, ${pct(segment.duration)}); --repo-color: ${repoColor(segment.repository)}"></span>`).join("");
      const windows = row.windows.map((window, windowIndex) => {
        const dimmed = highlight && underusedWindowTaskMinutes(window, highlight) < 0.05 ? " dimmed" : "";
        return `<span class="uu-window${dimmed}" data-window="${windowIndex}"
            style="left: ${pct(window.startMinute)}; width: max(3px, ${pct(window.durationMinutes)}); --repo-color: ${repoColor(window.repository)}"></span>`;
      }).join("");
      const wallEnd = row.wall ? `<span class="uu-wall-end" style="left: ${pct(row.wall)}"></span>` : "";
      return `<div class="jobbar-row uu-row${highlight && taskMinutes < 0.05 ? " dimmed" : ""}" data-row="${index}">
          <span class="jobbar-label" title="${escapeHtml(row.jobName)}">${jobButton(row.jobName, row.build.buildId)}</span>
          <button type="button" class="jobbar-track uu-track" data-job="${escapeHtml(row.jobName)}" data-build="${escapeHtml(row.build.buildId)}" style="--tick: ${pct(step)}"
            aria-label="${escapeHtml(row.jobName)}: ${minutes(row.underused)} underused in ${row.windows.length} windows; open this run in Job insights">
            ${path}${windows}${wallEnd}
          </button>
          <span class="jobbar-value">${highlight
            ? `${minutes(taskMinutes)} <span class="muted uu-share">of ${row.underused.toFixed(1)}</span>`
            : `${minutes(row.underused)} <span class="muted uu-share">· ${row.share == null ? "n/a" : `${row.share.toFixed(0)}%`} of wall</span>`}</span>
        </div>`;
    }).join("");

    const repos = [...new Set(visible.flatMap((row) => row.windows.map((window) => window.repository)))]
      .sort((left, right) => left.localeCompare(right));
    const legend = [
      '<span><i class="uu-legend-path"></i>Critical path</span>',
      '<span><i class="uu-legend-window"></i>Underused window</span>',
      ...repos.map((repository) => `<span><i class="repo-dot" style="--repo-color: ${repoColor(repository)}"></i>${escapeHtml(repository)}</span>`),
      highlight ? `<span class="uu-legend-highlight">Bright windows ran <b>${escapeHtml(highlight)}</b> <button type="button" class="link-button" data-uu-clear>Clear</button></span>` : "",
    ].join("");

    return `<h4 class="uu-subhead">Underused windows per job <span class="muted">· latest run, on the repo-wall timeline</span></h4>
      <div class="jobbar-controls">
        <label>Sort by
          <select data-uu-sort>${underusedSorts
            .filter((candidate) => candidate.key !== "highlight" || highlight)
            .map((candidate) => `<option value="${candidate.key}"${candidate.key === sort.key ? " selected" : ""}>${candidate.label}${candidate.key === "highlight" ? ` (${escapeHtml(highlight)})` : ""}</option>`)
            .join("")}</select>
        </label>
        <div class="legend jobbar-legend">${legend}</div>
        ${rows.length > underusedJobsTop
          ? `<button type="button" class="link-button" data-uu-toggle>${underusedChart.showAll ? `Show top ${underusedJobsTop}` : `Show all ${rows.length} jobs`}</button>`
          : ""}
      </div>
      <div class="jobbars uu-jobs">
        <div class="jobbar-row jobbar-axis"><span></span><div class="jobbar-axis-track">${ticks.map((minute) =>
          `<span class="gantt-tick" style="left: ${pct(minute)}">${minute}</span>`).join("")}</div><span></span></div>
        ${barRows}
        <div class="jobbar-row jobbar-axis-label"><span></span><span>Minutes since the first repository started</span><span></span></div>
      </div>`;
  }

  function underusedActivityLine(activity) {
    const where = [activity.target, activity.project ? `${activity.project}${activity.projects > 1 ? ` +${activity.projects - 1}` : ""}` : ""]
      .filter(Boolean).map(escapeHtml).join(" · ");
    return `<div class="uu-tip-task"><b>${escapeHtml(String(activity.task).split(".").at(-1))}</b> ${activity.minutes.toFixed(1)} min${where ? ` <span class="muted">${where}</span>` : ""}</div>`;
  }

  function underusedJobTooltip(row, window) {
    const highlight = underusedChart.highlight;
    const header = `<strong>${escapeHtml(row.jobName)}</strong><span>${formatFullDate(row.build.finishTime)} · build ${escapeHtml(row.build.buildId)}</span>`;
    if (window) {
      const activities = (window.activities ?? []).filter((activity) => activity.minutes >= 0.05).slice(0, 4);
      const end = window.startMinute + window.durationMinutes;
      return [
        header,
        `<div><i class="repo-dot" style="--repo-color: ${repoColor(window.repository)}"></i><b>${escapeHtml(window.repository)}</b> alone ${window.startMinute.toFixed(1)}-${end.toFixed(1)} min (${minutes(window.durationMinutes)})</div>`,
        `<span>CPU ${formatPercent(window.cpuBusyAvgPct)} average, ${formatPercent(window.cpuBusyPeakPct)} peak</span>`,
        activities.length
          ? activities.map(underusedActivityLine).join("")
          : `<span class="muted">${row.attributed ? "No task overlapped this window" : "Tasks not attributed: inner binlogs were not analyzed for this run"}</span>`,
        window.untrackedMinutes > 0.1 ? `<span class="muted">${window.untrackedMinutes.toFixed(1)} min with no task</span>` : "",
        '<span>Click to open this run in Job insights</span>',
      ].join("");
    }
    return [
      header,
      `<span>${minutes(row.underused)} underused in ${row.windows.length} ${row.windows.length === 1 ? "window" : "windows"} · ${row.share == null ? "n/a" : formatPercent(row.share)} of ${row.wall ? minutes(row.wall) : "n/a"} repo wall</span>`,
      row.longest ? `<span>Longest: ${escapeHtml(row.longest.repository)} ${minutes(row.longest.durationMinutes)} at ${row.longest.startMinute.toFixed(1)} min</span>` : "",
      row.topActivity
        ? `<span>Largest overlapping task:</span>${underusedActivityLine(row.topActivity)}`
        : `<span class="muted">${row.attributed ? "No task overlapped the windows" : "Tasks not attributed: inner binlogs were not analyzed for this run"}</span>`,
      highlight ? `<div class="tooltip-signal">${escapeHtml(highlight)}: ${minutes(underusedRowTaskMinutes(row, highlight))}</div>` : "",
      '<span>Hover a window for details; click to open this run in Job insights</span>',
    ].join("");
  }

  function underusedTaskTooltip(task) {
    const jobs = topEntries(task.jobs, 4);
    return [
      `<strong>${escapeHtml(task.key)}</strong>`,
      task.task !== task.key ? `<span class="muted">${escapeHtml(task.task)}</span>` : "",
      `<span>${minutes(task.minutes)} overlapping underused windows in ${task.jobs.size} ${task.jobs.size === 1 ? "job" : "jobs"}</span>`,
      ...topEntries(task.repos, 5).map(([repository, value]) =>
        `<div><i class="repo-dot" style="--repo-color: ${repoColor(repository)}"></i>${escapeHtml(repository)} ${minutes(value)}</div>`),
      task.projects.size ? `<span>Projects: ${topEntries(task.projects, 3).map(([name, value]) => `${escapeHtml(name)} ${value.toFixed(1)}`).join(", ")}</span>` : "",
      `<span>Jobs: ${jobs.map(([name, value]) => `${escapeHtml(name)} ${value.toFixed(1)}`).join(", ")}${task.jobs.size > jobs.length ? ` +${task.jobs.size - jobs.length} more` : ""}</span>`,
      `<span>Click to ${underusedChart.highlight === task.key ? "clear the highlight" : "highlight its windows in every job"}</span>`,
    ].join("");
  }

  // Windows can be a few pixels wide, so hovering picks the window nearest to the pointer within ~1% of the scale.
  function underusedWindowAt(row, minute) {
    const tolerance = underusedChart.scale * 0.01;
    let best = null;
    let bestDistance = Infinity;
    for (const window of row.windows) {
      const end = window.startMinute + window.durationMinutes;
      const distance = minute < window.startMinute ? window.startMinute - minute : minute > end ? minute - end : 0;
      if (distance <= tolerance && distance < bestDistance) {
        best = window;
        bestDistance = distance;
      }
    }
    return best;
  }

  function wireUnderused(container) {
    if (underusedChart.wired) return;
    underusedChart.wired = true;
    container.addEventListener("change", (event) => {
      if (!event.target.matches("[data-uu-sort]")) return;
      underusedChart.sort = event.target.value;
      renderUnderusedJobs();
    });
    container.addEventListener("click", (event) => {
      if (event.target.closest("[data-uu-toggle]")) {
        underusedChart.showAll = !underusedChart.showAll;
        renderUnderusedJobs();
      } else if (event.target.closest("[data-uu-tasks-toggle]")) {
        underusedChart.showAllTasks = !underusedChart.showAllTasks;
        renderUnderusedJobs();
      } else if (event.target.closest("[data-uu-clear]")) {
        underusedChart.highlight = null;
        if (underusedChart.sort === "highlight") underusedChart.sort = "minutes";
        renderUnderusedJobs();
      } else {
        const task = event.target.closest("[data-uu-task]");
        if (!task) return;
        const key = task.dataset.uuTask;
        underusedChart.highlight = underusedChart.highlight === key ? null : key;
        underusedChart.sort = underusedChart.highlight ? "highlight" : underusedChart.sort === "highlight" ? "minutes" : underusedChart.sort;
        renderUnderusedJobs();
      }
    });
    container.addEventListener("pointermove", (event) => {
      const tooltip = container.querySelector(".uu-tooltip");
      if (!tooltip) return;
      const taskRow = event.target.closest(".uu-task-row");
      const jobRow = event.target.closest(".uu-row");
      container.querySelectorAll(".uu-task-row.active, .uu-row.active").forEach((element) => {
        if (element !== taskRow && element !== jobRow) element.classList.remove("active");
      });
      container.querySelectorAll(".uu-window.hover").forEach((element) => element.classList.remove("hover"));
      if (taskRow) {
        taskRow.classList.add("active");
        tooltip.innerHTML = underusedTaskTooltip(underusedChart.visibleTasks[Number(taskRow.dataset.taskRow)]);
      } else if (jobRow) {
        const row = underusedChart.visible[Number(jobRow.dataset.row)];
        const track = jobRow.querySelector(".uu-track").getBoundingClientRect();
        const inTrack = event.clientX >= track.left && event.clientX <= track.right;
        const hovered = inTrack ? underusedWindowAt(row, (event.clientX - track.left) / track.width * underusedChart.scale) : null;
        if (hovered) jobRow.querySelector(`.uu-window[data-window="${row.windows.indexOf(hovered)}"]`)?.classList.add("hover");
        jobRow.classList.add("active");
        tooltip.innerHTML = underusedJobTooltip(row, hovered);
      } else {
        tooltip.hidden = true;
        return;
      }
      tooltip.hidden = false;
      placeTooltip(tooltip, event, 0);
    });
    container.addEventListener("pointerleave", () => {
      container.querySelector(".uu-tooltip")?.setAttribute("hidden", "");
      container.querySelectorAll(".uu-task-row.active, .uu-row.active").forEach((element) => element.classList.remove("active"));
      container.querySelectorAll(".uu-window.hover").forEach((element) => element.classList.remove("hover"));
    });
  }

  const signalColorModes = {
    persistence: {
      label: "Persistence",
      value: (signal) => signal.persistence ?? "n/a",
      colors: { sustained: "var(--signal)", pending: "var(--warning)", transient: "var(--success)" },
      names: { sustained: "Sustained", pending: "Pending", transient: "Transient" },
    },
    recommendation: {
      label: "Next step",
      value: (signal) => signal.analysisRecommendation ?? "n/a",
      colors: {
        "inner-binlog": "var(--signal)",
        "root-binlog-review": "#ff9e64",
        "resource-contention": "#c792ea",
        "machine-wide": "var(--warning)",
        "pipeline-tasks": "#e6c384",
        "await-next-run": "var(--accent)",
        "transient-skip": "var(--success)",
      },
      names: recommendationLabels,
    },
    pattern: {
      label: "Repo pattern",
      value: (signal) => signal.repoComparison?.pattern ?? "n/a",
      colors: {
        localized: "var(--signal)",
        uniform: "var(--accent)",
        mixed: "#c792ea",
        "insufficient-parallel-evidence": "var(--warning)",
        "insufficient-baseline": "#ff9e64",
        "outside-repo-builds": "#73daca",
        "no-timeline": "#7f8ea3",
      },
      names: {},
    },
  };
  const signalTimelineState = { color: "persistence", points: [], wired: false };

  function signalColor(mode, signal) {
    return mode.colors[mode.value(signal)] ?? "var(--muted)";
  }

  function signalTimeline(signals, investigated) {
    const mode = signalColorModes[signalTimelineState.color] ?? signalColorModes.persistence;
    const xStart = view.start ?? new Date(view.builds[0].finishTime).getTime();
    const span = Math.max(1, view.end - xStart);
    const peak = Math.max(1, ...signals.map((signal) => Math.max(signal.impactMinutes, signal.thresholdMinutes ?? 0)));
    const step = [2, 5, 10, 20, 25, 50, 100, 200].find((candidate) => peak / candidate <= 5) ?? 500;
    const yMax = Math.ceil(peak / step) * step;
    const x = (time) => Math.min(100, Math.max(0, (new Date(time).getTime() - xStart) / span * 100));
    const y = (value) => Math.min(100, Math.max(0, value) / yMax * 100);
    const points = signals.map((signal) => ({
      signal,
      x: x(signal.finishTime),
      y: y(signal.impactMinutes),
      investigated: investigated.has(`${signal.buildId}|${signal.jobName}`),
    }));
    signalTimelineState.points = points;

    const yTicks = [];
    for (let value = 0; value <= yMax; value += step) yTicks.push(value);
    const tickCount = span < 3 * 86400000 ? 3 : 6;
    const xTicks = Array.from({ length: tickCount + 1 }, (_, index) => xStart + span * index / tickCount);
    const shownKeys = [...new Set(signals.map((signal) => mode.value(signal)))]
      .sort((left, right) => Object.keys(mode.colors).indexOf(left) - Object.keys(mode.colors).indexOf(right));
    const legend = [
      ...shownKeys.map((key) => `<span><i class="repo-dot" style="--repo-color: ${mode.colors[key] ?? "var(--muted)"}"></i>${escapeHtml(mode.names[key] ?? key)}</span>`),
      points.some((point) => !point.investigated) ? '<span><i class="sig-legend-hollow"></i>Not investigated</span>' : "",
      signals.some((signal) => signal.thresholdMinutes != null) ? '<span><i class="sig-legend-threshold"></i>Signal threshold</span>' : "",
    ].join("");

    const marks = points
      .map((point, index) => ({ point, index }))
      .sort((left, right) => right.point.y - left.point.y)
      .map(({ point, index }) => {
        const { signal } = point;
        const color = signalColor(mode, signal);
        const threshold = signal.thresholdMinutes == null
          ? ""
          : `<span class="sig-threshold" style="left: ${point.x.toFixed(3)}%; bottom: ${y(signal.thresholdMinutes).toFixed(3)}%"></span>`;
        return `<span class="sig-stem" style="left: ${point.x.toFixed(3)}%; height: ${point.y.toFixed(3)}%; --sig-color: ${color}"></span>${threshold}
          <button type="button" class="sig-dot${point.investigated ? "" : " hollow"}" data-point="${index}"
            data-job="${escapeHtml(signal.jobName)}" data-build="${escapeHtml(signal.buildId)}"
            style="left: ${point.x.toFixed(3)}%; bottom: ${point.y.toFixed(3)}%; --sig-color: ${color}"
            aria-label="${escapeHtml(signal.jobName)} build ${escapeHtml(signal.buildId)}: ${signed1(signal.impactMinutes)}; open in Job insights"></button>`;
      })
      .join("");

    return `<div class="jobbar-controls">
        <label>Color by
          <select data-sig-color>${Object.entries(signalColorModes).map(([key, candidate]) =>
            `<option value="${key}"${candidate === mode ? " selected" : ""}>${candidate.label}</option>`).join("")}</select>
        </label>
        <div class="legend jobbar-legend">${legend}</div>
      </div>
      <div class="sig-chart">
        <div class="sig-yaxis">${yTicks.map((value) => `<span style="bottom: ${y(value).toFixed(3)}%">${value === 0 ? "0" : `+${value}`}</span>`).join("")}</div>
        <div class="sig-plot">
          <div class="sig-area">
            ${yTicks.map((value) => `<span class="sig-grid${value === 0 ? " zero" : ""}" style="bottom: ${y(value).toFixed(3)}%"></span>`).join("")}
            ${marks}
          </div>
        </div>
        <span></span>
        <div class="sig-xaxis">${xTicks.map((time, index) =>
          `<span class="${index === 0 ? "first" : index === tickCount ? "last" : ""}" style="left: ${(100 * index / tickCount).toFixed(3)}%">${formatDate(time)}</span>`).join("")}</div>
      </div>
      <p class="muted small sig-caption">Job wall-time increase in minutes over the frozen baseline median, by finish time. Hover a point for details; click to open the job.</p>
      <div class="chart-tooltip jobbar-tooltip sig-tooltip" hidden></div>`;
  }

  function nearestSignalPoint(area, event) {
    const rect = area.getBoundingClientRect();
    let best = null;
    let bestDistance = 26;
    signalTimelineState.points.forEach((point, index) => {
      const dx = rect.left + point.x / 100 * rect.width - event.clientX;
      const dy = rect.bottom - point.y / 100 * rect.height - event.clientY;
      const distance = Math.hypot(dx, dy);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = index;
      }
    });
    return best;
  }

  function signalTooltip(point) {
    const { signal } = point;
    const comparison = signal.repoComparison ?? {};
    const evidence = comparison.resourceEvidence;
    const followUps = signal.followUpImpactMinutes ?? [];
    return [
      `<strong>${escapeHtml(signal.jobName)}</strong>`,
      `<span>${formatFullDate(signal.finishTime)} · build ${escapeHtml(signal.buildId)}${signal.agentName ? ` · ${escapeHtml(signal.agentName)}` : ""}</span>`,
      `<div class="tooltip-signal">${signed1(signal.impactMinutes)} job wall${signal.thresholdMinutes == null ? "" : ` (threshold ${minutes(signal.thresholdMinutes)})`}</div>`,
      signal.baselineMinutes == null ? "" : `<span>${minutes(signal.baselineMinutes)} → ${minutes(signal.selectedMinutes)} vs ${signal.baselineRunCount ?? "n/a"}-run baseline</span>`,
      `<span>Build task ${signal.buildImpactMinutes == null ? "n/a" : signed1(signal.buildImpactMinutes)}</span>`,
      `<span>Persistence: ${escapeHtml(signal.persistence ?? "n/a")}${followUps.length ? `; next runs ${followUps.map((value) => signed1(value).replace(" min", "")).join(", ")} min` : ""}</span>`,
      `<span>Next step: ${escapeHtml(recommendationLabels[signal.analysisRecommendation] ?? signal.analysisRecommendation ?? "n/a")}</span>`,
      comparison.pattern
        ? `<span>Repo pattern: ${escapeHtml(comparison.pattern)}${comparison.dominantRepository ? ` (${escapeHtml(comparison.dominantRepository)} ${ratio(comparison.dominantRatio)}, others ${ratio(comparison.otherMedianRatio)})` : ""}</span>`
        : "",
      evidence && evidence.verdict !== "no-resource-data"
        ? `<span>Resources: ${escapeHtml(evidence.verdict)}${evidence.cpuRatio != null ? `, CPU ${ratio(evidence.cpuRatio)}` : ""}</span>`
        : "",
      `<span>${point.investigated ? "Investigated · " : ""}Click to open in Job insights</span>`,
    ].join("");
  }

  function wireSignalTimeline(container) {
    if (signalTimelineState.wired) return;
    signalTimelineState.wired = true;
    container.addEventListener("change", (event) => {
      if (!event.target.matches("[data-sig-color]")) return;
      signalTimelineState.color = event.target.value;
      renderSignalTriage();
    });
    container.addEventListener("pointermove", (event) => {
      const tooltip = container.querySelector(".sig-tooltip");
      const area = event.target.closest(".sig-plot")?.querySelector(".sig-area");
      const index = area ? nearestSignalPoint(area, event) : null;
      container.querySelectorAll(".sig-dot.active").forEach((dot) => {
        if (dot.dataset.point !== String(index)) dot.classList.remove("active");
      });
      if (!tooltip) return;
      if (index == null) {
        tooltip.hidden = true;
        container.querySelector(".sig-plot")?.classList.remove("pointing");
        return;
      }
      container.querySelector(`.sig-dot[data-point="${index}"]`)?.classList.add("active");
      container.querySelector(".sig-plot").classList.add("pointing");
      tooltip.innerHTML = signalTooltip(signalTimelineState.points[index]);
      tooltip.hidden = false;
      placeTooltip(tooltip, event, 0);
    });
    container.addEventListener("pointerleave", () => {
      container.querySelector(".sig-tooltip")?.setAttribute("hidden", "");
      container.querySelectorAll(".sig-dot.active").forEach((dot) => dot.classList.remove("active"));
    });
    container.addEventListener("click", (event) => {
      if (event.target.closest("[data-job]")) return;
      const area = event.target.closest(".sig-plot")?.querySelector(".sig-area");
      const index = area ? nearestSignalPoint(area, event) : null;
      if (index != null) container.querySelector(`.sig-dot[data-point="${index}"]`)?.click();
    });
  }

  const investigationSorts = [
    { key: "newest", label: "Newest", value: (row) => Number(row.investigation.buildId) },
    { key: "wall", label: "Job wall increase", value: (row) => row.wall?.delta ?? -Infinity },
    { key: "build", label: "Build task increase", value: (row) => row.build?.delta ?? -Infinity },
    { key: "path", label: "Critical-path increase", value: (row) => row.path?.delta ?? -Infinity },
  ];
  const investigationFilters = [
    { key: "all", label: "All", test: () => true },
    { key: "sustained", label: "Sustained", test: (row) => row.signal?.persistence === "sustained" },
    { key: "transient", label: "Transient", test: (row) => row.signal?.persistence === "transient" },
  ];
  const investigationTop = 9;
  const investigationState = { sort: "newest", filter: "all", showAll: false, open: new Set(), cards: [], wired: false };

  function investigationRow(investigation, signal) {
    const tasks = investigation.taskAttribution;
    const path = investigation.criticalPath ?? [];
    const sum = (key) => path.reduce((total, entry) => total + (entry[key] ?? 0), 0);
    return {
      investigation,
      signal,
      key: `${investigation.buildId}|${investigation.jobName}`,
      verdict: (investigation.causeSummary ?? "").match(/^([^:.]{3,48}):/)?.[1] ?? null,
      wall: signal?.impactMinutes == null ? null : { delta: signal.impactMinutes, from: signal.baselineMinutes, to: signal.selectedMinutes },
      build: tasks?.impactMinutes != null
        ? { delta: tasks.impactMinutes, from: tasks.baselineBuildMinutes, to: tasks.selectedBuildMinutes }
        : signal?.buildImpactMinutes != null
          ? { delta: signal.buildImpactMinutes, from: signal.buildBaselineMinutes, to: signal.buildSelectedMinutes }
          : null,
      path: path.length === 0 ? null : { delta: sum("impactMinutes"), from: sum("baselineMinutes"), to: sum("selectedMinutes") },
    };
  }

  function investigationStat(label, entry) {
    if (!entry) return `<div class="inv-stat"><span>${label}</span><strong class="muted">n/a</strong></div>`;
    const change = entry.from != null && entry.to != null
      ? `<small>${entry.from.toFixed(1)} → ${entry.to.toFixed(1)}</small>`
      : "";
    return `<div class="inv-stat"><span>${label}</span><strong class="${entry.delta >= 0 ? "up" : "down"}">${signed1(entry.delta)}</strong>${change}</div>`;
  }

  function investigationSteps(path) {
    const maxRows = 5;
    let steps = path.map((entry, index) => ({ ...entry, index }));
    if (steps.length > maxRows) {
      const keep = new Set([...steps]
        .sort((left, right) => Math.abs(right.impactMinutes) - Math.abs(left.impactMinutes))
        .slice(0, maxRows - 1)
        .map((entry) => entry.index));
      const rest = steps.filter((entry) => !keep.has(entry.index));
      steps = steps.filter((entry) => keep.has(entry.index));
      const total = (key) => rest.reduce((sum, entry) => sum + (entry[key] ?? 0), 0);
      steps.push({
        repository: `${rest.length} other repos`,
        impactMinutes: total("impactMinutes"),
        baselineMinutes: total("baselineMinutes"),
        selectedMinutes: total("selectedMinutes"),
        others: rest,
      });
    }
    return steps;
  }

  function investigationWaterfall(steps, cardIndex) {
    if (steps.length === 0) return '<p class="muted small">No critical-path breakdown.</p>';
    let cumulative = 0;
    const bars = steps.map((step) => {
      const start = cumulative;
      cumulative += step.impactMinutes;
      return { step, start, end: cumulative };
    });
    const total = cumulative;
    const low = Math.min(0, ...bars.map((bar) => Math.min(bar.start, bar.end)));
    const high = Math.max(0, ...bars.map((bar) => Math.max(bar.start, bar.end)));
    const range = Math.max(1e-6, high - low);
    const pct = (value) => `${((value - low) / range * 100).toFixed(3)}%`;
    const row = (label, start, end, color, value, stepIndex, extraClass = "") =>
      `<div class="inv-wf-row${extraClass}" data-card="${cardIndex}" data-step="${stepIndex}">
        <span class="inv-wf-label" title="${escapeHtml(label)}">${escapeHtml(label)}</span>
        <span class="inv-wf-track">
          <span class="inv-wf-zero" style="left: ${pct(0)}"></span>
          <span class="inv-wf-bar${end < start ? " negative" : ""}" style="left: ${pct(Math.min(start, end))}; width: max(2px, ${pct(low + Math.abs(end - start))}); --repo-color: ${color}"></span>
        </span>
        <span class="inv-wf-value">${Math.abs(value) < 0.05 ? "0.0" : `${value > 0 ? "+" : ""}${value.toFixed(1)}`}</span>
      </div>`;
    return `<div class="inv-wf" aria-label="Critical-path segment changes, minutes">
        ${bars.map((bar, index) => row(bar.step.repository, bar.start, bar.end,
          bar.step.others ? "#5c6b82" : repoColor(bar.step.repository), bar.step.impactMinutes, index)).join("")}
        ${row("Critical path", 0, total, total >= 0 ? "var(--signal)" : "var(--success)", total, "total", " total")}
      </div>`;
  }

  function investigationDetails(row) {
    const { investigation } = row;
    const tasks = investigation.taskAttribution ?? {};
    const taskLabels = [
      ["impactMinutes", "Build task"],
      ["checkoutImpactMinutes", "checkout"],
      ["setupImpactMinutes", "setup"],
      ["testImpactMinutes", "tests"],
      ["publishingImpactMinutes", "publishing"],
      ["remainingTaskImpactMinutes", "remaining tasks"],
      ["otherTaskImpactMinutes", "other tasks"],
    ].filter(([key]) => tasks[key] != null);
    const evidence = investigation.resourceEvidence;
    const resources = evidence
      ? [
        evidence.verdict,
        evidence.agentName,
        evidence.cpuSaturatedPct == null ? null : `CPU saturated ${formatPercent(evidence.cpuSaturatedPct)}`,
        evidence.peakMemoryGB == null ? null : `peak memory ${formatGB(evidence.peakMemoryGB)}`,
        evidence.peakSwapGB == null ? null : `peak swap ${formatGB(evidence.peakSwapGB)}`,
        evidence.diskPsiEvidence,
        ...(evidence.contenders ?? []),
      ].filter(Boolean).map(escapeHtml).join("; ")
      : "";
    const baselines = [...new Set([investigation.baselineBuildId, ...(investigation.baselineBuildIds ?? [])].filter((id) => id != null))];
    const pathText = (investigation.criticalPath ?? [])
      .map((entry) => `${entry.repository} ${signed(entry.impactMinutes)} min`)
      .join(" → ");
    return `<details class="inv-details" data-key="${escapeHtml(row.key)}"${investigationState.open.has(row.key) ? " open" : ""}>
        <summary>Details</summary>
        <p>${escapeHtml(investigation.summary ?? "")}</p>
        <p class="cause">${escapeHtml(investigation.causeSummary ?? "")}</p>
        <dl class="inv-facts">
          ${pathText ? `<dt>Critical path</dt><dd>${escapeHtml(pathText)}</dd>` : ""}
          ${taskLabels.length ? `<dt>Tasks</dt><dd>${taskLabels.map(([key, label]) => `${label} ${signed(tasks[key])} min`).join("; ")}</dd>` : ""}
          ${resources ? `<dt>Resources</dt><dd>${resources}</dd>` : ""}
          ${baselines.length ? `<dt>Baseline</dt><dd>build ${baselines.map(escapeHtml).join(", ")}</dd>` : ""}
        </dl>
      </details>`;
  }

  function investigationCard(row, index) {
    const { investigation, signal } = row;
    const badges = [
      row.verdict ? `<span class="badge badge-verdict">${escapeHtml(row.verdict)}</span>` : "",
      signal?.persistence ? badge(signal.persistence) : "",
      signal?.analysisRecommendation ? badge(signal.analysisRecommendation, recommendationLabels[signal.analysisRecommendation]) : "",
    ].join("");
    return `<article class="inv-card">
        <header class="inv-card-top">
          <div class="inv-title">
            ${jobButton(investigation.jobName, investigation.buildId)}
            <span class="muted">build ${escapeHtml(investigation.buildId)}${signal ? ` · ${formatDate(signal.finishTime)}` : ""}${signal?.agentName ? ` · ${escapeHtml(signal.agentName)}` : ""}</span>
          </div>
          <span class="impact">${row.wall ? signed1(row.wall.delta) : "n/a"}</span>
        </header>
        <div class="inv-badges">${badges}</div>
        <div class="inv-stats">
          ${investigationStat("Job wall", row.wall)}
          ${investigationStat("Build task", row.build)}
          ${investigationStat("Critical path", row.path)}
        </div>
        ${investigationWaterfall(investigationState.cards[index].steps, index)}
        ${investigationDetails(row)}
      </article>`;
  }

  function investigationStepTooltip(card, stepIndex) {
    if (stepIndex === "total") {
      return [
        `<strong>${escapeHtml(card.row.investigation.jobName)} · critical path</strong>`,
        card.row.path ? `<span>${minutes(card.row.path.from)} → ${minutes(card.row.path.to)} (${signed1(card.row.path.delta)})</span>` : "",
        card.row.wall ? `<span>Job wall ${signed1(card.row.wall.delta)}</span>` : "",
      ].join("");
    }
    const step = card.steps[Number(stepIndex)];
    const line = (entry) => `<div><i class="repo-dot" style="--repo-color: ${repoColor(entry.repository)}"></i><b>${escapeHtml(entry.repository)}</b> ${entry.baselineMinutes.toFixed(1)} → ${entry.selectedMinutes.toFixed(1)} min (${signed(entry.impactMinutes)})</div>`;
    return [
      `<strong>${escapeHtml(card.row.investigation.jobName)} · ${escapeHtml(step.repository)}</strong>`,
      step.others ? step.others.map(line).join("") : line(step),
      '<span>Baseline → selected critical-path segment duration</span>',
    ].join("");
  }

  function wireInvestigations(container) {
    if (investigationState.wired) return;
    investigationState.wired = true;
    container.addEventListener("change", (event) => {
      if (event.target.matches("[data-inv-sort]")) investigationState.sort = event.target.value;
      else if (event.target.matches("[data-inv-filter]")) investigationState.filter = event.target.value;
      else return;
      renderInvestigations();
    });
    container.addEventListener("click", (event) => {
      if (event.target.closest("[data-inv-toggle]")) {
        investigationState.showAll = !investigationState.showAll;
        renderInvestigations();
      } else if (event.target.closest("[data-inv-expand]")) {
        const details = [...container.querySelectorAll(".inv-details")];
        const open = !details.every((element) => element.open);
        details.forEach((element) => { element.open = open; });
      }
    });
    container.addEventListener("toggle", (event) => {
      const details = event.target;
      if (!details.matches?.(".inv-details")) return;
      if (details.open) investigationState.open.add(details.dataset.key);
      else investigationState.open.delete(details.dataset.key);
      const expand = container.querySelector("[data-inv-expand]");
      if (expand) expand.textContent = [...container.querySelectorAll(".inv-details")].every((element) => element.open) ? "Collapse all details" : "Expand all details";
    }, true);
    container.addEventListener("pointermove", (event) => {
      const tooltip = container.querySelector(".inv-tooltip");
      const rowElement = event.target.closest(".inv-wf-row");
      container.querySelectorAll(".inv-wf-row.active").forEach((element) => {
        if (element !== rowElement) element.classList.remove("active");
      });
      if (!tooltip) return;
      if (!rowElement) {
        tooltip.hidden = true;
        return;
      }
      rowElement.classList.add("active");
      tooltip.innerHTML = investigationStepTooltip(investigationState.cards[Number(rowElement.dataset.card)], rowElement.dataset.step);
      tooltip.hidden = false;
      placeTooltip(tooltip, event, 0);
    });
    container.addEventListener("pointerleave", () => {
      container.querySelector(".inv-tooltip")?.setAttribute("hidden", "");
      container.querySelectorAll(".inv-wf-row.active").forEach((element) => element.classList.remove("active"));
    });
  }

  const noiseMetrics = [
    { key: "durationMinutes", label: "Whole job" },
    { key: "buildMinutes", label: "Build task" },
    { key: "wallMinutes", label: "Repository wall" },
  ];
  const noiseScales = [
    { key: "delta", label: "Minutes from median" },
    { key: "pct", label: "% of median" },
    { key: "absolute", label: "Absolute minutes" },
  ];
  const noiseSorts = [
    { key: "width", label: "Band width", value: (row) => row.width },
    { key: "widthPct", label: "Width % of median", value: (row) => row.widthPct },
    { key: "median", label: "Median", value: (row) => row.band.median },
    { key: "runs", label: "Runs", value: (row) => row.noise.runs },
  ];
  const noiseTop = 20;
  const noiseState = { metric: "durationMinutes", scale: "delta", sort: "width", showAll: false, rows: [], visible: [], wired: false };

  function widestNoiseSegment(noise) {
    return Object.entries(noise.segments)
      .filter(([, band]) => !band.insufficient)
      .map(([repository, band]) => ({ repository, band, width: band.p90 - band.p10 }))
      .sort((left, right) => right.width - left.width)[0] ?? null;
  }

  function noiseTooltip(row) {
    const { noise } = row;
    const bandLine = (label, band, key) => {
      const text = !band || band.insufficient
        ? `<span class="muted">n/a (${band?.runs ?? 0} runs)</span>`
        : `${band.p10.toFixed(1)}-${band.p90.toFixed(1)} min, median ${band.median.toFixed(1)}, width ${(band.p90 - band.p10).toFixed(1)} (${formatPercent(100 * (band.p90 - band.p10) / band.median)})`;
      return `<div>${key === noiseState.metric ? `<b>${label}</b>` : label}: ${text}</div>`;
    };
    const widest = widestNoiseSegment(noise);
    return [
      `<strong>${escapeHtml(noise.jobName)}</strong>`,
      `<span>p10-p90 over the last ${noise.runs} passing runs</span>`,
      bandLine("Whole job", noise.durationMinutes, "durationMinutes"),
      bandLine("Build task", noise.buildMinutes, "buildMinutes"),
      bandLine("Repo wall", noise.wallMinutes, "wallMinutes"),
      widest ? `<div><i class="repo-dot" style="--repo-color: ${repoColor(widest.repository)}"></i>Widest segment ${escapeHtml(widest.repository)}: ${widest.band.p10.toFixed(1)}-${widest.band.p90.toFixed(1)} min</div>` : "",
      '<span>Click to open in Job insights</span>',
    ].join("");
  }

  function wireNoiseBands(container) {
    if (noiseState.wired) return;
    noiseState.wired = true;
    container.addEventListener("change", (event) => {
      const key = event.target.dataset.noise;
      if (!key) return;
      noiseState[key] = event.target.value;
      renderNoiseBands();
    });
    container.addEventListener("click", (event) => {
      if (!event.target.closest("[data-noise-toggle]")) return;
      noiseState.showAll = !noiseState.showAll;
      renderNoiseBands();
    });
    container.addEventListener("pointermove", (event) => {
      const tooltip = container.querySelector(".noise-tooltip");
      const rowElement = event.target.closest(".jobbar-row[data-row]");
      container.querySelectorAll(".jobbar-row.active").forEach((element) => {
        if (element !== rowElement) element.classList.remove("active");
      });
      if (!tooltip) return;
      if (!rowElement) {
        tooltip.hidden = true;
        return;
      }
      rowElement.classList.add("active");
      tooltip.innerHTML = noiseTooltip(noiseState.visible[Number(rowElement.dataset.row)]);
      tooltip.hidden = false;
      placeTooltip(tooltip, event, 0);
    });
    container.addEventListener("pointerleave", () => {
      container.querySelector(".noise-tooltip")?.setAttribute("hidden", "");
      container.querySelectorAll(".jobbar-row.active").forEach((element) => element.classList.remove("active"));
    });
  }

  const compareView = {
    jobs: { filter: "outside", sort: "vsMedian", showAll: false, visible: [] },
    segments: { filter: "changed", group: "repository", showAll: false, visible: [] },
    resources: { sort: "cpu", showAll: false, visible: [] },
    wired: false,
  };
  const compareTop = { jobs: 15, segments: 24, resources: 15 };
  const comparePositions = [
    { key: "above", label: "slower" },
    { key: "within", label: "within noise" },
    { key: "below", label: "faster" },
    { key: "unknown", label: "no band" },
  ];
  const compareOutside = (metric) => ["above", "below"].includes(metric.position);
  const compareJobFilters = [
    { key: "outside", label: "Outside the band", test: (job) => compareOutside(job.duration) },
    { key: "environment", label: "Machine/image changed", test: (job) => job.environment?.changed },
    { key: "above", label: "Slower", test: (job) => job.duration.position === "above" },
    { key: "below", label: "Faster", test: (job) => job.duration.position === "below" },
    { key: "within", label: "Within noise", test: (job) => job.duration.position === "within" },
    { key: "unknown", label: "No band", test: (job) => job.duration.position === "unknown" },
    { key: "all", label: "All jobs", test: () => true },
  ];
  const compareJobSorts = [
    { key: "vsMedian", label: "Change vs median", value: (job) => compareRelative(job.duration)?.selected, diverging: true },
    { key: "delta", label: "Change vs baseline", value: (job) => job.duration.delta, diverging: true },
    { key: "selected", label: "Selected job time", value: (job) => job.duration.selected },
    { key: "name", label: "Job name" },
  ];
  const compareSegmentFilters = [
    { key: "changed", label: "Outside the band or ≥ 2 min vs baseline", test: (segment) => compareOutside(segment) || Math.abs(segment.delta ?? 0) >= 2 },
    { key: "outside", label: "Outside the band", test: (segment) => compareOutside(segment) },
    { key: "all", label: "All critical-path segments", test: () => true },
  ];
  const compareSegmentGroups = [
    { key: "repository", label: "Repository" },
    { key: "job", label: "Job" },
    { key: "none", label: "None" },
  ];
  const compareResourceSorts = [
    { key: "cpu", label: "Repository CPU change", value: (job) => Math.abs(job.resources.repoCpuMinutes.delta ?? 0) },
    { key: "memory", label: "Peak memory change", value: (job) => Math.abs(job.resources.memUsedPeakGB.delta ?? 0) },
    { key: "busy", label: "CPU busy change", value: (job) => Math.abs(job.resources.cpuBusyAvgPct.delta ?? 0) },
    { key: "name", label: "Job name" },
  ];

  // A metric relative to its noise-band median, or to the baseline when the job has no band.
  function compareRelative(metric) {
    if (metric?.selected == null) return null;
    const band = metric.noise;
    const hasBand = band != null && !band.insufficient;
    const center = hasBand ? band.median : metric.baseline;
    if (center == null) return null;
    return {
      against: hasBand ? "median" : "baseline",
      selected: metric.selected - center,
      baseline: metric.baseline == null ? null : metric.baseline - center,
      low: hasBand ? band.p10 - center : null,
      high: hasBand ? band.p90 - center : null,
    };
  }

  function compareScale(values, { minimumSpan = 1, zero = true } = {}) {
    const finite = values.filter((value) => value != null && Number.isFinite(value));
    const rawMin = Math.min(...(zero ? [0] : []), ...finite);
    const rawMax = Math.max(...(zero ? [0] : []), ...finite);
    const safeMin = Number.isFinite(rawMin) ? rawMin : 0;
    const safeMax = Number.isFinite(rawMax) ? rawMax : 1;
    const span = Math.max(minimumSpan, safeMax - safeMin);
    const step = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500].find((candidate) => span / candidate <= 7) ?? 1000;
    const min = Math.floor(safeMin / step + 1e-9) * step;
    let max = Math.ceil(safeMax / step - 1e-9) * step;
    if (max - min < step) max = min + step;
    const fraction = (value) => (Math.min(max, Math.max(min, value)) - min) / (max - min);
    const pct = (value) => `${(fraction(value) * 100).toFixed(3)}%`;
    const ticks = [];
    for (let index = 0; index <= Math.round((max - min) / step); index += 1) ticks.push(min + index * step);
    return { min, max, step, pct, ticks, tickWidth: `${(step / (max - min) * 100).toFixed(3)}%` };
  }

  function compareTickText(value, step, signed = true) {
    const digits = step < 1 ? 1 : 0;
    return signed ? comparisonApi.signedText(value, digits) : value.toFixed(digits);
  }

  function compareAxisTrack(scale, signed = true) {
    return `<div class="jobbar-axis-track">${scale.ticks.map((value) =>
      `<span class="gantt-tick" style="left: ${scale.pct(value)}">${compareTickText(value, scale.step, signed)}</span>`).join("")}</div>`;
  }

  // Shaded p10-p90 band, the band median (or baseline) as zero, a bar to the selected value and a baseline marker.
  function compareDeltaMarks(metric, scale) {
    const relative = compareRelative(metric);
    if (!relative) return '<span class="cmp-na">n/a</span>';
    const { pct } = scale;
    const span = (from, to) => `calc(${pct(to)} - ${pct(from)})`;
    const from = Math.min(0, relative.selected);
    const to = Math.max(0, relative.selected);
    return [
      relative.low == null ? "" : `<span class="cmp-band" style="left: ${pct(relative.low)}; width: ${span(relative.low, relative.high)}"></span>`,
      `<span class="cmp-zero" style="left: ${pct(0)}"></span>`,
      `<span class="cmp-bar cmp-${escapeHtml(metric.position ?? "unknown")}" style="left: ${pct(from)}; width: max(2px, ${span(from, to)})"></span>`,
      relative.baseline == null ? "" : `<span class="cmp-baseline" style="left: ${pct(relative.baseline)}"></span>`,
    ].join("");
  }

  function compareDeltaValues(metrics) {
    return metrics.flatMap((metric) => {
      const relative = compareRelative(metric);
      return relative ? [relative.selected, relative.baseline, relative.low, relative.high] : [];
    });
  }

  function compareValueCell(metric) {
    const relative = compareRelative(metric);
    if (!relative) return '<span class="muted">n/a</span>';
    return `<b class="cmp-text-${escapeHtml(metric.position ?? "unknown")}">${comparisonApi.signedText(relative.selected, 1)}</b>`
      + `<span class="muted">${relative.against === "baseline" ? "vs base · " : ""}${metric.selected.toFixed(1)} min</span>`;
  }

  function compareDeltaLegend(metrics) {
    const positions = new Set(metrics.map((metric) => metric.position ?? "unknown"));
    return [
      ...comparePositions.filter((position) => positions.has(position.key)).map((position) =>
        `<span><i class="cmp-legend-bar cmp-${position.key}"></i>${position.key === "unknown" ? "No band (vs baseline)" : position.label[0].toUpperCase() + position.label.slice(1)}</span>`),
      metrics.some((metric) => metric.noise && !metric.noise.insufficient) ? '<span><i class="cmp-legend-band"></i>p10-p90 noise band</span>' : "",
      '<span><i class="jobbar-legend-median"></i>Band median</span>',
      metrics.some((metric) => metric.baseline != null) ? '<span><i class="cmp-legend-baseline"></i>Baseline build</span>' : "",
    ].join("");
  }

  function compareMetricLines(metric, unit = "min") {
    const relative = compareRelative(metric);
    const band = metric.noise;
    return [
      `<span>Baseline ${metric.baseline == null ? "n/a" : metric.baseline.toFixed(1)} → selected ${metric.selected == null ? "n/a" : metric.selected.toFixed(1)} ${unit} (${comparisonApi.deltaText(metric)} vs baseline)</span>`,
      band && !band.insufficient
        ? `<span>${relative ? `<b>${comparisonApi.signedText(relative.selected, 1, ` ${unit}`)}</b> vs median ${band.median.toFixed(1)}; ` : ""}noise band ${band.p10.toFixed(1)}-${band.p90.toFixed(1)} over ${band.runs} runs</span>`
        : `<span class="muted">No noise band (${band?.runs ?? 0} runs); plotted against the baseline</span>`,
    ].join("");
  }

  // Descending by value with missing values last. Diverging sorts keep the largest magnitudes when truncated.
  function compareOrder(items, sort, limit, name) {
    if (sort.key === "name") return [...items].sort((left, right) => name(left).localeCompare(name(right))).slice(0, limit);
    const value = (item) => sort.value(item);
    const descending = (left, right) => (value(right) ?? Number.NEGATIVE_INFINITY) - (value(left) ?? Number.NEGATIVE_INFINITY) || name(left).localeCompare(name(right));
    let chosen = items;
    if (sort.diverging && items.length > limit) {
      // Like comparisonApi.chartBars: slower items keep up to half of the rows even when faster ones are bigger.
      const byMagnitude = (left, right) => Math.abs(value(right) ?? 0) - Math.abs(value(left) ?? 0);
      const slower = items.filter((item) => (value(item) ?? 0) > 0).sort(byMagnitude);
      const rest = items.filter((item) => !((value(item) ?? 0) > 0)).sort(byMagnitude);
      const slowerCount = Math.min(slower.length, Math.max(limit - rest.length, Math.ceil(limit / 2)));
      chosen = [...slower.slice(0, slowerCount), ...rest.slice(0, limit - slowerCount)];
    }
    return [...chosen].sort((left, right) => {
      const result = descending(left, right);
      return Number.isNaN(result) ? 0 : result;
    }).slice(0, limit);
  }

  function compareSelect(setting, options, current) {
    return `<select data-cmp-set="${setting}">${options.map((option) =>
      `<option value="${option.key}"${option.key === current ? " selected" : ""}>${escapeHtml(option.label)}</option>`).join("")}</select>`;
  }

  function compareToggle(area, total) {
    const top = compareTop[area];
    if (total <= top) return "";
    return `<button type="button" class="link-button" data-cmp-toggle="${area}">${compareView[area].showAll ? `Show top ${top}` : `Show all ${total}`}</button>`;
  }

  function compareDetails(container, html) {
    const open = container.querySelector(".jobbar-table")?.open ? " open" : "";
    return `<details class="jobbar-table"${open}><summary>Table</summary><div class="table-wrap">${html}</div></details>`;
  }

  function renderCompareStrip() {
    const container = document.querySelector("#compare-strip");
    const comparable = currentComparison.jobs.filter((job) => job.comparable);
    const counts = comparePositions
      .map((position) => ({ ...position, count: comparable.filter((job) => (job.duration.position ?? "unknown") === position.key).length }))
      .filter((position) => position.count > 0);
    if (counts.length === 0) {
      container.innerHTML = "";
      return;
    }
    const filter = compareView.jobs.filter;
    container.innerHTML = `<div class="cmp-strip-bar" role="group" aria-label="Jobs by position against their noise band">${counts.map((position) =>
      `<button type="button" class="cmp-strip-segment cmp-${position.key}" data-cmp-filter="${position.key}" aria-pressed="${filter === position.key}"
          style="flex-grow: ${position.count}" title="${position.count} of ${comparable.length} jobs ${position.label}; click to show them below">
          <strong>${position.count}</strong> ${position.label}</button>`).join("")}</div>
      <p class="muted small">Whole-job time of the ${comparable.length} compared jobs against their noise band. Click a segment to list those jobs.</p>`;
  }

  function renderCompareJobs() {
    const container = document.querySelector("#compare-chart");
    const state = compareView.jobs;
    const comparable = currentComparison.jobs.filter((job) => job.comparable);
    const filter = compareJobFilters.find((candidate) => candidate.key === state.filter) ?? compareJobFilters[0];
    const sort = compareJobSorts.find((candidate) => candidate.key === state.sort) ?? compareJobSorts[0];
    const filtered = comparable.filter(filter.test);
    const name = (job) => job.jobName;
    const visible = compareOrder(filtered, sort, state.showAll ? Infinity : compareTop.jobs, name);
    state.visible = visible;
    const filterOptions = compareJobFilters.map((candidate) => ({ key: candidate.key, label: `${candidate.label} (${comparable.filter(candidate.test).length})` }));
    const controls = `<div class="jobbar-controls">
        <label>Show ${compareSelect("jobs.filter", filterOptions, filter.key)}</label>
        <label>Sort by ${compareSelect("jobs.sort", compareJobSorts, sort.key)}</label>
        <div class="legend jobbar-legend">${visible.length ? compareDeltaLegend(visible.map((job) => job.duration)) : ""}</div>
        ${compareToggle("jobs", filtered.length)}
      </div>`;
    if (visible.length === 0) {
      container.innerHTML = `${controls}<p class="muted small">No job is ${escapeHtml(filter.label.toLowerCase())}.</p>`;
      return;
    }
    const scale = compareScale(compareDeltaValues(visible.map((job) => job.duration)));
    const rows = visible.map((job, index) => `<div class="jobbar-row cmp-row" data-row="${index}">
        <span class="jobbar-label" title="${escapeHtml(job.jobName)}">${jobButton(job.jobName)}</span>
        <button type="button" class="jobbar-track cmp-track" data-job="${escapeHtml(job.jobName)}" style="--tick: ${scale.tickWidth}"
          aria-label="${escapeHtml(job.jobName)}: ${escapeHtml(comparisonApi.deltaText(job.duration))} vs baseline; open in Job insights">${compareDeltaMarks(job.duration, scale)}</button>
        <span class="jobbar-value cmp-value">${compareValueCell(job.duration)}${job.environment.changed ? `<span class="badge badge-environment" title="${escapeHtml(environmentComparisonText(job))}">machine/image</span>` : ""}${job.pathChanged ? '<span class="badge" title="The critical path differs from the baseline">path</span>' : ""}</span>
      </div>`).join("");
    const tableRows = compareOrder(filtered, sort, Infinity, name).map((job) => {
      const hasBuild = job.build.selected != null || job.build.baseline != null;
      return [
        ...comparisonRow(job, job.duration),
        hasBuild ? comparisonApi.deltaText(job.build) : "–",
        hasBuild ? bandCell(job.build.noise) : "–",
        hasBuild ? noiseBadge(job.build.position) : "",
      ];
    });
    container.innerHTML = `${controls}
      <div class="jobbars cmp-chart">
        <div class="jobbar-row jobbar-axis"><span></span>${compareAxisTrack(scale)}<span></span></div>
        ${rows}
        <div class="jobbar-row jobbar-axis-label"><span></span><span>Whole-job minutes vs the job's noise-band median</span><span class="cmp-axis-note">vs median · selected time</span></div>
      </div>
      ${compareDetails(container, table(["Job", "Baseline", "Selected", "Delta", "Noise band (median)", "", "Build task delta", "Build task band", ""], tableRows))}
      <div class="chart-tooltip jobbar-tooltip cmp-tooltip" hidden></div>`;
    wireJobButtons(container);
  }

  function compareJobTooltip(job) {
    const build = job.build.selected != null || job.build.baseline != null
      ? `<span>Build task ${comparisonApi.deltaText(job.build)} vs baseline${job.build.position && job.build.position !== "unknown" ? ` · ${noiseBadge(job.build.position)}` : ""}</span>`
      : "";
    const wall = job.wall ? `<span>Repository wall ${job.wall.baseline?.toFixed(1) ?? "n/a"} → ${job.wall.selected?.toFixed(1) ?? "n/a"} min</span>` : "";
    return [
      `<div class="cmp-tooltip-head"><strong>${escapeHtml(job.jobName)}</strong>${noiseBadge(job.duration.position)}</div>`,
      compareMetricLines(job.duration),
      build,
      wall,
      job.pathChanged ? '<span class="tooltip-signal">Critical path differs from the baseline</span>' : "",
      job.environment.changed ? `<span class="tooltip-environment">Machine/image changed: ${escapeHtml(environmentComparisonText(job))}</span>` : "",
      "<span>Click to open in Job insights</span>",
    ].join("");
  }

  function renderCompareSegments() {
    const container = document.querySelector("#compare-segments");
    const state = compareView.segments;
    const comparable = currentComparison.jobs.filter((job) => job.comparable);
    const all = comparable.flatMap((job) => (job.criticalPath ?? []).map((segment) => ({ job, segment })));
    const filter = compareSegmentFilters.find((candidate) => candidate.key === state.filter) ?? compareSegmentFilters[0];
    const group = compareSegmentGroups.find((candidate) => candidate.key === state.group) ?? compareSegmentGroups[0];
    const filtered = all.filter((item) => filter.test(item.segment));
    const value = (item) => compareRelative(item.segment)?.selected;
    const name = (item) => `${item.segment.repository} ${item.job.jobName}`;
    const chosen = compareOrder(filtered, { key: "value", value, diverging: true }, state.showAll ? Infinity : compareTop.segments, name);
    const pathChanges = comparable.filter((job) => job.pathChanged).map((job) => job.jobName);
    const pathNote = pathChanges.length > 0
      ? `<p class="muted small">Critical path changed in ${escapeHtml(pathChanges.join(", "))}.</p>`
      : "";

    const keyOf = (item) => (group.key === "repository" ? item.segment.repository : group.key === "job" ? item.job.jobName : "");
    const groups = new Map();
    for (const item of chosen) {
      if (!groups.has(keyOf(item))) groups.set(keyOf(item), []);
      groups.get(keyOf(item)).push(item);
    }
    const magnitude = (items) => Math.max(...items.map((item) => Math.abs(value(item) ?? 0)));
    const ordered = [...groups.entries()].sort((left, right) => magnitude(right[1]) - magnitude(left[1]));
    const visible = ordered.flatMap(([, items]) => items);
    state.visible = visible;

    const filterOptions = compareSegmentFilters.map((candidate) => ({ key: candidate.key, label: `${candidate.label} (${all.filter((item) => candidate.test(item.segment)).length})` }));
    const controls = `<div class="jobbar-controls">
        <label>Show ${compareSelect("segments.filter", filterOptions, filter.key)}</label>
        <label>Group by ${compareSelect("segments.group", compareSegmentGroups, group.key)}</label>
        <div class="legend jobbar-legend">${visible.length ? compareDeltaLegend(visible.map((item) => item.segment)) : ""}</div>
        ${compareToggle("segments", filtered.length)}
      </div>`;
    if (visible.length === 0) {
      container.innerHTML = all.length === 0
        ? '<p class="muted small">Neither build has repository timelines for the compared jobs.</p>'
        : `${controls}<p class="muted small">No critical-path segment matches “${escapeHtml(filter.label)}”.</p>${pathNote}`;
      wireJobButtons(container);
      return;
    }

    const scale = compareScale(compareDeltaValues(visible.map((item) => item.segment)), { minimumSpan: 0.5 });
    const repoLabel = (repository) => `<i class="repo-dot" style="--repo-color: ${repoColor(repository)}"></i>${escapeHtml(repository)}`;
    let index = 0;
    const rows = ordered.map(([key, items]) => {
      const slower = items.filter((item) => item.segment.position === "above").length;
      const faster = items.filter((item) => item.segment.position === "below").length;
      const counts = [`${items.length} ${items.length === 1 ? "segment" : "segments"}`, slower ? `${slower} slower` : "", faster ? `${faster} faster` : ""].filter(Boolean).join(" · ");
      const header = group.key === "none"
        ? ""
        : `<div class="cmp-group">${group.key === "repository" ? `<strong>${repoLabel(key)}</strong>` : jobButton(key)}
            <span class="muted">${counts}</span>${group.key === "job" && items[0].job.pathChanged ? '<span class="badge">critical path changed</span>' : ""}</div>`;
      return header + items.map((item) => {
        const { job, segment } = item;
        const label = group.key === "repository"
          ? jobButton(job.jobName)
          : group.key === "job" ? repoLabel(segment.repository) : `${repoLabel(segment.repository)} <span class="muted">·</span> ${jobButton(job.jobName)}`;
        const pathOnly = segment.onSelectedPath && segment.onBaselinePath
          ? ""
          : `<span class="badge" title="On the ${segment.onSelectedPath ? "selected" : "baseline"} build's critical path only">${segment.onSelectedPath ? "selected" : "baseline"} path</span>`;
        return `<div class="jobbar-row cmp-row" data-row="${index++}">
            <span class="jobbar-label" title="${escapeHtml(`${segment.repository} · ${job.jobName}`)}">${label}</span>
            <button type="button" class="jobbar-track cmp-track" data-job="${escapeHtml(job.jobName)}" style="--tick: ${scale.tickWidth}"
              aria-label="${escapeHtml(`${segment.repository} in ${job.jobName}: ${comparisonApi.deltaText(segment)} vs baseline; open the job in Job insights`)}">${compareDeltaMarks(segment, scale)}</button>
            <span class="jobbar-value cmp-value">${compareValueCell(segment)}${pathOnly}</span>
          </div>`;
      }).join("");
    }).join("");
    const tableRows = [...filtered]
      .sort((left, right) => Math.abs(right.segment.delta ?? 0) - Math.abs(left.segment.delta ?? 0))
      .map(({ job, segment }) => comparisonRow(job, segment, [
        `${escapeHtml(segment.repository)}${segment.onSelectedPath && segment.onBaselinePath ? "" : ` <span class="muted">(${segment.onSelectedPath ? "selected" : "baseline"} path only)</span>`}`,
      ]));
    container.innerHTML = `${controls}
      <div class="jobbars cmp-chart">
        <div class="jobbar-row jobbar-axis"><span></span>${compareAxisTrack(scale)}<span></span></div>
        ${rows}
        <div class="jobbar-row jobbar-axis-label"><span></span><span>Segment minutes vs the repository's noise-band median in that job</span><span class="cmp-axis-note">vs median · selected time</span></div>
      </div>
      ${pathNote}
      ${compareDetails(container, table(["Job", "Repository", "Baseline", "Selected", "Delta", "Noise band (median)", ""], tableRows))}
      <div class="chart-tooltip jobbar-tooltip cmp-tooltip" hidden></div>`;
    wireJobButtons(container);
  }

  function compareSegmentTooltip({ job, segment }) {
    const path = segment.onSelectedPath && segment.onBaselinePath
      ? "On both builds' critical paths"
      : `Only on the ${segment.onSelectedPath ? "selected" : "baseline"} build's critical path`;
    return [
      `<div class="cmp-tooltip-head"><strong><i class="repo-dot" style="--repo-color: ${repoColor(segment.repository)}"></i>${escapeHtml(segment.repository)}</strong>${noiseBadge(segment.position)}</div>`,
      `<span>${escapeHtml(job.jobName)}</span>`,
      compareMetricLines(segment),
      `<span>${path}${job.pathChanged ? "; the job's critical path changed" : ""}</span>`,
      "<span>Click to open the job in Job insights</span>",
    ].join("");
  }

  // Repository CPU deltas stacked outward from zero, slower (more CPU) to the right.
  function compareCpuStack(resources, scale, threshold) {
    const repos = resources.repos.filter((repo) => repo.cpuMinutes.delta != null && repo.cpuMinutes.delta !== 0);
    const parts = [];
    for (const sign of [1, -1]) {
      const side = repos.filter((repo) => Math.sign(repo.cpuMinutes.delta) === sign)
        .sort((left, right) => Math.abs(right.cpuMinutes.delta) - Math.abs(left.cpuMinutes.delta));
      const shown = side.filter((repo) => Math.abs(repo.cpuMinutes.delta) >= threshold);
      const other = side.filter((repo) => Math.abs(repo.cpuMinutes.delta) < threshold).reduce((total, repo) => total + repo.cpuMinutes.delta, 0);
      let offset = 0;
      for (const [repository, delta] of [...shown.map((repo) => [repo.repository, repo.cpuMinutes.delta]), ...(other ? [["other", other]] : [])]) {
        const from = offset;
        offset += delta;
        const [left, right] = sign > 0 ? [from, offset] : [offset, from];
        parts.push(`<span class="cmp-stack" data-repo="${escapeHtml(repository)}" style="left: ${scale.pct(left)}; width: max(1px, calc(${scale.pct(right)} - ${scale.pct(left)})); --repo-color: ${repository === "other" ? "var(--muted)" : repoColor(repository)}"></span>`);
      }
    }
    const net = resources.repoCpuMinutes.delta;
    return `<span class="cmp-zero" style="left: ${scale.pct(0)}"></span>${parts.join("")}${net == null ? "" : `<span class="cmp-net" style="left: ${scale.pct(net)}"></span>`}`;
  }

  function compareDumbbell(metric, scale, rising) {
    if (metric.selected == null && metric.baseline == null) return '<span class="cmp-na">n/a</span>';
    const marks = [];
    if (metric.selected != null && metric.baseline != null) {
      const left = Math.min(metric.selected, metric.baseline);
      const right = Math.max(metric.selected, metric.baseline);
      const direction = metric.delta > 0 ? rising : metric.delta < 0 ? (rising === "above" ? "below" : rising) : "within";
      marks.push(`<span class="cmp-dumbbell-line cmp-${direction}" style="left: ${scale.pct(left)}; width: calc(${scale.pct(right)} - ${scale.pct(left)})"></span>`);
    }
    if (metric.baseline != null) marks.push(`<span class="cmp-dot cmp-dot-baseline" style="left: ${scale.pct(metric.baseline)}"></span>`);
    if (metric.selected != null) marks.push(`<span class="cmp-dot cmp-dot-selected" style="left: ${scale.pct(metric.selected)}"></span>`);
    return marks.join("");
  }

  function renderCompareResources() {
    const container = document.querySelector("#compare-resources");
    const state = compareView.resources;
    const withResources = currentComparison.jobs.filter((job) => job.comparable && job.resources);
    if (withResources.length === 0) {
      container.innerHTML = '<p class="muted small">No job has resource-monitor data in both builds.</p>';
      return;
    }
    const sort = compareResourceSorts.find((candidate) => candidate.key === state.sort) ?? compareResourceSorts[0];
    const name = (job) => job.jobName;
    const visible = compareOrder(withResources, sort, state.showAll ? Infinity : compareTop.resources, name);
    state.visible = visible;

    const sideSum = (job, sign) => job.resources.repos
      .map((repo) => repo.cpuMinutes.delta ?? 0)
      .filter((delta) => Math.sign(delta) === sign)
      .reduce((total, delta) => total + delta, 0);
    const cpuScale = compareScale(visible.flatMap((job) => [sideSum(job, 1), sideSum(job, -1), job.resources.repoCpuMinutes.delta]), { minimumSpan: 1 });
    const threshold = Math.max(0.1, 0.015 * (cpuScale.max - cpuScale.min));
    const levels = (key) => visible.flatMap((job) => [job.resources[key].baseline, job.resources[key].selected]);
    const memoryScale = compareScale(levels("memUsedPeakGB"), { minimumSpan: 1, zero: false });
    const busyScale = compareScale(levels("cpuBusyAvgPct"), { minimumSpan: 10, zero: false });

    const shownRepos = new Set();
    let hasOther = false;
    for (const job of visible) {
      for (const repo of job.resources.repos) {
        if (repo.cpuMinutes.delta == null || repo.cpuMinutes.delta === 0) continue;
        if (Math.abs(repo.cpuMinutes.delta) >= threshold) shownRepos.add(repo.repository);
        else hasOther = true;
      }
    }
    const legend = [
      ...[...shownRepos].sort().map((repository) => `<span><i class="repo-dot" style="--repo-color: ${repoColor(repository)}"></i>${escapeHtml(repository)}</span>`),
      hasOther ? `<span><i class="repo-dot" style="--repo-color: var(--muted)"></i>Other (&lt; ${threshold.toFixed(1)} min each)</span>` : "",
      '<span><i class="cmp-legend-net"></i>Net change</span>',
      '<span><i class="cmp-legend-dumbbell"></i>Baseline → selected</span>',
    ].join("");
    const signedCell = (metric, digits, unit) => metric.delta == null
      ? '<span class="muted">n/a</span>'
      : `<span class="${metric.delta > 0 ? "cmp-text-above" : metric.delta < 0 ? "cmp-text-below" : "muted"}">${comparisonApi.signedText(metric.delta, digits)}</span>${unit}`;

    const rows = visible.map((job, index) => {
      const { resources } = job;
      return `<div class="cmp-res-row" data-row="${index}">
          <span class="jobbar-label" title="${escapeHtml(job.jobName)}">${jobButton(job.jobName)}</span>
          <button type="button" class="jobbar-track cmp-track" data-job="${escapeHtml(job.jobName)}" style="--tick: ${cpuScale.tickWidth}"
            aria-label="${escapeHtml(job.jobName)}: repository CPU ${escapeHtml(comparisonApi.deltaText(resources.repoCpuMinutes))} min; open in Job insights">${compareCpuStack(resources, cpuScale, threshold)}</button>
          <span class="cmp-res-value">${signedCell(resources.repoCpuMinutes, 1, "")}</span>
          <span class="jobbar-track cmp-track cmp-res-secondary" style="--tick: ${memoryScale.tickWidth}">${compareDumbbell(resources.memUsedPeakGB, memoryScale, "above")}</span>
          <span class="cmp-res-value cmp-res-secondary">${signedCell(resources.memUsedPeakGB, 2, "")}</span>
          <span class="jobbar-track cmp-track cmp-res-secondary" style="--tick: ${busyScale.tickWidth}">${compareDumbbell(resources.cpuBusyAvgPct, busyScale, "neutral")}</span>
          <span class="cmp-res-value cmp-res-secondary">${signedCell(resources.cpuBusyAvgPct, 1, "")}</span>
        </div>`;
    }).join("");

    const arrow = (metric, digits = 1) =>
      `${metric.baseline == null ? "n/a" : metric.baseline.toFixed(digits)} → ${metric.selected == null ? "n/a" : metric.selected.toFixed(digits)}`;
    const tableRows = compareOrder(withResources, sort, Infinity, name).map((job) => {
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
    });

    container.innerHTML = `<div class="jobbar-controls">
        <label>Sort by ${compareSelect("resources.sort", compareResourceSorts, sort.key)}</label>
        <div class="legend jobbar-legend">${legend}</div>
        ${compareToggle("resources", withResources.length)}
      </div>
      <div class="jobbars cmp-res">
        <div class="cmp-res-row cmp-res-head">
          <span></span><span>Repository CPU change (min), by repository</span><span></span>
          <span class="cmp-res-secondary">Peak memory (GB)</span><span class="cmp-res-secondary"></span>
          <span class="cmp-res-secondary">CPU busy (%)</span><span class="cmp-res-secondary"></span>
        </div>
        <div class="cmp-res-row jobbar-axis">
          <span></span>${compareAxisTrack(cpuScale)}<span></span>
          <span class="cmp-res-secondary">${compareAxisTrack(memoryScale, false)}</span><span class="cmp-res-secondary"></span>
          <span class="cmp-res-secondary">${compareAxisTrack(busyScale, false)}</span><span class="cmp-res-secondary"></span>
        </div>
        ${rows}
      </div>
      ${compareDetails(container, table(["Job", "Peak memory GB", "CPU busy %", "Repository CPU min", "Underused critical path min", "Largest repository CPU changes (min)"], tableRows))}
      <div class="chart-tooltip jobbar-tooltip cmp-tooltip" hidden></div>`;
    wireJobButtons(container);
  }

  function compareResourceTooltip(job, hoveredRepo) {
    const { resources } = job;
    const line = (label, metric, digits, unit) =>
      `<span>${label} ${metric.baseline == null ? "n/a" : metric.baseline.toFixed(digits)} → ${metric.selected == null ? "n/a" : metric.selected.toFixed(digits)}${unit} (${comparisonApi.signedText(metric.delta, digits)})</span>`;
    const repos = resources.repos.filter((repo) => repo.cpuMinutes.delta != null && repo.cpuMinutes.delta !== 0);
    const top = repos.slice(0, 6);
    const hovered = hoveredRepo && hoveredRepo !== "other" && !top.some((repo) => repo.repository === hoveredRepo)
      ? repos.filter((repo) => repo.repository === hoveredRepo)
      : [];
    const repoLines = [...top, ...hovered].map((repo) => {
      const text = `<i class="repo-dot" style="--repo-color: ${repoColor(repo.repository)}"></i>${escapeHtml(repo.repository)} ${comparisonApi.signedText(repo.cpuMinutes.delta, 2)} min <span class="muted">(${repo.cpuMinutes.baseline?.toFixed(1) ?? "n/a"} → ${repo.cpuMinutes.selected?.toFixed(1) ?? "n/a"})</span>`;
      return `<div>${repo.repository === hoveredRepo ? `<b>${text}</b>` : text}</div>`;
    }).join("");
    return [
      `<strong>${escapeHtml(job.jobName)}</strong>`,
      line("Repository CPU", resources.repoCpuMinutes, 1, " min"),
      repoLines || '<span class="muted">No repository CPU changes</span>',
      repos.length > top.length + hovered.length ? `<span class="muted">${repos.length - top.length - hovered.length} more repositories${hoveredRepo === "other" ? " (hovered: other)" : ""}</span>` : "",
      line("Peak memory", resources.memUsedPeakGB, 2, " GB"),
      line("CPU busy", resources.cpuBusyAvgPct, 1, "%"),
      line("Underused critical path", resources.underusedMinutes, 1, " min"),
      `<span class="muted">CPU measure: ${escapeHtml(resources.cpuMeasure)}${resources.sameSchema ? "" : "; resource schemas differ"}</span>`,
      "<span>Click to open in Job insights</span>",
    ].join("");
  }

  function wireCompareCharts() {
    if (compareView.wired) return;
    compareView.wired = true;
    const areas = [
      { key: "jobs", root: document.querySelector("#compare-chart"), render: renderCompareJobs, tooltip: (item) => compareJobTooltip(item) },
      { key: "segments", root: document.querySelector("#compare-segments"), render: renderCompareSegments, tooltip: (item) => compareSegmentTooltip(item) },
      { key: "resources", root: document.querySelector("#compare-resources"), render: renderCompareResources, tooltip: (item, target) => compareResourceTooltip(item, target.closest("[data-repo]")?.dataset.repo) },
    ];
    for (const area of areas) {
      const { root } = area;
      root.addEventListener("change", (event) => {
        const setting = event.target.dataset?.cmpSet;
        if (!setting) return;
        const [key, field] = setting.split(".");
        compareView[key][field] = event.target.value;
        area.render();
        if (key === "jobs") renderCompareStrip();
      });
      root.addEventListener("click", (event) => {
        if (!event.target.closest(`[data-cmp-toggle="${area.key}"]`)) return;
        compareView[area.key].showAll = !compareView[area.key].showAll;
        area.render();
      });
      root.addEventListener("pointermove", (event) => {
        const tooltip = root.querySelector(".cmp-tooltip");
        if (!tooltip) return;
        const rowElement = event.target.closest("[data-row]");
        root.querySelectorAll(".active[data-row]").forEach((element) => {
          if (element !== rowElement) element.classList.remove("active");
        });
        const item = rowElement ? compareView[area.key].visible[Number(rowElement.dataset.row)] : null;
        if (!item) {
          tooltip.hidden = true;
          return;
        }
        rowElement.classList.add("active");
        tooltip.innerHTML = area.tooltip(item, event.target);
        tooltip.hidden = false;
        placeTooltip(tooltip, event, 0);
      });
      root.addEventListener("pointerleave", () => {
        root.querySelector(".cmp-tooltip")?.setAttribute("hidden", "");
        root.querySelectorAll(".active[data-row]").forEach((element) => element.classList.remove("active"));
      });
    }
    document.querySelector("#compare-strip").addEventListener("click", (event) => {
      const segment = event.target.closest("[data-cmp-filter]");
      if (!segment) return;
      const filter = segment.dataset.cmpFilter;
      compareView.jobs.filter = compareView.jobs.filter === filter ? "outside" : filter;
      compareView.jobs.showAll = false;
      renderCompareStrip();
      renderCompareJobs();
    });
  }

  function renderAll(range) {
    Object.assign(view, range);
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

  let rangeRefresh = 0;
  async function refreshAll() {
    const token = ++rangeRefresh;
    return withLoadingScreen("range-refresh", "Updating dashboard range…", async () => {
      if (!await ensureRangeMonths("range") || token !== rangeRefresh) return false;
      const range = computeRange();
      if (!await ensureDetails(rangeBuildIds(range), "range") || token !== rangeRefresh) return false;
      renderAll(range);
      return true;
    });
  }

  let comparisonRefresh = 0;
  async function refreshComparison() {
    if (!comparisonApi || data.months.length === 0) return false;
    const token = ++comparisonRefresh;
    return withLoadingScreen("comparison-refresh", "Updating build comparison…", async () => {
      const selected = data.builds.find((build) => String(build.buildId) === compareSelected.value);
      const baseline = data.builds.find((build) => String(build.buildId) === compareBaseline.value);
      if (!selected || !baseline) return false;
      // Each job's noise band covers its passing runs up to the baseline, excluding the selected build.
      const jobNames = new Set([...selected.jobs, ...baseline.jobs].map((job) => job.jobName));
      const history = [{ before: baseline.finishTime, excludeBuildId: selected.buildId, count: comparisonApi.NOISE_RUNS }];
      if (!await ensureHistory(jobNames, history, "comparison") || token !== comparisonRefresh) return false;
      const ids = comparisonApi.comparisonBuildIds(selected, baseline, data.builds);
      if (!await ensureDetails(ids, "comparison") || token !== comparisonRefresh) return false;
      renderComparison();
      return true;
    });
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

  // Controls that re-render part of the page wait for the first range render.
  const ready = () => view.inRange != null;
  jobSelect.addEventListener("change", () => {
    if (!ready()) return;
    renderChart();
    renderResources();
    renderSelectedJobPath();
    updateSelectionUrl();
  });
  resourceBuildSelect.addEventListener("change", () => {
    preferredBuildId = resourceBuildSelect.value;
    if (!ready()) return;
    renderResources();
    renderSelectedJobPath();
    updateSelectionUrl();
  });
  resourceRangeBuildSelect.addEventListener("change", () => {
    preferredResourceBuildId = resourceRangeBuildSelect.value;
    if (!ready()) return;
    renderResources();
    updateResourceRangeUrl();
  });
  metricSelect.addEventListener("change", () => {
    if (ready()) renderChart();
  });
  rangeSelect.addEventListener("change", async () => {
    const url = new URL(globalThis.location.href);
    url.searchParams.set("days", rangeSelect.value);
    globalThis.history.replaceState(null, "", url);
    if (await refreshAll()) {
      updateSelectionUrl();
      updateResourceRangeUrl();
    }
  });
  compareSelected.addEventListener("change", () => changeCompareBuild(compareSelected));
  compareBaseline.addEventListener("change", () => changeCompareBuild(compareBaseline));
  compareCopy.addEventListener("click", copyComparisonMarkdown);
  if (!comparisonApi) compareCopy.disabled = true;
  initializeMetricHelp();
  activateTab(defaultTab, false);
  const initialRender = refreshAll();
  const initialComparison = withLoadingScreen("comparison-init", "Loading comparison data…", async () => {
    const initialized = await initializeCompareSelectors();
    if (initialized) await refreshComparison();
  });
  const rendered = await initialRender;
  endBlockingLoad("initial");
  if (requestedBuild && rendered) updateSelectionUrl();
  await initialComparison;
})();

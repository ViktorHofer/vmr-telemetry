(() => {
  const data = globalThis.vmrBuildTimeData;
  const jobSelect = document.querySelector("#job-select");
  const metricSelect = document.querySelector("#metric-select");
  const rangeSelect = document.querySelector("#range-select");
  const chart = document.querySelector("#trend-chart");
  const chartTooltip = document.querySelector("#chart-tooltip");
  const stats = document.querySelector("#job-stats");
  const investigations = document.querySelector("#investigations");
  const signalByKey = new Map(
    data.signals.map((signal) => [`${signal.buildId}|${signal.jobName}`, signal]),
  );
  const recommendationLabels = {
    "pipeline-tasks": "Check non-Build tasks",
    "transient-skip": "Transient, skip",
    "await-next-run": "Await next run",
    "machine-wide": "Machine-wide, no repo blame",
    "inner-binlog": "Inner binlog analysis",
    "root-binlog-review": "Root binlog review",
  };

  const jobs = [...new Set(
    data.builds.flatMap((build) => build.jobs.map((job) => job.jobName)),
  )].sort();

  const parameters = new URLSearchParams(globalThis.location.search);
  const requestedJob = parameters.get("job");
  const requestedMetric = parameters.get("metric");
  const requestedDays = parameters.get("days");
  const defaultJob = requestedJob && jobs.includes(requestedJob)
    ? requestedJob
    : jobs.includes("Windows_x64")
      ? "Windows_x64"
      : jobs[0];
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

    const repoStats = new Map();
    const parallelRows = [];
    for (const [jobName, runs] of runsByJob) {
      const timelines = runs.map((job) => job.repoTimeline).filter(Boolean);
      if (timelines.length === 0) continue;
      const pathMinutesByRepo = new Map();
      for (const timeline of timelines) {
        const durations = new Map(timeline.repos.map((repo) => [repo.repository, repo.durationMinutes]));
        for (const repository of timeline.criticalPath) {
          if (!pathMinutesByRepo.has(repository)) pathMinutesByRepo.set(repository, []);
          pathMinutesByRepo.get(repository).push(durations.get(repository) ?? 0);
        }
      }
      for (const [repository, values] of pathMinutesByRepo) {
        if (!repoStats.has(repository)) repoStats.set(repository, { jobs: 0, total: 0, max: 0 });
        const statsForRepo = repoStats.get(repository);
        const jobMedian = median(values);
        statsForRepo.jobs += 1;
        statsForRepo.total += jobMedian;
        statsForRepo.max = Math.max(statsForRepo.max, jobMedian);
      }

      const latest = timelines.at(-1);
      const latestDurations = new Map(latest.repos.map((repo) => [repo.repository, repo.durationMinutes]));
      parallelRows.push({
        jobName,
        wall: median(timelines.map((timeline) => timeline.wallMinutes)),
        repoTotal: median(timelines.map((timeline) =>
          timeline.repos.reduce((sum, repo) => sum + repo.durationMinutes, 0))),
        repoCount: latest.repos.length,
        chain: latest.criticalPath
          .map((repository) => `${repository} ${(latestDurations.get(repository) ?? 0).toFixed(0)}`)
          .join(" > "),
      });
    }

    document.querySelector("#critical-repos").innerHTML = table(
      ["Repository", "Jobs on path", "Path minutes (sum of job medians)", "Longest job median"],
      [...repoStats.entries()]
        .sort((left, right) => right[1].total - left[1].total)
        .slice(0, 12)
        .map(([repository, value]) => [
          escapeHtml(repository),
          value.jobs,
          minutes(value.total),
          minutes(value.max),
        ]),
    );

    document.querySelector("#parallelism").innerHTML = table(
      ["Job", "Repo wall", "Repo minutes", "Parallelism", "Latest critical path (minutes)"],
      parallelRows
        .sort((left, right) => right.wall - left.wall)
        .slice(0, 12)
        .map((row) => [
          jobButton(row.jobName),
          minutes(row.wall),
          `${minutes(row.repoTotal)} / ${row.repoCount} repos`,
          `${(row.repoTotal / row.wall).toFixed(2)}x`,
          `<span class="chain">${escapeHtml(row.chain)}</span>`,
        ]),
    );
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
        return [
          formatDate(signal.finishTime),
          `${jobButton(signal.jobName)} <span class="muted">${signal.buildId}${investigated.has(`${signal.buildId}|${signal.jobName}`) ? " / investigated" : ""}</span>`,
          `<span class="impact">${signed1(signal.impactMinutes)}</span>`,
          signal.buildImpactMinutes == null ? "n/a" : signed1(signal.buildImpactMinutes),
          badge(signal.persistence ?? "n/a"),
          pattern,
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
        renderChart();
        document.querySelector(".chart-panel").scrollIntoView({ behavior: "smooth" });
      });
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
    renderOpportunities();
    renderSignalTriage();
    renderInvestigations();
    wireJobButtons(document.querySelector("#longest-jobs"));
    wireJobButtons(document.querySelector("#parallelism"));
    wireJobButtons(document.querySelector("#signals"));
  }

  jobSelect.addEventListener("change", renderChart);
  metricSelect.addEventListener("change", renderChart);
  rangeSelect.addEventListener("change", () => {
    const url = new URL(globalThis.location.href);
    url.searchParams.set("days", rangeSelect.value);
    globalThis.history.replaceState(null, "", url);
    renderAll();
  });
  renderAll();
})();

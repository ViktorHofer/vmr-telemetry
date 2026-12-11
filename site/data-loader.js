// Loads the sharded VMR telemetry store for the dashboard (globalThis.vmrTelemetry) and Node tools.
//
// pipelines.json                             registry of pipelines, their branches and data directories
// <data>/index.json                          manifest: pipeline, job names and one entry per month
// <data>/builds/YYYY/MM/index.json           the month's build and job summaries plus its machine/image
//                                            environment table
// <data>/builds/YYYY/MM/signals.json         variance signals of the month's builds
// <data>/builds/YYYY/MM/investigations.json  retained regression investigations of the month's builds
// <data>/builds/YYYY/MM/<id>.json            per-build job details (tasks, repoTimeline, resourceUsage, ...)
//
// A build belongs to the month (UTC) it was queued in. Only the manifest is loaded up front: months
// and build details are fetched on demand and merged into store.data, whose arrays are updated in
// place. Once its details are loaded, a build has the same shape as a collector build record.
(function (root, factory) {
  const api = factory();
  root.vmrTelemetry = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(globalThis, () => {
  const INDEX_SCHEMA_VERSION = 2;
  const DETAIL_SCHEMA_VERSION = 1;
  const TICKS_PER_SECOND = 10_000_000;
  const DETAIL_CONCURRENCY = 6;
  const MONTH_CONCURRENCY = 3;

  function checkSchema(document, name, version) {
    if (document?.schemaVersion !== version) {
      throw new Error(`${name} has schema version ${document?.schemaVersion ?? "none"}; this dashboard reads version ${version}.`);
    }
  }

  // Accepts ISO strings, Dates and epoch milliseconds.
  function time(value) {
    return value == null ? null : new Date(value).getTime();
  }

  // The store-wide build order, as written by the collector: by finish time, then build ID.
  function compareBuilds(left, right) {
    return time(left.finishTime) - time(right.finishTime) ||
      (left.finishTime < right.finishTime ? -1 : left.finishTime > right.finishTime ? 1 : 0) ||
      Number(left.buildId) - Number(right.buildId);
  }

  function replaceItems(target, items) {
    target.length = 0;
    for (const item of items) target.push(item);
  }

  // Runs `load` for each item with bounded concurrency, reporting progress.
  async function runQueue(items, concurrency, load, onProgress) {
    const queue = [...items];
    const total = queue.length;
    if (total === 0) return;
    let done = 0;
    onProgress?.(done, total);
    const worker = async () => {
      while (queue.length > 0) {
        await load(queue.shift());
        done += 1;
        onProgress?.(done, total);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, total) }, worker));
  }

  // Ticks since the epoch exceed Number.MAX_SAFE_INTEGER, so times are kept as whole seconds plus
  // 100 ns ticks within the second to reproduce the collector's 7-digit timestamps exactly.
  function splitTime(value) {
    const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,7}))?(Z|[+-]\d{2}:\d{2})$/.exec(value ?? "");
    if (!match) throw new Error(`Unexpected timestamp ${value}.`);
    const milliseconds = Date.parse(`${match[1]}${match[3]}`);
    if (Number.isNaN(milliseconds)) throw new Error(`Unexpected timestamp ${value}.`);
    return { seconds: milliseconds / 1000, ticks: Number((match[2] ?? "").padEnd(7, "0")) };
  }

  function formatTime(seconds, ticks) {
    const carry = Math.floor(ticks / TICKS_PER_SECOND);
    const fraction = ticks - carry * TICKS_PER_SECOND;
    return `${new Date((seconds + carry) * 1000).toISOString().slice(0, 19)}.${String(fraction).padStart(7, "0")}+00:00`;
  }

  // Resolves each job's environment index in a month index to the shared fingerprint object (cpuModel,
  // processArch, cpuLimitCores, image, container), which comparison.js reads until resourceUsage is loaded.
  function decodeIndex(index, name = "index.json") {
    checkSchema(index, name, INDEX_SCHEMA_VERSION);
    const environments = index.environments ?? [];
    for (const build of index.builds) {
      for (const job of build.jobs) {
        if (typeof job.environment === "number") {
          job.environment = environments[job.environment] ?? undefined;
        }
      }
    }
    return index;
  }

  // Merges one build's detail document into its index build object.
  function applyBuildDetail(build, detail) {
    checkSchema(detail, `Build ${build.buildId} details`, DETAIL_SCHEMA_VERSION);
    if (String(detail.buildId) !== String(build.buildId)) {
      throw new Error(`Detail file ${build.detail} holds build ${detail.buildId}, not ${build.buildId}.`);
    }
    const detailJobs = new Map(detail.jobs.map((job) => [job.jobName, job]));
    for (const job of build.jobs) {
      const entry = detailJobs.get(job.jobName);
      if (!entry) throw new Error(`Build ${build.buildId} has no details for job ${job.jobName}.`);
      const start = splitTime(job.startTime);
      job.tasks = entry.tasks.map(([nameIndex, result, offset, duration, durationMinutes]) => {
        const startTicks = start.ticks + offset;
        return {
          name: detail.taskNames[nameIndex],
          result,
          startTime: formatTime(start.seconds, startTicks),
          finishTime: formatTime(start.seconds, startTicks + duration),
          durationMinutes,
        };
      });
      for (const [key, value] of Object.entries(entry)) {
        if (key !== "jobName" && key !== "tasks") job[key] = value;
      }
    }
    return build;
  }

  function pipelineUrls(pipeline) {
    const project = `https://dev.azure.com/${encodeURIComponent(pipeline.organization)}/${encodeURIComponent(pipeline.project)}`;
    return {
      summary: `${project}/_build?definitionId=${pipeline.definitionId}&_a=summary`,
      results: `${project}/_build/results?buildId=`,
    };
  }

  // Tracks the loaded months and build details and loads missing ones with bounded concurrency.
  // `fetchMonth(entry)` returns (a promise of) { index, signals, investigations } for a manifest month
  // entry; `fetchDetail(build)` returns (a promise of) the parsed detail document for a build.
  function createStore({ manifest, registry = null, pipeline = null, branch = null, fetchMonth, fetchDetail }) {
    checkSchema(manifest, "index.json", INDEX_SCHEMA_VERSION);
    const months = manifest.months ?? [];
    const data = {
      generatedAt: manifest.generatedAt,
      pipeline: manifest.pipeline,
      jobs: manifest.jobs ?? [],
      months,
      builds: [],
      signals: [],
      investigations: [],
    };
    const monthsByKey = new Map(months.map((entry) => [entry.month, entry]));
    const monthContents = new Map();
    const pendingMonths = new Map();
    const buildsById = new Map();
    const loaded = new Set();
    const pending = new Map();
    let revision = 0;

    function addMonth(entry, { index, signals, investigations }) {
      const name = `${entry.path}/index.json`;
      decodeIndex(index, name);
      if (index.month !== entry.month) throw new Error(`${name} holds month ${index.month}, not ${entry.month}.`);
      if (!Array.isArray(signals) || !Array.isArray(investigations)) {
        throw new Error(`The signals or investigations of ${entry.month} are not arrays.`);
      }
      monthContents.set(entry.month, { builds: index.builds, signals, investigations });
      for (const build of index.builds) buildsById.set(String(build.buildId), build);
      const contents = months.filter((month) => monthContents.has(month.month)).map((month) => monthContents.get(month.month));
      replaceItems(data.builds, contents.flatMap((content) => content.builds).sort(compareBuilds));
      replaceItems(data.signals, contents.flatMap((content) => content.signals));
      replaceItems(data.investigations, contents.flatMap((content) => content.investigations));
      revision += 1;
    }

    function monthEntries(keys) {
      return [...new Set([...keys].map((key) => typeof key === "string" ? key : key?.month))]
        .map((key) => monthsByKey.get(key))
        .filter((entry) => entry && !monthContents.has(entry.month));
    }

    function loadMonth(entry) {
      if (monthContents.has(entry.month)) return Promise.resolve();
      if (!pendingMonths.has(entry.month)) {
        pendingMonths.set(entry.month, Promise.resolve()
          .then(() => fetchMonth(entry))
          .then((content) => addMonth(entry, content))
          .finally(() => pendingMonths.delete(entry.month)));
      }
      return pendingMonths.get(entry.month);
    }

    // Loads the given months (keys such as "2026-09" or manifest entries).
    async function ensureMonths(keys, onProgress = null) {
      await runQueue(monthEntries(keys), MONTH_CONCURRENCY, loadMonth, onProgress);
    }

    // For synchronous `fetchMonth` implementations (Node tools).
    function ensureMonthsSync(keys) {
      for (const entry of monthEntries(keys)) {
        const content = fetchMonth(entry);
        if (typeof content?.then === "function") throw new Error("ensureMonthsSync needs a synchronous fetchMonth.");
        addMonth(entry, content);
      }
    }

    // Months with builds that finished at or after `since` (all months when null).
    function monthsSince(since) {
      const limit = time(since);
      return months.filter((entry) => limit == null || time(entry.lastFinish) >= limit);
    }

    // Months whose build ID range holds any of the given IDs.
    function monthsForBuildIds(ids) {
      const numbers = [...ids].map(Number).filter(Number.isFinite);
      return months.filter((entry) => numbers.some((id) => id >= entry.minBuildId && id <= entry.maxBuildId));
    }

    // The latest month not loaded yet with a build that finished at or before `before` (any when null),
    // for extending run history backwards.
    function previousMonth(before = null) {
      const limit = time(before);
      return months.filter((entry) => !monthContents.has(entry.month) && (limit == null || time(entry.firstFinish) <= limit)).at(-1) ?? null;
    }

    // The latest finish time, capped at `before`, that a build of an unloaded month could have (null
    // when no unloaded month holds a build that finished by `before`). Loaded builds that finished after
    // it and by `before` are complete, whatever other months load concurrently.
    function unloadedThrough(before = null) {
      const limit = time(before);
      let latest = null;
      for (const entry of months) {
        if (monthContents.has(entry.month) || (limit != null && time(entry.firstFinish) > limit)) continue;
        const bound = limit == null ? time(entry.lastFinish) : Math.min(time(entry.lastFinish), limit);
        if (latest == null || bound > latest) latest = bound;
      }
      return latest;
    }

    function latestFinish() {
      return months.reduce((latest, entry) => !latest || time(entry.lastFinish) > time(latest) ? entry.lastFinish : latest, null);
    }

    function loadDetail(build) {
      const key = String(build.buildId);
      if (loaded.has(key)) return Promise.resolve();
      if (!pending.has(key)) {
        pending.set(key, Promise.resolve()
          .then(() => fetchDetail(build))
          .then((detail) => {
            applyBuildDetail(build, detail);
            loaded.add(key);
          })
          .finally(() => pending.delete(key)));
      }
      return pending.get(key);
    }

    // Builds of loaded months only: load the months that hold the IDs first.
    function missing(ids) {
      return [...new Set([...ids].map(String))]
        .map((id) => buildsById.get(id))
        .filter((build) => build && !loaded.has(String(build.buildId)));
    }

    async function ensureDetails(ids, onProgress = null) {
      await runQueue(missing(ids), DETAIL_CONCURRENCY, loadDetail, onProgress);
    }

    // For synchronous `fetchDetail` implementations (Node tools).
    function ensureDetailsSync(ids) {
      for (const build of missing(ids)) {
        const detail = fetchDetail(build);
        if (typeof detail?.then === "function") throw new Error("ensureDetailsSync needs a synchronous fetchDetail.");
        applyBuildDetail(build, detail);
        loaded.add(String(build.buildId));
      }
    }

    return {
      data,
      registry,
      pipeline,
      branch,
      urls: pipelineUrls(pipeline ?? data.pipeline),
      ensureMonths,
      ensureMonthsSync,
      monthsSince,
      monthsForBuildIds,
      previousMonth,
      unloadedThrough,
      latestFinish,
      isMonthLoaded: (key) => monthContents.has(key),
      monthBuilds: (key) => monthContents.get(key)?.builds ?? [],
      // Increments whenever a month is added to data, so views can rebuild derived lookups.
      get revision() {
        return revision;
      },
      ensureDetails,
      ensureDetailsSync,
      hasDetails: (buildId) => loaded.has(String(buildId)),
    };
  }

  async function fetchJson(url) {
    let response;
    try {
      response = await fetch(url, { cache: "no-cache" });
    } catch (error) {
      throw new Error(`Could not load ${url}: ${error.message}`);
    }
    if (!response.ok) {
      throw Object.assign(new Error(`Could not load ${url}: HTTP ${response.status}.`), { status: response.status });
    }
    return response.json();
  }

  // Browser entry point, step 1: reads the registry and picks the pipeline and branch. `pipeline`
  // defaults to the registry's defaultPipeline and `branch` (a name or ref) to the pipeline's
  // defaultBranch. An unknown branch resolves to null so that the caller can still offer the others.
  async function resolve({ pipeline: requestedPipeline = null, branch: requestedBranch = null, registryUrl = "pipelines.json" } = {}) {
    if (globalThis.location?.protocol === "file:") {
      throw new Error("Browsers do not let file:// pages load the telemetry data. Serve the dashboard over HTTP with `dotnet tools/serve.cs` and open it from http://localhost.");
    }
    const registryLocation = new URL(registryUrl, globalThis.location.href);
    const registry = await fetchJson(registryLocation);
    const id = requestedPipeline || registry.defaultPipeline;
    const pipeline = registry.pipelines.find((entry) => entry.id === id);
    if (!pipeline) {
      throw new Error(`Unknown pipeline "${id}". Available pipelines: ${registry.pipelines.map((entry) => entry.id).join(", ")}.`);
    }
    const branches = pipeline.branches ?? [];
    const branchName = requestedBranch || pipeline.defaultBranch;
    const branch = branches.find((entry) => entry.name === branchName || `refs/heads/${entry.name}` === branchName) ?? null;
    return { registry, registryLocation, pipeline, branches, branch, branchName };
  }

  // Browser entry point, step 2: loads the selected branch's manifest. Months load on demand.
  async function loadSelection({ registry, registryLocation, pipeline, branches, branch, branchName }) {
    if (!branch) {
      throw new Error(`Unknown branch "${branchName}". Available branches: ${branches.map((entry) => entry.name).join(", ")}.`);
    }
    const base = new URL(`${branch.dataPath.replace(/\/+$/, "")}/`, registryLocation);
    let manifest;
    try {
      manifest = await fetchJson(new URL("index.json", base));
    } catch (error) {
      if (error.status === 404) throw new Error(`No telemetry has been collected for ${branch.name} yet.`);
      throw error;
    }
    return createStore({
      manifest,
      registry,
      pipeline,
      branch,
      fetchMonth: async (entry) => {
        const [index, signals, investigations] = await Promise.all(["index.json", "signals.json", "investigations.json"]
          .map((name) => fetchJson(new URL(`${entry.path}/${name}`, base))));
        return { index, signals, investigations };
      },
      fetchDetail: (build) => fetchJson(new URL(build.detail, base)),
    });
  }

  async function load(options = {}) {
    return loadSelection(await resolve(options));
  }

  // Node entry point: reads a data directory synchronously with all of its months, for comparison.js.
  function loadDirectorySync(directory) {
    const fs = require("fs");
    const path = require("path");
    const read = (name) => JSON.parse(fs.readFileSync(path.join(directory, name), "utf8").replace(/^\uFEFF/, ""));
    const store = createStore({
      manifest: read("index.json"),
      fetchMonth: (entry) => ({
        index: read(`${entry.path}/index.json`),
        signals: read(`${entry.path}/signals.json`),
        investigations: read(`${entry.path}/investigations.json`),
      }),
      fetchDetail: (build) => read(build.detail),
    });
    store.ensureMonthsSync(store.data.months);
    return store;
  }

  return {
    INDEX_SCHEMA_VERSION,
    DETAIL_SCHEMA_VERSION,
    decodeIndex,
    applyBuildDetail,
    createStore,
    pipelineUrls,
    resolve,
    loadSelection,
    load,
    loadDirectorySync,
  };
});

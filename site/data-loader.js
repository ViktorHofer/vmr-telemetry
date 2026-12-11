// Loads the split VMR telemetry store for the dashboard (globalThis.vmrTelemetry) and Node tools.
//
// pipelines.json                      registry of pipelines, their branches and data directories
// <data>/index.json                   build and job summaries plus a machine/image environment table
// <data>/signals.json                 variance signals
// <data>/investigations.json          retained regression investigations
// <data>/builds/YYYY/MM/<id>.json     per-build job details (tasks, repoTimeline, resourceUsage, ...)
//
// The index is always loaded. Build details are fetched on demand and merged into the index's build
// objects, so once loaded a build has the same shape as a collector build record.
(function (root, factory) {
  const api = factory();
  root.vmrTelemetry = api;
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(globalThis, () => {
  const SCHEMA_VERSION = 1;
  const TICKS_PER_SECOND = 10_000_000;
  const DETAIL_CONCURRENCY = 6;

  function checkSchema(document, name) {
    if (document?.schemaVersion !== SCHEMA_VERSION) {
      throw new Error(`${name} has schema version ${document?.schemaVersion ?? "none"}; this dashboard reads version ${SCHEMA_VERSION}.`);
    }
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

  // Resolves each job's environment index to the shared fingerprint object (cpuModel, processArch,
  // cpuLimitCores, image, container), which comparison.js reads until resourceUsage is loaded.
  function decodeIndex(index) {
    checkSchema(index, "index.json");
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
    checkSchema(detail, `Build ${build.buildId} details`);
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

  // Tracks which builds have details and loads missing ones with bounded concurrency. `fetchDetail`
  // returns (a promise of) the parsed detail document for a build.
  function createStore({ index, signals, investigations, registry = null, pipeline = null, branch = null, fetchDetail }) {
    decodeIndex(index);
    const data = {
      generatedAt: index.generatedAt,
      pipeline: index.pipeline,
      builds: index.builds,
      signals,
      investigations,
    };
    const buildsById = new Map(data.builds.map((build) => [String(build.buildId), build]));
    const loaded = new Set();
    const pending = new Map();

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

    function missing(ids) {
      return [...new Set([...ids].map(String))]
        .map((id) => buildsById.get(id))
        .filter((build) => build && !loaded.has(String(build.buildId)));
    }

    async function ensureDetails(ids, onProgress = null) {
      const queue = missing(ids);
      const total = queue.length;
      if (total === 0) return;
      let done = 0;
      onProgress?.(done, total);
      const worker = async () => {
        while (queue.length > 0) {
          await loadDetail(queue.shift());
          done += 1;
          onProgress?.(done, total);
        }
      };
      await Promise.all(Array.from({ length: Math.min(DETAIL_CONCURRENCY, total) }, worker));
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

  // Browser entry point, step 2: loads the selected branch's store.
  async function loadSelection({ registry, registryLocation, pipeline, branches, branch, branchName }) {
    if (!branch) {
      throw new Error(`Unknown branch "${branchName}". Available branches: ${branches.map((entry) => entry.name).join(", ")}.`);
    }
    const base = new URL(`${branch.dataPath.replace(/\/+$/, "")}/`, registryLocation);
    let index;
    try {
      index = await fetchJson(new URL("index.json", base));
    } catch (error) {
      if (error.status === 404) throw new Error(`No telemetry has been collected for ${branch.name} yet.`);
      throw error;
    }
    const [signals, investigations] = await Promise.all(
      ["signals.json", "investigations.json"].map((name) => fetchJson(new URL(name, base))));
    return createStore({
      index,
      signals,
      investigations,
      registry,
      pipeline,
      branch,
      fetchDetail: (build) => fetchJson(new URL(build.detail, base)),
    });
  }

  async function load(options = {}) {
    return loadSelection(await resolve(options));
  }

  // Node entry point: reads a data directory synchronously, for comparison.js.
  function loadDirectorySync(directory) {
    const fs = require("fs");
    const path = require("path");
    const read = (name) => JSON.parse(fs.readFileSync(path.join(directory, name), "utf8").replace(/^\uFEFF/, ""));
    return createStore({
      index: read("index.json"),
      signals: read("signals.json"),
      investigations: read("investigations.json"),
      fetchDetail: (build) => read(build.detail),
    });
  }

  return {
    SCHEMA_VERSION,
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

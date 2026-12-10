#!/usr/bin/env node
// Validates the split telemetry store.
//
//   node tools/check-data.js [--pipelines pipelines.json] [--pipeline <id>] [--legacy data.js]
//
// Checks every pipeline in the registry whose data directory exists (or only --pipeline): index and
// build files agree, no build file is orphaned, task and environment tables resolve, and environments
// match the stored resourceUsage. A registry inside this public repository may only list public
// pipelines, and no public data may mention the internal dnceng organization. --legacy compares the
// loaded store with an old single-file data.js, ignoring key order.
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const telemetry = require("../data-loader.js");

const repoRoot = path.resolve(__dirname, "..");
const ENVIRONMENT_FIELDS = ["cpuModel", "processArch", "cpuLimitCores", "image", "container"];
const REQUIRED_PIPELINE_FIELDS = ["id", "organization", "project", "definitionId", "definitionName", "branch", "reason", "visibility", "dataPath"];
const INTERNAL_PATTERN = /dev\.azure\.com\/dnceng\/|dnceng\.visualstudio\.com/i;

function parseArguments(argv) {
  const options = { pipelines: path.join(repoRoot, "pipelines.json") };
  for (let index = 0; index < argv.length; index += 2) {
    if (!argv[index].startsWith("--") || index + 1 >= argv.length) {
      throw new Error(`Unexpected argument ${argv[index]}. Usage: node tools/check-data.js [--pipelines pipelines.json] [--pipeline <id>] [--legacy data.js]`);
    }
    options[argv[index].slice(2)] = argv[index + 1];
  }
  return options;
}

function isUnder(child, parent) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function listFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    return entry.isDirectory() ? listFiles(full) : [full];
  });
}

function derivedEnvironment(job) {
  const usage = job.resourceUsage;
  if (!usage || typeof usage !== "object") return null;
  const fields = Object.fromEntries(ENVIRONMENT_FIELDS.map((name) => [name, usage[name] ?? null]));
  return Object.values(fields).some((value) => value != null) ? fields : null;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

function firstDifference(left, right, where = "") {
  if (left === right) return null;
  if (typeof left !== typeof right || left === null || right === null || typeof left !== "object") {
    return `${where || "<root>"}: ${JSON.stringify(left)?.slice(0, 120)} != ${JSON.stringify(right)?.slice(0, 120)}`;
  }
  if (Array.isArray(left) !== Array.isArray(right)) return `${where}: array mismatch`;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    const difference = firstDifference(left[key], right[key], `${where}/${key}`);
    if (difference) return difference;
  }
  return null;
}

function checkPipeline(pipeline, registryDirectory, errors) {
  const dataDirectory = path.resolve(registryDirectory, pipeline.dataPath);
  const fail = (message) => errors.push(`[${pipeline.id}] ${message}`);
  if (!fs.existsSync(path.join(dataDirectory, "index.json"))) {
    console.log(`[${pipeline.id}] no data at ${dataDirectory}; skipped.`);
    return null;
  }

  const rawIndex = JSON.parse(fs.readFileSync(path.join(dataDirectory, "index.json"), "utf8"));
  const environmentCount = rawIndex.environments?.length ?? 0;
  const ids = new Set();
  let previousFinish = "";
  const expectedFiles = new Set();
  for (const build of rawIndex.builds) {
    const id = String(build.buildId);
    if (ids.has(id)) fail(`build ${id} appears more than once`);
    ids.add(id);
    if (build.finishTime < previousFinish) fail(`build ${id} is out of finishTime order`);
    previousFinish = build.finishTime;
    const queue = new Date(build.queueTime);
    const expectedDetail = `builds/${queue.getUTCFullYear()}/${String(queue.getUTCMonth() + 1).padStart(2, "0")}/${id}.json`;
    if (build.detail !== expectedDetail) fail(`build ${id} detail is ${build.detail}, expected ${expectedDetail}`);
    expectedFiles.add(path.resolve(dataDirectory, build.detail));
    const names = new Set();
    for (const job of build.jobs) {
      if (names.has(job.jobName)) fail(`build ${id} lists job ${job.jobName} twice`);
      names.add(job.jobName);
      if (job.environment != null && !(Number.isInteger(job.environment) && job.environment >= 0 && job.environment < environmentCount)) {
        fail(`build ${id} job ${job.jobName} has invalid environment ${job.environment}`);
      }
      for (const key of ["tasks", "repoTimeline", "resourceUsage", "criticalPathInsights"]) {
        if (key in job) fail(`build ${id} job ${job.jobName} has detail field ${key} in the index`);
      }
    }
    const detailPath = path.resolve(dataDirectory, build.detail);
    if (!fs.existsSync(detailPath)) {
      fail(`build ${id} detail file ${build.detail} is missing`);
      continue;
    }
    const detail = JSON.parse(fs.readFileSync(detailPath, "utf8"));
    const detailNames = detail.jobs.map((job) => job.jobName);
    if (detailNames.length !== names.size || detailNames.some((name) => !names.has(name))) {
      fail(`build ${id} detail jobs do not match the index jobs`);
    }
    for (const job of detail.jobs) {
      for (const task of job.tasks) {
        if (!Array.isArray(task) || task.length !== 5 || !Number.isInteger(task[0]) || task[0] < 0 || task[0] >= detail.taskNames.length) {
          fail(`build ${id} job ${job.jobName} has an invalid task ${JSON.stringify(task)}`);
          break;
        }
      }
    }
  }

  for (const file of listFiles(path.join(dataDirectory, "builds"))) {
    if (!expectedFiles.has(path.resolve(file))) fail(`orphaned build file ${path.relative(dataDirectory, file)}`);
  }

  let store;
  try {
    store = telemetry.loadDirectorySync(dataDirectory);
    store.ensureDetailsSync(store.data.builds.map((build) => build.buildId));
  } catch (error) {
    fail(`loading failed: ${error.message}`);
    return null;
  }
  for (const name of ["signals", "investigations"]) {
    if (!Array.isArray(store.data[name])) fail(`${name}.json is not an array`);
  }
  for (const build of store.data.builds) {
    for (const job of build.jobs) {
      const expected = derivedEnvironment(job);
      const actual = job.environment ?? null;
      if (JSON.stringify(canonical(expected)) !== JSON.stringify(canonical(actual))) {
        fail(`build ${build.buildId} job ${job.jobName} environment does not match its resourceUsage`);
      }
    }
  }

  if (pipeline.visibility === "public") {
    for (const file of listFiles(dataDirectory)) {
      if (INTERNAL_PATTERN.test(fs.readFileSync(file, "utf8"))) {
        fail(`${path.relative(dataDirectory, file)} mentions the internal dnceng organization`);
      }
    }
  }

  console.log(`[${pipeline.id}] ${store.data.builds.length} builds, ${environmentCount} environments, ${store.data.signals.length} signals, ${store.data.investigations.length} investigations`);
  return store;
}

function compareLegacy(store, legacyPath, errors) {
  const context = {};
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(legacyPath, "utf8"), context);
  const legacy = JSON.parse(JSON.stringify(context.vmrBuildTimeData));
  const loaded = JSON.parse(JSON.stringify({
    builds: store.data.builds.map((build) => {
      const { detail, ...rest } = build;
      return { ...rest, jobs: build.jobs.map(({ environment, ...job }) => job) };
    }),
    signals: store.data.signals,
    investigations: store.data.investigations,
  }));
  for (const key of ["builds", "signals", "investigations"]) {
    const difference = firstDifference(canonical(legacy[key]), canonical(loaded[key]), key);
    if (difference) errors.push(`legacy ${key} differ at ${difference}`);
  }
  if (!errors.some((error) => error.startsWith("legacy"))) {
    console.log(`Loaded store matches ${legacyPath} (${legacy.builds.length} builds).`);
  }
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  const registryPath = path.resolve(options.pipelines);
  const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
  const errors = [];
  const pipelines = registry.pipelines ?? [];
  if (!pipelines.some((pipeline) => pipeline.id === registry.defaultPipeline)) {
    errors.push(`defaultPipeline ${registry.defaultPipeline} is not defined`);
  }
  for (const pipeline of pipelines) {
    for (const field of REQUIRED_PIPELINE_FIELDS) {
      if (pipeline[field] == null || pipeline[field] === "") errors.push(`pipeline ${pipeline.id ?? "?"} has no ${field}`);
    }
    if (isUnder(registryPath, repoRoot) && pipeline.visibility !== "public") {
      errors.push(`${path.relative(repoRoot, registryPath)} is in the public repository but defines ${pipeline.visibility} pipeline ${pipeline.id}`);
    }
    if (pipeline.visibility !== "public" && isUnder(path.resolve(path.dirname(registryPath), pipeline.dataPath), repoRoot)) {
      errors.push(`${pipeline.visibility} pipeline ${pipeline.id} stores data inside the public repository`);
    }
  }

  const selected = options.pipeline ? pipelines.filter((pipeline) => pipeline.id === options.pipeline) : pipelines;
  if (options.pipeline && selected.length === 0) errors.push(`pipeline ${options.pipeline} is not defined`);
  const stores = selected.map((pipeline) => checkPipeline(pipeline, path.dirname(registryPath), errors));
  if (options.legacy) {
    const store = stores.find(Boolean);
    if (store) compareLegacy(store, options.legacy, errors);
    else errors.push("--legacy needs a pipeline with data");
  }

  if (errors.length > 0) {
    for (const error of errors.slice(0, 50)) console.error(`error: ${error}`);
    if (errors.length > 50) console.error(`... and ${errors.length - 50} more`);
    return 1;
  }
  console.log("Telemetry data is consistent.");
  return 0;
}

process.exitCode = main();

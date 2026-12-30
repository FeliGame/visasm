"use strict";

const byId = (id) => document.getElementById(id);
const params = new URLSearchParams(window.location.search);
const reportId = params.get("report_id") || "";
const profileTitle = params.get("title") || reportId || "Profile";
const selectedFunctions = params.getAll("function").filter(Boolean);
const allDoubleErrorText = params.get("all_double_error");
const allDoubleError = allDoubleErrorText !== null && allDoubleErrorText !== ""
  ? Number(allDoubleErrorText)
  : NaN;
const form = byId("perci-form");
const threshold = byId("threshold");
const repeat = byId("repeat");
const timeout = byId("timeout");
const timeMode = byId("time-mode");
const rangeInputs = [...form.querySelectorAll('input[name="search_range"]')];
const algorithmInputs = [...form.querySelectorAll('input[name="algorithm"]')];
const fp128ToDd = byId("fp128-to-dd");
const mixBinop = byId("mix-binop");
const mxp = byId("mxp");
const shuffled = byId("shuffled");
const refreshPreprocess = byId("refresh-preprocess");
const allControls = [...form.querySelectorAll("input, select")];
const searchButton = byId("search-button");
const searchButtonLabel = byId("search-button-label");
const runStatus = byId("run-status");
let running = false;

const hasParent = window.parent !== window;

function postToParent(type, detail = {}) {
  if (!hasParent) return;
  window.parent.postMessage({ type, ...detail }, window.location.origin);
}

function currentAlgorithm() {
  return algorithmInputs.find((input) => input.checked)?.value || "";
}

function isRdd(algorithm) {
  return algorithm === "RDD" || algorithm === "RDD_fast";
}

function syncDependencies() {
  mixBinop.disabled = running || !fp128ToDd.checked;
  refreshPreprocess.disabled = running || !isRdd(currentAlgorithm());
}

function setControlsDisabled(disabled) {
  for (const control of allControls) control.disabled = disabled;
  if (!disabled) syncDependencies();
}

function validateForm() {
  const thresholdText = threshold.value.trim();
  const thresholdValue = Number(thresholdText);
  const thresholdValid = Boolean(thresholdText)
    && Number.isFinite(thresholdValue)
    && thresholdValue > 0;
  threshold.setCustomValidity(
    thresholdValid
      ? ""
      : thresholdText
        ? "Enter a positive finite threshold."
        : "Error threshold is required."
  );

  const repeatValue = Number(repeat.value);
  const repeatValid = Number.isInteger(repeatValue) && repeatValue >= 1;
  repeat.setCustomValidity(repeatValid ? "" : "Repeat count must be an integer of at least 1.");

  const timeoutValue = Number(timeout.value);
  const timeoutValid = Number.isFinite(timeoutValue) && timeoutValue > 0;
  timeout.setCustomValidity(timeoutValid ? "" : "Timeout must be a positive finite number.");

  const rangeValid = rangeInputs.some((input) => input.checked);
  byId("range-error").hidden = rangeValid;

  const algorithm = currentAlgorithm();
  return Boolean(
    reportId
    && selectedFunctions.length
    && thresholdValid
    && repeatValid
    && timeoutValid
    && rangeValid
    && algorithm
  );
}

function notifyControls() {
  const ready = !running && validateForm();
  const hasContext = Boolean(reportId && selectedFunctions.length);
  const algorithm = currentAlgorithm();
  searchButton.disabled = running || !hasContext;
  searchButton.classList.toggle("running", running);
  searchButton.setAttribute("aria-busy", String(running));
  searchButtonLabel.textContent = running ? "Searching" : "Search";
  searchButton.title = running
    ? `Perci-Tuner ${algorithm || "search"} is running`
    : ready
      ? "Start Perci-Tuner search"
      : "Complete the required search fields before searching";
  searchButton.setAttribute("aria-label", searchButton.title);
}

function collectSearchOptions() {
  const algorithm = currentAlgorithm();
  return {
    threshold: threshold.value.trim(),
    repeat: Number(repeat.value),
    timeout: Number(timeout.value),
    time_mode: timeMode.value,
    search_range: rangeInputs
      .filter((input) => input.checked)
      .map((input) => Number(input.value)),
    shuffled: shuffled.checked,
    mxp: mxp.checked,
    fp128_to_dd: fp128ToDd.checked,
    mix_binop: fp128ToDd.checked && mixBinop.checked,
    refresh_preprocess: isRdd(algorithm) && refreshPreprocess.checked,
  };
}

async function request(path, data) {
  const options = data === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  };
  const response = await fetch(path, options);
  let result = {};
  try {
    result = await response.json();
  } catch {
    result = {};
  }
  if (!response.ok) throw new Error(result.error || response.statusText || "Request failed");
  return result;
}

function publishRunState(state, { algorithm = currentAlgorithm(), message = "", timestamp = null } = {}) {
  postToParent("visasm:perci-run-state", {
    state,
    algorithm,
    message,
    timestamp,
  });
}

function formatTimestamp(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (part) => String(part).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatSuggestedError(value) {
  if (!Number.isFinite(value) || value < 0) return null;
  if (value === 0) return "0";
  return value.toExponential(2);
}

function setRunStatus(state, message = "", timestamp = null) {
  runStatus.className = "run-state" + (state ? " " + state : "");
  runStatus.hidden = !state;
  runStatus.textContent = message;
  runStatus.removeAttribute("title");
  if (state === "complete") {
    const formatted = formatTimestamp(timestamp) || timestamp || "";
    runStatus.textContent = formatted ? `Complete · ${formatted}` : "Complete";
    if (timestamp) runStatus.title = `Perci-Tuner search completed at ${timestamp}`;
  } else if (state === "failed") {
    runStatus.title = message || "Perci-Tuner search failed";
  } else if (state === "cancelled") {
    runStatus.title = message || "Perci-Tuner search was stopped";
  }
}

function finishRun(state, { algorithm, message = "", timestamp = null }) {
  running = false;
  form.setAttribute("aria-busy", "false");
  setControlsDisabled(false);
  const statusMessage = state === "complete"
    ? "Complete"
    : state === "cancelled"
      ? "Stopped"
      : state === "failed"
        ? "Failed"
        : "";
  setRunStatus(state, statusMessage, timestamp);
  publishRunState(state, {
    algorithm,
    message,
    timestamp: timestamp || new Date().toISOString(),
  });
  notifyControls();
}

async function monitor(run) {
  try {
    const result = await request(
      "/api/perci/jobs/" + encodeURIComponent(run.id) + "?offset=" + run.offset,
      undefined
    );
    run.offset = result.offset;
    if (result.output) {
      postToParent("visasm:perci-output", { text: result.output });
    }
    if (result.state === "running" || result.output) {
      setTimeout(() => monitor(run), 150);
      return;
    }
    const failed = result.state !== "complete" && result.state !== "cancelled";
    finishRun(result.state, {
      algorithm: run.algorithm,
      message: failed ? "Perci-Tuner search failed; inspect Run output." : "",
      timestamp: result.updated_at || new Date().toISOString(),
    });
    if (result.state === "complete") {
      postToParent("visasm:perci-complete", {
        job_id: run.id,
        algorithm: run.algorithm,
        functions: selectedFunctions,
        title: profileTitle,
        timestamp: result.updated_at || new Date().toISOString(),
      });
    }
  } catch (error) {
    postToParent("visasm:perci-output", {
      text: "\n[Perci-Tuner] " + error.message + "\n",
    });
    finishRun("failed", {
      algorithm: run.algorithm,
      message: error.message,
    });
  }
}

async function startSearch() {
  if (running) return;
  const valid = validateForm();
  syncDependencies();
  notifyControls();
  if (!valid) {
    form.reportValidity();
    return;
  }

  const algorithm = currentAlgorithm();
  const searchOptions = collectSearchOptions();
  running = true;
  form.setAttribute("aria-busy", "true");
  setControlsDisabled(true);
  setRunStatus("running", `Running ${algorithm || "Perci-Tuner"}`);
  notifyControls();
  publishRunState("running", { algorithm });

  let result;
  try {
    result = await request("/api/perci/jobs", {
      report_id: reportId,
      functions: selectedFunctions,
      algorithm,
      search_options: searchOptions,
    });
  } catch (error) {
    postToParent("visasm:perci-output", {
      text: "[Perci-Tuner] " + error.message + "\n",
    });
    finishRun("failed", {
      algorithm,
      message: error.message,
    });
    return;
  }

  postToParent("visasm:perci-output-reset");
  monitor({ id: result.id, offset: 0, algorithm });
}

function init() {
  byId("profile-context").textContent = profileTitle;
  byId("profile-context").title = profileTitle;
  byId("function-count").textContent =
    `${selectedFunctions.length} ${selectedFunctions.length === 1 ? "function" : "functions"}`;
  const chips = byId("selected-functions");
  for (const name of selectedFunctions) {
    const chip = document.createElement("span");
    chip.className = "function-chip";
    chip.textContent = name;
    chips.append(chip);
  }
  const suggestedError = formatSuggestedError(allDoubleError);
  if (suggestedError !== null) {
    threshold.placeholder =
      `should be lower than all-double error: ${suggestedError}`;
  }

  const validContext = Boolean(reportId && selectedFunctions.length);
  if (!validContext) {
    byId("context-error").hidden = false;
    byId("context-error").textContent =
      "Open this page from a Profile Overview selection.";
    setControlsDisabled(true);
  } else {
    syncDependencies();
  }

  form.addEventListener("input", () => {
    if (!running) syncDependencies();
    notifyControls();
  });
  form.addEventListener("change", () => {
    if (!running) syncDependencies();
    notifyControls();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    startSearch();
  });
  form.addEventListener("keydown", (event) => {
    if (
      event.key === "Enter"
      && !event.isComposing
      && event.target.matches('input[type="text"], input[type="number"]')
    ) {
      event.preventDefault();
      startSearch();
    }
  });
  searchButton.addEventListener("click", () => startSearch());
  notifyControls();
}

init();

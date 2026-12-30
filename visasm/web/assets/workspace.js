"use strict";

const byId = (id) => document.getElementById(id);
const form = byId("analysis");
const workspace = document.querySelector(".workspace");
const runButtons = document.querySelectorAll(".run-actions button[type=submit]");
const narrow = window.matchMedia("(max-width: 700px)");
const CXX_SOURCE_RE = /\.(cc|cpp|cxx|c\+\+|C)$/;
const DEFAULT_COMPILE_FLAGS = "-O2 -fno-jump-tables -g -Wl,-q -lm";
const reportDate = new Intl.DateTimeFormat(undefined, {
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
const jobs = new Map();
let runOutput = "";
const selected = new Map();
const editorTabs = new Map();
const tabOrder = [];
let activeTabId = null;
let folder = ".", parent = null;
let preview = null, previewRequest = 0, browseRequest = 0;
const heatByFile = new Map();
const profileByFile = new Map();
let sourceAvailable = true;
let consoleView = "terminal";

const HEAT_STOPS = [
  [0.0, [226, 234, 244]],
  [0.38, [122, 170, 230]],
  [0.72, [245, 172, 68]],
  [1.0, [225, 62, 50]],
];

function sourceHeatColor(level) {
  if (!(level > 0)) return "rgba(233, 238, 245, 0.62)";
  let index = 1;
  while (index < HEAT_STOPS.length - 1 && level > HEAT_STOPS[index][0]) index++;
  const [t0, c0] = HEAT_STOPS[index - 1];
  const [t1, c1] = HEAT_STOPS[index];
  const progress = (level - t0) / (t1 - t0);
  const color = c0.map((value, channel) => Math.round(value + (c1[channel] - value) * progress));
  return `rgba(${color[0]}, ${color[1]}, ${color[2]}, 0.62)`;
}

function formatRecordTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (part) => String(part).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatRuntime(ns) {
  if (!(ns >= 0)) return "—";
  if (ns >= 1e9) return (ns / 1e9).toFixed(3) + " s";
  if (ns >= 1e6) return (ns / 1e6).toFixed(3) + " ms";
  if (ns >= 1e3) return (ns / 1e3).toFixed(3) + " µs";
  return Math.round(ns) + " ns";
}

function formatPercent(fraction) {
  if (!(fraction >= 0)) return "—";
  const percent = fraction * 100;
  if (percent > 0 && percent < 0.01) return "<0.01%";
  return percent.toFixed(percent >= 10 ? 1 : 2) + "%";
}

function finiteMetric(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function setFileDragData(event, files) {
  const accepted = files
    .filter((file) => file?.path && file.kind !== "elf")
    .map((file) => ({
      path: String(file.path),
      name: String(file.name ?? ""),
      kind: String(file.kind ?? "text"),
    }));
  if (!accepted.length) {
    event.preventDefault();
    return;
  }
  event.dataTransfer.effectAllowed = "copy";
  event.dataTransfer.setData("application/x-visasm-file", JSON.stringify({ files: accepted }));
  event.dataTransfer.setData("text/plain", accepted.map((file) => file.path).join("\n"));
}

function droppedFiles(dataTransfer) {
  const custom = dataTransfer.getData("application/x-visasm-file");
  if (custom) {
    try {
      const payload = JSON.parse(custom);
      const files = Array.isArray(payload?.files) ? payload.files : [];
      const accepted = files
        .filter((file) => file && typeof file.path === "string" && file.path)
        .map((file) => ({
          path: file.path,
          name: String(file.name ?? file.path.replace(/^.*[\\/]/, "")),
          kind: String(file.kind ?? "text"),
        }));
      if (accepted.length) {
        const unique = new Map();
        for (const file of accepted) unique.set(file.path, file);
        return [...unique.values()];
      }
    } catch {
      // Fall through to text/plain for drag sources outside the workspace.
    }
  }
  const text = dataTransfer.getData("text/plain").trim();
  if (text && !text.includes("\n") && /^(?:\/|[A-Za-z]:[\\/])/.test(text)) {
    return [{ path: text, name: text.replace(/^.*[\\/]/, ""), kind: "text" }];
  }
  return [];
}

function tokenizeArgumentLine(line) {
  const tokens = [];
  let token = "";
  let quote = null;
  let escaped = false;
  let active = false;
  for (const ch of line) {
    if (escaped) {
      token += ch;
      escaped = false;
      active = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else token += ch;
      active = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\") escaped = true;
      else token += ch;
      active = true;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      active = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      active = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (active) {
        tokens.push(token);
        token = "";
        active = false;
      }
      continue;
    }
    token += ch;
    active = true;
  }
  if (escaped) token += "\\";
  if (active) tokens.push(token);
  return tokens;
}

function parseArgumentFile(text) {
  const tokens = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    tokens.push(...tokenizeArgumentLine(line));
  }
  return tokens;
}

function shellQuoteArgument(value) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value)
    ? value
    : "'" + value.replace(/'/g, "'\\''") + "'";
}

function appendProgramArguments(argumentsList) {
  const input = byId("program-arguments");
  const addition = argumentsList.map(shellQuoteArgument).join(" ");
  input.value = input.value.trim() ? `${input.value.trimEnd()} ${addition}` : addition;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.focus({ preventScroll: true });
}

function isTextArgumentFile(file) {
  return file?.kind === "text" || /\.txt$/i.test(file?.name || file?.path || "");
}

async function addDroppedFilesToArguments(files) {
  const argumentsList = [];
  let loadedTextFiles = 0;
  for (const file of files) {
    if (isTextArgumentFile(file)) {
      loadedTextFiles++;
      const data = await request("api/source?path=" + encodeURIComponent(file.path));
      if (typeof data.text === "string") {
        argumentsList.push(...parseArgumentFile(data.text));
      }
    } else if (file.kind === "source" || file.kind === "header") {
      argumentsList.push(file.path);
    }
  }
  if (argumentsList.length) {
    appendProgramArguments(argumentsList);
    if (!jobs.size) {
      status(`Loaded ${argumentsList.length} program argument${argumentsList.length === 1 ? "" : "s"}`);
    }
  } else if (loadedTextFiles && !jobs.size) {
    status("Dropped .txt file contains no program arguments");
  }
}

async function request(path, data) {
  const options = data === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  };
  const response = await fetch(path, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || response.statusText);
  return result;
}

function status(message, error = false) {
  const label = byId("job-status");
  label.textContent = message;
  label.classList.toggle("error", error);
}

function showRunningJobs() {
  status(jobs.size ? "Running Profile…" : "");
}

function setFilesOpen(open) {
  workspace.classList.toggle("files-collapsed", !open);
  const button = byId("toggle-files");
  const label = open ? "Hide Explorer" : "Show Explorer";
  button.setAttribute("aria-expanded", open);
  button.setAttribute("aria-label", label);
  button.title = label;
  byId("files").hidden = !open;
}

function highlightFiles() {
  for (const row of byId("file-list").querySelectorAll(".file-row")) {
    if (preview?.path === row.dataset.path) row.setAttribute("aria-current", "true");
    else row.removeAttribute("aria-current");
    const isInput = selected.has(row.dataset.path);
    row.toggleAttribute("data-input", isInput);
    const action = row.nextElementSibling;
    if (action) {
      action.textContent = isInput ? "−" : "+";
      action.title = (isInput ? "Remove " : "Add ") + row.title;
      action.setAttribute("aria-label", action.title);
    }
  }
}

async function browse(path = ".") {
  const version = ++browseRequest;
  try {
    const data = await request("api/files?path=" + encodeURIComponent(path));
    if (version !== browseRequest) return;
    folder = data.path;
    parent = data.parent;
    byId("parent-dir").disabled = parent === null;
    byId("current-dir").textContent = byId("current-dir").title = folder === "." ? "/" : folder;
    const items = data.entries.map((entry) => {
      const item = document.createElement("li");
      const button = document.createElement("button");
      const icon = document.createElement("i");
      const text = document.createElement("span");
      item.className = "file-entry";
      button.className = "file-row";
      button.type = "button";
      button.dataset.path = entry.path;
      button.title = entry.name;
      icon.className = entry.directory ? "file-icon folder" : "file-icon";
      icon.setAttribute("aria-hidden", "true");
      text.textContent = entry.name;
      button.append(icon, text);
      if (!entry.directory && entry.kind !== "elf") {
        button.draggable = true;
        button.classList.add("file-draggable");
        button.addEventListener("dragstart", (event) => setFileDragData(event, [entry]));
      }
      button.addEventListener("click", () => entry.directory ? browse(entry.path) : showFile(entry));
      item.append(button);
      if (["source", "header", "elf"].includes(entry.kind)) {
        const action = document.createElement("button");
        action.className = "quiet file-action";
        action.type = "button";
        action.addEventListener("click", () => toggleInput(entry));
        item.append(action);
      }
      return item;
    });
    if (!items.length) {
      const empty = document.createElement("li");
      empty.className = "muted";
      empty.textContent = "Empty directory";
      items.push(empty);
    }
    byId("file-list").replaceChildren(...items);
    highlightFiles();
  } catch (error) {
    if (version === browseRequest) status(error.message, true);
  }
}

const isTextSource = (entry) => entry.kind === "source" || entry.kind === "header";

function activeTab() {
  return activeTabId ? editorTabs.get(activeTabId) ?? null : null;
}

function tabVisible(tab) {
  return Boolean(tab) && (tab.kind !== "source" || sourceAvailable);
}

function syncSourceTabStatuses(render = true) {
  const workingPaths = new Set();
  for (const run of jobs.values()) {
    for (const path of run.sourcePaths || []) workingPaths.add(path);
  }
  let changed = false;
  for (const tab of editorTabs.values()) {
    if (tab.kind !== "source") continue;
    const heat = heatByFile.get(tab.source.path) ?? null;
    const profile = profileByFile.get(tab.source.path) ?? null;
    const working = workingPaths.has(tab.source.path);
    if (tab.heat !== heat || tab.profile !== profile || tab.working !== working) {
      tab.heat = heat;
      tab.profile = profile;
      tab.working = working;
      changed = true;
    }
  }
  if (changed && render) renderEditorTabs();
}

function renderEditorTabs() {
  const strip = byId("editor-tabs");
  const fragment = document.createDocumentFragment();
  for (const id of tabOrder) {
    const tab = editorTabs.get(id);
    if (!tab) continue;
    const element = document.createElement("div");
    element.className = "editor-tab" + (id === activeTabId ? " active" : "");
    element.dataset.tabId = id;
    element.dataset.kind = tab.kind;
    element.setAttribute("role", "tab");
    element.setAttribute("aria-selected", String(id === activeTabId));
    element.hidden = !tabVisible(tab);
    element.addEventListener("click", () => activateTab(id));

    const label = document.createElement("button");
    label.type = "button";
    label.className = "editor-tab-main";
    label.textContent = tab.title;
    label.title = tab.tooltip || tab.title;
    if (tab.kind === "source" && tab.source.fileKind !== "elf") {
      label.draggable = true;
      label.classList.add("file-draggable");
      label.addEventListener("dragstart", (event) => setFileDragData(event, [{
        path: tab.source.path,
        name: tab.source.name,
        kind: tab.source.fileKind,
      }]));
    }

    const close = document.createElement("button");
    close.type = "button";
    close.className = "editor-tab-close";
    close.textContent = "×";
    close.title = "Close " + tab.title;
    close.setAttribute("aria-label", close.title);
    close.addEventListener("click", (event) => {
      event.stopPropagation();
      closeEditorTab(id);
    });

    const children = [label];
    if (tab.kind === "source" && (tab.heat || tab.profile)) {
      const recordedAt = tab.heat?.recordedAt || tab.profile?.recordedAt;
      if (recordedAt) {
        const recorded = document.createElement("span");
        recorded.className = "editor-tab-heat-time";
        recorded.textContent = formatRecordTime(recordedAt);
        recorded.title = tab.heat
          ? `Source heatmap recorded ${reportDate.format(new Date(recordedAt))}`
          : `Profile completed ${reportDate.format(new Date(recordedAt))}`;
        children.push(recorded);
      }
      const success = document.createElement("span");
      success.className = "editor-tab-status success";
      success.title = tab.heat
        ? "Source heatmap ready"
        : "Profile completed · no BOLT source-line counts matched";
      success.setAttribute("aria-label", success.title);
      children.push(success);
    }
    if (tab.kind === "source" && tab.working) {
      const working = document.createElement("span");
      working.className = "editor-tab-status working";
      working.title = "Analysis in progress";
      working.setAttribute("aria-label", working.title);
      children.push(working);
    }
    children.push(close);
    element.append(...children);
    fragment.append(element);
  }
  strip.replaceChildren(fragment);
  strip.querySelector(".editor-tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function renderSourceContent(tab) {
  const view = byId("source-view");
  const { fileKind, text, truncated } = tab.source;
  const fragment = document.createDocumentFragment();
  if (tab.profile && !tab.heat) {
    const note = document.createElement("p");
    note.className = "source-profile-note";
    note.textContent =
      "Profile completed, but BOLT did not produce source-line execution counts for this file.";
    fragment.append(note);
  }
  if (fileKind === "elf" || text === null) {
    const label = document.createElement("p");
    label.textContent = fileKind === "elf" ? "ELF executable" : "Binary file";
    fragment.append(label);
  } else {
    text.split("\n").forEach((line, index) => {
      const row = document.createElement("div");
      const number = document.createElement("span");
      const code = document.createElement("code");
      row.className = "source-line";
      row.dataset.line = String(index + 1);
      number.textContent = index + 1;
      code.textContent = line;
      row.append(number, code);
      fragment.append(row);
    });
    if (truncated) {
      const label = document.createElement("p");
      label.textContent = "Preview limited to the first 256 KB";
      fragment.append(label);
    }
  }
  view.replaceChildren(fragment);
  paintSourceHeat();
  view.scrollTop = tab.scrollTop || 0;
  view.scrollLeft = tab.scrollLeft || 0;
}

function updateEditorChrome(tab = activeTab()) {
  const showSource = tab?.kind === "source";
  const showReport = tab?.kind === "report";
  const name = byId("viewer-name");
  name.textContent = showSource ? tab.source.path : "";
  name.title = name.textContent;

  const updated = byId("report-updated");
  updated.hidden = !showReport || !tab.report.updatedAt;
  if (showReport && tab.report.updatedAt) {
    updated.dateTime = tab.report.updatedAt;
    updated.textContent = reportDate.format(new Date(tab.report.updatedAt));
  }

  const download = byId("export-report");
  download.hidden = !showReport;
  if (showReport) download.href = tab.report.url + "?download=1";
}

function activateTab(id) {
  const next = id ? editorTabs.get(id) ?? null : null;
  if (next && !tabVisible(next)) return;
  const previous = activeTab();
  if (previous?.kind === "source") {
    const sourceView = byId("source-view");
    previous.scrollTop = sourceView.scrollTop;
    previous.scrollLeft = sourceView.scrollLeft;
  }

  activeTabId = next?.id ?? null;
  preview = next?.kind === "source" ? next.source : null;
  byId("source-view").hidden = next?.kind !== "source";
  byId("report-views").hidden = next?.kind !== "report";
  byId("perci-views").hidden = next?.kind !== "perci" && next?.kind !== "perci-result";
  byId("empty-view").hidden = Boolean(next);
  for (const tab of editorTabs.values()) {
    if (tab.kind === "report" || tab.kind === "perci" || tab.kind === "perci-result") {
      tab.frame.hidden = tab.id !== activeTabId;
    }
  }
  if (next?.kind === "source") renderSourceContent(next);
  if (!next) byId("empty-title").textContent = "Open a file or run Profile";
  renderEditorTabs();
  updateEditorChrome(next);
  highlightFiles();
}

function closeEditorTab(id) {
  const tab = editorTabs.get(id);
  if (!tab) return;
  const index = tabOrder.indexOf(id);
  const wasActive = activeTabId === id;
  if (tab.kind === "report" || tab.kind === "perci" || tab.kind === "perci-result") {
    tab.frame.remove();
  }
  editorTabs.delete(id);
  if (index >= 0) tabOrder.splice(index, 1);
  if (!wasActive) {
    renderEditorTabs();
    return;
  }
  const visible = tabOrder.filter((tabId) => tabVisible(editorTabs.get(tabId)));
  const next = visible[Math.min(index, visible.length - 1)] ?? null;
  activateTab(next);
}

function openReportTab(run, result) {
  const id = `report:${run.id}`;
  const url = "reports/" + run.id;
  const frame = document.createElement("iframe");
  frame.className = "report-frame";
  frame.title = run.title;
  frame.setAttribute("sandbox", "allow-scripts");
  frame.hidden = true;
  frame.src = url;
  byId("report-views").appendChild(frame);
  const updated = result.updated_at;
  const tab = {
    id,
    kind: "report",
    title: run.title,
    tooltip: updated ? `${run.title} · ${reportDate.format(new Date(updated))}` : run.title,
    reportId: run.id,
    report: { url, updatedAt: updated },
    frame,
  };
  editorTabs.set(id, tab);
  tabOrder.push(id);
  return tab;
}

function stableHash(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function openPerciTab(reportTab, functions, allDoubleError = null) {
  const reportId = reportTab.reportId || reportTab.id.replace(/^report:/, "");
  if (!reportId || !functions.length) return;
  const fingerprint = stableHash(functions.slice().sort().join("\u0000"));
  const id = `perci:${reportId}:${fingerprint}`;
  const existing = editorTabs.get(id);
  if (existing) {
    activateTab(id);
    return;
  }
  const profileLabel = reportTab.title.replace(/^Profile\s+/, "");
  const title = profileLabel ? `Perci-Tuner ${profileLabel}` : "Perci-Tuner";
  const params = new URLSearchParams({
    report_id: reportId,
    title: reportTab.title,
  });
  if (
    typeof allDoubleError === "number"
    && Number.isFinite(allDoubleError)
    && allDoubleError >= 0
  ) {
    params.set("all_double_error", String(allDoubleError));
  }
  for (const name of functions) params.append("function", name);
  const frame = document.createElement("iframe");
  frame.className = "perci-frame";
  frame.title = title;
  frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
  frame.hidden = true;
  frame.src = "perci?" + params.toString();
  byId("perci-views").appendChild(frame);
  const tab = {
    id,
    kind: "perci",
    title,
    tooltip: `${title} · ${functions.join(", ")}`,
    reportId,
    frame,
  };
  editorTabs.set(id, tab);
  tabOrder.push(id);
  activateTab(id);
}

async function openPerciResultTab(sourceTab, data) {
  const jobId = typeof data.job_id === "string" ? data.job_id : "";
  if (!jobId) return;
  const id = `perci-result:${jobId}`;
  const existing = editorTabs.get(id);
  if (existing) {
    activateTab(id);
    return;
  }
  const algorithm = typeof data.algorithm === "string" ? data.algorithm : "";
  const profileTitle = typeof data.title === "string" ? data.title : "";
  let profileLabel = profileTitle.replace(/^Profile\s+/, "").trim();
  profileLabel = profileLabel.replace(/^\((.*)\)$/, "$1");
  const titleParts = [profileLabel, algorithm].filter(Boolean);
  const title = titleParts.length
    ? `Perci-Tuner Results (${titleParts.join(" · ")})`
    : "Perci-Tuner Results";
  const params = new URLSearchParams({ job_id: jobId });
  if (profileTitle) params.set("title", profileTitle);
  if (algorithm) params.set("algorithm", algorithm);
  const url = "perci-report?" + params.toString();
  try {
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) throw new Error("Perci-Tuner result page is unavailable");
  } catch {
    status("Restart visasm serve to load the Perci-Tuner results page", true);
    return;
  }
  const frame = document.createElement("iframe");
  frame.className = "perci-result-frame";
  frame.title = title;
  frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
  frame.hidden = true;
  frame.src = url;
  byId("perci-views").appendChild(frame);
  const tab = {
    id,
    kind: "perci-result",
    title,
    tooltip: `${title} · ${sourceTab.title}`,
    reportId: sourceTab.reportId,
    frame,
  };
  editorTabs.set(id, tab);
  tabOrder.push(id);
  activateTab(id);
}

function paintSourceHeat() {
  const view = byId("source-view");
  clearSourceHeatHover();
  const tab = activeTab();
  const heat = tab?.kind === "source" ? tab.heat : null;
  const fileHeat = heat?.counts;
  const metrics = heat?.metrics;
  const hotLog = Math.log1p(Math.max(1, Number(heat?.maxCount) || 1));
  for (const row of view.querySelectorAll(".source-line[data-line]")) {
    const count = fileHeat?.[row.dataset.line];
    row.classList.remove("has-heat");
    row.style.removeProperty("--source-heat");
    row.removeAttribute("title");
    delete row.dataset.count;
    delete row.dataset.share;
    delete row.dataset.durationNs;
    if (count === undefined) continue;
    const level = count > 0 ? Math.log1p(count) / hotLog : 0;
    row.classList.add("has-heat");
    row.style.setProperty("--source-heat", sourceHeatColor(level));
    row.dataset.count = String(count);
    let title = `${Number(count).toLocaleString()} ${count === 1 ? "execution" : "executions"}`;
    const metric = metrics?.[row.dataset.line];
    if (metric) {
      const share = metric.share === null || metric.share === undefined ? NaN : Number(metric.share);
      const durationNs = metric.duration_ns === null || metric.duration_ns === undefined
        ? NaN
        : Number(metric.duration_ns);
      if (Number.isFinite(share)) {
        row.dataset.share = share.toFixed(6);
        if (Number.isFinite(durationNs) && durationNs >= 0) {
          row.dataset.durationNs = String(Math.round(durationNs));
          title += `\nEstimated runtime: ${formatRuntime(durationNs)} (${formatPercent(share)})`;
        } else {
          title += `\nEstimated work share: ${formatPercent(share)} (runtime unavailable)`;
        }
      }
    }
    row.title = title;
  }
}

let sourceHeatHoverRow = null;

function clearSourceHeatHover() {
  const view = byId("source-view");
  view.querySelectorAll(".heat-focus, .heat-focus-start, .heat-focus-end").forEach((row) => {
    row.classList.remove("heat-focus", "heat-focus-start", "heat-focus-end");
  });
  sourceHeatHoverRow = null;
}

function highlightSourceHeatGroup(row) {
  if (row === sourceHeatHoverRow) return;
  clearSourceHeatHover();
  if (!row || !row.classList.contains("has-heat") || row.dataset.count === undefined) return;
  const rows = Array.from(byId("source-view").querySelectorAll(".source-line"));
  const index = rows.indexOf(row);
  if (index < 0) return;
  const count = row.dataset.count;
  let start = index;
  let end = index;
  while (
    start > 0 &&
    rows[start - 1].classList.contains("has-heat") &&
    rows[start - 1].dataset.count === count
  ) start--;
  while (
    end + 1 < rows.length &&
    rows[end + 1].classList.contains("has-heat") &&
    rows[end + 1].dataset.count === count
  ) end++;
  for (let i = start; i <= end; i++) {
    rows[i].classList.add("heat-focus");
    if (i === start) rows[i].classList.add("heat-focus-start");
    if (i === end) rows[i].classList.add("heat-focus-end");
  }
  sourceHeatHoverRow = row;
}

function updateRunButton(button, running) {
  const label = running ? "Running Profile" : "Run Profile";
  button.classList.toggle("running", running);
  button.setAttribute("aria-busy", String(running));
  button.setAttribute("aria-label", label);
  const text = button.querySelector(".run-label");
  if (text) text.textContent = label;
}

async function showFile(entry, reveal = true) {
  const version = ++previewRequest;
  try {
    const data = await request("api/source?path=" + encodeURIComponent(entry.path));
    if (version !== previewRequest) return;
    const id = "source:" + entry.path;
    const source = {
      path: entry.path,
      name: entry.name,
      fileKind: data.kind,
      text: data.text,
      truncated: data.truncated,
    };
    let tab = editorTabs.get(id);
    if (!tab) {
      tab = {
        id,
        kind: "source",
        title: entry.name,
        tooltip: entry.path,
        source,
        scrollTop: 0,
        scrollLeft: 0,
        heat: null,
        profile: null,
        working: false,
      };
      editorTabs.set(id, tab);
      tabOrder.push(id);
    } else {
      tab.source = source;
      tab.title = entry.name;
      tab.tooltip = entry.path;
    }
    syncSourceTabStatuses(false);
    const revealSource = sourceAvailable && (reveal || activeTab()?.kind === "source");
    if (revealSource) {
      if (narrow.matches) setFilesOpen(false);
      activateTab(id);
    } else {
      renderEditorTabs();
      if (activeTabId === id) renderSourceContent(tab);
    }
  } catch (error) {
    if (version === previewRequest) status(error.message, true);
  }
}

function renderInputs() {
  const inputs = [...selected.values()];
  byId("selected-files").replaceChildren(...inputs.map((entry) => {
    const chip = document.createElement("span");
    const remove = document.createElement("button");
    chip.className = "chip";
    chip.title = entry.path;
    if (isTextSource(entry)) {
      chip.draggable = true;
      chip.classList.add("file-draggable");
      chip.addEventListener("dragstart", (event) => setFileDragData(event, [entry]));
    }
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", "Remove " + entry.name);
    remove.addEventListener("click", () => {
      selected.delete(entry.path);
      renderInputs();
    });
    chip.append(entry.name, remove);
    return chip;
  }));
  const elf = inputs[0]?.kind === "elf";
  byId("compiler-command").disabled = elf;
  setDefaultCompilerCommand();
  const primary = inputs.find((entry) => entry.kind !== "header");
  byId("input-empty").hidden = Boolean(primary);
  for (const button of runButtons) {
    const running = jobs.has(button.value);
    button.disabled = !primary || running;
    updateRunButton(button, running);
  }
  sourceAvailable = !(inputs.length > 0 && !inputs.some(isTextSource));
  const active = activeTab();
  if (!sourceAvailable && active?.kind === "source") {
    const fallback = [...tabOrder].reverse().find((id) => editorTabs.get(id)?.kind === "report");
    activateTab(fallback ?? null);
  } else {
    renderEditorTabs();
    updateEditorChrome();
    highlightFiles();
  }
}

function setDefaultCompilerCommand() {
  const input = byId("compiler-command");
  if (input.dataset.edited) return;
  const cxx = [...selected.values()].some((entry) => CXX_SOURCE_RE.test(entry.name));
  const defaultCompiler = cxx ? "clang++" : "clang";
  input.placeholder = `${defaultCompiler} ${DEFAULT_COMPILE_FLAGS}`;
  input.value = `${input.dataset.configuredCompiler || defaultCompiler} ${DEFAULT_COMPILE_FLAGS}`;
}

function toggleInput(entry) {
  const adding = !selected.has(entry.path);
  if (!adding) {
    selected.delete(entry.path);
  } else {
    if (entry.kind === "elf" || [...selected.values()].some((input) => input.kind === "elf")) {
      selected.clear();
    }
    selected.set(entry.path, entry);
  }
  renderInputs();
  if (adding && isTextSource(entry)) {
    const active = activeTab();
    showFile(entry, !active || active.kind === "source");
  }
}

function showRunOutput() {
  const output = byId("run-output");
  output.textContent = runOutput;
  output.scrollTop = output.scrollHeight;
}

function resetRunOutput() {
  runOutput = "";
  showRunOutput();
}

function appendRunOutput(text) {
  if (!text) return;
  runOutput += text;
  const output = byId("run-output");
  output.append(document.createTextNode(text));
  output.scrollTop = output.scrollHeight;
}

async function loadProfileHeat(jobId, recordedAt, sourcePaths = []) {
  try {
    const data = await request("api/heat/" + jobId);
    const stamp = recordedAt || new Date().toISOString();
    const stampMs = Date.parse(stamp);
    const selectedSources = new Set(sourcePaths);
    let matchedSourceHeat = false;
    for (const [path, counts] of Object.entries(data.files || {})) {
      if (!counts || typeof counts !== "object" || !Object.keys(counts).length) continue;
      if (selectedSources.has(path)) matchedSourceHeat = true;
      const existing = heatByFile.get(path);
      if (existing && Number.isFinite(stampMs) && Date.parse(existing.recordedAt) > stampMs) continue;
      heatByFile.set(path, {
        counts,
        metrics: data.metrics?.[path] || null,
        maxCount: Math.max(1, Number(data.max_count) || 1),
        recordedAt: stamp,
      });
    }
    for (const path of sourcePaths) {
      const existing = profileByFile.get(path);
      if (existing && Number.isFinite(stampMs) && Date.parse(existing.recordedAt) > stampMs) continue;
      profileByFile.set(path, { recordedAt: stamp });
    }
    syncSourceTabStatuses();
    const tab = activeTab();
    if (tab?.kind === "source") renderSourceContent(tab);
    else paintSourceHeat();
    if (sourcePaths.length && !matchedSourceHeat) {
      status("Profile completed · no BOLT source-line counts matched");
    }
  } catch (error) {
    status(error.message, true);
  }
}

async function monitorRun(run) {
  try {
    const result = await request("api/jobs/" + run.id + "?offset=" + run.offset);
    run.offset = result.offset;
    appendRunOutput(result.output);
    if (result.state === "running" || result.output) {
      setTimeout(() => monitorRun(run), 150);
      return;
    }
    jobs.delete("profile");
    if (result.state === "complete") {
      const tab = openReportTab(run, result);
      loadProfileHeat(run.id, result.updated_at, run.sourcePaths || []);
      if (activeTabId === run.startedAtTab) activateTab(tab.id);
      else renderEditorTabs();
      if (!byId("job-status").classList.contains("error")) showRunningJobs();
    } else {
      status("Profile" + (result.state === "cancelled" ? " stopped" : " failed"), result.state === "failed");
    }
  } catch (error) {
    jobs.delete("profile");
    status(error.message, true);
  }
  syncSourceTabStatuses(false);
  renderInputs();
}

function perciTabForSource(source) {
  for (const tab of editorTabs.values()) {
    if (tab.kind === "perci" && tab.frame.contentWindow === source) return tab;
  }
  return null;
}

window.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object" || typeof data.type !== "string") return;
  if (!data.type.startsWith("visasm:perci-")) return;

  if (data.type === "visasm:perci-open") {
    const reportId = typeof data.reportId === "string" ? data.reportId : "";
    const reportTab = reportId ? editorTabs.get("report:" + reportId) : null;
    if (
      !reportTab
      || reportTab.kind !== "report"
      || reportTab.frame.contentWindow !== event.source
    ) return;
    const functions = Array.isArray(data.functions)
      ? [...new Set(data.functions.filter((item) => typeof item === "string" && item))]
      : [];
    if (!functions.length) {
      reportTab.frame.contentWindow.postMessage({
        type: "visasm:perci-error",
        message: "Select at least one function to open Perci-Tuner",
      }, "*");
      return;
    }
    const allDoubleError = typeof data.all_double_error === "number"
      && Number.isFinite(data.all_double_error)
      && data.all_double_error >= 0
      ? data.all_double_error
      : null;
    openPerciTab(reportTab, functions, allDoubleError);
    return;
  }

  if (event.origin !== window.location.origin) return;
  const tab = perciTabForSource(event.source);
  if (!tab) return;

  if (data.type === "visasm:perci-run-state") {
    const nextState = ["running", "complete", "failed", "cancelled"].includes(data.state)
      ? data.state
      : "";
    if (!nextState) return;
    const algorithm = typeof data.algorithm === "string" ? data.algorithm : "";
    if (nextState === "running") {
      status(`Searching Perci-Tuner${algorithm ? ` (${algorithm})` : ""}…`);
    } else if (nextState === "complete") {
      status("Perci-Tuner search complete");
    } else {
      status(
        "Perci-Tuner search" + (nextState === "cancelled" ? " stopped" : " failed"),
        nextState === "failed"
      );
    }
  } else if (data.type === "visasm:perci-output-reset") {
    resetRunOutput();
    setConsole(true, "output");
  } else if (data.type === "visasm:perci-output") {
    if (typeof data.text === "string") {
      appendRunOutput(data.text);
      setConsole(true, "output");
    }
  } else if (data.type === "visasm:perci-complete") {
    openPerciResultTab(tab, data);
  }
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (
    jobs.has("profile")
    || ![...selected.values()].some((entry) => entry.kind !== "header")
  ) return;
  const options = Object.fromEntries(new FormData(form));
  const inputs = [...selected.values()];
  const sourceNames = inputs.filter((entry) => entry.kind === "source").map((entry) => entry.name);
  const titleNames = sourceNames.length ? sourceNames : inputs.map((entry) => entry.name);
  const run = {
    id: null,
    offset: 0,
    title: `Profile (${titleNames.join(" & ")})`,
    startedAtTab: activeTabId,
    sourcePaths: inputs.filter(isTextSource).map((entry) => entry.path),
  };
  jobs.set("profile", run);
  syncSourceTabStatuses(false);
  renderInputs();
  showRunningJobs();
  resetRunOutput();
  setConsole(true, "output");
  try {
    const result = await request("api/jobs", {
      ...options, mode: "profile", inputs: [...selected.keys()],
    });
    run.id = result.id;
    renderInputs();
    monitorRun(run);
  } catch (error) {
    jobs.delete("profile");
    status(error.message, true);
    syncSourceTabStatuses(false);
    renderInputs();
  }
});

let shell = null, terminalOffset = 0, shellOpen = false, openingShell = false, shellVersion = 0;
let terminalInput = Promise.resolve();
let lastSize = "";

function terminalStatus(message) {
  if (shell) shell.writeln("\r\n" + message);
}

function terminalSize() {
  const container = byId("shell");
  const screen = container.querySelector(".xterm-screen");
  if (!screen?.clientWidth) return { rows: 12, columns: 80 };
  return {
    rows: Math.max(1, Math.min(500, Math.floor((container.clientHeight - 16) * shell.rows / screen.clientHeight))),
    columns: Math.max(2, Math.min(500, Math.floor((container.clientWidth - 23) * shell.cols / screen.clientWidth))),
  };
}

function fitTerminal() {
  if (!shell || byId("shell").hidden || byId("console-body").hidden || !byId("shell").clientHeight) return;
  const { rows, columns } = terminalSize();
  const size = rows + ":" + columns;
  if (size === lastSize) return;
  lastSize = size;
  shell.resize(columns, rows);
  if (shellOpen) request("api/terminal/resize", { rows, columns }).catch((error) => terminalStatus(error.message));
}

async function pollTerminal(version) {
  try {
    const result = await request("api/terminal?offset=" + terminalOffset);
    if (version !== shellVersion) return;
    terminalOffset = result.offset;
    if (result.output) shell.write(Uint8Array.from(atob(result.output), (char) => char.charCodeAt(0)));
    if (!result.finished) {
      setTimeout(() => pollTerminal(version), byId("console-body").hidden ? 750 : 100);
      return;
    }
    terminalStatus("Terminal exited");
  } catch (error) {
    if (version !== shellVersion) return;
    terminalStatus(error.message);
  }
  shellOpen = false;
}

async function openTerminal() {
  if (openingShell) return;
  if (!shell) {
    const style = getComputedStyle(byId("shell"));
    const paper = style.getPropertyValue("--paper").trim();
    const text = style.getPropertyValue("--text").trim();
    const accent = style.getPropertyValue("--accent").trim();
    const muted = style.getPropertyValue("--muted").trim();
    shell = new Terminal({
      fontFamily: style.getPropertyValue("--mono").trim(),
      fontSize: 13,
      theme: {
        background: paper, foreground: text, cursor: accent, cursorAccent: paper,
        selectionBackground: "#d9e8ff",
        black: text, red: "#a62932", green: "#197040", yellow: "#805700",
        blue: accent, magenta: "#803ea0", cyan: "#006d78", white: muted,
        brightBlack: muted, brightRed: "#b83440", brightGreen: "#117b4e", brightYellow: "#8c6200",
        brightBlue: "#285eb5", brightMagenta: "#9647ae", brightCyan: "#047884", brightWhite: "#334867",
      },
      scrollback: 3000,
    });
    shell.open(byId("shell"));
    shell.onData((data) => {
      const version = shellVersion;
      terminalInput = terminalInput.then(() => {
        if (shellOpen && version === shellVersion) return request("api/terminal/input", { data });
      }).catch((error) => terminalStatus(error.message));
    });
    new ResizeObserver(fitTerminal).observe(byId("shell"));
  }
  if (!shellOpen) {
    openingShell = true;
    const version = ++shellVersion;
    terminalOffset = 0;
    try {
      const size = terminalSize();
      await request("api/terminal/open", { ...size, cwd: folder });
      shell.reset();
      shellOpen = true;
      lastSize = "";
      fitTerminal();
      pollTerminal(version);
    } catch (error) {
      terminalStatus(error.message);
    } finally {
      openingShell = false;
    }
  }
  if (consoleView === "terminal" && !byId("console-body").hidden) shell.focus();
}

function setConsole(open, next = consoleView) {
  consoleView = next;
  const terminal = next === "terminal";
  byId("console").classList.toggle("collapsed", !open);
  byId("console-body").hidden = !open;
  const toggle = byId("toggle-console");
  const label = open ? "Collapse bottom panel" : "Expand bottom panel";
  toggle.setAttribute("aria-expanded", open);
  toggle.setAttribute("aria-label", label);
  toggle.title = label;
  byId("show-terminal").setAttribute("aria-pressed", terminal);
  byId("show-output").setAttribute("aria-pressed", !terminal);
  byId("shell").hidden = !terminal;
  byId("run-output").hidden = terminal;
  if (open && terminal) openTerminal();
}

byId("toggle-files").addEventListener("click", () => setFilesOpen(byId("files").hidden));
byId("refresh-files").addEventListener("click", () => browse(folder));
byId("parent-dir").addEventListener("click", () => browse(parent));
byId("toggle-console").addEventListener("click", () => {
  setConsole(byId("console-body").hidden);
});
byId("show-terminal").addEventListener("click", () => setConsole(true, "terminal"));
byId("show-output").addEventListener("click", () => setConsole(true, "output"));
byId("compiler-command").addEventListener("input", (event) => {
  event.target.dataset.edited = "true";
});
byId("source-view").addEventListener("mouseover", (event) => {
  highlightSourceHeatGroup(event.target.closest(".source-line.has-heat"));
});
byId("source-view").addEventListener("mouseleave", clearSourceHeatHover);

function acceptsFileDrag(event) {
  const types = Array.from(event.dataTransfer?.types || []);
  return types.includes("application/x-visasm-file") || types.includes("text/plain") || types.includes("Files");
}
function attachFileDropTarget(element, onDrop) {
  element.addEventListener("dragover", (event) => {
    if (!acceptsFileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    element.classList.add("drag-over");
  });
  element.addEventListener("dragleave", (event) => {
    if (!element.contains(event.relatedTarget)) element.classList.remove("drag-over");
  });
  element.addEventListener("drop", async (event) => {
    if (!acceptsFileDrag(event)) return;
    event.preventDefault();
    element.classList.remove("drag-over");
    await onDrop(event);
  });
}

attachFileDropTarget(byId("arguments-drop"), async (event) => {
  const files = droppedFiles(event.dataTransfer);
  if (files.length) {
    try {
      await addDroppedFilesToArguments(files);
    } catch (error) {
      status(error.message, true);
    }
  } else if (event.dataTransfer.files?.length) {
    status("Drag text files from Explorer so visasm can use their server path", true);
  }
});

attachFileDropTarget(byId("inputs-drop"), async (event) => {
  const files = droppedFiles(event.dataTransfer);
  const accepted = files.filter((file) => file.kind === "source" || file.kind === "header");
  if (!accepted.length) {
    if (files.length) status("Drag source or header files here", true);
    return;
  }
  if ([...selected.values()].some((entry) => entry.kind === "elf")) selected.clear();
  for (const file of accepted) {
    selected.set(file.path, {
      name: file.name,
      path: file.path,
      directory: false,
      kind: file.kind,
    });
  }
  renderInputs();
  for (const file of accepted) {
    await showFile(file, !activeTab() || activeTab()?.kind === "source");
  }
});

setFilesOpen(!narrow.matches);
updateEditorChrome();
browse();
request("api/config").then((config) => {
  if (typeof config.compiler === "string" && config.compiler) {
    byId("compiler-command").dataset.configuredCompiler = config.compiler;
    setDefaultCompilerCommand();
  }
}).catch((error) => status(error.message, true));

"use strict";

const $ = (selector) => document.querySelector(selector);
const params = new URLSearchParams(window.location.search);
const jobId = params.get("job_id") || "";
const STATE = {
  data: null,
  selectedRunId: null,
  filter: "all",
};
const STATUS_LABELS = {
  baseline: "Baseline",
  improved: "Faster",
  valid: "Within threshold",
  invalid: "Exceeds threshold",
  failed: "Failed",
};
const STATUS_COLORS = {
  improved: "#197040",
  valid: "#3274c7",
  invalid: "#d17b0f",
  failed: "#c43b32",
  baseline: "#778397",
};
const PRECISION_SERIES = [
  ["fp16", "#39a852"],
  ["float", "#3274c7"],
  ["double", "#e5b62f"],
  ["long_double", "#d94b45"],
];
const OWNER_COLORS = [
  "#1f77b4", "#ff7f0e", "#2ca02c", "#d62728", "#9467bd",
  "#8c564b", "#e377c2", "#7f7f7f", "#bcbd22", "#17becf",
  "#4c78a8", "#f58518", "#54a24b", "#e45756", "#72b7b2",
  "#b279a2", "#ff9da6", "#9d755d", "#bab0ac",
];
const RDD_ERROR_FLOOR = 1e-18;
const RDD_SPEEDUP_CAP = 10;
const dateFormat = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  }[char]));
}

function truncateText(value, length) {
  const text = String(value ?? "");
  return text.length > length ? text.slice(0, length - 1) + "…" : text;
}

function finite(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}

function speedupRatioFromAccRate(value) {
  const accRate = finite(value);
  return accRate === null ? null : 1 + accRate / 100;
}

function runSpeedupRatio(run) {
  if (Number(run?.run_id) === 1) return 1;
  const direct = finite(run?.speedup_ratio);
  return direct === null ? speedupRatioFromAccRate(run?.acc_rate) : direct;
}

function fmtSpeedupRatio(value) {
  const number = finite(value);
  if (number === null) return "—";
  const digits = Math.abs(number) >= 100 ? 0 : 2;
  let text = number.toFixed(digits);
  if (digits > 0) {
    text = text.replace(/0+$/, "").replace(/\.$/, "");
    if (!text.includes(".")) text += ".0";
  }
  return `${text}×`;
}

function fmtSeconds(value) {
  const number = finite(value);
  if (number === null) return "—";
  if (number === 0) return "0 s";
  if (number < 1e-6) return `${(number * 1e9).toFixed(1)} ns`;
  if (number < 1e-3) return `${(number * 1e6).toFixed(2)} µs`;
  if (number < 1) return `${(number * 1e3).toFixed(2)} ms`;
  return `${number.toFixed(3)} s`;
}

function fmtError(value, row = null) {
  const number = finite(value);
  if (number !== null) {
    if (number === 0) return "0";
    if (number >= 1e-3) return number.toFixed(4);
    return number.toExponential(2);
  }
  if (row?.run_id === 1 || /\binf\b/i.test(row?.rel_err_text || "")) return "∞";
  return "—";
}

function fmtThreshold(value) {
  const number = finite(value);
  if (number === null) return "—";
  return number < 1e-3 ? number.toExponential(1) : number.toFixed(4);
}

function fmtDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : dateFormat.format(date);
}

function precisionName(type) {
  const text = String(type || "").toLowerCase();
  if (text.includes("__fp16") || /\bfp16\b/.test(text)) return "fp16";
  if (text.includes("long double") || text.includes("__float128")) return "long-double";
  if (text.startsWith("double")) return "double";
  if (text.startsWith("float")) return "float";
  return "unknown";
}

function typeChip(type) {
  if (!type) return '<span class="type-chip unknown">unknown</span>';
  return `<span class="type-chip ${precisionName(type)}">${esc(type)}</span>`;
}

function statusBadge(run) {
  const key = typeof run === "string" ? run : run?.status;
  const safeKey = Object.prototype.hasOwnProperty.call(STATUS_LABELS, key) ? key : "valid";
  const label = typeof run === "object"
    ? run?.status_label || STATUS_LABELS[safeKey]
    : STATUS_LABELS[safeKey];
  return `<span class="status-badge ${safeKey}">${esc(label)}</span>`;
}

function precisionRing(counts) {
  const total = PRECISION_SERIES.reduce((sum, [key]) => sum + Number(counts?.[key] || 0), 0);
  const radius = 18;
  const circumference = 2 * Math.PI * radius;
  const segments = [];
  let offset = 0;
  for (const [key, color] of PRECISION_SERIES) {
    const count = Number(counts?.[key] || 0);
    if (!count) continue;
    const length = circumference * count / total;
    segments.push(
      `<circle class="precision-segment" cx="22" cy="22" r="${radius}" fill="none" ` +
      `stroke="${color}" stroke-width="5" stroke-dasharray="${length.toFixed(3)} ` +
      `${(circumference - length).toFixed(3)}" stroke-dashoffset="${(-offset).toFixed(3)}"></circle>`
    );
    offset += length;
  }
  return `<svg class="precision-ring" viewBox="0 0 44 44" aria-hidden="true">` +
    `<circle cx="22" cy="22" r="${radius}" fill="none" stroke="#d7dde6" stroke-width="5"></circle>` +
    segments.join("") +
  `</svg>`;
}

function sourceHtml(source) {
  if (!source || !source.file) return "";
  const location = `${source.file}:${source.line}`;
  const code = source.text
    ? `<code class="source-text">${esc(source.text)}</code>`
    : "";
  return `<span class="source-ref">${esc(location)}</span>${code}`;
}

function changeRows(changes) {
  if (!changes?.length) return "";
  return changes.map((change) => {
    const label = change.display_label || change.label || change.key;
    const source = sourceHtml(change.source);
    return `<div class="change-item">` +
      `<div class="change-copy">` +
        `<strong class="change-key" title="${esc(change.key)}">${esc(label)}</strong>` +
        (source ? `<span class="change-source">${source}</span>` : "") +
      `</div>` +
      `<span class="change-transition">${typeChip(change.from)}<span>→</span>${typeChip(change.to)}</span>` +
    `</div>`;
  }).join("");
}

function renderHeader(data) {
  const functions = Array.isArray(data.functions) ? data.functions : [];
  const context = [
    data.title || "Profile",
    `${functions.length} ${functions.length === 1 ? "function" : "functions"}`,
  ].join(" · ");
  $("#result-context").textContent = context;
  $("#result-context").title = functions.join(", ");
  const badge = $("#algorithm-badge");
  badge.textContent = data.algorithm || "Perci-Tuner";
  badge.hidden = !data.algorithm;
  const completed = $("#completed-at");
  completed.textContent = data.completed_at ? `Completed ${fmtDate(data.completed_at)}` : "";
  completed.dateTime = data.completed_at || "";
  completed.hidden = !data.completed_at;
  document.title = `Perci-Tuner Results · ${data.title || "Profile"}`;
}

function renderSummary(data) {
  const summary = data.summary || {};
  const bestSpeedupRatio =
    finite(summary.best_speedup_ratio)
    ?? speedupRatioFromAccRate(summary.best_acc_rate)
    ?? 1;
  const valid = Number(summary.valid_runs || 0);
  const invalid = Number(summary.invalid_runs || 0);
  const failed = Number(summary.failed_runs || 0);
  const space = summary.search_space_size == null
    ? "—"
    : Number(summary.search_space_size).toLocaleString();
  const cards = [
    {
      label: "Best Speedup Ratio",
      value: fmtSpeedupRatio(bestSpeedupRatio),
      cls: bestSpeedupRatio > 1 ? "positive" : "",
      note: summary.best_run_id === 1
        ? "Baseline remained optimal"
        : `Run #${summary.best_run_id}`,
    },
    {
      label: "Best runtime",
      value: fmtSeconds(summary.best_seconds),
      note: `Original ${fmtSeconds(summary.baseline_seconds)}`,
    },
    {
      label: "Best rel. error",
      value: fmtError(summary.best_rel_err),
      note: `Threshold ${fmtThreshold(summary.threshold)}`,
    },
    {
      label: "Evaluations",
      value: Number(summary.total_runs || 0).toLocaleString(),
      note: `${valid} valid · ${invalid} over threshold · ${failed} failed`,
    },
    {
      label: "Search time",
      value: fmtSeconds(summary.search_spent_seconds),
      note: `${Number(summary.improved_runs || 0)} above 1.0× · ${invalid} over threshold`,
    },
    {
      label: "Search space",
      value: space,
      note: "precision candidates",
    },
  ];
  $("#summary").innerHTML = cards.map((card) => (
    `<article class="summary-card">` +
      `<div class="label">${esc(card.label)}</div>` +
      `<div class="value ${card.cls || ""}">${esc(card.value)}</div>` +
      `<div class="note">${esc(card.note)}</div>` +
    `</article>`
  )).join("");
}

function strategyVariable(item) {
  const source = sourceHtml(item.source);
  const type = item.candidate_type || item.baseline_type;
  return `<div class="strategy-variable">` +
    `<div class="strategy-variable-main">` +
      `<strong>${esc(item.display_label || item.label || item.key)}</strong>` +
      (type ? typeChip(type) : "") +
    `</div>` +
    (source ? `<div class="strategy-source">${source}</div>` : "") +
  `</div>`;
}

function ownerKey(item) {
  return String(item.owner || item.kind || "other");
}

function formatLogErrorTick(value) {
  return `1e${value.toFixed(1).replace(/\.0$/, "")}`;
}

function renderRddStrategy(container, strategy) {
  const items = strategy.items || [];
  if (!items.length) {
    container.innerHTML = '<div class="best-empty">No preprocessing measurement data is available.</div>';
    return;
  }
  const owners = [];
  for (const item of items) {
    const owner = ownerKey(item);
    if (!owners.includes(owner)) owners.push(owner);
  }
  const ownerColors = new Map(
    owners.map((owner, index) => [owner, OWNER_COLORS[index % OWNER_COLORS.length]])
  );
  const points = items
    .map((item, index) => {
      const speedup = finite(item.speedup);
      const error = finite(item.relative_error);
      if (speedup === null || speedup <= 0 || error === null || error < 0) return null;
      return { ...item, index, speedup, error };
    })
    .filter(Boolean);
  const orderStrip =
    `<div class="rdd-order-strip">` +
      `<span class="rdd-order-label">Search order</span>` +
      items.map((item) => (
        `<span class="rdd-order-chip" title="${esc(item.display_label || item.label)}">` +
          `<b>#${item.rank}</b> ${esc(item.display_label || item.label)}` +
        `</span>`
      )).join("") +
    `</div>`;
  if (!points.length) {
    container.innerHTML =
      '<div class="best-empty">Measurements are unavailable for all preprocessing elements.</div>' +
      orderStrip;
    return;
  }

  const threshold = finite(strategy.threshold);
  const allDouble = finite(strategy.reference?.all_double?.relative_error);
  const errorLogs = points.map((point) =>
    Math.log10(Math.max(point.error, RDD_ERROR_FLOOR))
  );
  if (threshold !== null && threshold > 0) errorLogs.push(Math.log10(threshold));
  if (allDouble !== null) {
    errorLogs.push(Math.log10(Math.max(allDouble, RDD_ERROR_FLOOR)));
  }
  let yLow = Math.min(...errorLogs);
  let yHigh = Math.max(...errorLogs);
  if (yHigh - yLow < 0.6) {
    const center = (yLow + yHigh) / 2;
    yLow = center - 0.3;
    yHigh = center + 0.3;
  } else {
    const padding = 0.08 * (yHigh - yLow);
    yLow -= padding;
    yHigh += padding;
  }
  yHigh = Math.min(0, yHigh);

  const widths = points.map((point) => Math.min(point.speedup, RDD_SPEEDUP_CAP));
  const xMinValue = Math.min(1, ...widths);
  const xMaxValue = Math.max(1, ...widths);
  const xSpan = Math.max(0.2, xMaxValue - xMinValue);
  const xLeft = xMinValue > 2
    ? Math.max(0, xMinValue - 0.08 * xSpan)
    : Math.max(0, Math.min(xMinValue, 0.8) - 0.08 * xSpan);
  const xRight = Math.min(
    RDD_SPEEDUP_CAP,
    Math.max(1.2, xMaxValue + 0.2 * xSpan)
  );
  const width = 940, height = 410;
  const margin = { left: 72, right: 24, top: 24, bottom: 58 };
  const innerW = width - margin.left - margin.right;
  const innerH = height - margin.top - margin.bottom;
  const x = (value) => margin.left + (value - xLeft) / Math.max(1e-9, xRight - xLeft) * innerW;
  const y = (value) => margin.top + (yHigh - value) / Math.max(1e-9, yHigh - yLow) * innerH;
  const yTicks = Array.from({ length: 6 }, (_, index) =>
    yLow + (yHigh - yLow) * index / 5
  );
  const xTicks = Array.from({ length: 6 }, (_, index) =>
    xLeft + (xRight - xLeft) * index / 5
  );

  const grid = yTicks.map((tick) => {
    const py = y(tick);
    return `<line class="rdd-grid" x1="${margin.left}" x2="${width - margin.right}" ` +
      `y1="${py.toFixed(2)}" y2="${py.toFixed(2)}"></line>` +
      `<text class="rdd-axis-label" x="${margin.left - 9}" y="${(py + 3).toFixed(2)}" ` +
      `text-anchor="end">${formatLogErrorTick(tick)}</text>`;
  }).join("");
  const xGrid = xTicks.map((tick) => {
    const px = x(tick);
    return `<line class="rdd-grid" x1="${px.toFixed(2)}" x2="${px.toFixed(2)}" ` +
      `y1="${margin.top}" y2="${height - margin.bottom}"></line>` +
      `<text class="rdd-axis-label" x="${px.toFixed(2)}" y="${height - margin.bottom + 18}" ` +
      `text-anchor="middle">${fmtSpeedupRatio(tick)}</text>`;
  }).join("");

  const noSpeedupX = x(1);
  const thresholdLine = threshold !== null && threshold > 0
    ? (() => {
        const py = y(Math.log10(threshold));
        return `<line class="rdd-reference threshold" x1="${margin.left}" ` +
          `x2="${width - margin.right}" y1="${py.toFixed(2)}" y2="${py.toFixed(2)}"></line>` +
          `<text class="rdd-reference-label threshold" x="${margin.left + 6}" ` +
          `y="${(py - 6).toFixed(2)}">error threshold = ${esc(fmtThreshold(threshold))}</text>`;
      })()
    : "";
  const allDoubleLine = allDouble !== null
    ? (() => {
        const py = y(Math.log10(Math.max(allDouble, RDD_ERROR_FLOOR)));
        return `<line class="rdd-reference all-double" x1="${margin.left}" ` +
          `x2="${width - margin.right}" y1="${py.toFixed(2)}" y2="${py.toFixed(2)}"></line>` +
          `<text class="rdd-reference-label all-double" x="${margin.left + 6}" ` +
          `y="${(py - 6).toFixed(2)}">all double error = ${esc(fmtError(allDouble))}</text>`;
      })()
    : "";

  const pointMarkup = points.map((point) => {
    const displayX = Math.min(point.speedup, RDD_SPEEDUP_CAP);
    const displayY = Math.min(0, Math.log10(Math.max(point.error, RDD_ERROR_FLOOR)));
    const px = x(displayX), py = y(displayY);
    const color = ownerColors.get(ownerKey(point));
    let shape;
    if (point.error > 1) {
      shape = `<polygon class="rdd-point" points="${px.toFixed(2)},${(py - 8).toFixed(2)} ` +
        `${(px + 7).toFixed(2)},${(py + 5).toFixed(2)} ` +
        `${(px - 7).toFixed(2)},${(py + 5).toFixed(2)}" fill="#dc2626"></polygon>`;
    } else if (point.speedup > RDD_SPEEDUP_CAP) {
      shape = `<polygon class="rdd-point" points="${(px - 8).toFixed(2)},${py.toFixed(2)} ` +
        `${(px + 5).toFixed(2)},${(py - 7).toFixed(2)} ` +
        `${(px + 5).toFixed(2)},${(py + 7).toFixed(2)}" fill="#d97706"></polygon>`;
    } else {
      shape = `<circle class="rdd-point" cx="${px.toFixed(2)}" cy="${py.toFixed(2)}" ` +
        `r="6" fill="${color}"></circle>`;
    }
    const aria = `Run element ${point.display_label || point.label}: ` +
      `relative error ${fmtError(point.error)}, Speedup Ratio ${fmtSpeedupRatio(point.speedup)}`;
    const hitArea = `<circle class="rdd-hit" cx="${px.toFixed(2)}" cy="${py.toFixed(2)}" ` +
      `r="14" fill="transparent"></circle>`;
    return `<g class="rdd-point-group" data-index="${point.index}" tabindex="0" ` +
      `role="img" aria-label="${esc(aria)}">` +
        `${hitArea}${shape}` +
      `</g>`;
  }).join("");

  const ownerLegend = owners.slice(0, 10).map((owner, index) => (
    `<span><i class="owner-dot owner-${index}"></i>${esc(owner)}</span>`
  )).join("");
  const moreOwners = owners.length > 10
    ? `<span class="rdd-more-owners">+${owners.length - 10} more</span>`
    : "";
  const allDoubleLegend = allDouble !== null
    ? '<span><i class="line-swatch all-double"></i>all double error</span>'
    : "";
  const toolbarLegend =
    `<div class="rdd-legend">` +
      `<span class="rdd-legend-title">Same owner = same color</span>` +
      ownerLegend +
      moreOwners +
      `<span><i class="line-swatch threshold"></i>error threshold</span>` +
      allDoubleLegend +
      `<span><i class="line-swatch baseline"></i>Speedup Ratio = 1.0×</span>` +
    `</div>`;

  container.innerHTML =
    `<div class="rdd-scatter">` +
      `<svg class="rdd-scatter-svg" viewBox="0 0 ${width} ${height}" ` +
        `role="img" aria-label="RDD preprocessing scatter plot">` +
        grid +
        xGrid +
        `<line class="rdd-reference baseline" x1="${noSpeedupX.toFixed(2)}" ` +
          `x2="${noSpeedupX.toFixed(2)}" y1="${margin.top}" y2="${height - margin.bottom}"></line>` +
        `<text class="rdd-reference-label baseline" x="${(noSpeedupX + 6).toFixed(2)}" ` +
          `y="${margin.top + 13}">1.0×</text>` +
        thresholdLine +
        allDoubleLine +
        `<line class="rdd-axis" x1="${margin.left}" x2="${width - margin.right}" ` +
          `y1="${height - margin.bottom}" y2="${height - margin.bottom}"></line>` +
        `<line class="rdd-axis" x1="${margin.left}" x2="${margin.left}" ` +
          `y1="${margin.top}" y2="${height - margin.bottom}"></line>` +
        `<text class="rdd-axis-title" x="${margin.left + innerW / 2}" y="${height - 12}" ` +
          `text-anchor="middle">Speedup Ratio (baseline time / lowered-config time)</text>` +
        `<text class="rdd-axis-title" x="17" y="${margin.top + innerH / 2}" ` +
          `text-anchor="middle" transform="rotate(-90 17 ${margin.top + innerH / 2})">` +
          `Precision sensitivity: log10(relative final-output error)</text>` +
        pointMarkup +
        `<g class="rdd-hover-card" visibility="hidden" pointer-events="none">` +
          `<rect width="286" height="92" rx="5"></rect>` +
          `<text class="rdd-hover-title" x="10" y="19"></text>` +
          `<text class="rdd-hover-line" x="10" y="38"></text>` +
          `<text class="rdd-hover-line" x="10" y="57"></text>` +
          `<text class="rdd-hover-line" x="10" y="76"></text>` +
        `</g>` +
      `</svg>` +
    `</div>` +
    toolbarLegend +
    orderStrip;

  const svg = container.querySelector(".rdd-scatter-svg");
  const card = svg.querySelector(".rdd-hover-card");
  const cardTitle = card.querySelector(".rdd-hover-title");
  const cardLines = [...card.querySelectorAll(".rdd-hover-line")];
  const showPoint = (group) => {
    const point = points[Number(group.dataset.index)];
    const source = point.source;
    const sourceText = truncateText(source
      ? `${source.file}:${source.line}` +
        (source.text ? `  ${truncateText(source.text, 34)}` : "")
      : "Source location unavailable", 44);
    cardTitle.textContent = point.display_label || point.label || point.key;
    cardLines[0].textContent = sourceText;
    cardLines[1].textContent =
      `rel error ${fmtError(point.error)} · Speedup Ratio ${fmtSpeedupRatio(point.speedup)}`;
    cardLines[2].textContent =
      `sorted #${point.rank}` +
      (point.original_rank ? ` · original #${point.original_rank}` : "");
    const displayX = Math.min(point.speedup, RDD_SPEEDUP_CAP);
    const displayY = Math.min(0, Math.log10(Math.max(point.error, RDD_ERROR_FLOOR)));
    const px = x(displayX), py = y(displayY);
    const tx = clamp(px + 12, 6, width - 292);
    const ty = clamp(py - 102, 6, height - 100);
    card.setAttribute("transform", `translate(${tx.toFixed(2)} ${ty.toFixed(2)})`);
    card.setAttribute("visibility", "visible");
  };
  const hidePoint = () => card.setAttribute("visibility", "hidden");
  svg.querySelectorAll(".rdd-point-group").forEach((group) => {
    group.addEventListener("mouseenter", () => showPoint(group));
    group.addEventListener("focus", () => showPoint(group));
    group.addEventListener("mouseleave", hidePoint);
    group.addEventListener("blur", hidePoint);
  });
}

function renderStrategy(data) {
  const card = $("#strategy-card");
  const strategy = data.strategy;
  if (!strategy) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  $("#strategy-title").textContent = strategy.title || "Preprocessing";
  $("#strategy-description").textContent = strategy.description || "";
  const cache = strategy.cache;
  const cacheBadge = cache
    ? `<span class="preprocess-badge ${esc(cache.status || "")}">${esc(cache.label || cache.status)}</span>`
    : "";
  $("#strategy-meta").innerHTML =
    cacheBadge +
    (strategy.meta ? `<span>${esc(strategy.meta)}</span>` : "");
  const content = $("#strategy-content");

  if (strategy.kind === "pedd") {
    const items = strategy.items || [];
    content.innerHTML = items.length
      ? `<div class="strategy-list">${items.map(strategyVariable).join("")}</div>`
      : `<div class="best-empty">${esc(strategy.empty || "No variables were pruned.")}</div>`;
    return;
  }

  if (strategy.kind === "rdd" || strategy.kind === "rdd_fast") {
    renderRddStrategy(content, strategy);
    return;
  }

  if (strategy.kind === "hidd") {
    const levels = strategy.levels || [];
    const order = strategy.order || [];
    const levelsHtml = levels.length
      ? `<div class="partition-levels">${levels.map((level) => {
          const groups = (level.groups || []).map((group) => (
            `<div class="partition-group">` +
              `<span class="partition-group-id">Group ${esc(group.id)}</span>` +
              `<div class="partition-group-items">` +
                (group.items || []).map((item) => (
                  `<div class="partition-item">` +
                    `<strong>${esc(item.display_label || item.label || item.key)}</strong>` +
                    (sourceHtml(item.source)
                      ? `<span class="strategy-source">${sourceHtml(item.source)}</span>`
                      : "") +
                  `</div>`
                )).join("") +
              `</div>` +
            `</div>`
          )).join("");
          return `<div class="partition-level">` +
            `<div class="partition-level-title">Partition level ${level.level}</div>` +
            `<div class="partition-groups">${groups}</div>` +
          `</div>`;
        }).join("")}</div>`
      : '<div class="best-empty">No partition levels are available.</div>';
    const orderHtml = order.length
      ? `<div class="topological-order">` +
          `<h3>Topological order</h3>` +
          `<div class="order-list">${order.map((item) => {
            const source = sourceHtml(item.source);
            return `<div class="order-item compact">` +
              `<span class="order-rank">#${item.rank}</span>` +
              `<div class="order-copy">` +
                `<div class="order-title"><strong>${esc(item.display_label || item.label)}</strong></div>` +
                (source ? `<div class="strategy-source">${source}</div>` : "") +
              `</div>` +
            `</div>`;
          }).join("")}</div>` +
        `</div>`
      : "";
    content.innerHTML = levelsHtml + orderHtml;
    return;
  }

  content.innerHTML = "";
}

function renderTrajectory(data) {
  const container = $("#trajectory");
  const runs = Array.isArray(data.runs) ? data.runs : [];
  const points = runs
    .map((run) => {
      const speedupRatio = runSpeedupRatio(run);
      return speedupRatio === null ? null : { ...run, speedupRatio };
    })
    .filter(Boolean);
  const meta = $("#trajectory-meta");
  if (!points.length || (points.length === 1 && runs.length === 1)) {
    container.innerHTML = '<div class="chart-empty">Only the baseline configuration was evaluated.</div>';
    meta.textContent = "";
    return;
  }

  const width = 900, height = 300;
  const margin = { left: 78, right: 18, top: 18, bottom: 38 };
  const innerW = width - margin.left - margin.right;
  const innerH = height - margin.top - margin.bottom;
  const xValues = points.map((point) => point.run_id);
  const yValues = points.map((point) => point.speedupRatio);
  const xMin = Math.min(...xValues);
  const xMax = Math.max(...xValues, xMin + 1);
  let yMin = Math.min(1, ...yValues);
  let yMax = Math.max(1, ...yValues);
  const ySpread = Math.max(0.1, yMax - yMin);
  yMin -= ySpread * 0.12;
  yMax += ySpread * 0.12;
  const x = (value) => margin.left + (value - xMin) / (xMax - xMin) * innerW;
  const y = (value) => margin.top + (yMax - value) / (yMax - yMin) * innerH;

  const yTicks = Array.from({ length: 5 }, (_, index) =>
    yMin + (yMax - yMin) * index / 4
  );
  const xTickCount = Math.min(6, xMax - xMin + 1);
  const xTicks = [...new Set(Array.from({ length: xTickCount }, (_, index) =>
    Math.round(xMin + (xMax - xMin) * index / Math.max(1, xTickCount - 1))
  ))];

  const ordered = points.slice().sort((a, b) => a.run_id - b.run_id);
  const trajectory = ordered
    .map((point, index) => `${index ? "L" : "M"} ${x(point.run_id).toFixed(2)} ${y(point.speedupRatio).toFixed(2)}`)
    .join(" ");

  let best = 1;
  let bestPath = `M ${x(ordered[0].run_id).toFixed(2)} ${y(1).toFixed(2)}`;
  for (const point of ordered.slice(1)) {
    if (
      (point.status === "improved" || point.status === "valid")
      && point.speedupRatio > best
    ) {
      best = point.speedupRatio;
      bestPath += ` H ${x(point.run_id).toFixed(2)} V ${y(best).toFixed(2)}`;
    }
  }
  bestPath += ` H ${x(ordered[ordered.length - 1].run_id).toFixed(2)}`;

  const grid = yTicks.map((tick) => {
    const py = y(tick);
    return `<line class="chart-grid" x1="${margin.left}" x2="${width - margin.right}" ` +
      `y1="${py.toFixed(2)}" y2="${py.toFixed(2)}"></line>` +
      `<text class="chart-label" x="${margin.left - 8}" y="${(py + 3).toFixed(2)}" ` +
      `text-anchor="end">${fmtSpeedupRatio(tick)}</text>`;
  }).join("");
  const xAxisTicks = xTicks.map((tick) => (
    `<text class="chart-label" x="${x(tick).toFixed(2)}" y="${height - 14}" ` +
    `text-anchor="middle">#${tick}</text>`
  )).join("");
  const pointNodes = ordered.map((point) => {
    const px = x(point.run_id), py = y(point.speedupRatio);
    const selected = point.run_id === STATE.selectedRunId ? " selected" : "";
    const statusLabel = point.status_label || STATUS_LABELS[point.status] || point.status;
    const title = `Run #${point.run_id} · ${statusLabel} · ` +
      `Speedup Ratio ${fmtSpeedupRatio(point.speedupRatio)} · ${fmtSeconds(point.seconds)}`;
    return `<circle class="run-point ${esc(point.status)}${selected}" data-run-id="${point.run_id}" ` +
      `cx="${px.toFixed(2)}" cy="${py.toFixed(2)}" r="${point.status === "baseline" ? 5.5 : 5}">` +
      `<title>${esc(title)}</title></circle>`;
  }).join("");

  const peak = Math.max(...yValues);
  meta.textContent =
    `${ordered.length} plotted · peak ${fmtSpeedupRatio(peak)}` +
    (runs.length > ordered.length ? ` · ${runs.length - ordered.length} without numeric Speedup Ratio` : "");

  container.innerHTML =
    `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Search Speedup Ratio trajectory">` +
      grid +
      `<line class="chart-axis" x1="${margin.left}" x2="${width - margin.right}" ` +
        `y1="${height - margin.bottom}" y2="${height - margin.bottom}"></line>` +
      `<line class="chart-baseline" x1="${margin.left}" x2="${width - margin.right}" ` +
        `y1="${y(1).toFixed(2)}" y2="${y(1).toFixed(2)}"></line>` +
      `<text class="chart-reference-label" x="${width - margin.right}" ` +
        `y="${(y(1) - 6).toFixed(2)}" text-anchor="end">1.0×</text>` +
      xAxisTicks +
      `<path class="trajectory-line" d="${trajectory}"></path>` +
      `<path class="best-line" d="${bestPath}"></path>` +
      pointNodes +
      `<text class="chart-axis-title" x="15" y="${margin.top + innerH / 2}" ` +
        `text-anchor="middle" transform="rotate(-90 15 ${margin.top + innerH / 2})">` +
        `Speedup Ratio</text>` +
      `<text class="chart-label" x="${margin.left + innerW / 2}" y="${height - 2}" ` +
        `text-anchor="middle">Evaluation order</text>` +
    `</svg>`;

  container.querySelectorAll(".run-point").forEach((point) => {
    point.addEventListener("click", () => selectRun(Number(point.dataset.runId)));
  });
}

function sampledRuns(data) {
  const runs = Array.isArray(data.runs) ? data.runs : [];
  const maxNodes = 500;
  if (runs.length <= maxNodes) return { runs, truncated: false };
  const keep = new Set([
    runs[0]?.run_id,
    runs[runs.length - 1]?.run_id,
    data.summary?.best_run_id,
  ].filter((value) => value !== undefined));
  const step = Math.ceil(runs.length / maxNodes);
  runs.forEach((run, index) => {
    if (index % step === 0) keep.add(run.run_id);
  });
  return {
    runs: runs.filter((run) => keep.has(run.run_id)),
    truncated: true,
  };
}

function renderLineage(data) {
  const container = $("#lineage");
  const note = $("#lineage-note");
  const sampled = sampledRuns(data);
  const runs = sampled.runs;
  if (!runs.length) {
    container.innerHTML = '<div class="chart-empty">No evaluation history is available.</div>';
    note.hidden = true;
    return;
  }

  const baseline = runs.find((run) => run.run_id === 1) || null;
  const groups = [];
  if (baseline) groups.push({ label: "Original", runs: [baseline] });
  const byParent = new Map();
  const parentOrder = [];
  for (const run of runs) {
    if (run.run_id === 1) continue;
    const parent = run.parent || 0;
    if (!byParent.has(parent)) {
      byParent.set(parent, []);
      parentOrder.push(parent);
    }
    byParent.get(parent).push(run);
  }
  for (const parent of parentOrder) {
    groups.push({ label: `Parent #${parent}`, runs: byParent.get(parent) });
  }

  const bestId = data.summary?.best_run_id;
  container.innerHTML = groups.map((group) => {
    const nodes = group.runs.map((run) => {
      const speedupRatio = runSpeedupRatio(run);
      const statusLabel = run.status_label || STATUS_LABELS[run.status] || run.status;
      const caption = speedupRatio === null ? statusLabel : fmtSpeedupRatio(speedupRatio);
      const selected = run.run_id === STATE.selectedRunId ? " selected" : "";
      const best = run.run_id === bestId ? " best" : "";
      const title = `Run #${run.run_id}\n${statusLabel}\n` +
        `Speedup Ratio: ${fmtSpeedupRatio(speedupRatio)}\nChanges: ${run.changes?.length || 0}`;
      return `<button type="button" class="run-node ${esc(run.status)}${best}${selected}" ` +
        `data-run-id="${run.run_id}" aria-label="${esc(title)}" title="${esc(title)}">` +
          `<span class="node-ring">` +
            precisionRing(run.precision_counts) +
            `<span class="node-core">${run.run_id}</span>` +
          `</span>` +
          (best ? '<span class="best-check" aria-hidden="true">✓</span>' : "") +
          `<span class="node-caption">${esc(caption)}</span>` +
        `</button>`;
    }).join("");
    return `<div class="lineage-row">` +
      `<div class="lineage-label">${esc(group.label)}</div>` +
      `<div class="lineage-lane">${nodes}</div>` +
    `</div>`;
  }).join("");

  note.hidden = !sampled.truncated;
  if (sampled.truncated) {
    note.textContent =
      `Showing ${runs.length} representative evaluations from ${data.runs.length}; the table contains the ordered history.`;
  }
  container.querySelectorAll(".run-node").forEach((node) => {
    node.addEventListener("click", () => selectRun(Number(node.dataset.runId)));
  });
}

function renderBestConfig(data) {
  const container = $("#best-config");
  const best = (data.runs || []).find((run) => run.run_id === data.summary?.best_run_id);
  if (!best) {
    container.innerHTML = '<div class="best-empty">Best configuration data is unavailable.</div>';
    return;
  }
  const facts =
    `<div class="best-summary">` +
      `<div class="best-fact"><span>Best run</span><strong>#${best.run_id}</strong></div>` +
      `<div class="best-fact"><span>Speedup Ratio</span><strong>${esc(fmtSpeedupRatio(runSpeedupRatio(best)))}</strong></div>` +
      `<div class="best-fact"><span>Runtime</span><strong>${esc(fmtSeconds(data.summary?.best_seconds))}</strong></div>` +
    `</div>`;
  const body = best.changes?.length
    ? `<div class="change-list">${changeRows(best.changes)}</div>`
    : '<div class="best-empty">Baseline configuration remained optimal; no precision changes were kept.</div>';
  const shortPath = String(data.best_config_path || "").split(/[\\/]/).slice(-2).join("/");
  const config = data.best_config_path
    ? `<p class="card-note" title="${esc(data.best_config_path)}">Config: <code>${esc(shortPath)}</code></p>`
    : "";
  container.innerHTML = facts + body + config;
}

function renderDetail(data) {
  const run = (data.runs || []).find((item) => item.run_id === STATE.selectedRunId);
  const title = $("#detail-title");
  const status = $("#detail-status");
  const container = $("#run-detail");
  if (!run) {
    title.textContent = "Run";
    status.innerHTML = "";
    container.innerHTML = '<p class="card-note">No evaluation selected.</p>';
    return;
  }
  title.textContent = `Run #${run.run_id}`;
  status.innerHTML = statusBadge(run);
  const facts = [
    ["Parent", `#${run.parent || 0}`],
    ["Speedup Ratio", fmtSpeedupRatio(runSpeedupRatio(run))],
    ["Runtime", fmtSeconds(run.seconds)],
    ["Compile time", fmtSeconds(run.compile_seconds)],
    ["Rel. error", fmtError(run.rel_err, run)],
    ["Result", run.result_text || "—"],
  ];
  const factHtml = facts.map(([label, value]) => (
    `<div class="detail-fact"><span>${esc(label)}</span>` +
    `<strong title="${esc(value)}">${esc(value)}</strong></div>`
  )).join("");
  const changes = run.changes?.length
    ? `<div class="change-list">${changeRows(run.changes)}</div>`
    : '<p class="card-note">No precision changes from the baseline configuration.</p>';
  container.innerHTML = `<div class="detail-grid">${factHtml}</div>${changes}`;
}

function renderFilters(data) {
  const counts = {};
  for (const run of data.runs || []) {
    counts[run.status] = (counts[run.status] || 0) + 1;
  }
  const filters = [
    ["all", "All", data.runs?.length || 0],
    ["improved", "Faster", counts.improved || 0],
    ["valid", "Within threshold", counts.valid || 0],
    ["invalid", "Exceeds threshold", counts.invalid || 0],
    ["failed", "Failed", counts.failed || 0],
    ["baseline", "Baseline", counts.baseline || 0],
  ];
  $("#run-filters").innerHTML = filters.map(([key, label, count]) => (
    `<button type="button" data-filter="${key}" aria-pressed="${String(STATE.filter === key)}" ` +
      `title="${count} evaluation${count === 1 ? "" : "s"}">${esc(label)} · ${count}</button>`
  )).join("");
  $("#run-filters").querySelectorAll("button").forEach((button) => {
    button.addEventListener("click", () => {
      STATE.filter = button.dataset.filter || "all";
      renderFilters(data);
      renderTable(data);
    });
  });
}

function renderTable(data) {
  const all = Array.isArray(data.runs) ? data.runs : [];
  const filtered = STATE.filter === "all"
    ? all
    : all.filter((run) => run.status === STATE.filter);
  const limit = 500;
  const visible = filtered.slice(0, limit);
  const body = $("#run-table-body");
  if (!visible.length) {
    body.innerHTML = '<tr><td class="empty" colspan="7">No evaluations match this filter.</td></tr>';
  } else {
    body.innerHTML = visible.map((run) => {
      const selected = run.run_id === STATE.selectedRunId ? "selected" : "";
      const changes = run.changes || [];
      const preview = changes.length
        ? `${changes.length} change${changes.length === 1 ? "" : "s"} · ` +
          changes.slice(0, 2).map((change) => {
            const label = change.display_label || change.label || change.key;
            return `${label}: ${change.from} → ${change.to}`;
          }).join("; ")
        : "None";
      const fullChanges = changes.length
        ? changes.map((change) => {
            const label = change.display_label || change.label || change.key;
            return `${label}: ${change.from} → ${change.to}`;
          }).join("\n")
        : "No precision changes";
      return `<tr class="${selected}" data-run-id="${run.run_id}">` +
        `<td class="mono">#${run.run_id}</td>` +
        `<td class="mono">#${run.parent || 0}</td>` +
        `<td>${statusBadge(run)}</td>` +
        `<td class="num mono">${esc(fmtSpeedupRatio(runSpeedupRatio(run)))}</td>` +
        `<td class="num mono">${esc(fmtSeconds(run.seconds))}</td>` +
        `<td class="num mono">${esc(fmtError(run.rel_err, run))}</td>` +
        `<td class="changes-cell" title="${esc(fullChanges)}">${esc(preview)}</td>` +
      `</tr>`;
    }).join("");
  }
  const note = $("#table-note");
  note.hidden = filtered.length <= limit;
  if (filtered.length > limit) {
    note.textContent = `Showing the first ${limit} of ${filtered.length} matching evaluations.`;
  }
  body.querySelectorAll("tr[data-run-id]").forEach((row) => {
    row.addEventListener("click", () => selectRun(Number(row.dataset.runId)));
  });
}

function syncSelection() {
  document.querySelectorAll(".run-point, .run-node, tr[data-run-id]").forEach((element) => {
    element.classList.toggle(
      "selected",
      Number(element.dataset.runId) === STATE.selectedRunId
    );
  });
}

function selectRun(runId) {
  STATE.selectedRunId = runId;
  syncSelection();
  renderDetail(STATE.data);
}

function renderAll(data) {
  renderHeader(data);
  renderSummary(data);
  renderStrategy(data);
  renderTrajectory(data);
  renderLineage(data);
  renderBestConfig(data);
  renderFilters(data);
  renderTable(data);
  renderDetail(data);
}

async function loadReport() {
  if (!jobId) {
    throw new Error("Missing Perci-Tuner job id");
  }
  const response = await fetch("/api/perci/jobs/" + encodeURIComponent(jobId) + "/report");
  let data = {};
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  if (!response.ok) {
    throw new Error(data.error || response.statusText || "Unable to load Perci-Tuner results");
  }
  STATE.data = data;
  STATE.selectedRunId = data.summary?.best_run_id ?? data.runs?.[0]?.run_id ?? null;
  renderAll(data);
}

loadReport()
  .then(() => {
    $("#loading").hidden = true;
    $("#content").hidden = false;
  })
  .catch((error) => {
    $("#loading").hidden = true;
    const panel = $("#error");
    panel.hidden = false;
    panel.textContent = error.message;
  });

(function () {
  "use strict";

  const $ = (sel) => document.querySelector(sel);
  const SVGNS = "http://www.w3.org/2000/svg";

  const FUNCS = DATA.functions;
  const functionIndices = new Map(FUNCS.map((fn, index) => [fn, index]));
  const functionLookup = new Map();
  FUNCS.forEach((fn, index) => {
    for (const key of [fn.raw_name, fn.display, fn.name]) {
      if (key && !functionLookup.has(key)) functionLookup.set(key, index);
    }
  });
  let cfgCountMax = 1;
  for (const fn of FUNCS) {
    cfgCountMax = Math.max(cfgCountMax, fn.exec_count ?? 0);
    for (const block of fn.blocks) {
      cfgCountMax = Math.max(cfgCountMax, block.count ?? 0);
    }
  }
  const cfgCountLog = Math.log1p(cfgCountMax);
  const sourceHeatEnabled = Boolean(DATA.profile);
  const SOURCE_HEAT_ALPHA = 0.62;
  const HOTSPOT_ERROR_FLOOR = 1e-18;

  let query = "";
  let sortKey = "flow";
  let sortDir = -1;
  const perciSelected = new Set();
  let overviewItems = [];
  let hotspotSelectionIds = [];
  let current = -1;
  let selected = null;
  let sourceOpen = true;
  let blockSort = "layout";
  let activeView = "overview";
  let overviewTab = DATA.function_sensitivity ? "hotspot" : "profiling";
  let parentView = "overview";
  let parentFunction = -1;
  let applyingHash = false;
  let hashReady = false;
  const functionsOpen = { callgraph: true, function: true };
  const inspectorOpen = { callgraph: true, function: true };
  const compactPanels = { callgraph: null, function: null };
  const compact = window.matchMedia("(max-width: 900px)");
  const graphs = {
    callgraph: { svg: $("#cg"), canvas: $("#cg-canvas"), nodeClass: ".cg-node", min: 0.05, max: 4, fitMax: 1.6 },
    function: {
      svg: $("#cfg"),
      canvas: $("#canvas"),
      nodeClass: ".bb",
      min: 0.1,
      max: 3.5,
      fitMax: 1.4,
      blocks: new Map(),
    },
  };

  // ---------------------------------------------------------------- utils
  const fmt = (n) => {
    if (n === null || n === undefined) return "\u2014";
    if (n >= 1e9) return (n / 1e9).toFixed(2) + "G";
    if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
    if (n >= 1e4) return (n / 1e3).toFixed(1) + "k";
    return n.toLocaleString();
  };
  const formatRuntime = (ns) => {
    if (typeof ns !== "number" || !(ns >= 0)) return "\u2014";
    if (ns >= 1e9) return (ns / 1e9).toFixed(3) + " s";
    if (ns >= 1e6) return (ns / 1e6).toFixed(3) + " ms";
    if (ns >= 1e3) return (ns / 1e3).toFixed(3) + " \u00b5s";
    return Math.round(ns) + " ns";
  };
  const formatPercent = (fraction) => {
    if (!(fraction >= 0)) return "\u2014";
    const percent = fraction * 100;
    if (percent > 0 && percent < 0.01) return "<0.01%";
    return percent.toFixed(percent >= 10 ? 1 : 2) + "%";
  };
  const short = (s, n) => (s.length > n ? s.slice(0, n - 1) + "\u2026" : s);
  const esc = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const finiteMetric = (value) => {
    if (value === null || value === undefined || value === "") return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  };

  const STOPS = [
    [0.0, [226, 234, 244]],
    [0.38, [122, 170, 230]],
    [0.72, [245, 172, 68]],
    [1.0, [225, 62, 50]],
  ];
  function heat(t, alpha = 1) {
    if (!(t > 0)) return alpha < 1 ? `rgba(233, 238, 245, ${alpha})` : "#e9eef5";
    let i = 1;
    while (i < STOPS.length - 1 && t > STOPS[i][0]) i++;
    const [t0, c0] = STOPS[i - 1];
    const [t1, c1] = STOPS[i];
    const u = (t - t0) / (t1 - t0);
    const c = c0.map((v, j) => Math.round(v + (c1[j] - v) * u));
    return alpha < 1
      ? `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${alpha})`
      : `rgb(${c[0]} ${c[1]} ${c[2]})`;
  }
  // ------------------------------------------------------------- sidebar
  const flowOrder = FUNCS.slice().sort((a, b) => b.flow - a.flow);
  const DEBUG_LOCATION_RE = /^(.+?):(0|[1-9]\d*)(?::(\d+))?$/;

  function hasSourceCode(fn) {
    const sourceFiles = DATA.source_files || {};
    return (fn.blocks || []).some((block) =>
      (block.insts || []).some((inst) => {
        if (inst.data) return false;
        const match = DEBUG_LOCATION_RE.exec(inst.debug || "");
        if (!match) return false;
        const file = DATA.instruction_files?.[inst.addr] ?? match[1];
        return Object.prototype.hasOwnProperty.call(sourceFiles, file);
      })
    );
  }

  const sourceAvailability = new Map(FUNCS.map((fn) => [fn, hasSourceCode(fn)]));

  function markOverviewSourceState(fragment) {
    for (const row of fragment.querySelectorAll("tr[data-function]")) {
      const fn = FUNCS[Number(row.dataset.function)];
      row.classList.toggle("no-source", Boolean(fn) && !sourceAvailability.get(fn));
    }
  }

  function filtered(items) {
    if (!query) return items.slice();
    try {
      const re = new RegExp(query, "i");
      return items.filter((f) => re.test(f.raw_name) || re.test(f.display));
    } catch {
      return items.filter((f) => f.display.toLowerCase().includes(query.toLowerCase()));
    }
  }

  function renderMeta() {
    const s = DATA.summary;
    $("#report-name").textContent = DATA.title;
    $("#report-name").title = [DATA.title, DATA.binary].filter(Boolean).join("\n");
    const runtime = formatRuntime(DATA.run_duration_ns);
    const generated = DATA.generated || "\u2014";
    $("#report-meta").innerHTML =
      `<span>Run time <strong>${esc(runtime)}</strong></span>` +
      `<span>Generated <strong>${esc(generated)}</strong></span>`;
    $("#report-meta").title = DATA.binary || "";
    document.title += ` · ${DATA.title}`;
    $("#summary").innerHTML = [
      ["Functions", fmt(s.functions)],
      ["Basic blocks", fmt(s.blocks)],
    ]
      .map(([k, v]) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div></div>`)
      .join("");
  }

  function renderList() {
    const source = flowOrder.filter((fn) => cgGeom.byId.has(fn.raw_name));
    const items = filtered(source);
    const box = $("#funclist");
    box.innerHTML = "";
    const frag = document.createDocumentFragment();
    items.slice(0, 600).forEach((fn) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "funcrow";
      row.dataset.id = fn.raw_name;
      row.innerHTML =
        `<span class="name" title="${esc(fn.display)}">${esc(fn.display)}</span>` +
        `<span class="cnt" title="Total block executions">${fmt(fn.flow)}</span>`;
      row.addEventListener("click", () => selectCGNode(fn.raw_name));
      frag.appendChild(row);
    });
    if (!items.length || items.length > 600) {
      const note = document.createElement("p");
      note.className = "empty";
      note.textContent = items.length ? `${fmt(items.length - 600)} more functions. Refine the filter to find them.` : "No matching functions";
      frag.appendChild(note);
    }
    box.appendChild(frag);
    highlightList();
  }

  function renderGlobalSearchResults(forceOpen = false) {
    const input = $("#global-search");
    const box = $("#global-search-results");
    const open = forceOpen || document.activeElement === input;
    if (!open || !query) {
      box.hidden = true;
      input.setAttribute("aria-expanded", "false");
      return;
    }
    const items = filtered(flowOrder).slice(0, 10);
    box.innerHTML = items.length
      ? items.map((fn) => {
          const index = functionIndices.get(fn);
          return `<button type="button" class="search-result" role="option" data-function="${index}">` +
            `<span class="name">${esc(fn.display)}</span>` +
            `<span class="cnt" title="Block exec sum">${fmt(fn.flow)}</span></button>`;
        }).join("")
      : '<p class="empty">No matching functions</p>';
    box.hidden = false;
    input.setAttribute("aria-expanded", "true");
  }

  function highlightList() {
    document.querySelectorAll("#funclist .funcrow").forEach((row) => {
      const isSelected = row.dataset.id === cgSelected;
      row.classList.toggle("selected", isSelected);
      row.setAttribute("aria-pressed", String(isSelected));
    });
  }

  // ------------------------------------------------------------ overview
  function perciFunctionId(fn, index) {
    return fn.raw_name || fn.display || String(index);
  }

  function profileSelectionIds() {
    return overviewItems
      .filter((fn) => sourceAvailability.get(fn))
      .map((fn) => perciFunctionId(fn, functionIndices.get(fn)));
  }

  function hidePerciNotes() {
    document.querySelectorAll(".perci-note").forEach((note) => {
      note.hidden = true;
      note.textContent = "";
    });
  }

  function syncPerciSelection() {
    document.querySelectorAll("input.function-select").forEach((checkbox) => {
      const checked = perciSelected.has(checkbox.dataset.functionId);
      checkbox.checked = checked;
      checkbox.closest("tr")?.classList.toggle("perci-selected", checked);
    });
    updatePerciControls();
  }

  function renderOverview() {
    const items = filtered(FUNCS);
    const key = sortKey;
    const val = (f) => {
      if (key === "name") return f.display.toLowerCase();
      if (key === "entry") return f.exec_count || 0;
      if (key === "blocks") return f.bb_count;
      return f.flow;
    };
    items.sort((a, b) => {
      const va = val(a), vb = val(b);
      if (va < vb) return -1 * sortDir;
      if (va > vb) return 1 * sortDir;
      return a.display.localeCompare(b.display);
    });
    overviewItems = items.slice(0, 1500);
    const body = $("#overview-body");
    body.innerHTML = "";
    const frag = document.createDocumentFragment();
    overviewItems.forEach((fn) => {
      const tr = document.createElement("tr");
      const index = functionIndices.get(fn);
      const id = perciFunctionId(fn, index);
      const selectable = Boolean(sourceAvailability.get(fn));
      const checked = selectable && perciSelected.has(id);
      tr.dataset.function = index;
      tr.classList.toggle("perci-selected", checked);
      tr.innerHTML =
        `<td class="select-col">${selectable
          ? `<input type="checkbox" class="function-select" ` +
            `data-function-id="${esc(id)}" aria-label="Select ${esc(fn.display)}"${checked ? " checked" : ""}>`
          : ""}</td>` +
        `<td class="fname"><button type="button" title="${esc(fn.display)}">${esc(short(fn.display, 70))}</button></td>` +
        `<td class="num">${fmt(fn.flow)}</td>` +
        `<td class="num">${fmt(fn.exec_count)}</td>` +
        `<td class="num">${fn.bb_count}</td>`;
      const checkbox = tr.querySelector(".function-select");
      if (checkbox) {
        checkbox.addEventListener("click", (event) => event.stopPropagation());
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) perciSelected.add(id);
          else perciSelected.delete(id);
          hidePerciNotes();
          syncPerciSelection();
        });
      }
      tr.addEventListener("click", (event) => {
        if (event.target.closest("input")) return;
        showFunction(index);
      });
      frag.appendChild(tr);
    });
    if (!items.length || items.length > 1500) {
      const row = document.createElement("tr");
      const cell = row.insertCell();
      cell.colSpan = 5;
      cell.className = "empty";
      cell.textContent = items.length ? `${fmt(items.length - 1500)} more functions. Refine the filter to find them.` : "No matching functions";
      frag.appendChild(row);
    }
    markOverviewSourceState(frag);
    body.appendChild(frag);
    updatePerciControls();
  }

  function updatePerciControls() {
    const count = perciSelected.size;
    const label = `${count} ${count === 1 ? "function" : "functions"} selected`;
    for (const [actionsId, selectedId, buttonId] of [
      ["#perci-actions", "#perci-selected", "#perci-generate"],
      ["#hotspot-perci-actions", "#hotspot-perci-selected", "#hotspot-perci-generate"],
    ]) {
      $(actionsId).hidden = count === 0;
      $(selectedId).textContent = label;
      $(buttonId).disabled = count === 0;
    }

    const updateSelectAll = (selector, ids) => {
      const selectAll = $(selector);
      const selectedVisible = ids.filter((id) => perciSelected.has(id)).length;
      selectAll.checked = ids.length > 0 && selectedVisible === ids.length;
      selectAll.indeterminate = selectedVisible > 0 && selectedVisible < ids.length;
      selectAll.disabled = ids.length === 0;
    };
    updateSelectAll("#select-all-functions", profileSelectionIds());
    updateSelectAll("#select-all-hotspot-functions", hotspotSelectionIds);
  }

  function openPerciTab(event) {
    if (!perciSelected.size) return;
    const note = event.currentTarget.closest(".perci-actions")?.querySelector(".perci-note");
    if (window.parent === window) {
      if (note) {
        note.hidden = false;
        note.textContent = "Open this report through visasm serve to launch Perci-Tuner.";
      }
      return;
    }
    hidePerciNotes();
    const reportId = location.pathname.split("/").filter(Boolean).pop() || "";
    const allDouble = DATA.function_sensitivity?.all_double;
    const allDoubleError = allDouble?.status === "OK"
      ? finiteMetric(allDouble.relative_error)
      : null;
    window.parent.postMessage({
      type: "visasm:perci-open",
      reportId,
      functions: [...perciSelected],
      all_double_error: allDoubleError,
    }, "*");
  }

  // -------------------------------------------------------------- layout
  function computeLayout(fn) {
    const blocks = fn.blocks;
    const n = blocks.length;
    const idx = new Map(blocks.map((b, i) => [b.name, i]));
    const succ = blocks.map((b) => b.succs.map((s) => idx.get(s.target)).filter((v) => v !== undefined));
    const pred = blocks.map(() => []);
    succ.forEach((ss, i) => ss.forEach((j) => pred[j].push(i)));

    // DFS to find back edges (edges into the current DFS stack).
    const color = new Array(n).fill(0);
    const back = new Set();
    const all = [];
    const entry = Math.max(0, blocks.findIndex((b) => b.entry));
    const order = [entry, ...Array.from({ length: n }, (_, i) => i)];
    const dfs = (u) => {
      color[u] = 1;
      for (const v of succ[u]) {
        if (color[v] === 1) back.add(u + ">" + v);
        else if (color[v] === 0) dfs(v);
      }
      color[u] = 2;
      all.push(u);
    };
    order.forEach((r) => { if (color[r] === 0) dfs(r); });
    const topo = all.reverse();

    // rank = longest path over the acyclic part
    const dagSucc = succ.map((ss, i) => ss.filter((j) => !back.has(i + ">" + j)));
    const rank = new Array(n).fill(0);
    for (const u of topo) {
      for (const v of dagSucc[u]) rank[v] = Math.max(rank[v], rank[u] + 1);
    }
    let maxRank = rank.reduce((a, b) => Math.max(a, b), 0);
    const reached = new Array(n).fill(false);
    const q = [entry];
    reached[entry] = true;
    while (q.length) {
      const u = q.shift();
      for (const v of succ[u]) if (!reached[v]) { reached[v] = true; q.push(v); }
    }
    for (let i = 0; i < n; i++) if (!reached[i]) rank[i] = maxRank + 1;

    // layers
    let layers = [];
    for (let i = 0; i < n; i++) {
      (layers[rank[i]] = layers[rank[i]] || []).push(i);
    }
    layers = layers.filter(Boolean);
    layers.forEach((l) => l.sort((a, b) => a - b));

    // barycenter ordering
    const pos = new Array(n).fill(0);
    const reindex = () => layers.forEach((l) => l.forEach((v, i) => (pos[v] = i)));
    reindex();
    for (let it = 0; it < 6; it++) {
      const down = it % 2 === 0;
      const seq = down ? layers.slice(1) : layers.slice(0, -1).reverse();
      seq.forEach((layer) => {
        const score = new Map();
        layer.forEach((v) => {
          const nbrs = down ? pred[v] : succ[v];
          const vals = nbrs.filter((u) => rank[u] !== rank[v]).map((u) => pos[u]);
          score.set(v, vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : pos[v]);
        });
        layer.sort((a, b) => score.get(a) - score.get(b) || a - b);
      });
      reindex();
    }

    const NW = 250, NH = 62, GX = 56, GY = 108;
    const width = layers.reduce((m, l) => Math.max(m, l.length * (NW + GX) - GX), 0);
    const nodes = new Map();
    const maxLayer = layers.length - 1;
    layers.forEach((layer, r) => {
      const w = layer.length * (NW + GX) - GX;
      const off = (width - w) / 2;
      layer.forEach((v, i) => {
        nodes.set(v, { x: off + i * (NW + GX), y: r * (NH + GY) + 40, w: NW, h: NH });
      });
    });

    return {
      nodes, layers, rank, back, succ, pred, n,
      maxLayer,
      bbox: { x: -10, y: 20, w: width + 70, h: maxLayer * (NH + GY) + NH + 64 },
      NW, NH,
    };
  }

  // ------------------------------------------------------------------ cfg
  let cfgNodes = [];
  let cfgEdges = [];

  function paintCfg() {
    for (const { block, rect, label } of cfgNodes) {
      const count = block.count;
      rect.setAttribute("fill", heat(count ? Math.log1p(count) / cfgCountLog : 0));
      label.textContent = fmt(count);
    }
    for (const { successor, path, label } of cfgEdges) {
      const count = successor.count ?? successor.inferred;
      const heatLevel = count ? Math.log1p(count) / cfgCountLog : 0;
      const hot = heatLevel > 0.45;
      path.classList.toggle("hot", hot);
      path.setAttribute("marker-end", hot ? "url(#arrow-hot)" : "url(#arrow)");
      path.setAttribute("stroke-width", (1.1 + 3.4 * heatLevel).toFixed(2));
      path.setAttribute("opacity", (0.55 + 0.45 * heatLevel).toFixed(2));
      label.textContent = count > 0 ? fmt(count) : "";
    }
  }

  function edgePath(a, b, isBack) {
    const sx = a.x + a.w / 2, sy = a.y + a.h;
    const tx = b.x + b.w / 2, ty = b.y;
    if (isBack || ty <= sy) {
      const dx = Math.max(a.x + a.w, b.x + b.w) + 70;
      return {
        d: `M ${sx} ${sy} C ${dx} ${sy + 30}, ${dx} ${ty - 30}, ${tx} ${ty}`,
        mid: { x: (sx + tx) / 2 + 40, y: (sy + ty) / 2 },
      };
    }
    const dy = (ty - sy) * 0.5;
    return {
      d: `M ${sx} ${sy} C ${sx} ${sy + dy}, ${tx} ${ty - dy}, ${tx} ${ty}`,
      mid: { x: (sx + tx) / 2, y: (sy + ty) / 2 },
    };
  }

  function renderCfg(fn) {
    const g = $("#canvas");
    g.innerHTML = "";
    cfgNodes = [];
    cfgEdges = [];
    graphs.function.blocks = new Map();
    if (!fn.blocks.length) {
      graphs.function.bbox = null;
      return;
    }
    const geom = computeLayout(fn);

    // edges first
    const edgeLayer = document.createElementNS(SVGNS, "g");
    g.appendChild(edgeLayer);
    const nodeLayer = document.createElementNS(SVGNS, "g");
    g.appendChild(nodeLayer);

    fn.blocks.forEach((B, i) => {
      const a = geom.nodes.get(i);
      if (!a) return;
      B.succs.forEach((S) => {
        const j = fn.blocks.findIndex((b) => b.name === S.target);
        if (j < 0) return;
        const b = geom.nodes.get(j);
        if (!b) return;
        const back = geom.back.has(i + ">" + j) || geom.rank[j] <= geom.rank[i];
        const p = edgePath(a, b, back);
        const path = document.createElementNS(SVGNS, "path");
        path.setAttribute("d", p.d);
        path.setAttribute("class", "edge" + (back ? " back" : ""));
        edgeLayer.appendChild(path);

        const label = document.createElementNS(SVGNS, "text");
        label.setAttribute("class", "edge-label");
        label.setAttribute("x", p.mid.x);
        label.setAttribute("y", p.mid.y);
        label.setAttribute("text-anchor", "middle");
        edgeLayer.appendChild(label);
        cfgEdges.push({ successor: S, path, label });
      });
    });

    fn.blocks.forEach((B, i) => {
      const a = geom.nodes.get(i);
      if (!a) return;
      const node = document.createElementNS(SVGNS, "g");
      node.setAttribute("class", "bb" + (selected === B.name ? " selected" : ""));
      node.setAttribute("data-name", B.name);
      node.style.cursor = "pointer";

      const rect = document.createElementNS(SVGNS, "rect");
      rect.setAttribute("x", a.x);
      rect.setAttribute("y", a.y);
      rect.setAttribute("width", a.w);
      rect.setAttribute("height", a.h);
      node.appendChild(rect);

      const name = document.createElementNS(SVGNS, "text");
      name.setAttribute("class", "name");
      name.setAttribute("x", a.x + 12);
      name.setAttribute("y", a.y + 22);
      name.textContent = short(B.name, 30);
      node.appendChild(name);

      if (B.entry) {
        const badge = document.createElementNS(SVGNS, "text");
        badge.setAttribute("class", "entrybadge");
        badge.setAttribute("x", a.x + a.w - 12);
        badge.setAttribute("y", a.y + 22);
        badge.setAttribute("text-anchor", "end");
        badge.textContent = "ENTRY";
        node.appendChild(badge);
      }

      const meta = document.createElementNS(SVGNS, "text");
      meta.setAttribute("class", "meta");
      meta.setAttribute("x", a.x + 12);
      meta.setAttribute("y", a.y + 39);
      meta.textContent = `+0x${B.offset.toString(16)}  ·  ${B.insts.length} insts`;
      node.appendChild(meta);

      const cnt = document.createElementNS(SVGNS, "text");
      cnt.setAttribute("class", "count");
      cnt.setAttribute("x", a.x + 12);
      cnt.setAttribute("y", a.y + 55);
      node.appendChild(cnt);
      cfgNodes.push({ block: B, rect, label: cnt });

      node.addEventListener("click", (e) => {
        e.stopPropagation();
        selectBlock(fn, B.name, true, true);
        revealInspector();
        syncHash("replace");
      });
      nodeLayer.appendChild(node);
      graphs.function.blocks.set(B.name, a);
    });

    graphs.function.bbox = geom.bbox;
    fitGraph(graphs.function);
  }

  // -------------------------------------------------------------- detail
  let instructionIndex = null;
  let assemblyBlocks;
  let selectedAssemblyGroups = [];
  let assemblyRow = null;
  const sourceView = {
    file: null,
    renderedFile: undefined,
    fileFunction: -1,
    heatFunction: -1,
    blockLocations: [],
    activeInstruction: null,
  };
  const isCFI = (inst) => /^\s*!CFI\b/.test(inst.text);
  const hex = (address) => "0x" + address.toString(16);
  const directBranch = /^(?:b(?:\.[a-z]+|l|lx|eq|ne|lt|le|gt|ge|cs|cc|hs|lo|hi|ls|mi|pl|vs|vc)?|cbn?z|tbn?z|j[a-z]*|loop[a-z]*|callq?|tail|beqz?|bnez?|bgez?|bltz?|bgtz?|blez?|bgeu|bltu)$/i;

  function indexInstructions() {
    const addresses = new Map();
    const symbols = new Map();
    const sourceLines = new Map();
    const functionSources = [];
    const lineCounts = FUNCS.map(() => new Map());
    const lineWeights = FUNCS.map(() => new Map());
    let totalDynamicInstructions = 0;
    const blocks = FUNCS.map((fn, fnIndex) => {
      const labels = new Map();
      const sources = { instructions: new Map(), files: new Map() };
      functionSources.push(sources);
      for (const block of fn.blocks) {
        for (const inst of block.insts) {
          if (inst.data || isCFI(inst)) continue;
          const destination = { fnIndex, block, address: inst.addr, instruction: inst };
          const hasCount = block.count !== null && block.count !== undefined;
          if (hasCount) totalDynamicInstructions += block.count;
          if (!labels.has(block.name)) labels.set(block.name, destination);
          if (!addresses.has(inst.addr)) addresses.set(inst.addr, destination);
          if (inst.addr === fn.address) {
            symbols.set(fn.raw_name, destination);
            symbols.set(fn.name, destination);
          }
          const location = inst.debug?.match(/^(.+?):(0|[1-9]\d*)(?::(\d+))?$/);
          if (!location) continue;
          const [, name, lineNumber, column] = location;
          const line = Number(lineNumber);
          if (!(line > 0)) continue;
          const file = DATA.instruction_files?.[inst.addr] ?? name;
          destination.source = { file, line, column };
          sources.instructions.set(inst.addr, destination.source);
          if (!sources.files.has(file)) sources.files.set(file, line);
          if (!sourceLines.has(file)) sourceLines.set(file, new Map());
          const lines = sourceLines.get(file);
          if (!lines.has(line)) lines.set(line, []);
          lines.get(line).push(destination);
          if (hasCount) {
            let fileCounts = lineCounts[fnIndex].get(file);
            if (!fileCounts) {
              fileCounts = new Map();
              lineCounts[fnIndex].set(file, fileCounts);
            }
            const previous = fileCounts.get(line);
            if (previous === undefined || block.count > previous) {
              fileCounts.set(line, block.count);
            }
            let fileWeights = lineWeights[fnIndex].get(file);
            if (!fileWeights) {
              fileWeights = new Map();
              lineWeights[fnIndex].set(file, fileWeights);
            }
            fileWeights.set(line, (fileWeights.get(line) ?? 0) + block.count);
          }
        }
      }
      const entry = labels.get(fn.blocks.find((block) => block.entry)?.name);
      if (entry && !symbols.has(fn.raw_name)) symbols.set(fn.raw_name, entry);
      return labels;
    });
    return {
      addresses, symbols, blocks, functionSources, sourceLines,
      lineCounts, lineWeights, totalDynamicInstructions,
    };
  }

  function assemblyOperand(inst, destination, token, target) {
    const name = token.replace(/^"|"$/g, "");
    const local = instructionIndex.blocks[destination?.fnIndex]?.get(name);
    if (local) return local;

    const { addresses } = instructionIndex;
    const boltSymbol = name.match(/^SYMBOLat(0x[\da-f]+)$/i);
    if (boltSymbol) return addresses.get(Number(boltSymbol[1]));
    if (target !== token) return null;
    const symbol = instructionIndex.symbols.get(name);
    if (symbol) return symbol;
    if (!/^(?:#[+-]?(?:0x[\da-f]+|\d+)|0x[\da-f]+|\d[\da-f]+)$/i.test(token)) return null;

    if (!token.startsWith("#")) return addresses.get(parseInt(token, 16));
    const value = parseInt(token.slice(1), 0);
    // ARM's printed immediates are relative; a CFG edge can disambiguate absolute spellings.
    const relative = addresses.get(inst.addr + value);
    const absolute = addresses.get(value);
    const isSuccessor = (candidate) => candidate && candidate.fnIndex === destination?.fnIndex &&
      destination.block.succs.some((edge) => edge.target === candidate.block.name);
    return isSuccessor(relative) ? relative : isSuccessor(absolute) ? absolute : relative;
  }

  function renderInstruction(inst, destination) {
    const match = inst.text.match(/^(\s*(\S+)\s+)(.*?)(\s+#\s+.*)?$/);
    if (!match || inst.data || isCFI(inst)) return esc(inst.text);
    const [, prefix, mnemonic, operands, comment = ""] = match;
    const addressOperand = directBranch.test(mnemonic) || /^(?:adr|lea[qwl]?)$/i.test(mnemonic);
    const target = addressOperand ? operands.replace(/\s+<[^>]+>\s*$/, "").split(",").pop().trim() : null;
    let cursor = 0;
    let html = esc(prefix);
    for (const token of operands.matchAll(/"[^"]+"|#[+-]?(?:0x[\da-f]+|\d+)|[\w.$][\w.$@/]*/gi)) {
      const dest = assemblyOperand(inst, destination, token[0], target);
      if (!dest) continue;
      html += esc(operands.slice(cursor, token.index));
      html += `<button type="button" class="asm-link" data-fn="${dest.fnIndex}" data-block="${esc(dest.block.name)}" data-target="${dest.address}" title="Jump to ${hex(dest.address)}">${esc(token[0])}</button>`;
      cursor = token.index + token[0].length;
    }
    return html + esc(operands.slice(cursor)) + esc(comment);
  }

  const sourceName = (file) => file.replace(/^.*[\\/]/, "");

  function renderSourceFile(file) {
    const scroller = $("#source-scroll");
    $("#source-toolbar").hidden = file === null;
    const content = file === null ? null : DATA.source_files?.[file];
    $("#source-unavailable").hidden = file === null || Array.isArray(content);
    if (file === null) {
      scroller.innerHTML = '<p class="empty">No source lines for this function</p>';
      return;
    }

    const targets = instructionIndex.sourceLines.get(file);
    const numbers = (content || []).map((_, index) => index + 1);
    const extraLines = [...targets.keys()].filter((line) => line > numbers.length).sort((a, b) => a - b);
    for (const line of extraLines) numbers.push(line);
    const rows = numbers.map((line) => {
      const text = content?.[line - 1] ?? DATA.source_lines?.[file]?.[line] ?? "";
      const cells = `<span class="source-lineno">${line}</span><code>${esc(text)}</code>`;
      return targets.has(line)
        ? `<button type="button" class="source-line" data-line="${line}" title="Jump to assembly for line ${line}">${cells}</button>`
        : `<div class="source-line">${cells}</div>`;
    });
    const digits = String(numbers.at(-1)).length;
    scroller.innerHTML = `<div class="source-lines" style="--gutter-width:calc(${digits}ch + 16px)">${rows.join("")}</div>`;
    scroller.scrollLeft = 0;
    scroller.scrollTop = 0;
  }

  let sourceHeatHoverRow = null;

  function clearSourceHeatHover() {
    const view = $("#source-scroll");
    view.querySelectorAll(".heat-focus, .heat-focus-start, .heat-focus-end").forEach((row) => {
      row.classList.remove("heat-focus", "heat-focus-start", "heat-focus-end");
    });
    sourceHeatHoverRow = null;
  }

  function highlightSourceHeatGroup(row) {
    if (row === sourceHeatHoverRow) return;
    clearSourceHeatHover();
    if (!row || !row.classList.contains("has-heat") || row.dataset.count === undefined) return;
    const rows = Array.from($("#source-scroll").querySelectorAll(".source-line"));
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

  function paintSourceHeat(file) {
    const view = $("#source-scroll");
    clearSourceHeatHover();
    const counts = sourceHeatEnabled && file !== null
      ? instructionIndex.lineCounts[current]?.get(file)
      : null;
    const weights = sourceHeatEnabled && file !== null
      ? instructionIndex.lineWeights[current]?.get(file)
      : null;
    const totalWeight = instructionIndex.totalDynamicInstructions;
    const runDurationNs = typeof DATA.run_duration_ns === "number" && DATA.run_duration_ns > 0
      ? DATA.run_duration_ns
      : null;
    for (const row of view.querySelectorAll(".source-line[data-line]")) {
      const line = Number(row.dataset.line);
      const baseTitle = `Jump to assembly for line ${line}`;
      const count = counts?.get(line);
      row.classList.remove("has-heat");
      row.style.removeProperty("--source-heat");
      delete row.dataset.count;
      delete row.dataset.share;
      delete row.dataset.durationNs;
      if (count === undefined) {
        row.title = baseTitle;
        continue;
      }
      const level = count > 0 ? Math.log1p(count) / cfgCountLog : 0;
      row.classList.add("has-heat");
      row.style.setProperty("--source-heat", heat(level, SOURCE_HEAT_ALPHA));
      row.dataset.count = String(count);
      let title = `${fmt(count)} ${count === 1 ? "execution" : "executions"} · ${baseTitle}`;
      if (totalWeight > 0) {
        const weight = weights?.get(line) ?? 0;
        const share = weight / totalWeight;
        const durationNs = runDurationNs === null ? null : runDurationNs * share;
        row.dataset.share = share.toFixed(6);
        if (durationNs === null) {
          title += `\nEstimated work share: ${formatPercent(share)} (runtime unavailable)`;
        } else {
          row.dataset.durationNs = String(Math.round(durationNs));
          title += `\nEstimated runtime: ${formatRuntime(durationNs)} (${formatPercent(share)})`;
        }
      }
      row.title = title;
    }
  }

  function renderSource(scroll) {
    if (sourcePanel.container.hidden || sourcePanel.body.hidden || !instructionIndex) return;
    const { file, blockLocations, activeInstruction } = sourceView;
    const { files, instructions } = instructionIndex.functionSources[current];
    const picker = $("#source-file");
    const filename = $("#source-filename");
    if (sourceView.fileFunction !== current) {
      sourceView.fileFunction = current;
      const names = [...files.keys()].map(sourceName);
      picker.innerHTML = [...files.keys()].map((path) => {
        const name = sourceName(path);
        const label = names.indexOf(name) === names.lastIndexOf(name) ? name : path;
        return `<option value="${esc(path)}">${esc(label)}</option>`;
      }).join("");
      picker.hidden = files.size < 2;
      filename.hidden = !picker.hidden;
    }
    if (file !== null) {
      picker.value = file;
      picker.title = filename.title = file;
      filename.textContent = sourceName(file);
    }
    if (file !== sourceView.renderedFile) {
      renderSourceFile(file);
      sourceView.renderedFile = file;
      sourceView.heatFunction = -1;
      scroll = true;
    }

    const view = $("#source-scroll");
    const rowFor = (line) => view.querySelector(`[data-line="${line}"]`);
    view.querySelectorAll(".block-mapped, .selected").forEach((row) => row.classList.remove("block-mapped", "selected"));
    for (const location of blockLocations) {
      if (location.file === file) rowFor(location.line)?.classList.add("block-mapped");
    }
    const active = instructions.get(activeInstruction);
    const activeLine = active?.file === file ? active.line : undefined;
    const row = rowFor(activeLine);
    row?.classList.add("selected");
    if (sourceView.heatFunction !== current) {
      paintSourceHeat(file);
      sourceView.heatFunction = current;
    }

    const chooser = $("#source-target");
    const targets = instructionIndex.sourceLines.get(file)?.get(activeLine) ?? [];
    chooser.hidden = targets.length < 2;
    if (!chooser.hidden) {
      chooser.innerHTML = targets.map((target, index) =>
        `<option value="${index}">${hex(target.address)} · ${esc(FUNCS[target.fnIndex].display)} · ${esc(target.block.name)}</option>`
      ).join("");
      const index = targets.findIndex((target) => target.fnIndex === current &&
        target.block.name === selected && target.address === activeInstruction);
      chooser.value = String(index);
    }
    if (scroll && file !== null) {
      const firstBlockLine = blockLocations.find((location) => location.file === file)?.line;
      const position = row ?? rowFor(firstBlockLine ?? files.get(file));
      if (position) view.scrollTop = position.offsetTop - (view.clientHeight - position.offsetHeight) / 2;
    }
  }

  function selectBlockSource(block, sources) {
    sourceView.activeInstruction = null;
    sourceView.blockLocations = [...new Set(block.insts.map((inst) => sources.instructions.get(inst.addr)).filter(Boolean))];
    const first = sourceView.blockLocations.find((location) => location.file === sourceView.file) ??
      sourceView.blockLocations[0];
    if (first) sourceView.file = first.file;
    else if (!sources.files.has(sourceView.file)) sourceView.file = sources.files.keys().next().value ?? null;
    renderSource(true);
  }

  function scrollAssemblyTo(row) {
    const asm = $("#asm");
    if (!row || !asm.clientHeight) return;
    const viewport = asm.getBoundingClientRect();
    const bounds = row.getBoundingClientRect();
    if (bounds.top < viewport.top) asm.scrollTop += bounds.top - viewport.top;
    else if (bounds.bottom > viewport.bottom) asm.scrollTop += bounds.bottom - viewport.bottom;
  }

  function highlightInstruction(row, showSource) {
    assemblyRow?.classList.remove("address-selected");
    assemblyRow = row;
    assemblyRow?.classList.add("address-selected");
    sourceView.activeInstruction = row?.dataset.address === undefined ? null : Number(row.dataset.address);
    const location = instructionIndex.functionSources[current].instructions.get(sourceView.activeInstruction);
    if (location) sourceView.file = location.file;
    if (showSource) {
      sourceOpen = true;
      updateSourcePanel();
    }
    renderSource(true);
    scrollAssemblyTo(row);
  }

  function jumpToInstruction(fnIndex, block, address, showSource = false) {
    if (fnIndex !== current) showFunction(fnIndex);
    if (block !== selected) selectBlock(FUNCS[current], block, false, true);
    const row = selectedAssemblyGroups.map((group) => group.querySelector(`[data-address="${address}"]`)).find(Boolean);
    highlightInstruction(row, showSource);
    row?.focus({ preventScroll: true });
    syncHash("replace");
  }

  function renderAssembly() {
    instructionIndex ??= indexInstructions();
    const asm = $("#asm");
    const rows = DATA.assembly ?? FUNCS.flatMap((fn) => [
      `${hex(fn.address)} <${fn.display}>:`,
      ...fn.blocks.flatMap((block) => block.insts.filter((inst) => !inst.data && !isCFI(inst))
        .map((inst) => [inst.addr, inst.text])),
    ]);
    const html = ['<table aria-label="Executable disassembly">'];
    const groups = [];
    let currentBlock;
    let groupOpen = false;
    for (const row of rows) {
      if (typeof row === "string") {
        if (groupOpen) html.push("</tbody>");
        html.push(`<tbody><tr class="asm-symbol"><th colspan="2" scope="rowgroup">${esc(row)}</th></tr></tbody>`);
        groupOpen = false;
        continue;
      }
      const [address, text] = row;
      const destination = instructionIndex.addresses.get(address);
      const block = destination?.block;
      if (!groupOpen || currentBlock !== block) {
        if (groupOpen) html.push("</tbody>");
        currentBlock = block;
        groupOpen = true;
        if (destination) {
          const label = esc(block.name);
          html.push(`<tbody data-asm-group="${groups.length}" data-asm-block="${label}" data-fn="${destination.fnIndex}">` +
            `<tr class="asm-block-label"><th colspan="2" scope="rowgroup">` +
            `<button type="button" class="asm-block-link">${label}</button></th></tr>`);
          groups.push(block);
        } else {
          html.push("<tbody>");
        }
      }
      const source = destination?.source;
      const location = source ? `${source.file}:${source.line}${source.column ? ":" + source.column : ""}` : "";
      const sourceAttrs = source ? ` data-source="${address}" title="${esc(location)}"` : "";
      const label = destination ? `<button type="button" class="asm-link"${sourceAttrs}>${hex(address)}</button>` : hex(address);
      const attrs = destination ? ` class="asm-instruction" data-address="${address}" tabindex="-1"` : "";
      const inst = destination?.instruction ?? { addr: address, text };
      html.push(`<tr${attrs}><td class="addr">${label}</td><td class="insn">${renderInstruction(inst, destination)}</td></tr>`);
    }
    if (groupOpen) html.push("</tbody>");
    html.push("</table>");
    asm.innerHTML = html.join("");
    assemblyBlocks = new Map();
    for (const group of asm.querySelectorAll("[data-asm-group]")) {
      const block = groups[Number(group.dataset.asmGroup)];
      if (!assemblyBlocks.has(block)) assemblyBlocks.set(block, []);
      assemblyBlocks.get(block).push(group);
    }
    const notice = $("#asm-unavailable");
    notice.hidden = Boolean(DATA.assembly);
  }

  function selectBlock(fn, name, scroll, focus = false) {
    const B = fn.blocks.find((b) => b.name === name);
    if (!B) return;
    selected = name;
    document.querySelectorAll(".bb, #blocklist button").forEach((el) => {
      const isSelected = el.dataset.name === name;
      el.classList.toggle("selected", isSelected);
      if (el.tagName === "BUTTON") el.setAttribute("aria-pressed", String(isSelected));
    });
    const head = $("#detail-head");
    const edges = $("#detail-edges");
    head.innerHTML =
      `<div class="bname">${esc(B.name)}</div>` +
      `<div class="sub">0x${B.addr.toString(16)} &nbsp;·&nbsp; +0x${B.offset.toString(16)} &nbsp;·&nbsp; ` +
      `<span class="hot">${fmt(B.count)}</span> ${B.count === 1 ? "execution" : "executions"}</div>`;
    const chip = (n, c) => `<button type="button" class="chip" data-jump="${esc(n)}">${esc(n)}${c == null ? "" : " · " + fmt(c)}</button>`;
    const group = (label, items) => items.length ? `<div class="edge-group"><b>${label}</b>${items.join("")}</div>` : "";
    edges.innerHTML = group("Predecessors", B.preds.map((p) => chip(p, null))) +
      group("Successors", B.succs.map((s) => chip(s.target, s.count ?? s.inferred)));

    assemblyRow?.classList.remove("address-selected");
    assemblyRow = null;
    for (const group of selectedAssemblyGroups) group.classList.remove("block-selected");
    selectedAssemblyGroups = assemblyBlocks.get(B) ?? [];
    for (const group of selectedAssemblyGroups) group.classList.add("block-selected");
    if (scroll) scrollAssemblyTo(selectedAssemblyGroups[0]?.firstElementChild);
    selectBlockSource(B, instructionIndex.functionSources[current]);
    if (focus) {
      requestAnimationFrame(() => {
        if (activeView === "function" && selected === name) focusGraphBlock(name);
      });
    }
  }

  // ----------------------------------------------------------- callgraph
  const CG = DATA.callgraph || { nodes: [], edges: [], max_edge: 0, defined: 0, external: 0 };
  const callNodes = new Map(CG.nodes.map((node) => [node.id, node]));
  const CG_LIMIT = 350;
  let cgGeom = null;
  let cgSelected = null;

  function makeRng(seed) {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
  }

  function cgBuild() {
    const showExt = $("#cg-external").checked;
    const defs = CG.nodes
      .filter((n) => !n.external)
      .sort((a, b) => b.flow - a.flow);
    const keep = new Set(defs.slice(0, CG_LIMIT).map((n) => n.id));
    const nodes = defs.filter((n) => keep.has(n.id)).slice();
    const byId = new Map(nodes.map((n) => [n.id, n]));

    if (showExt) {
      const used = new Set();
      CG.edges.forEach((e) => {
        if (keep.has(e.source)) used.add(e.target);
      });
      CG.nodes
        .filter((n) => n.external && used.has(n.id))
        .forEach((n) => {
          nodes.push(n);
          byId.set(n.id, n);
        });
    }

    const edges = CG.edges.filter((e) => byId.has(e.source) && byId.has(e.target));
    return { nodes, edges, byId };
  }

  function cgRunLayout(nodes, edges) {
    const n = nodes.length;
    const flowLog = Math.log1p(Math.max(1, ...nodes.map((d) => d.flow ?? 0)));
    nodes.forEach((d) => {
      d.r = d.external ? 8 : 8 + 14 * Math.sqrt(Math.log1p(d.flow) / flowLog);
    });
    if (!n) return;

    const idx = new Map(nodes.map((d, i) => [d.id, i]));
    const E = edges
      .map((e) => ({ a: idx.get(e.source), b: idx.get(e.target) }))
      .filter((e) => e.a != null && e.b != null && e.a !== e.b);

    const area = 9000 * Math.max(12, n);
    const k = Math.sqrt(area / n);
    const R = Math.sqrt(area) / 2;
    const rng = makeRng(20240617);
    const pos = nodes.map(() => ({
      x: (rng() - 0.5) * R * 1.6,
      y: (rng() - 0.5) * R * 1.6,
    }));
    const disp = pos.map(() => ({ x: 0, y: 0 }));
    let temp = R / 3;
    const iters = n > 300 ? 170 : 250;

    for (let it = 0; it < iters; it++) {
      disp.forEach((d) => {
        d.x = 0;
        d.y = 0;
      });
      // pairwise repulsion
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          let dx = pos[i].x - pos[j].x;
          let dy = pos[i].y - pos[j].y;
          let d2 = dx * dx + dy * dy;
          if (d2 < 0.01) {
            dx = (rng() - 0.5) * 0.2;
            dy = (rng() - 0.5) * 0.2;
            d2 = dx * dx + dy * dy + 0.01;
          }
          const d = Math.sqrt(d2);
          const f = (k * k) / d;
          disp[i].x += (dx / d) * f;
          disp[i].y += (dy / d) * f;
          disp[j].x -= (dx / d) * f;
          disp[j].y -= (dy / d) * f;
        }
      }
      // edge attraction
      E.forEach((e) => {
        const dx = pos[e.a].x - pos[e.b].x;
        const dy = pos[e.a].y - pos[e.b].y;
        const d = Math.max(0.01, Math.hypot(dx, dy));
        const f = (d * d) / k;
        disp[e.a].x -= (dx / d) * f;
        disp[e.a].y -= (dy / d) * f;
        disp[e.b].x += (dx / d) * f;
        disp[e.b].y += (dy / d) * f;
      });
      // gravity keeps disconnected components in one view
      for (let i = 0; i < n; i++) {
        disp[i].x -= pos[i].x * 0.04 * k;
        disp[i].y -= pos[i].y * 0.04 * k;
      }
      // move, then cool down
      for (let i = 0; i < n; i++) {
        const d = Math.hypot(disp[i].x, disp[i].y);
        if (d > 0) {
          const s = Math.min(d, temp) / d;
          pos[i].x += disp[i].x * s;
          pos[i].y += disp[i].y * s;
        }
      }
      temp = Math.max(k * 0.02, temp * 0.97);
    }

    let cx = 0, cy = 0;
    pos.forEach((p) => {
      cx += p.x;
      cy += p.y;
    });
    cx /= n;
    cy /= n;
    nodes.forEach((d, i) => {
      d.x = pos[i].x - cx;
      d.y = pos[i].y - cy;
    });
  }

  function cgBBox(nodes) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    nodes.forEach((d) => {
      x0 = Math.min(x0, d.x - d.r - 4);
      y0 = Math.min(y0, d.y - d.r - 4);
      x1 = Math.max(x1, d.x + d.r + 4);
      y1 = Math.max(y1, d.y + d.r + 18);
    });
    if (!isFinite(x0)) return { x: 0, y: 0, w: 10, h: 10 };
    return { x: x0, y: y0, w: Math.max(10, x1 - x0), h: Math.max(10, y1 - y0) };
  }

  function renderCallGraph() {
    const built = cgBuild();
    const nodes = built.nodes;
    const edges = built.edges;
    const byId = built.byId;
    cgRunLayout(nodes, edges);

    const g = $("#cg-canvas");
    g.innerHTML = "";
    const labelLayer = document.createElementNS(SVGNS, "g");
    const edgeLayer = document.createElementNS(SVGNS, "g");
    const nodeLayer = document.createElementNS(SVGNS, "g");
    g.appendChild(edgeLayer);
    g.appendChild(labelLayer);
    g.appendChild(nodeLayer);

    const maxEdge = Math.max(1, CG.max_edge || 1);
    const edgeLog = Math.log1p(maxEdge);
    const labelOn = $("#cg-labels").checked;
    const labelElems = [];
    const pairs = new Set(edges.map((e) => e.source + "\u0000" + e.target));

    edges.forEach((e) => {
      const a = byId.get(e.source);
      const b = byId.get(e.target);
      if (!a || !b) return;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.max(0.01, Math.hypot(dx, dy));
      const ux = dx / dist, uy = dy / dist;
      const ax = a.x + ux * (a.r + 1), ay = a.y + uy * (a.r + 1);
      const bx = b.x - ux * (b.r + 4), by = b.y - uy * (b.r + 4);
      const t = e.count ? Math.log1p(e.count) / edgeLog : 0;

      let d, mx, my;
      if (a === b) {
        const rr = a.r + 14;
        d = `M ${a.x - a.r * 0.6} ${a.y - a.r * 0.8} A ${rr} ${rr} 0 1 1 ${a.x + a.r * 0.6} ${a.y - a.r * 0.8}`;
        mx = a.x;
        my = a.y - a.r - rr;
      } else if (pairs.has(e.target + "\u0000" + e.source)) {
        const off = Math.min(46, dist * 0.18);
        const gx = (a.x + b.x) / 2 - uy * off;
        const gy = (a.y + b.y) / 2 + ux * off;
        d = `M ${ax} ${ay} Q ${gx} ${gy} ${bx} ${by}`;
        mx = (ax + 2 * gx + bx) / 4;
        my = (ay + 2 * gy + by) / 4;
      } else {
        d = `M ${ax} ${ay} L ${bx} ${by}`;
        mx = (ax + bx) / 2;
        my = (ay + by) / 2;
      }

      const path = document.createElementNS(SVGNS, "path");
      path.setAttribute("d", d);
      path.setAttribute("class", "cg-edge" + (t > 0.6 ? " hot" : ""));
      path.setAttribute("marker-end", "url(#cg-arrow)");
      path.style.strokeWidth = (0.8 + 3.4 * t).toFixed(2);
      path.style.opacity = (0.3 + 0.55 * t).toFixed(2);
      path.style.stroke = t > 0.25 ? heat(t) : "#9fb0c6";
      path.dataset.src = e.source;
      path.dataset.dst = e.target;
      path.dataset.op = path.style.opacity;
      path.dataset.w = path.style.strokeWidth;
      const title = document.createElementNS(SVGNS, "title");
      title.textContent = `${a.display} \u2192 ${b.display}\n${fmt(e.count)} calls (${e.sites} site${e.sites === 1 ? "" : "s"})`;
      path.appendChild(title);
      edgeLayer.appendChild(path);

      const label = document.createElementNS(SVGNS, "text");
      label.setAttribute("class", "cg-edge-label");
      label.setAttribute("x", mx);
      label.setAttribute("y", my);
      label.setAttribute("text-anchor", "middle");
      label.textContent = fmt(e.count);
      if (!labelOn) label.style.display = "none";
      labelElems.push(label);
      labelLayer.appendChild(label);
    });

    let labelIds = null;
    if (nodes.length > 160) {
      labelIds = new Set(
        nodes
          .slice()
          .sort((a, b) => b.flow - a.flow)
          .slice(0, 70)
          .map((n) => n.id)
      );
    }
    const flowLog = Math.log1p(Math.max(1, ...nodes.map((n) => n.flow ?? 0)));

    nodes.forEach((d) => {
      const grp = document.createElementNS(SVGNS, "g");
      grp.setAttribute("class", "cg-node" + (d.external ? " ext" : ""));
      grp.dataset.id = d.id;
      grp.style.cursor = "pointer";

      const circle = document.createElementNS(SVGNS, "circle");
      circle.setAttribute("cx", d.x);
      circle.setAttribute("cy", d.y);
      circle.setAttribute("r", d.r.toFixed(1));
      circle.setAttribute(
        "fill",
        d.external ? "#eef1f6" : heat(Math.log1p(d.flow) / flowLog)
      );
      grp.appendChild(circle);

      const text = document.createElementNS(SVGNS, "text");
      text.setAttribute("x", d.x);
      text.setAttribute("y", d.y + d.r + 11);
      text.setAttribute("text-anchor", "middle");
      text.textContent = short(d.display, 24);
      if (labelIds && !labelIds.has(d.id)) text.style.display = "none";
      grp.appendChild(text);

      const title = document.createElementNS(SVGNS, "title");
      title.textContent = d.external
        ? `${d.display}\nexternal symbol \u00b7 ${d.sites} call sites`
        : `${d.display}\n${d.bb_count} BBs · ${fmt(d.exec_count)} entries`;
      grp.appendChild(title);

      grp.addEventListener("click", (ev) => {
        ev.stopPropagation();
        selectCGNode(d.id);
      });
      grp.addEventListener("dblclick", (ev) => {
        ev.stopPropagation();
        if (d.fn >= 0) showFunction(d.fn);
      });
      nodeLayer.appendChild(grp);
    });

    cgGeom = { byId, labelIds, labelElems };
    graphs.callgraph.bbox = nodes.length ? cgBBox(nodes) : null;
    $("#cg-empty").hidden = nodes.length > 0;

    const shownDefined = nodes.filter((n) => !n.external).length;
    const shownExternal = nodes.length - shownDefined;
    const totalDefined = CG.defined || shownDefined;
    $("#cg-stat").textContent =
      `${fmt(shownDefined)}${shownDefined < totalDefined ? "/" + fmt(totalDefined) : ""} functions` +
      (shownExternal ? ` + ${fmt(shownExternal)} external` : "") +
      ` · ${fmt(edges.length)} edges`;

    if (callNodes.get(cgSelected)?.external && !byId.has(cgSelected)) cgSelected = null;
    renderList();
    renderCallDetails();
    updatePanels();
    fitGraph(graphs.callgraph);
  }

  function highlightCG() {
    const id = cgSelected;
    const near = new Set();
    if (id) {
      CG.edges.forEach((e) => {
        if (e.source === id) near.add(e.target);
        if (e.target === id) near.add(e.source);
      });
    }
    document.querySelectorAll("#cg-canvas .cg-edge").forEach((el) => {
      const conn = !id || el.dataset.src === id || el.dataset.dst === id;
      el.style.opacity = id ? (conn ? "0.95" : "0.06") : el.dataset.op;
      el.style.strokeWidth = conn && id
        ? (parseFloat(el.dataset.w) + 0.8).toFixed(2)
        : el.dataset.w;
    });
    document.querySelectorAll("#cg-canvas .cg-node").forEach((el) => {
      const sel = el.dataset.id === id;
      const nb = near.has(el.dataset.id);
      const txt = el.querySelector("text");
      el.classList.toggle("selected", sel);
      el.style.opacity = !id || sel || nb ? "" : "0.22";
      if (txt) {
        const labelIds = cgGeom?.labelIds;
        txt.style.display = !labelIds || labelIds.has(el.dataset.id) || sel || nb ? "" : "none";
      }
    });
  }

  function selectCGNode(id) {
    cgSelected = id;
    renderCallDetails();
    highlightList();
    if (id === null) updatePanels();
    else revealInspector();
    syncHash("replace");
  }

  function renderCallDetails() {
    highlightCG();
    const d = callNodes.get(cgSelected);
    const info = $("#cg-info");
    const links = $("#cg-links");
    $("#cg-no-selection").hidden = Boolean(d);
    info.hidden = links.hidden = !d;
    if (!d) return;

    if (d.external) {
      info.innerHTML =
        `<div class="bname">${esc(d.display)}</div>` +
        `<div class="sub">External symbol · ${d.sites} call site${d.sites === 1 ? "" : "s"}</div>`;
    } else {
      info.innerHTML =
        `<div class="bname">${esc(d.display)}</div>` +
        `<div class="sub">${fmt(d.exec_count)} entries</div>`;
    }

    links.innerHTML = (d.fn >= 0 ? '<button type="button" class="open-cfg" id="cg-open">Open CFG</button>' : "") +
      (renderCallGroups(d.id) || '<p class="empty">No calls</p>');
    links.scrollTop = 0;
  }

  function renderCallGroups(functionId, showEmpty = false) {
    const callLink = (id, count) => {
      const name = esc(callNodes.get(id)?.display ?? id);
      return `<button type="button" class="funcrow call-link" data-id="${esc(id)}">` +
        `<span class="name" title="${name}">${name}</span><span class="cnt">${fmt(count)}</span></button>`;
    };
    const group = (label, items) => {
      if (!items.length && !showEmpty) return "";
      const body = items.length ? `<div class="call-list">${items.join("")}</div>` : '<p class="empty">None</p>';
      return `<section class="call-group"><h3>${label}</h3>${body}</section>`;
    };
    const callers = CG.edges.filter((e) => e.target === functionId).map((e) => callLink(e.source, e.count));
    const callees = CG.edges.filter((e) => e.source === functionId).map((e) => callLink(e.target, e.count));
    return group("Callers", callers) + group("Callees", callees);
  }

  function renderCallSummary(functionId) {
    const callChip = (id, count) => {
      const name = callNodes.get(id)?.display ?? id;
      const label = esc(name);
      return `<button type="button" class="call-chip call-link" data-id="${esc(id)}" title="${label} · ${fmt(count)} calls">` +
        `${label}<span class="cnt">${fmt(count)}</span></button>`;
    };
    const group = (label, items) =>
      `<span class="call-summary-group"><span class="call-summary-label">${label}</span>` +
      (items.length ? items.join("") : '<span class="call-summary-empty">None</span>') +
      "</span>";
    const callers = CG.edges.filter((e) => e.target === functionId).map((e) => callChip(e.source, e.count));
    const callees = CG.edges.filter((e) => e.source === functionId).map((e) => callChip(e.target, e.count));
    return group("Callers", callers) + group("Callees", callees);
  }

  // ---------------------------------------------------- function hotspots
  function formatSecondsValue(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value)) return "—";
    if (value < 1e-6) return `${(value * 1e9).toFixed(1)} ns`;
    if (value < 1e-3) return `${(value * 1e6).toFixed(2)} µs`;
    if (value < 1) return `${(value * 1e3).toFixed(2)} ms`;
    return `${value.toFixed(3)} s`;
  }

  function formatRelativeError(row) {
    if (row?.relative_error_text) return row.relative_error_text;
    const value = finiteMetric(row?.relative_error);
    if (value === null) return "—";
    if (value === 0) return "0";
    return value < 1e-3 ? value.toExponential(2) : value.toFixed(4);
  }

  function hotspotColor(heatLevel) {
    const value = Math.max(0.08, Math.min(1, Number(heatLevel) || 0));
    return heat(value);
  }

  function hotspotSource(row) {
    if (row?.source?.file) {
      return `${row.source.file}:${row.source.line || "?"}`;
    }
    const span = row?.source_spans?.[0];
    return span ? `${sourceFileName(span.file)}:${span.start_line}` : "Source unavailable";
  }

  function sourceFileName(file) {
    return String(file || "").replace(/^.*[\\/]/, "");
  }

  function hotspotRows(sensitivity) {
    const allRows = Array.isArray(sensitivity.rows) ? sensitivity.rows : [];
    const rows = allRows.filter((row) =>
      row.status === "OK"
      && finiteMetric(row.speedup) !== null
      && finiteMetric(row.relative_error) !== null
    );
    return { allRows, rows };
  }

  function renderHotspotScatter(
    container,
    rows,
    allDouble,
    { parentView = "overview", compact = false, emptyMessage = "" } = {}
  ) {
    if (!rows.length) {
      container.innerHTML =
        `<p class="empty">${esc(emptyMessage || "No finite single-function precision measurements are available.")}</p>`;
      return;
    }

    const width = 960;
    const height = compact ? 360 : 430;
    const margin = compact
      ? { left: 68, right: 20, top: 18, bottom: 52 }
      : { left: 72, right: 24, top: 24, bottom: 58 };
    const innerW = width - margin.left - margin.right;
    const innerH = height - margin.top - margin.bottom;
    const allDoubleError = allDouble ? finiteMetric(allDouble.relative_error) : null;
    const yValues = rows.map((row) =>
      Math.log10(Math.max(Number(row.relative_error), HOTSPOT_ERROR_FLOOR))
    );
    if (Number.isFinite(allDoubleError)) {
      yValues.push(Math.log10(Math.max(allDoubleError, HOTSPOT_ERROR_FLOOR)));
    }
    let yLow = Math.min(...yValues);
    let yHigh = Math.max(...yValues);
    if (yHigh - yLow < 0.6) {
      const center = (yLow + yHigh) / 2;
      yLow = center - 0.3;
      yHigh = center + 0.3;
    } else {
      const pad = 0.08 * (yHigh - yLow);
      yLow -= pad;
      yHigh += pad;
    }
    if (yHigh < 0) yHigh = 0;

    const xValues = rows.map((row) => Number(row.speedup));
    const xMin = Math.min(1, ...xValues);
    const xMax = Math.max(1, ...xValues);
    const xSpan = Math.max(0.2, xMax - xMin);
    const xLow = Math.max(0, Math.min(xMin, 0.8) - 0.08 * xSpan);
    const xHigh = xMax + 0.2 * xSpan;
    const x = (value) =>
      margin.left + (value - xLow) / Math.max(1e-9, xHigh - xLow) * innerW;
    const y = (value) =>
      margin.top + (yHigh - value) / Math.max(1e-9, yHigh - yLow) * innerH;
    const yTicks = Array.from({ length: 6 }, (_, index) =>
      yLow + (yHigh - yLow) * index / 5
    );
    const xTicks = Array.from({ length: 6 }, (_, index) =>
      xLow + (xHigh - xLow) * index / 5
    );
    const grid = yTicks.map((tick) => {
      const py = y(tick);
      return `<line class="hotspot-grid" x1="${margin.left}" x2="${width - margin.right}" ` +
        `y1="${py.toFixed(2)}" y2="${py.toFixed(2)}"></line>` +
        `<text class="hotspot-axis-label" x="${margin.left - 9}" y="${(py + 3).toFixed(2)}" ` +
        `text-anchor="end">1e${tick.toFixed(1).replace(/\.0$/, "")}</text>`;
    }).join("");
    const xGrid = xTicks.map((tick) => {
      const px = x(tick);
      return `<line class="hotspot-grid" x1="${px.toFixed(2)}" x2="${px.toFixed(2)}" ` +
        `y1="${margin.top}" y2="${height - margin.bottom}"></line>` +
        `<text class="hotspot-axis-label" x="${px.toFixed(2)}" y="${height - margin.bottom + 18}" ` +
        `text-anchor="middle">${tick.toFixed(tick >= 10 ? 0 : 1)}×</text>`;
    }).join("");
    const baselineX = x(1);
    const allDoubleLine = Number.isFinite(allDoubleError)
      ? (() => {
          const py = y(Math.log10(Math.max(allDoubleError, HOTSPOT_ERROR_FLOOR)));
          return `<line class="hotspot-reference all-double" x1="${margin.left}" ` +
            `x2="${width - margin.right}" y1="${py.toFixed(2)}" y2="${py.toFixed(2)}"></line>` +
            `<text class="hotspot-reference-label all-double" x="${margin.left + 6}" ` +
            `y="${(py - 6).toFixed(2)}">all double error = ${esc(formatRelativeError(allDouble))}</text>`;
        })()
      : "";
    const placed = [];
    const offsets = [[0, 0], [11, 7], [-11, -7], [11, -9], [-11, 9], [0, 15], [0, -15]];
    const pointLayout = rows.map((row) => {
      const rawX = x(Number(row.speedup));
      const rawY = y(
        Math.min(0, Math.log10(Math.max(Number(row.relative_error), HOTSPOT_ERROR_FLOOR)))
      );
      let px = rawX;
      let py = rawY;
      for (const [dx, dy] of offsets) {
        const candidateX = rawX + dx;
        const candidateY = rawY + dy;
        if (placed.every((point) => Math.hypot(point.x - candidateX, point.y - candidateY) >= 14)) {
          px = candidateX;
          py = candidateY;
          break;
        }
      }
      placed.push({ x: px, y: py });
      return { x: px, y: py };
    });
    const pointMarkup = rows.map((row, index) => {
      const speedup = finiteMetric(row.speedup);
      const { x: px, y: py } = pointLayout[index];
      const color = hotspotColor(row.bolt_heat);
      const aria = `${row.function}, speedup ${speedup.toFixed(3)}x, ` +
        `relative error ${formatRelativeError(row)}, ` +
        `BOLT block executions ${fmt(row.bolt_flow || 0)}`;
      return `<g class="hotspot-point-group" data-index="${index}" tabindex="0" ` +
        `role="img" aria-label="${esc(aria)}">` +
          `<circle cx="${px.toFixed(2)}" cy="${py.toFixed(2)}" r="14" fill="transparent"></circle>` +
          `<circle class="hotspot-point" cx="${px.toFixed(2)}" cy="${py.toFixed(2)}" ` +
            `r="6" fill="${color}"></circle>` +
        `</g>`;
    }).join("");

    container.innerHTML =
      `<svg viewBox="0 0 ${width} ${height}" role="img" ` +
        `aria-label="Function precision sensitivity scatter plot">` +
        grid +
        xGrid +
        `<line class="hotspot-reference baseline" x1="${baselineX.toFixed(2)}" ` +
          `x2="${baselineX.toFixed(2)}" y1="${margin.top}" y2="${height - margin.bottom}"></line>` +
        `<text class="hotspot-reference-label baseline" x="${(baselineX + 6).toFixed(2)}" ` +
          `y="${margin.top + 14}">no speedup</text>` +
        allDoubleLine +
        `<line class="hotspot-axis" x1="${margin.left}" x2="${width - margin.right}" ` +
          `y1="${height - margin.bottom}" y2="${height - margin.bottom}"></line>` +
        `<line class="hotspot-axis" x1="${margin.left}" x2="${margin.left}" ` +
          `y1="${margin.top}" y2="${height - margin.bottom}"></line>` +
        `<text class="hotspot-axis-title" x="${margin.left + innerW / 2}" y="${height - 12}" ` +
          `text-anchor="middle">Performance relevance: baseline time / function-double time (speedup ×)</text>` +
        `<text class="hotspot-axis-title" x="17" y="${margin.top + innerH / 2}" ` +
          `text-anchor="middle" transform="rotate(-90 17 ${margin.top + innerH / 2})">` +
          `Precision sensitivity: log10(relative final-output error)</text>` +
        pointMarkup +
        `<g class="hotspot-hover-card" visibility="hidden" pointer-events="none">` +
          `<rect width="286" height="92" rx="5"></rect>` +
          `<text class="hotspot-hover-title" x="10" y="19"></text>` +
          `<text class="hotspot-hover-line" x="10" y="38"></text>` +
          `<text class="hotspot-hover-line" x="10" y="57"></text>` +
          `<text class="hotspot-hover-line" x="10" y="76"></text>` +
        `</g>` +
      `</svg>`;

    const svg = container.querySelector("svg");
    const card = svg.querySelector(".hotspot-hover-card");
    const title = card.querySelector(".hotspot-hover-title");
    const lines = [...card.querySelectorAll(".hotspot-hover-line")];
    const showPoint = (group) => {
      const index = Number(group.dataset.index);
      const row = rows[index];
      const { x: px, y: py } = pointLayout[index];
      title.textContent = row.function;
      lines[0].textContent = hotspotSource(row);
      lines[1].textContent =
        `speedup ${finiteMetric(row.speedup).toFixed(3)}× · error ${formatRelativeError(row)}`;
      lines[2].textContent =
        `BOLT ${fmt(row.bolt_flow || 0)} · ${row.elements || 0} elements`;
      const tx = clamp(px + 12, 6, width - 292);
      const ty = clamp(py - 102, 6, height - 100);
      card.setAttribute("transform", `translate(${tx.toFixed(2)} ${ty.toFixed(2)})`);
      card.setAttribute("visibility", "visible");
    };
    const hidePoint = () => card.setAttribute("visibility", "hidden");
    svg.querySelectorAll(".hotspot-point-group").forEach((group) => {
      group.addEventListener("mouseenter", () => showPoint(group));
      group.addEventListener("focus", () => showPoint(group));
      group.addEventListener("mouseleave", hidePoint);
      group.addEventListener("blur", hidePoint);
      group.addEventListener("click", () => {
        const row = rows[Number(group.dataset.index)];
        if (Number.isInteger(row.bolt_function_index)) {
          showFunction(row.bolt_function_index, { parentView });
        }
      });
    });
  }

  function renderHotspots() {
    const sensitivity = DATA.function_sensitivity || {};
    const { allRows, rows } = hotspotRows(sensitivity);
    const best = rows.slice().sort((a, b) => Number(b.speedup) - Number(a.speedup))[0] || null;
    const sensitive = rows.slice().sort((a, b) =>
      Number(b.relative_error) - Number(a.relative_error)
    )[0] || null;
    const allDouble = sensitivity.all_double?.status === "OK"
      ? sensitivity.all_double
      : null;
    const summary = [
      {
        key: "Measured functions",
        value: `${rows.length}/${allRows.length || 0}`,
        sub: sensitivity.status === "error" ? "Preprocessing unavailable" : "Single-function double",
      },
      {
        key: "Baseline",
        value: sensitivity.baseline_mode || "—",
        sub: formatSecondsValue(sensitivity.baseline_seconds),
      },
      {
        key: "Best speedup",
        value: best ? `${Number(best.speedup).toFixed(2)}×` : "—",
        sub: best?.function || "No finite function result",
      },
      {
        key: "Highest error",
        value: sensitive ? formatRelativeError(sensitive) : "—",
        sub: sensitive?.function || "No finite function result",
      },
      {
        key: "All-double reference",
        value: allDouble && finiteMetric(allDouble.speedup) !== null
          ? `${Number(allDouble.speedup).toFixed(2)}×`
          : "—",
        sub: allDouble ? `error ${formatRelativeError(allDouble)}` : "Unavailable",
      },
    ];
    $("#hotspot-summary").innerHTML = summary.map((item) => (
      `<article class="hotspot-stat">` +
        `<div class="k">${esc(item.key)}</div>` +
        `<div class="v">${esc(item.value)}</div>` +
        `<div class="s" title="${esc(item.sub)}">${esc(item.sub)}</div>` +
      `</article>`
    )).join("");
    $("#hotspot-meta").textContent = allRows.length
      ? `${rows.length}/${allRows.length} finite · ${sensitivity.runs || 0} run${sensitivity.runs === 1 ? "" : "s"}`
      : sensitivity.error || "No function sensitivity data";

    const message = sensitivity.status === "error"
      ? sensitivity.error || "Function-level precision preprocessing failed."
      : "No finite single-function precision measurements are available.";
    renderHotspotScatter($("#hotspot-scatter"), rows, allDouble, {
      parentView: "overview",
      compact: true,
      emptyMessage: message,
    });

    const tableBody = $("#hotspot-table-body");
    hotspotSelectionIds = [];
    if (!allRows.length) {
      tableBody.innerHTML =
        '<tr><td class="empty" colspan="7">No function-level sensitivity measurements are available.</td></tr>';
      updatePerciControls();
      return;
    }
    const tableRows = allRows
      .slice()
      .sort((a, b) => Number(b.speedup ?? -1) - Number(a.speedup ?? -1));
    tableBody.innerHTML = tableRows.map((row) => {
      const index = Number.isInteger(row.bolt_function_index) ? row.bolt_function_index : null;
      const fn = index === null ? null : FUNCS[index];
      const selectable = Boolean(fn && sourceAvailability.get(fn));
      const id = selectable ? perciFunctionId(fn, index) : "";
      if (selectable && !hotspotSelectionIds.includes(id)) hotspotSelectionIds.push(id);
      const checked = selectable && perciSelected.has(id);
      return (
        `<tr data-function="${index === null ? "" : index}" class="${checked ? "perci-selected" : ""}" ` +
          `tabindex="0">` +
          `<td class="select-col">${selectable
            ? `<input type="checkbox" class="function-select" ` +
              `data-function-id="${esc(id)}" aria-label="Select ${esc(fn.display)}"${checked ? " checked" : ""}>`
            : ""}</td>` +
          `<td class="fn-cell"><i class="hotspot-heat-dot" style="background:${hotspotColor(row.bolt_heat)}"></i>` +
            `${esc(row.bolt_display || row.function)}</td>` +
          `<td class="source-cell" title="${esc(hotspotSource(row))}">${esc(hotspotSource(row))}</td>` +
          `<td class="num mono">${finiteMetric(row.speedup) !== null ? finiteMetric(row.speedup).toFixed(3) + "×" : "—"}</td>` +
          `<td class="num mono">${esc(formatRelativeError(row))}</td>` +
          `<td class="num mono">${row.bolt_flow === null || row.bolt_flow === undefined ? "—" : fmt(row.bolt_flow)}</td>` +
          `<td class="num mono">${row.elements || 0}</td>` +
        `</tr>`
      );
    }).join("");
    tableBody.querySelectorAll("tr").forEach((tr) => {
      const checkbox = tr.querySelector(".function-select");
      if (checkbox) {
        checkbox.addEventListener("click", (event) => event.stopPropagation());
        checkbox.addEventListener("change", () => {
          const id = checkbox.dataset.functionId;
          if (checkbox.checked) perciSelected.add(id);
          else perciSelected.delete(id);
          hidePerciNotes();
          syncPerciSelection();
        });
      }
      const index = Number(tr.dataset.function);
      if (!Number.isInteger(index) || tr.dataset.function === "") return;
      const open = () => showFunction(index, { parentView: "overview" });
      tr.addEventListener("click", (event) => {
        if (!event.target.closest("input")) open();
      });
      tr.addEventListener("keydown", (event) => {
        if (event.target.closest("input")) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          open();
        }
      });
    });
    updatePerciControls();
  }

  function setOverviewTab(next, hashMode = null) {
    overviewTab = next === "profiling" ? "profiling" : "hotspot";
    for (const [name, active] of [
      ["function-hotspot", overviewTab === "hotspot"],
      ["function-profiling", overviewTab === "profiling"],
    ]) {
      const tab = $(`#tab-${name}`);
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
    }
    $("#panel-function-hotspot").hidden = overviewTab !== "hotspot";
    $("#panel-function-profiling").hidden = overviewTab !== "profiling";
    if (hashMode) syncHash(hashMode);
  }

  // ---------------------------------------------------------- navigation
  function setView(next) {
    activeView = next;
    const inOverview = next === "overview";
    const inFunction = next === "function";
    const inGraph = inFunction || next === "callgraph";
    const section = inFunction ? parentView : next;
    for (const name of ["overview", "callgraph"]) {
      const button = $("#tab-" + name);
      if (!button) continue;
      if (section === name) button.setAttribute("aria-current", inFunction ? "true" : "page");
      else button.removeAttribute("aria-current");
    }

    $("#view-overview").hidden = !inOverview;
    $("#graph-workspace").hidden = !inGraph;
    $("#cg-toolbar").hidden = activeView !== "callgraph";
    $("#view-callgraph").hidden = $("#cg-detail").hidden = activeView !== "callgraph";
    $("#func-head").hidden = $("#view-function").hidden = $("#cfg-detail").hidden = !inFunction;
    $("#funclist").hidden = inFunction;
    $("#function-overview").hidden = !inFunction;
    $("#stage").dataset.view = next;
    $("#function-panel-title").textContent = inFunction ? "Basic blocks" : "Functions";
    $("#inspector-title").textContent = inFunction ? "Assembly" : "Calls";
    updatePanels();
  }

  function showSection(next) {
    if (activeView === next) return;
    setView(next);
    if (next === "callgraph") {
      if (!cgGeom) renderCallGraph();
      else renderList();
    }
    syncHash("push");
  }

  function renderFunctionStats(fn) {
    const stats = [
      ["Address", hex(fn.address)],
      ["Size", fmt(fn.size) + " B"],
      ["BBs", fmt(fn.bb_count)],
      ["Entries", fmt(fn.exec_count)],
      ["Block exec sum", fmt(fn.flow)],
    ];
    $("#func-stats").innerHTML = stats
      .map(([label, value]) => `<div class="func-fact"><dt>${label}</dt><dd>${value}</dd></div>`)
      .join("");
    $("#func-warning").hidden = !fn.unknown_cf;
    $("#function-calls").innerHTML = renderCallSummary(fn.raw_name);
  }

  function renderBlockList(fn) {
    const entries = fn.blocks.map((block, index) => ({ block, index }));
    if (blockSort === "hot") {
      entries.sort((a, b) =>
        (b.block.count ?? -1) - (a.block.count ?? -1) ||
        a.index - b.index
      );
    }
    $("#block-count").textContent = `${fn.blocks.length} ${fn.blocks.length === 1 ? "block" : "blocks"}`;
    $("#sort-blocks-layout").setAttribute("aria-pressed", String(blockSort === "layout"));
    $("#sort-blocks-heat").setAttribute("aria-pressed", String(blockSort === "hot"));
    $("#blocklist").innerHTML = entries.map(({ block }) =>
      `<button type="button" class="funcrow${block.name === selected ? " selected" : ""}" ` +
      `data-name="${esc(block.name)}" aria-pressed="${String(block.name === selected)}" ` +
      `title="${hex(block.addr)}${block.entry ? " · Entry" : ""}">` +
      `<span class="name">${esc(block.name)}</span><span class="cnt">${fmt(block.count)}</span></button>`
    ).join("") || '<p class="empty">No basic blocks</p>';
  }

  function renderFunctionOverview(fn) {
    renderFunctionStats(fn);
    renderBlockList(fn);
    $("#function-overview").scrollTop = 0;
    $("#blocklist").scrollTop = 0;
  }

  function showFunction(i, options = {}) {
    if (i < 0 || i >= FUNCS.length) return;
    const previous = current;
    const entering = activeView !== "function";
    if (entering) {
      parentView = options.parentView ?? activeView;
      parentFunction = i;
      compactPanels.function = null;
    }
    setView("function");

    if (current !== i) {
      current = i;
      const fn = FUNCS[i];
      selected = (fn.blocks.find((b) => b.entry) || fn.blocks[0])?.name ?? null;
      const name = $("#func-name");
      name.textContent = name.title = fn.display;
      renderFunctionOverview(fn);

      $("#cfg-empty").hidden = selected !== null;
      $("#cfg-no-selection").hidden = selected !== null;
      $("#detail-head").hidden = selected === null;
      $("#asm").hidden = selected === null;
      $("#detail-edges").hidden = selected === null;
      if (!assemblyBlocks) renderAssembly();
      renderCfg(fn);
      if (selected !== null) selectBlock(fn, selected, true);
    } else {
      renderBlockList(FUNCS[i]);
    }

    paintCfg();
    $("#back-label").textContent = parentView === "overview"
      ? "Overview"
      : "Call graph";
    updateSourcePanel();
    syncHash(entering || previous !== i ? "push" : "replace");
    if (entering) $("#func-name").focus({ preventScroll: true });
  }

  // -------------------------------------------------------------- panels
  const graphHost = $("#graph-host");
  const panels = {
    functions: { container: $("#function-panel"), body: $("#function-panel-body"), button: $("#toggle-functions") },
    inspector: { container: $("#inspector"), body: $("#inspector-body"), button: $("#toggle-inspector") },
  };

  function setPanel({ container, body, button }, open, name) {
    if (!open && body.contains(document.activeElement)) button.focus({ preventScroll: true });
    container.classList.toggle("collapsed", !open);
    body.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    button.querySelector(".toggle-label").textContent = name;
    const label = (open ? "Collapse " : "Expand ") + name.toLowerCase();
    button.title = label;
    button.setAttribute("aria-label", label);
  }

  const sourcePanel = { container: $("#source-panel"), body: $("#source-body"), button: $("#toggle-source") };

  function updateSourcePanel() {
    const wasVisible = !sourcePanel.container.hidden && !sourcePanel.body.hidden;
    const shouldShow = activeView === "function";
    sourcePanel.container.hidden = !shouldShow;
    if (sourcePanel.container.hidden && sourcePanel.container.contains(document.activeElement)) {
      panels.inspector.button.focus({ preventScroll: true });
    }
    setPanel(sourcePanel, sourceOpen, "Source");
    if (shouldShow && !wasVisible && sourceOpen) renderSource(true);
  }

  function updatePanels() {
    if (activeView === "overview") return;
    const onCompact = compact.matches;
    const leftOpen = onCompact ? compactPanels[activeView] === "functions" : functionsOpen[activeView];
    const rightOpen = onCompact ? compactPanels[activeView] === "inspector" : inspectorOpen[activeView];
    const openingAssembly = activeView === "function" && rightOpen && panels.inspector.body.hidden;
    setPanel(panels.functions, leftOpen, $("#function-panel-title").textContent);
    setPanel(panels.inspector, rightOpen, $("#inspector-title").textContent);
    updateSourcePanel();
    if (openingAssembly) scrollAssemblyTo(assemblyRow ?? selectedAssemblyGroups[0]?.firstElementChild);
    updateGraphViewport();
  }

  function revealInspector() {
    if (compact.matches) {
      compactPanels[activeView] = "inspector";
      updatePanels();
    }
  }

  for (const [id, { button, body }] of Object.entries(panels)) {
    button.addEventListener("click", () => {
      if (compact.matches) compactPanels[activeView] = body.hidden ? id : null;
      else if (id === "functions") functionsOpen[activeView] = body.hidden;
      else inspectorOpen[activeView] = body.hidden;
      updatePanels();
    });
  }
  sourcePanel.button.addEventListener("click", () => {
    sourceOpen = !sourceOpen;
    updateSourcePanel();
    syncHash("replace");
  });
  compact.addEventListener("change", updatePanels);

  // -------------------------------------------------------- canvas input
  function graphViewport() {
    return {
      x: 0,
      w: Math.max(1, graphHost.clientWidth),
      h: Math.max(1, graphHost.clientHeight),
    };
  }

  function updateGraphViewport() {
    const graph = graphs[activeView];
    if (!graph) return;
    if (graph.view?.fitted) fitGraph(graph);
  }

  function applyGraphView(graph) {
    const { x, y, k } = graph.view;
    graph.canvas.setAttribute("transform", `translate(${x} ${y}) scale(${k})`);
  }

  function fitGraph(graph) {
    const b = graph.bbox;
    if (!b) return;
    const { x, w, h } = graphViewport();
    const availableH = Math.max(1, h - 52);
    const pad = Math.min(24, w / 8, availableH / 8);
    const k = Math.min((w - pad * 2) / b.w, (availableH - pad * 2) / b.h, graph.fitMax);
    graph.view = {
      k,
      x: x + (w - b.w * k) / 2 - b.x * k,
      y: (availableH - b.h * k) / 2 - b.y * k,
      fitted: true,
    };
    applyGraphView(graph);
  }

  function focusGraphBlock(name) {
    const graph = graphs.function;
    const box = graph.blocks.get(name);
    if (activeView !== "function" || !graph.bbox || !box || !graph.view) return;
    const { x, w, h } = graphViewport();
    const availableH = Math.max(1, h - 52);
    const pad = Math.min(24, w / 8, availableH / 8);
    const focusK = Math.min(
      Math.max(1, w - pad * 2) / Math.max(1, box.w),
      Math.max(1, availableH - pad * 2) / Math.max(1, box.h),
      1.15
    );
    const k = clamp(focusK, graph.min, graph.max);
    graph.view = {
      k,
      x: x + w / 2 - (box.x + box.w / 2) * k,
      y: availableH / 2 - (box.y + box.h / 2) * k,
      fitted: false,
    };
    applyGraphView(graph);
  }

  function zoomGraph(graph, factor, x, y) {
    const v = graph.view;
    if (!v || !graph.bbox) return;
    if (x === undefined) {
      const viewport = graphViewport();
      x = viewport.x + viewport.w / 2;
      y = (viewport.h - 52) / 2;
    }
    const k = clamp(v.k * factor, Math.min(v.k, graph.min), graph.max);
    v.x = x - (x - v.x) * k / v.k;
    v.y = y - (y - v.y) * k / v.k;
    v.k = k;
    v.fitted = false;
    applyGraphView(graph);
  }

  for (const graph of Object.values(graphs)) {
    const { svg, nodeClass } = graph;
    let drag = null;
    svg.addEventListener("wheel", (e) => {
      if (!graph.bbox) return;
      e.preventDefault();
      const bounds = svg.getBoundingClientRect();
      zoomGraph(graph, e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX - bounds.left, e.clientY - bounds.top);
    }, { passive: false });

    svg.addEventListener("pointerdown", (e) => {
      if (!graph.bbox || e.button !== 0 || e.target.closest(nodeClass) || drag) return;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, vx: graph.view.x, vy: graph.view.y, moved: false };
      svg.setPointerCapture(e.pointerId);
    });
    svg.addEventListener("pointermove", (e) => {
      if (drag?.id !== e.pointerId) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      svg.classList.add("dragging");
      graph.view.x = drag.vx + dx;
      graph.view.y = drag.vy + dy;
      graph.view.fitted = false;
      applyGraphView(graph);
    });
    svg.addEventListener("pointerup", (e) => {
      if (graph === graphs.callgraph && drag?.id === e.pointerId && !drag.moved) selectCGNode(null);
    });
    svg.addEventListener("lostpointercapture", (e) => {
      if (drag?.id !== e.pointerId) return;
      drag = null;
      svg.classList.remove("dragging");
    });
  }

  new ResizeObserver(updateGraphViewport).observe(graphHost);

  // ----------------------------------------------------------- URL state
  let lastAppliedHash = null;

  function activeSourceLine() {
    if (
      !instructionIndex ||
      current < 0 ||
      sourceView.activeInstruction === null ||
      sourceView.activeInstruction === undefined
    ) return null;
    const location = instructionIndex.functionSources[current]?.instructions.get(sourceView.activeInstruction);
    return location && location.file === sourceView.file ? location.line : null;
  }

  function stateHash() {
    if (activeView === "overview") {
      return overviewTab === "profiling" ? "#overview=profiling" : "";
    }
    if (activeView === "function" && current < 0) return "";
    const params = new URLSearchParams();
    params.set("view", activeView);
    if (activeView === "callgraph") {
      if (cgSelected) params.set("focus", cgSelected);
      return "#" + params.toString();
    }

    const fn = FUNCS[current];
    params.set("function", fn.raw_name);
    if (selected) params.set("block", selected);
    if (sourceView.file) params.set("file", sourceView.file);
    const line = activeSourceLine();
    if (line) params.set("line", String(line));
    if (!sourceOpen) params.set("source", "0");
    if (blockSort === "hot") params.set("sort", "hot");
    if (parentView !== "overview") params.set("parent", parentView);
    if (parentView === "overview" && overviewTab === "profiling") {
      params.set("overview", "profiling");
    }
    return "#" + params.toString();
  }

  function syncHash(mode = "replace") {
    if (!hashReady || applyingHash) return;
    const next = stateHash();
    const currentHash = location.hash || "";
    if (next === currentHash) {
      lastAppliedHash = next;
      return;
    }
    const target = next || location.href.split("#")[0];
    try {
      if (mode === "push") history.pushState(null, "", target);
      else history.replaceState(null, "", target);
      lastAppliedHash = next;
    } catch {
      location.hash = next ? next.slice(1) : "";
      lastAppliedHash = next;
    }
  }

  function applyHashState(raw = location.hash, initial = false) {
    const normalized = raw || "";
    if (!initial && normalized === lastAppliedHash) return;
    lastAppliedHash = normalized;
    const params = new URLSearchParams(normalized.replace(/^#/, ""));
    const rawRequestedView = params.get("view") || "overview";
    const legacyHotspotLink = rawRequestedView === "hotspots";
    const requestedView = legacyHotspotLink ? "overview" : rawRequestedView;
    applyingHash = true;
    try {
      if (requestedView === "callgraph") {
        if (activeView !== "callgraph") setView("callgraph");
        const focus = params.get("focus");
        const validFocus = focus && callNodes.has(focus) ? focus : null;
        if (validFocus && callNodes.get(validFocus).external) $("#cg-external").checked = true;
        cgSelected = null;
        if (!cgGeom) renderCallGraph();
        else {
          renderList();
          renderCallDetails();
        }
        if (validFocus) selectCGNode(validFocus);
        else updatePanels();
        return;
      }

      if (requestedView === "function") {
        const functionId = params.get("function");
        const fnIndex = functionId ? functionLookup.get(functionId) : undefined;
        if (fnIndex === undefined) {
          if (activeView !== "overview") setView("overview");
          if (legacyHotspotLink || params.has("overview")) {
            const invalidOverviewTab = legacyHotspotLink
              ? "hotspot"
              : params.get("overview") === "profiling" ? "profiling" : "hotspot";
            setOverviewTab(invalidOverviewTab);
          }
          return;
        }

        blockSort = params.get("sort") === "hot" ? "hot" : "layout";
        sourceOpen = params.get("source") !== "0";
        const requestedParent = params.get("parent");
        parentView = requestedParent === "callgraph" ? "callgraph" : "overview";
        if (requestedParent === "hotspots") {
          setOverviewTab("hotspot");
        } else if (params.has("overview")) {
          setOverviewTab(params.get("overview") === "profiling" ? "profiling" : "hotspot");
        }
        showFunction(fnIndex, { parentView });
        parentFunction = fnIndex;

        const fn = FUNCS[fnIndex];
        const wantedBlock = params.get("block");
        if (
          wantedBlock &&
          wantedBlock !== selected &&
          fn.blocks.some((block) => block.name === wantedBlock)
        ) {
          selectBlock(fn, wantedBlock, true, true);
        }

        const file = params.get("file");
        const fileAvailable = Boolean(
          file && instructionIndex.functionSources[fnIndex]?.files.has(file)
        );
        if (fileAvailable) {
          sourceView.file = file;
        }

        const line = Number(params.get("line"));
        if (fileAvailable && line > 0) {
          const targets = instructionIndex.sourceLines.get(file)?.get(line) ?? [];
          let target = targets.find((item) => item.fnIndex === fnIndex && item.block.name === selected);
          if (!target && !wantedBlock) {
            target = targets.find((item) => item.fnIndex === fnIndex);
          }
          if (target) {
            if (target.block.name !== selected) {
              selectBlock(fn, target.block.name, true, true);
            }
            sourceView.file = file;
            const row = selectedAssemblyGroups
              .map((group) => group.querySelector(`[data-address="${target.address}"]`))
              .find(Boolean);
            highlightInstruction(row, sourceOpen);
          }
        }

        updateSourcePanel();
        if (sourceOpen) renderSource(true);
        return;
      }

      if (activeView !== "overview") setView("overview");
      if (legacyHotspotLink || params.get("overview") === "profiling") {
        setOverviewTab(legacyHotspotLink ? "hotspot" : "profiling");
      } else if (!initial) {
        setOverviewTab("hotspot");
      }
      if (cgSelected !== null) cgSelected = null;
    } finally {
      applyingHash = false;
    }
    if (!initial) syncHash("replace");
  }

  function onLocationHash() {
    if (!hashReady) return;
    applyHashState(location.hash);
  }

  window.addEventListener("popstate", onLocationHash);
  window.addEventListener("hashchange", onLocationHash);

  // ------------------------------------------------------------- events
  const globalSearch = $("#global-search");
  const searchResults = $("#global-search-results");

  function updateGlobalQuery(value, showResults) {
    query = value.trim();
    renderOverview();
    if (activeView === "callgraph" && cgGeom) renderList();
    renderGlobalSearchResults(showResults);
  }

  function chooseSearchResult(row) {
    const index = Number(row.dataset.function);
    globalSearch.value = "";
    updateGlobalQuery("", false);
    if (Number.isInteger(index)) showFunction(index);
  }

  globalSearch.addEventListener("input", (e) => updateGlobalQuery(e.target.value, true));
  globalSearch.addEventListener("focus", () => {
    if (query) renderGlobalSearchResults(true);
  });
  globalSearch.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      globalSearch.value = "";
      updateGlobalQuery("", false);
      return;
    }
    if (e.key !== "Enter") return;
    const first = searchResults.querySelector(".search-result");
    if (!first) return;
    e.preventDefault();
    chooseSearchResult(first);
  });
  searchResults.addEventListener("click", (e) => {
    const row = e.target.closest(".search-result");
    if (row) chooseSearchResult(row);
  });
  document.addEventListener("pointerdown", (e) => {
    if (!e.target.closest(".global-search")) {
      searchResults.hidden = true;
      globalSearch.setAttribute("aria-expanded", "false");
    }
  });

  $("#tab-overview").addEventListener("click", () => showSection("overview"));
  $("#tab-callgraph").addEventListener("click", () => showSection("callgraph"));
  $("#tab-function-hotspot").addEventListener("click", () => setOverviewTab("hotspot", "push"));
  $("#tab-function-profiling").addEventListener("click", () => setOverviewTab("profiling", "push"));
  for (const id of ["#tab-function-hotspot", "#tab-function-profiling"]) {
    $(id).addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === "Home"
        ? "hotspot"
        : event.key === "End"
          ? "profiling"
          : id === "#tab-function-hotspot" ? "profiling" : "hotspot";
      setOverviewTab(next, "push");
      $(`#tab-function-${next}`).focus();
    });
  }
  $("#back-to-report").addEventListener("click", () => {
    showSection(parentView);
    const target = parentView === "overview"
      ? overviewTab === "profiling"
        ? $(`tr[data-function="${parentFunction}"] button`)
        : $("#tab-function-hotspot")
      : parentView === "callgraph"
        ? [...$("#funclist").querySelectorAll(".funcrow")]
            .find((row) => row.dataset.id === cgSelected && row.offsetWidth)
        : null;
    (target || $("#tab-" + parentView)).focus({ preventScroll: true });
  });

  document.querySelectorAll(".funcs th button").forEach((button) => {
    button.addEventListener("click", () => {
      const key = button.dataset.sort;
      if (sortKey === key) sortDir *= -1;
      else { sortKey = key; sortDir = key === "name" ? 1 : -1; }
      $(".funcs th[aria-sort]").removeAttribute("aria-sort");
      button.parentElement.setAttribute("aria-sort", sortDir > 0 ? "ascending" : "descending");
      renderOverview();
    });
  });

  function setBlockSort(next) {
    if (blockSort === next) return;
    blockSort = next;
    if (activeView === "function" && current >= 0) renderBlockList(FUNCS[current]);
    syncHash("replace");
  }
  $("#sort-blocks-layout").addEventListener("click", () => setBlockSort("layout"));
  $("#sort-blocks-heat").addEventListener("click", () => setBlockSort("hot"));

  $("#zoom-in").addEventListener("click", () => zoomGraph(graphs[activeView], 1.2));
  $("#zoom-out").addEventListener("click", () => zoomGraph(graphs[activeView], 1 / 1.2));
  $("#zoom-fit").addEventListener("click", () => fitGraph(graphs[activeView]));
  $("#cg-external").addEventListener("change", () => {
    renderCallGraph();
    syncHash("replace");
  });
  $("#cg-labels").addEventListener("change", (e) => {
    cgGeom.labelElems.forEach((el) => { el.style.display = e.target.checked ? "" : "none"; });
  });

  function inspectCallNode(id) {
    if (callNodes.get(id)?.external && !$("#cg-external").checked) {
      $("#cg-external").checked = true;
      renderCallGraph();
    }
    selectCGNode(id);
    $("#cg-info .bname").setAttribute("tabindex", "-1");
    $("#cg-info .bname").focus({ preventScroll: true });
  }

  $("#cg-links").addEventListener("click", (e) => {
    if (e.target.closest("#cg-open")) {
      showFunction(callNodes.get(cgSelected).fn);
      return;
    }
    const link = e.target.closest(".call-link");
    if (link) inspectCallNode(link.dataset.id);
  });

  $("#function-calls").addEventListener("click", (e) => {
    const link = e.target.closest(".call-link");
    if (!link) return;
    const node = callNodes.get(link.dataset.id);
    if (node.fn >= 0) {
      showFunction(node.fn);
      $("#func-name").focus({ preventScroll: true });
    } else {
      inspectorOpen.callgraph = true;
      showSection("callgraph");
      inspectCallNode(node.id);
    }
  });

  $("#detail-edges").addEventListener("click", (e) => {
    const link = e.target.closest(".chip");
    if (!link) return;
    selectBlock(FUNCS[current], link.dataset.jump, true, true);
    syncHash("replace");
    $("#detail-head .bname").setAttribute("tabindex", "-1");
    $("#detail-head .bname").focus({ preventScroll: true });
  });

  $("#blocklist").addEventListener("click", (e) => {
    const block = e.target.closest("button[data-name]");
    if (!block) return;
    selectBlock(FUNCS[current], block.dataset.name, true, true);
    if (compact.matches) revealInspector();
    syncHash("replace");
  });

  $("#asm").addEventListener("click", (e) => {
    const link = e.target.closest("button[data-target]");
    if (link) {
      const { fn, block, target } = link.dataset;
      jumpToInstruction(Number(fn), block, target, true);
      return;
    }
    const group = e.target.closest("[data-asm-block]");
    if (!group) return;
    const block = group.dataset.asmBlock;
    const fnIndex = Number(group.dataset.fn);
    if (fnIndex !== current) showFunction(fnIndex);
    if (block !== selected || e.target.closest(".asm-block-label")) {
      selectBlock(FUNCS[current], block, false, true);
    }
    highlightInstruction(e.target.closest(".asm-instruction"), true);
    syncHash("replace");
  });

  $("#source-file").addEventListener("change", (e) => {
    sourceView.file = e.target.value;
    renderSource(true);
    syncHash("replace");
  });

  $("#source-scroll").addEventListener("click", (e) => {
    const line = e.target.closest("button[data-line]");
    if (!line) return;
    const targets = instructionIndex.sourceLines.get(sourceView.file).get(Number(line.dataset.line));
    const sameBlock = targets.filter((target) => target.fnIndex === current && target.block.name === selected);
    const target = sameBlock.find((item) => item.address === sourceView.activeInstruction) ?? sameBlock[0] ??
      targets.find((item) => item.fnIndex === current) ?? targets[0];
    jumpToInstruction(target.fnIndex, target.block.name, target.address);
  });
  $("#source-scroll").addEventListener("mouseover", (e) => {
    highlightSourceHeatGroup(e.target.closest(".source-line.has-heat"));
  });
  $("#source-scroll").addEventListener("mouseleave", clearSourceHeatHover);

  $("#source-target").addEventListener("change", (e) => {
    const line = $("#source-scroll .selected")?.dataset.line;
    const target = instructionIndex.sourceLines.get(sourceView.file)?.get(Number(line))?.[e.target.value];
    if (target) jumpToInstruction(target.fnIndex, target.block.name, target.address);
  });

  $("#select-all-functions").addEventListener("change", (e) => {
    const checked = e.target.checked;
    for (const id of profileSelectionIds()) {
      if (checked) perciSelected.add(id);
      else perciSelected.delete(id);
    }
    hidePerciNotes();
    syncPerciSelection();
  });
  $("#select-all-hotspot-functions").addEventListener("change", (e) => {
    const checked = e.target.checked;
    for (const id of hotspotSelectionIds) {
      if (checked) perciSelected.add(id);
      else perciSelected.delete(id);
    }
    hidePerciNotes();
    syncPerciSelection();
  });
  $("#perci-generate").addEventListener("click", openPerciTab);
  $("#hotspot-perci-generate").addEventListener("click", openPerciTab);
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const data = event.data;
    if (!data || data.type !== "visasm:perci-error") return;
    document.querySelectorAll(".perci-note").forEach((note) => {
      note.hidden = false;
      note.textContent = data.message || "Unable to open Perci-Tuner.";
    });
  });

  window.addEventListener("keydown", (e) => {
    if (activeView !== "function" || e.target.closest("input, .asm, .source-body")) return;
    if (e.key === "ArrowRight" && current + 1 < FUNCS.length) showFunction(current + 1);
    if (e.key === "ArrowLeft" && current > 0) showFunction(current - 1);
  });

  renderMeta();
  renderOverview();
  renderHotspots();
  setOverviewTab(overviewTab);
  applyHashState(location.hash, true);
  hashReady = true;
  syncHash("replace");
})();

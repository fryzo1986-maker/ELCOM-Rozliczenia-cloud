const pln = new Intl.NumberFormat("pl-PL", { style: "currency", currency: "PLN" });
let state = null;
let selectedId = "";
let pendingImport = null;
let projectFilter = "active";
let saveTimer = null;
let syncTimer = null;
let syncConfig = { enabled: false, supabase_url: "", workspace_id: "elcom", has_key: false };

const $ = (id) => document.getElementById(id);
const money = (value) => Number.parseFloat(value || 0) || 0;
const uid = () => crypto.randomUUID();
const on = (id, event, handler) => {
  const element = $(id);
  if (element) element.addEventListener(event, handler);
};
const percentDisplay = (value) => Math.round(money(value) * 10000) / 100;
const percentValue = (value) => money(value) / 100;
const dateTime = new Intl.DateTimeFormat("pl-PL", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

function toast(message) {
  const box = $("toast");
  box.textContent = message;
  box.classList.add("show");
  clearTimeout(box.timer);
  box.timer = setTimeout(() => box.classList.remove("show"), 2200);
}

function itemTotal(item) {
  if (isSeparator(item)) return 0;
  const net = money(item.quantity) * money(item.unit_net);
  return net + net * money(item.vat) + net * money(item.markup);
}

function itemNet(item) {
  if (isSeparator(item)) return 0;
  return money(item.quantity) * money(item.unit_net);
}

function isSeparator(item) {
  return item?.type === "separator";
}

function importDocumentLabel(item) {
  if (isSeparator(item)) return String(item.name || "Separator").trim();
  const custom = String(item.group_label || item.groupLabel || "").trim();
  if (custom) return custom;
  const source = String(item.source || "").trim();
  if (!source || source === "Excel" || source === "Ręcznie") return "";
  return source.startsWith("nr ") ? source : `nr ${source}`;
}

function documentLabel(document, documentDate = "") {
  const base = String(document || "").trim();
  const label = base.startsWith("nr ") ? base : `nr ${base}`;
  return documentDate ? `${label} · ${documentDate}` : label;
}

function importGroupKey(item) {
  if (isSeparator(item)) return item.import_batch_id || item.importBatchId || item.id || item.name || "";
  const label = importDocumentLabel(item);
  if (!label) return "";
  return item.import_batch_id || item.importBatchId || item.imported_at || item.importedAt || label;
}

function laborTotal(row) {
  return money(row.hours) * money(row.rate);
}

function totals(project) {
  const materialItems = project.materials.filter((item) => !isSeparator(item));
  const materialsNet = materialItems.reduce((sum, item) => sum + money(item.quantity) * money(item.unit_net), 0);
  const materials = materialItems.reduce((sum, item) => sum + itemTotal(item), 0);
  const labor = project.labor.reduce((sum, row) => sum + laborTotal(row), 0);
  const other = project.other_costs.reduce((sum, item) => sum + itemTotal(item), 0);
  const costs = materials + labor + other;
  const quoted = money(project.quoted);
  return { materialsNet, materials, labor, other, costs, quoted, profit: quoted - costs };
}

function project() {
  return state.projects.find((p) => p.id === selectedId) || state.projects[0];
}

async function load() {
  try {
    syncConfig = await fetch("/api/sync-config").then((r) => r.json()).catch(() => syncConfig);
    state = await fetch("/api/state").then((r) => r.json());
    if (syncConfig.enabled) {
      try {
        const pulled = await fetch("/api/sync-pull", { method: "POST" }).then(async (r) => {
          const body = await r.json();
          if (!r.ok) throw new Error(body.error || "Nie udało się pobrać danych z chmury");
          return body;
        });
        state = pulled.state;
        syncConfig = pulled.config || syncConfig;
        toast("Pobrano dane z chmury");
      } catch (error) {
        toast(`Sync: ${error.message}`);
      }
    }
    selectedId = state.selected_project_id || state.projects[0]?.id;
    render();
  } catch (error) {
    toast(`Nie udało się wczytać danych: ${error.message}`);
  }
}

async function save(silent = false) {
  state.selected_project_id = selectedId;
  const saved = await fetch("/api/state", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(state),
  }).then((r) => r.json());
  state = saved;
  selectedId = state.selected_project_id;
  render();
  scheduleSyncPush();
  if (!silent) toast("Zapisano");
}

async function persist() {
  state.selected_project_id = selectedId;
  await fetch("/api/state", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(state),
  });
  scheduleSyncPush();
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    persist().catch((error) => toast(`Nie udało się zapisać: ${error.message}`));
  }, 350);
}

function render() {
  renderLastImportDate();
  renderProjects();
  renderProject();
  renderSyncSummary();
}

function renderSyncSummary() {
  if (!$("syncStatus")) return;
  const remote = state?._sync?.remote_updated_at;
  const local = state?._sync?.local_updated_at;
  const summary = syncConfig.enabled
    ? `Włączone · ${syncConfig.workspace_id || "elcom"} · ostatni zapis lokalny ${local ? dateTime.format(new Date(local)) : "brak"}${remote ? ` · chmura ${dateTime.format(new Date(remote))}` : ""}`
    : "Synchronizacja wyłączona.";
  $("syncStatus").textContent = summary;
  $("syncStatus").className = `sync-status ${syncConfig.enabled ? "ok" : ""}`;
}

function scheduleSyncPush() {
  if (!syncConfig.enabled) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => syncPush(true), 900);
}

function renderLastImportDate() {
  const imports = state.imports || [];
  const latest = imports
    .map((item) => item.at)
    .filter(Boolean)
    .sort()
    .pop();
  $("lastEditDate").textContent = latest ? dateTime.format(new Date(latest)) : "Brak importów";
}

function renderProjects() {
  const query = $("projectSearch").value.trim().toLowerCase();
  $("projectList").innerHTML = "";
  const visible = state.projects
    .filter((p) => (p.status || "active") === projectFilter)
    .filter((p) => !query || p.name.toLowerCase().includes(query) || (p.client || "").toLowerCase().includes(query));
  if (!visible.some((p) => p.id === selectedId) && visible.length) {
    selectedId = visible[0].id;
  }
  visible
    .forEach((p) => {
      const t = totals(p);
      const row = document.createElement("div");
      row.className = `nav-row ${p.id === selectedId ? "active" : ""}`;
      row.draggable = true;
      row.dataset.projectId = p.id;
      row.innerHTML = `
        <button class="nav" data-action="select"><strong>${escapeHtml(p.name)}</strong><span>${pln.format(t.costs)} kosztów</span></button>
        <span class="nav-move">
          <button class="icon-btn" data-action="up" title="Przesuń w górę">↑</button>
          <button class="icon-btn" data-action="down" title="Przesuń w dół">↓</button>
        </span>`;
      row.querySelector('[data-action="select"]').onclick = () => { selectedId = p.id; render(); };
      row.querySelector('[data-action="up"]').onclick = () => moveProject(p.id, -1);
      row.querySelector('[data-action="down"]').onclick = () => moveProject(p.id, 1);
      row.addEventListener("dragstart", (event) => {
        event.dataTransfer.setData("text/plain", p.id);
        event.dataTransfer.effectAllowed = "move";
        row.classList.add("dragging");
      });
      row.addEventListener("dragend", () => row.classList.remove("dragging"));
      row.addEventListener("dragover", (event) => {
        event.preventDefault();
        row.classList.add("drag-over");
      });
      row.addEventListener("dragleave", () => row.classList.remove("drag-over"));
      row.addEventListener("drop", (event) => {
        event.preventDefault();
        row.classList.remove("drag-over");
        moveProjectBefore(event.dataTransfer.getData("text/plain"), p.id);
      });
      $("projectList").appendChild(row);
    });
  if (!visible.length) {
    $("projectList").innerHTML = `<div class="empty-list">${projectFilter === "active" ? "Brak otwartych zleceń." : "Brak rozliczonych zleceń."}</div>`;
  }
}

function moveProject(projectId, direction) {
  const filteredIds = state.projects
    .filter((p) => (p.status || "active") === projectFilter)
    .map((p) => p.id);
  const currentVisibleIndex = filteredIds.indexOf(projectId);
  const targetId = filteredIds[currentVisibleIndex + direction];
  if (!targetId) return;
  const from = state.projects.findIndex((p) => p.id === projectId);
  const to = state.projects.findIndex((p) => p.id === targetId);
  const [moved] = state.projects.splice(from, 1);
  state.projects.splice(to, 0, moved);
  selectedId = projectId;
  renderProjects();
  scheduleSave();
}

function moveProjectBefore(projectId, beforeId) {
  if (!projectId || projectId === beforeId) return;
  const from = state.projects.findIndex((p) => p.id === projectId);
  const to = state.projects.findIndex((p) => p.id === beforeId);
  if (from < 0 || to < 0) return;
  const [moved] = state.projects.splice(from, 1);
  const target = state.projects.findIndex((p) => p.id === beforeId);
  state.projects.splice(target, 0, moved);
  selectedId = projectId;
  renderProjects();
  scheduleSave();
}

function renderProject() {
  const p = project();
  if (!p) return;
  const t = totals(p);
  $("projectTitle").textContent = p.name;
  $("projectSubtitle").textContent = `${p.status === "done" ? "Rozliczone" : "Otwarte"} · ${p.materials.filter((item) => !isSeparator(item)).length} materiałów · ${p.labor.length} dniówek`;
  $("projectName").value = p.name || "";
  $("projectClient").value = p.client || "";
  $("projectStatus").value = p.status || "active";
  $("projectQuoted").value = money(p.quoted);
  $("projectNotes").value = p.notes || "";
  $("kpiMaterials").textContent = pln.format(t.materials);
  $("kpiLabor").textContent = pln.format(t.labor);
  $("kpiCosts").textContent = pln.format(t.costs);
  $("kpiProfit").textContent = pln.format(t.profit);
  $("kpiProfit").className = t.profit >= 0 ? "profit-good" : "profit-bad";
  renderMaterials("materialsTable", p.materials, "materials");
  renderLabor(p.labor);
  renderMaterials("otherTable", p.other_costs, "other_costs");
  renderSummary(t);
  renderImports();
}

function refreshTotalsOnly() {
  const p = project();
  const t = totals(p);
  $("projectTitle").textContent = p.name;
  $("projectSubtitle").textContent = `${p.status === "done" ? "Rozliczone" : "Otwarte"} · ${p.materials.filter((item) => !isSeparator(item)).length} materiałów · ${p.labor.length} dniówek`;
  $("kpiMaterials").textContent = pln.format(t.materials);
  $("kpiLabor").textContent = pln.format(t.labor);
  $("kpiCosts").textContent = pln.format(t.costs);
  $("kpiProfit").textContent = pln.format(t.profit);
  $("kpiProfit").className = t.profit >= 0 ? "profit-good" : "profit-bad";
  renderSummary(t);
}

function renderSummary(t) {
  const rows = [
    ["Razem netto", t.materialsNet],
    ["Materiały z VAT/narzutem", t.materials],
    ["Koszty pracy", t.labor],
    ["Inne koszty", t.other],
    ["Koszty całej realizacji", t.costs],
    ["Kwota wyceniona", t.quoted],
    ["Różnica kosztów i zysku", t.profit],
  ];
  $("summaryRows").innerHTML = rows.map(([label, value]) => (
    `<div class="summary-row"><span>${label}</span><strong class="${label.startsWith("Różnica") ? (value >= 0 ? "profit-good" : "profit-bad") : ""}">${pln.format(value)}</strong></div>`
  )).join("");
}

function renderImports() {
  const p = project();
  const list = materialSeparatorSummaries(p);
  $("importsList").innerHTML = list.length ? list.map((item) => (
    `<div><strong>${escapeHtml(item.name)}</strong><br>${item.count} pozycji · ${pln.format(item.net)}</div>`
  )).join("") : "<span>Brak separatorów w materiałach tego zlecenia.</span>";
}

function materialSeparatorSummaries(p) {
  const summaries = [];
  let current = null;
  (p.materials || []).forEach((item) => {
    if (isSeparator(item)) {
      current = { name: importDocumentLabel(item), count: 0, net: 0 };
      summaries.push(current);
      return;
    }
    if (current) {
      current.count += 1;
      current.net += itemNet(item);
    }
  });
  return summaries;
}

function renderMaterials(tableId, rows, bucket) {
  const table = $(tableId);
  const allowInlineInsert = bucket === "materials";
  table.className = allowInlineInsert ? "materials-grid" : "costs-grid";
  const colgroup = allowInlineInsert ? `<colgroup>
    <col class="col-name"><col class="col-qty"><col class="col-unit"><col class="col-price">
    <col class="col-net"><col class="col-vat"><col class="col-markup"><col class="col-total"><col class="col-actions">
  </colgroup>` : "";
  table.innerHTML = `${colgroup}<thead><tr>
    <th>Nazwa</th><th>Ilość</th><th>J.m.</th><th>Netto/szt. zł</th><th>Wartość netto</th><th>VAT %</th><th>Narzut %</th><th>Razem</th><th></th>
  </tr></thead><tbody></tbody>`;
  const tbody = table.querySelector("tbody");
  let previousGroup = "";
  rows.forEach((item, index) => {
    if (isSeparator(item)) {
      const separator = document.createElement("tr");
      separator.className = "import-separator manual-separator";
      separator.innerHTML = `
        <td colspan="9">
          <div class="separator-row">
            <input class="separator-input" value="${attr(item.name || "Separator")}" data-field="name">
            <span class="row-actions">
              ${allowInlineInsert ? `<button class="mini-btn" data-action="add-separator">+ Separator</button><button class="mini-btn" data-action="add-material">+ Pozycja</button>` : ""}
              <button class="separator-delete danger" data-action="delete" title="Usuń separator">×</button>
            </span>
          </div>
        </td>`;
      separator.querySelector("input").onchange = (event) => {
        item.name = event.target.value || "Separator";
        renderProject();
        scheduleSave();
      };
      bindMaterialRowActions(separator, rows, index, allowInlineInsert);
      tbody.appendChild(separator);
      previousGroup = importGroupKey(item);
      return;
    }
    const groupKey = importGroupKey(item);
    const groupLabel = importDocumentLabel(item);
    if (groupKey && groupKey !== previousGroup) {
      const separator = document.createElement("tr");
      separator.className = "import-separator";
      separator.innerHTML = `
        <td colspan="9">
          <input class="separator-input" value="${attr(groupLabel)}" data-group="${attr(groupKey)}">
        </td>`;
      separator.querySelector("input").onchange = (event) => {
        rows.forEach((row) => {
          if (!isSeparator(row) && importGroupKey(row) === groupKey) {
            row.group_label = event.target.value || groupLabel;
          }
        });
        renderProject();
        scheduleSave();
      };
      tbody.appendChild(separator);
    }
    previousGroup = groupKey || "";
    const tr = document.createElement("tr");
    if (groupKey) tr.classList.add("imported-row");
    tr.innerHTML = `
      <td><input class="name-input" value="${attr(item.name)}" data-field="name"></td>
      <td><input type="number" step="0.01" value="${money(item.quantity)}" data-field="quantity"></td>
      <td><input value="${attr(item.unit || "szt.")}" data-field="unit"></td>
      <td><input type="number" step="0.01" value="${money(item.unit_net)}" data-field="unit_net"></td>
      <td>${pln.format(itemNet(item))}</td>
      <td><input type="number" step="1" value="${percentDisplay(item.vat)}" data-field="vat" data-percent="true"></td>
      <td><input type="number" step="1" value="${percentDisplay(item.markup)}" data-field="markup" data-percent="true"></td>
      <td>${pln.format(itemTotal(item))}</td>
      <td>
        <span class="row-actions">
          ${allowInlineInsert ? `<button class="mini-btn" data-action="add-separator">+ Separator</button><button class="mini-btn" data-action="add-material">+ Pozycja</button>` : ""}
          <button class="icon-btn danger" data-action="delete" title="Usuń">×</button>
        </span>
      </td>`;
    tr.querySelectorAll("input").forEach((input) => {
      input.onchange = () => {
        item[input.dataset.field] = input.dataset.percent ? percentValue(input.value) : (input.type === "number" ? money(input.value) : input.value);
        renderProject();
        scheduleSave();
      };
    });
    bindMaterialRowActions(tr, rows, index, allowInlineInsert);
    tbody.appendChild(tr);
  });
}

function bindMaterialRowActions(row, rows, index, allowInlineInsert) {
  if (allowInlineInsert) {
    row.querySelector('[data-action="add-separator"]')?.addEventListener("click", () => {
      rows.splice(index + 1, 0, blankSeparator());
      renderProject();
      scheduleSave();
    });
    row.querySelector('[data-action="add-material"]')?.addEventListener("click", () => {
      rows.splice(index + 1, 0, blankMaterial());
      renderProject();
      scheduleSave();
    });
  }
  row.querySelector('[data-action="delete"]')?.addEventListener("click", () => {
    rows.splice(index, 1);
    renderProject();
    scheduleSave();
  });
}

function renderLabor(rows) {
  const table = $("laborTable");
  table.innerHTML = `<thead><tr>
    <th>Data</th><th>Pracownik / opis</th><th>Godziny</th><th>Koszt/h</th><th>Notatka</th><th>Razem</th><th></th>
  </tr></thead><tbody></tbody>`;
  const tbody = table.querySelector("tbody");
  rows.forEach((row, index) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><input type="date" value="${attr(row.date || "")}" data-field="date"></td>
      <td><input class="name-input" value="${attr(row.employee || "")}" data-field="employee"></td>
      <td><input type="number" step="0.25" value="${money(row.hours)}" data-field="hours"></td>
      <td><input type="number" step="0.01" value="${money(row.rate)}" data-field="rate"></td>
      <td><input value="${attr(row.note || "")}" data-field="note"></td>
      <td>${pln.format(laborTotal(row))}</td>
      <td><button class="icon-btn danger" title="Usuń">×</button></td>`;
    tr.querySelectorAll("input").forEach((input) => {
      input.onchange = () => {
        row[input.dataset.field] = input.type === "number" ? money(input.value) : input.value;
        renderProject();
        scheduleSave();
      };
    });
    tr.querySelector("button").onclick = () => { rows.splice(index, 1); renderProject(); scheduleSave(); };
    tbody.appendChild(tr);
  });
}

function bind() {
  on("syncBtn", "click", openSyncDialog);
  on("saveBtn", "click", () => save());
  on("exportPricedBtn", "click", () => { window.location.href = `/api/export/${selectedId}?mode=priced`; });
  on("exportSimpleBtn", "click", () => { window.location.href = `/api/export/${selectedId}?mode=simple`; });
  on("exportPricedWorkBtn", "click", () => { window.location.href = `/api/export/${selectedId}?mode=priced_work`; });
  on("exportSimpleWorkBtn", "click", () => { window.location.href = `/api/export/${selectedId}?mode=simple_work`; });
  on("projectSearch", "input", renderProjects);
  document.querySelectorAll(".status-tab").forEach((button) => {
    button.onclick = () => {
      projectFilter = button.dataset.filter;
      document.querySelectorAll(".status-tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.filter === projectFilter));
      render();
    };
  });
  on("newProjectBtn", "click", () => {
    const p = { id: uid(), name: "Nowe zlecenie", client: "", status: "active", quoted: 0, notes: "", materials: [], labor: [], other_costs: [] };
    state.projects.unshift(p);
    selectedId = p.id;
    render();
    scheduleSave();
  });
  on("deleteProjectBtn", "click", () => {
    if (state.projects.length <= 1) return toast("Zostaw przynajmniej jedno zlecenie");
    if (!confirm("Usunąć zlecenie?")) return;
    state.projects = state.projects.filter((p) => p.id !== selectedId);
    selectedId = state.projects[0].id;
    render();
    scheduleSave();
  });
  on("addMaterialBtn", "click", () => { project().materials.push(blankMaterial()); renderProject(); scheduleSave(); });
  on("addMaterialSeparatorBtn", "click", () => { project().materials.push(blankSeparator()); renderProject(); scheduleSave(); });
  on("addOtherBtn", "click", () => { project().other_costs.push(blankMaterial()); renderProject(); scheduleSave(); });
  on("addLaborBtn", "click", () => { project().labor.push({ id: uid(), date: "", employee: "", hours: 8, rate: 45, note: "" }); renderProject(); scheduleSave(); });
  ["projectName", "projectClient", "projectStatus", "projectQuoted", "projectNotes"].forEach((id) => {
    $(id).oninput = () => {
      const p = project();
      const map = { projectName: "name", projectClient: "client", projectStatus: "status", projectQuoted: "quoted", projectNotes: "notes" };
      p[map[id]] = id === "projectQuoted" ? money($(id).value) : $(id).value;
      if (id === "projectStatus") {
        projectFilter = p.status || "active";
        document.querySelectorAll(".status-tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.filter === projectFilter));
      }
      renderProjects();
      refreshTotalsOnly();
      scheduleSave();
    };
  });
  on("pdfInput", "change", importPdf);
  on("confirmImportBtn", "click", confirmImport);
  on("syncSaveBtn", "click", saveSyncSettings);
  on("syncPullBtn", "click", (event) => { event.preventDefault(); syncPull(); });
  on("syncPushBtn", "click", (event) => { event.preventDefault(); syncPush(); });
}

function openSyncDialog() {
  $("syncEnabled").checked = Boolean(syncConfig.enabled);
  $("syncUrl").value = syncConfig.supabase_url || "";
  $("syncKey").value = "";
  $("syncWorkspace").value = syncConfig.workspace_id || "elcom";
  renderSyncSummary();
  $("syncDialog").showModal();
}

async function saveSyncSettings(event) {
  event.preventDefault();
  const payload = {
    enabled: $("syncEnabled").checked,
    supabase_url: $("syncUrl").value.trim(),
    supabase_key: $("syncKey").value.trim(),
    workspace_id: $("syncWorkspace").value.trim() || "elcom",
  };
  try {
    const response = await fetch("/api/sync-config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const saved = await response.json();
    if (!response.ok) throw new Error(saved.error || "Nie udało się zapisać ustawień");
    syncConfig = saved;
    renderSyncSummary();
    toast("Zapisano ustawienia sync");
    if (syncConfig.enabled) await syncPull(true);
  } catch (error) {
    $("syncStatus").textContent = error.message;
    $("syncStatus").className = "sync-status bad";
  }
}

async function syncPull(silent = false) {
  try {
    const response = await fetch("/api/sync-pull", { method: "POST" });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "Nie udało się pobrać danych z chmury");
    state = payload.state;
    syncConfig = payload.config || syncConfig;
    selectedId = state.selected_project_id || state.projects[0]?.id;
    render();
    if (!silent) toast("Pobrano dane z chmury");
  } catch (error) {
    $("syncStatus").textContent = error.message;
    $("syncStatus").className = "sync-status bad";
    if (!silent) toast(`Sync: ${error.message}`);
  }
}

async function syncPush(silent = false) {
  if (!syncConfig.enabled || !state) return;
  try {
    const response = await fetch("/api/sync-push", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ state }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "Nie udało się wysłać danych do chmury");
    state = payload.state;
    syncConfig = payload.config || syncConfig;
    renderSyncSummary();
    if (!silent) toast("Wysłano dane do chmury");
  } catch (error) {
    $("syncStatus").textContent = error.message;
    $("syncStatus").className = "sync-status bad";
    if (!silent) toast(`Sync: ${error.message}`);
  }
}

function blankMaterial() {
  return { id: uid(), name: "", quantity: 1, unit: "szt.", unit_net: 0, vat: 0.23, markup: 0, source: "Ręcznie" };
}

function blankSeparator(name = "nr WZ-") {
  return { id: uid(), type: "separator", name, created_at: new Date().toISOString() };
}

function importSeparator(name, batchId, documentDate = "") {
  return { id: uid(), type: "separator", name, import_batch_id: batchId, document_date: documentDate, created_at: new Date().toISOString() };
}

async function importPdf(event) {
  const file = event.target.files[0];
  if (!file) return;
  const form = new FormData();
  form.append("pdf", file);
  toast("Importuję PDF...");
  try {
    const response = await fetch("/api/import-pdf", { method: "POST", body: form });
    pendingImport = await response.json();
    if (!response.ok) throw new Error(pendingImport.error || "Nie udało się odczytać PDF");
    event.target.value = "";
    openImportDialog();
  } catch (error) {
    event.target.value = "";
    toast(`Import PDF nie powiódł się: ${error.message}`);
  }
}

function openImportDialog() {
  if (!pendingImport.items.length) {
    toast("PDF nie zawiera rozpoznanych pozycji materiałowych");
    return;
  }
  $("importTitle").textContent = `${documentLabel(pendingImport.document, pendingImport.document_date)} · ${pendingImport.items.length} pozycji`;
  $("importProject").innerHTML = state.projects.map((p) => `<option value="${p.id}" ${p.id === selectedId ? "selected" : ""}>${escapeHtml(p.name)}</option>`).join("");
  const table = $("importTable");
  table.innerHTML = `<thead><tr><th>Import</th><th>Nazwa</th><th>Ilość</th><th>J.m.</th><th>Netto/szt. zł</th><th>Wartość netto</th><th>VAT %</th></tr></thead><tbody></tbody>`;
  const tbody = table.querySelector("tbody");
  pendingImport.items.forEach((item) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td><input type="checkbox" checked></td><td>${escapeHtml(item.name)}</td><td>${item.quantity}</td><td>${escapeHtml(item.unit)}</td><td>${pln.format(item.unit_net)}</td><td>${pln.format(itemNet(item))}</td><td>${Math.round(item.vat * 100)}%</td>`;
    tbody.appendChild(tr);
  });
  $("importDialog").showModal();
}

function confirmImport(event) {
  event.preventDefault();
  const p = state.projects.find((row) => row.id === $("importProject").value);
  const checks = [...$("importTable").querySelectorAll("tbody input[type=checkbox]")];
  const selected = pendingImport.items.filter((_, index) => checks[index].checked);
  const importedAt = new Date().toISOString();
  const batchId = uid();
  const separatorName = documentLabel(pendingImport.document, pendingImport.document_date);
  p.materials.push(importSeparator(separatorName, batchId, pendingImport.document_date || ""));
  p.materials.push(...selected.map((item) => ({
    ...item,
    id: uid(),
    checked: undefined,
    import_batch_id: batchId,
    imported_at: importedAt,
    document_date: pendingImport.document_date || "",
    group_label: separatorName,
  })));
  state.imports = state.imports || [];
  state.imports.push({
    document: pendingImport.document,
    document_date: pendingImport.document_date || "",
    label: separatorName,
    project: p.name,
    project_id: p.id,
    count: selected.length,
    at: importedAt,
    kind: "PDF",
    batch_id: batchId,
  });
  selectedId = p.id;
  $("importDialog").close();
  pendingImport = null;
  render();
  save(true);
  toast("Zaimportowano PDF");
}

function escapeHtml(text) {
  return String(text ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[m]));
}

function attr(text) {
  return escapeHtml(text).replace(/`/g, "&#096;");
}

bind();
load();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/service-worker.js").catch(() => {});
}

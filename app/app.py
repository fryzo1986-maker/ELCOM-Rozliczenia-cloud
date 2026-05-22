from __future__ import annotations

import cgi
import json
import os
import re
import shutil
import threading
import urllib.error
import urllib.parse
import urllib.request
import uuid
from copy import deepcopy
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlparse

from openpyxl import Workbook
from openpyxl.drawing.image import Image as ExcelImage
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter
from pypdf import PdfReader


ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
LOGO_FILE = STATIC / "logo_elcom.jpg"
BUNDLED_DATA = ROOT / "data"
DATA = Path(os.environ.get("ELCOM_ROZLICZENIA_DATA_DIR", str(BUNDLED_DATA))).expanduser()
EXPORTS = ROOT / "exports"
STATE_FILE = DATA / "state.json"
STATE_BACKUP = DATA / "state.json.bak"
SYNC_CONFIG_FILE = DATA / "sync_config.json"
STATE_LOCK = threading.Lock()

COMPANY_LINES = [
    "Elcom-SmartSolutions",
    "Stary Wiśnicz 22",
    "32-720 Nowy Wiśnicz",
    "NIP:8681791098",
]


def money(value) -> float:
    try:
        text = str(value).replace(" ", "").replace(",", ".")
        return round(float(text or 0), 2)
    except (TypeError, ValueError):
        return 0.0


def new_id() -> str:
    return str(uuid.uuid4())


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def default_state() -> dict:
    seed = BUNDLED_DATA / "seed_projects.json"
    if seed.exists():
        data = json.loads(seed.read_text(encoding="utf-8"))
    else:
        data = {"projects": [], "employees": ["Mateusz", "Michał", "Łukasz", "Karol", "Tomasz", "Paweł"]}
    if not data.get("projects"):
        data["projects"] = [{
            "id": new_id(), "name": "Nowe zlecenie", "client": "", "status": "active",
            "quoted": 0, "notes": "", "materials": [], "labor": [], "other_costs": [],
        }]
    return {
        "company": {"name": "ELCOM", "default_markup": 0, "default_vat": 0.23},
        "employees": data.get("employees", []),
        "projects": data.get("projects", []),
        "imports": [],
        "selected_project_id": data.get("projects", [{}])[0].get("id", ""),
        "_sync": {"local_updated_at": utc_now(), "remote_updated_at": ""},
    }


def normalize_project(project: dict) -> dict:
    project.setdefault("id", new_id())
    project.setdefault("name", "Zlecenie")
    project.setdefault("client", "")
    project.setdefault("status", "active")
    project.setdefault("quoted", 0)
    project.setdefault("notes", "")
    for key in ("materials", "labor", "other_costs"):
        project.setdefault(key, [])
        for item in project[key]:
            item.setdefault("id", new_id())
    return project


def migrate_state(state: dict) -> dict:
    state.setdefault("company", {"name": "ELCOM", "default_markup": 0, "default_vat": 0.23})
    state.setdefault("employees", [])
    state.setdefault("projects", [])
    state.setdefault("imports", [])
    state["projects"] = [normalize_project(p) for p in state["projects"]]
    if not state["projects"]:
        state["projects"].append(normalize_project({"name": "Nowe zlecenie"}))
    state.setdefault("selected_project_id", state["projects"][0]["id"])
    state.setdefault("_sync", {})
    state["_sync"].setdefault("local_updated_at", utc_now())
    state["_sync"].setdefault("remote_updated_at", "")
    return state


def load_state() -> dict:
    DATA.mkdir(parents=True, exist_ok=True)
    bundled_seed = BUNDLED_DATA / "state.json"
    if not STATE_FILE.exists() and STATE_FILE.resolve() != bundled_seed.resolve() and bundled_seed.exists():
        shutil.copy2(bundled_seed, STATE_FILE)
    if not STATE_FILE.exists():
        save_state(default_state())
    try:
        state = json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        corrupt = DATA / f"state.corrupt-{datetime.now().strftime('%Y%m%d-%H%M%S')}.json"
        shutil.copy2(STATE_FILE, corrupt)
        state = json.loads(STATE_BACKUP.read_text(encoding="utf-8")) if STATE_BACKUP.exists() else default_state()
        save_state(state)
    return migrate_state(state)


def persisted_state(state: dict, touch: bool = True) -> dict:
    state = migrate_state(deepcopy(state))
    state.pop("dashboard", None)
    for project in state.get("projects", []):
        project.pop("totals", None)
    state["imports"] = state.get("imports", [])[-200:]
    if touch:
        state["_sync"]["local_updated_at"] = utc_now()
    return state


def save_state(state: dict, touch: bool = True) -> None:
    with STATE_LOCK:
        DATA.mkdir(parents=True, exist_ok=True)
        state = persisted_state(state, touch=touch)
        tmp = DATA / f"state.{os.getpid()}.{threading.get_ident()}.tmp"
        if STATE_FILE.exists():
            shutil.copy2(STATE_FILE, STATE_BACKUP)
        tmp.write_text(json.dumps(state, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        os.replace(tmp, STATE_FILE)


def load_sync_config() -> dict:
    DATA.mkdir(parents=True, exist_ok=True)
    env_url = str(os.environ.get("SUPABASE_URL") or "").rstrip("/")
    env_key = str(os.environ.get("SUPABASE_KEY") or os.environ.get("SUPABASE_ANON_KEY") or "")
    env_workspace = str(os.environ.get("ELCOM_WORKSPACE_ID") or "elcom")
    env_enabled = str(os.environ.get("ELCOM_SYNC_ENABLED") or "").lower() in {"1", "true", "yes", "tak"}
    if not SYNC_CONFIG_FILE.exists():
        return {"enabled": env_enabled or bool(env_url and env_key), "supabase_url": env_url, "supabase_key": env_key, "workspace_id": env_workspace}
    config = json.loads(SYNC_CONFIG_FILE.read_text(encoding="utf-8"))
    return {
        "enabled": bool(config.get("enabled")) or env_enabled,
        "supabase_url": env_url or str(config.get("supabase_url") or "").rstrip("/"),
        "supabase_key": env_key or str(config.get("supabase_key") or ""),
        "workspace_id": str(config.get("workspace_id") or env_workspace or "elcom"),
    }


def public_sync_config() -> dict:
    config = load_sync_config()
    return {
        "enabled": config["enabled"],
        "supabase_url": config["supabase_url"],
        "workspace_id": config["workspace_id"],
        "has_key": bool(config["supabase_key"]),
    }


def save_sync_config(config: dict) -> dict:
    existing = load_sync_config()
    cleaned = {
        "enabled": bool(config.get("enabled")),
        "supabase_url": str(config.get("supabase_url") or "").rstrip("/"),
        "supabase_key": str(config.get("supabase_key") or existing.get("supabase_key") or ""),
        "workspace_id": str(config.get("workspace_id") or "elcom"),
    }
    DATA.mkdir(parents=True, exist_ok=True)
    SYNC_CONFIG_FILE.write_text(json.dumps(cleaned, ensure_ascii=False, indent=2), encoding="utf-8")
    return public_sync_config()


def sync_request(method: str, path: str, body: dict | None = None) -> tuple[object, int]:
    config = load_sync_config()
    if not config["enabled"]:
        raise RuntimeError("Synchronizacja nie jest włączona")
    if not config["supabase_url"] or not config["supabase_key"]:
        raise RuntimeError("Brakuje adresu Supabase lub klucza API")
    url = f"{config['supabase_url']}/rest/v1/{path}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    request = urllib.request.Request(url, data=data, method=method)
    request.add_header("apikey", config["supabase_key"])
    request.add_header("Authorization", f"Bearer {config['supabase_key']}")
    request.add_header("Content-Type", "application/json")
    request.add_header("Accept", "application/json")
    if method == "POST":
        request.add_header("Prefer", "resolution=merge-duplicates,return=representation")
    try:
        with urllib.request.urlopen(request, timeout=12) as response:
            raw = response.read().decode("utf-8")
            return (json.loads(raw) if raw else None), response.status
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Supabase HTTP {error.code}: {detail}") from error


def remote_row() -> dict | None:
    config = load_sync_config()
    workspace = urllib.parse.quote(config["workspace_id"], safe="")
    rows, _ = sync_request("GET", f"elcom_state?id=eq.{workspace}&select=id,payload,updated_at")
    if isinstance(rows, list) and rows:
        return rows[0]
    return None


def push_state_to_cloud(state: dict | None = None) -> dict:
    config = load_sync_config()
    state = persisted_state(state or load_state(), touch=False)
    remote_updated_at = utc_now()
    state["_sync"]["remote_updated_at"] = remote_updated_at
    body = {
        "id": config["workspace_id"],
        "payload": state,
        "updated_at": remote_updated_at,
    }
    path = "elcom_state?on_conflict=id"
    rows, _ = sync_request("POST", path, body)
    if isinstance(rows, list) and rows:
        state["_sync"]["remote_updated_at"] = rows[0].get("updated_at") or remote_updated_at
    save_state(state, touch=False)
    return client_state(state)


def pull_state_from_cloud() -> dict:
    row = remote_row()
    if not row:
        return push_state_to_cloud(load_state())
    remote_updated_at = str(row.get("updated_at") or "")
    remote_payload = row.get("payload") or {}
    if not isinstance(remote_payload, dict):
        raise RuntimeError("Nieprawidłowy format danych w Supabase")
    remote_payload = migrate_state(remote_payload)
    remote_payload["_sync"]["remote_updated_at"] = remote_updated_at
    save_state(remote_payload, touch=False)
    return client_state(remote_payload)


def material_total(item: dict) -> float:
    if is_separator(item):
        return 0.0
    qty = money(item.get("quantity"))
    unit = money(item.get("unit_net"))
    vat = money(item.get("vat"))
    markup = money(item.get("markup"))
    net = qty * unit
    return round(net + (net * vat) + (net * markup), 2)


def labor_total(item: dict) -> float:
    return round(money(item.get("hours")) * money(item.get("rate")), 2)


def item_net(item: dict) -> float:
    if is_separator(item):
        return 0.0
    return round(money(item.get("quantity")) * money(item.get("unit_net")), 2)


def is_separator(item: dict) -> bool:
    return item.get("type") == "separator"


def short_date(value) -> str:
    text = str(value or "").strip()
    match = re.search(r"\d{4}-\d{2}-\d{2}", text)
    return match.group(0) if match else ""


def import_document_label(item: dict) -> str:
    if is_separator(item):
        name = str(item.get("name") or "Separator").strip()
        if re.search(r"\d{4}-\d{2}-\d{2}", name):
            return name
        date = short_date(item.get("document_date") or item.get("created_at") or item.get("createdAt"))
        return f"{name} · {date}" if date else name
    custom = str(item.get("group_label") or item.get("groupLabel") or "").strip()
    if custom:
        return custom
    source = str(item.get("source") or "").strip()
    if not source or source in {"Excel", "Ręcznie"}:
        return ""
    return source if source.startswith("nr ") else f"nr {source}"


def import_group_key(item: dict) -> str:
    if is_separator(item):
        return str(item.get("import_batch_id") or item.get("importBatchId") or item.get("id") or item.get("name") or "")
    label = import_document_label(item)
    if not label:
        return ""
    return str(item.get("import_batch_id") or item.get("importBatchId") or item.get("imported_at") or item.get("importedAt") or label)


def project_totals(project: dict) -> dict:
    material_items = [item for item in project.get("materials", []) if not is_separator(item)]
    materials_net = round(sum(money(i.get("quantity")) * money(i.get("unit_net")) for i in material_items), 2)
    materials_total = round(sum(material_total(i) for i in material_items), 2)
    labor = round(sum(labor_total(i) for i in project.get("labor", [])), 2)
    other = round(sum(material_total(i) for i in project.get("other_costs", [])), 2)
    costs = round(materials_total + labor + other, 2)
    quoted = money(project.get("quoted"))
    profit = round(quoted - costs, 2)
    return {
        "materials_net": materials_net, "materials_total": materials_total,
        "labor": labor, "other": other, "costs": costs, "quoted": quoted, "profit": profit,
    }


def client_state(state: dict) -> dict:
    state = migrate_state(state)
    payload = deepcopy(state)
    for project in payload["projects"]:
        project["totals"] = project_totals(project)
    payload["dashboard"] = {
        "project_count": len(payload["projects"]),
        "open_count": sum(1 for p in payload["projects"] if p.get("status") == "active"),
        "costs": round(sum(p["totals"]["costs"] for p in payload["projects"]), 2),
        "profit": round(sum(p["totals"]["profit"] for p in payload["projects"]), 2),
    }
    return payload


def parse_pdf_items(path: Path) -> dict:
    reader = PdfReader(str(path))
    text = "\n".join(page.extract_text() or "" for page in reader.pages)
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    doc_no = next((line for line in lines if line.startswith("nr ")), path.stem)
    doc_date = next((line for line in lines if re.fullmatch(r"\d{4}-\d{2}-\d{2}", line)), "")
    project_hint = ""
    for line in lines:
        if line.endswith("Opis:") or "Opis:" in line:
            project_hint = line.split("Opis:", 1)[0].strip()
            break
    items = []
    pattern = re.compile(r"^([\d,.]+)\s+([A-Za-zŁłŚśŻżŹźĆćŃńÓóĘęĄą.]+)\s+(\d+)\s+([\d\s,.]+)\s+(\d+)%\s+([\d,.]+)\s*(.+)$")
    for line in lines:
        match = pattern.match(line)
        if not match:
            continue
        quantity, unit, lp, total_net, vat, unit_net, name = match.groups()
        cleaned = re.sub(r"\s{2,}", " ", name).strip()
        cleaned = re.sub(r"(?<=[A-Za-zĄąĆćĘęŁłŃńÓóŚśŹźŻż])([A-Z]\d{2})$", "", cleaned).strip()
        items.append({
            "id": new_id(),
            "lp": int(lp),
            "name": cleaned,
            "quantity": money(quantity),
            "unit": unit,
            "unit_net": money(unit_net),
            "vat": money(vat) / 100,
            "markup": 0,
            "source": doc_no.replace("nr ", ""),
            "checked": True,
        })
    return {"document": doc_no.replace("nr ", ""), "document_date": doc_date, "project_hint": project_hint, "items": items}


def append_export_separator(ws, label: str, column_count: int) -> None:
    ws.append([label] + [""] * (column_count - 1))
    ws.merge_cells(start_row=ws.max_row, start_column=1, end_row=ws.max_row, end_column=column_count)


def setup_export_header(ws, project: dict, column_count: int) -> None:
    ws.sheet_view.showGridLines = False
    ws.merge_cells(start_row=1, start_column=3, end_row=3, end_column=column_count)
    company = ws.cell(1, 3)
    company.value = "\n".join(COMPANY_LINES)
    company.font = Font(name="Calibri", size=11, bold=True, color="112149")
    company.alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)
    ws.row_dimensions[1].height = 24
    ws.row_dimensions[2].height = 24
    ws.row_dimensions[3].height = 24
    if LOGO_FILE.exists():
        try:
            logo = ExcelImage(str(LOGO_FILE))
            logo.width = 205
            logo.height = 54
            ws.add_image(logo, "A1")
        except Exception:
            ws.cell(1, 1).value = "ELCOM"
    else:
        ws.cell(1, 1).value = "ELCOM"
    ws.cell(5, 1).value = project["name"]
    ws.merge_cells(start_row=5, start_column=1, end_row=5, end_column=column_count)
    ws.row_dimensions[5].height = 28


def append_priced_rows(ws, project: dict, include_work: bool = False) -> None:
    previous_group = ""
    for item in project.get("materials", []):
        if is_separator(item):
            append_export_separator(ws, import_document_label(item), 8)
            previous_group = import_group_key(item)
            continue
        group_key = import_group_key(item)
        group_label = import_document_label(item)
        if group_key and group_key != previous_group:
            append_export_separator(ws, group_label, 8)
        previous_group = group_key or ""
        ws.append(["Materiał", item.get("name"), money(item.get("quantity")), item.get("unit", "szt."), money(item.get("unit_net")), item_net(item), money(item.get("vat")), material_total(item)])
    if include_work:
        append_export_separator(ws, "", 8)
        for item in project.get("labor", []):
            ws.append(["Praca", item.get("employee"), money(item.get("hours")), "h", money(item.get("rate")), labor_total(item), 0, labor_total(item)])
        for item in project.get("other_costs", []):
            ws.append(["Inne", item.get("name"), money(item.get("quantity")), item.get("unit", "szt."), money(item.get("unit_net")), item_net(item), money(item.get("vat")), material_total(item)])


def append_simple_rows(ws, project: dict, include_work: bool = False) -> None:
    previous_group = ""
    for item in project.get("materials", []):
        if is_separator(item):
            append_export_separator(ws, import_document_label(item), 5)
            previous_group = import_group_key(item)
            continue
        group_key = import_group_key(item)
        group_label = import_document_label(item)
        if group_key and group_key != previous_group:
            append_export_separator(ws, group_label, 5)
        previous_group = group_key or ""
        ws.append(["Materiał", item.get("name"), money(item.get("quantity")), item.get("unit", "szt."), material_total(item)])
    if include_work:
        append_export_separator(ws, "", 5)
        for item in project.get("labor", []):
            ws.append(["Praca", item.get("employee"), "", "", labor_total(item)])
        for item in project.get("other_costs", []):
            ws.append(["Inne", item.get("name"), money(item.get("quantity")), item.get("unit", "szt."), material_total(item)])


def export_project(project_id: str, mode: str = "priced") -> Path:
    state = load_state()
    project = next((p for p in state["projects"] if p["id"] == project_id), state["projects"][0])
    totals = project_totals(project)
    wb = Workbook()
    ws = wb.active
    ws.title = "Rozliczenie"
    priced = mode in {"priced", "priced_work"}
    include_work = mode in {"priced_work", "simple_work"}
    headers = ["Typ", "Nazwa", "Ilość", "J.m.", "Netto/szt. zł", "Wartość netto", "VAT %", "Razem"] if priced else ["Typ", "Nazwa", "Ilość", "J.m.", "Razem"]
    column_count = len(headers)
    setup_export_header(ws, project, column_count)
    ws.append(headers)
    header_row = ws.max_row
    if priced:
        append_priced_rows(ws, project, include_work)
    else:
        append_simple_rows(ws, project, include_work)
    ws.append([])
    if priced:
        ws.append(["Suma Netto", "", "", "", "", "", "", totals["materials_net"]])
        ws.append(["Suma Brutto", "", "", "", "", "", "", totals["materials_total"]])
    else:
        ws.append(["Podsumowanie Brutto", "", "", "", totals["materials_total"]])
    widths = [14, 56, 10, 10, 13, 14, 10, 14] if priced else [14, 66, 10, 10, 14]
    for idx, width in enumerate(widths, 1):
        ws.column_dimensions[get_column_letter(idx)].width = width
    header_fill = PatternFill("solid", fgColor="122049")
    section_fill = PatternFill("solid", fgColor="D62828")
    body_fill = PatternFill("solid", fgColor="F2F2F2")
    title_fill = PatternFill("solid", fgColor="112149")
    total_fill = PatternFill("solid", fgColor="E8EEF7")
    border = Border(bottom=Side(style="thin", color="D9E2EC"))
    for cell in ws[5]:
        cell.fill = title_fill
        cell.font = Font(color="FFFFFF", bold=True, size=16)
        cell.alignment = Alignment(horizontal="center")
    for cell in ws[header_row]:
        cell.fill = header_fill
        cell.font = Font(color="FFFFFF", bold=True)
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    for row in ws.iter_rows(min_row=header_row + 1, max_row=ws.max_row):
        first = str(row[0].value or "")
        if first.startswith("nr "):
            for cell in row:
                cell.fill = section_fill
                cell.font = Font(color="FFFFFF", bold=True)
                cell.alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)
        elif first in {"Suma Netto", "Suma Brutto", "Podsumowanie Brutto"}:
            for cell in row:
                cell.fill = total_fill
                cell.font = Font(color="112149", bold=True)
        elif any(cell.value is not None for cell in row):
            for cell in row:
                cell.fill = body_fill
    for row in ws.iter_rows(min_row=5):
        for cell in row:
            cell.border = border
            cell.alignment = Alignment(vertical="center", wrap_text=True)
    for row in range(header_row + 1, ws.max_row + 1):
        if priced:
            ws.cell(row, 5).number_format = '#,##0.00 "zł"'
            ws.cell(row, 6).number_format = '#,##0.00 "zł"'
            ws.cell(row, 7).number_format = '0%'
            ws.cell(row, 8).number_format = '#,##0.00 "zł"'
        else:
            ws.cell(row, 5).number_format = '#,##0.00 "zł"'
    for row_index in range(header_row + 1, ws.max_row + 1):
        ws.row_dimensions[row_index].height = 21
    ws.freeze_panes = f"A{header_row + 1}"
    EXPORTS.mkdir(exist_ok=True)
    filename = re.sub(r"[^0-9A-Za-zĄąĆćĘęŁłŃńÓóŚśŹźŻż _.-]+", "", project["name"]).strip() or "rozliczenie"
    if priced and include_work:
        output_name = f"{filename} - z cenami + prace.xlsx"
    elif priced:
        output_name = f"{filename} - z cenami.xlsx"
    elif include_work:
        output_name = f"{filename}-rozliczenie-Elcom-prace.xlsx"
    else:
        output_name = f"{filename}-rozliczenie-Elcom.xlsx"
    output = EXPORTS / output_name
    wb.save(output)
    return output


class Handler(SimpleHTTPRequestHandler):
    def translate_path(self, path: str) -> str:
        parsed = urlparse(path)
        clean = parsed.path.lstrip("/")
        if not clean:
            clean = "index.html"
        return str(STATIC / clean)

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store, max-age=0")
        super().end_headers()

    def send_json(self, payload, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        return json.loads(self.rfile.read(length).decode("utf-8") or "{}")

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path == "/api/state":
            self.send_json(client_state(load_state()))
            return
        if parsed.path == "/api/sync-config":
            self.send_json(public_sync_config())
            return
        if parsed.path.startswith("/api/export/"):
            project_id = parsed.path.rsplit("/", 1)[-1]
            mode = parse_qs(parsed.query).get("mode", ["priced"])[0]
            output = export_project(project_id, mode)
            data = output.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
            self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{quote(output.name)}")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        super().do_GET()

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path == "/api/state":
            payload = self.read_json()
            save_state(payload)
            self.send_json(client_state(payload))
            return
        if parsed.path == "/api/sync-config":
            try:
                self.send_json(save_sync_config(self.read_json()))
            except Exception as error:
                self.send_json({"error": str(error)}, 400)
            return
        if parsed.path == "/api/sync-pull":
            try:
                self.send_json({"state": pull_state_from_cloud(), "config": public_sync_config()})
            except Exception as error:
                self.send_json({"error": str(error), "config": public_sync_config()}, 400)
            return
        if parsed.path == "/api/sync-push":
            try:
                payload = self.read_json()
                source_state = payload.get("state") if isinstance(payload.get("state"), dict) else load_state()
                self.send_json({"state": push_state_to_cloud(source_state), "config": public_sync_config()})
            except Exception as error:
                self.send_json({"error": str(error), "config": public_sync_config()}, 400)
            return
        if parsed.path == "/api/import-pdf":
            try:
                form = cgi.FieldStorage(fp=self.rfile, headers=self.headers, environ={
                    "REQUEST_METHOD": "POST",
                    "CONTENT_TYPE": self.headers.get("Content-Type", ""),
                })
                if "pdf" not in form:
                    self.send_json({"error": "Nie wybrano pliku PDF"}, 400)
                    return
                file_item = form["pdf"]
                DATA.mkdir(parents=True, exist_ok=True)
                tmp = DATA / f"import-{new_id()}.pdf"
                with tmp.open("wb") as f:
                    shutil.copyfileobj(file_item.file, f)
                parsed_pdf = parse_pdf_items(tmp)
                self.send_json(parsed_pdf)
            except Exception as error:
                self.send_json({"error": f"Nie udało się odczytać PDF: {error}"}, 500)
            return
        self.send_json({"error": "Nieznany endpoint"}, 404)


def main() -> None:
    DATA.mkdir(parents=True, exist_ok=True)
    port = int(os.environ.get("PORT") or os.environ.get("ELCOM_ROZLICZENIA_PORT", "8781"))
    host = os.environ.get("ELCOM_ROZLICZENIA_HOST", "127.0.0.1")
    server = ThreadingHTTPServer((host, port), Handler)
    print(f"ELCOM-Rozliczenia on http://127.0.0.1:{port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()

import csv
import hashlib
import hmac
import io
import json
import re
import time
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, Literal

import openpyxl
from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    Response,
    UploadFile,
    status,
)
from pydantic import BaseModel, Field
from sqlalchemy import Integer, Select, case, cast, func, not_, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.database import get_db
from app.core.deps import require_admin
from app.models import (
    Employee,
    PieceRate,
    SpecVocabulary,
    Submission,
    SubmissionImage,
    User,
    WorkRecord,
    utc_now,
)
from app.schemas import (
    EmployeeCreate,
    EmployeeListResponse,
    EmployeeOut,
    EmployeeUpdate,
    PieceRateCreate,
    PieceRateListResponse,
    PieceRateOut,
    PieceRateUpdate,
    SpecVocabularyCreate,
    SpecVocabularyListResponse,
    SpecVocabularyOut,
    SpecVocabularyUpdate,
)
from app.schemas import ImportRowResult as BaseImportRow
from app.schemas import MasterDataImportResult as BaseImportResult
from app.services.audit import log_audit
from app.services.employee_import import (
    EMPLOYEE_HEADER_MAP,
    clean_emp_code,
    clean_text,
    find_header_row_index,
    read_spreadsheet_rows,
)
from app.services.reconcile.sheet_parser import validate_safe_alias_pattern
from app.services.settings_service import SettingsService

router = APIRouter(prefix="/admin/master-data", tags=["admin-master-data"])

VALID_PROCESS_TYPES = {"main", "chemao", "chengmao"}
VALID_VOCAB_TYPES = {"hint_term", "alias_rule"}
VALID_VOCAB_CATEGORIES = {"product", "craft", "unit", "process"}
MAX_IMPORT_BYTES = 10 * 1024 * 1024  # 10MB

PROCESS_ALIASES = {
    "main": "main",
    "主加工": "main",
    "chemao": "chemao",
    "车毛": "chemao",
    "chengmao": "chengmao",
    "称毛": "chengmao",
    "挑毛": "chengmao",
}

VOCAB_TYPE_ALIASES = {
    "hint_term": "hint_term",
    "提示词": "hint_term",
    "alias_rule": "alias_rule",
    "别名规则": "alias_rule",
    "别名映射": "alias_rule",
}

CATEGORY_ALIASES = {
    "product": "product",
    "品名": "product",
    "craft": "craft",
    "工艺": "craft",
    "unit": "unit",
    "单位": "unit",
    "process": "process",
    "工序": "process",
}

PIECE_RATE_HEADER_MAP = {
    "product_key": "product_key",
    "品名": "product_key",
    "品名/规格": "product_key",
    "产品": "product_key",
    "process_type": "process_type",
    "工序": "process_type",
    "工序类型": "process_type",
    "unit_price": "unit_price",
    "单价": "unit_price",
    "workshop": "workshop",
    "车间": "workshop",
    "is_active": "is_active",
    "启用": "is_active",
    "remark": "remark",
    "备注": "remark",
}

VOCAB_HEADER_MAP = {
    "vocab_type": "vocab_type",
    "词条类型": "vocab_type",
    "类型": "vocab_type",
    "category": "category",
    "分类": "category",
    "raw_pattern": "raw_pattern",
    "原文": "raw_pattern",
    "匹配词": "raw_pattern",
    "词条": "raw_pattern",
    "canonical_value": "canonical_value",
    "规范值": "canonical_value",
    "标准品名": "canonical_value",
    "priority": "priority",
    "优先级": "priority",
    "is_active": "is_active",
    "启用": "is_active",
}


def _cell_str(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()


def _parse_bool(value: Any, default: bool = True) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    text = str(value).strip().lower()
    if text == "":
        return default
    if text in {"1", "true", "yes", "y", "是", "启用", "有效"}:
        return True
    if text in {"0", "false", "no", "n", "否", "停用", "禁用", "无效"}:
        return False
    return default


def _parse_positive_price(value: Any) -> Decimal | None:
    text = _cell_str(value)
    if not text:
        return None
    try:
        dec = Decimal(text)
    except InvalidOperation:
        return None
    if not dec.is_finite() or dec <= 0:
        return None
    return dec.quantize(Decimal("0.0001"))


def _validate_alias_regex(vocab_type: str, raw_pattern: str) -> str | None:
    if vocab_type != "alias_rule":
        return None
    return validate_safe_alias_pattern(raw_pattern)[1]


def _sanitize_excel_cell(value: Any) -> Any:
    if isinstance(value, str) and value and value[0] in ("=", "+", "-", "@"):
        return f"'{value}"
    return value


def _resolve_export_format(db: Session, fmt: Literal["xlsx", "csv"] | None) -> Literal["xlsx", "csv"]:
    if fmt in ("xlsx", "csv"):
        return fmt
    effective = SettingsService.get_effective(db).export_default_format
    if effective == "csv":
        return "csv"
    return "xlsx"


def _build_export_response(
    headers: list[str],
    rows: list[list[Any]],
    *,
    fmt: Literal["xlsx", "csv"],
    filename_prefix: str,
) -> Response:
    sanitized_rows = [[_sanitize_excel_cell(cell) for cell in row] for row in rows]
    if fmt == "csv":
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(headers)
        writer.writerows(sanitized_rows)
        content = buf.getvalue().encode("utf-8-sig")
        return Response(
            content=content,
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{filename_prefix}.csv"'},
        )

    wb = openpyxl.Workbook()
    ws = wb.active
    assert ws is not None
    ws.append(headers)
    for row in sanitized_rows:
        ws.append(row)
    out = io.BytesIO()
    wb.save(out)
    wb.close()
    return Response(
        content=out.getvalue(),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename_prefix}.xlsx"'},
    )


class FieldDiff(BaseModel):
    field: str
    label: str
    before: str
    after: str


class ImportRowResult(BaseImportRow):
    field_diffs: list[FieldDiff] = Field(default_factory=list)


class MasterDataImportResult(BaseImportResult):
    rows: list[ImportRowResult]
    preview_token: str | None
    error_rows: list[ImportRowResult]


_FIELD_LABELS = {
    'name': '姓名', 'workshop': '车间', 'is_active': '状态', 'unit_price': '单价',
    'remark': '备注', 'category': '分类', 'canonical_value': '规范值', 'priority': '优先级',
}


def _display_fields(item: Any) -> dict[str, str]:
    result = {}
    for field in _FIELD_LABELS:
        if not hasattr(item, field):
            continue
        value = getattr(item, field)
        if isinstance(value, bool):
            value = '启用' if value else '停用'
        elif isinstance(value, Decimal) and value == value.quantize(Decimal('0.01')):
            value = f'{value:.2f}'
        result[field] = '' if value is None else str(value)
    return result


def _diffs(before: dict[str, str], item: Any) -> list[FieldDiff]:
    return [
        FieldDiff(field=k, label=_FIELD_LABELS[k], before=before[k], after=v)
        for k, v in _display_fields(item).items() if before[k] != v
    ]


def _prepare_import(
    db: Session, model: Any, file: UploadFile, dry_run: bool,
    token: str | None, form_token: str | None,
) -> tuple[bytes, list[Any], str | None]:
    conflict = HTTPException(409, '数据或导入文件已发生变化，请重新预检后再确认导入')
    if token is None:
        token = form_token
    elif form_token is not None and token != form_token:
        raise conflict
    stmt = select(model).order_by(model.id)
    if dry_run:
        expires = int(time.time()) + 900
    else:
        if not token or not token.strip():
            raise HTTPException(400, '正式导入前必须先执行预检并提供 preview_token')
        if not re.fullmatch(r'[0-9]{10}\.[0-9a-f]{64}', token):
            raise conflict
        expires = int(token.split('.')[0])
        # SQLite ignores FOR UPDATE; reserve the writer before checking the snapshot.
        if db.get_bind().dialect.name == 'sqlite':
            conn = db.connection()
            if not conn.connection.driver_connection.in_transaction:
                conn.exec_driver_sql('BEGIN IMMEDIATE')
        stmt = stmt.with_for_update()
    items = list(db.scalars(stmt.execution_options(populate_existing=True)))
    raw = file.file.read(MAX_IMPORT_BYTES + 1)
    state = hashlib.sha256()
    for item in items:
        values = [getattr(item, col.key) for col in model.__table__.columns]
        state.update(json.dumps(values, default=str).encode())
    payload = f'{model.__tablename__}:{expires}:{hashlib.sha256(raw).hexdigest()}:{state.hexdigest()}'
    signature = hmac.digest(settings.SECRET_KEY.encode(), payload.encode(), 'sha256').hex()
    expected = f'{expires}.{signature}'
    if not dry_run and token is not None and (
        expires <= time.time() or not hmac.compare_digest(expected, token)
    ):
        raise conflict
    return raw, items, expected if dry_run else None


def _check_errors(dry_run: bool, skip_errors: bool, errors: list[str], db: Session) -> None:
    if errors and not dry_run and not skip_errors:
        db.rollback()
        raise HTTPException(400, detail=errors)


def _read_tabular_upload(
    file: UploadFile,
    raw: bytes,
    header_map: dict[str, str],
    *,
    required_keys: set[str] | None = None,
) -> list[tuple[int, dict[str, Any]]]:
    """Read UTF-8/UTF-8-SIG .csv, .xlsx, or .xls upload into list of (row_number, mapped_dict)."""
    filename = Path(file.filename or "").name
    ext = Path(filename).suffix.lower()
    if ext not in {".csv", ".xlsx", ".xls"}:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="仅支持 .csv、.xlsx 或 .xls 文件导入",
        )

    if not raw:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="导入文件为空")
    if len(raw) > MAX_IMPORT_BYTES:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="导入文件超过 10MB 限制")

    try:
        rows = read_spreadsheet_rows(raw, ext)
    except UnicodeDecodeError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="CSV 文件必须使用 UTF-8 编码",
        ) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Excel 文件无法解析：{exc}",
        ) from exc

    if not rows:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="导入文件无表头和数据")

    header_match = find_header_row_index(
        rows,
        header_map,
        max_scan=10,
        required_keys=required_keys,
    )
    if header_match is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="未识别到有效表头列，请检查模板列名",
        )

    header_idx, col_keys = header_match
    parsed: list[tuple[int, dict[str, Any]]] = []
    for row_num, values in rows[header_idx + 1 :]:
        if all(_cell_str(v) == "" for v in values):
            continue
        mapped: dict[str, Any] = {}
        for idx, key in enumerate(col_keys):
            if key is None:
                continue
            mapped[key] = values[idx] if idx < len(values) else None
        parsed.append((row_num, mapped))
    return parsed


def _emp_code_order_clauses(*, desc: bool = False) -> tuple[Any, ...]:
    """Order numeric employee codes by integer value first, then non-numeric codes lexicographically."""
    is_numeric = not_(Employee.emp_code.op("GLOB", is_comparison=True)("*[^0-9]*")) & (
        Employee.emp_code != ""
    )
    numeric_bucket = case((is_numeric, 0), else_=1)
    numeric_val = case((is_numeric, cast(Employee.emp_code, Integer)), else_=None)
    if desc:
        return (numeric_bucket.asc(), numeric_val.desc(), Employee.emp_code.desc())
    return (numeric_bucket.asc(), numeric_val.asc(), Employee.emp_code.asc())


def _piece_rate_out(rate: PieceRate) -> PieceRateOut:
    return PieceRateOut(
        id=rate.id,
        product_key=rate.product_key,
        process_type=rate.process_type,  # type: ignore[arg-type]
        unit_price=float(rate.unit_price),
        workshop=rate.workshop,
        is_active=rate.is_active,
        remark=rate.remark,
        created_at=rate.created_at,
        updated_at=rate.updated_at,
    )


# ===== Employees =====
def _employee_query(
    q: str | None = Query(default=None),
    keyword: str | None = Query(default=None),
    workshop: str | None = Query(default=None),
    is_active: bool | None = Query(default=None),
) -> Select:
    stmt = select(Employee)
    if is_active is not None:
        stmt = stmt.where(Employee.is_active.is_(is_active))
    if workshop and workshop.strip():
        stmt = stmt.where(Employee.workshop == workshop.strip())
    search = q if q is not None else keyword
    if search and search.strip():
        kw = f"%{search.strip()}%"
        stmt = stmt.where(
            or_(
                Employee.emp_code.ilike(kw),
                Employee.name.ilike(kw),
                Employee.workshop.ilike(kw),
            )
        )

    return stmt


@router.get("/employees", response_model=EmployeeListResponse)
def list_employees(
    stmt: Select = Depends(_employee_query),
    sort: Literal["emp_code", "name", "workshop", "updated_at"] = Query(default="emp_code"),
    order: Literal["asc", "desc"] = Query(default="asc"),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=200),
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> EmployeeListResponse:
    total = db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    if sort == "emp_code":
        order_clauses = _emp_code_order_clauses(desc=(order == "desc"))
    else:
        sort_col = {
            "name": Employee.name,
            "workshop": Employee.workshop,
            "updated_at": Employee.updated_at,
        }[sort]
        order_clauses = (sort_col.desc() if order == "desc" else sort_col.asc(),)
    rows = db.scalars(
        stmt.order_by(*order_clauses, Employee.id.asc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    ).all()
    return EmployeeListResponse(
        items=[EmployeeOut.model_validate(r) for r in rows],
        total=total,
        page=page,
        page_size=page_size,
    )


@router.get("/employees/export")
def export_employees(
    request: Request,
    stmt: Select = Depends(_employee_query),
    format: Literal["xlsx", "csv"] | None = Query(default=None),
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> Response:
    fmt = _resolve_export_format(db, format)
    rows = db.scalars(stmt.order_by(*_emp_code_order_clauses(), Employee.id.asc())).all()
    headers = ["emp_code", "name", "workshop", "is_active"]
    data = [[r.emp_code, r.name, r.workshop, "1" if r.is_active else "0"] for r in rows]
    log_audit(
        db,
        actor_id=admin.id,
        action="master.employee.export",
        resource_type="employee",
        summary=f"导出员工主数据 ({len(rows)} 条, {fmt})",
        request=request,
    )
    db.commit()
    return _build_export_response(headers, data, fmt=fmt, filename_prefix="employees")


@router.post("/employees", response_model=EmployeeOut, status_code=status.HTTP_201_CREATED)
def create_employee(
    payload: EmployeeCreate,
    request: Request,
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> EmployeeOut:
    emp_code = payload.emp_code.strip()
    name = payload.name.strip()
    if not emp_code or not name:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="工号和姓名不能为空")
    existing = db.scalar(select(Employee).where(Employee.emp_code == emp_code))
    if existing is not None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=f"工号 {emp_code} 已存在")
    emp = Employee(
        is_sample=False,
        emp_code=emp_code,
        name=name,
        workshop=(payload.workshop or "").strip() or "毛条车间",
        is_active=payload.is_active,
    )
    db.add(emp)
    db.flush()
    log_audit(
        db,
        actor_id=admin.id,
        action="master.employee.create",
        resource_type="employee",
        resource_id=str(emp.id),
        summary=f"新增员工 {emp.emp_code} ({emp.name})",
        request=request,
    )
    db.commit()
    db.refresh(emp)
    return EmployeeOut.model_validate(emp)


@router.patch("/employees/{employee_id}", response_model=EmployeeOut)
def update_employee(
    employee_id: int,
    payload: EmployeeUpdate,
    request: Request,
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> EmployeeOut:
    emp = db.get(Employee, employee_id)
    if emp is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="员工记录不存在")

    if payload.emp_code is not None:
        new_code = payload.emp_code.strip()
        if not new_code:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="工号不能为空")
        if new_code != emp.emp_code:
            conflict = db.scalar(select(Employee).where(Employee.emp_code == new_code))
            if conflict is not None:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT, detail=f"工号 {new_code} 已存在"
                )
            emp.emp_code = new_code
    if payload.name is not None:
        new_name = payload.name.strip()
        if not new_name:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="姓名不能为空")
        emp.name = new_name
    if payload.workshop is not None:
        emp.workshop = payload.workshop.strip()
    if payload.is_active is not None:
        emp.is_active = payload.is_active

    emp.is_sample = False
    emp.updated_at = utc_now()
    log_audit(
        db,
        actor_id=admin.id,
        action="master.employee.update",
        resource_type="employee",
        resource_id=str(emp.id),
        summary=f"更新员工 {emp.emp_code} ({emp.name})",
        request=request,
    )
    db.commit()
    db.refresh(emp)
    return EmployeeOut.model_validate(emp)


@router.delete("/employees/{employee_id}")
def delete_employee(
    employee_id: int,
    request: Request,
    hard: bool = Query(default=False),
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    emp = db.get(Employee, employee_id)
    if emp is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="员工记录不存在")

    if not hard:
        emp.is_active = False
        emp.is_sample = False
        emp.updated_at = utc_now()
        log_audit(
            db,
            actor_id=admin.id,
            action="master.employee.disable",
            resource_type="employee",
            resource_id=str(emp.id),
            summary=f"停用员工 {emp.emp_code} ({emp.name})",
            request=request,
        )
        db.commit()
        return {"ok": True, "action": "disabled"}

    referenced = db.scalar(
        select(WorkRecord.id).where(WorkRecord.staff_code == emp.emp_code).limit(1)
    )
    if referenced is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="该员工已被历史工资记录引用，仅允许停用，不可物理删除",
        )

    emp_code = emp.emp_code
    emp_name = emp.name
    db.delete(emp)
    log_audit(
        db,
        actor_id=admin.id,
        action="master.employee.delete",
        resource_type="employee",
        resource_id=str(employee_id),
        summary=f"物理删除员工 {emp_code} ({emp_name})",
        request=request,
    )
    db.commit()
    return {"ok": True, "action": "deleted"}


@router.post("/employees/import", response_model=MasterDataImportResult)
def import_employees(
    request: Request,
    preview_token: str | None = None,
    form_token: str | None = Form(None, alias="preview_token"),
    skip_errors: bool = False,
    file: UploadFile = File(...),
    dry_run: bool = Query(default=False),
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> MasterDataImportResult:
    raw, items, token = _prepare_import(db, Employee, file, dry_run, preview_token, form_token)
    rows = _read_tabular_upload(file, raw, EMPLOYEE_HEADER_MAP, required_keys={"emp_code", "name"})
    existing_map = {e.emp_code: e for e in items}

    created = 0
    updated = 0
    skipped = 0
    errors: list[str] = []
    row_results: list[ImportRowResult] = []

    for row_num, data in rows:
        emp_code = clean_emp_code(data.get("emp_code"))
        name = clean_text(data.get("name"))
        workshop_raw = clean_text(data.get("workshop")) if "workshop" in data else ""
        is_active_raw = _cell_str(data.get("is_active")) if "is_active" in data else ""

        # Skip blank template rows / footer rows (e.g. sequence number only or "制表" row)
        if not emp_code and not name and not workshop_raw:
            continue
        if not emp_code:
            msg = f"第 {row_num} 行：工号为空"
            skipped += 1
            errors.append(msg)
            row_results.append(ImportRowResult(row=row_num, action="error", key="", message=msg))
            continue
        if not name:
            msg = f"第 {row_num} 行：姓名为空（工号 {emp_code}）"
            skipped += 1
            errors.append(msg)
            row_results.append(
                ImportRowResult(row=row_num, action="error", key=emp_code, message=msg)
            )
            continue


        existing = existing_map.get(emp_code)
        if existing is not None:
            before = _display_fields(existing)
            existing.is_sample = False
            existing.name = name
            if workshop_raw != "":
                existing.workshop = workshop_raw
            if is_active_raw != "":
                existing.is_active = _parse_bool(data.get("is_active"), default=existing.is_active)
            existing.updated_at = utc_now()
            updated += 1
            row_results.append(
                ImportRowResult(row=row_num, action="update", key=emp_code, message="更新员工",
                                field_diffs=_diffs(before, existing))
            )
        else:
            emp = Employee(
                is_sample=False,
                emp_code=emp_code,
                name=name,
                workshop=workshop_raw or "毛条车间",
                is_active=_parse_bool(data.get("is_active"), default=True)
                if is_active_raw != ""
                else True,
            )
            db.add(emp)
            existing_map[emp_code] = emp
            created += 1
            row_results.append(
                ImportRowResult(row=row_num, action="create", key=emp_code, message="新增员工")
            )

    _check_errors(dry_run, skip_errors, errors, db)
    if dry_run:
        db.rollback()
    else:
        log_audit(
            db,
            actor_id=admin.id,
            action="master.employee.import",
            resource_type="employee",
            summary=f"导入员工主数据：新增 {created}，更新 {updated}，跳过 {skipped}",
            request=request,
        )
        db.commit()

    return MasterDataImportResult(
        created=created,
        updated=updated,
        skipped=skipped,
        dry_run=dry_run,
        errors=errors,
        rows=row_results,
        preview_token=token,
        error_rows=[r for r in row_results if r.action == "error"],
    )


# ===== Piece Rates =====
@router.get("/piece-rates/impact")
def piece_rate_impact(
    product_key: str = Query(min_length=1),
    process_type: Literal["main", "chemao", "chengmao"] = "main",
    workshop: str = "",
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> dict[str, int]:
    stmt = (
        select(Submission.status, func.count(Submission.id.distinct()))
        .join(Submission.records)
        .outerjoin(SubmissionImage, SubmissionImage.id == WorkRecord.image_id)
        .where(
            func.coalesce(func.nullif(SubmissionImage.normalized_product, ""), WorkRecord.product_spec)
            == product_key.strip(),
            WorkRecord.process_type == process_type,
        )
        .group_by(Submission.status)
    )
    if workshop.strip():
        stmt = stmt.where(WorkRecord.workshop == workshop.strip())
    counts = dict(db.execute(stmt).all())
    return {
        "affected_pending_count": sum(counts.get(s, 0) for s in ("draft", "pending_review", "rejected")),
        "approved_frozen_count": counts.get("approved", 0),
    }


def _piece_rate_query(
    q: str | None = Query(default=None),
    keyword: str | None = Query(default=None),
    process_type: str | None = Query(default=None),
    workshop: str | None = Query(default=None),
    is_active: bool | None = Query(default=None),
) -> Select:
    stmt = select(PieceRate)
    if process_type and process_type in VALID_PROCESS_TYPES:
        stmt = stmt.where(PieceRate.process_type == process_type)
    if workshop and workshop.strip():
        stmt = stmt.where(PieceRate.workshop == workshop.strip())
    if is_active is not None:
        stmt = stmt.where(PieceRate.is_active.is_(is_active))
    search = q if q is not None else keyword
    if search and search.strip():
        kw = f"%{search.strip()}%"
        stmt = stmt.where(
            or_(
                PieceRate.product_key.ilike(kw),
                PieceRate.workshop.ilike(kw),
                PieceRate.remark.ilike(kw),
            )
        )

    return stmt


@router.get("/piece-rates", response_model=PieceRateListResponse)
def list_piece_rates(
    stmt: Select = Depends(_piece_rate_query),
    sort: Literal["product_key", "process_type", "unit_price", "updated_at"] = Query(default="product_key"),
    order: Literal["asc", "desc"] = Query(default="asc"),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=200),
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> PieceRateListResponse:
    total = db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    sort_col = {
        "product_key": PieceRate.product_key,
        "process_type": PieceRate.process_type,
        "unit_price": PieceRate.unit_price,
        "updated_at": PieceRate.updated_at,
    }[sort]
    order_expr = sort_col.desc() if order == "desc" else sort_col.asc()
    rows = db.scalars(
        stmt.order_by(order_expr, PieceRate.id.asc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    ).all()
    return PieceRateListResponse(
        items=[_piece_rate_out(r) for r in rows],
        total=total,
        page=page,
        page_size=page_size,
    )


@router.get("/piece-rates/export")
def export_piece_rates(
    request: Request,
    stmt: Select = Depends(_piece_rate_query),
    format: Literal["xlsx", "csv"] | None = Query(default=None),
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> Response:
    fmt = _resolve_export_format(db, format)
    rows = db.scalars(
        stmt.order_by(
            PieceRate.product_key.asc(), PieceRate.process_type.asc(), PieceRate.id.asc()
        )
    ).all()
    headers = ["product_key", "process_type", "unit_price", "workshop", "is_active", "remark"]
    data = [
        [
            r.product_key,
            r.process_type,
            str(r.unit_price),
            r.workshop,
            "1" if r.is_active else "0",
            r.remark or "",
        ]
        for r in rows
    ]
    log_audit(
        db,
        actor_id=admin.id,
        action="master.piece_rate.export",
        resource_type="piece_rate",
        summary=f"导出工价主数据 ({len(rows)} 条, {fmt})",
        request=request,
    )
    db.commit()
    return _build_export_response(headers, data, fmt=fmt, filename_prefix="piece_rates")


@router.post("/piece-rates", response_model=PieceRateOut, status_code=status.HTTP_201_CREATED)
def create_piece_rate(
    payload: PieceRateCreate,
    request: Request,
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> PieceRateOut:
    product_key = payload.product_key.strip()
    workshop = (payload.workshop or "").strip()
    if not product_key:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="品名不能为空")

    existing = db.scalar(
        select(PieceRate).where(
            PieceRate.product_key == product_key,
            PieceRate.process_type == payload.process_type,
            PieceRate.workshop == workshop,
        )
    )
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"工价记录已存在：{product_key} / {payload.process_type} / {workshop or '通用'}",
        )

    rate = PieceRate(
        is_sample=False,
        product_key=product_key,
        process_type=payload.process_type,
        unit_price=Decimal(str(payload.unit_price)).quantize(Decimal("0.0001")),
        workshop=workshop,
        is_active=payload.is_active,
        remark=payload.remark.strip() if payload.remark and payload.remark.strip() else None,
    )
    db.add(rate)
    db.flush()
    log_audit(
        db,
        actor_id=admin.id,
        action="master.piece_rate.create",
        resource_type="piece_rate",
        resource_id=str(rate.id),
        summary=f"新增工价 {rate.product_key}/{rate.process_type} = {rate.unit_price}",
        request=request,
    )
    db.commit()
    db.refresh(rate)
    return _piece_rate_out(rate)


@router.patch("/piece-rates/{rate_id}", response_model=PieceRateOut)
def update_piece_rate(
    rate_id: int,
    payload: PieceRateUpdate,
    request: Request,
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> PieceRateOut:
    rate = db.get(PieceRate, rate_id)
    if rate is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="工价记录不存在")

    new_product = payload.product_key.strip() if payload.product_key is not None else rate.product_key
    new_process = payload.process_type if payload.process_type is not None else rate.process_type
    new_workshop = payload.workshop.strip() if payload.workshop is not None else rate.workshop
    if not new_product:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="品名不能为空")

    if (new_product, new_process, new_workshop) != (
        rate.product_key,
        rate.process_type,
        rate.workshop,
    ):
        conflict = db.scalar(
            select(PieceRate).where(
                PieceRate.product_key == new_product,
                PieceRate.process_type == new_process,
                PieceRate.workshop == new_workshop,
            )
        )
        if conflict is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"工价记录已存在：{new_product} / {new_process} / {new_workshop or '通用'}",
            )

    rate.product_key = new_product
    rate.process_type = new_process
    rate.workshop = new_workshop
    if payload.unit_price is not None:
        rate.unit_price = Decimal(str(payload.unit_price)).quantize(Decimal("0.0001"))
    if payload.is_active is not None:
        rate.is_active = payload.is_active
    if payload.remark is not None:
        rate.remark = payload.remark.strip() or None

    rate.is_sample = False
    rate.updated_at = utc_now()
    log_audit(
        db,
        actor_id=admin.id,
        action="master.piece_rate.update",
        resource_type="piece_rate",
        resource_id=str(rate.id),
        summary=f"更新工价 {rate.product_key}/{rate.process_type} = {rate.unit_price}",
        request=request,
    )
    db.commit()
    db.refresh(rate)
    return _piece_rate_out(rate)


@router.delete("/piece-rates/{rate_id}")
def delete_piece_rate(
    rate_id: int,
    request: Request,
    hard: bool = Query(default=False),
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    rate = db.get(PieceRate, rate_id)
    if rate is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="工价记录不存在")

    if not hard:
        rate.is_active = False
        rate.is_sample = False
        rate.updated_at = utc_now()
        log_audit(
            db,
            actor_id=admin.id,
            action="master.piece_rate.disable",
            resource_type="piece_rate",
            resource_id=str(rate.id),
            summary=f"停用工价 {rate.product_key}/{rate.process_type}",
            request=request,
        )
        db.commit()
        return {"ok": True, "action": "disabled"}

    referenced = db.scalar(
        select(WorkRecord.id)
        .where(
            WorkRecord.product_spec == rate.product_key,
            WorkRecord.process_type == rate.process_type,
        )
        .limit(1)
    )
    if referenced is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="该工价已被历史工资记录引用，仅允许停用，不可物理删除",
        )

    product_key = rate.product_key
    process_type = rate.process_type
    db.delete(rate)
    log_audit(
        db,
        actor_id=admin.id,
        action="master.piece_rate.delete",
        resource_type="piece_rate",
        resource_id=str(rate_id),
        summary=f"物理删除工价 {product_key}/{process_type}",
        request=request,
    )
    db.commit()
    return {"ok": True, "action": "deleted"}


@router.post("/piece-rates/import", response_model=MasterDataImportResult)
def import_piece_rates(
    request: Request,
    preview_token: str | None = None,
    form_token: str | None = Form(None, alias="preview_token"),
    skip_errors: bool = False,
    file: UploadFile = File(...),
    dry_run: bool = Query(default=False),
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> MasterDataImportResult:
    raw, items, token = _prepare_import(db, PieceRate, file, dry_run, preview_token, form_token)
    rows = _read_tabular_upload(file, raw, PIECE_RATE_HEADER_MAP)
    existing_map = {(r.product_key, r.process_type, r.workshop): r for r in items}

    created = 0
    updated = 0
    skipped = 0
    errors: list[str] = []
    row_results: list[ImportRowResult] = []

    for row_num, data in rows:
        product_key = _cell_str(data.get("product_key"))
        proc_raw = _cell_str(data.get("process_type")).lower()
        process_type = PROCESS_ALIASES.get(proc_raw) or PROCESS_ALIASES.get(
            _cell_str(data.get("process_type"))
        )
        unit_price = _parse_positive_price(data.get("unit_price"))
        workshop = _cell_str(data.get("workshop"))
        remark_raw = _cell_str(data.get("remark")) if "remark" in data else ""
        is_active_raw = _cell_str(data.get("is_active")) if "is_active" in data else ""
        row_key = f"{product_key}/{process_type or proc_raw}"

        if not product_key:
            msg = f"第 {row_num} 行：品名为空"
            skipped += 1
            errors.append(msg)
            row_results.append(ImportRowResult(row=row_num, action="error", key=row_key, message=msg))
            continue
        if process_type not in VALID_PROCESS_TYPES:
            msg = f"第 {row_num} 行：工序类型非法（{data.get('process_type')}）"
            skipped += 1
            errors.append(msg)
            row_results.append(ImportRowResult(row=row_num, action="error", key=row_key, message=msg))
            continue
        if unit_price is None:
            msg = f"第 {row_num} 行：单价必须为正数（{data.get('unit_price')}）"
            skipped += 1
            errors.append(msg)
            row_results.append(ImportRowResult(row=row_num, action="error", key=row_key, message=msg))
            continue

        key = (product_key, process_type, workshop)
        existing = existing_map.get(key)
        if existing is not None:
            before = _display_fields(existing)
            existing.is_sample = False
            existing.unit_price = unit_price
            if is_active_raw != "":
                existing.is_active = _parse_bool(data.get("is_active"), default=existing.is_active)
            if remark_raw != "":
                existing.remark = remark_raw
            existing.updated_at = utc_now()
            updated += 1
            row_results.append(
                ImportRowResult(row=row_num, action="update", key=row_key, message="更新工价",
                                field_diffs=_diffs(before, existing))
            )
        else:
            rate = PieceRate(
                is_sample=False,
                product_key=product_key,
                process_type=process_type,
                unit_price=unit_price,
                workshop=workshop,
                is_active=_parse_bool(data.get("is_active"), default=True)
                if is_active_raw != ""
                else True,
                remark=remark_raw or None,
            )
            db.add(rate)
            existing_map[key] = rate
            created += 1
            row_results.append(
                ImportRowResult(row=row_num, action="create", key=row_key, message="新增工价")
            )

    _check_errors(dry_run, skip_errors, errors, db)
    if dry_run:
        db.rollback()
    else:
        log_audit(
            db,
            actor_id=admin.id,
            action="master.piece_rate.import",
            resource_type="piece_rate",
            summary=f"导入工价主数据：新增 {created}，更新 {updated}，跳过 {skipped}",
            request=request,
        )
        db.commit()

    return MasterDataImportResult(
        created=created,
        updated=updated,
        skipped=skipped,
        dry_run=dry_run,
        errors=errors,
        rows=row_results,
        preview_token=token,
        error_rows=[r for r in row_results if r.action == "error"],
    )


# ===== Spec Vocabularies =====
def _vocabulary_query(
    q: str | None = Query(default=None),
    keyword: str | None = Query(default=None),
    vocab_type: str | None = Query(default=None),
    category: str | None = Query(default=None),
    is_active: bool | None = Query(default=None),
) -> Select:
    stmt = select(SpecVocabulary)
    if vocab_type and vocab_type in VALID_VOCAB_TYPES:
        stmt = stmt.where(SpecVocabulary.vocab_type == vocab_type)
    if category and category in VALID_VOCAB_CATEGORIES:
        stmt = stmt.where(SpecVocabulary.category == category)
    if is_active is not None:
        stmt = stmt.where(SpecVocabulary.is_active.is_(is_active))
    search = q if q is not None else keyword
    if search and search.strip():
        kw = f"%{search.strip()}%"
        stmt = stmt.where(
            or_(
                SpecVocabulary.raw_pattern.ilike(kw),
                SpecVocabulary.canonical_value.ilike(kw),
            )
        )

    return stmt


@router.get("/vocabularies", response_model=SpecVocabularyListResponse)
def list_vocabularies(
    stmt: Select = Depends(_vocabulary_query),
    sort: Literal["priority", "raw_pattern", "vocab_type", "updated_at"] = Query(default="priority"),
    order: Literal["asc", "desc"] = Query(default="desc"),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=200),
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> SpecVocabularyListResponse:
    total = db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    sort_col = {
        "priority": SpecVocabulary.priority,
        "raw_pattern": SpecVocabulary.raw_pattern,
        "vocab_type": SpecVocabulary.vocab_type,
        "updated_at": SpecVocabulary.updated_at,
    }[sort]
    order_expr = sort_col.desc() if order == "desc" else sort_col.asc()
    rows = db.scalars(
        stmt.order_by(order_expr, SpecVocabulary.id.asc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    ).all()
    return SpecVocabularyListResponse(
        items=[SpecVocabularyOut.model_validate(r) for r in rows],
        total=total,
        page=page,
        page_size=page_size,
    )


@router.get("/vocabularies/export")
def export_vocabularies(
    request: Request,
    stmt: Select = Depends(_vocabulary_query),
    format: Literal["xlsx", "csv"] | None = Query(default=None),
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> Response:
    fmt = _resolve_export_format(db, format)
    rows = db.scalars(
        stmt.order_by(SpecVocabulary.priority.desc(), SpecVocabulary.id.asc())
    ).all()
    headers = ["vocab_type", "category", "raw_pattern", "canonical_value", "priority", "is_active"]
    data = [
        [
            r.vocab_type,
            r.category,
            r.raw_pattern,
            r.canonical_value or "",
            r.priority,
            "1" if r.is_active else "0",
        ]
        for r in rows
    ]
    log_audit(
        db,
        actor_id=admin.id,
        action="master.vocabulary.export",
        resource_type="vocabulary",
        summary=f"导出词表主数据 ({len(rows)} 条, {fmt})",
        request=request,
    )
    db.commit()
    return _build_export_response(headers, data, fmt=fmt, filename_prefix="vocabularies")


@router.post("/vocabularies", response_model=SpecVocabularyOut, status_code=status.HTTP_201_CREATED)
def create_vocabulary(
    payload: SpecVocabularyCreate,
    request: Request,
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> SpecVocabularyOut:
    raw_pattern = payload.raw_pattern.strip()
    canonical = payload.canonical_value.strip() if payload.canonical_value else None
    if not raw_pattern:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="匹配原文不能为空")
    if payload.vocab_type == "alias_rule" and not canonical:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="别名规则必须填写规范值 (canonical_value)",
        )
    regex_err = _validate_alias_regex(payload.vocab_type, raw_pattern)
    if regex_err:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=regex_err)

    existing = db.scalar(
        select(SpecVocabulary).where(
            SpecVocabulary.vocab_type == payload.vocab_type,
            SpecVocabulary.raw_pattern == raw_pattern,
        )
    )
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"词条已存在：{payload.vocab_type} / {raw_pattern}",
        )

    vocab = SpecVocabulary(
        vocab_type=payload.vocab_type,
        category=payload.category,
        raw_pattern=raw_pattern,
        canonical_value=canonical,
        priority=payload.priority,
        is_active=payload.is_active,
    )
    db.add(vocab)
    try:
        db.flush()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"词条已存在：{payload.vocab_type} / {raw_pattern}",
        ) from exc

    log_audit(
        db,
        actor_id=admin.id,
        action="master.vocabulary.create",
        resource_type="vocabulary",
        resource_id=str(vocab.id),
        summary=f"新增词条 {vocab.vocab_type}/{vocab.raw_pattern}",
        request=request,
    )
    db.commit()
    db.refresh(vocab)
    return SpecVocabularyOut.model_validate(vocab)


@router.patch("/vocabularies/{vocab_id}", response_model=SpecVocabularyOut)
def update_vocabulary(
    vocab_id: int,
    payload: SpecVocabularyUpdate,
    request: Request,
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> SpecVocabularyOut:
    vocab = db.get(SpecVocabulary, vocab_id)
    if vocab is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="词表记录不存在")

    new_type = payload.vocab_type if payload.vocab_type is not None else vocab.vocab_type
    new_pattern = (
        payload.raw_pattern.strip() if payload.raw_pattern is not None else vocab.raw_pattern
    )
    new_canonical = (
        (payload.canonical_value.strip() or None)
        if payload.canonical_value is not None
        else vocab.canonical_value
    )
    if not new_pattern:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="匹配原文不能为空")
    if new_type == "alias_rule" and not new_canonical:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="别名规则必须填写规范值 (canonical_value)",
        )
    regex_err = _validate_alias_regex(new_type, new_pattern)
    if regex_err:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=regex_err)

    if (new_type, new_pattern) != (vocab.vocab_type, vocab.raw_pattern):
        conflict = db.scalar(
            select(SpecVocabulary).where(
                SpecVocabulary.vocab_type == new_type,
                SpecVocabulary.raw_pattern == new_pattern,
            )
        )
        if conflict is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"词条已存在：{new_type} / {new_pattern}",
            )

    vocab.vocab_type = new_type
    vocab.raw_pattern = new_pattern
    vocab.canonical_value = new_canonical
    if payload.category is not None:
        vocab.category = payload.category
    if payload.priority is not None:
        vocab.priority = payload.priority
    if payload.is_active is not None:
        vocab.is_active = payload.is_active

    vocab.updated_at = utc_now()
    try:
        db.flush()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"词条已存在：{new_type} / {new_pattern}",
        ) from exc

    log_audit(
        db,
        actor_id=admin.id,
        action="master.vocabulary.update",
        resource_type="vocabulary",
        resource_id=str(vocab.id),
        summary=f"更新词条 {vocab.vocab_type}/{vocab.raw_pattern}",
        request=request,
    )
    db.commit()
    db.refresh(vocab)
    return SpecVocabularyOut.model_validate(vocab)


@router.delete("/vocabularies/{vocab_id}")
def delete_vocabulary(
    vocab_id: int,
    request: Request,
    hard: bool = Query(default=False),
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> dict[str, Any]:
    vocab = db.get(SpecVocabulary, vocab_id)
    if vocab is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="词表记录不存在")

    if not hard:
        vocab.is_active = False
        vocab.updated_at = utc_now()
        log_audit(
            db,
            actor_id=admin.id,
            action="master.vocabulary.disable",
            resource_type="vocabulary",
            resource_id=str(vocab.id),
            summary=f"停用词条 {vocab.vocab_type}/{vocab.raw_pattern}",
            request=request,
        )
        db.commit()
        return {"ok": True, "action": "disabled"}

    if vocab.canonical_value:
        img_ref = db.scalar(
            select(SubmissionImage.id)
            .where(SubmissionImage.normalized_product == vocab.canonical_value)
            .limit(1)
        )
        rec_ref = (
            img_ref
            if img_ref is not None
            else db.scalar(
                select(WorkRecord.id)
                .where(WorkRecord.product_spec == vocab.canonical_value)
                .limit(1)
            )
        )
        if rec_ref is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="该词条已被历史单据引用，仅允许停用，不可物理删除",
            )

    v_type = vocab.vocab_type
    v_pattern = vocab.raw_pattern
    db.delete(vocab)
    log_audit(
        db,
        actor_id=admin.id,
        action="master.vocabulary.delete",
        resource_type="vocabulary",
        resource_id=str(vocab_id),
        summary=f"物理删除词条 {v_type}/{v_pattern}",
        request=request,
    )
    db.commit()
    return {"ok": True, "action": "deleted"}


@router.post("/vocabularies/import", response_model=MasterDataImportResult)
def import_vocabularies(
    request: Request,
    preview_token: str | None = None,
    form_token: str | None = Form(None, alias="preview_token"),
    skip_errors: bool = False,
    file: UploadFile = File(...),
    dry_run: bool = Query(default=False),
    admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> MasterDataImportResult:
    raw, items, token = _prepare_import(db, SpecVocabulary, file, dry_run, preview_token, form_token)
    rows = _read_tabular_upload(file, raw, VOCAB_HEADER_MAP)
    existing_map = {(v.vocab_type, v.raw_pattern): v for v in items}

    created = 0
    updated = 0
    skipped = 0
    errors: list[str] = []
    row_results: list[ImportRowResult] = []

    for row_num, data in rows:
        type_raw = _cell_str(data.get("vocab_type")).lower()
        vocab_type = VOCAB_TYPE_ALIASES.get(type_raw) or VOCAB_TYPE_ALIASES.get(
            _cell_str(data.get("vocab_type"))
        )
        cat_raw_cell = _cell_str(data.get("category")) if "category" in data else ""
        category_parsed = (
            CATEGORY_ALIASES.get(cat_raw_cell.lower()) or CATEGORY_ALIASES.get(cat_raw_cell)
            if cat_raw_cell != ""
            else None
        )
        raw_pattern = _cell_str(data.get("raw_pattern"))
        canonical_raw = _cell_str(data.get("canonical_value")) if "canonical_value" in data else ""
        is_active_raw = _cell_str(data.get("is_active")) if "is_active" in data else ""
        prio_raw = _cell_str(data.get("priority")) if "priority" in data else ""
        row_key = f"{vocab_type or type_raw}/{raw_pattern}"

        priority_parsed: int | None = None
        if prio_raw != "":
            try:
                priority_parsed = int(float(prio_raw))
            except ValueError:
                msg = f"第 {row_num} 行：优先级必须为整数（{prio_raw}）"
                skipped += 1
                errors.append(msg)
                row_results.append(
                    ImportRowResult(row=row_num, action="error", key=row_key, message=msg)
                )
                continue

        if vocab_type not in VALID_VOCAB_TYPES:
            msg = f"第 {row_num} 行：词条类型非法（{data.get('vocab_type')}）"
            skipped += 1
            errors.append(msg)
            row_results.append(
                ImportRowResult(row=row_num, action="error", key=row_key, message=msg)
            )
            continue
        if not raw_pattern:
            msg = f"第 {row_num} 行：匹配原文为空"
            skipped += 1
            errors.append(msg)
            row_results.append(
                ImportRowResult(row=row_num, action="error", key=row_key, message=msg)
            )
            continue

        regex_err = _validate_alias_regex(vocab_type, raw_pattern)
        if regex_err:
            raise HTTPException(status_code=400, detail=f"第 {row_num} 行：{regex_err}")

        key = (vocab_type, raw_pattern)
        existing = existing_map.get(key)
        if existing is not None:
            before = _display_fields(existing)
            effective_canonical = canonical_raw or existing.canonical_value
            if vocab_type == "alias_rule" and not effective_canonical:
                msg = f"第 {row_num} 行：别名规则缺少规范值（{raw_pattern}）"
                skipped += 1
                errors.append(msg)
                row_results.append(
                    ImportRowResult(row=row_num, action="error", key=row_key, message=msg)
                )
                continue
            if category_parsed is not None:
                existing.category = category_parsed
            if canonical_raw != "":
                existing.canonical_value = canonical_raw
            if priority_parsed is not None:
                existing.priority = priority_parsed
            if is_active_raw != "":
                existing.is_active = _parse_bool(data.get("is_active"), default=existing.is_active)
            existing.updated_at = utc_now()
            updated += 1
            row_results.append(
                ImportRowResult(row=row_num, action="update", key=row_key, message="更新词条",
                                field_diffs=_diffs(before, existing))
            )
        else:
            canonical = canonical_raw or None
            if vocab_type == "alias_rule" and not canonical:
                msg = f"第 {row_num} 行：别名规则缺少规范值（{raw_pattern}）"
                skipped += 1
                errors.append(msg)
                row_results.append(
                    ImportRowResult(row=row_num, action="error", key=row_key, message=msg)
                )
                continue
            vocab = SpecVocabulary(
                vocab_type=vocab_type,
                category=category_parsed or "product",
                raw_pattern=raw_pattern,
                canonical_value=canonical,
                priority=priority_parsed if priority_parsed is not None else 100,
                is_active=_parse_bool(data.get("is_active"), default=True)
                if is_active_raw != ""
                else True,
            )
            db.add(vocab)
            existing_map[key] = vocab
            created += 1
            row_results.append(
                ImportRowResult(row=row_num, action="create", key=row_key, message="新增词条")
            )

    _check_errors(dry_run, skip_errors, errors, db)
    if dry_run:
        db.rollback()
    else:
        log_audit(
            db,
            actor_id=admin.id,
            action="master.vocabulary.import",
            resource_type="vocabulary",
            summary=f"导入词表主数据：新增 {created}，更新 {updated}，跳过 {skipped}",
            request=request,
        )
        try:
            db.commit()
        except IntegrityError as exc:
            db.rollback()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="导入数据中存在重复词条冲突",
            ) from exc

    return MasterDataImportResult(
        preview_token=token,
        error_rows=[r for r in row_results if r.action == "error"],
        created=created,
        updated=updated,
        skipped=skipped,
        dry_run=dry_run,
        errors=errors,
        rows=row_results,
    )

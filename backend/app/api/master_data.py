import csv
import io
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

import openpyxl
from fastapi import (
    APIRouter,
    Depends,
    File,
    HTTPException,
    Query,
    Response,
    UploadFile,
    status,
)
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.deps import require_admin
from app.models import Employee, PieceRate, SpecVocabulary, User, utc_now
from app.schemas import (
    EmployeeCreate,
    EmployeeOut,
    EmployeeUpdate,
    MasterDataImportResult,
    PieceRateCreate,
    PieceRateOut,
    PieceRateUpdate,
    SpecVocabularyCreate,
    SpecVocabularyOut,
    SpecVocabularyUpdate,
)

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

EMPLOYEE_HEADER_MAP = {
    "emp_code": "emp_code",
    "工号": "emp_code",
    "员工编号": "emp_code",
    "name": "name",
    "姓名": "name",
    "workshop": "workshop",
    "车间": "workshop",
    "is_active": "is_active",
    "启用": "is_active",
    "状态": "is_active",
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


def _read_tabular_upload(
    file: UploadFile,
    header_map: dict[str, str],
) -> list[tuple[int, dict[str, Any]]]:
    """Read UTF-8/UTF-8-SIG .csv or .xlsx upload into list of (row_number, mapped_dict)."""
    filename = Path(file.filename or "").name
    ext = Path(filename).suffix.lower()
    if ext not in {".csv", ".xlsx"}:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="仅支持 .csv 或 .xlsx 文件导入",
        )

    raw = file.file.read()
    if not raw:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="导入文件为空")
    if len(raw) > MAX_IMPORT_BYTES:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="导入文件超过 10MB 限制")

    rows: list[tuple[int, list[Any]]] = []
    if ext == ".csv":
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="CSV 文件必须使用 UTF-8 编码",
            ) from exc
        reader = csv.reader(io.StringIO(text))
        for row_num, values in enumerate(reader, start=1):
            rows.append((row_num, values))
    else:
        try:
            wb = openpyxl.load_workbook(io.BytesIO(raw), read_only=True, data_only=True)
        except Exception as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Excel 文件无法解析：{exc}",
            ) from exc
        try:
            ws = wb.active
            if ws is None:
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Excel 无有效工作表")
            for row_num, values in enumerate(ws.iter_rows(values_only=True), start=1):
                rows.append((row_num, list(values)))
        finally:
            wb.close()

    if not rows:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="导入文件无表头和数据")

    _, header_row = rows[0]
    col_keys: list[str | None] = []
    for cell in header_row:
        normalized = _cell_str(cell).lstrip("\ufeff").lower()
        col_keys.append(header_map.get(normalized) or header_map.get(_cell_str(cell).lstrip("\ufeff")))

    if not any(col_keys):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="未识别到有效表头列，请检查模板列名",
        )

    parsed: list[tuple[int, dict[str, Any]]] = []
    for row_num, values in rows[1:]:
        if all(_cell_str(v) == "" for v in values):
            continue
        mapped: dict[str, Any] = {}
        for idx, key in enumerate(col_keys):
            if key is None:
                continue
            mapped[key] = values[idx] if idx < len(values) else None
        parsed.append((row_num, mapped))
    return parsed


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
@router.get("/employees", response_model=list[EmployeeOut])
def list_employees(
    keyword: str | None = Query(default=None),
    is_active: bool | None = Query(default=None),
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> list[EmployeeOut]:
    stmt = select(Employee)
    if is_active is not None:
        stmt = stmt.where(Employee.is_active.is_(is_active))
    if keyword and keyword.strip():
        kw = f"%{keyword.strip()}%"
        stmt = stmt.where(
            or_(
                Employee.emp_code.ilike(kw),
                Employee.name.ilike(kw),
                Employee.workshop.ilike(kw),
            )
        )
    rows = db.scalars(stmt.order_by(Employee.emp_code.asc(), Employee.id.asc())).all()
    return [EmployeeOut.model_validate(r) for r in rows]


@router.post("/employees", response_model=EmployeeOut, status_code=status.HTTP_201_CREATED)
def create_employee(
    payload: EmployeeCreate,
    _admin: User = Depends(require_admin),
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
        emp_code=emp_code,
        name=name,
        workshop=(payload.workshop or "").strip() or "毛条车间",
        is_active=payload.is_active,
    )
    db.add(emp)
    db.commit()
    db.refresh(emp)
    return EmployeeOut.model_validate(emp)


@router.patch("/employees/{employee_id}", response_model=EmployeeOut)
def update_employee(
    employee_id: int,
    payload: EmployeeUpdate,
    _admin: User = Depends(require_admin),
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

    emp.updated_at = utc_now()
    db.commit()
    db.refresh(emp)
    return EmployeeOut.model_validate(emp)


@router.delete("/employees/{employee_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_employee(
    employee_id: int,
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> Response:
    emp = db.get(Employee, employee_id)
    if emp is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="员工记录不存在")
    db.delete(emp)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/employees/import", response_model=MasterDataImportResult)
def import_employees(
    file: UploadFile = File(...),
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> MasterDataImportResult:
    rows = _read_tabular_upload(file, EMPLOYEE_HEADER_MAP)
    existing_map = {e.emp_code: e for e in db.scalars(select(Employee)).all()}

    created = 0
    updated = 0
    skipped = 0
    errors: list[str] = []

    for row_num, data in rows:
        emp_code = _cell_str(data.get("emp_code"))
        name = _cell_str(data.get("name"))
        if not emp_code:
            skipped += 1
            errors.append(f"第 {row_num} 行：工号为空")
            continue
        if not name:
            skipped += 1
            errors.append(f"第 {row_num} 行：姓名为空（工号 {emp_code}）")
            continue
        workshop = _cell_str(data.get("workshop")) or "毛条车间"
        is_active = _parse_bool(data.get("is_active"), default=True)

        existing = existing_map.get(emp_code)
        if existing is not None:
            existing.name = name
            existing.workshop = workshop
            existing.is_active = is_active
            existing.updated_at = utc_now()
            updated += 1
        else:
            emp = Employee(
                emp_code=emp_code,
                name=name,
                workshop=workshop,
                is_active=is_active,
            )
            db.add(emp)
            existing_map[emp_code] = emp
            created += 1

    db.commit()
    return MasterDataImportResult(created=created, updated=updated, skipped=skipped, errors=errors)


# ===== Piece Rates =====
@router.get("/piece-rates", response_model=list[PieceRateOut])
def list_piece_rates(
    keyword: str | None = Query(default=None),
    process_type: str | None = Query(default=None),
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> list[PieceRateOut]:
    stmt = select(PieceRate)
    if process_type and process_type in VALID_PROCESS_TYPES:
        stmt = stmt.where(PieceRate.process_type == process_type)
    if keyword and keyword.strip():
        kw = f"%{keyword.strip()}%"
        stmt = stmt.where(
            or_(
                PieceRate.product_key.ilike(kw),
                PieceRate.workshop.ilike(kw),
                PieceRate.remark.ilike(kw),
            )
        )
    rows = db.scalars(
        stmt.order_by(PieceRate.product_key.asc(), PieceRate.process_type.asc(), PieceRate.id.asc())
    ).all()
    return [_piece_rate_out(r) for r in rows]


@router.post("/piece-rates", response_model=PieceRateOut, status_code=status.HTTP_201_CREATED)
def create_piece_rate(
    payload: PieceRateCreate,
    _admin: User = Depends(require_admin),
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
        product_key=product_key,
        process_type=payload.process_type,
        unit_price=Decimal(str(payload.unit_price)).quantize(Decimal("0.0001")),
        workshop=workshop,
        is_active=payload.is_active,
        remark=payload.remark.strip() if payload.remark and payload.remark.strip() else None,
    )
    db.add(rate)
    db.commit()
    db.refresh(rate)
    return _piece_rate_out(rate)


@router.patch("/piece-rates/{rate_id}", response_model=PieceRateOut)
def update_piece_rate(
    rate_id: int,
    payload: PieceRateUpdate,
    _admin: User = Depends(require_admin),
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

    rate.updated_at = utc_now()
    db.commit()
    db.refresh(rate)
    return _piece_rate_out(rate)


@router.delete("/piece-rates/{rate_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_piece_rate(
    rate_id: int,
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> Response:
    rate = db.get(PieceRate, rate_id)
    if rate is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="工价记录不存在")
    db.delete(rate)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/piece-rates/import", response_model=MasterDataImportResult)
def import_piece_rates(
    file: UploadFile = File(...),
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> MasterDataImportResult:
    rows = _read_tabular_upload(file, PIECE_RATE_HEADER_MAP)
    existing_map = {
        (r.product_key, r.process_type, r.workshop): r
        for r in db.scalars(select(PieceRate)).all()
    }

    created = 0
    updated = 0
    skipped = 0
    errors: list[str] = []

    for row_num, data in rows:
        product_key = _cell_str(data.get("product_key"))
        proc_raw = _cell_str(data.get("process_type")).lower()
        process_type = PROCESS_ALIASES.get(proc_raw) or PROCESS_ALIASES.get(
            _cell_str(data.get("process_type"))
        )
        unit_price = _parse_positive_price(data.get("unit_price"))
        workshop = _cell_str(data.get("workshop"))
        remark = _cell_str(data.get("remark")) or None
        is_active = _parse_bool(data.get("is_active"), default=True)

        if not product_key:
            skipped += 1
            errors.append(f"第 {row_num} 行：品名为空")
            continue
        if process_type not in VALID_PROCESS_TYPES:
            skipped += 1
            errors.append(f"第 {row_num} 行：工序类型非法（{data.get('process_type')}）")
            continue
        if unit_price is None:
            skipped += 1
            errors.append(f"第 {row_num} 行：单价必须为正数（{data.get('unit_price')}）")
            continue

        key = (product_key, process_type, workshop)
        existing = existing_map.get(key)
        if existing is not None:
            existing.unit_price = unit_price
            existing.is_active = is_active
            if remark is not None:
                existing.remark = remark
            existing.updated_at = utc_now()
            updated += 1
        else:
            rate = PieceRate(
                product_key=product_key,
                process_type=process_type,
                unit_price=unit_price,
                workshop=workshop,
                is_active=is_active,
                remark=remark,
            )
            db.add(rate)
            existing_map[key] = rate
            created += 1

    db.commit()
    return MasterDataImportResult(created=created, updated=updated, skipped=skipped, errors=errors)


# ===== Spec Vocabularies =====
@router.get("/vocabularies", response_model=list[SpecVocabularyOut])
def list_vocabularies(
    vocab_type: str | None = Query(default=None),
    category: str | None = Query(default=None),
    keyword: str | None = Query(default=None),
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> list[SpecVocabularyOut]:
    stmt = select(SpecVocabulary)
    if vocab_type and vocab_type in VALID_VOCAB_TYPES:
        stmt = stmt.where(SpecVocabulary.vocab_type == vocab_type)
    if category and category in VALID_VOCAB_CATEGORIES:
        stmt = stmt.where(SpecVocabulary.category == category)
    if keyword and keyword.strip():
        kw = f"%{keyword.strip()}%"
        stmt = stmt.where(
            or_(
                SpecVocabulary.raw_pattern.ilike(kw),
                SpecVocabulary.canonical_value.ilike(kw),
            )
        )
    rows = db.scalars(
        stmt.order_by(SpecVocabulary.priority.desc(), SpecVocabulary.id.asc())
    ).all()
    return [SpecVocabularyOut.model_validate(r) for r in rows]


@router.post("/vocabularies", response_model=SpecVocabularyOut, status_code=status.HTTP_201_CREATED)
def create_vocabulary(
    payload: SpecVocabularyCreate,
    _admin: User = Depends(require_admin),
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
    db.commit()
    db.refresh(vocab)
    return SpecVocabularyOut.model_validate(vocab)


@router.patch("/vocabularies/{vocab_id}", response_model=SpecVocabularyOut)
def update_vocabulary(
    vocab_id: int,
    payload: SpecVocabularyUpdate,
    _admin: User = Depends(require_admin),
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
    db.commit()
    db.refresh(vocab)
    return SpecVocabularyOut.model_validate(vocab)


@router.delete("/vocabularies/{vocab_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_vocabulary(
    vocab_id: int,
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> Response:
    vocab = db.get(SpecVocabulary, vocab_id)
    if vocab is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="词表记录不存在")
    db.delete(vocab)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/vocabularies/import", response_model=MasterDataImportResult)
def import_vocabularies(
    file: UploadFile = File(...),
    _admin: User = Depends(require_admin),
    db: Session = Depends(get_db),
) -> MasterDataImportResult:
    rows = _read_tabular_upload(file, VOCAB_HEADER_MAP)
    existing_map = {
        (v.vocab_type, v.raw_pattern): v for v in db.scalars(select(SpecVocabulary)).all()
    }

    created = 0
    updated = 0
    skipped = 0
    errors: list[str] = []

    for row_num, data in rows:
        type_raw = _cell_str(data.get("vocab_type")).lower()
        vocab_type = VOCAB_TYPE_ALIASES.get(type_raw) or VOCAB_TYPE_ALIASES.get(
            _cell_str(data.get("vocab_type"))
        )
        cat_raw = _cell_str(data.get("category")).lower()
        category = (
            CATEGORY_ALIASES.get(cat_raw)
            or CATEGORY_ALIASES.get(_cell_str(data.get("category")))
            or "product"
        )
        raw_pattern = _cell_str(data.get("raw_pattern"))
        canonical = _cell_str(data.get("canonical_value")) or None
        is_active = _parse_bool(data.get("is_active"), default=True)

        prio_raw = _cell_str(data.get("priority"))
        if prio_raw == "":
            priority = 100
        else:
            try:
                priority = int(float(prio_raw))
            except ValueError:
                skipped += 1
                errors.append(f"第 {row_num} 行：优先级必须为整数（{prio_raw}）")
                continue

        if vocab_type not in VALID_VOCAB_TYPES:
            skipped += 1
            errors.append(f"第 {row_num} 行：词条类型非法（{data.get('vocab_type')}）")
            continue
        if not raw_pattern:
            skipped += 1
            errors.append(f"第 {row_num} 行：匹配原文为空")
            continue
        if vocab_type == "alias_rule" and not canonical:
            skipped += 1
            errors.append(f"第 {row_num} 行：别名规则缺少规范值（{raw_pattern}）")
            continue

        key = (vocab_type, raw_pattern)
        existing = existing_map.get(key)
        if existing is not None:
            existing.category = category
            existing.canonical_value = canonical
            existing.priority = priority
            existing.is_active = is_active
            existing.updated_at = utc_now()
            updated += 1
        else:
            vocab = SpecVocabulary(
                vocab_type=vocab_type,
                category=category,
                raw_pattern=raw_pattern,
                canonical_value=canonical,
                priority=priority,
                is_active=is_active,
            )
            db.add(vocab)
            existing_map[key] = vocab
            created += 1

    db.commit()
    return MasterDataImportResult(created=created, updated=updated, skipped=skipped, errors=errors)

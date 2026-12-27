import json
import re
from typing import Any

from fastapi import Request
from sqlalchemy.orm import Session

from app.models import AuditLog, User
from app.services.settings_service import (
    _ASSIGNMENT,
    _URL_IN_TEXT_RE,
    sanitize_url_match,
)
from app.services.settings_service import is_sensitive_key as _is_sensitive_key

_SURROGATE = re.compile(r"[\ud800-\udfff]")
_MAX_DEPTH = 32

# Do not consume a URL scheme as a field label, even after a quote or prose.
_TEXT_TOKEN = re.compile(
    r"[\\\[{]|" + _ASSIGNMENT + r"(?!(?i:(?<=http:)|(?<=https:))//)"
    + rf"|(?P<url>{_URL_IN_TEXT_RE.pattern})"
)
_API_KEY = r"sk-[A-Za-z0-9_-]{8,}"
_VALUE_TOKEN = re.compile(
    rf"[\\\r\n，；。！？）】]|[,;]?[ \t]++(?={_ASSIGNMENT})"
    rf"|[ \t]*+([\[{{])|[ \t]++(密钥(?:{_API_KEY}|\[REDACTED\])已失效)"
)
_JSON = json.JSONDecoder()
_MARKER = "[REDACTED]"


def _safe_continuation(text: str, start: int) -> bool:
    # Keep only fixed context labels or another credential that will itself
    # be redacted. Punctuation and line breaks alone never terminate a secret.
    field = _TEXT_TOKEN.match(text, start)
    if field and field[1] and _is_sensitive_key(field[1]):
        return True
    tail = text[start:]
    if tail in ("", "NextLine", "请检查"):
        return True
    if tail.startswith("审核：{"):
        return True  # The main loop decodes the object or masks the remainder.
    if tail.startswith("密钥Bearer "):
        notice, _, rest = tail.partition("；")
        field = _TEXT_TOKEN.match(rest)
        return _redact_plain(notice) == "密钥Bearer [REDACTED]" and (
            not rest or bool(field and field[1] and _is_sensitive_key(field[1]))
        )
    return False


def _redact_plain(text: str) -> str:
    text = re.sub(r"(?i)(?<![A-Za-z0-9_])(bearer[ \t]+)[A-Za-z0-9._~+/=-]{4,}", r"\1[REDACTED]", text)
    return re.sub(rf"(?<![A-Za-z0-9_-]){_API_KEY}(?![A-Za-z0-9_-])", _MARKER, text)


def _structure(text: str, start: int) -> tuple[Any, int]:
    # Never fall back to scanning inside a failed decode: even the key may be
    # escaped, and the remainder may span any number of lines.
    try:
        return _JSON.raw_decode(text, start)
    except (ValueError, RecursionError):
        return None, len(text)


def _truncated_structure(text: str, start: int) -> str:
    # Preserve only the opening field label of a simple truncated string.
    field = _TEXT_TOKEN.match(text, start + 1)
    if text[start] == "{" and field and field[1] and _is_sensitive_key(field[1]):
        value = field.end()
        while value < len(text) and text[value].isspace():
            value += 1
        if text.startswith('"', value):
            return text[start:value] + '"[REDACTED]"'
    return _MARKER


def _value_end(text: str, start: int, key: str) -> int:
    # Quotes in free text are data, never instructions to skip a structure.
    # Only release trailing context if it consists solely of credential objects
    # or masked notices. Otherwise discard it with the entire value.
    header = re.search("authorization|cookie", key, re.IGNORECASE)
    context_start = context_end = -1
    pos = start
    while token := _VALUE_TOKEN.search(text, pos):
        fragment = text[pos:token.start()]
        pos = token.end()
        if token[0] == "\\":
            return len(text)
        # An assignment-looking substring inside a quoted or mixed value is
        # not a field label. Never copy it (or a detached-looking suffix).
        if (
            not header
            and ('"' in fragment or "'" in fragment)
            and (token[0] not in "\r\n" or not fragment.startswith(('"', "'")))
        ):
            return len(text)
        if token[2]:
            index = token.start(2)
            if text.startswith(_MARKER, index):
                pos = index + len(_MARKER)
                continue
            data, end = _structure(text, index)
            if data is None:
                # A header can contain non-JSON bracketed identifiers. Never
                # skip a line break or another opening delimiter inside them.
                close = text.find("]" if token[2] == "[" else "}", pos)
                if header and close >= 0 and not any(c in text[pos:close] for c in '\r\n[{\\"'):
                    pos = close + 1
                    continue
                return len(text)
            pos = end
            if (token.start() == index or not isinstance(data, dict)
                    or not data or not all(_is_sensitive_key(k) for k in data)):
                continue
        if token[2] or token[3]:
            if not header and token.start() != context_end:
                context_start = token.start()
            context_end = pos
            continue
        if token[1]:
            continuation = token[0].isspace() and text[token.start() - 1] in ":=：＝"
            if header or continuation or not _is_sensitive_key(token[1]):
                continue
        else:
            following = pos + int(text.startswith("\r\n", token.start()))
            if token[0] not in "\r\n" and any(c in text[start:token.start()] for c in "\"'"):
                continue
            if not _safe_continuation(text, following):
                return len(text)
        end = token.start()
        break
    else:
        end = len(text)
    return context_start if context_start >= 0 and context_end == end else end


def sanitize_audit_summary(summary: str, *, _depth: int = 0) -> str:
    # JSON escapes can decode to lone surrogates that SQLite and HTTP cannot encode.
    summary = _SURROGATE.sub("\ufffd", summary)
    parts: list[str] = []
    cursor = pos = 0
    while match := _TEXT_TOKEN.search(summary, pos):
        pos = match.end()
        key = match[1]
        if match["url"]:
            # A separate field is safe context only when this scanner will
            # consume and mask its value on the next iteration.
            start = pos
            while start < len(summary) and summary[start] in " \t":
                start += 1
            field = _TEXT_TOKEN.match(summary, start) if start > pos else None
            replacement = sanitize_url_match(
                match, next_field_masked=bool(field and field[1] and _is_sensitive_key(field[1])),
            )
            if replacement is None:
                parts.extend((_redact_plain(summary[cursor:match.start()]), _MARKER))
                return "".join(parts)
            end = match.end()
        elif key is None:
            index = match.start()
            if summary.startswith(_MARKER, index):
                pos = index + len(_MARKER)
                continue
            if summary[index] == "\\":
                return _MARKER
            data, end = _structure(summary, index)
            if data is None:
                replacement = _truncated_structure(summary, index)
            else:
                # Always reserialize: decoding collapses duplicate keys at every depth.
                separators = (",", ":") if '": ' not in summary[index:end] else None
                try:
                    safe = _sanitize_payload(data, _MARKER, _depth + 1)
                    replacement = json.dumps(safe, ensure_ascii=False, separators=separators)
                except RecursionError:
                    return _MARKER
        elif _is_sensitive_key(key):
            start = pos
            while start < len(summary) and summary[start].isspace():
                start += 1
            following = _TEXT_TOKEN.match(summary, start)
            if start > pos and following and following[1] and _is_sensitive_key(following[1]):
                continue  # Empty assignment followed by a separate credential line.
            end = _value_end(summary, start, key)
            value = summary[start:end]
            quote = ""
            if value and value[0] in "\"'" and value.find(value[0], 1) in (-1, len(value) - 1):
                quote = value[0]
            replacement = summary[match.start():start] + f"{quote}{_MARKER}{quote}"
        else:
            continue
        parts.extend((_redact_plain(summary[cursor:match.start()]), replacement))
        cursor = pos = end
    parts.append(_redact_plain(summary[cursor:]))
    return "".join(parts)


def sanitize_audit_payload(data: Any) -> Any:
    return _sanitize_payload(data, "***REDACTED***")


def _sanitize_payload(data: Any, marker: str, depth: int = 0) -> Any:
    if depth >= _MAX_DEPTH:
        return marker
    if isinstance(data, str):
        return sanitize_audit_summary(data, _depth=depth)
    if isinstance(data, dict):
        result: dict[str, Any] = {}
        for k, v in data.items():
            ks = str(k)
            # Keep field names (including rollback keys), but never parse a key
            # as another JSON document or retain an embedded credential.
            if _TEXT_TOKEN.search(ks) or _SURROGATE.search(ks) or _redact_plain(ks) != ks:
                result[_MARKER] = marker
            elif _is_sensitive_key(ks):
                result[ks] = marker
            else:
                result[ks] = _sanitize_payload(v, marker, depth + 1)
        return result
    if isinstance(data, (list, tuple)):
        return [_sanitize_payload(item, marker, depth + 1) for item in data]
    return data


def _extract_ip(request: Request | None) -> str | None:
    if request is None:
        return None
    xff = request.headers.get("x-forwarded-for")
    if xff:
        first = xff.split(",")[0].strip()
        if first:
            return first[:64]
    if request.client and request.client.host:
        return str(request.client.host)[:64]
    return None


def log_audit(
    db: Session,
    *,
    actor_id: int | None,
    action: str,
    resource_type: str,
    resource_id: str | int | None = None,
    summary: str = "",
    diff: Any = None,
    request: Request | None = None,
) -> AuditLog:
    diff_json: str | None = None
    if diff is not None:
        safe_diff = sanitize_audit_payload(diff)
        diff_json = json.dumps(safe_diff, ensure_ascii=False, default=str)

    actor = db.get(User, actor_id) if actor_id is not None else None
    entry = AuditLog(
        actor_id=actor_id,
        actor_name_snapshot=(actor.display_name or actor.username) if actor else None,
        action=action,
        resource_type=resource_type,
        resource_id=str(resource_id) if resource_id is not None else None,
        summary=sanitize_audit_summary(summary)[:255],
        diff_json=diff_json,
        ip_address=_extract_ip(request),
    )
    db.add(entry)
    db.flush()
    return entry

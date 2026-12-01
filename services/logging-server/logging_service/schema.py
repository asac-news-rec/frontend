import calendar
import hashlib
import json
import re
from sys import float_info
from datetime import datetime, timezone


class InputError(ValueError):
    pass


def compact(value):
    # Match JSON.stringify for the normalized wire records used by the Node service.
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def canonical(value):
    raw = compact(value)
    return raw, digest(raw)


def identifier(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 128:
        raise InputError("INVALID_ID")
    return value


def shape(value, keys):
    if not isinstance(value, dict):
        raise InputError("INVALID_OBJECT")
    if set(value) - set(keys):
        raise InputError("UNKNOWN_FIELD")


def timestamp(value, now=None, *, allow_microseconds=False):
    precision = 6 if allow_microseconds else 3
    if not isinstance(value, str) or not re.fullmatch(
        rf"\d{{4}}-\d{{2}}-\d{{2}}T\d{{2}}:\d{{2}}:\d{{2}}(?:\.\d{{1,{precision}}})?(?:Z|[+-]\d{{2}}:\d{{2}})", value, flags=re.ASCII
    ):
        raise InputError("INVALID_TIME")
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)
        epoch = calendar.timegm(dt.utctimetuple()) * 1000 + dt.microsecond // 1000
    except (ValueError, OverflowError):
        raise InputError("INVALID_TIME") from None
    if now is not None and not now - 86400000 <= epoch <= now + 300000:
        raise InputError("TIME_OUT_OF_RANGE")
    return dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def envelope(body, key):
    shape(body, [key])
    rows = body.get(key)
    if not isinstance(rows, list) or not 1 <= len(rows) <= 100:
        raise InputError("INVALID_ENVELOPE")
    return rows


def served(value, now):
    shape(value, ["request_id", "impression_id", "reader_id", "article_id", "position", "served_at",
                  "score", "model_version", "features_as_of", "test_run_id", "test_purpose"])
    result = {key: identifier(value.get(key)) for key in ["request_id", "impression_id", "reader_id", "article_id"]}
    position = value.get("position")
    if type(position) is not int or not 1 <= position <= 9007199254740991:
        raise InputError("INVALID_POSITION")
    # FastAPI emits microseconds; keep stored times/hashes at the existing millisecond unit.
    result.update(position=position, served_at=timestamp(value.get("served_at"), now, allow_microseconds=True))
    if "score" in value:
        score = value["score"]
        if score is not None and (type(score) not in (int, float) or not -float_info.max <= score <= float_info.max):
            raise InputError("INVALID_SCORE")
        result["score"] = score
    if "model_version" in value:
        version = value["model_version"]
        result["model_version"] = None if version is None else identifier(version)
    if "features_as_of" in value:
        as_of = value["features_as_of"]
        if as_of is not None:
            # Validate without applying the ingestion window or losing join precision.
            if not isinstance(as_of, str):
                raise InputError("INVALID_TIME")
            timestamp(re.sub(r"(\.\d{3})\d{1,3}(?=Z|[+-])", r"\1", as_of))
        result["features_as_of"] = as_of
    if "test_run_id" in value or "test_purpose" in value:
        run, purpose = value.get("test_run_id"), value.get("test_purpose")
        if not isinstance(run, str) or not re.fullmatch(r"[-a-zA-Z0-9_]{1,80}", run) or purpose not in ("load_test", "recommendation_validation"):
            raise InputError("INVALID_TEST_CONTEXT")
        result.update(test_run_id=run, test_purpose=purpose)
    return result


def action(value, now):
    shape(value, ["event_id", "event_type", "event_time", "impression_id", "page_type", "duration_ms", "ended_at"])
    eid = value.get("event_id")
    if not isinstance(eid, str) or not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", eid, re.I):
        raise InputError("INVALID_EVENT_ID")
    kind, page = value.get("event_type"), value.get("page_type")
    if kind not in ("exposure", "article_open", "article_close", "like", "unlike") or page not in ("list", "detail"):
        raise InputError("INVALID_EVENT")
    result = {"event_id": eid.lower(), "event_type": kind, "event_time": timestamp(value.get("event_time"), now),
              "impression_id": identifier(value.get("impression_id")), "page_type": page}
    if kind == "exposure":
        duration = value.get("duration_ms")
        if type(duration) is not int or not 1 <= duration <= 86400000:
            raise InputError("INVALID_DURATION")
        result.update(duration_ms=duration, ended_at=timestamp(value.get("ended_at"), now))
        if result["ended_at"] < result["event_time"]:
            raise InputError("INVALID_INTERVAL")
        if page != "list":
            raise InputError("INVALID_EVENT_FIELDS")
    elif "duration_ms" in value or "ended_at" in value or (kind == "article_open" and page != "list") or (kind == "article_close" and page != "detail"):
        raise InputError("INVALID_EVENT_FIELDS")
    if len(compact(value).encode()) > 4096:
        raise InputError("EVENT_TOO_LARGE")
    return result
